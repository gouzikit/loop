'use strict';
// 一号一出口：回环主进程起 CLI、查额度、登录、主控对话都走这个号绑定的出口；说不清就拦下，不退回直连
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const nc = require('../../local/node-config.js');
const bridge = require('../../local/exit-bridge.js');
const slotProxy = require('../../local/slot-proxy.js');
const slotExit = require('../slot-exit.js');

const NAME_RE = /^[\w-]{1,40}$/;
const authBridge = /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/;
test('显式 direct 仅对指定的本机 Codex 槽位有效，记录审计，不覆盖代理策略', async t => {
  const h = setup(t, { codex: { slotModes: { '2': 'direct' } } });
  const cfg = nc.read(h.conf);
  assert.equal(nc.publicConfig(cfg).executors.codex.slotModes['2'], 'direct');
  assert.equal(nc.explicitDirect(cfg, 'codex', 'default'), false);
  assert.equal(nc.explicitDirect(cfg, 'claude', '2'), false);
  assert.equal(nc.explicitDirect({ ...cfg, isolation: 'bwrap' }, 'codex', '2'), false);
  const result = await slotExit.ready(h.conf, 'codex', '2');
  assert.equal(result.security.mode, 'direct');
  assert.equal(result.security.allowed, true);
  assert.equal(result.security.status, 'WARN');
  const env = { HTTPS_PROXY: 'http://system.invalid:1234' };
  assert.equal(slotExit.childEnv(env, h.conf, 'codex', '2'), env);
  const audit = JSON.parse(fs.readFileSync(path.join(h.conf, 'flow', 'security-egress.jsonl'), 'utf8').trim());
  assert.equal(audit.mode, 'direct');
  assert.equal(audit.status, 'WARN');
  assert.equal((await slotExit.ready(h.conf, 'codex', 'default')).security.status, 'BLOCK');
  const mandatory = { ...cfg, requireSlotProxy: true };
  assert.equal(nc.explicitDirect(mandatory, 'codex', '2'), false);
  assert.throws(() => nc.boxUpstream(mandatory, 'codex', '2'), /专属代理/);
  cfg.executors.codex.slotProxies = { '2': 'http://127.0.0.1:9' };
  assert.equal(nc.explicitDirect(cfg, 'codex', '2'), false);
  cfg.executors.codex.slotModes['2'] = 'wrong';
  assert.throws(() => nc.validate(cfg, h.conf), /出口模式/);
});
function setup(t, executors = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-exit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, 'home'), conf = path.join(root, 'conf'), bin = path.join(root, 'fake.exe');
  for (const d of [home, path.join(conf, 'flow'), path.join(home, '.claude-2'), path.join(home, '.codex-2')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(bin, '');
  const d = nc.defaults(conf);
  for (const id of ['claude', 'codex', 'agy', 'opencode']) d.executors[id] = { bin: '', ...(executors[id] && { bin, ...executors[id] }) };
  nc.save(conf, { ...d, name: 'local-pc', enabled: false });
  return { root, home, conf, bin, breakConfig() { fs.writeFileSync(path.join(conf, 'node.json'), '{"executors":'); } };
}
async function listener(t, onConn = () => {}) {
  const socks = new Set();
  const s = net.createServer(k => { socks.add(k); k.on('error', () => {}); k.on('close', () => socks.delete(k)); onConn(k); });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { for (const k of socks) k.destroy(); s.close(r); }));
  return s.address().port;
}
const proxiesOf = env => Object.fromEntries(Object.entries(env || {}).filter(([k]) => /^(https?|all)_proxy$/i.test(k)));
const proxyAuthHeader = url => {
  const u = new URL(url);
  return u.username ? `Proxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}\r\n` : '';
};
const fakeProc = () => { const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.stdin = { on() {}, write() {}, end() {} }; p.kill = () => {}; p.pid = 0; setTimeout(() => p.emit('exit', 0), 30); return p; };

