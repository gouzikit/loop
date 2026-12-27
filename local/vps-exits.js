'use strict';
// 回环「账号出口」：给执行机上每个号配专属上游代理（一号一住宅 IP）。W1-3，docs/executor-migration-plan.md。
// - 账密不经页面：从本机 Clash Script.js 导入时，页面只拿到 协议://主机:端口 和建议的分配；真账密每次在本进程里重读。
//   手填的代理地址是人自己输进来的，照收。
// - 跳过本机白名单专线：本地端口 7904 和 claude 槽位 3 不导出（Max 主力号走本机双跳专线，留在本机独占）。
// - 先探后存：本次改动和没动的老槽位合在一起，在执行机上逐条探出口 IP，全部通、上游和出口都互不相同，10 分钟内才许保存；默认 requireSlotProxy，
//   没配的号直接拦截启动。确实要用机房直连得显式勾选并确认。
// - 探测和写入都在执行机上以 worker 身份跑（remote/platform/vps-remote.js），账密只走 SSH 标准输入。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { EXITS_READ, EXITS_PROBE, EXITS_SAVE, LOGIN_CHECK } = require('../remote/platform/vps-remote.js');
const nodeConfig = require('./node-config.js');
const webLogin = require('../remote/web-login.js');

const SLOT_RE = /^[A-Za-z0-9][\w-]{0,31}$/;
const SKIP_PORTS = new Set([7904]);
const SKIP_SLOTS = { claude: new Set(['3']) };
const VERIFIED_MS = 10 * 60000;
const DIRECT_ACK = '我知道这样会用机房 IP 登录账号';

function defaultClashFile(env = process.env) {
  const base = env.APPDATA || (env.HOME && path.join(env.HOME, '.config'));
  return base ? path.join(base, 'io.github.clash-verge-rev.clash-verge-rev', 'profiles', 'Script.js') : '';
}
// Script.js 里的 ISP_POOL 字面量：只取这一段，在空上下文里求值（不跑脚本其余部分）
function readPool(file) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { throw Error('找不到 Clash 的 Script.js：' + file); }
  const m = /const ISP_POOL\s*=\s*(\[[\s\S]*?\n\]);/.exec(src);
  if (!m) throw Error('Script.js 里没有 ISP_POOL');
  let pool;
  try { pool = vm.runInNewContext('(' + m[1] + ')', Object.create(null), { timeout: 1000 }); } catch { throw Error('ISP_POOL 读不出来'); }
  if (!Array.isArray(pool)) throw Error('ISP_POOL 格式不对');
  const out = new Map();
  for (const p of pool) {
    const port = Number(p?.localPort);
    if (!Number.isInteger(port) || SKIP_PORTS.has(port)) continue;
    const scheme = p.type === 'socks5' ? 'socks5h' : p.type === 'http' ? 'http' : '';
    if (!scheme || !p.server || !p.port || !p.username || !p.password) continue;
    const url = `${scheme}://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@${p.server}:${p.port}`;
    if (!nodeConfig.validProxyUrl(url)) continue;
    out.set(port, { port, name: String(p.name || ''), url, label: nodeConfig.proxySummary(url) });
  }
  return out;
}
// 本机节点的号 → 本地 Clash 端口（127.0.0.1:79xx），用来给执行机建议同样的分配
function localPorts(localConfig) {
  const out = {};
  for (const [id, ex] of Object.entries(localConfig?.executors || {})) {
    for (const [slot, url] of Object.entries(ex?.slotProxies || {})) {
      if (SKIP_SLOTS[id]?.has(slot)) continue;
      try {
        const u = new URL(url);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) continue;
        (out[id] ||= {})[slot] = Number(u.port);
      } catch { /* 不是地址 */ }
    }
  }
  return out;
}
// 远端失败时给人看的一行：优先 node 报的 Error: 那行（堆栈最后一行只是版本号）
function why(r) {
  const lines = (r.err || r.out || '').trim().split(/\r?\n/);
  const line = lines.find((l) => /^\w*Error: /.test(l)) || lines.filter((l) => !/^\s+at |^Node\.js v/.test(l)).pop() || '退出码 ' + r.code;
  return line.replace(/^\w*Error: /, '').slice(0, 300);
}
const upstreamKey = (url) => { try { const u = new URL(url); return `${u.hostname}:${u.port}:${decodeURIComponent(u.username)}`; } catch { return url; } };

