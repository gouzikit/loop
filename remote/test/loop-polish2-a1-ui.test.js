'use strict';
// 第 2 批 A1：分体批准按钮（docs/acceptance/loop-ui-polish-2.md）。
// 照真实页面的样子重放：把任务页画出来的 HTML 解析成会冒泡的小 DOM，
// 事件按「document 捕获 → 任务页捕获 → 任务页冒泡 → document 冒泡」走，主按钮的 click() 也走同一条路，
// 发请求、转圈、防连点用的是 app.js 里真正的点击分发和 runAct。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { fixture, source, deferred } = require('./helpers/loop-window.js');

const pause = () => new Promise((resolve) => setImmediate(resolve));
const patch = 'diff --git a/稿子 b/稿子\nnew file mode 100644\n';
const sha = createHash('sha256').update(patch).digest('hex');
const job = (id, extra = {}) => ({ id, status: 'awaiting', executor: 'codex', title: '整理照片', mode: 'write', log: [], risk: [], prompt: '排好日期', cwd: '/我的照片',
  patch, sha256: sha, fileList: [{ path: '稿子' }], files: 1, git: true, ...extra });

// ---------------------------------------------------------------- 小 DOM：只够这张单用，但会冒泡
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'wbr', 'source', 'path', 'rect', 'circle', 'line', 'polyline']);
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (k) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
function matches(el, sel) {
  if (/[\s>+~,]/.test(sel.replace(/\[[^\]]*\]/g, ''))) return false; // 组合选择器不认，当作不匹配
  const m = /^([a-z0-9]+)?((?:[#.][\w-]+|\[[^\]]+\])*)$/i.exec(sel);
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const part of m[2].match(/[#.][\w-]+|\[[^\]]+\]/g) || []) {
    if (part[0] === '#' && el.getAttribute('id') !== part.slice(1)) return false;
    if (part[0] === '.' && !el.classList.contains(part.slice(1))) return false;
    if (part[0] === '[') {
      const a = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
      if (!a || !el.hasAttribute(a[1]) || (a[2] !== undefined && el.getAttribute(a[1]) !== a[2])) return false;
    }
  }
  return true;
}
function makeDom(doc) {
  class El {
    constructor(tag, attrs) {
      this.tagName = tag.toUpperCase(); this.attrs = new Map(attrs); this.children = []; this.parentElement = null;
      const self = this;
      this.dataset = new Proxy({}, {
        get: (_, k) => self.getAttribute('data-' + kebab(String(k))) ?? undefined,
        set: (_, k, v) => { self.setAttribute('data-' + kebab(String(k)), v); return true; },
        deleteProperty: (_, k) => { self.removeAttribute('data-' + kebab(String(k))); return true; },
        has: (_, k) => self.hasAttribute('data-' + kebab(String(k))),
      });
      this.classList = {
        list: () => (self.getAttribute('class') || '').split(/\s+/).filter(Boolean),
        contains(c) { return this.list().includes(c); },
        add(...cs) { self.setAttribute('class', [...new Set([...this.list(), ...cs])].join(' ')); },
        remove(...cs) { self.setAttribute('class', this.list().filter((x) => !cs.includes(x)).join(' ')); },
        toggle(c, on) { on = on === undefined ? !this.contains(c) : on; if (on) this.add(c); else this.remove(c); return on; },
      };
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    hasAttribute(k) { return this.attrs.has(k); }
    get hidden() { return this.hasAttribute('hidden'); }
    set hidden(v) { if (v) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(v) { if (v) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
    get id() { return this.getAttribute('id') || ''; }
    get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
    set textContent(v) { this.children = [String(v)]; }
    matches(sel) { return matches(this, sel); }
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
    *walk() { for (const c of this.children) if (typeof c !== 'string') { yield c; yield* c.walk(); } }
    querySelectorAll(sel) { return [...this.walk()].filter((n) => n.matches(sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
    focus() { doc.activeElement = this; }
    click() { if (this.disabled) return; doc.dispatch('click', this); } // 跟浏览器一样：禁用的按钮 click() 没反应
  }
  function parse(html) {
    const root = new El('div', []);
    let cur = root;
    for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
      if (m[5] !== undefined) { cur.children.push(unesc(m[5])); continue; }
      const tag = m[2].toLowerCase();
      if (m[1]) { // 收尾标签：往上找到同名的那层
        for (let n = cur; n && n !== root; n = n.parentElement) if (n.tagName === tag.toUpperCase()) { cur = n.parentElement; break; }
        continue;
      }
      const attrs = [...m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] === undefined ? '' : unesc(a[2])]);
      const el = new El(tag, attrs); el.parentElement = cur; cur.children.push(el);
      if (!m[4] && !VOID.has(tag)) cur = el;
    }
    return root;
  }
  return { parse };
}

// ---------------------------------------------------------------- 任务页环境
function env({ vpsAction, ask } = {}) {
  const posts = [];
  const h = fixture({
    ACTS: {}, Element: class {}, fmtDay: String,
    ask: ask || (async () => true),
    vps: async (url, opt) => {
      if (url === '/flow/action') { posts.push(opt.body); return vpsAction ? vpsAction(opt.body) : { status: 'applied' }; }
      return { jobs: [job('j1')], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
    },
  });
  h.add('main'); h.add('page-flow'); h.ctx.document.hasFocus = () => true;
  const doc = h.ctx.document;
  // 记下监听挂在哪、是不是捕获阶段，按浏览器的顺序派发
  const docOn = [], secOn = [];
  doc.addEventListener = (type, fn, opt) => docOn.push({ type, fn, cap: opt === true || Boolean(opt?.capture) });
  const make = doc.createElement;
  doc.createElement = (tag) => { const el = make(tag); if (tag === 'section') el.addEventListener = (type, fn, opt) => secOn.push({ type, fn, cap: opt === true || Boolean(opt?.capture) }); return el; };
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  const page = h.load('task', 'T, FL, sec, colHtml, paint');
  for (const k of ['fl-retries', 'fc-auto', 'fl-jobs', 'fl-isolation', 'fl-isolation-enable', 'fl-nodes']) h.add(k);
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  // 批完以后的整表刷新不归这张单管，这里只数发了几次批准
  h.run('loadFlow = async () => {}; loadFlowJob = async () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  // app.js 里真正的「点了 data-act 的按钮 → runAct」，含正在发时不能再点
  h.part('app.js', 'const ACT_FROM =', 'const vps =');
  const app = source('app.js'), g = app.indexOf("const g = e.target.closest('[data-goto]')");
  const from = app.lastIndexOf("document.addEventListener('click'", g), to = app.indexOf('// ---------------------------------------------------------------- 启动', g);
  assert.ok(g > 0 && from > 0 && to > g, '找得到 app.js 的点击分发和 runAct');
  h.run(app.slice(from, to), 'app.js');
  page.T.restored = true;
  for (const id of ['lp-tabs', 'lp-wf', 'lp-col', 'lp-carry', 'lp-hint', 'lp-ws', 'lp-input']) h.add(id);

  const { parse } = makeDom(doc);
  let col = null;
  doc.dispatch = (type, target, init = {}) => {
    let stopped = false;
    const e = { type, target, defaultPrevented: false, isComposing: false, keyCode: 0, ...init,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; } };
    const run = (list, cap) => { for (const l of list.filter((x) => x.type === type && x.cap === cap)) { if (stopped) return; l.fn(e); } };
    run(docOn, true); if (!stopped) run(secOn, true);
    if (!stopped) run(secOn, false); if (!stopped) run(docOn, false);
    return e;
  };
  // 把任务页画出来的那一块变成小 DOM，挂到任务页下面
  const render = (d) => {
    page.FL.detail[d.id] = d;
    page.T.mode = 'task'; page.T.job = d.id;
    col = parse(page.colHtml(d.id, d, d));
    page.sec.querySelector = (sel) => col.querySelector(sel);
    page.sec.querySelectorAll = (sel) => col.querySelectorAll(sel);
    page.sec.contains = (n) => col.contains(n);
    return col;
  };
  const q = (sel) => col.querySelector(sel);
  const click = (el) => doc.dispatch('click', el);
  // 按键：先 keydown；没被拦下的回车由按钮自己再派一次 click（浏览器就是这么做的）
  const press = (key) => {
    const t = doc.activeElement, e = doc.dispatch('keydown', t, { key });
    if (!e.defaultPrevented && key === 'Enter' && t?.tagName === 'BUTTON') t.click();
    return e;
  };
  const menu = () => q('[role="menu"]');
  // 旧 Flow 页（flow.js）的详情：画出来挂成小 DOM；它的监听挂在 document 上，document.querySelectorAll 也指到这一块
  const mount = (html) => { col = parse(html); doc.querySelectorAll = (sel) => col.querySelectorAll(sel); return col; };
  return { ...h, ...page, doc, posts, render, q, click, press, menu, mount, parse };
}

test('A1 落点：能合并并提交的单合成分体按钮；只能批准的单、手机窄屏都保持原样', () => {
  const h = env();
  const html = h.colHtml('j1', job('j1'), job('j1'));
  // 只有一个主按钮，旁边不再单独摆「合并并提交」
  assert.equal((html.match(/class="btn primary sm lp-apv-main"/g) || []).length, 1);
  assert.doesNotMatch(html, /<button class="btn sm" data-act="fl-appc"/);
  assert.match(html, /data-act="fl-do" data-a="approve" data-id="j1"/, '默认主动作还是批准并合并，data-* 不变');
  assert.match(html, /aria-haspopup="menu" aria-expanded="false" aria-label="更多批准方式，现在默认：批准并合并"/);
  assert.match(html, /role="menu" aria-label="更多批准方式" hidden/);
  assert.match(html, /data-act="fl-do" data-a="reject"/, '拒绝还在，不进菜单');
  // 菜单项本身不带 data-act：请求只从主按钮出去
  const menuHtml = html.slice(html.indexOf('role="menu"'), html.indexOf('</span></span>', html.indexOf('role="menu"')));
  assert.doesNotMatch(menuHtml, /data-act=/);

  // 不是 git 目录：没有次选动作，就是原来那个按钮
  const plain = h.colHtml('j1', job('j1', { git: false }), job('j1', { git: false }));
  assert.match(plain, /<button class="btn primary sm" data-act="fl-do" data-a="approve" data-id="j1" data-sha256="[0-9a-f]{64}">批准并合并<\/button>/);
  assert.doesNotMatch(plain, /lp-apv/);

  // 手机窄屏：第 1 批的右滑批准原样，不出分体、不出一点就批的按钮
  h.ctx.lpPhone = { isNarrow: () => true, inPhone: () => false, can: () => true, phoneBlockText: () => '', isProjectAllowed: () => true,
    slideHtml: (o) => `<div data-lp-slide="1">右滑${o.label} →</div>` };
  const narrow = h.colHtml('j1', job('j1'), job('j1'));
  assert.doesNotMatch(narrow, /lp-apv|data-act="fl-appc"|data-act="fl-do"[^>]*data-a="approve"/);
  assert.match(narrow, /右滑合并并提交 →/);
  // 窄屏下也不读本机记住的默认来换按钮
  h.ctx.localStorage.setItem('lp.split.merge', 'appc');
  assert.equal(h.colHtml('j1', job('j1'), job('j1')), narrow);
});

test('A1 鼠标：左边一点即发；▾ 打开菜单，选「合并并提交」后记成本机默认并只发一次', async () => {
  const slow = deferred();
  const h = env({ vpsAction: () => slow.promise });
  h.render(job('j1'));
  const main = h.q('[data-apv-main]'), tg = h.q('[data-apv-tg]');

  // ▾ 开合，点外面收起
  h.click(tg);
  assert.equal(h.menu().hidden, false); assert.equal(tg.getAttribute('aria-expanded'), 'true');
  assert.equal(h.doc.activeElement, h.q('[data-apv-pick="approve"]'), '打开后焦点落在当前默认那项');
  h.click(h.q('.lp-risk-line') || h.q('.verify') || h.q('.lp-decide'));
  assert.equal(h.menu().hidden, true); assert.equal(tg.getAttribute('aria-expanded'), 'false');
  assert.equal(h.posts.length, 0);

  // 从菜单选「合并并提交」：记默认、主按钮就地换掉、发一次带 commit 的批准
  h.click(tg);
  const pick = h.q('[data-apv-pick="appc"]');
  h.click(pick);
  assert.equal(h.ctx.localStorage.getItem('lp.split.merge'), 'appc');
  assert.equal(h.menu().hidden, true);
  assert.equal(main.dataset.act, 'fl-appc'); assert.equal(main.dataset.a, undefined); assert.equal(main.textContent, '合并并提交');
  assert.equal(tg.getAttribute('aria-label'), '更多批准方式，现在默认：合并并提交');
  assert.equal(pick.getAttribute('aria-checked'), 'true'); assert.equal(h.q('[data-apv-pick="approve"]').getAttribute('aria-checked'), 'false');
  await pause();
  assert.equal(h.posts.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify({ ...h.posts[0], commit: Boolean(h.posts[0].commit) })), { id: 'j1', action: 'approve', sha256: sha, commit: true });
  assert.ok(main.classList.contains('pending') && main.disabled, '请求没回来时主按钮转圈、不能再点');

  // 请求还没回来：连点主按钮、再点菜单项、再开 ▾，都不多发
  h.click(main); main.click(); h.click(pick); h.click(tg);
  await pause();
  assert.equal(h.posts.length, 1, '连点不重复发请求');
  assert.equal(h.menu().hidden, true, '正在发时 ▾ 不打开');

  slow.resolve({ status: 'applied', commit: 'abcdef1234' }); await pause(); await pause();
  assert.equal(main.classList.contains('pending'), false);

  // 重画后主按钮就是记住的默认；这一单用不了「合并并提交」时退回批准并合并
  const again = h.colHtml('j1', job('j1'), job('j1'));
  assert.match(again, /class="btn primary sm lp-apv-main" data-act="fl-appc" data-id="j1"/);
  assert.match(again, /aria-label="更多批准方式，现在默认：合并并提交"/);
  const noGit = h.colHtml('j1', job('j1', { git: false }), job('j1', { git: false }));
  assert.match(noGit, /<button class="btn primary sm" data-act="fl-do" data-a="approve"/);
  // 存的是乱值也退回第一个
  h.ctx.localStorage.setItem('lp.split.merge', 'delete');
  assert.match(h.colHtml('j1', job('j1'), job('j1')), /lp-apv-main" data-act="fl-do" data-a="approve"/);
});

test('A1 左边主按钮快速连点只发一次批准，走的还是原来的 fl-do / approve', async () => {
  const slow = deferred();
  const h = env({ vpsAction: () => slow.promise });
  h.render(job('j1'));
  const main = h.q('[data-apv-main]');
  h.click(h.q('[data-apv-tg]')); assert.equal(h.menu().hidden, false);
  h.click(main); h.click(main); main.click();
  assert.equal(h.menu().hidden, true, '菜单开着点左边：照常发，菜单收起');
  await pause();
  assert.deepEqual(JSON.parse(JSON.stringify(h.posts)), [{ id: 'j1', action: 'approve', sha256: sha }]);
  slow.resolve({ status: 'applied' }); await pause(); await pause();
  assert.equal(main.disabled, false);
  assert.equal(h.ctx.localStorage.getItem('lp.split.merge'), null, '直接点左边不改默认');
});

test('A1 键盘：▾ 上下键打开、上下 / Home / End 换项、回车确认、Esc 收起回到 ▾ 且不收改动区', async () => {
  const slow = deferred();
  const h = env({ vpsAction: () => slow.promise });
  h.render(job('j1'));
  h.T.ws = true;
  const tg = h.q('[data-apv-tg]'), [itA, itB] = h.q('[role="menu"]').querySelectorAll('[data-apv-pick]');

  tg.focus();
  let e = h.press('ArrowDown');
  assert.ok(e.defaultPrevented);
  assert.equal(h.menu().hidden, false); assert.equal(h.doc.activeElement, itA);
  h.press('ArrowDown'); assert.equal(h.doc.activeElement, itB);
  h.press('ArrowDown'); assert.equal(h.doc.activeElement, itA, '到底了绕回第一项');
  h.press('ArrowUp'); assert.equal(h.doc.activeElement, itB);
  h.press('Home'); assert.equal(h.doc.activeElement, itA);
  h.press('End'); assert.equal(h.doc.activeElement, itB);

  // Esc：只收菜单，焦点回 ▾，改动区不跟着收
  e = h.press('Escape');
  assert.ok(e.defaultPrevented);
  assert.equal(h.menu().hidden, true); assert.equal(h.doc.activeElement, tg); assert.equal(h.T.ws, true);
  assert.equal(h.posts.length, 0);

  // 上键从最后一项开始；回车（▾ 自己的 click）也能打开
  h.press('ArrowUp'); assert.equal(h.doc.activeElement, itB);
  h.press('Escape');
  h.press('Enter'); assert.equal(h.menu().hidden, false); assert.equal(h.doc.activeElement, itA);
  h.press('ArrowDown');
  // 回车确认：按钮自己派 click，发一次；再按回车不多发
  e = h.press('Enter');
  assert.equal(e.defaultPrevented, false, '回车交给按钮自己的 click');
  await pause();
  assert.equal(h.posts.length, 1); assert.equal(h.posts[0].action, 'approve'); assert.ok(h.posts[0].commit);
  assert.equal(h.doc.activeElement, h.q('[data-apv-main]'), '选完焦点落回主按钮');
  h.press('Enter'); h.press('Enter');
  await pause();
  assert.equal(h.posts.length, 1, '连按回车不重复发');
  slow.resolve({ status: 'applied', commit: 'abcdef1234' }); await pause(); await pause();

  // 菜单关着时 Esc 照旧收起改动区（没把原来的 Esc 吃掉）
  h.render(job('j1'));
  h.T.ws = true;
  h.q('[data-apv-tg]').focus();
  h.press('Escape');
  assert.equal(h.T.ws, false);

  // Tab 出去就收起菜单
  h.render(job('j1'));
  h.click(h.q('[data-apv-tg]'));
  h.press('Tab');
  assert.equal(h.menu().hidden, true);
});

test('A1 「合并并提交」的确认框点了取消：不发请求，主按钮能再点', async () => {
  let answer = false;
  const h = env({ ask: async () => answer });
  h.render(job('j1'));
  h.click(h.q('[data-apv-tg]'));
  h.click(h.q('[data-apv-pick="appc"]'));
  await pause(); await pause();
  assert.equal(h.posts.length, 0);
  const main = h.q('[data-apv-main]');
  assert.equal(main.disabled, false); assert.equal(main.classList.contains('pending'), false);
  assert.equal(h.ctx.localStorage.getItem('lp.split.merge'), 'appc', '选过就记成默认，跟这次点没点确认无关');
  answer = true;
  h.click(main);
  await pause(); await pause();
  assert.equal(h.posts.length, 1); assert.ok(h.posts[0].commit);
});

test('A1 批准条贴近对话区顶部、上面放不下时菜单改往下弹；上面放得下照旧往上弹', () => {
  const h = env();
  h.render(job('j1'));
  const box = h.q('.lp-apv'), tg = h.q('[data-apv-tg]');
  // 假 DOM 没有排版：给批准条和整页补上尺寸，菜单高 125
  Object.defineProperty(h.menu(), 'offsetHeight', { configurable: true, get: () => 125 });
  const pad = box.closest('#lp-pad') || h.doc.documentElement;
  pad.getBoundingClientRect = () => ({ top: 10, bottom: 590 });
  box.getBoundingClientRect = () => ({ top: 60, bottom: 92 });
  h.click(tg);
  assert.ok(box.classList.contains('down'), '上面只有 50px，下面宽：往下弹');
  h.click(tg);
  assert.equal(box.classList.contains('down'), false, '收起时去掉方向');
  box.getBoundingClientRect = () => ({ top: 420, bottom: 452 });
  h.click(tg);
  assert.equal(box.classList.contains('down'), false, '上面放得下：照旧往上弹');
});

test('A1 样式只写在 loop.css 的 A1 段里，减弱动效时不转箭头', () => {
  const css = source('loop/loop.css');
  const a = css.indexOf('/* -- 第 2 批 · A1 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · A1 结束 -- */');
  assert.ok(a > 0 && b > a);
  const mine = css.slice(a, b), rest = css.slice(0, a) + css.slice(b);
  assert.match(mine, /\.lp-apv-menu\s*\{/);
  assert.doesNotMatch(rest, /lp-apv/, 'A1 的样式不写到别处');
  assert.match(mine, /prefers-reduced-motion: reduce[^}]*lp-apv-tg svg \{ transition: none; \}/);
  for (const m of mine.matchAll(/transition: transform \.(\d+)s/g)) assert.ok(Number('0.' + m[1]) <= 0.2, '动效不超过 200ms');
  assert.doesNotMatch(mine, /box-shadow|backdrop-filter|keyframes|#[0-9a-f]{3,8}\b/i, '只用现有配色变量，不加投影、毛玻璃、弹跳');
});

test('旧 Flow 页详情：宽屏同样合成分体按钮、和回环共用本机默认；▾ 开合、Esc 回到 ▾、点别处收起；选「合并并提交」记默认并只发一次', async () => {
  const h = env();
  h.FL.detail.j1 = job('j1');
  const html = h.ctx.flDetailHtml('j1');
  assert.equal((html.match(/class="btn primary sm fl-apv-main"/g) || []).length, 1);
  assert.doesNotMatch(html, /<button class="btn sm" data-act="fl-appc"/, '不再单独摆「合并并提交」');
  assert.match(html, /fl-apv-main" data-act="fl-do" data-a="approve" data-id="j1" data-sha256="[0-9a-f]{64}" data-apv-main="approve">批准并合并</);
  assert.match(html, /aria-haspopup="menu" aria-expanded="false" aria-label="更多批准方式，现在默认：批准并合并"/);
  assert.match(html, /data-act="fl-do" data-a="reject"/, '拒绝还在，不进菜单');
  const menuHtml = html.slice(html.indexOf('role="menu"'), html.indexOf('</span></span>', html.indexOf('role="menu"')));
  assert.doesNotMatch(menuHtml, /data-act=/, '请求只从主按钮出去');
  // 不是 git 目录：就是原来那个按钮
  h.FL.detail.j1 = job('j1', { git: false });
  assert.match(h.ctx.flDetailHtml('j1'), /<button class="btn primary sm" data-act="fl-do" data-a="approve" data-id="j1" data-sha256="[0-9a-f]{64}">批准并合并<\/button>/);
  // 回环里选过的默认，这里也认
  h.FL.detail.j1 = job('j1');
  h.ctx.localStorage.setItem('lp.split.merge', 'appc');
  assert.match(h.ctx.flDetailHtml('j1'), /fl-apv-main" data-act="fl-appc" data-id="j1"/);
  h.ctx.localStorage.removeItem('lp.split.merge');

  const root = h.mount(h.ctx.flDetailHtml('j1'));
  const q = (s) => root.querySelector(s), menu = () => q('[role="menu"]'), main = q('[data-apv-main]'), tg = q('[data-apv-tg]');
  h.click(tg);
  assert.equal(menu().hidden, false); assert.equal(tg.getAttribute('aria-expanded'), 'true');
  assert.equal(h.doc.activeElement, q('[data-apv-pick="approve"]'), '打开后焦点落在当前默认那项');
  h.press('ArrowDown');
  assert.equal(h.doc.activeElement, q('[data-apv-pick="appc"]'));
  h.press('Escape');
  assert.equal(menu().hidden, true); assert.equal(h.doc.activeElement, tg, 'Esc 收起回到 ▾');
  h.press('ArrowUp');
  assert.equal(menu().hidden, false); assert.equal(h.doc.activeElement, q('[data-apv-pick="appc"]'), '▾ 上按上键打开、落在最后一项');
  h.click(h.parse('<p>别处</p>').querySelector('p'));
  assert.equal(menu().hidden, true, '点别处收起');
  assert.equal(h.posts.length, 0);

  h.click(tg);
  h.click(q('[data-apv-pick="appc"]'));
  assert.equal(h.ctx.localStorage.getItem('lp.split.merge'), 'appc');
  assert.equal(main.dataset.act, 'fl-appc'); assert.equal(main.dataset.a, undefined); assert.equal(main.textContent, '合并并提交');
  assert.equal(tg.getAttribute('aria-label'), '更多批准方式，现在默认：合并并提交');
  await pause(); await pause();
  assert.equal(h.posts.length, 1);
  assert.deepEqual({ ...h.posts[0], commit: Boolean(h.posts[0].commit) }, { id: 'j1', action: 'approve', sha256: sha, commit: true });
});

test('旧 Flow 页分体按钮的样式写在 style.css（旧页只加载它），菜单沿用 .menu、靠右；勾只在当前项', () => {
  const css = source('style.css');
  assert.match(css, /\.fl-apv \{ position: relative; display: inline-flex;/);
  assert.match(css, /\.fl-apv > \.fl-apv-menu \{ left: auto; right: 0;/);
  assert.match(css, /\.fl-apv-menu button\[aria-checked="false"\] \.fl-apv-ck \{ visibility: hidden; \}/);
  assert.match(source('flow.js'), /class="menu fl-apv-menu" role="menu"/);
});
