'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const slotProxy = require('../../local/slot-proxy.js');
const nodeConfig = require('../../local/node-config.js');
const nodeConsole = require('../../local/node-console.js');
const nodeExecutor = require('../../local/node-executor.js');
const accountCli = require('../platform/account-cli.js');
const claudeQuota = require('../claude-quota.js');
const { holdProfile } = require('./fixtures/browser-lock.js');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-slotproxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freePortServer(t) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => sock.end());
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      t.after(() => srv.close());
      resolve({ srv, port });
    });
    srv.on('error', reject);
  });
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('parseProxyLine supports http, socks5 and ip:port:user:pass formats', () => {
  assert.deepEqual(slotProxy.parseProxyLine('# comment'), null);
  assert.deepEqual(slotProxy.parseProxyLine('   '), null);
  assert.deepEqual(slotProxy.parseProxyLine('http://u1:p1@203.0.113.20:26872'), {
    type: 'http', server: '203.0.113.20', port: 26872, username: 'u1', password: 'p1',
  });
  assert.deepEqual(slotProxy.parseProxyLine('socks5://u2:p2@198.51.100.10:17301'), {
    type: 'socks5', server: '198.51.100.10', port: 17301, username: 'u2', password: 'p2',
  });
  assert.deepEqual(slotProxy.parseProxyLine('203.0.113.30:30332:u3:p:3'), {
    type: 'http', server: '203.0.113.30', port: 30332, username: 'u3', password: 'p:3',
  });
  assert.throws(() => slotProxy.parseProxyLine('not-a-proxy'), /不支持的代理格式/);
});

test('generateClashScript produces valid Clash Verge Script.js and skips reserved ports', () => {
  const { script, mappings } = slotProxy.generateClashScript({
    text: [
      'socks5://alice:sec1@198.51.100.10:17301',
      'http://bob:sec2@203.0.113.20:26872',
      '203.0.113.30:30332:carol:sec3',
    ].join('\n'),
    startPort: 7898,
  });
  assert.deepEqual(mappings.map((m) => m.localPort), [7898, 7901, 7902]);
  assert.equal(JSON.stringify(mappings).includes('sec1'), false);
  assert.equal(JSON.stringify(mappings).includes('sec2'), false);

  // 在沙箱 VM 中真实执行生成的 Script.js 验证语法与结果结构
  const sandbox = {};
  vm.runInNewContext(script + '\nthis.__main = main;', sandbox);
  const cfg = sandbox.__main({
    proxies: [
      { name: '剩余流量: 99GB', type: 'ss' },
      { name: '美国01 中继', type: 'trojan' },
      { name: '日本02 中继', type: 'trojan' },
    ],
    'proxy-groups': [],
    rules: ['MATCH,DIRECT'],
    tun: { enable: true, mtu: 9000 },
  });
  assert.equal(cfg['keep-alive-idle'], 15);
  assert.equal(cfg['keep-alive-interval'], 15);
  assert.equal(cfg['tcp-concurrent'], true);
  assert.equal(cfg['global-client-fingerprint'], 'chrome');
  assert.equal(cfg.ipv6, false);
  assert.equal(cfg.tun.mtu, 1500);
  assert.equal(cfg.sniffer['override-destination'], false);
  assert.equal(cfg.sniffer['parse-pure-ip'], true);
  assert.equal(cfg.dns['respect-rules'], true);
  assert.equal(cfg.dns.ipv6, false);
  assert.ok(cfg.dns.nameserver.includes('https://1.1.1.1/dns-query'));
  assert.equal(cfg.listeners.length, 3);
  assert.deepEqual([...cfg.listeners.map((l) => l.port)], [7898, 7901, 7902]);
  assert.ok(cfg['proxy-groups'].some((g) => g.name === 'AI前置-自动故障转移' && g.type === 'fallback'));
  assert.ok(cfg['proxy-groups'].some((g) => g.name === '高速冲浪-自动测速' && g.type === 'url-test'));
  assert.ok(cfg['proxy-groups'].some((g) => g.name === 'GITHUB-EXIT'));
  assert.ok(cfg.rules.includes('AND,((NETWORK,UDP),(DST-PORT,443)),REJECT'));
  assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,youtube.com,高速冲浪'));
  assert.ok(cfg.rules.includes('DOMAIN-SUFFIX,github.com,GITHUB-EXIT'));
  const v6Idx = cfg.rules.indexOf('IP-CIDR6,::/0,REJECT,no-resolve');
  const matchIdx = cfg.rules.indexOf('MATCH,DIRECT');
  assert.ok(v6Idx > 0 && v6Idx < matchIdx);
  assert.ok(cfg.proxies.some((p) => p.name === 'Static-ISP-2' && p['dialer-proxy'] === 'AI前置中转'));
});

