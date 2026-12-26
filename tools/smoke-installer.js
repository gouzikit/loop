#!/usr/bin/env node
'use strict';
// 打包流程用：在 GitHub 的干净 Windows 上静默安装 → 用启动器打开 → 页面有回应 → 静默卸载干净。
//   node tools/smoke-installer.js <放安装包的目录>
// 会真的装到当前用户、结束回环进程，所以只许在 GitHub 的一次性机器上跑，开发机上直接拒绝。
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') { console.error('只在 GitHub 的一次性机器上跑：它会装上再卸掉本机的回环'); process.exit(1); }
const { loopBrand } = require('../remote/features.js');
const dir = path.resolve(process.argv[2]), m = JSON.parse(fs.readFileSync(path.join(dir, 'latest.unsigned.json'), 'utf8'));
const home = path.join(process.env.LOCALAPPDATA, 'Programs', loopBrand.title);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function run(exe, args) {
  const r = spawnSync(exe, args, { stdio: 'inherit', timeout: 180000 });
  if (r.status !== 0) throw Error(path.basename(exe) + ' 退出码 ' + r.status + (r.error ? ' ' + r.error.message : ''));
}
async function main() {
  run(path.join(dir, m.file), ['/S']);
  const exes = ['vps-console.exe', loopBrand.window, 'uninstall.exe'].map((f) => path.join(home, f));
  for (const f of [...exes, path.join(home, 'runtime', loopBrand.runtime), path.join(home, 'app', 'local', 'server.js')]) if (!fs.existsSync(f)) throw Error('没装上 ' + f);
  if (fs.readFileSync(path.join(home, 'app', 'VERSION'), 'utf8').trim() !== m.version) throw Error('装上的版本不对');
  // 名字和版本号：代码签名按它们核对
  const info = spawnSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json @(' + exes.concat(path.join(dir, m.file)).map((f) => `(Get-Item '${f}').VersionInfo`).join(',') + ' | Select-Object FileName,ProductName,ProductVersion)'], { encoding: 'utf8' });
  if (info.status !== 0) throw Error('读不到版本信息：' + info.stderr);
  for (const v of JSON.parse(info.stdout)) {
    console.log(`  ${path.basename(v.FileName)}  ${v.ProductName}  ${v.ProductVersion}`);
    if (String(v.ProductName).trim() !== loopBrand.title || String(v.ProductVersion).trim() !== m.version) throw Error(path.basename(v.FileName) + ' 的名字或版本号不对');
  }
  console.log('✓ 装上了');
  const data = path.join(process.env.RUNNER_TEMP, 'loop-data');
  spawn(exes[0], [], { detached: true, stdio: 'ignore', env: { ...process.env, VPSC_DATA: data } }).unref();
  let status = 0;
  for (const end = Date.now() + 90000; !status && Date.now() < end; await wait(1000)) {
    try { status = (await fetch('http://127.0.0.1:3920/', { signal: AbortSignal.timeout(3000) })).status; } catch { /* 还没起来 */ }
  }
  if (!status) throw Error('90 秒没起来');
  console.log('✓ 起来了，首页回 HTTP ' + status);
  run(exes[2], ['/S', '_?=' + home]); // _? 让卸载程序在原地跑完再返回
  for (const p of ['app', 'runtime', 'vps-console.exe', loopBrand.window]) if (fs.existsSync(path.join(home, p))) throw Error('没卸干净：' + p);
  console.log('✓ 卸干净了');
}
main().catch((e) => { console.error('✗ ' + e.message); process.exit(1); });
