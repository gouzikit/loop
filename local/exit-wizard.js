'use strict';
// 「多号独立 IP」向导里本机这条路（docs/ai-front.md）：装 AI 专用前置 → 粘贴专属代理一次绑好。node-console.js 的 exit-* 动作都在这里。
// 代理账密只从页面收进来，不回给页面；报错只说第几行，不带原文。
const settings = require('./node-config.js');
const proto = require('../remote/node-proto.js');
const slotProxy = require('./slot-proxy.js');
const proxyFront = require('./proxy-front.js');
const clashFront = require('./clash-front.js');

const MAX_LINES = 32;
/** 哪些号正经前置走 */
const users = (cfg) => Object.entries(cfg.executors || {}).flatMap(([id, ex]) => Object.entries(ex?.slotProxies || {})
  .filter(([, url]) => { try { return proxyFront.frontOf(url) > 0; } catch { return true; } }).map(([slot]) => `${id} / ${slot}`));
/** 粘贴的每一行：给页面看的只有 主机:端口 和类型 */
function parse(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    let urls;
    try { ({ urls } = slotProxy.pastedProxy(line)); } catch (e) { throw Error(`第 ${i + 1} 行：${e.message}`); }
    if (!urls.every(settings.validProxyUrl)) throw Error(`第 ${i + 1} 行：代理地址格式无效`);
    const u = new URL(urls[0]);
    if (proxyFront.isLocal(u.hostname)) throw Error(`第 ${i + 1} 行：这是本机端口，不是代理商给的地址。本机端口请在账号菜单里直接绑`);
    out.push({ line: i + 1, raw: line, urls, key: slotProxy.proxyKey(urls[0]), label: slotProxy.proxyLabel(urls[0]).replace(/^\w+:\/\//, ''),
      type: urls.length > 1 ? '' : u.protocol.replace(/h?:$/, ''), secure: urls.length === 1 && u.protocol === 'https:' });
  });
  if (!out.length) throw Error('请至少粘贴一条专属代理，每行一条');
  if (out.length > MAX_LINES) throw Error(`一次最多绑 ${MAX_LINES} 条`);
  const seen = new Map();
  for (const x of out) {
    if (seen.has(x.key)) throw Error(`第 ${x.line} 行和第 ${seen.get(x.key)} 行是同一条代理。一个号要用一条自己的`);
    seen.set(x.key, x.line);
  }
  return out;
}