test('generateClashScript supports double-hop SSH whitelist with direct/relay auto-failover', () => {
  const { script, mappings } = slotProxy.generateClashScript({
    text: 'socks5://alice:sec1@198.51.100.10:17301',
    startPort: 7898,
    whitelist: {
      hop1: { server: '198.51.100.99', port: 443, username: 'sgclient', privateKey: 'keys/node1.key', hostKey: 'ssh-ed25519 AAA1' },
      hop2: { server: '198.51.100.207', port: 443, username: 'sgclient', privateKey: 'keys/node2.key', hostKey: 'ssh-ed25519 AAA2' },
      localPort: 7904,
      rawPort: 17904,
    },
  });
  assert.equal(mappings.length, 2);
  assert.equal(mappings[1].name, 'US-WHITELIST-EXIT');
  assert.equal(mappings[1].localPort, 7904);
  assert.equal(mappings[1].rawPort, 17904);

  const sandbox = {};
  vm.runInNewContext(script + '\nthis.__main = main;', sandbox);
  const cfg = sandbox.__main({
    proxies: [{ name: '美国01 中继', type: 'trojan' }],
    'proxy-groups': [],
    rules: ['MATCH,DIRECT'],
  });
  assert.ok(cfg.proxies.some((p) => p.name === 'US-Whitelist-Direct' && p['dialer-proxy'] === 'US-Whitelist-Hop1-Direct'));
  assert.ok(cfg.proxies.some((p) => p.name === 'US-Whitelist-Relay' && p['dialer-proxy'] === 'US-Whitelist-Hop1-Relay'));
  assert.ok(cfg['proxy-groups'].some((g) => g.name === 'US白名单-自动优选' && g.type === 'fallback'));
  assert.ok(cfg['proxy-groups'].some((g) => g.name === 'US白名单-最低延迟' && g.type === 'url-test'));
  assert.ok(cfg.listeners.some((l) => l.port === 17904 && l.proxy === 'US-WHITELIST-EXIT'));
});

test('detectExitIpConflicts flags duplicate exit IPs across slots', () => {
  const results = {
    default: { ok: true, ip: '198.51.100.10', country: 'US' },
    '2': { ok: true, ip: '203.0.113.20', country: 'US' },
    '3': { ok: true, ip: '203.0.113.20', country: 'US' },
    '4': { ok: false, error: 'offline' },
  };
  const dups = slotProxy.detectExitIpConflicts(results);
  assert.deepEqual(dups, [{ ip: '203.0.113.20', slots: ['2', '3'] }]);
  assert.equal(results.default.duplicateWith, undefined);
  assert.deepEqual(results['2'].duplicateWith, ['3']);
  assert.deepEqual(results['3'].duplicateWith, ['2']);
});

test('testProxyTcp and assertProxyReady enforce Fail-Closed reachability', async (t) => {
  const { port: openPort } = await freePortServer(t);
  const closedPort = await unusedPort();

  const ok = await slotProxy.assertProxyReady(`http://127.0.0.1:${openPort}`, { slot: '2' });
  assert.equal(ok.ok, true);
  assert.equal(ok.port, openPort);

  await assert.rejects(
    () => slotProxy.assertProxyReady(`http://127.0.0.1:${closedPort}`, { slot: '2', timeoutMs: 200 }),
    /账号 2 专属代理 127\.0\.0\.1:\d+ 未就绪.*已拦截启动以防泄漏 IP/
  );
});

test('本机进程卡住超过探测时限，端口其实通着：不误报未就绪', async (t) => {
  const { port } = await freePortServer(t);
  const probe = slotProxy.testProxyTcp(`http://127.0.0.1:${port}`, 50);
  await new Promise((r) => setImmediate(r)); // 连接已发出
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  assert.equal((await probe).ok, true);
});

test('ensureIsolatedBrowserProfile hardens DoH and WebRTC without clobbering existing prefs', (t) => {
  const dir = tmpDir(t);
  const preDir = path.join(dir, 'browser-profiles', 'claude-2', 'Default');
  fs.mkdirSync(preDir, { recursive: true });
  fs.writeFileSync(path.join(preDir, 'Preferences'), JSON.stringify({ existing_cookie_key: 'keep-me' }));

  const { userDataDir } = slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '2');
  const localState = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
  const prefs = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Default', 'Preferences'), 'utf8'));
  assert.deepEqual(localState.dns_over_https, { mode: 'secure', templates: 'https://chrome.cloudflare-dns.com/dns-query' });
  assert.equal(prefs.existing_cookie_key, 'keep-me');
  assert.equal(prefs.webrtc.ip_handling_policy, 'disable_non_proxied_udp');
  assert.equal(prefs.webrtc.multiple_routes_enabled, false);
  assert.equal(prefs.net.network_prediction_options, 2);
  assert.equal(prefs.dns_prefetching.enabled, false);
  assert.equal(prefs.intl.accept_languages, 'en-US,en,zh-CN');

  // Claude 账号 settings.json 隐私加固保留原有配置且不碰凭据文件
  const acctDir = path.join(dir, 'claude-slot-test');
  fs.mkdirSync(acctDir, { recursive: true });
  fs.writeFileSync(path.join(acctDir, 'settings.json'), JSON.stringify({ env: { CUSTOM_FLAG: 'keep' }, theme: 'dark' }));
  assert.equal(slotProxy.hardenClaudeAccountSettings(acctDir), true);
  const hardened = JSON.parse(fs.readFileSync(path.join(acctDir, 'settings.json'), 'utf8'));
  assert.equal(hardened.theme, 'dark');
  assert.equal(hardened.env.CUSTOM_FLAG, 'keep');
  assert.equal(hardened.env.DISABLE_TELEMETRY, '1');
  assert.equal(hardened.env.DISABLE_ERROR_REPORTING, '1');
  assert.equal(hardened.env.DISABLE_BUG_COMMAND, '1');

  assert.throws(() => slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '../evil'), /名称无效/);
});

