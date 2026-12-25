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
      announce: known, ...options, post: async (route, b) => {
        const bad = options.broken?.(route); if (bad) throw bad === true ? Object.assign(Error('断了'), { code: 'ECONNRESET' }) : bad;
        const reply = await post(route, b); wire.push([route, structuredClone(b), reply]); return reply; } });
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
  const hello = s.of('hello').at(-1)[1];
  for (const id of ['codex', 'agy']) assert.ok(s.of('hello')[0][1].warming.includes(id), '第一次登记时一家都没查，全扣着');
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

function fakeTimers() {
  let at = 1, fn = null;
  return { now: () => at, timers: { setTimeout: f => setImmediate(f), setInterval(f) { fn = f; return 1; }, clearInterval() { fn = null; } }, pass(ms) { at += ms; fn?.(); }, running: () => Boolean(fn) };
}
const settle = () => new Promise(r => setImmediate(() => setImmediate(r)));
test('心跳：一直报到不停；旧控制面隔五分钟才再问，升级后能认出来', async () => {
  const d = fakeTimers(), wire = [];
  const one = announcer(async (...x) => { wire.push(x); return { v: 1, warming: true }; }, 'pc', d);
  assert.equal(await one.supported, true); assert.deepEqual(wire, [['starting', { v: 1, node: 'pc' }]]);
  for (let i = 0; i < 30; i++) { d.pass(10000); await settle(); }
  assert.equal(wire.length, 31, '过了三分钟也不停'); assert.equal(one.seen, d.now());
  one.stop(); assert.equal(d.running(), false);
  let sent = 0, upgraded = false;
  const c = fakeTimers(), old = announcer(async () => { sent++; if (!upgraded) throw Object.assign(Error('没有'), { status: 404 }); return { v: 1, warming: true }; }, 'pc', c);
  assert.equal(await old.supported, false); assert.equal(sent, 1);
  c.pass(10000); await settle(); assert.equal(sent, 1); assert.equal(await old.supported, false);
  upgraded = true; c.pass(300000); await settle(); assert.equal(sent, 2); assert.equal(await old.supported, true);
});

test('第一次报到超时或令牌一时读不出：马上重试，不当成旧控制面', async () => {
  for (const e of [Error('隧道请求超时'), Object.assign(Error('节点请求失败'), { status: 401 }), Object.assign(Error('节点请求失败'), { status: 500 })]) {
    let sent = 0;
    const one = announcer(async () => { if (++sent < 3) throw e; return { v: 1, warming: true }; }, 'pc', fakeTimers());
    assert.equal(await one.supported, true); assert.equal(sent, 3);
  }
  let sent = 0;
  const dead = announcer(async () => { sent++; throw Error('连不上'); }, 'pc', fakeTimers());
  assert.equal(await dead.supported, false); assert.equal(sent, 3); assert.equal(dead.seen, 0);
});

test('先登记再起检测；断线重连也是先登记，不等检测', async t => {
  const a = await setup(t); await firstRun(a);
  let broken = false, slow = null, checks = 0; const onlineAtCheck = [];
  const s = a.start({ broken: () => broken, inspect: async () => { checks++; if (slow) await slow.wait; return good(); },
    inspectQuick: async (cfg, dir, id) => { onlineAtCheck.push(a.node().online); return { installed: ['codex', 'agy'].includes(id), loggedIn: true }; } });
  const loop = s.worker.loop();
  await waitFor(() => checks === 1 && s.of('hello').some(h => !h[1].warming), { timeout: 20000, step: 10, message: '要上线并检测完' });
  assert.ok(onlineAtCheck.length && onlineAtCheck.every(Boolean), '起检测时已经在线');
  slow = gate(); broken = true;
  await waitFor(() => a.saved().online === false, { timeout: 20000, step: 10, message: '要认出断线' });
  const before = s.of('hello').length; broken = false;
  await waitFor(() => a.saved().online === true, { timeout: 20000, step: 10, message: '检测没完也要重新上线' });
  assert.ok(s.of('hello')[before][1].warming.includes('codex'), '重连后没复查完的先扣着');
  assert.match(texts(a), /隧道断开，等待重连（ECONNRESET）/); assert.match(texts(a), /已连上控制面，用了 [\d.]+ 秒/);
  slow.open(); await s.worker.stop(); await loop;
});

test('Linux 执行机断线重试时不反复检测工具，控制面能连上才检测一次', async t => {
  const a = await setup(t);
  let broken = false, tries = 0, checks = 0;
  const s = a.start({ hostPlatform: 'linux', inspect: async () => { checks++; return good(); },
    broken: () => { if (broken) tries++; return broken; } });
  const loop = s.worker.loop();
  await waitFor(() => a.saved().online === true, { timeout: 20000, step: 10, message: '先上线' });
  assert.equal(checks, 1);
  broken = true;
  await waitFor(() => tries >= 4, { timeout: 30000, step: 20, message: '断线后要一直重试' });
  assert.equal(checks, 1, '连不上时一次都不检测');
  broken = false;
  await waitFor(() => a.saved().online === true, { timeout: 30000, step: 10, message: '恢复后要重新上线' });
  assert.equal(checks, 2, '连上后重新检测一次再登记');
  await s.worker.stop(); await loop;
});

