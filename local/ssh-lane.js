'use strict';
// SSH 专线：账号的专属出口直接用一台 VPS 的 SSH，回环自己管隧道，不用 Clash（docs/ssh-lane.md）。
//   本机 →（可选：AI 专用前置）→ SSH → VPS → 目标网站
// 规矩：
// - 只走 IPv4。连 VPS 用 IPv4；目标域名在隧道里查 A 记录，把 IPv4 地址交给 VPS 去连，双栈 VPS 没机会改走 IPv6。只有 IPv6 地址的网站直接拦。
// - 断了就是断了。专线没连上或中途断开，拨号一律报错，不改走本机网络，也不会自己改经前置或改成直连。
// - ssh 参数写死：不问口令、只认锁定的主机指纹、不转发 agent 和 X11、只用这一把钥匙，不读用户自己的 ssh 配置。
// - 私钥加密存（ssh-keys.js），用时在本进程内存里签名（ssh-agent.js）。
// 哪个进程要用哪个进程自己连，本机端口每次随机，没人用满 2 分钟就关。那个端口只给本进程自己用：
// 命令行和浏览器拿到的都是 exit-bridge.js 的转接地址（要密码，或只认回环自己开的浏览器）。
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const platform = require('../remote/platform/index.js');
const { loadJsonState, isRecord } = require('../remote/jsonfile.js');
const { sshEnv, sshBin } = require('../remote/platform/ssh-env.js');
const front = require('./proxy-front.js');
const probe = require('./ssh-probe.js');
const keys = require('./ssh-keys.js');
const sshAgent = require('./ssh-agent.js');

const ID_RE = /^l[0-9a-f]{12}$/;
const IDLE_MS = 2 * 60000, START_MS = 30000;
const alias = (id) => 'vpsc-lane-' + id;
const urlOf = (l, via = 0) => { const u = `ssh://${l.user}@${l.host}:${l.port}#lane=${l.id}`; return via ? front.withFront(u, via) : u; };

// 写死的 ssh 参数。IdentityAgent=SSH_AUTH_SOCK 是「照环境变量里的地址找 agent」，地址只给这个子进程
const FIXED = ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'AddressFamily=inet', 'IdentitiesOnly=yes', 'IdentityAgent=SSH_AUTH_SOCK',
  'PreferredAuthentications=publickey', 'PubkeyAuthentication=yes', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'GlobalKnownHostsFile=none', 'UpdateHostKeys=no',
  'ExitOnForwardFailure=yes', 'PermitLocalCommand=no', 'ControlMaster=no', 'ControlPath=none', 'ConnectTimeout=15', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'LogLevel=DEBUG1'];
const opt = (list) => list.flatMap((x) => ['-o', x]);
/** ssh 的 ProxyCommand 换成我们的小助手：via 是 'direct' 或 AI 专用前置的端口。端口过一遍 canFront，日常端口（7897 等）进不来 */
function viaArgs(via) {
  if (via !== 'direct' && !front.canFront(via)) throw Error('中转端口无效，已拦截');
  const q = (s) => '"' + s.replace(/%/g, '%%') + '"';
  return opt([`ProxyCommand=${q(process.execPath)} ${q(path.join(__dirname, 'ssh-front.js'))} ${via} %h %p`]);
}

/** 只许公网 IPv4：内网、本机、组播都不行，免得借专线碰到 VPS 自己的服务 */
function publicV4(ip) {
  if (net.isIPv4(ip) === false) return false;
  const [a, b, c] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
// 在隧道里用加密 DNS 查：不问 VPS 的解析器（它可能只给 IPv6），本机网络也看不到要去哪
const RESOLVERS = [{ ip: '1.1.1.1', name: 'cloudflare-dns.com', path: '/dns-query' }, { ip: '8.8.8.8', name: 'dns.google', path: '/resolve' }];
function dohQuery(sock, r, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const fail = () => { sock.destroy(); reject(Error('查不到网站地址')); };
    const timer = setTimeout(fail, timeoutMs), end = (fn) => (v) => { clearTimeout(timer); fn(v); };
    sock.once('close', end(fail));
    const req = https.request({ host: r.name, path: `${r.path}?name=${encodeURIComponent(host)}&type=A`, headers: { accept: 'application/dns-json', connection: 'close' }, agent: false,
      createConnection: () => tls.connect({ socket: sock, servername: r.name, ALPNProtocols: ['http/1.1'] }) }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; if (text.length > 65536) fail(); });
      res.on('error', end(fail));
      res.on('end', end(() => {
        sock.destroy();
        try { if (res.statusCode !== 200) throw Error(); const j = JSON.parse(text); if (![0, 3].includes(j.Status)) throw Error(); resolve(j); } catch { reject(Error('查不到网站地址')); }
      }));
    });
    req.on('error', end(fail)); req.end();
  });
}