test('ensureIsolatedBrowserProfile refuses corrupt Chrome JSON without empty overwrite', (t) => {
  const dir = tmpDir(t);
  const profile = path.join(dir, 'browser-profiles', 'claude-2');
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  const localState = path.join(profile, 'Local State');
  fs.writeFileSync(localState, '{broken local state', 'utf8');
  assert.throws(() => slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '2'), /拒绝覆盖原文件/);
  assert.equal(fs.readFileSync(localState, 'utf8'), '{broken local state');
  assert.ok(fs.readdirSync(profile).some((name) => name.startsWith('Local State.corrupt-')));

  fs.writeFileSync(localState, '{}', 'utf8');
  const prefs = path.join(profile, 'Default', 'Preferences');
  fs.writeFileSync(prefs, '{broken preferences', 'utf8');
  assert.throws(() => slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', '2'), /拒绝覆盖原文件/);
  assert.equal(fs.readFileSync(prefs, 'utf8'), '{broken preferences');
  assert.ok(fs.readdirSync(path.dirname(prefs)).some((name) => name.startsWith('Preferences.corrupt-')));
});

function fakeBrowserPipes() {
  const { PassThrough } = require('node:stream');
  return { stdio: [null, null, null, new PassThrough(), new PassThrough()], unref() {} };
}
test('launchIsolatedBrowser binds proxy args and enforces Fail-Closed', async (t) => {
  const dir = tmpDir(t);
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, '');
  const { port: openPort } = await freePortServer(t);
  const closedPort = await unusedPort();

  await assert.rejects(
    () => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl: `http://127.0.0.1:${closedPort}`, chromeExe: fakeChrome }),
    /未就绪/
  );

  let launched = null;
  const res = await slotProxy.launchIsolatedBrowser({
    dataDir: dir,
    tool: 'claude',
    slot: '2',
    proxyUrl: `http://127.0.0.1:${openPort}`,
    chromeExe: fakeChrome, piped: true,
    launch: (exe, args, opts) => {
      launched = { exe, args, opts };
      return fakeBrowserPipes();
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.proxyLabel, `127.0.0.1:${openPort}`);
  assert.equal(launched.exe, fakeChrome);
  assert.ok(launched.args.some((a) => a.startsWith('--user-data-dir=') && a.includes('claude-2')));
  assert.ok(launched.args.some(a => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(a) && !a.endsWith(':' + openPort)));
  assert.ok(launched.args.includes('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1'));
  assert.ok(launched.args.includes('--disable-background-mode'));
  assert.ok(launched.args.includes('--disable-sync'));
  assert.ok(launched.args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(launched.args.includes('--remote-debugging-pipe'));
  assert.equal(launched.args.at(-1), 'about:blank');
});

test('向导：第 5 条起避开白名单专线的端口；https 代理带上 TLS', () => {
  const text = ['https://u:p@203.0.113.1:443', ...[2, 3, 4, 5].map((n) => `http://u:p@203.0.113.${n}:80`)].join('\n');
  assert.deepEqual(slotProxy.generateClashScript({ text }).mappings.map((m) => m.localPort), [7898, 7901, 7902, 7903, 7905]);
  const custom = slotProxy.generateClashScript({ text, whitelist: { localPort: 7902, rawPort: 7905, hop1: { server: 'a' }, hop2: { server: 'b' } } });
  assert.deepEqual(custom.mappings.slice(0, 5).map((m) => m.localPort), [7898, 7901, 7903, 7906, 7907]);
  const sandbox = {};
  vm.runInNewContext(custom.script + '\nthis.__main = main;', sandbox);
  const nodes = sandbox.__main({ proxies: [{ name: '美国01', type: 'trojan' }], 'proxy-groups': [], rules: [] }).proxies.filter((p) => /^Static-ISP/.test(p.name));
  assert.deepEqual([...nodes.map((p) => [p.type, p.tls])].map((x) => [...x]), [['http', true], ...Array(4).fill(['http', undefined])]);
});

test('隔离窗口还开着时：出口没变可以再开，出口变了要求先关窗；关掉后照常', async (t) => {
  const dir = tmpDir(t), chromeExe = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chromeExe, '');
  const [a, b] = [(await freePortServer(t)).port, (await freePortServer(t)).port];
  let n = 0;
  const open = (proxyUrl) => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl, chromeExe, piped: true, launch: () => { n++; return fakeBrowserPipes(); } });
  const profile = path.join(dir, 'browser-profiles', 'claude-2');
  await open(`http://127.0.0.1:${a}`);
  assert.equal(slotProxy.isolatedBrowserOpen(profile), false);
  const release = holdProfile(profile);
  assert.equal(slotProxy.isolatedBrowserOpen(profile), true);
  await open(`http://127.0.0.1:${a}`);
  await assert.rejects(() => open(`http://127.0.0.1:${b}`), (e) => e.status === 409 && e.message.includes(`旧出口 127.0.0.1:${a}`));
  await assert.rejects(() => open(''), /先把那个窗口全部关掉/);
  fs.rmSync(path.join(profile, 'loop-exit.json'));
  await assert.rejects(() => open(`http://127.0.0.1:${a}`), /以前的出口/);
  assert.equal(n, 2);
  release();
  await open(`http://127.0.0.1:${b}`);
  assert.equal(n, 3);
});

test('账号设置文件带 BOM 照样补上隐私开关；格式坏了一个字都不改并说明', (t) => {
  const dir = tmpDir(t), file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ hooks: { Stop: [] }, permissions: { allow: ['Read'] }, env: { FOO: '1' } }));
  assert.equal(slotProxy.hardenAccountSettings(dir, 'claude'), true);
  const got = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([got.hooks, got.permissions, got.env.FOO, got.env.DISABLE_TELEMETRY], [{ Stop: [] }, { allow: ['Read'] }, '1', '1']);
  for (const bad of ['{ "hooks": { "Stop": [] }, // 我的备注\n "env": {} }', '[]', 'null']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => slotProxy.hardenAccountSettings(dir, 'claude'), /格式有误，没有改动它/);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

