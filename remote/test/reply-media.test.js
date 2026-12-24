'use strict';
// Code 回复里的图片和链接：认语法、把完整路径对回会话文件夹、挑对读取通道
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fixture } = require('./helpers/loop-window.js');
const { readSessionFile } = require('../code-view.js');

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const projects = [{ id: 'console', path: 'C:\\code\\console' }, { id: 'movie', path: 'D:\\素材' }];
function page(extra = {}) {
  const h = fixture({ LPT: { mode: 'code', page() {}, showPage() {} }, vps: async () => ({}), ...extra });
  h.run('const FL = { nodes: [{ name: "local-pc", projects: ' + JSON.stringify(projects) + ' }] }');
  h.part('flow.js', 'const FC_SET_RE =', 'function fcSlots');
  h.load('media');
  const render = (s, text) => h.run('fcMd')(text, { ref: h.ctx.LPMedia.reply(s, p => '<thumb ' + p + '>').ref });
  return { ...h, render };
}
const here = { id: 'csFirst1', env: 'node:local-pc', node: 'local-pc', project: 'console', cwd: 'C:\\code\\console' };

test('回复里的本地图片显示成卡片，下载链接能打开同一张图，完整路径换成项目里的相对路径', () => {
  const { render } = page();
  const html = render(here, '![星夜里的向日葵](C:/code/console/out/art/sun.png)\n\n**[下载高清原图（3200 × 2240）](c:\\code\\console\\out\\art\\sun.png)**');
  assert.match(html, /lp-media-card" data-lpm="view" data-project="console" data-path="out\/art\/sun\.png"/);
  assert.match(html, /lp-media-name">星夜里的向日葵</);
  assert.match(html, /<b><button type="button" class="lp-path" data-lpm="view" data-project="console" data-path="out\/art\/sun\.png"[^>]*>下载高清原图（3200 × 2240）<\/button><\/b>/);
  assert.doesNotMatch(html, /\]\(/);
  for (const to of ['out/a b.png', './out/a%20b.png', '<out/a b.png>', 'file:///C:/code/console/out/a%20b.png', '/C:/code/console/out/a b.png', 'out/a b.png "标题"'])
    assert.match(render(here, `![图](${to})`), /data-path="out\/a b\.png"/, to);
  assert.match(render(here, '![图](out/图(1).png)'), /data-path="out\/图\(1\)\.png"/);
  assert.match(render({ ...here, subdir: 'web', cwd: 'C:/code/console/web' }, '![图](a.png)'), /data-path="web\/a\.png"/);
});

test('文件夹外面、上级目录和其他协议的地址照原文显示；地址和文字都转义', () => {
  const { render } = page();
  for (const to of ['C:/Users/me/a.png', 'C:/code/console-old/a.png', '../a.png', 'out/../../a.png', 'javascript:alert.png', 'data:image/png;base64,AA', '/etc/a.png', 'out//a.png']) {
    const html = render(here, `![图](${to})`);
    assert.doesNotMatch(html, /<(?:button|a|span|thumb)/, to);
    assert.ok(html.includes('![图]('), to);
  }
  const evil = render(here, '[<img src=x>](out/a".png) [x](https://e.com/"onclick="1)');
  assert.doesNotMatch(evil, /<img src=x>|"onclick="/);
  assert.match(render(here, '[文档](https://example.com/a_(b)?x=1&y=2)'), /<a href="https:\/\/example\.com\/a_\(b\)\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">文档<\/a>/);
  assert.doesNotMatch(render(here, '![远程图](https://example.com/a.png)'), /<img/, '网上的图只给链接，不自动去取');
});

test('源代码链接在「文件」里打开，行号去掉；代码块和行内代码不动', () => {
  const { render } = page();
  assert.match(render(here, '[`flow.js`](C:/code/console/remote/flow.js:120)'), /data-cm="open-file" data-v="remote\/flow\.js"[^>]*><code>flow\.js<\/code></);
  assert.match(render(here, '[a](src/a.ts#L3-L9)'), /data-cm="open-file" data-v="src\/a\.ts"/, '普通 .ts 不当成视频');
  assert.equal(render(here, '`[a](b.png)`'), '<p><code>[a](b.png)</code></p>');
  assert.equal(render(here, '```\n![a](b.png)\n```'), '<pre>![a](b.png)</pre>');
  assert.equal(page().run('fcMd')('![a](b.png)'), '<p>![a](b.png)</p>', '没给 ref 的页面照旧');
});

test('云端、独立副本和没登记的文件夹经会话读图，不会取成登记文件夹里的同名图', () => {
  const { render } = page();
  for (const s of [{ id: 'a', env: 'node:exec-la', node: 'exec-la', project: 'console', cwd: '/srv/console' },
    { ...here, forkOf: { id: 'x', copy: true } }, { id: 'b', env: 'local', cwd: 'E:/临时' }]) {
    const html = render(s, '![图](out/a.png)');
    assert.match(html, /<thumb out\/a\.png>/); assert.doesNotMatch(html, /data-project/);
  }
});

test('同一段回复在两个会话里各找各的文件夹，不共用缓存', () => {
  const h = page({ setInterval() {} });
  h.ctx.S.features.codeMode = true;
  const p = h.load('code', 'CM, mdReply');
  const text = '![图](a.png)', at = s => { p.CM.id = s.id; p.CM.sess = { msgs: [], turns: [], ...s }; return p.mdReply(text); };
  assert.match(at(here), /data-project="console"/);
  assert.match(at({ ...here, id: 'csNext22', project: 'movie', cwd: 'D:/素材' }), /data-project="movie"/);
  assert.match(at(here), /data-project="console"/);
});

test('会话能读 20 MB 以内的图片，再大就说清上限', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-media-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const write = (name, size) => { const b = Buffer.alloc(size, 65); PNG.copy(b); fs.writeFileSync(path.join(root, name), b); };
  write('ok.png', 20 << 20); write('big.png', (20 << 20) + 1);
  const r = await readSessionFile(root, 'ok.png');
  assert.equal(r.kind, 'image'); assert.equal(r.size, 20 << 20);
  assert.ok(JSON.stringify(r).length < 32 << 20, '编码后仍在执行机一次回传的上限以内');
  await assert.rejects(readSessionFile(root, 'big.png'), e => e.status === 413 && /20 MB/.test(e.message));
});
