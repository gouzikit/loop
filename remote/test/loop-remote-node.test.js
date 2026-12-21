'use strict';
// W1：回环控制面除了本机节点（逐单窗口批准），只接本机窗口签名登记的远端 Linux 执行机，且它必须报 bwrap 沙箱、免逐单批准。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testWindow } = require('./fixtures/window.js');

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-remote-'));
  const conf = path.join(home, '.config', 'vpsc');
  fs.mkdirSync(conf, { recursive: true });
  const sign = testWindow(conf);
  const f = require('../flow.js')({ HOME: home, CONF_DIR: conf, localControl: true, edition: 'loop' }, { noTimers: true, offlineExecutors: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  const call = (route, b, source = 'console') => f.handle(route, b ? 'POST' : 'GET', new URLSearchParams(), () => b, source);
  return { f, home, conf, sign, call };
}
const bwrapHello = (node, extra = {}) => ({ v: 1, node, version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 1,
  requiresApproval: false, projects: [{ id: 'demo', label: '项目', path: '/home/worker/projects/demo' }], executors: [{ id: 'codex' }], ...extra });

test('回环：没标远端的名字登记不了；标了远端的只认 bwrap 免批准，本机节点仍须逐单批准', async t => {
  const { f, conf } = setup(t);
  await assert.rejects(f.nodes.register({ action: 'add', name: 'exec-la' }), /请选择本机节点/);
  await assert.rejects(f.nodes.register({ action: 'add', name: 'local-pc', remote: true }), /不能用本机节点的名字/);
  const r = await f.nodes.register({ action: 'add', name: 'exec-la', remote: true });
  assert.match(r.token, /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(path.join(conf, 'nodes', 'exec-la.remote')));
  assert.equal(f.nodes.isRemote('exec-la'), true);
  assert.equal(f.nodes.isRemote('local-pc'), false);

  // 远端执行机：要逐单批准的、没沙箱的、Windows 的都不收
  for (const bad of [{ requiresApproval: true }, { sandboxed: undefined }, { platform: 'win32', sandboxed: 'account' }]) {
    await assert.rejects(f.nodes.handle('exec-la', '/node/hello', bwrapHello('exec-la', bad)), /bwrap|sandboxed/);
  }
  await f.nodes.handle('exec-la', '/node/hello', bwrapHello('exec-la'));
  const listed = f.nodes.list().find(n => n.name === 'exec-la');
  assert.equal(listed?.sandboxed, 'bwrap');
  assert.equal(listed.requiresApproval, false);

  // 本机节点照旧：不批准就拒
  await f.nodes.register({ action: 'add', name: 'local-pc' });
  const { sandboxed, ...plain } = bwrapHello('local-pc');
  await assert.rejects(f.nodes.handle('local-pc', '/node/hello', { ...plain, platform: 'win32' }), /逐单窗口批准/);
  await f.nodes.handle('local-pc', '/node/hello', { ...plain, platform: 'win32', requiresApproval: true });
  assert.equal(sandboxed, 'bwrap');

  // 移除后标记一起删，名字不再被接受
  await f.nodes.register({ action: 'remove', name: 'exec-la' });
  assert.ok(!fs.existsSync(path.join(conf, 'nodes', 'exec-la.remote')));
  assert.equal(f.nodes.isRemote('exec-la'), false);
  await assert.rejects(f.nodes.handle('exec-la', '/node/hello', bwrapHello('exec-la')), /./);
});

test('回环 /flow/nodes：只有本机控制台窗口签名才能登记远端执行机；派单可以选它', async t => {
  const { f, sign, call } = setup(t);
  const add = (b, source) => call('/flow/nodes', sign({ id: b.name, name: b.name, action: 'add', ...b }), source);
  assert.equal((await add({ name: 'exec-la' }))[0], 403, '没标 remote 的 add 拒');
  assert.equal((await add({ name: 'exec-la', remote: true }, 'client'))[0], 403, '非控制台来源拒');
  assert.equal((await call('/flow/nodes', { id: 'exec-la', name: 'exec-la', action: 'add', remote: true }))[0], 403, '没签名拒');
  const [code, added] = await add({ name: 'exec-la', remote: true });
  assert.equal(code, 200, added.error);
  await f.nodes.handle('exec-la', '/node/hello', bwrapHello('exec-la'));
  const [jc, job] = await call('/flow/jobs', { node: 'exec-la', project: 'demo', executor: 'codex', prompt: '测试', model: 'demo', mode: 'write', pre_review: false });
  assert.equal(jc, 200, job.error);
  assert.equal(job.node, 'exec-la');
  const [bad] = await call('/flow/jobs', { node: 'stranger', project: 'demo', executor: 'codex', prompt: '测试', model: 'demo' });
  assert.notEqual(bad, 200);
  // 本机节点的名字不能经这条路被移除
  const [rm] = await call('/flow/nodes', sign({ id: 'local-pc', name: 'local-pc', action: 'remove' }));
  assert.equal(rm, 403);
});

test('回环：同一个号同一时间只在一台机器上跑，别的机器占着就等，不判失败；非回环不受影响', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-acct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = 1000;
  const rows = { 'local-pc': [{ slot: 'default', at: now, five: { left: 90, length: 1e6, reset: now + 5e5 } }, { slot: '2', at: now, five: { left: 80, length: 1e6, reset: now + 5e5 } }],
    'exec-la': [{ slot: 'default', at: now, five: { left: 90, length: 1e6, reset: now + 5e5 } }, { slot: '2', at: now, five: { left: 80, length: 1e6, reset: now + 5e5 } }] };
  const make = crossNode => require('../flow-acct-cost.js')({ file: path.join(dir, crossNode + '.json'), nodeRows: j => rows[j.node], crossNode, clock: () => now, beat() {} });
  const job = (node, account) => ({ node, executor: 'claude', mode: 'write', ...(account && { account }) });

  const acc = make(true);
  const a = job('local-pc');
  assert.equal((await acc.select(a, { claim: true })).slot, 'default');
  // 另一台机器不指定号：避开正在本机跑的 default，挑 2
  assert.equal((await acc.select(job('exec-la'), { claim: true })).slot, '2');
  // 指定 default：不失败，排队一分钟后再看，原因写清在哪台机器上跑
  const pinned = await acc.select(job('exec-la', 'default'), { claim: true });
  assert.equal(pinned.slot, null);
  assert.equal(pinned.retryAt, now + 60000);
  assert.match(pinned.ranked[0].reason, /正在 local-pc 上跑/);
  assert.equal(pinned.ranked[0].eligible, true);
  // 本机那单结束后就能挑
  await acc.finish(a, false);
  assert.equal((await acc.select(job('exec-la', 'default'), { claim: true })).slot, 'default');

  // 非回环（VPS 控制面多节点，同名槽位可能是不同的号）：各台照旧各算各的
  const plain = make(false);
  await plain.select(job('local-pc'), { claim: true });
  assert.equal((await plain.select(job('exec-la', 'default'), { claim: true })).slot, 'default');
});
