'use strict';
// 回环「添加执行机」（local/vps-hosts.js）：用假 ssh 走完整流程，核对顺序、密码不落盘、失败时不把人锁在外面。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { hosts, validate, fingerprintOf } = require('../../local/vps-hosts.js');
const keys = require('../../local/ssh-keys.js');

const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH3HWzCtTKvYg5iMxZNsTmzoMObmBxxxxxxxxxxxxxxxx';
const FP = fingerprintOf(HOSTKEY);
const SECRET = "pa ss'\"%word";

function fakeSsh(script = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough();
    let input = '';
    p.stdin.on('data', (d) => { input += d; });
    const call = { cmd: path.basename(cmd), args, env: opts.env, input: () => input, killed: false };
    calls.push(call);
    p.kill = () => { call.killed = true; setImmediate(() => p.emit('close', null)); };
    const finish = (out = '', code = 0, err = '') => setImmediate(() => { p.stdout.end(out); p.stderr.end(err); setImmediate(() => p.emit('close', code)); });
    p.stdin.on('finish', () => {
      const joined = args.join(' ');
      if (args.includes('PreferredAuthentications=none')) {
        const kh = /UserKnownHostsFile="([^"]+)"/.exec(joined)[1];
        fs.writeFileSync(kh, '1.2.3.4 ' + (script.hostKey || HOSTKEY) + '\n');
        return finish('', 255, 'Permission denied');
      }
      if (args.includes('-N')) return; // 隧道：一直开着，直到 kill
      if (args.includes('-l')) return script.boot ? script.boot(call, finish) : finish('VPSC_BOOT_OK\n');
      const command = args[args.length - 1];
      if (command === 'id -u') return finish('0\n');
      if (/cat > \/root\/vpsc-install.sh/.test(command)) return finish();
      if (/bash \/root\/vpsc-install.sh/.test(command)) return script.install ? script.install(call, finish) : finish('== 1/9 系统包\n== 9/9 节点服务\n');
      if (/flow-fw-undo/.test(command)) return finish('ok\n');
      if (/VPSC_CODE_OK|node -e/.test(command) && !/node-cli/.test(command)) return finish('VPSC_CODE_OK\n');
      if (/VPSC_GUARD_OK/.test(command)) return script.guard ? script.guard(call, finish) : finish('workspace sandbox guard installed\nVPSC_GUARD_OK\n');
      if (/node-cli.js join/.test(command)) return script.join ? script.join(call, finish) : finish('VPSC_JOIN_OK\n');
      if (/VPSC_CLI_OK/.test(command)) return script.cli ? script.cli(call, finish) : finish('codex：已换到 1.2.3\nVPSC_CLI_OK\n');
      if (/VPSC_DOOR/.test(command)) return script.door === undefined ? finish('VPSC_DOOR keys\n') : script.door ? finish('VPSC_DOOR ' + script.door + '\n') : finish('', 255, 'timed out');
      if (/VPSC_RM_OK/.test(command)) return script.door === '' ? finish('', 255, 'timed out') : finish('VPSC_RM_OK\n');
      finish('', 1, 'unexpected: ' + command);
    });
    return p;
  };
  return { spawn, calls };
}
function setup(t, script, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-hosts-'));
  t.after(() => { h.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ssh = fakeSsh(script), posts = [], online = new Set();
  const signedPost = async (route, body) => {
    posts.push(body);
    if (body.action === 'add') { online.add(body.name); return { name: body.name, token: 'a'.repeat(64) }; }
    online.delete(body.name); return { ok: true };
  };
  const installScript = path.join(dir, 'install.sh'); fs.writeFileSync(installScript, '#!/bin/sh\n');
  const secret = (create) => { const f = path.join(dir, keys.MASTER); if (create && !fs.existsSync(f)) fs.writeFileSync(f, 'sealed'); return 'ab'.repeat(32); }; // 假的 DPAPI
  const h = hosts(dir, { getPort: () => 37690, signedPost, secret, spawn: ssh.spawn, plat: 'linux', installScript, wait: async () => {},
    archive: () => ({ version: 'v', bytes: Buffer.from('gz'), sha256: 'b'.repeat(64) }), nodeInfo: (n) => ({ online: online.has(n) }), ...extra });
  return { dir, h, ssh, posts, online };
}
const base = { host: '1.2.3.4', port: 22, user: 'root', name: 'exec-a', password: SECRET, fingerprint: FP, timezone: 'America/New_York' };
test('执行机加载失败不能接入或覆盖，恢复读取后沿用旧钥匙，拒绝大小写和隧道别名冲突', async t => {
  const { h, dir, ssh } = setup(t);
  const platform = require('../../remote/platform/index.js');
  const root = path.join(dir, 'vps'), file = path.join(root, 'hosts.json');
  platform.privateDir(root);
  const legacy = { v: 1, hosts: [{ name: 'exec-a', host: base.host, port: 22, hostKey: HOSTKEY, enabled: false }] };
  platform.privateWrite(file, JSON.stringify(legacy));
  const original = path.join(root, 'exec-a.admin');
  platform.privateWrite(original, 'old-key');
  const read = platform.privateRead;
  let busy = true;
  t.mock.method(platform, 'privateRead', (f, ...a) => {
    if (busy && f === file) throw Object.assign(Error(), { code: 'EBUSY' });
    return read(f, ...a);
  });
  await assert.rejects(h.add({ ...base, name: 'exec-b' }, () => {}), /清单读取失败/);
  assert.equal(ssh.calls.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy);
  busy = false;
  assert.equal(h.view().length, 1);
  for (const name of ['EXEC-A', 'exec-A-Tunnel']) {
    await assert.rejects(h.add({ ...base, name, host: 'host-b' }, () => {}), /已经有/);
  }
  assert.throws(() => validate({ ...base, name: 'LOCAL-PC' }));
  h.toggle(base.name, false);
  assert.equal(fs.readFileSync(original, 'utf8'), 'old-key');
  assert.ok(fs.readFileSync(h.sshConfig(), 'utf8').includes('exec-a.admin'));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hosts[0].hostId, 'legacy:exec-a');
  platform.privateWrite(file, '{"hosts":[');
  assert.throws(() => hosts(dir).view(), /格式损坏/);
  assert.throws(() => h.toggle(base.name, true), /格式损坏/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"hosts":[');
});

test('执行机新钥匙按稳定 ID 独占发布，孤立的私钥和公钥不被清理', async t => {
  const { h, dir } = setup(t);
  const root = path.join(dir, 'vps');
  require('../../remote/platform/index.js').privateDir(root);
  const uuid = '00000000-0000-4000-8000-000000000001';
  const id = 'host-' + uuid;
  const target = path.join(root, id + '.admin');
  for (const suffix of ['', '.pub']) {
    fs.writeFileSync(target + suffix, 'previous');
    await assert.rejects(h._t.keygen({ name: 'exec-a', hostId: id }, 'admin'), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(target + suffix, 'utf8'), 'previous');
    if (suffix === '.pub') assert.equal(fs.existsSync(target), false);
    fs.unlinkSync(target + suffix);
  }
  const old = path.join(root, base.name + '.admin');
  fs.writeFileSync(old, 'old');
  await h.add(base, () => {});
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'hosts.json'), 'utf8')).hosts[0];
  assert.match(persisted.hostId, /^host-/);
  assert.equal(hosts(dir)._t.load()[0].hostId, persisted.hostId);
  assert.ok(fs.readFileSync(h.sshConfig(), 'utf8').includes(persisted.hostId + '.admin'));
  assert.equal(fs.readFileSync(old, 'utf8'), 'old');
});

