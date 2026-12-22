'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createCodeDriver } = require('../code-driver');

function bridge(t, failFirst = false, opts) {
  t.mock.method(require('node:crypto'), 'randomBytes', n => Buffer.alloc(n, 0xab));
  let server;
  t.mock.method(require('node:http'), 'createServer', handle => {
    server = Object.assign(new EventEmitter(), {
      handle, address: () => ({ port: 3344 }), close() {}, unref() {},
      listen(port, host, ready) {
        assert.equal(host, '127.0.0.1');
        if (failFirst) { failFirst = false; this.emit('error', Error('listen failed')); }
        else ready();
      },
    });
    return server;
  });
  const driver = createCodeDriver(opts);
  t.after(() => driver.close());
  const approvals = [];
  driver.registerPermHandler('s', p => { approvals.push(p); return { behavior: 'allow' }; });
  async function post(token, ...chunks) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/code-perm', headers: { 'x-code-perm-token': token }, setTimeout() {},
    });
    const res = { setTimeout() {}, writeHead(code) { this.code = code; }, end() { this.ends = (this.ends || 0) + 1; } };
    await server.handle(req, res);
    for (const c of chunks) req.emit('data', Buffer.from(c));
    req.emit('end');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(res.ends, 1);
    return res.code;
  }
  return { driver, post, approvals, server: () => server };
}

test('权限桥按字节拒绝异常令牌，超量分块整单拒绝，不审批可解析的前缀', async t => {
  const b = bridge(t);
  await b.driver.ensurePermServer();
  const tok = 'ab'.repeat(24);
  const body = JSON.stringify({ sessionId: 's' });
  assert.equal(await b.post('é' + tok.slice(1), body), 403);
  assert.equal(await b.post('aa'.repeat(24), body), 403);
  assert.equal(await b.post(tok, body, Buffer.alloc(512 * 1024), 'more'), 413);
  assert.equal(await b.post(tok, '??'), 400);
  assert.equal(b.approvals.length, 0);
  assert.equal(await b.post(tok, body.padEnd(512 * 1024)), 200);
  assert.deepEqual(b.approvals, [{ sessionId: 's' }]);
});

test('权限桥可在启动失败后重试，只设置收包时限', async t => {
  const b = bridge(t, true);
  await assert.rejects(b.driver.ensurePermServer(), /listen failed/);
  assert.equal(await b.driver.ensurePermServer(), 'http://127.0.0.1:3344/code-perm');
  const srv = b.server();
  assert.ok(srv.headersTimeout > 0 && srv.headersTimeout <= srv.requestTimeout);
  assert.ok(srv.requestTimeout <= 60000);
  assert.ok(!srv.timeout);
});

function cli(t, cap = true) {
  const io = { killed: 0, code: 0 };
  const opts = {
    bins: { claude: process.execPath }, cliCaps: cap ? { claude: {} } : null,
    execFileSync: () => '1.0.0',
    spawn() {
      const p = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { io.killed++; },
      });
      setImmediate(() => {
        for (const d of io.out || []) p.stdout.emit('data', d);
        for (const d of io.err || []) p.stderr.emit('data', d);
        p.emit('close', io.code);
      });
      return p;
    },
  };
  io.driver = bridge(t, false, opts).driver;
  io.run = () => io.driver.runClaudeTurn({
    sessionId: 's', turnN: 1, executor: 'claude', cwd: __dirname, run: {}, promptText: 'hi',
    permMode: 'ask', permCap: { native: 'default' }, onText: s => { io.text = s; }, onSys: s => { io.message = s; },
  });
  return io;
}

const pieces = s => [...Buffer.from(s)].map(x => Buffer.of(x));
test('命令和工具探测接收跨块中文、错误行后无换行的末条 init', async t => {
  const io = cli(t, false);
  io.out = pieces('bad\r\n' + JSON.stringify({ type: 'system', subtype: 'init',
    tools: ['工具'], skills: [{ name: 'hello', description: '说明🔖' }] }));
  const r = await io.driver.probeClaudeCommands('claude', process.execPath, __dirname);
  assert.equal(r.commands[0].desc, '说明🔖');
  const tools = await io.driver.probeClaudeDefaultTools('claude', process.execPath);
  assert.deepEqual(tools.defaultTools, ['工具']);
  assert.equal(io.driver._t.activeProbeProcs.size, 0);
});

