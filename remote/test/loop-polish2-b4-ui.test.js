'use strict';
// 第 2 批 B4（ML7）：手机输入框「+」展开几个大入口（docs/acceptance/loop-ui-polish-2.md）。
// 照真实页面重放：把任务页 / Code 页画出来的输入框 HTML 解析成会冒泡的小 DOM，
// 真的页面脚本、loop-composer.js（@ / 两个键）、loop-phone.js 一起跑；
// 事件按「document 捕获 → 一路往下的捕获 → 元素自己往上冒泡 → document 冒泡」走，手指点一下 = pointerdown + click。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');

const pause = () => new Promise((resolve) => setImmediate(resolve));
const TPL = { id: 't1', name: '周报', job: { executor: 'codex', mode: 'read', prompt: '写周报' } };

// ---------------------------------------------------------------- 小 DOM：会冒泡、认逗号和后代选择器
const VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'wbr', 'source', 'path', 'rect', 'circle', 'line', 'polyline', 'polygon', 'ellipse']);
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const kebab = (k) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
function splitTop(str, sep) {
  const out = []; let depth = 0, cur = '', quote = '';
  for (const ch of str) {
    if (quote) { if (ch === quote) quote = ''; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function matchCompound(el, sel) {
  const nots = [];
  sel = sel.replace(/:not\(([^)]*)\)/g, (_, inner) => { nots.push(inner); return ''; });
  if (nots.some((n) => matchCompound(el, n))) return false;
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
function matchComplex(el, sel) {
  const parts = splitTop(sel, ' ').filter((p) => p !== '>');
  if (!matchCompound(el, parts.at(-1))) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchCompound(cur, parts[i])) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}
const matches = (el, sel) => splitTop(sel, ',').some((s) => matchComplex(el, s));

function makeDom(doc) {
  class El {
    constructor(tag, attrs = []) {
      this.tagName = String(tag).toUpperCase(); this.attrs = new Map(attrs); this.children = []; this.parentElement = null;
      this.listeners = {}; this.clicks = 0; this.value = ''; this.selectionStart = 0; this.selectionEnd = 0; this.fired = [];
      this.scrollTop = 0; this.scrollHeight = 160; this.offsetWidth = 220; this.offsetHeight = 160;
      const style = {};
      Object.defineProperties(style, {
        setProperty: { value: (k, v) => { style[k] = String(v); } },
        removeProperty: { value: (k) => { delete style[k]; } },
        getPropertyValue: { value: (k) => style[k] || '' },
      });
      this.style = style;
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
        toggle(c, on) { on = on === undefined ? !this.contains(c) : Boolean(on); if (on) this.add(c); else this.remove(c); return on; },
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
    set id(v) { this.setAttribute('id', v); }
    get className() { return this.getAttribute('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get type() { return this.getAttribute('type') || ''; }
    set type(v) { this.setAttribute('type', v); }
    get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
    set textContent(v) { this.children = [String(v)]; }
    get innerHTML() { return this.html || ''; }
    set innerHTML(v) {
      this.html = String(v);
      this.children = parse(this.html).children;
      for (const c of this.children) if (typeof c !== 'string') c.parentElement = this;
    }
    get isConnected() { for (let n = this; n; n = n.parentElement) if (n.root) return true; return false; }
    matches(sel) { return matches(this, sel); }
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
    *walk() { for (const c of this.children) if (typeof c !== 'string') { yield c; yield* c.walk(); } }
    querySelectorAll(sel) { return [...this.walk()].filter((n) => n.matches(sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
    append(...ns) {
      for (const n of ns) {
        if (typeof n === 'string') { this.children.push(n); continue; }
        n.remove(); n.parentElement = this; this.children.push(n);
      }
    }
    remove() { const p = this.parentElement; if (p) { p.children = p.children.filter((c) => c !== this); this.parentElement = null; } }
    addEventListener(type, fn, opt) { (this.listeners[type] ||= []).push({ fn, cap: opt === true || Boolean(opt?.capture) }); }
    removeEventListener(type, fn) { const L = this.listeners[type] || []; const i = L.findIndex((l) => l.fn === fn); if (i >= 0) L.splice(i, 1); }
    focus() { doc.activeElement = this; }
    blur() {}
    click() { if (this.disabled) return; this.clicks++; doc.dispatch('click', this); }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    dispatchEvent(e) { this.fired.push(e?.type); return true; }
    getBoundingClientRect() { return { top: 600, bottom: 644, left: 12, right: 56, width: 44, height: 44 }; }
    scrollIntoView() {}
  }
  function parse(html) {
    const root = new El('div');
    let cur = root;
    for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
      if (m[5] !== undefined) { if (m[5].trim()) cur.children.push(unesc(m[5])); continue; }
      const tag = m[2].toLowerCase();
      if (m[1]) {
        for (let n = cur; n && n !== root; n = n.parentElement) if (n.tagName === tag.toUpperCase()) { cur = n.parentElement; break; }
        continue;
      }
      const attrs = [...m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] === undefined ? '' : unesc(a[2])]);
      const el = new El(tag, attrs); el.parentElement = cur; cur.children.push(el);
      if (!m[4] && !VOID.has(tag)) cur = el;
    }
    return root;
  }
  return { El, parse };
}

// ---------------------------------------------------------------- 公共：小 DOM 接进页面、按浏览器的顺序派事件
function base({ narrow, phone, extra }) {
  const mq = { matches: narrow, addEventListener() {} };
  const pushes = [];
  const h = fixture({
    ACTS: {}, Element: class {}, fmtDay: String, matchMedia: () => mq, innerWidth: narrow ? 390 : 1280, innerHeight: 800,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    history: { pushState: (...a) => pushes.push(a), back() {} },
    ...extra,
  });
  const doc = h.ctx.document;
  const { El, parse } = makeDom(doc);
  const docOn = [];
  doc.addEventListener = (type, fn, opt) => docOn.push({ type, fn, cap: opt === true || Boolean(opt?.capture) });
  doc.removeEventListener = (type, fn) => { const i = docOn.findIndex((l) => l.type === type && l.fn === fn); if (i >= 0) docOn.splice(i, 1); };
  const html = new El('html', [['data-app', 'flow'], ['data-loop', '']]);
  if (phone) html.setAttribute('data-phone', '1');
  html.root = true;
  doc.documentElement = html;
  const body = new El('body'); body.root = true; doc.body = body;
  const main = new El('main'); body.append(main);
  const made = [];
  doc.createElement = (tag) => { const el = new El(tag); made.push(el); return el; };
  const fromMap = (id) => h.elements.get(id) || null;
  doc.getElementById = (id) => body.querySelector('#' + id) || fromMap(id);
  doc.querySelector = (sel) => body.querySelector(sel) || (sel.startsWith('#') ? fromMap(sel.slice(1)) : null);
  doc.querySelectorAll = (sel) => body.querySelectorAll(sel);
  doc.dispatch = (type, target, init = {}) => {
    let stopped = false;
    const e = { type, target, defaultPrevented: false, isComposing: false, keyCode: 0, ...init,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } };
    const path = []; for (let n = target; n; n = n.parentElement) path.push(n);
    const run = (list) => { for (const l of list.slice()) l.fn(e); }; // 同一个节点上的都跑完，stopPropagation 只拦后面的节点
    run(docOn.filter((l) => l.type === type && l.cap)); if (stopped) return e;
    for (const n of path.slice().reverse()) { run((n.listeners[type] || []).filter((l) => l.cap)); if (stopped) return e; }
    for (const n of path) { run((n.listeners[type] || []).filter((l) => !l.cap)); if (stopped) return e; }
    run(docOn.filter((l) => l.type === type && !l.cap));
    return e;
  };
  const tap = (el) => { doc.dispatch('pointerdown', el); return doc.dispatch('click', el); };
  // 按键：先 keydown；没被拦下的回车 / 空格由按钮自己再派一次 click（浏览器就是这么做的）
  const press = (key) => {
    const t = doc.activeElement, e = doc.dispatch('keydown', t, { key });
    if (!e.defaultPrevented && (key === 'Enter' || key === ' ') && t?.tagName === 'BUTTON') t.click();
    return e;
  };
  const fan = () => body.querySelector('.lp-fan');
  const tiles = () => (fan() ? fan().querySelectorAll('.lp-fan-i') : []);
  const tile = (label) => tiles().find((b) => b.querySelector('.lp-fan-t').textContent === label);
  const popstate = () => (h.events.popstate || []).forEach((fn) => fn({ state: null }));
  return { h, mq, doc, El, parse, body, main, made, pushes, tap, press, fan, tiles, tile, popstate };
}

// 任务页：真的 loop-task.js + loop-composer.js + loop-phone.js；底部抽屉换成记账的替身（只看它被谁、用什么打开）
function taskEnv({ narrow = true, phone = false, mode = 'new' } = {}) {
  const b = base({ narrow, phone, extra: {
    vps: async (url) => (url === '/flow/templates' ? { list: [TPL] } : { jobs: [], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false }),
  } });
  const { h } = b;
  h.ctx.document.hasFocus = () => true;
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  const page = h.load('task', 'T, PK, sec, composer');
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  h.load('composer');
  const phoneApi = h.load('phone', 'ST, FAN, syncNarrow');
  const sheets = [];
  h.ctx.lpPhone.sheet = (o) => {
    const bodyEl = new b.El('div'); bodyEl.innerHTML = o.body;
    const s = { opts: o, bodyEl, closed: false, title: o.title, setTitle(t) { s.title = t; }, setBody(x) { bodyEl.innerHTML = x; }, close() { s.closed = true; } };
    sheets.push(s); return s;
  };
  page.T.mode = mode;
  page.sec.innerHTML = `<div class="lp-wf"><div class="lp-conv">${page.composer(mode)}</div></div>`;
  const q = (sel) => page.sec.querySelector(sel);
  return { ...b, ...page, phoneApi, sheets, q, plus: q('.lp-plus'), input: q('#lp-input'), file: q('#lp-file') };
}

// Code 页：真的 loop-code.js + loop-composer.js + loop-phone.js；输入框用 loop-code.js 里那段原样的 HTML
function codeEnv({ narrow = true, phone = false, denied = [] } = {}) {
  const no = new Set(denied);
  const b = base({ narrow, phone, extra: {
    LPT: { mode: 'code', version: 1, page() {}, showPage() {} },
    LoopPhone: phone ? { can: (m, p, a) => !no.has(`${m} ${p}${a ? '#' + a : ''}`) } : undefined,
    vps: async (url) => (url.startsWith('/flow/tools') ? { matrix: [{ key: 'pdf', name: 'PDF 工具', kind: 'skill', cells: { codex: { status: 'have' } } }] } : {}),
  } });
  const { h } = b;
  h.ctx.S.features.codeMode = true;
  h.run('const FL = { nodes: [] }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const page = h.load('code', 'CM, plusMenu');
  h.load('composer');
  const phoneApi = h.load('phone', 'ST, FAN, syncNarrow');
  page.CM.exec = 'codex';
  const src = source('loop/loop-code.js');
  const from = src.indexOf('<div class="lp-composer cm-composer">'), to = src.indexOf('<div class="lp-under">', from);
  assert.ok(from > 0 && to > from, '找得到 Code 页输入框那段 HTML');
  const cm = new b.El('div', [['id', 'cm'], ['class', 'cm']]);
  cm.innerHTML = `<div class="cm-main">${src.slice(from, to).replace(/\$\{[^}]*\}/g, '')}</div>`;
  b.body.append(cm);
  const q = (sel) => cm.querySelector(sel);
  return { ...b, ...page, phoneApi, q, plus: q('[data-cm="attach"]'), input: q('#cm-input') };
}

// ================================================================ 任务页
test('B4 任务页窄屏：点「+」在输入框上方弹 4 个大按钮，不再开底部抽屉；读屏能读出是个菜单', () => {
  const t = taskEnv();
  assert.equal(t.plus.getAttribute('aria-expanded'), 'false');
  t.tap(t.plus);
  const f = t.fan();
  assert.ok(f, '弹出来了');
  assert.equal(f.parentElement, t.plus.closest('.lp-box'), '挂在输入框盒子里，跟着输入框走');
  assert.equal(f.getAttribute('role'), 'menu');
  assert.equal(f.getAttribute('aria-label'), '添加');
  assert.deepEqual(t.tiles().map((b) => b.querySelector('.lp-fan-t').textContent), ['附文件', '引用', '命令', '模板']);
  assert.ok(t.tiles().every((b) => b.getAttribute('role') === 'menuitem' && b.getAttribute('type') === 'button'));
  assert.equal(f.dataset.n, '4');
  assert.equal(f.hasAttribute('data-enter'), false, '出场起点挂上后就摘掉，走过渡到位');
  assert.equal(t.plus.getAttribute('aria-expanded'), 'true');
  assert.equal(t.plus.getAttribute('aria-controls'), 'lp-fan');
  assert.equal(t.doc.activeElement, t.tiles()[0], '焦点落到第一个，读屏从这里读');
  assert.equal(t.sheets.length, 0, '不开原来的底部抽屉');
  assert.equal(t.PK.open, '', '原来的 pk 菜单没开');
});

test('B4 任务页：每一项都走原来的入口——附文件点的是原来的文件框，@ / 走输入栏原来的两个键，模板打开原来那份菜单并展开模板', async () => {
  const t = taskEnv();
  // 附文件：和菜单里「附上文本文件」一样，点的是输入框旁边那个隐藏的文件框
  t.tap(t.plus); t.tap(t.tile('附文件'));
  assert.equal(t.fan(), null, '先收起');
  assert.equal(t.file.clicks, 1);
  assert.equal(t.plus.getAttribute('aria-expanded'), 'false');

  // 引用：等于点输入栏上的 @ 键（loop-composer.js 在光标处插入 @ 并把焦点放回输入框）
  const at = t.q('.lp-bar [data-cm-ins="@"]'), slash = t.q('.lp-bar [data-cm-ins="/"]');
  t.input.value = '整理'; t.input.setSelectionRange(2, 2);
  t.tap(t.plus); t.tap(t.tile('引用'));
  assert.equal(at.clicks, 1);
  assert.equal(t.input.value, '整理 @');
  assert.equal(t.doc.activeElement, t.input);
  assert.equal(t.fan(), null);

  // 命令：等于点 / 键
  t.input.value = ''; t.input.setSelectionRange(0, 0);
  t.tap(t.plus); t.tap(t.tile('命令'));
  assert.equal(slash.clicks, 1);
  assert.equal(t.input.value, '/');

  // 模板：打开原来的「+」菜单（底部抽屉），模板那一组已展开，读回来就列出模板；「更多派单选项」也还在里面
  t.tap(t.plus); t.tap(t.tile('模板'));
  assert.equal(t.fan(), null, '抽屉出来前大按钮已收起，不叠两层');
  assert.equal(t.sheets.length, 1);
  assert.equal(t.sheets[0].title, '更多');
  assert.equal(t.PK.open, 'plus');
  assert.equal(t.PK.tpl, true);
  await pause();
  assert.match(t.sheets[0].bodyEl.innerHTML, /周报/);
  assert.match(t.sheets[0].bodyEl.innerHTML, /更多派单选项/);
  assert.match(t.sheets[0].bodyEl.innerHTML, /附上文本文件/);
});

test('B4 任务页收起：再点「+」、点空白、Esc 都收起，焦点该回「+」的回「+」', () => {
  const t = taskEnv();
  // 再点「+」：按下时不先被「点外面」关掉，松手的 click 才收起
  t.tap(t.plus);
  t.doc.dispatch('pointerdown', t.plus);
  assert.ok(t.fan(), '按在「+」上不算点外面');
  t.doc.dispatch('click', t.plus);
  assert.equal(t.fan(), null);
  assert.equal(t.doc.activeElement, t.plus);
  assert.equal(t.plus.getAttribute('aria-expanded'), 'false');
  assert.equal(t.sheets.length, 0, '收起不会顺手打开原来的菜单');

  // 点空白（比如点回输入框）
  t.tap(t.plus);
  t.tap(t.input);
  assert.equal(t.fan(), null);
  assert.equal(t.file.clicks, 0, '只是收起，什么也不做');

  // Esc：拦下来，不往下传给别的 Esc（收改动区、停这一轮）
  t.tap(t.plus);
  const e = t.press('Escape');
  assert.equal(e.defaultPrevented, true);
  assert.equal(t.fan(), null);
  assert.equal(t.doc.activeElement, t.plus);
  assert.equal(t.PK.open, '');
});

test('B4 任务页键盘：回车打开、方向键 / Home / End 在大按钮间走、回车选中、Tab 收起回到「+」', () => {
  const t = taskEnv();
  t.plus.focus();
  t.press('Enter');
  assert.ok(t.fan());
  const L = t.tiles();
  assert.equal(t.doc.activeElement, L[0]);
  t.press('ArrowDown'); assert.equal(t.doc.activeElement, L[1]);
  t.press('ArrowRight'); assert.equal(t.doc.activeElement, L[2]);
  t.press('End'); assert.equal(t.doc.activeElement, L[3]);
  t.press('ArrowDown'); assert.equal(t.doc.activeElement, L[0], '到头绕回');
  t.press('ArrowUp'); assert.equal(t.doc.activeElement, L[3]);
  t.press('Home'); assert.equal(t.doc.activeElement, L[0]);
  t.press('Tab');
  assert.equal(t.fan(), null);
  assert.equal(t.doc.activeElement, t.plus, 'Tab 从「+」接着往下走');

  // 键盘选「引用」：和手点一样走 @ 键
  t.press('Enter');
  t.press('ArrowDown');
  t.press('Enter');
  assert.equal(t.fan(), null);
  assert.equal(t.input.value, '@');
});

test('B4 返回键（手机壳里）：先收起大按钮，不顺带退出新任务页；收起后再垫一层', () => {
  const t = taskEnv({ phone: true });
  t.tap(t.plus);
  assert.ok(t.fan());
  assert.equal(t.pushes.length, 1, '弹出时在历史里垫了一层');
  t.popstate();
  assert.equal(t.fan(), null);
  assert.equal(t.doc.activeElement, t.plus);
  assert.equal(t.h.ctx.LPT.mode, 'new', '没被当成「回首屏」');
  assert.equal(t.pushes.length, 2, '还停在新任务页（不是首屏），返回键那一层补回来');
});

test('B4 单子页：第 4 个是「重新派」，模板只在新任务页出', () => {
  const t = taskEnv({ mode: 'task' });
  t.tap(t.plus);
  assert.deepEqual(t.tiles().map((b) => b.querySelector('.lp-fan-t').textContent), ['附文件', '引用', '命令', '重新派']);
});

// 12-20 走查：新任务页输入框在滚动列（lp-conv）靠上，大按钮往上冒出滚动列顶边被裁掉半截
test('B4 上方放不下：先藏说明字变矮；还不够而下面更宽就改往下弹；放得下照旧', () => {
  const run = ({ boxTop, boxH = 176, convTop = 48, convBottom = 640 }) => {
    const t = taskEnv();
    const box = t.plus.closest('.lp-box'), conv = t.q('.lp-conv');
    box.getBoundingClientRect = () => ({ top: boxTop, bottom: boxTop + boxH, left: 12, right: 348, width: 336, height: boxH });
    conv.getBoundingClientRect = () => ({ top: convTop, bottom: convBottom, left: 0, right: 360, width: 360, height: convBottom - convTop });
    t.h.ctx.getComputedStyle = (n) => ({ overflowY: n === conv ? 'auto' : 'visible', getPropertyValue: () => '' });
    // 大按钮高：完整 221，紧凑 122（readme-shots 在 360 宽量的）
    Object.defineProperty(t.El.prototype, 'offsetHeight', { configurable: true, get() { return this.matches('.lp-fan') ? (/compact/.test(this.getAttribute('data-fit') || '') ? 122 : 221) : 0; }, set() { /* 假 DOM 构造时会写 0 */ } });
    try { t.tap(t.plus); return t.fan().getAttribute('data-fit'); } finally { delete t.El.prototype.offsetHeight; }
  };
  assert.equal(run({ boxTop: 464 }), null, '单子页：输入框在底部，上面放得下，照旧完整');
  assert.equal(run({ boxTop: 237 }), 'compact', '新任务页：上面只有 181px，藏说明字变矮就放得下');
  assert.equal(run({ boxTop: 120 }), 'below', '上面太窄、下面放得下完整的：往下弹，不藏字');
  assert.equal(run({ boxTop: 120, convBottom: 400 }), 'below compact', '下面也放不下完整的，但比上面宽：往下弹并变矮');
  assert.equal(run({ boxTop: 120, boxH: 470 }), 'compact', '下面比上面还窄：留在上面（紧凑）');
});

test('B4 拉成宽屏、换页：大按钮顺手收起', () => {
  const t = taskEnv();
  t.tap(t.plus);
  t.mq.matches = false; t.h.ctx.innerWidth = 1280;
  t.phoneApi.syncNarrow();
  assert.equal(t.fan(), null);
  assert.equal(t.plus.getAttribute('aria-expanded'), 'false');

  const u = taskEnv();
  u.tap(u.plus);
  u.h.ctx.lpPhone.sync(); // 记下当前页
  u.T.mode = 'chat';
  u.h.ctx.lpPhone.sync();
  assert.equal(u.fan(), null);
});

test('B4 宽屏不变：任务页「+」照旧开原来的下拉菜单；主控对话的回形针照旧直接选文件', () => {
  const t = taskEnv({ narrow: false });
  const pkm = t.q('#lp-pkm');
  t.tap(t.plus);
  assert.equal(t.fan(), null);
  assert.equal(t.PK.open, 'plus');
  assert.equal(pkm.hidden, false);
  assert.match(pkm.innerHTML, /附上文本文件/);
  assert.equal(t.sheets.length, 0);

  // 主控对话（窄屏也一样）：那颗是回形针，不是「+」，点了直接选文件
  const c = taskEnv({ mode: 'chat' });
  assert.equal(c.plus.getAttribute('data-lpt'), 'attach');
  c.tap(c.plus);
  assert.equal(c.fan(), null);
  assert.equal(c.file.clicks, 1);
});

// ================================================================ Code 页
test('B4 Code 页窄屏：附文件 / 引用 / 命令 / 插件四个大按钮；附文件开选文件框，@ 走原来的键', () => {
  const t = codeEnv();
  t.tap(t.plus);
  assert.ok(t.fan());
  assert.equal(t.fan().parentElement, t.plus.closest('.lp-box'));
  assert.deepEqual(t.tiles().map((b) => b.querySelector('.lp-fan-t').textContent), ['附文件', '引用', '命令', '插件']);
  assert.equal(t.plus.getAttribute('aria-haspopup'), 'menu');
  assert.equal(t.doc.getElementById('cm-pop'), null, '没开原来的小菜单');

  const before = t.made.length;
  t.tap(t.tile('附文件'));
  const picker = t.made.slice(before).find((el) => el.tagName === 'INPUT');
  assert.ok(picker && picker.type === 'file' && picker.clicks === 1, '和「添加文件或照片」一样，现做一个文件框点开');
  assert.equal(t.fan(), null);

  t.tap(t.plus); t.tap(t.tile('引用'));
  assert.equal(t.q('[data-cm-ins="@"]').clicks, 1);
  assert.equal(t.input.value, '@');
  assert.equal(t.doc.activeElement, t.input);
});

test('B4 Code 页「插件」：打开原来「+」菜单的插件那层，不被同一下点击的「点外面就关」立刻关掉', async () => {
  const t = codeEnv();
  t.tap(t.plus); t.tap(t.tile('插件'));
  assert.equal(t.fan(), null);
  const pop = t.doc.getElementById('cm-pop'), pop2 = t.doc.getElementById('cm-pop2');
  assert.ok(pop && !pop.hidden, '原来的「+」菜单开着');
  assert.equal(t.plus.getAttribute('aria-expanded'), 'true', '原菜单记着是从「+」开的');
  assert.ok(pop2 && !pop2.hidden, '插件那层开着');
  assert.ok(pop2.querySelector('#cm-plug-q'), '插件搜索框在');
  // 再点「+」：照原来的规矩收起原菜单，不弹大按钮
  t.tap(t.plus);
  assert.equal(pop.hidden, true);
  assert.equal(t.fan(), null);
  await pause();
});

test('B4 Code 页：Esc 收起大按钮且不往下传（不会顺手停掉这一轮）；手机上不能附文件就不出「附文件」', () => {
  const t = codeEnv();
  const stops = [];
  t.doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') stops.push(e); }); // 页面上排在后面的 Esc（停这一轮等）
  t.tap(t.plus);
  const e = t.press('Escape');
  assert.equal(e.defaultPrevented, true);
  assert.equal(stops.length, 0);
  assert.equal(t.fan(), null);
  assert.equal(t.doc.activeElement, t.plus);

  const p = codeEnv({ phone: true, denied: ['POST /flow/code/attach'] });
  p.tap(p.plus);
  assert.deepEqual(p.tiles().map((b) => b.querySelector('.lp-fan-t').textContent), ['引用', '命令', '插件']);
  assert.equal(p.fan().dataset.n, '3');
});

test('B4 Code 页宽屏不变：「+」照旧开原来的小菜单', () => {
  const t = codeEnv({ narrow: false });
  t.tap(t.plus);
  assert.equal(t.fan(), null);
  const pop = t.doc.getElementById('cm-pop');
  assert.ok(pop && !pop.hidden);
  assert.match(pop.innerHTML, /添加文件或照片/);
  assert.match(pop.innerHTML, /斜杠命令/);
});

// ================================================================ 样式
test('B4 样式：只写在 B4 段、都挂在窄屏下；按钮 ≥ 44px；动效 ≤ 200ms 不弹跳，减弱动效直接出现', () => {
  const phoneCss = source('loop/loop-phone.css'), loopCss = source('loop/loop.css');
  const seg = (css) => {
    const a = css.indexOf('/* -- 第 2 批 · B4 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · B4 结束 -- */');
    assert.ok(a > 0 && b > a); return css.slice(a, b);
  };
  const p = seg(phoneCss);
  seg(loopCss);
  for (const css of [phoneCss.replace(p, ''), loopCss]) assert.doesNotMatch(css, /lp-fan/, 'B4 段外面没有 lp-fan 的规则');
  const rule = (sel) => { const m = new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(p); assert.ok(m, sel); return m[1]; };
  const fanRule = rule('html.lp-narrow .lp-fan'), tileRule = rule('html.lp-narrow .lp-fan-i'), enter = rule('html.lp-narrow .lp-fan[data-enter]');
  assert.ok(Number(/min-height:\s*(\d+)px/.exec(tileRule)[1]) >= 44, '热区至少 44px');
  const ms = [...fanRule.matchAll(/(\d+)ms/g)].map((m) => Number(m[1]));
  assert.ok(ms.length && ms.every((x) => x > 0 && x <= 200), '过渡 ≤ 200ms');
  assert.doesNotMatch(fanRule, /cubic-bezier|bounce|animation/);
  assert.match(enter, /opacity:\s*0/);
  assert.doesNotMatch(enter, /scale|rotate/, '只淡入加小位移');
  assert.match(p, /prefers-reduced-motion:\s*reduce\)\s*\{\s*html\.lp-narrow \.lp-fan\s*\{\s*transition:\s*none/);
  // 只用现有配色变量
  for (const v of p.match(/var\(--[\w-]+/g)) assert.match(v, /--(line|line-2|card|ov|panel2|text|hover|focus-line|lp-accent|mono|muted|fs-small)$/);
});
