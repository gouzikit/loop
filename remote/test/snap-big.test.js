'use strict';
// 存底不卡对话 J3 / J4 / F2：大文件硬链接兜底、按文件记原样、视频文件夹迁到外置存底
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const snapBig = require('../snap-big.js');
const snapStore = require('../snap-store.js');
const codeBase = require('../code-base.js');

function safeBase(input) {
  const base = fs.realpathSync(input);
  assert.doesNotMatch(base, /(?:^|[\\/])AppData(?:[\\/]|$)/i, '快照测试目录不能位于 AppData，请指定独立 VPSC_TEST_TMP');
  for (let p = base;; p = path.dirname(p)) {
    assert.ok(!fs.lstatSync(path.join(p, '.git'), { throwIfNoEntry: false }), '快照测试目录位于 Git 仓库，请指定独立 VPSC_TEST_TMP');
    if (path.dirname(p) === p) return base;
  }
}
function externalBig(f, store) {
  assert.equal(store.kind, 'ext', '测试需要外置存底');
  const base = fs.realpathSync(f.stores), dir = snapBig.dirFor(store.gitDir, true);
  assert.equal(path.dirname(base), f.root, '外置存底必须在本次测试根目录内');
  for (const target of [store.gitDir, dir]) {
    const rel = path.relative(base, target);
    assert.ok(rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..', '目标越出测试存底目录');
    for (let p = target; p !== base; p = path.dirname(p)) {
      assert.ok(!fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(), '测试存底路径包含链接');
      assert.notEqual(path.dirname(p), p, '目标不在测试根目录中');
    }
  }
  return dir;
}
function mkTemp(t, prefix = 'snap-big-') {
  // 放 VPSC_TEST_TMP（G 盘测试目录）；硬链接要求存底和文件夹同盘，这里两者都在同一个临时目录下
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(safeBase(base), prefix)));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
function folder(t) {
  const root = mkTemp(t);
  const work = path.join(root, '宣传 视频'), stores = path.join(root, 'stores'), data = path.join(root, 'data'), big = path.join(root, 'stores', 'x', 'big');
  for (const d of [path.join(work, '素材'), stores, data]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(work, '素材', 'a.mp4'), Buffer.alloc(64 * 1024, 1));
  fs.writeFileSync(path.join(work, '素材', 'b.mov'), Buffer.alloc(32 * 1024, 2));
  fs.writeFileSync(path.join(work, '素材', 'c.mp4'), Buffer.alloc(16 * 1024, 3));
  fs.writeFileSync(path.join(work, '脚本.txt'), '第3集\n');
  return { root, work, stores, data, big };
}
const read = (f, rel) => fs.readFileSync(path.join(f.work, ...rel.split('/')));
const BIG = ['素材/a.mp4', '素材/b.mov', '素材/c.mp4'];

test('硬链接兜底：删掉、改名覆盖的能恢复（逐字节一致）；就地改写报不能恢复并列出', async (t) => {
  const f = folder(t);
  const before = Object.fromEntries(BIG.map((rel) => [rel, read(f, rel)]));
  const g = await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-1', turn: 1 });
  assert.equal(g.linked, true, '同盘建得了硬链接');
  assert.equal(fs.readdirSync(path.join(f.big, 'links')).length, 3);
  // 删掉 a；写新文件再改名覆盖 b；就地改写 c
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  fs.writeFileSync(path.join(f.work, '素材', 'b.tmp'), 'new-b');
  fs.renameSync(path.join(f.work, '素材', 'b.tmp'), path.join(f.work, '素材', 'b.mov'));
  const fd = fs.openSync(path.join(f.work, '素材', 'c.mp4'), 'r+');
  fs.writeSync(fd, Buffer.from('XXXX'), 0, 4, 0);
  fs.closeSync(fd);
  const changed = g.release();
  assert.deepEqual(changed.sort(), [...BIG].sort());
  assert.deepEqual(g.report.restorable.sort(), ['素材/a.mp4', '素材/b.mov']);
  assert.deepEqual(g.report.lost, ['素材/c.mp4']);

  const r = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 1 });
  assert.deepEqual(r.restored.sort(), ['素材/a.mp4', '素材/b.mov']);
  assert.deepEqual(r.lost, ['素材/c.mp4']);
  assert.ok(read(f, '素材/a.mp4').equals(before['素材/a.mp4']), 'a 恢复了');
  assert.ok(read(f, '素材/b.mov').equals(before['素材/b.mov']), 'b 恢复了');
  assert.equal(read(f, '素材/c.mp4').subarray(0, 4).toString(), 'XXXX', 'c 恢复不了，原样留着');
  assert.equal(fs.readdirSync(path.join(f.work, '素材')).some((n) => n.includes('.loop-restore-')), false, '不留临时文件');
});