test('执行结果和报错跨块不损坏，超长行停止进程且不接收后续结果', async t => {
  const io = cli(t);
  io.out = pieces('{}\n{"type":"result","result":"执行成功💡"}');
  assert.equal((await io.run()).ok, true);
  assert.equal(io.text, '执行成功💡');
  io.code = 1;
  io.out = [];
  io.err = pieces('操作失败❌');
  assert.equal((await io.run()).errText, '操作失败❌');
  io.err = []; io.code = 0; io.text = null;
  io.out = [Buffer.alloc(16 * 1024 * 1024, 32), Buffer.from('x\n{"type":"result","result":"后续"}\n')];
  const res = await io.run();
  assert.equal(res.failed, true);
  assert.match(res.errText, /单行超过/);
  assert.equal(io.text, null);
  assert.equal(io.killed, 1);
  const patch = await io.driver.fetchClaudeContextBreakdown({ sessionId: 's', executor: 'claude', cwd: __dirname, expectedSid: 'sid' });
  assert.match(patch.ctxBreakdownReason, /过大/);
  assert.equal(io.driver._t.ctxProcs.size, 0);
});

test('L2-01：每轮独立令牌按令牌绑定会话、不进主进程 env、轮次结束注销', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-perm-l201-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let handle;
  t.mock.method(require('node:http'), 'createServer', fn => {
    handle = fn;
    return Object.assign(new EventEmitter(), {
      address: () => ({ port: 3345 }), close() {}, unref() {}, listen(_p, _h, ready) { ready(); },
    });
  });
  const spawned = [];
  const driver = createCodeDriver({
    bins: { claude: process.execPath },
    cliCaps: { claude: {} },
    execFileSync: () => '1.0.0',
    spawn(_exe, args, opts) {
      const p = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
      });
      spawned.push({ args, env: opts.env, proc: p });
      return p;
    },
  });
  t.after(() => driver.close());
  const post = (token, body) => new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/code-perm', headers: { 'x-code-perm-token': token }, setTimeout() {},
    });
    const res = {
      code: 0, body: '', setTimeout() {},
      writeHead(c) { this.code = c; },
      end(d) { this.body = d ? String(d) : ''; resolve({ code: this.code, json: this.body ? JSON.parse(this.body) : null }); },
    };
    handle(req, res);
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });

  const approvedA = [];
  const turnA = driver.runClaudeTurn({
    sessionId: 'sess-A', turnN: 1, executor: 'claude', cwd: tmpDir, run: {}, promptText: 'hi',
    permMode: 'ask', permCap: { native: 'default' },
    async requestApproval(req) {
      approvedA.push(req.tool);
      return { decision: req.tool === 'Bash' ? 'reject' : 'allow', reason: '拒绝命令' };
    },
  });
  const turnB = driver.runClaudeTurn({
    sessionId: 'sess-B', turnN: 1, executor: 'claude', cwd: tmpDir, run: {}, promptText: 'hi',
    permMode: 'ask', permCap: { native: 'default' },
    async requestApproval() { throw Error('不应触发会话 B 的处理函数'); },
  });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 2);

  // 执行器主进程 env 不得含 VPSC_CODE_PERM_TOKEN，只放进 vpsc_perm 的 env
  for (const s of spawned) {
    assert.equal(s.env.VPSC_CODE_PERM_TOKEN, undefined);
    const mcpIdx = s.args.indexOf('--mcp-config');
    assert.ok(mcpIdx >= 0);
    assert.ok(!s.args.some(a => a.includes('VPSC_CODE_PERM_TOKEN')), '令牌变量名不进命令行');
    const cfg = JSON.parse(require('node:fs').readFileSync(s.args[mcpIdx + 1], 'utf8'));
    assert.ok(!s.args.some(a => a.includes(cfg.mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN)), '令牌值不进命令行');
    assert.match(cfg.mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN, /^[0-9a-f]{48}$/);
  }
  const tokA = JSON.parse(require('node:fs').readFileSync(spawned[0].args[spawned[0].args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN;
  const tokB = JSON.parse(require('node:fs').readFileSync(spawned[1].args[spawned[1].args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN;
  assert.notEqual(tokA, tokB);

  // 正例：用会话 A 的令牌伪造 sessionId=sess-B 回调被拒
  const cross = await post(tokA, { sessionId: 'sess-B', toolName: 'Read', input: {} });
  assert.equal(cross.code, 403);
  assert.equal(approvedA.length, 0);

  // 反例：会话 A 用自己的令牌正常批准和拒绝工具调用
  const allowRes = await post(tokA, { sessionId: 'sess-A', toolName: 'Read', input: { file_path: 'a.txt' } });
  assert.equal(allowRes.code, 200);
  assert.equal(allowRes.json.behavior, 'allow');
  const denyRes = await post(tokA, { sessionId: 'sess-A', toolName: 'Bash', input: { command: 'ls' } });
  assert.equal(denyRes.code, 200);
  assert.equal(denyRes.json.behavior, 'deny');
  assert.deepEqual(approvedA, ['Read', 'Bash']);

  // 结束轮次 A，旧令牌必须立即失效
  spawned[0].proc.emit('close', 0);
  await turnA;
  const stale = await post(tokA, { sessionId: 'sess-A', toolName: 'Read', input: {} });
  assert.equal(stale.code, 403);
  assert.equal(require('node:fs').existsSync(spawned[0].args[spawned[0].args.indexOf('--mcp-config') + 1]), false, '本轮结束后批准桥配置临时文件应已删除');

  spawned[1].proc.emit('close', 0);
  await turnB;
});

test('L2-02：auto-edit 拦 Codex move_path 越界/.git/hooks、Claude 多路径次项越界、ACP rawInput 越界与 .env；仓库内普通编辑与重命名照常放行', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-edit-l202-'));
  const proj = path.join(root, 'proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Claude：同时带两个路径且第二个越界 -> 必须进人工审批；两个都在仓库内 -> 自动放行；写 .env -> 进人工审批
  let handle;
  t.mock.method(require('node:http'), 'createServer', fn => {
    handle = fn;
    return Object.assign(new EventEmitter(), {
      address: () => ({ port: 3346 }), close() {}, unref() {}, listen(_p, _h, ready) { ready(); },
    });
  });
  let claudeProc, claudeTok;
  const driver = createCodeDriver({
    bins: { claude: process.execPath, codex: process.execPath, agy: process.execPath },
    cliCaps: { claude: {} },
    execFileSync: () => '1.0.0',
    spawn(_exe, args) {
      const idx = args.indexOf('--mcp-config');
      if (idx >= 0) claudeTok = JSON.parse(require('node:fs').readFileSync(args[idx + 1], 'utf8')).mcpServers.vpsc_perm.env.VPSC_CODE_PERM_TOKEN;
      claudeProc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), kill() {},
      });
      return claudeProc;
    },
  });
  t.after(() => driver.close());
  const askClaude = (toolName, input) => new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/code-perm', headers: { 'x-code-perm-token': claudeTok }, setTimeout() {},
    });
    handle(req, { writeHead() {}, end(d) { resolve(JSON.parse(d)); } });
    req.emit('data', Buffer.from(JSON.stringify({ sessionId: 'sc', toolName, input })));
    req.emit('end');
  });
  const manualCalls = [];
  const cTurn = driver.runClaudeTurn({
    sessionId: 'sc', turnN: 1, executor: 'claude', cwd: proj, run: {}, promptText: 'hi',
    permMode: 'auto-edit', permCap: { native: 'acceptEdits' },
    async requestApproval(req) { manualCalls.push(req); return { decision: 'reject', reason: '人工拦下' }; },
  });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  assert.equal((await askClaude('Edit', { file_path: 'src/a.js', notebook_path: '../outside.txt' })).behavior, 'deny');
  assert.equal((await askClaude('Edit', { file_path: '.env' })).behavior, 'deny');
  assert.equal(manualCalls.length, 2);
  assert.equal((await askClaude('Edit', { file_path: 'src/a.js', target_file: 'src/b.js' })).behavior, 'allow');
  assert.equal(manualCalls.length, 2);
  claudeProc.emit('close', 0);
  await cTurn;

  // 2. Codex：move_path 指向仓库外或 .git/hooks -> 进人工审批；仓库内普通编辑与重命名 -> 自动批准
  const codexManual = [];
  let codexChild;
  const codexDriver = createCodeDriver({
    bins: { codex: process.execPath },
    execFileSync: () => '1.0.0',
    spawn() {
      const stdin = Object.assign(new EventEmitter(), {
        writes: [],
        write(s) {
          this.writes.push(s);
          const m = JSON.parse(s);
          if (m.method === 'initialize') setImmediate(() => codexChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n'));
          if (m.method === 'thread/start') setImmediate(() => codexChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 't1' } } }) + '\n'));
          if (m.method === 'turn/start') setImmediate(() => codexChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'u1' } } }) + '\n'));
        },
        end() {},
      });
      codexChild = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
      return codexChild;
    },
  });
  t.after(() => codexDriver.close());
  const xTurn = codexDriver.runCodexTurn({
    sessionId: 'sx', turnN: 1, executor: 'codex', cwd: proj, run: {}, promptText: 'hi',
    permMode: 'auto-edit', permCap: { native: 'on-request', sandbox: 'workspace-write' },
    async requestApproval(req) { codexManual.push(req); return { decision: 'reject' }; },
  });
  const waitWrite = async (pred) => {
    for (let i = 0; i < 100; i++) {
      const hit = codexChild?.stdin.writes.map(JSON.parse).find(pred);
      if (hit) return hit;
      await new Promise(r => setImmediate(r));
    }
    throw Error('等待响应超时');
  };
  await waitWrite(m => m.method === 'turn/start');
  const sendCodexReq = async (id, params) => {
    codexChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id, method: 'item/fileChange/requestApproval', params }) + '\n');
    return (await waitWrite(m => m.id === id && !m.method)).result.decision;
  };
  assert.equal(await sendCodexReq(101, { changes: { 'src/a.js': { type: 'update', move_path: '../evil.js' } } }), 'decline');
  assert.equal(await sendCodexReq(102, { changes: [{ path: 'src/a.js', move_path: '.git/hooks/pre-commit' }] }), 'decline');
  assert.equal(await sendCodexReq(103, { changes: { 'src/a.js': { type: 'update', move_path: '.env' } } }), 'decline');
  assert.equal(codexManual.length, 3);
  assert.equal(await sendCodexReq(104, { changes: [{ path: 'src/a.js' }] }), 'accept');
  assert.equal(await sendCodexReq(105, { changes: { 'src/a.js': { type: 'update', move_path: 'src/b.js' } } }), 'accept');
  assert.equal(codexManual.length, 3);
  codexChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n');
  const keepCodex = setInterval(() => {}, 60000);
  try { await xTurn; } finally { clearInterval(keepCodex); }

  // 3. ACP：rawInput 带越界路径被拒；写 .env 转人工；仓库内普通编辑自动批准
  const acpManual = [];
  let acpChild;
  const acpDriver = createCodeDriver({
    bins: { agy: process.execPath },
    execFileSync: () => '1.0.0',
    spawn() {
      const stdin = Object.assign(new EventEmitter(), {
        writes: [],
        write(s) {
          this.writes.push(s);
          const m = JSON.parse(s);
          if (m.method === 'initialize') setImmediate(() => acpChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } }) + '\n'));
          if (m.method === 'session/new') setImmediate(() => acpChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'a1' } }) + '\n'));
          if (m.method === 'session/set_mode') setImmediate(() => acpChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n'));
        },
        end() {},
      });
      acpChild = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
      return acpChild;
    },
  });
  t.after(() => { acpChild?.emit('exit', null); return acpDriver.close(); }); // 断言失败也收住这一轮，不让 ACP 计时器把进程拖住
  const aTurn = acpDriver.runAcpTurn({
    sessionId: 'sa', turnN: 1, executor: 'agy', cwd: proj, run: {}, promptText: 'hi',
    permMode: 'auto-edit', permCap: { native: 'accept-edits' },
    async requestApproval(req) { acpManual.push(req); return { decision: 'reject' }; },
  });
  const waitAcpWrite = async (pred) => {
    for (let i = 0; i < 100; i++) {
      const hit = acpChild?.stdin.writes.map(JSON.parse).find(pred);
      if (hit) return hit;
      await new Promise(r => setImmediate(r));
    }
    throw Error('等待 ACP 响应超时');
  };
  const promptMsg = await waitAcpWrite(m => m.method === 'session/prompt');
  const sendAcpPerm = async (id, toolCall) => {
    acpChild.stdout.emit('data', JSON.stringify({
      jsonrpc: '2.0', id, method: 'session/request_permission',
      params: { sessionId: 'a1', toolCall, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] },
    }) + '\n');
    return (await waitAcpWrite(m => m.id === id && !m.method)).result.outcome;
  };
  const outBadRaw = await sendAcpPerm(201, {
    name: 'edit_file', kind: 'edit',
    locations: [{ path: path.join(proj, 'src/a.js') }],
    rawInput: { file_path: path.join(root, 'outside.txt') },
  });
  assert.equal(outBadRaw.optionId, 'no');
  const outEnv = await sendAcpPerm(202, {
    name: 'edit_file', kind: 'edit',
    locations: [{ path: path.join(proj, '.env') }],
  });
  assert.equal(outEnv.optionId, 'no');
  assert.equal(acpManual.length, 2);
  const outOk = await sendAcpPerm(203, {
    name: 'edit_file', kind: 'edit',
    locations: [{ path: path.join(proj, 'src/a.js') }],
    rawInput: { Path: path.join(proj, 'src/a.js') },
  });
  assert.equal(outOk.optionId, 'yes');
  assert.equal(acpManual.length, 2);
  acpChild.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: promptMsg.id, result: { stopReason: 'end_turn' } }) + '\n');
  await aTurn;
});