test('同一个出口换个写法不会分给两个号', () => {
  const inspect = (_tool, slot) => ({ slot, label: '', score: slot === '3' ? 9 : 0, isHighTier: slot === '3' });
  const plan = slotProxy.planTierWhitelistAllocation({
    executor: 'claude', inspect, whitelistProxy: 'http://127.0.0.1:7904',
    slots: ['default', '2', '3', '4'],
    currentSlotProxies: { default: 'http://127.0.0.1:7901', '2': 'http://localhost:7901/', '3': 'http://LOCALHOST:7904', '4': 'socks5://127.0.0.1:7904' },
    ispPool: ['http://localhost:7901', 'http://127.0.0.1:7902', 'socks5://localhost:7902', 'http://127.0.0.1:7903'],
  });
  const keys = Object.values(plan.nextSlotProxies).map(slotProxy.proxyKey);
  assert.equal(new Set(keys).size, 4);
  assert.equal(plan.whitelistSlot, '3');
  assert.deepEqual(plan.changes.map((c) => c.slot), ['2', '4']);
  // 同一台住宅网关靠用户名分线路：算两个出口
  assert.notEqual(slotProxy.proxyKey('http://a:x@gw.example:8000'), slotProxy.proxyKey('http://b:x@gw.example:8000'));
});

test('代理行写错时只说第几行，不把账号密码带进报错', () => {
  for (const bad of ['http://user1:topsecret@203.0.113.9:99999', '203.0.113.9:abc:user1:topsecret', 'user1 topsecret', 'http://user1:topsecret%@203.0.113.9:80']) {
    assert.throws(() => slotProxy.generateClashScript({ text: '# 备注\n203.0.113.8:80:u:p\n' + bad }),
      (e) => /^第 3 行：/.test(e.message) && !/topsecret|user1/.test(e.message));
  }
});

test('node-console slot-proxy actions save, redact labels, and generate Clash script', async (t) => {
  const dir = tmpDir(t);
  nodeConfig.save(dir, { ...nodeConfig.defaults(dir), name: 'local-pc', enabled: false });
  const ctrl = nodeConsole.controller(dir, () => 0, async () => ({}), { loop: true });

  const r1 = await ctrl.action({ action: 'slot-proxy-save', executor: 'claude', slot: '2', proxy: 'http://u1:secretpass@203.0.113.20:26872' });
  assert.equal(r1.saved, true);
  assert.equal(r1.label, '203.0.113.20:26872');
  assert.equal(JSON.stringify(r1).includes('secretpass'), false);
  assert.equal(r1.config.executors.claude.slotProxiesLabels['2'], '203.0.113.20:26872');

  const r2 = await ctrl.action({
    action: 'slot-proxy-save-batch',
    executor: 'claude',
    slotProxies: { default: 'http://127.0.0.1:7898', '2': 'http://127.0.0.1:7901' },
    defaultProxy: 'http://127.0.0.1:7898',
  });
  assert.equal(r2.config.executors.claude.slotProxiesConfigured, 2);
  assert.equal(r2.config.executors.claude.slotProxiesLabels.default, '127.0.0.1:7898');
  assert.equal(r2.config.executors.claude.slotProxiesLabels['2'], '127.0.0.1:7901');

  const r3 = await ctrl.action({ action: 'slot-proxy-probe', executor: 'codex', slots: ['default'] });
  assert.equal(r3.results.default.unconfigured, true);
  assert.equal(r3.results.default.security.status, 'BLOCK');
  assert.equal(r3.audit.failures, 0);
  assert.ok(Date.parse(r3.audit.lastSuccessAt));
  t.mock.method(slotProxy, 'probeExitIp', async () => ({ ok: true, ip: '203.0.113.11', observedAt: new Date().toISOString() }));
  const check = slots => ctrl.action({ action: 'slot-proxy-probe', executor: 'claude', slots });
  assert.equal((await check(['2'])).results['2'].security.status, 'PASS');
  assert.equal((await check(['2', 'default'])).results['2'].security.status, 'BLOCK');
  const platform = require('../platform/index.js'), open = platform.privateAppendFd;
  const failure = t.mock.method(platform, 'privateAppendFd', (...args) => {
    if (args[0].endsWith('security-egress.jsonl')) throw Error('EACCES');
    return open(...args);
  });
  const passed = await check(['2']);
  assert.equal(passed.results['2'].security.status, 'PASS');
  assert.equal(passed.audit.failures, 1);
  assert.ok(Date.parse(passed.audit.lastSuccessAt));
  const blocked = await check(['2', 'default']);
  assert.equal(blocked.results['2'].security.status, 'BLOCK');
  assert.equal(blocked.audit.failures, 3);
  assert.equal(blocked.audit.lastSuccessAt, passed.audit.lastSuccessAt);
  failure.mock.restore();

  const r4 = await ctrl.action({ action: 'clash-script-generate', text: 'http://u:p@1.2.3.4:8080', startPort: 7898 });
  assert.equal(r4.mappings.length, 1);
  assert.equal(r4.mappings[0].localPort, 7898);
});

