'use strict';
// 单张写单的行数预算、禁改路径、停手提问，以及晨报里先看谁（验收标准 docs/acceptance/factory-gates.md）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const L = require('../flow-limits.js');
const B = require('../flow-batch.js');
const flow = require('../flow.js');
const { testWindow } = require('./fixtures/window.js');
const { fixtureResult } = require('./helpers/fake-node.js');

test('禁改路径：写法归一，越界、通配符、整个仓库都不收', () => {
  assert.deepEqual(L.forbidPaths(['./remote/sandbox.js', 'remote\\sandbox.js', 'migrations/', 'a//b/./c']), ['remote/sandbox.js', 'migrations', 'a/b/c']);
  assert.deepEqual(L.forbidPaths(undefined), []);
  for (const bad of ['a', [''], [1], ['../x'], ['a/../../b'], ['a\\..\\b'], ['/etc'], ['C:\\x'], ['c:x'], ['.'], ['./'], ['src/*.js'], ['a\0b'], Array(51).fill('a')])
    assert.throws(() => L.forbidPaths(bad), /禁改路径/, JSON.stringify(bad));
});

test('行数上限：只收正整数，不填就是不限', () => {
  for (const empty of [undefined, null, '']) assert.equal(L.maxDiffLines(empty), undefined);
  assert.equal(L.maxDiffLines(500), 500);
  for (const bad of [0, -1, 1.5, '500', NaN, 1e9]) assert.throws(() => L.maxDiffLines(bad), /改动行数上限/, String(bad));
});

test('碰没碰禁改路径：改名两头都算，大小写和反斜杠绕不过，名字相近的不误伤', () => {
  const hit = (forbid, ...files) => L.forbidden({ forbidPaths: L.forbidPaths(forbid), files });
  assert.deepEqual(hit(['migrations/'], { path: 'migrations/1.sql' }), ['migrations/1.sql']);
  assert.deepEqual(hit(['a.js'], { from: 'a.js', path: 'b.js' }), ['a.js']);
  assert.deepEqual(hit(['a.js'], { from: 'b.js', path: 'a.js' }), ['a.js']);
  assert.deepEqual(hit(['remote/sandbox.js'], { path: 'Remote\\Sandbox.js' }), ['Remote\\Sandbox.js']);
  assert.deepEqual(hit(['migrations', 'a.js'], { path: 'migrations-old/1.sql' }, { path: 'a.jsx' }, { path: 'src/a.js' }), []);
  assert.deepEqual(L.forbidden({ files: [{ path: 'a.js' }] }), []);
});

test('风险：超行数列出实际和上限，刚好等于不报，没设的单不受影响', () => {
  const files = [{ path: 'a', add: 300, del: 200 }, { path: 'b.png', bin: true }];
  assert.deepEqual(L.risks({ files, maxDiffLines: 499 }), ['改动行数超预算（实际 500 / 上限 499）']);
  assert.deepEqual(L.risks({ files, maxDiffLines: 500 }), []);
  assert.deepEqual(L.risks({ files }), []);
  assert.equal(L.prompt({}), '');
  assert.match(L.prompt({ maxDiffLines: 200, forbidPaths: ['a'] }), /不超过 200 行[^]*不许改动这些路径[^]*a/);
});

test('重做、返工沿用原单的限制：禁改路径只增不减，行数可以重新给', () => {
  const previous = { forbidPaths: ['a'], maxDiffLines: 100 };
  assert.deepEqual(L.inherit({}, previous), previous);
  assert.deepEqual(L.inherit({ forbidPaths: ['./a', 'b'], maxDiffLines: 300 }, previous), { forbidPaths: ['a', 'b'], maxDiffLines: 300 });
  assert.deepEqual(L.inherit({ forbidPaths: [] }, previous).forbidPaths, ['a']);
  assert.deepEqual(L.inherit({}, undefined), {});
});

test('停手提问：取最后一处，去掉加粗，写「无」不算', () => {
  assert.equal(L.askOf('试过 A。\n需要你拍板：旧数据删还是留？'), '旧数据删还是留？');
  assert.equal(L.askOf('需要你拍板：先问\r\n- **需要你拍板：** 后问 **\r\n提交信息：修复'), '后问');
  for (const none of ['', undefined, '需要你拍板：', '需要你拍板：无', '需要你拍板：没有。', '正文提到「需要你拍板：」这个写法']) assert.equal(L.askOf(none), '', String(none));
  assert.equal(L.askOf('需要你拍板：' + '长'.repeat(999)).length, 300);
});

