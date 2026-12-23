'use strict';
// 回环「账号出口」（local/vps-exits.js）：Clash 导入不把账密给页面、跳过本机白名单专线；先在执行机上测通才许存；一号一 IP。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exits, DIRECT_ACK } = require('../../local/vps-exits.js');
const nodeConfig = require('../../local/node-config.js');

const SCRIPT = `// Clash Verge 扩展脚本（测试用假数据）
const ISP_POOL = [
  { name: 'Lane-1', group: 'G1', listenerName: 'l1', localPort: 7898, type: 'socks5', server: '10.0.0.1', port: 1001, username: 'user1', password: 'pw-one' },
  { name: 'Lane-2', group: 'G2', listenerName: 'l2', localPort: 7901, type: 'http', server: '10.0.0.2', port: 1002, username: 'user2', password: 'pw@two' },
  { name: 'Lane-3', group: 'G3', listenerName: 'l3', localPort: 7902, type: 'http', server: '10.0.0.3', port: 1003, username: 'user3', password: 'pw-three' },
  { name: 'White', group: 'W', listenerName: 'w', localPort: 7904, type: 'http', server: '10.0.0.4', port: 1004, username: 'user4', password: 'pw-white' },
];
function main(config) { throw Error('不该被执行'); }
`;
const SECRETS = /pw-one|pw@two|pw%40two|pw-three|pw-white|user[1-4]:/;
const local = { executors: { claude: { slotProxies: { default: 'socks5://127.0.0.1:7898', 2: 'http://127.0.0.1:7901', 3: 'http://127.0.0.1:7904' } }, codex: { slotProxies: {} } } };

// have：执行机上已有的槽位（key → 出口 IP），页面不提交、探测时一起回来
function setup(t, probe = {}, have = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-exits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clashFile = path.join(dir, 'Script.js');
  fs.writeFileSync(clashFile, SCRIPT);
  const calls = [];
  let clock = 1000, saved = null;
  const exec = async (name, command, opts = {}) => {
    calls.push({ name, command, input: opts.input || '' });
    if (/probeExitIp/.test(command)) {
      const list = Object.entries(JSON.parse(opts.input)).flatMap(([id, s]) => Object.entries(s).filter(([, url]) => url).map(([k, url]) => ({ key: id + '/' + k, url })));
      return { code: 0, err: '', out: 'VPSC_PROBE' + JSON.stringify({ stamp: 'stamp-1', results: [...Object.entries(have).map(([key, r]) => ({ key, kept: true, ...r })), ...list.map(({ key, url }) => ({ key, label: nodeConfig.proxySummary(url), kept: false, ok: true, ip: probe[key] || '203.0.113.' + (calls.length * 10 + list.findIndex((x) => x.key === key)), country: 'US', isIPv6: /:/.test(probe[key] || '') }))] }) + '\n' };
    }
    if (/VPSC_SAVE_OK/.test(command)) { saved = JSON.parse(opts.input); return { code: 0, err: '', out: 'VPSC_SAVE_OK\n' }; }
    if (/VPSC_EXITS/.test(command)) return { code: 0, err: '', out: 'VPSC_EXITS' + JSON.stringify({ requireSlotProxy: saved ? saved.requireSlotProxy : true, executors: {} }) + '\n' };
    return { code: 1, out: '', err: 'unexpected' };
  };
  const ex = exits({ runOn: exec, localConfig: () => local, clashFile, now: () => clock });
  return { ex, calls, tick: (ms) => { clock += ms; }, saved: () => saved };
}

test('Clash 导入：页面只拿遮蔽过的标签和建议分配；跳过 7904 和 claude 槽位 3；不执行脚本其余部分', (t) => {
  const { ex } = setup(t);
  const r = ex.importClash();
  assert.doesNotMatch(JSON.stringify(r), SECRETS);
  assert.deepEqual(r.pool.map((p) => p.port), [7898, 7901, 7902]);
  assert.equal(r.pool[0].label, 'socks5://10.0.0.1:1001');
  assert.deepEqual(r.suggest, { claude: { default: { pool: 7898 }, 2: { pool: 7901 } } });
});