test('account-cli login injects slot proxy environment variables', async () => {
  let captured = null;
  const fakeSpawn = (exe, params, opts) => {
    captured = { exe, params, opts };
    const ee = new EventEmitter();
    queueMicrotask(() => ee.emit('exit', 0));
    return ee;
  };
  await accountCli.login('claude', '/tmp/claude-2', '/usr/local/bin/claude', false, fakeSpawn, {
    proxy: 'http://127.0.0.1:7901',
  });
  assert.equal(captured.opts.env.HTTP_PROXY, 'http://127.0.0.1:7901');
  assert.equal(captured.opts.env.HTTPS_PROXY, 'http://127.0.0.1:7901');
  assert.equal(captured.opts.env.ALL_PROXY, 'http://127.0.0.1:7901');
  assert.match(captured.opts.env.NO_PROXY, /127\.0\.0\.1/);
  assert.equal(captured.opts.env.DISABLE_TELEMETRY, '1');
  assert.equal(captured.opts.env.DISABLE_ERROR_REPORTING, '1');
  assert.equal(captured.opts.env.DISABLE_BUG_COMMAND, '1');
});

test('node-executor Fail-Closed blocks execution when explicit slotProxy port is offline', async (t) => {
  const dir = tmpDir(t);
  const closedPort = await unusedPort();
  const cfg = {
    ...nodeConfig.defaults(dir),
    executors: {
      ...nodeConfig.defaults(dir).executors,
      claude: { bin: process.execPath, slotProxies: { '2': `http://127.0.0.1:${closedPort}` } },
    },
  };
  let spawned = false;
  await assert.rejects(
    () => nodeExecutor.execute({
      spec: { id: 'job-failclosed-1', executor: 'claude', accountSlot: '2', mode: 'read', timeouts: { runMs: 5000 } },
      project: { id: 'p1', path: dir, verify: [] },
      cwd: dir,
      dir,
      config: cfg,
      prompt: 'hi',
      state: {},
      emit() {},
      launch: async () => { spawned = true; return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; },
    }),
    /账号 2 专属代理 127\.0\.0\.1:\d+ 未就绪.*已拦截启动以防泄漏 IP/
  );
  assert.equal(spawned, false);
});

test('claude-quota SOCKS5 handshake authenticates and requests api.anthropic.com:443', async (t) => {
  let sawGreeting = false;
  let sawAuth = false;
  let sawConnectHost = '';
  const srv = net.createServer((sock) => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting' && buf.length >= 3) {
        sawGreeting = buf[0] === 0x05;
        buf = Buffer.alloc(0);
        stage = 'auth';
        sock.write(Buffer.from([0x05, 0x02]));
      } else if (stage === 'auth' && buf.length >= 2) {
        const uLen = buf[1];
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        sawAuth = user === 'u1' && pass === 'p1';
        buf = Buffer.alloc(0);
        stage = 'connect';
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 'connect' && buf.length >= 5) {
        const hLen = buf[4];
        if (buf.length < 7 + hLen) return;
        sawConnectHost = buf.subarray(5, 5 + hLen).toString('utf8');
        // 返回非 0 错误码结束握手即可验证已正确发送目标域名，无需外网 TLS
        sock.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const { port } = srv.address();

  claudeQuota._reset();
  const r = await claudeQuota('tok-socks5-test', Date.now(), { proxy: `socks5://u1:p1@127.0.0.1:${port}` });
  assert.equal(r.error, 'network');
  assert.equal(sawGreeting, true);
  assert.equal(sawAuth, true);
  assert.equal(sawConnectHost, 'api.anthropic.com');
});

test('probeExitIp flags remote dual-stack IPv6 egress warning', async (t) => {
  const { port } = await freePortServer(t);
  const res = await slotProxy.probeExitIp(`http://127.0.0.1:${port}`, {
    fetchJson: async () => ({ ip: '2a01:7e03::2000:4eff:fe56:1f3a', country: 'US', org: 'AS63949 Akamai' }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.isIPv6, true);
  assert.match(res.ipv6Warn, /IPv6/);
});

test('planTierWhitelistAllocation assigns highest-tier slot exclusively and prevents flapping', (t) => {
  const fakeHome = tmpDir(t);
  const writeCred = (subDir, sub, rate) => {
    const d = path.join(fakeHome, subDir);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'secret-tok-never-leak', subscriptionType: sub, rateLimitTier: rate },
    }));
  };
  writeCred('.claude', 'pro', 'default_claude_ai');
  writeCred('.claude-2', 'pro', 'default_claude_ai');
  writeCred('.claude-3', 'max', 'default_claude_max_20x');
  writeCred('.claude-4', 'pro', 'default_claude_ai');

  const plan = slotProxy.planTierWhitelistAllocation({
    executor: 'claude',
    slots: ['default', '2', '3', '4'],
    currentSlotProxies: {
      default: 'http://127.0.0.1:7898',
      '2': 'http://127.0.0.1:7901',
      '3': 'http://127.0.0.1:7902',
      '4': 'http://127.0.0.1:7903',
    },
    whitelistProxy: 'http://127.0.0.1:7904',
    home: fakeHome,
  });
  assert.equal(plan.whitelistSlot, '3');
  assert.equal(plan.changed, true);
  assert.equal(plan.nextSlotProxies['3'], 'http://127.0.0.1:7904');
  assert.equal(plan.nextSlotProxies.default, 'http://127.0.0.1:7898');
  assert.equal(plan.nextSlotProxies['2'], 'http://127.0.0.1:7901');
  assert.equal(plan.nextSlotProxies['4'], 'http://127.0.0.1:7903');
  assert.deepEqual(plan.spareProxies, ['127.0.0.1:7902']);
  assert.equal(JSON.stringify(plan).includes('secret-tok-never-leak'), false);

  // 防抖动：若凭据临时缺失，保留现有白名单持有者不误切
  const emptyHome = tmpDir(t);
  const keepPlan = slotProxy.planTierWhitelistAllocation({
    executor: 'claude',
    slots: ['default', '3'],
    currentSlotProxies: { default: 'http://127.0.0.1:7898', '3': 'http://127.0.0.1:7904' },
    whitelistProxy: 'http://127.0.0.1:7904',
    home: emptyHome,
  });
  assert.equal(keepPlan.whitelistSlot, '3');
  assert.equal(keepPlan.changed, false);
});

