'use strict';
// 第 2 批 · A3（借鉴书 DL5）：右栏「文件」工具条放不下时，低频按钮逐个收进「⋯」，宽度回来再放出来。
// 用真实的 paintSide 画出整段 HTML，再用一个小解析器变成能查、能点、能聚焦的假元素；
// 工具条宽度按一个简化的 flex 布局算（内边距 20、间距 6、按钮固定宽、路径可缩），ResizeObserver 由测试手动触发。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');

const pause = () => new Promise((resolve) => setImmediate(resolve));
const caps = { executors: [{ id: 'codex', available: true }] };
const envs = { list: [{ id: 'local', supported: true, online: true }] };
const S1 = 'csA3fold';
const PATH = 'docs/guide/readme.md'; // 路径 20 个字，按每字 7px 算自然宽 140
const detail = (id, props = {}) => ({ id, msgs: [], turns: [], queue: [], executor: 'codex', ...props });

// ---------- 迷你 DOM：够 paintSide / 菜单 / 点击 / 键盘用 ----------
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

// ---------- 简化的 flex 布局：只算 .cm-pvbar 和里面的 .cm-crumb ----------
function makeLayout(state) {
  const W = { 'cm-seg': 58, 'lp-grow': 0, 'cm-vsep': 9, 'lp-ib': 28, btn: 64 };
  const widthOf = (el) => { for (const [c, w] of Object.entries(W)) if (el.classList.contains(c)) return w; return 0; };
  const natural = (crumb) => crumb.textContent.length * 7;
  function bar(b) {
    const vis = b.children.filter((x) => !x.hidden), crumb = vis.find((x) => x.classList.contains('cm-crumb'));
    const fixed = vis.filter((x) => x !== crumb).reduce((s, x) => s + widthOf(x), 0), lead = 20 + 6 * (vis.length - 1) + fixed;
    const crumbW = crumb ? Math.max(0, Math.min(natural(crumb), state.w - lead)) : 0;
    return { lead, crumbW, natural: crumb ? natural(crumb) : 0 };
  }
  return (el, kind) => {
    if (!el.isConnected || state.sideHidden) return 0;
    if (el.classList.contains('cm-pvbar')) { const r = bar(el); return kind === 'client' ? state.w : Math.max(state.w, r.lead + r.crumbW); }
    if (el.classList.contains('cm-crumb') && el.parentNode) { const r = bar(el.parentNode); return kind === 'client' ? r.crumbW : r.natural; }
    return 0;
  };
}

function setup() {
  const ros = [], calls = [];
  const state = { w: 600, sideHidden: false };
  const h = fixture({
    LPT: { mode: 'code', page() {}, showPage() {} },
    vps: (url) => {
      const key = url.slice('/flow/code/'.length); calls.push(key);
      if (key.startsWith('files?')) return Promise.resolve({ files: [{ path: PATH, size: 10 }, { path: 'src/a.js', size: 5 }], changedPaths: [PATH] });
      return Promise.resolve({ envs, caps, sessions: { list: [] } }[key]);
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.targets = []; ros.push(this); }
      observe(el) { this.targets.push(el); }
      unobserve() {}
      disconnect() { this.disconnected = true; }
    },
  });
  h.ctx.S.features.codeMode = true;
  h.run('const FL = { nodes: [] }');
  h.store.set(h.ctx.LPUX.GUIDE_KEY, '1');
  const p = h.load('code', 'CM, paintSide, fpref, MN');
  const dom = makeDom(h, makeLayout(state));
  const side = dom.node('aside', { id: 'cm-side', class: 'cm-side' });
  dom.body._push(side);
  p.CM.id = S1; p.CM.sess = detail(S1); p.CM.tab = 'files'; p.CM.tabs = ['changes', 'files'];
  p.CM.files.path = PATH; p.CM.files.file = null;
  const bar = () => side.querySelector('.cm-pvbar');
  const q = (sel) => bar()?.querySelector(sel);
  const shown = () => ['f-foldall', 'f-tree', 'f-copy', 'seg', 'vjump'].filter((k) => !(k === 'seg' ? q('.cm-seg') : q(`[data-cm="${k}"]`)).hidden);
  const more = () => q('[data-cm="f-more"]');
  // 窗口 / 侧面板变宽变窄：布局先变，再由 ResizeObserver 通知（只通知还在盯的那一个）
  const resize = (w) => { state.w = w; for (const ro of ros) if (!ro.disconnected) ro.cb(ro.targets.map((t) => ({ target: t, contentRect: { width: w - 20 } }))); };
  return { h, ...p, ...dom, state, side, bar, q, shown, more, resize, ros, calls };
}