test('不在同一块盘（建不了硬链接）：不建，清单里标注原因；删掉的报不能恢复', async (t) => {
  const f = folder(t);
  const link = async () => { throw Object.assign(Error('cross-device'), { code: 'EXDEV' }); };
  const g = await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-1', turn: 1, link });
  assert.equal(g.linked, false);
  assert.match(g.why, /不在同一块盘/);
  const man = snapBig.readManifest(f.big);
  assert.equal(man.linked, false);
  assert.match(man.why, /不在同一块盘/);
  assert.equal(fs.readdirSync(path.join(f.big, 'links')).length, 0);
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  g.release();
  assert.deepEqual(g.report.lost, ['素材/a.mp4']);
});

test('按文件记原样：改之前复制一份 / 原来没有的记下；恢复时写回、删掉新建的；后面几轮改过的不动', async (t) => {
  const f = folder(t);
  const orig = read(f, '素材/c.mp4');
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '素材/c.mp4', session: 'cs-1', turn: 2, big: true });
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '新建.txt', session: 'cs-1', turn: 2 });
  await snapBig.backupFile({ dir: f.big, root: f.work, rel: '脚本.txt', session: 'cs-1', turn: 2 });
  const again = await snapBig.backupFile({ dir: f.big, root: f.work, rel: '素材/c.mp4', session: 'cs-1', turn: 2, big: true });
  assert.equal(again.already, true, '同一轮同一个文件只记第一次');
  assert.equal(snapBig.hasTurn({ dir: f.big, session: 'cs-1', turn: 2 }), true);
  // 就地改写大文件、新建文件、改小文件
  fs.writeFileSync(path.join(f.work, '素材', 'c.mp4'), 'rewritten');
  fs.writeFileSync(path.join(f.work, '新建.txt'), 'new');
  fs.writeFileSync(path.join(f.work, '脚本.txt'), '改了\n');
  const r = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 2, keep: new Set(['脚本.txt']) });
  assert.deepEqual(r.restored.sort(), ['新建.txt', '素材/c.mp4'].sort());
  assert.deepEqual(r.skipped, ['脚本.txt'], '后面几轮又改过的不动');
  assert.ok(read(f, '素材/c.mp4').equals(orig), '就地改写的大文件靠完整复制恢复了');
  assert.equal(fs.existsSync(path.join(f.work, '新建.txt')), false, '这一轮新建的删掉');
  assert.equal(read(f, '脚本.txt').toString(), '改了\n');
  // 只恢复一个文件
  fs.writeFileSync(path.join(f.work, '素材', 'c.mp4'), 'again');
  const one = await snapBig.restore({ dir: f.big, root: f.work, session: 'cs-1', turn: 2, only: '素材/c.mp4' });
  assert.deepEqual(one.restored, ['素材/c.mp4']);
  assert.ok(read(f, '素材/c.mp4').equals(orig));
  await assert.rejects(snapBig.backupFile({ dir: f.big, root: f.work, rel: '../x', session: 'cs-1', turn: 2 }), /路径无效/);
  await assert.rejects(snapBig.backupFile({ dir: f.big, root: f.work, rel: 'a', session: '../x', turn: 2 }), /会话编号无效/);
});

test('清理：原片被换掉后，只有已删会话还在用的旧硬链接删掉，给新文件建新的', async (t) => {
  const f = folder(t);
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-old', turn: 1 });
  const oldIno = snapBig.readManifest(f.big).files['素材/a.mp4'].link;
  // 原片被替换（文件编号变了）
  fs.rmSync(path.join(f.work, '素材', 'a.mp4'));
  fs.writeFileSync(path.join(f.work, '素材', 'a.mp4'), Buffer.alloc(1000, 9));
  // 旧会话还在：旧版本留着
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-new', turn: 1, alive: () => true });
  const links = () => fs.readdirSync(path.join(f.big, 'links'));
  assert.ok(links().includes(oldIno), '还有会话在用旧版本');
  const newIno = snapBig.readManifest(f.big).files['素材/a.mp4'].link;
  assert.notEqual(newIno, oldIno);
  assert.ok(links().includes(newIno));
  // 旧会话删了：旧硬链接和它的记录一起清掉
  await snapBig.watch({ dir: f.big, root: f.work, files: BIG, session: 'cs-new', turn: 2, alive: (sid) => sid === 'cs-new' });
  assert.equal(links().includes(oldIno), false);
  assert.equal(links().length, 3);
  assert.equal(fs.existsSync(path.join(f.big, 'turns', 'cs-old')), false);
});

