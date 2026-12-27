'use strict';
// 登录、状态检查、查额度不进沙箱，也要走这个号自己的专属出口（一号一住宅 IP）。
// 在 127.0.0.1 随机端口起一个临时 HTTP 代理，把 CLI 的连接转给该号的上游：
// - CLI 只看到 http://127.0.0.1:<端口>，上游账密不进环境变量；socks5h 上游也能用（CLI 自己多半不认）。
// - 目标检查和沙箱同一套（upstreamTarget）：拒 IPv6、内网和发信端口，域名交给上游解析。
// - 上游断了就回 502，不回落直连；要求专属代理的节点上没配的号，openExit 直接抛错。
const { outboundProxy, upstreamTarget } = require('../remote/sandbox.js');
const { capsOf } = require('../remote/executor-caps.js');
const { boxUpstream, proxyName } = require('./node-config.js');

const temporary = new Map();
const LOCAL = 'localhost,127.0.0.1,::1';
const NOWHERE = 'http://127.0.0.1:9'; // 没人听的端口：被拦的号跑本地命令时，万一联网也出不去
function exitEnv(source, url, id) {
  const env = Object.fromEntries(Object.entries(source).filter(([k]) => !proxyName.test(k)));
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[k] = env[k.toLowerCase()] = url;
  env.NO_PROXY = env.no_proxy = LOCAL; // 继承来的例外名单会让一部分域名绕开出口，不带
  return Object.assign(env, capsOf(id).privacyEnv);
}
// 返回 { url, env(基础环境), close }。没配上游、节点也没要求专属代理时 url 为空，环境只补隐私变量，照旧联网。
async function openExit(config, id, slot, dial = require('./slot-proxy.js').connectThroughProxy) {
  const upstream = boxUpstream(config, id, slot);
  if (!upstream) return { url: '', env: source => ({ ...source, ...capsOf(id).privacyEnv }), async close() {} };
  const bridge = outboundProxy(upstreamTarget, t => dial(upstream, t.host, t.port, 15000), bridgeOptions);
  const bound = await bridge.listen({ host: '127.0.0.1', port: 0 });
  const url = bound.authUrl;
  temporary.set(url, bridge);
  bridge.server.once('close', () => temporary.delete(url));
  return { url, env: source => exitEnv(source, url, id), close: () => bridge.close(), attachChild: bridge.attachChild };
}
// 检测用：没配专属出口的号不抛错，标 blocked，由调用方跳过要联网的命令
async function openOrBlock(...args) {
  try { return await openExit(...args); }
  catch { return { blocked: true, url: '', env: source => exitEnv(source, NOWHERE, args[1]), async close() {} }; }
}

// 所有已绑定的上游都经本机认证转接，含无账密的本地 HTTP 代理，以统一执行目标检查。
// 同一条上游只开一个，活到本进程退出：开出去的终端窗口在回环退出后会断网（不会直连）。
const held = new Map(); // 上游 -> { url, job }
const bridgeOptions = Object.freeze({
  requireAuth: true,
  maxConnections: 64,
  connectTimeoutMs: 15000,
  idleTimeoutMs: 60000,
  allowedHosts: String(process.env.VPSC_EGRESS_ALLOWED_HOSTS || '').split(',').map((v) => v.trim()).filter(Boolean),
});
const cliUrl = async (upstream, dial) => upstream ? bridged(upstream, dial) : upstream;
// Chrome 的代理参数只接受无凭据的地址。认证经该隔离窗口独有的管道完成。
async function browserUrl(upstream, dial) {
  if (!upstream) return upstream;
  await bridged(upstream, dial);
  return held.get(upstream).publicUrl;
}

// Windows 的隔离窗口另开一条转接：不要密码，只认回环自己开的那个浏览器（browser-peer.js），所以不用给浏览器接调试通道。
// 上级进程要查一两秒，慢的电脑更久，等待放宽到 30 秒。
const windows = new Map(); // 上游 -> { url, bridge, peers, job }
async function windowUrl(upstream, { dial = require('./slot-proxy.js').connectThroughProxy, lookup } = {}) {
  let w = windows.get(upstream);
  if (!w) {
    const peers = require('./browser-peer.js').browserPeers(lookup);
    const bridge = outboundProxy(upstreamTarget, t => dial(upstream, t.host, t.port, 15000),
      { ...bridgeOptions, requireAuth: false, authorize: peers.allow, connectTimeoutMs: 30000 });
    w = { url: '', bridge, peers };
    const invalidate = () => { if (windows.get(upstream) === w) windows.delete(upstream); };
    bridge.server.once('error', invalidate);
    bridge.server.once('close', invalidate);
    w.job = bridge.listen({ host: '127.0.0.1', port: 0 }).then((bound) => { bridge.server.unref(); w.url = bound.url; });
    windows.set(upstream, w);
    w.job.catch(invalidate);
  }
  await w.job;
  return w.url;
}
// 登记刚开的浏览器：放行它的连接；转接意外断了就关掉它
function attachWindow(child, upstream) {
  const w = windows.get(upstream);
  if (!w) { child?.kill?.('SIGKILL'); throw Error('隔离窗口的转接已断开，请再点一次登录'); }
  w.peers.add(child);
  w.bridge.attachChild(child);
}

