'use strict';
// 反重力 ask_question（ACP elicitation/create 表单）→ 会话提问卡 → 回答认回选项 const
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { toForm, toContent } = require('../acp-elicitation.js');
const { open } = require('../acp-client.js');
const { createCodeDriver } = require('../code-driver.js');

const FIXTURE = 'agy-ask-question';
const rows = fs.readFileSync(path.join(__dirname, 'fixtures/acp', FIXTURE + '.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
const real = rows.find((r) => r.method === 'elicitation/create'); // 反重力 1.6.1 实录
const agent = path.join(__dirname, 'helpers/acp-agent.js');

test('实录表单：qN 成题、qN_other 并进「其他」，单选 / 多选认对', () => {
  const form = toForm(real.params);
  assert.deepEqual(form.questions, [
    { id: 'q1', header: '', question: 'Which color do you prefer?', multiSelect: false,
      options: ['red', 'blue', 'green'].map((label) => ({ label, description: '' })) },
    { id: 'q2', header: '', question: 'Which fruits do you like?', multiSelect: true,
      options: ['apple', 'pear', 'kiwi'].map((label) => ({ label, description: '' })) },
  ]);
  assert.deepEqual(form.fields.map((f) => f.other), ['q1_other', 'q2_other']);
});

test('回答认回 const；自己填的进 qN_other；没答的题不填', () => {
  const form = toForm(real.params);
  assert.deepEqual(toContent(form, { q1: 'blue', q2: ['apple', 'kiwi'] }), { q1: '2', q2: ['1', '3'] });
  assert.deepEqual(toContent(form, { q1: '紫色', q2: ['pear', '芒果', 'pear'] }), { q1_other: '紫色', q2: ['2'], q2_other: '芒果' });
  assert.deepEqual(toContent(form, { q1: '  ' }), {});
  assert.deepEqual(toContent(form, {}), {});
});

test('其他表单写法：enum / enumNames、是非、数字、自由文字；URL 模式和空表单不接', () => {
  const form = toForm({ message: '部署前确认', requestedSchema: { type: 'object', properties: {
    env: { type: 'string', title: '环境', enum: ['prod', 'stg'], enumNames: ['生产', '预发'] },
    go: { type: 'boolean', title: '现在部署？' },
    n: { type: 'integer', title: '副本数' },
    note: { type: 'string', description: '备注' },
  } } });
  assert.deepEqual(form.questions.map((q) => [q.id, q.question, q.options.map((o) => o.label)]), [
    ['env', '环境', ['生产', '预发']], ['go', '现在部署？', ['是', '否']], ['n', '副本数', []], ['note', '备注', []],
  ]);
  assert.deepEqual(toContent(form, { env: '预发', go: '否', n: '3', note: '先灰度' }), { env: 'stg', go: false, n: 3, note: '先灰度' });
  // 固定选项题没有 _other 字段时，认不出的自由文字不硬塞；数字题填不成数字也不填
  assert.deepEqual(toContent(form, { env: '测试', go: 'yes', n: '三' }), { go: true });
  // 只有一道没标题的题：用 message 当题面
  assert.equal(toForm({ message: '给个名字', requestedSchema: { properties: { name: { type: 'string' } } } }).questions[0].question, '给个名字');
  assert.equal(toForm({ mode: 'url', message: 'x', url: 'https://example.test' }), null);
  assert.equal(toForm({ requestedSchema: { properties: {} } }), null);
  assert.equal(toForm(null), null);
});

function client(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-elicit-')), trace = path.join(dir, 'trace');
  const c = open({ command: process.execPath, args: [agent, FIXTURE, '', trace], grace: 20, timeout: 4000, ...options });
  // 这里只测表单；关进程树（Windows 走 PowerShell，并行跑满时偶尔超时）由 acp-client 的测试管，失败不算这里的错
  t.after(async () => { await c.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { c, read: () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) };
}

test('acp-client：声明 elicitation 才接表单；回调答复 / 无回调 decline / 抛错 cancel；没声明照旧 -32601', async (t) => {
  for (const [elicitation, onElicitation, want] of [
    [true, async (p) => ({ action: 'accept', content: { q1: '2', seen: p.toolCallId } }), { action: 'accept', content: { q1: '2', seen: real.params.toolCallId } }],
    [true, async () => ({ action: 'cancel' }), { action: 'cancel' }],
    [true, undefined, { action: 'decline' }],
    [true, () => { throw Error('x'); }, { action: 'cancel' }],
  ]) {
    const { c, read } = client(t, { elicitation });
    await c.initialize();
    const { sessionId } = await c.newSession({ cwd: __dirname, mcpServers: [] });
    const r = await c.prompt(sessionId, '问我', { onElicitation });
    assert.equal(r.stopReason, 'end_turn');
    assert.deepEqual(read()[0].params.clientCapabilities.elicitation, { form: {} });
    assert.deepEqual(read().find((m) => m.id === real.id && !m.method).result, want);
    await c.close().catch(() => {});
  }
  const { c, read } = client(t, {});
  await c.initialize();
  const { sessionId } = await c.newSession({ cwd: __dirname, mcpServers: [] });
  await c.prompt(sessionId, '问我', { onElicitation: async () => ({ action: 'accept', content: {} }) });
  assert.equal(read()[0].params.clientCapabilities.elicitation, undefined);
  assert.equal(read().find((m) => m.id === real.id && !m.method).error.code, -32601);
});

test('code-driver 反重力单轮：表单转成提问卡，选项文字认回 const；取消回 cancel；没有提问卡不声明', async (t) => {
  async function turn(requestQuestion) {
    let child;
    const driver = createCodeDriver({
      bins: { agy: process.execPath },
      execFileSync: () => '1.0.0',
      spawn() {
        const stdin = Object.assign(new EventEmitter(), {
          writes: [],
          write(s) {
            this.writes.push(s);
            const m = JSON.parse(s);
            const reply = (result) => setImmediate(() => child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n'));
            if (m.method === 'initialize') reply({ protocolVersion: 1 });
            if (m.method === 'session/new') reply({ sessionId: 'a1' });
            if (m.method === 'session/set_mode' || m.method === 'session/set_config_option') reply({});
          },
          end() {},
        });
        child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
        return child;
      },
    });
    t.after(() => { child?.emit('exit', null); return driver.close(); }); // 断言失败也收住这一轮，不让 ACP 计时器把进程拖住
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-elicit-drv-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const done = driver.runAcpTurn({
      sessionId: 's', turnN: 1, executor: 'agy', cwd, run: {}, promptText: 'hi',
      permMode: 'ask', permCap: { native: 'default' }, requestApproval: async () => ({ decision: 'reject' }),
      ...(requestQuestion && { requestQuestion }),
    });
    const writes = () => (child?.stdin.writes || []).map(JSON.parse);
    const wait = async (pred) => {
      for (let i = 0; i < 200; i++) { const hit = writes().find(pred); if (hit) return hit; await new Promise((r) => setImmediate(r)); }
      throw Error('等待 ACP 写入超时');
    };
    const prompt = await wait((m) => m.method === 'session/prompt');
    const caps = writes().find((m) => m.method === 'initialize').params.clientCapabilities;
    child.stdout.emit('data', JSON.stringify({ ...real, params: { ...real.params, sessionId: 'a1' } }) + '\n');
    const answer = await wait((m) => m.id === real.id && !m.method);
    child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'end_turn' } }) + '\n');
    await done;
    return { caps, answer };
  }
  const asked = [];
  const a = await turn(async (qs) => { asked.push(qs); return { cancelled: false, answers: { q1: 'green', q2: ['pear', '自己写的'] } }; });
  assert.deepEqual(a.caps.elicitation, { form: {} });
  assert.deepEqual(asked[0].map((q) => q.id), ['q1', 'q2']);
  assert.deepEqual(a.answer.result, { action: 'accept', content: { q1: '3', q2: ['2'], q2_other: '自己写的' } });
  const b = await turn(async () => ({ cancelled: true, answers: {} }));
  assert.deepEqual(b.answer.result, { action: 'cancel' });
  const c = await turn(undefined);
  assert.equal(c.caps.elicitation, undefined);
  assert.equal(c.answer.error.code, -32601);
});
