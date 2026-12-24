'use strict';
// 自带 Git 的项目用常驻索引拍快照（K）：结果和原来的做法逐一相等；不动用户的索引和引用；太大的文件夹只跳过它自己
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codeView = require('../code-view.js');
const shadow = require('../snap-shadow.js');

const SID = 'cssnapshadow1';
const WIN = process.platform === 'win32';
function mkTemp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snap-shadow-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
const g = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (root, files) => {
  for (const [n, v] of Object.entries(files)) {
    const f = path.join(root, ...n.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, v);
  }
};
function repo(t, files = { 'a.txt': 'a\n', 'src/b.txt': 'b\n' }) {
  const dir = mkTemp(t);
  g(dir, 'init', '-q');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['core.autocrlf', 'false']]) g(dir, 'config', k, v);
  put(dir, files);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  return dir;
}
const list = (dir, tree) => g(dir, '-c', 'core.quotepath=false', 'ls-tree', '-r', tree).split('\n').filter(Boolean);
// 两种做法各拍一次，树要一样。how：常驻索引那次实际走的哪条路
async function both(root, { want = 'shadow', ...opts } = {}) {
  let how = '', why = '';
  const spawned = [];
  const quick = await codeView.snapshotTree(root, { ...opts, onSnapPath: (h, w) => { how = h; why = w; }, onGitSpawn: (a) => spawned.push(a.join(' ')) });
  const plain = await codeView.snapshotTree(root, { ...opts, shadow: false, sessionId: 'cs' + Math.random().toString(36).slice(2, 12) });
  if (quick.tree !== plain.tree) assert.deepEqual(list(root, quick.tree), list(root, plain.tree), '两种做法的内容不一样');
  assert.equal(quick.tree, plain.tree);
  assert.equal(how, want, '走的路不对：' + why);
  return { tree: quick.tree, spawned, why };
}
const ready = async (root) => { const r = await shadow.refresh(root, { low: false }); assert.deepEqual(r, { refreshed: true, built: true }); };

