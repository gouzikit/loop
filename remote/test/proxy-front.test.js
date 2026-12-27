'use strict';
// 专属代理经 AI 专用前置（docs/ai-front.md）：前置只搬运，出口永远是专属代理。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const front = require('../../local/proxy-front.js');
const slotProxy = require('../../local/slot-proxy.js');
const nodeConfig = require('../../local/node-config.js');
const nodeConsole = require('../../local/node-console.js');
const { openExit } = require('../../local/exit-bridge.js');
const slotExit = require('../slot-exit.js');
const { maskProxy, egressStatus } = require('../security-egress.js');

const HOST = 'home.example.net', USER = 'resi-user', PASS = 'resi-secret';
const listen = (t, server) => new Promise((resolve) => {
  const socks = new Set();
  server.on('connection', (s) => { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s)); });
  t.after(() => { for (const s of socks) s.destroy(); server.close(); });
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
// 假 Clash：记下每个 CONNECT 的目标和收到的全部明文；只会转到「专属代理」，别的目标照样放行到一个「机场出口」计数器
async function fakeClash(t, proxyPort, { status = 200 } = {}) {
  const seen = { targets: [], headers: [], bytes: [] };
  const server = http.createServer();
  server.on('connect', (req, sock) => {
    seen.targets.push(req.url); seen.headers.push(JSON.stringify(req.headers));
    if (status !== 200) return sock.end(`HTTP/1.1 ${status} No\r\n\r\n`);
    const up = net.connect(proxyPort, '127.0.0.1');
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
    up.on('close', () => sock.destroy()); sock.on('close', () => up.destroy());
    sock.on('data', (d) => seen.bytes.push(d));
    sock.write('HTTP/1.1 200 Connection established\r\n\r\n'); // 真 Clash 也是先答 200 再去连
    sock.pipe(up); up.pipe(sock);
  });
  return { port: await listen(t, server), seen };
}
// 假 SOCKS5 专属代理：要账密；接通后回显
async function fakeSocks(t, pass = PASS) {
  const seen = [];
  const server = net.createServer((s) => {
    let step = 0;
    s.on('data', (d) => {
      if (step === 0) { step = 1; return s.write(Buffer.from([5, 2])); }
      if (step === 1) {
        const n = d[1], ok = d.subarray(2, 2 + n).toString() === USER && d.subarray(3 + n).toString() === pass;
        step = 2; s.write(Buffer.from([1, ok ? 0 : 1])); if (!ok) s.end();
        return;
      }
      if (step === 2) { step = 3; seen.push({ atyp: d[3], host: d.subarray(5, 5 + d[4]).toString(), port: d.readUInt16BE(5 + d[4]) }); return s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); }
      s.write(d);
    });
  });
  return { port: await listen(t, server), seen };
}
async function fakeHttp(t, pass = PASS) {
  const seen = [];
  const server = http.createServer();
  server.on('connect', (req, sock) => {
    if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(`${USER}:${pass}`).toString('base64')) return sock.end('HTTP/1.1 407 Auth\r\n\r\n');
    seen.push(req.url); sock.write('HTTP/1.1 200 OK\r\n\r\n'); sock.pipe(sock);
  });
  return { port: await listen(t, server), seen };
}
const echo = (sock) => new Promise((resolve, reject) => { sock.once('data', (d) => { sock.destroy(); resolve(d.toString()); }); sock.once('error', reject); sock.write('ping'); });
const addr = (type, port) => front.withFront(`${type}://${USER}:${PASS}@${HOST}:1080`, port);
const withSlot = (url) => { const c = nodeConfig.defaults(); c.executors.claude = { bin: '', slotProxies: { work: url } }; if (front.frontOf(url)) c.frontPort = front.frontOf(url); return c; };
// 像命令行程序那样向转接要一条隧道，返回状态码
const ask = (bridge, target) => new Promise((resolve, reject) => {
  const u = new URL(bridge.url);
  const req = http.request({ host: u.hostname, port: u.port, method: 'CONNECT', path: target,
    headers: { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64') } });
  req.on('connect', (res, sock) => { sock.on('error', () => {}); sock.destroy(); resolve(res.statusCode); });
  req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
  req.on('error', reject); req.end();
});

test('两跳：Clash 只见到专属代理的地址；账密和目标域名在隧道里交给专属代理，域名由它解析', async (t) => {
  for (const [type, make] of [['socks5', fakeSocks], ['http', fakeHttp]]) {
    const proxy = await make(t), clash = await fakeClash(t, proxy.port);
    assert.equal(await echo(await slotProxy.connectThroughProxy(addr(type, clash.port), 'claude.ai', 443, 5000)), 'ping');
    assert.deepEqual(clash.seen.targets, [`${HOST}:1080`]);
    assert.doesNotMatch(clash.seen.headers.join(), /resi-|authorization|claude\.ai/i, '给 Clash 的请求里没有账密和目标网站');
    assert.deepEqual(proxy.seen, type === 'http' ? ['claude.ai:443'] : [{ atyp: 3, host: 'claude.ai', port: 443 }]);
  }
});

test('HTTPS 专属代理：隧道里先加密再验账密，中转的一方看不到', async (t) => {
  const sink = await listen(t, net.createServer((s) => s.once('data', () => setTimeout(() => s.destroy(), 20))));
  const clash = await fakeClash(t, sink);
  await assert.rejects(slotProxy.connectThroughProxy(addr('https', clash.port), 'claude.ai', 443, 5000));
  const sent = Buffer.concat(clash.seen.bytes);
  assert.equal(sent[0], 0x16, '第一个字节是 TLS 握手');
  assert.ok(sent.includes(HOST), '按专属代理的域名核对证书');
  assert.equal(sent.includes('Proxy-Authorization') || sent.includes('claude.ai'), false);
});

test('专属代理账密不对或离线：转接回 502，绝不改走 Clash 的出口，也不直连', async (t) => {
  for (const [type, make] of [['socks5', fakeSocks], ['http', fakeHttp]]) {
    const proxy = await make(t, 'changed'), clash = await fakeClash(t, proxy.port);
    const bridge = await openExit(withSlot(addr(type, clash.port)), 'claude', 'work');
    t.after(() => bridge.close());
    assert.equal(await ask(bridge, 'claude.ai:443'), 502);
    assert.deepEqual([...new Set(clash.seen.targets)], [`${HOST}:1080`], 'Clash 从没收到过目标网站');
    assert.deepEqual(proxy.seen, []);
  }
  const gone = net.createServer(), port = await new Promise((r) => gone.listen(0, '127.0.0.1', () => r(gone.address().port)));
  await new Promise((r) => gone.close(r));
  const clash = await fakeClash(t, port), bridge = await openExit(withSlot(addr('socks5', clash.port)), 'claude', 'work');
  t.after(() => bridge.close());
  assert.equal(await ask(bridge, 'claude.ai:443'), 502);
  assert.deepEqual([...new Set(clash.seen.targets)], [`${HOST}:1080`]);
});

test('中转不放宽目标检查：IPv6、内网、元数据地址都到不了 Clash', async (t) => {
  const proxy = await fakeSocks(t), clash = await fakeClash(t, proxy.port);
  const bridge = await openExit(withSlot(addr('socks5', clash.port)), 'claude', 'work');
  t.after(() => bridge.close());
  for (const bad of ['[2606:4700::1]:443', '169.254.169.254:80', '192.168.1.1:443', '127.0.0.1:7897', 'router.lan:443']) assert.notEqual(await ask(bridge, bad), 200, bad);
  assert.deepEqual(clash.seen.targets, []);
  assert.equal(await ask(bridge, 'claude.ai:443'), 200);
});

test('前置没起来就直接报错：不碰别的端口，不直连，报错不带账密', async (t) => {
  const other = await fakeClash(t, (await fakeSocks(t)).port);
  const gone = net.createServer(), port = await new Promise((r) => gone.listen(0, '127.0.0.1', () => r(gone.address().port)));
  await new Promise((r) => gone.close(r));
  const url = addr('socks5', port);
  const say = new RegExp(`AI 专用前置（127\\.0\\.0\\.1:${port}）没开或连不上.*请先打开 Clash`);
  for (const run of [() => slotProxy.connectThroughProxy(url, 'claude.ai', 443, 5000), () => slotProxy.assertProxyReady(url, { slot: 'work' })]) {
    await assert.rejects(run(), (e) => say.test(e.message) && !/resi-/.test(e.message));
  }
  assert.match(await slotProxy.loginBlocked(url, 'claude', { dial: async () => { throw Error('x'); } }), say);
  assert.deepEqual(other.seen.targets, []);
  const refuse = await fakeClash(t, 1, { status: 503 });
  await assert.rejects(slotProxy.connectThroughProxy(addr('http', refuse.port), 'claude.ai', 443, 5000), /不肯中转（HTTP 503）/);
  assert.equal((await front.check(port)).up, false);
});

test('前置的写法只认本机端口；写坏了抛错，不会当成没有而直连；本机地址不能再套一层', async () => {
  assert.equal(front.frontOf('http://h.example:1'), 0);
  assert.equal(front.frontOf('http://h.example:1#via=127.0.0.1:17897'), 17897);
  for (const bad of ['#via=127.0.0.1:7897', '#via=127.0.0.1:7890', '#via=127.0.0.1:7898', '#via=127.0.0.1:7904', '#via=127.0.0.1:17904', '#via=127.0.0.1:0', '#via=127.0.0.1:70000', '#via=10.0.0.1:17897', '#via=127.0.0.1:17897x', '#x']) {
    assert.throws(() => front.frontOf('http://h.example:1' + bad), /中转设置无效/);
    assert.equal(nodeConfig.validSlotProxy('http://h.example:1' + bad), false);
    await assert.rejects(slotProxy.connectThroughProxy('http://h.example:1' + bad, 'claude.ai', 443, 500), /中转设置无效/);
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '127.0.0.2', '0.0.0.0', '[::ffff:127.0.0.1]']) {
    assert.throws(() => front.withFront(`http://${host}:7898`, 17897), /中转设置无效/, host);
  }
  assert.equal(nodeConfig.validProxyUrl('http://h.example:1#via=127.0.0.1:17897'), false, '粘贴和批量导入用的检查不收');
});

test('挑端口：避开 Clash 日常端口、已经是谁的出口的、正被占用的', async () => {
  const cfg = nodeConfig.defaults();
  assert.equal(await front.pickPort(cfg, { busy: async () => false }), 17897);
  cfg.executors.codex = { bin: '', proxy: 'http://127.0.0.1:17898', whitelistProxy: 'socks5://localhost:17897' };
  assert.equal(await front.pickPort(cfg, { busy: async (p) => p === 17899 }), 17900);
});

test('配置：中转端口只能是回环装的那一个；它不能同时是谁的出口；日常端口不能当前置', () => {
  const dir = os.tmpdir(), make = (frontPort, via, more = {}) => ({ ...nodeConfig.defaults(), name: 'local-pc', enabled: false, ...(frontPort && { frontPort }),
    executors: { ...nodeConfig.defaults().executors, claude: { bin: '', slotProxies: { a: `http://h.example:1#via=127.0.0.1:${via}` }, ...more } } });
  assert.equal(nodeConfig.validate(make(17897, 17897), dir).frontPort, 17897);
  assert.throws(() => nodeConfig.validate(make(17897, 17898), dir), /不是回环装的/);
  assert.throws(() => nodeConfig.validate(make(0, 17897), dir), /不是回环装的/);
  assert.throws(() => nodeConfig.validate(make(7897, 7897), dir), /不能当 AI 专用前置|无效/);
  assert.throws(() => nodeConfig.validate(make(17897, 17897, { whitelistProxy: 'http://127.0.0.1:17897' }), dir), /不能当 AI 专用前置/);
  // 读取和启动时同样只认这一个端口：配置被改成别的中转就拦下，不当成没绑定
  assert.doesNotThrow(() => nodeConfig.assertExitConfig(make(17897, 17897)));
  for (const bad of [make(17897, 17898), make(0, 17897), make(17897, 7897)]) assert.throws(() => nodeConfig.assertExitConfig(bad), { status: 503, slotExit: true });
});

test('没写类型的粘贴地址：装了前置就经它认类型，返回的仍是代理自己的地址；本机地址不经', async () => {
  const text = `${HOST}:1080:${USER}:${PASS}`, seen = [];
  const dial = async (u) => { seen.push(front.frontOf(u)); if (!u.startsWith('http:')) throw Error('x'); };
  assert.equal(await slotProxy.resolvePastedProxy(text, { dial, via: 17897 }), `http://${USER}:${PASS}@${HOST}:1080`);
  await slotProxy.resolvePastedProxy('127.0.0.1:7898', { dial, via: 17897 });
  assert.deepEqual(seen, [17897, 17897, 0, 0]);
});

const script = (t, text) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-verge-')); t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(root, 'profiles')); fs.writeFileSync(path.join(root, 'profiles.yaml'), '');
  const file = path.join(root, 'profiles', 'Script.js'); fs.writeFileSync(file, text); return file;
};
test('向导接口：检测 → 写入 → 一次绑好 → 移除；账密不回页面；撞号、撞代理、动专线都拒', async (t) => {
  const proxy = await fakeSocks(t), clash = await fakeClash(t, proxy.port), own = 'function main(c) { return c; }\n// 我的\n', file = script(t, own);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-front-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const d = nodeConfig.defaults(dir);
  d.executors.codex = { bin: '', whitelistProxy: 'http://127.0.0.1:7904', slotProxies: { main: 'http://localhost:7904', old: 'http://u:p@9.9.9.9:1' } };
  nodeConfig.save(dir, { ...d, name: 'local-pc', enabled: false });
  const ctrl = nodeConsole.controller(dir, () => 0, async () => ({}), { loop: true, clashScript: () => file });
  const act = (action, b = {}) => ctrl.action({ action, executor: 'codex', ...b });
  t.mock.method(front, 'pickPort', async () => clash.port);
  let ok = false; t.mock.method(front, 'check', async () => ok ? { up: true, ok: true } : { up: false, ok: false, error: '没起来' });

  let st = await act('exit-status');
  assert.equal(st.port, 0); assert.equal(st.nextPort, clash.port); assert.equal(st.script.installed, false); assert.equal(st.script.file, file);
  const text = `# 备注\nsocks5://${USER}:${PASS}@${HOST}:1080\nhttps://${USER}:${PASS}@two.example.net:443`;
  const plan = await act('exit-plan', { text });
  assert.deepEqual(plan.lines, [{ line: 2, label: `${HOST}:1080`, type: 'socks5', secure: false }, { line: 3, label: 'two.example.net:443', type: 'https', secure: true }]);
  await assert.rejects(act('exit-bind', { text, slots: ['a', 'b'] }), /还没装/);
  await assert.rejects(act('exit-install', { hash: 'x', port: clash.port }), /变过/);
  assert.equal(fs.readFileSync(file, 'utf8'), own);
  const done = await act('exit-install', { hash: st.script.hash, port: clash.port });
  assert.equal(fs.readFileSync(done.backup, 'utf8'), own);
  assert.equal(done.config.frontPort, clash.port);
  assert.ok(fs.readFileSync(file, 'utf8').startsWith(own));

  await assert.rejects(act('exit-bind', { text, slots: ['a', 'b'] }), /还没起来/);
  ok = true;
  for (const [slots, why] of [[['a', 'a'], /同一个号选了两次/], [['a'], /变过了/], [['', ''], /还没选/], [['main', 'b'], /白名单专线/], [['../x', 'b'], /账号名无效/]]) await assert.rejects(act('exit-bind', { text, slots }), why);
  await assert.rejects(act('exit-bind', { text: 'http://u:p@9.9.9.9:1', slots: ['a'] }), /已经绑给了 old/);
  await assert.rejects(act('exit-plan', { text: text + '\n' + text }), /是同一条代理/);
  await assert.rejects(act('exit-plan', { text: 'http://127.0.0.1:7897' }), /本机端口/);
  await assert.rejects(act('exit-plan', { text: 'x://' + PASS }), (e) => /第 1 行/.test(e.message) && !e.message.includes(PASS));
  await assert.rejects(act('exit-plan', { text: `http://a:b@h.example:1#via=127.0.0.1:${clash.port}` }), /第 1 行/);
  assert.equal(Object.keys(nodeConfig.read(dir).executors.codex.slotProxies).length, 2, '拒绝的一条都没写');
  const r = await act('exit-bind', { text, slots: ['a', 'b'] });
  assert.deepEqual(r.bound, ['a', 'b']);
  assert.equal(JSON.stringify([st, plan, done, r]).includes(PASS), false);
  const ex = nodeConfig.read(dir).executors.codex;
  assert.equal(ex.slotProxies.a, `socks5://${USER}:${PASS}@${HOST}:1080#via=127.0.0.1:${clash.port}`);
  assert.equal(ex.slotProxies.main, 'http://localhost:7904'); assert.equal(ex.proxy, undefined, '不改默认出口');
  assert.deepEqual(r.config.executors.codex.slotFronts, { a: clash.port, b: clash.port });

  // 平时单个绑：默认经前置；选直连、填本机端口就不经；只切走法不用重填账密
  const bound = () => nodeConfig.hasSlotProxy(nodeConfig.read(dir), 'codex', 'c');
  await act('slot-proxy-save', { slot: 'c', proxy: 'http://u:p@8.8.4.4:80' }); assert.equal(front.frontOf(bound()), clash.port);
  await act('slot-proxy-save', { slot: 'c', keep: true, direct: true }); assert.equal(bound(), 'http://u:p@8.8.4.4:80');
  await act('slot-proxy-save', { slot: 'c', keep: true }); assert.equal(front.frontOf(bound()), clash.port);
  await act('slot-proxy-save', { slot: 'c', proxy: 'http://127.0.0.1:7901' }); assert.equal(bound(), 'http://127.0.0.1:7901');
  // 带中转设置的输入、从设置页改前置端口，都不收
  const via = `http://h.example:1#via=127.0.0.1:${clash.port}`;
  await assert.rejects(act('slot-proxy-save', { slot: 'c', proxy: via }));
  await assert.rejects(act('slot-proxy-save-batch', { slotProxies: { c: via } }), /格式无效/);
  await assert.rejects(act('slot-proxy-sync-tier', { ispPool: [via] }), /格式无效/);
  await assert.rejects(act('save', { config: { executors: { codex: { slotProxies: { c: via } } } } }), /地址无效/);
  await act('save', { config: { frontPort: 23456 } }); assert.equal(nodeConfig.read(dir).frontPort, clash.port);

  st = await act('exit-status');
  assert.deepEqual(st.users, ['codex / a', 'codex / b']);
  await assert.rejects(act('exit-remove', { hash: st.script.hash }), /还有 2 个号/);
  for (const slot of ['a', 'b']) await act('slot-proxy-save', { slot, proxy: '' });
  const gone = await act('exit-remove', { hash: st.script.hash });
  assert.ok(gone.backup); assert.equal(fs.readFileSync(file, 'utf8'), own, '移除后和原来一字不差'); assert.equal(gone.config.frontPort, undefined);
  const manual = await act('exit-install', { manual: true, port: clash.port });
  assert.match(manual.text, /回环 AI 专用前置/); assert.equal(fs.readFileSync(file, 'utf8'), own, '手动复制不碰文件');
});

// 登录、对话、查额度、隔离浏览器都从 slot-exit.js 取出口，这里从那个入口走一遍
function confWith(t, url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-front-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(dir, 'flow'));
  const d = nodeConfig.defaults(dir);
  d.executors.codex = { bin: '', slotProxies: { work: url } };
  nodeConfig.save(dir, { ...d, name: 'local-pc', enabled: false, frontPort: front.frontOf(url) });
  return dir;
}
test('经前置的号，登录、对话、查额度、隔离浏览器的总入口都放行，并且真走这条链路', async (t) => {
  const proxy = await fakeSocks(t), clash = await fakeClash(t, proxy.port), url = addr('socks5', clash.port), dir = confWith(t, url);
  assert.equal(slotExit.bound(dir, 'codex', 'work').own, url);
  const ready = await slotExit.ready(dir, 'codex', 'work');
  assert.notEqual(ready.security.status, 'BLOCK');
  assert.equal(await ask({ url: ready.url }, 'claude.ai:443'), 200);
  await slotExit.warm(dir, 'codex', 'work');
  const env = slotExit.childEnv({}, dir, 'codex', 'work');
  assert.equal(env.HTTPS_PROXY, ready.url);
  assert.doesNotMatch(JSON.stringify(env), /resi-|home\.example|via=/, '子进程环境里只有本机转接');
  const quota = await slotExit.open(dir, 'codex', 'work');
  t.after(() => quota.close());
  assert.equal(await ask({ url: quota.env({}).HTTPS_PROXY }, 'chatgpt.com:443'), 200);
  assert.match(await slotExit.loginBlocked(dir, 'codex', 'work'), /经 AI 专用前置.*中转后，还是打不开/, '假代理后面没有真网站');
  let args = [];
  const child = Object.assign(new (require('events'))(), { pid: process.pid, unref() {}, kill() {} });
  await slotExit.openWindow(dir, 'codex', 'work', { chromeExe: process.execPath, piped: false, launch: (_exe, a) => { args = a; return child; } });
  child.emit('exit', 0);
  assert.match(args.join(' '), /--proxy-server=http:\/\/127\.0\.0\.1:\d+/);
  assert.doesNotMatch(args.join(' '), /resi-|via=/);
  assert.deepEqual([...new Set(clash.seen.targets)], [`${HOST}:1080`]);
  assert.ok(proxy.seen.length && proxy.seen.every((x) => x.atyp === 3));
  const audit = fs.readFileSync(path.join(dir, 'flow', 'security-egress.jsonl'), 'utf8');
  assert.match(audit, /via 127\.0\.0\.1:/); assert.doesNotMatch(audit, /resi-|BLOCK/);
});

