'use strict';
// 登录、状态检查、查额度不进沙箱，也要走这个号自己的专属出口（一号一住宅 IP）。
// 在 127.0.0.1 随机端口起一个临时 HTTP 代理，把 CLI 的连接转给该号的上游：
// - CLI 只看到 http://127.0.0.1:<端口>，上游账密不进环境变量；socks5h 上游也能用（CLI 自己多半不认）。
// - 目标检查和沙箱同一套（upstreamTarget）：拒 IPv6、内网和发信端口，域名交给上游解析。
// - 上游断了就回 502，不回落直连；要求专属代理的节点上没配的号，openExit 直接抛错。
const { outboundProxy, upstreamTarget } = require('../remote/sandbox.js');
const { capsOf } = require('../remote/executor-caps.js');
const { boxUpstream, proxyName } = require('./node-config.js');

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
  const bridge = outboundProxy(upstreamTarget, t => dial(upstream, t.host, t.port, 15000));
  await bridge.listen({ host: '127.0.0.1', port: 0 });
  const url = 'http://127.0.0.1:' + bridge.server.address().port;
  return { url, env: source => exitEnv(source, url, id), close: () => bridge.close() };
}
// 检测用：没配专属出口的号不抛错，标 blocked，由调用方跳过要联网的命令
async function openOrBlock(...args) {
  try { return await openExit(...args); }
  catch { return { blocked: true, url: '', env: source => exitEnv(source, NOWHERE, args[1]), async close() {} }; }
}

// 起 CLI 会话、派单、登录窗口用的常驻转接。Claude 不认 socks5 / socks5h（报 UnsupportedProxyProtocol），
// 带账密的 http / https 上游也不把密码放进子进程环境变量，统一先经本机 HTTP 转接；无账密的 http / https 原样给。
// 同一条上游只开一个，活到本进程退出：开出去的终端窗口在回环退出后会断网（不会直连）。
const held = new Map(); // 上游 -> { url, job }
const isSocks = upstream => /^socks5h?:/i.test(String(upstream));
const hasAuth = upstream => { try { const u = new URL(upstream); return Boolean(u.username || u.password); } catch { return false; } };
const needsCliBridge = upstream => isSocks(upstream) || hasAuth(upstream);
const cliUrl = async (upstream, dial) => needsCliBridge(upstream) ? bridged(upstream, dial) : upstream;
// 隔离浏览器用：Chrome 的代理参数不能带账号密码，带账密的也先进本机转接；不带的原样给
const browserUrl = async (upstream, dial) => hasAuth(upstream) ? bridged(upstream, dial) : upstream;
async function bridged(upstream, dial = require('./slot-proxy.js').connectThroughProxy) {
  let h = held.get(upstream);
  if (!h) {
    const bridge = outboundProxy(upstreamTarget, t => dial(upstream, t.host, t.port, 15000));
    h = { url: '' };
    h.job = bridge.listen({ host: '127.0.0.1', port: 0 }).then(() => {
      bridge.server.unref();
      h.url = 'http://127.0.0.1:' + bridge.server.address().port;
    });
    held.set(upstream, h);
    h.job.catch(() => held.delete(upstream));
  }
  await h.job;
  return h.url;
}
// 同步取：转接还没开好就给一个没人听的地址，宁可连不上也不直连；同时开着，下次就有
function cliUrlNow(upstream) {
  if (!needsCliBridge(upstream)) return upstream;
  const url = held.get(upstream)?.url;
  if (!url) cliUrl(upstream).catch(() => { /* 开不了：仍旧给没人听的地址 */ });
  return url || NOWHERE;
}
// 给登录这类开出去就不管的终端窗口用：走这个号的出口，转接跟着本进程走。没配代理就原样返回；要求专属代理而没配的抛错
async function windowEnv(config, id, slot, source, dial) {
  const upstream = boxUpstream(config, id, slot);
  return upstream ? exitEnv(source, await cliUrl(upstream, dial), id) : source;
}
module.exports = { openExit, openOrBlock, windowEnv, cliUrl, cliUrlNow, browserUrl };