test('旧控制面不认报到接口：断线后照样检测完再登记', async t => {
  const a = await setup(t);
  let down = false, old = 0;
  const s = a.start({ hostPlatform: 'linux', broken: route => {
    if (down) return true;
    if (route !== 'starting') return false;
    old++; return Object.assign(Error('节点请求失败'), { status: 404 });
  } });
  const loop = s.worker.loop();
  await waitFor(() => a.saved().online === true, { timeout: 20000, step: 10, message: '先上线' });
  down = true;
  await waitFor(() => a.saved().online === false, { timeout: 20000, step: 10, message: '要认出断线' });
  down = false;
  await waitFor(() => a.saved().online === true, { timeout: 30000, step: 10, message: '旧控制面也要能重新上线' });
  assert.ok(old >= 1, '问过报到接口');
  await s.worker.stop(); await loop;
});

test('提前待命：放行前不占锁，放行后用的是同一个进程；停用了就不放行，窗口退出就跟着退', async t => {
  const a = fixture(t), { alive, pidOf } = require('../../local/node-agent.js');
  settings.save(a.dir, a.config);
  require('../../local/caller-auth.js').readSecret(a.dir, 'node.token', true);
  // 只记下真起的进程，不改它们的行为
  const cp = require('child_process'), real = cp.spawn, started = [];
  const file = require.resolve('../../local/node-console.js'); delete require.cache[file];
  cp.spawn = (...args) => { const p = real(...args); if (/node-agent\.js$/.test(String(args[1]?.[0]))) { const one = { p, hold: args[2].env.VPSC_NODE_HOLD, waiting: false }; p.on('message', m => { if (m?.waiting) one.waiting = true; }); started.push(one); } return p; };
  let ui; try { ui = require(file).controller(a.dir, () => 1, null, { loop: true }); } finally { cp.spawn = real; delete require.cache[file]; }
  t.after(() => { ui.stop(); for (const { p } of started) p.kill(); });
  const gone = p => waitFor(() => p.exitCode !== null || p.signalCode !== null, { timeout: 20000, step: 20, message: '进程要退出' });
  const waits = async () => { await waitFor(() => started.at(-1).waiting, { timeout: 20000, step: 20, message: '要进入待命' }); assert.equal(pidOf(a.dir), undefined, '放行前不占锁'); };

  ui.prepare(); ui.prepare();
  assert.equal(started.length, 1, '只叫起一个'); assert.equal(started[0].hold, '1');
  await waits(); assert.ok(alive(started[0].p.pid), '一直等着放行');
  ui.ensure(); ui.ensure();
  await waitFor(() => pidOf(a.dir) === started[0].p.pid, { timeout: 20000, step: 20, message: '放行后同一个进程开始干活' });
  assert.equal(started.length, 1);
  ui.stop(); await gone(started[0].p); assert.equal(pidOf(a.dir), undefined);

  ui.prepare(); assert.equal(started.length, 2); await waits();
  ui.stop(); await gone(started[1].p);
  ui.prepare(); assert.equal(started.length, 3);
  settings.save(a.dir, { ...a.config, enabled: false });
  ui.ensure(); await gone(started[2].p); assert.equal(pidOf(a.dir), undefined, '停用了不放行');
  ui.prepare(); assert.equal(started.length, 3, '停用了不叫起');
  settings.save(a.dir, a.config);
  ui.ensure(); assert.equal(started.length, 4); assert.equal(started[3].hold, undefined, '没有待命的就照旧现起');
  await waitFor(() => pidOf(a.dir) === started[3].p.pid, { timeout: 20000, step: 20, message: '现起的照常占锁' });
  ui.stop(); await gone(started[3].p);

  ui.prepare(); ui.ensure();
  assert.equal(started.length, 5);
  await waitFor(() => pidOf(a.dir) === started[4].p.pid, { timeout: 20000, step: 20, message: '还没进入待命就放行，信号也不能丢' });
});

test('空闲时模型清单刷新得再慢，也照常领单', async t => {
  const a = await setup(t), g = gate(); let n = 0;
  let at = Date.now();
  const s = a.start({ announce: undefined, modelRefreshMs: 60000, now: () => at, inspect: async () => { if (n++) await g.wait; return good(); } });
  await s.worker.step(); at += 61000;
  const before = s.of('poll').length;
  await s.worker.step(); await s.worker.step();
  assert.equal(n, 2, '同一时间只刷新一次'); assert.ok(s.of('poll').length >= before + 2);
  g.fail(Error('刷新失败'));
  await s.worker.step(); await s.worker.step();
  assert.equal(n, 2, '刷新失败不断线，也不每轮都重来'); assert.equal(a.saved().online, true);
  at += 61000; await s.worker.step(); assert.equal(n, 3, '到点再刷新');
});

