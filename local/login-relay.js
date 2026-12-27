'use strict';
// 执行机上的号也在隔离窗口里一次登完：官方程序跑在执行机，网页开在这台电脑，两头用一条 SSH 的标准输入输出说话。
// - serve（执行机那头，node-cli login --web）：起官方程序，把授权网址交过来；网页跳回时替浏览器去敲官方程序的本机端口，把回应带回来。
// - relay（回环这头）：核对网址、在本机同一个端口接住跳转，转给执行机。不用端口转发，执行机上能被访问到的只有这一个回调口。
// 每行一条：VPSC_WEB {…}。网址和跳转里有一次性校验码：不进日志，不进报错。
const http = require('http');
const webLogin = require('../remote/web-login.js');
const { redactText } = require('../remote/security-egress.js');

const MARK = 'VPSC_WEB ', LINE_MAX = 4 * 1024 * 1024, BODY_MAX = 1024 * 1024;
const okPath = (p, back) => typeof p === 'string' && p.length <= 16384 &&
  /^\/(?!\/)[\x21-\x7e]*$/.test(p) && !/[\\#]/.test(p) && p.split('?', 1)[0] === back.pathname;
function safeLocation(tool, back, value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(value) || /[\\#]/.test(value) || value.startsWith('//')) return;
  try {
    const url = new URL(value, back);
    if (value.startsWith('/') && url.origin === back.origin) return value;
    if (/^https:\/\//i.test(value) && webLogin.officialUrl(tool, url) &&
        ![...url.searchParams.keys()].some(k => /^(?:code|state|code_challenge|.*token)$/i.test(k))) return url.href;
  } catch { /* 无效的跳转地址 */ }
}
// 只读取官方 CLI 的精确回调。目标来自经过校验的 redirect_uri，不取请求里的主机或端口。
function readCallback(back, path) {
  return new Promise(resolve => {
    const fail = () => resolve({ status: 502 });
    const req = http.get({ host: '127.0.0.1', port: back.port, path, agent: false,
      headers: { host: back.host, accept: 'text/html,*/*' }, timeout: 60e3 }, res => {
      const parts = [];
      let size = 0;
      res.on('data', d => {
        size += d.length;
        if (size > BODY_MAX) res.destroy(Error('响应过大')); else parts.push(d);
      });
      res.on('error', fail);
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: Buffer.concat(parts) }));
    });
    req.on('timeout', () => req.destroy(Error('超时'))).on('error', fail);
  });
}

