'use strict';
// ACP elicitation/create（表单模式）⇄ 会话里的提问卡（和 Claude AskUserQuestion、Codex 提问共用一套界面）
//
// 反重力 1.6.1 的 ask_question 实例（test/fixtures/agy-elicitation.json）：每道题一个字段 q1、q2…，
// 选项是 oneOf / anyOf 的 { const, title }，多选是 type:array + items.anyOf，
// 另给一个 qN_other 自由填写字段。回 { action: 'accept', content: { q1: '2', q2: ['1', '3'], q1_other: '…' } }。
// 提问卡一律带「其他」自由填：选中的选项文字认回 const，认不出的（自己填的）放进 qN_other，没有 _other 字段的字符串题原样填。

const LABEL_MAX = 200; // 提问卡把选项文字截到 200 字（code-session / node-code-session），认回时同样截断再比

function optionsOf(s) {
  if (!s || typeof s !== 'object') return null;
  const list = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : null;
  if (list) {
    const opts = list.filter((o) => o && (typeof o.const === 'string' || typeof o.const === 'number'))
      .map((o) => ({ value: o.const, label: String(o.title ?? o.const) }));
    return opts.length ? opts : null;
  }
  if (Array.isArray(s.enum) && s.enum.length) {
    const names = Array.isArray(s.enumNames) ? s.enumNames : [];
    return s.enum.filter((v) => typeof v === 'string' || typeof v === 'number').map((v, i) => ({ value: v, label: String(names[i] ?? v) }));
  }
  return null;
}

// 表单 → { questions, fields }；认不出（URL 模式、没有字段）返回 null，调用方回 decline，反重力改在对话里问
function toForm(params) {
  if (!params || params.mode === 'url') return null;
  const props = params.requestedSchema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const keys = Object.keys(props);
  const fields = [];
  for (const key of keys) {
    const s = props[key];
    if (!s || typeof s !== 'object') continue;
    // qN_other 是 qN 的「其他」：并进 qN 那道题，不单独成题
    if (/_other$/.test(key) && Object.hasOwn(props, key.slice(0, -6))) continue;
    const multi = s.type === 'array';
    let opts = multi ? optionsOf(s.items) : optionsOf(s);
    if (!opts && s.type === 'boolean') opts = [{ value: true, label: '是' }, { value: false, label: '否' }];
    const other = Object.hasOwn(props, key + '_other') && props[key + '_other']?.type === 'string' ? key + '_other' : '';
    fields.push({ key, type: s.type || 'string', multi, opts: opts || [], other });
  }
  if (!fields.length) return null;
  const message = String(params.message || '').trim();
  const questions = fields.map((f) => {
    const s = props[f.key];
    const text = String(s.title || s.description || '').trim() || (fields.length === 1 && message) || f.key;
    return {
      id: f.key,
      header: '',
      question: s.title && s.description && f.opts.length === 0 ? `${text}（${s.description}）` : text,
      multiSelect: f.multi,
      options: f.opts.map((o) => ({ label: o.label, description: '' })),
    };
  });
  return { questions, fields };
}

function scalar(f, text) {
  if (f.type === 'number' || f.type === 'integer') {
    const n = Number(text);
    return Number.isFinite(n) && (f.type === 'number' || Number.isInteger(n)) ? n : undefined;
  }
  if (f.type === 'boolean') return /^(是|true|yes|y|1)$/i.test(text) ? true : /^(否|false|no|n|0)$/i.test(text) ? false : undefined;
  return text;
}

// 提问卡的回答（按题 id，单选字符串、多选数组，值是选项文字或自己填的字）→ elicitation content
function toContent(form, answers) {
  const content = {};
  for (const f of form?.fields || []) {
    const raw = answers?.[f.key];
    const picked = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map((v) => String(v).trim()).filter(Boolean);
    if (!picked.length) continue;
    const hit = [], free = [];
    for (const p of picked) {
      const o = f.opts.find((x) => x.label === p || x.label.slice(0, LABEL_MAX) === p.slice(0, LABEL_MAX));
      if (o) { if (!hit.some((h) => h === o.value)) hit.push(o.value); } else free.push(p);
    }
    if (f.multi) { if (hit.length) content[f.key] = hit; } else if (hit.length) content[f.key] = hit[0];
    if (!free.length) continue;
    if (f.other) content[f.other] = free.join('；');
    else if (!f.multi && !hit.length && (!f.opts.length || f.type === 'boolean')) {
      // 没有「其他」字段：自由文字只能填进没有固定选项的题（是/否题认「是 / yes / true」这类说法）
      const v = scalar(f, free[0]);
      if (v !== undefined) content[f.key] = v;
    }
  }
  return content;
}

module.exports = { toForm, toContent };
