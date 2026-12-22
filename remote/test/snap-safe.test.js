'use strict';
// 外置存底的快照：同时拍、中止、断电留锁、加不进去的东西、存底被清掉，都不能让会话发不出消息（A3 / A4 / A5 / A6）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('./helpers/wait-for.js');
const codeView = require('../code-view.js');
const snapStore = require('../snap-store.js');

const SID = 'cssnapsafe01';
function mkTemp(t) {
  // 项目目录不能在 AppData 下
  const base = process.env.VPSC_TEST_TMP || (process.platform === 'win32' ? os.homedir() : os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 'snap-safe-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}
const git = (cwd, args, env) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...(env && { env }) });
async function storeFor(t, files = { 'a.txt': 'a' }) {
  const root = mkTemp(t), work = path.join(root, 'work'), dataDir = path.join(root, 'data'), storeRoot = path.join(root, 'stores');
  for (const d of [work, dataDir, storeRoot]) fs.mkdirSync(d);
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(work, n), v);
  const store = await snapStore.resolve(work, { dataDir, storeRoot });
  await snapStore.create(store, {});
  snapStore.adopt(store, dataDir);
  const env = snapStore.gitOpts(store).env;
  return { root, work, dataDir, store, env, lock: path.join(store.gitDir, 'index.lock'),
    snap: (tag, o) => codeView.takeSnapshot(work, SID, tag, { env, withBase: tag === 't1-start', ...o }),
    names: (tree) => git(work, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', tree], env).trim().split('\n') };
}

test('同一份存底同时拍四份都成功；刚留下的锁不挡拍，过期的锁顺手清掉；不留临时索引', async (t) => {
  const f = await storeFor(t, Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['f' + i + '.txt', 'x' + i])));
  await f.snap('t1-start');
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(f.work, 'f' + i + '.txt'), 'new' + i);
  const all = await Promise.all(['t1-end', 't2-start', 't2-end', 't3-start'].map((tag) => f.snap(tag)));
  assert.equal(new Set(all.map((x) => x.tree)).size, 1);
  assert.equal(git(f.work, ['cat-file', 'blob', all[0].tree + ':f5.txt'], f.env), 'new5');

  fs.writeFileSync(f.lock, '');
  fs.writeFileSync(path.join(f.work, 'f1.txt'), '锁着的时候改');
  const locked = await f.snap('t3-end');
  assert.equal(git(f.work, ['cat-file', 'blob', locked.tree + ':f1.txt'], f.env), '锁着的时候改');
  assert.equal(fs.existsSync(f.lock), true, '刚出现的锁可能有人在用，不动');
  const old = new Date(Date.now() - 864e5);
  fs.utimesSync(f.lock, old, old);
  await f.snap('t4-start');
  assert.equal(fs.existsSync(f.lock), false);
  assert.equal(git(f.work, ['diff', '--cached', '--name-only', locked.tree], f.env), '', '索引换上了最新的');
  assert.deepEqual(fs.readdirSync(f.store.gitDir).filter((n) => n.startsWith('index.loop-snap-')), []);
});

test('拍到一半中止：马上再拍就能成', async (t) => {
  const f = await storeFor(t);
  await f.snap('t1-start');
  fs.writeFileSync(path.join(f.work, 'big.bin'), Buffer.alloc(24 << 20, 7));
  const ac = new AbortController();
  await assert.rejects(f.snap('t1-end', { signal: ac.signal, onGitSpawn: (a) => { if (a[0] === 'add') setImmediate(() => ac.abort(Error('点了停止'))); } }));
  const r = await f.snap('t1-end');
  assert.ok(f.names(r.tree).includes('big.bin'));
});

test('没提交过的子仓库：跳过并说明，别的照存；首次存底时就有也一样；被占用之类的照旧报错', async (t) => {
  const f = await storeFor(t);
  fs.mkdirSync(path.join(f.work, 'app'));
  git(path.join(f.work, 'app'), ['init', '-q']);
  fs.writeFileSync(path.join(f.work, 'app', 'main.rs'), 'x');
  fs.writeFileSync(path.join(f.work, 'b.txt'), 'b');
  const r = await f.snap('t1-start');
  assert.deepEqual(f.names(r.tree), ['a.txt', 'b.txt']);
  assert.deepEqual(r.skipped, ['app']);
  assert.match(r.gitWarning, /没有存进存底.*app/);

  const { buildFirst } = require('../../local/snap-build.js');
  const o = { dataDir: f.dataDir, storeRoot: path.join(f.root, 'stores2') };
  fs.mkdirSync(o.storeRoot);
  const st = { ...f.store, id: '0123456789abcdef', gitDir: path.join(o.storeRoot, '0123456789abcdef', 'git'), exists: false };
  await snapStore.create(st, { build: (run) => buildFirst({ root: f.work, run }) });
  assert.deepEqual(f.names.call(null, git(f.work, ['rev-parse', 'HEAD^{tree}'], snapStore.gitOpts(st).env).trim()), ['a.txt', 'b.txt']);

  const boom = Object.assign(Error('x'), { stderr: "error: open(\"locked.db\"): Permission denied\nerror: unable to index file 'locked.db'\nfatal: adding files failed" });
  await assert.rejects(snapStore.addAll(async () => { throw boom; }, f.work), (e) => e === boom);
});

