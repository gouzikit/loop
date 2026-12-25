'use strict';
// 界面打磨第 2 批 A2（借鉴书 DL4）：设置项改过默认值，名字旁亮小圆点；悬停 / 聚焦变「恢复默认」，点了只恢复这一项。
// 照第 1 批的教训按真实事件顺序重放：Tab 聚焦圆点 → 按回车（浏览器把它变成一次 click）→ 保存中重画 → 保存完。
// 设置页用一个小假页面：innerHTML 一换就把里面的按钮 / 开关重新解析出来，旧的标成「已不在页面上」，焦点跟着真实规则走。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, deferred, source } = require('./helpers/loop-window.js');
const tick = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const repo = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');
// 大文件里找一句：不匹配时只报正则，不把整份源码打出来
// 页面脚本跑在 vm 里，它造的对象原型不同，按 JSON 比
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const has = (text, re, msg) => assert.ok(re.test(text), msg || String(re));

// ---- 小假页面：只认测试用得到的选择器（#id、标签名、[属性="值"] 组合、逗号分开的几种）
function matches(n, sel) {
  return sel.split(',').some(one => {
    const s = one.trim().replace(/^#page-settings\s+/, '');
    const m = /^([a-z]*)(?:#([\w-]+))?((?:\[[^\]]+\])*)$/.exec(s);
    if (!m || (!m[1] && !m[2] && !m[3])) return false;
    if (m[1] && n.tagName !== m[1].toUpperCase()) return false;
    if (m[2] && n.id !== m[2]) return false;
    for (const a of m[3].matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (!(a[1] in n.attrs)) return false;
      if (a[2] !== undefined && n.attrs[a[1]] !== a[2]) return false;
    }
    return true;
  });
}
function settingsPage(h) {
  const el = h.add('page-settings');
  let html = '', nodes = [];
  const doc = h.ctx.document;
  const parse = text => [...text.matchAll(/<(button|input|select|summary)\b([^>]*)>/g)].map(m => {
    const attrs = {};
    for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-')) dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
    const node = { tagName: m[1].toUpperCase(), id: attrs.id || '', attrs, dataset, isConnected: true, disabled: 'disabled' in attrs,
      focus() { doc.activeElement = this; }, closest(sel) { return this.isConnected && matches(this, sel) ? this : null; } };
    return node;
  });
  Object.defineProperty(el, 'innerHTML', { get: () => html, set(v) { html = v; for (const n of nodes) n.isConnected = false; nodes = parse(v); } });
  el.querySelectorAll = sel => nodes.filter(n => matches(n, sel));
  el.querySelector = sel => nodes.find(n => matches(n, sel)) || null;
  el.dots = () => nodes.filter(n => n.attrs.class === 'lps-dot');
  el.dot = k => nodes.find(n => n.attrs.class === 'lps-dot' && n.dataset.k === k) || null;
  return el;
}

// 真实顺序：键盘 Tab 到圆点 → keydown Enter → 浏览器在按钮上派发 click（冒泡到 document）
function press(h, node) {
  node.focus();
  for (const fn of h.events.keydown || []) fn({ key: 'Enter', target: node, preventDefault() {} });
  for (const fn of h.events.click || []) fn({ target: node, preventDefault() {} });
}

const changed = () => ({ config: { enabled: true, projects: [], concurrency: 2, preventIdleSleep: false }, platform: 'win32', running: [], maxRun: 4 });
function setup({ node = changed(), status = { patrolEnabled: true, mcpApprove: true, cooling: [], autoOpt: { scope: false } }, store = {}, vps, nodeApi, phone } = {}) {
  const calls = [], saves = [];
  let st = node;
  const replies = {
    '/flow/status': status,
    '/flow/acct-pick': { codex: { on: false, current: 'work' }, claude: { on: true, current: 'default' }, agy: { on: true, current: 'default' } },
    '/flow/relay?live=1': { paired: true, connected: true, online: 1, phones: [], pushOn: false, directOn: true, directPort: 8765, directReady: true },
    '/flow/config': { textModel: 'auto' },
    '/flow/code/snap-stores': { stores: [] },
  };
  const h = fixture({
    AI: {}, ACTS: {}, fmtTime: String, fmtBytes: String, agoText: String,
    GW: { run: { textModel: 'off' } },
    api: async () => ({ version: '1' }),
    nodeApi: nodeApi || (async b => { if (!b) return st; saves.push(b); st = { ...st, config: { ...st.config, ...b.config } }; return st; }),
    vps: async (url, o) => {
      calls.push([url, o?.body]);
      if (vps) { const r = await vps(url, o); if (r !== undefined) return r; }
      if (url.startsWith('/flow/cloud')) return { loggedIn: false, base: 'https://cloud.example', custom: true };
      return replies[url] ?? {};
    },
    ...(phone && { LoopPhone: { can: () => true } }),
  });
  for (const [k, v] of Object.entries(store)) h.store.set(k, v);
  h.ctx.lpThemeMode = () => (h.ctx.localStorage.getItem('vpsc-auto-dark') === '0' ? (h.ctx.localStorage.getItem('vpsc-theme') === 'dark' ? 'dark' : 'light') : '');
  h.ctx.lpSetTheme = m => { h.ctx.localStorage.setItem('vpsc-theme', m === 'dark' ? 'dark' : 'minimal'); h.ctx.localStorage.setItem('vpsc-auto-dark', m ? '0' : '1'); };
  Object.assign(h.ctx.S.features, { acctPick: true, quotaProbe: true, accounts: true, phoneRelay: true });
  h.ctx.S.page = 'settings';
  h.ctx.Notification = undefined;
  h.part('app.js', 'function renderUpdate(', '// ---------------------------------------------------------------- 连接状态');
  h.load('notify');
  const p = h.load('pages', 'P, SET, RESET, settings, setPaint');
  const el = settingsPage(h);
  return { ...h, ...p, el, calls, saves, replies };
}
const posts = (h, url) => h.calls.filter(([u, b]) => u === url && b);

test('默认值表和服务端、本机存储的默认逐项一致', () => {
  const h = setup();
  const D = k => h.RESET[k].def;
  // 这台电脑：同时跑几单默认 0 = 自动；防休眠默认开，只在关掉时才写进配置
  const nodeCfg = require('../../local/node-config.js');
  assert.equal(nodeCfg.defaults().concurrency, D('conc'));
  assert.equal(nodeCfg.defaults().preventIdleSleep, undefined);
  has(repo('local/node-config.js'), /\.\.\.\(value\.preventIdleSleep === false && \{ preventIdleSleep: false \}\)/);
  assert.equal(D('awake'), true);
  // 工作流：回环版夜间巡检只认明确打开；代批新装默认关；挑号没关过就是开；起标题默认 auto
  const flow = repo('remote/flow.js');
  has(flow, /edition === 'loop' \? cfg\.patrolEnabled === true/); assert.equal(D('patrol'), false);
  has(flow, /let cfg = \{ localExec[^\n]*mcpApprove: false \};/); assert.equal(D('mcp-approve'), false);
  has(flow, /const scopeOn = \(\) => cfg\.autoOpt\?\.scope !== false;/); assert.equal(D('scope'), true);
  has(flow, /const pickOn = tool => cfg\.acctPick\?\.\[tool\] !== false;/);
  for (const t of ['codex', 'claude', 'agy']) assert.equal(D('pick-' + t), true);
  has(flow, /textModel: cfg\.textModel === 'off' \? 'off' : 'auto'/); assert.equal(D('textmodel'), 'auto');
  // 手机：提醒第一次默认开（没有文件就开），家里直连默认关
  has(repo('remote/phone-push.js'), /catch \(e\) \{ on = e\.code === 'ENOENT'; \}/); assert.equal(D('phone-push'), true);
  has(repo('local/phone-direct.js'), /let on = false,/); assert.equal(D('phone-direct'), false);
  // 本机存储：通知四项照 loop-notify.js 的 PREF；深浅色第一次打开跟随系统；发送方式空值按 Enter
  const pref = /const PREF = \{ done: \['lp\.notify\.done', '(\d)'\], wait: \['lp\.notify\.wait', '(\d)'\], sound: \['lp\.notify\.sound', '(\d)'\], pop: \['lp\.notify\.pop', '(\d)'\] \};/.exec(source('loop/loop-notify.js'));
  assert.ok(pref, '通知默认值的写法变了，改这里和 loop-pages.js 的 NOTIFY_DEF');
  assert.deepEqual([D('ntf-done'), D('ntf-wait'), D('ntf-sound'), D('ntf-pop')], pref.slice(1).map(x => x === '1'));
  has(source('loop/loop-shell.js'), /if \(get\('vpsc-auto-dark'\) === null\) setTheme\(''\);/); assert.equal(D('theme'), '');
  assert.equal(h.ctx.LPUX.sendMode(null), D('sendkey'));
  // 敏感项和没有固定默认的项不在表里
  assert.deepEqual(Object.keys(h.RESET).sort(), ['awake', 'conc', 'mcp-approve', 'ntf-done', 'ntf-pop', 'ntf-sound', 'ntf-wait', 'patrol', 'phone-direct', 'phone-push',
    'pick-agy', 'pick-claude', 'pick-codex', 'scope', 'sendkey', 'textmodel', 'theme']);
});

test('全是默认值时一个圆点都没有，也不多套一层；改过的项各亮一个，敏感项不亮；手机上不亮', async () => {
  const fresh = setup({ node: { config: { enabled: true, projects: [], concurrency: 0 }, platform: 'win32', running: [], maxRun: 4 }, status: { patrolEnabled: false, mcpApprove: false, cooling: [], autoOpt: { scope: true } } });
  fresh.replies['/flow/acct-pick'] = { codex: { on: true }, claude: { on: true }, agy: { on: true } };
  fresh.replies['/flow/relay?live=1'] = { ...fresh.replies['/flow/relay?live=1'], pushOn: true, directOn: false };
  fresh.ctx.GW.run.textModel = 'auto';
  await fresh.settings(); await tick();
  assert.match(fresh.el.innerHTML, /同时最多跑几单/);
  assert.equal(fresh.el.dots().length, 0);
  assert.doesNotMatch(fresh.el.innerHTML, /lps-dotw|lps-dot/);
  assert.match(fresh.el.innerHTML, /<div class="lps-field"><label class="lps-lab" for="lps-conc">同时最多跑几单<\/label>/, '没改过时结构和原来一样');

  const h = setup({ store: { 'lp.sendKey': 'ctrl', 'vpsc-auto-dark': '0', 'vpsc-theme': 'dark', 'lp.notify.sound': '1' } });
  await h.settings(); await tick();
  const keys = h.el.dots().map(d => d.dataset.k).sort();
  assert.deepEqual(keys, ['awake', 'conc', 'mcp-approve', 'ntf-sound', 'patrol', 'phone-direct', 'phone-push', 'pick-codex', 'scope', 'sendkey', 'textmodel', 'theme']);
  const html = h.el.innerHTML;
  // 圆点放在 label 外面，紧挨着标题；读屏能读出是哪一项、默认是什么
  assert.match(html, /<div class="lps-dotw"><label class="lps-lab" for="lps-conc">同时最多跑几单<\/label><button type="button" class="lps-dot" data-lps="reset" data-k="conc" title="恢复默认（自动）" aria-label="同时最多跑几单：改过默认值，点了恢复默认（自动）"><span>恢复默认<\/span><\/button><\/div>/);
  assert.match(html, /巡检项目<\/span><input type="checkbox" data-lps-change="patrol" checked><\/label><button type="button" class="lps-dot"/);
  assert.match(html, /<span class="lps-pn">Codex<\/span><button type="button" class="lps-dot" data-lps="reset" data-k="pick-codex"/);
  assert.match(html, /<div class="lps-dotw"><h2>外观<\/h2><button[^>]*data-k="theme"/);
  assert.doesNotMatch(html, /<label[^>]*>(?:(?!<\/label>).)*lps-dot/s, '圆点不能放进 label，不然会念进开关的名字');
  // 云端地址改过（custom）也不出圆点，还是原来那颗「恢复默认」按钮
  assert.match(html, /data-lps="cloud-base-reset"/);
  assert.equal(h.el.dots().filter(d => /cloud|proj/.test(d.dataset.k)).length, 0);

  const ph = setup({ phone: true, store: { 'lp.sendKey': 'ctrl' } });
  await ph.settings(); await tick();
  assert.match(ph.el.innerHTML, /同时最多跑几单/);
  assert.equal(ph.el.dots().length, 0, '手机上不出圆点');
});

test('键盘：Tab 到圆点按回车只恢复这一项，保存中焦点留在圆点上，连按不重复保存，存好后焦点落到这一项的控件', async () => {
  const gate = deferred(), saves = [];
  let st = changed();
  const h = setup({ nodeApi: async b => { if (!b) return st; saves.push(b); await gate.promise; st = { ...st, config: { ...st.config, ...b.config } }; return st; } });
  await h.settings(); await tick();
  const dot = h.el.dot('conc');
  press(h, dot);
  await tick();
  // 保存中：重画过，圆点还在、标着忙；焦点跟到新画出来的那颗圆点上
  const busy = h.el.dot('conc');
  assert.notEqual(busy, dot);
  assert.equal(busy.attrs['aria-busy'], 'true');
  assert.equal(h.ctx.document.activeElement, busy);
  assert.equal(busy.disabled, false, '不禁用，免得焦点掉到页面最外层');
  // 连按两下：不再发第二次
  press(h, busy); press(h, busy);
  await tick();
  assert.equal(saves.length, 1);
  same(saves[0].config, { concurrency: 0 }, '只改这一项，不带防休眠和项目列表');
  gate.resolve(); await tick();
  assert.equal(h.el.dot('conc'), null);
  assert.equal(h.ctx.document.activeElement, h.el.querySelector('#lps-conc'));
  assert.ok(h.el.dot('awake'), '别的改过的项不受影响');
  assert.ok(h.el.dot('patrol'));
  assert.deepEqual(h.notices.at(-1), ['已恢复默认：同时最多跑几单（自动）', 'ok']);
  assert.equal(saves.length, 1);
});

test('保存失败：圆点留着并提示，值不变；再点一次成功才消失', async () => {
  let fail = true;
  const h = setup({ vps: async (url, o) => { if (url === '/flow/config' && o?.body && fail) throw Error('连不上本机服务'); } });
  await h.settings(); await tick();
  press(h, h.el.dot('patrol'));
  await tick();
  assert.equal(h.P.patrol, true);
  const still = h.el.dot('patrol');
  assert.ok(still, '保存失败圆点留着');
  assert.equal(still.attrs['aria-busy'], undefined, '不卡在保存中');
  assert.deepEqual(h.notices.at(-1), ['「空闲时巡检项目」没恢复成默认：连不上本机服务。圆点先留着，稍后再点一次。', 'err']);
  assert.equal(h.ctx.document.activeElement, still, '失败时焦点还在圆点上，可以直接再按');
  fail = false;
  press(h, still);
  await tick();
  same(posts(h, '/flow/config').map(([, b]) => b), [{ patrol_enabled: false }, { patrol_enabled: false }]);
  assert.equal(h.P.patrol, false);
  assert.equal(h.el.dot('patrol'), null);
  assert.ok(h.el.dot('mcp-approve'), '代批那项没被一起改');
  assert.ok(!posts(h, '/flow/config').some(([, b]) => 'mcp_approve' in b));

  // 这台电脑的保存失败（接口报错）：同样留着圆点并提示
  const n = setup({ nodeApi: async b => { if (b) throw Error('写配置被拒绝'); return changed(); } });
  await n.settings(); await tick();
  press(n, n.el.dot('awake'));
  await tick();
  assert.ok(n.el.dot('awake'));
  assert.match(n.notices.at(-1)[0], /没恢复成默认：写配置被拒绝。圆点先留着/);
  assert.equal(n.notices.at(-1)[1], 'err');
});

test('挑号、起标题、手机两项各走原来的接口，只改点的那一项', async () => {
  const h = setup();
  let acct = 0;
  h.ctx.addEventListener('lp:acct', () => acct++);
  h.ctx.dispatchEvent = e => { if (e?.type === 'lp:acct') acct++; };
  h.replies['/flow/acct-pick'] = { codex: { on: false, current: 'work' }, claude: { on: false, current: 'x' }, agy: { on: true } };
  await h.settings(); await tick();
  assert.ok(h.el.dot('pick-claude'));
  h.replies['/flow/acct-pick'] = { codex: { on: true }, claude: { on: false, current: 'x' }, agy: { on: true } };
  press(h, h.el.dot('pick-codex')); await tick();
  same(posts(h, '/flow/acct-pick').map(([, b]) => b), [{ tool: 'codex', on: true }]);
  assert.equal(h.el.dot('pick-codex'), null);
  assert.ok(h.el.dot('pick-claude'), 'Claude 的挑号没动');
  assert.equal(acct, 1, '通知账号页重读');
  assert.equal(h.ctx.document.activeElement, h.el.querySelector('#lps-pick-codex'));

  press(h, h.el.dot('textmodel')); await tick();
  same(posts(h, '/flow/config').map(([, b]) => b), [{ textModel: 'auto' }]);
  assert.equal(h.ctx.GW.run.textModel, 'auto');
  assert.equal(h.el.dot('textmodel'), null);

  h.replies.push = { pushOn: true };
  const relay = deferred();
  const vps0 = h.ctx.vps;
  h.ctx.vps = (url, o) => (url === '/flow/relay' && o?.body?.action === 'push' ? (h.calls.push([url, o.body]), relay.promise) : vps0(url, o));
  press(h, h.el.dot('phone-push')); await tick();
  press(h, h.el.dot('phone-push')); await tick();
  assert.equal(posts(h, '/flow/relay').length, 1, '连点只发一次');
  relay.resolve({ pushOn: true }); await tick();
  assert.equal(h.el.dot('phone-push'), null);
  assert.ok(h.el.dot('phone-direct'), '家里直连没动');
  // 回执和要的不一样：不报成功，圆点留着
  h.ctx.vps = (url, o) => (url === '/flow/relay' && o?.body ? (h.calls.push([url, o.body]), Promise.resolve({ directOn: true })) : vps0(url, o));
  press(h, h.el.dot('phone-direct')); await tick();
  same(posts(h, '/flow/relay').at(-1)[1], { action: 'direct', on: false });
  assert.ok(h.el.dot('phone-direct'));
  assert.equal(h.notices.at(-1)[1], 'err');
});

test('本机存的几项：深浅色、发送方式、通知；存不进去时圆点留着', async () => {
  const h = setup({ store: { 'lp.sendKey': 'ctrl', 'vpsc-auto-dark': '0', 'vpsc-theme': 'dark', 'lp.notify.sound': '1', 'lp.notify.done': '0' } });
  await h.settings(); await tick();
  press(h, h.el.dot('theme')); await tick();
  assert.equal(h.ctx.lpThemeMode(), '');
  assert.equal(h.el.dot('theme'), null);
  assert.equal(h.ctx.document.activeElement, h.el.querySelector('[data-lps="theme"][data-t=""]'));
  assert.equal(h.ctx.document.activeElement.attrs['aria-pressed'], 'true');
  press(h, h.el.dot('ntf-sound')); await tick();
  assert.equal(h.store.get('lp.notify.sound'), '0');
  assert.equal(h.store.get('lp.notify.done'), '0', '只恢复点的那一项');
  assert.ok(h.el.dot('ntf-done'));
  // 存储坏了：写不进去，圆点留着并提示
  h.ctx.localStorage.setItem = () => { throw Error('存不了'); };
  press(h, h.el.dot('sendkey')); await tick();
  assert.equal(h.store.get('lp.sendKey'), 'ctrl');
  assert.ok(h.el.dot('sendkey'));
  assert.match(h.notices.at(-1)[0], /「发送方式」没恢复成默认。圆点先留着/);
});

test('样式只写在 A2 段落里：6px 强调色圆点，悬停 / 键盘聚焦才浮出「恢复默认」，不用红色、不加动画', () => {
  const css = source('loop/loop.css');
  const a = css.indexOf('/* -- 第 2 批 · A2 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · A2 结束 -- */');
  assert.ok(a > 0 && b > a);
  const mine = css.slice(a, b), rest = css.slice(0, a) + css.slice(b);
  assert.doesNotMatch(rest, /lps-dot/, 'A2 的样式不写到别的段落');
  assert.match(mine, /\.lps-dot::before \{[^}]*width: 6px; height: 6px;[^}]*background: var\(--lp-accent\)/);
  assert.match(mine, /\.lps-dot > span \{ display: none;/);
  assert.match(mine, /\.lps-dot:hover > span, \.lps-dot:focus-visible > span \{ display: block; \}/);
  assert.doesNotMatch(mine, /--bad|red|#f00|animation|transition|box-shadow/);
  const phone = source('loop/loop-phone.css');
  assert.match(phone, /\/\* -- 第 2 批 · A2 开始 -- \*\/\s*\/\* -- 第 2 批 · A2 结束 -- \*\//, '手机不出圆点，手机样式不用动');
});
