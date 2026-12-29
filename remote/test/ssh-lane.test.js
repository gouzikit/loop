'use strict';
// SSH 专线（docs/acceptance/ssh-lane.md）：只走 IPv4、断了就拦、参数写死、只认锁定的指纹、可选经 AI 专用前置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const laneMod = require('../../local/ssh-lane.js');
const keys = require('../../local/ssh-keys.js');
const front = require('../../local/proxy-front.js');
const slotProxy = require('../../local/slot-proxy.js');
const nodeConfig = require('../../local/node-config.js');
const nodeConsole = require('../../local/node-console.js');
const { openExit } = require('../../local/exit-bridge.js');
const { maskProxy, egressStatus, redactText } = require('../security-egress.js');
const { fingerprintOf } = require('../../local/ssh-probe.js');

const HOST = 'home.example.net', PEER = '93.184.216.34';
const HOSTKEY = keys.pubLine(keys.generate()), PRINT = fingerprintOf(HOSTKEY);
const until = async (ok) => { const end = Date.now() + 5000; while (!ok()) { if (Date.now() > end) throw Error('等不到'); await new Promise((r) => setImmediate(r)); } };
const echo = (s) => new Promise((ok, no) => { s.once('data', (d) => ok(String(d))); s.once('close', () => no(Error('closed'))); s.write('ping'); });

