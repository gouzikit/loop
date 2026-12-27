'use strict';
// 在 Clash Verge Rev 的全局扩展脚本（profiles/Script.js）里装一个「AI 专用前置」（docs/ai-front.md）：
//   一组只给 AI 用的节点 + 一个本机端口。回环经它连到专属代理，和日常上网的线路分开。
// - 只在文件末尾追加一段带标记的内容，前面的一个字节都不改；移除就是删掉这一段，文件回到原样。
//   这一段只加自己的线路组和端口，不碰别的线路组、规则、DNS、TUN。里面没有任何代理的账号密码。
// - 写之前：用户看过的必须还是磁盘上这一份；新内容先在空环境里试跑，除了多出这一段，结果必须和原来一样；先备份，备份不成就不写。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PICK = '回环AI前置', AUTO = '回环AI前置-自动', LISTENER = 'loop-ai-front';
const BEGIN = '// >>> 回环 AI 专用前置（自动生成，请在回环里更新或移除，两行标记之间别手改）';
const END = '// <<< 回环 AI 专用前置';
const MAX = 4 * 1024 * 1024;
const EMPTY = 'function main(config, profileName) {\n  return config;\n}\n'; // Clash Verge 的默认内容
const hashOf = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** Clash Verge Rev 的脚本在哪；这个系统上没有约定位置就是空串 */
function scriptFile({ env = process.env, platform = process.platform, home = require('os').homedir() } = {}) {
  const base = platform === 'win32' ? env.APPDATA : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return base ? path.join(base, 'io.github.clash-verge-rev.clash-verge-rev', 'profiles', 'Script.js') : '';
}
/** 用户手选的也只认 Clash Verge 自己的那一个：名字对，上一级目录里有它的配置 */
function checkPath(file) {
  const full = path.resolve(String(file || ''));
  if (!path.isAbsolute(String(file || '')) || path.basename(full).toLowerCase() !== 'script.js' || path.basename(path.dirname(full)).toLowerCase() !== 'profiles' ||
      !['profiles.yaml', 'verge.yaml'].some((n) => fs.existsSync(path.join(full, '..', '..', n)))) {
    throw Error('这不是 Clash Verge 的全局扩展脚本。要选它数据目录里的 profiles\\Script.js');
  }
  return full;
}

/** 追加的这一段。跟着用户原来的 main 跑完再加，用不到就原样放行 */
function block(port) {
  return `${BEGIN}
{
  const before = main;
  main = function (config, name) {
    const out = before(config, name);
    if (!out || typeof out !== "object") return out;
    const PORT = ${port}, PICK = ${JSON.stringify(PICK)}, AUTO = ${JSON.stringify(AUTO)};
    // 只挑机场节点：专属代理、专线、直连这些都不能当前置；香港和大陆节点到 AI 网站多半不通，有别的就不用
    const skipType = /^(?:http|socks5|ssh|direct|reject|reject-drop|dns|pass|compatible)$/i;
    const skipName = /剩余|流量|到期|官网|重置|套餐|过期|直连|DIRECT|Expire|Traffic/i;
    const far = /香港|🇭🇰|Hong ?Kong|(?:^|[^A-Za-z])HKG?(?:[^A-Za-z]|$)|中国|回国|🇨🇳/i;
    const order = [/美国|🇺🇸|United States|(?:^|[^A-Za-z])USA?(?:[^A-Za-z]|$)/i, /日本|🇯🇵|Japan|(?:^|[^A-Za-z])JP(?:[^A-Za-z]|$)/i, /新加坡|🇸🇬|Singapore|(?:^|[^A-Za-z])SG(?:[^A-Za-z]|$)/i, /台湾|Taiwan|(?:^|[^A-Za-z])TW(?:[^A-Za-z]|$)/i];
    const rank = (n) => { const i = order.findIndex((r) => r.test(n)); return i < 0 ? order.length : i; };
    const all = (Array.isArray(out.proxies) ? out.proxies : []).filter((p) => p && p.name && !p["dialer-proxy"] && !skipType.test(p.type) && !skipName.test(p.name)).map((p) => p.name);
    const good = all.filter((n) => !far.test(n));
    const nodes = (good.length ? good : all).map((n, i) => [rank(n), i, n]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
    const use = Object.keys(out["proxy-providers"] || {});
    if (!nodes.length && !use.length) return out;
    const from = use.length ? { use, "exclude-type": "Http|Socks5|Ssh|Direct|Reject", "exclude-filter": "(?i)剩余|流量|到期|官网|重置|套餐|过期|直连|DIRECT|香港|Hong ?Kong|中国|回国" } : {};
    out["proxy-groups"] = (Array.isArray(out["proxy-groups"]) ? out["proxy-groups"] : []).filter((g) => g && g.name !== PICK && g.name !== AUTO).concat([
      Object.assign({ name: PICK, type: "select", proxies: [AUTO].concat(nodes) }, from),
      Object.assign({ name: AUTO, type: "fallback", url: "https://cp.cloudflare.com/generate_204", interval: 300, timeout: 5000, lazy: true }, nodes.length ? { proxies: nodes.slice(0, 12) } : {}, from),
    ]);
    out.listeners = (Array.isArray(out.listeners) ? out.listeners : []).filter((l) => l && l.name !== ${JSON.stringify(LISTENER)} && Number(l.port) !== PORT).concat([
      { name: ${JSON.stringify(LISTENER)}, type: "mixed", listen: "127.0.0.1", port: PORT, udp: false, users: [], proxy: PICK },
    ]);
    return out;
  };
}
${END}
`;
}

