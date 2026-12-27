'use strict';
// 回环本机的网页登录：后台起官方程序拿到授权网址，交给调用方在这个号的隔离窗口里打开；授权后网页跳回本机，官方程序自己收尾。
// 不开终端，不用人复制网址或贴代码。每次都是新网址，由发起它的那个进程等跳转，不会接到别次登录的（State mismatch）。
// 三家都走官方给的途径（12-27 实测 Claude 2.1.354、Codex 0.180.0、反重力）：
// - Claude：stream-json 控制请求 claude_authenticate（VS Code 插件用的那套），返回 automaticUrl。
// - Codex：app-server 的 account/login/start，登完发 account/login/completed。
// - 反重力：agy login 把网址打在输出里，登完自己退出。
// 网址里有一次性校验码：不进日志，不进报错。登录凭据由官方程序自己写，这里不经手。
const { spawn: nodeSpawn } = require('child_process');
const { redactText } = require('./security-egress.js');
const accountCli = require('./platform/account-cli.js');

const TIMING = Object.freeze({ start: 45e3, total: 15 * 60e3, poll: 2000, closed: 20e3, exit: 3000, linger: 3000 });
const LOOPBACK = new Set(['localhost', '127.0.0.1']);

// 还没给出网址就不行：多半是程序太旧，调用方可以退回终端登录
const unsupported = (message) => Object.assign(Error(message), { unsupported: true });
const failure = (value) => redactText(String(value?.message || value || '没有说明原因')).replace(/https?:\/\/\S+/g, '[网址]').slice(0, 200);

/** 只认官方域名，且授权后跳回本机的网址 */
function checkUrl(hosts, value) {
  let url, back;
  try { url = new URL(value); back = new URL(url.searchParams.get('redirect_uri')); } catch { throw unsupported('官方程序给的登录网址看不懂'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname) ||
      url.searchParams.getAll('redirect_uri').length !== 1 || back.hash || back.pathname.startsWith('//') ||
      back.protocol !== 'http:' || !LOOPBACK.has(back.hostname) || !Number(back.port) || back.username || back.password) throw unsupported('官方程序给的登录网址不对');
  return url.href;
}