test('先在执行机上测通才许存：账密只走标准输入；改了分配或超过 10 分钟要重测', async (t) => {
  const { ex, calls, tick, saved } = setup(t);
  const assign = { claude: { default: { pool: 7898 }, 2: { pool: 7901 } }, codex: { default: { pool: 7902 } } };
  await assert.rejects(ex.save('exec-a', assign), /还没在执行机上测通/);
  const r = await ex.test('exec-a', assign);
  assert.equal(r.passed, true);
  assert.doesNotMatch(JSON.stringify(r), SECRETS);
  assert.deepEqual(r.results.map((x) => x.label).sort(), ['10.0.0.2:1002', '10.0.0.3:1003', 'socks5://10.0.0.1:1001']);
  const probe = calls.at(-1);
  assert.doesNotMatch(probe.command, SECRETS, '账密不进命令行');
  assert.match(probe.input, /socks5h:\/\/user1:pw-one@10\.0\.0\.1:1001/);
  assert.match(probe.input, /http:\/\/user2:pw%40two@10\.0\.0\.2:1002/, '账密里的特殊字符要编码');
  // 改了分配：之前的测试不算
  await assert.rejects(ex.save('exec-a', { ...assign, codex: { default: { url: 'http://a:b@198.51.100.1:8080' } } }), /还没在执行机上测通/);
  tick(11 * 60000);
  await assert.rejects(ex.save('exec-a', assign), /10 分钟/);
  await ex.test('exec-a', assign);
  await ex.save('exec-a', assign);
  assert.equal(saved().requireSlotProxy, true, '默认只认专属代理');
  assert.equal(saved().executors.codex.default, 'http://user3:pw-three@10.0.0.3:1003');
  assert.doesNotMatch(calls.find((c) => /VPSC_SAVE_OK/.test(c.command)).command, SECRETS);
  // 存完要重测才能再存
  await assert.rejects(ex.save('exec-a', assign), /还没在执行机上测通/);
});

test('一号一 IP：同一条上游给两个号直接拒；出口 IP 相同或是 IPv6 算没测通', async (t) => {
  const { ex } = setup(t, { 'claude/2': '198.51.100.7', 'codex/default': '198.51.100.7', 'claude/default': '2001:db8::1' });
  await assert.rejects(ex.test('exec-a', { claude: { default: { pool: 7898 } }, codex: { default: { pool: 7898 } } }), /同一条上游/);
  await assert.rejects(ex.test('exec-a', { claude: { 2: { pool: 7904 } } }), /没有本地端口 7904/);
  const r = await ex.test('exec-a', { claude: { default: { pool: 7898 }, 2: { pool: 7901 } }, codex: { default: { pool: 7902 } } });
  assert.equal(r.passed, false);
  assert.match(r.results.find((x) => x.key === 'claude/2').error, /和 codex\/default 相同/);
  assert.match(r.results.find((x) => x.key === 'claude/default').error, /IPv6/);
  await assert.rejects(ex.save('exec-a', { claude: { 2: { pool: 7901 } } }), /还没在执行机上测通/);
});

test('手填地址要合法；机房直连必须带确认语；只删出口不用测', async (t) => {
  const { ex, saved } = setup(t);
  await assert.rejects(ex.test('exec-a', { claude: { default: { url: 'ftp://x' } } }), /代理地址不对/);
  await assert.rejects(ex.test('exec-a', { nobody: { default: { pool: 7898 } } }), /执行者无效/);
  await assert.rejects(ex.test('exec-a', { claude: { 'a b': { pool: 7898 } } }), /账号名无效/);
  await assert.rejects(ex.save('exec-a', { claude: { 2: null } }, { allowDirect: true }), /确认风险/);
  await ex.save('exec-a', { claude: { 2: null } }, { allowDirect: true, ack: DIRECT_ACK });
  assert.deepEqual(saved(), { executors: { claude: { 2: null } }, requireSlotProxy: false });
});

