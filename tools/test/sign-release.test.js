'use strict';
// GitHub 打包、本机签清单这条路：预签的内置插件没过期、取回的包有一点对不上就不签、发布记录的格式。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { signManifest, checkBuild } = require('../sign-release.js');
const { signedBuiltin, stageBuiltins } = require('../publish-plugin.js');
const { addRow } = require('../release-log.js');
const { verifyManifest } = require('../../local/update.js');

const ROOT = path.join(__dirname, '../..'), LOCK = 'loop.test-lock';
const pubkey = fs.readFileSync(path.join(ROOT, 'product/update-pubkey.pem'), 'utf8');
const tmp = (t) => { const d = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'sign-release-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('内置插件预签的清单和源码一致（改了 remote/plugins/ 要跑 node tools/publish-plugin.js --presign）；对不上时打包直接停', (t) => {
  for (const id of fs.readdirSync(path.join(ROOT, 'remote/plugins'))) assert.equal(signedBuiltin(id, pubkey).m.id, id);
  const d = tmp(t), src = path.join(d, 'src');
  fs.cpSync(path.join(ROOT, 'remote/plugins', LOCK), src, { recursive: true });
  assert.ok(signedBuiltin(LOCK, pubkey, src));
  fs.appendFileSync(path.join(src, 'index.js'), '\n// 改了');
  assert.throws(() => signedBuiltin(LOCK, pubkey, src), /--presign/);
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.throws(() => signedBuiltin(LOCK, other));
  stageBuiltins(path.join(d, 'remote'), '1.2.80', { pubkey }); // 没有私钥也能放进安装包，程序里照样验得过
  const m = require('../../remote/plugin-manifest.js'), dir = path.join(d, 'remote/plugins', LOCK);
  assert.ok(m.verifiedFiles(dir, m.verifyPluginManifest(m.readManifest(dir), pubkey)).size);
});

test('签清单前核对：版本、提交、更新源、文件内容有一样不对就不签；签好的装了的程序认', (t) => {
  const d = tmp(t), sha = (b) => crypto.createHash('sha256').update(b).digest('hex'), now = Date.now();
  const want = { version: '1.2.80', commit: 'c'.repeat(40), feed: 'https://f.test/latest.json' };
  const exe = Buffer.from('exe'), pkg = Buffer.from('pkg');
  const base = { version: '1.2.80', file: 'Loop-Setup-1.2.80.exe', sha256: sha(exe), size: 3, runtime: 'a'.repeat(16), app: { file: 'Loop-App-1.2.80.pkg', sha256: sha(pkg), size: 3 },
    issuedAt: now - 1000, expiresAt: now + 1e6, notes: '说明', date: '2026-12-26', edition: 'loop' };
  const write = (m = {}, b = {}) => {
    fs.writeFileSync(path.join(d, 'Loop-Setup-1.2.80.exe'), exe); fs.writeFileSync(path.join(d, 'Loop-App-1.2.80.pkg'), pkg);
    fs.writeFileSync(path.join(d, 'latest.unsigned.json'), JSON.stringify({ ...base, ...m })); fs.writeFileSync(path.join(d, 'build.json'), JSON.stringify({ feed: want.feed, commit: want.commit, ...b }));
  };
  write();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'), pem = publicKey.export({ type: 'spki', format: 'pem' });
  const signed = signManifest(checkBuild(d, want), privateKey);
  assert.equal(verifyManifest(signed, { pubkey: pem, edition: 'loop' }).version, '1.2.80');
  assert.throws(() => verifyManifest({ ...signed, notes: '换了' }, { pubkey: pem, edition: 'loop' }), /签名/);
  write({ version: '1.2.81' }); assert.throws(() => checkBuild(d, want), /不是回环 1\.2\.80/);
  write({ edition: undefined }); assert.throws(() => checkBuild(d, want), /不是回环/);
  write({}, { commit: 'd'.repeat(40) }); assert.throws(() => checkBuild(d, want), /提交不对/);
  write({}, { feed: 'https://evil.test/latest.json' }); assert.throws(() => checkBuild(d, want), /更新源不对/);
  write({ file: '../x.exe' }); assert.throws(() => checkBuild(d, want), /文件名/);
  write(); fs.writeFileSync(path.join(d, 'Loop-App-1.2.80.pkg'), 'PKG'); assert.throws(() => checkBuild(d, want), /对不上/);
});

test('发布记录：新版在上面，同一版重打只留一行', () => {
  const row = (version, x = {}) => ({ version, date: '2026-12-26', commit: 'a'.repeat(40), sha256: 'b'.repeat(64), signed: false, url: 'https://x.test/1', ...x });
  let s = addRow('', row('1.2.80')); s = addRow(s, row('1.2.81')); s = addRow(s, row('1.2.80', { signed: true }));
  const rows = s.split('\n').filter((l) => /^\| \d/.test(l));
  assert.deepEqual(rows.map((l) => l.split('|')[1].trim()), ['1.2.80', '1.2.81']);
  assert.match(rows[0], /已签/); assert.equal(s.match(/# 发布记录/g).length, 1);
});
