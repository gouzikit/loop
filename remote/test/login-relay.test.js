'use strict';
// 执行机账号的网页登录（local/login-relay.js）：官方程序在一个进程里、回环在另一个进程里，真的经标准输入输出转一遍跳转。
// 假官方程序真的在本机起回调口。同一台机器上两边端口会撞，所以假执行机报出来的端口在交给回环前换成另一个，跳转时再换回去。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { relay, MARK } = require('../../local/login-relay.js');
const { exits } = require('../../local/vps-exits.js');

const TIMING = { start: 10e3, total: 20e3, poll: 20, closed: 100, exit: 300, linger: 400 };
const RELAY = JSON.stringify(path.join(__dirname, '../../local/login-relay.js'));
const OFFICIAL = `const http = require('http'), rl = require('readline');
const mode = process.env.FAKE_MODE || '', out = o => process.stdout.write(JSON.stringify(o) + '\\n');
let wait;
const srv = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://localhost');
  if (u.pathname === '/success') return r.end('<h1>登录成功</h1>');
  if (u.searchParams.get('code') !== 'SECRET') { r.statusCode = 400; return r.end('State mismatch'); }
  r.writeHead(302, { location: '/success', 'content-type': 'text/html' }); r.end();
  setTimeout(() => out({ type: 'control_response', response: mode === 'deny' ? { subtype: 'error', request_id: wait, error: 'exchange failed at https://claude.com/x?code=SECRET' } : { subtype: 'success', request_id: wait, response: {} } }), 30);
}).listen(0, '127.0.0.1', () => rl.createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l), k = m.request.subtype;
  if (k === 'claude_oauth_wait_for_completion') { wait = m.request_id; return; }
  if (mode === 'old' && k === 'claude_authenticate') return out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Unsupported' } });
  out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { automaticUrl: 'https://claude.com/cai/oauth/authorize?state=s&redirect_uri=' + encodeURIComponent('http://localhost:' + srv.address().port + '/callback') } } });
}).on('close', () => process.exit(0)));`;

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => http.request(url.replace('localhost', '127.0.0.1'), { method, headers: { host: new URL(url).host, ...headers } }, (res) => {
  let body = ''; res.setEncoding('utf8'); res.on('data', (d) => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body }));
}).on('error', reject).end());

