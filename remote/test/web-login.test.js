'use strict';
// 网页登录：假官方程序按三家的真实协议说话，真的在本机起回调口；测试扮演浏览器去跳转
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webLogin = require('../web-login.js');

const FAKE = `'use strict';
const http = require('http'), rl = require('readline');
const mode = process.env.FAKE_MODE || '', tool = process.env.FAKE_TOOL;
const out = o => process.stdout.write(typeof o === 'string' ? o : JSON.stringify(o) + '\\n');
const host = { claude: 'https://claude.com/cai/oauth/authorize', codex: 'https://auth.openai.com/oauth/authorize', agy: 'https://accounts.google.com/o/oauth2/auth' }[tool];
const state = 'st' + process.pid;
// 跳转可能比“等结果”的请求先到：两边都到了才报。late：先报成功，过一会儿才回网页
let result = null, waiter = null;
const tell = () => { if (result !== null && waiter) waiter(result); };
const srv = http.createServer((q, r) => {
  const ok = new URL(q.url, 'http://localhost').searchParams.get('state') === state;
  if (mode === 'late' && ok) { result = true; tell(); return setTimeout(() => r.end('ok'), 200); }
  r.writeHead(ok ? 200 : 400, { connection: 'close' });
  r.end(ok ? 'ok' : 'State mismatch', () => setTimeout(() => { if (ok) { result = mode !== 'deny'; tell(); } }, 50));
}).listen(0, '127.0.0.1', () => {
  const back = mode === 'remote' ? 'https://platform.claude.com/cb' : 'http://localhost:' + srv.address().port + '/callback';
  const url = (mode === 'evil' ? 'https://claude.com.evil.test/a' : host) + '?redirect_uri=' + encodeURIComponent(back) + '&state=' + state;
  if (mode === 'exit') process.exit(3);
  if (tool === 'agy') {
    waiter = ok => process.exit(ok ? 0 : 1); tell();
    out('Opening your browser...\\n\\n  ' + url.slice(0, 50)); setTimeout(() => out(url.slice(50) + '\\n\\nWaiting...\\n'), 60);
    return;
  }
  rl.createInterface({ input: process.stdin }).on('line', l => {
    const m = JSON.parse(l);
    if (tool === 'claude') {
      const reply = (response, subtype = 'success') => out({ type: 'control_response', response: { subtype, request_id: m.request_id, ...(subtype === 'success' ? { response } : { error: response }) } });
      if (m.request.subtype === 'initialize') return reply({});
      if (m.request.subtype === 'claude_authenticate') return mode === 'old' ? reply('Unsupported control request subtype', 'error') : reply({ manualUrl: 'https://claude.com/x', automaticUrl: url });
      waiter = ok => ok ? reply({ account: {} }) : reply('exchange failed at https://claude.com/x?code=SECRET', 'error'); tell();
    } else {
      if (m.id === 1) out({ id: 1, result: {} });
      if (m.id === 2) { out({ id: 2, result: { type: 'chatgpt', loginId: 'L1', authUrl: url } }); out({ method: 'account/login/completed', params: { loginId: 'other', success: true } }); }
      waiter = ok => out({ method: 'account/login/completed', params: { loginId: 'L1', success: ok, error: ok ? null : 'denied' } }); tell();
    }
  }).on('close', () => process.exit(0));
});
`;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-login-'));
  const bin = path.join(dir, 'fake.js');
  fs.writeFileSync(bin, FAKE);
  const seen = { urls: [], children: [] };
  t.after(async () => { // Windows 上进程没退完，它的工作目录删不掉
    await Promise.all(seen.children.filter(c => c.pid).map(gone));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const run = (tool, mode = '', extra = {}) => webLogin.login({
    tool, bin, version: '9.9.9', cwd: dir, env: { ...process.env, FAKE_TOOL: tool, FAKE_MODE: mode }, attach: c => seen.children.push(c),
    openUrl: async url => { seen.urls.push(url); visit(url); }, timing: { start: 10e3, total: 20e3, poll: 20, closed: 80, exit: 300, linger: 600 }, ...extra });
  return { run, seen };
}
function visit(url, state) {
  const u = new URL(url), back = new URL(u.searchParams.get('redirect_uri'));
  back.hostname = '127.0.0.1';
  back.searchParams.set('state', state || u.searchParams.get('state'));
  return fetch(back).then(r => r.text());
}
const gone = child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(r => child.once('exit', r));

test('三家都能自动登完：拿到网址就打开，网页跳回后完成，进程不残留', async (t) => {
  const { run, seen } = setup(t);
  await Promise.all(['claude', 'codex', 'agy'].map(tool => run(tool)));
  assert.equal(seen.urls.length, 3);
  assert.ok(seen.urls.every(u => new URL(u).searchParams.get('state')), '反重力分两段输出的网址要拿完整');
  await Promise.all(seen.children.map(gone));
});

test('官方程序先报成功、后回网页：成功页要能送到浏览器，之后进程照样收掉', async (t) => {
  const { run, seen } = setup(t);
  await Promise.all(['claude', 'codex'].map(async tool => {
    let page;
    await run(tool, 'late', { openUrl: async url => { page = visit(url); page.catch(() => {}); } });
    assert.equal(await page, 'ok', tool);
  }));
  await Promise.all(seen.children.map(gone));
});

test('别的登录的校验码跳过来：只回 State mismatch，这次登录继续等，用对的照样能完成', async (t) => {
  const { run } = setup(t), replies = [];
  await run('claude', '', { openUrl: async url => { replies.push(await visit(url, 'old-login')); replies.push(await visit(url)); } });
  assert.deepEqual(replies, ['State mismatch', 'ok']);
});

test('网址不是官方的、不跳回本机的、程序太旧或提前退出：不打开网页，标成可以退回终端', async (t) => {
  const { run, seen } = setup(t);
  await Promise.all([['claude', 'evil'], ['claude', 'remote'], ['claude', 'old'], ['codex', 'exit'], ['agy', 'exit']].map(([tool, mode]) =>
    assert.rejects(run(tool, mode), e => e.unsupported === true, tool + ' ' + mode)));
  assert.equal(seen.urls.length, 0);
  await assert.rejects(run('claude', '', { bin: '' }), e => e.unsupported === true);
  await assert.rejects(run('claude', '', { bin: path.join(os.tmpdir(), '没有这个程序.exe') }), e => e.unsupported === true);
  assert.equal(webLogin.supports('agy', '1.5.27'), false, '老版反重力没有 login 子命令');
  assert.equal(webLogin.supports('opencode', '1'), false);
  for (const back of ['http://u:p@localhost:5/cb', 'http://localhost/cb', 'https://localhost:5/cb']) assert.throws(() => webLogin.checkUrl(['a.test'], 'https://a.test/?redirect_uri=' + encodeURIComponent(back)), /不对/, back);
});

test('授权没成：报错不带网址和代码，也不退回终端', async (t) => {
  const { run } = setup(t);
  for (const tool of ['claude', 'codex', 'agy']) {
    await assert.rejects(run(tool, 'deny'), e => !e.unsupported && /登录没有完成/.test(e.message) && !/SECRET|https?:/.test(e.message), tool);
  }
});

test('关掉隔离窗口就是取消；窗口打不开原样报出去；都要结束官方程序', async (t) => {
  const { run, seen } = setup(t);
  let polls = 0;
  await assert.rejects(run('codex', '', { openUrl: async () => {}, windowOpen: () => ++polls < 3 }), /隔离窗口关掉了/);
  await assert.rejects(run('claude', '', { openUrl: async () => { throw Object.assign(Error('隔离窗口还开着，走的是旧出口'), { status: 409 }); } }), e => e.status === 409);
  await assert.rejects(run('agy', '', { openUrl: async () => {}, timing: { start: 5e3, total: 700, poll: 20, closed: 80, exit: 100 } }), /15 分钟没有登录完成/);
  await Promise.all(seen.children.map(gone));
});

test('登录前先看登录网站：打不开就不起官方程序，直接说清原因', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'web-login-reach-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.codex'));
  const slotExit = require('../slot-exit.js');
  let started = 0, why = '打不开登录网站 auth.openai.com';
  t.mock.method(webLogin, 'login', async () => { started++; });
  t.mock.method(slotExit, 'ready', async () => ({ url: 'http://127.0.0.1:9' }));
  t.mock.method(slotExit, 'loginBlocked', async () => why);
  const ai = require('../ai.js')({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]{1,40}$/, loop: true, listSlotNames: () => ['default'], slotPaths: () => ({ dir: home }), log() {}, loginConsole: async () => { started++; } });
  const run = async () => {
    assert.equal((await ai.handle('/ai/login', 'POST', null, async () => ({ tool: 'codex', auto: true })))[0], 200);
    for (;;) { const [, s] = await ai.handle('/ai/login', 'GET', new URLSearchParams({ tool: 'codex', slot: 'default' })); if (!s.running) return s; await new Promise(r => setTimeout(r, 10)); }
  };
  assert.equal((await run()).error, why); assert.equal(started, 0);
  why = ''; assert.equal((await run()).ok, true); assert.equal(started, 1);
});

