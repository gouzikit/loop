'use strict';
// 第 2 批 · B2（借鉴书 DL9）：拖文件进窗口的引导 + 文件树分支线和记住展开状态（docs/acceptance/loop-ui-polish-2.md）。
// 拖入：任务页画出来的输入框变成会冒泡的小 DOM，dragenter / dragleave / dragover / drop 按浏览器真实顺序走
// 「window 捕获 → document 捕获 → … → 目标 → … → document 冒泡 → window 冒泡」。
// 文件树：用真实的 paintSide 画「文件」标签，点文件夹、点「折叠所有」走 loop-code.js 真正的点击分发，本机存储用测试自己的。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');

const pause = () => new Promise((resolve) => setImmediate(resolve));

// ================================================================ 拖入引导
// ---------- 会冒泡的小 DOM（够输入框用）----------
const TAG_VOID = new Set(['input', 'br', 'img', 'hr', 'meta', 'link', 'wbr', 'source', 'path', 'rect', 'circle', 'line', 'polyline']);
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function simpleMatch(el, sel) {
  const m = /^([a-z0-9]+)?((?:[#.][\w-]+|\[[^\]]+\])*)$/i.exec(sel.trim());
  if (!m || !el.tagName) return false;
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
class El {
  constructor(tag, attrs = []) {
    this.tagName = tag.toUpperCase(); this.attrs = new Map(attrs); this.children = []; this.parentElement = null; this.on = [];
    this.dataset = {}; this.style = {};
    const self = this;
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
  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }
  get textContent() { return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  set innerHTML(html) { this.children = []; parseInto(this, html); }
  matches(sel) { return sel.split(',').some((s) => simpleMatch(this, s)); }
  closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
  *walk() { for (const c of this.children) if (typeof c !== 'string') { yield c; yield* c.walk(); } }
  querySelectorAll(sel) { return [...this.walk()].filter((n) => n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  addEventListener(type, fn, opt) { this.on.push({ type, fn, cap: opt === true || Boolean(opt?.capture) }); }
  removeEventListener() {}
  append(...xs) { for (const x of xs) if (typeof x !== 'string') { x.parentElement = this; this.children.push(x); } }
  setPointerCapture() {}
}
function parseInto(root, html) {
  let cur = root;
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) { cur.children.push(unesc(m[5])); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) { for (let n = cur; n && n !== root; n = n.parentElement) if (n.tagName === tag.toUpperCase()) { cur = n.parentElement; break; } continue; }
    const attrs = [...m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], a[2] === undefined ? '' : unesc(a[2])]);
    const el = new El(tag, attrs); el.parentElement = cur; cur.children.push(el);
    if (!m[4] && !TAG_VOID.has(tag)) cur = el;
  }
}

function dragEnv() {
  const h = fixture({ ACTS: {}, Element: class {}, fmtDay: String, fmtTime: String, vps: async () => ({}) });
  h.add('main'); h.add('page-flow'); h.ctx.document.hasFocus = () => true;
  const doc = h.ctx.document, docOn = [], winOn = [];
  doc.addEventListener = (type, fn, opt) => docOn.push({ type, fn, cap: opt === true || Boolean(opt?.capture) });
  h.ctx.addEventListener = (type, fn, opt) => winOn.push({ type, fn, cap: opt === true || Boolean(opt?.capture) });
  const make = doc.createElement;
  doc.createElement = (tag) => (tag === 'section' ? new El('section') : make(tag));
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  const page = h.load('task', 'T, sec, composer');
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  const dropped = [];
  h.ctx.lpCode = { dropFiles: (files) => dropped.push([...files]) };
  // 画一页：上面是对话区，下面是这一单的输入框（和真实页面一样都在任务页 section 里）
  const render = (kind = 'task') => {
    page.sec.innerHTML = `<div class="lp-pad" id="lp-pad"><p id="msg">改好了</p></div>${page.composer(kind)}`;
    return page.sec;
  };
  // 一个真实事件：捕获从 window 往下到目标，再冒泡回 window
  const dispatch = (type, target, init = {}) => {
    let stopped = false;
    const e = { type, target, defaultPrevented: false, ...init,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; } };
    const path = []; for (let n = target; n; n = n.parentElement) path.push(n);
    const hit = (list, cap) => { for (const l of list.filter((x) => x.type === type && x.cap === cap)) { if (stopped) return; l.fn(e); } };
    hit(winOn, true); hit(docOn, true);
    for (const n of [...path].reverse()) hit(n.on, true);
    for (const n of path) hit(n.on, false);
    hit(docOn, false); hit(winOn, false);
    return e;
  };
  const files = [{ name: '笔记.txt', size: 3, type: 'text/plain', text: async () => 'abc' }];
  const dt = (types = ['Files'], list = files) => ({ types, files: list, dropEffect: 'none' });
  // 鼠标从 from 挪到 to：浏览器先对新元素 dragenter，再对旧元素 dragleave，然后在新元素上 dragover
  const move = (from, to, data = dt()) => {
    if (to) dispatch('dragenter', to, { relatedTarget: from, dataTransfer: data });
    if (from) dispatch('dragleave', from, { relatedTarget: to, dataTransfer: data });
    return to ? dispatch('dragover', to, { relatedTarget: null, dataTransfer: data }) : null;
  };
  const cls = () => ({ drag: page.sec.classList.contains('lp-filedrag'), on: page.sec.classList.contains('lp-filedrag-on') });
  return { h, ...page, doc, render, dispatch, move, dt, files, dropped, cls, winOn };
}

test('B2 拖入：遮罩写两句话，原来的「松手附到…」还在；读屏不读遮罩', () => {
  const t = dragEnv();
  for (const [kind, to] of [['task', '这一单'], ['chat', '对话'], ['new', '新任务']]) {
    const html = t.composer(kind);
    assert.match(html, new RegExp(`<div class="lp-dropmask" aria-hidden="true"><span class="lp-dm-go">拖到这里，附到${to}</span><span class="lp-dm-on">松手附到${to}</span></div>`));
  }
  // Code 会话的输入框原来没有遮罩，拖进来什么都看不到；补上同一个遮罩（落文件仍交给 Code 页）
  assert.match(source('loop/loop-code.js'), /<div class="lp-box">[\s\S]{0,400}<div class="lp-dropmask" aria-hidden="true"><span class="lp-dm-go">拖到这里，附到这个会话<\/span><span class="lp-dm-on">松手附到这个会话<\/span><\/div>\s*<textarea id="cm-input"/);
});

test('B2 拖入：进窗口虚线 → 到输入框上实线 → 在输入框里换元素不闪 → 离开输入框回虚线 → 拖出窗口全收', () => {
  const t = dragEnv();
  const sec = t.render('task');
  const msg = sec.querySelector('#msg'), box = sec.querySelector('.lp-box'), ta = sec.querySelector('#lp-input');
  const plus = box.querySelector('.lp-plus'), send = box.querySelector('[data-lpt="send"]');
  assert.ok(msg && box && ta && plus && send, '画出了对话区和输入框');
  // 从窗口外拖进对话区
  const e1 = t.move(null, msg);
  assert.equal(e1.defaultPrevented, true, '拦下 dragover 才能落');
  assert.equal(e1.dataTransfer.dropEffect, 'copy');
  assert.deepEqual(t.cls(), { drag: true, on: false }, '在窗口里但不在输入框上：虚线');
  t.dispatch('dragover', msg, { dataTransfer: t.dt() }); // 原地不动，浏览器每 50ms 补一次 dragover
  assert.deepEqual(t.cls(), { drag: true, on: false });
  // 挪到输入框上
  t.move(msg, ta);
  assert.deepEqual(t.cls(), { drag: true, on: true }, '到输入框上：实线、松手附到');
  // 在输入框里从文字区挪到底栏的按钮上：中间那次 dragleave 的去处还在页里，不收
  t.move(ta, plus);
  assert.deepEqual(t.cls(), { drag: true, on: true });
  t.move(plus, send);
  assert.deepEqual(t.cls(), { drag: true, on: true });
  // 回到对话区：退回虚线，不收遮罩
  t.move(send, msg);
  assert.deepEqual(t.cls(), { drag: true, on: false });
  // 再上输入框，然后直接拖出窗口（dragleave 没有去处）
  t.move(msg, ta);
  assert.deepEqual(t.cls(), { drag: true, on: true });
  t.move(ta, null);
  assert.deepEqual(t.cls(), { drag: false, on: false }, '拖出窗口：遮罩和实线一起收');
  // 窗口失焦也收（原来就有的兜底）
  t.move(null, ta);
  assert.deepEqual(t.cls(), { drag: true, on: true });
  for (const l of t.winOn.filter((x) => x.type === 'blur')) l.fn({ type: 'blur' });
  assert.deepEqual(t.cls(), { drag: false, on: false });
});

test('B2 拖入：拖的不是文件（选中的文字）不出遮罩、不拦；松手落文件照旧，落完遮罩收干净', async () => {
  const t = dragEnv();
  const sec = t.render('task');
  const msg = sec.querySelector('#msg'), ta = sec.querySelector('#lp-input');
  const text = t.dt(['text/plain'], []);
  const e = t.move(null, ta, text);
  assert.equal(e.defaultPrevented, false, '拖文字不拦，浏览器照常插文字');
  assert.deepEqual(t.cls(), { drag: false, on: false });
  t.move(ta, null, text);
  // Code 会话：落到输入框上交给 Code 页附，只附一次
  t.T.mode = 'code';
  t.move(null, msg); t.move(msg, ta);
  assert.deepEqual(t.cls(), { drag: true, on: true });
  const d = t.dispatch('drop', ta, { dataTransfer: t.dt() });
  assert.equal(d.defaultPrevented, true, '不让窗口去打开这个文件');
  assert.deepEqual(t.cls(), { drag: false, on: false }, '落完遮罩收');
  assert.equal(t.dropped.length, 1);
  assert.equal(t.dropped[0][0].name, '笔记.txt');
  // 落在对话区（不在输入框上）也照旧附进来：原来的落文件逻辑不变
  t.move(null, msg);
  assert.deepEqual(t.cls(), { drag: true, on: false });
  t.dispatch('drop', msg, { dataTransfer: t.dt() });
  assert.equal(t.dropped.length, 2, '落在页里别处也附');
  assert.deepEqual(t.cls(), { drag: false, on: false });
  await pause();
});

// ================================================================ 文件树
// ---------- 迷你 DOM：照搬 A3 测试那一份（能查、能点、能聚焦）----------
const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'col', 'wbr']);
const unq = (v) => String(v).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function makeDom(h, layout) {
  const doc = h.ctx.document;
  const reg = (el) => { if (el.id) h.elements.set(el.id, el); };
  function parseSel(one) {
    return one.trim().split(/\s+/).map((part) => {
      const m = /^([a-zA-Z][\w-]*)?(.*)$/.exec(part), sel = { tag: m[1] ? m[1].toUpperCase() : null, ids: [], cls: [], attrs: [], nots: [] };
      const re = /#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|:not\(([^)]*\)?)\)/g;
      let t;
      while ((t = re.exec(m[2]))) {
        if (t[1]) sel.ids.push(t[1]); else if (t[2]) sel.cls.push(t[2]);
        else if (t[3]) sel.attrs.push([t[3], t[4]]); else if (t[5]) sel.nots.push(parseSel(t[5])[0]);
      }
      return sel;
    });
  }
  const one = (el, s) => {
    if (!el || !el.tagName) return false;
    if (s.tag && el.tagName !== s.tag) return false;
    if (s.ids.some((i) => el.id !== i)) return false;
    if (s.cls.some((c) => !el.classList.contains(c))) return false;
    if (s.attrs.some(([k, v]) => { const a = el.getAttribute(k); return a === null || (v !== undefined && a !== v); })) return false;
    if (s.nots.some((n) => one(el, n))) return false;
    return true;
  };
  const matches = (el, sel) => sel.split(',').some((alt) => {
    const chain = parseSel(alt);
    if (!one(el, chain[chain.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = chain.length - 2; i >= 0; i--) {
      while (cur && !one(cur, chain[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  });
  const walk = (root, out = []) => { for (const c of root.children) { out.push(c); walk(c, out); } return out; };

  function node(tag, attrs = {}) {
    const a = new Map(), kids = [];
    let id = '';
    const el = {
      tagName: tag.toUpperCase(), dataset: {}, style: { setProperty() {} }, hidden: false, title: '', value: '', disabled: false,
      parentNode: null, scrollTop: 0, offsetWidth: 100, offsetHeight: 40, _root: false, _texts: [],
      get children() { return kids.filter((k) => k.tagName); },
      get id() { return id; }, set id(v) { id = String(v); reg(el); },
      get className() { return a.get('class') || ''; }, set className(v) { a.set('class', String(v)); },
      classList: {
        contains: (c) => (a.get('class') || '').split(/\s+/).includes(c),
        add: (...cs) => a.set('class', [...new Set([...(a.get('class') || '').split(/\s+/).filter(Boolean), ...cs])].join(' ')),
        remove: (...cs) => a.set('class', (a.get('class') || '').split(/\s+/).filter((x) => x && !cs.includes(x)).join(' ')),
        toggle(c, on) { const v = on === undefined ? !this.contains(c) : Boolean(on); if (v) this.add(c); else this.remove(c); return v; },
      },
      getAttribute(k) {
        if (k === 'id') return id || null;
        if (k === 'hidden') return el.hidden ? '' : null;
        if (k.startsWith('data-')) { const v = el.dataset[camel(k.slice(5))]; return v === undefined ? null : String(v); }
        return a.has(k) ? a.get(k) : null;
      },
      setAttribute(k, v) {
        if (k === 'id') el.id = v; else if (k === 'hidden') el.hidden = true; else if (k === 'title') el.title = String(v);
        else if (k.startsWith('data-')) el.dataset[camel(k.slice(5))] = String(v); else a.set(k, String(v));
      },
      removeAttribute(k) { if (k === 'hidden') el.hidden = false; else if (k.startsWith('data-')) delete el.dataset[camel(k.slice(5))]; else a.delete(k); },
      hasAttribute(k) { return el.getAttribute(k) !== null; },
      get textContent() { return kids.map((k) => (k.tagName ? k.textContent : k.text)).join(''); },
      set textContent(v) { kids.length = 0; kids.push({ text: String(v) }); },
      get innerHTML() { return el._html || ''; },
      set innerHTML(v) { for (const k of kids) if (k.tagName) k.parentNode = null; kids.length = 0; el._html = String(v); parseInto(el, el._html); },
      append(...xs) { for (const x of xs) { if (typeof x === 'string') kids.push({ text: x }); else { x.parentNode = el; kids.push(x); } } },
      _push(k) { k.parentNode = el; kids.push(k); },
      _text(t) { kids.push({ text: t }); },
      remove() { if (el.parentNode) el.parentNode._drop(el); el.parentNode = null; },
      _drop(k) { const i = kids.indexOf(k); if (i >= 0) kids.splice(i, 1); },
      get isConnected() { let c = el; while (c.parentNode) c = c.parentNode; return c._root; },
      matches: (sel) => matches(el, sel),
      closest(sel) { for (let c = el; c; c = c.parentNode) if (c.tagName && matches(c, sel)) return c; return null; },
      querySelector: (sel) => walk(el).find((x) => matches(x, sel)) || null,
      querySelectorAll: (sel) => walk(el).filter((x) => matches(x, sel)),
      contains(x) { for (let c = x; c; c = c.parentNode) if (c === el) return true; return false; },
      focus() { doc.activeElement = el; },
      blur() { if (doc.activeElement === el) doc.activeElement = doc.body; },
      click() { if (el.isConnected && !el.disabled) fire('click', { target: el }); },
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 28, bottom: 28, width: 28, height: 28 }),
      setSelectionRange() {}, select() {}, scrollIntoView() {},
      get clientWidth() { return layout(el, 'client'); },
      get scrollWidth() { return layout(el, 'scroll'); },
    };
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  }
  function parseInto(root, html) {
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      const top = stack[stack.length - 1];
      if (m[1]) { const t = m[1].toUpperCase(); const i = stack.map((x) => x.tagName).lastIndexOf(t); if (i > 0) stack.length = i; continue; }
      if (m[5] !== undefined) { top._text(unq(m[5])); continue; }
      if (!m[2]) continue;
      const attrs = {}, ar = /([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let x;
      while ((x = ar.exec(m[3] || ''))) attrs[x[1]] = unq(x[2] ?? x[3] ?? x[4] ?? '');
      const el = node(m[2], attrs);
      top._push(el);
      if (!m[4] && !VOID.has(m[2].toLowerCase())) stack.push(el);
    }
  }
  function fire(type, evt) {
    const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...evt };
    for (const fn of [...(h.events[type] || [])]) fn(e);
    return e;
  }
  // 按下一个键：先发 keydown；没人拦的话，焦点在按钮上按回车 / 空格就像浏览器那样补一个 click
  function press(key, opts = {}) {
    const target = doc.activeElement || doc.body;
    const e = fire('keydown', { key, target, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...opts });
    if (!e.defaultPrevented && (key === 'Enter' || key === ' ') && target.tagName === 'BUTTON') target.click();
    return e;
  }
  const body = node('body'); body._root = true;
  doc.body = body; doc.activeElement = body;
  doc.createElement = (tag) => node(tag);
  return { node, fire, press, body };
}

const FILES = [
  { path: 'src/lib/a.js', size: 1 }, { path: 'src/lib/b.js', size: 1 }, { path: 'src/app.js', size: 1 },
  { path: 'docs/readme.md', size: 1 }, { path: 'docs/img/x.png', size: 1 }, { path: 'top.txt', size: 1 },
];
const DIRS = ['docs', 'docs/img', 'src', 'src/lib'];
const detail = (id, cwd) => ({ id, cwd, msgs: [], turns: [], queue: [], executor: 'codex' });

function treeEnv({ store, cwd = 'G:\\work\\proj', sid = 'csB2one', files = FILES, storage, changed = [] } = {}) {
  const caps = { executors: [{ id: 'codex', available: true }] }, envs = { list: [{ id: 'local', supported: true, online: true }] };
  let list = files;
  const h = fixture({
    LPT: { mode: 'code', page() {}, showPage() {} },
    vps: (url) => {
      const key = url.slice('/flow/code/'.length);
      if (key.startsWith('files?')) return Promise.resolve({ files: list, changedPaths: changed });
      return Promise.resolve({ envs, caps, sessions: { list: [] } }[key]);
    },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  });
  if (store) for (const [k, v] of store) h.store.set(k, v); // 「重开窗口」：同一份本机存储
  if (storage) h.ctx.localStorage = storage;
  h.ctx.S.features.codeMode = true;
  h.run('const FL = { nodes: [] }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const p = h.load('code', 'CM, paintSide, newFiles');
  const dom = makeDom(h, () => 0);
  const side = dom.node('aside', { id: 'cm-side', class: 'cm-side' });
  dom.body._push(side);
  const open = async (id = sid, dir = cwd) => {
    p.CM.id = id; p.CM.sess = detail(id, dir); p.CM.files = p.newFiles(); p.CM.tab = 'files'; p.CM.tabs = ['files'];
    p.paintSide(); await pause(); // 先画骨架，文件清单回来后 loadFiles 再画一次
  };
  const dirBtn = (d) => side.querySelector(`.lp-td[data-v="${d}"]`);
  const shown = () => side.querySelectorAll('.cm-ftree .lp-td, .cm-ftree .cm-fr').map((b) => b.dataset.v);
  const expanded = () => DIRS.filter((d) => dirBtn(d)?.getAttribute('aria-expanded') === 'true');
  const rec = () => { const v = h.store.get('lp.codeFold'); return v ? JSON.parse(v) : null; };
  const setList = (l) => { list = l; };
  return { h, ...p, ...dom, side, open, dirBtn, shown, expanded, rec, setList, cwd };
}
const projKey = (cwd) => 'local||' + cwd;

test('B2 文件树：点合一个文件夹记在本机；重画、切走再回来、重开窗口都还在；键盘回车一样', async () => {
  const t = treeEnv();
  await t.open();
  assert.deepEqual(t.expanded(), DIRS, '第一次打开：都展开（和原来一样）');
  assert.equal(t.rec(), null, '什么都没点，本机不存');
  t.dirBtn('src/lib').click();
  assert.equal(t.dirBtn('src/lib').getAttribute('aria-expanded'), 'false', '读屏读到「已折叠」');
  assert.equal(t.shown().includes('src/lib/a.js'), false, '里面的文件收起来了');
  assert.deepEqual(t.rec()[projKey(t.cwd)].x, ['src/lib']);
  assert.equal(t.rec()[projKey(t.cwd)].b, 'open');
  // 键盘：焦点在「docs」上按回车
  t.dirBtn('docs').focus(); t.press('Enter');
  assert.deepEqual(t.expanded(), ['src'], 'docs 也合上（docs/img 跟着藏起来）');
  assert.deepEqual(t.rec()[projKey(t.cwd)].x.sort(), ['docs', 'src/lib']);
  // 重画（比如这一轮跑完文件清单重读）
  t.paintSide(); await pause();
  assert.deepEqual(t.expanded(), ['src']);
  // 切到别的会话再切回来：CM.files 是新的一份，读到清单后照记住的摆
  await t.open('csB2two', 'G:\\work\\other');
  assert.deepEqual(t.expanded(), DIRS, '另一个项目不受影响');
  await t.open();
  assert.deepEqual(t.expanded(), ['src'], '切回来还是原样');
  // 重开窗口：同一份本机存储，新加载的页面
  const t2 = treeEnv({ store: t.h.store });
  await t2.open();
  assert.deepEqual(t2.expanded(), ['src'], '重开窗口还在');
  // 再点开：回到默认就把这条删掉
  t2.dirBtn('docs').click(); t2.dirBtn('src/lib').click();
  assert.deepEqual(t2.expanded(), DIRS);
  assert.equal(t2.rec(), null, '和默认一样就不留记录');
});

test('B2 文件树：文件夹没了的记录自动忽略，下次存时丢掉；坏数据当没记过', async () => {
  const store = new Map([['lp.codeFold', JSON.stringify({ [projKey('G:\\work\\proj')]: { b: 'open', x: ['gone/old', 'src/lib'], t: 1 } })]]);
  const t = treeEnv({ store });
  await t.open();
  assert.deepEqual(t.expanded(), ['docs', 'docs/img', 'src'], '还在的 src/lib 照记住的合着');
  assert.equal(t.shown().includes('gone/old'), false, '没了的文件夹不会冒出来');
  // 这一轮 src/lib 被删光了：清单重读后不再有它，也不报错
  t.setList(FILES.filter((f) => !f.path.startsWith('src/lib/')));
  t.CM.files.key = ''; t.paintSide(); await pause();
  assert.equal(t.dirBtn('src/lib'), null);
  t.dirBtn('docs/img').click();
  assert.deepEqual(t.rec()[projKey(t.cwd)].x, ['docs/img'], '存的时候只留现在还在的文件夹');
  // 本机存的东西坏了：当没记过，照默认全开
  const t2 = treeEnv({ store: new Map([['lp.codeFold', '{坏了']]) });
  await t2.open();
  assert.deepEqual(t2.expanded(), DIRS);
  const t3 = treeEnv({ store: new Map([['lp.codeFold', JSON.stringify({ [projKey('G:\\work\\proj')]: null })]]) });
  await t3.open();
  assert.deepEqual(t3.expanded(), DIRS);
});

test('B2 文件树：「折叠所有」清掉每个文件夹的记录，只留全合；再点全开就连这条也删', async () => {
  const t = treeEnv();
  await t.open();
  t.dirBtn('src/lib').click();
  assert.deepEqual(t.rec()[projKey(t.cwd)].x, ['src/lib']);
  t.side.querySelector('[data-cm="f-foldall"]').click();
  assert.deepEqual(t.shown(), ['docs', 'src', 'top.txt'], '都合上，只剩第一层');
  assert.equal(t.rec()[projKey(t.cwd)].b, 'fold', '只留「全合」这个底子');
  assert.deepEqual(t.rec()[projKey(t.cwd)].x, [], '原来单独记的 src/lib 清掉了');
  // 折叠所有以后又打开 src：记的是「全合，src 例外」；src/lib 跟着全合的底子合着
  t.dirBtn('src').click();
  assert.deepEqual(t.expanded(), ['src']);
  assert.deepEqual(t.rec()[projKey(t.cwd)].x, ['src']);
  // 重开窗口：照样只开着 src；新冒出来的文件夹按「全合」算
  const more = [...FILES, { path: 'tools/x.js', size: 1 }];
  const t2 = treeEnv({ store: t.h.store, files: more });
  await t2.open();
  assert.deepEqual(t2.expanded(), ['src']);
  assert.equal(t2.dirBtn('tools').getAttribute('aria-expanded'), 'false');
  // 再点折叠所有：src 的例外也清掉
  t2.side.querySelector('[data-cm="f-foldall"]').click();
  assert.deepEqual(t2.rec()[projKey(t2.cwd)].x, []);
  assert.deepEqual(t2.expanded(), []);
  // 都合着时再点一次 = 全部展开（A3 原来的行为），回到默认，本机这条删掉
  t2.side.querySelector('[data-cm="f-foldall"]').click();
  assert.deepEqual(t2.expanded(), DIRS);
  assert.equal(t2.rec(), null);
});

test('B2 文件树：全都合着时按钮和 ⋯ 菜单都改叫「展开所有文件夹」，点了全开后改回「折叠所有」', async () => {
  const t = treeEnv();
  await t.open();
  const fb = () => t.side.querySelector('[data-cm="f-foldall"]');
  assert.equal(fb().getAttribute('aria-label'), '折叠所有文件夹');
  fb().click();
  assert.equal(fb().getAttribute('aria-label'), '展开所有文件夹', '全合以后再按就是全开，名字跟着改');
  assert.equal(fb().title, '展开所有文件夹');
  t.dirBtn('src').click(); // 开了一个：又能「折叠所有」
  assert.equal(fb().getAttribute('aria-label'), '折叠所有文件夹');
  t.dirBtn('src').click(); // 手动一个个合到全合，也算全合
  assert.equal(fb().getAttribute('aria-label'), '展开所有文件夹');
  fb().click();
  assert.deepEqual(t.expanded(), DIRS);
  assert.equal(fb().getAttribute('aria-label'), '折叠所有文件夹');
  // ⋯ 菜单里那一项用同一个判断
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../local/public/loop/loop-code.js'), 'utf8');
  assert.match(src, /label: foldedAll\(CM\.files\) \? '展开所有文件夹' : '折叠所有文件夹', act: foldAll/);
});

test('B2 文件树：合着的文件夹里有本会话改过的文件，文件夹行亮小点并读出来；展开后点回到文件行上，不重复', async () => {
  const t = treeEnv({ changed: ['src/lib/a.js'] });
  await t.open();
  const dot = (d) => Boolean(t.dirBtn(d)?.querySelector('.cm-dotc'));
  assert.deepEqual(DIRS.filter(dot), [], '都开着：只有文件行自己的点');
  t.side.querySelector('[data-cm="f-foldall"]').click();
  assert.deepEqual(['docs', 'src'].filter(dot), ['src'], '全合：只有装着改动的 src 亮');
  assert.equal(t.dirBtn('src').querySelector('.cm-dotc').getAttribute('aria-hidden'), 'true');
  assert.match(t.dirBtn('src').querySelector('.lp-sr').textContent, /里面有本会话改过的文件/, '读屏读得到');
  t.dirBtn('src').click();
  assert.deepEqual(['src', 'src/lib'].filter(dot), ['src/lib'], '开了 src：点挪到还合着的 src/lib');
  t.dirBtn('src/lib').click();
  assert.deepEqual(DIRS.filter(dot), [], '全开：文件夹都不亮');
  assert.ok(t.side.querySelector('.cm-fr[data-v="src/lib/a.js"] .cm-dotc'), '文件行的点照旧');
});

test('B2 文件树：本机存储用不了（隐私模式 / 被禁）也不报错，这次窗口里照样记着', async () => {
  const boom = () => { throw Error('存储被禁'); };
  const t = treeEnv({ storage: { getItem: boom, setItem: boom, removeItem: boom } });
  await t.open();
  assert.deepEqual(t.expanded(), DIRS);
  t.dirBtn('docs').click();
  assert.deepEqual(t.expanded(), ['src', 'src/lib']);
  await t.open('csB2two', 'G:\\work\\other');
  await t.open();
  assert.deepEqual(t.expanded(), ['src', 'src/lib'], '切走再回来还在（只在这个窗口里）');
  t.side.querySelector('[data-cm="f-foldall"]').click();
  assert.deepEqual(t.expanded(), []);
});

test('B2 文件树：画出来的每行带层级 --d，分支线靠它画；筛选时平铺不画线', async () => {
  const t = treeEnv();
  await t.open();
  const d = (v) => t.side.querySelector(`.cm-ftree [data-v="${v}"]`).getAttribute('style');
  assert.equal(d('docs'), '--d:0');
  assert.equal(d('src/lib'), '--d:1');
  assert.equal(d('src/lib/a.js'), '--d:2');
  t.CM.files.q = 'a.js'; t.paintSide();
  assert.equal(t.side.querySelector('.cm-ftree [data-v="src/lib/a.js"]').getAttribute('style'), '--d:0', '筛选时是平的，不画线');
});

test('B2 样式只写在本单分段里：实线 / 虚线切换、分支线用 --line-2 并对准箭头中线，无动画无光晕', () => {
  const css = source('loop/loop.css');
  const a = css.indexOf('/* -- 第 2 批 · B2 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · B2 结束 -- */');
  assert.ok(a > 0 && b > a, '应有 B2 分段');
  const seg = css.slice(a, b);
  assert.match(seg, /\.lp-dropmask \.lp-dm-on \{ display: none; \}/);
  assert.match(seg, /\.lp-filedrag-on \.lp-dropmask \{ border-style: solid;/);
  assert.match(seg, /\.lp-filedrag-on \.lp-dropmask \.lp-dm-go \{ display: none; \}/);
  assert.match(seg, /\.cm-ftree :is\(\.lp-td, \.cm-fr\)::before \{[^}]*width: calc\(var\(--d, 0\) \* 14px\);[^}]*transparent 0 9\.5px, var\(--line-2\) 9\.5px 10\.5px/);
  // 单子详情的改动文件树：文件夹行内边距 层级×14+2、箭头 12px，线落在每层 8px（浏览器走查量过箭头中线）
  assert.match(seg, /#lp-ftree\.tree :is\(\.lp-td, \.lp-fw\)::before \{[^}]*width: calc\(var\(--d, 0\) \* 14px\);[^}]*transparent 0 7\.5px, var\(--line-2\) 7\.5px 8\.5px/);
  assert.match(css, /\.lp-td \{[^}]*padding: 3px 6px 3px calc\(var\(--d, 0\) \* 14px \+ 2px\);/, '线的位置按这个内边距算的，改了要一起改');
  assert.doesNotMatch(seg, /animation|transition|keyframes|box-shadow|backdrop-filter|#[0-9a-f]{3,8}\b/i, '不加动画、光晕、写死的颜色');
  const rest = css.slice(0, a) + css.slice(b);
  assert.doesNotMatch(rest, /lp-filedrag-on|lp-dm-go|lp-dm-on/, '别的分段里没有 B2 的样式');
  // 原来的虚线遮罩没动
  assert.match(css, /\.lp-dropmask \{ display: none; position: absolute; inset: -1px; z-index: 2; border: 2px dashed var\(--lp-accent\);/);
  assert.match(css, /\.lp-filedrag \.lp-dropmask \{ display: grid; \}/);
});

test('B2 单子详情改动文件树：点开合时存本机 lp.jobFold，画树时按单读回；全开删条目、只留最近几十单', () => {
  const src = source('loop/loop-task.js');
  assert.match(src, /const JFOLD = 'lp\.jobFold', JFOLD_MAX = 60;/);
  assert.match(src, /function ftreeHtml\(id, d\) \{\s*jfoldLoad\(id\);/, '画树前先读回这一单记住的');
  assert.match(src, /if \(T\.fold\.has\(k\)\) T\.fold\.delete\(k\); else T\.fold\.add\(k\);\s*jfoldSave\(T\.job\);/, '点了就存');
  assert.match(src, /if \(x\.length\) all\[id\] = \{ x, t: Date\.now\(\) \};/, '全开（没有合上的）就不留这条');
  assert.match(src, /\.slice\(0, JFOLD_MAX\)/);
  assert.match(src, /catch \{ \/\* 坏了就当没记过 \*\/ \}/, '存的东西坏了不报错');
});
