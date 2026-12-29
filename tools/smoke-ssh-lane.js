'use strict';
// SSH 专线和加密钥匙的真机自检（docs/ssh-lane.md）。单元测试用的是假 ssh，这里用系统自带的真 ssh 走一遍。
//   node tools/smoke-ssh-lane.js                     只查本机：真 ssh 认不认回环的内置 agent
//   node tools/smoke-ssh-lane.js --vps <执行机名>     再借回环里那台执行机的管理钥匙，真连一条专线
//   node tools/smoke-ssh-lane.js --vps <执行机名> --via   同上，经 AI 专用前置
// 只在系统临时目录里写东西，结束就删；不改回环的设置，也不在服务器上写任何文件。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, fork } = require('child_process');
const crypto = require('crypto');
process.env.VPSC_EDITION ||= 'loop';
const ED = require('../local/edition.js');
const keys = require('../local/ssh-keys.js');
const { agent: newAgent } = require('../local/ssh-agent.js');
const { sshEnv, sshBin } = require('../remote/platform/ssh-env.js');

const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? '' : process.argv[i + 1] || ''; };
const run = (name, args, env) => new Promise((ok) => execFile(sshBin(name), args, { env: sshEnv(env), windowsHide: true, timeout: 20000 }, (e, out, err) => ok({ ok: !e, out: String(out), err: String(err) })));
let bad = 0;
const say = (ok, name, more = '') => { if (!ok) bad++; console.log((ok ? '✓ ' : '✗ ') + name + (more ? '：' + String(more).trim().slice(0, 300) : '')); };