/** 找到已经装的那一段；标记残缺或不止一段就抛错，不猜 */
function locate(text) {
  const count = (s) => text.split(s).length - 1;
  if (!count(BEGIN) && !count(END)) return null;
  const a = text.indexOf(BEGIN), e = text.indexOf(END);
  if (count(BEGIN) !== 1 || count(END) !== 1 || e < a) throw Error('脚本里回环的那一段被改乱了。请在 Clash Verge 里把它删干净再装');
  let end = e + END.length;
  if (text.startsWith('\r\n', end)) end += 2; else if (text[end] === '\n') end++;
  // 追加时前面补过一个换行，一起去掉才能回到原样
  let start = a;
  if (text[start - 1] === '\n') start -= text[start - 2] === '\r' ? 2 : 1;
  return { start, end, body: text.slice(a, e).replace(/\r\n/g, '\n'), port: Number(/const PORT = (\d+),/.exec(text.slice(a, e))?.[1]) || 0 };
}
const strip = (text) => { const at = locate(text); return at ? text.slice(0, at.start) + text.slice(at.end) : text; };
function compose(text, port) {
  const base = strip(text), eol = base.includes('\r\n') ? '\r\n' : '\n';
  return (base.replace(/^\uFEFF/, '').trim() ? base : base + EMPTY) + (eol + block(port)).replace(/\r?\n/g, eol);
}

// Clash Verge 就是这样跑它的（整段放在 try 里，再调 main）。空环境里没有任何本机对象，只收回一个字符串
function run(text, config) {
  const code = `try{\n${text.replace(/^\uFEFF/, '')}\n;JSON.stringify({ ok: main(${JSON.stringify(config)}, "check") })\n}catch(e){ JSON.stringify({ error: String(e && e.message || e) }) }`;
  try {
    return JSON.parse(vm.runInNewContext('const console={log(){},info(){},warn(){},error(){},debug(){}};\n' + code, Object.create(null), { timeout: 2000 }));
  } catch (e) { return { error: e instanceof SyntaxError ? '语法错误' : String(e.message) }; }
}
const SAMPLE = {
  'mixed-port': 7897, mode: 'rule', dns: { enable: true }, tun: { enable: false }, listeners: [],
  proxies: ['香港 01', '美国 01', '日本 01'].map((name) => ({ name, type: 'trojan', server: 'example.com', port: 443, password: 'x' })),
  'proxy-groups': [{ name: '节点选择', type: 'select', proxies: ['香港 01', '美国 01', '日本 01'] }], rules: ['MATCH,节点选择'],
};
/** 新内容试跑：必须多出我们的端口，其余和原来跑出来的一模一样 */
function verify(before, after, port) {
  const a = run(before.replace(/^\uFEFF/, '').trim() ? before : EMPTY, SAMPLE), b = run(after, SAMPLE);
  if (a.error) throw Error('你原来的脚本试跑就出错了，没有改它。请先在 Clash Verge 里修好，或改用手动复制');
  if (b.error || !b.ok) throw Error(/constant/i.test(b.error || '') ? '你的脚本用 const 定义了 main，没法自动追加，没有改它。把它改成 function main(config) 再试' : '加上前置以后脚本跑不通，没有改它');
  const mine = (b.ok.listeners || []).filter((l) => l.name === LISTENER && l.port === port && l.listen === '127.0.0.1' && l.proxy === PICK);
  const rest = { ...b.ok, listeners: (b.ok.listeners || []).filter((l) => l.name !== LISTENER), 'proxy-groups': (b.ok['proxy-groups'] || []).filter((g) => g.name !== PICK && g.name !== AUTO) };
  const old = { ...a.ok, listeners: a.ok?.listeners || [], 'proxy-groups': a.ok?.['proxy-groups'] || [] };
  const flat = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
  if (mine.length !== 1 || flat(rest) !== flat(old)) throw Error('试跑发现会影响你原来的设置，没有改它');
}

