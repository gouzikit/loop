'use strict';
// 反重力蜂群（/swarm）进度：工人的动静不走 ACP 主流，只落在协调者会话目录的 swarm/ 下。
// 夹具是本机 agy 1.6.1 的实录（12-20，「写 hello.txt 再核对」：writer + verifier 两个工人）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), os = require('node:os'), fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { createSwarmReader, createSubagentReader, isDone } = require('../agy-swarm.js');
const { createCodeDriver, stepExtras } = require('../code-driver');

const FIX = path.join(__dirname, 'fixtures/agy-swarm');
const BOARD = fs.readFileSync(path.join(FIX, 'board.jsonl'), 'utf8').trim().split('\n');

function home(t) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-swarm-'));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  return h;
}
const swarmDir = (h, sid) => path.join(h, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'swarm');
// 成员表里两个工人的会话号（实录）：它们各自的 transcript 在 brain/<会话号>/ 下
const CONV = { writer: 'd2241230-8143-4610-a6ff-abe40eb3e946', verifier: 'f9b62960-3b2b-43c7-9040-ab161d53549d' };
function lay(h, sid, boardLines = [], { convs = true } = {}) {
  const d = swarmDir(h, sid);
  fs.mkdirSync(d, { recursive: true });
  for (const f of ['members.json', 'plan.json']) fs.copyFileSync(path.join(FIX, f), path.join(d, f));
  if (convs) for (const [name, id] of Object.entries(CONV)) {
    const logs = path.join(h, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.copyFileSync(path.join(FIX, name + '.transcript.jsonl'), path.join(logs, 'transcript.jsonl'));
  }
  fs.writeFileSync(path.join(d, 'board.jsonl'), boardLines.map((l) => l + '\n').join(''));
  return d;
}

test('读实录：标题、两个工人和任务；协调者的留言不报；[done] 认得出（含「@谁 [done]」）', (t) => {
  const h = home(t);
  const r = createSwarmReader({ home: h, sid: 'sw-1' }); // 开读时目录还没有：之后写的都算这一轮
  assert.deepEqual(r.read(), { title: '', workers: [], posts: [], tools: [] });
  const d = lay(h, 'sw-1', BOARD.slice(0, 2));
  const a = r.read();
  assert.equal(a.title, 'Write and verify hello.txt');
  assert.deepEqual(a.workers, [
    { name: 'verifier', task: 'Verify hello.txt and post OK or fix' },
    { name: 'writer', task: "Write hello.txt containing 'hello'" },
  ]);
  assert.deepEqual(a.posts, [], '前两条是协调者派活的说明（主流里已有 swarm add 步骤）');
  // 工人自己的工具调用：参数解一层 JSON；碰留言板的（post_message / swarm_wait / read_board）不单列
  assert.deepEqual(a.tools.map((x) => [x.agent, x.key, x.name, x.args.Path]), [
    ['verifier', '5-1', 'read_file', 'C:\\work\\swarm-cwd\\hello.txt'],
    ['writer', '1-0', 'write_file', 'C:\\work\\swarm-cwd\\hello.txt'],
  ]);
  // 写到一半的行先不读，写完再读
  const half = BOARD[2].slice(0, 30);
  fs.appendFileSync(path.join(d, 'board.jsonl'), half);
  assert.deepEqual(r.read(), { title: '', workers: [], posts: [], tools: [] });
  fs.appendFileSync(path.join(d, 'board.jsonl'), BOARD[2].slice(30) + '\n' + BOARD.slice(3).join('\n') + '\n');
  const b = r.read();
  assert.deepEqual(b.posts, [
    { seq: 3, agent: 'writer', text: '@verifier [done] hello.txt written', done: true },
    { seq: 4, agent: 'verifier', text: '@coordinator [done] OK', done: true },
  ]);
  assert.deepEqual(r.read(), { title: '', workers: [], posts: [], tools: [] }, '读过的不再报');
  assert.ok(isDone('[done] x') && isDone('@a [done] y') && !isDone('not[done]') && !isDone('done'));
});

test('开读时板上已有的算上一轮的旧账；会话号不像样不读；链接出去的目录不读', (t) => {
  const h = home(t);
  const d = lay(h, 'sw-2', BOARD);
  const r = createSwarmReader({ home: h, sid: 'sw-2' });
  const a = r.read();
  assert.equal(a.workers.length, 2);
  assert.deepEqual(a.posts, []);
  fs.appendFileSync(path.join(d, 'board.jsonl'), JSON.stringify({ seq: 6, agent: 'writer', text: '又改了一版' }) + '\n');
  assert.deepEqual(r.read().posts.map((p) => p.text), ['又改了一版']);

  assert.deepEqual(createSwarmReader({ home: h, sid: '../sw-2' }).read(), { title: '', workers: [], posts: [], tools: [] });

  const outside = home(t);
  const real = lay(outside, 'x', BOARD);
  const brain = path.join(h, '.gemini', 'antigravity-cli', 'brain', 'sw-3', '.system_generated');
  fs.mkdirSync(brain, { recursive: true });
  try { fs.symlinkSync(real, path.join(brain, 'swarm'), 'junction'); } catch { t.diagnostic('建不了链接，跳过这一段'); return; }
  assert.deepEqual(createSwarmReader({ home: h, sid: 'sw-3' }).read(), { title: '', workers: [], posts: [], tools: [] });
});

// 假的反重力 ACP 子进程跑一轮：返回发通知 / 工具调用的手柄和收集到的步骤
async function agyTurn(t, h, sid, promptText) {
  let child;
  const driver = createCodeDriver({
    HOME: h,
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
          if (m.method === 'session/new') reply({ sessionId: sid });
          if (m.method === 'session/set_mode' || m.method === 'session/set_config_option') reply({});
        },
        end() {},
      });
      child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
      return child;
    },
  });
  // 断言半路失败时这一轮还挂着：假进程报一声退出，挂起的请求随之结束、ACP 的无响应 / 总时长计时器清掉，测试进程才退得出
  t.after(() => { child?.emit('exit', null); return driver.close(); });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-swarm-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const starts = [], ends = [], acts = [];
  const done = driver.runAcpTurn({
    sessionId: 's', turnN: 1, executor: 'agy', cwd, run: {}, promptText,
    permMode: 'ask', permCap: { native: 'default' }, requestApproval: async () => ({ decision: 'reject' }),
    onStepStart: (st) => starts.push(st), onStepEnd: (id, st) => ends.push([id, st]), onActivity: (k, s) => acts.push(s),
  });
  const writes = () => (child?.stdin.writes || []).map(JSON.parse);
  let prompt;
  for (let i = 0; i < 300 && !(prompt = writes().find((m) => m.method === 'session/prompt')); i++) await new Promise((r) => setImmediate(r));
  assert.ok(prompt, '等 session/prompt 超时');
  const upd = (update) => child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } }) + '\n');
  const call = (id, name, args) => upd({ sessionUpdate: 'tool_call', toolCallId: id, name, args, status: 'in_progress', kind: 'other', title: 'Run ' + name });
  const callDone = (id, name) => upd({ sessionUpdate: 'tool_call_update', toolCallId: id, name, status: 'completed', kind: 'other' });
  const finish = () => { child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'end_turn' } }) + '\n'); return done; };
  return { starts, ends, acts, upd, call, callDone, finish };
}