test('执行机开关在任一配置写失败后，磁盘、内存和下一次隧道同步仍为原状态', async t => {
  const { h, dir } = setup(t);
  await h.add(base, () => {});
  const platform = require('../../remote/platform/index.js'), write = platform.privateWrite;
  const root = path.join(dir, 'vps'), names = ['known_hosts', 'ssh_config', 'hosts.json'];
  const files = () => names.map(f => fs.readFileSync(path.join(root, f), 'utf8'));
  const before = files();
  let blocked;
  t.mock.method(platform, 'privateWrite', (f, ...a) => {
    if (path.basename(f) === blocked) { blocked = null; throw Object.assign(Error('写入中断'), { code: 'EACCES' }); }
    return write(f, ...a);
  });
  for (const f of names) {
    blocked = f;
    const tunnel = h._t.tunnels.get(base.name);
    assert.throws(() => h.toggle(base.name, false), /写入中断/);
    assert.equal(h.view()[0].enabled, true);
    h.sync();
    assert.equal(tunnel.stopped, false);
    assert.equal(hosts(dir).view()[0].enabled, true);
    assert.deepEqual(files(), before);
  }
});

function allFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...allFiles(f)); else out.push(f);
  }
  return out;
}

test('输入核对：IP、端口、用户名、名字、时区', () => {
  assert.throws(() => validate({ host: 'a b', name: 'x' }), /IP/);
  assert.throws(() => validate({ host: '1.2.3.4', port: 0, name: 'x' }), /端口/);
  assert.throws(() => validate({ host: '1.2.3.4', user: 'Root;rm', name: 'x' }), /用户名/);
  assert.throws(() => validate({ host: '1.2.3.4', name: 'local-pc' }), /名字/);
  assert.throws(() => validate({ host: '1.2.3.4', name: 'x', timezone: 'x;y' }), /时区/);
  validate({ host: 'vps.example.com', port: 2222, user: 'ubuntu', name: 'exec-1', timezone: 'America/New_York' });
});