test('视频文件夹迁到外置存底（F2）：文件夹里不建 .git，标记和 exclude 记在存底里，大文件建好硬链接', async (t) => {
  const f = folder(t);
  // 以音视频为主（media 占一半以上）才认成视频文件夹
  const r = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(r.hybrid, true);
  assert.equal(r.store.kind, 'ext');
  assert.equal(fs.existsSync(path.join(f.work, '.git')), false, '文件夹里没有 .git');
  const meta = snapStore.readMeta(r.store);
  assert.equal(meta.hybrid, true, '混合标记记在存底 meta 里');
  const exclude = fs.readFileSync(path.join(r.store.gitDir, 'info', 'exclude'), 'utf8');
  assert.ok(exclude.includes('/素材/a.mp4') && exclude.includes('/输出/'), exclude);
  const files = cp.execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files'], { cwd: f.work, env: snapStore.gitOpts(r.store).env, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(files, ['脚本.txt'], '只有小文件进存底');
  const bigDir = externalBig(f, r.store);
  assert.equal(snapBig.readManifest(bigDir).linked, true);
  assert.equal(fs.readdirSync(path.join(bigDir, 'links')).length, 3, '每个原片一个硬链接');
  const again = await codeBase.ensureLocal(f.work, f.data, undefined, { ext: true, storeRoot: f.stores });
  assert.equal(again.existing, true);
  assert.equal(again.hybrid, true, '第二次也认得出是视频文件夹');
  // 文件夹里已有的旧混合存底照认：不建外置存底
  const g = folder(t);
  cp.execFileSync('git', ['init', '-q'], { cwd: g.work });
  fs.writeFileSync(path.join(g.work, '.git', 'loop-hybrid'), 'v1\n');
  const old = await codeBase.ensureLocal(g.work, g.data, undefined, { ext: true, storeRoot: g.stores });
  assert.equal(old.hybrid, true);
  assert.equal(old.store, undefined, '旧存底不搬');
});

test('外置存底建到一半失败：存底期间按文件记的原样（big/）留着', async (t) => {
  const f = folder(t);
  const store = await snapStore.resolve(f.work, { dataDir: f.data, storeRoot: f.stores });
  const dir = externalBig(f, store);
  await snapBig.backupFile({ dir, root: f.work, rel: '脚本.txt', session: 'cs-1', turn: 1 });
  const run = async (args) => { if (args[0] === 'init') throw Error('坏了'); return Buffer.from(''); };
  await assert.rejects(snapStore.create(store, { run }), /存底失败/);
  assert.equal(fs.existsSync(store.gitDir), false, '半截仓库删了');
  assert.equal(snapBig.hasTurn({ dir, session: 'cs-1', turn: 1 }), true, '备份还在');
});

test('快照测试拒绝仓库内、AppData 和非外置路径，不写 big 目录', t => {
  const f = folder(t);
  const app = path.join(f.root, 'AppData');
  fs.mkdirSync(app);
  assert.throws(() => safeBase(app), /AppData/);
  fs.writeFileSync(path.join(f.root, '.git'), 'gitdir: elsewhere');
  assert.throws(() => safeBase(f.work), /Git/);
  const gitDir = path.join(f.root, 'other.git');
  assert.throws(() => externalBig(f, { kind: 'git', gitDir }), /外置/);
  assert.throws(() => externalBig(f, { kind: 'ext', gitDir }), /越出/);
  assert.equal(fs.existsSync(path.join(f.root, 'big')), false);
});

