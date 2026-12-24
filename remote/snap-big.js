'use strict';
// 大文件兜底（存底不卡对话 J3 / J4，docs/acceptance/loop-snapshot-async.md）。
//   音视频、压缩包、超过 50 MB 的文件不进 Git。每轮开跑前给它们在存底旁边建硬链接（同盘、瞬间、不占空间），清单记路径 / 大小 / 修改时间 / 文件 ID：
//     - 删掉、挪走、「写新文件再改名覆盖」：原来的内容还在硬链接里，能恢复；
//     - 就地改写（程序直接往原文件里写）：硬链接跟着变，挡不住，轮后比对出来报「不能恢复」并列出文件。
//   写闸门能看到路径的改动（Claude 的 Edit/Write、Codex / 反重力的改文件批准）：
//     - 大文件先完整复制一份再放行（J3），这样就地改写也能恢复；
//     - 首次存底还没完成时，要改的那一个文件先复制一份就放行（J4，按文件记原样）；恢复时先用整体存底，再用这些单文件备份。
// 目录（dir）：外置存底 <存底>/big/，文件夹里的旧混合存底 .git/loop-big/。里面：
//   manifest.json            { v, linked, why?, files: { 相对路径: { ino, size, mtimeMs, link } } }  最近一次看到的样子
//   links/<文件 ID>           硬链接
//   turns/<会话>/<第几轮>.json  这一轮开跑前的样子（同 manifest.files）；<第几轮>.end.json 是轮末的样子，撤销前用来查后来有没有人改过
//   files/<会话>/undo-<编号>/   「回到这里」时换下来的文件：old/ 供「找回」用；找回时又换下来的原片在 orig/，不自动删
//   files/<会话>/<第几轮>/      单文件备份：index.json { files: { 相对路径: { file, size, mtimeMs, ino, big } | { absent: true } } } + *.bin
// 零依赖。
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { writeJson, loadJsonState, isRecord } = require('./jsonfile.js');

const SID_RE = /^[\w-]{1,80}$/;
const INO_RE = /^[1-9]\d{0,30}$/;

/** 大文件兜底目录：外置存底放在存底目录旁边的 big/，文件夹里的 .git 放 .git/loop-big */
function dirFor(gitDir, ext) {
  return ext ? path.join(path.dirname(gitDir), 'big') : path.join(gitDir, 'loop-big');
}

const posix = (rel) => String(rel).split(path.sep).join('/');
function absOf(root, rel) {
  const r = String(rel || '');
  if (!r || path.isAbsolute(r) || r.split(/[\\/]/).some((x) => x === '..' || x === '')) throw Error('路径无效：' + r);
  return path.join(root, ...r.split('/'));
}
function sidOf(session) {
  const s = String(session || '');
  if (!SID_RE.test(s)) throw Error('会话编号无效');
  return s;
}
function turnOf(turn) {
  const n = Number(turn);
  if (!Number.isInteger(n) || n < 0) throw Error('轮次无效');
  return String(n);
}