async function openFiles(t) {
  t.paintSide(); await pause(); // 先画一次，文件清单回来后再画一次（loadFiles 里会重画）
  assert.ok(t.bar(), '应画出文件工具条');
  assert.ok(t.q('[data-cm="vjump"]'), '文件本会话改过，应有「看改动」');
  assert.ok(t.q('.cm-seg'), 'md 文件应有预览 / 源码切换');
}

const ALL = ['f-foldall', 'f-tree', 'f-copy', 'seg', 'vjump'];

test('A3 宽度够：工具条和原来一模一样，菜单也不多一项；只盯一个 ResizeObserver，重画同样内容不新建', async () => {
  const t = setup();
  await openFiles(t);
  assert.deepEqual(t.shown(), ALL, '600 宽什么都不收');
  assert.equal(t.more().dataset.dot, undefined, '没收东西不亮点');
  assert.equal(t.more().getAttribute('aria-label'), '更多');
  assert.equal(t.more().title, '更多');
  assert.equal(t.q('.cm-vsep').hidden, false);
  assert.equal(t.ros.filter((r) => !r.disconnected).length, 1, '只盯一个工具条');
  assert.equal(t.ros.at(-1).targets[0], t.bar(), '盯的是当前这条工具条');
  const n = t.ros.length;
  t.paintSide();
  assert.equal(t.ros.length, n, '内容没变的重画不新建观察者');
  // 宽的时候 ⋯ 菜单和原来完全一样：第一项仍是「转到文件或搜索」
  t.more().focus(); t.press('Enter');
  assert.equal(t.MN.L[0][0].label, '转到文件或搜索');
  assert.equal(t.MN.L[0].some((x) => ['复制文件内容', '看改动', '预览', '源码'].includes(x.label)), false);
  t.press('Escape', { target: t.h.ctx.document.activeElement });
  assert.equal(t.h.ctx.document.activeElement, t.more(), 'Esc 关菜单焦点回 ⋯');
});

test('A3 变窄逐个收、变宽逐个放：先收折叠所有文件夹、文件树，再收复制、预览 / 源码、看改动；竖线不落单', async () => {
  const t = setup();
  await openFiles(t);
  const steps = [
    [420, ['f-tree', 'f-copy', 'seg', 'vjump']],
    [380, ['f-copy', 'seg', 'vjump']],
    [350, ['seg', 'vjump']],
    [300, ['vjump']],
    [220, []],
    [150, []], // 全收了还挤：不再折腾，⋯ 留着
  ];
  for (const [w, want] of steps) {
    t.resize(w);
    assert.deepEqual(t.shown(), want, `${w} 宽应剩 ${want.join(' / ') || '只剩 ⋯'}`);
    assert.equal(t.more().hidden, false, '⋯ 永远在');
  }
  assert.equal(t.q('.cm-vsep').hidden, true, '竖线左边的按钮都收了，竖线也藏');
  assert.match(t.more().getAttribute('aria-label'), /收起了 5 个按钮/);
  // 一路放回来：顺序反过来
  for (const [w, want] of [[300, ['vjump']], [350, ['seg', 'vjump']], [380, ['f-copy', 'seg', 'vjump']], [420, ['f-tree', 'f-copy', 'seg', 'vjump']], [600, ALL]]) {
    t.resize(w);
    assert.deepEqual(t.shown(), want, `放回到 ${w} 宽`);
  }
  assert.equal(t.q('.cm-vsep').hidden, false);
  assert.equal(t.more().dataset.dot, undefined);
  assert.equal(t.more().getAttribute('aria-label'), '更多', '宽度回来读屏名也回原样');
  // 侧面板收着（量不到宽度）时不动按钮
  t.resize(220); t.state.sideHidden = true; t.resize(600);
  assert.deepEqual(t.shown(), [], '量不到宽度就保持上次的样子');
  t.state.sideHidden = false; t.resize(600);
  assert.deepEqual(t.shown(), ALL);
});

