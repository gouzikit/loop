'use strict';
// 多账号独立出口标准化模块（零依赖）：
//   1. Fail-Closed 代理可达性预检（端口离线时拦截启动，绝不回落本机/全局 IP）
//   2. 严格经指定 HTTP/HTTPS/SOCKS5 代理探测真实出口 IP，自动识别多号共用 IP 与受限地区
//   3. 内置独立 Chrome 配置目录登录（开启安全 DoH + WebRTC 禁非代理 UDP + 绑定 --proxy-server）
//   4. Clash Verge Rev / Mihomo 多端口独立 ISP 扩展脚本（Script.js）标准化生成器
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { readJson, writeJson } = require('../remote/jsonfile.js');
const front = require('./proxy-front.js'); // 经 AI 专用前置连专属代理：只当第一跳，出口仍是专属代理

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const RESTRICTED_COUNTRIES = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'CU', 'SY']);
const DEFAULT_LOGIN_URLS = Object.freeze({
  claude: 'https://claude.ai',
  codex: 'https://chatgpt.com',
  agy: 'https://accounts.google.com',
});
const DEVICE_LOGIN_URLS = Object.freeze({ codex: 'https://auth.openai.com/codex/device' }); // 设备码登录填代码的页面
// 登录时一定要能到的网站。只查出口 IP 不够：国内直连海外代理时，IP 查得到，去这几家的隧道却会被掐掉（12-27 实测）
const LOGIN_HOSTS = Object.freeze({ claude: ['claude.com', 'claude.ai'], codex: ['auth.openai.com'], agy: ['accounts.google.com'] });
const { capsOf } = require('../remote/executor-caps.js');
const proto = require('../remote/node-proto.js');
// 多账号防同设备遥测关联（由 executor-caps.js 声明隐私环境变量与配置文件名，避免执行者名称特判）
const CLAUDE_PRIVACY_ENV = capsOf('claude').privacyEnv;
const DEFAULT_DOH_TEMPLATE = 'https://chrome.cloudflare-dns.com/dns-query';
const RESERVED_LOCAL_PORTS = new Set([7897, 7899, 7900, 7904, 17904]); // 7904 / 17904 留给白名单专线（下面生成脚本时的默认端口）
const DEFAULT_ISP_PROXY_POOL = Object.freeze([
  'http://127.0.0.1:7898',
  'http://127.0.0.1:7901',
  'http://127.0.0.1:7902',
  'http://127.0.0.1:7903',
]);

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').toLowerCase());
}

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:') return 443;
  if (protocol === 'socks5:' || protocol === 'socks5h:') return 1080;
  return 80;
}

function proxyPortInfo(proxyUrl) {
  if (typeof proxyUrl !== 'string' || !proxyUrl.trim()) return null;
  let u;
  try { u = new URL(proxyUrl.trim()); } catch { return null; }
  if (u.protocol === 'ssh:') {
    try {
      const { host, port } = front.laneOf(u), label = `SSH 专线 ${host}:${port}`;
      return { protocol: u.protocol, host, port, isLoopback: false, hasAuth: true, label, shortLabel: label };
    } catch { return null; }
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) return null;
  const host = u.hostname;
  const port = Number(u.port) || defaultPortForProtocol(u.protocol);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const isLoopback = isLoopbackHost(host);
  const hasAuth = Boolean(u.username || u.password);
  const protoPrefix = u.protocol.startsWith('socks') ? 'socks5://' : '';
  const hostPart = host.includes(':') ? `[${host}]` : host;
  const label = `${protoPrefix}${hostPart}:${port}`;
  const shortLabel = isLoopback && !protoPrefix ? `:${port}` : label;
  return { protocol: u.protocol, host, port, isLoopback, hasAuth, label, shortLabel };
}

// 是不是同一个出口：地址写法不同（localhost / 127.0.0.1、带不带斜杠、http / socks5 指着同一个端口）都算同一个；
// 账号名不同的算两个（住宅代理常靠用户名区分线路）。认不出的返回空串。
function proxyKey(proxyUrl) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) return '';
  if (info.protocol === 'ssh:') return JSON.stringify(['ssh', info.host.toLowerCase()]); // 同一台服务器就是同一个出口，不管端口和用户名
  let user = new URL(proxyUrl.trim()).username;
  try { user = decodeURIComponent(user); } catch { /* 按原样比 */ }
  return JSON.stringify([info.isLoopback ? '127.0.0.1' : info.host.toLowerCase(), info.port, user]);
}

function proxyLabel(proxyUrl) {
  return proxyPortInfo(proxyUrl)?.label || '';
}

function proxyShortLabel(proxyUrl) {
  return proxyPortInfo(proxyUrl)?.shortLabel || '';
}

function testProxyTcp(proxyUrl, timeoutMs) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) return Promise.resolve({ ok: false, host: '', port: 0, latencyMs: 0, error: '代理地址格式无效' });
  const limit = timeoutMs ?? (info.isLoopback ? 500 : 2500);
  const started = Date.now();
  let via = 0;
  if (info.protocol === 'ssh:') {
    // 专线查的是整条 SSH：指纹、钥匙、隧道都就绪才算。首次连接要握手，多等一会儿
    const end = (error = '') => ({ ok: !error, host: info.host, port: info.port, latencyMs: Date.now() - started, ...(error && { error }) });
    return require('./ssh-lane.js').shared().ready(proxyUrl.trim(), Math.max(limit, 25000)).then(() => end(), (e) => end(e.message));
  }
  try { via = front.frontOf(proxyUrl.trim()); } catch (e) { return Promise.resolve({ ok: false, host: '', port: 0, latencyMs: 0, error: e.message }); }
  if (via) {
    // 固定经前置的：查的就是这条路，不去试直连。冷启动时建隧道慢，多等一会儿
    const end = (error = '') => ({ ok: !error, host: info.host, port: info.port, latencyMs: Date.now() - started, ...(error && { error }) });
    return front.connectFront(via, info.host.replace(/^\[|\]$/g, ''), info.port, Math.max(limit, 5000)).then((sock) => { sock.destroy(); return end(); }, (e) => end(e.message));
  }
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: info.host, port: info.port });
    const done = (ok, error = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* 清理探测连接失败忽略 */ }
      resolve({ ok, host: info.host, port: info.port, latencyMs: Date.now() - started, ...(error && { error }) });
    };
    // 主进程自己卡住超过时限时，计时器会赶在「已连上」前面触发：先让积压的连接结果进来，再判超时
    const timer = setTimeout(() => setImmediate(() => done(false, `连接超时（>${limit}ms）`)), limit);
    sock.once('connect', () => done(true));
    sock.once('error', (e) => done(false, e.code || e.message || '连接被拒绝'));
  });
}

async function assertProxyReady(proxyUrl, { slot = 'default', timeoutMs } = {}) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) throw Error(`账号 ${slot} 专属代理地址无效，已拦截启动以防泄漏 IP`);
  const r = await testProxyTcp(proxyUrl, timeoutMs);
  if (!r.ok) {
    if (info.protocol === 'ssh:') throw Error(`账号 ${slot} 的 ${info.label} 未就绪，已拦截启动以防泄漏 IP：${r.error}`);
    if (front.bare(proxyUrl) !== proxyUrl) throw Error(`账号 ${slot} 的专属代理 ${info.label} 未就绪，已拦截启动以防泄漏 IP：${r.error}`);
    throw Error(`账号 ${slot} 专属代理 ${info.label} 未就绪（${r.error}），已拦截启动以防泄漏 IP。请先启动 Clash Verge 或检查该端口配置。`);
  }
  return r;
}

// Claude 会把设置文件里 env 的代理盖到进程环境上面：那里写了别的代理，绑定的专属出口就不起作用，而体检照样显示正常。
// 账号目录的 settings.json 和项目里的 .claude/settings*.json 都查；写的就是绑定的这条则放行。
function assertNoSettingsProxy(executor, slot, own, { configDir = '', cwd = '' } = {}) {
  const name = capsOf(executor).settingsPrivacyFile;
  if (!name) return;
  const files = [configDir && path.join(configDir, name),
    ...(cwd ? [path.join(cwd, '.claude', name), path.join(cwd, '.claude', name.replace(/\.json$/, '.local.json'))] : [])].filter(Boolean);
  const same = (v) => { try { return !/^socks/i.test(own) && new URL(v).href === new URL(own).href; } catch { return false; } };
  const official = /(?:^|[\s,.])(?:\*|anthropic\.com|claude\.(?:ai|com))(?=$|[\s,:])/i;
  for (const file of new Set(files)) {
    let text, env = null;
    try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
    catch (e) {
      if (e.code === 'ENOENT') continue;
      throw Error('无法读取 ' + file + ' 核对代理设置，已拦截启动');
    }
    try { env = JSON.parse(text)?.env; }
    catch {
      const key = /\b(?:https?|all|no)_proxy\b/i.exec(text)?.[0];
      if (key) throw Error(file + ' 格式损坏且含 ' + key + '，已拦截启动');
    }
    if (!env || typeof env !== 'object') continue;
    const bad = Object.entries(env).filter(([k, v]) => v && (/^(?:https?|all)_proxy$/i.test(k) ? !same(v)
      : /^no_proxy$/i.test(k) && official.test(String(v)))).map(([k]) => k);
    if (bad.length) throw Error(`账号 ${slot || 'default'} 绑了专属出口，但 ${file} 的 env 里写了 ${bad.join('、')}，会盖过它，已拦截启动。请删掉这几项，或取消这个号的绑定。`);
  }
}

