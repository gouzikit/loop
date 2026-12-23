'use strict';
// 断线后执行者说在重连、却一直没人回话（12-23 实例：Codex 停在「正在重连 1/5」四分多钟）：回环关掉它重开，续上同一个会话。
// 事件字段照真程序连本机假服务的实录（Claude Code 2.1.354、codex 0.180）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCodeDriver } = require('../code-driver.js');

function setup(t, name, body) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-relink-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  const file = path.join(dir, name + '.js'), log = path.join(dir, 'log.jsonl');
  fs.writeFileSync(file, `const fs = require('fs'), LOG = ${JSON.stringify(log)};
const nth = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\\n').filter((l) => l.includes('"start"')).length + 1 : 1;
const note = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + '\\n');
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
note({ start: nth, argv: process.argv.slice(2) });
${body}`);
  const seen = { acts: [], texts: [], sys: [], sids: [], ends: [] };
  const on = {
    onActivity: (_s, label) => seen.acts.push(label), onText: (x) => seen.texts.push(x), onSys: (x) => seen.sys.push(x),
    onSid: (x) => seen.sids.push(x), onStepEnd: (id) => seen.ends.push(id), async requestApproval() { return { decision: 'reject' }; },
  };
  return { dir, file, seen, on, log: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}
const NOTE = '连接断了一直没有回应，已经重新连上接着做。';

const CLAUDE = (rest) => `
let said = '';
process.stdin.on('data', (d) => { said += d; }).on('end', () => {
  note({ said });
  emit({ type: 'system', subtype: 'init', session_id: 'sid-1', model: 'claude-sonnet-5-6', tools: [] });
  ${rest}
});
setInterval(() => {}, 1000);`;
const RETRY = "emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 10, error_status: null, error: 'unknown', session_id: 'sid-1' });";
const ANSWER = "emit({ type: 'assistant', message: { content: [{ type: 'text', text: '接上了' }] } }); emit({ type: 'result', session_id: 'sid-1', total_cost_usd: 0.2 }); setTimeout(() => process.exit(0), 50);";
function claude(t, rest, { partial = true, stallMs = 400 } = {}) {
  const x = setup(t, 'claude', CLAUDE(rest));
  const driver = createCodeDriver({ bins: { claude: { cmd: process.execPath, args: [x.file] } }, cliCaps: { claude: { supportsPartial: partial } }, stallMs });
  t.after(() => driver.close());
  x.run = {};
  x.turn = (o) => driver.runClaudeTurn({ sessionId: 's', turnN: 1, executor: 'claude', cwd: x.dir, run: x.run, promptText: '原来的问题', permMode: 'ask', permCap: { native: 'default' }, ...x.on, ...o });
  return x;
}

test('Claude：重连时显示第几次；一直没人回话就重开续上同一个会话，不算失败，花费合起来算', async (t) => {
  const x = claude(t, `if (nth === 1) { emit({ type: 'result', session_id: 'sid-1', total_cost_usd: 0 }); ${RETRY} } else { ${ANSWER} }`);
  const r = await x.turn();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Math.abs(r.cost - 0.2) < 1e-9);
  assert.ok(x.seen.acts.includes('连接断了，正在重连 1/10'), x.seen.acts.join('|'));
  assert.deepEqual(x.seen.sys, [NOTE]);
  assert.deepEqual(x.seen.texts, ['接上了']);
  const [a, , b, said] = x.log();
  assert.ok(a.argv.includes('--include-partial-messages') && !a.argv.includes('--resume'));
  assert.equal(b.argv[b.argv.indexOf('--resume') + 1], 'sid-1');
  assert.match(said.said, /接着上一条消息没做完的继续做/);
});

test('Claude：真连上了就不重开，哪怕后面想很久；服务忙说清楚是服务忙', async (t) => {
  const busy = RETRY.replace('error_status: null', 'error_status: 529');
  const x = claude(t, `${busy} setTimeout(() => emit({ type: 'stream_event', event: { type: 'message_start' } }), 60); setTimeout(() => { ${ANSWER} }, 1200);`);
  assert.equal((await x.turn()).ok, true);
  assert.ok(x.seen.acts.includes('服务忙（529），正在重试 1/10'));
  assert.ok(x.seen.acts.includes('思考中'), '连上以后不能还写着在重试');
  assert.deepEqual(x.seen.sys, []);
  assert.equal(x.log().filter((l) => l.start).length, 1);
});

test('Claude：断得太早会话还没存下，就把原话再发一次；最多重开 3 次；用户停了就停', async (t) => {
  const early = claude(t, `if (nth === 1) { ${RETRY} } else if (nth === 2) { emit({ type: 'result', is_error: true, session_id: 'sid-1', result: 'No conversation found with session ID: sid-1' }); setTimeout(() => process.exit(1), 50); } else { ${ANSWER} }`);
  assert.equal((await early.turn()).ok, true);
  assert.equal(early.log().at(-1).said, '原来的问题');

  const never = claude(t, `${RETRY} if (nth === 4) setTimeout(() => { ${ANSWER} }, 1200);`, { stallMs: 150 });
  assert.equal((await never.turn()).ok, true);
  assert.equal(never.log().filter((l) => l.start).length, 4, '第 4 次起不再重开，交给它自己');

  const stop = claude(t, RETRY, { stallMs: 60000 });
  const turn = stop.turn();
  while (!stop.seen.acts.some((a) => a.startsWith('连接断了'))) await new Promise((r) => setTimeout(r, 20));
  stop.run.stopped = true; stop.run.proc.kill();
  const r = await turn;
  assert.deepEqual([r.ok, r.failed], [false, false]);
  assert.deepEqual(stop.seen.sys, []);
});