// 不回显 CLI 的 HTML、脚本和错误原文，地址栏和当前历史项不保留授权参数。
function completion(res, status) {
  res.writeHead(status >= 400 ? status : 200, { 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" });
  res.end('<!doctype html><meta charset="utf-8"><script>history.replaceState(null,"",location.pathname)</script>' +
    (status >= 400 ? '登录未完成，请回到回环重试。' : '授权已提交，请回到回环查看登录结果。'));
}

// Windows 本机登录：浏览器只把明文 HTTP 交给这里。只处理本次回调，绝不提供任意转发。
function localCallback(tool, value) {
  const auth = new URL(webLogin.authUrl(tool, value));
  const back = new URL(auth.searchParams.get('redirect_uri'));
  const state = auth.searchParams.get('state');
  let used = false;
  return async (req, res) => {
    const path = req.url.slice(back.origin.length);
    if (used || req.method !== 'GET' || req.headers.host !== back.host || !req.url.startsWith(back.origin + '/') ||
        !okPath(path, back)) return res.writeHead(403).end();
    const params = new URL(req.url).searchParams;
    if ((state !== null && (params.getAll('state').length !== 1 || params.get('state') !== state)) ||
        (!params.has('code') && !params.has('error'))) return completion(res, 403);
    used = true;
    const { status, location } = await readCallback(back, path);
    if (status >= 300 && status < 400) {
      const next = safeLocation(tool, back, location);
      if (!next) return completion(res, 502);
      if (next.startsWith('https://')) return res.writeHead(303, { location: next }).end();
    }
    completion(res, status);
  };
}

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
  const visit = async (m) => {
    if (!back || !okPath(m.path, back)) return say({ id: m.id, status: 403 });
    const { status, location, body } = await readCallback(back, m.path);
    say({ id: m.id, status, location: safeLocation(tool, back, location), body: body?.toString('base64') });
  };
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
      openUrl: async (url) => { back = new URL(new URL(webLogin.authUrl(tool, url)).searchParams.get('redirect_uri')); say({ url }); } });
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
    let over = false, watch = null, closedAt = 0, seen = false, last = '', seq = 0, got = false;
    const waiting = new Map(), servers = new Set(), session = new AbortController();
    const proc = start();
    const shut = () => {
      waiting.clear();
      for (const listener of servers) { listener.close(); listener.closeAllConnections(); }
      servers.clear();
    };
    // told：执行机说有结果了。它会等成功页（或报错页）回完再自己退出，这边跟着它收；别的情况是这边不等了，叫它停
    function finish(error, told = false) {
      if (over) return;
      over = true; clearTimeout(slow); clearTimeout(total); clearInterval(watch);
      session.abort();
      if (error) shut();
      if (!told) { try { proc.stdin.end(); } catch { /* 已断 */ } }
      setTimeout(() => { try { proc.kill(); } catch { /* 已退出 */ } }, timing.linger + timing.exit + 5000).unref();
      error ? reject(error) : resolve();
    }
    const slow = setTimeout(() => finish(Error('执行机一直没给出登录网址，请再点一次登录')), timing.start + 45e3);
    const total = setTimeout(() => finish(Error('15 分钟没有登录完成，已停止。请再点一次登录')), timing.total + 60e3);
    const send = (o) => { if (proc.stdin.writable) proc.stdin.write(MARK + JSON.stringify(o) + '\n'); };

    async function serveBack(back) {
      const host = back.host;
      const handle = (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Connection', 'close');
        const plain = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }); res.end(text); };
        // 只替登录网页跳转这一件事，别的网站借这个口打不进来
        if (over || req.method !== 'GET' || req.headers.host !== host || !okPath(req.url, back)) return plain(403, '不接受这个请求');
        if (waiting.size >= 16) return plain(503, '请求太多');
        const id = ++seq;
        waiting.set(id, (m) => {
          waiting.delete(id);
          const status = Number.isInteger(m.status) && m.status >= 200 && m.status <= 599 ? m.status : 502;
          const location = safeLocation(tool, back, m.location);
          const raw = m.body ?? '';
          if (typeof raw !== 'string' || raw.length > 4 * Math.ceil(BODY_MAX / 3) || Buffer.from(raw, 'base64').length > BODY_MAX ||
              status === 502 || (status >= 300 && status < 400 && !location) || (m.location != null && !location)) {
            return completion(res, 502);
          }
          // 只把浏览器送到本次允许的官方页面；相对跳转在这里收尾，不给执行机其它路径开口子。
          if (status >= 300 && status < 400 && location.startsWith('https://')) return res.writeHead(303, { location }).end();
          return completion(res, status);
        });
        res.once('close', () => waiting.delete(id));
        send({ id, path: req.url });
      };
      const listen = (host) => new Promise((yes, no) => {
        const server = http.createServer(handle);
        servers.add(server);
        server.once('error', (e) => {
          if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code)) { servers.delete(server); return yes(); }
          const err = Error(e.code === 'EADDRINUSE' ? '这台电脑的 ' + back.port + ' 端口正被占用，先结束其他登录再试'
            : '这台电脑接不了登录跳转：' + (e.code || '未知错误'));
          no(err); finish(err);
        });
        server.listen({ port: Number(back.port), host, ipv6Only: host === '::1' }, () => {
          if (over) server.close();
          yes();
        });
      });
      await listen('127.0.0.1');
      if (!over && back.hostname === 'localhost') await listen('::1');
    }
    async function opened(value) {
      if (got || over) return;
      got = true; clearTimeout(slow);
      // 执行机说的不能全信：照样只认官方域名、只跳回本机
      const url = webLogin.authUrl(tool, value);
      await serveBack(new URL(new URL(url).searchParams.get('redirect_uri')));
      if (over) return shut();
      await openWindow(url, session.signal);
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

module.exports = { serve, relay, localCallback, MARK };