test('L2-03a：probeClaudeCommands 启动参数包含 --strict-mcp-config 与 --setting-sources user', async t => {
  const calls = [];
  const driver = createCodeDriver({
    bins: { claude: process.execPath },
    spawn(exe, args) {
      calls.push({ exe, args });
      const p = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
      });
      setImmediate(() => {
        p.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init', slash_commands: ['compact'] }) + '\n');
        p.emit('close', 0);
      });
      return p;
    },
  });
  t.after(() => driver.close());
  const res = await driver.probeClaudeCommands('claude', process.execPath, __dirname);
  assert.equal(res.commands[0].name, 'compact');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('--strict-mcp-config'), '应传 --strict-mcp-config');
  const idx = calls[0].args.indexOf('--setting-sources');
  assert.ok(idx >= 0 && calls[0].args[idx + 1] === 'user', '应传 --setting-sources user');
});

test('Codex 断线会自己重连：说了还会重试就接着等，半句话不重复；不再重试才算失败', async (t) => {
  const rig = async () => {
    const x = { acts: [], texts: [], done: false }; let child;
    const driver = createCodeDriver({ bins: { codex: process.execPath }, execFileSync: () => '1.0.0',
      spawn() {
        const reply = (id, result) => setImmediate(() => x.emit({ id, result }));
        const stdin = Object.assign(new EventEmitter(), { end() {}, write(s) {
          const m = JSON.parse(s); if (m.method === 'turn/start') x.started = true;
          if (m.id !== undefined && m.method) reply(m.id, { thread: { id: 't1' }, turn: { id: 'u1' } });
        } });
        return (child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} }));
      } });
    t.after(() => driver.close());
    x.emit = (o) => child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    x.note = (method, params) => x.emit({ method, params: { threadId: 't1', ...params } });
    x.turn = driver.runCodexTurn({ sessionId: 's', turnN: 1, executor: 'codex', cwd: process.cwd(), run: {}, promptText: 'hi', permMode: 'plan', permCap: { native: 'untrusted', sandbox: 'read-only' },
      onActivity: (state, label) => x.acts.push([state, label]), onText: (s) => x.texts.push(s), async requestApproval() { return { decision: 'reject' }; } }).then((r) => { x.done = true; return r; });
    for (let i = 0; i < 400 && !x.started; i++) await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return x;
  };
  // 字段照本机 codex app-server 实录
  const retry = (n) => ({ error: { message: `Reconnecting... ${n}/5`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }, willRetry: true, turnId: 'u1' });
  const keep = setInterval(() => {}, 60000); t.after(() => clearInterval(keep));
  const a = await rig();
  a.note('item/agentMessage/delta', { delta: '我先看' });
  a.note('error', retry(1)); a.note('error', retry(2));
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(a.done, false, '还在重连，这一轮不能停');
  assert.deepEqual(a.acts.at(-1), ['thinking', '连接断了，正在重连 2/5']);
  a.note('item/started', { item: { type: 'commandExecution', id: 'c1', command: 'ls' } });
  assert.deepEqual(a.texts, [], '断线前的半句话会重说，不留着');
  a.note('item/completed', { item: { type: 'agentMessage', id: 'm1', text: '我先看看文件。' } });
  a.note('turn/completed', { turn: { id: 'u1', status: 'completed' } });
  assert.equal((await a.turn).ok, true); assert.deepEqual(a.texts, ['我先看看文件。']);
  const b = await rig();
  b.note('error', retry(5));
  b.note('error', { error: { message: '连不上服务器' }, willRetry: false, turnId: 'u1' });
  const r = await b.turn; assert.equal(r.failed, true); assert.match(r.errText, /连不上服务器/);
});