test('root + 密码：一路走完；密码只给登录那一步的环境，不落盘；装机带隧道公钥、时区、关密码；隧道 -R 到控制面', async (t) => {
  const { dir, h, ssh, posts } = setup(t);
  const steps = [];
  const r = await h.add({ ...base }, (s) => steps.push(s));
  assert.equal(r.online, true);
  assert.ok(steps.some((s) => /装机 1\/9/.test(s)), '装机进度要转给页面');
  const withSecret = ssh.calls.filter((c) => c.env?.VPSC_ASKPASS_SECRET);
  assert.equal(withSecret.length, 1, '只有登录那一次带密码');
  assert.equal(withSecret[0].env.VPSC_ASKPASS_SECRET, SECRET);
  assert.ok(withSecret[0].args.includes('PubkeyAuthentication=no'));
  assert.equal(withSecret[0].input(), '', 'root 不用 sudo，标准输入不给密码');
  for (const f of allFiles(dir)) assert.ok(!fs.readFileSync(f, 'utf8').includes(SECRET), '密码不能出现在 ' + f);
  const install = ssh.calls.find((c) => /bash \/root\/vpsc-install.sh/.test(c.args.at(-1))).args.at(-1);
  assert.match(install, /TUNNEL_PUBKEY='ssh-ed25519 AAAA\S+ vpsc-exec-a-tunnel'/);
  for (const f of allFiles(dir)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /PRIVATE KEY/, '私钥只存密文：' + f);
  assert.match(fs.readFileSync(h.sshConfig(), 'utf8'), /IdentityAgent "[^"\\]*vpsc-agent-[^"\\]+"/);
  assert.match(install, /TIMEZONE='America\/New_York'/);
  assert.match(install, /DISABLE_PASSWORD=1/);
  // 先确认管理钥匙能登 root，再装机（装机会关密码）
  const order = ssh.calls.map((c) => c.args.at(-1));
  assert.ok(order.indexOf('id -u') < order.findIndex((x) => /vpsc-install.sh/.test(x)));
  assert.deepEqual(posts.map((p) => [p.action, p.remote]), [['add', true]]);
  const join = ssh.calls.find((c) => /node-cli.js join/.test(c.args.at(-1)));
  assert.equal(JSON.parse(join.input()).token, 'a'.repeat(64));
  const tunnel = ssh.calls.find((c) => c.args.includes('-N'));
  assert.ok(tunnel.args.includes('127.0.0.1:17690:127.0.0.1:37690'));
  assert.equal(tunnel.args.at(-1), 'vpsc-exec-a-tunnel');
  const cfg = fs.readFileSync(h.sshConfig(), 'utf8');
  assert.match(cfg, /Host vpsc-exec-a\n[\s\S]*User root[\s\S]*StrictHostKeyChecking yes/);
  assert.match(cfg, /Host vpsc-exec-a-tunnel\n[\s\S]*User flowtunnel[\s\S]*ExitOnForwardFailure yes/);
  assert.match(fs.readFileSync(path.join(dir, 'vps', 'known_hosts'), 'utf8'), /^vpsc-exec-a ssh-ed25519 /);
  const [v] = h.view();
  assert.deepEqual([v.name, v.enabled, v.pending, v.online, v.fingerprint], ['exec-a', true, false, true, FP]);
});

