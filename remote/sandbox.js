'use strict';
// 执行者沙箱的共用件：bubblewrap 命令、出网 CONNECT 代理。工作流（flow.js）和 Linux 执行节点都用这一份。
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// 代理只接受 CONNECT。一次解析并核对全部地址，拨号时直接使用同一批数字 IP。
const net = require('net');
const http = require('http');
const dns = require('dns').promises;
const forbidden = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
]) forbidden.addSubnet(ip, bits);
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  forbidden.addSubnet(ip, bits, 'ipv6');
}

async function publicTarget(authority, lookup = dns.lookup.bind(dns), interfaces = os.networkInterfaces) {
  const m = /^(?:\[([a-fA-F0-9:._]+)\]|([a-zA-Z0-9.-]{1,253})):(\d{1,5})$/.exec(authority);
  if (!m || Number(m[3]) < 1 || Number(m[3]) > 65535 || (m[1] && !net.isIPv6(m[1]))) throw new Error('目标格式无效');
  const host = m[1] || m[2];
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  const local = new net.BlockList();
  for (const nic of Object.values(interfaces()).flat()) {
    if (nic && net.isIP(nic.address)) local.addAddress(nic.address, net.isIPv6(nic.address) ? 'ipv6' : 'ipv4');
  }
  for (const { address } of addresses) {
    const v = net.isIP(address);
    const family = v === 6 ? 'ipv6' : 'ipv4';
    if (!v || address.includes('%') || (v === 6 && !globalV6.check(address, 'ipv6')) ||
        forbidden.check(address, family) || local.check(address, family)) throw new Error('只允许公网目标');
  }
  if (!addresses.length) throw new Error('没有公网地址');
  const chosen = addresses.find(({ address }) => net.isIPv4(address)) || addresses[0];
  return { host: chosen.address, port: Number(m[3]) };
}

function jobProxy(server, maxConnections = 64, connectTimeoutMs = 15000) {
  const clients = new Set();
  // 给超额请求留少量连接返回 503，未发完整请求头的连接也限时。
  server.maxConnections = maxConnections + 8;
  server.headersTimeout = connectTimeoutMs;
  server.setTimeout(connectTimeoutMs);
  server.on('connection', (socket) => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => clients.delete(socket));
  });
  return {
    server,
    listen(socket) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socket, () => { server.removeListener('error', reject); resolve(); });
      });
    },
    close() {
      for (const socket of clients) socket.destroy();
      if (!server.listening) return Promise.resolve();
      return new Promise((done) => server.close(done));
    },
  };
}

// 走上游住宅代理时的目标检查：域名不在本机解析，原样交给上游远端解析（防 DNS 泄露）。
// 只认规范的 IPv4 字面地址和带点的公网域名；IPv6 一律拒（出网禁 IPv6），内网段、本机名和发信端口也拒。
const MAIL_PORTS = new Set([25, 465, 587]);
function authorityHost(authority) {
  const m = /^(?:\[([a-fA-F0-9:._]+)\]|([a-zA-Z0-9.-]{1,253})):\d{1,5}$/.exec(String(authority || ''));
  return m ? (m[1] || m[2]).toLowerCase().replace(/\.$/, '') : '';
}

function allowedHost(host, allowedHosts = []) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return true;
  const value = String(host || '').toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const rule = String(entry || '').trim().toLowerCase().replace(/\.$/, '');
    if (!rule) return false;
    if (rule.startsWith('*.')) return value.endsWith('.' + rule.slice(2)) && value !== rule.slice(2);
    return value === rule;
  });
}

function upstreamTarget(authority, { allowedHosts = [] } = {}) {
  const m = /^(?:\[([a-fA-F0-9:._]+)\]|([a-zA-Z0-9.-]{1,253})):(\d{1,5})$/.exec(authority);
  const port = m && Number(m[3]);
  if (!m || port < 1 || port > 65535) throw new Error('目标格式无效');
  if (m[1]) throw new Error('出网不走 IPv6');
  if (MAIL_PORTS.has(port)) throw new Error('不许直接发邮件');
  const host = m[2].toLowerCase().replace(/\.$/, '');
  if (!allowedHost(host, allowedHosts)) throw new Error('目标不在生产域名白名单');
  if (net.isIPv4(host)) {
    if (forbidden.check(host, 'ipv4')) throw new Error('只允许公网目标');
    return { host, port };
  }
  // 「127.1」「2130706433」「0x7f.1」这类非规范写法上游可能当 IP 用，一律拒。
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ||
      /^\d+$/.test(labels[labels.length - 1]) || labels.some((l) => /^0x[0-9a-f]*$/.test(l)) ||
      /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|arpa)$/.test(host)) throw new Error('只允许公网目标');
  return { host, port };
}