test('node-console slot-proxy-sync-tier persists whitelistProxy and aligns highest-tier slot', async (t) => {
  const dir = tmpDir(t);
  const fakeHome = tmpDir(t);
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { subscriptionType: 'pro', rateLimitTier: 'default_claude_ai' },
  }));
  fs.mkdirSync(path.join(fakeHome, '.claude-2'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude-2', '.credentials.json'), JSON.stringify({
    claudeAiOauth: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' },
  }));

  nodeConfig.save(dir, { ...nodeConfig.defaults(dir), name: 'local-pc', enabled: false });
  const ctrl = nodeConsole.controller(dir, () => 0, async () => ({}), { loop: true });

  const dry = await ctrl.action({
    action: 'slot-proxy-sync-tier',
    executor: 'claude',
    slots: ['default', '2'],
    whitelistProxy: 'http://127.0.0.1:7904',
    home: fakeHome,
    dryRun: true,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plan.whitelistSlot, '2');
  assert.equal(dry.config.executors.claude.whitelistProxyConfigured, undefined);

  const applied = await ctrl.action({
    action: 'slot-proxy-sync-tier',
    executor: 'claude',
    slots: ['default', '2'],
    whitelistProxy: 'http://127.0.0.1:7904',
    home: fakeHome,
    dryRun: false,
  });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.config.executors.claude.whitelistProxyConfigured, true);
  assert.equal(applied.config.executors.claude.whitelistProxyLabel, '127.0.0.1:7904');
  assert.equal(applied.config.executors.claude.slotProxiesLabels['2'], '127.0.0.1:7904');
  assert.equal(applied.config.executors.claude.slotProxiesLabels.default, '127.0.0.1:7898');
});

test('粘贴代理：代理商常给的写法都认，账密里的特殊字符不丢；认不出的说怎么写、不带原文', async () => {
  const one = (x) => { const { urls } = slotProxy.pastedProxy(x); assert.equal(urls.length, 1); const u = new URL(urls[0]); return [u.protocol, u.hostname, u.port, decodeURIComponent(u.username), decodeURIComponent(u.password)]; };
  const want = ['socks5:', '1.2.3.4', '1080', 'user', 'pa'];
  for (const x of ['socks5://user:pa@1.2.3.4:1080', 'socks5://1.2.3.4:1080:user:pa', 'socks5:1.2.3.4:1080:user:pa', 'socks://user:pa@1.2.3.4:1080', 'socket5://user:pa@1.2.3.4:1080/', ' "SOCKS5://user:pa@1.2.3.4:1080" ']) assert.deepEqual(one(x), want, x);
  assert.equal(one('socks5h://user:pa@1.2.3.4:1080')[0], 'socks5h:');
  assert.equal(one('socks5://user:p#a/s@s@1.2.3.4:1080')[4], 'p#a/s@s');
  assert.equal(one('socks5://user:p%40s@1.2.3.4:1080')[4], 'p@s', '网址写法里转义过的不再转一次');
  assert.equal(one('socks5://user:50%off@1.2.3.4:1080')[4], '50%off');
  assert.equal(one('socks5://1.2.3.4:1080:user:p%40:s')[4], 'p%40:s', '冒号写法照原样');
  assert.equal(one('socks5://1.2.3.4:1080:user:p#a/s@s')[4], 'p#a/s@s');
  assert.deepEqual(slotProxy.pastedProxy('http://127.0.0.1:7901').urls, ['http://127.0.0.1:7901']);
  assert.deepEqual(slotProxy.pastedProxy('1.2.3.4:1080:user:pa').urls, ['socks5://user:pa@1.2.3.4:1080', 'http://user:pa@1.2.3.4:1080']);
  assert.deepEqual(slotProxy.pastedProxy('user:pa@gate.example.com:1080').urls.length, 2);
  for (const x of ['secretword', 'ftp://user:secretword@1.2.3.4:1', 'socks4://user:secretword@1.2.3.4:1080', 'socks5://1.2.3.4:99999:user:secretword', '1.2.3.4:1080 user secretword']) {
    assert.throws(() => slotProxy.pastedProxy(x), (e) => !e.message.includes('secretword') && /代理/.test(e.message), x);
  }
  const tried = [], dial = async (u) => { tried.push(new URL(u).protocol); if (u.startsWith('http:')) return { destroy() {} }; throw Error('不通'); };
  assert.equal(await slotProxy.resolvePastedProxy('1.2.3.4:8000:user:pa', { dial }), 'http://user:pa@1.2.3.4:8000');
  assert.deepEqual(tried.sort(), ['http:', 'socks5:']);
  await assert.rejects(slotProxy.resolvePastedProxy('1.2.3.4:8000:user:pa', { dial: async () => { throw Error('x'); } }), /都试了，连不上/);
  assert.equal(await slotProxy.resolvePastedProxy('socks5://1.2.3.4:1:u:p', { dial: () => assert.fail('写明类型的不用试') }), 'socks5://u:p@1.2.3.4:1');
});

