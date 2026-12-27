'use strict';
// 隔离窗口的转接按进程放行（local/browser-peer.js）：只认回环自己开的浏览器和它的下级；查不到、对不上、出错都不放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { browserPeers } = require('../../local/browser-peer.js');
const bridge = require('../../local/exit-bridge.js');
const slotProxy = require('../../local/slot-proxy.js');

const sock = (port) => ({ remoteAddress: '127.0.0.1', remotePort: port, localAddress: '127.0.0.1', localPort: 9000 });
const owner = (rows) => async () => new Map(Object.entries(rows).map(([port, pid]) => [`127.0.0.1:${port}>127.0.0.1:9000`, pid]));
const connect = (url, target = 'claude.ai:443') => new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: new URL(url).port, method: 'CONNECT', path: target })
  .on('connect', (res, s) => { s.destroy(); resolve(res.statusCode); }).on('error', reject).end());

test('只放行回环开的浏览器和它的下级；别的程序、查不到的、进程号被重复使用的都不放', async () => {
  let clock = 100000;
  const tree = new Map([[10, { parent: 1, at: 100050 }], [11, { parent: 10, at: 100300 }], [12, { parent: 11, at: 100400 }],
    [20, { parent: 1, at: 50000 }], [21, { parent: 20, at: 100500 }], [13, { parent: 10, at: 90000 }]]);
  const peers = browserPeers({ now: () => clock, processes: async () => tree, connections: owner({ 1: 10, 2: 11, 3: 12, 4: 20, 5: 21, 6: 13, 7: 99 }) });
  assert.equal(await peers.allow(sock(1)), false, '还没登记浏览器');
  const child = Object.assign(new EventEmitter(), { pid: 10 });
  peers.add(child);
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((p) => peers.allow(sock(p)))), [true, true, true, false, false, false, false, false]);

  // 浏览器更新后自己重开：原进程退了，它当时启动的新进程仍算；退出以后才出现的同号下级不算
  clock = 200000; child.emit('exit', 0); tree.delete(10);
  tree.set(30, { parent: 10, at: 199900 }); tree.set(31, { parent: 10, at: 300000 }); tree.set(32, { parent: 30, at: 200100 });
  const later = browserPeers({ now: () => clock, processes: async () => tree, connections: owner({ 1: 30, 2: 31, 3: 32 }) });
  clock = 100000; later.add(child); clock = 200000; child.emit('exit', 0);
  assert.deepEqual(await Promise.all([1, 2, 3].map((p) => later.allow(sock(p)))), [true, false, true]);
  // 原进程号后来给了别的程序
  tree.set(10, { parent: 1, at: 400000 });
  const reused = browserPeers({ now: () => 100000, processes: async () => tree, connections: owner({ 1: 10 }) });
  reused.add({ pid: 10 });
  assert.equal(await reused.allow(sock(1)), false);
});

test('查询合并、结果记 5 分钟；连接表总是查连接之后的那次；查询出错不放行也不记住', async () => {
  let clock = 1000, conns = 0, trees = 0, broken = true, release;
  const gate = new Promise((r) => { release = r; });
  const rows = {};
  const peers = browserPeers({ now: () => clock,
    connections: async () => { const n = ++conns, seen = { ...rows }; if (n === 1) await gate; return owner(seen)(); },
    processes: async () => { trees++; if (broken) throw Error('查询失败'); return new Map([[10, { parent: 1, at: 1000 }]]); } });
  peers.add({ pid: 10 });
  rows[1] = 10;
  const first = peers.allow(sock(1));
  rows[2] = 10; rows[3] = 10; // 第一次查询开始之后才连上的
  const rest = [peers.allow(sock(2)), peers.allow(sock(3))];
  const all = Promise.allSettled([first, ...rest]);
  release();
  assert.ok((await all).every((r) => r.status === 'rejected'));
  assert.equal(conns, 2, '后两条合成一次');
  broken = false; trees = 0;
  assert.equal(await peers.allow(sock(1)), true);
  assert.equal(await peers.allow(sock(2)), true);
  assert.equal(trees, 1);
  clock += 5 * 60e3 + 1;
  assert.equal(await peers.allow(sock(3)), true);
  assert.equal(trees, 2, '过期重新核对');
});

test('隔离窗口不接调试通道，直接打开登录页；转接只放行这个浏览器，出口换了各走各的', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-peer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chromeExe = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chromeExe, '');
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const proxyUrl = `http://user:top-secret@127.0.0.1:${srv.address().port}`;
  const dialed = [];
  let pid = 4321;
  const server = await bridge.windowUrl(proxyUrl, {
    dial: async (up, host) => { dialed.push([up, host]); const s = new (require('node:stream').PassThrough)(); return s; },
    lookup: { connections: async () => ({ get: () => pid }), processes: async () => new Map([[4321, { parent: 1, at: Date.now() }], [5, { parent: 1, at: 1 }]]) },
  });
  assert.equal(await connect(server), 403, '窗口还没开，谁都不放');
  let run;
  const r = await slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl, chromeExe, piped: false, timezone: 'America/New_York', url: 'https://claude.com/oauth?x=1',
    launch: (_e, args, opts) => { run = { args, opts }; return Object.assign(new EventEmitter(), { pid: 4321, unref() {}, kill() {} }); } });
  assert.ok(!run.args.some((a) => /remote-debugging|enable-automation|AutomationControlled/.test(a)));
  assert.equal(run.args.at(-1), 'https://claude.com/oauth?x=1');
  assert.ok(run.args.includes('--proxy-server=' + server));
  assert.equal(run.opts.stdio, 'ignore');
  assert.equal(run.opts.env.TZ, 'America/New_York');
  assert.ok(!JSON.stringify([run.args, r]).includes('top-secret'));
  assert.equal(await connect(server), 200);
  assert.deepEqual(dialed, [[proxyUrl, 'claude.ai']]);
  assert.equal(await connect(server, '192.168.1.1:443'), 403, '目标检查照旧');
  pid = 5;
  assert.equal(await connect(server), 403, '别的程序');
  assert.notEqual(await bridge.windowUrl(proxyUrl + '0', { lookup: {} }), server);
  assert.throws(() => bridge.attachWindow({ kill() { pid = 'killed'; } }, 'http://127.0.0.1:1'), /转接已断开/);
  assert.equal(pid, 'killed');
});

test('真的查系统：登记过的子进程连得上，没登记的本进程连不上；不是 Windows 就查不了，都不放行', { timeout: 60000 }, async (t) => {
  const upstream = 'http://127.0.0.1:1/real-lookup';
  const server = await bridge.windowUrl(upstream, { dial: async () => new (require('node:stream').PassThrough)() });
  const code = `process.stdin.once('data', () => require('http').request({ host: '127.0.0.1', port: ${new URL(server).port}, method: 'CONNECT', path: 'claude.ai:443' })
    .on('connect', (r) => { console.log(r.statusCode); process.exit(0); }).end());`;
  const child = cp.spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => child.kill());
  bridge.attachWindow(child, upstream);
  child.stdin.write('go');
  const out = new Promise((r) => { let s = ''; child.stdout.on('data', (d) => { s += d; }); child.once('close', () => r(s.trim())); });
  assert.deepEqual(await Promise.all([out, connect(server)]), [process.platform === 'win32' ? '200' : '403', 403]);
});
