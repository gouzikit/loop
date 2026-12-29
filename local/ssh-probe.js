'use strict';
// 连一台新服务器之前的公共部分：输入核对、起 ssh 子进程、取主机公钥给人核对。执行机（vps-hosts.js）和 SSH 专线（ssh-lane.js）共用。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sshEnv, sshBin } = require('../remote/platform/ssh-env.js');

const HOST_RE = /^(?=.{1,253}$)[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const fwd = (p) => p.replace(/\\/g, '/');
function checkTarget({ host, port = 22, user = 'root' }) {
  if (typeof host !== 'string' || !HOST_RE.test(host)) throw Error('服务器 IP 或域名不对');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口要是 1–65535 的整数');
  if (typeof user !== 'string' || !USER_RE.test(user)) throw Error('用户名不对（小写字母、数字、下划线）');
}
// known_hosts 一行的公钥 → OpenSSH 同款 SHA256 指纹
function fingerprintOf(hostKey) {
  const blob = Buffer.from(String(hostKey).split(/\s+/)[1] || '', 'base64');
  if (blob.length < 20) throw Error('主机公钥无效');
  return 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}
function pickHostKey(scan) {
  const keys = String(scan).split(/\r?\n/).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.trim().split(/\s+/).slice(1, 3)).filter(([t, k]) => t && k && /^[A-Za-z0-9+/=]+$/.test(k));
  for (const type of ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'ssh-rsa']) {
    const hit = keys.find(([t]) => t === type);
    if (hit) return hit.join(' ');
  }
  return '';
}
/** 起一个子进程，收齐输出；onLine 拿到逐行的标准输出（装机进度） */
const runner = (spawn) => (cmd, args, { input = '', env = sshEnv(), timeout = 60000, onLine } = {}) => new Promise((resolve) => {
  let out = '', err = '', buf = '', done = false;
  const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  const timer = setTimeout(() => { try { p.kill(); } catch { /* 已退出 */ } }, timeout);
  p.stdout.on('data', (d) => {
    out = (out + d).slice(-200000);
    if (!onLine) return;
    buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const l of lines) onLine(l);
  });
  p.stderr.on('data', (d) => { err = (err + d).slice(-20000); });
  p.stdin.on('error', () => {});
  const finish = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out, err }); };
  p.once('error', (e) => { err += e.message; finish(-1); });
  p.once('close', (code) => finish(code));
  p.stdin.end(input);
});
const noForward = ['-o', 'ForwardAgent=no', '-o', 'ForwardX11=no'];

/** 只握手不登录，取主机公钥。dir 是自管的私有目录；extra 是额外的 ssh 参数（只走 IPv4、经前置） */
async function scanHost(run, { dir, host, port, plat = process.platform, extra = [], env = {} }) {
  // 不用 ssh-keyscan：Windows 自带的 9.5 版会提它自己不支持的抗量子密钥交换，次次失败。
  // 改用 ssh 只握手不登录（PreferredAuthentications=none），把主机公钥记进一次性的 known_hosts 再读出来。
  const tmp = path.join(dir, 'probe-' + crypto.randomUUID() + '.known_hosts');
  let hostKey = '', r;
  try {
    r = await run(sshBin('ssh', plat), ['-F', 'none', '-T', ...noForward, ...extra, '-p', String(port), '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile="' + fwd(tmp) + '"', // 路径里可能有空格（用户名），值要带引号
      '-o', 'GlobalKnownHostsFile=none', '-o', 'HashKnownHosts=no', '-o', 'UpdateHostKeys=no', '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=none',
      '-o', 'ConnectTimeout=10', '-o', 'HostKeyAlgorithms=ssh-ed25519,ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256', '-l', 'vpsc-probe', host, 'true'], { timeout: 20000, env: sshEnv(env) });
    hostKey = fs.existsSync(tmp) ? pickHostKey(fs.readFileSync(tmp, 'utf8')) : '';
  } finally { fs.rmSync(tmp, { force: true }); }
  if (!hostKey) throw Error(/^VPSC_FRONT (.*)/m.exec(r?.err || '')?.[1] || '连不上这台服务器的 SSH（' + host + ':' + port + '）：检查 IP、端口和服务器防火墙');
  return { hostKey, fingerprint: fingerprintOf(hostKey), keyType: hostKey.split(' ')[0] };
}

module.exports = { checkTarget, fingerprintOf, pickHostKey, runner, noForward, scanHost, fwd };
