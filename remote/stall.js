'use strict';
// 主线程卡顿记录：同步等 PowerShell、同步起命令行程序时，整个进程不回话，别处只看得到「超时」「离线」。
// 每秒看一眼时钟，迟到超过 min 秒就报一次，并带上这段时间里最久的那个同步操作。只记操作名，不记参数。
let longest = null;
// 包一层同步操作，记下名字和用时；返回值和抛错原样透出。
function track(name, fn) {
  const at = performance.now();
  try { return fn(); }
  finally {
    const ms = performance.now() - at;
    if (!longest || ms > longest.ms) longest = { name, ms };
  }
}
// 起进程本身也是同步的（刚开机、杀毒扫描时一次能到好几秒），把 child_process 的入口都包上，只记程序文件名。
// 要在别的模块解构 child_process 之前调用。
function trackSpawns(cp = require('node:child_process')) {
  for (const k of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const run = cp[k];
    if (run.tracked) continue;
    const label = k.endsWith('Sync') ? '同步运行 ' : '启动 ';
    const wrapped = (...args) => track(label + String(args[0] ?? '').split(/[\\/]/).pop(), () => run.apply(cp, args));
    // execFile 的 promisify 走自带的一份，要照搬过来，不然返回值的形状会变
    for (const s of Object.getOwnPropertySymbols(run)) Object.defineProperty(wrapped, s, Object.getOwnPropertyDescriptor(run, s));
    wrapped.tracked = true;
    cp[k] = wrapped;
  }
}
function watch(report, { min = 5, every = 1000, now = () => performance.now(), timers = globalThis, cpu = () => process.cpuUsage() } = {}) {
  let last = now(), used = cpu();
  const timer = timers.setInterval(() => {
    const at = now(), late = (at - last - every) / 1000, op = longest;
    const c = cpu(), busy = (c.user + c.system - used.user - used.system) / 1e6;
    last = at; longest = null; used = c;
    if (late < min) return;
    try { report(Math.round(late), op && op.ms >= 1000 ? `最久的一步是${op.name}（${Math.round(op.ms / 1000)} 秒）` : `没有哪个同步操作超过 1 秒，本进程用了 ${busy.toFixed(1)} 秒 CPU（电脑睡眠也会这样）`); } catch { /* 记不下来不影响运行 */ }
  }, every);
  timer.unref?.();
  return () => timers.clearInterval(timer);
}
module.exports = { track, trackSpawns, watch };
