'use strict';
// 界面打磨第 2 批 B1（借鉴书 DL8）：元信息平时紧凑，悬停 / 聚焦时展开。
// 落点核对（12-20）：
//   · 单子 / 主控对话标题行右边那串「项目 · 执行者 · 账号」：标题本来就优先（最多 60%），被挤的是这串字 → 做。
//   · 左栏任务行：默认宽度模型短签本来就不露、标题不挤；拉宽后短签最多 84px → 只加「悬停 / 聚焦放宽」。
//   · 看板卡片（board.js）：编号 / 优先级单独一行在标题上面，标题自己占一行，不挤 → 不改。
// 照第 1 批的教训按真实顺序走：打开单子 → 画标题行 → 每秒走表重画 → 换账号后重画；主控对话：读回对话 → 画 → 正在回复时重画。
// 悬停 / 聚焦本身是 CSS，假 DOM 里没有，就逐条核对样式段：哪些状态会展开、展开时动了什么、没动什么。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, source } = require('./helpers/loop-window.js');

// 把标签去掉剩下的字：读屏读到的就是这些（收起只是视觉上藏，字都还在）
const textOf = html => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const metaOf = html => {
  const m = html.match(/<div class="lp-meta[^"]*">([\s\S]*?)<\/div>/);
  assert.ok(m, '标题行里有元信息');
  return { cls: html.match(/<div class="(lp-meta[^"]*)">/)[1], html: m[1], text: textOf(m[1]) };
};

function task(extra = {}) {
  const h = fixture({ ACTS: {}, Element: class {}, fmtDay: String, vps: async () => ({}), ...extra });
  h.add('main'); h.add('page-flow'); h.ctx.document.hasFocus = () => true;
  h.run(source('jobview.js'), 'jobview.js'); h.run(source('flow.js'), 'flow.js');
  const page = h.load('task', 'T, C, FL, colHtml, chatHtml, open, tick');
  for (const id of ['lp-tabs', 'lp-wf', 'lp-col', 'lp-carry', 'lp-hint', 'lp-ws', 'lp-input']) h.add(id);
  h.run('renderNodes = renderFlowMap = renderFlowJobs = () => {};');
  Object.assign(h.ctx, { agCounts() {}, fcJobEvents() {}, agRenderProj() {}, rtLoadRuns() {}, rtRenderPal() {}, RT: { named: true } });
  page.T.restored = true;
  return { ...h, ...page };
}

test('单子标题行：元信息带收起标记，「账号」说明字单独包起来；字一直都在，读屏读全句', () => {
  const h = task();
  const job = { id: 'j1', title: '把相册里重复的照片挑出来并按拍摄日期重新整理一遍', status: 'running', executor: 'codex', model: 'openai/gpt-6.2-sol',
    mode: 'write', cwd: 'G:/照片/二〇二六年/家里', createdAt: Date.now() - 60e3, startedAt: Date.now() - 30e3, account: '工作号' };
  h.FL.st = { jobs: [job], executors: [{ id: 'codex', name: 'Codex', installed: true }], verify: {}, localExec: false };
  h.FL.detail.j1 = job;
  // 真实顺序：点左栏打开 → 画一次 → 走表（每秒）→ 再画
  h.open('j1');
  let m = metaOf(h.colHtml('j1', job, job));
  assert.equal(m.cls, 'lp-meta lp-mfold');
  assert.match(m.html, /<span><span class="lp-mfk">账号 <\/span><span class="mono">工作号<\/span><\/span>/);
  assert.match(m.text, /Codex · gpt-6\.2-sol\s*账号 工作号$/, '全文：执行者 · 模型、账号说明字和值都在');
  assert.match(m.html, /title="G:\/照片\/二〇二六年\/家里"/, '路径那项悬停仍有全路径提示');
  h.tick();
  assert.equal(metaOf(h.colHtml('j1', job, job)).cls, 'lp-meta lp-mfold', '走表重画后照样带收起标记');
  // 换了账号（交棒换号）再画：新值进来，说明字照样包着
  const moved = { ...job, account: '备用号' };
  m = metaOf(h.colHtml('j1', moved, moved));
  assert.match(m.html, /<span class="lp-mfk">账号 <\/span><span class="mono">备用号<\/span>/);
  assert.doesNotMatch(m.html, /工作号/);
  // 没有账号的单不多出空项
  const plain = { ...job, account: '' };
  assert.doesNotMatch(h.colHtml('j1', plain, plain), /lp-mfk/);
});

