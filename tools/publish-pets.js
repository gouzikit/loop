#!/usr/bin/env node
'use strict';
// 把 pets/ 下的萌宠形象发布到形象库（验收 docs/acceptance/loop-pet-store.md）。加形象、改图都跑它，不用发新版。
//   node tools/publish-pets.js --dry   只检查、打包到 dist/pets/，不上传
//   node tools/publish-pets.js         先传图片包和小图，最后传清单（清单在，文件一定在），再匿名取回核对
// 加一套：建 pets/<id>/，放八种状态的透明 webp（每张 ≤ 60 KB）、manifest.json、LICENSE.txt。manifest 比导入包多两项：
//   version  整数，改过内容就加一，老用户靠它更新    default  true = 这个角色没选过时用这套，每个角色只能有一套
// 撤下一套：把目录移走再发一次。已经下载的人还能用，新用户下不到。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { petsText } = require('../remote/release-manifest.js');
const { readCatalog } = require('../local/pet-store.js');
const { realImage } = require('../local/pet.js');
const core = require('../local/public/loop/pet/pet-core.js');

const ROOT = path.resolve(__dirname, '..');
const IMAGE_MAX = 60 * 1024;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// 读一套并检查，返回 { entry, blobs: [[文件名, 内容, 类型]] }
function packPet(dir) {
  const id = path.basename(dir), bad = (m) => { throw Error(`pets/${id}：${m}`); };
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const files = fs.readdirSync(dir).filter((f) => f !== 'manifest.json' && f !== 'LICENSE.txt').sort();
  let m;
  try { m = core.validateManifest(raw, { files }); } catch (e) { bad(e.message); }
  if (m.id !== id) bad('目录名要和 manifest 的 id 一样');
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) bad('version 要是正整数');
  if (!m.author || !m.license || !fs.existsSync(path.join(dir, 'LICENSE.txt'))) bad('要写清 author、license，并放 LICENSE.txt');
  const missing = core.STATES.filter((s) => !m.actions[s]);
  if (missing.length) bad('缺这些状态的图：' + missing.join('、'));
  const used = core.packFiles(m), extra = files.filter((f) => !used.includes(f));
  if (extra.length) bad('有没用到的文件：' + extra.join('、'));
  const images = files.map((name) => {
    const data = fs.readFileSync(path.join(dir, name));
    if (!name.endsWith('.webp') || !realImage('webp', data)) bad(name + ' 不是 webp');
    if (data.length > IMAGE_MAX) bad(name + ' 超过 60 KB');
    return { name, data };
  });
  const body = Buffer.from(JSON.stringify({ manifest: m, files: images.map((x) => ({ name: x.name, data: x.data.toString('base64') })) }));
  const gz = zlib.gzipSync(body, { level: 9 }), prev = images.find((x) => x.name === m.actions.idle[0]).data;
  // 文件名带摘要：同一个地址的内容永远不变，忘了加版本号也不会把线上的换掉一半
  const digest = sha(body), stem = `${id}-${raw.version}-${digest.slice(0, 8)}`;
  const entry = { id, version: raw.version, name: m.name, model: m.model, engine: m.engine, author: m.author, license: m.license, ...(raw.default === true && { default: true }),
    gz: stem + '.json.gz', sha256: digest, size: body.length, gzSize: gz.length, preview: { file: stem + '.webp', sha256: sha(prev), size: prev.length } };
  return { entry, blobs: [[entry.gz, gz, 'application/gzip'], [entry.preview.file, prev, 'image/webp']] };
}