// dial 返回未连上的套接字（等 connect 事件），或返回 Promise（上游代理拨号：交回时已接通，失败就拒，不回落直连）。
function authHeader(token) {
  return 'Basic ' + Buffer.from(`bridge:${token}`, 'utf8').toString('base64');
}

function authMatches(value, token) {
  if (!token || typeof value !== 'string') return false;
  const want = Buffer.from(authHeader(token));
  const got = Buffer.from(value.trim());
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function outboundProxy(resolve = publicTarget, dial = net.connect, options = {}) {
  const requireAuth = options.requireAuth !== false;
  const authToken = requireAuth ? String(options.authToken || crypto.randomBytes(32).toString('hex')) : '';
  const maxConnections = Number.isInteger(Number(options.maxConnections)) && Number(options.maxConnections) > 0 ? Number(options.maxConnections) : 64;
  const connectTimeoutMs = Number.isInteger(Number(options.connectTimeoutMs)) && Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 15000;
  const idleTimeoutMs = Number.isInteger(Number(options.idleTimeoutMs)) && Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : 60000;
  const allowedHosts = Array.isArray(options.allowedHosts) ? options.allowedHosts.filter(Boolean) : [];
  const resolveTarget = allowedHosts.length
    ? (authority) => {
      const host = authorityHost(authority);
      if (!host || !allowedHost(host, allowedHosts)) throw new Error('目标不在生产域名白名单');
      return resolve(authority);
    }
    : resolve;
  const active = new Set();
  const children = new Set();
  let expectedClose = false, failed = false, authFile;
  const removeAuthFile = () => {
    if (!authFile) return;
    try { fs.unlinkSync(authFile); } catch { /* 临时目录由调用方回收 */ }
    authFile = undefined;
  };
  const killChild = (child) => {
    if (child.exitCode != null || child.signalCode != null) return;
    if (Number.isSafeInteger(child.pid) && child.pid > 0) {
      // Windows 结束整棵子树。Linux 独立进程组随组长一起退出。
      try { require('./platform/index.js').killTree(child.pid); } catch { /* 仍要结束直接子进程 */ }
    }
    try { child.kill?.('SIGKILL'); } catch { /* 已退出 */ }
  };
  const fatal = (err) => {
    if (expectedClose || failed) return;
    failed = true;
    removeAuthFile();
    void job.close();
    for (const child of children) killChild(child);
    children.clear();
    try { options.onFatal?.(err instanceof Error ? err : Error(String(err || 'bridge-closed'))); } catch { /* ignore */ }
  };
  const server = http.createServer((_req, res) => { res.writeHead(405, { connection: 'close' }); res.end(); });
  const job = jobProxy(server, maxConnections, connectTimeoutMs);
  server.on('error', fatal);
  server.on('close', () => fatal(Error('egress bridge closed unexpectedly')));
  server.on('connect', async (req, client, head) => {
    if (failed || expectedClose || active.size >= maxConnections) {
      client.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\n\r\n');
      return;
    }
    if (requireAuth && !authMatches(req.headers['proxy-authorization'], authToken)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="vps-console-loopback"\r\nConnection: close\r\n\r\n');
      return;
    }
    active.add(client);
    let up, established = false;
    const deadline = setTimeout(() => {
      active.delete(client);
      if (!client.destroyed) client.end('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n', () => client.destroy());
      up?.destroy?.();
    }, connectTimeoutMs);
    client.once('close', () => {
      clearTimeout(deadline);
      active.delete(client);
      up?.destroy?.();
    });
    if (options.authorize) {
      let allowed = false;
      try { allowed = await options.authorize(client) === true; } catch { /* 查不出是谁在连：不放行 */ }
      if (client.destroyed || client.writableEnded) return;
      if (!allowed) {
        clearTimeout(deadline);
        active.delete(client);
        client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
    }
    let target;
    try { target = await resolveTarget(req.url); }
    catch {
      clearTimeout(deadline);
      active.delete(client);
      if (!client.destroyed && !client.writableEnded) client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (client.destroyed || client.writableEnded) return;
    const refuse = () => {
      clearTimeout(deadline);
      active.delete(client);
      if (!client.destroyed && !client.writableEnded) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    };
    const open = (up) => {
      clearTimeout(deadline);
      if (client.destroyed || client.writableEnded) return up.destroy();
      established = true;
      client.setTimeout(idleTimeoutMs, () => client.destroy());
      up.setTimeout?.(idleTimeoutMs, () => up.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      client.pipe(up).pipe(client);
      up.once('close', () => client.destroy());
      up.on('error', () => client.destroy());
    };
    try {
      const result = dial(target);
      if (typeof result?.then === 'function') {
        up = await result;
        if (!up || typeof up.pipe !== 'function') return refuse();
        return open(up);
      }
      up = result;
      if (!up || typeof up.once !== 'function') return refuse();
    } catch { return refuse(); }
    up.on('error', () => {
      if (established) return client.destroy();
      refuse();
    });
    up.once('connect', () => open(up));
  });
  const originalListen = job.listen.bind(job);
  return {
    ...job,
    authToken,
    maxConnections,
    connectTimeoutMs,
    idleTimeoutMs,
    attachChild(child) {
      if (!child || typeof child.kill !== 'function') return () => {};
      if (failed || expectedClose) { killChild(child); return () => {}; }
      children.add(child);
      const remove = () => children.delete(child);
      child.once?.('exit', remove);
      child.once?.('error', remove);
      return remove;
    },
    async listen(socket) {
      if (failed || expectedClose) throw Error('本机桥接已关闭');
      if (typeof socket === 'number' || socket == null) socket = { host: '127.0.0.1', port: socket ?? 0 };
      if (typeof socket === 'object' && socket.path) socket = socket.path;
      if (typeof socket === 'string' && !path.isAbsolute(socket)) throw Error('本机桥接套接字必须使用绝对路径');
      if (typeof socket !== 'string') {
        if (socket?.host !== '127.0.0.1') throw Error('本机桥接必须绑定回环地址');
        socket = { host: '127.0.0.1', port: socket.port };
      }
      await originalListen(socket);
      if (typeof socket === 'string' && requireAuth && options.writeAuthFile !== false) {
        // 每单独立私有目录。bwrap 的 argv 只含只读挂载路径。
        try { require('./platform/index.js').privateWrite(socket + '.auth', authToken, { exclusive: true }); }
        catch (e) { await job.close(); throw e; }
        authFile = socket + '.auth';
      }
      const addr = server.address();
      const host = typeof addr === 'object' && addr ? addr.address : '127.0.0.1';
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const url = 'http://' + host + ':' + port;
      const authUrl = authToken ? 'http://bridge:' + authToken + '@' + host + ':' + port : url;
      return { host, port, url, authUrl, authToken, authFile };
    },
    close() {
      expectedClose = true;
      for (const socket of active) socket.destroy();
      children.clear();
      removeAuthFile();
      return job.close();
    },
  };
}

// 从空的根文件系统开始。验收和检查共用断网配置；执行者只额外得到自己的程序、登录文件和网络。
const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' };
const workerHome = '/home/worker';
const WORKSPACE_GUARD_SOURCE = path.join(__dirname, 'workspace-sandbox-guard.mjs');
// 沙箱里挂在 /etc 下：/usr 是整份只读挂进来的，宿主机上没有的文件在里面建不出挂载点，整个沙箱会起不来
const WORKSPACE_GUARD_INNER = '/etc/claude-defender/workspace-sandbox-guard.mjs';
const WORKSPACE_POLICY_SOURCE = '/etc/claude-defender/sandbox-policy.json';
const WORKSPACE_POLICY_INNER = '/etc/claude-defender/sandbox-policy.json';
// 每单独有网络空间，固定端口可在启动 OpenCode 前写好配置，也不会与其他单抢端口。
const FREE_PORT = 13011;
function freeProxy(port, request = http.request, relayPort = FREE_PORT, authorize) {
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    const pathname = req.url.split('?', 1)[0];
    const url = req.url.startsWith('/v1/') && new URL(req.url, 'http://127.0.0.1');
    const expectedPort = relayPort || server.address()?.port;
    const unsafeGatewayPath = relayPort !== FREE_PORT && (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname) || 'origin' in req.headers);
    if (unsafeGatewayPath || !['GET', 'POST'].includes(req.method) || !['localhost:' + expectedPort, '127.0.0.1:' + expectedPort].includes(req.headers.host) ||
        !url || !url.pathname.startsWith('/v1/') || /[\\#]|%(?:2f|5c|25|3f|23|0[0-9a-f])/i.test(pathname)) {
      res.writeHead(403, { connection: 'close' });
      return res.end();
    }
    if (authorize && !authorize(req.headers)) {
      res.writeHead(401, { connection: 'close' });
      return res.end();
    }
    // 只复制模型 API 的认证和内容头，路由与 HTTP 报文边界由本端决定。
    const headers = { host: '127.0.0.1:' + port };
    for (const name of ['authorization', 'x-api-key', 'content-type', 'content-length', 'accept', 'accept-encoding', 'content-encoding']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    if (authorize) for (const name of ['user-agent', 'anthropic-version', 'anthropic-beta', 'x-vpsc-session']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    // IncomingMessage 已拆掉分块边界。即使是 GET，也要让上游请求重新分块发送正文。
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
    const up = request({ hostname: '127.0.0.1', port, method: req.method, path: url.pathname + url.search, headers, agent: false }, (reply) => {
      res.writeHead(reply.statusCode, { ...reply.headers, connection: 'close' });
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    res.on('close', () => up.destroy());
    up.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { connection: 'close' });
      res.end();
    });
    req.pipe(up);
  });
  server.maxRequestsPerSocket = 1; // 响应都关连接，后续流水线请求不能在关闭前再拨上游
  const deny = (socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  server.on('connect', (_req, socket) => deny(socket));
  server.on('upgrade', (_req, socket) => deny(socket));
  server.on('clientError', (_err, socket) => deny(socket));
  return jobProxy(server);
}

function opencodeConfig(raw = process.env.OPENCODE_CONFIG_CONTENT) {
  let config;
  try { config = JSON.parse(raw || '{}'); }
  catch { throw Error('OpenCode 环境配置不是有效的 JSON'); }
  const permission = typeof config.permission === 'string' ? { '*': config.permission } : { ...config.permission };
  // 让具体的拒绝排在已有通配规则后面。
  delete permission.external_directory;
  permission.external_directory = 'deny';
  return JSON.stringify({ ...config, permission });
}
function boxCommand(net, mounts, cwd, cmd, args, executor, executing = net === 'executor') {
  // outer 的网络空间由外层 unshare 创建，回环保持关闭。其余空间仍由 bwrap 隔离。
  const namespaces = net === 'outer'
    ? ['--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try']
    : ['--unshare-all', '--unshare-net'];
  const a = [...namespaces, '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  // 断网验收要能跑嵌套沙箱测试；Codex 自己也要开 bwrap。
  if (net === 'outer' || executing && executor !== 'codex') a.push('--disable-userns');
  a.push('--clearenv', '--setenv', 'PATH', cleanEnv.PATH, '--setenv', 'LANG', cleanEnv.LANG,
    '--setenv', 'HOME', workerHome, '--setenv', 'USER', 'worker', '--setenv', 'LOGNAME', 'worker', '--setenv', 'NO_COLOR', '1', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1',
    '--ro-bind', '/usr', '/usr');
  // The guard is distributed with the worker archive and mounted read-only into
  // every Linux box. Claude hooks use this stable path, so a writable /work or
  // worker home cannot replace the policy engine.
  if (fs.existsSync(WORKSPACE_GUARD_SOURCE) && process.platform !== 'win32') {
    a.push('--ro-bind', WORKSPACE_GUARD_SOURCE, WORKSPACE_GUARD_INNER);
  }
  if (fs.existsSync(WORKSPACE_POLICY_SOURCE) && process.platform !== 'win32') {
    a.push('--ro-bind', WORKSPACE_POLICY_SOURCE, WORKSPACE_POLICY_INNER);
  }
  if (executing && executor === 'opencode' &&
      !mounts.some((v, i) => v === 'OPENCODE_CONFIG_CONTENT' && mounts[i - 1] === '--setenv'))
    a.push('--setenv', 'OPENCODE_CONFIG_CONTENT', opencodeConfig());
  for (const dir of ['/bin', '/sbin', '/lib', '/lib64', '/etc/alternatives']) {
    if (fs.existsSync(dir)) a.push('--ro-bind', dir, dir);
  }
  a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', workerHome);
  if (net === 'executor') {
    for (const f of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl/certs/ca-certificates.crt']) {
      if (fs.existsSync(f)) a.push('--ro-bind', f, f);
    }
  }
  a.push(...mounts);
  // 执行者的隐私变量（Claude：关遥测、错误上报、/bug）放在挂载参数之后，当单变量盖不掉。
  const privacy = executing && executor ? require('./executor-caps.js').capsOf(executor).privacyEnv : null;
  for (const [k, v] of Object.entries(privacy || {})) a.push('--setenv', k, v);
  a.push('--remount-ro', '/', '--chdir', cwd, '--', cmd, ...args);
  if (net === 'outer') return ['/usr/bin/unshare', ['--map-current-user', '--net', '--', '/usr/bin/bwrap', ...a]];
  return ['/usr/bin/bwrap', a];
}

// 副本里自动带入的依赖目录；RO_DEPS 挂载为只读，target / vendor 保持可写；DEP_CACHES 在 node_modules 内放行临时缓存。
const DEP_DIRS = ['node_modules', '.venv', 'venv', 'vendor', 'target'];
const RO_DEPS = ['node_modules', '.venv', 'venv'];
const DEP_CACHES = ['.cache', '.vite', '.vite-temp'];
// 依赖目录按需带入（12-06 用户定：必要时才带，不必要不带，省得每单都复制一大堆）。
// auto（默认）：不跑验收的只读单不带；写任务只带项目根清单里声明了的那类依赖——package.json 里真有依赖才带 node_modules，
// 有 Python 项目文件才带 .venv / venv，有 go.mod / composer.json / Gemfile 才带 vendor；
// target 是编译产物，断网的副本里光有它也编不了，auto 不带。true：有就带；false：一律不带。
const DEP_NEEDS = {
  node_modules: (root) => {
    const pkg = readJson(require('path').join(root, 'package.json'));
    return Boolean(pkg && ['dependencies', 'devDependencies', 'optionalDependencies']
      .some((k) => pkg[k] && typeof pkg[k] === 'object' && Object.keys(pkg[k]).length));
  },
  '.venv': pythonProject,
  venv: pythonProject,
  vendor: (root) => ['go.mod', 'composer.json', 'Gemfile'].some((f) => isFile(root, f)),
  target: () => false,
};
function isFile(root, name) {
  return Boolean(fs.statSync(require('path').join(root, name), { throwIfNoEntry: false })?.isFile());
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function pythonProject(root) {
  if (['pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile'].some((f) => isFile(root, f))) return true;
  try { return fs.readdirSync(root).some((f) => /^requirements[\w.-]*\.txt$/i.test(f) && isFile(root, f)); } catch { return false; }
}
// 返回这一单要带的依赖目录名（还没看目录在不在）。setting：'auto' | true | false，旧配置没写当 auto。
function wantedDeps(setting, mode, root) {
  if (setting === false) return [];
  if (setting === true) return DEP_DIRS.slice();
  if (mode === 'read') return [];
  return DEP_DIRS.filter((d) => { try { return DEP_NEEDS[d](root); } catch { return false; } });
}
// 配置里的写法统一成 'auto' | true | false。
function depsSetting(v) {
  return v === true || v === false ? v : 'auto';
}
module.exports = { DEP_DIRS, RO_DEPS, DEP_CACHES, wantedDeps, depsSetting, freeProxy, FREE_PORT, opencodeConfig, cleanEnv, workerHome, boxCommand, jobProxy, publicTarget, upstreamTarget, outboundProxy };