test('Claude 中途补充：输入一直开着，回放才算收到；出结果就关输入；收尾时才送到的等它再做一轮，花费不重复算；不支持的版本照旧', async (t) => {
  t.mock.method(require('node:http'), 'createServer', () => Object.assign(new EventEmitter(), { address: () => ({ port: 3347 }), close() {}, unref() {}, listen(_p, _h, ready) { ready(); } }));
  const rig = (supportsInto, promptText = '改一下', intoWaitMs) => {
    const x = { writes: [], ended: 0, args: null, costs: [], texts: [], run: {} };
    const driver = createCodeDriver({ bins: { claude: process.execPath }, cliCaps: { claude: { supportsInto } }, execFileSync: () => '1.0.0', ...(intoWaitMs && { intoWaitMs }),
      spawn(_exe, args) {
        x.args = args;
        x.proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
          stdin: Object.assign(new EventEmitter(), { write(s) { x.writes.push(s); }, end(s) { if (s) x.writes.push(s); x.ended++; } }) });
        return x.proc;
      } });
    t.after(() => driver.close());
    x.turn = driver.runClaudeTurn({ sessionId: 's', turnN: 1, executor: 'claude', cwd: process.cwd(), run: x.run, promptText, permMode: 'ask', permCap: { native: 'default' },
      onCost: (c) => x.costs.push(c), onText: (s) => x.texts.push(s), async requestApproval() { return { decision: 'reject' }; } });
    x.emit = (e) => x.proc.stdout.emit('data', JSON.stringify(e) + '\n');
    x.replay = (text) => x.emit({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text }] } });
    x.ready = async () => { for (let i = 0; i < 200 && !x.writes.length; i++) await new Promise((r) => setImmediate(r)); };
    return x;
  };
  const a = rig(true); await a.ready();
  assert.ok(a.args.includes('--replay-user-messages') && a.args.includes('stream-json'));
  assert.equal(a.ended, 0); assert.equal(JSON.parse(a.writes[0]).message.content[0].text, '改一下');
  let acks = 0;
  a.replay('改一下');
  assert.equal(a.run.addInput('测试也要改', () => acks++), true); assert.equal(acks, 0);
  assert.equal(JSON.parse(a.writes[1]).message.content[0].text, '测试也要改');
  a.replay('测试也要改'); assert.equal(acks, 1);
  a.run.addInput('最后一句', () => acks++);
  a.emit({ type: 'result', total_cost_usd: 0.5, result: '好了' }); assert.equal(a.ended, 0, '还有一句没回执，先不关');
  a.replay('最后一句'); assert.equal(acks, 2);
  a.emit({ type: 'result', total_cost_usd: 0.7, result: '都好了' }); assert.equal(a.ended, 1);
  assert.equal(a.run.addInput, null);
  a.proc.emit('close', 0);
  const r = await a.turn; assert.equal(r.ok, true); assert.ok(Math.abs(r.cost - 0.7) < 1e-9, String(r.cost));
  // 出结果后等不到回执：到时间就关，不会一直挂着
  const b = rig(true, '改一下', 5); await b.ready();
  b.run.addInput('没人理', () => assert.fail('没回执不能算收到')); b.emit({ type: 'result', total_cost_usd: 0.1, result: 'x' });
  await new Promise((r) => { const w = () => (b.ended ? r() : setImmediate(w)); w(); });
  b.proc.emit('close', 0); await b.turn;
  // 旧版本、命令、引用：和以前一样一次写完就关
  for (const [cap, text] of [[false, '改一下'], [true, '/compact'], [true, '看 @a.js']]) {
    const c = rig(cap, text); await c.ready();
    assert.equal(c.ended, 1); assert.deepEqual(c.writes, [text]); assert.ok(!c.args.includes('--replay-user-messages')); assert.ok(!c.run.addInput);
    c.emit({ type: 'result', total_cost_usd: 0.1, result: 'x' }); c.proc.emit('close', 0); await c.turn;
  }
});