test('node.json 读坏：取出口、写环境、预检都抛错；没有 node.json 照旧放行', async (t) => {
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:9' } } });
  assert.equal(slotExit.bound(h.conf, 'claude', '2').own, 'http://127.0.0.1:9');
  assert.deepEqual(slotExit.childEnv({ A: '1', https_proxy: 'http://old' }, h.conf, 'claude', '3'), { A: '1', https_proxy: 'http://old' });
  h.breakConfig();
  const bad = /读不到账号的出口设置.*已拦截启动/;
  assert.throws(() => slotExit.bound(h.conf, 'claude', '2'), bad);
  assert.throws(() => slotExit.childEnv({}, h.conf, 'claude', '2'), bad);
  await assert.rejects(slotExit.ready(h.conf, 'claude', '2'), e => bad.test(e.message) && e.status === 503);
  assert.throws(() => nc.save(h.conf, nc.defaults(h.conf)), /拒绝覆盖/);
  const backups = fs.readdirSync(h.conf).filter(name => name.startsWith('node.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(h.conf, backups[0])), fs.readFileSync(path.join(h.conf, 'node.json')));
  fs.rmSync(path.join(h.conf, 'node.json'));
  assert.equal((await slotExit.ready(h.conf, 'claude', '2')).addr, '');
});

test('requireSlotProxy 没有该账号专属出口时拒绝回落直连', async (t) => {
  const h = setup(t);
  const originalRead = nc.read;
  t.mock.method(nc, 'read', dir => ({ ...originalRead(dir), requireSlotProxy: true }));
  const bad = /没配专属代理.*降级直连/;
  assert.throws(() => slotExit.childEnv({}, h.conf, 'claude', '2'), bad);
  await assert.rejects(slotExit.ready(h.conf, 'claude', '2'), e => e.status === 503 && bad.test(e.message));
});

test('账号或项目设置里写了别的代理：绑了出口的号拦下；写的就是这条、没绑出口的放行', async (t) => {
  const port = await listener(t), own = 'http://127.0.0.1:' + port;
  const h = setup(t, { claude: { slotProxies: { 2: own } } });
  const proj = path.join(h.root, 'proj'), acct = path.join(h.home, '.claude-2', 'settings.json');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  const go = () => slotExit.ready(h.conf, 'claude', '2', { home: h.home, cwd: proj });
  await go();
  fs.writeFileSync(acct, JSON.stringify({ env: { HTTPS_PROXY: own + '/', NO_PROXY: 'localhost' } }));
  await go();
  fs.writeFileSync(acct, '\ufeff' + JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7897' } }));
  await assert.rejects(go(), /HTTPS_PROXY，会盖过它，已拦截启动/);
  fs.writeFileSync(acct, '{"env":{"HTTPS_PROXY":"http://127.0.0.1:7897",}}');
  await assert.rejects(go(), /已拦截启动/, '格式坏了又写着代理：按有冲突算');
  fs.writeFileSync(acct, JSON.stringify({ env: { NO_PROXY: 'localhost,.anthropic.com' } }));
  await assert.rejects(go(), /NO_PROXY/);
  fs.rmSync(acct);
  fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify({ env: { all_proxy: 'http://127.0.0.1:7897' } }));
  await assert.rejects(go(), /settings\.local\.json 的 env 里写了 all_proxy/);
  await slotExit.ready(h.conf, 'claude', '3', { home: h.home, cwd: proj });
});

test('socks5 出口：CLI 拿到的是本机 HTTP 转接，连接真的经上游出去；转接没开好时给没人听的地址', async (t) => {
  const seen = [];
  const port = await listener(t, k => {
    let step = 0;
    k.on('data', d => {
      if (step++ === 0) return k.write(Buffer.from([5, 0]));
      if (step === 2) { seen.push(d.subarray(5, 5 + d[4]).toString() + ':' + d.readUInt16BE(5 + d[4])); return k.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); }
      k.write('回:' + d);
    });
  });
  const up = 'socks5://127.0.0.1:' + port, h = setup(t, { claude: { slotProxies: { 2: up } } });
  assert.equal(bridge.cliUrlNow('socks5://127.0.0.1:1'), 'http://127.0.0.1:9');
  assert.match(await bridge.cliUrl('http://a:1'), authBridge);
  const { url } = await slotExit.ready(h.conf, 'claude', '2', { home: h.home });
  assert.match(url, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.equal(await bridge.cliUrl(up), url, '同一条上游只开一个');
  assert.equal(slotExit.childEnv({}, h.conf, 'claude', '2').HTTPS_PROXY, url);
  const got = await new Promise((resolve, reject) => {
    const k = net.connect(Number(new URL(url).port), '127.0.0.1', () => k.write(`CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n${proxyAuthHeader(url)}\r\n`));
    let text = '';
    k.on('error', reject).on('data', d => { text += d; if (/^HTTP\/1\.1 200/.test(text) && !/回:/.test(text)) k.write('hi'); if (/回:hi/.test(text)) { k.destroy(); resolve(text); } });
  });
  assert.match(got, /回:hi/);
  assert.deepEqual(seen, ['api.example.com:443']);
});

test('回环主进程查 Codex 额度：走该号出口；设置读坏时不起进程', async (t) => {
  const attached = [];
  const attach = slotExit.attachChild;
  t.mock.method(slotExit, 'attachChild', (child, url) => {
    attached.push(url);
    return attach(child, url);
  });
  const h = setup(t, { codex: { slotProxies: { 2: 'http://127.0.0.1:9' } } });
  const id = Buffer.from(JSON.stringify({ email: 'x@example.invalid' })).toString('base64url');
  fs.writeFileSync(path.join(h.home, '.codex-2', 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake', refresh_token: 'fake', id_token: 'a.' + id + '.b' } }));
  const envs = [];
  const make = () => require('../ai.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default'], slotPaths: s => ({ dir: path.join(h.home, '.claude-' + s) }), loop: true,
    spawn: (_b, _a, o) => { envs.push(o.env); return fakeProc(); } });
  await make().quota('codex', '2', true);
  assert.equal(envs.length, 1);
  assert.deepEqual(attached, [envs[0].HTTPS_PROXY]);
  assert.match(envs[0].HTTPS_PROXY, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.equal(Object.keys(proxiesOf(envs[0])).length >= 3, true);
  h.breakConfig();
  const q = await make().quota('codex', '2', true);
  assert.equal(q.error, 'query_failed');
  assert.match(q.detail, /读不到账号的出口设置/);
  assert.equal(envs.length, 1);
});

test('官方登录：设置读坏时回 503、不开窗口', async (t) => {
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:9' } } });
  h.breakConfig();
  let opened = 0;
  const ai = require('../ai.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default', '2'], slotPaths: s => ({ dir: path.join(h.home, '.claude-' + s) }), loop: true,
    loginConsole: async () => { opened++; } });
  const [code, body] = await ai.handle('/ai/login', 'POST', null, async () => ({ tool: 'claude', slot: '2' }));
  assert.equal(code, 503);
  assert.match(body.error, /读不到账号的出口设置/);
  assert.equal(opened, 0);
});

test('官方登录：绑了出口的号配套开隔离窗口；旧窗口没关就不登，窗口打不开带话回去；没绑的照旧', async (t) => {
  const port = await listener(t);
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:' + port } } });
  fs.mkdirSync(path.join(h.home, '.claude-3'));
  const logins = [], windows = [];
  let fail = null;
  const make = () => require('../ai.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default', '2', '3'], slotPaths: s => ({ dir: path.join(h.home, '.claude-' + s) }), loop: true,
    openLoginWindow: async (_c, tool, slot) => { windows.push(tool + ':' + slot); if (fail) throw fail; },
    loginConsole: async (_t, _d, _b, _s, opts) => { logins.push(opts?.proxy || ''); } });
  const login = slot => make().handle('/ai/login', 'POST', null, async () => ({ tool: 'claude', slot }));
  assert.deepEqual(await login('2'), [200, { ok: true }]);
  assert.deepEqual(windows, ['claude:2']);
  assert.match(logins[0], authBridge);
  fail = Object.assign(Error('隔离窗口还开着，走的是旧出口'), { status: 409 });
  const again = await login('2');
  assert.equal(again[0], 409, JSON.stringify(again));
  assert.equal(logins.length, 1);
  fail = Error('未检测到 Chrome');
  const [code, body] = await login('2');
  assert.equal(code, 200);
  assert.match(body.hint, /未检测到 Chrome.*先别用平时的浏览器打开/);
  fail = null; windows.length = 0;
  assert.deepEqual(await login('3'), [200, { ok: true }]);
  assert.deepEqual([windows, logins.at(-1)], [[], '']);

  // 真的那个函数：走绑定的出口，Codex 直接开填设备码的页面
  const chromeExe = path.join(h.root, 'chrome.exe'), runs = [];
  fs.writeFileSync(chromeExe, '');
  const opts = { chromeExe, piped: true, launch: (_e, a) => {
    const { PassThrough } = require('node:stream');
    const input = new PassThrough(), output = new PassThrough(), run = { args: a };
    runs.push(run);
    input.on('data', chunk => {
      const msg = JSON.parse(chunk.toString().slice(0, -1));
      if (msg.method === 'Page.navigate') run.url = msg.params.url;
    });
    queueMicrotask(() => output.write(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 't', targetInfo: { type: 'page' } } }) + '\0'));
    return { stdio: [null, null, null, input, output], unref() {} };
  } };
  nc.update(h.conf, c => ({ executors: { ...c.executors, codex: { ...c.executors.codex, slotProxies: { 2: 'http://127.0.0.1:' + port } } } }));
  await slotExit.openWindow(h.conf, 'claude', '2', opts);
  await slotExit.openWindow(h.conf, 'codex', '2', opts);
  assert.equal(await slotExit.openWindow(h.conf, 'claude', '3', opts), null);
  assert.deepEqual(runs.map(r => r.url), ['https://claude.ai', 'https://auth.openai.com/codex/device']);
  assert.ok(runs.every(r => r.args.some(arg => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(arg) && !arg.endsWith(':' + port))));
});