function wizard({ dir, loop, file: scriptFile = clashFront.scriptFile } = {}) {
  const script = (file) => {
    const auto = !file;
    let full = '';
    try {
      full = auto ? scriptFile() : file;
      if (!full) return { found: false, error: '' };
      return { found: true, ...clashFront.inspect(clashFront.checkPath(full)) };
    } catch (e) { return { found: false, file: auto ? '' : full, error: auto && (e.code === 'ENOENT' || /不是 Clash Verge/.test(e.message)) ? '' : e.message }; }
  };
  // 装过就一直用那个端口；脚本里已经有（比如重装过回环）也沿用
  async function portFor(cfg, s) {
    if (cfg.frontPort) return cfg.frontPort;
    if (s.port && proxyFront.canFront(s.port) && !proxyFront.takenPorts(cfg).has(s.port)) return s.port;
    return proxyFront.pickPort(cfg);
  }
  async function status({ file } = {}) {
    const cfg = settings.read(dir), s = script(file);
    return { port: cfg.frontPort || 0, nextPort: await portFor(cfg, s), users: users(cfg), script: s, group: clashFront.PICK,
      check: cfg.frontPort ? await proxyFront.check(cfg.frontPort) : { up: false, ok: false } };
  }
  const savePort = (port) => settings.update(dir, () => ({ frontPort: port || undefined }), loop);
  /** 只写用户看过的那一份（hash）；manual：不写文件，把要粘的那一段交给用户 */
  async function install({ file, hash, port, manual }) {
    const cfg = settings.read(dir), s = manual ? {} : script(file);
    if (!manual && !s.found) throw Error(s.error || '没找到 Clash Verge 的 Script.js');
    const want = await portFor(cfg, s);
    if (Number(port) !== want && !(manual && !cfg.frontPort && proxyFront.canFront(Number(port)) && !proxyFront.takenPorts(cfg).has(Number(port)))) throw Error('端口刚刚变了，请重新检测再装');
    if (manual) { savePort(Number(port)); return { port: Number(port), text: clashFront.block(Number(port)) }; }
    const r = clashFront.install(s.file, want, String(hash || ''));
    savePort(want);
    return { port: want, file: s.file, ...r };
  }
  async function remove({ file, hash }) {
    const cfg = settings.read(dir), using = users(cfg);
    if (using.length) throw Error(`还有 ${using.length} 个号经前置走（${using.join('、')}）。先给它们换掉或清除专属代理再移除`);
    const s = script(file);
    const r = s.found && s.installed ? clashFront.remove(s.file, String(hash || '')) : { backup: '' };
    savePort(0);
    return { file: s.file || '', ...r };
  }
  /** 一条代理一个号，全部对上才一起写；写完由页面跑核验。slots 和粘贴的行一一对应，空串是先不绑 */
  async function bind({ executor, text, slots }) {
    if (!settings.ids.includes(executor)) throw Error('执行者无效');
    const lines = parse(text), names = Array.isArray(slots) ? slots.map((s) => String(s || '')) : [];
    if (names.length !== lines.length) throw Error('粘贴的内容变过了，请重新识别一次');
    const rows = lines.map((x, i) => ({ ...x, slot: names[i] })).filter((x) => x.slot);
    if (!rows.length) throw Error('还没选要绑到哪个号');
    if (rows.some((x) => !proto.safeSlot(x.slot))) throw Error('账号名无效');
    if (new Set(rows.map((x) => x.slot)).size !== rows.length) throw Error('同一个号选了两次。一条代理只绑一个号');
    const check = (cfg) => {
      if (!cfg.frontPort) throw Error('还没装 AI 专用前置');
      const ex = cfg.executors[executor] || {}, cur = ex.slotProxies || {}, line = slotProxy.proxyKey(ex.whitelistProxy || '');
      for (const x of rows) {
        if (line && slotProxy.proxyKey(cur[x.slot] || '') === line) throw Error(`${x.slot} 正用着白名单专线，没有改它。请给第 ${x.line} 行换个号`);
        const other = Object.keys(cur).find((s) => !rows.some((r) => r.slot === s) && slotProxy.proxyKey(cur[s]) === x.key);
        if (other) throw Error(`第 ${x.line} 行这条代理已经绑给了 ${other}。一个号要用一条自己的`);
      }
    };
    const cfg = settings.read(dir), via = cfg.frontPort;
    check(cfg);
    const state = await proxyFront.check(via);
    if (!state.ok) throw Error(state.up ? state.error : `AI 专用前置还没起来：${state.error}。请先打开 Clash 并重新加载一次`);
    // 没写类型的真连一次认出来，也走前置
    const found = await Promise.all(rows.map((x) => slotProxy.resolvePastedProxy(x.raw, { via }).catch((e) => { throw Error(`第 ${x.line} 行：${e.message}`); })));
    settings.update(dir, (current) => {
      check(current);
      if (current.frontPort !== via) throw Error('前置端口刚刚变过，请重试');
      const ex = current.executors[executor] || { bin: '' }, slotProxies = { ...ex.slotProxies };
      rows.forEach((x, i) => { slotProxies[x.slot] = proxyFront.withFront(found[i], via); });
      return { executors: { ...current.executors, [executor]: { ...ex, slotProxies } } };
    }, loop);
    return { bound: rows.map((x) => x.slot) };
  }
  const plan = ({ text }) => ({ lines: parse(text).map(({ line, label, type, secure }) => ({ line, label, type, secure })) });
  return { status, install, remove, bind, plan };
}
module.exports = { wizard, parse, users };