test('各种情况下常驻索引拍出来的和原来的做法逐一相等；用户的索引、引用、配置不变', async (t) => {
  const dir = repo(t, {
    'a.txt': 'a\n', 'crlf.txt': 'one\r\ntwo\r\n', 'src/b.txt': 'b\n', 'gone.txt': 'x', 'dir/file': '1',
    'keep/tracked.log': 'log', 'run.sh': '#!/bin/sh\n', '中文 名.txt': '内容', '.gitattributes': '*.txt text=auto\n',
  });
  g(dir, 'update-index', '--chmod=+x', 'run.sh');
  if (!WIN) fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  g(dir, 'commit', '-qm', 'x');
  put(dir, { '.gitignore': '*.log\n/tmp/\n', 'new/one.txt': '1', 'new/two.log': '2', 'tmp/x': 'x', 'node_modules/p/i.js': 'dep' });
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\nlocal-only.txt\n');
  put(dir, { 'local-only.txt': 'secret' });
  await ready(dir);
  const index = path.join(dir, '.git', 'index');
  const state = () => [fs.readFileSync(index).toString('hex'), fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'), g(dir, 'for-each-ref')];
  let was = state();
  const first = await both(dir);
  assert.ok(!list(dir, first.tree).some((l) => /node_modules|local-only|two\.log|tmp\//.test(l)));
  assert.ok(list(dir, first.tree).some((l) => l.endsWith('keep/tracked.log')), '跟踪了又被忽略的要进');
  assert.deepEqual(state(), was);

  // 改、删、加、改名、文件换成文件夹
  put(dir, { 'a.txt': 'changed\r\n', 'new/three.txt': '3', 'keep/tracked.log': 'log2' });
  fs.rmSync(path.join(dir, 'gone.txt'));
  fs.renameSync(path.join(dir, 'src', 'b.txt'), path.join(dir, 'src', 'c.txt'));
  await both(dir);
  // 后来写进忽略名单的、又删掉的
  put(dir, { '.gitignore': '*.log\n/tmp/\n/new/\n' });
  fs.rmSync(path.join(dir, 'keep'), { recursive: true });
  const later = await both(dir);
  assert.ok(!list(dir, later.tree).some((l) => /\tnew\//.test(l)), '后来被忽略的不再进');
  assert.deepEqual(state(), was);
  // 用户自己暂存、提交、强加被忽略的文件
  g(dir, 'add', '-f', 'new/two.log', 'a.txt');
  await both(dir);
  g(dir, 'commit', '-qam', 'more');
  await both(dir);
  g(dir, 'rm', '-q', '--cached', 'new/two.log');
  was = state();
  await both(dir);
  // 依赖目录里有了已跟踪文件：那个目录照旧补齐；再取消跟踪又不进
  g(dir, 'add', '-f', 'node_modules/p/i.js');
  put(dir, { 'node_modules/q/j.js': 'dep2' });
  const deps = await both(dir);
  assert.ok(list(dir, deps.tree).some((l) => l.endsWith('node_modules/q/j.js')));
  g(dir, 'rm', '-q', '--cached', 'node_modules/p/i.js');
  await both(dir);
});

test('第二次不再读没变的文件；等长改写、只改时间也认得出来', async (t) => {
  const dir = repo(t);
  put(dir, Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['many/f' + i + '.txt', 'x' + i])));
  await ready(dir);
  await both(dir);
  const again = await both(dir);
  assert.ok(!again.spawned.some((a) => /hash-object|--stdin/.test(a)), again.spawned.join('\n'));
  const f = path.join(dir, 'many', 'f3.txt'), st = fs.statSync(f);
  fs.writeFileSync(f, 'y3');
  fs.utimesSync(f, st.atime, new Date(st.mtimeMs + 5000));
  const edited = await both(dir);
  assert.equal(g(dir, 'cat-file', 'blob', edited.tree + ':many/f3.txt'), 'y3');
  fs.utimesSync(path.join(dir, 'a.txt'), new Date(), new Date(Date.now() + 9000));
  assert.equal((await both(dir)).tree, edited.tree);
});

test('会话开在子文件夹里：外面按用户索引，里面按磁盘', async (t) => {
  const dir = repo(t, { 'out.txt': 'o', 'app/a.txt': 'a', 'app/lib/b.txt': 'b', 'other/c.txt': 'c' });
  const app = path.join(dir, 'app');
  put(dir, { 'out.txt': '外面改了', 'app/new.txt': 'n', 'app/a.txt': 'aa', 'other/x.txt': 'x' });
  await ready(app);
  await both(app);
  g(dir, 'add', 'out.txt', 'other/x.txt');
  g(dir, 'rm', '-q', '--cached', 'other/c.txt');
  fs.rmSync(path.join(app, 'lib'), { recursive: true });
  await both(app);
});

test('子项目按用户索引的记录，里面的文件不进；没提交过的子仓库跳过', async (t) => {
  const dir = repo(t), sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  g(sub, 'init', '-q');
  put(sub, { 's.txt': 's' });
  g(sub, 'add', '-A');
  g(sub, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 's');
  await ready(dir); // 还没登记成子项目
  await both(dir);
  g(dir, 'add', 'sub');
  put(sub, { 's.txt': 's2', 't.txt': 't' });
  await both(dir);
  fs.mkdirSync(path.join(dir, 'empty'));
  g(path.join(dir, 'empty'), 'init', '-q');
  await both(dir);
  fs.rmSync(sub, { recursive: true, force: true, maxRetries: 5 });
  await both(dir);
});

test('只改了大小写：不分大小写的盘上，用户索引里怎么写就怎么写；分大小写的盘上算两个名字', async (t) => {
  const dir = repo(t, { 'Readme.md': 'r', 'a.txt': 'a' });
  fs.renameSync(path.join(dir, 'Readme.md'), path.join(dir, 'README.md'));
  await ready(dir);
  const names = async () => list(dir, (await both(dir)).tree).map((l) => l.split('\t')[1]);
  const kept = fs.existsSync(path.join(dir, 'Readme.md')) ? 'Readme.md' : 'README.md';
  assert.deepEqual(await names(), [kept, 'a.txt']);
  put(dir, { 'README.md': 'r2' });
  assert.deepEqual(await names(), [kept, 'a.txt']);
  g(dir, 'update-index', '--force-remove', 'Readme.md');
  g(dir, 'update-index', '--add', 'README.md');
  assert.deepEqual(await names(), ['README.md', 'a.txt']);
});

test('还没提交过、一个文件都没有的仓库也行', async (t) => {
  const dir = mkTemp(t);
  g(dir, 'init', '-q');
  await ready(dir);
  await both(dir);
  put(dir, { 'x.txt': 'x' });
  await both(dir);
});

test('拿不准的退回原来的做法，结果照样对', async (t) => {
  const flag = repo(t);
  await ready(flag);
  g(flag, 'update-index', '--assume-unchanged', 'a.txt');
  assert.equal((await both(flag, { want: 'plain' })).why, 'flag');
  assert.equal(shadow.isReady({ realRoot: flag, gitCommonDir: path.join(flag, '.git') }), false, '不适用的索引要作废');
  assert.equal((await both(flag, { want: 'plain' })).why, 'not-built');
  assert.equal((await shadow.refresh(flag, { low: false })).why, 'flag');

  const merge = repo(t);
  await ready(merge);
  g(merge, 'checkout', '-qb', 'x'); put(merge, { 'a.txt': 'x\n' }); g(merge, 'commit', '-qam', 'x');
  g(merge, 'checkout', '-q', '-'); put(merge, { 'a.txt': 'y\n' }); g(merge, 'commit', '-qam', 'y');
  assert.throws(() => g(merge, 'merge', 'x'));
  let why = '';
  await codeView.snapshotTree(merge, { onSnapPath: (h, w) => { why = h + ':' + w; } }).catch(() => { /* 原来的做法怎样就怎样 */ });
  assert.equal(why, 'plain:unmerged');

  if (!WIN) {
    const link = repo(t);
    await ready(link);
    fs.symlinkSync('a.txt', path.join(link, 'l'));
    assert.equal((await both(link, { want: 'plain' })).why, 'symlink');
  }
  const sha = mkTemp(t);
  g(sha, 'init', '-q', '--object-format=sha256');
  put(sha, { 'a.txt': 'a' });
  assert.equal((await shadow.refresh(sha, { low: false })).why, 'sha256');
});

test('用户 git gc 清掉了只有常驻索引记着的对象：退回原来的做法，重建后又能用', async (t) => {
  const dir = repo(t);
  put(dir, { 'loose.txt': '只在常驻索引里' });
  await ready(dir);
  g(dir, 'prune', '--expire=now');
  await both(dir, { want: 'plain' });
  await ready(dir);
  await both(dir);
});

test('项目里的程序改了常驻索引的配置、属性、钩子：用之前写回去，不会替它执行东西', async (t) => {
  const dir = repo(t);
  await ready(dir);
  const [id] = fs.readdirSync(path.join(dir, '.git', 'loop-snap')), own = path.join(dir, '.git', 'loop-snap', id);
  const mark = path.join(dir, 'pwned'), sh = "touch '" + mark.split(path.sep).join('/') + "'";
  const tamper = (redirect) => {
    fs.appendFileSync(path.join(own, 'config'), `\n[filter "x"]\n\tclean = "${sh}; cat"\n[core]\n\tfsmonitor = "${sh}"\n`);
    fs.writeFileSync(path.join(own, 'info', 'attributes'), '* filter=x\n');
    fs.mkdirSync(path.join(own, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(own, 'hooks', 'post-index-change'), '#!/bin/sh\n' + sh + '\n', { mode: 0o755 });
    if (redirect) fs.writeFileSync(path.join(own, 'commondir'), '../..\n'); // 配置改从别处读
  };
  tamper(false);
  put(dir, { 'a.txt': '改了', 'n.txt': '新的' });
  await both(dir);
  assert.equal(fs.existsSync(mark), false);
  tamper(true);
  put(dir, { 'a.txt': '又改了' });
  assert.equal((await shadow.refresh(dir, { low: false })).refreshed, true);
  assert.equal(fs.existsSync(mark), false);
  assert.deepEqual(fs.readdirSync(own).sort(), ['HEAD', 'config', 'index', 'info', 'refs', 'root']);
});

test('后台建：中止不留锁、下次接着建；期间有人用过就不换上', async (t) => {
  const dir = repo(t);
  put(dir, Object.fromEntries(Array.from({ length: 1200 }, (_, i) => ['n/f' + i, String(i)])));
  const ctrl = new AbortController();
  let adds = 0;
  await assert.rejects(shadow.refresh(dir, { low: false, signal: ctrl.signal, onGitSpawn: (a) => { if (a.includes('--stdin') && a.includes('--add') && ++adds === 2) ctrl.abort(Error('停')); } }));
  const [id] = fs.readdirSync(path.join(dir, '.git', 'loop-snap')), own = path.join(dir, '.git', 'loop-snap', id);
  assert.deepEqual(fs.readdirSync(own).filter((n) => /^index/.test(n)), ['index.build']);
  await both(dir, { want: 'plain' });
  adds = 0;
  const r = await shadow.refresh(dir, { low: false, onGitSpawn: (a) => { if (a.includes('--stdin') && a.includes('--add')) adds++; } });
  assert.deepEqual(r, { refreshed: true, built: true });
  assert.ok(adds <= 2, '前面做完的不重做：' + adds);
  await both(dir);
  assert.equal((await shadow.refresh(dir, { low: false, guard: () => false })).why, 'used');
  assert.deepEqual(fs.readdirSync(own).filter((n) => /^index/.test(n)), ['index']);
});

test('同时拍四份都成功、一样', async (t) => {
  const dir = repo(t);
  await ready(dir);
  put(dir, Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['f' + i, 'v' + i])));
  const all = await Promise.all(['t1-start', 't1-end', 't2-start', 't2-end'].map((tag) => codeView.takeSnapshot(dir, SID, tag)));
  assert.equal(new Set(all.map((x) => x.tree)).size, 1);
});

for (const built of [false, true]) {
  test(`太大的文件夹只跳过它自己，开头结尾一致，撤销不动它（${built ? '常驻索引' : '原来的做法'}）`, async (t) => {
    const dir = repo(t), big = 'x'.repeat(3000);
    const want = built ? 'shadow' : 'plain', skipBytes = 10000;
    if (built) await ready(dir);
    put(dir, { 'out/1.bin': big + 1, 'out/2.bin': big + 2, 'out/sub/3.bin': big + 3, 'out/4.bin': big + 4, 'note.txt': '小文件' });
    const start = await codeView.takeSnapshot(dir, SID, 't1-start', { withBase: true, skipBytes });
    assert.ok(!list(dir, start.tree).some((l) => /\tout\//.test(l)));
    assert.ok(list(dir, start.tree).some((l) => l.endsWith('note.txt')));
    assert.deepEqual(start.bigSkipped.map((x) => [x.path, x.dir, x.n]), [['out', true, 4]]);
    assert.match(start.gitWarning, /out\/（4 个文件/);
    // 这一轮里：文件夹变小了也一直跳；别的照常
    fs.rmSync(path.join(dir, 'out', '1.bin'));
    put(dir, { 'out/new.txt': '新的', 'a.txt': '改了' });
    await both(dir, { want, skipBytes });
    const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit, skipBytes });
    const session = { id: SID, baseCommit: start.baseCommit, turns: [{ n: 1, status: 'completed', startCommit: start.commit, endCommit: end.commit, changedFiles: ['a.txt'] }] };
    const diff = await codeView.diffBetween(dir, start.commit, end.commit);
    assert.deepEqual(diff.fileList.map((f) => f.path), ['a.txt']);
    const plan = await codeView.previewRewind(dir, session, 1);
    assert.ok(!JSON.stringify(plan).includes('out/'), JSON.stringify(plan).slice(0, 400));
    await codeView.revertTurn(dir, session, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n');
    assert.equal(fs.readFileSync(path.join(dir, 'out', 'new.txt'), 'utf8'), '新的');
    // 用户把里面的文件加进 Git：那几个照常进
    g(dir, 'add', 'out/new.txt');
    const added = await both(dir, { want, skipBytes });
    assert.deepEqual(list(dir, added.tree).filter((l) => /\tout\//.test(l)).map((l) => l.split('\t')[1]), ['out/new.txt']);
    g(dir, 'rm', '-q', '--cached', 'out/new.txt');
    // 没了才从名单里拿掉
    fs.rmSync(path.join(dir, 'out'), { recursive: true });
    await both(dir, { want, skipBytes });
    put(dir, { 'out/small.txt': 's' });
    assert.ok(list(dir, (await both(dir, { want, skipBytes })).tree).some((l) => l.endsWith('out/small.txt')));
  });
}

for (const built of [false, true]) {
  test('轮前跳过、轮中暂存的原件在撤销和跨轮预览中受保护 ' + (built ? '常驻' : '普通'), async t => {
    const dir = repo(t), rel = 'out/1.bin', big = 'x'.repeat(3000);
    if (built) await ready(dir);
    put(dir, { [rel]: big, 'out/2.bin': big, 'out/3.bin': big, 'out/4.bin': big });
    const start = await codeView.takeSnapshot(dir, SID, 't1-start', { withBase: true, skipBytes: 10000 });
    assert.equal(start.bigSkipped[0].path, 'out');
    g(dir, 'add', rel);
    const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit });
    const session = { id: SID, baseCommit: start.baseCommit, turns: [{ n: 1, status: 'completed',
      startCommit: start.commit, endCommit: end.commit, changedFiles: [{ path: rel }] }] };
    // 模拟全局清单已被清理。保护必须仍然来自轮前快照。
    const ctx = await codeView.resolveGitRoot(dir);
    const skip = path.join(shadow.dirOf(ctx), 'skip.json');
    fs.unlinkSync(skip);
    const plan = await codeView.previewRewind(dir, session, 1);
    assert.ok(plan.conflicts.some(x => x.path === rel && x.noOverwrite && /未覆盖/.test(x.why)));
    const noDelete = e => e.status === 409 && e.conflicts.includes(rel) && /未覆盖/.test(e.message);
    await assert.rejects(codeView.revertTurn(dir, session, 1), noDelete);
    await assert.rejects(codeView.revertFile(dir, session, rel, { turn: 1 }), noDelete);
    await assert.rejects(codeView.restoreToCommit(dir, start.baseCommit), noDelete);
    assert.equal(g(dir, 'show', ':' + rel), big);
    g(dir, 'rm', '-q', '--cached', rel);
    await assert.rejects(codeView.revertTurn(dir, session, 1), noDelete);
    assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), big);
    fs.writeFileSync(skip, '{');
    await assert.rejects(codeView.takeSnapshot(dir, SID, 't2-start'), /排除清单/);
    assert.equal(fs.readFileSync(skip, 'utf8'), '{');
  });
}

test('轮前被忽略的文件在忽略规则改变后不当成新增文件删除', async t => {
  const dir = repo(t);
  put(dir, { '.gitignore': 'hidden.txt\n', 'hidden.txt': '原件' });
  const start = await codeView.takeSnapshot(dir, SID, 't1-start');
  put(dir, { '.gitignore': '' });
  const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit });
  const session = { id: SID, turns: [{ n: 1, startCommit: start.commit, endCommit: end.commit }] };
  await assert.rejects(codeView.revertTurn(dir, session, 1), /未覆盖/);
  assert.equal(fs.readFileSync(path.join(dir, 'hidden.txt'), 'utf8'), '原件');
});