/** 假的 ssh：在 -D 端口上开一个和 OpenSSH 一样「总是先答应」的 SOCKS5，接通后回显 */
function world(t, { mode = 'ok', dns = {}, idleMs = 600000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-lane-'));
  const w = { dir, mode, calls: [], opened: [], asked: [], children: [], clock: 1e12 };
  const spawn = (cmd, args, o) => {
    const p = new EventEmitter(); p.stderr = new PassThrough(); p.exitCode = null; p.signalCode = null;
    const socks = new Set(), call = { cmd, args, env: o.env }; w.calls.push(call); w.children.push(p);
    const exit = (code) => { if (p.exitCode !== null) return; p.exitCode = code; server?.close(); for (const s of socks) s.destroy(); setImmediate(() => p.emit('close', code)); };
    p.kill = () => exit(255); p.die = () => exit(255);
    let server = null;
    const say = (text, code) => setImmediate(() => { p.stderr.write(text); if (code !== undefined) setTimeout(() => exit(code), 5); });
    if (w.mode !== 'ok') { say({ denied: 'root@h: Permission denied (publickey).\r\n', key: 'Host key verification failed.\r\n', cut: 'kex_exchange_identification: Connection closed by remote host\r\n', relay: 'VPSC_FRONT 前置没开\n' }[w.mode], 255); return p; }
    const port = Number(args[args.indexOf('-D') + 1].split(':')[1]);
    server = net.createServer((s) => {
      socks.add(s); s.on('close', () => socks.delete(s)); s.on('error', () => {});
      let step = 0;
      s.on('data', (d) => {
        if (step === 0) { step = 1; return s.write(Buffer.from([5, 0])); }
        if (step === 1) {
          step = 2; const host = d.subarray(5, 5 + d[4]).toString(); w.opened.push(host + ':' + d.readUInt16BE(5 + d[4]));
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (w.dead === host) s.end();
          return;
        }
        s.write(d);
      });
    }).listen(port, '127.0.0.1', () => say('debug1: Local forwarding listening\r\ndebug1: Entering interactive session.\r\n'));
    return p;
  };
  const askDoh = async (sock, r, host) => {
    sock.destroy(); w.asked.push(host);
    const a = dns[host]; if (a === undefined) throw Error('x');
    return a === null ? { Status: 3 } : { Status: 0, Answer: a.map((data) => ({ type: net.isIPv6(data) ? 28 : 1, data, TTL: 60 })) };
  };
  w.lanes = laneMod.create({ spawn, secret: () => 'ab'.repeat(32), now: () => w.clock, askDoh, plat: process.platform, idleMs, handshake: async (s) => { s.destroy(); return Boolean(w.v6); },
    scan: async (_run, o) => { w.scan = o; if (w.scanFail) throw Error('连不上'); return { hostKey: w.hostKey || HOSTKEY, fingerprint: fingerprintOf(w.hostKey || HOSTKEY), keyType: 'ssh-ed25519' }; } });
  // 假主密钥也要在盘上留个名，读钥匙时会核对它在不在
  fs.writeFileSync(path.join(dir, keys.MASTER), 'sealed');
  w.m = w.lanes.manager(dir);
  w.add = (x = {}, o = {}) => w.m.add({ host: HOST, port: 2222, user: 'root', fingerprint: PRINT, privateKey: keys.toOpenSSH(keys.generate()), ...x }, o);
  w.down = () => until(() => [...w.lanes._t.links.values()].every((k) => !k.up));
  laneMod.use(w.lanes);
  t.after(() => { w.lanes.stop(); laneMod.use(null); fs.rmSync(dir, { recursive: true, force: true }); });
  return w;
}

test('ssh 参数写死：不问口令、只认锁定的指纹、不转发、只走 IPv4、只用这一把钥匙，私钥不上命令行', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] } }), { url, id } = await w.add();
  assert.equal(await echo(await slotProxy.connectThroughProxy(url, 'claude.ai', 443, 5000)), 'ping');
  const { args, env, cmd } = w.calls[0], opts = args.filter((_, i) => args[i - 1] === '-o');
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'AddressFamily=inet', 'IdentitiesOnly=yes', 'PasswordAuthentication=no',
    'GlobalKnownHostsFile=none', 'ExitOnForwardFailure=yes', 'UpdateHostKeys=no', 'PermitLocalCommand=no', 'HostKeyAlias=vpsc-lane-' + id]) assert.ok(opts.includes(o), o);
  assert.match(cmd, /ssh(\.exe)?$/); assert.deepEqual(args.slice(0, 6), ['-F', 'none', '-N', '-T', '-4', '-D']);
  assert.match(args[6], /^127\.0\.0\.1:\d+$/); assert.deepEqual(args.slice(-5), ['-p', '2222', '-l', 'root', HOST]);
  assert.ok(env.SSH_AUTH_SOCK); assert.equal(args[args.indexOf('-i') + 1].endsWith(id + '.pub'), true);
  assert.match(opts.find((o) => /^ProxyCommand/.test(o)), /ssh-front\.js" direct %h %p$/, '没选经前置就是直连');
  assert.ok(env.VPSC_LIFELINE, '回环没了 ssh 要跟着退');
  for (const o of ['ServerAliveInterval=15', 'ServerAliveCountMax=3']) assert.ok(opts.includes(o), o);
  assert.doesNotMatch(url, /PRIVATE|SHA256/);
  const root = path.join(w.dir, 'ssh-lanes');
  assert.equal(fs.readFileSync(path.join(root, 'known_hosts'), 'utf8'), `vpsc-lane-${id} ${HOSTKEY}\n`);
  for (const f of fs.readdirSync(root)) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /PRIVATE KEY/, f);
});

test('只走 IPv4：域名在隧道里查 A 记录，交给 VPS 的是 IPv4 地址；只有 IPv6、内网地址、IPv6 字面量都拦下', async (t) => {
  const w = world(t, { dns: { 'claude.ai': ['2606:4700::1', PEER], 'six.test': ['2606:4700::1'], 'lan.test': ['10.0.0.8'], 'none.test': null } }), { url } = await w.add();
  (await w.lanes.dial(url, 'claude.ai', 443)).destroy(); (await w.lanes.dial(url, 'claude.ai.', 443)).destroy();
  assert.deepEqual(w.opened.filter((x) => !/^(1\.1\.1\.1|8\.8\.8\.8)/.test(x)), [PEER + ':443', PEER + ':443']);
  assert.deepEqual(w.asked, ['claude.ai'], '有缓存，不重复查');
  const before = w.opened.length;
  for (const [host, want] of [['six.test', /只走 IPv4/], ['lan.test', /内网地址/], ['none.test', /没有这个网站/], ['broken.test', /查不到网站地址/]]) await assert.rejects(w.lanes.dial(url, host, 443), want);
  for (const host of ['::1', '[2606:4700::1]', '127.0.0.1', '10.1.1.1', '169.254.169.254', '100.64.0.1', 'localhost', 'a b']) await assert.rejects(w.lanes.dial(url, host, 443), /拦截/);
  assert.equal(w.opened.slice(before).every((x) => /^(1\.1\.1\.1|8\.8\.8\.8):443$/.test(x)), true, '除了查地址，什么都没往外连');
});

