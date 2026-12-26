'use strict';
// 萌宠形象库（验收 docs/acceptance/loop-pet-store.md）：用发布脚本打出来的真包，走一遍「看清单 → 下载 → 安装 → 更新 → 删除」，
// 再逐个试坏清单、坏包、断网。网络是假的，签名是真的（测试自己的钥匙）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createPet } = require('../../local/pet.js');
const { readCatalog } = require('../../local/pet-store.js');
const { petsText } = require('../release-manifest.js');
const { buildCatalog } = require('../../tools/publish-pets.js');
const core = require('../../local/public/loop/pet/pet-core.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pubkey = publicKey.export({ type: 'spki', format: 'pem' });
const FEED = 'https://feed.test/loop/latest.json';
const webp = (tag) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from(tag.padEnd(24, '.'))]);
const tmp = (t) => { const d = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'loop-pet-store-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const sign = (m) => ({ ...m, sig: crypto.sign(null, Buffer.from(petsText(m)), privateKey).toString('base64') });

function writePet(dir, id, model, extra = {}, tag = '') {
  const d = path.join(dir, id); fs.mkdirSync(d, { recursive: true });
  for (const s of core.STATES) fs.writeFileSync(path.join(d, s + '.webp'), webp(id + s + tag));
  fs.writeFileSync(path.join(d, 'LICENSE.txt'), 'x');
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ id, version: 1, name: id, model, engine: 'actionpack', author: '作者', license: '测试授权', actions: Object.fromEntries(core.STATES.map((s) => [s, [s + '.webp']])), ...extra }));
}
function harness(t) {
  const root = tmp(t), src = path.join(root, 'src'), web = new Map(), asked = [];
  const state = { online: true, now: 1e12, feed: { feed: FEED, pubkey } };
  writePet(src, 'aa-cat', 'claude'); writePet(src, 'zz-cat', 'claude', { default: true }); writePet(src, 'bot', 'codex', { default: true });
  function publish(seq) {
    const { manifest, blobs } = buildCatalog(src, { signKey: privateKey, pubkey, seq });
    for (const [name, b] of blobs) web.set(name, b);
    web.set('catalog.json', Buffer.from(JSON.stringify(manifest)));
    return manifest;
  }
  const fetchImpl = async (url) => {
    const name = new URL(url).pathname.replace('/loop/pets/', '');
    asked.push(name);
    if (!state.online) throw Error('断网');
    return web.has(name) ? new Response(web.get(name)) : new Response('', { status: 404 });
  };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const open = () => {
    const handle = createPet({ dir: path.join(root, 'control', 'pets'), json, readBody, source: () => state.feed, fetchImpl, now: () => state.now });
    return async (method, url, body) => {
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: { 'content-type': 'application/json' } });
      const res = { chunks: [], writeHead(c, h) { this.code = c; this.headers = h; }, end(b) { if (b) this.chunks.push(Buffer.from(b)); } };
      await handle(req, res, new URL(url, 'http://x'));
      const buf = Buffer.concat(res.chunks);
      return { code: res.code, buf, body: /json/.test(res.headers['content-type']) ? JSON.parse(buf) : null };
    };
  };
  return { root, src, web, asked, state, publish, open, call: open(), storeDir: path.join(root, 'control', 'pet-store') };
}
const ids = (r) => r.body.builtin.map((p) => p.id);
const item = (r, id) => r.body.catalog.find((e) => e.id === id);

