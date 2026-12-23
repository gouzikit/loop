'use strict';
// Codex 多代理（multi_agent 默认开）：子代理是同一 app-server 连接上的另一条线程。
// 夹具是本机 codex-cli 0.177.3 的实录（线程号换成 thr-main / thr-sub）：子代理的 turn/completed 比主线程早到，
// 不能把主回合提前结束；子代理的回答（391）不进主对话；子代理成一个父步骤，它的工具步骤收在底下。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { createCodeDriver } = require('../code-driver');

const rows = fs.readFileSync(path.join(__dirname, 'fixtures/codex-multi-agent.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);

async function replay(t, events) {
  let child, lastMainDone = false, closedEarly = false;
  const driver = createCodeDriver({
    bins: { codex: process.execPath },
    execFileSync: () => '1.0.0',
    spawn() {
      const stdin = Object.assign(new EventEmitter(), {
        writes: [],
        write(s) {
          this.writes.push(s);
          const m = JSON.parse(s);
          const reply = (result) => setImmediate(() => child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n'));
          if (m.method === 'initialize') reply({});
          if (m.method === 'thread/start') reply({ thread: { id: 'thr-main', model: 'gpt-6.2-astra' } });
          if (m.method === 'turn/start') reply({ turn: { id: rows.find((r) => r.method === 'turn/started').params.turn.id } });
        },
        end() { if (!lastMainDone) closedEarly = true; },
      });
      child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
      return child;
    },
  });
  t.after(() => driver.close());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-ma-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const texts = [], starts = [], ends = [], ctxs = [];
  let settled = false;
  const turn = driver.runCodexTurn({
    sessionId: 's', turnN: 1, executor: 'codex', cwd, run: {}, promptText: 'hi',
    permMode: 'auto', permCap: { native: 'on-request', sandbox: 'workspace-write', sandboxPolicyType: 'workspaceWrite' },
    requestApproval: async () => ({ decision: 'reject' }),
    onText: (s) => texts.push(s),
    onContext: (p) => ctxs.push(p),
    onStepStart: (st) => starts.push(st),
    onStepEnd: (id, status) => ends.push([id, status]),
  }).then((r) => { settled = true; assert.ok(lastMainDone, '主线程 turn/completed 之前就结束了本轮'); return r; });
  for (let i = 0; i < 400 && !child?.stdin.writes.some((s) => JSON.parse(s).method === 'turn/start'); i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  for (const ev of events) {
    if (settled) break;
    if (ev.method === 'turn/completed' && ev.params.threadId === 'thr-main') lastMainDone = true;
    child.stdout.emit('data', JSON.stringify(ev) + '\n');
    await new Promise((r) => setImmediate(r));
  }
  const keep = setInterval(() => {}, 60000); // 假子进程没有真句柄，事件循环会提前空掉
  try { const res = await turn; assert.ok(!closedEarly, '主线程还没结束就关了 app-server'); return { res, texts, starts, ends, ctxs }; } finally { clearInterval(keep); }
}

test('实录：子代理先结束不提前收主回合；它的回答不进主对话；成「子代理」父步骤', async (t) => {
  const { res, texts, starts, ends } = await replay(t, rows);
  assert.equal(res.ok, true);
  assert.ok(texts.some((s) => /sub-agent answered 391/.test(s)), '主代理最后的回答要收到');
  assert.ok(!texts.includes('391'), '子代理写给主代理的话不进主对话');
  const agent = starts.find((s) => s.id === 'codex-agent:thr-sub');
  assert.deepEqual(agent && { toolName: agent.toolName, title: agent.title }, { toolName: 'Agent', title: '子代理 /root/math · gpt-6.2-astra' });
  assert.deepEqual(ends.filter(([id]) => id === 'codex-agent:thr-sub'), [['codex-agent:thr-sub', 'done']]);
  // 子代理的回答挂在它底下当一步，点开看全文（stepExtras 存成 detail）
  const reply = starts.find((s) => s.toolName === 'agent_reply');
  assert.deepEqual(reply && [reply.parent, reply.title, reply.input.reply], ['codex-agent:thr-sub', '子代理的回答', '391']);
  assert.deepEqual(require('../code-driver').stepExtras('other', reply.input), { detail: '391' });
  // subAgentActivity / collabAgentToolCall 自己的 id 不当普通步骤收尾
  assert.ok(!ends.some(([id]) => /^call_|^subagent-/.test(id)));
});

test('子代理线程里的命令收到父步骤底下；派出子代理的调用（v2 写法）也能补父步骤、按状态收尾', async (t) => {
  const subCmd = (phase, status) => ({ jsonrpc: '2.0', method: 'item/' + phase,
    params: { threadId: 'thr-sub', turnId: 'x', item: { type: 'commandExecution', id: 'sub-cmd-1', command: 'node -v', status, aggregatedOutput: 'v22' } } });
  const at = rows.findIndex((r) => r.params.threadId === 'thr-sub' && r.params.item?.type === 'agentMessage');
  const withCmd = [...rows.slice(0, at), subCmd('started', 'inProgress'), subCmd('completed', 'completed'), ...rows.slice(at)];
  const a = await replay(t, withCmd);
  assert.equal(a.starts.find((s) => s.id === 'sub-cmd-1').parent, 'codex-agent:thr-sub');
  assert.ok(a.ends.some(([id, st]) => id === 'sub-cmd-1' && st === 'done'));

  // v2：没有 subAgentActivity，只有 collabAgentToolCall spawnAgent / wait 带 agentsStates
  const main = (phase, item) => ({ jsonrpc: '2.0', method: 'item/' + phase, params: { threadId: 'thr-main', turnId: 'u', item } });
  const spawn = { type: 'collabAgentToolCall', id: 'c1', tool: 'spawnAgent', status: 'completed', senderThreadId: 'thr-main', receiverThreadIds: ['thr-v2'], model: 'gpt-x', agentsStates: { 'thr-v2': { status: 'running', message: null } } };
  const wait = { type: 'collabAgentToolCall', id: 'c2', tool: 'wait', status: 'completed', senderThreadId: 'thr-main', receiverThreadIds: ['thr-v2'], agentsStates: { 'thr-v2': { status: 'errored', message: 'boom' } } };
  const b = await replay(t, [main('started', { ...spawn, status: 'inProgress' }), main('completed', spawn), main('started', { ...wait, status: 'inProgress' }), main('completed', wait),
    { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-v2', turn: { id: 'v', status: 'completed' } } },
    main('completed', { type: 'agentMessage', id: 'm', text: '完成' }),
    { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-main', turn: { id: 'u', status: 'completed' } } }]);
  assert.equal(b.starts.find((s) => s.id === 'codex-agent:thr-v2').title, '子代理 thr-v2 · gpt-x');
  assert.deepEqual(b.ends.filter(([id]) => id.startsWith('codex-agent:')), [['codex-agent:thr-v2', 'error']]);
  assert.deepEqual(b.texts, ['完成']);
});

test('Codex 上下文：按最近一次请求算，不拿整条线程的累计；缓存和思考不重复加；子代理的不算进主会话', async (t) => {
  const { ctxs } = await replay(t, rows);
  const used = ctxs.filter((p) => p.ctx).map((p) => p.ctx);
  assert.deepEqual(used.slice(0, 3), [14293, 14422, 14463]);
  const first = ctxs.find((p) => p.ctx);
  assert.equal(first.ctxMax, 258400);
  assert.deepEqual(first.ctxByType, { input: 14238 - 12032, cacheRead: 12032, output: 55, thinking: 0 });
  for (const p of ctxs.filter((x) => x.ctx)) assert.equal(Object.values(p.ctxByType).reduce((a, b) => a + b, 0), p.ctx, '分项加起来就是合计');
});
