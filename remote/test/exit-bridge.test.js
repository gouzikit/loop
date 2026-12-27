'use strict';
// 登录、状态检查、查额度走账号专属出口（local/exit-bridge.js）：CLI 只拿到本机临时代理，账密不进环境变量；
// 上游断了不回落直连，要求专属代理而没配的号不联网。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { openExit, openOrBlock } = require('../../local/exit-bridge.js');
const { deviceLogin, probe, probeModels } = require('../../local/node-executor.js');
const { slotLogin } = require('../../local/node-cli.js');
const { inventory } = require('../../local/node-accounts.js');

const PASS = ['pw', 'fixture'].join('-');
// 假 socks5 上游：核对账密，记下要连的域名，接通后把目标名回给对方
async function upstream(t) {
  const seen = [], socks = new Set();
  const server = net.createServer(s => {
    socks.add(s); s.on('error', () => {});
    let step = 0;
    s.on('data', d => {
      if (step === 0) { step = 1; s.write(Buffer.from([5, 2])); }
      else if (step === 1) { step = 2; s.write(Buffer.from([1, d.includes(PASS) ? 0 : 1])); }
      else if (step === 2) {
        step = 3;
        assert.equal(d[3], 3, '域名交给上游解析');
        seen.push(d.subarray(5, 5 + d[4]).toString());
        s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      } else s.end('via ' + seen.at(-1));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const stop = () => { for (const s of socks) s.destroy(); return new Promise(r => server.close(r)); };
  t.after(stop);
  return { seen, stop, url: `socks5h://user:${PASS}@127.0.0.1:${server.address().port}` };
}
// 像 CLI 那样照环境变量找代理去连一个域名，返回对方回的全部内容
const connect = (proxy, target) => new Promise((resolve, reject) => {
  const u = new URL(proxy), s = net.connect(Number(u.port), u.hostname);
  const auth = u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}\r\n` : '';
  let text = '';
  const done = () => { s.destroy(); resolve(text); };
  s.on('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n${auth}\r\n`));
  s.on('data', d => { if (!text) s.write('hello'); text += d; if (/ (?:403|502) |via /.test(text)) done(); });
  s.on('close', done); s.on('error', reject);
});
const config = (id, slots, requireSlotProxy = true) => ({ requireSlotProxy, isolation: 'bwrap', executors: { [id]: { bin: 'cli', slotProxies: slots } } });
const ok = (text = '') => ({ code: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0) });
function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const old = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
}
function temp(t) {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'exit-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('socks5h 账密上游变成本机 HTTP 代理：环境里没有账密，继承的代理和例外名单都换掉，Claude 带隐私变量', async t => {
  const up = await upstream(t);
  const exit = await openExit(config('claude', { 2: up.url }), 'claude', '2');
  t.after(exit.close);
  const env = exit.env({ PATH: 'p', https_proxy: 'http://old', NO_PROXY: 'api.anthropic.com', DISABLE_TELEMETRY: '0' });
  assert.match(exit.url, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(env[k], exit.url);
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.deepEqual([env.PATH, env.DISABLE_TELEMETRY, env.DISABLE_ERROR_REPORTING, env.DISABLE_BUG_COMMAND], ['p', '1', '1', '1']);
  assert.doesNotMatch(JSON.stringify(env), new RegExp(PASS + '|socks5|user:'));
  assert.match(await connect(env.HTTPS_PROXY, 'api.anthropic.com:443'), /200 [\s\S]*via api\.anthropic\.com/);
  assert.deepEqual(up.seen, ['api.anthropic.com']);
  assert.match(await connect(exit.url, '[2606:4700::1111]:443'), / 403 /);
  assert.match(await connect(exit.url, '10.0.0.1:443'), / 403 /);
  await up.stop();
  assert.match(await connect(exit.url, 'api.anthropic.com:443'), / 502 /, '上游断了只报错，不改走直连');
  assert.equal(up.seen.length, 1);
  await exit.close();
  await assert.rejects(connect(exit.url, 'api.anthropic.com:443'), '用完就关');
});