test('一个地址连不上（一个字没回就断），下次换同一网站的另一个地址', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER, '93.184.216.35'] } }), { url } = await w.add();
  w.dead = PEER;
  const s = await w.lanes.dial(url, 'claude.ai', 443); s.resume(); await new Promise((r) => s.once('close', r));
  assert.equal(await echo(await w.lanes.dial(url, 'claude.ai', 443)), 'ping');
});

test('断线直接拦截：正在用的连接马上断，重连期间拨号报错，出口转接回 502，不碰本机网络', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] } }), { url } = await w.add();
  const s = await w.lanes.dial(url, 'claude.ai', 443), gone = new Promise((r) => s.once('close', r));
  w.mode = 'cut'; w.children.at(-1).die(); await gone;
  const cfg = nodeConfig.defaults(); cfg.executors.claude = { bin: '', slotProxies: { work: url } };
  const exit = await openExit(cfg, 'claude', 'work'); t.after(() => exit.close());
  const u = new URL(exit.url), code = await new Promise((ok, no) => {
    const r = require('http').request({ host: u.hostname, port: u.port, method: 'CONNECT', path: 'claude.ai:443', headers: { 'Proxy-Authorization': 'Basic ' + Buffer.from(u.username + ':' + u.password).toString('base64') } });
    r.on('connect', (res, sock) => { sock.on('error', () => {}); sock.destroy(); ok(res.statusCode); }); r.on('response', (res) => { res.resume(); ok(res.statusCode); }); r.on('error', no); r.end();
  });
  assert.equal(code, 502);
  await assert.rejects(slotProxy.assertProxyReady(url, { slot: 'work' }), /SSH 专线 home\.example\.net:2222 未就绪，已拦截启动/);
});

test('失败后先歇着：两秒起翻倍；钥匙或指纹不对直接歇一分钟；人点核验马上重试', async (t) => {
  const w = world(t), { url, id } = await w.add();
  w.children.at(-1).die(); await w.down(); w.mode = 'cut';
  const n = () => w.calls.length, fail = (re) => assert.rejects(w.lanes.ready(url), re);
  let base = n();
  await fail(/直连不上/); await fail(/直连不上/); assert.equal(n(), base + 1, '歇着的时候不起 ssh');
  w.clock += 2001; await fail(/直连不上/); w.clock += 2001; await fail(/直连不上/); assert.equal(n(), base + 2);
  w.clock += 2001; w.mode = 'denied'; await fail(/不认这把钥匙/); base = n();
  w.clock += 59000; await fail(/不认这把钥匙/); assert.equal(n(), base);
  w.lanes.retry(id); w.mode = 'key'; await fail(/主机指纹变了/); assert.equal(n(), base + 1);
  w.lanes.retry(id); w.mode = 'ok'; await w.lanes.ready(url);
});

