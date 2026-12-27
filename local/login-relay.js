'use strict';
// 执行机上的号也在隔离窗口里一次登完：官方程序跑在执行机，网页开在这台电脑，两头用一条 SSH 的标准输入输出说话。
// - serve（执行机那头，node-cli login --web）：起官方程序，把授权网址交过来；网页跳回时替浏览器去敲官方程序的本机端口，把回应带回来。
// - relay（回环这头）：核对网址、在本机同一个端口接住跳转，转给执行机。不用端口转发，执行机上能被访问到的只有这一个回调口。
// 每行一条：VPSC_WEB {…}。网址和跳转里有一次性校验码：不进日志，不进报错。
const http = require('http');
const webLogin = require('../remote/web-login.js');
const { redactText } = require('../remote/security-egress.js');

const MARK = 'VPSC_WEB ', LINE_MAX = 4 * 1024 * 1024, BODY_MAX = 1024 * 1024;
const okPath = (p) => typeof p === 'string' && p.length <= 16384 && /^\/[\x21-\x7e]*$/.test(p);
const clean = (s) => redactText(String(s || '')).replace(/https?:\/\/\S+/g, '[网址]').slice(0, 200);

// 按行拆，只认带记号的；别的（出口提示、官方程序的话）交给 other
function lines(stream, onMessage, other = () => {}) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    if (buf.length > LINE_MAX) { buf = ''; return stream.destroy(); }
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith(MARK)) { if (line) other(line); continue; }
      let m; try { m = JSON.parse(line.slice(MARK.length)); } catch { continue; }
      if (m && typeof m === 'object') onMessage(m);
    }
  });
}

/** 执行机那头。登成才 resolve；那头断开或说取消，就结束官方程序 */
async function serve({ tool, bin, version, cwd, env, attach = () => {}, killTree, input = process.stdin, output = process.stdout, timing = webLogin.TIMING, login = webLogin.login }) {
  let back = null, gone = false, child = null;
  const visits = new Set();
  output.on('error', () => { gone = true; });
  const say = (o) => { if (!gone) output.write(MARK + JSON.stringify(o) + '\n'); };
  const visit = (m) => new Promise((resolve) => {
    const answer = (status, headers = {}, body = '') => { say({ id: m.id, status, type: headers['content-type'], location: headers.location, body: body.toString('base64') }); resolve(); };
    if (!back || !okPath(m.path)) return answer(400);
    const req = http.get({ host: back.hostname, port: back.port, path: m.path, headers: { host: back.host, accept: 'text/html,*/*' }, timeout: 60e3 }, (res) => {
      const parts = []; let size = 0;
      res.on('data', (d) => { size += d.length; if (size > BODY_MAX) res.destroy(Error('太大')); else parts.push(d); });
      res.on('error', () => answer(502));
      res.on('end', () => answer(res.statusCode, res.headers, Buffer.concat(parts)));
    });
    req.on('timeout', () => req.destroy(Error('超时'))).on('error', () => answer(502));
  });
  lines(input, (m) => {
    if (!Number.isSafeInteger(m.id)) return;
    const job = visit(m); visits.add(job); job.then(() => visits.delete(job));
  });
  for (const e of ['end', 'close', 'error']) input.on(e, () => {
    gone = true;
    if (!back) try { child?.kill(); } catch { /* 已退出 */ } // 网址还没给出来：没有窗口可等，直接收
  });
  try {
    await login({ tool, bin, version, cwd, env, killTree, timing: { ...timing, poll: Math.min(timing.poll, 500), closed: 0 },
      attach: (c) => { child = c; attach(c); }, windowOpen: () => !gone,
      openUrl: async (url) => { back = new URL(new URL(url).searchParams.get('redirect_uri')); say({ url }); } });
    say({ done: true });
  } catch (e) {
    say({ error: clean(e.message), ...(e.unsupported && { unsupported: true }) });
    throw e;
  } finally {
    // 成功页可能还在路上：等官方程序自己收尾、跳转都回完再走
    const end = child && child.exitCode === null && child.signalCode === null ? new Promise((r) => child.once('exit', r)) : null;
    const late = new Promise((r) => setTimeout(r, timing.linger + timing.exit + 2000).unref());
    await Promise.race([Promise.all([end, ...visits]), late]);
  }
}

/**
 * 回环这头。start() 起那条 SSH；openWindow(url) 在隔离窗口里打开；windowOpen() 窗口还在不在。
 * 登成才 resolve；带 unsupported 的错误表示没走到网页就不行，可以退回终端。
 */
