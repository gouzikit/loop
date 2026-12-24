'use strict';
// 执行机启动：先报「正在启动」，能用上次核对过的结果就先登记，后台核对完才领新单（docs/node-startup-plan-20261223.md）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const flow = require('../flow.js');
const proto = require('../node-proto.js');
const settings = require('../../local/node-config.js');
const { readJson } = require('../jsonfile.js');
const { windowSigner } = require('../../local/window-sign.js');
const { agent, announcer, transport } = require('../../local/node-agent.js');
const { controller } = require('../../local/node-console.js');
const { fixture, write } = require('./helpers/home-node.js');
const { connect } = require('./fixtures/http-wire.js');
const { waitFor } = require('./helpers/wait-for.js');

const good = () => ({ codex: { installed: true, loggedIn: true, models: ['demo'], ms: 1000 }, agy: { installed: true, loggedIn: true, ms: 38000 } });
const known = { supported: Promise.resolve(true), stop() {} };
async function setup(t) {
  const a = fixture(t), home = path.join(a.temp, 'control'), conf = path.join(home, '.config/vpsc'), name = a.config.name;
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const signer = windowSigner(a.dir), sign = b => ({ ...b, windowProof: signer.sign(b) });
  fs.mkdirSync(path.join(conf, 'window-keys'), { recursive: true });
  fs.writeFileSync(path.join(conf, 'window-keys', sign({}).windowProof.key + '.pub'), signer.publicKey.export({ type: 'spki', format: 'der' }));
  const call = (route, b, source = 'console', q = {}) => f.handle(route, b ? 'POST' : 'GET', new URLSearchParams(q), () => b, source);
  const [status, reg] = await call('/flow/nodes', sign({ action: 'add', name, id: name })); assert.equal(status, 200);
  const server = http.createServer((req, res) => {
    res.setTimeout = (ms, end) => { if (ms) setImmediate(end); return res; };
    f.nodes.http(req, res, req.url, req.headers['x-vpsc-token'], (x, y) => x === y, false,
      (r, code, b) => { r.writeHead(code); r.end(JSON.stringify(b)); });
  });
  const post = transport(reg.token, 17690, { createConnection: () => connect(server) });
  t.after(() => f._t.saveNow());
  // 每次 start 相当于执行机重新启动一次
  const start = (options = {}) => {
    const wire = [];
    const worker = agent({ dir: a.dir, token: reg.token, publicKey: signer.publicKey, hostPlatform: 'win32', powerStatus: null, inspect: async () => good(),
      announce: known, ...options, post: async (route, b) => { const reply = await post(route, b); wire.push([route, structuredClone(b), reply]); return reply; } });
    t.after(() => worker.stop());
    const of = route => wire.filter(w => w[0] === route);
    return { worker, of };
  };
  const queue = async (executor = 'codex') => {
    const [code, j] = await call('/flow/jobs', { node: name, project: 'demo', executor, mode: 'write', prompt: '跑一单',
      model: 'demo', needs_approval: true, pre_review: false, batch: false });
    assert.equal(code, 200, j.error);
    const d = (await call('/flow/job', null, 'console', { id: j.id }))[1];
    assert.equal((await call('/flow/window-action', sign({ action: 'node-approve', id: j.id, specHash: proto.specHash(d.start) })))[0], 200);
    return j.id;
  };
  const status2 = async id => (await call('/flow/job', null, 'console', { id }))[1].status;
  const saved = () => readJson(path.join(a.dir, 'node-status.json'), {});
  return { ...a, f, name, post, start, queue, status: status2, saved, node: () => f.nodes.describe(name) };
}
const gate = () => { let open, fail; const wait = new Promise((r, j) => { open = r; fail = j; }); return { wait, open, fail }; };

// 整个进程的时钟往后拨，测过期不用真等
function clock(t) {
  const real = Date.now; let shift = 0;
  Date.now = () => real() + shift; t.after(() => { Date.now = real; });
  return ms => { shift += ms; };
}
test('正在启动：不建会话、不算在线，半分钟没续上就失效，登记后消失；字段不对就拒', async t => {
  const pass = clock(t), a = await setup(t);
  assert.equal(a.node().starting, undefined);
  assert.deepEqual(await a.post('starting', { v: 1, node: a.name }), { v: 1, warming: true });
  assert.equal(a.node().starting, true); assert.equal(a.node().online, false); assert.deepEqual(a.node().executors, []);
  await assert.rejects(a.post('poll', { v: 1, running: [] }), { status: 409 });
  for (const b of [{ v: 1, node: 'other' }, { v: 9, node: a.name }, { v: 1, node: a.name, extra: 1 }]) await assert.rejects(a.post('starting', b), e => e.status >= 400 && e.status < 500);
  pass(31000); assert.equal(a.node().starting, undefined); assert.equal(a.node().online, false);
  await a.post('starting', { v: 1, node: a.name }); assert.equal(a.node().starting, true);
  const s = a.start(); await s.worker.step();
  assert.equal(a.node().online, true); assert.equal(a.node().starting, undefined);
});