test('经 AI 专用前置：只用装好的那个端口；7897 这类日常端口进不来；前置没开就失败，不改成直连', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] } }), { url } = await w.add({}, { via: 17897 });
  assert.equal(front.frontOf(url), 17897);
  const pc = w.calls[0].args.find((a) => /^ProxyCommand=/.test(a));
  assert.match(pc, /ssh-front\.js" 17897 %h %p$/);
  assert.ok(w.scan.extra.includes(pc), '取主机指纹走的是同一条路');
  for (const p of [7897, 7890, 7904, 17904, 80]) assert.throws(() => laneMod.viaArgs(p), /无效/);
  assert.throws(() => front.laneOf(front.bare(url) + '&via=127.0.0.1:7897'), /拦截/);
  w.children.at(-1).die(); await w.down(); w.mode = 'relay';
  await assert.rejects(w.lanes.ready(url), /前置没开/);
  assert.ok(w.calls.at(-1).args.some((a) => /^ProxyCommand=/.test(a)));
  const cfg = nodeConfig.defaults(); cfg.executors.claude = { bin: '', slotProxies: { work: url } };
  assert.throws(() => nodeConfig.assertExitConfig(cfg), /出口配置格式无效/); cfg.frontPort = 17897; nodeConfig.assertExitConfig(cfg);
});

test('中转小助手：端口不对不连；接通后原样搬运；前置断开就结束', async (t) => {
  const { relay } = require('../../local/ssh-front.js');
  const life = net.createServer(() => {}); t.after(() => life.close()); await new Promise((r) => life.listen(0, '127.0.0.1', r)); const lifeline = life.address().port;
  for (const bad of [['7897', HOST, '22'], ['', HOST, '22'], ['direct', '', '22']]) await assert.rejects(relay(bad, { lifeline }), /无效/);
  await assert.rejects(relay(['direct', HOST, '22'], { lifeline: '' }), /无效/);
  const server = net.createServer((s) => { s.on('error', () => {}); s.on('data', (d) => { s.write(d); s.end(); }); }); t.after(() => server.close());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const input = new PassThrough(), output = new PassThrough(); let got = '', target; output.on('data', (d) => { got += d; });
  const done = relay(['17897', HOST, '2222'], { input, output, lifeline, dial: () => assert.fail('经前置时不许直连'), connect: async (...a) => { target = a.slice(0, 3); return net.connect(server.address().port, '127.0.0.1'); } });
  input.write('SSH-2.0'); await done;
  assert.deepEqual([got, target], ['SSH-2.0', [17897, HOST, 2222]]);
  await assert.rejects(relay(['17897', HOST, '22'], { input, output, lifeline, dial: () => assert.fail('前置不通不许改直连'), connect: async () => { throw Error('前置没开'); } }), /前置没开/);
});

test('生命线：回环进程一没，中转立刻退出（ssh 跟着退），还没连上时也一样', async (t) => {
  const { relay } = require('../../local/ssh-front.js');
  for (const connected of [true, false]) {
    const held = new Set(), life = net.createServer((s) => { held.add(s); s.on('error', () => {}); }), peers = new Set(), server = net.createServer((s) => { peers.add(s); s.on('error', () => {}); });
    for (const x of [life, server]) { t.after(() => x.close()); await new Promise((r) => x.listen(0, '127.0.0.1', r)); }
    const done = relay(['direct', HOST, '22'], { input: new PassThrough(), output: new PassThrough(), lifeline: life.address().port,
      dial: async () => connected ? net.connect(server.address().port, '127.0.0.1') : new Promise(() => {}) }).then(() => 'ok', (e) => e.message);
    await until(() => held.size && (!connected || peers.size));
    for (const s of held) s.destroy();
    assert.equal(await done, connected ? 'ok' : '回环已经退出');
  }
});

test('没有密码的本机端口不外露：命令行和浏览器拿到的都是转接地址；没人用就关，端口每次随机', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] }, idleMs: 20 }), { url } = await w.add();
  const port = () => Number(w.calls.at(-1).args[6].split(':')[1]), first = port();
  assert.ok(first > 1024);
  const cfg = nodeConfig.defaults(); cfg.executors.claude = { bin: '', slotProxies: { work: url } };
  const exit = await openExit(cfg, 'claude', 'work'); t.after(() => exit.close());
  const given = [JSON.stringify(exit.env({})), await require('../../local/exit-bridge.js').windowUrl(url, { lookup: async () => [] })];
  for (const x of given) assert.equal(x.includes(':' + first), false);
  assert.ok(new URL(exit.url).password, '给命令行的地址要密码');
  await until(() => w.children.at(-1).exitCode !== null); // 没人用，自己收线
  await assert.rejects(new Promise((ok, no) => net.connect(first, '127.0.0.1').once('connect', ok).once('error', no)));
  assert.equal(await echo(await w.lanes.dial(url, 'claude.ai', 443)), 'ping', '再用时自动拉起');
});

