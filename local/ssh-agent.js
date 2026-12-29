'use strict';
// 回环自带的 ssh-agent：私钥只在本进程内存里，ssh 要登录时来要一次签名（docs/ssh-lane.md）。
// 为什么不用别的办法：ssh 只认明文文件或 agent。写临时明文文件会落盘；给钥匙加口令要靠交互问，和 BatchMode=yes 冲突；
// 系统自带的 ssh-agent 服务默认是停的，启动它要管理员权限。
// 地址是随机名字的命名管道（别的系统是私有目录里的套接字）。Windows 的默认权限只许本用户和管理员写，别的用户发不了请求。
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const keys = require('./ssh-keys.js');

const MSG = { FAILURE: 5, LIST: 11, KEYS: 12, SIGN: 13, SIGNED: 14, ADD: 17 };
const MAX = 256 * 1024;
const { str, u32, mpint, reader } = keys;

function sign(jwk, data, flags) {
  const type = keys.typeOf(jwk), key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  if (type === 'ssh-ed25519') return Buffer.concat([str(type), str(crypto.sign(null, data, key))]);
  if (type === 'ssh-rsa') {
    const hash = flags & 4 ? 'sha512' : flags & 2 ? 'sha256' : '';
    if (!hash) return null; // 老服务器要的 SHA-1 签名不给
    return Buffer.concat([str('rsa-sha2-' + hash.slice(3)), str(crypto.sign(hash, data, key))]);
  }
  const rs = crypto.sign({ 'ecdsa-sha2-nistp256': 'sha256', 'ecdsa-sha2-nistp384': 'sha384', 'ecdsa-sha2-nistp521': 'sha512' }[type], data, { key, dsaEncoding: 'ieee-p1363' });
  return Buffer.concat([str(type), str(Buffer.concat([mpint(rs.subarray(0, rs.length / 2)), mpint(rs.subarray(rs.length / 2))]))]);
}

/** 只有本进程能放钥匙进来；外面发来的「添加钥匙」一律不收 */
function agent({ plat = process.platform } = {}) {
  const held = new Map(); // 编号 → { jwk, blob, comment }
  const name = 'vpsc-agent-' + crypto.randomBytes(16).toString('hex');
  let dir = '', server = null, address = '';
  const conns = new Set();
  function answer(m) {
    const r = reader(m), type = r.byte();
    if (type === MSG.LIST) {
      const list = [...held.values()];
      return Buffer.concat([Buffer.from([MSG.KEYS]), u32(list.length), ...list.flatMap((k) => [str(k.blob), str(k.comment)])]);
    }
    if (type === MSG.SIGN) {
      const blob = r.str(), data = r.str(), flags = r.u32();
      const k = [...held.values()].find((x) => x.blob.equals(blob)), sig = k && sign(k.jwk, data, flags);
      if (sig) return Buffer.concat([Buffer.from([MSG.SIGNED]), str(sig)]);
    }
    return Buffer.from([MSG.FAILURE]); // 会话绑定、添加、删除、加锁这些都不支持，ssh 不介意
  }
  function serve(sock) {
    conns.add(sock);
    sock.on('error', () => {}); sock.on('close', () => conns.delete(sock));
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (!n || n > MAX) return sock.destroy();
        if (buf.length < 4 + n) return;
        let out;
        try { out = answer(buf.subarray(4, 4 + n)); } catch { out = Buffer.from([MSG.FAILURE]); }
        buf = buf.subarray(4 + n);
        sock.write(str(out));
      }
    });
  }
  /** 开始听并返回地址。listen 返回时已经在听，可以马上起 ssh */
  function listen() {
    if (server) return address;
    // 套接字路径最长约 100 个字，所以不放在数据目录里
    if (plat === 'win32') address = '\\\\.\\pipe\\' + name;
    else { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-agent-')); address = path.join(dir, 's'); }
    server = net.createServer(serve);
    server.on('error', () => close());
    server.listen(address); server.unref();
    return address;
  }
  function close() {
    held.clear();
    for (const s of conns) s.destroy();
    try { server?.close(); } catch { /* 没开起来 */ }
    server = null;
    if (dir) { fs.rmSync(dir, { recursive: true, force: true }); dir = ''; }
  }
  return {
    listen, close,
    /** 写进 ssh 选项的写法：OpenSSH 会把 \\ 当转义，Windows 的管道用正斜杠一样能开 */
    option: () => listen().replace(/\\/g, '/'),
    add: (id, jwk, comment = '') => { held.set(id, { jwk, blob: keys.blobOf(jwk), comment }); },
    drop: (id) => held.delete(id),
    has: (id) => held.has(id),
  };
}

const JS = "process.stdout.write((process.env.VPSC_ASKPASS_SECRET||'')+String.fromCharCode(10))";
/** 给 ssh 自动应答密码的小脚本。脚本固定不变，密码只在子进程环境变量里 */
function askpassHelper(dir, plat = process.platform) {
  const win = plat === 'win32', f = path.join(dir, win ? 'askpass.cmd' : 'askpass.sh');
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const body = win ? '@"' + process.execPath + '" -e "' + JS + '"\r\n' : '#!/bin/sh\nexec ' + q(process.execPath) + ' -e ' + q(JS) + '\n';
  if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== body) fs.writeFileSync(f, body, { mode: 0o700 }); // guard:ok 只有固定脚本，不含密码
  return f;
}
module.exports = { agent, sign, askpassHelper, MSG };