const texts = a => a.saved().logs.map(l => l.text).join('\n');
const firstRun = async a => { const s = a.start(); await s.worker.step(); await s.worker.stop(); return s; };
test('安装和登录逐家现查：查完一家放行一家，不等模型清单，也不等别家', async t => {
  const a = await setup(t), first = await firstRun(a);
  assert.equal(first.of('hello')[0][1].warming, undefined, '从没检测过，先完整检测');
  assert.match(texts(a), /AI 工具检测完，用了 \d+ 秒，最慢的是 agy（38 秒）/);
  const fast = await a.queue('codex'), late = await a.queue('agy');
  const agy = gate(), full = gate(); let inventory = 0;
  const s = a.start({
    inspect: async () => { inventory++; await full.wait; return good(); }, runJob: async () => ({ status: 'failed', error: '测试' }),
    inspectQuick: async (cfg, dir, id) => { if (id === 'agy') await agy.wait; return { installed: ['codex', 'agy'].includes(id), loggedIn: true, version: '2.0.0' }; },
  });
  const got = id => s.of('poll').some(p => p[2].jobs.some(j => j.id === id));
  await s.worker.step();
  const hello = s.of('hello')[0][1];
  assert.deepEqual(hello.warming, ['agy']); assert.equal(a.node().online, true); assert.equal(a.saved().online, true);
  assert.deepEqual(hello.executors.map(e => e.id).sort(), ['agy', 'codex']);
  assert.deepEqual(hello.executors.find(e => e.id === 'codex').models, ['demo'], '模型清单先用上次的');
  assert.equal(hello.executorVersions.codex, '2.0.0', '版本是现查的');
  assert.ok(got(fast)); assert.ok(!got(late)); assert.equal(await a.status(late), 'queued');
  agy.open();
  await waitFor(async () => { await s.worker.flush(); await s.worker.step(); return got(late); }, { timeout: 20000, step: 20, message: '反重力查完要能领单' });
  assert.equal(s.of('hello').at(-1)[1].warming, undefined);
  assert.ok(inventory <= 1); assert.match(texts(a), /安装和登录查完，用了 [\d.]+ 秒，可以接单/);
  assert.doesNotMatch(texts(a), /AI 工具检测完[^]*AI 工具检测完/, '这时完整检测还没结束');
  const before = s.of('hello').length; full.open();
  await waitFor(async () => { await s.worker.flush(); await s.worker.step(); return s.of('hello').length > before; }, { timeout: 20000, step: 20, message: '完整检测完要更新登记' });
});

test('现查发现退出登录了：不会照上次的结果派单', async t => {
  const a = await setup(t); await firstRun(a);
  const id = await a.queue('codex'), full = gate();
  const s = a.start({ inspect: async () => { await full.wait; return good(); }, inspectQuick: async (cfg, dir, x) => ({ installed: ['codex', 'agy'].includes(x), loggedIn: x !== 'codex' }) });
  await s.worker.step();
  assert.deepEqual(s.of('hello').at(-1)[1].executors.map(e => e.id), ['agy']);
  assert.ok(s.of('poll').every(p => !p[2].jobs.some(j => j.id === id)));
  full.open();
});

test('现查不了的工具一直扣到完整检测结束，排队的单不丢', async t => {
  const a = await setup(t); await firstRun(a);
  const id = await a.queue('codex'), full = gate();
  const s = a.start({ inspect: async () => { await full.wait; return good(); }, inspectQuick: async () => { throw Error('查不了'); }, runJob: async () => ({ status: 'failed', error: '测试' }) });
  await s.worker.step(); await s.worker.step();
  assert.ok(s.of('hello')[0][1].warming.includes('codex')); assert.equal(s.of('hello').length, 1, '没有新结果不重复登记');
  assert.equal(a.node().online, true); assert.equal(await a.status(id), 'queued');
  full.open();
  await waitFor(async () => { await s.worker.step(); return s.of('poll').some(p => p[2].jobs.some(j => j.id === id)); }, { timeout: 20000, step: 20, message: '检测完要能领单' });
});

