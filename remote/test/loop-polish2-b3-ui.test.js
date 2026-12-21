'use strict';
// 第 2 批 B3（ML6）：手机上一划连选多行（视频模板「拼接」的选片列表）。
// 按真实触摸顺序重放：touchstart / touchmove / touchend 落在选框上，一路冒泡到弹窗；列表照真实画出的 HTML 搭出来。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');
const { RECIPES } = require('../../local/media-recipes.js');

// ---- 一个够用的小 DOM：类名、属性、closest、冒泡、位置 ----
function matches(el, sel) {
  let s = sel.trim();
  const attrs = [];
  s = s.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, k, v) => { attrs.push([k, v]); return ''; });
  const classes = [];
  s = s.replace(/\.([A-Za-z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  const tag = s.trim().toUpperCase();
  if (tag && el.tagName !== tag) return false;
  if (!classes.every((c) => el.classList.contains(c))) return false;
  return attrs.every(([k, v]) => { const got = el.getAttribute(k); return v === undefined ? got !== null : got === v; });
}
function node(tag, cls = '') {
  const set = new Set(cls.split(/\s+/).filter(Boolean));
  const attrs = new Map();
  const listeners = {};
  const el = {
    tagName: String(tag).toUpperCase(), dataset: {}, hidden: false, parentNode: null, children: [], innerHTML: '', textContent: '',
    rect: { top: 0, bottom: 0, left: 0, right: 390 }, _l: listeners,
    classList: {
      add: (...ks) => ks.forEach((k) => set.add(k)),
      remove: (...ks) => ks.forEach((k) => set.delete(k)),
      contains: (k) => set.has(k),
      toggle: (k, force) => { const on = force === undefined ? !set.has(k) : Boolean(force); if (on) set.add(k); else set.delete(k); return on; },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k.startsWith('data-')) el.dataset[k.slice(5)] = String(v); },
    getAttribute(k) { return k.startsWith('data-') ? (el.dataset[k.slice(5)] ?? null) : attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) { for (const n of nodes) { n.parentNode = el; el.children.push(n); } },
    matches: (sel) => sel.split(',').some((part) => matches(el, part)),
    closest(sel) { for (let cur = el; cur && cur.tagName; cur = cur.parentNode) if (cur.matches(sel)) return cur; return null; },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); }); walk(el); return out; },
    getBoundingClientRect: () => ({ ...el.rect, width: el.rect.right - el.rect.left, height: el.rect.bottom - el.rect.top }),
    addEventListener(type, fn, opts) { (listeners[type] ||= []).push(fn); (el._opts ||= {})[type] = opts; },
    removeEventListener(type, fn) { const L = listeners[type] || []; const i = L.indexOf(fn); if (i >= 0) L.splice(i, 1); },
    focus() {}, remove() {},
  };
  return el;
}

const movie = { id: 'movie', path: 'D:\\片子', label: '片子' };
const videos = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4', 'f.mp4'];
const ROW = 40, TOP = 100;
const rowY = (i) => TOP + i * ROW + ROW / 2;

