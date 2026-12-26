'use strict';
// 形象库发布脚本：真形象都合格；缺图、太大、忘了加版本号、默认形象不对都拦在上传之前。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { buildCatalog } = require('../publish-pets.js');
const core = require('../../local/public/loop/pet/pet-core.js');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const keys = { signKey: privateKey, pubkey: publicKey.export({ type: 'spki', format: 'pem' }) };
const PETS = path.join(__dirname, '../../pets');

// 公开仓库不带形象图片：没有 pets/ 只能是导出的那份（它也没有 cloud/），私有仓库里丢了要报错
test('现有形象：八种状态齐、透明 webp 每张 ≤ 60 KB、写清作者和授权，每个角色正好一套默认', () => {
  if (!fs.existsSync(PETS)) return assert.equal(fs.existsSync(path.join(__dirname, '../../cloud')), false, 'pets/ 不见了');
  const { manifest } = buildCatalog(PETS, { ...keys, seq: 1 });
  assert.deepEqual(manifest.packs.filter((p) => p.default).map((p) => p.id), ['claude-genki', 'codex-zzp', 'gemini-twin']);
  assert.match(manifest.packs.find((p) => p.id === 'codex-zzp').author, /ZipZipPipe/);
  assert.match(fs.readFileSync(path.join(PETS, 'codex-zzp', 'LICENSE.txt'), 'utf8'), /ZipZipPipe[\s\S]*CC BY-NC-SA 4\.0/);
  for (const p of manifest.packs) assert.ok(p.license.length < 80, p.id + ' 授权说明在界面上不会被截断');
});

test('不合格的形象拦下来，说清是哪套、差什么', (t) => {
  const root = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'publish-pets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const d = path.join(root, 'cat'), webp = (n) => Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(n, 1)]);
  const base = { id: 'cat', version: 1, default: true, name: '猫', model: 'claude', engine: 'actionpack', author: 'a', license: 'b', actions: Object.fromEntries(core.STATES.map((s) => [s, [s + '.webp']])) };
  const write = (m = {}) => {
    fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d);
    for (const s of core.STATES) fs.writeFileSync(path.join(d, s + '.webp'), webp(50));
    fs.writeFileSync(path.join(d, 'LICENSE.txt'), 'x'); fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ ...base, ...m }));
  };
  const build = (o = {}) => buildCatalog(root, { ...keys, seq: 5, ...o }).manifest;
  write(); const old = build({ seq: 4 }); assert.equal(old.packs.length, 1);
  assert.equal(build({ old }).packs[0].sha256, old.packs[0].sha256, '没改内容可以原样重发');
  assert.throws(() => build({ old, seq: 4 }), /编号/);
  fs.writeFileSync(path.join(d, 'wave.webp'), webp(60)); assert.throws(() => build({ old }), /version 要比线上的 1 大/);
  write({ version: 2 }); assert.equal(build({ old }).packs[0].version, 2);
  write({ version: 0 }); assert.throws(() => build(), /version/);
  write({ default: undefined }); assert.throws(() => build(), /default/);
  write({ id: 'dog' }); assert.throws(() => build(), /目录名/);
  write({ license: '' }); assert.throws(() => build(), /license/);
  write({ actions: { idle: ['idle.webp'] } }); assert.throws(() => build(), /缺这些状态/);
  write(); fs.writeFileSync(path.join(d, 'draft.psd'), 'x'); assert.throws(() => build(), /没用到|文件/);
  write(); fs.writeFileSync(path.join(d, 'idle.webp'), webp(61 * 1024)); assert.throws(() => build(), /60 KB/);
  write(); fs.writeFileSync(path.join(d, 'idle.webp'), 'not webp'); assert.throws(() => build(), /不是 webp/);
});
