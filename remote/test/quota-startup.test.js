'use strict';
// 刚开机时查额度不和执行机上线抢磁盘：上线前先给上次的读数，上线后再查；起程序由小进程代办，不堵主线程（12-24 卡顿记录）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createAi = require('../ai.js');
const relay = require('../spawn-relay.js');
const { runCli } = require('../code-driver.js');
const { waitFor } = require('./helpers/wait-for.js');

const out = (left, resetIn) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
  { window: 'weekly', remaining_fraction: 0.9, reset_time: new Date(Date.now() + 864e5).toISOString() },
  { window: '5h', remaining_fraction: left, reset_time: new Date(Date.now() + resetIn).toISOString() }] }] } } });
// 又来问了两次上线没有 = 正等着
function asking(s) { const from = s.asked; return waitFor(() => s.asked >= from + 2, { timeout: 10000, step: 10, message: '要在等执行机上线' }); }
function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-qstart-')), conf = path.join(home, 'conf');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const token = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(token), { recursive: true }); fs.mkdirSync(conf);
  fs.writeFileSync(token, JSON.stringify({ token: { refresh_token: 'fixture' } }));
  const s = { calls: 0, left: 0.8, resetIn: 3600e3, ready: false, asked: 0, lastFile: path.join(conf, 'quota-last.json') };
  s.boot = () => createAi({ HOME: home, CONF_DIR: conf, NAME_RE: /^[\w-]{1,40}$/, listSlotNames: () => ['default'], slotPaths: () => ({ dir: home }),
    log() {}, beat() {}, nodeReady: () => { s.asked++; return s.ready; }, agyUsageCmd: async () => { s.calls++; return { out: out(s.left, s.resetIn) }; } });
  return s;
}

test('上线前给上次的读数、不起查询；上线后照常查新的', async t => {
  const s = setup(t);
  s.ready = true;
  const before = await s.boot().quota('agy', 'default', false);
  assert.equal(before.data.five_hour.percent, 20); assert.equal(s.calls, 1);
  s.ready = false; s.left = 0.5;
  const ai = s.boot(), shown = await ai.quota('agy', 'default', false);
  assert.equal(shown.data.five_hour.percent, 20); assert.equal(shown.at, before.at, '带着当时的时刻'); assert.equal(shown.cached, true);
  assert.equal(s.calls, 1, '没上线不起程序');
  s.ready = true;
  assert.equal((await ai.quota('agy', 'default', false)).data.five_hour.percent, 50); assert.equal(s.calls, 2);
});

test('没有上次的读数就等上线；手动刷新和挑号（force）不等', async t => {
  const s = setup(t), ai = s.boot();
  let got; const wait = ai.quota('agy', 'default', false).then(q => { got = q; });
  await asking(s);
  assert.equal(got, undefined); assert.equal(s.calls, 0);
  assert.equal((await ai.quota('agy', 'default', true)).data.five_hour.percent, 20); assert.equal(s.calls, 1);
  s.ready = true; await wait;
  assert.equal(got.data.five_hour.percent, 20);
});

test('过了重置时间的旧读数不用；存盘不带邮箱；坏文件当没有', async t => {
  const s = setup(t);
  s.ready = true; s.resetIn = 60e3; await s.boot().quota('agy', 'default', false);
  assert.ok(!fs.readFileSync(s.lastFile, 'utf8').includes('email'));
  const real = Date.now; Date.now = () => real() + 120e3; t.after(() => { Date.now = real; });
  s.ready = false; s.resetIn = 3600e3; s.left = 1;
  let got; const wait = s.boot().quota('agy', 'default', false).then(q => { got = q; });
  await asking(s);
  assert.equal(got, undefined, '窗口已重置，不能再显示旧数');
  s.ready = true; await wait; assert.equal(got.data.five_hour.percent, 0);
  fs.writeFileSync(s.lastFile, '[坏');
  assert.equal((await s.boot().quota('agy', 'default', false)).data.five_hour.percent, 0);
});

test('代起进程：参数、输入输出、退出码原样；程序不存在是 127', async () => {
  const js = "process.stdin.on('data',d=>{process.stdout.write(process.argv.slice(1).join('|')+d);process.exit(3)})";
  const p = relay.spawn(process.execPath, ['-e', js, '--', 'a b', '引"号'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  let text = ''; p.stdout.setEncoding('utf8').on('data', d => { text += d; });
  p.stdin.write('!x');
  assert.equal(await new Promise(r => p.once('close', r)), 3);
  assert.equal(text, 'a b|引"号!x');
  assert.equal(await runCli(process.execPath, ['-e', 'console.log(1)']), '1\n');
  await assert.rejects(runCli(path.join(os.tmpdir(), 'vpsc-no-such.exe'), []));
  assert.deepEqual(relay.command('x', ['y'], false), ['x', ['y']], 'Linux 直接起');
  assert.equal(relay.command('x', ['y'], true)[0], process.execPath);
});

test('代起进程：超时会连里面的程序一起结束', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-relay-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'pid');
  const js = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  await assert.rejects(runCli(process.execPath, ['-e', js], { timeout: 3000 }), /超时/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 10000, step: 50, message: '里面的程序要跟着结束' });
});
