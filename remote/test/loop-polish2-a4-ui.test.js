'use strict';
// 第 2 批 A4（ML5）：手机上下拉到位才刷新进展。
// 按真实触摸顺序重放：touchstart 落在滚动区里的卡片上，冒泡到 document；touchmove / touchend 由 document 上临时挂的监听接住。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, deferred, source } = require('./helpers/loop-window.js');

// ---- 一个够用的小 DOM：类名、属性、:not()、closest、冒泡 ----
function matchOne(el, sel) {
  let s = sel.trim();
  const nots = [];
  s = s.replace(/:not\(([^)]+)\)/g, (_, inner) => { nots.push(inner); return ''; });
  if (nots.some((n) => matchOne(el, n))) return false;
  const attrs = [];
  s = s.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, k, v) => { attrs.push([k, v]); return ''; });
  const classes = [];
  s = s.replace(/\.([A-Za-z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  let id = '';
  s = s.replace(/#([A-Za-z0-9_-]+)/g, (_, i) => { id = i; return ''; });
  const tag = s.trim().toUpperCase();
  if (tag && el.tagName !== tag) return false;
  if (id && el.id !== id) return false;
  if (!classes.every((c) => el.classList.contains(c))) return false;
  return attrs.every(([k, v]) => {
    const got = el.getAttribute(k);
    return v === undefined ? got !== null : got === v;
  });
}
const matches = (el, sel) => sel.split(',').some((part) => matchOne(el, part));

function node(tag, cls = '') {
  const set = new Set(cls.split(/\s+/).filter(Boolean));
  const attrs = new Map();
  const style = new Map();
  const listeners = {};
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    dataset: {},
    hidden: false,
    isConnected: false,
    parentNode: null,
    children: [],
    textContent: '',
    scrollTop: 0,
    rectTop: 0,
    _l: listeners,
    classList: {
      add: (...ks) => ks.forEach((k) => set.add(k)),
      remove: (...ks) => ks.forEach((k) => set.delete(k)),
      contains: (k) => set.has(k),
      toggle: (k, force) => { const on = force === undefined ? !set.has(k) : Boolean(force); if (on) set.add(k); else set.delete(k); return on; },
    },
    style: {
      setProperty: (k, v) => style.set(k, String(v)),
      removeProperty: (k) => style.delete(k),
      getPropertyValue: (k) => style.get(k) || '',
    },
    get className() { return [...set].join(' '); },
    set className(v) { set.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'id') el.id = String(v);
      if (k.startsWith('data-')) el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    },
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const v = el.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
        return v === undefined ? null : String(v);
      }
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = el;
        const mark = (x, on) => { x.isConnected = on; x.children.forEach((c) => mark(c, on)); };
        mark(n, el.isConnected);
        el.children.push(n);
      }
    },
    closest(sel) {
      for (let cur = el; cur && cur.tagName; cur = cur.parentNode) if (matches(cur, sel)) return cur;
      return null;
    },
    querySelector(sel) {
      for (const c of el.children) {
        if (matches(c, sel)) return c;
        const deep = c.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => n.children.forEach((c) => { if (matches(c, sel)) out.push(c); walk(c); });
      walk(el);
      return out;
    },
    contains(t) { for (let cur = t; cur; cur = cur.parentNode) if (cur === el) return true; return false; },
    getBoundingClientRect: () => ({ top: el.rectTop, left: 0, right: 390, bottom: el.rectTop + 600, width: 390, height: 600 }),
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { const L = listeners[type] || []; const i = L.indexOf(fn); if (i >= 0) L.splice(i, 1); },
    focus() {},
  };
  return el;
}

