'use strict';
// 代起进程（只在 Windows 用）：spawn 是异步接口，可 Windows 建进程这一步是同步的。刚开机磁盘慢或杀毒在扫时，
// 起一个 200 多 MB 的 codex.exe 把控制面主线程堵了 17 秒（12-24 卡顿记录），期间谁也连不上它。
// 主线程改为起自己这个 node（已在内存里，很快），由它去起真正的程序。输入输出直接继承，不经手内容。
// 结束时要杀整棵进程树（platform.killTree）；只杀外层会留下里面的程序。
const { spawn } = require('child_process');

function command(exe, args = [], windows = process.platform === 'win32') {
  return windows ? [process.execPath, [__filename, exe, ...args]] : [exe, args];
}
// 和 child_process.spawn 用法一样。程序起不来时不发 error，表现为退出码 127
function relaySpawn(exe, args, opts) { return spawn(...command(exe, args), { windowsHide: true, ...opts }); }

if (require.main === module) {
  const [exe, ...args] = process.argv.slice(2);
  const fail = e => { console.error('起不来：' + (e.code || e.message)); process.exit(127); };
  try {
    const p = spawn(exe, args, { stdio: 'inherit', windowsHide: true });
    p.once('error', fail);
    p.once('exit', code => process.exit(code ?? 1));
  } catch (e) { fail(e); }
}
module.exports = { command, spawn: relaySpawn };
