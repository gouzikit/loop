'use strict';
// 回环视觉（docs/acceptance/loop-look.md）：语法色在增删底色上看得清、夜墨四层分得开、行内差异和文件栏
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const jv = require('../../local/public/jobview.js');

const css = fs.readFileSync(path.join(__dirname, '..', '..', 'local', 'public', 'loop', 'loop.css'), 'utf8').replace(/\r\n/g, '\n');
const block = (head) => { const i = css.indexOf('\n' + head + ' {\n'); assert.ok(i >= 0, head); return css.slice(i, css.indexOf('\n}', i)); };
const vars = (s) => Object.fromEntries([...s.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})\b/g)].map((m) => [m[1], m[2]]));
const light = vars(block('html[data-loop]')), dark = { ...light, ...vars(block('html[data-loop][data-theme="dark"]')) };
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (top, pct, base) => top.map((v, i) => v * pct + base[i] * (1 - pct));
const lum = (c) => { const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
// 底色浓度直接从样式里读，改了样式这里跟着算
const tint = (sel) => { const i = css.indexOf(`html[data-loop] .fl-diff ${sel} { background: color-mix(in srgb, var(--`); assert.ok(i >= 0, sel); const m = /var\((--\w+)\) (\d+)%/.exec(css.slice(i, i + 200)); return [m[1], Number(m[2]) / 100]; };

for (const [name, V] of [['浅色', light], ['深色', dark]]) {
  test(`语法色和正文在普通行、增删行、改动字的底色上都 ≥ 4.5:1（${name}）`, () => {
    const card = rgb(V['--card']), low = [];
    const over = ([v, p], base) => mix(rgb(V[v]), p, base);
    const add = over(tint('.add'), card), del = over(tint('.del'), card);
    const grounds = { 普通行: card, 新增行: add, 删除行: del, 新增的字: over(tint('.add .wd'), add), 删除的字: over(tint('.del .wd'), del) };
    for (const [g, bg] of Object.entries(grounds)) for (const k of ['--syn-k', '--syn-s', '--syn-n', '--syn-f', g.endsWith('的字') ? '--text-2' : '--syn-c', '--text']) {
      const r = ratio(rgb(V[k]), bg); if (r < 4.5) low.push(`${g} ${k} ${r.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });
}

test('夜墨四层：外框、纸面、槽、卡片逐级变亮，说明字在每一层都看得清', () => {
  const L = ['--bg', '--panel', '--panel2', '--card'].map((k) => lum(rgb(dark[k])));
  for (let i = 1; i < L.length; i++) assert.ok(L[i] > L[i - 1], `第 ${i + 1} 层要比上一层亮`);
  for (const k of ['--bg', '--panel', '--panel2', '--card']) for (const t of ['--muted', '--quiet']) assert.ok(ratio(rgb(dark[t]), rgb(dark[k])) >= 4.5, `${t} 在 ${k} 上`);
});

test('扣环状态点：没完的开口、完成的闭合、出错的实心，不只靠颜色', () => {
  const rule = (c) => { const i = css.indexOf(`\n.lp-dot.${c} {`); assert.ok(i >= 0, c); return css.slice(i, css.indexOf('}', i)); };
  assert.match(rule('run'), /border-top-color/); assert.match(rule('wait'), /border-top-color: transparent/);
  assert.match(rule('queue'), /border-right-color/);
  for (const c of ['ok', 'new']) assert.doesNotMatch(rule(c), /border-(top|right|bottom|left)-color|background/);
  assert.match(rule('bad'), /background: var\(--bad\)/);
});

test('行内差异：只标改动的那几个字；差太多就不标；整行新增不标', () => {
  const rows = (body) => jv.jvDiffRows('diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,3 +1,3 @@\n' + body).rows;
  const cut = (R) => [...jv.jvWords(R)].map(([i, [a, b]]) => R[i].raw.slice(1).slice(a, b));
  assert.deepEqual(cut(rows('-const limit = 10;\n+const limit = 200;')), ['10', '200']);
  assert.deepEqual(cut(rows('-alpha\n+完全不同的一行')), []);
  assert.deepEqual(cut(rows(' a\n+const x = 1;')), []);
});

test('高亮加行内标记：转义不破，文字原样还能拼回去', () => {
  const line = 'const a = "<b>" + run(12); // 说明', h = jv.jvHl(line, 'a.js', [10, 15]);
  assert.match(h, /wd/);
  const back = h.replace(/<\/?i[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  assert.equal(back, line);
  assert.doesNotMatch(h, /<b>/);
});

test('文件记录带状态：新建、删除、改名、二进制', () => {
  const p = ['diff --git a/n.js b/n.js', 'new file mode 100644', '--- /dev/null', '+++ b/n.js', '@@ -0,0 +1 @@', '+a',
    'diff --git a/d.js b/d.js', 'deleted file mode 100644', '--- a/d.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-a',
    'diff --git a/o.js b/r.js', 'similarity index 100%', 'rename from o.js', 'rename to r.js',
    'diff --git a/y.bin b/y.bin', 'Binary files a/y.bin and b/y.bin differ'].join('\n');
  const f = jv.jvDiffRows(p).files;
  assert.deepEqual(f.map((x) => x.st), ['A', 'D', 'R', 'M']);
  assert.equal(f[2].from, 'o.js'); assert.equal(Boolean(f[3].bin), true);
});

test('深色分段控件：选中的那格和底槽分得开，字看得清', () => {
  const m = /data-theme="dark"\] :is\(\.fl-seg[^{]*\{ background: (#[0-9a-f]{6})/.exec(css); assert.ok(m);
  assert.ok(ratio(rgb(m[1]), rgb(dark['--panel2'])) >= 1.3); assert.ok(ratio(rgb(dark['--text']), rgb(m[1])) >= 7);
});
