'use strict';
// 同一家在 Code 页和派单页的模型菜单要一致（12-15）：
//   - Claude 的命令行不报模型清单：派单也列 FC_MODELS（和主控对话、Code 页同一份），不给思考强度（工作流跑 Claude 不传 --effort）；
//   - 模型清单读到空的（节点刚连上、反重力的模型还没探完）只记 30 秒，Code 页（strict）按没读到处理，下次打开菜单再读。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const page = name => fs.readFileSync(require.resolve('../../local/public/' + name), 'utf8');
const plain = x => JSON.parse(JSON.stringify(x));

function modelListFixture(answers) {
  const src = page('app.js'), calls = [];
  const start = src.indexOf('const MODELS = {};');
  const end = src.indexOf('// 下拉框里模型说明', start);
  assert.ok(start >= 0 && end > start, 'app.js 里找不到 modelList 那一段');
  const context = vm.createContext({
    window: { addEventListener() {} },
    vps: async route => { calls.push(route); const a = answers.shift(); if (a instanceof Error) throw a; return a; },
  });
  vm.runInContext(src.slice(start, end), context);
  return { run: s => vm.runInContext(s, context), calls };
}

test('模型清单：空的不记 10 分钟；Code 页读到空的报没读到，过一会儿重读就能拿到', async () => {
  const L = [{ id: 'gemini-4-neon', name: 'gemini-4-neon', efforts: ['low'] }];
  const w = modelListFixture([{ list: [] }, { list: L }, { list: [] }]);
  await assert.rejects(w.run("modelList('agy', { strict: true })"), /没读到模型列表/);
  // 30 秒内再问：不重复请求，strict 照样报没读到；不 strict 给空
  await assert.rejects(w.run("modelList('agy', { strict: true })"), /没读到模型列表/);
  assert.deepEqual(plain(await w.run("modelList('agy')")), []);
  assert.equal(w.calls.length, 1);
  w.run("MODELS.agy.at -= 31e3"); // 过了 30 秒
  assert.deepEqual(plain(await w.run("modelList('agy', { strict: true })")), L);
  assert.equal(w.calls.length, 2);
  // 有内容的照旧记 10 分钟
  w.run("MODELS.agy.at -= 5 * 60e3");
  assert.deepEqual(plain(await w.run("modelList('agy', { strict: true })")), L);
  assert.equal(w.calls.length, 2);
});

test('模型清单：读失败时 strict 报错、不 strict 退回上次的', async () => {
  const L = [{ id: 'gpt-6.3-astra', name: 'x', efforts: [] }];
  const w = modelListFixture([{ list: L }, new Error('断了'), new Error('断了')]);
  await w.run("modelList('codex')");
  w.run("MODELS.codex.at -= 11 * 60e3");
  assert.deepEqual(plain(await w.run("modelList('codex')")), L);
  await assert.rejects(w.run("modelList('codex', { strict: true })"), /断了/);
});

function flowFixture() {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', options: [], dataset: {}, closest: () => ({}), addEventListener() {} });
    return elements.get(id);
  };
  const context = vm.createContext({ $, ACTS: {}, Element: class {}, document: { addEventListener() {} }, store: { get: (_, def) => def, set() {} },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, esc: String, fmtDay: String, EFFORT_NAME: { low: '低', medium: '中', high: '高' },
    mdesc: d => d, modelList: async () => [], vps: async () => ({}) });
  vm.runInContext(page('jobview.js'), context); vm.runInContext(page('flow.js'), context);
  const run = s => vm.runInContext(s, context);
  run("loadFlow = async () => {}; flPickPreview = () => {};");
  return { $, run };
}

test('Claude 更新后带来的新模型自动进清单：顶上原来那版，短名跟着走，重复报到不重复加', async () => {
  const w = flowFixture(), before = plain(w.run('FC_MODELS'));
  const sync = list => w.run(`fcSyncModels([{ executors: [{ id: 'codex' }, { id: 'claude', builtin: ${JSON.stringify(list)} }] }, {}])`);
  sync(['claude-opus-5-5', 'claude-sonnet-5-6', 'claude-mythos-9']);
  assert.deepEqual(plain(w.run('FC_MODELS')), before, '没有更新的就不动');
  for (let i = 0; i < 2; i++) sync(['claude-opus-5-10', 'claude-haiku-6']);
  const now = plain(w.run('FC_MODELS'));
  assert.deepEqual(now.slice(1, 5).map(([, l]) => l), ['Opus 5.10', 'Sonnet 5.6', 'Haiku 6（快、省）', 'Fable 5.2（要额外额度）']);
  assert.equal(now.length, before.length + 2);
  assert.deepEqual(now.filter(([id]) => /opus-5-6|haiku-5-5/.test(id)), [['claude-haiku-5-5', 'Haiku 5.5'], ['claude-opus-5-6', 'Opus 5.6']]);
  assert.equal(w.run("FC_ALIAS.opus"), 'claude-opus-5-10');
  assert.equal(w.run("fcModelCmd('claude-opus-5-6', 'Opus 5.6')"), 'opus5.6');
  assert.match(w.$('#fc-model').innerHTML, /claude-opus-5-10/);
});