test('核验出口时查服务器有没有公网 IPv6：有就提醒；平时的拨号从不给它 IPv6 地址', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] } }), { url } = await w.add();
  assert.equal(await w.lanes.hasV6(url), false);
  assert.equal(w.opened.filter((x) => x.includes('::')).length, 2);
  w.v6 = true; assert.equal(await w.lanes.hasV6(url), true);
  const before = w.opened.length; (await w.lanes.dial(url, 'claude.ai', 443)).destroy();
  assert.equal(w.opened.slice(before).some((x) => x.includes('::')), false);
});

test('绑定前核对指纹、真连一次：不一致或连不上都不留登记和钥匙；回环生成的钥匙留着再试', async (t) => {
  const w = world(t), files = () => fs.readdirSync(path.join(w.dir, 'ssh-lanes')).filter((f) => /\.(sealed|pub)$/.test(f));
  w.hostKey = keys.pubLine(keys.generate());
  await assert.rejects(w.add(), /指纹和你确认过的不一致/); assert.equal(w.calls.length, 0);
  w.hostKey = ''; w.mode = 'denied';
  await assert.rejects(w.add(), /不认这把钥匙/);
  assert.deepEqual([w.m.rows(), files()], [[], []]);
  const d = w.m.draft(); assert.match(d.pub, /^ssh-ed25519 AAAA\S+ loop-lane$/);
  await assert.rejects(w.add({ key: d.key }), /不认这把钥匙/); assert.equal(files().length, 2);
  w.mode = 'ok'; assert.equal((await w.add({ key: d.key })).id, d.key);
  await assert.rejects(w.add({ key: d.key }), /已经失效/);
  assert.deepEqual(w.m.rows().map((r) => [r.id, r.host, r.port, r.up]), [[d.key, HOST, 2222, true]]);
  assert.doesNotMatch(JSON.stringify(w.m.rows()), /AAAA|PRIVATE/);
  w.m.remove(d.key); assert.deepEqual([w.m.rows(), files()], [[], []]);
  await assert.rejects(w.lanes.dial(laneMod.urlOf({ id: d.key, host: HOST, port: 2222, user: 'root' }), 'claude.ai', 443), /已经不在了/);
  for (const bad of [{ host: '127.0.0.1' }, { host: '-oProxyCommand=x' }, { port: 0 }, { user: 'a b' }]) await assert.rejects(w.add(bad), /不对|整数|本机地址/);
});

test('空闲收线；再用时自动重连', async (t) => {
  const w = world(t, { dns: { 'claude.ai': [PEER] } }), { url } = await w.add();
  const link = [...w.lanes._t.links.values()][0]; assert.equal(link.up, true);
  const s = await w.lanes.dial(url, 'claude.ai', 443); assert.equal(link.socks.size, 1); s.destroy(); await until(() => link.socks.size === 0);
  w.lanes.stop(); assert.equal(w.children.every((c) => c.exitCode !== null), true, '退出时不留 ssh');
  await w.lanes.ready(url);
});