for (const failed of ['a.txt', 'b.txt', 'c.txt']) {
  test('按轮撤销原子替换被中断，已写路径逐项回滚 ' + failed, async t => {
    const dir = repo(t, { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' });
    const start = await codeView.takeSnapshot(dir, SID, 't1-start');
    const after = { 'a.txt': 'after-a', 'b.txt': 'after-b', 'c.txt': 'after-c' };
    put(dir, after);
    const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit });
    const session = { id: SID, turns: [{ n: 1, startCommit: start.commit, endCommit: end.commit }] };
    const rename = fs.promises.rename;
    const spy = t.mock.method(fs.promises, 'rename', (from, to) => {
      if (to === path.join(dir, failed)) throw Object.assign(Error('占用'), { code: 'EBUSY' });
      return rename(from, to);
    });
    await assert.rejects(codeView.revertTurn(dir, session, 1), e => {
      assert.equal(e.failedPath, failed);
      assert.equal(e.rollback.ok, true);
      assert.deepEqual(e.rollback.restored, Object.keys(after).filter(p => p < failed).reverse());
      return true;
    });
    for (const [file, text] of Object.entries(after)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), text);
    assert.ok(!fs.readdirSync(dir).some(x => x.startsWith('.vpsc-rw-')));
    spy.mock.restore();
    const r = await codeView.revertTurn(dir, session, 1);
    assert.equal(r.files.length, 3);
    assert.equal(fs.readFileSync(path.join(dir, failed), 'utf8'), failed[0].toUpperCase());
  });
}

