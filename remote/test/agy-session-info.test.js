'use strict';
// 反重力 1.6 的会话信息：档位（session 结果 _meta.antigravity.tier）、标题（session_info_update）、
// 本轮累计用量（usage_update 的 _meta.antigravity.turnUsage）
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { createCodeDriver } = require('../code-driver');

function fakeAgy(sessionResult) {
  const box = { child: null };
  const driver = createCodeDriver({
    bins: { agy: process.execPath },
    execFileSync: () => '1.6.1',
    spawn() {
      const reply = (id, result) => setImmediate(() => box.child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'));
      const stdin = Object.assign(new EventEmitter(), {
        writes: [],
        write(s) {
          this.writes.push(s);
          const m = JSON.parse(s);
          if (m.method === 'initialize') reply(m.id, { protocolVersion: 1 });
          if (m.method === 'session/new') reply(m.id, sessionResult);
          if (m.method === 'session/set_mode') reply(m.id, {});
        },
        end() {},
      });
      box.child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin, pid: 0, kill() {} });
      return box.child;
    },
  });
  box.driver = driver;
  box.emit = (msg) => box.child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  box.waitWrite = async (pred) => {
    for (let i = 0; i < 200; i++) {
      const hit = box.child?.stdin.writes.map(JSON.parse).find(pred);
      if (hit) return hit;
      await new Promise(r => setImmediate(r));
    }
    throw Error('等待 ACP 请求超时');
  };
  return box;
}

test('反重力会话信息：档位、标题进 init，本轮用量读 turnUsage', async t => {
  const box = fakeAgy({
    sessionId: 'a1',
    modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
    _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1' } } },
  });
  t.after(() => { box.child?.emit('exit', null); return box.driver.close(); }); // 断言失败也收住这一轮，不让 ACP 计时器把进程拖住
  const inits = [], ctxs = [];
  const turn = box.driver.runAcpTurn({
    sessionId: 'sa', turnN: 1, executor: 'agy', cwd: os.tmpdir(), run: {}, promptText: 'hi',
    permMode: 'default', permCap: { native: 'default' },
    onInit(i) { inits.push(i); },
    onContext(p) { ctxs.push(p); },
  });
  const prompt = await box.waitWrite(m => m.method === 'session/prompt');
  assert.equal(inits.at(-1).tier, 'Google AI Ultra');
  const upd = (update) => box.emit({ method: 'session/update', params: { sessionId: 'a1', update } });
  upd({ sessionUpdate: 'session_info_update', title: '  城市里的\n流浪猫 ' });
  upd({ sessionUpdate: 'session_info_update', title: '城市里的 流浪猫' }); // 同名不重复报
  upd({ sessionUpdate: 'usage_update', used: 13152, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 2334, outputTokens: 210, cachedReadTokens: 10608, thoughtTokens: 39 } } } });
  await new Promise(r => setImmediate(r));
  box.emit({ id: prompt.id, result: { stopReason: 'end_turn' } });
  const res = await turn;
  assert.equal(res.ok, true);
  const titled = inits.filter(i => i.title);
  assert.equal(titled.length, 1);
  assert.equal(titled[0].title, '城市里的 流浪猫');
  assert.equal(titled[0].tier, 'Google AI Ultra', '标题更新不丢档位');
  const live = ctxs.find(p => p.ctx === 13152);
  assert.deepEqual(live.ctxByType, { input: 2334, cacheRead: 10608, output: 210, thinking: 39 });
});

test('反重力没给档位和 turnUsage 时照旧：不加 tier，顶层用量字段仍认', async t => {
  const box = fakeAgy({ sessionId: 'a2', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } });
  t.after(() => { box.child?.emit('exit', null); return box.driver.close(); }); // 断言失败也收住这一轮，不让 ACP 计时器把进程拖住
  const inits = [], ctxs = [];
  const turn = box.driver.runAcpTurn({
    sessionId: 'sb', turnN: 1, executor: 'agy', cwd: os.tmpdir(), run: {}, promptText: 'hi',
    permMode: 'default', permCap: { native: 'default' },
    onInit(i) { inits.push(i); },
    onContext(p) { ctxs.push(p); },
  });
  const prompt = await box.waitWrite(m => m.method === 'session/prompt');
  box.emit({ method: 'session/update', params: { sessionId: 'a2', update: { sessionUpdate: 'usage_update', used: 5, inputTokens: 3, outputTokens: 2 } } });
  await new Promise(r => setImmediate(r));
  box.emit({ id: prompt.id, result: { stopReason: 'end_turn' } });
  await turn;
  assert.ok(inits.length && inits.every(i => !('tier' in i) && !('title' in i)));
  assert.deepEqual(ctxs.find(p => p.ctx === 5).ctxByType, { input: 3, cacheRead: 0, output: 2, thinking: 0 });
});