test('限了范围的单不合批；超行数算轻理由可以自动返工，禁改和停手提问不行', () => {
  const j = { status: 'queued', mode: 'write', role: 'job', from: 'claude', prompt: 'x' };
  assert.equal(B.batchable(j, {}), true);
  assert.equal(B.batchable({ ...j, forbidPaths: ['a'] }, {}), false);
  assert.equal(B.batchable({ ...j, maxDiffLines: 9 }, {}), false);
  const files = [{ path: 'a', add: 9 }];
  assert.equal(B.lightOnly(L.risks({ files, maxDiffLines: 1 })), true);
  assert.equal(B.lightOnly(L.risks({ files, forbidPaths: ['a'] })), false);
  assert.equal(B.lightOnly(L.risks({ files, ask: '删不删？' })), false);
});

test('晨报先列停手、失败、冲突，等批准的从大到小，最多 5 单', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-limits-brief-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'flow'));
  const now = Date.UTC(2026, 11, 25, 1), H = 3600e3;
  const job = (id, status, more) => ({ id, title: id, status, mode: 'write', endedAt: now - H, files: [], ...more });
  const rows = [
    job('小改', 'awaiting', { files: [{ path: 'a', add: 3, del: 0 }] }),
    job('大改', 'awaiting', { files: [{ path: 'a', add: 300, del: 20 }] }),
    job('问题单', 'done', { ask: '旧数据删还是留？', endedAt: now - 2 * H }),
    job('失败单', 'failed', { endedAt: now - 3 * H }),
    job('冲突单', 'conflict', { endedAt: now - 4 * H }),
    job('看过了', 'failed', { ack: true }), job('太早了', 'failed', { endedAt: now - 80 * H }), job('流程里的', 'failed', { pipe: 'r1' }),
  ];
  const write = (list) => fs.writeFileSync(path.join(dir, 'flow', 'jobs.json'), JSON.stringify(list));
  const brief = require('../brief.js')({ CONF_DIR: dir, HOME: dir, now: () => now });
  write(rows);
  const text = await brief.compose();
  assert.match(text, /等你处理：2 单等批准、1 单合并冲突、1 单停手等你拍板；/);
  assert.match(text, /先看：「问题单」停手问你：旧数据删还是留？、「失败单」失败、「冲突单」合并冲突、「大改」等批准，改了 1 个文件 320 行、「小改」等批准，改了 1 个文件 3 行；/);
  assert.doesNotMatch(text, /看过了|太早了|流程里的/);
  write([...rows, job('再一单', 'awaiting')]);
  assert.match(await brief.compose(), /，另有 1 单；/);
  write([job('做完', 'done')]);
  assert.doesNotMatch(await brief.compose(), /先看|等你处理/);
});

