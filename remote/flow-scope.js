'use strict';
// 派单时自动估改动范围（docs/acceptance/scope-estimate.md）。纯函数，flow.js 负责接线。
//   行数：按这个项目同类单实际改了多少行估；样本不够时只有轻活给一个粗数
//   路径：认出任务里写的「不要改 X」；没提到却动了数据库迁移、打包产物的也提醒
// 机器估的只提醒：不自动合、列出理由，窗口核对后照样能批。硬拦只认派单时写明的 forbidPaths / maxDiffLines（flow-limits.js）。
const { diffLines } = require('./flow-limits.js');

const MIN_CLASS = 5, MIN_PROJECT = 8, FLOOR = 50, LIGHT_ROUGH = 200, MARGIN = 1.5, BUSY_MAX = 8;
const up10 = (n) => Math.ceil(n / 10) * 10;
const p90 = (list) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * 0.9) - 1];

// rows：账本里同一个项目已合入的写单 [{ cls, level, lines }]。先找最像的，不够再放宽。
// runLevel 是实际跑的档（级联会先用低一档，账本记的也是它），level 是任务本身的难度。
function estimate({ rows, cls, runLevel, level, previousLines = 0 }) {
  const same = (rows || []).filter((r) => r.cls === cls);
  const pick = [
    [same.filter((r) => r.level === runLevel), MIN_CLASS, '这个项目同类同难度的'],
    [same, MIN_CLASS, '这个项目同类的'],
    [rows || [], MIN_PROJECT, '这个项目的'],
  ].find(([list, min]) => list.length >= min);
  let lines = 0, why = '';
  if (pick) {
    const top = p90(pick[0].map((r) => r.lines));
    lines = Math.max(FLOOR, up10(top * MARGIN));
    why = `${pick[2]} ${pick[0].length} 单里九成不超过 ${top} 行`;
  } else if (level === 'light') { lines = LIGHT_ROUGH; why = '同类单还不够多，先按轻活粗估'; }
  // 返工、重做是在上一版上接着改，不能比上一版还小
  if (lines && previousLines && up10(previousLines * MARGIN) > lines) {
    lines = up10(previousLines * MARGIN); why = `上一版已经改了 ${previousLines} 行`;
  }
  return lines ? { lines, why } : null;
}