test('派单页：Claude 也列 FC_MODELS 里的模型（不带思考强度），别家照节点报的', async () => {
  const w = flowFixture();
  const fc = plain(w.run('FC_MODELS')).filter(([id]) => id).map(([id]) => id);
  const claude = plain(w.run("flFallbackModels('claude', [])"));
  assert.deepEqual(claude.map(m => m.id), fc);
  assert.ok(claude.every(m => Array.isArray(m.efforts) && !m.efforts.length));
  assert.equal(claude.find(m => m.id === 'claude-haiku-5-5').name, 'Haiku 5.5');
  assert.deepEqual(claude.filter(m => !m.old).map(m => m.id), ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'], '各系列最新一版之外都算旧版');
  const codex = [{ id: 'gpt-6.3-astra', name: 'gpt-6.3-astra', efforts: ['low'] }];
  assert.deepEqual(plain(w.run(`flFallbackModels('codex', ${JSON.stringify(codex)})`)), codex);
  assert.deepEqual(plain(w.run("flFallbackModels('agy', [])")), []);

  // 回环本机节点不报 Claude 的模型：派单表单里照样能选
  w.run("FL.nodes = [{ name: 'local-pc', online: true, projects: [{ id: 'demo' }], executors: [{ id: 'claude' }, { id: 'codex', models: ['gpt-6.3-astra'], modelCaps: {} }] }]");
  w.$('#fl-target').value = 'local-pc/demo';
  await w.run("flModels('claude')");
  assert.deepEqual(plain(w.run('FL.mdl')).map(m => m.id), fc);
  assert.match(w.$('#fl-model').innerHTML, /value="claude-opus-5-5"/);
  assert.match(w.$('#fl-model').innerHTML, /value="claude-opus-5-6"[\s\S]*value="claude-sonnet-5-6"/);
  await w.run("flModels('codex')");
  assert.deepEqual(plain(w.run('FL.mdl')).map(m => m.id), ['gpt-6.3-astra']);
});

test('节点后来补报了新模型：派单表单当场重读并通知主控和 Code 页，没变就不动', async () => {
  const w = flowFixture();
  w.run('var events = []; var window = { dispatchEvent: e => events.push(e.type) }; var Event = class { constructor(type) { this.type = type; } };');
  w.run('var kept = {}; store.get = (k, d) => kept[k] ?? d; store.set = (k, v) => { kept[k] = v; };');
  const report = (models) => w.run(`FL.nodes = [{ name: 'local-pc', online: true, projects: [{ id: 'demo' }], executors: [{ id: 'codex', models: ${JSON.stringify(models)}, modelCaps: {} }] }]; flWatchModels(FL.nodes);`);
  w.$('#fl-target').value = 'local-pc/demo';
  report(['gpt-6.2-sol']); await w.run("flModels('codex')");
  report(['gpt-6.2-sol']);
  assert.equal(w.run('FL.mdlFor'), 'codex'); assert.deepEqual(plain(w.run('events')), [], '第一次读到和没变化都不算');
  w.$('#fl-model').value = 'gpt-6.2-sol';
  report(['gpt-6.3-astra', 'gpt-6.2-sol']);
  assert.equal(w.run('FL.mdlFor'), '', 'renderFlowExec 看到空的会重读'); assert.deepEqual(plain(w.run('events')), ['lp:models']);
  await w.run("flModels('codex')");
  assert.deepEqual(plain(w.run('FL.mdl')).map(m => m.id), ['gpt-6.3-astra', 'gpt-6.2-sol']);
  assert.equal(w.$('#fl-model').value, 'gpt-6.2-sol', '挑好还没派的留着');
});

test('模型清单：收到清单有变的通知就丢掉缓存', async () => {
  const src = page('app.js'), on = {}, answers = [['a'], ['a', 'b']];
  const start = src.indexOf('const MODELS = {};'), end = src.indexOf('// 下拉框里模型说明', start);
  const context = vm.createContext({ window: { addEventListener: (ev, fn) => { on[ev] = fn; } }, vps: async () => ({ list: answers.shift().map(id => ({ id })) }) });
  vm.runInContext(src.slice(start, end), context);
  const ids = async () => plain(await vm.runInContext("modelList('agy')", context)).map(m => m.id);
  assert.deepEqual(await ids(), ['a']); assert.deepEqual(await ids(), ['a']);
  on['lp:models']();
  assert.deepEqual(await ids(), ['a', 'b']);
});

test('/model 短名指最新一版，旧版写全；提示里给的写法都能换到对应模型', async () => {
  const w = flowFixture();
  w.run('var picked = [], notes = []; fcSetModel = async v => { picked.push(v); }; fcNote = t => { notes.push(t); };');
  await w.run("fcCommand('/model')");
  const listed = plain(w.run('notes'))[0];
  const cmds = [...listed.matchAll(/（\/model ([^）]+)）/g)].map(m => m[1]);
  assert.deepEqual(cmds, ['opus', 'sonnet', 'haiku', 'fable', 'opus5.5', 'opus5', 'opus4.8', 'opus4.7', 'opus4.6', ...(Date.now() < Date.parse('2027-01-22') ? ['opus4.5'] : []),
    'sonnet5.5', 'sonnet5', 'sonnet4.6', 'haiku4.5', 'fable5.1', 'fable5']);
  for (const c of cmds) await w.run('fcCommand(' + JSON.stringify('/model ' + c) + ')');
  assert.deepEqual(plain(w.run('picked')), plain(w.run('FC_MODELS')).slice(1).map(([id]) => id));
});

test('Claude 5.6 和 5.5 同价，不落到更贵的旧 Opus 5 一档', () => {
  const { claudeCost } = require('../../remote/ai.js');
  const use = { in: 1e6, out: 1e6, cr: 1e6, cw5: 0, cw1: 0 };
  for (const [name, usd] of [['opus', 24.2], ['sonnet', 12.1]])
    for (const v of ['5-5', '5-6']) assert.ok(Math.abs(claudeCost({ ...use, model: 'claude-' + name + '-' + v }) - usd) < 1e-9, name + v);
});
