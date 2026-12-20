'use strict';
// 反重力 Claude / GPT 组额度用光（同账号 Gemini 还能用）：认得出、不冷却整个号、自动挑模型的单换 Gemini，指定了模型的不换
const { test } = require('node:test');
const assert = require('node:assert/strict');
const classifyMod = require('../flow-classify.js');

const ERR = 'error: 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h58m28s. (response may be truncated) AGY_ERROR:';

test('分类：归成 executor（不当账号额度用完，也不记「没认出」），恢复时间读得出', () => {
  assert.equal(classifyMod.classify(ERR, { executor: 'agy' }), 'executor');
  assert.notEqual(classifyMod.classify(ERR, { executor: 'agy' }), 'agy_quota', '整个号没用完，不能冷却整个号');
  assert.equal(classifyMod.resetsIn(ERR), (4 * 3600 + 58 * 60 + 28) * 1000);
  // 真的账号额度用完照旧
  assert.equal(classifyMod.classify('error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h30m18s.', { executor: 'agy' }), 'agy_quota');
});

test('换模型：自动挑的 Claude 单换成 Gemini；指定了模型、本来就是 Gemini、别的报错都不走这条', async () => {
  const list = [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ];
  const p = require('../flow-model.js')({ models: async () => ({ list }), getCfg: () => ({}) });
  const job = (x) => ({ executor: 'agy', cwd: '/home/dev/work/a', mode: 'read', model: 'claude-opus-5-5', effort: 'high', pick: { level: 'heavy', auto: true }, ...x });
  const alt = await p.fallback(job(), ERR);
  assert.ok(alt, '自动挑的单要能换');
  assert.equal(alt.model, 'gemini-4-neon', '不换成同组的 Sonnet（同样用光了）');
  assert.match(alt.why, /Claude \/ GPT/);
  assert.equal(await p.fallback(job({ pick: { level: 'heavy', auto: false } }), ERR), null, '派单指定了模型：不擅自换');
  assert.equal(await p.fallback(job({ model: 'gemini-4-neon' }), ERR), null, '本来就是 Gemini：这句报错不是它的');
  assert.equal(await p.fallback(job({ executor: 'codex', model: 'gpt-6.2-sol' }), ERR), null, '别家执行者不认这句');
  assert.equal(await p.fallback(job({ tried: ['gemini-4-neon'] }), ERR), null, 'Gemini 也试过了就不再换');
  // 原有的「模型下线换同档」照旧
  const off = await p.fallback(job(), 'model not found');
  assert.ok(off && off.model !== 'claude-opus-5-5' && !off.why);
});
