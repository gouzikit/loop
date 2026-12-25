'use strict';
// 单张写单的机械闸门、停手提问和待办先后（docs/acceptance/factory-gates.md）。纯函数，flow.js / brief.js 负责接线。
//   maxDiffLines  改动行数预算：增删行数超过就列风险，不自动合、手机和主控不能批，窗口核对后仍可批准
//   forbidPaths   禁改路径：碰到任何一个就不能合入，窗口也不行；返工把那些文件改回原样后自然放行
//   需要你拍板：  执行者缺决策时停手留下的一个问题
// 都只在派单端判断：自动合并、流程、主控、手机、窗口批准全从这里过，不用等节点更新。
const path = require('path');

const FORBID_MAX = 50, LINES_MAX = 100000, ASK_MAX = 300;

// 仓库根相对路径，和 Git 差异清单对齐（从子目录派单也一样）。「./」和反斜杠先归一，免得写法不同就漏掉。
function forbidPaths(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > FORBID_MAX) throw Error(`禁改路径须为数组，最多 ${FORBID_MAX} 个`);
  const list = value.map((raw) => {
    const text = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : '';
    if (!text || text.includes('\0') || /^\/|^[A-Za-z]:/.test(text) || text.split('/').includes('..'))
      throw Error('禁改路径须用仓库相对路径，不能含 ..');
    if (/[*?]/.test(text)) throw Error('禁改路径不支持通配符，写到文件或目录为止：' + text);
    const name = path.posix.normalize(text).replace(/\/+$/, '');
    if (name === '.') throw Error('禁改路径不能是整个仓库，只读的活请用 read');
    return name;
  });
  return [...new Set(list)];
}

function maxDiffLines(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!Number.isInteger(value) || value < 1 || value > LINES_MAX) throw Error(`改动行数上限须为 1 到 ${LINES_MAX} 的整数`);
  return value;
}

// 重做、返工、交棒、升级都带 previous：禁改路径只增不减，行数上限没重新给就沿用
function inherit(b, previous) {
  const forbid = forbidPaths([...new Set([...(previous?.forbidPaths || []), ...forbidPaths(b.forbidPaths)])]);
  const lines = maxDiffLines(b.maxDiffLines) ?? previous?.maxDiffLines;
  return { ...(forbid.length && { forbidPaths: forbid }), ...(lines && { maxDiffLines: lines }) };
}

const diffLines = (files) => (files || []).reduce((n, f) => n + (f.add || 0) + (f.del || 0), 0);

// 改名两头都算。Windows 和 macOS 的盘不分大小写，比较时一律不分，宁可多拦。
function forbidden(j) {
  if (!j.forbidPaths?.length) return [];
  const rules = j.forbidPaths.map((p) => p.toLowerCase());
  const names = (j.files || []).flatMap((f) => [f.from, f.path]).filter(Boolean);
  return [...new Set(names.filter((raw) => {
    const name = path.posix.normalize(String(raw).replace(/\\/g, '/')).toLowerCase();
    return rules.some((p) => name === p || name.startsWith(p + '/'));
  }))];
}

function blockReason(j) {
  const hit = forbidden(j);
  return hit.length ? `改了这一单禁止改的路径：${hit.slice(0, 5).join('、')}${hit.length > 5 ? ` 等 ${hit.length} 个` : ''}。返工改回原样才能合入` : '';
}

function risks(j) {
  const why = [], block = blockReason(j), lines = diffLines(j.files);
  if (block) why.push(block);
  if (j.maxDiffLines && lines > j.maxDiffLines) why.push(`改动行数超预算（实际 ${lines} / 上限 ${j.maxDiffLines}）`);
  if (j.ask) why.push('执行者停手等你拍板：' + j.ask);
  return why;
}

function prompt(j) {
  const rows = [];
  if (j.maxDiffLines) rows.push(`- 增删合计不超过 ${j.maxDiffLines} 行。装不下就先做最要紧的部分，在回复里写明剩下什么。`);
  if (j.forbidPaths?.length) rows.push(`- 不许改动这些路径（含新建、删除、改名）：${j.forbidPaths.join('、')}。非改不可就停手说明。`);
  return rows.length ? '\n\n本单改动范围（超出会被机器拦下）\n' + rows.join('\n') : '';
}

// 取最后一处「需要你拍板：」。写「无」的不算；一句问话足够，截断免得把整段回复塞进待办。
function askOf(answer) {
  const m = [...String(answer || '').matchAll(/^[ \t>*#-]*需要你拍板[*]*[：:][ \t*]*(.*)$/gm)].at(-1);
  const text = (m?.[1] || '').replace(/[*\s]+$/, '').trim();
  return /^(?:无|没有|暂无|不需要)?[。.]?$/.test(text) ? '' : text.slice(0, ASK_MAX);
}

// 晨报里先看谁：只有人能推进的（停手提问、失败、冲突）在前，等批准的按改动从大到小
function decisionOrder(jobs) {
  const first = (j) => (j.ask || j.status !== 'awaiting' ? 0 : 1);
  return [...jobs].sort((a, b) => first(a) - first(b)
    || (first(a) ? diffLines(b.files) - diffLines(a.files) || (b.files || []).length - (a.files || []).length : 0)
    || (b.endedAt || b.upd || 0) - (a.endedAt || a.upd || 0));
}

module.exports = { FORBID_MAX, LINES_MAX, forbidPaths, maxDiffLines, inherit, diffLines, forbidden, blockReason, risks, prompt, askOf, decisionOrder };