// 文件 ID（NTFS 文件索引 / inode）、大小、修改时间。不是普通文件返回 null
function pick(st) {
  if (!st || !st.isFile()) return null;
  return { ino: String(st.ino), size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
}
async function idOf(abs) {
  try { return pick(await fsp.lstat(abs, { bigint: true })); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function idOfSync(abs) {
  try { return pick(fs.lstatSync(abs, { bigint: true })); } catch { return null; }
}
const same = (a, b) => Boolean(a && b && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs);

const manifestFile = (dir) => path.join(dir, 'manifest.json');
const linkPath = (dir, ino) => path.join(dir, 'links', ino);
const turnFile = (dir, sid, n) => path.join(dir, 'turns', sid, n + '.json');
const backupDir = (dir, sid, n) => path.join(dir, 'files', sid, n);
const readIndex = (file, label, initial = {}) => loadJsonState(file, { v: 1, files: initial },
  x => isRecord(x) && x.v === 1 && isRecord(x.files) && Object.values(x.files).every(isRecord)).require(label);
const readManifest = dir => readIndex(manifestFile(dir), '大文件清单');
const readMedia = (dir, sid, n, initial) => readIndex(turnFile(dir, sid, n), '轮前原片记录', initial).files;
const readEnds = (dir, sid, n) => loadJsonState(endFile(dir, sid, n), { ends: null },
  x => isRecord(x) && x.v === 1 && isRecord(x.ends) && Object.values(x.ends).every(isRecord)).require('轮末记录').ends;
function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!writeJson(file, value)) throw Error('写不进大文件清单：' + file);
}

function whyNoLink(e) {
  if (e?.code === 'EXDEV') return '存底和文件夹不在同一块盘，原片没建硬链接（删掉或替换了恢复不了）';
  return `这块盘建不了硬链接（${e?.code || e?.message || '未知原因'}），原片删掉或替换了恢复不了`;
}

const breathe = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 给大文件建硬链接并记下清单；带 session / turn 时同时记下这一轮开跑前的样子，返回这一轮的看守（release 时比对）。
 * @param {{dir:string, root:string, files:string[], session?:string, turn?:number, link?:Function, alive?:(sid:string)=>boolean}} o
 *   link 测试注入（模拟不同盘）；alive(sid) 为假的会话，它的记录和只有它还在用的旧硬链接一起清掉
 * @returns {Promise<{files:string[], linked:boolean, why?:string, release:()=>string[], report:object|null}>}
 */
async function watch({ dir, root, files = [], session, turn, link = fsp.link, alive } = {}) {
  const sid = session === undefined ? '' : sidOf(session);
  const n = sid ? turnOf(turn) : '';
  await fsp.mkdir(path.join(dir, 'links'), { recursive: true });
  const man = readManifest(dir);
  let linked = true, why = '';
  const rec = {};
  const list = [...new Set(files.map(posix))];
  for (let i = 0; i < list.length; i++) {
    if (i % 200 === 199) await breathe();
    const rel = list[i];
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const st = await idOf(abs);
    if (!st) continue;
    let ln = '';
    if (linked && INO_RE.test(st.ino)) {
      const lp = linkPath(dir, st.ino);
      const have = await idOf(lp);
      if (have && have.ino === st.ino) ln = st.ino;
      else {
        if (have) await fsp.rm(lp, { force: true }); // 同一个编号被别的文件用了（旧文件早删了）
        try { await link(abs, lp); ln = st.ino; } catch (e) { linked = false; why = whyNoLink(e); }
      }
    } else if (linked) { linked = false; why = '这块盘读不到文件编号，原片没建硬链接'; }
    rec[rel] = { ...st, link: ln };
  }
  man.files = rec;
  man.linked = linked;
  if (linked) delete man.why; else man.why = why;
  man.at = Date.now();
  save(manifestFile(dir), man);
  if (sid) save(turnFile(dir, sid, n), { v: 1, at: Date.now(), files: rec });
  await gc(dir, { alive }).catch(() => { /* 清不掉下次再清 */ });
  const guard = {
    files: list.filter((rel) => rec[rel]),
    linked,
    ...(!linked && { why }),
    report: null,
    // 轮后比对：返回和开跑前不一样的原片（同旧版 protect().release() 的返回）；详情在 report
    release() {
      if (!guard.report) guard.report = sid ? compare({ dir, root, session: sid, turn: n, rec }) : { changed: [], restorable: [], lost: [] };
      return guard.report.changed;
    },
  };
  return guard;
}

// 这一轮的单文件备份清单
function readBackups(dir, sid, n) {
  return readIndex(path.join(backupDir(dir, sid, n), 'index.json'), '单文件备份清单');
}

/**
 * 比对这一轮开跑前记下的大文件：没变的不报；有单文件备份或硬链接完好的算「能恢复」，就地改写的算「不能恢复」。
 * @returns {{changed:string[], restorable:string[], lost:string[]}}
 */
function compare({ dir, root, session, turn, rec }) {
  const sid = sidOf(session), n = turnOf(turn);
  const files = rec || readMedia(dir, sid, n);
  const backups = readBackups(dir, sid, n).files;
  const out = { changed: [], restorable: [], lost: [] };
  for (const [rel, r] of Object.entries(files)) {
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const cur = idOfSync(abs);
    if (same(cur, r)) continue;
    out.changed.push(rel);
    if (backups[rel] && !backups[rel].absent) out.restorable.push(rel);
    else if (cur && cur.ino === r.ino) out.lost.push(rel); // 同一个文件被就地改写：硬链接跟着变了
    else if (r.link && same(idOfSync(linkPath(dir, r.link)), r)) out.restorable.push(rel);
    else out.lost.push(rel);
  }
  return out;
}

// 同一轮的备份串行写清单（并行的工具调用同时备份）
const chains = new Map();
function serial(key, job) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.then(job, job);
  const tail = next.then(() => {}, () => {});
  chains.set(key, tail);
  tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return next;
}

