'use strict';
// 自带 Git 的项目也用常驻索引（K，docs/acceptance/loop-snapshot-async.md）：
//   每个工作目录在公共 Git 目录里有一份回环自己的索引（loop-snap/<id>/），快照只处理变了的文件，不再每次从头列、从头读。
//   对象写进用户仓库的对象库；用户的索引、引用、配置一个字节都不动。结果和 code-view 原来的做法逐一相等，
//   拿不准的情况（符号链接、没合并完的冲突、skip-worktree、SHA-256……）一律退回原来的做法。
//   常驻索引只在后台建（refresh）。没建好之前 snap 返回 null，调用方照旧拍。
// 太大的文件夹只跳过它自己（K3）：跳过名单放在同一个目录里，新旧两种做法、所有会话共用一份——
//   同一轮的开头和结尾要按同一份名单拍，不然没存的文件会被当成「这一轮新增的」，撤销时删掉。
// 零依赖。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const platform = require('./platform/index.js');
const sandbox = require('./sandbox.js');
const { writeJson, loadJsonState } = require('./jsonfile.js');
const view = () => require('./code-view.js'); // 互相引用，用到时才取

const DIR_NAME = 'loop-snap';
const SKIP_BYTES = 2 * 1024 ** 3; // 没进 Git 的新文件合计超过这么多，才开始跳过
const MAX_SKIPS = 200;
const BATCH_FILES = 500, BATCH_BYTES = 512 * 1024 ** 2; // 一个 Git 进程最多处理这么多，免得碰到单条命令的时间上限
const MISSING_DAYS = 30;
const REFS = 'refs/vpsc/code/';
const ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n';
const HEAD = 'ref: refs/heads/loop\n';
const OWN = /^(?:HEAD|config|info|refs|root|skip\.json|index(?:\.build|\.loop-[\w-]+)?(?:\.lock)?|[\w.]+\.loop-tmp|skip\.json\.[\w.-]*tmp[\w.-]*)$/;

const unsupported = (why) => Object.assign(Error('常驻索引不适用：' + why), { unsupported: why });
const under = (name, dir) => name === dir || name.startsWith(dir + '/');
const lowerAscii = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const statSync = (f) => fs.statSync(f, { throwIfNoEntry: false });
const sameStat = (a, b) => (a && b ? a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino : !a && !b);
const zlist = (buf) => buf.toString('utf8').split('\0').filter(Boolean);
const zbuf = (list) => Buffer.from(list.join('\0') + '\0');

function dirOf(ctx) {
  const root = platform.canonical(ctx.realRoot);
  const key = process.platform === 'win32' ? String(root).toLowerCase() : String(root);
  return path.join(ctx.gitCommonDir, DIR_NAME, crypto.createHash('sha256').update(key).digest('hex').slice(0, 16));
}
const isReady = (ctx) => Boolean(statSync(path.join(dirOf(ctx), 'index'))?.isFile());

