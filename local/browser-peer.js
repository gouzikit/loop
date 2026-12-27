'use strict';
// 隔离窗口的转接认「谁在连」，不要密码（只在 Windows 上用）：连接必须来自回环自己开的那个浏览器，或它的下级进程。
// - Chrome 的代理参数带不了账密。以前靠远程调试通道替它填，可带着这条通道的浏览器属于「被自动控制」，
//   Google 不让在里面登录。改成按进程核对后，窗口就是一个普通浏览器。
// - 每条连接都用系统的连接表查出是哪个进程；每次核对启动时间，父子链最多缓存 5 分钟。
// - 查不到、对不上、查询出错，一律不放行。
const path = require('path');
const { promisify } = require('util');
const run = promisify(require('child_process').execFile);
const { PS_EXE, psEnv } = require('./win-ps.js');

const NETSTAT = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
const KNOWN_MS = 5 * 60e3, SLACK_MS = 5000, GRACE_MS = 15000;

/** 本机 TCP 连接表：Map「本地地址>对端地址」→ 进程号。不看状态列，免得受系统语言影响 */
async function connections() {
  const { stdout } = await run(NETSTAT, ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
  const table = new Map();
  for (const m of stdout.matchAll(/^\s*TCP\s+(\S+)\s+(\S+)\s.*?(\d+)\s*$/gm)) table.set(m[1] + '>' + m[2], Number(m[3]));
  return table;
}
/** 所有进程：Map 进程号 → { parent, at 启动时间（毫秒） } */
async function processes() {
  const script = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | " +
    "Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const { stdout } = await run(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 25000, maxBuffer: 16 * 1024 * 1024, env: psEnv() });
  const table = new Map();
  for (const m of stdout.matchAll(/^(\d+) (\d+) (\d+)\s*$/gm)) table.set(Number(m[1]), { parent: Number(m[2]), at: Number(m[3]) });
  return table;
}
/** 同时来的查询合成一次。正在跑的那次可能早于这条连接，所以后来的等下一次，不用旧结果 */
function shared(query) {
  let running = null, next = null;
  const start = () => {
    const job = query();
    running = job;
    const done = () => { if (running === job) running = null; };
    job.then(done, done);
    return job;
  };
  return () => {
    if (!running) return start();
    next ||= running.then(() => {}, () => {}).then(() => { next = null; return start(); });
    return next;
  };
}

function browserPeers({ connections: conns = connections, processes: procs = processes, now = Date.now } = {}) {
  const roots = new Map(); // 回环开的浏览器：进程号 → { at 启动时间, ended 退出时间 }
  const known = new Map(); // PID → { at: 实际创建时间, until: 父子链核验有效期 }
  function retire(pid, own) {
    if (roots.get(pid) !== own) return;
    roots.delete(pid);
    known.clear();
  }
  function prune() {
    const at = now();
    for (const [pid, own] of roots) if (own.ended && at - own.ended >= GRACE_MS) retire(pid, own);
    for (const [pid, item] of known) if (item.until <= at) known.delete(pid);
  }
  const table = shared(conns), tree = shared(procs);

  // 沿上级往上找。进程号会被系统重复使用，所以每一步都比启动时间：下级不能比上级早
  function belongs(all, pid) {
    for (let me = all.get(pid), id = pid, hops = 0; me && hops < 16; hops++) {
      const own = roots.get(id);
      if (own) {
        if (own.ended || Math.abs(me.at - own.at) > SLACK_MS) return false;
        own.started ??= me.at;
        return own.started === me.at;
      }
      const up = roots.get(me.parent), parent = all.get(me.parent);
      // 浏览器更新后会自己重开：原进程退了，新进程的上级还记着它
      if (up?.ended) return !parent && me.at >= (up.started ?? up.at - SLACK_MS) && me.at <= up.ended;
      if (!parent || parent.at > me.at) return false;
      id = me.parent; me = parent;
    }
    return false;
  }
  return {
    add(child) {
      if (!Number.isSafeInteger(child?.pid) || child.pid <= 0) return;
      const own = { at: now(), ended: 0 };
      roots.set(child.pid, own); known.clear();
      child.once?.('exit', () => {
        own.ended = now();
        known.clear();
        setTimeout(() => retire(child.pid, own), GRACE_MS).unref();
      });
    },
    async allow(socket) {
      prune();
      const { remoteAddress, remotePort, localAddress, localPort } = socket;
      if (!roots.size || !remotePort) return false;
      const pid = (await table()).get(`${remoteAddress}:${remotePort}>${localAddress}:${localPort}`);
      if (!pid) return false;
      // 连接表只给 PID。即使缓存命中，也必须用这次连接之后取得的进程快照核对启动时间。
      const all = await tree();
      prune();
      const at = all.get(pid)?.at, saved = known.get(pid);
      if (!Number.isFinite(at) || at <= 0 || !roots.size) return false;
      if (saved && saved.until > now()) return saved.at === at;
      known.delete(pid);
      if (!belongs(all, pid)) return false;
      known.set(pid, { at, until: now() + KNOWN_MS });
      return true;
    },
  };
}

module.exports = { browserPeers, connections, processes };
