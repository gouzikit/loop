'use strict';
// 萌宠形象库（验收 docs/acceptance/loop-pet-store.md）：安装包只带占位形象，其余从更新源的 pets/ 下按需下载。
// 清单 pets/catalog.json（tools/publish-pets.js 生成并签名）：
//   { v: 1, kind: 'pets', seq, packs: [{ id, version, name, model, engine, author, license, default?,
//     gz: '<id>-<版本>.json.gz', sha256, size, gzSize, preview: { file, sha256, size } }], sig }
// 每个包解开就是导入接口的请求体 { manifest, files: [{ name, data: base64 }] }，安装时走同一套检查（local/pet.js）。
// 这里只管清单、下载和核对；写进哪个目录由 pet.js 定。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { verifySignature } = require('../remote/release-manifest.js');
const core = require('./public/loop/pet/pet-core.js');

const CATALOG_MAX = 512 * 1024, PACK_MAX = 28 * 1024 ** 2, PREVIEW_MAX = 512 * 1024;
const FRESH = 6 * 3600e3;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/, SHA = /^[0-9a-f]{64}$/, FILE = /^[\w-][\w.-]{0,79}$/;
const sizeOk = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// 签名不对整份不认；签名对、但有这版不认识的角色或格式，只跳过那一项（以后加新东西，老版本照常用别的）
function readCatalog(m, pubkey) {
  if (!verifySignature('pets', m, pubkey) || !Number.isSafeInteger(m.seq) || !Array.isArray(m.packs)) throw Error('形象库清单不对，没有采用');
  const seen = new Set();
  const packs = m.packs.filter((p) => p && ID_RE.test(p.id) && !seen.has(p.id) && Number.isSafeInteger(p.version) && p.version > 0
    && core.MODELS.includes(p.model) && p.engine === 'actionpack' && text(p.name, 40) && FILE.test(p.gz) && SHA.test(p.sha256) && sizeOk(p.size, PACK_MAX) && sizeOk(p.gzSize, PACK_MAX)
    && p.preview && FILE.test(p.preview.file) && SHA.test(p.preview.sha256) && sizeOk(p.preview.size, PREVIEW_MAX) && seen.add(p.id))
    .map((p) => ({ id: p.id, version: p.version, name: text(p.name, 40), model: p.model, author: text(p.author, 80), license: text(p.license, 80), default: p.default === true,
      gz: p.gz, sha256: p.sha256, size: p.size, gzSize: p.gzSize, preview: { file: p.preview.file, sha256: p.preview.sha256, size: p.preview.size } }));
  return { seq: m.seq, packs };
}

// 收进内存，超过说好的大小就停
async function fetchBytes(fetchImpl, url, max, ms) {
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(ms), redirect: 'error' });
  if (!r.ok) { await r.body?.cancel?.(); throw Error('下载失败（HTTP ' + r.status + '）'); }
  const chunks = []; let n = 0;
  for await (const c of r.body) { if ((n += c.length) > max) throw Error('下载的内容比清单说的大，已停止'); chunks.push(c); }
  return Buffer.concat(chunks);
}
const same = (b, want) => b.length === want.size && crypto.createHash('sha256').update(b).digest('hex') === want.sha256;

function createPetStore({ dir, source, fetchImpl = (...a) => fetch(...a), now = Date.now }) {
  const file = path.join(dir, 'catalog.json'), previews = path.join(dir, '.preview');
  let cat = null, checkedAt = -Infinity, inflight = null;
  const src = () => {
    const s = source() || {};
    if (!s.feed || !s.pubkey) throw Error('开发版没有形象库');
    return s;
  };

  // 上次见过的清单；盘上的也重新验签，被改过就当没有
  function known() {
    if (cat) return cat;
    try { cat = readCatalog(JSON.parse(fs.readFileSync(file, 'utf8')), src().pubkey); } catch { return { seq: 0, packs: [] }; }
    return cat;
  }
  async function refresh(force = false) {
    if (!force && now() - checkedAt < FRESH) return known();
    return inflight ||= (async () => {
      const { feed, pubkey } = src();
      const raw = await fetchBytes(fetchImpl, new URL('pets/catalog.json?t=' + now(), feed).href, CATALOG_MAX, 15000);
      const next = readCatalog(JSON.parse(raw.toString('utf8')), pubkey);
      if (next.seq < known().seq) throw Error('形象库清单比本机见过的旧，没有采用');
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, raw); // guard:ok 先写临时文件再改名
      fs.renameSync(tmp, file);
      cat = next; checkedAt = now();
      return cat;
    })().finally(() => { inflight = null; });
  }

  // 要哪套：点名的还在库里就用它，不在（撤下了、没点名）就用这个角色的默认
  function choose({ id, model }) {
    const { packs } = known();
    const own = packs.filter((p) => p.model === model);
    return packs.find((p) => p.id === id) || own.find((p) => p.default) || own[0] || null;
  }
  async function download(p) {
    const gz = await fetchBytes(fetchImpl, new URL('pets/' + p.gz, src().feed).href, p.gzSize, 120000);
    let raw;
    try { raw = zlib.gunzipSync(gz, { maxOutputLength: p.size }); } catch { throw Error('形象包不完整，没有安装'); }
    if (!same(raw, p)) throw Error('形象包校验不通过，没有安装');
    const body = JSON.parse(raw.toString('utf8'));
    if (body?.manifest?.id !== p.id || body.manifest.model !== p.model) throw Error('形象包和清单对不上，没有安装');
    return body;
  }
  // 小图缓存到本机，断网也能看；内容按清单核对
  async function preview(id) {
    const p = known().packs.find((x) => x.id === id);
    if (!p) return null;
    const f = path.join(previews, p.preview.sha256 + '.webp');
    try { const b = fs.readFileSync(f); if (same(b, p.preview)) return b; } catch { /* 还没下过 */ }
    const b = await fetchBytes(fetchImpl, new URL('pets/' + p.preview.file, src().feed).href, p.preview.size, 20000);
    if (!same(b, p.preview)) throw Error('小图校验不通过');
    fs.mkdirSync(previews, { recursive: true });
    fs.writeFileSync(f, b); // guard:ok 只是缓存，读的时候按摘要核对，坏了重下
    return b;
  }
  return { known, refresh, choose, download, preview };
}

module.exports = { createPetStore, readCatalog };