const V6_CHECKS = [{ ip: '2606:4700:4700::1111', name: 'cloudflare-dns.com' }, { ip: '2001:4860:4860::8888', name: 'dns.google' }];
const tlsOk = (sock, servername, timeoutMs) => new Promise((resolve) => {
  const end = (ok) => { clearTimeout(timer); sock.destroy(); resolve(ok); };
  const timer = setTimeout(() => end(false), timeoutMs);
  sock.once('close', () => end(false));
  tls.connect({ socket: sock, servername }, () => end(true)).on('error', () => end(false));
});
const within = (p, ms, message) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(Error(message)), Math.max(1, ms)); })]).finally(() => clearTimeout(t)); };
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
/** ssh 的报错 → 给人看的话。hard：再试也没用，直接歇一分钟 */
function explain(err, via) {
  const lines = err.split(/\r?\n/).filter((l) => l.trim() && !/^debug\d:/.test(l));
  const relay = /^VPSC_FRONT (.*)/m.exec(err)?.[1];
  if (relay) return { message: relay };
  if (/Host key verification failed|IDENTIFICATION HAS CHANGED|host key is known for/i.test(err)) return { hard: true, message: '服务器的主机指纹变了，已拒绝连接（可能重装过，也可能被劫持）。确认是自己重装的，就重新填一次这条专线' };
  if (/Permission denied|Too many authentication failures|no mutual signature/i.test(err)) return { hard: true, message: '服务器不认这把钥匙。请核对用户名，并确认公钥已经加进服务器' };
  if (/Address already in use|cannot listen to port|Could not request local forwarding/i.test(err)) return { message: '本机端口刚被占用，稍后自动重试' };
  if (/Could not resolve hostname/i.test(err)) return { message: '找不到这台服务器：域名解析不到 IPv4 地址' };
  if (/kex_exchange_identification|Connection (?:closed|reset)|timed out|refused|unreachable|banner exchange/i.test(err)) return { message: via ? '经 AI 专用前置还是连不上服务器的 SSH。请在 Clash 里给「回环AI前置」换个节点，并核对地址和端口' : '从这台电脑直连不上服务器的 SSH。请核对地址和端口；在国内直连海外常被拦，可以改成经 AI 专用前置连' };
  return { message: 'SSH 专线没连上：' + (lines.pop() || 'ssh 已退出').slice(0, 200) };
}