test('总入口：前置没起来，回 503 并请用户打开 Clash', async (t) => {
  const gone = net.createServer(), port = await new Promise((r) => gone.listen(0, '127.0.0.1', () => r(gone.address().port)));
  await new Promise((r) => gone.close(r));
  await assert.rejects(slotExit.ready(confWith(t, addr('socks5', port)), 'codex', 'work'), (e) => e.status === 503 && /请先打开 Clash/.test(e.message) && !/resi-/.test(e.message));
});

test('体检和审计认得中转写法，写坏的仍算无效，账密不出现', () => {
  const evidence = { ok: true, ip: '203.0.113.9', observedAt: new Date().toISOString() };
  assert.equal(maskProxy(addr('socks5', 17897)), `socks5://${HOST}:1080 via 127.0.0.1:17897`);
  assert.equal(egressStatus({ proxy: addr('http', 17897), evidence }).status, 'PASS');
  for (const bad of ['#x', '#via=127.0.0.1:70000', '#via=10.0.0.1:7897']) assert.equal(egressStatus({ proxy: 'http://h.example:1' + bad, evidence }).status, 'BLOCK', bad);
});

test('default 号经前置、又配了白名单专线：两个套餐对齐入口都存得下，默认出口不带前置', async (t) => {
  const url = `http://${USER}:${PASS}@${HOST}:1080`, via = front.withFront(url, 17897), whitelistProxy = 'http://127.0.0.1:7904';
  const dir = confWith(t, via), home = path.join(dir, 'home');
  const reset = () => nodeConfig.update(dir, (c) => ({ executors: { ...c.executors, claude: { bin: '', whitelistProxy, slotProxies: { default: via } } } }), true);
  const check = () => { const ex = nodeConfig.read(dir).executors.claude; assert.equal(ex.slotProxies.default, via); assert.equal(ex.proxy, url); };
  const ctrl = nodeConsole.controller(dir, () => 0, async () => ({}), { loop: true });
  reset();
  await ctrl.action({ action: 'slot-proxy-sync-tier', executor: 'claude', slots: ['default'], home });
  check(); reset();
  t.mock.method(slotProxy, 'probeExitIp', async () => ({ ok: true, ip: '203.0.113.9', observedAt: new Date().toISOString() }));
  t.mock.method(slotProxy, 'loginBlocked', async () => '');
  t.mock.method(slotProxy, 'planTierWhitelistAllocation', () => ({ changed: true, changes: [], nextSlotProxies: { default: via } }));
  const r = await ctrl.action({ action: 'slot-proxy-probe', executor: 'claude', slots: ['default'] });
  assert.equal(r.tierSync.changed, true, '自动对齐没有因为保存报错被跳过');
  assert.equal(r.results.default.security.status, 'PASS');
  check();
});

test('防泄漏检查把不带中转的原地址也算进去', () => {
  const leaks = nodeConfig.proxyGuard(nodeConfig.proxyEnv('http://home.example.net:1080#via=127.0.0.1:17897', {}));
  assert.equal(leaks('x http://home.example.net:1080 y'), true);
  assert.equal(leaks('没有地址'), false);
});