function env({ narrow = true, mode = 'home' } = {}) {
  const mq = { matches: narrow, addEventListener() {} };
  const h = fixture({ matchMedia: () => mq, innerWidth: narrow ? 390 : 1280, innerHeight: 800, Element: class {}, LPT: { mode } });
  const doc = h.ctx.document;
  const html = node('html');
  html.dataset.app = 'flow';
  html.hasAttribute = (k) => k === 'data-loop';
  doc.documentElement = html;
  doc.createElement = (tag) => node(tag);
  doc.body = node('body');
  doc.body.isConnected = true;
  doc.removeEventListener = (type, fn) => {
    const L = h.events[type] || [];
    const i = L.indexOf(fn);
    if (i >= 0) L.splice(i, 1);
  };
  // 两个现成拉取函数换成会记账的替身：看下拉到底调没调它们、调了几次
  const calls = { flow: 0, fw: 0 };
  const waits = [];
  h.ctx.FL = { loadError: '' };
  h.ctx.loadFlow = () => { calls.flow++; const d = deferred(); waits.push(d); return d.promise; };
  h.ctx.fwLoad = async () => { calls.fw++; };
  const phone = h.load('phone', 'ST, PTR, PTR_LINE, PTR_TEXT, syncNarrow');

  // 手机首屏：#lp-pg > .lp-ph > .lp-ph-scroll > 卡片（卡片里有右滑批准的滑轨）
  const pg = node('div'); pg.id = 'lp-pg';
  const ph = node('div', 'lp-ph');
  const sc = node('div', 'lp-ph-scroll');
  sc.rectTop = 52;
  const card = node('div', 'lp-ph-card');
  const slide = node('div', 'lp-slide');
  slide.setAttribute('data-lp-slide', '1');
  card.append(slide);
  sc.append(card);
  ph.append(sc);
  pg.append(ph);
  doc.body.append(pg);

  const fire = (target, type, ev = {}) => {
    const e = { type, target, cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
    for (let cur = target; cur; cur = cur.parentNode) (cur._l?.[type] || []).slice().forEach((fn) => fn(e));
    (h.events[type] || []).slice().forEach((fn) => fn(e));
    return e;
  };
  const pt = (y, x = 120, id = 7) => ({ identifier: id, clientX: x, clientY: y });
  const touch = {
    start: (el, y, x, id) => fire(el, 'touchstart', { touches: [pt(y, x, id)], changedTouches: [pt(y, x, id)] }),
    move: (el, y, x, id) => fire(el, 'touchmove', { touches: [pt(y, x, id)], changedTouches: [pt(y, x, id)] }),
    end: (el, y, x, id) => fire(el, 'touchend', { touches: [], changedTouches: [pt(y, x, id)] }),
    cancel: (el, y, x, id) => fire(el, 'touchcancel', { touches: [], changedTouches: [pt(y, x, id)] }),
  };
  // 一整次下拉：从 y=100 起，分几步拉到 y=100+dy
  const pull = (el, dy, x = 120) => {
    touch.start(el, 100, x);
    const moves = [];
    for (const f of [0.2, 0.5, 0.8, 1]) moves.push(touch.move(el, 100 + dy * f, x));
    return moves;
  };
  const ptr = () => doc.body.children.find((c) => c.id === 'lp-ptr') || null;
  const ptrText = () => ptr()?.querySelector('.lp-ptr-t')?.textContent || '';
  const timer = (ms) => [...h.timers.entries()].find(([, t]) => t.ms === ms);
  const fireTimer = (ms) => { const hit = timer(ms); assert.ok(hit, `应有 ${ms}ms 的定时器`); h.timers.delete(hit[0]); hit[1].fn(); };
  const docMoveListeners = () => (h.events.touchmove || []).length;
  return { h, mq, phone, calls, waits, html, pg, sc, card, slide, touch, pull, ptr, ptrText, timer, fireTimer, docMoveListeners };
}
const flush = () => new Promise((r) => setImmediate(r));

test('没拉到线就松手：显示「下拉刷新」，松手收起，不发请求', () => {
  const t = env();
  const before = t.docMoveListeners();
  const moves = t.pull(t.card, 60); // 指示条只下移 30px，没到线
  assert.ok(moves.every((e) => e.defaultPrevented), '接管后要拦住浏览器自带下拉刷新');
  assert.equal(t.ptr().hidden, false);
  assert.equal(t.ptr().dataset.state, 'pull');
  assert.equal(t.ptrText(), '下拉刷新');
  assert.equal(t.ptr().dataset.drag, '1', '拖动中跟手，不走过渡');
  assert.equal(t.ptr().style.getPropertyValue('--lp-ptr-top'), '52px', '指示条贴在滚动区顶上');
  t.touch.end(t.card, 160);
  assert.equal(t.ptr().hidden, true);
  assert.deepEqual(t.calls, { flow: 0, fw: 0 });
  assert.equal(t.docMoveListeners(), before, '松手后摘掉临时挂的 touchmove');
});

test('拉过线变「松手刷新」，往回推到线下再松手也算取消', () => {
  const t = env();
  t.pull(t.card, 140);
  assert.equal(t.ptr().dataset.state, 'ready');
  assert.equal(t.ptrText(), '松手刷新');
  t.touch.move(t.card, 150); // 推回去：只剩 25px
  assert.equal(t.ptr().dataset.state, 'pull');
  t.touch.end(t.card, 150);
  assert.equal(t.calls.flow, 0);
  assert.equal(t.ptr().hidden, true);
});

test('过线松手：复用 loadFlow + fwLoad 拉一次，刷新中再拉不重复发，回来后显示「已更新」再收起', async () => {
  const t = env();
  t.pull(t.card, 140);
  t.touch.end(t.card, 240);
  assert.deepEqual(t.calls, { flow: 1, fw: 1 }, '和首屏「刷新」按钮、切回前台补拉同一套');
  assert.equal(t.phone.PTR.busy, true);
  assert.equal(t.ptrText(), '正在刷新…');
  assert.equal(t.ptr().hidden, false);
  assert.equal(t.ptr().dataset.drag, '', '松手后用过渡回到停靠位');

  // 刷新还没回来，又拉一次过线松手：不发第二次
  const again = t.pull(t.card, 160);
  assert.ok(again.every((e) => e.defaultPrevented));
  assert.equal(t.ptrText(), '正在刷新…');
  t.touch.end(t.card, 260);
  assert.deepEqual(t.calls, { flow: 1, fw: 1 });
  assert.equal(t.ptr().hidden, false);

  t.waits[0].resolve();
  await flush();
  assert.equal(t.phone.PTR.busy, false);
  assert.equal(t.ptr().dataset.state, 'done');
  assert.equal(t.ptrText(), '已更新');
  assert.equal(t.timer(40e3), undefined, '超时兜底的定时器要清掉');
  assert.equal(t.h.notices.length, 0);
  t.fireTimer(700);
  assert.equal(t.ptr().hidden, true);

  // 收场后再拉，正常发下一次
  t.pull(t.card, 140);
  t.touch.end(t.card, 240);
  assert.equal(t.calls.flow, 2);
});

test('拉取失败：指示条说没刷新成功并弹提示，不卡在加载态，之后能再拉', async () => {
  const t = env();
  t.pull(t.card, 140);
  t.touch.end(t.card, 240);
  t.h.ctx.FL.loadError = '连不上电脑';
  t.waits[0].resolve();
  await flush();
  assert.equal(t.phone.PTR.busy, false);
  assert.equal(t.ptr().dataset.state, 'fail');
  assert.equal(t.ptrText(), '没刷新成功');
  assert.deepEqual(t.h.notices.at(-1), ['刷新失败：连不上电脑', 'err']);
  t.fireTimer(2000);
  assert.equal(t.ptr().hidden, true);

  t.h.ctx.FL.loadError = '';
  t.pull(t.card, 140);
  t.touch.end(t.card, 240);
  assert.equal(t.calls.flow, 2);
});

test('一直没回应：40 秒兜底收场报失败，不一直转', async () => {
  const t = env();
  t.pull(t.card, 140);
  t.touch.end(t.card, 240);
  t.fireTimer(40e3);
  await flush();
  assert.equal(t.phone.PTR.busy, false);
  assert.equal(t.ptr().dataset.state, 'fail');
  assert.match(t.h.notices.at(-1)[0], /^刷新失败：等太久没有回应/);
});

test('不接管的情况：内容不在顶部、往上推、横着划、按在滑轨上、两根手指、touchcancel', () => {
  const t = env();
  // 内容已经往下滚了一段：正常滚动，不拦
  t.sc.scrollTop = 30;
  let moves = t.pull(t.card, 140);
  assert.ok(moves.every((e) => !e.defaultPrevented));
  t.touch.end(t.card, 240);
  t.sc.scrollTop = 0;

  // 在顶部往上推（看下面的内容）
  t.touch.start(t.card, 300);
  const up = t.touch.move(t.card, 260);
  assert.equal(up.defaultPrevented, false);
  assert.equal(t.touch.move(t.card, 400).defaultPrevented, false, '第一下定了方向就不再接管这次手势');
  t.touch.end(t.card, 400);

  // 横着划（比如右滑批准、横滚的代码块）
  t.touch.start(t.card, 100, 40);
  assert.equal(t.touch.move(t.card, 110, 120).defaultPrevented, false);
  t.touch.end(t.card, 110, 120);

  // 按在右滑批准的滑轨上：完全不管
  moves = t.pull(t.slide, 140);
  assert.ok(moves.every((e) => !e.defaultPrevented));
  t.touch.end(t.slide, 240);

  // 两根手指
  t.h.events.touchstart.forEach((fn) => fn({ target: t.card, touches: [{ identifier: 1, clientX: 0, clientY: 100 }, { identifier: 2, clientX: 50, clientY: 100 }], changedTouches: [] }));
  assert.equal(t.touch.move(t.card, 240, 120, 1).defaultPrevented, false);

  // 过了线但系统打断（来电、弹窗）：取消
  t.pull(t.card, 140);
  t.touch.cancel(t.card, 240);
  assert.equal(t.ptr().hidden, true);

  assert.deepEqual(t.calls, { flow: 0, fw: 0 });
});

test('松开的是另一根手指：不算松手', () => {
  const t = env();
  t.pull(t.card, 140);
  t.touch.end(t.card, 240, 120, 99);
  assert.equal(t.calls.flow, 0);
  assert.equal(t.ptr().dataset.state, 'ready');
  t.touch.end(t.card, 240);
  assert.equal(t.calls.flow, 1);
});

test('宽屏不出现：同样的手势既不拦也不建指示条', () => {
  const t = env({ narrow: false });
  assert.equal(t.html.classList.contains('lp-narrow'), false);
  const moves = t.pull(t.card, 160);
  t.touch.end(t.card, 260);
  assert.ok(moves.every((e) => !e.defaultPrevented));
  assert.equal(t.ptr(), null);
  assert.deepEqual(t.calls, { flow: 0, fw: 0 });
});

test('单子进展页也能拉；新任务首屏、主控对话不接管', async () => {
  const t = env({ mode: 'task' });
  const pad = node('div', 'lp-pad');
  const msg = node('div', 'lp-msg');
  pad.append(msg);
  t.pg.append(pad);
  t.pull(msg, 140);
  t.touch.end(msg, 240);
  assert.equal(t.calls.flow, 1);
  t.waits[0].resolve();
  await flush();

  const newPad = node('div', 'lp-pad lp-newpad');
  const hello = node('div', 'lp-hello');
  newPad.append(hello);
  t.pg.append(newPad);
  assert.ok(t.pull(hello, 140).every((e) => !e.defaultPrevented));
  t.touch.end(hello, 240);

  t.h.ctx.LPT.mode = 'chat';
  assert.ok(t.pull(msg, 140).every((e) => !e.defaultPrevented));
  t.touch.end(msg, 240);

  // 在单子页时首屏卡片流不在了，按到旧节点也不接管
  t.h.ctx.LPT.mode = 'task';
  assert.ok(t.pull(t.card, 140).every((e) => !e.defaultPrevented));
  t.touch.end(t.card, 240);
  assert.equal(t.calls.flow, 1);
});

test('拉到一半转成宽屏：收起指示条，松手不发请求', () => {
  const t = env();
  t.pull(t.card, 140);
  t.h.ctx.innerWidth = 1280;
  t.h.ctx.LPT.openNew = () => { t.h.ctx.LPT.mode = 'new'; }; // 首屏在宽屏下会切回新任务页
  t.mq.matches = false;
  t.h.events.resize.forEach((fn) => fn());
  assert.equal(t.ptr().hidden, true);
  t.touch.end(t.card, 240);
  assert.equal(t.calls.flow, 0);
});

test('源码约束：复用现成拉取函数、不自己发请求；样式只写在 A4 段并挡住浏览器自带下拉刷新', () => {
  const js = source('loop/loop-phone.js');
  const a = js.indexOf('// ---- 下拉刷新（第 2 批 A4 / ML5）');
  const b = js.indexOf('// ---- 系统返回键（E2）');
  assert.ok(a > 0 && b > a);
  const part = js.slice(a, b);
  assert.doesNotMatch(part, /\bvps\(|\bapi\(|fetch\(|innerHTML/);
  assert.match(part, /loadFlow\(\)/);
  assert.match(part, /fwLoad\(\)/);
  // 首屏「刷新」按钮走的也是这两个（fwLoad 在 loop-phone.js，loadFlow 在 loop-shell.js 的 data-lp="refresh"）
  assert.match(js, /lp-ph-ref[\s\S]{0,80}fwLoad\(\)/);
  assert.match(source('loop/loop-shell.js'), /dataset\.lp === 'refresh'\) return loadFlow\(\)/);

  const css = source('loop/loop-phone.css');
  const s = css.indexOf('/* -- 第 2 批 · A4 开始 -- */');
  const e = css.indexOf('/* -- 第 2 批 · A4 结束 -- */');
  assert.ok(s > 0 && e > s);
  const sec = css.slice(s, e).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(sec, /html\.lp-narrow \.lp-ph-scroll,\s*html\.lp-narrow \.lp-pad:not\(\.lp-newpad\)\s*\{\s*overscroll-behavior-y:\s*contain/);
  assert.match(sec, /prefers-reduced-motion:\s*reduce[\s\S]*transition:\s*none/);
  for (const m of sec.matchAll(/transition:\s*([^;]+);/g)) {
    for (const ms of m[1].matchAll(/(\d+)ms/g)) assert.ok(Number(ms[1]) <= 200, '动效不超过 200ms');
  }
  assert.doesNotMatch(sec, /box-shadow|backdrop-filter/, '不加重投影、毛玻璃');
});

test('下拉刷新：借「刷新」按钮让手机壳作废缓存；电脑没连上先重查，还是不行就报失败，不说「已更新」', async () => {
  const t = env(); let told = 0, checks = 0;
  const ref = node('button', 'lp-ph-ref'); ref.dispatchEvent = (e) => { told++; assert.equal(e.type, 'click'); assert.equal(e.bubbles, false, '冒泡会再触发一遍读取'); };
  t.sc.append(ref);
  t.h.ctx.document.querySelector = (sel) => (sel === '.lp-ph-ref' ? ref : null);
  t.h.ctx.Event = class { constructor(type, o) { this.type = type; this.bubbles = Boolean(o?.bubbles); } };
  t.h.ctx.S.ready = false; t.h.ctx.refreshState = async () => { checks++; };
  t.pull(t.card, 140); t.touch.end(t.card, 240); await flush(); await flush();
  assert.equal(told, 1); assert.equal(checks, 1); assert.equal(t.calls.flow, 0);
  assert.equal(t.ptr().dataset.state, 'fail'); assert.match(t.h.notices.at(-1)[0], /刷新失败：电脑没连上/);
  t.h.ctx.refreshState = async () => { t.h.ctx.S.ready = true; };
  t.pull(t.card, 140); t.touch.end(t.card, 240); await flush();
  assert.equal(t.calls.flow, 1, '重新连上就接着读');
});