async function local(dir) {
  console.log('系统 ssh：' + (await run('ssh', ['-V'])).err.trim());
  const a = newAgent(), pem = (t, o) => keys.parse(crypto.generateKeyPairSync(t, { ...o, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey);
  try {
    const list = [['ED25519', keys.generate()], ['RSA', pem('rsa', { modulusLength: 3072 })], ['ECDSA', pem('ec', { namedCurve: 'P-256' })]];
    list.forEach(([n, k]) => a.add(n, k, n));
    const env = { SSH_AUTH_SOCK: a.listen() }, l = await run('ssh-add', ['-l'], env);
    say(l.ok && l.out.trim().split(/\r?\n/).length === 3, '真 ssh-add 看得到内置 agent 里的 3 把钥匙', l.ok ? '' : l.err || l.out);
    for (const [n, k] of list) {
      const pub = path.join(dir, n + '.pub'); fs.writeFileSync(pub, keys.pubLine(k) + '\n', { mode: 0o600 });
      const r = await run('ssh-add', ['-T', pub], env); say(r.ok, `${n} 签名能通过真 ssh-add 核对`, r.ok ? '' : r.err);
      const priv = path.join(dir, n); fs.writeFileSync(priv, keys.toOpenSSH(k, '', 'pass-word'), { mode: 0o600 });
      const g = await run('ssh-keygen', ['-y', '-P', 'pass-word', '-f', priv]); say(g.ok && g.out.split(' ')[1]?.trim() === keys.pubLine(k).split(' ')[1], `${n} 带口令的导出文件，真 ssh-keygen 打得开`, g.ok ? '' : g.err);
    }
    const cfg = path.join(dir, 'ssh_config'); fs.writeFileSync(cfg, `Host t\n  HostName 192.0.2.1\n  IdentityAgent "${a.option()}"\n`, { mode: 0o600 });
    const g = await run('ssh', ['-G', '-F', cfg, 't']), got = /^identityagent (.*)$/mi.exec(g.out)?.[1]?.trim() || '';
    say(got === a.option(), '配置文件里写的 agent 地址，真 ssh 读得对', got || g.err);
  } finally { a.close(); }
}

// 另起一个进程当「回环」，连上专线后强行结束它，看它的 ssh 还在不在
async function killed(dir, url) {
  const p = fork(__filename, ['--hold', dir, url], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const pid = await new Promise((ok) => { const t = setTimeout(() => ok(0), 40000); p.once('message', (m) => { clearTimeout(t); ok(m.pid); }); p.once('exit', () => { clearTimeout(t); ok(0); }); });
  p.kill('SIGKILL');
  if (!pid) return say(false, '强杀测试：专线没连上');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } }, start = Date.now();
  while (alive() && Date.now() - start < 15000) await new Promise((ok) => setTimeout(ok, 100));
  say(!alive(), '回环被强行结束后，ssh 跟着退出', alive() ? '15 秒后还在，进程号 ' + pid : ((Date.now() - start) / 1000).toFixed(1) + ' 秒');
}
async function hold(dir, url) {
  const L = require('../local/ssh-lane.js').shared(); L.register(require('../local/proxy-front.js').laneOf(url).id, dir);
  await L.ready(url, 35000); process.send({ pid: [...L._t.links.values()][0].child.pid }); setInterval(() => {}, 1000);
}

async function remote(dir, name, via) {
  const lanes = require('../local/ssh-lane.js'), slotProxy = require('../local/slot-proxy.js');
  const root = path.join(ED.CONTROL_DIR, 'vps'), h = JSON.parse(fs.readFileSync(path.join(root, 'hosts.json'), 'utf8')).hosts.find((x) => x.name === name);
  if (!h) return say(false, '回环里没有叫 ' + name + ' 的执行机');
  const admin = path.join(root, (h.hostId && !h.hostId.startsWith('legacy:') ? h.hostId : h.name) + '.admin');
  const jwk = keys.store(ED.CONTROL_DIR).get(admin);
  let port = 0;
  if (via) { port = JSON.parse(fs.readFileSync(path.join(ED.CONTROL_DIR, 'node.json'), 'utf8')).frontPort || 0; if (!port) return say(false, '还没装 AI 专用前置'); }
  const L = lanes.shared(), m = L.manager(dir), t = { host: h.host, port: h.port, user: 'root' };
  try {
    const seen = await m.look(t, port); say(seen.fingerprint === h.fingerprint || !h.fingerprint, '取到的主机指纹和回环登记的一致' + (port ? '（经前置）' : ''));
    await m.add({ ...t, fingerprint: 'SHA256:wrong', privateKey: keys.toOpenSSH(jwk) }, { via: port }).then(() => say(false, '指纹不对应该拒绝'), () => say(true, '指纹不对会拒绝'));
    const { url, id } = await m.add({ ...t, fingerprint: seen.fingerprint, privateKey: keys.toOpenSSH(jwk) }, { via: port }); say(true, '专线连上了');
    const r = await slotProxy.probeExitIp(url, { timeoutMs: 20000 });
    say(r.ok && !r.isIPv6, '出口是 IPv4' + (net4(h.host) ? '，而且就是那台服务器' : ''), r.ok ? `${r.ip} ${r.country || ''}` : r.error);
    if (r.ok && net4(h.host)) say(r.ip === h.host, '出口 IP 和服务器 IP 相同', r.ip);
    const six = await L.dial(url, 'ipv6.google.com', 443, 15000).then((s) => { s.destroy(); return '居然连上了'; }, (e) => e.message); say(/没有 IPv4/.test(six), '只有 IPv6 的网站被拦下', six);
    console.log('· 服务器有没有公网 IPv6：' + (await L.hasV6(url) ? '有。专线不会用它，建议在服务器上关掉' : '没有'));
    const login = await slotProxy.loginBlocked(url, 'claude'); say(!login, 'Claude 登录网站打得开', login);
    await killed(dir, url);
    const k = [...L._t.links.values()][0]; k.child.kill();
    const end = Date.now() + 5000; while (k.up && Date.now() < end) await new Promise((ok) => setTimeout(ok, 50));
    const rec = path.join(dir, 'ssh-lanes', 'known_hosts'), other = keys.pubLine(keys.generate());
    fs.writeFileSync(rec, `vpsc-lane-${id} ${other}\n`, { mode: 0o600 });
    const e = await L.dial(url, 'claude.ai', 443, 25000).then((s) => { s.destroy(); return '居然连上了'; }, (x) => x.message); say(/主机指纹变了/.test(e), '断线后指纹对不上：拒绝重连，也不走本机网络', e);
  } catch (e) { say(false, '专线', e.message); } finally { L.stop(); }
}
const net4 = (h) => require('net').isIPv4(h);

if (arg('--hold')) hold(arg('--hold'), process.argv.at(-1)).catch((e) => { console.error(e.message); process.exit(1); });
else (async () => {
  const dir = require('../local/caller-auth.js').privateTempDir(path.join(os.tmpdir(), 'loop-lane-smoke-'));
  try { await local(dir); if (arg('--vps')) await remote(dir, arg('--vps'), process.argv.includes('--via')); }
  finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  console.log(bad ? `有 ${bad} 项没过` : '全部通过'); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(1); });