function attachBrowser(child, upstream, targetUrl, { timezone = '' } = {}) {
  const entry = held.get(upstream);
  const input = child?.stdio?.[3], output = child?.stdio?.[4];
  const stop = () => {
    if (child && child.exitCode == null && child.signalCode == null) child.kill?.('SIGKILL');
  };
  if (!entry || !input || !output) { stop(); throw Error('无法建立隔离窗口认证管道'); }
  entry.bridge.attachChild(child);
  const origin = String(entry.publicUrl || '').replace(/\/$/, '').toLowerCase(), token = entry.bridge.authToken;
  const authTypes = new Set(['page', 'iframe', 'service_worker', 'worker']);
  const cleanTz = typeof timezone === 'string' && /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(timezone.trim()) ? timezone.trim() : '';
  let id = 0, buf = '', first = true;
  const send = (method, params, sessionId) => {
    if (input.destroyed || input.writableEnded || !input.writable) return false;
    try {
      input.write(JSON.stringify({ id: ++id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
      return true;
    } catch { return false; }
  };
  const onMessage = (msg) => {
    if (!msg || typeof msg !== 'object' || !msg.method) return;
    const { method, params = {}, sessionId } = msg;
    if (method === 'Target.attachedToTarget') {
      const session = params.sessionId;
      const type = params.targetInfo?.type;
      if (session && authTypes.has(type)) {
        send('Fetch.enable', { handleAuthRequests: true }, session);
        if (cleanTz) send('Emulation.setTimezoneOverride', { timezoneId: cleanTz }, session);
        if (type === 'page' || type === 'iframe') {
          send('Target.setAutoAttach', {
            autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
            filter: [{ type: 'iframe' }, { type: 'worker' }, { type: 'service_worker' }],
          }, session);
        }
        if (first && type === 'page') {
          first = false;
          send('Page.navigate', { url: targetUrl }, session);
        }
      }
      if (session) send('Runtime.runIfWaitingForDebugger', {}, session);
    } else if (method === 'Fetch.requestPaused') {
      if (params.requestId) send('Fetch.continueRequest', { requestId: params.requestId }, sessionId);
    } else if (method === 'Fetch.authRequired') {
      const a = params.authChallenge;
      if (!params.requestId || !a || typeof a !== 'object') return;
      const challengeOrigin = String(a.origin || '').replace(/\/$/, '').toLowerCase();
      const local = a.source === 'Proxy' && challengeOrigin === origin &&
        String(a.scheme || '').toLowerCase() === 'basic' && a.realm === 'vps-console-loopback';
      const authChallengeResponse = local ? { response: 'ProvideCredentials', username: 'bridge', password: token }
        : { response: a.source === 'Proxy' ? 'CancelAuth' : 'Default' };
      send('Fetch.continueWithAuth', { requestId: params.requestId, authChallengeResponse }, sessionId);
    }
  };
  for (const stream of [input, output]) {
    stream.on('error', stop);
    stream.once('close', stop);
    stream.unref?.();
  }
  output.setEncoding('utf8');
  output.on('data', chunk => {
    buf += chunk;
    if (buf.length > 8 * 1024 * 1024) return stop();
    let end;
    while ((end = buf.indexOf('\0')) >= 0) {
      const message = buf.slice(0, end);
      buf = buf.slice(end + 1);
      let parsed;
      try { parsed = JSON.parse(message); } catch { return stop(); }
      try { onMessage(parsed); } catch { /* 单个已销毁目标事件不误杀整个隔离浏览器 */ }
    }
  });
  send('Target.setAutoAttach', {
    autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
    filter: [{ type: 'page' }, { type: 'iframe' }, { type: 'service_worker' }, { type: 'worker' }],
  });
}

async function bridged(upstream, dial = require('./slot-proxy.js').connectThroughProxy) {
  let h = held.get(upstream);
  if (!h) {
    const bridge = outboundProxy(upstreamTarget, t => dial(upstream, t.host, t.port, 15000), bridgeOptions);
    h = { url: '', publicUrl: '', bridge };
    const invalidate = () => { if (held.get(upstream) === h) held.delete(upstream); };
    bridge.server.once('error', invalidate);
    bridge.server.once('close', invalidate);
    h.job = bridge.listen({ host: '127.0.0.1', port: 0 }).then((bound) => {
      bridge.server.unref();
      h.url = bound.authUrl || bound.url;
      h.publicUrl = bound.url;
    });
    held.set(upstream, h);
    h.job.catch(invalidate);
  }
  await h.job;
  return h.url;
}
// 同步取：转接还没开好就给一个没人听的地址，宁可连不上也不直连；同时开着，下次就有
function cliUrlNow(upstream) {
  if (!upstream) return upstream;
  const url = held.get(upstream)?.url;
  if (!url) cliUrl(upstream).catch(() => { /* 开不了：仍旧给没人听的地址 */ });
  return url || NOWHERE;
}
// 给登录这类开出去就不管的终端窗口用：走这个号的出口，转接跟着本进程走。没配代理就原样返回；要求专属代理而没配的抛错
async function windowEnv(config, id, slot, source, dial) {
  const upstream = boxUpstream(config, id, slot);
  return upstream ? exitEnv(source, await cliUrl(upstream, dial), id) : source;
}

function attachChild(child, proxyUrl) {
  if (!child) return () => {};
  const value = String(proxyUrl || '');
  if (!value) return () => {};
  if (temporary.has(value)) return temporary.get(value).attachChild(child);
  for (const [upstream, entry] of held) {
    if (value === upstream || value === entry.url || value === entry.publicUrl) return entry.bridge.attachChild(child);
  }
  // 取到转接地址后、登记子进程前，监听器可能已异常退出。
  if (/^http:\/\/bridge:[0-9a-f]{64}@127\.0\.0\.1:\d+$/.test(value)) child.kill?.('SIGKILL');
  return () => {};
}
module.exports = { openExit, openOrBlock, windowEnv, cliUrl, cliUrlNow, browserUrl, attachBrowser, windowUrl, attachWindow, attachChild };