// ---------------------------------------------------------------- 经代理建立原始 TCP 隧道（支持 HTTP CONNECT 与 SOCKS5）
// base：已经经前置连到专属代理的那条连接；不给就自己连
function connectViaSocks5(u, targetHost, targetPort, timeoutMs, base = null) {
  return new Promise((resolve, reject) => {
    const proxyHost = u.hostname;
    const proxyPort = Number(u.port) || 1080;
    const hasAuth = Boolean(u.username || u.password);
    const userBuf = Buffer.from(decodeURIComponent(u.username || ''), 'utf8');
    const passBuf = Buffer.from(decodeURIComponent(u.password || ''), 'utf8');
    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255 || hostBuf.length > 255) {
      return reject(new Error('SOCKS5 参数超长'));
    }
    let settled = false;
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    const sock = base || net.createConnection({ host: proxyHost, port: proxyPort });
    const cleanup = () => {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('close', onClose);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { sock.destroy(); } catch { /* 清理失败忽略 */ }
      reject(err);
    };
    const succeed = (leftover) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (leftover && leftover.length) sock.unshift(leftover);
      resolve(sock);
    };
    const sendConnect = () => {
      stage = 'connect';
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03; req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(targetPort, 5 + hostBuf.length);
      sock.write(req);
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (!settled) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const ver = buf[0], method = buf[1];
          buf = buf.subarray(2);
          if (ver !== 0x05) return fail(new Error('SOCKS5 协议版本错误'));
          if (method === 0x00) { sendConnect(); continue; }
          if (method === 0x02 && hasAuth) {
            stage = 'auth';
            const authReq = Buffer.alloc(3 + userBuf.length + passBuf.length);
            authReq[0] = 0x01;
            authReq[1] = userBuf.length;
            userBuf.copy(authReq, 2);
            authReq[2 + userBuf.length] = passBuf.length;
            passBuf.copy(authReq, 3 + userBuf.length);
            sock.write(authReq);
            continue;
          }
          return fail(new Error('SOCKS5 认证方式不受支持'));
        }
        if (stage === 'auth') {
          if (buf.length < 2) return;
          const status = buf[1];
          buf = buf.subarray(2);
          if (status !== 0x00) return fail(new Error('SOCKS5 账号或密码认证失败'));
          sendConnect();
          continue;
        }
        if (stage === 'connect') {
          if (buf.length < 4) return;
          const ver = buf[0], rep = buf[1], atyp = buf[3];
          if (ver !== 0x05) return fail(new Error('SOCKS5 响应格式错误'));
          if (rep !== 0x00) return fail(new Error('SOCKS5 建立隧道失败（code ' + rep + '）'));
          let need = 0;
          if (atyp === 0x01) need = 4 + 4 + 2;
          else if (atyp === 0x04) need = 4 + 16 + 2;
          else if (atyp === 0x03) { if (buf.length < 5) return; need = 5 + buf[4] + 2; }
          else return fail(new Error('SOCKS5 返回了未知地址类型'));
          if (buf.length < need) return;
          const leftover = buf.subarray(need);
          succeed(leftover);
          return;
        }
      }
    };
    const onErr = (e) => fail(e);
    const onClose = () => fail(new Error('SOCKS5 代理提前断开'));
    const timer = setTimeout(() => fail(new Error('SOCKS5 握手超时')), timeoutMs);
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
    const greet = () => {
      const methods = hasAuth ? [0x00, 0x02] : [0x00];
      sock.write(Buffer.from([0x05, methods.length, ...methods]));
    };
    if (base) greet(); else sock.once('connect', greet);
  });
}

function connectViaHttpProxy(u, targetHost, targetPort, timeoutMs, base = null) {
  return new Promise((resolve, reject) => {
    const connectHeaders = { Host: `${targetHost}:${targetPort}` };
    if (u.username || u.password) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
      connectHeaders['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    let settled = false;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      host: u.hostname,
      port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders,
      ...(base && { createConnection: () => u.protocol === 'https:' ? tls.connect({ socket: base, ...(net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? { host: u.hostname } : { servername: u.hostname }) }) : base }),
    });
    const finish = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const timer = setTimeout(() => finish(new Error('代理 CONNECT 超时')), timeoutMs);
    req.on('error', (e) => finish(e));
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch { /* 清理失败忽略 */ }
        return finish(new Error('代理拒绝 CONNECT（HTTP ' + res.statusCode + '）'));
      }
      if (head && head.length) socket.unshift(head);
      finish(null, socket);
    });
    req.end();
  });
}

function connectThroughProxy(proxyUrl, targetHost, targetPort, timeoutMs = 10000) {
  let u;
  try { u = new URL(proxyUrl); } catch (e) { return Promise.reject(e); }
  if (u.protocol === 'ssh:') return require('./ssh-lane.js').shared().dial(proxyUrl, targetHost, targetPort, timeoutMs); // 要不要经前置，在专线里管
  const second = u.protocol === 'http:' || u.protocol === 'https:' ? connectViaHttpProxy
    : u.protocol === 'socks5:' || u.protocol === 'socks5h:' ? connectViaSocks5 : null;
  if (!second) return Promise.reject(new Error('不支持的代理协议：' + u.protocol));
  let via = 0;
  try { via = front.frontOf(u); } catch (e) { return Promise.reject(e); }
  if (!via) return second(u, targetHost, targetPort, timeoutMs);
  // 两跳合用一个时限。第二跳不管怎么失败都直接报错：不换端口，不改走机场的出口，也不直连
  const until = Date.now() + timeoutMs;
  return front.connectFront(via, u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || defaultPortForProtocol(u.protocol), timeoutMs)
    .then((sock) => {
      sock.on('error', () => { /* 握手里的错由第二跳报；之后由接手的一方处理 */ });
      return second(u, targetHost, targetPort, Math.max(1, until - Date.now()), sock).catch((e) => { sock.destroy(); throw e; });
    });
}

/** 经这个代理能不能到登录网站：建隧道并完成加密握手，不发请求。失败的再试一次，免得偶发抖动误报。通了返回空串，不通返回给人看的话 */
async function loginBlocked(proxyUrl, tool, { timeoutMs = 10000, dial = connectThroughProxy } = {}) {
  const reach = (host) => new Promise((resolve) => {
    let sock = null, over = false;
    const end = (ok) => { if (over) return; over = true; clearTimeout(timer); sock?.destroy(); resolve(ok); };
    const timer = setTimeout(() => end(false), timeoutMs);
    dial(proxyUrl, host, 443, timeoutMs).then((s) => {
      if (over) return s.destroy();
      sock = s; s.on('error', () => end(false)); s.once('close', () => end(false));
      tls.connect({ socket: s, servername: host }, () => end(true)).on('error', () => end(false));
    }, () => end(false));
  });
  const bad = (await Promise.all((LOGIN_HOSTS[tool] || []).map(async (host) => await reach(host) || await reach(host) ? '' : host))).filter(Boolean);
  if (!bad.length) return '';
  const via = front.frontOf(proxyUrl);
  if (front.isLane(proxyUrl)) {
    const t = await testProxyTcp(proxyUrl);
    return t.ok ? `SSH 专线是通的，但从那台服务器打不开登录网站 ${bad.join('、')}。请检查服务器的 IPv4 网络和出站防火墙。` : t.error + '。';
  }
  if (via) {
    const t = await testProxyTcp(proxyUrl);
    return t.ok ? `经 ${front.describe(via)}中转后，还是打不开登录网站 ${bad.join('、')}。请在 Clash 里给「回环AI前置」换个节点再核验，出口 IP 不会变。` : t.error + '。';
  }
  return `代理是通的，但打不开登录网站 ${bad.join('、')}。` + (proxyPortInfo(proxyUrl)?.isLoopback ? '请在代理软件里检查这个端口的线路。'
    : '多半是从这台电脑直连代理的线路被拦了。请点右上角「多号独立 IP」，用海外执行机（推荐）或 AI 专用前置给它配一条独立通道。');
}

async function httpsGetJsonThroughProxy(proxyUrl, urlStr, timeoutMs = 10000) {
  const response = await proxyJsonResponse(proxyUrl, urlStr, timeoutMs);
  if (response.status < 200 || response.status >= 300) throw Error('HTTP ' + response.status);
  try { return await response.json(); } catch { throw Error('返回内容不是有效 JSON'); }
}

// 请求凭据只写进隧道内的 HTTPS 请求，绝不转发重定向。
function proxyJsonResponse(proxyUrl, urlStr, timeoutMs, authorization) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(urlStr); } catch (e) { return reject(e); }
    if (target.protocol !== 'https:' || target.username || target.password) return reject(Error('目标网址无效'));
    const targetHost = target.hostname;
    const targetPort = Number(target.port) || 443;
    let settled = false;
    let tunnelSock = null;
    let req = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { req?.destroy(); } catch { /* 清理失败忽略 */ }
        try { tunnelSock?.destroy(); } catch { /* 清理失败忽略 */ }
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish(new Error('探测超时')), timeoutMs);
    connectThroughProxy(proxyUrl, targetHost, targetPort, timeoutMs).then((socket) => {
      if (settled) {
        try { socket.destroy(); } catch { /* 清理失败忽略 */ }
        return;
      }
      tunnelSock = socket;
      req = https.request({
        host: targetHost,
        port: targetPort,
        path: target.pathname + target.search,
        method: 'GET',
        headers: {
          Host: targetHost,
          Accept: 'application/json',
          'User-Agent': 'curl/8.7.1',
          ...(authorization && { authorization }),
          Connection: 'close',
        },
        createConnection: () => tls.connect({ socket, servername: targetHost, ALPNProtocols: ['http/1.1'] }),
      }, (res) => {
        const status = res.statusCode || 0;
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > 65536) return finish(Error('响应内容过大'));
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, { status, json: async () => JSON.parse(text) });
        });
        res.on('error', (e) => finish(e));
      });
      req.on('error', (e) => finish(e));
      req.end();
    }).catch(finish);
  });
}