test('A3 小点：文件树按钮收进 ⋯ 且文件树开着才亮；Ctrl+Shift+Y 开关后重画的新工具条立刻按当前宽度收好、点跟着变', async () => {
  const t = setup();
  await openFiles(t);
  assert.equal(t.fpref().tree, true, '文件树默认开着');
  t.resize(420);
  assert.equal(t.more().dataset.dot, undefined, '只收了「折叠所有文件夹」（不是开关），不亮点');
  t.resize(380);
  assert.equal(t.more().dataset.dot, '1', '开着的文件树开关收进去了，亮点');
  assert.match(t.more().getAttribute('aria-label'), /有开关开着/);
  const oldBar = t.bar(), oldRo = t.ros.at(-1);
  // 键盘关文件树：真实顺序是 keydown → fset → paintSide 重画整条
  t.press('y', { ctrlKey: true, shiftKey: true, target: t.body });
  assert.equal(t.fpref().tree, false);
  assert.notEqual(t.bar(), oldBar, '工具条换了新的');
  assert.equal(oldRo.disconnected, true, '旧工具条的观察者断开');
  assert.equal(t.ros.at(-1).targets[0], t.bar(), '新工具条接着盯');
  assert.deepEqual(t.shown(), ['f-copy', 'seg', 'vjump'], '新工具条一画出来就按 380 宽收好，不等下一次缩放');
  assert.equal(t.q('[data-cm="f-tree"]').getAttribute('aria-pressed'), 'false');
  assert.equal(t.more().dataset.dot, undefined, '文件树关了，点灭');
  // 菜单里的勾选和小点一致
  t.more().focus(); t.press('Enter');
  assert.equal(t.MN.L[0].find((x) => x.label === '显示文件树').check, false);
  t.press('Escape');
  t.press('y', { ctrlKey: true, shiftKey: true, target: t.body });
  assert.equal(t.more().dataset.dot, '1', '再打开，点又亮');
  t.resize(600);
  assert.equal(t.more().dataset.dot, undefined, '放出来以后按钮自己显示按下，不再亮点');
  assert.equal(t.q('[data-cm="f-tree"]').getAttribute('aria-pressed'), 'true');
});