test('code-driver 反重力单轮：见到蜂群工具调用起读，成「蜂群」父步骤 → 工人 → 留言；[done] 收工人；回合结束全收', async (t) => {
  const h = home(t);
  const { starts, ends, acts, call, callDone, finish } = await agyTurn(t, h, 'sw-drv', '/swarm hi');

  call('c1', 'swarm', { action: 'title', title: 'Write and verify hello.txt' });
  const d = lay(h, 'sw-drv', BOARD.slice(0, 2), { convs: false }); // 协调者建好成员表、派活；工人还没动手
  fs.renameSync(path.join(d, 'plan.json'), path.join(d, 'plan.later')); // 实测 plan.json 比加工人晚约 5 秒
  callDone('c1', 'swarm');
  const parent = starts.find((s) => s.id === 'agy-swarm:sw-drv');
  assert.deepEqual(parent && [parent.toolName, parent.title], ['Agent', '蜂群 · Write and verify hello.txt']);
  assert.ok(!starts.some((s) => s.id.includes(':w:')), '还没有任务：工人那一步先不出（不然标题只有名字）');
  fs.renameSync(path.join(d, 'plan.later'), path.join(d, 'plan.json'));
  lay(h, 'sw-drv', BOARD.slice(0, 2)); // 工人开工：各自的 transcript 出现
  call('c1b', 'write_file', { Path: 'plan.json' });
  callDone('c1b', 'swarm');
  const writer = starts.find((s) => s.id === 'agy-swarm:sw-drv:w:writer');
  assert.deepEqual(writer && [writer.parent, writer.title], ['agy-swarm:sw-drv', "writer · Write hello.txt containing 'hello'"]);

  fs.appendFileSync(path.join(d, 'board.jsonl'), BOARD[2] + '\n'); // writer 做完
  call('c2', 'read_board', { since: 2 });
  callDone('c2', 'read_board');
  const post = starts.find((s) => s.toolName === 'agent_reply');
  assert.deepEqual(post && [post.parent, post.title], ['agy-swarm:sw-drv:w:writer', 'writer：@verifier [done] hello.txt written']);
  assert.deepEqual(stepExtras('other', post.input), { detail: '@verifier [done] hello.txt written' });
  assert.ok(ends.some(([id, st]) => id === 'agy-swarm:sw-drv:w:writer' && st === 'done'), '[done] 收工人那一步');
  assert.ok(!ends.some(([id]) => id === 'agy-swarm:sw-drv:w:verifier'));
  assert.ok(acts.some((s) => /^蜂群：writer /.test(s)));
  // 工人自己的工具调用挂在它底下，文件路径进 input.path
  const wf = starts.find((s) => s.toolName === 'write_file' && s.parent);
  assert.deepEqual(wf && [wf.parent, wf.title, path.win32.basename(wf.input.path)], ['agy-swarm:sw-drv:w:writer', 'write_file hello.txt', 'hello.txt']);
  assert.ok(/^agy-swarm:sw-drv:t\d+:1-0$/.test(wf.id) && wf.id.length <= 120);
  assert.equal(starts.find((s) => s.toolName === 'read_file')?.parent, 'agy-swarm:sw-drv:w:verifier');
  assert.ok(!starts.some((s) => ['post_message', 'swarm_wait', 'read_board'].includes(s.toolName) && s.parent), '碰留言板的不单列');

  fs.appendFileSync(path.join(d, 'board.jsonl'), BOARD.slice(3).join('\n') + '\n'); // verifier 做完、协调者收尾（不报）
  const res = await finish();
  assert.equal(res.ok, true);
  assert.deepEqual(starts.filter((s) => s.toolName === 'agent_reply').map((s) => s.title), ['writer：@verifier [done] hello.txt written', 'verifier：@coordinator [done] OK']);
  const swarmEnds = ends.filter(([id]) => id === 'agy-swarm:sw-drv' || id.includes(':w:'));
  assert.deepEqual(swarmEnds.map(([id, st]) => [id.replace('agy-swarm:sw-drv', ''), st]), [[':w:writer', 'done'], [':w:verifier', 'done'], ['', 'done']]);
  // 没跑蜂群的回合一个字都不读
  assert.equal(starts.filter((s) => s.id === 'agy-swarm:sw-drv').length, 1);
});