const CODEX = (turn) => `
const n = (method, params) => emit({ jsonrpc: '2.0', method, params: { threadId: 't1', ...params } });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l); note(m);
  if (m.id === undefined) return;
  emit({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 't1' }, turn: { id: 'u' + nth } } });
  if (m.method === 'turn/start') { ${turn} }
}).on('close', () => process.exit(0));`;
const LOST = "n('error', { error: { message: 'Reconnecting... 1/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }, willRetry: true });";
const DONE = "n('item/completed', { item: { type: 'agentMessage', id: 'm', text: '接上了' } }); n('turn/completed', { turn: { id: 'u' + nth, status: 'completed' } });";
function codex(t, turn, stallMs = 400) {
  const keep = setInterval(() => {}, 60000); t.after(() => clearInterval(keep));
  const x = setup(t, 'codex', CODEX(turn));
  const driver = createCodeDriver({ bins: { codex: process.execPath }, execFileSync: () => '1.0.0', stallMs,
    spawn: (_exe, _args, o) => cp.spawn(process.execPath, [x.file], { ...o, shell: false }) });
  t.after(() => driver.close());
  x.turn = () => driver.runCodexTurn({ sessionId: 's', turnN: 1, executor: 'codex', cwd: x.dir, run: {}, promptText: '原来的问题', permMode: 'ask', permCap: { native: 'untrusted', sandbox: 'read-only' }, ...x.on });
  return x;
}

test('Codex：停在正在重连不动就重开，续上同一条线程接着做', async (t) => {
  const x = codex(t, `if (nth === 1) { n('item/agentMessage/delta', { delta: '半句' }); ${LOST} } else { ${DONE} }`);
  const r = await x.turn();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(x.seen.acts.includes('连接断了，正在重连 1/5'));
  assert.deepEqual(x.seen.sys, [NOTE]);
  assert.deepEqual(x.seen.texts, ['接上了'], '断线前的半句不留');
  const again = x.log().filter((l) => l.method === 'thread/resume' || l.method === 'turn/start');
  assert.deepEqual(again.map((l) => l.method), ['turn/start', 'thread/resume', 'turn/start']);
  assert.equal(again[1].params.threadId, 't1');
  assert.match(again[2].params.input[0].text, /接着上一条消息没做完的继续做/);
});

test('Codex：重连上了、或有命令还在跑，都不重开；最多重开 3 次', async (t) => {
  const ok = codex(t, `${LOST} setTimeout(() => n('item/started', { item: { type: 'reasoning', id: 'r' } }), 60); setTimeout(() => { ${DONE} }, 1200);`);
  assert.equal((await ok.turn()).ok, true);
  assert.equal(ok.log().filter((l) => l.start).length, 1);
  const busy = codex(t, `n('item/started', { item: { type: 'commandExecution', id: 'c', command: 'sleep' } }); ${LOST} setTimeout(() => { n('item/completed', { item: { type: 'commandExecution', id: 'c', status: 'completed' } }); ${DONE} }, 1200);`);
  assert.equal((await busy.turn()).ok, true);
  assert.equal(busy.log().filter((l) => l.start).length, 1);
  const never = codex(t, `${LOST} if (nth === 4) setTimeout(() => { ${DONE} }, 900);`, 150);
  assert.equal((await never.turn()).ok, true);
  assert.equal(never.log().filter((l) => l.start).length, 4);
});

test('反重力：很久没动静说一句，不替它重开；有动静就改回来；命令还在跑不说', async (t) => {
  const x = setup(t, 'agy', `
const up = (update) => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'a1', update } });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l); note(m);
  if (m.id === undefined) return;
  if (m.method !== 'session/prompt') { emit({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, sessionId: 'a1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } }); return; }
  up({ sessionUpdate: 'tool_call', toolCallId: 'c', name: 'run_command', kind: 'execute' });
  setTimeout(() => { note({ mark: 'tool-done' }); up({ sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' }); }, 900);
  setTimeout(() => { up({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } }); emit({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); }, 2000);
}).on('close', () => process.exit(0));`);
  const driver = createCodeDriver({ bins: { agy: process.execPath }, stallMs: 300, spawn: (_e, _a, o) => cp.spawn(process.execPath, [x.file], { ...o, shell: false }) });
  t.after(() => driver.close());
  let ended = false;
  const r = await driver.runAcpTurn({ sessionId: 's', turnN: 1, executor: 'agy', cwd: x.dir, run: {}, promptText: 'hi', permMode: 'default', permCap: { native: 'default' }, ...x.on,
    onStepEnd: () => { ended = true; },
    onActivity: (_s, label) => { if (/没回应/.test(label)) assert.equal(ended, true, '命令还在跑不该说'); x.seen.acts.push(label); } });
  assert.equal(r.ok, true, JSON.stringify(r));
  const i = x.seen.acts.findIndex((a) => /没回应.*它会自己重连/.test(a));
  assert.ok(i >= 0, x.seen.acts.join('|'));
  assert.equal(x.seen.acts[i + 1], '思考中');
  assert.equal(x.log().filter((l) => l.start).length, 1);
});