test('形象库：没点名就下这个角色的默认形象，装好后像内置包一样用；重启、断网都还在', async (t) => {
  const h = harness(t); h.publish(10);
  assert.deepEqual(ids(await h.call('GET', '/api/pet/packs')), ['generic'], '刚装好只有占位');
  const cat = await h.call('POST', '/api/pet/catalog', {});
  assert.equal(cat.code, 200); assert.equal(cat.body.error, undefined);
  assert.deepEqual(cat.body.catalog.map((e) => [e.id, e.installed]), [['aa-cat', false], ['bot', false], ['zz-cat', false]]);
  const need = core.needPack(cat.body, 'claude');
  assert.deepEqual(need, { id: '', model: 'claude' }, '不点名：由服务按清单挑默认的那套');
  const got = await h.call('POST', '/api/pet/get', need);
  assert.equal(got.code, 200, JSON.stringify(got.body)); assert.equal(got.body.id, 'zz-cat');
  assert.deepEqual(ids(got), ['zz-cat', 'generic']);
  assert.equal(core.needPack(got.body, 'claude'), null, '下完就不再要');
  const pack = core.pickPack(got.body.builtin, got.body.packs, 'claude');
  assert.equal(core.packRef(pack), 'b:zz-cat', '记号和以前随程序带的一样，老用户的选择不丢');
  const img = await h.call('GET', pack.urls['idle.webp']);
  assert.equal(img.code, 200); assert.deepEqual(img.buf, webp('zz-catidle'));
  // 再装一套不是默认的：默认的仍排前面
  assert.deepEqual(ids(await h.call('POST', '/api/pet/get', { id: 'aa-cat', model: 'claude' })), ['zz-cat', 'aa-cat', 'generic']);
  h.state.online = false;
  const again = h.open(), off = await again('POST', '/api/pet/catalog', { force: true });
  assert.match(off.body.error, /断网/); assert.deepEqual(ids(off), ['zz-cat', 'aa-cat', 'generic']);
  assert.equal(off.body.catalog.length, 3, '断网也看得到上次的清单');
  assert.equal((await again('POST', '/api/pet/get', { id: 'zz-cat', model: 'claude' })).code, 200, '已经有的不用联网');
  assert.equal((await again('POST', '/api/pet/get', { id: 'bot', model: 'codex' })).code, 502);
});

test('形象库：加新形象、出新版不用发新程序；撤下的已装照用；6 小时内不重复查', async (t) => {
  const h = harness(t); h.publish(10);
  await h.call('POST', '/api/pet/get', { model: 'claude' });
  writePet(h.src, 'zz-cat', 'claude', { default: true, version: 2 }, '新'); writePet(h.src, 'star', 'gemini', { default: true });
  h.publish(11);
  assert.equal(item(await h.call('POST', '/api/pet/catalog', {}), 'star'), undefined, '还在 6 小时内');
  h.state.now += 7 * 3600e3;
  const r = await h.call('POST', '/api/pet/catalog', {});
  assert.equal(item(r, 'star').installed, false); assert.equal(item(r, 'zz-cat').update, true);
  const need = core.needPack(r.body, 'claude');
  assert.equal(need && need.id, 'zz-cat', '有新版会自动更新');
  const up = await h.call('POST', '/api/pet/get', need);
  assert.equal(item(up, 'zz-cat').update, false);
  assert.deepEqual((await h.call('GET', up.body.builtin[0].urls['idle.webp'])).buf, webp('zz-catidle新'));
  assert.match(up.body.builtin[0].urls['idle.webp'], /&v=2&/, '地址跟着版本变，不会显示旧图');
  fs.rmSync(path.join(h.src, 'zz-cat'), { recursive: true }); writePet(h.src, 'aa-cat', 'claude', { default: true, version: 1 });
  h.publish(12);
  const gone = await h.call('POST', '/api/pet/catalog', { force: true });
  assert.equal(item(gone, 'zz-cat'), undefined); assert.ok(ids(gone).includes('zz-cat'));
});

test('形象库：同时要同一套只下一次；删掉只删形象库的，不碰用户自己导入的同名包', async (t) => {
  const h = harness(t), m = h.publish(10);
  const rs = await Promise.all([1, 2, 3].map(() => h.call('POST', '/api/pet/get', { model: 'codex' })));
  assert.deepEqual(rs.map((r) => r.code), [200, 200, 200]);
  assert.equal(h.asked.filter((n) => n === m.packs.find((p) => p.id === 'bot').gz).length, 1);
  assert.deepEqual(fs.readdirSync(h.storeDir).filter((n) => /^\.(tmp|old)-/.test(n)), [], '暂存目录不留');
  const own = { manifest: { id: 'bot', name: '我的', model: 'codex', engine: 'actionpack', actions: { idle: ['a.webp'] } }, files: [{ name: 'a.webp', data: webp('own').toString('base64') }] };
  assert.equal((await h.call('POST', '/api/pet/import', own)).code, 200);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: 'bot', store: true })).code, 200);
  const r = await h.call('GET', '/api/pet/packs');
  assert.deepEqual(r.body.packs.map((p) => p.name), ['我的']); assert.deepEqual(ids(r), ['generic']);
  assert.equal((await h.call('POST', '/api/pet/remove', { id: '../pets', store: true })).code, 400);
});

