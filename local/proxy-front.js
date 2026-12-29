'use strict';
// 经「AI 专用前置」连专属代理的两跳拨号（docs/ai-front.md）。前置是回环装进 Clash 的一个本机端口（clash-front.js），只当第一跳搬运工：
//   本机 → 前置（只知道要连「专属代理的地址:端口」）→ 专属代理（在这条隧道里验账号密码、解析目标域名）→ 目标网站
// 规矩：
// - 出口永远是专属代理。它离线、账密不对、拒绝连接，就是连不上；没有任何一条路会改走机场出口或直连。
// - 前置写在这个号的绑定地址上（#via=127.0.0.1:端口），所有拨号的地方拿到的是同一条固定链路。
// - 只认回环自己装的那一个端口（node.json 的 frontPort）。Clash 的日常端口、系统代理、别的号的专线端口都不认，也不会去找。
// - 专属代理的账号密码只在本进程里用于第二跳握手，不给 Clash 配置、日志、命令行和浏览器。
const http = require('http');
const net = require('net');

// 永远不能当前置：Clash 各版本的日常端口（7890–7897），和回环给账号专线用的端口（7898–7904、17904）
const NEVER = new Set([...Array.from({ length: 15 }, (_, i) => 7890 + i), 17904]);
const FIRST_PORT = 17897; // 没装过时从这里起找一个空的
const canFront = (port) => Number.isInteger(port) && port >= 1024 && port <= 65535 && !NEVER.has(port);
const VIA_RE = /^#via=127\.0\.0\.1:([1-9]\d{0,4})$/;
const LOOPBACK = /^(?:localhost|\[?::1\]?|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::(?:ffff:.*)?\]?)$/i;
const isLocal = (host) => LOOPBACK.test(String(host || ''));

// SSH 专线（ssh-lane.js）的绑定地址：ssh://用户@主机:端口#lane=<编号>，经前置的再加 &via=…。钥匙和主机指纹按编号另存，不在地址里
const LANE_RE = /^#lane=(l[0-9a-f]{12})(?:&via=127\.0\.0\.1:([1-9]\d{0,4}))?$/;
const isLane = (url) => /^ssh:/i.test(String(url || ''));
/** 专线地址 → { id, host, port, user, via }；不是专线返回 null，写法不对抛错 */
function laneOf(url) {
  if (!isLane(url)) return null;
  let u, m;
  try { u = url instanceof URL ? url : new URL(url); m = LANE_RE.exec(u.hash); } catch { /* 下面统一报 */ }
  const port = Number(u?.port) || 22, via = Number(m?.[2]) || 0;
  if (!m || u.password || u.search || (u.pathname && u.pathname !== '/') || !/^[a-z_][a-z0-9_-]{0,31}$/.test(u.username) ||
      !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(u.hostname) || isLocal(u.hostname) || (m[2] && !canFront(via))) throw Error('SSH 专线的设置无效，已拦截');
  return { id: m[1], host: u.hostname, port, user: u.username, via };
}

/** 这个地址固定了哪个前置端口；没有是 0，写法不对就抛错（不当成没有，免得悄悄直连） */
function frontOf(url) {
  const u = url instanceof URL ? url : new URL(url);
  if (isLane(u)) return laneOf(u).via;
  if (!u.hash) return 0;
  const port = Number(VIA_RE.exec(u.hash)?.[1]);
  if (!canFront(port) || isLocal(u.hostname)) throw Error('专属代理的中转设置无效，已拦截');
  return port;
}
/** 去掉前置，只剩专属代理自己的地址（专线的编号是地址的一部分，留着） */
const bare = (url) => String(url || '').replace(isLane(url) ? /&via=.*$/ : /#.*$/, '');
function withFront(url, port) {
  const next = bare(url) + (isLane(url) ? '&' : '#') + 'via=127.0.0.1:' + port;
  frontOf(next);
  return next;
}
const describe = (port) => `AI 专用前置（127.0.0.1:${port}）`;

/** 向前置要一条到「专属代理」的隧道。只告诉它专属代理的地址和端口 */
function connectFront(port, host, hostPort, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const target = `${net.isIPv6(host) ? `[${host}]` : host}:${hostPort}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target, headers: { Host: target }, agent: false });
    let over = false;
    const finish = (err, sock) => {
      if (over) { sock?.destroy(); return; }
      over = true; clearTimeout(timer);
      if (err) { req.destroy(); reject(err); } else resolve(sock);
    };
    const timer = setTimeout(() => finish(Error(`经 ${describe(port)}连专属代理超时`)), timeoutMs);
    req.on('error', () => finish(Error(`${describe(port)}没开或连不上，已拦截。请先打开 Clash；开着还不行，就到「多号独立 IP」里检查前置`)));
    req.on('response', (res) => { res.destroy(); finish(Error(`${describe(port)}不肯中转（HTTP ${res.statusCode}）`)); });
    req.on('connect', (res, sock, head) => {
      if (res.statusCode !== 200) { sock.destroy(); return finish(Error(`${describe(port)}不肯中转（HTTP ${res.statusCode}）`)); }
      if (head?.length) sock.unshift(head);
      finish(null, sock);
    });
    req.end();
  });
}

/** 已经是某个号出口的本机端口（各家的专属代理、默认代理、白名单专线）：拿来当前置就串号了 */
function takenPorts(config) {
  const out = new Set(NEVER);
  for (const ex of Object.values(config?.executors || {})) {
    for (const url of [ex?.proxy, ex?.whitelistProxy, ...Object.values(ex?.slotProxies || {})]) {
      try { const u = new URL(url); if (isLocal(u.hostname)) out.add(Number(u.port) || (u.protocol.startsWith('socks') ? 1080 : 80)); } catch { /* 没配 */ }
    }
  }
  return out;
}
const listening = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  const end = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(1500, () => end(false)); s.once('connect', () => end(true)); s.once('error', () => end(false));
});
/** 给前置挑一个空的本机端口 */
async function pickPort(config, { busy = listening } = {}) {
  const taken = takenPorts(config);
  for (let p = FIRST_PORT; p < FIRST_PORT + 200; p++) if (!taken.has(p) && !await busy(p)) return p;
  throw Error('没找到空的本机端口');
}
/** 前置起来没有、能不能出去。{ up, ok, error } */
async function check(port, { timeoutMs = 10000 } = {}) {
  if (!await listening(port)) return { up: false, ok: false, error: `127.0.0.1:${port} 还没起来` };
  try {
    const sock = await connectFront(port, 'cp.cloudflare.com', 443, timeoutMs);
    // Clash 是先答应再去连的，所以要握完手才算数
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { sock.destroy(); reject(Error()); }, timeoutMs);
      const over = (fn) => () => { clearTimeout(timer); sock.destroy(); fn(Error()); };
      sock.on('error', over(reject)); sock.on('close', over(reject));
      require('tls').connect({ socket: sock, servername: 'cp.cloudflare.com' }, over(resolve)).on('error', over(reject));
    });
    return { up: true, ok: true };
  } catch { return { up: true, ok: false, error: '前置端口起来了，但它现在用的节点连不出去。请在 Clash 里给「回环AI前置」换个节点' }; }
}

module.exports = { canFront, frontOf, isLane, laneOf, bare, withFront, describe, isLocal, connectFront, takenPorts, listening, pickPort, check };
