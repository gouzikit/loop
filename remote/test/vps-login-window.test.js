'use strict';
// 执行机账号登录的隔离窗口（local/vps-login-window.js）：出口对得上才开窗口；断线重连；关窗收线；代理账密不离开执行机。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { loginWindow } = require('../../local/vps-login-window.js');

const IP = '203.0.113.9';
const tick = () => new Promise((r) => setImmediate(() => setImmediate(r)));
function setup(t, o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-login-'));
  const s = { dir, opened: [], launched: [], windowOpen: true, clock: 1000, ip: IP, reply: 'VPSC_BRIDGE_UP\n', nextPort: 41000, ...o };
  s.w = loginWindow({ dir, now: () => s.clock, upMs: 200, port: async () => ++s.nextPort,
    openBridge(name, port, sock) {
      const p = new EventEmitter();
      Object.assign(p, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: false });
      p.kill = () => { p.killed = true; setImmediate(() => p.emit('close', null)); };
      const call = { name, port, sock, p, input: '' };
      p.stdin.on('data', (d) => { call.input += d; if (s.reply) p.stdout.write(s.reply); });
      s.opened.push(call);
      return p;
    },
    probe: async (url) => { s.probed = url; return s.ip ? { ok: true, ip: s.ip, ...(s.timezone && { timezone: s.timezone }), ...(s.country && { country: s.country }) } : { ok: false, error: '探测超时' }; },
    launch: async (a) => { if (s.launchError) throw Error(s.launchError); s.launched.push(a); return { ok: true, userDataDir: path.join(a.dataDir, 'browser-profiles', a.tool + '-' + a.slot) }; },
    isOpen: () => s.windowOpen });
  t.after(() => { s.w.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return s;
}

test('出口和执行机核对的一致才开窗口：走本机端口，每台执行机各用各的窗口资料，并透传时区与国家', async (t) => {
  const s = setup(t, { timezone: 'America/Los_Angeles', country: 'US' });
  assert.deepEqual(await s.w.open('exec-a', 'claude', '2', IP), { ok: true });
  const [c] = s.opened, [l] = s.launched;
  const { authToken, ...request } = JSON.parse(c.input);
  assert.deepEqual(request, { executor: 'claude', slot: '2', sock: c.sock });
  assert.ok(/^[a-f0-9]{64}$/.test(authToken));
  assert.match(c.sock, /^\/home\/worker\/\.vpsc-node\/login-[a-f0-9]{16}\.sock$/);
  const proxy = new URL(l.proxyUrl);
  assert.equal(proxy.origin, 'http://127.0.0.1:' + c.port);
  assert.ok(proxy.username === 'bridge' && proxy.password === authToken && s.probed === l.proxyUrl);
  assert.equal(l.dataDir, path.join(s.dir, 'vps', 'browsers', 'exec-a'), '不能和本机同名的号共用登录资料');
  assert.equal(l.url, 'https://claude.ai');
  assert.equal(l.timezone, 'America/Los_Angeles');
  assert.equal(l.country, 'US');
  assert.equal(s.w.opened('exec-a', 'claude', '2'), true); assert.equal(s.w.opened('exec-a', 'claude', '3'), false);
  await s.w.open('exec-a', 'claude', '2', IP, 'https://claude.com/oauth?x=1');
  assert.equal(s.launched.at(-1).url, 'https://claude.com/oauth?x=1', '官方程序给了授权网址就直接开它');
  assert.equal(s.opened.length, 1); s.launched.pop();
  s.windowOpen = false; assert.equal(s.w.opened('exec-a', 'claude', '2'), false); s.windowOpen = true;
  await s.w.open('exec-b', 'codex', 'default', IP);
  assert.ok(JSON.parse(s.opened[1].input).authToken !== authToken);
  assert.equal(s.launched[1].url, 'https://auth.openai.com/codex/device');
  assert.equal(await s.w.open('exec-a', 'opencode', 'default', IP), null, '没有登录网页的程序不开');
  assert.equal(s.opened.length, 2);
});

test('连不上、出口对不上、查不到、浏览器没开成：都不开窗口，线也收掉', async (t) => {
  const cases = [[{ ip: '198.51.100.1' }, /出口对不上/], [{ ip: '' }, /查不到出口：探测超时/], [{ reply: '' }, /超时/],
    [{ reply: 'VPSC_BRIDGE_ERR 这个号没配专属出口\n' }, /没配专属出口/], [{ launchError: '未检测到 Chrome 浏览器' }, /Chrome/]];
  for (const [o, want] of cases) {
    const s = setup(t, { ...o, windowOpen: false });
    await assert.rejects(s.w.open('exec-a', 'claude', '2', IP), want);
    assert.equal(s.launched.length, 0); assert.equal(s.opened[0].p.killed, true); assert.equal(s.w._t.lines.size, 0);
  }
  await assert.rejects(setup(t).w.open('exec-a', 'claude', '2', ''), /没法核对/);
});

test('断线后窗口还开着就在原端口重连；窗口关了就收线', async (t) => {
  const s = setup(t);
  await s.w.open('exec-a', 'claude', '2', IP);
  s.w._t.tick(); await tick();
  assert.equal(s.opened.length, 1, '好好的不重连');
  s.opened[0].p.emit('close', 255);
  s.w._t.tick(); s.w._t.tick(); await tick();
  assert.equal(s.opened.length, 2); assert.equal(s.opened[1].port, s.opened[0].port); assert.notEqual(s.opened[1].sock, s.opened[0].sock);
  assert.ok(JSON.parse(s.opened[1].input).authToken === JSON.parse(s.opened[0].input).authToken);
  s.windowOpen = false;
  s.w._t.tick();
  assert.equal(s.opened[1].p.killed, false, '刚开的窗口给它时间起来');
  s.clock += 61000; s.w._t.tick();
  assert.equal(s.opened[1].p.killed, true); assert.equal(s.w._t.lines.size, 0);
});

test('再点一次登录：同一个出口沿用这条线；出口换了就换端口，不让旧窗口悄悄走新出口', async (t) => {
  const s = setup(t);
  await s.w.open('exec-a', 'claude', '2', IP);
  await s.w.open('exec-a', 'claude', '2', IP);
  assert.equal(s.opened.length, 1); assert.equal(s.launched.length, 2);
  s.ip = '203.0.113.10';
  await s.w.open('exec-a', 'claude', '2', '203.0.113.10');
  assert.ok(JSON.parse(s.opened[1].input).authToken !== JSON.parse(s.opened[0].input).authToken);
  assert.equal(s.opened[0].p.killed, true); assert.notEqual(s.opened[1].port, s.opened[0].port);
});

test('移除执行机：收线，网页登录资料挪走，别的机器不受影响', async (t) => {
  const s = setup(t);
  await s.w.open('exec-a', 'claude', '2', IP); await s.w.open('exec-b', 'claude', '2', IP);
  const root = path.join(s.dir, 'vps', 'browsers');
  for (const n of ['exec-a', 'exec-b']) fs.mkdirSync(path.join(root, n, 'browser-profiles'), { recursive: true });
  s.w.forget('exec-a');
  assert.deepEqual(s.opened.map((c) => c.p.killed), [true, false]);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.removed', 'exec-b']);
  assert.equal(fs.readdirSync(path.join(root, '.removed')).length, 1);
});

test('执行机上的转接真跑一遍：经带账密的上游转出去，不输出账密；没配出口报错；断线就退出并删掉 socket', async (t) => {
  const remote = require('../platform/vps-remote.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const upstream = http.createServer();
  upstream.on('connect', (req, sock) => { seen.push([req.url, req.headers['proxy-authorization']]); sock.write('HTTP/1.1 200 OK\r\n\r\n'); sock.once('data', () => sock.end('hello')); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => upstream.close());
  const nodeConfig = require('../../local/node-config.js');
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ name: 'exec-a', enabled: true, isolation: 'off', concurrency: 0, projects: [],
    executors: { ...Object.fromEntries(nodeConfig.ids.map((id) => [id, { bin: '' }])), claude: { bin: process.execPath, slotProxies: { 2: 'http://ua:p1@127.0.0.1:' + upstream.address().port } } } }));
  const repo = path.join(__dirname, '..', '..').split(path.sep).join('/');
  const root = fs.realpathSync(dir).split(path.sep).join('/');
  const logical = root + '/login-0123456789abcdef.sock';
  const pipe = '\\\\.\\pipe\\vpsc-login-' + process.pid;
  let js = cp.execFileSync('bash', ['-c', 'printf %s ' + remote.LOGIN_BRIDGE.replace('runuser -u worker -- /opt/node22/bin/node -e ', '')], { encoding: 'utf8', windowsHide: true })
    .split('/opt/vps-console/').join(repo + '/').split('/home/worker/.vpsc-node').join(root);
  if (process.platform === 'win32') {
    // Windows 没有 Unix socket 权限位。模拟 POSIX 元数据，路径校验与认证转接仍跑原脚本。
    js = `const testFs=require('fs'),stat=testFs.lstatSync,real=testFs.realpathSync,root=${JSON.stringify(root)},file=${JSON.stringify(logical)};
let mode=0;const uid=require('os').userInfo().uid;
testFs.realpathSync=(p,...a)=>p===root?root:real(p,...a);
testFs.lstatSync=(p,...a)=>p===root?{uid,mode:0o700,isDirectory:()=>true}:p===file?{uid,isSocket:()=>true}:stat(p,...a);
const chmod=testFs.chmodSync,statFile=testFs.statSync;
testFs.chmodSync=(p,n)=>p===file?mode=n:chmod(p,n);
testFs.statSync=(p,...a)=>p===file?{mode}:statFile(p,...a);
` + js.replace('.listen({path:sock})', '.listen({path:' + JSON.stringify(pipe) + '})');
  }
  const token = require('node:crypto').randomBytes(32).toString('hex');
  const start = async (slot, sock, authToken = token) => {
    const p = cp.spawn(process.execPath, ['-e', js], { stdio: 'pipe', windowsHide: true });
    t.after(() => p.kill());
    p.text = ''; p.stdout.on('data', (d) => { p.text += d; }); p.stderr.on('data', (d) => { p.text += d; });
    p.gone = once(p, 'close');
    p.stdin.write(JSON.stringify({ executor: 'claude', slot, sock, authToken }) + '\n');
    for (let i = 0; i < 400 && !/VPSC_BRIDGE/.test(p.text) && p.exitCode === null; i++) await new Promise((r) => setTimeout(r, 25));
    return p;
  };
  const sock = process.platform === 'win32' ? pipe : logical;
  const invalid = await start('2', sock, '');
  await invalid.gone;
  assert.match(invalid.text, /VPSC_BRIDGE_ERR 缺少有效的会话凭据/);
  const none = await start('9', logical);
  await none.gone;
  assert.match(none.text, /VPSC_BRIDGE_ERR 这个号没配专属出口/);
  const invalidPath = await start('2', path.join(dir, '..', 'login-0123456789abcdef.sock'));
  await invalidPath.gone;
  assert.match(invalidPath.text, /临时转接路径不安全/);
  const occupied = logical.replace('0123456789abcdef', 'fedcba9876543210');
  fs.writeFileSync(occupied, 'untouched');
  const conflict = await start('2', occupied);
  await conflict.gone;
  assert.match(conflict.text, /临时转接路径不安全/);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'untouched');
  const p = await start('2', logical);
  assert.match(p.text, /VPSC_BRIDGE_UP/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(sock + '.auth'), false);
  const ask = async (target, credential = token) => {
    const auth = credential ? 'Proxy-Authorization: Basic ' + Buffer.from('bridge:' + credential).toString('base64') + '\r\n' : '';
    const c = net.connect(sock); let got = '';
    c.on('data', (d) => { got += d; if (/200 Conn/.test(got) && !/hello/.test(got)) c.write('hi'); if (/hello/.test(got)) c.end(); });
    c.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
    await once(c, 'close');
    return got;
  };
  assert.match(await ask('claude.ai:443', ''), /407/);
  assert.match(await ask('claude.ai:443', 'wrong'), /407/);
  assert.match(await ask('claude.ai:443'), /200 Connection Established[\s\S]*hello/);
  assert.match(await ask('127.0.0.1:22'), /403/);
  assert.deepEqual(seen, [['claude.ai:443', 'Basic ' + Buffer.from('ua:p1').toString('base64')]]);
  assert.doesNotMatch(p.text, /ua:|p1/);
  assert.ok(!p.text.includes(token));
  p.stdin.end();
  await p.gone;
  if (process.platform !== 'win32') assert.equal(fs.existsSync(sock), false);
});

test('断线重连要重查出口，失配立即收线且不能再自动重连', async t => {
  const s = setup(t);
  await s.w.open('exec-a', 'claude', '2', IP);
  s.opened[0].p.emit('close', 255);
  s.ip = '203.0.113.10';
  s.w._t.tick();
  await assert.rejects(s.launched[0].dial(), /尚未核对/);
  await tick();
  assert.equal(s.opened[1].p.killed, true);
  assert.equal(s.w._t.lines.size, 0);
  s.w._t.tick();
  await tick();
  assert.equal(s.opened.length, 2);
});

test('执行机已移除但本机浏览器资料无法归档时明确告警', t => {
  const s = setup(t);
  const root = path.join(s.dir, 'vps', 'browsers');
  fs.mkdirSync(path.join(root, 'exec-a'), { recursive: true });
  fs.writeFileSync(path.join(root, '.removed'), 'fixture');
  assert.match(s.w.forget('exec-a'), /归档失败/);
});