test('工作区守卫在放好节点程序之后、登记之前装；没装成就停下，不登记节点', async (t) => {
  const ok = setup(t);
  await ok.h.add({ ...base }, () => {});
  const order = ok.ssh.calls.map((c) => String(c.args.at(-1)));
  const at = (re) => order.findIndex((x) => re.test(x));
  assert.ok(at(/bash \/root\/vpsc-install.sh/) < at(/VPSC_CODE_OK/) && at(/VPSC_CODE_OK/) < at(/VPSC_GUARD_OK/) && at(/VPSC_GUARD_OK/) < at(/node-cli.js join/), order.join('\n').slice(0, 2000));
  const bad = setup(t, { guard: (call, finish) => finish('', 1, 'workspace guard source missing') });
  await assert.rejects(bad.h.add({ ...base }, () => {}), /守卫/);
  assert.deepEqual(bad.posts, []);
  // 装机脚本自己不能因为程序包还没到就失败
  const sh = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'worker', 'install.sh'), 'utf8').replace(/\r/g, '');
  const [, script, after] = /flow-guard-install <<'EOF'\n([\s\S]*?)\nEOF\n([\s\S]*)$/.exec(sh);
  assert.match(script, /refusing to advertise[\s\S]*exit 1/);
  assert.match(after, /if \[ -d \/opt\/vps-console\/remote \]; then \/usr\/local\/sbin\/flow-guard-install\nelse echo/);
});

