'use strict';
// 部署和 VPS 全量测试共用的 SSH 连接参数（读仓库根目录的 config.json）。
// 部署目标用顶层 host / user / port / identityFile；全量测试机用 fullTest 节（同样四项，外加 runAs / nodeBin），
// 没有 fullTest 节就沿用部署目标（12-21 W3：全量改到执行机 exec-la，部署仍指旧 VPS）。
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');
const { sshEnv } = require('../remote/platform/ssh-env.js'); // ssh 只带白名单环境（12-10 防封 S1）

// 固定用 Windows 自带的 OpenSSH：它能用 Windows 的 ssh-agent（私钥加了口令也不用每次输）；
// 从 Git Bash 启动时 PATH 里排前面的是 Git 的 ssh，它读不到那个 agent
const winBin = (n) => {
  const w = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'OpenSSH', n + '.exe');
  return process.platform === 'win32' && fs.existsSync(w) ? w : n;
};
const SSH_BIN = winBin('ssh'), SCP_BIN = winBin('scp');
const ROOT = path.resolve(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

function connect(c) {
  const key = String(c.identityFile || '~/.ssh/id_ed25519').replace(/^~(?=[\\/]|$)/, os.homedir());
  const target = `${c.user || 'dev'}@${c.host}`;
  const common = ['-F', 'none', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=20'];
  const PORT = String(c.port || 22);
  // 跑一条远端命令，返回 { status, stdout }（stdout 收起来，stderr 照常显示）。
  function sshOut(cmd, input) {
    const r = spawnSync(SSH_BIN, [...common, '-p', PORT, target, cmd], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 64 << 20, env: sshEnv() });
    return { status: r.status, stdout: r.stdout || '' };
  }
  function scp(local, remote) {
    return spawnSync(SCP_BIN, [...common, '-P', PORT, '-q', local, target + ':' + remote], { stdio: 'inherit', env: sshEnv() }).status;
  }
  return { target, common, PORT, sshOut, scp };
}

const deploy = connect(cfg);
const ft = cfg.fullTest && cfg.fullTest.host ? cfg.fullTest : null;
const fullTest = { ...(ft ? connect(ft) : deploy), name: (ft && ft.name) || cfg.host, runAs: (ft && ft.runAs) || '', nodeBin: (ft && ft.nodeBin) || '' };

module.exports = { ROOT, SSH_BIN, SCP_BIN, ...deploy, fullTest };