test('出口 IP 和没动的老槽位相同、或老槽位探不通：都算没测通，不许存', async (t) => {
  const assign = { codex: { default: { pool: 7902 } } };
  for (const [old, why] of [[{ ok: true, ip: '198.51.100.7' }, /和 claude\/2 相同/], [{ ok: false, error: '超时' }, /./]]) {
    const { ex } = setup(t, { 'codex/default': '198.51.100.7' }, { 'claude/2': old });
    const r = await ex.test('exec-a', assign);
    assert.equal(r.passed, false);
    if (old.ok) assert.match(r.results.find((x) => x.key === 'codex/default').error, why);
    else assert.match(r.results.find((x) => x.key === 'claude/2').error, /已有的出口探不通.*超时/);
    await assert.rejects(ex.save('exec-a', assign), /还没在执行机上测通/);
  }
  const { ex, saved } = setup(t, {}, { 'claude/2': { ok: true, ip: '198.51.100.7' } });
  assert.equal((await ex.test('exec-a', assign)).passed, true);
  await ex.save('exec-a', assign);
  assert.equal(saved().expect, 'stamp-1', '把测通的那套指纹交给执行机核对');
});

// 把发到执行机的命令变成能在本机跑的 node 脚本：经 bash 解一次引号，再换成本地路径
function runner(nodeDir) {
  const cp = require('node:child_process');
  const repo = path.join(__dirname, '..', '..').split(path.sep).join('/');
  const js = (cmd) => cp.execFileSync('bash', ['-c', 'printf %s ' + cmd.replace('runuser -u worker -- /opt/node22/bin/node -e ', '')], { encoding: 'utf8', windowsHide: true })
    .split('/opt/vps-console/').join(repo + '/').split('/home/worker/.vpsc-node').join(nodeDir.split(path.sep).join('/'));
  return (cmd, input = '') => cp.execFileSync(process.execPath, ['-e', js(cmd)], { input, encoding: 'utf8', stdio: 'pipe', windowsHide: true });
}

