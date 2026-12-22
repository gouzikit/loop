'use strict';
// 假装有个浏览器正开着这份资料目录，返回松开的函数。
// Windows：真 Chrome 独占 lockfile（实测再以读写打开报 EBUSY），用 libuv 的 EXLOCK 标志做出同样的占用。
// 其他系统：SingletonLock 链接写「主机-进程号」。
const fs = require('node:fs');
const path = require('node:path');
const EXLOCK = 0x10000000;
exports.holdProfile = (dir) => {
  const win = process.platform === 'win32', file = path.join(dir, win ? 'lockfile' : 'SingletonLock');
  let fd = null;
  if (win) fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | EXLOCK);
  else fs.symlinkSync('host-' + process.pid, file);
  return () => { if (fd !== null) { fs.closeSync(fd); fd = null; } fs.rmSync(file, { force: true }); };
};