test('没配专属出口：要求专属代理的节点拦下，不回落公共代理；没要求的照旧，只补隐私变量', async () => {
  const cfg = config('claude', { 2: 'http://a:b@192.0.2.1:1' });
  cfg.executors.claude.proxy = 'http://public.example:1';
  await assert.rejects(openExit(cfg, 'claude', '4'), /没配专属代理/);
  const blocked = await openOrBlock(cfg, 'claude', '4');
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.env({ HTTPS_PROXY: 'http://old' }).HTTPS_PROXY, 'http://127.0.0.1:9');
  const free = await openExit(config('codex', {}, false), 'codex', 'default');
  assert.equal(free.url, '');
  assert.deepEqual(free.env({ HTTPS_PROXY: 'http://old' }), { HTTPS_PROXY: 'http://old' });
});

test('Codex 设备码登录和状态检查从该号出口出去；没配的号只查版本，联网命令一条不跑', async t => {
  const up = await upstream(t), dir = temp(t), cfg = config('codex', { default: up.url });
  const ran = [];
  const launch = async (bin, args, opts) => {
    ran.push(args.join(' '));
    assert.doesNotMatch(JSON.stringify(opts.env), new RegExp(PASS));
    if (args[0] === '--version') return ok('codex-cli 0.179.0');
    assert.match(await connect(opts.env.HTTPS_PROXY, 'auth.openai.com:443'), /via auth\.openai\.com/);
    return ok();
  };
  assert.equal(await deviceLogin('cli', dir, undefined, () => {}, launch, cfg), true);
  const r = await probe('codex', 'cli', dir, dir, false, undefined, launch, undefined, cfg);
  assert.deepEqual([r.installed, r.loggedIn, r.version], [true, true, '0.179.0']);
  assert.deepEqual(up.seen, ['auth.openai.com', 'auth.openai.com']);
  assert.deepEqual(ran, ['login --device-auth', '--version', 'login status']);

  ran.length = 0;
  const none = config('codex', {});
  await assert.rejects(deviceLogin('cli', dir, undefined, () => {}, launch, none), /没配专属代理/);
  const b = await probe('codex', 'cli', dir, dir, false, undefined, launch, undefined, none);
  assert.deepEqual([b.installed, b.loggedIn], [true, false]);
  assert.deepEqual(await probeModels('opencode', 'cli', dir, dir, false, undefined, launch, undefined, config('opencode', {})), { models: [], modelCaps: {} });
  assert.deepEqual(ran, ['--version']);
});

test('Claude 额度从该号出口查；没配出口的号照样列出，但不联网', async t => {
  setEnv(t, { ANTHROPIC_BASE_URL: undefined });
  const up = await upstream(t), home = temp(t), dir = temp(t);
  for (const slot of ['2', '4']) {
    fs.mkdirSync(path.join(home, '.claude-' + slot));
    fs.writeFileSync(path.join(home, '.claude-' + slot, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: ['fixture', slot].join('-') } }));
  }
  t.mock.method(global, 'fetch', async () => { throw Error('不许直连'); });
  const cfg = config('claude', { 2: up.url });
  const rows = await inventory('claude', dir, false, home, { exitFor: slot => openOrBlock(cfg, 'claude', slot) });
  assert.deepEqual(rows.map(r => r.slot), ['2', '4']);
  assert.deepEqual(up.seen, ['api.anthropic.com']);
  assert.equal(global.fetch.mock.callCount(), 0);
});

test('Codex 额度：app-server 拿到的是本机临时代理；没配出口就不启动', async t => {
  const home = temp(t), dir = temp(t), up = await upstream(t);
  setEnv(t, { PATH: home + path.delimiter + process.env.PATH, CODEX_HOME: undefined });
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: ['fixture', 'x'].join('-') } }));
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ executors: { codex: { bin: process.execPath } } }));
  const envs = [];
  const spawn = (_exe, _args, opts) => { envs.push(opts.env); throw Error('测试不真起'); };
  const query = cfg => inventory('codex', dir, false, home, { spawn, exitFor: slot => openOrBlock(cfg, 'codex', slot) });
  await query(config('codex', {}));
  assert.equal(envs.length, 0);
  const rows = await query(config('codex', { default: up.url }));
  assert.deepEqual(rows.map(r => r.slot), ['default']);
  assert.equal(envs.length, 1);
  assert.match(envs[0].HTTPS_PROXY, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.equal(envs[0].CODEX_HOME, path.join(home, '.codex'));
  assert.doesNotMatch(JSON.stringify(envs[0]), new RegExp(PASS));
});