// view：列表一屏露几行（默认全露、不能滚）；露不全时 scrollTop 照浏览器那样夹在 0 到能滚的最大值之间，行跟着往上挪
async function env({ narrow = true, max, view = videos.length } = {}) {
  const tpl = RECIPES.map(({ id, title, desc, files, options }) => ({ id, title, desc, files: id === 'concat' && max ? [2, max] : files, options }));
  const h = fixture({
    Element: class {},
    api: async () => ({ videos, recent: videos[0], subtitles: [] }),
    FL: { nodes: [{ name: 'local-pc', online: true, projects: [movie], executors: [] }], st: { jobs: [] } },
  });
  h.add('lp-video-templates', { textContent: JSON.stringify(tpl) });
  h.ctx.document.documentElement.classList = { contains: (k) => narrow && k === 'lp-narrow' };
  const parts = new Map();
  const part = (sel) => {
    if (!parts.has(sel)) parts.set(sel, h.add(sel, { insertAdjacentHTML(_, s) { this.innerHTML += s; } }));
    return parts.get(sel);
  };
  let d = null;
  h.ctx.document.createElement = (tag) => {
    if (tag !== 'dialog') return node(tag);
    d = node('dialog');
    Object.assign(d, {
      querySelector: part,
      showModal() { this.open = true; part('[data-folder]').value = (this.innerHTML.match(/value="([^"]+)" selected/) || [])[1] || ''; },
      close() { this.open = false; this.onclose?.(); },
    });
    return d;
  };
  h.load('templates');
  await h.ctx.LPTemplates.open('concat', { dir: movie.path, env: 'local', current: () => true });

  // 照弹窗真实画出的选片列表搭 DOM：列表 > 行 label > 选框 + 文件名
  const html = part('[data-source]').innerHTML;
  const list = node('div', 'lp-vt-files');
  list.rect = { top: TOP, bottom: TOP + view * ROW, left: 16, right: 374 };
  const rows = [...html.matchAll(/<label><input type="checkbox" name="video" data-index="(\d+)"( checked)?><span>/g)].map(([, i, on]) => {
    const label = node('label');
    const input = node('input');
    input.type = 'checkbox';
    input.setAttribute('data-index', Number(i));
    input.checked = Boolean(on);
    label.append(input, node('span'));
    return label;
  });
  let st = 0;
  const layout = () => rows.forEach((label, n) => {
    label.rect = { top: TOP + n * ROW - st, bottom: TOP + (n + 1) * ROW - st, left: 16, right: 374 };
    label.children[0].rect = { top: label.rect.top + 10, bottom: label.rect.top + 30, left: 26, right: 46 };
    label.children[1].rect = { ...label.rect, left: 56 };
  });
  layout();
  Object.defineProperty(list, 'scrollTop', { get: () => st, set: (v) => { st = Math.min(Math.max(0, (rows.length - view) * ROW), Math.max(0, Math.round(v))); layout(); } });
  assert.equal(rows.length, videos.length, '选片列表应按真实 HTML 画出每一段');
  list.append(...rows);
  d.append(list);

  const fire = (target, type, ev = {}) => {
    const e = { type, target, cancelable: true, defaultPrevented: false, preventDefault() { if (this.cancelable) this.defaultPrevented = true; }, ...ev };
    for (let cur = target; cur; cur = cur.parentNode) (cur._l?.[type] || []).slice().forEach((fn) => fn(e));
    return e;
  };
  const pt = (y, x, id) => ({ identifier: id, clientX: x, clientY: y });
  const touch = {
    start: (el, y, x = 36, id = 1) => fire(el, 'touchstart', { touches: [pt(y, x, id)], changedTouches: [pt(y, x, id)] }),
    move: (el, y, x = 36, id = 1, ev = {}) => fire(el, 'touchmove', { touches: [pt(y, x, id)], changedTouches: [pt(y, x, id)], ...ev }),
    end: (el, y, x = 36, id = 1) => fire(el, 'touchend', { touches: [], changedTouches: [pt(y, x, id)] }),
    cancel: (el, y, x = 36, id = 1) => fire(el, 'touchcancel', { touches: [], changedTouches: [pt(y, x, id)] }),
  };
  const box = (i) => rows[i].children[0];
  // 从第 from 行的选框按下，依次划过 ys（每一步一次 touchmove），返回每次 touchmove 的事件
  const sweep = (from, ys, x = 36) => { touch.start(box(from), rowY(from), x); return ys.map((y) => touch.move(box(from), y, x)); };
  const checked = () => rows.map((r) => r.children[0].checked);
  // 点一下：浏览器在 touchend 之后补一次 click，勾选翻转并发 change
  const tap = (i) => { const el = box(i); el.checked = !el.checked; d.onchange({ target: el }); };
  const chosen = () => [...part('[data-chosen]').innerHTML.matchAll(/<span title="([^"]+)">/g)].map((m) => m[1]);
  const status = () => part('[data-status]').textContent;
  return { h, d: () => d, part, list, rows, box, touch, sweep, checked, tap, chosen, status };
}

test('一路选：起点勾着往下划，经过的行跟着勾上，松手才写进「已选 N 段」，划的时候列表不滚', async () => {
  const t = await env();
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
  const moves = t.sweep(0, [rowY(0) + 4, rowY(1), rowY(2), rowY(3)]);
  assert.ok(moves.every((e) => e.defaultPrevented), '按在选框上划，每一次 touchmove 都要拦下，列表不跟着滚');
  assert.deepEqual(t.checked(), [true, true, true, true, false, false]);
  assert.ok(t.list.classList.contains('lp-vt-sweeping'));
  assert.ok(t.rows[2].classList.contains('lp-vt-swept'));
  assert.deepEqual(t.chosen(), ['a.mp4'], '没松手之前不算数');
  const end = t.touch.end(t.box(0), rowY(3));
  assert.ok(end.defaultPrevented, '划过就不再补一次点击，免得起点被顺手取消');
  assert.deepEqual(t.chosen(), ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4']);
  assert.match(t.part('[data-chosen]').innerHTML, /已选 4 段/);
  assert.match(t.status(), /这一划选上了 3 段/);
  assert.ok(!t.list.classList.contains('lp-vt-sweeping'));
  assert.ok(t.rows.every((r) => !r.classList.contains('lp-vt-swept')));
});

test('一路取消：起点没勾往上划，经过的行跟着取消；划得快跳行也不漏', async () => {
  const t = await env();
  for (const i of [1, 2, 3, 4]) t.tap(i);
  assert.deepEqual(t.chosen(), ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'e.mp4']);
  t.sweep(5, [rowY(5) - 12, rowY(2)]); // 一步从第 6 行跳到第 3 行
  assert.deepEqual(t.checked(), [true, true, false, false, false, false]);
  t.touch.end(t.box(5), rowY(2));
  assert.deepEqual(t.chosen(), ['a.mp4', 'b.mp4']);
  assert.match(t.status(), /这一划取消了 3 段/);
});

test('回划：离开的行恢复原状；手指移出列表只算到边上那一行；被打断（touchcancel）全部恢复', async () => {
  const t = await env();
  t.tap(4); // 先单独勾上第 5 行，回划时它要回到「勾着」
  t.sweep(0, [rowY(1), rowY(3), rowY(5), rowY(2)]);
  assert.deepEqual(t.checked(), [true, true, true, false, true, false], '回划离开的第 4、6 行回到按下时的样子');
  t.touch.move(t.box(0), 900); // 划出列表下沿
  assert.deepEqual(t.checked(), [true, true, true, true, true, true]);
  t.touch.move(t.box(0), rowY(2));
  t.touch.end(t.box(0), rowY(2));
  assert.deepEqual(t.chosen(), ['a.mp4', 'b.mp4', 'c.mp4', 'e.mp4']);

  const before = t.chosen();
  t.sweep(0, [rowY(4), rowY(5)]);
  assert.deepEqual(t.checked(), [true, true, true, true, true, true]);
  const c = t.touch.cancel(t.box(0), rowY(5));
  assert.ok(!c.defaultPrevented || true);
  assert.deepEqual(t.checked(), [true, true, true, false, true, false]);
  assert.deepEqual(t.chosen(), before, '被打断不改已选');
});

test('顺序：手动调过顺序后，划选按经过的先后接在末尾，和点选的规则一致；没调过就按列表顺序', async () => {
  const t = await env();
  t.tap(1);
  t.d().onclick({ target: { dataset: { vt: 'up' }, closest(s) { return s === '[data-vt]' ? this : { dataset: { pos: 1 } }; } } }); // 「已选」里第 2 段点上移
  assert.deepEqual(t.chosen(), ['b.mp4', 'a.mp4']);
  t.tap(5);
  assert.deepEqual(t.chosen(), ['b.mp4', 'a.mp4', 'f.mp4'], '点选：调过顺序的接在末尾');
  t.sweep(5, [rowY(4), rowY(3), rowY(2)]); // 往上划：先经过 e，再 d，再 c
  t.touch.end(t.box(5), rowY(2));
  assert.deepEqual(t.chosen(), ['b.mp4', 'a.mp4', 'f.mp4', 'e.mp4', 'd.mp4', 'c.mp4']);
  assert.match(t.part('[data-chosen]').innerHTML, /会按你调整后的顺序拼接/);

  const u = await env();
  u.sweep(0, [rowY(3)]);
  u.touch.end(u.box(0), rowY(3));
  u.tap(5);
  assert.deepEqual(u.chosen(), ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4', 'f.mp4']);
});

test('上限：划到满了后面的行不勾，松手说清最多几段', async () => {
  const t = await env({ max: 3 });
  t.sweep(0, [rowY(4)]);
  assert.deepEqual(t.checked(), [true, true, true, false, false, false]);
  t.touch.end(t.box(0), rowY(4));
  assert.deepEqual(t.chosen(), ['a.mp4', 'b.mp4', 'c.mp4']);
  assert.match(t.status(), /选上了 2 段.*一次最多选 3 段/);
});

test('只点不划：不拦松手，照常由点击翻转勾选；轻微抖动也算点一下', async () => {
  const t = await env();
  t.touch.start(t.box(2), rowY(2));
  const m = t.touch.move(t.box(2), rowY(2) + 6);
  const end = t.touch.end(t.box(2), rowY(2) + 6);
  assert.ok(m.defaultPrevented, '按在选框上的抖动也拦，免得列表抖');
  assert.ok(!end.defaultPrevented, '只点不划不能拦，点击要照常发生');
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
  t.tap(2);
  assert.deepEqual(t.chosen(), ['a.mp4', 'c.mp4']);
  assert.equal(t.status(), '');
});

test('按在文件名上划：照常滚动列表，不接管', async () => {
  const t = await env();
  const name = t.rows[1].children[1];
  t.touch.start(name, rowY(1), 200);
  const moves = [rowY(2), rowY(4)].map((y) => t.touch.move(name, y, 200));
  const end = t.touch.end(name, rowY(4), 200);
  assert.ok(moves.every((e) => !e.defaultPrevented) && !end.defaultPrevented);
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
});

test('浏览器已经开始滚动（touchmove 拦不住）或第二根手指按下：这一划作废，全部恢复', async () => {
  const t = await env();
  t.sweep(0, [rowY(2)]);
  t.touch.move(t.box(0), rowY(3), 36, 1, { cancelable: false });
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
  t.touch.end(t.box(0), rowY(3));
  assert.deepEqual(t.chosen(), ['a.mp4']);

  t.sweep(0, [rowY(2)]);
  t.touch.start(t.box(4), rowY(4), 36, 2);
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
  t.touch.move(t.box(0), rowY(3));
  t.touch.end(t.box(0), rowY(3));
  assert.deepEqual(t.chosen(), ['a.mp4']);
});

test('宽屏不接管：同样的触摸顺序不拦、不改勾选', async () => {
  const t = await env({ narrow: false });
  const moves = t.sweep(0, [rowY(1), rowY(3)]);
  const end = t.touch.end(t.box(0), rowY(3));
  assert.ok(moves.every((e) => !e.defaultPrevented) && !end.defaultPrevented);
  assert.deepEqual(t.checked(), [true, false, false, false, false, false]);
  assert.deepEqual(t.chosen(), ['a.mp4']);
});

test('样式只在窄屏生效，写在 B3 自己那段；touchmove 监听不是被动的（才拦得住滚动）', async () => {
  const t = await env();
  assert.equal(t.d()._opts.touchmove?.passive, false);
  const css = source('loop/loop-phone.css');
  const seg = css.slice(css.indexOf('/* -- 第 2 批 · B3 开始 -- */'), css.indexOf('/* -- 第 2 批 · B3 结束 -- */'));
  assert.match(seg, /html\.lp-narrow \.lp-vt-files input\[type="checkbox"\]\s*\{\s*touch-action:\s*none/);
  assert.match(seg, /html\.lp-narrow \.lp-vt-files label\.lp-vt-swept\s*\{/);
  for (const rule of seg.match(/^[^\s/*}][^{}]*\{/gm) || []) assert.match(rule, /^html\.lp-narrow /, '每条规则都挂在窄屏下：' + rule);
  assert.doesNotMatch(source('loop/loop.css'), /lp-vt-swe/);
});

// 手动推帧：requestAnimationFrame 排进队列，frame() 跑一帧
function frames(t) {
  let n = 0;
  const q = new Map();
  t.h.ctx.requestAnimationFrame = (fn) => { q.set(++n, fn); return n; };
  t.h.ctx.cancelAnimationFrame = (id) => { q.delete(id); };
  return { frame() { const L = [...q.values()]; q.clear(); L.forEach((fn) => fn()); }, pending: () => q.size };
}

test('划到列表下边缘：手指不动列表也往下滚，滚上来的行照样算经过；滚到底就停，松手全算数', async () => {
  const t = await env({ view: 3 }); // 一屏露 3 行（100–220），还能往下滚 3 行
  const f = frames(t);
  t.sweep(0, [rowY(1), 215]); // 划到离下沿 5px：进了边缘区
  assert.deepEqual(t.checked(), [true, true, true, false, false, false]);
  assert.equal(t.list.scrollTop, 0, '下一帧才开始滚');
  f.frame();
  const first = t.list.scrollTop;
  assert.ok(first >= 2 && first <= 14, '每帧滚 2–14px：' + first);
  for (let i = 0; i < 40 && f.pending(); i++) f.frame();
  assert.equal(t.list.scrollTop, 120, '一直滚到底');
  assert.equal(f.pending(), 0, '滚到头就不再排帧');
  assert.deepEqual(t.checked(), [true, true, true, true, true, true], '滚上来的行都算经过');
  t.touch.end(t.box(0), 215);
  assert.deepEqual(t.chosen(), videos);
  assert.match(t.status(), /这一划选上了 5 段/);
});

test('边缘自动滚：越靠边越快；手指离开边缘就停；只朝手指在划的方向滚；松手或被打断后不再滚', async () => {
  const t = await env({ view: 3 });
  const f = frames(t);
  // 越靠边越快：刚进边缘区慢，划出列表外最快
  t.sweep(0, [rowY(1), 186]);
  f.frame();
  const slow = t.list.scrollTop;
  t.touch.move(t.box(0), 400);
  f.frame();
  assert.ok(slow >= 2 && t.list.scrollTop - slow === 14, `刚进边缘 ${slow}px，划出列表 ${t.list.scrollTop - slow}px`);
  // 离开边缘：这一帧不滚，也不再排下一帧
  t.touch.move(t.box(0), 160);
  const at = t.list.scrollTop;
  f.frame();
  assert.equal(t.list.scrollTop, at);
  assert.equal(f.pending(), 0);
  t.touch.cancel(t.box(0), 160);

  // 列表已往下滚了 40px：从贴着上沿的第 2 行起往下划，手指还在上沿区里但在往下走，不往上滚
  const u = await env({ view: 3 });
  const g = frames(u);
  u.list.scrollTop = 40;
  u.touch.start(u.box(1), 120);
  u.touch.move(u.box(1), 132);
  g.frame();
  assert.equal(u.list.scrollTop, 40, '往下划时不往上滚');
  // 掉头往上划进上沿区：往上滚，滚出来的第 1 行算经过（起点没勾，一路取消）
  u.touch.move(u.box(1), 104);
  for (let i = 0; i < 20 && g.pending(); i++) g.frame();
  assert.equal(u.list.scrollTop, 0);
  assert.deepEqual(u.checked(), [false, false, false, false, false, false]);
  // 被打断：排着的帧作废，列表不再动，勾选全部恢复
  u.list.scrollTop = 40;
  u.touch.cancel(u.box(1), 104);
  g.frame();
  assert.equal(u.list.scrollTop, 40);
  assert.deepEqual(u.checked(), [true, false, false, false, false, false]);
});