function load(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw Error('Script.js 不是普通文件，没有改它');
  if (st.size > MAX) throw Error('Script.js 太大，没有改它');
  const bytes = fs.readFileSync(file), text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw Error('Script.js 不是 UTF-8 编码，没有改它');
  return { text, hash: hashOf(bytes) };
}
/** 现在什么情况：装没装、端口多少、原来有没有自己的内容 */
function inspect(file) {
  const { text, hash } = load(file), at = locate(text), own = strip(text).replace(/^\uFEFF/, '').trim();
  const plain = own.replace(/\/\/.*$/gm, '').replace(/\s+/g, '');
  return { file, hash, installed: Boolean(at), port: at?.port || 0, current: Boolean(at) && block(at.port).startsWith(at.body), custom: Boolean(plain) && !/^functionmain\(\w+(?:,\w+)?\)\{returnconfig;?\}$/.test(plain) };
}
const stamp = (d = new Date()) => { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
/** 备份 → 写临时文件 → 替换 → 读回核对。哪一步不成，原文件都还是原来那份 */
function replace(file, was, next, { io = fs, now } = {}) {
  let bak = '';
  for (let i = 0; !bak; i++) {
    const to = `${file}.bak-${stamp(now)}${i ? '-' + i : ''}`;
    try { io.copyFileSync(file, to, fs.constants.COPYFILE_EXCL); bak = to; }
    catch (e) { if (e.code !== 'EEXIST' || i > 20) throw Error('备份没成功，没有改 Script.js（' + (e.code || e.message) + '）'); }
  }
  let same = false;
  try { same = hashOf(io.readFileSync(bak)) === was; } catch { /* 当没备份好 */ }
  if (!same) throw Error('备份和原文件对不上，没有改 Script.js');
  const tmp = `${file}.loop-${process.pid}.tmp`;
  try {
    io.writeFileSync(tmp, next, { flag: 'wx' }); // guard:ok 先写临时文件，核对后再改名替换
    if (hashOf(io.readFileSync(file)) !== was) throw Error('Script.js 刚刚被别的程序改过');
    io.renameSync(tmp, file);
  } catch (e) {
    try { io.unlinkSync(tmp); } catch { /* 没写出来 */ }
    throw Error('没有改 Script.js：' + (e.code || e.message));
  }
  return bak;
}
function install(file, port, hash, opts) {
  const { text, hash: now } = load(file);
  if (now !== hash) throw Error('Script.js 在你确认之后变过，没有改它。请重新检测再装');
  const next = compose(text, port);
  verify(strip(text), next, port);
  if (next === text) return { backup: '', unchanged: true };
  return { backup: replace(file, now, next, opts) };
}
function remove(file, hash, opts) {
  const { text, hash: now } = load(file);
  if (now !== hash) throw Error('Script.js 在你确认之后变过，没有改它。请重新检测再移除');
  if (!locate(text)) return { backup: '', unchanged: true };
  return { backup: replace(file, now, strip(text), opts) };
}

module.exports = { PICK, AUTO, LISTENER, scriptFile, checkPath, block, compose, strip, locate, run, inspect, install, remove, manual: (port) => compose('', port) };
