'use strict';
// 回环主进程起 CLI、查额度、登录前，统一从这里取「这个号该走哪个出口」。规矩只有一条：说不清就拦下，不退回直连。
// - 纯 VPS 部署没有 local/ 目录：没有出口这回事，全部原样放行。
// - 有 local/ 而 node.json 读坏了：抛错。文件不存在不算读坏（nc.read 返回默认值）。
const fs = require('fs');
const path = require('path');

const HAS_LOCAL = fs.existsSync(path.join(__dirname, '..', 'local', 'node-config.js'));
const blocked = (message) => Object.assign(Error(message), { status: 503, slotExit: true });
const { egressStatus, appendSecurityAudit } = require('./security-egress.js');

/** 这个号的出口：own = 专属代理；addr = 实际用的（专属 > 执行者公共代理）；都没有就是空串 */
function bound(confDir, tool, slot) {
  if (!HAS_LOCAL || !confDir || !tool) return { own: '', addr: '', cfg: null };
  const nc = require('../local/node-config.js');
  let cfg;
  try { cfg = nc.read(confDir); }
  catch {
    // Windows 上每次读都要经 PowerShell 核对权限，偶尔会失败一次：再读一遍，还不行才拦
    try { cfg = nc.read(confDir); }
    catch (e) { throw blocked(`读不到账号的出口设置（${e.message}），已拦截启动以防走错出口`); }
  }
  nc.assertExitConfig(cfg);
  const addr = nc.executorProxy(cfg, tool, slot || 'default');
  if (addr && !nc.validSlotProxy(addr)) throw blocked('出口代理格式无效，已拦截启动');
  return { own: nc.hasSlotProxy(cfg, tool, slot || 'default'), addr, cfg };
}

function enforceRequiredExit(binding, slot) {
  if (binding.cfg?.requireSlotProxy === true && !binding.own) {
    throw blocked(`账号 ${slot || 'default'} 没配专属代理，已拦截启动以防降级直连`);
  }
  if (binding.addr || binding.cfg?.requireSlotProxy === true) {
    const security = egressStatus({ proxy: binding.addr });
    if (security.status === 'BLOCK') throw blocked(security.reason);
  }
  return binding;
}

function requiredBinding(confDir, tool, slot) {
  return enforceRequiredExit(bound(confDir, tool, slot), slot);
}

function attachChild(child, proxyUrl) {
  if (HAS_LOCAL && proxyUrl) return require('../local/exit-bridge.js').attachChild(child, proxyUrl);
}

/** 起进程之前等它：出口端口通、账号设置里没有别的代理会盖过它、socks5 出口的本地转接已经开好 */
async function ready(confDir, tool, slot, { home = '', cwd = '' } = {}) {
  let b;
  const audit = (security) => {
    try { appendSecurityAudit(confDir, { event: 'slot-exit-ready', slot: slot || 'default', tool, proxy: b?.addr, ...security }); }
    catch { /* 诊断写入失败不能放开门禁 */ }
  };
  try { b = requiredBinding(confDir, tool, slot); }
  catch (e) { audit({ status: 'BLOCK', reason: '出口配置无效或未绑定专属代理' }); throw e; }
  if (!b.addr) {
    const explicitDirect = HAS_LOCAL && require('../local/node-config.js').explicitDirect(b.cfg, tool, slot);
    const security = egressStatus({ proxy: '', explicitDirect });
    audit(security);
    return { ...b, security };
  }
  const sp = require('../local/slot-proxy.js');
  try {
    const { capsOf } = require('./executor-caps.js');
    if (capsOf(tool).settingsPrivacyFile) sp.assertNoSettingsProxy(tool, slot, b.addr,
      { cwd, configDir: home && require('./node-proto.js').accountHome(home, tool, slot || 'default') });
    await sp.assertProxyReady(b.addr, { slot: slot || 'default' });
    const url = await require('../local/exit-bridge.js').cliUrl(b.addr);
    const security = egressStatus({ proxy: b.addr });
    audit(security);
    return { ...b, url, security };
  } catch (e) {
    audit({ status: 'BLOCK', reason: '代理不可用或设置冲突' });
    throw blocked(require('./security-egress.js').redactText(e.message));
  }
}

/** 只把 socks5 出口的本地转接开好，不做检查（能力探测用；出不去由 CLI 自己报错） */
async function warm(confDir, tool, slot) {
  try { const { addr } = bound(confDir, tool, slot); if (addr) await require('../local/exit-bridge.js').cliUrl(addr); }
  catch { /* 真要起进程时 childEnv 会拦 */ }
}

/** 把出口写进子进程环境（同步）。没绑出口原样返回；读不到设置抛错 */
function childEnv(env, confDir, tool, slot) {
  const { addr } = enforceRequiredExit(bound(confDir, tool, slot), slot);
  if (!addr) return env;
  const nc = require('../local/node-config.js');
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !nc.proxyName.test(k)));
  return Object.assign(out, nc.proxyEnv(require('../local/exit-bridge.js').cliUrlNow(addr), env));
}

/** 查额度用的临时出口：{ addr, env(基础环境), close } */
async function open(confDir, tool, slot) {
  const b = enforceRequiredExit(bound(confDir, tool, slot), slot);
  if (!b.addr) return { addr: '', env: (source) => source, async close() {} };
  const exit = await require('../local/exit-bridge.js').openExit(b.cfg, tool, slot || 'default');
  return { addr: b.addr, env: exit.env, close: exit.close };
}

/** 登录时配套打开这个号的隔离浏览器（走它的出口）。没绑出口、或这家没有网页登录的，不开；always：没绑出口也开，走本机网络 */
async function openWindow(confDir, tool, slot, { always = false, ...opts } = {}) {
  const { addr } = enforceRequiredExit(bound(confDir, tool, slot), slot);
  if (!addr && !(always && HAS_LOCAL && confDir)) return null;
  const sp = require('../local/slot-proxy.js');
  if (!sp.DEFAULT_LOGIN_URLS[tool]) return null;
  return sp.launchIsolatedBrowser({ dataDir: confDir, tool, slot: slot || 'default', proxyUrl: addr, url: sp.DEVICE_LOGIN_URLS[tool] || '', ...opts });
}
/** 经这个号的出口打不打得开登录网站。通或没绑出口返回空串，不通返回原因 */
async function loginBlocked(confDir, tool, slot) {
  const { addr } = enforceRequiredExit(bound(confDir, tool, slot), slot);
  return addr ? require('../local/slot-proxy.js').loginBlocked(addr, tool) : '';
}
/** 这个号的隔离浏览器还开着没有 */
function windowOpen(confDir, tool, slot) {
  if (!HAS_LOCAL || !confDir) return false;
  const sp = require('../local/slot-proxy.js');
  return sp.isolatedBrowserOpen(sp.isolatedProfileDir(confDir, tool, slot));
}
/** 移除账号时一起收走的本机东西：隔离浏览器资料和出口绑定。{ undo, unbind }；纯 VPS 部署没有这些 */
function retire(confDir, tool, slot, opts) {
  if (!HAS_LOCAL || !confDir) return { undo() {}, unbind() {} };
  return require('../local/slot-proxy.js').retireSlot(confDir, tool, slot, opts);
}
/** 上面挪走的浏览器资料放在哪（过期清理用），没有就是空串 */
const retiredDir = (confDir) => HAS_LOCAL && confDir ? path.join(confDir, 'browser-profiles', require('../local/slot-proxy.js').RETIRED_DIR) : '';

module.exports = { bound, requiredBinding, attachChild, ready, warm, childEnv, open, openWindow, loginBlocked, windowOpen, retire, retiredDir };