// /teamwork 实录（agy 1.6.1，12-20）：主代理 invoke_subagent 起「Teamwork Coordinator」，它再派「Task Interviewer」访谈
const TW = { main: 'tw-main', coord: 'ceb092bb-b242-4d46-bb70-5485416358d0', interviewer: '44079a0f-c054-4496-8795-35e0c3bf4233' };
function layTeam(h, { interviewer = true } = {}) {
  const brain = path.join(h, '.gemini', 'antigravity-cli', 'brain');
  const reg = (parent, conv, json) => {
    const d = path.join(brain, parent, '.system_generated', 'subagents');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, conv + '.json'), json);
  };
  reg(TW.main, TW.coord, fs.readFileSync(path.join(FIX, 'teamwork-subagent.json'), 'utf8'));
  const logs = path.join(brain, TW.coord, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.copyFileSync(path.join(FIX, 'teamwork.transcript.jsonl'), path.join(logs, 'transcript.jsonl'));
  if (interviewer) reg(TW.coord, TW.interviewer, JSON.stringify({ conversationId: TW.interviewer, subagentDescriptor: { typeName: 'teamwork_interviewer', role: 'Task Interviewer' }, state: 'SUBAGENT_STATE_ALIVE' }));
  // 蜂群工人也登记在这里，归蜂群读取器管
  reg(TW.main, 'c9ecdec6-be6c-4ff7-b8e1-917cb85943eb', JSON.stringify({ conversationId: 'c9ecdec6-be6c-4ff7-b8e1-917cb85943eb', subagentDescriptor: { typeName: 'worker', role: 'Swarm Worker (writer)' } }));
}