function create({ spawn = require('child_process').spawn, plat = process.platform, secret, now = Date.now, resolvers = RESOLVERS, idleMs = IDLE_MS, dialSocks, askDoh = dohQuery, handshake = tlsOk, scan = probe.scanHost } = {}) {
  const homes = new Map(); // 专线编号 → 数据目录（node-config.read 读到绑定时登记）
  const books = new Map(); // 数据目录 → 这个目录的专线簿
  const links = new Map(); // 编号|前置端口 → 一条正在用的 SSH
  let agent = null;
  const socks = dialSocks || ((port, ip, hp, ms) => require('./slot-proxy.js').connectViaSocks5({ hostname: '127.0.0.1', port, username: '', password: '' }, ip, hp, ms));

  // ---------------------------------------------------------------- 专线簿：每个数据目录一份
  function book(dir) {
    dir = path.resolve(dir);
    if (books.has(dir)) return books.get(dir);
    const root = path.join(dir, 'ssh-lanes'), file = path.join(root, 'lanes.json'), knownHosts = path.join(root, 'known_hosts');
    const store = keys.store(dir, { ...(secret && { secret }) });
    const keyFile = (id) => path.join(root, id);
    function valid(d) {
      if (!isRecord(d) || d.v !== 1 || !Array.isArray(d.lanes)) return false;
      const ids = new Set();
      for (const l of d.lanes) {
        if (!isRecord(l) || !ID_RE.test(l.id) || ids.has(l.id) || typeof l.hostKey !== 'string' || !/^[\w@.-]+ [A-Za-z0-9+/=]+$/.test(l.hostKey) || probe.fingerprintOf(l.hostKey) !== l.fingerprint) return false;
        probe.checkTarget(l); ids.add(l.id);
      }
      return true;
    }
    const list = () => loadJsonState(file, { v: 1, lanes: [] }, valid, (f) => platform.privateRead(f)).require('SSH 专线清单').lanes;
    function save(lanes) {
      platform.privateDir(root);
      // 先写指纹再写清单：清单里有的专线，指纹一定在
      platform.privateWrite(knownHosts, lanes.map((l) => alias(l.id) + ' ' + l.hostKey + '\n').join(''));
      platform.privateWrite(file, JSON.stringify({ v: 1, lanes }, null, 2));
    }
    const b = { dir, root, knownHosts, store, keyFile, list, save, find: (id) => list().find((l) => l.id === id) };
    books.set(dir, b);
    return b;
  }
  const register = (id, dir) => { homes.set(id, path.resolve(dir)); };

  // ---------------------------------------------------------------- 隧道
  const alive = (k) => Boolean(k.up && k.child && k.child.exitCode === null && k.child.signalCode === null);
  function drop(k, message) {
    const child = k.child;
    k.up = false; k.child = null; clearTimeout(k.idle);
    if (message) k.err = message;
    for (const s of k.socks) s.destroy(Error(k.err || 'SSH 专线已断开，已拦截'));
    k.socks.clear();
    if (child) { try { child.kill(); } catch { /* 已退出 */ } }
  }
  function touch(k) {
    clearTimeout(k.idle);
    if (!alive(k) || k.socks.size) return;
    k.idle = setTimeout(() => { if (!k.socks.size) drop(k, ''); }, idleMs); k.idle.unref?.();
  }
  async function start(k, lane) {
    const dir = homes.get(lane.id), b = dir && book(dir), rec = b?.find(lane.id);
    if (!rec || rec.host !== lane.host || rec.port !== lane.port || rec.user !== lane.user) throw Object.assign(Error('这条 SSH 专线已经不在了，请重新绑定'), { hard: true });
    agent ||= sshAgent.agent();
    const keyId = dir + '|' + lane.id;
    if (!agent.has(keyId)) agent.add(keyId, b.store.get(b.keyFile(lane.id)));
    const port = await freePort();
    const child = spawn(sshBin('ssh', plat), ['-F', 'none', '-N', '-T', '-4', '-D', '127.0.0.1:' + port, ...opt(FIXED), ...viaArgs(lane.via || 'direct'),
      '-o', 'HostKeyAlias=' + alias(lane.id), '-o', 'UserKnownHostsFile="' + probe.fwd(b.knownHosts) + '"', '-i', b.keyFile(lane.id) + '.pub', '-p', String(lane.port), '-l', lane.user, lane.host],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: sshEnv({ SSH_AUTH_SOCK: agent.listen(), VPSC_LIFELINE: agent.listen() }) });
    k.child = child; k.port = port; k.log = '';
    child.unref?.(); child.stderr.unref?.();
    await new Promise((resolve, reject) => {
      let over = false;
      const timer = setTimeout(() => end(Error(explain('timed out', lane.via).message)), START_MS);
      function end(e) { if (over) return; over = true; clearTimeout(timer); if (e) { if (k.child === child) drop(k, e.message); else child.kill(); reject(e); } else resolve(); }
      child.stderr.on('data', (d) => {
        k.log = (k.log + d).slice(-20000);
        // 走到这一句，说明指纹核对过、登录成功、本机端口也开好了
        if (!over && /Entering interactive session/.test(k.log)) { k.up = true; end(); }
      });
      child.once('error', (e) => { const x = Error('起不来 ssh：' + e.message); if (over && k.child === child) drop(k, x.message); end(x); });
      child.once('close', () => {
        const { message, hard } = explain(k.log, lane.via);
        if (over && k.child === child) { drop(k, 'SSH 专线断了，已拦截，下次联网时自动重连'); return; }
        end(Object.assign(Error(message), { hard }));
      });
    });
  }
  /** 连好为止。失败后歇一会儿再试（2 秒起翻倍到 60 秒；钥匙、指纹不对直接 60 秒），这期间拨号直接报上次的错 */
  function link(lane) {
    const id = lane.id + '|' + lane.via;
    let k = links.get(id);
    if (!k) links.set(id, k = { child: null, up: false, port: 0, socks: new Set(), dns: new Map(), err: '', wait: 2000, until: 0, job: null, idle: null, log: '' });
    if (alive(k)) return Promise.resolve(k);
    if (k.job) return k.job;
    if (now() < k.until) return Promise.reject(Error(k.err));
    k.job = start(k, lane).then(() => { k.wait = 2000; k.until = 0; k.err = ''; touch(k); return k; }, (e) => {
      k.err = e.message; k.until = now() + (e.hard ? 60000 : k.wait); k.wait = Math.min(k.wait * 2, 60000);
      throw e;
    }).finally(() => { k.job = null; });
    return k.job;
  }
  /** 清掉等待，马上重连（页面点核验时） */
  function retry(id) { for (const [key, k] of links) if (key.startsWith(id + '|')) { k.until = 0; k.wait = 2000; } }
  function stop(id) {
    for (const [key, k] of links) if (!id || key.startsWith(id + '|')) { drop(k, id ? '这条 SSH 专线已经移除' : ''); links.delete(key); }
    if (!id) { agent?.close(); agent = null; } else for (const dir of books.keys()) agent?.drop(dir + '|' + id);
  }

  async function open(k, ip, port, ms) {
    if (!alive(k)) throw Error(k.err || 'SSH 专线断了，已拦截');
    const sock = await socks(k.port, ip, port, Math.max(1, ms));
    // 连的过程中断了：那个本机端口可能已经不是我们的 ssh 在听
    if (!alive(k)) { sock.destroy(); throw Error(k.err || 'SSH 专线断了，已拦截'); }
    k.socks.add(sock); clearTimeout(k.idle);
    sock.on('error', () => {});
    sock.once('close', () => { k.socks.delete(sock); touch(k); });
    return sock;
  }
  async function lookup(k, host, until) {
    const hit = k.dns.get(host);
    if (hit && hit.until > now()) return hit;
    let answer = null;
    for (const r of resolvers) {
      const left = until - Date.now();
      if (left <= 0) break;
      try { answer = await askDoh(await open(k, r.ip, 443, left), r, host, Math.min(left, 5000)); break; } catch (e) { if (!alive(k)) throw e; }
    }
    if (!answer) throw Error(/open failed: administratively prohibited/i.test(k.log) ? '服务器不许 SSH 转发，专线用不了。请在服务器的 sshd_config 里把 AllowTcpForwarding 设为 yes 或 local' : '专线连上了，但在里面查不到网站地址，已拦截');
    if (answer.Status === 3) throw Error('没有这个网站：' + host);
    const a = (answer.Answer || []).filter((x) => x.type === 1 && net.isIPv4(x.data)), ips = a.map((x) => x.data).filter(publicV4);
    if (!ips.length) throw Error(a.length ? `${host} 指向内网地址，已拦截` : `${host} 没有 IPv4 地址，专线只走 IPv4，已拦截`);
    const row = { ips, at: 0, until: now() + Math.min(600, Math.max(30, Math.min(...a.map((x) => Number(x.TTL) || 60)))) * 1000 };
    if (k.dns.size >= 500) k.dns.delete(k.dns.keys().next().value);
    k.dns.set(host, row);
    return row;
  }
  /** 所有经专线的连接都从这里出去。返回接到目标的原始连接；任何一步不成都抛错 */
  async function dial(url, host, port, timeoutMs = 10000) {
    const lane = front.laneOf(url), until = Date.now() + timeoutMs;
    host = String(host).toLowerCase().replace(/\.$/, '');
    if (net.isIPv6(host.replace(/^\[|\]$/g, ''))) throw Error('专线只走 IPv4，已拦截 IPv6 地址');
    if (net.isIPv4(host) ? !publicV4(host) : !/^(?=.{1,253}$)[a-z0-9_]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9])?)+$/.test(host)) throw Error('目标地址不能经专线访问，已拦截');
    const k = await within(link(lane), timeoutMs, 'SSH 专线还在连接，已拦截，请稍后再试');
    const row = net.isIPv4(host) ? null : await within(lookup(k, host, until), until - Date.now(), '专线里查网站地址超时，已拦截');
    const sock = await open(k, row ? row.ips[row.at % row.ips.length] : host, port, until - Date.now());
    // ssh 的本机端口总是先答应，VPS 连不上目标时表现为一个字没回就断：下次换一个地址
    const read = sock.bytesRead; // 握手的几个字节不算
    if (row) sock.once('close', () => { if (sock.bytesRead === read) row.at++; });
    return sock;
  }
  /**
   * 服务器自己有没有公网 IPv6。我们只把 IPv4 地址交给它，所以有也不会走；查出来是为了提醒人去关。
   * 只有这一处会让服务器连 IPv6，而且只做一次加密握手，不发任何请求。
   */
  async function hasV6(url, timeoutMs = 6000) {
    const k = await within(link(front.laneOf(url)), 20000, 'SSH 专线还在连接，请稍后再试');
    const tried = await Promise.all(V6_CHECKS.map(async ({ ip, name }) => { try { return await handshake(await open(k, ip, 443, timeoutMs), name, timeoutMs); } catch { return false; } }));
    return tried.includes(true);
  }
  /** 专线能不能连上（相当于普通代理的端口检查） */
  async function ready(url, timeoutMs = 20000) { await within(link(front.laneOf(url)), timeoutMs, 'SSH 专线还在连接，请稍后再试'); }

  // ---------------------------------------------------------------- 页面用的管理动作
  function manager(dir) {
    const b = book(dir), run = probe.runner(spawn);
    const newId = () => 'l' + crypto.randomBytes(6).toString('hex');
    const target = ({ host, port, user }) => { const t = { host: String(host || '').trim().toLowerCase(), port: port === undefined || port === '' ? 22 : Number(port), user: String(user || 'root').trim() }; probe.checkTarget(t); if (front.isLocal(t.host)) throw Error('这是本机地址，不是服务器地址'); return t; };
    const rows = () => b.list().map(({ id, host, port, user, fingerprint, addedAt }) => {
      const k = [...links].filter(([key]) => key.startsWith(id + '|')).map(([, x]) => x);
      return { id, host, port, user, fingerprint, addedAt, up: k.some(alive), error: k.find((x) => !alive(x) && x.err)?.err || '' };
    });
    async function look(input, via = 0) {
      const t = target(input);
      platform.privateDir(b.root);
      return { ...t, ...await scan(run, { dir: b.root, host: t.host, port: t.port, plat, extra: ['-4', ...(via ? viaArgs(via) : [])], env: { VPSC_LIFELINE: (agent ||= sshAgent.agent()).listen() } }) };
    }
    /** 生成一把新钥匙，先把公钥给人加到服务器上。没绑成的留一天 */
    function draft() {
      platform.privateDir(b.root); sweep();
      const id = newId();
      return { key: id, pub: b.store.create(b.keyFile(id), keys.generate(), 'loop-lane') };
    }
    function sweep() {
      const used = new Set(b.list().map((l) => l.id));
      for (const f of fs.readdirSync(b.root)) {
        const id = f.replace(/\.sealed$/, '');
        if (f.endsWith('.sealed') && ID_RE.test(id) && !used.has(id) && now() - fs.statSync(path.join(b.root, f)).mtimeMs > 86400e3) b.store.remove(b.keyFile(id));
      }
    }
    /** 登记一条专线并真连一次；没连上就撤掉登记。返回绑定地址，写进账号由调用方做 */
    async function add(input, { via = 0, trial } = {}) {
      const t = target(input), seen = await look(t, via);
      if (!input.fingerprint || seen.fingerprint !== input.fingerprint) throw Error('主机指纹和你确认过的不一致，已停止（可能被劫持，或服务器刚重装）');
      const drafted = ID_RE.test(input.key || ''), id = drafted ? input.key : newId();
      if (drafted) { if (!b.store.has(b.keyFile(id)) || b.find(id)) throw Error('这把钥匙已经失效，请重新生成'); }
      else b.store.create(b.keyFile(id), keys.parse(input.privateKey, input.passphrase), 'loop-lane');
      const rec = { id, ...t, hostKey: seen.hostKey, fingerprint: seen.fingerprint, addedAt: now() }, url = urlOf(rec, via);
      try {
        b.save([...b.list(), rec]);
        register(id, dir);
        await ready(url, START_MS + 5000);
        await trial?.(url);
      } catch (e) {
        stop(id);
        b.save(b.list().filter((l) => l.id !== id));
        if (!drafted) b.store.remove(b.keyFile(id)); // 回环生成的留着：公钥可能已经加到服务器上了，改对再试
        throw e;
      }
      return { id, url };
    }
    function reuse(id, via = 0) {
      const l = b.find(id);
      if (!l) throw Error('没有这条专线');
      register(id, dir); retry(id);
      return { id, url: urlOf(l, via) };
    }
    function remove(id) {
      if (!b.find(id)) throw Error('没有这条专线');
      stop(id);
      b.save(b.list().filter((l) => l.id !== id));
      b.store.remove(b.keyFile(id));
    }
    return { rows, look, draft, add, reuse, remove };
  }
  return { register, dial, ready, hasV6, retry, stop, manager, _t: { links, book } };
}

let one = null;
/** 本进程共用的一份 */
function shared() {
  if (!one) { one = create(); process.once('exit', () => one.stop()); }
  return one;
}
module.exports = { create, shared, use: (x) => { one = x; }, FIXED, dohQuery, urlOf, viaArgs, publicV4, explain };
