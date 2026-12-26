'use strict';
// 升级实测脚本里不依赖 Windows 真机的部分；真升级在 GitHub 上跑（.github/workflows/upgrade.yml）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { previous, nextManifest, bump } = require('../smoke-upgrade.js');
const { signManifest } = require('../sign-release.js');
const { verifyManifest } = require('../../local/update.js');
const ROOT = path.resolve(__dirname, '../..');

test('挑比当前低的最高一版，按数字比，不认的标签跳过', () => {
  assert.equal(previous(['v1.2.81', 'v1.2.9', 'v1.2.80', 'nightly', 'v1.3.0'], '1.2.81'), '1.2.80');
  assert.equal(previous(['v1.2.81'], '1.2.81'), '');
  assert.equal(bump('1.2.9'), '1.2.10');
});

test('试升用的清单能过客户端的核对，换钥匙签的过不了', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubkey = publicKey.export({ type: 'spki', format: 'pem' });
  const m = { version: '1.2.81', file: 'Loop-Setup-1.2.81.exe', sha256: 'a'.repeat(64), size: 9, runtime: 'b'.repeat(16), edition: 'loop', notes: '', date: '2026-12-26',
    app: { file: 'Loop-App-1.2.81.pkg', sha256: 'c'.repeat(64), size: 8 }, issuedAt: 1, expiresAt: 2 };
  const next = nextManifest(m, '1.2.82', Buffer.from('包'));
  assert.equal(verifyManifest(signManifest(next, privateKey), { pubkey, edition: 'loop' }).version, '1.2.82');
  assert.throws(() => verifyManifest(signManifest(next, crypto.generateKeyPairSync('ed25519').privateKey), { pubkey, edition: 'loop' }), /签名/);
});

test('开发机上直接拒绝，发布要等升级实测过了', () => {
  const env = { ...process.env }; delete env.RUNNER_ENVIRONMENT; delete env.GITHUB_ACTIONS;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/smoke-upgrade.js'), 'a', 'b'], { encoding: 'utf8', env });
  assert.equal(r.status, 1); assert.match(r.stderr, /只在 GitHub 的一次性机器上跑/);
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/windows.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(yml, /\n  upgrade:\n    needs: build\n(?:.*\n)*?    uses: \.\/\.github\/workflows\/upgrade\.yml/);
  assert.match(yml, /\n  release:\n(?:    .*\n)*?    needs: \[build, upgrade\]/);
});