test('主控对话标题行：主控 / 账号 / 项目三个说明字收起，值留着；读回对话、正在回复时重画都一样', () => {
  const h = task();
  h.T.mode = 'chat'; h.T.chat = 'c1';
  Object.assign(h.C, { id: 'c1', master: 'claude', loaded: true, err: '', running: false, queue: [], msgs: [{ n: 1, role: 'user', text: '看看资料夹', t: Date.now() - 5e3 }],
    title: '整理资料', slot: 'work2', cwd: '/资料/客户合同' });
  let m = metaOf(h.chatHtml());
  assert.equal(m.cls, 'lp-meta lp-mfold');
  assert.equal((m.html.match(/class="lp-mfk"/g) || []).length, 3);
  assert.match(m.html, /<span><span class="lp-mfk">主控 <\/span>Claude<\/span>/);
  assert.match(m.html, /<span title="\/资料\/客户合同"><span class="lp-mfk">项目 <\/span>/);
  assert.match(m.text, /^主控 Claude\s*账号 work2\s*项目 \S+$/, '读屏读到的是完整的「主控 / 账号 / 项目」');
  // 主控开始回复：状态行出来，标题行照样收着
  h.C.running = true;
  m = metaOf(h.chatHtml());
  assert.equal(m.cls, 'lp-meta lp-mfold');
  // 反重力主控：「只读」短，不包说明字，照原样
  Object.assign(h.C, { running: false, master: 'agy', slot: '' });
  m = metaOf(h.chatHtml());
  assert.match(m.html, /<span><span class="lp-mfk">主控 <\/span>反重力<\/span>/);
  assert.match(m.html, /<span class="muted" title="[^"]+">只读<\/span>/);
  assert.equal((m.html.match(/class="lp-mfk"/g) || []).length, 2);
});

test('只改单子和主控对话的标题行：Code 会话标题行、看板卡片、左栏行的结构不动', () => {
  const code = source('loop/loop-code.js');
  assert.match(code, /<div class="lp-titlerow cm-title">[\s\S]{0,400}<div class="lp-meta"><span>/, 'Code 会话那串元信息不带收起标记');
  assert.doesNotMatch(code, /lp-mfold|lp-mfk/);
  assert.doesNotMatch(source('board.js'), /lp-mfold|lp-mfk/);
  assert.doesNotMatch(source('loop/loop-shell.js'), /lp-mfold|lp-mfk/);
  const t = source('loop/loop-task.js');
  assert.equal((t.match(/class="lp-meta lp-mfold"/g) || []).length, 2, '任务页只有单子、主控对话两处');
});

// ---- 样式段：B1 只写在自己那段里
function segment() {
  const css = source('loop/loop.css');
  const a = css.indexOf('/* -- 第 2 批 · B1 开始 -- */'), b = css.indexOf('/* -- 第 2 批 · B1 结束 -- */');
  assert.ok(a > 0 && b > a, '有 B1 分段');
  const seg = css.slice(a, b);
  const rules = [...seg.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)].map(x => ({ sel: x[1].trim(), body: x[2].trim() }));
  return { css, a, b, seg, rules };
}