test('官方登录：绑了出口就不让 CLI 开默认浏览器（PATH 去掉系统目录，Codex 用设备码）；没绑的不变', async () => {
  const { login } = require('../platform/account-cli.js');
  const run = async (tool, win, proxy, extra) => {
    let got;
    await login(tool, os.tmpdir(), win ? 'C:\\cli\\' + tool + '.exe' : '/cli/' + tool, win, (_f, argv, o) => { got = { argv, env: o.env }; const p = new EventEmitter(); queueMicrotask(() => p.emit('exit', 0)); return p; }, proxy ? { proxy } : extra);
    return got;
  };
  const keep = { ...process.env };
  try {
    for (const k of Object.keys(process.env)) if (/^(path|systemroot)$/i.test(k)) delete process.env[k];
    process.env.SystemRoot = 'C:\\Windows';
    process.env.PATH = ['C:\\Windows\\system32', 'c:\\WINDOWS', '"C:\\Windows\\System32\\OpenSSH\\"', '%SystemRoot%\\System32\\Wbem', 'C:\\WindowsTools', 'D:\\node'].join(';');
    assert.equal((await run('claude', true, 'http://127.0.0.1:1')).env.PATH, 'C:\\WindowsTools;D:\\node');
    assert.equal((await run('claude', true)).env.PATH, process.env.PATH);
    assert.equal((await run('codex', true, 'http://127.0.0.1:1')).env.VPSC_LOGIN_ARGS, '"login" "--device-auth"');
    assert.equal((await run('codex', true)).env.VPSC_LOGIN_ARGS, '"login"');
    // 反重力：不带参数的 agy 已登录时直接进聊天，必须用 agy login；1.5.28 以前没有这个子命令
    assert.equal((await run('agy', true)).env.VPSC_LOGIN_ARGS, '"login"');
    assert.equal((await run('agy', true, 'http://127.0.0.1:1')).env.VPSC_LOGIN_ARGS, '"login" "--no-browser"');
    for (const [version, args] of [['1.5.27', ''], ['1.5.28', '"login"'], ['1.6.1', '"login"'], ['2.0.0', '"login"']]) assert.equal((await run('agy', true, '', { version })).env.VPSC_LOGIN_ARGS, args, version);
    assert.equal((await run('claude', true, '', { version: '1.0.0' })).env.VPSC_LOGIN_ARGS, '"auth" "login"');
    // 没绑出口、但选了在隔离窗口里登录：同样不弹默认浏览器，也不凭空带上代理
    const iso = await run('claude', true, '', { noBrowser: true });
    assert.equal(iso.env.PATH, 'C:\\WindowsTools;D:\\node');
    assert.equal(iso.env.BROWSER, 'none');
    assert.equal(iso.env.HTTPS_PROXY, process.env.HTTPS_PROXY);
    assert.equal((await run('codex', true, '', { noBrowser: true })).env.VPSC_LOGIN_ARGS, '"login" "--device-auth"');
    const linux = await run('claude', false, 'http://127.0.0.1:1');
    assert.deepEqual([linux.env.BROWSER, linux.env.PATH], ['true', process.env.PATH]);
    // 清理可能干扰官方 OAuth 登录的云端/刷新令牌环境变量与大小写混合 No_Proxy
    process.env.CLAUDE_CODE_USE_BEDROCK = '1';
    process.env.CLAUDE_CODE_USE_VERTEX = '1';
    process.env.CLAUDE_CODE_USE_FOUNDRY = '1';
    process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = 'stale-refresh';
    process.env.No_Proxy = '*.anthropic.com';
    const cleaned = await run('claude', true, 'http://127.0.0.1:1');
    assert.equal(cleaned.env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(cleaned.env.CLAUDE_CODE_USE_VERTEX, undefined);
    assert.equal(cleaned.env.CLAUDE_CODE_USE_FOUNDRY, undefined);
    assert.equal(cleaned.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, undefined);
    assert.equal(cleaned.env.No_Proxy, undefined);
    assert.equal(cleaned.env.NO_PROXY, 'localhost,127.0.0.1,::1');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test('主控对话：带上该号出口；出口断了不起进程，也不留空对话', async (t) => {
  let port = await listener(t);
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:' + port, 3: 'http://127.0.0.1:9' } } });
  fs.mkdirSync(path.join(h.home, '.claude-3'));
  const envs = [];
  const chat = require('../flow-chat.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, bin: 'claude-bin', getCfg: () => ({ chatAuto: false }),
    spawn: (_b, _a, o) => { envs.push(o.env); return fakeProc(); },
    local: { env: { VPSC_EDITION: 'loop', VPSC_LOCAL_CONTROL: '1', VPSC_CONF_DIR: h.conf, VPSC_AGENT_PORT: '37690' }, dirs: () => [h.home] } });
  const send = slot => chat.handle('/flow/chat', 'POST', new URLSearchParams(), async () => ({ action: 'send', text: '你好', slot }));
  const bad = await send('3');
  assert.equal(bad[0], 503);
  assert.match(bad[1].error, /账号 3 专属代理 .*未就绪/);
  assert.equal(envs.length, 0);
  const list = await chat.handle('/flow/chat', 'GET', new URLSearchParams(), async () => ({}));
  assert.equal((list[1].chats || []).length, 0);
  assert.equal((await send('2'))[0], 200);
  assert.match(envs[0].HTTPS_PROXY, authBridge);
  chat.flush?.();
});

test('派单：具名账号的设置里另写了代理就不启动', async (t) => {
  const port = await listener(t), h = setup(t, {});
  const acct = path.join(h.home, '.claude-2');
  fs.writeFileSync(path.join(acct, 'settings.json'), JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7897' } }));
  assert.throws(() => slotProxy.assertNoSettingsProxy('claude', '2', 'http://127.0.0.1:' + port, { configDir: acct }), /会盖过它/);
  assert.doesNotThrow(() => slotProxy.assertNoSettingsProxy('codex', '2', 'http://127.0.0.1:' + port, { configDir: acct }));
});

test('节点会话「终端接着聊」：要走专属出口的号不给裸命令，没绑的照给', async (t) => {
  const { createNodeCodeSessions } = require('../../local/node-code-session.js');
  const h = setup(t), proj = path.join(h.root, 'proj');
  fs.mkdirSync(proj);
  t.mock.method(nc, 'projectInfo', async p => ({ root: fs.realpathSync.native(p) })); // 临时目录过不了项目目录检查，这里只绕过它
  const ask = async (extra, claude) => {
    const cfg = { enabled: true, isolation: 'off', ...extra, executors: { claude: { bin: h.bin, ...claude }, codex: { bin: '' }, agy: { bin: '' }, opencode: { bin: '' } },
      projects: [{ id: 'p', label: 'p', path: proj, verify: [], executors: ['claude'] }] };
    const n = createNodeCodeSessions({ dir: h.conf, owner: h.home, hostPlatform: 'linux', post: async () => ({}), getConfig: () => cfg, codeCliCaps: { claude: {} }, codeSpawn() { throw Error('不该起进程'); } });
    try { return await n.handleRead({ kind: 'term-open', project: 'p', executor: 'claude', slot: '2', sessionId: 'cs12345678', sid: 'sid-1', permMode: 'ask', window: false }, cfg); }
    finally { await n.stop(); }
  };
  for (const r of [await ask({}, { slotProxies: { 2: 'http://127.0.0.1:9' } }), await ask({ requireSlotProxy: true }, {})]) {
    assert.equal(r.ok, false);
    assert.equal(r.status, 409);
    assert.match(r.error, /要走专属出口/);
  }
  assert.match((await ask({}, {})).data.cmd, /claude --resume sid-1/);
});

test('官方登录接口：noBrowser 只认布尔真；带上体检记下的版本，没体检过就不带', async (t) => {
  const h = setup(t, {}), seen = [];
  fs.mkdirSync(path.join(h.home, '.claude-3'));
  const ai = require('../ai.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default', '3'], slotPaths: s => ({ dir: path.join(h.home, '.claude-' + s) }), loop: true,
    loginConsole: async (tool, _d, _b, _s, opts) => { seen.push([tool, opts]); } });
  const login = async b => { const [code] = await ai.handle('/ai/login', 'POST', null, async () => b); await new Promise(setImmediate); return code; };
  assert.equal(await login({ tool: 'claude', slot: '3', noBrowser: true }), 200);
  assert.equal(await login({ tool: 'claude', slot: '3', noBrowser: 'x' }), 200);
  assert.deepEqual(seen, [['claude', { noBrowser: true }], ['claude', {}]]);
  for (const version of ['1.5.27', '']) {
    fs.writeFileSync(path.join(h.conf, 'node-status.json'), JSON.stringify({ checks: { agy: { version } } }));
    seen.length = 0;
    assert.equal(await login({ tool: 'agy', slot: 'default' }), 200);
    assert.deepEqual(seen, [['agy', version ? { version } : {}]]);
  }
});

test('反重力套餐名：问反重力自己，走该号出口；额度不等它；没报或起不来记原因、10 分钟内不重试；出口设置读坏不起进程', async (t) => {
  const { agyAcp } = require('./agy-acp-fake.js');
  const h = setup(t, { agy: { slotProxies: { two: 'http://127.0.0.1:9' } } });
  const file = path.join(h.home, '.agy-homes', 'two', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ token: { access_token: 'fixture-tok', refresh_token: 'r' } }));
  const direct = t.mock.method(globalThis, 'fetch', async () => { throw Error('不该自己发请求'); });
  const usage = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } } });
  let tier = { id: 'g1-pro-tier', name: ' Google AI Pro ' };
  const runs = [], calls = [], logs = [];
  const make = () => {
    const ai = require('../ai.js')({ HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default'], slotPaths: () => ({ dir: h.home }), log: (s) => logs.push(s), beat() {},
      agyUsageCmd: async () => ({ out: usage }), spawn: (_exe, args, o) => { runs.push({ args, env: o.env }); return agyAcp(tier, { onCall: (m) => calls.push(m) }); } });
    return (waitPlan) => ai.quota('agy', 'two', false, true, { waitPlan });
  };
  let ask = make();
  const first = await ask(false);
  assert.equal(first.data.plan, null); assert.equal(first.data.five_hour.percent, 20); assert.equal(runs.length, 0);
  const both = await Promise.all([ask(true), ask(true)]);
  assert.deepEqual(both.map((q) => q.data.plan), ['Google AI Pro', 'Google AI Pro']);
  assert.equal(runs.length, 1, '同时来问只开一次');
  assert.equal(runs[0].args.at(-1), 'acp');
  assert.match(runs[0].env.HTTPS_PROXY, /^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/);
  assert.deepEqual(calls, ['initialize', 'session/new'], '不发消息，不花额度');
  assert.equal((await ask(false)).data.plan, 'Google AI Pro');
  tier = null; ask = make();
  assert.equal((await ask(true)).data.plan, null);
  assert.equal((await ask(true)).data.five_hour.percent, 20);
  assert.equal(runs.length, 2);
  assert.match(logs.at(-1), /反重力套餐名没查到（two）：反重力没有报套餐名/);
  ask = make(); await ask(false); // 额度先进缓存，再弄坏设置
  h.breakConfig();
  assert.equal((await ask(true)).data.plan, null);
  assert.equal(runs.length, 2, '说不清走哪个出口就不起进程');
  assert.match(logs.at(-1), /已拦截启动/);
  assert.equal(direct.mock.callCount(), 0);
});