function exits({ runOn, openLogin, openWindow = async () => null, windowOpen = () => true, openWebLogin = null, relay = require('./login-relay.js').relay, log = () => {}, localConfig = () => ({}), clashFile = defaultClashFile(), now = Date.now } = {}) {
  const logins = new Map(); // 执行机/程序/账号 → 网页登录的进度 { running, stage, ok, error, terminal, browser }
  const verified = new Map(); // 名字 → { hash, stamp, at }

  async function get(name) {
    const r = await runOn(name, EXITS_READ, { timeout: 30000 });
    const m = /VPSC_EXITS(\{.*\})/.exec(r.out);
    if (!m) throw Error('读不到执行机的账号出口：' + why(r));
    return JSON.parse(m[1]);
  }
  // 从 Clash 导入：给页面的只有遮蔽过的标签和建议分配
  function importClash() {
    const pool = readPool(clashFile);
    const ports = localPorts(localConfig());
    const suggest = {};
    for (const [id, slots] of Object.entries(ports)) {
      for (const [slot, port] of Object.entries(slots)) if (pool.has(port)) (suggest[id] ||= {})[slot] = { pool: port };
    }
    return { file: clashFile, pool: [...pool.values()].map(({ port, name, label }) => ({ port, name, label })), suggest,
      skipped: '本机白名单专线（7904 / claude 槽位 3）不导出' };
  }
  // 页面给的分配 → 真代理地址。{ pool: 端口 } 从 Script.js 现取；{ url } 是人手填的；null 表示删掉这个号的出口
  function resolve(assign) {
    if (!assign || typeof assign !== 'object') throw Error('分配格式不对');
    let pool = null;
    const out = {};
    for (const [id, slots] of Object.entries(assign)) {
      if (!nodeConfig.ids.includes(id)) throw Error('执行者无效：' + id);
      if (!slots || typeof slots !== 'object') throw Error('分配格式不对');
      for (const [slot, v] of Object.entries(slots)) {
        if (!SLOT_RE.test(slot)) throw Error('账号名无效：' + slot);
        let url = null;
        if (v && Number.isInteger(v.pool)) {
          pool ||= readPool(clashFile);
          url = pool.get(v.pool)?.url;
          if (!url) throw Error('Clash 里没有本地端口 ' + v.pool + ' 的上游');
        } else if (v && typeof v.url === 'string') {
          if (!nodeConfig.validProxyUrl(v.url.trim())) throw Error(id + ' / ' + slot + ' 的代理地址不对（http:// 或 socks5h://）');
          url = v.url.trim();
        } else if (v !== null) throw Error('分配格式不对');
        (out[id] ||= {})[slot] = url;
      }
    }
    // 一号一住宅 IP：同一条上游不许给两个号。这里只看得到本次改动；和没动的老槽位比在执行机上做（EXITS_PROBE / EXITS_SAVE）
    const seen = new Map();
    for (const [id, slots] of Object.entries(out)) for (const [slot, url] of Object.entries(slots)) {
      if (!url) continue;
      const k = upstreamKey(url), who = id + ' / ' + slot;
      if (seen.has(k)) throw Error(`${seen.get(k)} 和 ${who} 用了同一条上游，一个号要独占一个住宅 IP`);
      seen.set(k, who);
    }
    return out;
  }
  const hashOf = (name, resolved) => crypto.createHash('sha256').update(JSON.stringify([name, Object.entries(resolved).sort()
    .map(([id, s]) => [id, Object.entries(s).sort()])])).digest('hex');

  // 在执行机上逐条探出口；页面拿到的是 IP / 地区 / 运营商，没有账密
  async function test(name, assign) {
    const resolved = resolve(assign);
    verified.delete(name);
    if (!Object.values(resolved).some((s) => Object.values(s).some(Boolean))) throw Error('没有要探的出口');
    const r = await runOn(name, EXITS_PROBE, { input: JSON.stringify(resolved), timeout: 120000 });
    const m = /VPSC_PROBE(\{.*\})/.exec(r.out);
    if (!m) throw Error('执行机上探测没跑起来：' + why(r));
    const { stamp, results } = JSON.parse(m[1]);
    for (const x of results) if (!x.ok && x.kept) x.error = '已有的出口探不通，没法确认和别的号不撞；请换掉或删掉它再测（' + x.error + '）';
    const byIp = new Map();
    for (const x of results) if (x.ok) byIp.set(x.ip, [...(byIp.get(x.ip) || []), x.key]);
    for (const x of results) if (x.ok && byIp.get(x.ip).length > 1) { x.ok = false; x.error = '出口 IP 和 ' + byIp.get(x.ip).filter((k) => k !== x.key).join('、') + ' 相同'; }
    for (const x of results) if (x.ok && x.isIPv6) { x.ok = false; x.error = '出口是 IPv6，账号要固定在一个 IPv4 住宅出口上'; }
    const passed = results.every((x) => x.ok);
    if (passed) verified.set(name, { hash: hashOf(name, resolved), stamp, at: now() });
    return { passed, results };
  }
  async function save(name, assign, { allowDirect = false, ack = '' } = {}) {
    if (allowDirect && ack !== DIRECT_ACK) throw Error('要用机房直连，请先勾选并确认风险');
    const resolved = resolve(assign);
    const hasAny = Object.values(resolved).some((s) => Object.values(s).some(Boolean));
    const v = hasAny && verified.get(name);
    if (hasAny) {
      if (!v || v.hash !== hashOf(name, resolved) || now() - v.at > VERIFIED_MS) throw Error('这套出口还没在执行机上测通（或测过后改了 / 超过 10 分钟），请先点「测试出口」');
    }
    const r = await runOn(name, EXITS_SAVE, { input: JSON.stringify({ executors: resolved, requireSlotProxy: !allowDirect, ...(v && { expect: v.stamp }) }), timeout: 60000 });
    if (!/VPSC_SAVE_OK/.test(r.out)) throw Error('写入执行机失败：' + why(r));
    verified.delete(name);
    return get(name);
  }
  // 登录一个号：先在执行机上确认它自己的出口是通的，才开隔离窗口和登录终端。允许过机房直连的机器也一样，这里从不直连。
  // 隔离窗口没开成不拦登录，原因交给页面说清楚
  // terminal：自动登录没成时，人可以改用终端
  async function login(name, executor, slot, { terminal = false } = {}) {
    if (!nodeConfig.ids.includes(executor)) throw Error('执行者无效');
    if (typeof slot !== 'string' || !SLOT_RE.test(slot)) throw Error('账号名无效');
    // 核对出口要好几秒：先占位再核对，连点两次时第二次马上被拦。没走到网页登录的（没通过、改终端）用完就放开
    const key = [name, executor, slot].join('/');
    if (logins.get(key)?.running) throw Error('这个号正在登录，先在隔离窗口里登完，或关掉那个窗口');
    const state = { running: true };
    logins.set(key, state);
    let web = false;
    try {
      const r = await runOn(name, LOGIN_CHECK, { input: JSON.stringify({ executor, slot }), timeout: 45000 });
      const m = /VPSC_LOGIN(\{.*\})/.exec(r.out);
      if (!m) throw Error('没有开始登录，执行机上查不了出口：' + why(r));
      const exit = JSON.parse(m[1]);
      if (exit.error) throw Error('没有开始登录：' + exit.error);
      web = Boolean(!terminal && openWebLogin && webLogin.supports(executor));
      if (!web) return { ok: true, exit, ...await byTerminal(name, executor, slot, exit) };
      byWeb(state, name, executor, slot, exit).catch((e) => { state.error = e.message; }).finally(() => { state.running = false; });
      return { ok: true, exit, web: true };
    } finally { if (!web) logins.delete(key); }
  }
  async function byTerminal(name, executor, slot, exit) {
    let browser = null;
    try { browser = await openWindow(name, executor, slot, exit.ip); } catch (e) { browser = { ok: false, error: e.message }; }
    await openLogin(name, executor, slot);
    return browser && { browser };
  }
  // 网页登录在后台走，页面用 loginStatus 看进度。没走到网页就不行的（官方程序太旧、没装 Chrome 和 Edge）改用终端
  async function byWeb(state, name, executor, slot, exit) {
    try {
      await relay({ tool: executor, start: () => openWebLogin(name, executor, slot), windowOpen: () => windowOpen(name, executor, slot),
        onStage: (stage) => { state.stage = stage; },
        openWindow: async (url, signal) => {
          try { await openWindow(name, executor, slot, exit.ip, url, ...(signal ? [signal] : [])); }
          catch (e) { if (e.code === 'NO_BROWSER') e.unsupported = true; throw e; }
        } });
      state.ok = true;
    } catch (e) {
      if (!e.unsupported) throw e;
      log('执行机网页登录用不了，改用终端', name, executor, e.message);
      Object.assign(state, { terminal: true, ...await byTerminal(name, executor, slot, exit) });
    }
  }
  const loginStatus = (name, executor, slot) => logins.get([name, executor, slot].join('/')) || { running: false };
  return { get, importClash, test, save, login, loginStatus, DIRECT_ACK };
}

module.exports = { exits, readPool, localPorts, defaultClashFile, DIRECT_ACK };