// 「不要改 a.js、b/」。动词后面必须紧跟路径；「a.js 里的注释」「a.js 以外的文件」说的不是整个文件，不算。
const VERB = /(?:不要|不许|不能|不得|不准|不可以|禁止|切勿|请勿|勿|别)(?:再|去|直接|擅自|随便)?(?:修改|改动|改|编辑|删除|删|触碰|碰|动)(?:到|了)?|\b(?:do not|don't|never)\s+(?:modify|touch|edit|change|delete)\b/gi;
const TOKEN = /[\s:：]*[`"'“「]?((?:[\w@+\u4e00-\u9fff-]|\.(?!\.))+(?:[\\/](?:[\w@+\u4e00-\u9fff-]|\.(?!\.))+)*[\\/]?)[`"'”」]?/y;
const JOIN = /\s*(?:[、,，]|和|与|及|或|\band\b|\bor\b)\s*/y;
const PARTIAL = /^\s*(?:里|中|内|的|以外|之外|除外|外的|except\b|'s\b)/;
const isPath = (s) => /[\\/]/.test(s) ? /^[\w.@+-]/.test(s) || /[\\/].*\w/.test(s) : /^[\w@+-][\w.@+-]*\.[a-z][a-z\d]{0,7}$/i.test(s) || /^\.[a-z][\w.-]+$/i.test(s);
function keep(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(VERB)) {
    const rest = String(text).slice(m.index + m[0].length, m.index + m[0].length + 400);
    const list = [];
    let at = 0;
    for (;;) {
      TOKEN.lastIndex = at;
      const t = TOKEN.exec(rest);
      // 中文不分词，路径后面可能直接跟着「的」「里」：从第一个汉字处断开再判断
      const raw = t && (/^[\w.@+\\/-]+/.exec(t[1])?.[0] || t[1]);
      if (!raw || !isPath(raw)) break;
      at = t.index + t[0].indexOf(raw) + raw.length;
      list.push(raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/[/.]+$/, ''));
      while (/[`"'”」]/.test(rest[at] || '')) at++;
      JOIN.lastIndex = at;
      const j = JOIN.exec(rest);
      if (!j) break;
      at = JOIN.lastIndex;
    }
    if (list.length && !PARTIAL.test(rest.slice(at))) for (const p of list) if (p) out.add(p);
  }
  return [...out].slice(0, 20);
}

// 任务里的写法可能是相对子目录的，也可能只写文件名：整段对上末尾或开头都算
const under = (file, rule) => ('/' + file + '/').includes('/' + rule + '/');
const UNASKED = [
  [/(?:^|\/)(?:migrations?|alembic)\//i, /迁移|表结构|数据库|字段|建表|migrat|schema|database|alembic|\bsql\b/i, '动了数据库迁移，任务里没提'],
  [/(?:^|\/)(?:node_modules|vendor|third_party|dist)\/|\.min\.(?:js|css)$/i, /打包|构建|编译|产物|第三方|node_modules|vendor|third_party|dist|build|bundle|\.min\./i, '动了打包产物或第三方代码，任务里没提'],
];
const LINES_RISK = /^改动比预计大（/;
const isLinesRisk = (why) => LINES_RISK.test(why);

function risks(j) {
  const files = j.files || [];
  if (!files.length || j.mode !== 'write') return [];
  const why = [], text = (j.title || '') + '\n' + (j.prompt || ''), lines = diffLines(files);
  const names = [...new Set(files.flatMap((f) => [f.from, f.path]).filter(Boolean).map((f) => String(f).replace(/\\/g, '/')))];
  const say = (label, hit) => { if (hit.length) why.push(`${label}：${hit.slice(0, 3).join('、')}${hit.length > 3 ? ` 等 ${hit.length} 个` : ''}`); };
  if (!j.maxDiffLines && j.scope?.lines && lines > j.scope.lines) why.push(`改动比预计大（实际 ${lines} 行 / 预计最多 ${j.scope.lines} 行）`);
  const rules = keep(text).map((r) => r.toLowerCase());
  say('动了任务里写明不要改的', names.filter((f) => rules.some((r) => under(f.toLowerCase(), r))));
  for (const [file, asked, label] of UNASKED) if (!asked.test(text)) say(label, names.filter((f) => file.test(f)));
  return why;
}

// 同一个仓库里等你批准的单正在改哪些文件。文件名来自别的单的产物，只放样子普通的，免得把话带进提示词。
const PLAIN = /^[\w@+./\u4e00-\u9fff-]{1,120}$/;
function busy(others) {
  const files = others.filter((o) => o.mode === 'write' && !o.taint && ['awaiting', 'conflict'].includes(o.status)).flatMap((o) => (o.files || []).map((f) => f.path));
  return [...new Set(files)].filter((p) => PLAIN.test(p || '')).slice(0, BUSY_MAX);
}

function prompt(j) {
  const rows = [], s = j.scope;
  if (s?.lines && !j.maxDiffLines) rows.push(`- 预计增删合计不超过 ${s.lines} 行。确实需要更多就照常做完，在回复里说明多在哪，不要为了凑数少做。`);
  if (s?.busy?.length) rows.push(`- 别的单正在改这些文件，还没合入，没必要就别碰：${s.busy.join('、')}`);
  return rows.length ? '\n\n本单改动范围参考（机器估的，不是硬限制）\n' + rows.join('\n') : '';
}

function describe(j) {
  const out = [], s = j.scope, kept = keep((j.title || '') + '\n' + (j.prompt || ''));
  if (s?.lines && !j.maxDiffLines) out.push(`预计最多改 ${s.lines} 行（${s.why}）`);
  if (kept.length) out.push('任务里写了不要改 ' + kept.join('、'));
  if (s?.busy?.length) out.push('提醒它避开别的待批单在改的 ' + s.busy.length + ' 个文件');
  return out.length ? '改动范围：' + out.join('；') : '';
}

// 合批单一次做几件事：预计行数加起来；有一件估不出就不估
function merge(own, parts) {
  const all = parts.every((p) => p?.lines), files = [...new Set([...(own?.busy || []), ...parts.flatMap((p) => p?.busy || [])])].slice(0, BUSY_MAX);
  const s = { ...(all && { lines: parts.reduce((n, p) => n + p.lines, 0), why: `${parts.length} 张小单的预计加起来` }), ...(files.length && { busy: files }) };
  return Object.keys(s).length ? s : undefined;
}

// 待处理列表里的单要不要「先看改动再批」。列表没有明细，由这里算好带过去；
// 和界面 loop-ux.js 的 jobRiskLevel 是同一条线（loop-approve-look.test.js 拿同一批单对两边）
function look(j, why) {
  const files = j.files || [];
  return files.length > 0 && (files.length > 10 || diffLines(files) > 300 || files.some((f) => f.st === 'D') || j.basicCheck?.ok === false
    || Boolean(j.verifyResult && j.verifyResult.code !== 0) || why.some((r) => !/^未自动检查/.test(r)));
}

module.exports = { look, estimate, keep, risks, isLinesRisk, busy, prompt, describe, merge };