// old：线上现有的清单（没有就 null）。内容变了却没加版本号、版本倒退都拦下，不然老用户收不到更新
function buildCatalog(dir, { signKey, pubkey, seq = Date.now(), old = null }) {
  const pets = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => packPet(path.join(dir, d.name)));
  if (!pets.length) throw Error('pets/ 里一套形象都没有');
  for (const model of core.MODELS) {
    const own = pets.filter((p) => p.entry.model === model), n = own.filter((p) => p.entry.default).length;
    if (own.length && model !== 'generic' && n !== 1) throw Error(`${model} 要正好有一套写 default: true，现在有 ${n} 套`);
  }
  for (const { entry: e } of pets) {
    const was = old && old.packs.find((p) => p.id === e.id);
    if (was && (e.version < was.version || (e.version === was.version && e.sha256 !== was.sha256))) throw Error(`pets/${e.id} 的内容变了，version 要比线上的 ${was.version} 大`);
  }
  if (old && seq <= old.seq) throw Error('清单编号没有比线上的大，检查电脑时间');
  const m = { v: 1, kind: 'pets', seq, packs: pets.map((p) => p.entry) };
  m.sig = crypto.sign(null, Buffer.from(petsText(m)), signKey).toString('base64');
  if (readCatalog(m, pubkey).packs.length !== pets.length) throw Error('打出来的清单自己读不全'); // 顺带用随包公钥验一遍
  return { manifest: m, blobs: pets.flatMap((p) => p.blobs) };
}

async function main() {
  const feed = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')).loopFeed || '';
  const fm = /^https:\/\/([a-z0-9-]+)\.oss-([a-z0-9-]+)\.aliyuncs\.com\/(.*)latest\.json$/.exec(feed);
  if (!fm) throw Error('product/update.json 的 loopFeed 不是 OSS 地址');
  const keyFile = process.env.VPSC_SIGN_KEY || path.join(os.homedir(), '.vpsc-release', 'update_ed25519.pem');
  if (!fs.existsSync(keyFile)) throw Error('找不到更新签名私钥 ' + keyFile);
  const pubkey = fs.readFileSync(path.join(ROOT, 'product', 'update-pubkey.pem'), 'utf8');
  const url = (f) => new URL('pets/' + f, feed).href;
  const r = await fetch(url('catalog.json') + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) });
  if (!r.ok && r.status !== 404) throw Error('读线上清单失败：HTTP ' + r.status);
  const old = r.ok ? readCatalog(await r.json(), pubkey) : null;
  const { manifest, blobs } = buildCatalog(path.join(ROOT, 'pets'), { signKey: crypto.createPrivateKey(fs.readFileSync(keyFile)), pubkey, old });
  for (const p of manifest.packs) console.log(`  ${p.id}  第 ${p.version} 版  ${p.model}${p.default ? '（默认）' : ''}  ${Math.round(p.gzSize / 1024)} KB`);
  const gone = (old ? old.packs : []).filter((p) => !manifest.packs.some((q) => q.id === p.id));
  if (gone.length) console.log('  撤下：' + gone.map((p) => p.id).join('、'));
  const mBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  if (process.argv.includes('--dry')) {
    const out = path.join(ROOT, 'dist', 'pets');
    fs.mkdirSync(out, { recursive: true });
    for (const [name, b] of [...blobs, ['catalog.json', mBuf]]) fs.writeFileSync(path.join(out, name), b); // guard:ok 发布产物，不是状态文件
    return console.log('✓ 试跑：写到了 ' + path.relative(ROOT, out));
  }
  const { putTo, CRED } = require('./publish-update.js');
  if (!fs.existsSync(CRED)) throw Error('还没配 AccessKey：先运行 node tools/publish-update.js --setup');
  const cred = JSON.parse(fs.readFileSync(CRED, 'utf8')), oss = { bucket: fm[1], region: fm[2] }, prefix = fm[3] + 'pets/';
  for (const [name, b, type] of blobs) await putTo(oss, cred, prefix + name, b, type);
  await putTo(oss, cred, prefix + 'catalog.json', mBuf, 'application/json', { 'cache-control': 'no-cache' });
  // 匿名取回核对：装了的程序就是这么取的
  for (const [name, b] of [...blobs, ['catalog.json', mBuf]]) {
    const g = await fetch(url(name) + '?t=' + Date.now(), { signal: AbortSignal.timeout(60000) });
    if (!g.ok || sha(Buffer.from(await g.arrayBuffer())) !== sha(b)) throw Error('线上的 ' + name + ' 和本机不一样，重发一次');
  }
  console.log(`✓ 形象库已发布 ${manifest.packs.length} 套：${url('catalog.json')}`);
}

module.exports = { packPet, buildCatalog };
if (require.main === module) main().catch((e) => { console.error('✗ ' + e.message); process.exit(1); });
