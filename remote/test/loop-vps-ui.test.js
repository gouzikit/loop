'use strict';
// 回环「执行机（VPS）」界面（loop-vps.js）：设置页列表与开关、添加 VPS 登录框（指纹确认、进度、重试）、账号出口弹窗（导入、测通才许存、直连要确认）。
// 后端用假的 /api/vps-hosts；密码不能出现在任何画出来的 HTML 里，发出添加请求后内存里也清掉。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');
const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const SECRET = 'S3cret-pass!';

function page({ features = { vpsHosts: true }, ask = async () => ({}), back = {} } = {}) {
  const calls = [];
  const B = { list: [], posts: {}, ...back };
  const api = async (url, o = {}) => {
    assert.equal(url, '/api/vps-hosts', '只调 /api/vps-hosts');
    calls.push([o.method || 'GET', o.body && JSON.parse(JSON.stringify(o.body))]); // 页面里造的对象换成本测试的，免得跨上下文比较不等
    if (!o.body) return { list: B.list };
    const fn = B.posts[o.body.action];
    if (!fn) throw Error('假后端没有 ' + o.body.action);
    return fn(o.body);
  };
  const asks = [];
  const h = fixture({ api, ask: async (...a) => { asks.push(a); return ask(...a); } });
  h.ctx.S.features = features;
  h.ctx.S.page = 'settings';
  // 弹窗里的输入框：按选择器给假元素，测试直接改 value / checked
  const inputs = {};
  const input = (sel, fields) => (inputs[sel] = { value: '', checked: false, dataset: {}, focus() {}, ...fields });
  input('#lp-va-host', { value: '203.0.113.10' }); input('#lp-va-port', { value: '22' }); input('#lp-va-user', { value: 'root' });
  input('#lp-va-name', { value: 'exec-a' }); input('#lp-va-pw', { value: SECRET }); input('#lp-va-tz', { value: 'America/New_York' });
  input('#lp-va-keep'); input('[name="lp-va-mode"]:checked', { value: 'pw' }); input('#lp-vx-ex', { value: 'codex' }); input('#lp-vx-slot', { value: '' });
  const dlgs = {};
  let made = 0;
  h.ctx.document.createElement = (tag) => {
    const on = {};
    const el = { tag, id: tag + ++made, dataset: {}, innerHTML: '', open: false, isConnected: true, className: '', setAttribute() {}, append() {},
      addEventListener: (t, fn) => { (on[t] ||= []).push(fn); }, querySelector: (sel) => inputs[sel] || null,
      showModal() { this.open = true; }, close() { this.open = false; (on.close || []).forEach((f) => f()); }, on };
    return el;
  };
  h.ctx.document.body.append = (el) => { dlgs[el.id] = el; h.elements.set(el.id, el); };
  const p = h.load('vps', 'A, X, V, aAct, xAct, rowAct, xPaint');
  const vps = h.ctx.lpVps;
  const html = () => [vps.panel.innerHTML, ...Object.values(dlgs).map((d) => d.innerHTML)].join('\n');
  const posts = () => calls.filter((c) => c[0] === 'POST').map((c) => c[1].action);
  return { ...h, ...p, B, calls, asks, inputs, dlgs, vps, html, posts };
}

test('没开功能或在手机页：不显示、不调接口', async () => {
  const h = page({ features: {} });
  assert.equal(h.vps.available(), false);
  await h.vps.load();
  assert.equal(h.vps.panel.innerHTML, '');
  assert.equal(h.calls.length, 0);
  // 电脑页也挂着 lpPhone（12-21 走查：整节没出来），只有 inPhone() 为真才算手机
  const pc = page();
  pc.ctx.lpPhone = { inPhone: () => false };
  assert.equal(pc.vps.available(), true);
  pc.ctx.lpPhone = { inPhone: () => true };
  assert.equal(pc.vps.available(), false);
});