// 每家：hosts 授权页域名；args 起程序的参数；talk(io) 返回 { line, text, exit, cancel }。
// io.send 发一条 JSON；io.url / io.done / io.fail 报进度。
const FLOWS = {
  claude: {
    hosts: ['claude.ai', 'claude.com', 'platform.claude.com'],
    args: () => ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config'],
    talk(io) {
      const ask = (id, request) => io.send({ type: 'control_request', request_id: id, request });
      ask('init', { subtype: 'initialize' });
      return { line(m) {
        const r = m.type === 'control_response' && m.response;
        if (!r) return;
        if (r.subtype !== 'success') return io.fail(r.error);
        if (r.request_id === 'init') ask('auth', { subtype: 'claude_authenticate', loginWithClaudeAi: true });
        else if (r.request_id === 'auth') { io.url(r.response?.automaticUrl); ask('wait', { subtype: 'claude_oauth_wait_for_completion' }); }
        else if (r.request_id === 'wait') io.done();
      } };
    },
  },
  codex: {
    hosts: ['auth.openai.com'],
    args: () => ['app-server'],
    talk(io) {
      let loginId = '';
      io.send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'vps-console', version: '1' } } });
      return {
        line(m) {
          if ((m.id === 1 || m.id === 2) && m.error) return io.fail(m.error);
          if (m.id === 1) { io.send({ method: 'initialized' }); io.send({ id: 2, method: 'account/login/start', params: { type: 'chatgpt' } }); }
          else if (m.id === 2) { loginId = m.result?.loginId || ''; io.url(m.result?.authUrl); }
          else if (m.method === 'account/login/completed' && loginId && m.params?.loginId === loginId) m.params.success ? io.done() : io.fail(m.params.error);
        },
        cancel() { if (loginId) io.send({ id: 3, method: 'account/login/cancel', params: { loginId } }); },
      };
    },
  },
  agy: {
    hosts: ['accounts.google.com'],
    args: (version) => accountCli.loginArgs('agy', version, false),
    talk(io) {
      let out = '', sent = false;
      return {
        // 网址后面的空白也到了才算完整，免得只拿到半截
        text(chunk) {
          if (sent) return;
          out = (out + chunk).slice(-32e3);
          const m = /(https:\/\/accounts\.google\.com\/[^\s"'\x07\x1b]+)[\s\x07\x1b]/.exec(out);
          if (m) { sent = true; io.url(m[1]); }
        },
        exit(code) { sent && code === 0 ? io.done() : io.fail('官方程序提前退出'); },
      };
    },
  },
};

const authUrl = (tool, value) => checkUrl(FLOWS[tool]?.hosts || [], value);
function officialUrl(tool, url) {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && FLOWS[tool]?.hosts?.includes(url.hostname);
}
const supports = (tool, version) => Object.hasOwn(FLOWS, tool) && FLOWS[tool].args(version).length > 0;

/**
 * 登录一个号。成功才 resolve；带 unsupported 的错误表示还没给出网址就不行。
 * openUrl(url)：在隔离窗口里打开；windowOpen()：那个窗口还开着没有。窗口关掉就当取消。
 */
function login({ tool, bin, version, env, cwd, openUrl, windowOpen = () => true, onStage = () => {}, attach = () => {}, killTree,
  spawn = nodeSpawn, command = accountCli.command, timing = TIMING }) {
  return new Promise((resolve, reject) => {
    const flow = FLOWS[tool];
    if (!supports(tool, version) || !bin) return reject(unsupported('这个程序不支持网页登录'));
    let child, talk, over = false, opened = false, watch = null, seen = false, closedAt = 0, buf = '';
    const timers = [], session = new AbortController();
    const stop = () => { try { killTree ? killTree(child.pid) : child.kill(); } catch { /* 已退出 */ } };
    function finish(error) {
      if (over) return;
      over = true;
      timers.forEach(clearTimeout); clearInterval(watch);
      session.abort();
      if (error) { try { talk?.cancel?.(); } catch { /* 正在退出 */ } }
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        // 先关输入让它自己收尾，不走再结束整棵进程树。
        // 登成了的先留它几秒：它可能刚报成功、还没把成功页回给浏览器，马上关会让人看到「localhost 拒绝连接」，以为没登上
        let late;
        const end = () => {
          late = setTimeout(stop, timing.exit);
          try { child.stdin.end(); } catch { /* 已关 */ }
        };
        if (error) end(); else late = setTimeout(end, timing.linger);
        child.once('exit', () => clearTimeout(late));
      }
      error ? reject(error) : resolve();
    }
    const fail = (value) => finish(opened ? Error('登录没有完成：' + failure(value)) : unsupported('官方程序没给出登录网址：' + failure(value)));
    const io = {
      send(msg) { if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n'); },
      done() { opened ? finish() : fail('没有经过网页授权'); },
      fail,
      url(value) {
        if (over || opened) return;
        let url;
        try { url = checkUrl(flow.hosts, value); } catch (e) { return finish(e); }
        opened = true; clearTimeout(timers[0]);
        Promise.resolve().then(() => openUrl(url, session.signal)).then(() => {
          if (over) return;
          onStage('waiting');
          watch = setInterval(() => {
            if (windowOpen()) { seen = true; closedAt = 0; return; }
            closedAt ||= Date.now();
            // 看到“登录成功”就关窗的，官方程序可能还在换取凭据：等一会儿再算取消
            if (Date.now() - closedAt >= timing.closed) finish(Error(seen ? '隔离窗口关掉了，这次没有登录完成' : '隔离窗口没有打开，请再点一次登录'));
          }, timing.poll);
        }, finish);
      },
    };
    try {
      const [file, argv] = command(bin, flow.args(version));
      child = spawn(file, argv, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch { return finish(unsupported('官方程序启动不了')); }
    timers.push(setTimeout(() => fail('等太久了'), timing.start), setTimeout(() => finish(Error('15 分钟没有登录完成，已停止。请再点一次登录')), timing.total));
    child.once('error', () => finish(unsupported('官方程序启动不了')));
    child.stdin.on('error', () => { /* 进程没了由 close 报 */ });
    child.once('close', (code) => { if (!over) talk?.exit ? talk.exit(code) : fail('官方程序提前退出'); });
    attach(child);
    talk = flow.talk(io);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => talk.text?.(d));
    child.stdout.on('data', (d) => {
      if (talk.text) return talk.text(d);
      buf += d;
      if (buf.length > 8 * 1024 * 1024) return fail('输出太长');
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg && typeof msg === 'object') talk.line(msg);
      }
    });
  });
}

module.exports = { login, supports, checkUrl, authUrl, officialUrl, TIMING };