test('样式：只管宽屏；平时收紧，鼠标在元信息上或键盘焦点在标题行里才展开；移到标题、按钮上不展开', () => {
  const { rules } = segment();
  assert.ok(rules.length >= 6);
  for (const r of rules) assert.match(r.sel, /^html:not\(\.lp-narrow\) /, `只管宽屏：${r.sel}`);
  const fold = rules.filter(r => /\.lp-mfold/.test(r.sel));
  const open = fold.filter(r => /:has\(/.test(r.sel)), shut = fold.filter(r => !/:has\(/.test(r.sel));
  // 平时：每项限宽、说明字用 lp-sr 同款办法藏（不用 display:none / visibility，读屏照读）
  assert.ok(shut.some(r => /> span$/.test(r.sel) && /max-width: 9em/.test(r.body) && /text-overflow: ellipsis/.test(r.body)));
  const mk = shut.find(r => /\.lp-mfk$/.test(r.sel));
  assert.match(mk.body, /position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect\(0 0 0 0\)/);
  // 展开条件只有两个：鼠标在这串字上、标题行里有键盘焦点
  for (const r of open) assert.ok(r.sel.includes('.lp-titlerow:has(> .lp-mfold:hover, :focus-visible)'), r.sel);
  assert.ok(open.some(r => /> span$/.test(r.sel) && /max-width: none/.test(r.body)));
  assert.ok(open.some(r => /\.lp-mfk$/.test(r.sel) && /position: static/.test(r.body) && /clip: auto/.test(r.body)));
  assert.ok(open.some(r => /> \.lp-mfold$/.test(r.sel) && /^flex-basis: auto;?$/.test(r.body)), '展开时这串字按自己的长度争位置');
  // 左栏：只在悬停 / 键盘聚焦这一行时放宽模型短签
  const side = rules.filter(r => /\.lp-jmd/.test(r.sel));
  assert.equal(side.length, 1);
  assert.match(side[0].sel, /\.lp-side \.lp-job:is\(:hover, :focus-visible\) \.lp-jmd$/);
  assert.match(side[0].body, /^max-width: 12em;?$/);
});

test('样式：展开不改行高、不加动画、不藏字；底子样式和别的分段没被动', () => {
  const { css, a, b, seg, rules } = segment();
  for (const r of rules) {
    // 只有藏说明字那条用 1px 高（lp-sr 同款，脱离排版），别的规则一律不碰高度、行高、上下边距、换行
    if (/\.lp-mfk$/.test(r.sel)) continue;
    assert.doesNotMatch(r.body, /(^|;\s*)(height|min-height|line-height|padding|margin-top|margin-bottom|white-space|font-size)\s*:/, `${r.sel} 不改行高`);
  }
  assert.doesNotMatch(seg, /display:\s*none|visibility\s*:|aria-hidden/, '不用藏起来的办法，读屏读全');
  assert.doesNotMatch(seg, /transition|animation/, '不加动画');
  assert.doesNotMatch(seg, /\.lp-titlerow\s*\{|\.lp-row\s*\{|\.lp-job\s*\{|\.lp-titlerow h1/, '不碰标题行、左栏行和标题本身的盒子');
  // 底子样式原样
  assert.match(css, /\.lp-titlerow h1 \{ flex: 0 1 auto; min-width: 0; max-width: 60%;/);
  assert.match(css, /\.lp-meta \{ flex: 1 1 0; min-width: 0; text-align: right;/);
  // 左栏模型短签：默认宽度视觉收起但读屏读得到（不用 display:none），拉宽后原样露出
  assert.match(css, /\.lp-jmd \{ position: absolute; width: 1px; height: 1px; flex: none; max-width: 84px; overflow: hidden; clip: rect\(0 0 0 0\);/);
  assert.match(css, /@container \(min-width: 300px\) \{ \.lp-jmd \{ position: static; width: auto; height: auto; clip: auto; \} \}/);
  assert.doesNotMatch(css, /\.lp-jmd \{[^}]*display: none/, '读屏要读得到模型名');
  assert.match(source('loop/loop-shell.js'), /<span class="lp-jmd"><span class="lp-sr">，模型 <\/span>\$\{esc\(md\)\}<span class="lp-sr">，<\/span><\/span>/, '读出来是「标题，模型 xx，时间」，不和后面的时间粘成一串');
  // B1 的类只出现在自己那段
  assert.doesNotMatch(css.slice(0, a) + css.slice(b), /lp-mfold|lp-mfk\b/);
  const phone = source('loop/loop-phone.css');
  assert.doesNotMatch(phone, /lp-mfold|lp-mfk\b/, '手机窄屏不收，loop-phone.css 不用写');
});