test('隔离窗口：带账密的 SOCKS5 经本机转接真连到上游，账密不进浏览器参数和记录；窗口开着可以再开', async (t) => {
  const net = require('node:net'), http = require('node:http');
  const seen = [], dir = tmpDir(t), chromeExe = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chromeExe, '');
  const up = net.createServer((sock) => { let st = 0; sock.on('error', () => {}); sock.on('data', (d) => {
    if (st === 0) { st = 1; sock.write(Buffer.from([5, 2])); }
    else if (st === 1) { st = 2; const ok = d.slice(2, 2 + d[1]).toString() === 'user' && d.slice(3 + d[1]).toString() === 'pa-ss'; sock.write(Buffer.from([1, ok ? 0 : 1])); }
    else if (st === 2) { st = 3; seen.push(d.slice(5, 5 + d[4]).toString()); sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); }
  }); });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => up.close());
  const proxyUrl = `socks5://user:pa-ss@127.0.0.1:${up.address().port}`;
  let args;
  const { PassThrough } = require('node:stream');
  const pipeIn = new PassThrough(), pipeOut = new PassThrough();
  const messages = [];
  pipeIn.on('data', b => messages.push(JSON.parse(b.toString().slice(0, -1))));
  const open = () => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: '2', proxyUrl, chromeExe, piped: true, launch: (_e, a) => {
    args = a;
    return { stdio: [null, null, null, pipeIn, pipeOut], unref() {} };
  } });
  const r = await open();
  const server = args.find((a) => a.startsWith('--proxy-server=')).slice(15);
  assert.match(server, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args.some((a) => a.startsWith('--host-resolver-rules=MAP * ~NOTFOUND')), '域名不在本机解析');
  const profile = path.join(dir, 'browser-profiles', 'claude-2'), record = path.join(profile, 'loop-exit.json');
  assert.ok(!(JSON.stringify([args, r]) + fs.readFileSync(record, 'utf8')).includes('pa-ss'));
  const challenge = (source, origin) => {
    pipeOut.write(JSON.stringify({ method: 'Fetch.authRequired', sessionId: 'page', params: {
      requestId: 'req', authChallenge: { source, origin, scheme: 'basic', realm: 'vps-console-loopback' },
    } }) + '\0');
    return messages.at(-1).params.authChallengeResponse;
  };
  assert.deepEqual(challenge('Server', server), { response: 'Default' });
  assert.deepEqual(challenge('Proxy', 'http://127.0.0.1:9'), { response: 'CancelAuth' });
  const answer = challenge('Proxy', server);
  assert.equal(answer.response, 'ProvideCredentials');
  assert.equal(answer.password.length, 64);
  assert.ok(!(JSON.stringify([args, r]) + fs.readFileSync(record, 'utf8')).includes(answer.password));
  const auth = { 'Proxy-Authorization': 'Basic ' + Buffer.from(answer.username + ':' + answer.password).toString('base64') };
  const sock = await new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: new URL(server).port, method: 'CONNECT', path: 'claude.ai:443', headers: auth }).on('connect', (res, sk) => { assert.equal(res.statusCode, 200); resolve(sk); }).on('error', reject).end());
  sock.destroy();
  assert.deepEqual(seen, ['claude.ai']);
  const release = holdProfile(profile);
  t.after(release);
  await open();
  assert.ok(args.includes('--proxy-server=' + server), '同一个出口再开，还走原来的转接');
  const old = JSON.parse(fs.readFileSync(record, 'utf8'));
  fs.writeFileSync(record, JSON.stringify({ ...old, proxy: `http://127.0.0.1:${await unusedPort()}` }));
  await assert.rejects(open(), (e) => e.status === 409 && /上次运行时开的/.test(e.message));
  await release(); // Windows：先放开占着的文件，临时目录才删得掉
});