test('执行机上真跑：合并没动的老槽位再查重；探测连老槽位一起探；测试后有变动就不写', (t) => {
  const remote = require('../platform/vps-remote.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-exits-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = runner(dir), file = path.join(dir, 'node.json');
  // 上游都是本机没人听的端口：探测马上失败，不出网
  const put = (slots) => require('../platform/index.js').privateWrite(file, JSON.stringify({ name: 'exec-a', enabled: true, isolation: 'off', concurrency: 0, projects: [], executors: { ...Object.fromEntries(nodeConfig.ids.map((id) => [id, { bin: '' }])), claude: { bin: '', slotProxies: slots } } }));
  const have = { 2: 'http://ua:p1@127.0.0.1:1', 4: 'socks5h://ub:p2@127.0.0.1:2' };
  put(have);
  const probe = (next) => run(remote.EXITS_PROBE, JSON.stringify(next));
  const save = (executors, expect) => run(remote.EXITS_SAVE, JSON.stringify({ executors, requireSlotProxy: false, ...(expect && { expect }) }));
  // 换了协议和密码，还是同一条上游
  const dup = { codex: { default: 'socks5h://ua:other@127.0.0.1:1' } };
  assert.throws(() => probe(dup), /claude\/2 和 codex\/default 用了同一条上游/);
  assert.throws(() => save(dup, 'x'), /用了同一条上游/);
  // 老槽位这次换掉或删掉了，就不算撞
  const swap = { codex: { default: have[2] }, claude: { 2: null } };
  const out = probe(swap);
  assert.doesNotMatch(out, /ua:|p1|ub:|p2/);
  const { stamp, results } = JSON.parse(/VPSC_PROBE(\{.*\})/.exec(out)[1]);
  assert.deepEqual(results.map((x) => [x.key, x.kept, x.ok, x.label]), [['claude/4', true, false, 'socks5://127.0.0.1:2'], ['codex/default', false, false, '127.0.0.1:1']]);
  put({ ...have, 5: 'http://uc:p3@127.0.0.1:3' });
  assert.throws(() => save(swap, stamp), /测试之后变过/);
  assert.equal(nodeConfig.read(dir).executors.codex?.slotProxies, undefined, '拒写时不动原文件');
  put(have);
  assert.match(save(swap, stamp), /VPSC_SAVE_OK/);
  assert.deepEqual(nodeConfig.read(dir).executors.claude.slotProxies, { 4: have[4] });
  assert.equal(nodeConfig.read(dir).executors.codex.slotProxies.default, have[2]);
});

test('执行机上真跑：预先放好只有出口的 node.json，join 补齐字段不丢代理；写入合并、读回不带账密', (t) => {
  const cp = require('node:child_process');
  const remote = require('../platform/vps-remote.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-exits-node-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = runner(dir);
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ isolation: 'off', requireSlotProxy: true,
    executors: { claude: { slotProxies: { default: 'socks5h://u:p@192.0.2.1:1000', 9: 'http://u:p@192.0.2.9:9' } }, codex: { slotProxies: { default: 'http://x:y@192.0.2.7:7' } } } }));
  // 和执行机上一样：令牌走标准输入（join -），不落文件
  assert.match(remote.JOIN, /node-cli\.js join - &&/);
  cp.execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'local', 'node-cli.js'), '--dir', dir, 'join', '-'], { input: JSON.stringify({ v: 1, name: 'exec-a', token: 'a'.repeat(64) }), encoding: 'utf8', windowsHide: true });
  assert.equal(fs.readFileSync(path.join(dir, 'node.token'), 'utf8').trim().length > 0, true, '令牌已导入');
  const cfg = require('../../local/node-config.js').read(dir);
  assert.deepEqual([cfg.name, cfg.enabled, cfg.requireSlotProxy], ['exec-a', true, true]);
  assert.deepEqual(Object.keys(cfg.executors.claude.slotProxies).sort(), ['9', 'default']);
  const payload = { requireSlotProxy: true, executors: { claude: { 2: 'http://aa:bb@192.0.2.2:2002', 9: null }, codex: { default: 'http://cc:dd@192.0.2.3:3003' } } };
  // 锁专属代理只在 bwrap 节点上算数（node-config 会静默去掉），没开 bwrap 的要拒写而不是悄悄放开
  if (cfg.isolation === 'bwrap') assert.match(run(remote.EXITS_SAVE, JSON.stringify(payload)), /VPSC_SAVE_OK/);
  else {
    assert.throws(() => run(remote.EXITS_SAVE, JSON.stringify(payload)), /没开 bwrap/);
    assert.deepEqual(Object.keys(require('../../local/node-config.js').read(dir).executors.claude.slotProxies).sort(), ['9', 'default'], '拒写时不动原文件');
    assert.match(run(remote.EXITS_SAVE, JSON.stringify({ ...payload, requireSlotProxy: false })), /VPSC_SAVE_OK/);
  }
  const out = run(remote.EXITS_READ);
  assert.doesNotMatch(out, /aa:|bb@|cc:dd|u:p|x:y/);
  const got = JSON.parse(/VPSC_EXITS(\{.*\})/.exec(out)[1]);
  assert.equal(got.requireSlotProxy, cfg.isolation === 'bwrap');
  assert.deepEqual(got.executors.claude, { 2: '192.0.2.2:2002', default: 'socks5://192.0.2.1:1000' });
  assert.deepEqual(got.executors.codex, { default: '192.0.2.3:3003' });
});