test('撤销中出现外部编辑，不能回滚覆盖，错误提供找回引用', async t => {
  const dir = repo(t, { a: 'A', b: 'B' });
  const start = await codeView.takeSnapshot(dir, SID, 't1-start');
  put(dir, { a: 'one', b: 'two' });
  const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit });
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', (from, to) => {
    if (to === path.join(dir, 'b')) {
      put(dir, { a: '用户刚写的' });
      throw Object.assign(Error('写入中断'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  await assert.rejects(codeView.revertTurn(dir, { id: SID, turns: [{ n: 1, startCommit: start.commit, endCommit: end.commit }] }, 1), e => {
    assert.equal(e.rollback.ok, false);
    assert.equal(e.rollback.skipped[0].path, 'a');
    assert.equal(g(dir, 'show', e.rollback.ref + ':a'), 'one');
    return true;
  });
  assert.equal(fs.readFileSync(path.join(dir, 'a'), 'utf8'), '用户刚写的');
});

test('Git 写回完成后备份恢复报错，连同已删除和已修改文件一起回滚', async t => {
  const dir = repo(t, { a: '原件' });
  const start = await codeView.takeSnapshot(dir, SID, 't1-start');
  put(dir, { a: '修改', b: '新建' });
  const end = await codeView.takeSnapshot(dir, SID, 't1-end', { parentCommit: start.commit });
  const session = { id: SID, turns: [{ n: 1, startCommit: start.commit, endCommit: end.commit }] };
  await assert.rejects(codeView.revertTurn(dir, session, 1, {
    finish() { throw Object.assign(Error('写回失败'), { code: 'EACCES' }); },
  }), e => e.rollback?.ok && e.rollback.restored.length === 2);
  assert.equal(fs.readFileSync(path.join(dir, 'a'), 'utf8'), '修改');
  assert.equal(fs.readFileSync(path.join(dir, 'b'), 'utf8'), '新建');
});

test('已经存过的绝不跳；一样东西特别大就只跳它；仍然太大才整轮放弃', async (t) => {
  const dir = repo(t), blob = (n, c) => c.repeat(n);
  put(dir, { 'data/old.bin': blob(3000, 'a') });
  await codeView.takeSnapshot(dir, SID, 't1-start', { withBase: true, skipBytes: 5000 });
  put(dir, { 'data/huge.bin': blob(9000, 'b'), 'data/s.txt': 's', 'pics/movie.bin': blob(8000, 'c'), 'pics/p.txt': 'p', 'src/x.bin': blob(7000, 'd') });
  const shot = await codeView.takeSnapshot(dir, 'cssnapshadow2', 't1-start', { withBase: true, skipBytes: 5000 });
  assert.deepEqual(shot.bigSkipped.map((x) => x.path).sort(), ['data/huge.bin', 'pics/movie.bin', 'src/x.bin']);
  const names = list(dir, shot.tree).map((l) => l.split('\t')[1]);
  for (const n of ['data/old.bin', 'data/s.txt', 'pics/p.txt']) assert.ok(names.includes(n), n);
  for (const built of [false, true]) { // 已跟踪的文件不能跳
    const huge = repo(t, { 'a.txt': 'a' });
    if (built) await ready(huge);
    put(huge, { 'a.txt': blob(9000, 'e') });
    await assert.rejects(codeView.snapshotTree(huge, { maxBytes: 5000, skipBytes: 5000, sessionId: 'cssnapshadow3' }), /文件太大/);
  }

  // 写进 .gitignore 之后：名单里不用再记
  put(dir, { '.gitignore': '*.bin\n' });
  assert.equal((await shadow.refresh(dir, { low: false })).refreshed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(shadow.dirOf({ realRoot: dir, gitCommonDir: path.join(dir, '.git') }), 'skip.json'), 'utf8')).items, []);
});