function relay({ tool, start, openWindow, windowOpen = () => true, onStage = () => {}, timing = webLogin.TIMING }) {
  return new Promise((resolve, reject) => {
    let over = false, server = null, watch = null, closedAt = 0, seen = false, last = '', seq = 0, got = false;
    const waiting = new Map();
    const proc = start();
    const shut = () => { server?.close(); server?.closeAllConnections?.(); };
    // told：执行机说有结果了。它会等成功页（或报错页）回完再自己退出，这边跟着它收；别的情况是这边不等了，叫它停
    function finish(error, told = false) {
      if (over) return;
      over = true; clearTimeout(slow); clearTimeout(total); clearInterval(watch);
      if (!told) { try { proc.stdin.end(); } catch { /* 已断 */ } }
      setTimeout(() => { try { proc.kill(); } catch { /* 已退出 */ } }, timing.linger + timing.exit + 5000).unref();
      error ? reject(error) : resolve();
    }
    const slow = setTimeout(() => finish(Error('执行机一直没给出登录网址，请再点一次登录')), timing.start + 45e3);
    const total = setTimeout(() => finish(Error('15 分钟没有登录完成，已停止。请再点一次登录')), timing.total + 60e3);
    const send = (o) => { if (proc.stdin.writable) proc.stdin.write(MARK + JSON.stringify(o) + '\n'); };

    function serveBack(back) {
      const hosts = new Set(['localhost:' + back.port, '127.0.0.1:' + back.port]);
      server = http.createServer((req, res) => {
        const plain = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end(text); };
        // 只替登录网页跳转这一件事，别的网站借这个口打不进来
        if (req.method !== 'GET' || !hosts.has(req.headers.host) || !okPath(req.url)) return plain(403, '不接受这个请求');
        if (waiting.size >= 16) return plain(503, '请求太多');
        const id = ++seq;
        waiting.set(id, (m) => {
          waiting.delete(id);
          const status = Number.isInteger(m.status) && m.status >= 200 && m.status <= 599 ? m.status : 502;
          if (status === 502) return plain(502, '执行机没有回应。请回到回环看登录结果。');
          const headers = { 'cache-control': 'no-store', connection: 'close' };
          if (typeof m.type === 'string' && /^[\x20-\x7e]{1,200}$/.test(m.type)) headers['content-type'] = m.type;
          if (typeof m.location === 'string' && /^(?:https?:\/\/|\/)[\x21-\x7e]*$/.test(m.location)) headers.location = m.location;
          res.writeHead(status, headers); res.end(Buffer.from(String(m.body || ''), 'base64'));
        });
        send({ id, path: req.url });
      });
      return new Promise((yes, no) => {
        server.once('error', (e) => no(Error(e.code === 'EADDRINUSE' ? `这台电脑的 ${back.port} 端口正被占用，多半是另一个登录还没结束。先登完或关掉它，再点一次登录` : '这台电脑接不了登录跳转：' + (e.code || '未知错误'))));
        server.listen(Number(back.port), '127.0.0.1', yes);
      });
    }
    async function opened(value) {
      if (got) return;
      got = true; clearTimeout(slow);
      // 执行机说的不能全信：照样只认官方域名、只跳回本机
      const url = webLogin.authUrl(tool, value);
      await serveBack(new URL(new URL(url).searchParams.get('redirect_uri')));
      if (over) return shut();
      await openWindow(url);
      if (over) return;
      onStage('waiting');
      watch = setInterval(() => {
        if (windowOpen()) { seen = true; closedAt = 0; return; }
        closedAt ||= Date.now();
        if (Date.now() - closedAt >= timing.closed) finish(Error(seen ? '隔离窗口关掉了，这次没有登录完成' : '隔离窗口没有打开，请再点一次登录'));
      }, timing.poll);
    }
    lines(proc.stdout, (m) => {
      if (m.id !== undefined) return waiting.get(m.id)?.(m);
      if (typeof m.url === 'string') return void opened(m.url).catch(finish);
      if (m.done && got) return finish(null, true);
      if (typeof m.error === 'string') finish(Object.assign(Error(clean(m.error)), { unsupported: m.unsupported === true && !got }), true);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { last = (last + d).slice(-2000); });
    proc.stdin.on('error', () => { /* 断了由 close 报 */ });
    proc.once('error', (e) => finish(Error('连不上执行机：' + clean(e.message))));
    proc.once('close', () => {
      for (const reply of [...waiting.values()]) reply({});
      finish(Error('和执行机的连接断了，没有登录完成：' + (clean(last.trim().split(/\r?\n/).filter(Boolean).pop()) || '没有说明原因')));
      shut();
    });
  });
}

module.exports = { serve, relay, MARK };
