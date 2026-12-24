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
function watch(report, { min = 5, every = 1000, now = () => performance.now(), timers = globalThis } = {}) {
  let last = now();
  const timer = timers.setInterval(() => {
    const at = now(), late = (at - last - every) / 1000, op = longest;
    last = at; longest = null;
    if (late < min) return;
    try { report(Math.round(late), op && op.ms >= 1000 ? `最久的一步是${op.name}（${Math.round(op.ms / 1000)} 秒）` : ''); } catch { /* 记不下来不影响运行 */ }
  }, every);
  timer.unref?.();
  return () => timers.clearInterval(timer);
}
module.exports = { track, watch };