test('登录网站检查：隧道不通、握手断开都算打不开，偶发一次不算；直连代理和本机端口给不同的办法', async () => {
  const { loginBlocked } = require('../../local/slot-proxy.js');
  const net = require('node:net'), tls = require('node:tls');
  const cut = net.createServer(s => s.destroy());
  await new Promise(r => cut.listen(0, '127.0.0.1', r));
  const raw = () => new Promise(r => { const s = net.connect(cut.address().port, '127.0.0.1', () => r(s)); });
  const far = 'http://u:SECRET@203.0.113.9:1', near = 'http://127.0.0.1:7898';
  const timeout = async () => { throw Error('代理 CONNECT 超时'); };
  const a = await loginBlocked(far, 'claude', { dial: timeout });
  assert.match(a, /claude\.com、claude\.ai.*多号独立 IP.*执行机（推荐）/); assert.doesNotMatch(a, /SECRET|203\.0/);
  assert.match(await loginBlocked(near, 'codex', { dial: raw }), /auth\.openai\.com.*检查这个端口/);
  const real = tls.connect;
  let n = 0;
  try {
    tls.connect = (_o, ok) => { const s = new (require('node:events').EventEmitter)(); setImmediate(ok); return s; };
    const fake = () => { const s = new net.Socket(); return Promise.resolve(s); };
    assert.equal(await loginBlocked(far, 'codex', { dial: (...x) => n++ ? fake(...x) : timeout() }), '');
  } finally { tls.connect = real; cut.close(); }
  assert.equal(n, 2);
});

