'use strict';
// 卡顿记录：起进程也要记到名字；没记到同步操作时说明本进程忙不忙
const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('node:util');
const { track, trackSpawns, watch } = require('../stall.js');

function clock() {
  let at = 0, tick;
  const got = [];
  watch((secs, what) => got.push([secs, what]), {
    now: () => at, cpu: () => ({ user: at * 500, system: 0 }),
    timers: { setInterval: (fn) => { tick = fn; return {}; }, clearInterval() {} },
  });
  return { got, pass: (ms) => { at += ms; tick(); } };
}

test('没有同步操作时写明用了多少 CPU，按时来的不报', () => {
  const c = clock();
  c.pass(1000);
  c.pass(13000);
  assert.equal(c.got.length, 1);
  assert.equal(c.got[0][0], 12);
  assert.match(c.got[0][1], /没有哪个同步操作超过 1 秒，本进程用了 6\.5 秒 CPU/);
});

test('起进程慢会记下程序名，不带路径和参数；返回值、this 和 promisify 不变', async () => {
  const slow = () => { const end = performance.now() + 1100; while (performance.now() < end); };
  const cp = {
    spawn(...args) { slow(); return [this === cp, ...args]; }, spawnSync: () => 1, execFileSync: () => 'out',
    execFile: Object.assign(() => {}, { [util.promisify.custom]: async () => ({ stdout: 'x' }) }),
  };
  trackSpawns(cp);
  const once = cp.spawn;
  trackSpawns(cp);
  assert.equal(cp.spawn, once, '重复调用不叠加');
  const c = clock();
  assert.deepEqual(cp.spawn('C:\\工具\\agy.exe', ['--token', '机密']), [true, 'C:\\工具\\agy.exe', ['--token', '机密']]);
  c.pass(9000);
  assert.match(c.got[0][1], /启动 agy\.exe（1 秒）/);
  assert.doesNotMatch(c.got[0][1], /机密|工具/);
  assert.deepEqual(await util.promisify(cp.execFile)('x'), { stdout: 'x' });
  assert.equal(track('空', () => 7), 7);
});