test('主机指纹和人确认的不一致：直接停，不留记录和钥匙', async (t) => {
  const { dir, h, ssh } = setup(t, { hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEY' });
  await assert.rejects(h.add({ ...base }, () => {}), /指纹/);
  assert.deepEqual(h.view(), []);
  assert.ok(!ssh.calls.some((c) => c.env?.VPSC_ASKPASS_SECRET), '没登录就停');
  assert.ok(!fs.readdirSync(path.join(dir, 'vps')).some((f) => /exec-a\.(admin|tunnel)/.test(f)));
});

test('登录被拒：不留记录；装机失败（管理钥匙已能登）：留钥匙标没装完，重试成功', async (t) => {
  {
    const { h } = setup(t, { boot: (c, finish) => finish('', 255, 'Permission denied (password).') });
    await assert.rejects(h.add({ ...base }, () => {}), /密码或私钥不对/);
    assert.deepEqual(h.view(), []);
  }
  let fail = true;
  const { dir, h, posts } = setup(t, { install: (c, finish) => fail ? finish('== 1/9 系统包\n', 1, 'apt 挂了') : finish('== 9/9\n') });
  await assert.rejects(h.add({ ...base }, () => {}), /装机没成功/);
  const [v] = h.view();
  assert.equal(v.pending, true); assert.match(v.error, /装机没成功/);
  const { hostId } = JSON.parse(fs.readFileSync(path.join(dir, 'vps', 'hosts.json'), 'utf8')).hosts[0];
  assert.match(hostId, /^host-/);
  assert.ok(fs.existsSync(path.join(dir, 'vps', hostId + '.admin.sealed')), '管理钥匙必须留着，不然关了密码人就进不去');
  assert.deepEqual(posts, [], '没到登记那步');
  fail = false;
  const { id } = h.startAdd({ resume: 'exec-a' });
  for (let i = 0; i < 200 && !h.addStatus(id).done; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.addStatus(id).error, '');
  assert.equal(h.view()[0].pending, false);
  assert.equal(h.view()[0].error, undefined);
});

test('节点导入失败：撤销控制面登记；非 root 账户的 sudo 密码从标准输入第一行给', async (t) => {
  const { h, ssh, posts } = setup(t, { join: (c, finish) => finish('', 1, '这台已经登记过') });
  await assert.rejects(h.add({ ...base, user: 'ubuntu' }, () => {}), /节点导入失败/);
  assert.deepEqual(posts.map((p) => p.action), ['add', 'remove']);
  const boot = ssh.calls.find((c) => c.env?.VPSC_ASKPASS_SECRET);
  assert.equal(boot.args[boot.args.indexOf('-l') + 1], 'ubuntu');
  assert.equal(boot.input(), SECRET + '\n');
  assert.equal(h.view()[0].pending, true);
});

test('开关断隧道；移除撤登记、清执行机（可连账号数据）、撤自己的管理钥匙、删本机钥匙', async (t) => {
  const { dir, h, ssh, posts } = setup(t);
  await h.add({ ...base }, () => {});
  const adminPub = fs.readFileSync(h._t.key(h._t.load()[0], 'admin') + '.pub', 'utf8').split(' ')[1];
  const tunnel = ssh.calls.find((c) => c.args.includes('-N'));
  h.toggle('exec-a', false);
  assert.equal(tunnel.killed, true);
  assert.equal(h.view()[0].tunnel.state, 'off');
  const r = await h.remove('exec-a', { wipe: true });
  assert.equal(r.remoteCleaned, true);
  assert.deepEqual(posts.map((p) => p.action), ['add', 'remove']);
  const script = ssh.calls.at(-1).args.at(-1);
  assert.match(script, /disable --now flow-node/);
  assert.match(script, /rm -rf \/home\/worker\/\.vpsc-node /);
  assert.ok(script.includes("grep -vF '" + adminPub + "'"));
  assert.deepEqual(h.view(), []);
  assert.ok(!fs.readdirSync(path.join(dir, 'vps')).some((f) => /exec-a\./.test(f)));
  assert.doesNotMatch(fs.readFileSync(h.sshConfig(), 'utf8'), /exec-a/);
  assert.doesNotMatch(script, /sshd/, '有自己的钥匙时不动密码登录');
});

test('移除不把人锁在外面：只能靠密码就先恢复密码登录；两样都没有就不移除；连不上时管理钥匙留在本机', async (t) => {
  const a = setup(t, { door: 'password' });
  await a.h.add({ ...base }, () => {});
  assert.match((await a.h.remove('exec-a')).note, /密码登录已恢复/);
  const script = a.ssh.calls.at(-1).args.at(-1);
  assert.ok(script.indexOf('PasswordAuthentication no') > 0 && script.indexOf('PasswordAuthentication no') < script.indexOf('grep -vF'), '先恢复密码登录再撤钥匙');
  assert.match(script, /\|\| exit 4/);

  const b = setup(t, { door: 'none' });
  await b.h.add({ ...base }, () => {});
  await assert.rejects(b.h.remove('exec-a', { wipe: true }), /先在服务器上加一把你自己的 SSH 钥匙/);
  assert.equal(b.h.view().length, 1);
  assert.deepEqual(b.posts.map((p) => p.action), ['add'], '登记没撤');
  assert.match(b.ssh.calls.at(-1).args.at(-1), /VPSC_DOOR/, '执行机上什么都没改');

  const c = setup(t, { door: '' });
  await c.h.add({ ...base }, () => {});
  const pub = fs.readFileSync(c.h._t.key(c.h._t.load()[0], 'admin') + '.pub', 'utf8').split(' ')[1];
  const r = await c.h.remove('exec-a');
  assert.equal(r.remoteCleaned, false);
  const kept = /管理钥匙留在 (.+\.left)，/.exec(r.warning)[1];
  assert.equal(keys.blobOf(keys.parse(fs.readFileSync(kept, 'utf8'))).toString('base64'), pub, '留下的是能直接用的那把管理钥匙');
  assert.doesNotMatch(c.ssh.calls.at(-1).args.at(-1), /grep -vF/, '没问出来就不撤钥匙');
  assert.deepEqual(c.h.view(), []);
});

test('回环更新后执行机代码落后：空闲时经自管 ssh_config 送新代码；忙就一分钟后再看；传送没开始就失败要放回预留', async (t) => {
  let info = { online: true }, busy = true, sent = [], fail = false;
  const actions = [];
  const signedPost = async (route, body) => {
    actions.push(body.action);
    if (body.action === 'add') return { name: body.name, token: 'a'.repeat(64) };
    if (body.action === 'update-begin') { if (busy) throw Error('执行机尚未空闲或不支持此更新'); return { updateId: 'u1', version: 'v' }; }
    if (body.action === 'update-status') return { ready: true };
    return { ok: true };
  };
  const transfer = async (host, req, opts) => { if (fail) throw Error('传送断了'); sent.push({ host, req, opts }); };
  let clock = 1000;
  const { h } = setup(t, {}, { signedPost, transfer, nodeInfo: () => info, now: () => clock });
  await h.add({ ...base }, () => {});
  const settle = async () => { for (let i = 0; i < 500 && (i < 2 || h.view()[0].updating); i++) await new Promise((r) => setImmediate(r)); };
  h.sync(); await settle();
  assert.equal(actions.filter((a) => a === 'update-begin').length, 0, '版本一致不动');
  info = { online: true, codeMismatch: true, canUpdate: true };
  h.sync(); await settle();
  assert.match(h.view()[0].updateError, /空闲/);
  h.sync(); await settle();
  assert.equal(actions.filter((a) => a === 'update-begin').length, 1, '一分钟内不重试');
  busy = false; clock += 61000;
  h.sync(); await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].host, 'vpsc-exec-a');
  assert.equal(sent[0].opts.config, h.sshConfig());
  assert.equal(sent[0].req.id, 'u1');
  assert.equal(h.view()[0].updateError, undefined);
  // 传送中途失败：不调 update-end（执行机那头会自己完成或回退）
  fail = true; clock += 30 * 60000;
  const before = actions.length;
  h.sync(); await settle();
  assert.deepEqual(actions.slice(before), ['update-begin', 'update-status']);
  assert.match(h.view()[0].updateError, /传送断了/);
});