test('接口：auto 走网页登录；太旧退回终端并带话；同一家同时只登一个；连点第二次被拦', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'web-login-api-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.codex', '.codex-two']) fs.mkdirSync(path.join(home, d));
  const calls = [];
  let end = null, impl = () => new Promise((resolve, reject) => { end = { resolve, reject }; });
  t.mock.method(webLogin, 'login', o => { calls.push(['网页', o.tool, path.basename(o.env.CODEX_HOME)]); return impl(o); });
  const ai = require('../ai.js')({ HOME: home, CONF_DIR: home, NAME_RE: /^[\w-]{1,40}$/, loop: true, listSlotNames: () => ['default'],
    slotPaths: () => ({ dir: home }), log() {}, loginConsole: async tool => { calls.push(['终端', tool]); } });
  const post = b => ai.handle('/ai/login', 'POST', null, async () => ({ tool: 'codex', ...b }));
  const state = async slot => (await ai.handle('/ai/login', 'GET', new URLSearchParams({ tool: 'codex', slot })))[1];
  const settle = async slot => { for (let i = 0; i < 200 && (await state(slot)).running; i++) await new Promise(r => setTimeout(r, 10)); return state(slot); };

  const [first, again] = await Promise.all([post({ slot: 'two', auto: true }), post({ slot: 'two', auto: true })]);
  assert.deepEqual([first[0], again[0]], [200, 409]);
  const other = await post({ slot: 'default', auto: true });
  assert.equal(other[0], 409); assert.match(other[1].error, /一次只能登录一个号.*「two」/);
  end.reject(Error('隔离窗口关掉了，这次没有登录完成'));
  assert.match((await settle('two')).error, /隔离窗口关掉了/);
  assert.deepEqual(calls, [['网页', 'codex', '.codex-two']]);

  impl = async () => { throw Object.assign(Error('太旧'), { unsupported: true }); };
  assert.equal((await post({ slot: 'two', auto: true }))[0], 200);
  const old = await settle('two');
  assert.equal(old.ok, true); assert.match(old.hint, /改用终端/);
  assert.deepEqual(calls.at(-1), ['终端', 'codex']);

  calls.length = 0;
  assert.equal((await post({ slot: 'two' }))[0], 200); await settle('two');
  assert.deepEqual(calls, [['终端', 'codex']], '不带 auto 的照旧');

  // 跨方式也互斥：隔离窗口和平时的浏览器都要跳回 1455；设备码不占端口，互不拦
  impl = () => new Promise((resolve, reject) => { end = { resolve, reject }; });
  assert.equal((await post({ slot: 'two', auto: true }))[0], 200);
  assert.equal((await post({ slot: 'default' }))[0], 409);
  assert.equal((await post({ slot: 'default', noBrowser: true }))[0], 200); await settle('default');
  end.reject(Error('取消')); await settle('two');
  assert.equal((await post({ slot: 'default' }))[0], 200);
  await settle('default');
});