test('配置、脱敏、体检都认得专线；普通代理的入口不收 ssh 地址', async (t) => {
  const w = world(t), { url } = await w.add();
  assert.equal(nodeConfig.validSlotProxy(url), true); assert.equal(nodeConfig.validProxyUrl(url), false);
  assert.equal(nodeConfig.proxySummary(url), 'SSH 专线 home.example.net:2222');
  assert.equal(slotProxy.proxyLabel(url), 'SSH 专线 home.example.net:2222');
  assert.equal(slotProxy.proxyKey(url), slotProxy.proxyKey(laneMod.urlOf({ id: 'l000000000000', host: HOST, port: 22, user: 'me' })), '同一台服务器是同一个出口');
  assert.equal(maskProxy(url), 'ssh://home.example.net:2222'); assert.equal(maskProxy(front.withFront(url, 17897)), 'ssh://home.example.net:2222 via 127.0.0.1:17897');
  for (const bad of [url.replace(/#.*/, ''), url + '&x=1', url.replace('#lane=', '#lane=z')]) { assert.equal(maskProxy(bad), '<invalid-proxy>'); assert.equal(nodeConfig.validSlotProxy(bad), false); assert.equal(egressStatus({ proxy: bad }).status, 'BLOCK'); }
  assert.equal(redactText('x ssh://root@h y'), 'x ssh://***@h y');
  assert.equal(nodeConfig.proxyGuard({ ALL_PROXY: url })('logged in as root'), false, '用户名 root 不当成秘密');
  assert.throws(() => slotProxy.pastedProxy(url));
});

test('页面动作：看指纹 → 绑定 → 写进账号；同家别的号不能再用这台；在用的不能删', async (t) => {
  const w = world(t, { dns: {} }), old = slotProxy.probeExitIp;
  t.after(() => { slotProxy.probeExitIp = old; }); w.v6 = true;
  let answer = { ok: true, ip: PEER }; slotProxy.probeExitIp = async () => answer;
  nodeConfig.save(w.dir, { ...nodeConfig.defaults(w.dir), name: 'local-pc', enabled: false });
  const A = 'zz-lane-a', B = 'zz-lane-b'; // 绑定会给账号目录补隐私开关：用这台电脑上不会有的名字
  const c = nodeConsole.controller(w.dir, () => 0, async () => ({}), { loop: true });
  const base = { host: HOST, port: 2222, user: 'root' };
  assert.equal((await c.action({ action: 'exit-ssh-probe', ...base })).fingerprint, PRINT);
  await assert.rejects(c.action({ action: 'exit-ssh-probe', ...base, via: true }), /还没装 AI 专用前置/);
  const bind = { action: 'exit-ssh-bind', executor: 'codex', slot: A, ...base, fingerprint: PRINT, privateKey: keys.toOpenSSH(keys.generate()) };
  answer = { ok: false, error: '出不去' };
  await assert.rejects(c.action(bind), /出不去/); assert.deepEqual((await c.action({ action: 'exit-ssh-list' })).lanes, []);
  answer = { ok: true, ip: PEER };
  const r = await c.action(bind); assert.deepEqual(r.bound, [A]); assert.doesNotMatch(JSON.stringify(r), /PRIVATE|#lane/);
  assert.equal(r.config.executors.codex.slotProxiesLabels[A], 'SSH 专线 home.example.net:2222');
  await assert.rejects(c.action({ ...bind, slot: B }), /已经绑给了 zz-lane-a/);
  const seen = (await c.action({ action: 'slot-proxy-probe', executor: 'codex', slots: [A], autoTierSync: false })).results[A];
  assert.equal(seen.hasIPv6, true); assert.match(seen.ipv6Warn, /不会走 IPv6.*关掉/);
  const { lanes } = await c.action({ action: 'exit-ssh-list' }), lane = lanes[0].id;
  assert.deepEqual(lanes[0].users, [{ executor: 'codex', slot: A }]);
  await assert.rejects(c.action({ action: 'exit-ssh-remove', lane }), /还有号在用/);
  await c.action({ action: 'exit-ssh-bind', executor: 'claude', slot: B, lane });
  const again = await c.action(bind); // 同一台重新填：旧的还有别家在用，留着
  assert.equal((await c.action({ action: 'exit-ssh-list' })).lanes.length, 2); assert.ok(again.config);
  await c.action({ action: 'slot-proxy-save', executor: 'codex', slot: A, proxy: '' });
  const now = await c.action({ action: 'exit-ssh-list' }), free = now.lanes.find((l) => !l.users.length);
  assert.equal((await c.action({ action: 'exit-ssh-remove', lane: free.id })).lanes.length, 1);
});