async function probeExitIp(proxyUrl, { timeoutMs = 10000, fetchJson = httpsGetJsonThroughProxy, dataDir = '' } = {}) {
  const info = proxyPortInfo(proxyUrl);
  if (!info) return { ok: false, label: '', error: '代理地址格式无效' };
  const tcp = await testProxyTcp(proxyUrl, Math.min(timeoutMs, info.isLoopback ? 800 : 3000));
  if (!tcp.ok) {
    return { ok: false, label: info.label, shortLabel: info.shortLabel, latencyMs: tcp.latencyMs, error: `代理未就绪（${tcp.error}）` };
  }
  const started = Date.now();
  try {
    const j = await fetchJson(proxyUrl, 'https://ipinfo.io/json', timeoutMs);
    const ip = String(j?.ip || '').trim();
    if (!net.isIP(ip)) throw new Error('未返回有效出口 IP');
    const country = String(j?.country || '').toUpperCase();
    const timezone = String(j?.timezone || '').trim();
    const regionWarn = RESTRICTED_COUNTRIES.has(country) ? `地区 ${country} 可能受 AI 服务限制` : '';
    const isIPv6 = net.isIP(ip) === 6;
    const ipv6Warn = isIPv6 ? '远端出口返回了 IPv6，建议启用本地 IPv4-Only 守卫以锁定白名单 IPv4' : '';
    recordExitGeo(proxyUrl, { country, timezone }, dataDir);
    return {
      ok: true,
      ip,
      country,
      region: String(j?.region || ''),
      city: String(j?.city || ''),
      org: String(j?.org || ''),
      timezone,
      latencyMs: Date.now() - started,
      observedAt: new Date().toISOString(),
      label: info.label,
      shortLabel: info.shortLabel,
      ...(isIPv6 && { isIPv6: true, ipv6Warn }),
      ...(regionWarn && { regionWarn }),
    };
  } catch (firstErr) {
    // 备用：ipinfo 偶发限流时改查 ipify（依然严格走同一条代理，不直连）
    try {
      const j2 = await fetchJson(proxyUrl, 'https://api.ipify.org?format=json', timeoutMs);
      const ip = String(j2?.ip || '').trim();
      if (!net.isIP(ip)) throw firstErr;
      const isIPv6 = net.isIP(ip) === 6;
      const ipv6Warn = isIPv6 ? '远端出口返回了 IPv6，建议启用本地 IPv4-Only 守卫以锁定白名单 IPv4' : '';
      return {
        ok: true,
        ip,
        country: '',
        region: '',
        city: '',
        org: '',
        timezone: '',
        latencyMs: Date.now() - started,
        observedAt: new Date().toISOString(),
        label: info.label,
        shortLabel: info.shortLabel,
        ...(isIPv6 && { isIPv6: true, ipv6Warn }),
      };
    } catch {
      return {
        ok: false,
        label: info.label,
        shortLabel: info.shortLabel,
        latencyMs: Date.now() - started,
        error: firstErr.message || '出口探测失败',
      };
    }
  }
}

function detectExitIpConflicts(results) {
  const byIp = new Map();
  for (const [slot, r] of Object.entries(results || {})) {
    if (!r?.ok || !r.ip) continue;
    const list = byIp.get(r.ip) || [];
    list.push(slot);
    byIp.set(r.ip, list);
  }
  const duplicates = [];
  for (const [ip, slots] of byIp.entries()) {
    if (slots.length < 2) continue;
    duplicates.push({ ip, slots });
    for (const slot of slots) {
      results[slot].duplicateWith = slots.filter((s) => s !== slot);
    }
  }
  return duplicates;
}

// ---------------------------------------------------------------- 按账号套餐自动分配白名单专线（一号一 IP + 防抖动）
function scoreAccountTier(subscriptionType, rateLimitTier) {
  const sub = String(subscriptionType || '').toLowerCase().trim();
  const rate = String(rateLimitTier || '').toLowerCase().trim();
  if (rate.includes('max_20x')) return { score: 40, label: 'max_20x', isHighTier: true };
  if (rate.includes('max_5x')) return { score: 30, label: 'max_5x', isHighTier: true };
  if (sub === 'enterprise') return { score: 28, label: 'enterprise', isHighTier: true };
  if (sub === 'team') return { score: 25, label: 'team', isHighTier: true };
  if (sub === 'max' || rate.includes('max')) return { score: 20, label: 'max', isHighTier: true };
  if (sub === 'pro') return { score: 10, label: 'pro', isHighTier: false };
  if (sub === 'free') return { score: 5, label: 'free', isHighTier: false };
  return { score: 0, label: 'unknown', isHighTier: false };
}

function inspectSlotTier(executor, slot, home = os.homedir()) {
  const policy = capsOf(executor).tierPolicy;
  if (!policy) {
    return { slot, hasCreds: false, subscriptionType: null, rateLimitTier: null, ...scoreAccountTier(null, null) };
  }
  const dir = proto.accountHome(home, executor, slot);
  const credPath = path.join(dir, policy.credentialFile);
  const raw = readJson(credPath, null);
  const oauth = raw && typeof raw === 'object' ? raw[policy.oauthKey] : null;
  if (!oauth || typeof oauth !== 'object') {
    return { slot, hasCreds: false, subscriptionType: null, rateLimitTier: null, ...scoreAccountTier(null, null) };
  }
  const sub = typeof oauth[policy.subscriptionField] === 'string' ? oauth[policy.subscriptionField] : null;
  const rate = typeof oauth[policy.rateLimitField] === 'string' ? oauth[policy.rateLimitField] : null;
  return { slot, hasCreds: true, subscriptionType: sub, rateLimitTier: rate, ...scoreAccountTier(sub, rate) };
}

function sortSlotNames(slots) {
  return [...new Set(slots)].sort((a, b) => {
    if (a === 'default') return -1;
    if (b === 'default') return 1;
    const na = Number(a), nb = Number(b);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b));
  });
}

function planTierWhitelistAllocation({
  executor,
  slots = [],
  currentSlotProxies = {},
  whitelistProxy = '',
  ispPool = null,
  home = os.homedir(),
  preferSlot = '',
  demoteIfNoHighTier = false,
  inspect = inspectSlotTier,
} = {}) {
  const wl = String(whitelistProxy || '').trim();
  if (!wl || !proxyPortInfo(wl)) throw Error('白名单代理地址无效');
  const wlKey = proxyKey(wl);
  const curOf = (s) => String(currentSlotProxies?.[s] || '').trim();
  const orderedSlots = sortSlotNames([
    ...slots,
    ...Object.keys(currentSlotProxies || {}),
  ].filter((s) => proto.safeSlot(s)));
  if (!orderedSlots.length) throw Error('未发现任何可分配的账号槽位');

  // 一律按 proxyKey 比：同一个端口换个写法，不能当成两个独立出口分给两个号
  const pool = [];
  for (const raw of [...(Array.isArray(ispPool) && ispPool.length ? ispPool : DEFAULT_ISP_PROXY_POOL), ...Object.values(currentSlotProxies || {})]) {
    const u = String(raw || '').trim(), key = proxyKey(u);
    if (key && key !== wlKey && !pool.some((x) => proxyKey(x) === key)) pool.push(u);
  }

  const tiers = {};
  for (const s of orderedSlots) tiers[s] = inspect(executor, s, home);

  const currentHolders = orderedSlots.filter((s) => proxyKey(curOf(s)) === wlKey);
  const currentHolder = currentHolders.length === 1 ? currentHolders[0] : '';
  const warnings = [];
  if (currentHolders.length > 1) {
    warnings.push(`检测到多个槽位同时指向白名单出口（${currentHolders.join(', ')}），将强制收敛为单槽位独占`);
  }

  const highTierSlots = orderedSlots.map((s) => tiers[s]).filter((x) => x.isHighTier).sort((a, b) => b.score - a.score);
  let winner = '';
  let decisionReason = '';
  if (highTierSlots.length > 0) {
    const topScore = highTierSlots[0].score;
    const tied = highTierSlots.filter((x) => x.score === topScore);
    if (tied.length === 1) {
      winner = tied[0].slot;
      decisionReason = `唯一最高套餐槽位（${tied[0].label}）`;
    } else if (preferSlot && tied.some((x) => x.slot === preferSlot)) {
      winner = preferSlot;
      decisionReason = `同级最高套餐（${tied[0].label}），按指定槽位分配`;
    } else if (currentHolder && tied.some((x) => x.slot === currentHolder)) {
      winner = currentHolder;
      decisionReason = `同级最高套餐（${tied[0].label}），保持当前白名单持有者稳定不抖动`;
    } else {
      winner = tied[0].slot;
      decisionReason = `同级最高套餐（${tied[0].label}），按槽位顺序分配`;
    }
  } else if (currentHolder && !demoteIfNoHighTier) {
    winner = currentHolder;
    decisionReason = '未检测到高套餐凭据，防抖动保留现有白名单持有者';
    warnings.push(`未检测到高套餐凭据，已防抖动保留槽位 ${currentHolder} 的白名单出口`);
  } else {
    decisionReason = '当前无高套餐账号，全部槽位分配至独立静态住宅池';
  }

  const nextSlotProxies = {};
  const used = new Set();
  if (winner) {
    nextSlotProxies[winner] = wl;
    used.add(wlKey);
  }
  const remaining = [];
  for (const s of orderedSlots) {
    if (s === winner) continue;
    const cur = curOf(s), key = proxyKey(cur);
    if (key && key !== wlKey && !used.has(key)) {
      nextSlotProxies[s] = cur;
      used.add(key);
    } else {
      remaining.push(s);
    }
  }
  for (const s of remaining) {
    const free = pool.find((u) => !used.has(proxyKey(u)));
    if (!free) throw Error(`独立静态住宅出口不足：槽位 ${s} 无法获得独立 IP，已中止以防多号共用 IP`);
    nextSlotProxies[s] = free;
    used.add(proxyKey(free));
  }

  // 硬校验：绝不允许任意两个槽位共用同一出口
  const seen = new Map();
  for (const s of orderedSlots) {
    const u = proxyKey(nextSlotProxies[s]);
    if (seen.has(u)) throw Error(`安全拦截：槽位 ${seen.get(u)} 与 ${s} 发生代理冲突`);
    seen.set(u, s);
  }

  const changes = [];
  for (const s of orderedSlots) {
    const from = curOf(s);
    const to = nextSlotProxies[s];
    if (proxyKey(from) !== proxyKey(to)) {
      changes.push({
        slot: s,
        tier: tiers[s].label,
        fromLabel: from ? proxyLabel(from) : '',
        toLabel: proxyLabel(to),
      });
    }
  }

  const spareProxies = pool.filter((u) => !used.has(proxyKey(u))).map((u) => proxyLabel(u));
  return {
    executor,
    whitelistSlot: winner || null,
    whitelistLabel: proxyLabel(wl),
    decisionReason,
    warnings,
    changes,
    changed: changes.length > 0,
    nextSlotProxies,
    spareProxies,
    slots: orderedSlots.map((s) => ({
      slot: s,
      tier: tiers[s].label,
      subscriptionType: tiers[s].subscriptionType,
      rateLimitTier: tiers[s].rateLimitTier,
      currentLabel: currentSlotProxies?.[s] ? proxyLabel(currentSlotProxies[s]) : '',
      targetLabel: proxyLabel(nextSlotProxies[s]),
    })),
  };
}