test('A3 键盘：收进去的按钮在 ⋯ 里能上下选、回车执行，功能和原按钮一样；焦点在被收的按钮上时挪到 ⋯', async () => {
  const t = setup();
  await openFiles(t);
  const doc = t.h.ctx.document;
  // 焦点停在「复制」上时窗口变窄：焦点挪到 ⋯，不掉到页面开头
  t.q('[data-cm="f-copy"]').focus();
  t.resize(300);
  assert.equal(doc.activeElement, t.more(), '被收的按钮有焦点时挪到 ⋯');
  assert.deepEqual(t.shown(), ['vjump']);
  // 回车打开 ⋯：收进去的按钮排在最前，状态照抄
  t.press('Enter');
  const menu = doc.getElementById('cm-pop');
  assert.equal(menu.hidden, false, '菜单打开');
  assert.equal(t.more().getAttribute('aria-expanded'), 'true');
  const labels = [...t.MN.L[0]].map((x) => x.label || (x.sep ? '—' : ''));
  assert.deepEqual(labels.slice(0, 5), ['预览', '源码', '复制文件内容', '—', '转到文件或搜索'], '按工具条上从左到右的顺序补到菜单顶上');
  assert.equal(labels.includes('看改动'), false, '没收的按钮不进菜单');
  assert.equal(labels.filter((x) => x === '折叠所有文件夹').length, 1, '本来就在菜单里的不重复');
  assert.equal(t.MN.L[0].find((x) => x.label === '显示文件树').keys, 'Ctrl+Shift+Y', '文件树开关在菜单里照样标着快捷键');
  const items = menu.querySelectorAll('.lp-mi');
  assert.equal(doc.activeElement, items[0], '打开后焦点在第一项');
  assert.equal(items[0].getAttribute('role'), 'menuitemradio');
  assert.equal(items[0].getAttribute('aria-checked'), 'true', '预览是当前方式');
  assert.equal(items[1].getAttribute('aria-checked'), 'false');
  assert.equal(items[2].getAttribute('role'), 'menuitem', '复制是普通动作，不带勾');
  // ↓ 一下到「源码」，回车：和点原来的「源码」按钮一样，切到源码
  t.press('ArrowDown');
  assert.equal(doc.activeElement, items[1]);
  t.press('Enter');
  assert.equal(menu.hidden, true, '选完菜单关上');
  assert.equal(t.CM.files.mode[PATH], 'code', '切到源码');
  assert.equal(t.q('[data-cm="pv-mode"][data-v="code"]').getAttribute('aria-pressed'), 'true');
  assert.equal(doc.activeElement, t.more(), '工具条重画后焦点落回新的 ⋯');
  assert.deepEqual(t.shown(), ['vjump'], '重画后照样收着');
  // 再开：勾选跟着变；↑ 绕到最后一项，Esc 关、焦点回 ⋯
  t.press('Enter');
  const items2 = doc.getElementById('cm-pop').querySelectorAll('.lp-mi');
  assert.equal(items2[1].getAttribute('aria-checked'), 'true', '菜单里源码打勾');
  assert.equal(items2[0].getAttribute('aria-checked'), 'false');
  t.press('ArrowUp');
  assert.equal(doc.activeElement, items2[items2.length - 1], '↑ 从第一项绕到最后一项');
  t.press('Tab');
  assert.equal(doc.activeElement, items2[items2.length - 1], 'Tab 不把焦点带出菜单');
  t.press('Escape');
  assert.equal(doc.getElementById('cm-pop').hidden, true);
  assert.equal(doc.activeElement, t.more());
  // 「复制文件内容」走原按钮的处理：这个文件还没读到内容，提示和点原按钮一样
  t.press('Enter'); t.press('ArrowDown'); t.press('ArrowDown');
  assert.equal(doc.activeElement.textContent, '复制文件内容');
  t.press('Enter');
  assert.deepEqual([...t.h.notices.at(-1)], ['不是文本文件，复制不了内容', 'err']);
  // 再窄：「看改动」也收进去，菜单里点它和原按钮一样跳去「更改」
  t.resize(200);
  t.more().focus(); t.press('Enter');
  const jump = t.MN.L[0].findIndex((x) => x.label === '看改动');
  assert.ok(jump >= 0, '看改动进了菜单');
  t.h.ctx.document.getElementById('cm-pop').querySelectorAll('.lp-mi')[jump].click();
  assert.equal(t.CM.tab, 'changes', '跳到「更改」标签');
  assert.equal(t.CM.view.want, PATH);
  t.paintSide(); // 真窗口里 paintPanels 接着重画侧面板；测试没有顶栏，手动补这一下
  assert.equal(t.bar(), null);
  assert.equal(t.ros.at(-1).disconnected, true, '离开「文件」标签就不再盯工具条');
});

test('A3 样式只写在本单分段里：hidden 真藏、小点用强调色、无动画无光晕', () => {
  const css = source('loop/loop.css');
  const a = css.indexOf('/* -- 第 2 批 · A3 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · A3 结束 -- */');
  assert.ok(a > 0 && b > a, '应有 A3 分段');
  const seg = css.slice(a, b);
  assert.match(seg, /\.cm-pvbar \[hidden\]\s*\{\s*display:\s*none !important;/);
  assert.match(seg, /\[data-cm="f-more"\]\[data-dot="1"\]::after\s*\{[^}]*background:\s*var\(--lp-accent\)/);
  assert.doesNotMatch(seg, /animation|transition|keyframes|box-shadow|backdrop-filter/, '小点不动、不发光');
  assert.doesNotMatch(css.slice(0, a) + css.slice(b), /data-dot="1"/, '别的分段里没有 A3 的样式');
  // 落点的原样式没动
  assert.match(css, /\.cm-pvbar \{ display: flex; align-items: center; gap: 6px; padding: 8px 10px;/);
});