// ---------------------------------------------------------------- A1：撤销前比对轮末的样子
const swap = (f, rel, text) => { const p = path.join(f.work, ...rel.split('/')); fs.writeFileSync(p + '.new', text); fs.renameSync(p + '.new', p); };
const at = (f, turn, extra) => ({ dir: f.big, root: f.work, session: 'cs-1', turn, ...extra });
for (const code of ['EBUSY', 'EACCES']) test('读取原件失败不记 absent，重试仍能恢复 ' + code, async t => {
  const f = folder(t), rel = 'exists.txt', abs = path.join(f.work, rel);
  fs.writeFileSync(abs, 'old');
  const stat = fs.promises.lstat;
  const spy = t.mock.method(fs.promises, 'lstat', (file, ...args) => {
    if (file === abs) throw Object.assign(Error('故障'), { code });
    return stat(file, ...args);
  });
  await assert.rejects(snapBig.backupFile(at(f, 1, { rel })), { code });
  spy.mock.restore();
  assert.equal(snapBig.hasTurn(at(f, 1)), false);
  const result = await snapBig.backupFile(at(f, 1, { rel }));
  assert.equal(result.bytes, 3);
  swap(f, rel, 'new-value');
  await snapBig.seal(at(f, 1));
  await snapBig.restore(at(f, 1));
  assert.equal(read(f, rel).toString(), 'old');
});

test('单文件备份恢复写回第二项时失败，第一项也要换回轮末原件', async t => {
  const f = folder(t);
  for (const rel of ['one.txt', 'two.txt']) {
    fs.writeFileSync(path.join(f.work, rel), 'old');
    await snapBig.backupFile(at(f, 1, { rel }));
    swap(f, rel, 'new-' + rel);
  }
  await snapBig.seal(at(f, 1));
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', (from, to, ...args) => {
    if (to.includes('two.txt.loop-restore-')) throw Object.assign(Error('权限'), { code: 'EACCES' });
    return copy(from, to, ...args);
  });
  await assert.rejects(snapBig.restore(at(f, 1)), { code: 'EACCES' });
  for (const rel of ['one.txt', 'two.txt']) assert.equal(read(f, rel).toString(), 'new-' + rel);
});