async function setup(t, mode = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-relay-')), official = path.join(dir, 'official.js'), node = path.join(dir, 'node.js');
  fs.writeFileSync(official, OFFICIAL);
  fs.writeFileSync(node, `require(${RELAY}).serve({ tool: 'claude', bin: ${JSON.stringify(official)}, version: '9.9.9', cwd: ${JSON.stringify(dir)}, env: process.env, timing: ${JSON.stringify(TIMING)} })
    .then(() => process.exit(0), () => process.exit(1));`);
  const port = await freePort(), s = { port, page: '', stages: [], open: true };
  const proc = cp.spawn(process.execPath, [node], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, FAKE_MODE: mode }, windowsHide: true });
  s.gone = new Promise((r) => proc.once('close', r));
  t.after(async () => { proc.kill(); await s.gone; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  // 换端口：两边在同一台机器上，不换就撞
  const stdout = new PassThrough();
  proc.stdout.setEncoding('utf8'); proc.stdout.on('data', (d) => stdout.write(d.replace(/(localhost%3A)\d+/g, '$1' + port))); proc.stdout.on('end', () => stdout.end());
  const link = Object.assign(new EventEmitter(), { stdin: proc.stdin, stdout, stderr: proc.stderr, kill: () => proc.kill() });
  proc.once('close', (c) => link.emit('close', c));
  s.run = (openWindow, extra = {}) => relay({ tool: 'claude', start: () => link, timing: TIMING, windowOpen: () => s.open, onStage: (x) => s.stages.push(x), openWindow: async (url) => { s.page = url; return openWindow?.(url); }, ...extra });
  return s;
}
const callback = (s, code = 'SECRET') => `http://localhost:${s.port}/callback?code=${code}&state=s`;

test('授权后跳回本机，经执行机换好登录，成功页也带回浏览器；登完两边都收掉', async (t) => {
  const s = await setup(t);
  let page;
  await s.run(async () => { page = (async () => {
    assert.deepEqual(await get(callback(s, 'other')), { status: 400, location: undefined, body: 'State mismatch' });
    const r = await get(callback(s));
    assert.deepEqual([r.status, r.location], [302, '/success']);
    return get(`http://localhost:${s.port}/success`);
  })(); page.catch(() => {}); });
  assert.deepEqual((await page).body, '<h1>登录成功</h1>');
  assert.match(s.page, /^https:\/\/claude\.com\//);
  assert.deepEqual(s.stages, ['waiting']);
  await s.gone;
  await assert.rejects(get(callback(s)), /ECONNREFUSED/);
});

test('回调口只替登录跳转：别的网站借名、POST、怪路径都不转', async (t) => {
  const s = await setup(t);
  await s.run(async () => {
    const at = `http://localhost:${s.port}/callback?code=SECRET`;
    assert.equal((await get(at, { host: 'evil.test' })).status, 403);
    assert.equal((await get(at, {}, 'POST')).status, 403);
    assert.equal((await get(`http://localhost:${s.port}/${'a'.repeat(17000)}`).catch(() => ({ status: 431 }))).status >= 403, true);
    get(callback(s)).catch(() => {});
  });
});

test('没登成：关窗是取消，授权失败报原因且不带网址，都不退回终端；太旧的标成可以退回', async (t) => {
  const [closed, deny, old] = await Promise.all([setup(t), setup(t, 'deny'), setup(t, 'old')]);
  await Promise.all([
    assert.rejects(closed.run(async () => { setTimeout(() => { closed.open = false; }, 60); }), (e) => !e.unsupported && /隔离窗口关掉了/.test(e.message)),
    assert.rejects(deny.run(async () => { get(callback(deny)).catch(() => {}); }), (e) => !e.unsupported && /登录没有完成/.test(e.message) && !/SECRET|https?:/.test(e.message)),
    assert.rejects(old.run(() => assert.fail('不该开窗口')), (e) => e.unsupported === true),
  ]);
  await Promise.all([closed.gone, deny.gone, old.gone]);
});

test('执行机给的网址不对、端口被占、连接断了：不开窗口或直接说明', async () => {
  const link = () => { const l = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }); l.kill = () => l.emit('close', 0); return l; };
  const run = (l, openWindow = () => assert.fail('不该开窗口')) => relay({ tool: 'claude', start: () => l, openWindow, timing: TIMING });
  const say = (l, o) => l.stdout.write(MARK + JSON.stringify(o) + '\n');
  const url = (host, back) => `https://${host}/a?redirect_uri=${encodeURIComponent(back)}`;
  for (const bad of [url('claude.com.evil.test', 'http://localhost:5/cb'), url('claude.com', 'https://evil.test/cb'), url('auth.openai.com', 'http://localhost:5/cb')]) {
    const l = link(), p = run(l); say(l, { url: bad });
    await assert.rejects(p, /登录网址不对/); l.kill();
  }
  const busy = http.createServer().listen(0, '127.0.0.1'); await new Promise((r) => busy.once('listening', r));
  const l = link(), p = run(l); say(l, { url: url('claude.com', `http://localhost:${busy.address().port}/cb`) });
  await assert.rejects(p, /端口正被占用/); l.kill(); busy.close();
  const d = link(), q = run(d); d.stderr.write('noise\nssh: connect to host x port 22: Connection refused\n'); setImmediate(() => d.emit('close', 255));
  await assert.rejects(q, (e) => !e.unsupported && /连接断了.*Connection refused/.test(e.message));
  // 还没给网址就说「登完了」不算数
  const f = link(), r = run(f); say(f, { done: true }); setImmediate(() => f.emit('close', 0));
  await assert.rejects(r, /没有登录完成/);
});