test('核对途中改了设置：按新设置完整检测完再登记', async t => {
  const a = await setup(t); await firstRun(a);
  const calls = [];
  const s = a.start({ inspectQuick: async (cfg, dir, id) => ({ installed: ['codex', 'agy'].includes(id), loggedIn: true }),
    inspect: async cfg => { const g = gate(); calls.push([cfg.concurrency, g]); await g.wait; return good(); } });
  await s.worker.step();
  await waitFor(() => calls.length === 1, { timeout: 20000, step: 5, message: '后台要开始完整检测' });
  settings.save(a.dir, { ...a.config, concurrency: 1 });
  const seen = s.of('hello').length, step = s.worker.step();
  calls[0][1].open();
  await waitFor(() => calls.length === 2, { timeout: 20000, step: 5, message: '要按新设置重查' });
  assert.equal(calls[1][0], 1); assert.equal(s.of('hello').length, seen);
  calls[1][1].open(); await step;
  assert.equal(s.of('hello').at(-1)[1].warming, undefined); assert.equal(s.of('hello').at(-1)[1].concurrency, 1);
});

test('控制面不认、没有启动报到、Linux：都先完整检测再登记；启动前改过设置仍能先登记', async t => {
  const a = await setup(t); await firstRun(a);
  const file = path.join(a.dir, 'node-status.json'), before = fs.readFileSync(file);
  const slow = async (label, options) => {
    fs.writeFileSync(file, before);
    const g = gate(), asked = gate(), s = a.start({ inspect: async () => { asked.open(); await g.wait; return good(); }, inspectBox: async () => ({ ok: true }), ...options });
    const step = s.worker.step();
    await asked.wait;
    assert.equal(s.of('hello').length, 0, label);
    g.open(); await step;
    assert.equal(s.of('hello')[0][1].warming, undefined, label);
    await s.worker.stop();
  };
  await slow('没有启动报到', { announce: undefined });
  await slow('旧控制面', { announce: { supported: Promise.resolve(false), stop() {} } });
  await slow('Linux', { hostPlatform: 'linux' });
  fs.writeFileSync(file, before); settings.save(a.dir, { ...a.config, concurrency: 1 });
  const g = gate(), s = a.start({ inspect: async () => { await g.wait; return good(); }, inspectQuick: async (cfg, dir, id) => ({ installed: ['codex', 'agy'].includes(id), loggedIn: true }) });
  await s.worker.step(); assert.equal(s.of('hello').at(-1)[1].concurrency, 1); assert.equal(s.of('hello').at(-1)[1].warming, undefined); g.open();
});

test('后台核对出错：退回先核对再登记，不会停在半路', async t => {
  const a = await setup(t);
  const first = a.start(); await first.worker.step(); await first.worker.stop();
  let n = 0;
  const s = a.start({ inspect: async () => { if (!n++) throw Error('坏了'); return good(); } });
  await waitFor(async () => { await s.worker.step(); return s.of('hello').some(h => !h[1].warming); }, { timeout: 20000, step: 20, message: '要能退回原流程' });
  assert.equal(n, 2); assert.match(a.saved().logs.map(l => l.text).join('\n'), /后台检测没完成/);
});

test('启动报到：旧控制面报错当作不支持；到时限和叫停后不再发', async () => {
  function fake() {
    let at = 0, fn = null;
    return { now: () => at, timers: { setInterval(f) { fn = f; return 1; }, clearInterval() { fn = null; } }, pass(ms) { at += ms; fn?.(); }, running: () => Boolean(fn) };
  }
  let sent = 0;
  const c = fake(), old = announcer(async () => { sent++; throw Error('404'); }, 'pc', { every: 10, limit: 30, ...c });
  assert.equal(await old.supported, false); assert.equal(sent, 1);
  c.pass(10); c.pass(10); await old.supported; assert.equal(sent, 3);
  c.pass(10); await old.supported; assert.equal(sent, 3); assert.equal(c.running(), false);
  const d = fake(), wire = [];
  const one = announcer(async (...x) => { wire.push(x); return { v: 1, warming: true }; }, 'pc', { every: 10, ...d });
  assert.equal(await one.supported, true); assert.deepEqual(wire, [['starting', { v: 1, node: 'pc' }]]);
  one.stop(); assert.equal(d.running(), false);
});

test('设置页状态：执行机在跑但没连上，三分钟内是正在连接，之后是离线', t => {
  const pass = clock(t), a = fixture(t), c = controller(a.dir, () => 1, async () => ({ ok: true }));
  assert.equal(c.status().starting, undefined);
  write(a.dir, 'node.lock', JSON.stringify({ pid: process.pid }));
  assert.equal(c.status().starting, true); assert.equal(c.status().online, false);
  write(a.dir, 'node-status.json', JSON.stringify({ online: true, lastSeen: Date.now() }));
  assert.equal(c.status().online, true); assert.equal(c.status().starting, undefined);
  pass(181000); assert.equal(c.status().online, false); assert.equal(c.status().starting, undefined);
});