// ---------------------------------------------------------------- 内置隔离 Chrome 窗口登录
function safeSegment(value, kind) {
  const s = String(value || '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(s)) throw Error(`${kind}名称无效`);
  return s;
}

function backupCorruptBrowserJson(file, label) {
  const backup = `${file}.corrupt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try { fs.copyFileSync(file, backup); }
  catch (e) { throw Error(`${label} 解析失败且无法创建损坏备份（${e.code || 'backup-failed'}），拒绝覆盖原文件`); }
  return backup;
}

function readBrowserJsonStrict(file, label) {
  if (!fs.existsSync(file)) return {};
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch {
    const backup = backupCorruptBrowserJson(file, label);
    throw Error(`${label} JSON 解析失败，已备份到 ${backup}，拒绝覆盖原文件`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    const backup = backupCorruptBrowserJson(file, label);
    throw Error(`${label} JSON 根对象无效，已备份到 ${backup}，拒绝覆盖原文件`);
  }
  return value;
}

// 给账号的设置文件补上隐私开关，其余内容原样留着。
// 文件在、但读不出来或不是一份正常的设置：抛错，一个字都不改（以前会当成空的，整份写回去，用户的钩子和权限就没了）。
function hardenAccountSettings(configDir, executor) {
  const caps = capsOf(executor);
  if (!caps.privacyEnv || !caps.settingsPrivacyFile) return false;
  if (!configDir || !fs.lstatSync(configDir, { throwIfNoEntry: false })?.isDirectory()) return false;
  const file = path.join(configDir, caps.settingsPrivacyFile);
  let text = '', base = {};
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (e) { if (e.code !== 'ENOENT') throw Error(`${file} 读不出来（${e.code || '未知错误'}），没有改动它，隐私开关没补上`); }
  if (text.trim()) {
    try { base = JSON.parse(text); } catch { base = null; }
    if (!base || typeof base !== 'object' || Array.isArray(base)) throw Error(`${file} 的格式有误，没有改动它，隐私开关没补上。请修好格式后再保存一次出口`);
  }
  const prevEnv = base.env && typeof base.env === 'object' && !Array.isArray(base.env) ? base.env : {};
  const nextEnv = { ...prevEnv };
  let changed = false;
  for (const [k, v] of Object.entries(caps.privacyEnv)) {
    if (nextEnv[k] === undefined) { nextEnv[k] = v; changed = true; }
  }
  if (!changed) return true;
  if (!writeJson(file, { ...base, env: nextEnv }, text ? 2 : undefined)) throw Error(`${file} 写不进去，隐私开关没补上`);
  return true;
}

function hardenClaudeAccountSettings(configDir) {
  return hardenAccountSettings(configDir, 'claude');
}

const isolatedProfileDir = (dataDir, tool, slot) =>
  path.join(dataDir, 'browser-profiles', `${safeSegment(tool, '工具')}-${safeSegment(slot || 'default', '账号')}`);

// 这份资料目录有没有浏览器正开着。Windows：浏览器独占 lockfile，退出时系统自动删掉；其他系统：SingletonLock 链接写着「主机-进程号」。
function isolatedBrowserOpen(userDataDir) {
  try { fs.closeSync(fs.openSync(path.join(userDataDir, 'lockfile'), 'r+')); }
  catch (e) { if (e.code !== 'ENOENT') return true; }
  let pid = 0;
  try { pid = Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(userDataDir, 'SingletonLock')))?.[1]); } catch { /* 没有这个链接 */ }
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const RETIRED_DIR = '.removed';
/** 移除账号：把它的隔离浏览器资料挪进回收处，免得以后同名的新号接着用旧号的网页登录。返回 { undo, unbind } */
function retireSlot(dataDir, tool, slot, { loop = false } = {}) {
  const dir = isolatedProfileDir(dataDir, tool, slot), root = path.dirname(dir);
  let moved = '';
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
    const stop = (message) => Object.assign(Error(message), { status: 409 });
    if (isolatedBrowserOpen(dir)) throw stop('这个号的隔离浏览器窗口还开着，先关掉再移除');
    let at = Date.now();
    do { moved = path.join(root, RETIRED_DIR, `${path.basename(dir)}-${at++}`); } while (fs.lstatSync(moved, { throwIfNoEntry: false }));
    try {
      fs.mkdirSync(path.dirname(moved), { recursive: true, mode: 0o700 });
      fs.renameSync(dir, moved);
    } catch (e) { throw stop(`这个号的隔离浏览器资料挪不走（${e.code || '未知错误'}），账号没有移除`); }
  }
  return {
    undo() { if (moved) fs.renameSync(moved, dir); },
    unbind() {
      const nc = require('./node-config.js');
      const before = nc.read(dataDir).executors[tool];
      const fields = ['slotProxies', 'slotModes'];
      if (!fields.some(k => Object.hasOwn(before?.[k] || {}, slot))) return;
      nc.update(dataDir, (current) => {
        const ex = { ...current.executors[tool] };
        for (const field of fields) {
          const { [slot]: removed, ...rest } = ex[field] || {};
          if (Object.keys(rest).length) ex[field] = rest; else delete ex[field];
        }
        return { executors: { ...current.executors, [tool]: ex } };
      }, loop);
    },
  };
}

const COUNTRY_LANGUAGES = Object.freeze({
  US: 'en-US,en', GB: 'en-GB,en', CA: 'en-CA,en', AU: 'en-AU,en', NZ: 'en-NZ,en', IE: 'en-IE,en', SG: 'en-SG,en',
  JP: 'ja-JP,ja,en-US,en', KR: 'ko-KR,ko,en-US,en', DE: 'de-DE,de,en-US,en', FR: 'fr-FR,fr,en-US,en',
  NL: 'nl-NL,nl,en-US,en', TW: 'zh-TW,zh,en-US,en',
});
const IANA_TZ_RE = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){1,2}$/;
const exitGeoMemory = new Map();

function exitGeoHash(proxyUrl) {
  const key = proxyKey(proxyUrl);
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 24) : '';
}

function recordExitGeo(proxyUrl, { country = '', timezone = '' } = {}, dataDir = '') {
  const hash = exitGeoHash(proxyUrl);
  if (!hash) return;
  const cleanCountry = /^[A-Z]{2}$/.test(String(country || '').trim().toUpperCase()) ? String(country).trim().toUpperCase() : '';
  const cleanTz = typeof timezone === 'string' && IANA_TZ_RE.test(timezone.trim()) ? timezone.trim() : '';
  if (!cleanCountry && !cleanTz) return;
  const entry = { country: cleanCountry, timezone: cleanTz, updatedAt: Date.now() };
  exitGeoMemory.set(hash, entry);
  if (dataDir) {
    try {
      const file = path.join(dataDir, 'exit-geo-cache.json');
      const prev = readJson(file, {});
      const next = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev, [hash]: entry } : { [hash]: entry };
      writeJson(file, next);
    } catch { /* 地区缓存写入失败不阻断探测 */ }
  }
}

function cachedExitGeo(dataDir, proxyUrl) {
  const hash = exitGeoHash(proxyUrl);
  if (!hash) return { country: '', timezone: '' };
  const mem = exitGeoMemory.get(hash);
  if (mem) return { country: mem.country || '', timezone: mem.timezone || '' };
  if (!dataDir) return { country: '', timezone: '' };
  try {
    const saved = readJson(path.join(dataDir, 'exit-geo-cache.json'), null)?.[hash];
    if (saved && typeof saved === 'object') {
      const country = /^[A-Z]{2}$/.test(String(saved.country || '')) ? saved.country : '';
      const timezone = typeof saved.timezone === 'string' && IANA_TZ_RE.test(saved.timezone) ? saved.timezone : '';
      if (country || timezone) exitGeoMemory.set(hash, { country, timezone, updatedAt: Number(saved.updatedAt) || 0 });
      return { country, timezone };
    }
  } catch { /* 缓存读不到按空处理 */ }
  return { country: '', timezone: '' };
}

function languageForCountry(country) {
  const code = String(country || '').trim().toUpperCase();
  return code ? (COUNTRY_LANGUAGES[code] || 'en-US,en') : '';
}

function ensureIsolatedBrowserProfile(dataDir, tool, slot, { country = '' } = {}) {
  const userDataDir = isolatedProfileDir(dataDir, tool, slot);
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true, mode: 0o700 });

  // 1. Local State：启用 Cloudflare 安全 DoH 并关闭后台常驻（防止关窗后托盘进程锁死 lockfile）
  const localStateFile = path.join(userDataDir, 'Local State');
  const localState = readBrowserJsonStrict(localStateFile, '隔离 Chrome Local State');
  const prefFile = path.join(defaultDir, 'Preferences');
  const prefs = readBrowserJsonStrict(prefFile, '隔离 Chrome Preferences');
  const nextLocalState = {
    ...localState,
    dns_over_https: { mode: 'secure', templates: DEFAULT_DOH_TEMPLATE },
    background_mode: {
      ...(localState.background_mode && typeof localState.background_mode === 'object' ? localState.background_mode : {}),
      enabled: false,
    },
    startup_boost: {
      ...(localState.startup_boost && typeof localState.startup_boost === 'object' ? localState.startup_boost : {}),
      enabled: false,
    },
  };
  if (!writeJson(localStateFile, nextLocalState)) throw Error('无法写入隔离浏览器 Local State');

  // 2. Default/Preferences：禁用非代理 WebRTC UDP、关闭 DNS 预取/网络预测，并按出口国家对齐首选语言
  const basePrefs = prefs;
  const alignedLang = languageForCountry(country);
  const nextPrefs = {
    ...basePrefs,
    webrtc: {
      ...(basePrefs.webrtc && typeof basePrefs.webrtc === 'object' ? basePrefs.webrtc : {}),
      ip_handling_policy: 'disable_non_proxied_udp',
      multiple_routes_enabled: false,
    },
    net: {
      ...(basePrefs.net && typeof basePrefs.net === 'object' ? basePrefs.net : {}),
      network_prediction_options: 2,
    },
    dns_prefetching: {
      ...(basePrefs.dns_prefetching && typeof basePrefs.dns_prefetching === 'object' ? basePrefs.dns_prefetching : {}),
      enabled: false,
    },
    intl: {
      ...(basePrefs.intl && typeof basePrefs.intl === 'object' ? basePrefs.intl : {}),
      accept_languages: alignedLang || basePrefs.intl?.accept_languages || 'en-US,en,zh-CN',
    },
  };
  if (!writeJson(prefFile, nextPrefs)) throw Error('无法写入隔离浏览器 Preferences');

  return { userDataDir };
}

function findChromeExecutable(customPath, { platform = process.platform, env = process.env } = {}) {
  if (customPath && fs.statSync(customPath, { throwIfNoEntry: false })?.isFile()) return customPath;
  const candidates = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      // 都没装就用系统自带的 Edge：同一套内核和启动参数
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      for (const d of dirs) candidates.push(path.join(d, name));
    }
  }
  return candidates.find((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile()) || '';
}

// 同一隔离窗口只能复用原来的 HTTP 入口。空闲时拒绝所有请求，窗口关闭后回收端口。
const loginFilters = new Map();
async function loginListener(profile, alreadyOpen) {
  const current = profile && loginFilters.get(profile);
  if (profile && alreadyOpen) {
    if (!current) throw Object.assign(Error('旧窗口没有启用登录回调保护，请先关闭该账号的隔离窗口'), { status: 409 });
    return current;
  }
  current?.close();
  const entry = {};
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Connection', 'close');
    if (!entry.handle) return res.writeHead(410).end();
    entry.handle(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  entry.host = '127.0.0.1:' + server.address().port;
  entry.close = () => {
    clearInterval(entry.reap);
    if (loginFilters.get(profile) === entry) loginFilters.delete(profile);
    entry.handle = null;
    server.close();
    server.closeAllConnections();
  };
  server.once('error', entry.close).unref();
  if (profile) {
    loginFilters.set(profile, entry);
    entry.reap = setInterval(() => {
      if (!entry.handle && !isolatedBrowserOpen(profile)) entry.close();
    }, 30000).unref();
  }
  return entry;
}

// 一次性短链只在内存中保留 60 秒。浏览器的 HTTP 入口不接收 CONNECT，也不转发外部 HTTP。
async function loginLink(target, { callback, userDataDir, alreadyOpen, signal }) {
  const listener = await loginListener(callback ? userDataDir : null, alreadyOpen);
  const route = '/go/' + crypto.randomBytes(32).toString('hex');
  const origin = 'http://' + listener.host, url = origin + route;
  const expires = Date.now() + 60000;
  const handle = (req, res) => {
    if (req.method === 'GET' && req.headers.host === listener.host && (req.url === route || req.url === url)) {
      if (!target || Date.now() >= expires) return res.writeHead(410).end();
      const location = target;
      target = '';
      return res.writeHead(302, { location }).end();
    }
    if (callback && !target) return callback(req, res).catch(() => res.destroy());
    res.writeHead(404).end();
  };
  const close = () => {
    target = '';
    clearTimeout(expire); clearTimeout(late);
    signal?.removeEventListener('abort', close);
    if (listener.handle !== handle) return;
    listener.handle = null;
    if (!callback) listener.close();
  };
  const expire = setTimeout(() => { if (target || !callback) close(); }, 60000).unref();
  const late = setTimeout(close, 15 * 60e3).unref();
  listener.handle = handle;
  if (signal?.aborted) { close(); throw Error('本次登录已结束'); }
  signal?.addEventListener('abort', close, { once: true });
  return { url, filter: callback && origin, close };
}

async function launchIsolatedBrowser({ dataDir, tool, slot = 'default', proxyUrl = '', url = '', oauth = false, localCallback = false, signal, dial, chromeExe = '', timezone = '', country = '', launch = spawn, checkProxy = assertProxyReady, piped = process.platform !== 'win32' }) {
  const safeTool = safeSegment(tool, '工具');
  const safeSlot = safeSegment(slot || 'default', '账号');
  let targetUrl = url || DEFAULT_LOGIN_URLS[safeTool] || 'https://claude.ai';
  try {
    const parsedTarget = new URL(targetUrl);
    if (!['http:', 'https:'].includes(parsedTarget.protocol) || parsedTarget.username || parsedTarget.password) throw Error();
    const web = require('../remote/web-login.js');
    if (oauth) targetUrl = web.authUrl(safeTool, targetUrl);
    if (parsedTarget.search || parsedTarget.hash) {
      if (!web.officialUrl(safeTool, parsedTarget)) throw Error();
      targetUrl = parsedTarget.href;
      oauth = true;
    }
  } catch {
    throw Error('登录网址无效');
  }
  let pInfo = null;
  if (proxyUrl) {
    pInfo = proxyPortInfo(proxyUrl);
    if (!pInfo) throw Error(`账号 ${safeSlot} 专属代理地址无效`);
    await checkProxy(proxyUrl, { slot: safeSlot });
  }
  const chrome = findChromeExecutable(chromeExe);
  if (!chrome) throw Object.assign(Error('未检测到 Chrome 浏览器，请先安装 Google Chrome 后再使用隔离窗口登录'), { code: 'NO_BROWSER' });
  // 窗口还开着时再起一次，Chrome 只会在原窗口里开新标签，新的出口参数不生效：出口没变就让它开，变了必须先关窗
  const userDataDir = isolatedProfileDir(dataDir, safeTool, safeSlot), exitFile = path.join(userDataDir, 'loop-exit.json');
  // 所有已绑定的代理经本机转接。记录里只写转接地址、脱敏标签和指纹。
  const bridge = require('./exit-bridge.js');
  // Windows 上按进程放行，浏览器不接调试通道（接了 Google 会拒绝登录）；别的系统仍由通道代填转接密码。
  const server = proxyUrl ? await (piped ? bridge.browserUrl(proxyUrl, dial) : bridge.windowUrl(proxyUrl, { dial })) : '';
  const via = server !== proxyUrl ? crypto.createHash('sha256').update(proxyUrl).digest('hex').slice(0, 16) : '';
  const alreadyOpen = isolatedBrowserOpen(userDataDir);
  const cachedGeo = proxyUrl ? cachedExitGeo(dataDir, proxyUrl) : { country: '', timezone: '' };
  const effectiveCountry = String(country || cachedGeo.country || '').trim().toUpperCase();
  const rawTz = String(timezone || cachedGeo.timezone || '').trim();
  const cleanTz = IANA_TZ_RE.test(rawTz) ? rawTz : '';
  const primaryLang = languageForCountry(effectiveCountry).split(',')[0] || '';
  if (alreadyOpen) {
    const last = readJson(exitFile, null);
    const mismatchMsg = () => `账号 ${safeSlot} 的隔离窗口还开着，走的是${typeof last?.proxy !== 'string' ? '以前的出口' : last.proxy ? '旧出口 ' + (last.label || proxyLabel(last.proxy)) : '本机网络'}，跟现在绑定的不一样。请先把那个窗口全部关掉再点。`;
    if (via) {
      if (last?.via !== via) throw Object.assign(Error(mismatchMsg()), { status: 409 });
      if (last.proxy !== server || !(await testProxyTcp(server)).ok) {
        throw Object.assign(Error(`账号 ${safeSlot} 的隔离窗口是回环上次运行时开的，已经连不上网。请先把那个窗口全部关掉再点。`), { status: 409 });
      }
    } else if (last?.proxy !== proxyUrl) {
      throw Object.assign(Error(mismatchMsg()), { status: 409 });
    }
  } else {
    ensureIsolatedBrowserProfile(dataDir, safeTool, safeSlot, { country: effectiveCountry });
    if (!writeJson(exitFile, { proxy: server, ...(via && { via, label: pInfo.label }) })) throw Error('无法写入隔离浏览器的出口记录');
  }
  const authenticate = piped && via && !alreadyOpen;
  const callback = localCallback && !piped ? require('./login-relay.js').localCallback(safeTool, targetUrl) : null;
  if (!alreadyOpen && !callback) loginFilters.get(userDataDir)?.close();
  const link = oauth && !authenticate ? await loginLink(targetUrl, { callback, userDataDir, alreadyOpen, signal }) : null;
  const args = [
    `--user-data-dir=${userDataDir}`,
    ...(link?.filter ? [
      '--proxy-server=http=' + link.filter + (server ? ';https=' + server + ';socks=' + server : ''),
      '--proxy-bypass-list=<-loopback>',
    ] : proxyUrl ? [`--proxy-server=${server}`, '--proxy-bypass-list=localhost;127.0.0.1;::1'] : []),
    ...(proxyUrl ? [
      ...(pInfo?.isLoopback || via ? ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1'] : []),
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ] : []),
    ...(primaryLang ? [`--lang=${primaryLang}`] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-features=msEdgeStartupBoost',
    '--disable-sync',
    ...(authenticate ? ['--remote-debugging-pipe', 'about:blank'] : [link?.url || targetUrl]),
  ];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:(?:https?|all|no)_proxy$|DEFENDER_UPSTREAM_PROXY$|VPSC_|ANTHROPIC_|OPENAI_|CLAUDE_CODE_|CODEX_|SSH_|GIT_|NODE_OPTIONS$)|(?:TOKEN|PASSWORD|PRIVATE_KEY|SECRET|API_KEY)(?:$|_)/i.test(k)));
  if (cleanTz) env.TZ = cleanTz;
  try {
    const child = launch(chrome, args, { detached: true, stdio: authenticate ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore', env }); // guard:ok 启动独立 Chrome 图形窗口
    if (link) child?.once?.('error', link.close);
    if (authenticate) bridge.attachBrowser(child, proxyUrl, targetUrl, { timezone: cleanTz });
    else if (via && !alreadyOpen) bridge.attachWindow(child, proxyUrl);
    child?.unref?.();
  } catch (e) { link?.close(); throw e; }
  return {
    ok: true,
    tool: safeTool,
    slot: safeSlot,
    userDataDir,
    proxyLabel: pInfo ? pInfo.label : '',
    ...(oauth ? {} : { url: targetUrl }),
    ...(cleanTz && { timezone: cleanTz }),
    ...(effectiveCountry && { country: effectiveCountry }),
  };
}

// ---------------------------------------------------------------- 用户粘贴的代理地址
const PASTE_HELP = '代理地址看不懂。可以写 socks5://账号:密码@IP:端口、http://账号:密码@IP:端口，或直接粘贴 IP:端口:账号:密码';
/**
 * 把代理商给的各种写法整理成标准网址。报错不带原文（里面有账密）。
 * @returns {{urls:string[]}} 写了类型的只有一条；没写的给 socks5 和 http 两条，由调用方试哪条通
 */
function pastedProxy(text) {
  const raw = String(text || '').trim().replace(/^(["'`])(.*)\1$/, '$2').trim();
  const bad = () => { throw Error(PASTE_HELP); };
  if (!raw || raw.length > 2048 || /[\s\x00]/.test(raw)) bad();
  const m = /^(https?|socks5h?|socks4a?|socks|socket5?):(?:\/\/)?/i.exec(raw);
  if (!m && /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) bad(); // 别的协议
  let type = m ? m[1].toLowerCase() : '';
  if (type.startsWith('socks4')) throw Error('不支持 SOCKS4 代理，请换成 SOCKS5 或 HTTP');
  if (/^(?:socks|socket5?)$/.test(type)) type = 'socks5';
  const rest = (m ? raw.slice(m[0].length) : raw).replace(/\/$/, '');
  const at = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/i; // 主机[:端口]
  let host, port, user = '', pass = '', encoded = false;
  const cut = rest.lastIndexOf('@'), four = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5}):([^:]*):(.*)$/i.exec(rest);
  const tail = cut >= 0 && at.exec(rest.slice(cut + 1));
  if (tail && (tail[2] || !four)) { // IP:端口:账号:密码 的密码里也可能有 @：@ 后面没有端口就按冒号写法拆
    [, host, port] = tail;
    const auth = rest.slice(0, cut), colon = auth.indexOf(':');
    user = colon < 0 ? auth : auth.slice(0, colon); pass = colon < 0 ? '' : auth.slice(colon + 1);
    encoded = Boolean(m); // 只有网址写法里的 %40 这类才是转义
  } else if (four) [, host, port, user, pass] = four;
  else if (at.test(rest)) [, host, port] = at.exec(rest);
  else bad();
  if (!port && !type) bad();
  if (port && !(Number(port) >= 1 && Number(port) <= 65535)) throw Error('代理端口无效（1–65535）');
  const enc = (v) => { let plain = v; if (encoded) try { plain = decodeURIComponent(v); } catch { /* 密码里本来就有 %：按原样 */ } return encodeURIComponent(plain); };
  const url = (t) => `${t}://${user || pass ? `${enc(user)}:${enc(pass)}@` : ''}${host}${port ? ':' + port : ''}`;
  const urls = (type ? [type] : ['socks5', 'http']).map(url);
  if (!urls.every(proxyPortInfo)) bad();
  return { urls };
}
/** 整理粘贴的地址；没写类型的两种都真连一次，哪种通用哪种，都不通就请用户写明 */
// via：装了 AI 专用前置的，认类型也从那里走
async function resolvePastedProxy(text, { dial = connectThroughProxy, timeoutMs = 8000, via = 0 } = {}) {
  const { urls } = pastedProxy(text);
  if (urls.length === 1) return urls[0];
  const wrap = (u) => via && !front.isLocal(new URL(u).hostname) ? front.withFront(u, via) : u;
  const ok = await Promise.all(urls.map((u) => dial(wrap(u), 'ipinfo.io', 443, timeoutMs).then((sock) => { sock?.destroy?.(); return true; }, () => false)));
  const hit = urls.find((_, i) => ok[i]);
  if (!hit) throw Error('没写是哪种代理，按 SOCKS5 和 HTTP 都试了，连不上。请核对地址、账号密码和有没有过期；确定没错就在最前面加上 socks5:// 或 http:// 再存');
  return hit;
}