test('执行机终端登录：写进会话读的账号目录，先报出口 IP；出口不通、是 IPv6 或没配都不启动登录', async t => {
  const up = await upstream(t), home = temp(t), dir = temp(t);
  t.mock.method(os, 'homedir', () => home);
  const cfg = config('claude', { 2: up.url }), out = [], runs = [];
  const launch = async (bin, args, opts) => { runs.push({ args, env: opts.env }); };
  const go = (slot, r, c = cfg) => slotLogin(dir, c, 'claude', slot, s => out.push(s), { launch, probeExit: async url => { assert.match(url, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:/); return r; } });
  await go('2', { ok: true, ip: '203.0.113.9', city: 'X', country: 'US', org: 'ISP' });
  assert.deepEqual(runs[0].args, ['auth', 'login']);
  assert.equal(runs[0].env.CLAUDE_CONFIG_DIR, path.join(home, '.claude-2'));
  assert.equal(Object.entries(runs[0].env).find(([k]) => /^path$/i.test(k))[1].split(path.delimiter)[0], path.dirname(process.execPath), 'npm 装的 Codex 要找得到 Node');
  assert.match(out[0], /203\.0\.113\.9 · X · US · ISP/);
  assert.doesNotMatch(out.join('\n') + JSON.stringify(runs), new RegExp(PASS));
  await assert.rejects(go('2', { ok: false, error: '超时' }), /没有开始登录/);
  await assert.rejects(go('2', { ok: true, ip: '2001:db8::1', isIPv6: true }), /IPv6/);
  await assert.rejects(go('4', { ok: true, ip: '203.0.113.9' }), /没配专属代理/);
  await assert.rejects(go('../x', { ok: true }), /账号槽位无效/);
  assert.equal(runs.length, 1);
});

test('执行机上登录：Codex 用设备码，反重力重开授权、网址显示在终端里；1.5.28 以前的反重力没有 login 命令', async t => {
  const home = temp(t), dir = temp(t);
  t.mock.method(os, 'homedir', () => home);
  const go = async id => {
    let got;
    await slotLogin(dir, { ...config(id, {}), requireSlotProxy: false }, id, 'default', () => {}, { launch: async (_bin, args) => { got = args; } });
    return got;
  };
  const seen = version => fs.writeFileSync(path.join(dir, 'node-status.json'), JSON.stringify({ checks: { agy: { version } } }));
  assert.deepEqual(await go('codex'), ['login', '--device-auth']);
  assert.deepEqual(await go('agy'), ['login', '--no-browser'], '没体检过按新版');
  seen('1.6.1'); assert.deepEqual(await go('agy'), ['login', '--no-browser']);
  seen('1.5.27'); assert.deepEqual(await go('agy'), []);
});

test('回环的登录按钮（--own-exit）：节点允许直连、或只有执行者公共代理，没配专属出口照样不登', async t => {
  const up = await upstream(t), home = temp(t), dir = temp(t);
  t.mock.method(os, 'homedir', () => home);
  const runs = [], opts = { ownExit: true, launch: async () => { runs.push(1); }, probeExit: async () => ({ ok: true, ip: '203.0.113.9' }) };
  const cfg = { ...config('claude', { 2: up.url }), requireSlotProxy: false };
  await assert.rejects(slotLogin(dir, cfg, 'claude', 'default', () => {}, opts), /没配专属出口，没有开始登录/);
  cfg.executors.claude.proxy = up.url;
  await assert.rejects(slotLogin(dir, cfg, 'claude', 'default', () => {}, opts), /没配专属出口，没有开始登录/);
  assert.equal(runs.length, 0);
  await slotLogin(dir, cfg, 'claude', '2', () => {}, opts);
  assert.equal(runs.length, 1);
  assert.deepEqual(require('../../local/node-cli.js').parse(['login', 'claude', '2', '--own-exit']), { pos: ['login', 'claude', '2'], opt: { verify: [], ignored: [], ownExit: true } });
});