test('连点两次：还在核对出口时第二次就被拦，只核对一次；没通过、出错、改终端都会放开，可以再点', async () => {
  let checks = 0, reply, terminals = 0;
  const ex = exits({ runOn: () => { checks++; return new Promise((resolve, reject) => { reply = { ok: (o) => resolve({ code: 0, err: '', out: 'VPSC_LOGIN' + JSON.stringify(o) + '\n' }), reject }; }); },
    openLogin: async () => { terminals++; }, openWebLogin: () => {}, relay: () => new Promise(() => {}) });
  const login = (o) => ex.login('exec-a', 'claude', '2', o);
  for (const [settle, want] of [[() => reply.ok({ error: '专属出口不通' }), /专属出口不通/], [() => reply.reject(Error('SSH 断了')), /SSH 断了/]]) {
    const before = checks, first = login();
    await assert.rejects(login(), /正在登录/); await assert.rejects(login({ terminal: true }), /正在登录/);
    assert.equal(checks, before + 1);
    settle(); await assert.rejects(first, want);
    assert.deepEqual(ex.loginStatus('exec-a', 'claude', '2'), { running: false });
  }
  const term = login({ terminal: true }); reply.ok({ ip: '203.0.113.9' }); await term;
  const other = ex.login('exec-a', 'claude', '3'), web = (reply.ok({ ip: '203.0.113.9' }), await other);
  assert.equal(web.web, true); assert.equal(terminals, 1);
  const again = login(); reply.ok({ ip: '203.0.113.9' }); assert.equal((await again).web, true);
  await assert.rejects(login(), /正在登录/, '网页登录没完，占位留着');
});

test('登录按钮：能网页登的不开终端，进度可查，同一个号不重复登；用不了才改终端', async () => {
  const log = []; let end, stage;
  const ex = exits({ runOn: async () => ({ code: 0, err: '', out: 'VPSC_LOGIN{"ip":"203.0.113.9"}\n' }), openLogin: async () => { log.push('终端'); },
    openWindow: async (...a) => { log.push(a.join(' ')); return { ok: true }; }, openWebLogin: (...a) => { log.push('后台 ' + a.join(' ')); },
    relay: (o) => { o.start(); stage = o.onStage; return new Promise((resolve, reject) => { end = { resolve, reject, open: o.openWindow }; }); } });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); return ex.loginStatus('exec-a', 'claude', '2'); };
  assert.deepEqual(ex.loginStatus('exec-a', 'claude', '2'), { running: false });
  assert.deepEqual(await ex.login('exec-a', 'claude', '2'), { ok: true, exit: { ip: '203.0.113.9' }, web: true });
  await end.open('https://claude.com/x'); stage('waiting');
  assert.deepEqual(log.splice(0), ['后台 exec-a claude 2', 'exec-a claude 2 203.0.113.9 https://claude.com/x']);
  assert.deepEqual(await settle(), { running: true, stage: 'waiting' });
  await assert.rejects(ex.login('exec-a', 'claude', '2'), /正在登录/);
  end.resolve();
  assert.equal((await settle()).ok, true);
  await ex.login('exec-a', 'claude', '2'); end.reject(Error('隔离窗口关掉了'));
  assert.deepEqual(await settle(), { running: false, error: '隔离窗口关掉了' });
  log.length = 0;
  await ex.login('exec-a', 'claude', '2'); end.reject(Object.assign(Error('太旧'), { unsupported: true }));
  assert.deepEqual(await settle(), { running: false, terminal: true, browser: { ok: true } });
  assert.deepEqual(log.splice(0), ['后台 exec-a claude 2', 'exec-a claude 2 203.0.113.9', '终端']);
  assert.equal((await ex.login('exec-a', 'claude', '2', { terminal: true })).web, undefined);
  assert.deepEqual(log.splice(0), ['exec-a claude 2 203.0.113.9', '终端'], '人要求用终端就不走后台');
  await ex.login('exec-a', 'opencode', 'default');
  assert.ok(log.includes('终端'), '没有网页登录的程序照旧开终端');
});