test('子代理（/teamwork）：登记的子代理和它的工具调用；再派的挂在它底下；蜂群工人和开读前的不报', (t) => {
  const h = home(t);
  const r = createSubagentReader({ home: h, sid: TW.main });
  assert.deepEqual(r.read(), { agents: [], tools: [] });
  layTeam(h, { interviewer: false });
  const a = r.read();
  assert.deepEqual(a.agents, [{ conv: TW.coord, parent: '', typeName: 'teamwork', role: 'Teamwork Coordinator' }]);
  // send_message 是给用户的话（主代理会转述），不单列
  assert.deepEqual(a.tools.map((x) => [x.conv, x.key, x.name]), [[TW.coord, '3-0', 'write_file'], [TW.coord, '3-1', 'invoke_subagent']]);
  layTeam(h);
  assert.deepEqual(r.read().agents, [{ conv: TW.interviewer, parent: TW.coord, typeName: 'teamwork_interviewer', role: 'Task Interviewer' }]);
  assert.deepEqual(r.read(), { agents: [], tools: [] });
  // 开读前就登记了的（之前几轮派的）不报
  assert.deepEqual(createSubagentReader({ home: h, sid: TW.main }).read(), { agents: [], tools: [] });
  // 登记文件名和里面的会话号对不上：不认
  const bad = home(t);
  const d = path.join(bad, '.gemini', 'antigravity-cli', 'brain', 'x1', '.system_generated', 'subagents');
  const r2 = createSubagentReader({ home: bad, sid: 'x1' });
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'aaaa.json'), JSON.stringify({ conversationId: '../x1', subagentDescriptor: {} }));
  assert.deepEqual(r2.read(), { agents: [], tools: [] });
});

test('code-driver：见到 invoke_subagent 起读子代理，「子代理 · 角色」一步，工具调用和再派的挂在底下，回合结束收', async (t) => {
  const h = home(t);
  const { starts, ends, call, callDone, finish } = await agyTurn(t, h, TW.main, '/teamwork hi');
  call('m1', 'invoke_subagent', { Role: 'Teamwork Coordinator', TypeName: 'teamwork' });
  layTeam(h);
  callDone('m1', 'invoke_subagent');
  const coord = starts.find((s) => s.title === '子代理 · Teamwork Coordinator');
  assert.ok(coord && coord.toolName === 'Agent' && !coord.parent);
  const inter = starts.find((s) => s.title === '子代理 · Task Interviewer');
  assert.equal(inter?.parent, coord.id);
  const wf = starts.find((s) => s.toolName === 'write_file');
  assert.equal(wf?.parent, coord.id);
  assert.match(wf.title, /^write_file \S+/);
  assert.ok(!starts.some((s) => s.toolName === 'send_message'));
  assert.ok(!starts.some((s) => /Swarm Worker/.test(s.title)), '蜂群工人不当子代理报');
  const res = await finish();
  assert.equal(res.ok, true);
  assert.deepEqual(ends.filter(([id]) => id === coord.id || id === inter.id).map(([, st]) => st), ['done', 'done']);
});