test('官方登录并发防重：预检或开隔离窗期间第二次点击立即返 409，失败后正确释放锁允许重试', async (t) => {
  const port = await listener(t);
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:' + port } } });
  let markEntered, rejectWindow, consoleStarts = 0;
  const enteredWindow = new Promise((r) => { markEntered = r; });
  let mode = 'hang';
  const ai = require('../ai.js')({
    HOME: h.home, CONF_DIR: h.conf, NAME_RE, listSlotNames: () => ['default', '2'], slotPaths: s => ({ dir: path.join(h.home, '.claude-' + s) }), loop: true,
    openLoginWindow: () => new Promise((resolve, reject) => {
      if (mode === 'hang') { rejectWindow = reject; markEntered(); }
      else resolve();
    }),
    loginConsole: async () => { consoleStarts++; },
  });
  const call = () => ai.handle('/ai/login', 'POST', null, async () => ({ tool: 'claude', slot: '2' }));
  // 第一次点击挂在 openLoginWindow 上
  const first = call();
  await enteredWindow;
  // 此时第二次点击应被 409 拦截，避免同时拉起两套 OAuth 终端触发 State mismatch
  const second = await call();
  assert.equal(second[0], 409);
  assert.match(second[1].error, /登录窗口已打开/);
  // 第一次开窗因 409 失败后，应释放锁允许后续重试
  rejectWindow(Object.assign(Error('旧窗口未关闭'), { status: 409 }));
  assert.equal((await first)[0], 409);
  assert.equal(consoleStarts, 0);
  mode = 'ok';
  assert.deepEqual(await call(), [200, { ok: true }]);
  await new Promise((r) => setImmediate(r));
  assert.equal(consoleStarts, 1);
});

