'use strict';
// 回环「执行机（VPS）」：登录框一键接入、反向隧道守护、开关、移除（W1-3，docs/executor-migration-plan.md）。
// - 钥匙和主机指纹自管：<控制目录>/vps/ 下每台一把管理钥匙（登 root）和一把只能反向转发的隧道钥匙（加密存，见 ssh-keys.js），
//   known_hosts、ssh_config 也是自己的一份，不读不改用户的 ~/.ssh。
// - 密码只在内存：经 SSH_ASKPASS 助手从子进程环境变量读，只用一次（把管理钥匙装进 root），之后全走钥匙；不写盘、不进日志。
//   先确认管理钥匙能登 root，才让装机脚本关密码登录。
// - 主机指纹先给人看（首次信任），添加时重扫一次，必须和人看过的一致。
// - 隧道由回环发起：ssh -R 把执行机的 127.0.0.1:17690 接到本机控制面；执行机不存回环的地址和钥匙，也不主动连回来。
// 只在回环主进程里跑，不随节点程序分发。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const platform = require('../remote/platform/index.js');
const { loadJsonState, isRecord } = require('../remote/jsonfile.js');
const { sshEnv } = require('../remote/platform/ssh-env.js');
const probeLib = require('./ssh-probe.js');
const keys = require('./ssh-keys.js');
const sshAgent = require('./ssh-agent.js');
const remote = require('../remote/platform/vps-remote.js');
const { sshBin, BOOT, UNPACK, q } = remote;

const NODE_PORT = 17690;
const RESERVED = new Set(['vps', 'local-pc']);
const NAME_RE = /^[a-zA-Z0-9][\w-]{0,39}$/;
const TZ_RE = /^[A-Za-z]+(\/[A-Za-z0-9_+-]+){0,2}$/;
const { fwd, fingerprintOf, pickHostKey } = probeLib;

function validate({ host, port = 22, user = 'root', name, timezone = '' }) {
  probeLib.checkTarget({ host, port, user });
  if (typeof name !== 'string' || !NAME_RE.test(name) || RESERVED.has(name.toLowerCase())) throw Error('名字只能用英文、数字、- 和 _，最长 40 个字，不能叫 vps / local-pc');
  if (timezone && (typeof timezone !== 'string' || !TZ_RE.test(timezone))) throw Error('时区写法不对，例如 America/New_York');
}
const defaultName = (host) => ('vps-' + host.replace(/[^a-zA-Z0-9]+/g, '-')).slice(0, 40).replace(/-+$/, '');