test('登录按钮：执行机上核对出口通过才开终端；没配、不通、查不了都不开', async () => {
  const opened = [];
  let reply = '';
  const ex = exits({ runOn: async (name, command, opts) => { assert.deepEqual(JSON.parse(opts.input), { executor: 'claude', slot: '2' }); return reply; }, openLogin: async (...a) => { opened.push(a); } });
  const say = (o) => { reply = { code: 0, err: '', out: 'VPSC_LOGIN' + JSON.stringify(o) + '\n' }; };
  for (const error of ['这个号没配专属出口', '专属出口不通：超时']) {
    say({ error });
    await assert.rejects(ex.login('exec-a', 'claude', '2'), new RegExp('没有开始登录：' + error));
  }
  reply = { code: 255, err: 'Connection timed out', out: '' };
  await assert.rejects(ex.login('exec-a', 'claude', '2'), /没有开始登录.*Connection timed out/);
  await assert.rejects(ex.login('exec-a', 'claude', '2 x'), /账号名无效/);
  await assert.rejects(ex.login('exec-a', 'nobody', '2'), /执行者无效/);
  assert.deepEqual(opened, []);
  say({ ip: '203.0.113.9', city: 'X' });
  assert.deepEqual(await ex.login('exec-a', 'claude', '2'), { ok: true, exit: { ip: '203.0.113.9', city: 'X' } });
  assert.deepEqual(opened, [['exec-a', 'claude', '2']]);
});

test('登录按钮：先开隔离窗口再开终端；窗口没开成照样能登，原因带回页面；出口没通过两样都不开', async () => {
  const log = [];
  let reply = { ip: '203.0.113.9' }, fail = '';
  const ex = exits({ runOn: async () => ({ code: 0, err: '', out: 'VPSC_LOGIN' + JSON.stringify(reply) + '\n' }), openLogin: async () => { log.push('终端'); },
    openWindow: async (...a) => { log.push(a.join(' ')); if (fail) throw Error(fail); return { ok: true }; } });
  assert.deepEqual((await ex.login('exec-a', 'claude', '2')).browser, { ok: true });
  assert.deepEqual(log.splice(0), ['exec-a claude 2 203.0.113.9', '终端']);
  fail = '出口对不上';
  assert.deepEqual((await ex.login('exec-a', 'claude', '2')).browser, { ok: false, error: '出口对不上' });
  assert.deepEqual(log.splice(0), ['exec-a claude 2 203.0.113.9', '终端']);
  reply = { error: '专属出口不通' };
  await assert.rejects(ex.login('exec-a', 'claude', '2'), /专属出口不通/);
  assert.deepEqual(log, []);
});

test('执行机上真跑登录前检查：允许过机房直连、配了公共代理也不放过没有专属出口的号；读回来带装没装、登没登', (t) => {
  const remote = require('../platform/vps-remote.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vps-exits-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = runner(dir);
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ name: 'exec-a', enabled: true, isolation: 'off', concurrency: 0, projects: [], executors: { ...Object.fromEntries(nodeConfig.ids.map((id) => [id, { bin: '' }])),
    claude: { bin: process.execPath, proxy: 'http://127.0.0.1:3', slotProxies: { 2: 'http://ua:p1@127.0.0.1:1' } } } }));
  const check = (executor, slot) => JSON.parse(/VPSC_LOGIN(\{.*\})/.exec(run(remote.LOGIN_CHECK, JSON.stringify({ executor, slot })))[1]);
  assert.match(check('codex', 'default').error, /还没装/);
  assert.match(check('claude', 'default').error, /没配专属出口/);
  const dead = check('claude', '2').error;
  assert.match(dead, /专属出口不通/); assert.doesNotMatch(dead, /ua:|p1/);
  fs.writeFileSync(path.join(dir, 'node-status.json'), JSON.stringify({ checks: { claude: { installed: true, loggedIn: true, accounts: [{ slot: '2' }] }, opencode: { loggedIn: true } } }));
  const got = JSON.parse(/VPSC_EXITS(\{.*\})/.exec(run(remote.EXITS_READ))[1]);
  assert.deepEqual([got.installed.claude, got.installed.codex, got.loggedIn.claude, got.loggedIn.codex, got.loggedIn.opencode], [true, false, ['2'], [], ['default']]);
});