test('回环的网页登录（--web）：照样先查专属出口；网址走标准输出交出去，断开就收', async t => {
  const { main } = require('../../local/node-cli.js'), { serve, MARK } = require('../../local/login-relay.js');
  assert.equal(require('../../local/node-cli.js').parse(['login', 'claude', '2', '--own-exit', '--web']).opt.web, true);
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'web-login-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ enabled: true, requireSlotProxy: false, executors: { claude: { bin: process.execPath } } }));
  await assert.rejects(main(['login', 'claude', '2', '--own-exit', '--web', '--dir', dir], () => {}), /没配专属出口/);
  const { PassThrough } = require('node:stream');
  const input = new PassThrough(), output = new PassThrough(), url = 'https://claude.com/a?redirect_uri=' + encodeURIComponent('http://localhost:5/cb');
  let said = '', killed = 0; output.on('data', d => { said += d; });
  const p = serve({ tool: 'claude', bin: 'x', input, output, timing: { start: 1, total: 1, poll: 5, closed: 9, exit: 1, linger: 1 },
    login: async o => { o.attach({ kill() { killed++; }, exitCode: 0 }); await o.openUrl(url); assert.equal(o.timing.closed, 0); while (o.windowOpen()) await new Promise(r => setTimeout(r, 5)); throw Error('隔离窗口关掉了'); } });
  await new Promise(r => setImmediate(r)); input.end();
  await assert.rejects(p, /关掉了/);
  assert.equal(said.split('\n')[0], MARK + JSON.stringify({ url }));
  assert.equal(killed, 0, '网址给过了：由登录流程自己收');
});

test('非回环版「登录 Claude」的终端带上已配置的代理；没配照旧，要求专属代理而没配就不开窗口', async t => {
  const up = await upstream(t), dir = temp(t), opened = [];
  t.mock.method(require('node:child_process'), 'spawn', (_exe, _args, opts) => {
    opened.push(opts.env);
    const p = new (require('node:events'))();
    setImmediate(() => p.emit('close', 0));
    return p;
  });
  const file = require.resolve('../../local/node-console.js'), old = require.cache[file];
  delete require.cache[file]; // 它加载时就取走了 spawn，要在换掉之后重新加载
  t.after(() => { if (old) require.cache[file] = old; else delete require.cache[file]; });
  const login = async cfg => {
    require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify(cfg));
    const ui = require(file).controller(dir, () => 19101, async () => ({}));
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
    try { return await ui.action({ action: 'login', executor: 'claude', bin: process.execPath }); }
    finally { Object.defineProperty(process, 'platform', real); }
  };
  const ex = proxy => ({ executors: { claude: { bin: process.execPath, ...(proxy && { proxy }) } } });
  await login(ex(up.url));
  assert.match(opened[0].HTTPS_PROXY, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/, 'Claude 不认 socks，要给它本机转接');
  assert.equal(opened[0].NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.doesNotMatch(JSON.stringify(opened[0]), new RegExp(PASS));
  assert.ok(opened[0].CLAUDE_CONFIG_DIR && opened[0].CLAUDE_NODE_BIN);
  await login(ex(''));
  assert.equal(opened[1].HTTPS_PROXY, process.env.HTTPS_PROXY);
  await assert.rejects(login({ ...ex(up.url), requireSlotProxy: true }), /没配专属代理/);
  assert.equal(opened.length, 2);
});

test('带或不带账密的 HTTP 上游都走认证转接，密码不进子进程环境', async () => {
  const { cliUrl, cliUrlNow } = require('../../local/exit-bridge.js');
  const plain = 'http://127.0.0.1:7898';
  const url = await cliUrl(plain);
  assert.match(url, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.equal(cliUrlNow(plain), url);
  assert.equal(await cliUrl(''), '');

  const authUp = `http://user:${PASS}@198.51.100.10:27841`;
  // 转接尚未就绪时同步取应先返回死端口（绝不回落直连，也不回传原带密地址）
  const before = cliUrlNow(authUp);
  assert.equal(before, 'http://127.0.0.1:9');
  const bridged = await cliUrl(authUp);
  assert.match(bridged, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.doesNotMatch(bridged, new RegExp(PASS + '|user:'));
  assert.equal(cliUrlNow(authUp), bridged);
});