test('形象库：清单签名不对、被改过、比见过的旧都不认；盘上的清单被改也当没有', async (t) => {
  const h = harness(t), good = h.publish(10);
  await h.call('POST', '/api/pet/catalog', {});
  const bad = async (m, re) => { h.web.set('catalog.json', Buffer.from(typeof m === 'string' ? m : JSON.stringify(m))); const r = await h.call('POST', '/api/pet/catalog', { force: true }); assert.match(r.body.error, re); assert.equal(r.body.catalog.length, 3, '继续用上次的'); };
  await bad({ ...good, packs: good.packs.slice(1) }, /清单不对/);
  await bad({ ...good, sig: '' }, /清单不对/);
  await bad(sign({ ...good, kind: 'loop' }), /清单不对/);
  await bad(sign({ ...good, seq: 9 }), /旧/);
  await bad('x'.repeat(600 * 1024), /比清单说的大/);
  const f = path.join(h.storeDir, 'catalog.json');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('测试授权', '改过了'));
  assert.deepEqual((await h.open()('GET', '/api/pet/packs')).body.catalog, []);
  // 签名对、有这版不认识的角色或格式：只跳过那几项
  const p = good.packs[0];
  const next = sign({ ...good, packs: [...good.packs, { ...p, id: 'n1', model: 'future' }, { ...p, id: 'n2', engine: 'live3d' }, { ...p, id: 'n3', gz: '../x' }, { ...p, id: '../n4' }, p] });
  assert.deepEqual(readCatalog(next, pubkey).packs.map((x) => x.id), good.packs.map((x) => x.id));
});

test('形象库：包被换过、下到一半、比说好的大都不装，原来那套不动；小图也核对', async (t) => {
  const h = harness(t), m = h.publish(10), e = m.packs.find((p) => p.id === 'zz-cat'), other = m.packs.find((p) => p.id === 'aa-cat'), real = h.web.get(e.gz);
  for (const [b, re] of [[h.web.get(other.gz), /./], [real.subarray(0, real.length - 20), /不完整/], [Buffer.concat([real, Buffer.alloc(99)]), /比清单说的大/]]) {
    h.web.set(e.gz, b);
    const r = await h.call('POST', '/api/pet/get', { model: 'claude' });
    assert.equal(r.code, 502); assert.match(r.body.error, re);
    assert.deepEqual(ids(await h.call('GET', '/api/pet/packs')), ['generic']);
  }
  h.web.set(e.gz, real);
  assert.equal((await h.call('POST', '/api/pet/get', { model: 'claude' })).code, 200, '网好了再点就行');
  assert.equal((await h.call('POST', '/api/pet/get', { model: 'nope' })).code, 400);
  assert.equal((await h.call('POST', '/api/pet/get', { model: 'gemini' })).code, 404, '库里还没有这个角色');
  const pre = await h.call('GET', '/api/pet/preview?id=bot');
  assert.equal(pre.code, 200); assert.deepEqual(pre.buf, webp('botidle'));
  h.state.online = false;
  assert.equal((await h.call('GET', '/api/pet/preview?id=bot')).code, 200, '小图有缓存');
  h.state.online = true; h.web.set(other.preview.file, webp('假的'));
  assert.equal((await h.call('GET', '/api/pet/preview?id=aa-cat')).code, 502);
  assert.equal((await h.call('GET', '/api/pet/preview?id=nope')).code, 404);
});

test('形象库：开发目录没有更新源时照常用占位，不报错也不联网', async (t) => {
  const h = harness(t); h.state.feed = {};
  const r = await h.call('POST', '/api/pet/catalog', {});
  assert.equal(r.code, 200); assert.match(r.body.error, /开发版/); assert.deepEqual(ids(r), ['generic']);
  assert.equal((await h.call('POST', '/api/pet/get', { model: 'claude' })).code, 502);
  assert.deepEqual(h.asked, []);
});