test('清单损坏时禁止垃圾清理和备份覆盖，原片与索引原件都保留', async t => {
  const f = folder(t), dir = f.big;
  const manifest = path.join(dir, 'manifest.json'), link = path.join(dir, 'links', 'previous');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.writeFileSync(link, 'old');
  fs.writeFileSync(manifest, '{"v":1');
  await assert.rejects(snapBig.gc(dir), /大文件清单格式损坏/);
  await assert.rejects(snapBig.watch({ dir, root: f.work, files: [] }), /大文件清单格式损坏/);
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"v":1');
  assert.equal(fs.readFileSync(link, 'utf8'), 'old');
  const file = path.join(dir, 'files', 'cs-1', '1', 'index.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '[]');
  await assert.rejects(snapBig.backupFile(at(f, 1, { rel: '脚本.txt' })), /备份清单格式损坏/);
  assert.equal(fs.readFileSync(file, 'utf8'), '[]');
});


async function turnOf2(f, turn, change) {
  await snapBig.watch({ ...at(f, turn), files: BIG });
  await change();
  await snapBig.seal(at(f, turn));
}

test('轮末记录：后来又换过的原片报冲突；这一轮没动、后来别人改的不碰；从后往前逐轮撤销能一直退回去', async (t) => {
  const f = folder(t), orig = read(f, '素材/a.mp4');
  await turnOf2(f, 1, () => swap(f, '素材/a.mp4', '第一次剪辑'));
  await turnOf2(f, 2, () => swap(f, '素材/a.mp4', '第二次剪辑，长一点'));
  swap(f, '素材/b.mov', '用户自己换的');
  assert.deepEqual((await snapBig.plan(at(f, 1))).conflicts, ['素材/a.mp4']);
  const none = await snapBig.restore(at(f, 1));
  assert.deepEqual([none.restored, none.skipped], [[], ['素材/a.mp4']]);
  assert.deepEqual((await snapBig.restore(at(f, 2))).restored, ['素材/a.mp4']);
  assert.equal(read(f, '素材/a.mp4').toString(), '第一次剪辑');
  assert.deepEqual((await snapBig.restore(at(f, 1))).restored, ['素材/a.mp4']);
  assert.ok(read(f, '素材/a.mp4').equals(orig));
  assert.equal(read(f, '素材/b.mov').toString(), '用户自己换的');
});

test('就地改写的大文件靠完整复制恢复后，前一轮照样能接着撤销', async (t) => {
  const f = folder(t), orig = read(f, '素材/c.mp4'), file = path.join(f.work, '素材', 'c.mp4');
  for (const [n, text] of [[1, '改一'], [2, '改二，更长']]) {
    await turnOf2(f, n, async () => { await snapBig.backupFile({ ...at(f, n), rel: '素材/c.mp4', big: true }); fs.writeFileSync(file, text); });
  }
  assert.deepEqual((await snapBig.restore(at(f, 2))).restored, ['素材/c.mp4']);
  assert.deepEqual((await snapBig.restore(at(f, 1))).restored, ['素材/c.mp4']);
  assert.ok(read(f, '素材/c.mp4').equals(orig));
});

test('这一轮新建的文件：用户补了内容就报冲突、不删；只是修改时间变了照样能撤销', async (t) => {
  const f = folder(t), file = path.join(f.work, '新.txt');
  await snapBig.backupFile({ ...at(f, 1), rel: '新.txt' });
  fs.writeFileSync(file, 'AI 写的');
  await snapBig.seal(at(f, 1));
  fs.writeFileSync(file, 'AI 写的，用户补的');
  assert.deepEqual((await snapBig.plan(at(f, 1))).conflicts, ['新.txt']);
  fs.writeFileSync(file, 'AI 写的');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual((await snapBig.restore(at(f, 1))).restored, ['新.txt']);
  assert.equal(fs.existsSync(file), false);
});

test('没有轮末记录（旧版本的轮、中途断掉的轮）：照旧恢复，盖掉的先挪到一边；同号的旧备份能清掉', async (t) => {
  const f = folder(t);
  await snapBig.backupFile({ ...at(f, 1), rel: '脚本.txt' });
  fs.writeFileSync(path.join(f.work, '脚本.txt'), '后来的内容');
  const r = await snapBig.restore(at(f, 1));
  assert.deepEqual(r.restored, ['脚本.txt']);
  assert.equal(read(f, '脚本.txt').toString(), '第3集\n');
  assert.equal(r.aside.length, 1);
  assert.equal(fs.readFileSync(r.aside[0], 'utf8'), '后来的内容');
  await snapBig.dropTurn(at(f, 1));
  assert.equal(snapBig.hasTurn(at(f, 1)), false);
});

// ---- 「回到这里」：好几轮一起退 ----
const back = (f, ...turns) => ({ root: f.work, turns: turns.map((n) => at(f, n)) });
const doBack = (f, items) => snapBig.applyBack({ dir: f.big, session: 'cs-1', items });
const mapOf = (list) => Object.fromEntries(list.map((x) => [x.rel, x.why ? [x.st, x.why] : [x.st]]));

test('回到这里：几轮连着退到最早那一轮之前；换下来的能找回，找回时原片不删', async (t) => {
  const f = folder(t), a = read(f, '素材/a.mp4'), b = read(f, '素材/b.mov');
  await turnOf2(f, 1, () => { swap(f, '素材/a.mp4', '第一次剪辑'); fs.rmSync(path.join(f.work, '素材', 'b.mov')); });
  await turnOf2(f, 2, () => swap(f, '素材/a.mp4', '第二次剪辑，长一点'));
  const items = await snapBig.planBack(back(f, 1, 2));
  assert.deepEqual(mapOf(items), { '素材/a.mp4': ['M'], '素材/b.mov': ['A'] });
  assert.equal(read(f, '素材/a.mp4').toString(), '第二次剪辑，长一点', '只算不动');
  const { rec, kept } = await doBack(f, items);
  assert.deepEqual(kept, []);
  assert.ok(read(f, '素材/a.mp4').equals(a) && read(f, '素材/b.mov').equals(b), '直接回到第 1 轮之前');
  assert.deepEqual(await snapBig.planBack(back(f, 1, 2)), [], '已经是那时的样子，没有要做的');
  // 轮号重用会清同号备份，找回仍然有效
  await snapBig.dropTurn(at(f, 1)); await snapBig.dropTurn(at(f, 2));
  const u = await snapBig.undoBack({ root: f.work, rec, session: 'cs-1' });
  assert.deepEqual(u.files, [{ path: '素材/a.mp4', action: 'restored' }]);
  assert.deepEqual(u.kept.map((x) => x.path), ['素材/b.mov'], '撤回前被删掉的原片不再删一次');
  assert.equal(read(f, '素材/a.mp4').toString(), '第二次剪辑，长一点');
  assert.ok(read(f, '素材/b.mov').equals(b));
  assert.ok(fs.readFileSync(path.join(u.aside, '素材', 'a.mp4')).equals(a), '换下来的原片留着');
});

test('回到这里：之后或两轮之间被别处改过算冲突，强行退也找得回；就地改写的退不了；没动过的不碰', async (t) => {
  const f = folder(t), a = read(f, '素材/a.mp4');
  await turnOf2(f, 1, () => { swap(f, '素材/a.mp4', '剪辑'); fs.writeFileSync(path.join(f.work, '素材', 'c.mp4'), '就地改写'); });
  swap(f, '素材/a.mp4', '用户改的');
  swap(f, '素材/b.mov', '用户自己换的');
  await turnOf2(f, 2, () => {});
  let items = await snapBig.planBack(back(f, 1, 2));
  assert.deepEqual(mapOf(items), { '素材/a.mp4': ['M', '这一轮之后被别处改过'], '素材/c.mp4': ['M', '原片被直接改写，或没能留下原样，恢复不了'] });
  assert.equal(items.find((x) => x.rel === '素材/c.mp4').noOverwrite, true);
  await turnOf2(f, 3, () => swap(f, '素材/a.mp4', '第三轮剪辑'));
  items = (await snapBig.planBack(back(f, 1, 2, 3))).filter((x) => !x.noOverwrite);
  assert.deepEqual(mapOf(items), { '素材/a.mp4': ['M', '第 3 轮和第 1 轮之间被别处改过'] });
  const { rec } = await doBack(f, items);
  assert.ok(read(f, '素材/a.mp4').equals(a));
  assert.equal(read(f, '素材/b.mov').toString(), '用户自己换的');
  fs.appendFileSync(path.join(f.work, '素材', 'a.mp4'), '又改');
  const u = await snapBig.undoBack({ root: f.work, rec, session: 'cs-1' });
  assert.deepEqual([u.files, u.kept], [[], [{ path: '素材/a.mp4', why: '撤回后又被别处改过' }]]);
});

test('回到这里：中途新出现的大文件不自动删；有一轮没记下原样的不算退到位', async (t) => {
  const f = folder(t), v = path.join(f.work, '素材', '新.mp4');
  await turnOf2(f, 1, () => fs.writeFileSync(v, 'AI 新做的'));
  await snapBig.watch({ ...at(f, 2), files: [...BIG, '素材/新.mp4'] });
  swap(f, '素材/新.mp4', 'AI 又改了');
  await snapBig.backupFile({ ...at(f, 2), rel: '脚本.txt' });
  fs.writeFileSync(path.join(f.work, '脚本.txt'), '第二轮写的');
  await snapBig.seal(at(f, 2));
  const o = back(f, 1, 2);
  o.turns[0].changed = new Set(['脚本.txt']);
  const items = await snapBig.planBack(o);
  assert.deepEqual(items.map((x) => [x.rel, x.why, x.noOverwrite]), [
    ['素材/新.mp4', '这几轮里新出现的大文件，不自动删', true], ['脚本.txt', '有一轮没记下它原来的样子', true],
  ].sort((x, y) => (x[0] < y[0] ? -1 : 1)));
});

test('回到这里：换到一半失败全部换回去，不留半截', async (t) => {
  const f = folder(t);
  await turnOf2(f, 1, () => { swap(f, '素材/a.mp4', '剪辑 a'); swap(f, '素材/b.mov', '剪辑 b'); });
  const items = await snapBig.planBack(back(f, 1));
  const link = fs.promises.link;
  let n = 0;
  t.mock.method(fs.promises, 'link', async (...a) => { if (++n === 2) throw Object.assign(Error('EPERM'), { code: 'EPERM' }); return link(...a); });
  await assert.rejects(doBack(f, items), /EPERM/);
  assert.equal(read(f, '素材/a.mp4').toString(), '剪辑 a');
  assert.equal(read(f, '素材/b.mov').toString(), '剪辑 b');
  assert.equal(fs.readdirSync(path.join(f.big, 'files', 'cs-1')).filter((x) => x.startsWith('undo-')).length, 0);
});