test('凌晨的免费模型体检再慢，也照常领单，查完再报', async t => {
  const a = await setup(t), g = gate(), model = 'opencode/deepseek-free'; let probes = 0;
  settings.save(a.dir, { ...a.config, executors: { ...a.config.executors, opencode: { bin: process.execPath } } });
  const s = a.start({ announce: undefined, now: () => Date.parse('2026-12-24T04:10:00+08:00'),
    inspect: async () => ({ ...good(), opencode: { installed: true, loggedIn: true, models: [model] } }),
    freeProbe: async (id, tok) => { probes++; await g.wait; return { out: tok, err: '' }; } });
  await s.worker.step(); await s.worker.step();
  assert.equal(probes, 1, '同一时间只跑一次'); assert.ok(s.of('poll').length >= 2); assert.ok(s.of('poll').every(p => !p[1].freeHealth));
  g.open();
  await waitFor(async () => { await s.worker.step(); return s.of('poll').some(p => p[1].freeHealth?.results.length === 1); }, { timeout: 20000, step: 20, message: '查完要报上去' });
});

test('领单停了但还在报到：不算在线，显示正在连接而不是离线', async t => {
  const pass = clock(t), a = await setup(t), s = a.start(); await s.worker.step();
  assert.equal(a.node().online, true);
  await a.post('starting', { v: 1, node: a.name }); assert.equal(a.node().starting, undefined);
  pass(91000); assert.equal(a.node().online, false); assert.equal(a.node().starting, undefined);
  await a.post('starting', { v: 1, node: a.name });
  assert.equal(a.node().online, false, '心跳不能冒充能领单'); assert.equal(a.node().starting, true);
});

test('卡顿记录：迟到够久才报，带上最久的同步操作', () => {
  const { track, watch } = require('../stall.js');
  let at = 0, fn; const got = [], real = performance.now;
  const stop = watch((...x) => got.push(x), { now: () => at, timers: { setInterval(f) { fn = f; return {}; }, clearInterval() { fn = null; } } });
  at += 3000; fn(); assert.deepEqual(got, []);
  let clockAt = 0; performance.now = () => clockAt;
  try {
    assert.equal(track('快的', () => { clockAt += 10; return 7; }), 7);
    assert.throws(() => track('等 PowerShell', () => { clockAt += 8000; throw Error('坏'); }), /坏/);
  } finally { performance.now = real; }
  at += 11000; fn(); assert.deepEqual(got, [[10, '最久的一步是等 PowerShell（8 秒）']]);
  at += 21000; fn(); assert.equal(got[1][0], 20); assert.match(got[1][1], /没有哪个同步操作超过 1 秒/);
  stop(); assert.equal(fn, null);
});

test('设置页状态：没连上时，三分钟内或还在报到是正在连接，都没有才是离线', t => {
  const pass = clock(t), a = fixture(t), c = controller(a.dir, () => 1, async () => ({ ok: true }));
  assert.equal(c.status().starting, undefined);
  write(a.dir, 'node.lock', JSON.stringify({ pid: process.pid }));
  assert.equal(c.status().starting, true); assert.equal(c.status().online, false);
  write(a.dir, 'node-status.json', JSON.stringify({ online: true, lastSeen: Date.now() }));
  assert.equal(c.status().online, true); assert.equal(c.status().starting, undefined);
  pass(181000); assert.equal(c.status().online, false); assert.equal(c.status().starting, undefined);
  write(a.dir, 'node-status.json', JSON.stringify({ online: false, lastSeen: 0, beatAt: Date.now() }));
  assert.equal(c.status().online, false); assert.equal(c.status().starting, true);
  pass(61000); assert.equal(c.status().starting, undefined);
});

test('推荐验收命令：重启后先用上次扫到的，检测完在后台重扫再补报；红线规则总是现读', async t => {
  const a = await setup(t), root = a.config.projects[0].path, hintFile = path.join(a.dir, 'verify-hints.json');
  const pkg = s => fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: s }));
  const hintsOf = h => (h[1].projects[0].verifySuggest || []).map(x => x.cmd);
  pkg({ test: 'node --test' });
  const one = a.start();
  await waitFor(async () => { await one.worker.step(); return fs.existsSync(hintFile); }, { timeout: 20000, step: 10, message: '要存下扫描结果' });
  await one.worker.stop();
  assert.ok(hintsOf(one.of('hello')[0]).includes('npm test'));
  // 关着的时候两样都改了
  pkg({ lint: 'eslint .' });
  fs.mkdirSync(path.join(root, '.vpsc'), { recursive: true });
  const rules = JSON.stringify({ version: 1, rules: [] });
  fs.writeFileSync(path.join(root, '.vpsc', 'redlines.json'), rules);
  const two = a.start(); await two.worker.step();
  const first = two.of('hello')[0];
  assert.ok(first[1].warming, '是先登记、后检测的那条路');
  assert.ok(hintsOf(first).includes('npm test'), '先用上次的，不现扫');
  assert.ok(first[1].projects[0].redlines || first[1].projects[0].redlinesError, '红线规则当场读到');
  await waitFor(async () => { await two.worker.step(); return hintsOf(two.of('hello').at(-1)).some(c => c.includes('lint')); }, { timeout: 20000, step: 10, message: '后台重扫后要补报' });
  assert.ok(!hintsOf(two.of('hello').at(-1)).includes('npm test'));
});