test('接上以后装 Claude 和 Codex：没装成只提示，不撤销接入', async (t) => {
  const ok = setup(t), steps = [];
  assert.equal((await ok.h.add({ ...base }, (s) => steps.push(s))).warning, undefined);
  const order = ok.ssh.calls.map((c) => String(c.args.at(-1)));
  assert.ok(order.findIndex((x) => /flow-cli-update install/.test(x)) > order.findIndex((x) => /node-cli.js join/.test(x)), '登记好才装，装好才填得进节点设置');
  assert.ok(steps.includes('codex：已换到 1.2.3'));
  assert.ok(!steps.some((s) => /VPSC_/.test(s)));
  const bad = setup(t, { cli: (c, finish) => finish('codex：查不到最新版本\n', 1) });
  const r = await bad.h.add({ ...base }, () => {});
  assert.match(r.warning, /每 6 小时会自己接着装：codex：查不到最新版本/);
  assert.deepEqual(bad.posts.map((p) => p.action), ['add'], '不能撤登记');
  assert.deepEqual(bad.h.view().map((h) => [h.enabled, h.pending]), [[true, false]]);
});

test('隔离窗口的线：只放开这一条本机转发，用自管的配置连；停回环、移除执行机都收线', async (t) => {
  const { h, ssh } = setup(t, {});
  assert.throws(() => h.openBridge('exec-a', 41001, '/x.sock'), /没有这台执行机/);
  await h.add({ ...base }, () => {});
  const socket = '/home/worker/.vpsc-node/login-0123456789abcdef.sock';
  assert.throws(() => h.openBridge('exec-a', 41001, '/x.sock'), /转接路径/);
  assert.throws(() => h.openBridge('exec-a', -1, socket), /端口/);
  h.openBridge('exec-a', 41001, socket);
  const c = ssh.calls.at(-1), i = c.args.indexOf('-L');
  assert.deepEqual(c.args.slice(0, 2), ['-F', h.sshConfig()]);
  assert.equal(c.args[i + 1], '127.0.0.1:41001:' + socket); assert.equal(c.args.filter((a) => /^-[LRD]$/.test(a)).length, 1);
  assert.ok(c.args.includes('ForwardAgent=no') && c.args.includes('ForwardX11=no'));
  assert.ok(c.args.includes('ClearAllForwardings=no') && c.args.includes('ExitOnForwardFailure=yes'));
  assert.equal(c.args.at(-2), 'vpsc-exec-a'); assert.match(c.args.at(-1), /^runuser -u worker -- .*VPSC_BRIDGE_UP/s);
  h.stop();
  assert.equal(c.killed, true);
  h.openBridge('exec-a', 41002, socket);
  const again = ssh.calls.at(-1);
  await h.remove('exec-a');
  assert.equal(again.killed, true);
});