test('设置页列表：在线 / 没装完 / 连不上，各自的按钮；开关和移除（可连账号数据）', async () => {
  const h = page({ ask: async () => ({ wipe: true }) });
  h.B.list = [
    { name: 'exec-a', host: '203.0.113.10', port: 22, enabled: true, pending: false, online: true, tunnel: { state: 'up', err: '' }, codeMismatch: true },
    { name: 'exec-b', host: '198.51.100.2', port: 2222, enabled: true, pending: true, online: false, tunnel: { state: 'off', err: '' }, error: '装机没成功：apt 挂了' },
    { name: 'exec-c', host: '198.51.100.3', port: 22, enabled: true, pending: false, online: false, tunnel: { state: 'down', err: '执行机拒绝了隧道钥匙' } },
  ];
  await h.vps.load();
  const s = h.vps.panel.innerHTML;
  assert.match(s, /lp-pill pos">在线<\/span><span class="lps-pn">exec-a[\s\S]*data-vps="exits"[\s\S]*空闲时会自动更新/);
  assert.match(s, /没装完<\/span><span class="lps-pn">exec-b<\/span>[\s\S]*198\.51\.100\.2:2222[\s\S]*data-vps="retry"[\s\S]*装机没成功：apt 挂了/);
  assert.match(s, /连不上<\/span><span class="lps-pn">exec-c[\s\S]*执行机拒绝了隧道钥匙/);
  assert.doesNotMatch(s.split('exec-b')[1].split('exec-c')[0], /data-vps-toggle/, '没装完的不给开关');
  assert.equal([...h.timers.values()].pop().ms, 5000, '设置页开着 5 秒刷一次');
  h.B.posts.toggle = (b) => ({ list: h.B.list.map((x) => (x.name === b.name ? { ...x, enabled: b.on } : x)) });
  await h.rowAct('off', 'exec-a');
  assert.deepEqual(h.calls.at(-1), ['POST', { action: 'toggle', name: 'exec-a', on: false }]);
  assert.match(h.vps.panel.innerHTML, /已关<\/span><span class="lps-pn">exec-a/);
  h.B.posts.remove = () => ({ ok: true, remoteCleaned: false, warning: '连不上执行机' });
  await h.rowAct('remove', 'exec-c');
  assert.match(h.asks.at(-1)[0], /移除执行机 exec-c/);
  assert.deepEqual(h.calls.find((c) => c[1]?.action === 'remove')[1], { action: 'remove', name: 'exec-c', wipe: true });
  assert.match(h.notices.at(-1)[0], /已移除 exec-c；连不上执行机/);
});

test('添加 VPS：先核对指纹再发密码；密码不进画面、发完就清；进度轮询；完成后去配账号出口', async () => {
  const h = page();
  h.B.posts.probe = (b) => ({ hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:abcDEF', keyType: 'ssh-ed25519', ...(b.host !== '203.0.113.10' && { fingerprint: 'x' }) });
  let status = { steps: [{ t: 1, s: '核对主机指纹' }], done: false, error: '', result: null };
  h.B.posts.add = () => ({ id: 'job-1' });
  h.B.posts['add-status'] = () => status;
  h.B.posts['exits-get'] = () => ({ requireSlotProxy: true, executors: {} });
  await h.vps.add();
  assert.match(h.html(), /添加 VPS[\s\S]*Ubuntu 22\.04 \/ 24\.04[\s\S]*data-va="probe"/);
  await h.aAct('probe');
  assert.deepEqual(h.calls.at(-1), ['POST', { action: 'probe', host: '203.0.113.10', port: 22 }], '核对指纹这一步不带密码');
  assert.match(h.html(), /SHA256:abcDEF[\s\S]*data-va="start"[^>]*>指纹对，开始接入/);
  await h.aAct('start');
  const add = h.calls.find((c) => c[1]?.action === 'add')[1];
  assert.deepEqual(add, { action: 'add', host: '203.0.113.10', port: 22, user: 'root', name: 'exec-a', fingerprint: 'SHA256:abcDEF', timezone: 'America/New_York', keepPassword: false, password: SECRET });
  assert.equal(h.A.secret, '', '发出去就清掉');
  assert.match(h.html(), /核对主机指纹/);
  assert.equal([...h.timers.values()].pop().ms, 1500);
  status = { steps: [...status.steps, { t: 2, s: '装机 9/9 节点服务' }], done: true, error: '', result: { name: 'exec-a', online: true } };
  await [...h.timers.values()].pop().fn(); await tick();
  assert.match(h.html(), /已接上 <b>exec-a<\/b>，节点在线[\s\S]*data-va="to-exits"/);
  assert.doesNotMatch(h.html(), new RegExp(SECRET), '密码不出现在任何画面里');
  await h.aAct('to-exits'); await tick();
  assert.equal(h.X.name, 'exec-a');
  assert.match(h.html(), /账号出口 · exec-a/);
});

test('添加 VPS 选「已有私钥」：切过去就出私钥路径栏、已填的不丢；发私钥路径不发空密码', async () => {
  const h = page();
  h.B.posts.probe = () => ({ hostKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:abcDEF', keyType: 'ssh-ed25519' });
  h.B.posts.add = () => ({ id: 'job-2' });
  h.B.posts['add-status'] = () => ({ steps: [], done: false, error: '', result: null });
  await h.vps.add();
  assert.doesNotMatch(h.html(), /lp-va-identity/);
  const d = h.dlgs[Object.keys(h.dlgs).find((k) => h.dlgs[k].id === 'lp-vps')];
  assert.ok(d.on.change?.length, '登录框要接 change 事件');
  h.inputs['[name="lp-va-mode"]:checked'].value = 'key';
  h.inputs['#lp-va-pw'].value = '';
  d.on.change.forEach((f) => f({ target: { name: 'lp-va-mode' } }));
  assert.match(h.html(), /id="lp-va-identity"[\s\S]*sudo 密码（可不填）/);
  assert.match(h.html(), /id="lp-va-host" value="203\.0\.113\.10"/, '已填的 IP 不丢');
  h.inputs['#lp-va-identity'] = { value: 'C:\\Users\\me\\.ssh\\id_ed25519', dataset: {} };
  await h.aAct('probe');
  await h.aAct('start');
  const add = h.calls.find((c) => c[1]?.action === 'add')[1];
  assert.equal(add.identity, 'C:\\Users\\me\\.ssh\\id_ed25519');
  assert.equal('password' in add, false);
});

test('添加失败：管理钥匙装好后失败的给「重试」（继续接入）；没登进去的回去改', async () => {
  const h = page();
  h.B.posts.probe = () => ({ fingerprint: 'SHA256:abc' });
  h.B.posts.add = () => ({ id: 'job-1' });
  h.B.posts.retry = () => ({ id: 'job-2' });
  h.B.posts['add-status'] = (b) => (b.id === 'job-1' ? { steps: [{ s: '装机' }], done: true, error: '装机没成功：apt 挂了', result: null } : { steps: [{ s: '接隧道' }], done: false, error: '', result: null });
  h.B.list = [{ name: 'exec-a', host: '203.0.113.10', port: 22, enabled: false, pending: true, online: false, tunnel: { state: 'off' }, error: '装机没成功' }];
  await h.vps.add(); await h.aAct('probe'); await h.aAct('start'); await tick();
  assert.match(h.html(), /装机没成功：apt 挂了[\s\S]*data-va="retry"/);
  await h.aAct('retry'); await tick();
  assert.deepEqual(h.calls.find((c) => c[1]?.action === 'retry')[1], { action: 'retry', name: 'exec-a' });
  assert.match(h.html(), /接隧道/);

  const g = page();
  g.B.posts.probe = () => { throw Error('连不上这台服务器的 SSH'); };
  await g.vps.add(); await g.aAct('probe');
  assert.match(g.html(), /连不上这台服务器的 SSH[\s\S]*data-va="probe"/);
  assert.equal(g.A.secret, '', '没连上也清掉密码');
});

test('账号出口：Clash 导入只给标签；测通后才许存，改了要重测；只删不用测；直连要确认并带确认语', async () => {
  const h = page({ ask: async () => true });
  let cur = { requireSlotProxy: true, executors: { claude: { default: 'socks5://10.0.0.9:1' } } };
  h.B.posts['exits-get'] = () => cur;
  h.B.posts['exits-import'] = () => ({ pool: [{ port: 7898, name: 'Lane-1', label: 'socks5://10.0.0.1:1001' }, { port: 7902, name: 'Lane-3', label: '10.0.0.3:1003' }], suggest: { claude: { default: { pool: 7898 } } } });
  h.B.posts['exits-test'] = (b) => ({ passed: true, results: Object.entries(b.assign).flatMap(([ex, s]) => Object.keys(s).map((slot) => ({ key: ex + '/' + slot, ok: true, ip: '203.0.113.5', country: 'US' }))) });
  h.B.posts['exits-save'] = (b) => { cur = { requireSlotProxy: !b.allowDirect, executors: { claude: { default: 'socks5://10.0.0.1:1001' } } }; return cur; };
  await h.vps.exits('exec-a'); await tick();
  assert.match(h.html(), /只认专属出口[\s\S]*Claude · default[\s\S]*现在：socks5:\/\/10\.0\.0\.9:1/);
  assert.match(h.html(), /data-va="save" disabled/);
  await h.xAct('import');
  assert.match(h.html(), /Clash 7898 · socks5:\/\/10\.0\.0\.1:1001 · Lane-1" selected|value="7898" selected/);
  // 加一个号：codex / default 选 Clash 7902
  h.inputs['#lp-vx-slot'].value = 'default';
  await h.xAct('add-row');
  h.X.rows.find((r) => r.ex === 'codex').pick = '7902';
  await h.xAct('test');
  assert.deepEqual(h.calls.find((c) => c[1]?.action === 'exits-test')[1].assign, { claude: { default: { pool: 7898 } }, codex: { default: { pool: 7902 } } });
  assert.match(h.html(), /lp-pill pos">通[\s\S]*203\.0\.113\.5 · US/);
  assert.doesNotMatch(h.html(), /data-va="save" disabled/, '测通了能存');
  // 改了分配：保存又灰掉
  h.X.rows.find((r) => r.ex === 'codex').pick = 'keep';
  h.xPaint();
  assert.match(h.html(), /data-va="save" disabled/, '改了分配要重测');
  h.X.rows.find((r) => r.ex === 'codex').pick = '7902';
  await h.xAct('test');
  await h.xAct('save');
  assert.deepEqual(h.calls.find((c) => c[1]?.action === 'exits-save')[1], { action: 'exits-save', name: 'exec-a', assign: { claude: { default: { pool: 7898 } }, codex: { default: { pool: 7902 } } }, allowDirect: false });
  assert.match(h.notices.at(-1)[0], /exec-a 的账号出口已保存/);
  // 直连：要确认，带确认语
  h.X.direct = true;
  await h.xAct('save');
  assert.match(h.asks.at(-1)[0], /允许机房直连/);
  const last = h.calls.filter((c) => c[1]?.action === 'exits-save').at(-1)[1];
  assert.equal(last.allowDirect, true);
  assert.equal(last.ack, '我知道这样会用机房 IP 登录账号');
  assert.match(h.html(), /允许机房直连<\/span>/);
});

test('挂进设置页和 Code 环境下拉：设置页「这台电脑」下面一节；没接 VPS 的那行点开登录框；脚本进回环首页、手机不给接口', () => {
  const pages = source('loop/loop-pages.js'), code = source('loop/loop-code.js');
  assert.match(pages, /<h2>这台电脑<\/h2>[\s\S]{0,400}window\.lpVps\?\.available\(\) \? '<section class="lps-sec"><div class="lps-l"><h2>执行机（VPS）<\/h2>/);
  assert.match(pages, /getElementById\('lps-vps'\)\?\.append\(window\.lpVps\.panel\); window\.lpVps\.kick\(\);/);
  assert.match(code, /if \(r\.hint\) \{ closeMenu\(\); if \(window\.lpVps\?\.available\(\)\) return window\.lpVps\.add\(\);/);
  assert.match(require('node:fs').readFileSync(require.resolve('../../local/loop-html.js'), 'utf8'), /'loop-github', 'loop-vps'/);
  const tiers = require('../phone-tiers.js');
  const flat = JSON.stringify(tiers);
  assert.match(flat, /"POST \/api\/vps-hosts":"pc"/);
  assert.doesNotMatch(source('loop/loop-vps.js'), /localStorage|sessionStorage/, '不往浏览器存储里写');
});

test('server.js 接线：本机控制面放行 /api/vps-hosts（12-21 走查发现漏了，真窗口一直 404）；先拒命令行令牌；只在回环版', () => {
  const fs = require('node:fs'), path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  assert.match(src, /'\/api\/github','\/api\/vps-hosts'/, '本机控制面的放行清单要有它');
  assert.match(src, /p === '\/api\/vps-hosts' && vpsHosts\) \{\s*\n\s*if \(auth\.cli\(req\)\) return json\(res, 403/);
  assert.match(src, /const vpsHosts = features\.vpsHosts && ED\.loop && localControl/);
  const { enabled, routeFeature } = require('../features.js');
  assert.equal(routeFeature('/api/vps-hosts'), 'vpsHosts');
  assert.equal(enabled('loop').vpsHosts, true);
  assert.equal(enabled('personal').vpsHosts, undefined); assert.equal(enabled('product').vpsHosts, undefined);
  // 安装包只带 local / remote：装机脚本要单独放进回环版（12-21 真实安装版验收：ENOENT app/tools/worker/install.sh）
  const build = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'build-product.js'), 'utf8');
  assert.match(build, /if \(loop\) \{[^\n]*copyFileSync\(path\.join\(ROOT, 'tools', 'worker', 'install\.sh'\), path\.join\(STAGE, 'app', 'tools', 'worker', 'install\.sh'\)\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', '..', 'local', 'vps-hosts.js'), 'utf8'), /installScript = path\.join\(__dirname, '\.\.', 'tools', 'worker', 'install\.sh'\)/);
});