// ---------------------------------------------------------------- 跳过名单（K3）
/** 读名单。已经不在磁盘上的拿掉；还在的一直跳过，哪怕后来变小了（中途又收进来会被当成新增） */
function loadSkips(ctx) {
  const file = path.join(dirOf(ctx), 'skip.json');
  const { items: all } = loadJsonState(file, { items: [] }, raw => Array.isArray(raw?.items) &&
    raw.items.every(x => typeof x?.path === 'string' && x.path)).require('快照排除清单');
  const items = all.filter((x) => {
    try { return Boolean(fs.lstatSync(path.join(ctx.gitTop, ...x.path.split('/')), { throwIfNoEntry: false })); } catch { return true; }
  });
  if (items.length !== all.length) { try { writeJson(file, { v: 1, items }); } catch { /* 写不了：下次再清 */ } }
  return items;
}
function saveSkips(ctx, add, drop = new Set()) {
  const file = path.join(dirOf(ctx), 'skip.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = loadSkips(ctx).filter((x) => !drop.has(x.path)); // 重新读一遍再合并：别的会话可能刚加过
  return writeJson(file, { v: 1, items: [...now, ...add.filter((x) => !now.some((y) => y.path === x.path))] });
}
const isSkipped = (skips, name) => skips.some((x) => under(name, x.path));
const globEsc = (s) => s.replace(/([[\]*?!#\\ ])/g, '\\$1');
/** 名单里能直接排除、不用走进去列的（里面没有已跟踪文件的） */
const skipPatterns = (skips, tracked) => skips.filter((x) => !/[\r\n]/.test(x.path) && !hasUnder(tracked, x.path)).map((x) => '/' + globEsc(x.path));
function hasUnder(names, dir) {
  if (names.has(dir)) return true;
  for (const n of names.keys()) if (n.startsWith(dir + '/')) return true;
  return false;
}

/**
 * 新文件合计超过上限：从最占地方的开始跳过，直到低于上限。只跳从来没存过的——
 * 已经跟踪的、常驻索引里有的、任何一个会话快照里有的都不跳，不然会被当成「删了」。
 * @param {{repoRel:string,size:number}[]} items 这次要新存的、没进 Git 的文件
 * @param {(paths:string[]) => Promise<Set<string>>} stored 返回其中已经存过的
 */
async function pickSkips(items, { prefix = '', limit = SKIP_BYTES, stored }) {
  let total = items.reduce((n, x) => n + x.size, 0);
  if (total <= limit) return [];
  const node = (p) => ({ path: p, bytes: 0, n: 0, kids: null });
  const root = node(prefix);
  for (const x of items) {
    const parts = (prefix ? x.repoRel.slice(prefix.length + 1) : x.repoRel).split('/');
    let cur = root;
    cur.bytes += x.size; cur.n++;
    for (const part of parts) {
      cur.kids ||= new Map();
      let kid = cur.kids.get(part);
      if (!kid) cur.kids.set(part, kid = node(cur.path ? cur.path + '/' + part : part));
      kid.bytes += x.size; kid.n++;
      cur = kid;
    }
  }
  const units = [];
  for (let level = [root]; level.length;) {
    const kids = level.flatMap((d) => [...d.kids.values()]);
    const has = await stored(kids.map((k) => k.path));
    level = [];
    for (const k of kids) { if (!has.has(k.path)) units.push(k); else if (k.kids) level.push(k); }
  }
  const out = [];
  while (total > limit && units.length && out.length < MAX_SKIPS) {
    units.sort((a, b) => b.bytes - a.bytes);
    let best = units.shift();
    // 文件夹里其实就一样东西特别大：只跳它，旁边的照存
    for (let cur = best; cur.kids;) {
      const kids = [...cur.kids.values()], big = kids.reduce((a, b) => (b.bytes > a.bytes ? b : a));
      if (big.bytes < cur.bytes * 0.8) break;
      if (kids.length > 1) { units.push(...kids.filter((k) => k !== big)); best = big; }
      cur = big;
    }
    if (best.bytes < limit / MAX_SKIPS) break; // 剩下的都是零碎小文件，跳了也省不出多少
    out.push({ path: best.path, dir: Boolean(best.kids), n: best.n, bytes: best.bytes, at: Date.now() });
    total -= best.bytes;
  }
  return out;
}

// 这些路径在哪怕一个会话快照里出现过
async function storedInRefs(git, paths) {
  const found = new Set(), ask = paths.filter((p) => !/[\r\n]/.test(p));
  for (const p of paths) if (/[\r\n]/.test(p)) found.add(p); // 问不了的当成存过：不跳
  if (!ask.length) return found;
  const commits = [...new Set((await git(['for-each-ref', '--format=%(objectname)', REFS])).toString('utf8').split(/\s+/).filter(Boolean))];
  const lines = [];
  for (const c of commits) for (const p of ask) lines.push([c + ':' + p, p]);
  for (let i = 0; i < lines.length; i += 20000) {
    const part = lines.slice(i, i + 20000);
    const out = (await git(['cat-file', '--batch-check=%(objecttype)'], Buffer.from(part.map((x) => x[0]).join('\n') + '\n'))).toString('utf8').split('\n');
    part.forEach(([, p], j) => { if (/^(?:tree|blob)\s*$/.test(out[j] || '')) found.add(p); });
  }
  return found;
}

/**
 * 要新存的太多就定下跳过谁，记进名单。返回新加的（可能是空的）。
 * known：另外已知存过的路径（跟踪的、常驻索引里的）
 */
async function decideSkips(ctx, git, items, { known, limit = SKIP_BYTES }) {
  if (items.reduce((n, x) => n + x.size, 0) <= limit) return [];
  const have = new Set(); // 已知存过的文件和它们的各级上级目录
  for (const m of known) for (const name of m.keys()) {
    for (let p = name; p && !have.has(p); p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') have.add(p);
  }
  const add = await pickSkips(items, {
    prefix: ctx.prefix, limit,
    stored: async (paths) => {
      const has = new Set(paths.filter((p) => have.has(p)));
      for (const p of await storedInRefs(git, paths.filter((x) => !has.has(x)))) has.add(p);
      return has;
    },
  });
  return add.length && saveSkips(ctx, add) ? add : []; // 名单记不下来就不跳：这一轮的结尾必须按同一份拍
}
const sizeText = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(1) + ' GB' : Math.max(1, Math.round(b / 1024 ** 2)) + ' MB');
function skipNote(items) {
  const one = (x) => x.path + (x.dir ? `/（${x.n} 个文件，${sizeText(x.bytes)}）` : `（${sizeText(x.bytes)}）`);
  return `太大，没有存进存底，撤销和恢复管不到：${items.slice(0, 5).map(one).join('、')}${items.length > 5 ? ` 等 ${items.length} 处` : ''}。其余文件照常存底`;
}

// ---------------------------------------------------------------- 自己的 Git 目录
function putFile(file, text) {
  let old = null;
  try { if (fs.lstatSync(file).isFile()) old = fs.readFileSync(file, 'utf8'); else fs.rmSync(file, { recursive: true, force: true }); } catch { /* 没有 */ }
  if (old === text) return;
  const tmp = file + '.loop-tmp';
  fs.writeFileSync(tmp, text); // guard:ok 回环自己的常驻索引目录
  fs.renameSync(tmp, file);
}
// 每次用之前都核对一遍：这个目录在项目的 .git 里，项目里的程序也写得到。被改的写回去、多出来的删掉
// （多一个 hooks/、commondir，或在 config 里定义过滤器，Git 就会在沙箱外替它执行东西）。
function prepareDir(ctx, conf, exclude) {
  const dir = dirOf(ctx);
  for (const d of [path.dirname(dir), dir]) if (fs.lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) throw unsupported('link-dir');
  for (const d of [dir, path.join(dir, 'info'), path.join(dir, 'refs')]) {
    if (fs.lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === false) fs.rmSync(d, { force: true });
    fs.mkdirSync(d, { recursive: true });
  }
  for (const n of fs.readdirSync(dir)) if (!OWN.test(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  for (const n of fs.readdirSync(path.join(dir, 'info'))) if (!/^(?:attributes|exclude)(?:\.loop-tmp)?$/.test(n)) fs.rmSync(path.join(dir, 'info', n), { recursive: true, force: true });
  for (const n of fs.readdirSync(path.join(dir, 'refs'))) fs.rmSync(path.join(dir, 'refs', n), { recursive: true, force: true });
  putFile(path.join(dir, 'HEAD'), HEAD);
  putFile(path.join(dir, 'config'), conf);
  putFile(path.join(dir, 'root'), ctx.realRoot + '\n');
  putFile(path.join(dir, 'info', 'attributes'), ATTRIBUTES);
  putFile(path.join(dir, 'info', 'exclude'), exclude);
  return dir;
}

function shadowGit(ctx, dir, opts, indexFile) {
  const env = { ...(opts.env || (process.platform === 'win32' ? process.env : sandbox.cleanEnv)) };
  for (const k of ['GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_ATTR_SOURCE', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[k];
  Object.assign(env, { GIT_DIR: dir, GIT_WORK_TREE: ctx.gitTop, GIT_OBJECT_DIRECTORY: path.join(ctx.gitCommonDir, 'objects') });
  const git = view().makeGit(ctx.gitTop, { ...opts, env, indexFile });
  const fixed = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + path.join(dir, 'no-hooks'), '-c', 'core.splitIndex=false'];
  return (args, input, o) => git([...fixed, ...args], input, o);
}

// 用户仓库里会影响「哪些文件算变了、哪些被忽略」的配置，照抄到常驻索引的配置里
async function userConf(git) {
  const raw = await git(['config', '-z', '--type=path', '--get-regexp', '^(core\\.(ignorecase|symlinks|filemode|excludesfile|precomposeunicode|protectntfs|protecthfs)|extensions\\.objectformat)$'], undefined, { okCodes: [0, 1] });
  const got = {};
  for (const row of zlist(raw)) { const i = row.indexOf('\n'); if (i > 0) got[row.slice(0, i).toLowerCase()] = row.slice(i + 1); }
  if (/sha256/i.test(got['extensions.objectformat'] || '')) throw unsupported('sha256');
  const off = (v) => /^(?:false|no|off|0)$/i.test(v || ''), on = (k) => k in got && !off(got[k]);
  const win = process.platform === 'win32';
  if (!win && off(got['core.filemode'])) throw unsupported('filemode');
  const lines = ['[core]', '\trepositoryformatversion = 0', '\tbare = false', '\tautocrlf = false', '\tsafecrlf = false', '\tlongpaths = true',
    '\tfsmonitor = false', `\tfilemode = ${!win}`, `\tignorecase = ${on('core.ignorecase')}`];
  for (const k of ['symlinks', 'precomposeunicode', 'protectntfs', 'protecthfs']) if ('core.' + k in got) lines.push(`\t${k} = ${on('core.' + k)}`);
  const ex = got['core.excludesfile'];
  if (ex) {
    if (/[\r\n]/.test(ex)) throw unsupported('excludesfile');
    lines.push('\texcludesFile = "' + ex.replace(/(["\\])/g, '\\$1') + '"');
  }
  lines.push('[gc]', '\tauto = 0', '[maintenance]', '\tauto = false', '');
  return { text: lines.join('\n'), ignorecase: on('core.ignorecase') };
}

// 用户的索引：只读
async function userIndex(ctx, git) {
  const map = new Map(), links = [];
  let hasIndex = Boolean(statSync(ctx.realIndex)?.isFile());
  if (!hasIndex) {
    if (!ctx.head) return { map, links };
    throw unsupported('no-user-index'); // 有提交却没有索引：原来的做法从 HEAD 读
  }
  for (const row of zlist(await git(['ls-files', '-s', '-v', '-z']))) {
    const tab = row.indexOf('\t'), [tag, mode, oid, stage] = row.slice(0, tab).split(' '), name = row.slice(tab + 1);
    if (tab < 0 || oid.length !== 40) throw unsupported('oid');
    if (stage !== '0') throw unsupported('unmerged');
    if (tag !== 'H') throw unsupported('flag'); // S：skip-worktree；小写：assume-unchanged
    const inside = !ctx.prefix || under(name, ctx.prefix);
    if (mode === '120000' && inside) throw unsupported('symlink');
    if (mode === '160000' && inside) links.push(name);
    map.set(name, { mode, oid });
  }
  return { map, links };
}

function isUnsafe(name, prefix) {
  const rel = prefix ? name.slice(prefix.length + 1) : name;
  try { view().safeRelPath(rel); return false; } catch { return true; }
}

/**
 * 把一份索引（常驻索引的副本，或正在后台建的那份）弄成「现在的工作目录」该有的样子。
 * 先跟用户的索引对账，再只处理变了的文件。
 */
async function sync(ctx, git, user, conf, skips, deps, opts) {
  const { gitTop, realRoot, prefix } = ctx, U = user.map;
  const { lstatStrict, runPool, checkSnapshotLoad, makeGit } = view();
  const abs = (name) => path.join(gitTop, ...name.split('/'));
  const inside = (name) => !prefix || name.startsWith(prefix + '/');
  const scope = prefix ? ['--', ':(top,literal)' + prefix] : [];
  const inDeps = (name) => deps.some((d) => under(name, d));
  // 子项目：目录在就照用户索引的记录，里面的文件不管；没了就是删了；变成普通文件就按普通文件
  const links = new Map();
  for (const name of user.links) { const st = await lstatStrict(abs(name)); links.set(name, st?.isDirectory() ? 'dir' : st ? 'file' : 'gone'); }
  const linkDirs = [...links].filter(([, v]) => v === 'dir').map(([k]) => k);
  const underLink = (name) => linkDirs.some((d) => name.startsWith(d + '/'));
  const odd = new Set([...U.keys()].filter((n) => inside(n) && isUnsafe(n, prefix)));

  let S, cand;
  for (let pass = 0; ; pass++) {
    if (pass > 4) throw unsupported('unstable');
    opts.signal?.throwIfAborted();
    const [stageRaw, ignoredRaw, candRaw] = await Promise.all([
      git(['ls-files', '-s', '-z']),
      git(['ls-files', '-i', '-c', '--exclude-standard', '-z', ...scope]),
      git(['ls-files', '-o', '-m', '--exclude-standard', '-z', ...scope]),
    ]);
    S = new Map();
    for (const row of zlist(stageRaw)) {
      const tab = row.indexOf('\t'), [mode, oid] = row.slice(0, tab).split(' '), name = row.slice(tab + 1);
      if (mode === '120000' && inside(name)) throw unsupported('symlink');
      S.set(name, { mode, oid });
    }
    const ignored = new Set(zlist(ignoredRaw));
    cand = new Set(zlist(candRaw).filter((n) => !n.endsWith('/')));
    const drop = new Set(), put = new Map(), seeds = [], variants = new Map();
    for (const [name, s] of S) {
      const u = U.get(name);
      if (!inside(name)) { if (!u) drop.add(name); continue; }
      if (underLink(name)) drop.add(name);
      else if (u) { if (links.get(name) === 'gone') drop.add(name); }
      else if (ignored.has(name) || inDeps(name) || s.mode === '160000' || isSkipped(skips, name) || isUnsafe(name, prefix)) drop.add(name);
      else if (conf.ignorecase) variants.set(lowerAscii(name), name);
    }
    if (conf.ignorecase) for (const n of cand) if (!U.has(n) && !S.has(n)) variants.set(lowerAscii(n), n);
    const missing = [];
    for (const [name, u] of U) {
      const s = S.get(name);
      if (!inside(name) || odd.has(name) || links.get(name) === 'dir') { if (!s || s.mode !== u.mode || s.oid !== u.oid) put.set(name, u); }
      else if (!s && !links.has(name) && !cand.has(name)) missing.push(name);
    }
    await runPool(missing, 8, async (name) => {
      if (underLink(name) || !(await lstatStrict(abs(name)))?.isFile()) return;
      const other = variants.get(lowerAscii(name)); // 只差大小写：用用户索引里的写法
      if (other && S.has(other)) drop.add(other);
      seeds.push(name);
    });
    if (!drop.size && !put.size && !seeds.length) break;
    const zero = '0 ' + '0'.repeat(40) + '\t';
    const lines = [...[...drop].map((n) => zero + n), ...[...put].map(([n, u]) => `${u.mode} ${u.oid}\t${n}`)];
    if (lines.length) await git(['update-index', '--add', '--replace', '-z', '--index-info'], zbuf(lines));
    await addFiles(git, seeds.map((repoRel) => ({ repoRel, size: 0 })), opts);
  }

  const items = await runPool([...cand], 8, async (repoRel) => {
    opts.signal?.throwIfAborted();
    const u = U.get(repoRel), s = S.get(repoRel);
    if (odd.has(repoRel) || underLink(repoRel) || links.get(repoRel) === 'dir') return null;
    if (!u && !s && (isSkipped(skips, repoRel) || inDeps(repoRel) || isUnsafe(repoRel, prefix))) return null;
    const st = await lstatStrict(abs(repoRel)); // 读盘出错（占用、没权限）往外抛：退回原来的做法，由它报错
    if (!st) return s ? { repoRel, size: 0, gone: true } : null;
    if (st.isSymbolicLink()) throw unsupported('symlink');
    if (!st.isFile()) return s ? { repoRel, size: 0, gone: true } : null;
    if (!platform.inside(abs(repoRel), realRoot)) { if (u || s) throw unsupported('outside'); return null; }
    return { repoRel, size: st.size, fresh: !u && !s };
  });
  let todo = items.filter(Boolean);
  const added = await decideSkips(ctx, makeGit(gitTop, opts), todo.filter((x) => x.fresh), { known: [U, S], limit: opts.skipBytes });
  if (added.length) { todo = todo.filter((x) => !x.fresh || !isSkipped(added, x.repoRel)); skips = [...skips, ...added]; }
  checkSnapshotLoad(todo, opts.maxBytes);
  await addFiles(git, todo, opts);

  if (process.platform === 'win32') { // 磁盘上没有可执行位：照用户索引的记录
    const after = new Map([...S].filter(([n]) => inside(n)).map(([n, s]) => [n, s.mode]));
    for (const x of todo) { if (x.gone) after.delete(x.repoRel); else if (!/^100/.test(after.get(x.repoRel) || '')) after.set(x.repoRel, '100644'); }
    const plus = [], minus = [];
    for (const [n, mode] of after) {
      if (!/^100/.test(mode)) continue;
      const want = U.get(n)?.mode === '100755' ? '100755' : '100644';
      if (mode !== want && !odd.has(n)) (want === '100755' ? plus : minus).push(n);
    }
    if (plus.length) await git(['update-index', '--chmod=+x', '-z', '--stdin'], zbuf(plus));
    if (minus.length) await git(['update-index', '--chmod=-x', '-z', '--stdin'], zbuf(minus));
  }
  return { skips };
}

async function addFiles(git, items, opts) {
  for (let i = 0; i < items.length;) {
    opts.signal?.throwIfAborted();
    const part = [];
    let bytes = 0;
    while (i < items.length && part.length < BATCH_FILES && (!part.length || bytes + items[i].size <= BATCH_BYTES)) { bytes += items[i].size; part.push(items[i++].repoRel); }
    const out = await git(['update-index', '--verbose', '--add', '--remove', '--replace', '-z', '--stdin'], zbuf(part));
    // 名字不合规的 Git 只提醒一句就略过，不算失败：少了一个都不能当成拍好了
    if (out.toString('utf8').split('\n').filter((l) => l.startsWith("add '")).length !== part.length) throw unsupported('path');
  }
}

async function open(ctx, opts) {
  const git = view().makeGit(ctx.gitTop, opts);
  const skips = loadSkips(ctx);
  const [conf, user] = await Promise.all([userConf(git), userIndex(ctx, git)]);
  // 依赖目录不进快照；里面有已跟踪文件的那个照旧补齐
  const deps = sandbox.DEP_DIRS.map((d) => (ctx.prefix ? ctx.prefix + '/' + d : d)).filter((d) => !hasUnder(user.map, d));
  let own = '';
  try { own = fs.readFileSync(path.join(ctx.gitCommonDir, 'info', 'exclude'), 'utf8'); } catch { /* 没有 */ }
  const exclude = [own, ...deps.map((d) => '/' + globEsc(d)), ...skipPatterns(skips, user.map), ''].join('\n');
  const dir = prepareDir(ctx, conf.text, exclude);
  return { dir, conf, user, skips, deps };
}
const dropFile = (f) => fsp.rm(f, { force: true, maxRetries: 3 }).catch(() => { /* 删不掉的由后台刷新清 */ });

/**
 * 用常驻索引拍一次。返回 { tree, skips }；没建好、不适用、出错返回 null，调用方照原来的做法拍。
 * 超时、中止、太大照样抛出去（换一种做法也是一样的结果）。opts.onSnapPath(做法, 原因)：测试用
 */
async function snap(ctx, opts) {
  if (ctx.ext || opts.shadow === false) return null;
  const tell = (how, why) => opts.onSnapPath?.(how, why);
  const index = path.join(dirOf(ctx), 'index');
  const before = statSync(index);
  if (!before?.isFile()) { tell('plain', 'not-built'); return null; }
  const tmp = index + '.loop-' + crypto.randomUUID();
  let writing = false;
  try {
    const o = await open(ctx, opts);
    await fsp.copyFile(index, tmp);
    await fsp.utimes(tmp, before.atime, before.mtime).catch(() => { /* 只是多算几个文件 */ });
    const git = shadowGit(ctx, o.dir, opts, tmp);
    const { skips } = await sync(ctx, git, o.user, o.conf, o.skips, o.deps, opts);
    writing = true;
    const tree = (await git(['write-tree'])).toString('utf8').trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) throw Error('Git 写入快照树失败');
    if (sameStat(before, statSync(index))) { try { fs.renameSync(tmp, index); } catch { /* 换不上不影响这次快照 */ } }
    tell('shadow', '');
    return { tree, skips };
  } catch (e) {
    opts.signal?.throwIfAborted();
    if (e?.status === 504 || e?.status === 413) throw e;
    // 不适用，或索引里记的对象被用户的 git gc 清掉了：这份作废，空闲时重建
    if (e?.unsupported || writing) await dropFile(index);
    tell('plain', e?.unsupported || e?.message || 'failed');
    return null;
  } finally {
    await dropFile(tmp); await dropFile(tmp + '.lock');
  }
}

/**
 * 后台建 / 刷新常驻索引。第一次建分批写在 index.build 里，中途被打断下次接着来；以后在副本里刷，期间没人用过才换上。
 * @returns {Promise<{refreshed:boolean, why?:string, built?:boolean}>}
 */
async function refresh(root, { signal, guard = () => true, low = true, timeout = 600000, ...rest } = {}) {
  const opts = { ...rest, signal, timeout, low };
  const ctx = await view().resolveGitRoot(root, { ...opts, snapshot: true });
  if (!ctx.isGit || ctx.ext) return { refreshed: false, why: 'not-git' };
  let tmp = '', built = false;
  try {
    await sweep(ctx);
    await forgetIgnored(ctx, opts);
    const o = await open(ctx, opts);
    const index = path.join(o.dir, 'index'), before = statSync(index);
    built = !before?.isFile();
    if (built) {
      tmp = path.join(o.dir, 'index.build');
      const lock = statSync(tmp + '.lock');
      if (lock && Date.now() - lock.mtimeMs < 60e3) { tmp = ''; return { refreshed: false, why: 'busy' }; }
      await dropFile(tmp + '.lock');
    } else {
      tmp = index + '.loop-' + crypto.randomUUID();
      await fsp.copyFile(index, tmp);
      await fsp.utimes(tmp, before.atime, before.mtime).catch(() => { /* 只是多算几个文件 */ });
    }
    const git = shadowGit(ctx, o.dir, opts, tmp);
    if (built && !statSync(tmp)) await git(['read-tree', '--empty']);
    await sync(ctx, git, o.user, o.conf, o.skips, o.deps, opts);
    signal?.throwIfAborted();
    if (!sameStat(before, statSync(index))) return { refreshed: false, why: 'changed' };
    if (!guard()) return { refreshed: false, why: 'used' };
    fs.renameSync(tmp, index);
    return { refreshed: true, ...(built && { built }) };
  } catch (e) {
    signal?.throwIfAborted();
    if (e?.unsupported) { await dropFile(path.join(dirOf(ctx), 'index')); await dropFile(path.join(dirOf(ctx), 'index.build')); }
    return { refreshed: false, why: e?.unsupported || (e?.status === 413 ? 'too-big' : 'failed'), ...(!e?.unsupported && { error: e?.message }) };
  } finally {
    if (tmp) { await dropFile(tmp + '.lock'); if (!built) await dropFile(tmp); }
  }
}
// 用户后来把跳过的写进了 .gitignore：名单里不用再记，也不用再提示
async function forgetIgnored(ctx, opts) {
  const skips = loadSkips(ctx);
  if (!skips.length) return;
  const names = skips.map((x) => x.path + (x.dir ? '/' : ''));
  const out = await view().makeGit(ctx.gitTop, opts)(['check-ignore', '-z', '--stdin'], zbuf(names), { okCodes: [0, 1] });
  const gone = new Set(zlist(out).map((n) => n.replace(/\/$/, '')));
  if (gone.size) saveSkips(ctx, [], gone);
}
// 一小时以前留下的临时索引；工作目录已经不在、一个月没动过的整份
async function sweep(ctx) {
  const own = dirOf(ctx), home = path.dirname(own);
  for (const n of await fsp.readdir(own).catch(() => [])) {
    if (!/^index\.loop-/.test(n)) continue;
    const st = statSync(path.join(own, n));
    if (st && Date.now() - st.mtimeMs > 3600e3) await dropFile(path.join(own, n));
  }
  for (const n of await fsp.readdir(home).catch(() => [])) {
    const d = path.join(home, n);
    if (d === own || !/^[0-9a-f]{16}$/.test(n)) continue;
    const root = await fsp.readFile(path.join(d, 'root'), 'utf8').then((s) => s.trim(), () => ''), st = statSync(d);
    if (root && !fs.existsSync(root) && st && Date.now() - st.mtimeMs > MISSING_DAYS * 86400e3) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { snap, refresh, isReady, dirOf, loadSkips, isSkipped, skipPatterns, decideSkips, pickSkips, skipNote, SKIP_BYTES };