// ---------------------------------------------------------------- Clash Verge / Mihomo 多端口独立 IP 脚本生成器
// 报错里不带原文：这一行里有代理的账号密码，报错会进界面提示和日志
function parseProxyLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line || line.startsWith('#') || line.startsWith('//')) return null;
  // 形态 1：标准 URL（http://user:pass@ip:port 或 socks5://user:pass@ip:port）
  if (/^(?:https?|socks5h?):\/\//i.test(line)) {
    let u;
    try { u = new URL(line); } catch { throw Error('地址解析不了，请检查写法'); }
    const port = Number(u.port) || defaultPortForProtocol(u.protocol);
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Error('代理端口无效');
    }
    const plain = (v) => { try { return decodeURIComponent(v || ''); } catch { throw Error('账号或密码里的 % 没有转义（要写成 %25）'); } };
    const type = u.protocol.toLowerCase().startsWith('socks') ? 'socks5' : 'http';
    return {
      type,
      server: u.hostname,
      port,
      username: plain(u.username),
      password: plain(u.password),
      ...(u.protocol === 'https:' && { tls: true }),
    };
  }
  // 形态 2：ip:port:user:pass 或 socks5:ip:port:user:pass
  let type = 'http';
  let rest = line;
  const prefix = /^(http|socks5):/i.exec(rest);
  if (prefix) { type = prefix[1].toLowerCase(); rest = rest.slice(prefix[0].length); }
  const parts = rest.split(':');
  if (parts.length === 2 || parts.length >= 4) {
    const server = parts[0].trim();
    const port = Number(parts[1].trim());
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw Error('IP 或端口无效');
    }
    const username = parts.length >= 4 ? parts[2] : '';
    const password = parts.length >= 4 ? parts.slice(3).join(':') : '';
    return { type, server, port, username, password };
  }
  throw Error('不支持的代理格式（请用 http://账密@IP:端口、socks5://账密@IP:端口 或 IP:端口:账号:密码）');
}