function hosts(dir, { getPort, signedPost, nodeInfo = () => null, spawn = require('child_process').spawn, plat = process.platform,
  installScript = path.join(__dirname, '..', 'tools', 'worker', 'install.sh'), archive = () => require('../remote/node-code.js').archive(),
  log = () => {}, now = Date.now, secret, wait = require('timers/promises').setTimeout,
  transfer = require('../remote/platform/worker-ssh.js').transfer, terminal = require('../remote/platform/worker-ssh.js').slotLoginTerminal } = {}) {
  const { slotLoginArgs } = require('../remote/platform/worker-ssh.js');
  const root = path.join(dir, 'vps');
  const file = path.join(root, 'hosts.json'), knownHosts = path.join(root, 'known_hosts'), sshConfig = path.join(root, 'ssh_config');
  // 旧登记的钥匙留在原处。新 ID 超过显示名长度上限，两个文件命名空间不会重合。
  const key = (h, kind) => path.join(root, (h.hostId.startsWith('legacy:') ? h.name : h.hostId) + '.' + kind);
  const alias = (name, tunnel) => 'vpsc-' + name + (tunnel ? '-tunnel' : '');
  const store = keys.store(dir, { ...(secret && { secret }) }), agent = sshAgent.agent();
  let list = null;
  const tunnels = new Map();
  const bridges = new Set(); // 登录用的隔离窗口走的线：{ name, proc }
  const jobs = new Map(); // 添加进度：页面轮询
  const updates = new Map(); // 名字 → { running, next, error }：自动更新节流
  let adding = null;

  function ensureRoot() {
    platform.privateDir(root);
    if (!fs.lstatSync(root).isDirectory()) throw Error('执行机目录无效');
  }
  const aliases = name => [alias(name).toLowerCase(), alias(name, true).toLowerCase()];
  function validHosts(data) {
    if (!isRecord(data) || !Array.isArray(data.hosts) || ![undefined, 1, 2].includes(data.v)) return false;
    const used = new Set(), ids = new Set();
    for (const h of data.hosts) {
      if (!isRecord(h) || typeof h.hostKey !== 'string' || !h.hostKey || /[\r\n]/.test(h.hostKey)) return false;
      validate(h);
      if (data.v !== 2 && h.hostId === undefined) h.hostId = 'legacy:' + h.name;
      if (typeof h.hostId !== 'string' || h.hostId !== 'legacy:' + h.name &&
          !/^host-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(h.hostId)) return false;
      if (ids.has(h.hostId) || aliases(h.name).some(a => used.has(a))) return false;
      ids.add(h.hostId);
      for (const a of aliases(h.name)) used.add(a);
    }
    return true;
  }
  const readHosts = () => loadJsonState(file, { hosts: [] }, validHosts, f => platform.privateRead(f)).require('执行机清单').hosts;
  function load() {
    // 错误不缓存成空清单。下次读取成功后才能继续操作。
    return list ||= readHosts();
  }
  function save(next) {
    ensureRoot();
    const previous = load();
    if (JSON.stringify(readHosts()) !== JSON.stringify(previous)) throw Error('执行机清单已变化，请重启后重试');
    const data = { v: 2, hosts: next };
    if (!validHosts(data)) throw Error('执行机名称或标识冲突');
    try {
      writeSsh(next);
      platform.privateWrite(file, JSON.stringify(data, null, 2));
    } catch (e) {
      // 主清单最后提交。失败时恢复派生文件，启动时也从已提交的清单重建。
      try { writeSsh(previous); } catch { log('vps-hosts', 'SSH 配置未恢复，请检查权限后重启'); }
      throw e;
    }
    list = next;
  }
  function change(name, changes) {
    save(load().map(h => h.name === name ? { ...h, ...changes } : h));
  }
  function writeSsh(rows = load()) {
    ensureRoot();
    const kh = [], cfg = ['# 回环自动生成（local/vps-hosts.js），会被覆盖'];
    for (const h of rows) {
      loadKeys(h);
      kh.push(alias(h.name) + ' ' + h.hostKey);
      for (const tunnel of [false, true]) {
        cfg.push('', 'Host ' + alias(h.name, tunnel), '  HostName ' + h.host, '  Port ' + h.port,
          '  User ' + (tunnel ? 'flowtunnel' : 'root'), '  IdentityFile "' + fwd(key(h, tunnel ? 'tunnel' : 'admin')) + '"',
          '  IdentitiesOnly yes', '  IdentityAgent "' + agent.option() + '"', '  HostKeyAlias ' + alias(h.name), '  UserKnownHostsFile "' + fwd(knownHosts) + '"',
          '  StrictHostKeyChecking yes', '  UpdateHostKeys no', '  BatchMode yes', '  ConnectTimeout 15',
          '  ServerAliveInterval 30', '  ServerAliveCountMax 3', '  ForwardAgent no', '  ForwardX11 no',
          ...(tunnel ? ['  ExitOnForwardFailure yes', '  RequestTTY no'] : ['  ClearAllForwardings yes']));
      }
    }
    platform.privateWrite(knownHosts, kh.join('\n') + (kh.length ? '\n' : ''));
    platform.privateWrite(sshConfig, cfg.join('\n') + '\n');
  }
  const run = probeLib.runner(spawn), { noForward } = probeLib;
  const ssh = (name, command, opts) => keyErrors.has(name) ? Promise.resolve({ code: -1, out: '', err: keyErrors.get(name) }) : run(sshBin('ssh', plat), ['-F', sshConfig, '-T', ...noForward, alias(name), command], opts);
  const lastLine = (r) => (r.err || r.out).trim().split(/\r?\n/).filter((l) => !/^Warning: Permanently added/.test(l)).pop() || '退出码 ' + r.code;

  async function probe({ host, port = 22 }) {
    validate({ host, port, name: 'probe' });
    ensureRoot();
    return probeLib.scanHost(run, { dir: root, host, port, plat });
  }

  /** 生成一把新钥匙，直接存成密文；已有同名的就拒绝 */
  async function keygen(h, kind) {
    const jwk = keys.generate(), pub = store.create(key(h, kind), jwk, alias(h.name) + '-' + kind);
    agent.add(key(h, kind), jwk);
    return pub;
  }
  const askpassHelper = () => { ensureRoot(); return sshAgent.askpassHelper(root, plat); };

  // ---- 钥匙：密文存盘，解开后只在本进程的 agent 里（ssh-keys.js、ssh-agent.js）
  const keyErrors = new Map(); // 名字 → 解不开的原因
  function loadKeys(h) {
    keyErrors.delete(h.name);
    for (const kind of ['admin', 'tunnel']) {
      const f = key(h, kind);
      if (agent.has(f)) continue;
      try { agent.add(f, store.get(f)); }
      catch (e) { keyErrors.set(h.name, e.code === 'ENOENT' ? '这台的 SSH 钥匙文件不见了' : e.message); }
    }
  }
  // 以前存的是明文。程序稳定跑了 10 分钟（避开更新失败自动退回旧版的那一分钟，旧版读不懂密文）再迁：
  // 存密文 → 挪开明文 → 真登录一次 → 成了才删明文，没成放回去，6 小时后再试
  const moving = new Map(); // 名字 → 下次可以试的时间；Infinity 是正在迁
  async function sealKeys(h) {
    const plain = ['admin', 'tunnel'].filter((kind) => store.isPlain(key(h, kind)));
    if (!plain.length || keyErrors.has(h.name) || (moving.get(h.name) || 0) > now()) return false;
    moving.set(h.name, Infinity);
    let ok = false;
    try {
      const prove = async () => (await ssh(h.name, 'id -u', { timeout: 30000 })).out.trim() === '0';
      ok = true;
      for (const kind of plain) ok = ok && await store.migrate(key(h, kind), prove);
      log('vps-keys', h.name, ok ? '钥匙已改成加密保存' : '加密保存的钥匙没登录成功，先用回原来的');
    } catch (e) { ok = false; log('vps-keys', h.name, e.message); }
    finally { moving.set(h.name, now() + 6 * 3600e3); }
    return ok;
  }

  // 一键接入。password 与 identity（已有私钥路径）二选一；非 root 账户的 sudo 也用 password。
  async function add(input, step) {
    const o = { port: 22, user: 'root', timezone: '', keepPassword: false, ...input };
    o.name ||= defaultName(o.host || '');
    validate(o);
    const names = new Set(load().flatMap(h => aliases(h.name)));
    if (aliases(o.name).some(a => names.has(a))) throw Error('已经有叫 ' + o.name + ' 的执行机或同名隧道');
    if (load().some(h => h.host.toLowerCase() === o.host.toLowerCase() && h.port === o.port)) throw Error('这台服务器已经接过了');
    if (!o.password && !o.identity) throw Error('密码和私钥至少填一个');
    if (o.identity && (!path.isAbsolute(o.identity) || !fs.existsSync(o.identity))) throw Error('私钥文件找不到');
    let secret = o.password || ''; delete o.password;
    let registered = false, recorded = false, adminReady = false;
    const identity = { name: o.name, hostId: 'host-' + crypto.randomUUID() }, made = [];
    try {
      step('核对主机指纹');
      const seen = await probe(o);
      if (!o.fingerprint || seen.fingerprint !== o.fingerprint) throw Error('主机指纹和你确认过的不一致，已停止（可能被中间人劫持，或服务器刚重装）');
      ensureRoot();
      step('生成专用钥匙');
      const adminPub = await keygen(identity, 'admin');
      made.push('admin');
      const tunnelPub = await keygen(identity, 'tunnel');
      made.push('tunnel');
      save([...load(), { ...identity, host: o.host, port: o.port, hostKey: seen.hostKey, fingerprint: seen.fingerprint, enabled: false, pending: true, addedAt: now() }]);
      recorded = true;

      step('登录服务器，装管理钥匙');
      const login = secret && !o.identity
        ? { args: ['-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1'],
          env: sshEnv({ SSH_ASKPASS: askpassHelper(), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'vpsc', VPSC_ASKPASS_SECRET: secret }) }
        : { args: ['-i', o.identity, '-o', 'IdentitiesOnly=yes'], env: sshEnv() };
      const boot = await run(sshBin('ssh', plat), ['-F', sshConfig, '-T', ...noForward, ...login.args, '-l', o.user, alias(o.name), 'sh -c ' + q(BOOT) + ' _ ' + q(adminPub)],
        { env: login.env, input: o.user === 'root' ? '' : secret + '\n', timeout: 90000 });
      if (!/VPSC_BOOT_OK/.test(boot.out)) {
        const why = /VPSC_ERR (.*)/.exec(boot.out)?.[1];
        throw Error(why || (/Permission denied|Authentication failed/i.test(boot.err) ? '用户名、密码或私钥不对，登录被拒' :
          /sudo|password/i.test(boot.err) ? '这个账户的 sudo 密码不对或没有 sudo 权限' : '登录服务器失败：' + lastLine(boot)));
      }
      secret = ''; // 密码到此用完
      step('确认管理钥匙能登录');
      const who = await ssh(o.name, 'id -u');
      if (who.out.trim() !== '0') throw Error('管理钥匙登不上 root，没有关密码登录：' + lastLine(who));
      adminReady = true;
      change(o.name, { tunnelPub, timezone: o.timezone || '', keepPassword: Boolean(o.keepPassword) });
      return await provision(o.name, step, (r) => { registered = r; });
    } catch (e) {
      secret = '';
      if (registered) { try { await signedPost('/flow/nodes', { action: 'remove', id: o.name, name: o.name }); } catch { /* 撤销失败照样往下 */ } }
      const h = load().find((x) => x.name === o.name);
      // 管理钥匙已经能登 root：装机可能已关了密码登录，删了钥匙人就进不去了。留着，标「没装完」，可重试或移除
      if (adminReady && h) change(o.name, { pending: true, enabled: false, error: e.message });
      else if (recorded) forget(o.name);
      else for (const kind of made) { agent.drop(key(identity, kind)); store.remove(key(identity, kind)); }
      throw e;
    }
  }
  // 管理钥匙就绪后的步骤：首次添加和「重试」都走这里
  async function provision(name, step, onRegistered = () => {}) {
    const o = load().find((x) => x.name === name);
    if (!o?.tunnelPub) throw Error('这台的钥匙不全，请移除后重新添加');
    let registered = false;
    try {

      step('装机（系统包、Node、沙箱、防火墙；新机器先等自动更新，可能要十几分钟）');
      const put = await ssh(o.name, 'umask 077; cat > /root/vpsc-install.sh', { input: fs.readFileSync(installScript) });
      if (put.code !== 0) throw Error('上传装机脚本失败：' + lastLine(put));
      const env = ['TUNNEL_PUBKEY=' + q(o.tunnelPub), ...(o.timezone ? ['TIMEZONE=' + q(o.timezone)] : []), ...(o.keepPassword ? [] : ['DISABLE_PASSWORD=1'])];
      const inst = await ssh(o.name, env.join(' ') + ' bash /root/vpsc-install.sh', { timeout: 50 * 60000,
        onLine: (l) => { if (/^== /.test(l)) step('装机 ' + l.slice(3)); } });
      if (inst.code !== 0) throw Error('装机没成功：' + lastLine(inst));
      // 防火墙安全绳：新开一条连接能进，才解除三分钟后的自动撤销
      const rope = await ssh(o.name, remote.ROPE);
      if (!/ok/.test(rope.out)) throw Error('装完防火墙后新连接进不去，三分钟后会自动撤销防火墙，请稍后重试');

      step('放节点程序');
      const pkg = archive();
      const code = await ssh(o.name, '/opt/node22/bin/node -e ' + q(UNPACK) + ' ' + pkg.sha256, { input: pkg.bytes, timeout: 180000 });
      if (!/VPSC_CODE_OK/.test(code.out)) throw Error('放节点程序失败：' + lastLine(code));
      const guard = await ssh(o.name, remote.GUARD_INSTALL, { timeout: 60000 });
      if (!/VPSC_GUARD_OK/.test(guard.out)) throw Error('装工作区守卫失败：' + lastLine(guard));

      step('登记节点，启动');
      const reg = await signedPost('/flow/nodes', { action: 'add', id: o.name, name: o.name, remote: true });
      if (!/^[a-f0-9]{64}$/.test(reg?.token || '')) throw Error('节点登记回复无效');
      registered = true; onRegistered(true);
      // 令牌经 SSH 标准输入交给 worker 导入，不落执行机临时文件；旧登记（接过别的回环）作废
      const join = await ssh(o.name, remote.JOIN,
        { input: JSON.stringify({ v: 1, name: o.name, token: reg.token }) });
      if (!/VPSC_JOIN_OK/.test(join.out)) throw Error('节点导入失败：' + lastLine(join));

      step('接隧道，等节点上线');
      change(o.name, { enabled: true, pending: false, error: undefined });
      sync();
      for (let i = 0; i < 90 && !nodeInfo(o.name)?.online; i++) await wait(1000);
      // 到这里已经接上了：没装成只提示，不撤销接入（执行机的定时器会接着装）
      step('装 Claude 和 Codex（从 npm 下载，几分钟）');
      const cli = await ssh(o.name, remote.CLI_INSTALL, { timeout: 40 * 60000, onLine: (l) => { if (l.trim() && !/^VPSC_/.test(l)) step(l.trim()); } });
      return { name: o.name, fingerprint: o.fingerprint, online: Boolean(nodeInfo(o.name)?.online),
        ...(!/VPSC_CLI_OK/.test(cli.out) && { warning: 'Claude / Codex 没全装上，执行机每 6 小时会自己接着装：' + lastLine(cli) }) };
    } catch (e) {
      if (registered) { try { await signedPost('/flow/nodes', { action: 'remove', id: o.name, name: o.name }); } catch { /* 撤销失败照样往下 */ } onRegistered(false); }
      throw e;
    }
  }
  // 没装完的那台：用已就绪的管理钥匙从装机那步重来
  async function retry(name, step) {
    const h = load().find((x) => x.name === name);
    if (!h?.pending) throw Error('这台不需要重试');
    try { return await provision(name, step); }
    catch (e) { if (load().some(y => y.name === name)) change(name, { error: e.message }); throw e; }
  }
  // keepAdmin：执行机上的管理钥匙没撤掉时，本机这把也留着（可能是人登上去的唯一办法），返回它的位置
  function forget(name, keepAdmin) {
    const h = load().find(row => row.name === name);
    if (!h) throw Error('没有这台执行机');
    let kept = '';
    if (keepAdmin) {
      // 留给人自己登服务器用的，所以是能直接用的明文；先导出成功，再动清单和原来的钥匙
      kept = path.join(root, name + '-' + crypto.randomUUID() + '.left');
      try { store.exportPlain(key(h, 'admin'), kept); } catch (e) { if (!keyErrors.has(name)) throw e; kept = ''; }
    }
    save(list.filter(row => row !== h));
    stopTunnel(name);
    // 现在解不开的不删：换回原来的 Windows 账户也许还能用
    for (const kind of ['admin', 'tunnel']) { agent.drop(key(h, kind)); if (!keyErrors.has(name)) store.remove(key(h, kind)); }
    keyErrors.delete(name); moving.delete(name);
    return kept;
  }
  // 页面发起后立刻返回编号，进度靠轮询；同一时间只接一台
  function startAdd(input) {
    if (adding) throw Error('正在接另一台，等它完成');
    const id = crypto.randomUUID(), job = { id, steps: [], done: false, error: '', result: null, at: now() };
    jobs.set(id, job);
    const step = (s) => { job.steps.push({ t: now(), s }); log('vps-add', s); };
    adding = (input?.resume ? retry(input.resume, step) : add(input, step))
      .then((r) => { job.result = r; }, (e) => { job.error = e.message; })
      .finally(() => { job.done = true; adding = null; });
    for (const [k, j] of jobs) if (j.done && now() - j.at > 3600e3) jobs.delete(k);
    return { id };
  }
  const addStatus = (id) => {
    const j = jobs.get(id);
    if (!j) throw Error('没有这次添加的记录');
    return { steps: j.steps.slice(-30), done: j.done, error: j.error, result: j.result };
  };

  // ---- 隧道守护：开着的每台一条 ssh -R，断了按 2 秒起、翻倍到 60 秒重连
  function stopTunnel(name) {
    const t = tunnels.get(name);
    if (!t) return;
    clearTimeout(t.retry); t.stopped = true;
    if (t.proc) { try { t.proc.kill(); } catch { /* 已退出 */ } }
    tunnels.delete(name);
  }
  function startTunnel(h) {
    const t = tunnels.get(h.name) || { state: 'connecting', err: '', backoff: 2000, proc: null, retry: null, stopped: false };
    tunnels.set(h.name, t);
    if (keyErrors.has(h.name)) { // 钥匙解不开：不去碰服务器，免得把它说成「授权被改过」
      t.state = 'down'; t.err = keyErrors.get(h.name);
      t.retry = setTimeout(() => { t.retry = null; if (t.stopped || tunnels.get(h.name) !== t) return; loadKeys(h); startTunnel(h); }, 60000);
      return;
    }
    const p = spawn(sshBin('ssh', plat), ['-F', sshConfig, '-N', '-T', ...noForward, '-R', `127.0.0.1:${NODE_PORT}:127.0.0.1:${getPort()}`, alias(h.name, true)],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: sshEnv() });
    t.proc = p; t.state = 'connecting';
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    const up = setTimeout(() => { if (!t.stopped) { t.state = 'up'; t.err = ''; t.backoff = 2000; t.upAt = now(); log('vps-tunnel up', h.name); } }, 3000);
    p.once('error', (e) => { err = e.message; });
    p.once('close', (code) => {
      clearTimeout(up); t.proc = null; t.upAt = 0;
      if (t.stopped) return;
      const msg = err.trim().split(/\r?\n/).filter(Boolean).pop() || 'ssh 退出（' + code + '）';
      t.state = 'down';
      t.err = /remote port forwarding failed/i.test(msg) ? '执行机上 17690 端口还被上一条连接占着，稍后自动重连' :
        /Permission denied/i.test(msg) ? '隧道钥匙被拒：执行机上的授权可能被改过，请移除后重新添加' :
          /Host key verification failed/i.test(msg) ? '主机指纹变了，已拒绝连接（服务器重装过或被劫持），请移除后重新添加' : msg;
      log('vps-tunnel down', h.name, t.err);
      t.retry = setTimeout(() => { t.retry = null; if (!t.stopped && tunnels.get(h.name) === t) startTunnel(h); }, t.backoff);
      t.backoff = Math.min(t.backoff * 2, 60000);
    });
  }
  // 隔离窗口登录用：本机端口 → 执行机上的临时转接。只有这一条放开转发，配置里管理钥匙默认全关
  function openBridge(name, port, sock) {
    const h = load().find((x) => x.name === name);
    if (!h || h.pending) throw Error('没有这台执行机，或还没装完');
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof sock !== 'string' ||
        !/^\/home\/worker\/\.vpsc-node\/login-[a-f0-9]{16}\.sock$/.test(sock)) throw Error('临时转接路径或端口无效');
    writeSsh();
    const p = spawn(sshBin('ssh', plat), ['-F', sshConfig, '-T', ...noForward, '-o', 'ClearAllForwardings=no', '-o', 'ExitOnForwardFailure=yes',
      '-L', `127.0.0.1:${port}:${sock}`, alias(name), remote.LOGIN_BRIDGE], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() });
    const b = { name, proc: p };
    bridges.add(b); p.once('close', () => bridges.delete(b));
    return p;
  }
  function stopBridges(name) { for (const b of bridges) if (!name || b.name === name) { try { b.proc.kill(); } catch { /* 已退出 */ } } }
  // 回环更新后执行机代码落后：等它空闲，经自管的 root 钥匙送新代码（执行机上的系统服务负责替换，报到失败自动回退）
  async function update(name) {
    const h = load().find((x) => x.name === name);
    if (!h || h.pending) throw Error('没有这台执行机');
    const pkg = archive();
    const manage = (action, updateId) => signedPost('/flow/nodes', { action, id: name, name, ...(updateId && { updateId }) });
    const { updateId, version } = await manage('update-begin');
    let transferring = false;
    try {
      if (version !== pkg.version) throw Error('回环的程序与控制面代码版本不一致');
      for (let i = 0; i < 45; i++) {
        if ((await manage('update-status', updateId)).ready) {
          transferring = true;
          await transfer(alias(name), { id: updateId, version, sha256: pkg.sha256, data: pkg.bytes.toString('base64') }, { config: sshConfig });
          transferring = false;
          return { ok: true };
        }
        await wait(1000);
      }
      throw Error('执行机没有确认空闲，请稍后重试');
    } finally {
      // 传送中断时执行机那头仍会完成或回退，预留期结束前不派单；没进传送就立刻放回
      if (!transferring) await manage('update-end', updateId).catch(() => {});
    }
  }
  function autoUpdate(h) {
    const info = nodeInfo(h.name), u = updates.get(h.name) || {};
    if (!info?.online || !info.codeMismatch || !info.canUpdate || u.running || u.next > now()) return;
    u.running = true; updates.set(h.name, u);
    update(h.name).then(() => { u.error = ''; u.next = now() + 120000; log('vps-update ok', h.name); },
      (e) => { u.error = e.message; u.next = now() + (/空闲/.test(e.message) ? 60000 : 30 * 60000); log('vps-update', h.name, e.message); })
      .finally(() => { u.running = false; });
  }
  function sync() {
    let want;
    try { want = load().filter((h) => h.enabled && !h.pending); } catch { return; }
    for (const name of [...tunnels.keys()]) if (!want.some((h) => h.name === name)) stopTunnel(name);
    for (const h of want) {
      const t = tunnels.get(h.name);
      if (!t) { startTunnel(h); continue; }
      autoUpdate(h);
      if (t.upAt && now() - t.upAt >= 10 * 60000) sealKeys(h);
    }
  }
  let timer = null;
  function start() {
    if (timer) return;
    try {
      for (const h of load()) for (const kind of ['admin', 'tunnel']) store.recover(key(h, kind));
      if (load().length) writeSsh();
    } catch (e) { log('vps-hosts', e.message); }
    sync();
    timer = setInterval(sync, 15000); timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = null; for (const name of [...tunnels.keys()]) stopTunnel(name); stopBridges(); agent.close(); }

  function view() {
    return load().map((h) => {
      const t = tunnels.get(h.name), info = nodeInfo(h.name);
      return { name: h.name, host: h.host, port: h.port, fingerprint: h.fingerprint, enabled: Boolean(h.enabled), pending: Boolean(h.pending),
        tunnel: h.enabled ? (t ? { state: t.state, err: t.err } : { state: 'connecting', err: '' }) : { state: 'off', err: '' },
        online: Boolean(info?.online), ...(info?.codeMismatch && { codeMismatch: true }), ...(updates.get(h.name)?.running && { updating: true }),
        ...(updates.get(h.name)?.error && { updateError: updates.get(h.name).error }), ...(h.error && { error: h.error }), addedAt: h.addedAt };
    });
  }
  function toggle(name, on) {
    const h = load().find((x) => x.name === name);
    if (!h || h.pending) throw Error('没有这台执行机');
    change(name, { enabled: Boolean(on) }); sync();
    return view();
  }
  // 移除：先确认撤掉管理钥匙后人还登得上去（登不上就不移除）→ 控制面撤登记 → 断隧道 → 执行机上停节点、撤隧道授权（wipe 时连账号登录数据一起删）→ 最后撤掉自己的管理钥匙 → 删本机钥匙和记录
  async function remove(name, { wipe = false } = {}) {
    const h = load().find((x) => x.name === name);
    if (!h) throw Error('没有这台执行机');
    const pub = fs.existsSync(key(h, 'admin') + '.pub') ? fs.readFileSync(key(h, 'admin') + '.pub', 'utf8').trim().split(/\s+/)[1] : '';
    const door = pub && /VPSC_DOOR (\w+)/.exec((await ssh(name, remote.doorScript(pub), { timeout: 30000 })).out)?.[1];
    if (door === 'none') throw Error('没有移除：服务器只剩回环这把管理钥匙能登，撤掉你就进不去了。请先在服务器上加一把你自己的 SSH 钥匙，再来移除');
    try { await signedPost('/flow/nodes', { action: 'remove', id: name, name }); } catch (e) { if (!/未登记|无效/.test(e.message)) throw e; }
    stopTunnel(name); stopBridges(name);
    // 没问出来（多半是连不上）就不去撤钥匙
    const r = await ssh(name, remote.removeScript(door ? pub : '', wipe, door === 'password'), { timeout: 60000 });
    const cleaned = /VPSC_RM_OK/.test(r.out), kept = forget(name, !cleaned || !door);
    return { ok: true, remoteCleaned: cleaned,
      ...(cleaned && door === 'password' && { note: '服务器的密码登录已恢复，用原来的密码登' }),
      ...(cleaned && door === 'keys' && { note: '以后用你自己的 SSH 钥匙登服务器' }),
      ...(!cleaned ? { warning: '没能在执行机上停节点和撤授权：' + lastLine(r) + (kept ? '。管理钥匙留在 ' + kept + '，还能用它以 root 登上去' : '') }
        : kept && { warning: '没确认你还有别的登录办法，执行机上的管理钥匙没撤，本机这把留在 ' + kept }) };
  }

  // 账号出口（local/vps-exits.js）借用这条 root 钥匙连接；没装完的不给
  function exec(name, command, opts) {
    const h = load().find((x) => x.name === name);
    if (!h || h.pending) return Promise.reject(Error('没有这台执行机，或还没装完'));
    return ssh(name, command, opts);
  }

  // 登录按钮：在这台电脑上开一个连到执行机的终端，官方登录由人自己做。出口检查在 local/vps-exits.js
  function readyToLogin(name) {
    const h = load().find((x) => x.name === name);
    if (!h || h.pending) throw Error('没有这台执行机，或还没装完');
    if (nodeInfo(name)?.codeMismatch) throw Error('执行机上的程序还没更新到和回环一样，等它自动更新后再登录');
    writeSsh();
  }
  // 不开终端的登录：返回那条 SSH 的进程，由 local/login-relay.js 对话。停回环、移除执行机时一起收
  function openWebLogin(name, executor, slot) {
    readyToLogin(name);
    const p = spawn(sshBin('ssh', plat), slotLoginArgs(alias(name), executor, slot, sshConfig), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() });
    const b = { name, proc: p };
    bridges.add(b); p.once('close', () => bridges.delete(b));
    return p;
  }
  async function openLogin(name, executor, slot) {
    readyToLogin(name);
    await terminal(alias(name), executor, slot, { config: sshConfig });
  }

  return { probe, openLogin, openWebLogin, openBridge, startAdd, addStatus, add, view, toggle, remove, update, exec, start, stop, sync, sshConfig: () => sshConfig, alias,
    _t: { tunnels, load, writeSsh, keygen, sealKeys, key } };
}

module.exports = { hosts, validate, fingerprintOf, pickHostKey, defaultName, NODE_PORT };