test('名叫 nul 的文件：Windows 上跳过、不挡快照；别的系统当普通文件存', async (t) => {
  const win = process.platform === 'win32';
  const f = await storeFor(t), odd = (win ? '\\\\?\\' : '') + path.join(f.work, 'nul');
  fs.writeFileSync(odd, 'hi');
  t.after(() => fs.rmSync(odd, { force: true }));
  const r = await f.snap('t1-start');
  assert.deepEqual(f.names(r.tree), win ? ['a.txt'] : ['a.txt', 'nul']);
  assert.deepEqual(r.skipped, win ? ['nul'] : undefined);
  fs.rmSync(odd, { force: true });
});

const FAKE = `const fs=require('fs'),path=require('path');const s=fs.readFileSync(0,'utf8')+process.argv.join(' ');
if(!/第一轮|很久以后/.test(s))process.exit(1); // 轮后的 /context 查询、命令探测不写文件
const e=o=>console.log(JSON.stringify(o));const f=path.join(process.cwd(),'out.txt');
fs.appendFileSync(f,'x');e({type:'system',subtype:'init',session_id:'sid-1',model:'m',tools:['Read']});
e({type:'assistant',message:{usage:{input_tokens:1},content:[{type:'text',text:'ok'}]}});e({type:'result',session_id:'sid-1',total_cost_usd:0});`;
function session(t) {
  const root = mkTemp(t), home = path.join(root, 'home'), conf = path.join(root, 'conf'), proj = path.join(root, 'proj'), stores = path.join(root, 'stores');
  for (const d of [home, conf, proj, stores]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(proj, 'a.txt'), 'a');
  const fake = path.join(root, 'fake.js');
  fs.writeFileSync(fake, FAKE);
  const cs = require('../code-session.js')({ HOME: home, CONF_DIR: conf, local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [proj] },
    bins: { claude: { cmd: process.execPath, args: [fake] } }, getNodes: () => [], platformName: process.platform, autoBase: true,
    snapStoreRoot: stores, gateGraceMs: 60000,
    cliCaps: { claude: { supportsAuto: true, supportsPromptTool: true, supportsSettings: true, defaultTools: ['Read'], probed: true } } });
  t.after(() => cs.close());
  const post = (p, b) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  const turn = async (b) => {
    const [c, r] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: proj, permMode: 'auto-edit', ...b });
    assert.equal(c, 200, r.error);
    return waitFor(async () => { const [, d] = await cs.handle('/flow/code/session', 'GET', new URLSearchParams({ id: r.id }), null, 'console'); return !d.running && d.turns.length ? d : null; }, { timeout: 30000, message: '这一轮没结束' });
  };
  return { root, conf, proj, cs, post, turn };
}

test('删会话：撤销用的单文件备份一起删，别的会话的留着', async (t) => {
  const h = session(t);
  const d = await h.turn({ text: '第一轮' });
  const file = path.join(h.conf, 'flow', 'code-sessions', d.id + '.json');
  const big = require('../snap-big.js').dirFor(JSON.parse(fs.readFileSync(file, 'utf8')).store.gitDir, true);
  for (const sid of [d.id, 'other-session']) for (const kind of ['turns', 'files']) {
    fs.mkdirSync(path.join(big, kind, sid), { recursive: true });
    fs.writeFileSync(path.join(big, kind, sid, '1.json'), '{}');
  }
  const [c, r] = await h.post('/flow/code/session', { action: 'delete', id: d.id });
  assert.equal(c, 200, r.error);
  for (const kind of ['turns', 'files']) assert.deepEqual(fs.readdirSync(path.join(big, kind)), ['other-session']);
});

test('存底被清掉以后接着聊：说明一句、重新存一份，这一轮又能撤销', async (t) => {
  const h = session(t);
  const d1 = await h.turn({ text: '第一轮' });
  assert.equal(d1.turns[0].canRevert, true);
  const removed = await snapStore.prune({ dataDir: h.conf, now: Date.now() + 91 * 864e5 });
  assert.equal(removed.length, 1);
  const d2 = await h.turn({ id: d1.id, text: '很久以后' });
  assert.ok(d2.msgs.some((m) => m.role === 'sys' && /以前的存底已经被清理掉了/.test(m.text)));
  assert.equal(d2.turns[0].canRevert, false, '以前的轮不再显示能撤销');
  assert.equal(d2.turns[1].canRevert, true);
  const [c, r] = await h.post('/flow/code/revert', { action: 'revert-turn', id: d1.id, turn: 2 });
  assert.equal(c, 200, r.error);
  assert.equal(fs.readFileSync(path.join(h.proj, 'out.txt'), 'utf8'), 'x', '只撤第二轮写的');
});

test('还有分叉副本靠着的存底：手动删报 409；副本没了就能删', async (t) => {
  const h = session(t);
  await h.turn({ text: '第一轮' });
  const [st] = await snapStore.list({ dataDir: h.conf }), copy = path.join(h.root, 'copy');
  const env = snapStore.gitOpts({ kind: 'ext', id: st.id, gitDir: path.join(st.location, 'git'), workTree: h.proj }).env;
  git(h.proj, ['worktree', 'add', '-q', '--detach', copy], env);
  const del = () => h.post('/flow/code/snap-stores', { action: 'remove', id: st.id }).catch((e) => [e.status, { error: e.message }]);
  const [c, r] = await del();
  assert.equal(c, 409);
  assert.match(r.error, /1 个分叉副本/);
  fs.rmSync(copy, { recursive: true, force: true });
  assert.equal((await del())[0], 200);
  assert.equal(fs.existsSync(path.join(st.location, 'git')), false);
});