function allocateLocalPorts(count, startPort = 7898, taken = []) {
  const start = Number.isInteger(Number(startPort)) ? Number(startPort) : 7898;
  if (start < 1024 || start > 65000) throw Error('起始本地端口应在 1024–65000 之间');
  const ports = [];
  let p = start;
  while (ports.length < count) {
    if (p > 65535) throw Error('可用本地端口不足');
    if (!RESERVED_LOCAL_PORTS.has(p) && !taken.includes(p)) ports.push(p);
    p++;
  }
  return ports;
}

function generateClashScript({ text = '', lines = null, startPort = 7898, relayGroup = 'AI前置中转', whitelist = null } = {}) {
  const rawLines = Array.isArray(lines) ? lines : String(text || '').split(/\r?\n/);
  const parsed = [];
  rawLines.forEach((raw, i) => {
    let item;
    try { item = parseProxyLine(raw); } catch (e) { throw Error(`第 ${i + 1} 行：${e.message}`); }
    if (item) parsed.push(item);
  });
  if (!parsed.length) throw Error('请至少粘贴 1 条静态 ISP 代理（每行一条）');
  if (parsed.length > 32) throw Error('单次最多生成 32 个独立端口');
  const localPorts = allocateLocalPorts(parsed.length, startPort, [Number(whitelist?.localPort), Number(whitelist?.rawPort)]);
  const poolEntries = parsed.map((p, idx) => ({
    name: idx === 0 ? 'Static-ISP' : `Static-ISP-${idx + 1}`,
    type: p.type,
    ...(p.tls && { tls: true }),
    server: p.server,
    port: p.port,
    username: p.username,
    password: p.password,
    localPort: localPorts[idx],
  }));

  let wlCfg = null;
  if (whitelist && typeof whitelist === 'object') {
    const hop1 = whitelist.hop1 || {};
    const hop2 = whitelist.hop2 || {};
    if (!hop1.server || !hop2.server) throw Error('白名单双跳 SSH 配置缺少 hop1 或 hop2 服务器地址');
    const localPort = Number(whitelist.localPort) || 7904;
    const rawPort = Number(whitelist.rawPort) || 17904;
    if (localPort < 1024 || localPort > 65535 || rawPort < 1024 || rawPort > 65535) {
      throw Error('白名单本地监听端口无效');
    }
    wlCfg = {
      localPort,
      rawPort,
      hop1: {
        server: String(hop1.server).trim(),
        port: Number(hop1.port) || 443,
        username: String(hop1.username || 'sgclient').trim(),
        privateKey: String(hop1.privateKey || 'keys/node1.key').trim(),
        hostKey: hop1.hostKey ? (Array.isArray(hop1.hostKey) ? hop1.hostKey : [String(hop1.hostKey)]) : [],
      },
      hop2: {
        server: String(hop2.server).trim(),
        port: Number(hop2.port) || 443,
        username: String(hop2.username || 'sgclient').trim(),
        privateKey: String(hop2.privateKey || 'keys/node2.key').trim(),
        hostKey: hop2.hostKey ? (Array.isArray(hop2.hostKey) ? hop2.hostKey : [String(hop2.hostKey)]) : [],
      },
    };
  }

  const poolJson = JSON.stringify(poolEntries, null, 2);
  const wlJson = JSON.stringify(wlCfg, null, 2);
  const script = `// 由回环「多号独立 IP 向导」自动生成 — Clash Verge Rev / Mihomo 标准化防封全局扩展脚本
// 包含：多号独立静态住宅 ISP + 可选双跳 SSH 白名单自动优选 + 高速冲浪分流 + IPv4-Only + 防中国 DNS 泄露 + 远程桌面直连
// 使用方法：Clash Verge Rev → 订阅 → 右键「全局扩展脚本」→ 覆盖粘贴保存 → 重启核心
function main(config) {
  const RELAY_GROUP = ${JSON.stringify(relayGroup)};
  const RELAY_FALLBACK = "AI前置-自动故障转移";
  const ISP_GROUP = "AI-ISP-EXIT";
  const GITHUB_GROUP = "GITHUB-EXIT";
  const FAST_GROUP = "高速冲浪";
  const FAST_AUTO = "高速冲浪-自动测速";

  const ISP_POOL = ${poolJson};
  const WHITELIST = ${wlJson};

  // 1. 长连接防断流、TLS 指纹一致性与全局 IPv4-Only（抑制 ECONNRESET 与公网 IPv6 泄露）
  config["keep-alive-idle"] = 15;
  config["keep-alive-interval"] = 15;
  config["tcp-concurrent"] = true;
  config["global-client-fingerprint"] = "chrome";
  config.ipv6 = false;

  if (config.tun && typeof config.tun === "object") {
    config.tun.mtu = 1500;
  }

  // 2. 域名嗅探：保留纯 IP 域名规则匹配，同时 override-destination: false 避免把 IPv4-Only 隧道改写回域名触发远端 IPv6
  config.sniffer = Object.assign({}, config.sniffer || {}, {
    enable: true,
    "force-dns-mapping": true,
    "parse-pure-ip": true,
    "override-destination": false,
    sniff: {
      TLS: { ports: [443, 8443], "override-destination": false },
      HTTP: { ports: [80, "8080-8880"], "override-destination": false },
      QUIC: { ports: [443, 8443], "override-destination": false },
    },
  });

  // 2.5 防中国 DNS 泄露：代理流量走海外 DoH（1.1.1.1 / 8.8.8.8），国内直连与机场前置域名走国内 DoH，关闭 AAAA
  const prevDns = (config.dns && typeof config.dns === "object") ? config.dns : {};
  const prevPolicy = (prevDns["nameserver-policy"] && typeof prevDns["nameserver-policy"] === "object")
    ? prevDns["nameserver-policy"]
    : {};
  config.dns = Object.assign({}, prevDns, {
    enable: true,
    ipv6: false,
    "enhanced-mode": "fake-ip",
    "respect-rules": true,
    "default-nameserver": ["223.5.5.5", "119.29.29.29"],
    "proxy-server-nameserver": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    "direct-nameserver": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    nameserver: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
    "nameserver-policy": Object.assign({}, prevPolicy, {
      "geosite:cn,private": ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"],
    }),
  });

  if (!Array.isArray(config.proxies)) config.proxies = [];
  if (!Array.isArray(config["proxy-groups"])) config["proxy-groups"] = [];
  if (!Array.isArray(config.rules)) config.rules = [];

  const wlNodeNames = [
    "US-Whitelist-Hop1-Direct",
    "US-Whitelist-Direct",
    "US-Whitelist-Hop1-Relay",
    "US-Whitelist-Relay",
  ];
  const ispNameSet = new Set([...ISP_POOL.map((p) => p.name), ...wlNodeNames]);
  const rawNames = config.proxies
    .map((p) => p && p.name)
    .filter((n) => n && !ispNameSet.has(n));

  // 3. 过滤出机场前置候选节点（优先美/日/新/台/港低抖动节点）
  const candidates = rawNames.filter((n) => !/剩余|流量|到期|官网|重置|套餐|过期|直连|DIRECT/i.test(n));
  const preferred = candidates.filter((n) => /美国|US|日本|JP|新加坡|SG|台湾|TW|香港|HK/i.test(n));
  const relayNodes = preferred.length ? preferred : (candidates.length ? candidates : ["DIRECT"]);

  // 4. 注册每条静态 ISP 出口（经前置中转链式拨号，国内网络也能稳定连上海外静态 ISP）
  config.proxies = config.proxies.filter((p) => p && !ispNameSet.has(p.name));
  for (const item of ISP_POOL) {
    const node = {
      name: item.name,
      type: item.type,
      server: item.server,
      port: item.port,
      udp: true,
      "dialer-proxy": RELAY_GROUP,
    };
    if (item.tls) node.tls = true;
    if (item.username) node.username = item.username;
    if (item.password) node.password = item.password;
    config.proxies.push(node);
  }

  // 4.5 可选注入双跳 SSH 白名单专线（直连 + 中转双分支同终点，晚高峰端到端自动切中转加速且出口 IP 不变）
  const extraGroups = [];
  const managedGroups = new Set([ISP_GROUP, GITHUB_GROUP, FAST_GROUP, FAST_AUTO, RELAY_GROUP, RELAY_FALLBACK]);
  if (WHITELIST) {
    const buildSsh = (name, hop, dialer) => {
      const n = {
        name,
        type: "ssh",
        server: hop.server,
        port: hop.port,
        username: hop.username,
        "private-key": hop.privateKey,
        "ip-version": "ipv4",
      };
      if (Array.isArray(hop.hostKey) && hop.hostKey.length) {
        n["host-key"] = hop.hostKey;
        n["host-key-algorithms"] = ["ssh-ed25519"];
      }
      if (dialer) n["dialer-proxy"] = dialer;
      return n;
    };
    config.proxies.push(
      buildSsh("US-Whitelist-Hop1-Direct", WHITELIST.hop1, ""),
      buildSsh("US-Whitelist-Direct", WHITELIST.hop2, "US-Whitelist-Hop1-Direct"),
      buildSsh("US-Whitelist-Hop1-Relay", WHITELIST.hop1, "US白名单前置"),
      buildSsh("US-Whitelist-Relay", WHITELIST.hop2, "US-Whitelist-Hop1-Relay")
    );
    ["US-WHITELIST-EXIT", "US白名单-自动优选", "US白名单-最低延迟", "US白名单前置"].forEach((g) => managedGroups.add(g));
    extraGroups.push(
      {
        name: "US-WHITELIST-EXIT",
        type: "select",
        proxies: ["US白名单-自动优选", "US白名单-最低延迟", "US-Whitelist-Direct", "US-Whitelist-Relay"],
      },
      {
        name: "US白名单-自动优选",
        type: "fallback",
        proxies: ["US-Whitelist-Direct", "US-Whitelist-Relay"],
        url: "https://cp.cloudflare.com/generate_204",
        interval: 120,
        timeout: 3500,
        lazy: false,
      },
      {
        name: "US白名单-最低延迟",
        type: "url-test",
        proxies: ["US-Whitelist-Direct", "US-Whitelist-Relay"],
        url: "https://cp.cloudflare.com/generate_204",
        interval: 180,
        timeout: 3500,
        tolerance: 150,
        lazy: false,
      },
      {
        name: "US白名单前置",
        type: "select",
        proxies: [RELAY_FALLBACK, ...relayNodes],
      }
    );
  }

  // 5. 自动故障转移前置组 + 高速冲浪组 + GitHub 专属住宅组 + 默认 AI 出口组
  const githubFallback = ISP_POOL[ISP_POOL.length - 1].name;
  config["proxy-groups"] = config["proxy-groups"].filter((g) => g && !managedGroups.has(g.name));
  config["proxy-groups"].unshift(
    ...extraGroups,
    {
      name: ISP_GROUP,
      type: "select",
      proxies: ISP_POOL.map((p) => p.name),
    },
    {
      name: GITHUB_GROUP,
      type: "select",
      proxies: [githubFallback, ...ISP_POOL.map((p) => p.name).filter((n) => n !== githubFallback)],
    },
    {
      name: FAST_GROUP,
      type: "select",
      proxies: [FAST_AUTO, RELAY_FALLBACK, ...relayNodes],
    },
    {
      name: FAST_AUTO,
      type: "url-test",
      proxies: relayNodes,
      url: "https://cp.cloudflare.com/generate_204",
      interval: 300,
      timeout: 3000,
      tolerance: 50,
      lazy: false,
    },
    {
      name: RELAY_GROUP,
      type: "select",
      proxies: [RELAY_FALLBACK, ...relayNodes],
    },
    {
      name: RELAY_FALLBACK,
      type: "fallback",
      proxies: relayNodes,
      url: "https://cp.cloudflare.com/generate_204",
      interval: 180,
      timeout: 3000,
    }
  );

  // 6. 为每个账号分配独立本机监听端口（1 账号 = 1 本地端口 = 1 独立出口）
  const managedPorts = new Set(ISP_POOL.map((p) => p.localPort));
  if (WHITELIST) managedPorts.add(WHITELIST.rawPort);
  const prevListeners = Array.isArray(config.listeners) ? config.listeners : [];
  config.listeners = [
    ...prevListeners.filter((l) => l && !managedPorts.has(l.port)),
    ...ISP_POOL.map((item) => ({
      name: "ai-slot-" + item.localPort,
      type: "mixed",
      port: item.localPort,
      listen: "127.0.0.1",
      proxy: item.name,
      udp: true,
    })),
    ...(WHITELIST ? [{
      name: "ai-whitelist-raw-" + WHITELIST.rawPort,
      type: "mixed",
      port: WHITELIST.rawPort,
      listen: "127.0.0.1",
      proxy: "US-WHITELIST-EXIT",
    }] : []),
  ];

  // 7. 兜底规则：远程桌面直连 + 封堵 QUIC/UDP 443 + 高速冲浪分流 + GitHub 锁定住宅 + AI/风控域走静态出口 + 封堵 IPv6
  const extraRules = [
    "PROCESS-NAME,GameViewer.exe,DIRECT",
    "PROCESS-NAME,GameViewerService.exe,DIRECT",
    "PROCESS-NAME,ToDesk.exe,DIRECT",
    "PROCESS-NAME,ToDesk_Service.exe,DIRECT",
    "PROCESS-NAME,SunloginClient.exe,DIRECT",
    "PROCESS-NAME,AnyDesk.exe,DIRECT",
    "PROCESS-NAME,rustdesk.exe,DIRECT",
    "AND,((NETWORK,UDP),(DST-PORT,443)),REJECT",
    "DOMAIN-SUFFIX,youtube.com," + FAST_GROUP,
    "DOMAIN-SUFFIX,youtu.be," + FAST_GROUP,
    "DOMAIN-SUFFIX,ytimg.com," + FAST_GROUP,
    "DOMAIN-SUFFIX,googlevideo.com," + FAST_GROUP,
    "DOMAIN-SUFFIX,npmjs.org," + FAST_GROUP,
    "DOMAIN-SUFFIX,pypi.org," + FAST_GROUP,
    "DOMAIN-SUFFIX,pythonhosted.org," + FAST_GROUP,
    "DOMAIN-SUFFIX,docker.io," + FAST_GROUP,
    "DOMAIN-SUFFIX,docker.com," + FAST_GROUP,
    "DOMAIN-SUFFIX,crates.io," + FAST_GROUP,
    "DOMAIN-SUFFIX,cloudflarestorage.com," + FAST_GROUP,
    "DOMAIN-SUFFIX,github.com," + GITHUB_GROUP,
    "DOMAIN-SUFFIX,githubusercontent.com," + GITHUB_GROUP,
    "DOMAIN-SUFFIX,githubassets.com," + GITHUB_GROUP,
    "DOMAIN-SUFFIX,cloudflare-dns.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,one.one.one.one," + ISP_GROUP,
    "DOMAIN-SUFFIX,dns.google," + ISP_GROUP,
    "IP-CIDR,1.1.1.1/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,1.0.0.1/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,8.8.8.8/32," + ISP_GROUP + ",no-resolve",
    "IP-CIDR,8.8.4.4/32," + ISP_GROUP + ",no-resolve",
    "DOMAIN-SUFFIX,anthropic.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,claude.ai," + ISP_GROUP,
    "DOMAIN-SUFFIX,claude.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,claudeusercontent.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,openai.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,chatgpt.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,oaistatic.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,oaiusercontent.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,challenges.cloudflare.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,cloudflare-ech.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,cloudflare.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,fpjs.io," + ISP_GROUP,
    "DOMAIN-SUFFIX,fingerprint.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,segment.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,browser-intake-datadoghq.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,prodregistryv2.org," + ISP_GROUP,
    "DOMAIN-SUFFIX,beyondwickedmapping.org," + ISP_GROUP,
    "DOMAIN-SUFFIX,appleid.apple.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,appleid.cdn-apple.com," + ISP_GROUP,
    "DOMAIN-SUFFIX,ipinfo.io," + ISP_GROUP,
    "DOMAIN-SUFFIX,ipify.org," + ISP_GROUP,
  ];
  const ruleSet = new Set(extraRules);
  const ipv6Block = "IP-CIDR6,::/0,REJECT,no-resolve";
  const filteredRules = config.rules.filter((r) => !ruleSet.has(r) && r !== ipv6Block);
  const matchIdx = filteredRules.findIndex((r) => typeof r === "string" && /^MATCH,/i.test(r.trim()));
  if (matchIdx >= 0) {
    filteredRules.splice(matchIdx, 0, ipv6Block);
  } else {
    filteredRules.push(ipv6Block);
  }
  config.rules = [...extraRules, ...filteredRules];

  return config;
}
`;

  const mappings = poolEntries.map((item, index) => ({
    index,
    name: item.name,
    localPort: item.localPort,
    localUrl: `http://127.0.0.1:${item.localPort}`,
    host: item.server,
    port: item.port,
    type: item.type,
  }));
  if (wlCfg) {
    mappings.push({
      index: mappings.length,
      name: 'US-WHITELIST-EXIT',
      localPort: wlCfg.localPort,
      rawPort: wlCfg.rawPort,
      localUrl: `http://127.0.0.1:${wlCfg.localPort}`,
      host: wlCfg.hop2.server,
      port: wlCfg.hop2.port,
      type: 'ssh-double-hop',
    });
  }

  return { script, mappings };
}

module.exports = {
  DEFAULT_LOGIN_URLS,
  DEVICE_LOGIN_URLS,
  CLAUDE_PRIVACY_ENV,
  DEFAULT_DOH_TEMPLATE,
  RESTRICTED_COUNTRIES,
  proxyPortInfo,
  proxyLabel,
  proxyShortLabel,
  testProxyTcp,
  assertProxyReady,
  assertNoSettingsProxy,
  connectThroughProxy,
  connectViaSocks5,
  proxyJsonResponse,
  probeExitIp,
  loginBlocked,
  detectExitIpConflicts,
  scoreAccountTier,
  inspectSlotTier,
  planTierWhitelistAllocation,
  hardenAccountSettings,
  hardenClaudeAccountSettings,
  proxyKey,
  RETIRED_DIR,
  isolatedBrowserOpen,
  isolatedProfileDir,
  pastedProxy,
  resolvePastedProxy,
  retireSlot,
  ensureIsolatedBrowserProfile,
  findChromeExecutable,
  launchIsolatedBrowser,
  parseProxyLine,
  allocateLocalPorts,
  generateClashScript,
};