test('隔离窗口加固：iframe/worker 递归鉴权、时区语言自动对齐、损坏事件不误杀且坏帧仍 Fail-Closed、旧无桥接记录拒复用', async (t) => {
  const { PassThrough } = require('node:stream');
  const dir = tmpDir(t), chromeExe = path.join(dir, 'chrome.exe');
  fs.writeFileSync(chromeExe, '');
  const { port } = await freePortServer(t);
  const proxyUrl = `http://user:top-secret-pw@127.0.0.1:${port}`;

  // 1. probeExitIp 保留 timezone 并在 dataDir 中安全缓存地区信息（不落盘代理地址或账密）
  const probed = await slotProxy.probeExitIp(proxyUrl, {
    dataDir: dir,
    fetchJson: async () => ({ ip: '203.0.113.55', country: 'US', city: 'Los Angeles', org: 'AS5650 Frontier', timezone: 'America/Los_Angeles' }),
  });
  assert.equal(probed.ok, true);
  assert.equal(probed.timezone, 'America/Los_Angeles');
  const geoRaw = fs.readFileSync(path.join(dir, 'exit-geo-cache.json'), 'utf8');
  assert.equal(geoRaw.includes('top-secret-pw'), false);
  assert.equal(geoRaw.includes('127.0.0.1'), false);

  // 2. ensureIsolatedBrowserProfile 禁用后台常驻与 Edge 启动增强，并按国家对齐首选语言
  const { userDataDir: jpDir } = slotProxy.ensureIsolatedBrowserProfile(dir, 'claude', 'jp1', { country: 'JP' });
  const jpLs = JSON.parse(fs.readFileSync(path.join(jpDir, 'Local State'), 'utf8'));
  assert.equal(jpLs.background_mode.enabled, false);
  assert.equal(jpLs.startup_boost.enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(jpDir, 'Default', 'Preferences'), 'utf8')).intl.accept_languages, 'ja-JP,ja,en-US,en');

  // 3. launchIsolatedBrowser 自动继承缓存的 US / America/Los_Angeles，同时验证非法 TZ 会被过滤
  const pipeIn = new PassThrough(), pipeOut = new PassThrough();
  const sent = [];
  let killed = 0, launchArgs = null, launchEnv = null;
  pipeIn.on('data', (chunk) => {
    for (const part of chunk.toString('utf8').split('\0').filter(Boolean)) sent.push(JSON.parse(part));
  });
  const res = await slotProxy.launchIsolatedBrowser({
    dataDir: dir, tool: 'claude', slot: 'hardened', proxyUrl, chromeExe, piped: true,
    launch: (_exe, args, opts) => {
      launchArgs = args; launchEnv = opts.env;
      return { stdio: [null, null, null, pipeIn, pipeOut], unref() {}, kill() { killed++; } };
    },
  });
  assert.equal(res.timezone, 'America/Los_Angeles');
  assert.equal(res.country, 'US');
  assert.equal(launchEnv.TZ, 'America/Los_Angeles');
  assert.ok(launchArgs.includes('--lang=en-US'));
  const prefs = JSON.parse(fs.readFileSync(path.join(res.userDataDir, 'Default', 'Preferences'), 'utf8'));
  assert.equal(prefs.intl.accept_languages, 'en-US,en');

  const server = launchArgs.find((a) => a.startsWith('--proxy-server=')).slice(15);
  // 顶层 Target.setAutoAttach 覆盖 page/iframe/service_worker/worker
  assert.deepEqual(sent[0].method, 'Target.setAutoAttach');
  assert.deepEqual(sent[0].params.filter.map((f) => f.type), ['page', 'iframe', 'service_worker', 'worker']);

  // 模拟 page、iframe（如 Turnstile）、service_worker 依次挂载：各自启用 Fetch + Emulation.setTimezoneOverride，page/iframe 递归 autoAttach
  for (const [sid, type] of [['s-page', 'page'], ['s-iframe', 'iframe'], ['s-sw', 'service_worker'], ['s-worker', 'worker']]) {
    pipeOut.write(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: sid, targetInfo: { type } } }) + '\0');
  }
  assert.ok(sent.some((m) => m.sessionId === 's-page' && m.method === 'Target.setAutoAttach'));
  assert.ok(sent.some((m) => m.sessionId === 's-iframe' && m.method === 'Target.setAutoAttach'));
  assert.ok(sent.some((m) => m.sessionId === 's-iframe' && m.method === 'Fetch.enable'));
  assert.ok(sent.some((m) => m.sessionId === 's-sw' && m.method === 'Fetch.enable'));
  assert.ok(sent.some((m) => m.sessionId === 's-worker' && m.method === 'Fetch.enable'));
  assert.ok(sent.some((m) => m.sessionId === 's-page' && m.method === 'Emulation.setTimezoneOverride' && m.params.timezoneId === 'America/Los_Angeles'));
  assert.ok(sent.some((m) => m.sessionId === 's-iframe' && m.method === 'Emulation.setTimezoneOverride' && m.params.timezoneId === 'America/Los_Angeles'));

  // 大小写和末尾斜杠不同的代理 origin 也能正确返回凭证（如 iframe 发起的鉴权）
  pipeOut.write(JSON.stringify({
    method: 'Fetch.authRequired', sessionId: 's-iframe',
    params: { requestId: 'r-if', authChallenge: { source: 'Proxy', origin: server.toUpperCase() + '/', scheme: 'Basic', realm: 'vps-console-loopback' } },
  }) + '\0');
  const reply = sent.find((m) => m.method === 'Fetch.continueWithAuth' && m.sessionId === 's-iframe');
  assert.equal(reply.params.authChallengeResponse.response, 'ProvideCredentials');
  assert.equal(killed, 0);

  // 非法/已关闭会话风格的畸形消息（有效 JSON）不误杀 Chrome，坏 JSON 帧仍然 Fail-Closed 强杀
  pipeOut.write(JSON.stringify({ method: 'Fetch.authRequired', sessionId: 's-gone', params: null }) + '\0');
  assert.equal(killed, 0);
  pipeOut.write('{broken-cdp-frame\0');
  assert.equal(killed, 1);

  // 4. 非法 timezone 字符串不会写入 env.TZ
  let badTzEnv = null;
  const rBadTz = await slotProxy.launchIsolatedBrowser({
    dataDir: dir, tool: 'claude', slot: 'badtz', proxyUrl: '', chromeExe, timezone: 'bad;rm -rf /',
    launch: (_exe, _args, opts) => { badTzEnv = opts.env; return fakeBrowserPipes(); },
  });
  assert.equal(rBadTz.timezone, undefined);
  assert.equal(badTzEnv.TZ, process.env.TZ);

  // 5. 已打开的窗口若记录里缺少 via（历史直连旧窗口），在桥接模式下拒绝静默复用
  const release = holdProfile(res.userDataDir);
  t.after(release);
  fs.writeFileSync(path.join(res.userDataDir, 'loop-exit.json'), JSON.stringify({ proxy: server }));
  await assert.rejects(
    () => slotProxy.launchIsolatedBrowser({ dataDir: dir, tool: 'claude', slot: 'hardened', proxyUrl, chromeExe, piped: true, launch: () => fakeBrowserPipes() }),
    (e) => e.status === 409 && /不一样的|不一样/.test(e.message)
  );
  await release();
});
