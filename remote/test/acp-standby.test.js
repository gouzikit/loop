'use strict';
// 反重力备用进程：跑完一轮备一个，下一轮直接用；换号、换配置、出错时不能误用
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createCodeDriver } = require('../code-driver.js');
const { createStandby, NOBODY } = require('../acp-standby.js');

function setup(t, { login = 'refresh-1', behave = () => {}, acpStandby = { enough: () => true } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-standby-')), procs = [];
  const token = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const signIn = (refresh, access = 'a') => fs.writeFileSync(token, JSON.stringify({ token: { access_token: access, refresh_token: refresh } }));
  fs.mkdirSync(path.dirname(token), { recursive: true });
  if (login) signIn(login);
  const driver = createCodeDriver({
    HOME: home, CONF_DIR: home, bins: { agy: process.execPath }, execFileSync: () => '1.6.1', acpRetryDelay: 0, acpStandby,
    killTree: async () => {},
    spawn(_exe, _args, opts) {
      const calls = [], n = procs.length;
      const say = msg => setImmediate(() => child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'));
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0, kill() {}, calls, cwd: opts.cwd, ended: false });
      child.stdin = Object.assign(new EventEmitter(), {
        write(line) {
          const m = JSON.parse(line); calls.push(m);
          if (behave(m, n, child, say) === false) return;
          if (m.method === 'initialize') say({ id: m.id, result: { protocolVersion: 1 } });
          else if (m.params?.sessionId === NOBODY) say({ id: m.id, error: { code: -1, message: 'Failed to read session' } });
          else if (m.method === 'session/new' || m.method === 'session/resume') say({ id: m.id, result: { sessionId: m.params.sessionId || 'new-' + n, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } });
          else if (m.method === 'session/prompt') say({ id: m.id, result: { stopReason: 'end_turn' } });
          else if (m.id) say({ id: m.id, result: {} });
        },
        end() { child.ended = true; setImmediate(() => child.emit('exit', 0)); },
      });
      procs.push(child);
      return child;
    },
  });
  t.after(async () => { await driver.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); });
  const turn = (extra = {}) => driver.runAcpTurn({ sessionId: 's', turnN: 1, executor: 'agy', cwd: home, run: {}, promptText: 'hi', permMode: 'default', permCap: { native: 'default' }, ...extra });
  return { home, driver, procs, turn, signIn };
}
const methods = p => p.calls.map(m => m.method);
const warmed = p => p.calls.some(m => m.params?.sessionId === NOBODY);

test('跑完一轮备好一个，下一轮直接续接，不再新起；每个只用一轮', async t => {
  const { home, driver, procs, turn } = setup(t);
  assert.equal((await turn()).ok, true);
  assert.equal(procs.length, 2); assert.equal(driver.hasStandby(), true);
  assert.notEqual(procs[1].cwd, home, '不在会话文件夹里起，免得占住它');
  assert.equal((await turn({ sid: 'old-1' })).ok, true);
  assert.equal(warmed(procs[1]), true);
  assert.deepEqual(procs[1].calls.filter(m => m.method === 'session/resume').map(m => m.params.sessionId), [NOBODY, 'old-1']);
  assert.equal(procs[1].calls.find(m => m.params?.sessionId === 'old-1').params.cwd, home);
  assert.equal(methods(procs[1]).includes('session/new'), false, '热身不留空会话');
  assert.equal(procs[1].ended, true); assert.equal(procs.length, 3, '用掉一个再备一个');
});

test('会话级更新送到用它的那一轮', async t => {
  const names = [];
  const { turn } = setup(t, { behave(m, n, _c, say) {
    if (n === 1 && m.params?.sessionId === 'old-1' && m.method === 'session/resume') say({ method: 'session/update', params: { sessionId: 'old-1', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'boost' }] } } });
  } });
  await turn();
  await turn({ sid: 'old-1', onInit: i => names.push(...(i.skills || []).map(s => s.name)) });
  assert.ok(names.includes('boost'));
});

test('换了号、改了全局配置就不用旧的；只换访问令牌照常用', async t => {
  const { home, procs, turn, signIn } = setup(t);
  await turn();
  signIn('refresh-1', 'b'); await turn();
  assert.equal(methods(procs[1]).includes('session/prompt'), true, '访问令牌自己会换，不算换号');
  signIn('refresh-2'); await turn();
  assert.equal(methods(procs[2]).includes('session/prompt'), false); assert.equal(procs[2].ended, true);
  assert.equal(methods(procs[3]).includes('session/prompt'), true);
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), '{}'); await turn();
  assert.equal(methods(procs[4]).includes('session/prompt'), false);
});

test('备用的坏了就照常新起，这一轮不受影响，消息只发一次', async t => {
  const { procs, turn } = setup(t, { behave: (m, n) => !(n === 1 && m.params?.sessionId === 'old-1') || void procs[1].emit('exit', 1) });
  await turn();
  assert.equal((await turn({ sid: 'old-1' })).ok, true);
  assert.equal(procs.slice(1, 3).flatMap(methods).filter(m => m === 'session/prompt').length, 1);
  assert.equal(methods(procs[2]).includes('session/prompt'), true);
});

test('没登录、没开启、停机后都不备；停机会关掉备着的', async t => {
  const out = setup(t, { login: '' }); await out.turn(); assert.equal(out.procs.length, 1);
  const off = setup(t, { acpStandby: false }); await off.turn(); assert.equal(off.procs.length, 1); assert.equal(off.driver.hasStandby(), false);
  const on = setup(t); await on.turn(); assert.equal(on.driver.hasStandby(), true);
  await on.driver.close(); assert.equal(on.procs[1].ended, true); assert.equal(on.driver.hasStandby(), false);
});

test('闲置收回、登录变了收回、最多备两个、内存紧张不备', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const closed = []; let stamp = 'x', room = true;
  const s = createStandby({ enough: () => room, open: o => ({ exited: false, initialize: async () => ({}), resumeSession: async () => ({}), close: async () => { closed.push(o.id); } }) });
  const prime = (id, fn = () => 'same') => s.prime(id, fn, () => ({ id, cwd: '.' }));
  prime('a', () => stamp); t.mock.timers.tick(15e3); assert.deepEqual(closed, []);
  stamp = 'y'; t.mock.timers.tick(15e3); assert.deepEqual(closed, ['a']);
  prime('b'); prime('c'); prime('d'); assert.deepEqual(closed, ['a', 'b']); assert.equal(s.size, 2);
  room = false; prime('e'); assert.equal(s.size, 2);
  t.mock.timers.tick(10 * 60e3); assert.equal(s.size, 0);
});