/**
 * 按文件记原样：把要改的这一个文件完整复制一份（不存在就记「原来没有」）。同一轮同一个文件只记第一次。
 * @param {{dir:string, root:string, rel:string, session:string, turn:number, big?:boolean, copy?:Function}} o
 * @returns {Promise<{ok:true, already?:boolean, absent?:boolean, bytes?:number}>}
 */
async function backupFile({ dir, root, rel, session, turn, big = false, copy = fsp.copyFile }) {
  const sid = sidOf(session), n = turnOf(turn), r = posix(rel);
  const abs = absOf(root, r);
  const bdir = backupDir(dir, sid, n);
  return serial(bdir, async () => {
    const idx = readBackups(dir, sid, n);
    if (idx.files[r]) return { ok: true, already: true };
    await fsp.mkdir(bdir, { recursive: true });
    let st = null;
    try { st = await fsp.lstat(abs, { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (st && !st.isFile()) throw Error('不是普通文件：' + r);
    if (!st) idx.files[r] = { absent: true, at: Date.now() };
    else {
      const name = crypto.randomUUID().replace(/-/g, '').slice(0, 16) + '.bin';
      const to = path.join(bdir, name);
      try { await copy(abs, to, fs.constants.COPYFILE_FICLONE); } catch (e) { await fsp.rm(to, { force: true }).catch(() => {}); throw e; }
      idx.files[r] = { file: name, ...pick(st), ...(big && { big: true }), at: Date.now() };
    }
    save(path.join(bdir, 'index.json'), idx);
    return { ok: true, ...(idx.files[r].absent ? { absent: true } : { bytes: idx.files[r].size }) };
  });
}

// 先写到旁边的临时文件再改名过去：写到一半失败不留半截文件
async function putBack(src, abs) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = abs + '.loop-restore-' + crypto.randomUUID().slice(0, 8);
  try {
    await fsp.copyFile(src, tmp);
    await fsp.rm(abs, { force: true });
    await fsp.rename(tmp, abs);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

// 轮末的样子：撤销前拿它和现在比，对得上才说明之后没人动过
const endFile = (dir, sid, n) => path.join(dir, 'turns', sid, n + '.end.json');
const HASH_MAX = 50 << 20; // 小文件另记内容哈希：只是修改时间变了不算改过
async function hashOf(abs) {
  try {
    const h = crypto.createHash('sha256');
    for await (const part of fs.createReadStream(abs)) h.update(part);
    return h.digest('hex');
  } catch { return ''; }
}
async function stateOf(abs) {
  const st = await idOf(abs);
  if (!st) {
    if (fs.lstatSync(abs, { throwIfNoEntry: false })) throw Error('轮末路径不是普通文件');
    return { absent: true };
  }
  return { ...st, ...(st.size <= HASH_MAX && { hash: await hashOf(abs) }) };
}
// 现在的样子是不是就是记下的那个。恢复出来的文件编号会变，所以大小和修改时间都对上也算
async function matches(abs, cur, rec) {
  if (!rec || rec.absent || !cur) return Boolean(rec?.absent) === !cur;
  if (same(cur, rec)) return true;
  if (cur.size !== rec.size) return false;
  if (rec.hash) return await hashOf(abs) === rec.hash;
  return Math.abs(cur.mtimeMs - rec.mtimeMs) <= 2;
}

/** 一轮跑完时调用：记下有备份的文件和原片这时的样子（没变的原片不记）。同一轮只记第一次 */
async function seal({ dir, root, session, turn }) {
  const sid = sidOf(session), n = turnOf(turn), file = endFile(dir, sid, n);
  if (fs.existsSync(file) || !hasTurn({ dir, session, turn })) return false;
  const ends = {};
  for (const rel of Object.keys(readBackups(dir, sid, n).files)) ends[rel] = await stateOf(absOf(root, rel));
  for (const [rel, r] of Object.entries(readMedia(dir, sid, n))) {
    if (ends[rel]) continue;
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    if (!same(await idOf(abs), r)) ends[rel] = await stateOf(abs);
  }
  save(file, { v: 1, at: Date.now(), ends });
  return true;
}

/** 新的一轮第一次用到这里之前调用：「回到这里」以后轮号会重用，上次同号的备份不能混进来 */
async function dropTurn({ dir, session, turn }) {
  const sid = sidOf(session), n = turnOf(turn);
  await fsp.rm(backupDir(dir, sid, n), { recursive: true, force: true, maxRetries: 3 });
  for (const file of [endFile(dir, sid, n), turnFile(dir, sid, n)]) await fsp.rm(file, { force: true });
}

/** 拍轮前快照时用：这一轮已经备份过的小文件原来的样子 [{ rel, file }]，file 为空 = 原来没有 */
function originals({ dir, session, turn }) {
  const sid = sidOf(session), n = turnOf(turn), bdir = backupDir(dir, sid, n);
  return Object.entries(readBackups(dir, sid, n).files).filter(([, b]) => !b.big)
    .map(([rel, b]) => ({ rel, file: b.absent ? '' : path.join(bdir, String(b.file)) }));
}
/** 这些文件的原样已经写进轮前快照：以后由 Git 恢复（有冲突检查），这里的备份只在 Git 恢复不了时用 */
async function markInSnap({ dir, session, turn, files }) {
  const sid = sidOf(session), n = turnOf(turn), bdir = backupDir(dir, sid, n);
  await serial(bdir, async () => {
    const idx = readBackups(dir, sid, n);
    for (const rel of files) if (idx.files[rel]) idx.files[rel].inSnap = true;
    save(path.join(bdir, 'index.json'), idx);
  });
}

/**
 * 看这一轮的备份和原片该怎么处理，不动文件。
 * @param {{dir:string, root:string, session:string, turn:number, only?:string, keep?:Set<string>, git?:boolean}} o
 *   only：只看这一个文件（按文件撤销）；git：这一轮有完整的 Git 快照，写进快照的文件不归这里管；
 *   keep：没有轮末记录时（旧版本的轮、中途断掉的轮），后面几轮又改过的不动（列进 skipped）
 * @returns {Promise<{todo:object[], conflicts:string[], lost:string[], skipped:string[]}>}
 *   conflicts：这一轮之后又被改过，恢复会盖掉后来的内容
 */
async function plan({ dir, root, session, turn, only = '', keep = new Set(), git = false }) {
  const sid = sidOf(session), n = turnOf(turn), bdir = backupDir(dir, sid, n);
  const out = { todo: [], conflicts: [], lost: [], skipped: [] };
  const ends = readEnds(dir, sid, n);
  const backups = readBackups(dir, sid, n).files;
  const media = readMedia(dir, sid, n);
  for (const rel of new Set([...Object.keys(backups), ...Object.keys(media)])) {
    if (only && rel !== posix(only)) continue;
    const b = backups[rel], r = media[rel];
    if (b?.inSnap && git) continue;
    let abs; try { abs = absOf(root, rel); } catch { continue; }
    const cur = await idOf(abs);
    if (b ? (b.absent ? !cur && !fs.lstatSync(abs, { throwIfNoEntry: false }) : same(cur, b)) : same(cur, r)) continue; // 还是原样
    if (ends) {
      if (!ends[rel]) continue; // 这一轮没动过它，是后来别人改的
      if (b ? (b.absent ? ends[rel].absent : same(ends[rel], b)) : same(ends[rel], r)) continue;
      if (!await matches(abs, cur, ends[rel])) { out.conflicts.push(rel); continue; }
    } else if (keep.has(rel)) { out.skipped.push(rel); continue; }
    const item = { rel, abs, cur, aside: !ends && Boolean(cur) }; // 没有轮末记录，分不清后来改没改过：盖掉之前先把现在的挪到一边
    if (b?.absent) { out.todo.push({ ...item, how: 'remove' }); continue; }
    if (b) {
      const src = path.join(bdir, String(b.file || ''));
      if (/^[0-9a-f]{16}\.bin$/.test(String(b.file)) && fs.existsSync(src)) out.todo.push({ ...item, how: 'copy', src, mtimeMs: b.mtimeMs });
      else out.lost.push(rel);
      continue;
    }
    const lp = r.link ? linkPath(dir, r.link) : '';
    if (lp && (!cur || cur.ino !== r.ino) && same(await idOf(lp), r)) out.todo.push({ ...item, how: 'link', src: lp });
    else out.lost.push(rel); // 就地改写了，或硬链接没建成
  }
  return out;
}

/**
 * 恢复这一轮的单文件备份和大文件（整体存底恢复之后调用）。参数同 plan；这一轮之后又改过的不动，列进 skipped。
 * @returns {Promise<{restored:string[], lost:string[], skipped:string[], aside:string[]}>} aside：盖掉之前挪到一边的文件现在在哪
 */
async function restore(o) {
  const p = await plan(o);
  const out = { restored: [], lost: p.lost, skipped: [...p.skipped, ...p.conflicts], aside: [] };
  if (!p.todo.length) return out;
  const { rec, kept } = await applyBack({ dir: o.dir, session: o.session, items: p.todo });
  out.skipped.push(...kept.map(k => k.path));
  const aside = new Set(p.todo.filter(x => x.aside).map(x => x.rel));
  for (const { rel } of rec.files) {
    out.restored.push(rel);
    if (aside.has(rel)) out.aside.push(path.join(undoDir(rec, o.session), 'old', ...rel.split('/')));
  }
  if (!out.aside.length) await dropUndo({ rec, session: o.session }).catch(() => {});
  return out;
}

// ---------------------------------------------------------------- 「回到这里」：一次退掉好几轮
// Git 快照只管小文件。被截掉的各轮备份从后往前串起来对：现在的样子 = 最后一轮的轮末，每一轮开跑前 = 再前一轮的轮末，
// 对得上才退到最早那一轮开跑前的样子；只算出最终该换成哪一份，中间几轮的样子不落盘。
const sameState = (a, b) => ((!a || a.absent) && (!b || b.absent)) || same(a, b);
const near = (a, b) => Boolean(a && b && !b.absent && a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) <= 2);

/**
 * 算「回到这里」该怎么处理这几轮的大文件和单文件备份，不动文件。
 * @param {{root:string, turns:{dir:string, session:string, turn:number, git?:boolean, changed?:Set<string>}[]}} o
 *   turns：被截掉的轮，从早到晚；git 同 plan；changed：步骤记录里这一轮改过的文件（没有备份的那一轮改过就不能算退到位）
 * @returns {Promise<{rel:string, st:'A'|'M'|'D', big?:boolean, why?:string, noOverwrite?:boolean}[]>}
 *   没有 why 的直接退；有 why 的是冲突，noOverwrite 为真的强行退也退不了。st 是退回时对文件做的事（A 放回来 / M 换掉 / D 去掉）
 */
async function planBack({ root, turns }) {
  const recs = turns.filter((x) => x.dir).map((x) => {
    const sid = sidOf(x.session), n = turnOf(x.turn);
    return { ...x, bdir: backupDir(x.dir, sid, n), backups: readBackups(x.dir, sid, n).files,
      media: readMedia(x.dir, sid, n, null), ends: readEnds(x.dir, sid, n) };
  });
  const names = new Set();
  for (const x of recs) {
    for (const rel of Object.keys(x.backups)) if (startOf(x, rel)) names.add(rel);
    for (const rel of Object.keys(x.media || {})) names.add(rel);
  }
  const out = [];
  let i = 0;
  for (const rel of [...names].sort()) {
    if (++i % 200 === 0) await breathe();
    const item = await chain(root, rel, recs);
    if (item) out.push({ ...item, ...(isBig(recs, rel) && { big: true }) });
  }
  return out;
}
const isBig = (recs, rel) => recs.some((x) => x.media?.[rel] || x.backups[rel]?.big);
/** 这一轮开跑前登记过的原片 */
const mediaOf = ({ dir, session, turn }) => Object.keys(readMedia(dir, sidOf(session), turnOf(turn)));
// 这一轮开跑前它的样子和那份内容在哪；没记过返回 null。写进 Git 快照的由 Git 管
function startOf(x, rel) {
  const b = x.backups[rel], r = x.media?.[rel];
  if (b) return b.inSnap && x.git ? null : { rec: b.absent ? null : b, at: b.absent ? '' : path.join(x.bdir, String(b.file || '')), copy: true };
  return r ? { rec: r, at: r.link ? linkPath(x.dir, r.link) : '' } : null;
}
async function chain(root, rel, recs) {
  let abs; try { abs = absOf(root, rel); } catch { return null; }
  const cur = await idOf(abs);
  const bigOne = isBig(recs, rel);
  let sim = { rec: cur, at: abs, live: true }, touched = false, guess = false, missed = false, why = '', later = 0;
  for (const x of [...recs].reverse()) {
    const start = startOf(x, rel);
    if (!start) {
      if (bigOne && x.media) { // 那一轮开跑时清单里没有它：是那一轮或之后才出现的
        if (sim.rec) why ||= '这几轮里或之后又新出现过，分不清是谁放的';
        sim = { rec: null, at: '' }; guess = true; later = x.turn;
      } else if (x.changed?.has(rel)) missed = true;
      continue;
    }
    if (x.ends) {
      const end = x.ends[rel];
      if (!end || sameState(end, start.rec)) continue; // 这一轮没动过它
      if (!await matches(sim.at, sim.rec, end) && !(!sim.live && near(sim.rec, end))) {
        why ||= sim.live ? '这一轮之后被别处改过' : `第 ${later} 轮和第 ${x.turn} 轮之间被别处改过`;
      }
    } else if (sameState(sim.rec, start.rec)) continue; // 没有轮末记录（中途断掉的轮）：不一样就当这一轮改的，换下来的那份找得回
    sim = start; touched = true; guess = false; missed = false; later = x.turn;
  }
  if (!touched && !guess) return null;
  const want = sim.rec;
  if (!cur && fs.lstatSync(abs, { throwIfNoEntry: false })) return { rel, st: 'M', why: '目标路径不是普通文件', noOverwrite: true };
  if (sameState(cur, want) || near(cur, want)) return null; // 已经是那时的样子
  const st = !cur ? 'A' : want ? 'M' : 'D';
  const no = (text) => ({ rel, st, why: text, noOverwrite: true });
  if (guess) return no('这几轮里新出现的大文件，不自动删');
  if (missed) return no('有一轮没记下它原来的样子');
  if (want) {
    const have = sim.at ? await idOf(sim.at) : null;
    if (sim.copy ? !/^[0-9a-f]{16}\.bin$/.test(path.basename(sim.at)) || have?.size !== want.size : !same(have, want)) return no('原片被直接改写，或没能留下原样，恢复不了');
  }
  return { rel, st, ...(why && { why }), abs, cur, how: !want ? 'remove' : sim.copy ? 'copy' : 'link', src: sim.at, mtimeMs: want?.mtimeMs };
}

const undoDir = (rec, session) => {
  if (!/^[0-9a-f]{12}$/.test(String(rec.id))) throw Error('找回记录无效');
  return path.join(rec.dir, 'files', sidOf(session), 'undo-' + rec.id);
};
async function moveTo(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await fsp.rename(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    try { await fsp.copyFile(from, to); await fsp.rm(from); } catch (err) { await fsp.rm(to, { force: true }).catch(() => {}); throw err; }
  }
}
async function linkBack(src, abs) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = abs + '.loop-restore-' + crypto.randomUUID().slice(0, 8);
  try {
    await fsp.link(src, tmp); // 硬链接回原位：瞬间，内容就是原来那份
    await fsp.rm(abs, { force: true });
    await fsp.rename(tmp, abs);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

/**
 * 照 planBack 的结果换文件。现在的那份先挪到 files/<会话>/undo-<编号>/old/，不删；中途出错全部换回去再抛出。
 * @returns {Promise<{rec:{dir:string,id:string,files:object[]}, kept:{path:string,why:string}[]}>} rec 存进会话的找回记录
 */
async function applyBack({ dir, session, items }) {
  const rec = { dir, id: crypto.randomUUID().replace(/-/g, '').slice(0, 12), files: [] }, kept = [];
  const base = undoDir(rec, session);
  try {
    for (const { rel, abs, cur, how, src, mtimeMs } of items) {
      const now = await idOf(abs);
      if (now || cur ? !same(now, cur) : fs.lstatSync(abs, { throwIfNoEntry: false })) { kept.push({ path: rel, why: '刚被别处改过' }); continue; }
      if (now) await moveTo(abs, path.join(base, 'old', ...rel.split('/')));
      const f = { rel, had: Boolean(now), after: null };
      rec.files.push(f);
      if (how === 'copy') {
        await putBack(src, abs);
        await fsp.utimes(abs, new Date(), new Date(mtimeMs)).catch(() => { /* 只影响以后比对 */ });
      } else if (how === 'link') await linkBack(src, abs);
      f.after = await idOf(abs);
    }
  } catch (e) {
    const left = await cancelBack({ root: null, rec, session, items });
    if (left.length) {
      e.message += leftText(left, base);
      e.rollback = { ok: false, failed: left.map(path => ({ path, why: '备份未能换回' })), backupDir: path.join(base, 'old') };
    }
    throw e;
  }
  return { rec, kept };
}
const leftText = (left, base) => `；${left.length} 个文件没能换回去（${left.slice(0, 3).join('、')}），换下来的在 ${path.join(base, 'old')}`;

/** 刚换完就要取消（后面的步骤没成）：换回去，返回没换成的 */
async function cancelBack({ root, rec, session, items = [] }) {
  const base = undoDir(rec, session), left = [];
  for (const f of [...rec.files].reverse()) {
    try {
      const abs = root ? absOf(root, f.rel) : items.find((x) => x.rel === f.rel).abs;
      const current = await idOf(abs);
      if (current ? !same(current, f.after) : f.after || fs.lstatSync(abs, { throwIfNoEntry: false })) {
        left.push(f.rel);
        continue;
      }
      if (current) await fsp.rm(abs);
      if (f.had) await moveTo(path.join(base, 'old', ...f.rel.split('/')), abs);
    } catch { left.push(f.rel); }
  }
  if (!left.length) await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
  return left;
}

/**
 * 「找回上次撤回前的文件」：换下来的那份放回去。退回以后又被改过的不动；撤回前没有的不删（多半是刚恢复的原片）。
 * 被换下的原片挪到 orig/ 留着，不删。
 * @returns {Promise<{files:{path:string,action:string}[], kept:{path:string,why:string}[], left:object[], aside:string}>}
 *   aside：原片挪到了哪；left：没换成但换下来的那份还在的（正被占用、那块盘没接上），找回记录要给它们留着，好再点一次
 */
async function undoBack({ root, rec, session }) {
  const base = undoDir(rec, session), out = { files: [], kept: [], left: [], aside: '' };
  const keep = (rel, why) => out.kept.push({ path: rel, why });
  for (const f of rec.files) {
    let abs; try { abs = absOf(root, f.rel); } catch { continue; }
    const cur = await idOf(abs), old = path.join(base, 'old', ...f.rel.split('/')), orig = path.join(base, 'orig', ...f.rel.split('/'));
    if (!sameState(cur, f.after) && !near(cur, f.after)) { keep(f.rel, '撤回后又被别处改过'); continue; }
    if (!f.had) { if (cur) keep(f.rel, '撤回前没有这个文件，留着没删'); continue; }
    if (!await idOf(old)) {
      const off = !fs.existsSync(rec.dir);
      if (off) out.left.push(f);
      keep(f.rel, off ? '换下来的那份现在读不到，存底的盘可能没接上，接好后可以再点一次找回' : '换下来的那份不在了');
      continue;
    }
    let moved = false;
    try {
      if (cur) { await moveTo(abs, orig); moved = true; }
      await moveTo(old, abs);
    } catch (e) {
      if (moved) await moveTo(orig, abs).catch(() => { /* 原片还在 orig 里 */ });
      out.left.push(f);
      keep(f.rel, /^(?:EBUSY|EPERM|EACCES)$/.test(e.code) ? '正被别的程序占用，关掉后可以再点一次找回' : '没换成：' + (e.code || e.message) + '，可以再点一次找回');
      continue;
    }
    if (moved) out.aside = path.join(base, 'orig');
    out.files.push({ path: f.rel, action: 'restored' });
  }
  return out;
}

/** 这份找回记录被后一次撤回顶掉了：删掉换下来的那些（orig/ 里的原片不删） */
async function dropUndo({ rec, session }) {
  await fsp.rm(path.join(undoDir(rec, session), 'old'), { recursive: true, force: true, maxRetries: 3 });
}

/** 这一轮有没有可用的兜底（单文件备份或大文件记录） */
function hasTurn({ dir, session, turn }) {
  try {
    const sid = sidOf(session), n = turnOf(turn);
    return fs.existsSync(turnFile(dir, sid, n)) || fs.existsSync(path.join(backupDir(dir, sid, n), 'index.json'));
  } catch { return false; }
}

/**
 * 清理：alive(sid) 为假的会话记录和备份删掉；没人再用的旧硬链接删掉（原文件被换掉、旧版本只剩已删会话在用）。
 */
async function gc(dir, { alive } = {}) {
  const used = new Set();
  for (const r of Object.values(readManifest(dir).files)) if (r?.link) used.add(r.link);
  const turnsDir = path.join(dir, 'turns');
  let sids = [];
  try { sids = await fsp.readdir(turnsDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const sid of sids) {
    if (!SID_RE.test(sid)) continue;
    if (alive && !alive(sid)) { await dropSession({ dir, session: sid }); continue; }
    const names = await fsp.readdir(path.join(turnsDir, sid));
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      for (const r of Object.values(readIndex(path.join(turnsDir, sid, name), '轮前原片记录').files)) if (r.link) used.add(r.link);
    }
  }
  let links = [];
  try { links = await fsp.readdir(path.join(dir, 'links')); } catch { return 0; }
  let removed = 0;
  for (const name of links) {
    if (used.has(name)) continue;
    await fsp.rm(path.join(dir, 'links', name), { force: true }).then(() => { removed++; }, () => {});
  }
  return removed;
}

/** 会话删了：它的记录和单文件备份一起删（硬链接留给 gc 按有没有人用来删） */
async function dropSession({ dir, session }) {
  const sid = sidOf(session);
  await fsp.rm(path.join(dir, 'turns', sid), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  await fsp.rm(path.join(dir, 'files', sid), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

module.exports = { dirFor, watch, compare, backupFile, seal, dropTurn, originals, markInSnap, plan, restore, planBack, mediaOf, applyBack, cancelBack, undoBack, dropUndo, hasTurn, gc, dropSession, readManifest, idOf };