test('不开终端的登录：同一套连接参数，不放开转发，执行机那头带 --own-exit --web；停回环一起收', async (t) => {
  let info = { online: true };
  const { h, ssh } = setup(t, {}, { nodeInfo: () => info });
  assert.throws(() => h.openWebLogin('exec-a', 'claude', '2'), /没有这台执行机/);
  await h.add({ ...base }, () => {});
  h.openWebLogin('exec-a', 'claude', '2');
  const c = ssh.calls.at(-1);
  assert.deepEqual([c.args[0], c.args[1], c.args.at(-2)], ['-F', h.sshConfig(), 'vpsc-exec-a']);
  assert.ok(c.args.includes('StrictHostKeyChecking=yes') && c.args.includes('-T') && !c.args.some((a) => /^-[LRD]$/.test(a)));
  assert.match(c.args.at(-1), /runuser -u worker -- \S+node \S+node-cli\.js login claude 2 --own-exit --web$/);
  assert.throws(() => h.openWebLogin('exec-a', 'claude', '2; id'), /参数无效/);
  info = { online: true, codeMismatch: true };
  assert.throws(() => h.openWebLogin('exec-a', 'claude', '2'), /还没更新到/);
  h.stop();
  assert.equal(c.killed, true);
});

test('登录终端：用自管的 ssh_config 和别名连，执行机那头带 --own-exit；没装完、版本不一致、参数不对都不开', async (t) => {
  const opened = [];
  let info = { online: true };
  const { slotLoginTerminal } = require('../platform/worker-ssh.js');
  const { h } = setup(t, {}, { nodeInfo: () => info, terminal: (host, ex, slot, o) => slotLoginTerminal(host, ex, slot, { ...o, open: async (args) => { opened.push(args); } }) });
  await assert.rejects(h.openLogin('exec-a', 'claude', '2'), /没有这台执行机/);
  await h.add({ ...base }, () => {});
  await h.openLogin('exec-a', 'claude', '2');
  const args = opened[0];
  assert.deepEqual([args[0], args[1], args.at(-2)], ['-F', h.sshConfig(), 'vpsc-exec-a']);
  assert.ok(args.includes('StrictHostKeyChecking=yes') && !args.some((a) => /^-[LRD]$/.test(a)));
  assert.match(args.at(-1), /runuser -u worker -- \S+node \S+node-cli\.js login claude 2 --own-exit; /);
  await assert.rejects(h.openLogin('exec-a', 'claude', '2; id'), /参数无效/);
  await assert.rejects(h.openLogin('exec-a', 'nobody', '2'), /参数无效|执行者/);
  info = { online: true, codeMismatch: true };
  await assert.rejects(h.openLogin('exec-a', 'claude', '2'), /还没更新到/);
  assert.equal(opened.length, 1);
});

test('所有 SSH 入口显式禁止 Agent 和 X11，完整回收包含反重力资料，公开路由示例已脱敏', () => {
  const worker = require('../platform/worker-ssh.js');
  const server = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  const args = server.slice(server.indexOf('function sshArgs('), server.indexOf('let crashes'));
  for (const source of [args, worker.transfer.toString(), worker.slotLoginArgs.toString(), worker.loginTerminal.toString()]) {
    assert.match(source, /ForwardAgent=no/);
    assert.match(source, /ForwardX11=no/);
  }
  assert.ok(require('../platform/vps-remote.js').WIPE.split(' ').includes('/home/worker/.agy-homes'));
  const note = fs.readFileSync(path.join(__dirname, '../../tools/direct-route.ps1'), 'utf8').split('\n')[3];
  assert.ok(note.includes('203.0.113.10'));
  assert.ok(!/(?:\d{1,3}\.){3}\d{1,3}/.test(note.replace('203.0.113.10', '')));
});

// 装过旧版的：两把明文钥匙，隧道开着
function legacy(t, { rootLogin = '0\n' } = {}) {
  let clock = 1e12, up = rootLogin;
  const s = setup(t, {}, { now: () => clock });
  const root = path.join(s.dir, 'vps'); require('../../remote/platform/index.js').privateDir(root);
  const pair = {};
  for (const kind of ['admin', 'tunnel']) {
    const k = pair[kind] = keys.generate();
    fs.writeFileSync(path.join(root, 'exec-a.' + kind), keys.toOpenSSH(k)); fs.writeFileSync(path.join(root, 'exec-a.' + kind + '.pub'), keys.pubLine(k, 'c') + '\n');
  }
  require('../../remote/platform/index.js').privateWrite(path.join(root, 'hosts.json'), JSON.stringify({ v: 1, hosts: [{ name: 'exec-a', host: base.host, port: 22, hostKey: HOSTKEY, enabled: true }] }));
  const has = (f) => fs.existsSync(path.join(root, f));
  return { ...s, root, pair, has, tick: (ms) => { clock += ms; }, tunnel: () => s.h._t.tunnels.get('exec-a') };
}