// 走真实的派单 → 节点交回 → 批准接口
async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-')), conf = path.join(home, 'conf');
  const sign = testWindow(conf);
  const f = flow({ HOME: home, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  t.after(() => { f._t.saveNow(); fs.rmSync(home, { recursive: true, force: true }); });
  const call = (route, body, source = 'console', query = {}) => f.handle(route, body ? 'POST' : 'GET', new URLSearchParams(query), () => body, source);
  const post = (route, body) => f.nodes.handle('demo', '/node/' + route, body);
  assert.equal((await call('/flow/nodes', sign({ action: 'add', name: 'demo' })))[0], 200);
  await post('hello', { v: 1, node: 'demo', version: 'test', platform: 'linux', concurrency: 1, requiresApproval: false,
    projects: [{ id: 'repo', label: '项目', path: '/display' }], executors: [{ id: 'cursor', models: ['test'] }] });
  const dispatch = (args) => call('/flow/jobs', { node: 'demo', project: 'repo', executor: 'cursor', model: 'test', prompt: '改动', mode: 'write', pre_review: false, ...args });
  const run = async (args, change) => {
    const [code, data] = await dispatch(args); assert.equal(code, 200, data.error);
    const spec = (await post('poll', { v: 1, running: [] })).jobs[0];
    const { patch, sha256, patchSize, ...base } = fixtureResult(spec);
    await post('result', { ...base, files: [], ...change });
    return { id: data.id, spec, d: (await call('/flow/job', null, 'console', { id: data.id }))[1] };
  };
  return { sign, call, post, dispatch, run };
}
const edit = (file, lines) => {
  const patch = Buffer.from(`diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines} @@\n${'+x\n'.repeat(lines)}`);
  return { files: [{ st: 'A', path: file, add: lines, del: 0, bin: false }], patch: patch.toString('base64'),
    sha256: createHash('sha256').update(patch).digest('hex'), patchSize: patch.length };
};

test('碰了禁改路径：窗口签名也批不了，返工沿用限制，改回原样后放行', async (t) => {
  const a = await setup(t);
  const [bad, why] = await a.dispatch({ forbidPaths: ['../x'] });
  assert.equal(bad, 400); assert.match(why.error, /禁改路径/);
  const { id, spec, d } = await a.run({ forbidPaths: ['./keep/'], maxDiffLines: 50 }, edit('keep/a.txt', 2));
  assert.match(spec.prompt, /需要你拍板：/); assert.match(spec.prompt, /不超过 50 行/); assert.match(spec.prompt, /：keep。/);
  assert.equal(d.status, 'awaiting'); assert.equal(d.hardBlock, true); assert.equal(d.windowCanApprove, false);
  assert.match(d.hardBlockWhy, /禁止改的路径：keep\/a\.txt/); assert.ok(d.risk.includes(d.hardBlockWhy));
  for (const [body, source] of [[a.sign({ id, action: 'approve', sha256: d.sha256 }), 'console'], [{ id, action: 'approve', sha256: d.sha256 }, 'mcp']])
    assert.equal((await a.call('/flow/action', body, source))[0], 403);
  const [code, next] = await a.call('/flow/action', { id, action: 'rework', note: '把 keep 改回原样' });
  assert.equal(code, 200, next.error);
  const spec2 = (await a.post('poll', { v: 1, running: [] })).jobs[0];
  await a.post('result', { ...fixtureResult(spec2), ...edit('src/a.txt', 2) });
  const d2 = (await a.call('/flow/job', null, 'console', { id: next.id }))[1];
  assert.deepEqual(d2.forbidPaths, ['keep']); assert.equal(d2.maxDiffLines, 50);
  assert.equal(d2.hardBlock, undefined); assert.equal(d2.windowCanApprove, true);
});

test('超行数：主控批不了，窗口核对后可以批', async (t) => {
  const a = await setup(t);
  const { id, d } = await a.run({ maxDiffLines: 3 }, edit('src/a.txt', 4));
  assert.ok(d.risk.includes('改动行数超预算（实际 4 / 上限 3）')); assert.equal(d.windowCanApprove, true);
  assert.equal((await a.call('/flow/action', { id, action: 'approve', sha256: d.sha256 }, 'mcp'))[0], 403);
  assert.equal((await a.call('/flow/action', a.sign({ id, action: 'approve', sha256: d.sha256 })))[0], 200);
});

test('停手提问没改文件：进「需要你处理」，点知道了消掉，重做时把上次的回复带上', async (t) => {
  const a = await setup(t);
  const { id, d } = await a.run({}, { answer: '试过 A，数据对不上。\n需要你拍板：旧数据删还是留？' });
  assert.equal(d.status, 'done'); assert.equal(d.ask, '旧数据删还是留？');
  const needs = async () => (await a.call('/flow/summary'))[1].needs.filter((n) => n.id === id);
  assert.deepEqual((await needs()).map((n) => [n.kind, n.why]), [['ask', '旧数据删还是留？']]);
  assert.equal((await a.call('/flow/action', { id, action: 'ack' }))[0], 200);
  assert.deepEqual(await needs(), []);
  const [code, next] = await a.call('/flow/action', { id, action: 'retry', note: '留着' });
  assert.equal(code, 200, next.error);
  const prompt = (await a.post('poll', { v: 1, running: [] })).jobs[0].prompt;
  assert.match(prompt, /补充要求：留着/); assert.match(prompt, /旧数据删还是留？/);
});
