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
module.exports = { openExit, openOrBlock };