test('旧明文钥匙：升级后照常用，隧道稳定 10 分钟才迁；真登录成功后明文才删，迁完隧道照样能起', async (t) => {
  const w = legacy(t);
  w.h.start();
  assert.ok(w.tunnel().proc, '升级当时隧道就能起');
  assert.deepEqual([w.has('exec-a.admin'), w.has('exec-a.admin.sealed')], [true, false]);
  w.tunnel().upAt = 1e12; w.tick(9 * 60000); w.h.sync();
  assert.equal(w.ssh.calls.some((c) => c.args.at(-1) === 'id -u'), false, '不到 10 分钟不动');
  assert.equal(await w.h._t.sealKeys(w.h._t.load()[0]), true);
  for (const kind of ['admin', 'tunnel']) assert.deepEqual([w.has('exec-a.' + kind), w.has('exec-a.' + kind + '.moving'), w.has('exec-a.' + kind + '.sealed'), w.has('exec-a.' + kind + '.pub')], [false, false, true, true]);
  for (const f of allFiles(w.dir)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /PRIVATE KEY/, f);
  assert.equal(await w.h._t.sealKeys(w.h._t.load()[0]), false, '迁完不再试');
  const again = hosts(w.dir, { getPort: () => 1, spawn: w.ssh.spawn, plat: 'linux', secret: () => 'ab'.repeat(32) }); t.after(() => again.stop());
  again.start(); assert.ok(again._t.tunnels.get('exec-a').proc);
});

test('旧明文钥匙：试登录没成功就放回原处，6 小时内不再试', async (t) => {
  const w = legacy(t), spawn = w.ssh.spawn;
  const h = hosts(w.dir, { getPort: () => 1, plat: 'linux', now: () => 1e12, secret: (c) => { if (c) fs.writeFileSync(path.join(w.dir, keys.MASTER), 'x'); return 'ab'.repeat(32); },
    spawn: (cmd, args, o) => { const p = spawn(cmd, args[args.length - 1] === 'id -u' ? [...args.slice(0, -1), 'nope'] : args, o); return p; } }); t.after(() => h.stop());
  h.start();
  assert.equal(await h._t.sealKeys(h._t.load()[0]), false);
  assert.ok(keys.same(keys.parse(fs.readFileSync(path.join(w.root, 'exec-a.admin'), 'utf8')), w.pair.admin));
  const n = w.ssh.calls.length; assert.equal(await h._t.sealKeys(h._t.load()[0]), false); assert.equal(w.ssh.calls.length, n);
});

test('钥匙解不开（换了 Windows 账户）：说清原因，不去连服务器，也不叫人重新添加；密文原样留着', async (t) => {
  const { dir, h, ssh } = setup(t);
  await h.add({ ...base }, () => {}); h.stop();
  const before = ssh.calls.length, sealed = allFiles(dir).filter((f) => f.endsWith('.sealed')).map((f) => fs.readFileSync(f, 'utf8'));
  const other = hosts(dir, { getPort: () => 1, spawn: ssh.spawn, plat: 'linux', signedPost: async () => ({}), secret: () => 'cd'.repeat(32) }); t.after(() => other.stop());
  other.start();
  assert.match(other.view()[0].tunnel.err, /解不开.*Windows 账户/); assert.doesNotMatch(other.view()[0].tunnel.err, /重新添加/);
  const r = await other.remove('exec-a');
  assert.match(r.warning, /解不开/); assert.doesNotMatch(r.warning, /管理钥匙留在/); assert.deepEqual(other.view(), []);
  assert.equal(ssh.calls.length, before);
  assert.deepEqual(allFiles(dir).filter((f) => f.endsWith('.sealed')).map((f) => fs.readFileSync(f, 'utf8')), sealed);
});
