'use strict';
// 给执行机上的号登录时，在这台电脑上开它专用的隔离窗口，网页和终端走同一个专属出口（R1222-H4）。
// - 路径：Chrome → 本机 127.0.0.1 随机端口 → 回环自管的 SSH → 执行机上的临时转接（LOGIN_BRIDGE）→ 这个号的专属出口。
//   代理账密一直留在执行机上；从本机直连专属代理，claude.ai 会断开（12-23 实测）。
// - 先经这条线查一次出口 IP，和执行机刚核对的一致才开窗口。线断了窗口就没网，不会改走本机网络。
// - 窗口开着就保持这条线，断了自动重连；窗口关掉后收线。
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const slotProxy = require('./slot-proxy.js');
const { redactText } = require('../remote/security-egress.js');

const UP_MS = 30000, TICK_MS = 15000, GRACE_MS = 60000;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function loginWindow({ dir, openBridge, launch = slotProxy.launchIsolatedBrowser, isOpen = slotProxy.isolatedBrowserOpen,
  probe = slotProxy.probeExitIp, port = freePort, upMs = UP_MS, now = Date.now, log = () => {} }) {
  const root = path.join(dir, 'vps', 'browsers');
  const lines = new Map(); // 执行机/程序/账号 → { port, ip, proc, profile, at, job }
  let timer = null;

  function hangUp(line) {
    const p = line.proc;
    line.proc = null;
    if (p) {
      try { p.stdin.end(); } catch { /* 已断开 */ }
      try { p.kill(); } catch { /* 已退出 */ }
    }
  }
  function connect(line) {
    return new Promise((resolve, reject) => {
      const sock = '/home/worker/.vpsc-node/login-' + crypto.randomBytes(8).toString('hex') + '.sock';
      const p = openBridge(line.name, line.port, sock);
      let out = '', err = '', done = false;
      const finish = (e) => {
        if (done) return;
        done = true; clearTimeout(late);
        if (!e) return resolve();
        if (line.proc === p) hangUp(line);
        reject(Error(redactText(e.message)));
      };
      const late = setTimeout(() => finish(Error('连执行机超时')), upMs);
      line.proc = p;
      p.stdin.on('error', () => { /* 断了由 close 报 */ });
      p.stdout.on('data', (d) => {
        out = (out + d).slice(-4000);
        const bad = /VPSC_BRIDGE_ERR (.*)/.exec(out);
        if (bad) finish(Error(bad[1]));
        else if (/VPSC_BRIDGE_UP/.test(out)) finish();
      });
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      p.once('error', (e) => { err += e.message; });
      p.once('close', () => {
        if (line.proc === p) line.proc = null;
        finish(Error(err.trim().split(/\r?\n/).filter(Boolean).pop() || '连接断了'));
      });
      p.stdin.write(JSON.stringify({ executor: line.tool, slot: line.slot, sock, authToken: line.authToken }) + '\n');
    });
  }
  function drop(key) {
    const line = lines.get(key);
    if (!line) return;
    lines.delete(key); hangUp(line);
    if (!lines.size) { clearInterval(timer); timer = null; }
  }
  async function verify(key, line) {
    const proc = line.proc;
    const proxyUrl = 'http://bridge:' + line.authToken + '@127.0.0.1:' + line.port;
    try {
      const seen = await probe(proxyUrl, { timeoutMs: 15000 });
      if (!proc || proc !== line.proc || lines.get(key) !== line) throw Error('核对出口时连接已断开');
      if (!seen.ok || !seen.ip) throw Error('经执行机查不到出口：' + redactText(seen.error).slice(0, 200));
      if (seen.ip !== line.ip) {
        drop(key);
        throw Error('窗口和执行机的出口对不上，已停止登录');
      }
      line.verified = proc;
      return { proxyUrl, seen };
    } catch (e) { hangUp(line); throw e; }
  }
  function tick() {
    for (const [key, line] of lines) {
      if (line.job) continue;
      if (!isOpen(line.profile)) { if (now() - line.at > GRACE_MS) drop(key); continue; }
      if (line.proc) continue;
      line.job = connect(line).then(() => verify(key, line)).catch((e) => {
        hangUp(line);
        log('vps-login-window', line.name, redactText(e.message));
      }).finally(() => { line.job = null; });
    }
  }

  // ip：执行机刚核对过的出口。同一个出口沿用原来的端口，还开着的窗口接着能用；出口换了就换端口，旧窗口会被要求先关掉
  // page：官方程序给的授权网址（local/login-relay.js）；不给就开这家的登录首页，由人把终端里的网址贴进来
  async function open(name, tool, slot, ip, page = '', signal) {
    const url = page || slotProxy.DEVICE_LOGIN_URLS[tool] || slotProxy.DEFAULT_LOGIN_URLS[tool];
    if (!url) return null; // 这个程序没有登录网页
    if (!ip) throw Error('执行机没报出口 IP，没法核对');
    const key = [name, tool, slot].join('/');
    if (lines.get(key)?.job) await lines.get(key).job;
    if (lines.has(key) && lines.get(key).ip !== ip) drop(key);
    let line = lines.get(key);
    // 同一个窗口重连沿用原令牌。切换出口或收线后重新生成，仅通过 SSH 标准输入交给执行机。
    if (!line) lines.set(key, line = { name, tool, slot, ip, port: await port(), authToken: crypto.randomBytes(32).toString('hex'),
      proc: null, profile: '', at: now(), job: null });
    const job = (async () => {
      if (!line.proc) await connect(line);
      const { proxyUrl, seen } = await verify(key, line);
      const r = await launch({
        dataDir: path.join(root, name), tool, slot, proxyUrl, url, oauth: Boolean(page), signal,
        // 重连核验期间旧窗口仍指着原端口。只有已核对过的这条 SSH 连接才允许新建隧道。
        dial: (...args) => {
          if (!line.proc || line.verified !== line.proc) return Promise.reject(Error('执行机出口尚未核对'));
          return slotProxy.connectThroughProxy(...args);
        },
        ...(seen.timezone && { timezone: seen.timezone }),
        ...(seen.country && { country: seen.country }),
      });
      line.profile = r.userDataDir; line.at = now();
    })();
    line.job = job.catch(() => {}).finally(() => { line.job = null; });
    try { await job; }
    catch (e) { if (lines.get(key) === line && (!line.profile || !isOpen(line.profile))) drop(key); throw e; }
    if (!timer) { timer = setInterval(tick, TICK_MS); timer.unref?.(); }
    return { ok: true };
  }
  function opened(name, tool, slot) {
    const line = lines.get([name, tool, slot].join('/'));
    return Boolean(line?.profile && isOpen(line.profile));
  }
  // 移除执行机：收线，网页登录资料挪进回收处，免得以后同名的机器接着用
  function forget(name) {
    for (const [key, line] of lines) if (line.name === name) drop(key);
    const from = path.join(root, name);
    try {
      if (!fs.lstatSync(from, { throwIfNoEntry: false })) return;
      const bin = path.join(root, slotProxy.RETIRED_DIR);
      fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
      fs.renameSync(from, path.join(bin, name + '-' + now()));
    } catch {
      const warning = '执行机已移除，但隔离浏览器资料归档失败。请关闭旧窗口并检查资料目录，暂勿添加同名执行机';
      log('vps-login-window', warning);
      return warning;
    }
  }
  function stop() { for (const key of [...lines.keys()]) drop(key); }
  return { open, opened, forget, stop, _t: { lines, tick } };
}

module.exports = { loginWindow };
