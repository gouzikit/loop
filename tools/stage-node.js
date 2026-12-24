'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 从暂存文件本身取版本。避免继承构建进程的预加载脚本、调试参数或额外输出。
function stageNode(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^NODE_(OPTIONS|PATH|V8_COVERAGE)$/i.test(k)) delete env[k];
  // 新路径下的 Windows 可执行文件第一次启动可能需要等待系统检查。
  const info = JSON.parse(execFileSync(target, ['-p', 'JSON.stringify([process.version,process.arch])'],
    { env, windowsHide: true, encoding: 'utf8', timeout: 120000, maxBuffer: 4096 }));
  if (!Array.isArray(info) || !/^v\d+\.\d+\.\d+$/.test(info[0]) || typeof info[1] !== 'string' ||
    !/^[a-z0-9_]+$/.test(info[1])) throw Error('无法识别随包 Node');
  return {
    build: { version: process.version, arch: process.arch, sha256: sha256(process.execPath) },
    runtime: { version: info[0], arch: info[1], sha256: sha256(target) },
  };
}
module.exports = { stageNode };