test('缺失配置和异常结构严格区分，非法出口在所有入口抛出 503', async t => {
  const h = setup(t);
  const bad = e => e.status === 503;
  for (const cfg of [{}, { executors: [] }, { executors: { claude: null } },
    ...[true, [], null, 'wrong', { default: false }, { default: '' }].map(slotProxies => ({ executors: { claude: { slotProxies } } }))]) {
    fs.writeFileSync(path.join(h.conf, 'node.json'), JSON.stringify(cfg));
    assert.throws(() => nc.read(h.conf), /拒绝覆盖/);
    assert.throws(() => nc.boxUpstream(cfg, 'claude', 'default'), bad);
    assert.throws(() => slotExit.childEnv({}, h.conf, 'claude', 'default'), bad);
    await assert.rejects(slotExit.ready(h.conf, 'claude', 'default'), bad);
    await assert.rejects(slotExit.open(h.conf, 'claude', 'default'), bad);
  }
});

test('账号配置读取失败、BOM 后损坏的 NO_PROXY 均拦截，ENOENT 允许', async t => {
  const h = setup(t, { claude: { slotProxies: { 2: 'http://127.0.0.1:' + await listener(t) } } });
  const file = path.join(h.home, '.claude-2', 'settings.json');
  const go = () => slotExit.ready(h.conf, 'claude', '2', { home: h.home });
  await go();
  fs.writeFileSync(file, '\ufeff{"env":{"No_pROxy":"*",}}');
  await assert.rejects(go(), e => e.status === 503 && /no_proxy/i.test(e.message));
  const read = fs.readFileSync;
  for (const code of ['EACCES', 'EISDIR', 'EIO']) {
    const m = t.mock.method(fs, 'readFileSync', (name, ...rest) => {
      if (name === file) throw Object.assign(Error('fixture'), { code });
      return read(name, ...rest);
    });
    await assert.rejects(go(), e => e.status === 503 && /无法读取/.test(e.message));
    m.mock.restore();
  }
});

test('免费模型探测强制专属出口，公共代理走临时转接，退出即关闭', async t => {
  const { probeFreeModel } = require('../../local/node-executor.js');
  const h = setup(t, { opencode: { proxy: 'http://127.0.0.1:9' } });
  let calls = 0, port;
  const probe = config => probeFreeModel(process.execPath, h.conf, 'opencode/fixture-free', 'probe', {
    home: h.home, config, launch: async (_file, _args, opts) => {
      calls++;
      assert.ok(authBridge.test(opts.env.HTTPS_PROXY));
      port = new URL(opts.env.HTTPS_PROXY).port;
      return { stdout: '', stderr: '' };
    } });
  const cfg = nc.read(h.conf);
  await assert.rejects(probe({ ...cfg, requireSlotProxy: true }), /专属代理/);
  assert.equal(calls, 0);
  await probe(cfg);
  assert.equal(calls, 1);
  assert.equal((await slotProxy.testProxyTcp('http://127.0.0.1:' + port)).ok, false);
});
