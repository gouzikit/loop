'use strict';
// 命令行程序有新版时，现在就换还是再攒攒（12-21 用户定）：
//   大版本、大补丁、带新模型的 → 马上换；小补丁 → 攒够 5 版或等满 7 天一起换。
// 从发布说明里只按固定格式取版本号、条目数和模型名；说明取不到就只看版本号。
// 回环（cli-update.js）和执行机共用：装机脚本 tools/worker/install.sh 里嵌着同一份，改这里要同步那边（有测试比对）。
const BATCH = 5, WAIT = 7 * 864e5;
// Claude 几乎只动最后一位，只能看条目数：近 25 版一般 75–180 条，只有 3 版到 200
const BIG = 200;

const parts = v => v.split('.').map(Number);
function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
const items = text => (text.match(/^\s*[-*] /gm) || []).length;

// 每个系列提到的最高版本：{ opus: 5.06, 'gemini-neon': 4 }（次版本按两位算，5.10 比 5.9 新）；代号不同算不同系列
const MODEL = /\b([Oo]pus|[Ss]onnet|[Hh]aiku|[Ff]able|[Gg]emini|GPT|gpt)[ -](\d{1,2})(?:[.-](\d{1,2}))?(?!\d)(?: ([A-Z][a-z]+)|-([a-z]+))?/g;
// 只有这样说的那一行才算出新模型；修复、停用里提到的不算
const ADDED = /\b(add(ed|s)?|new|introduc\w+|support for|now (available|the default)|default to)\b/i;
function mentioned(text) {
  const top = {};
  for (const [, family, major, minor, name, tail] of text.matchAll(MODEL)) {
    const key = [family, name || tail].filter(Boolean).join('-').toLowerCase(), v = Number(major) + Number(minor || 0) / 100;
    if (!(top[key] >= v)) top[key] = v;
  }
  return top;
}

const github = (repo, tail) => `https://api.github.com/repos/${repo}/releases${tail}`;
const release = r => ({ version: (String(r.tag_name).match(/\d+\.\d+\.\d+$/) || [])[0], text: String(r.body || '') });
// 各家的发布说明：[{ version, text }]。get(url, 只取前多少字节) 返回正文
const NOTES = {
  async claude(cur, latest, get) {
    const text = await get('https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md', 1 << 19);
    return text.split(/^## /m).slice(1).map(s => ({ version: (s.match(/^\d+\.\d+\.\d+(?=\s)/) || [])[0], text: s }));
  },
  // 发布列表一页十几 MB（每版带上百个附件），按版本号一个个取；差够 5 个号反正要换，不用取
  async codex(cur, latest, get) {
    const [major, minor, from] = parts(cur), to = parts(latest)[2], list = [];
    for (let p = from; p <= to && to - from < BATCH; p++) {
      try { list.push(release(JSON.parse(await get(github('openai/codex', `/tags/rust-v${major}.${minor}.${p}`))))); } catch { /* 没发过这个号 */ }
    }
    return list;
  },
  async agy(cur, latest, get) {
    return JSON.parse(await get(github('google-antigravity/antigravity-cli', '?per_page=15'))).map(release);
  },
};

// since：从什么时候起停在 cur 上等。返回 { go, why }
async function worth(id, cur, latest, { get, since, now = Date.now() }) {
  if (!cur) return { go: true, why: '现在这版跑不起来' };
  const [a, b] = [parts(cur), parts(latest)];
  if (a[0] !== b[0] || a[1] !== b[1]) return { go: true, why: '大版本' };
  if (now - since >= WAIT) return { go: true, why: '小补丁等满 7 天' };
  let notes = [];
  try { notes = (await NOTES[id](cur, latest, get)).filter(n => n.version && !newer(n.version, latest)); } catch { /* 取不到说明 */ }
  const fresh = notes.filter(n => newer(n.version, cur));
  if (fresh.some(n => items(n.text) >= BIG)) return { go: true, why: '大补丁' };
  const known = mentioned(notes.filter(n => !fresh.includes(n)).map(n => n.text).join('\n'));
  const lines = fresh.flatMap(n => n.text.split('\n')).filter(l => ADDED.test(l));
  const added = Object.entries(mentioned(lines.join('\n'))).filter(([k, v]) => !(known[k] >= v));
  if (added.length) return { go: true, why: '新模型 ' + added.map(([k]) => k).join('、') };
  // 有的号跳过没发，有说明时按实际发了几版算
  if ((fresh.length || b[2] - a[2]) >= BATCH) return { go: true, why: '小补丁攒够了' };
  return { go: false, why: '小补丁，再攒攒' };
}

module.exports = { worth, mentioned, newer, BATCH, WAIT, BIG };

// 执行机：node flow-cli-worth.js <claude|codex> <现在的版本，可为空> <最新版本> <记录文件>；退出码 0 换、3 再等
if (require.main === module) {
  const fs = require('fs'), [id, cur, latest, file] = process.argv.slice(2);
  const get = async (url, bytes) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(30e3), headers: { 'user-agent': 'flow-cli-update', ...(bytes && { range: `bytes=0-${bytes - 1}` }) } });
    if (!r.ok) throw Error('HTTP ' + r.status);
    return r.text();
  };
  let last = {};
  try { last = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 第一次 */ }
  const since = last.cur === cur && last.since <= Date.now() ? last.since : Date.now();
  worth(id, cur, latest, { get, since }).then(r => {
    fs.writeFileSync(file, JSON.stringify({ cur, since, latest })); // guard:ok 执行机上单独运行，引不到 jsonfile.js；写坏了只是重新计时
    console.log(`${id}：${cur || '?'} → ${latest}，${r.why}`);
    process.exitCode = r.go ? 0 : 3;
  });
}
