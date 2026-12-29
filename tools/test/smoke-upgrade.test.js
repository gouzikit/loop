'use strict';
// 升级实测脚本里不依赖 Windows 真机的部分；真升级在 GitHub 上跑（.github/workflows/upgrade.yml）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { previous, nextManifest, bump } = require('../smoke-upgrade.js');
const { need } = require('../smoke-deep.js');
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
  assert.match(yml, /\n  release:\n(?:    .*\n)*?    needs: \[build, upgrade, deep\]/);
  assert.match(yml, /\n  release:\n    if: [^\n]*needs\.upgrade\.result == 'success' && \(needs\.deep\.result == 'success' \|\| needs\.deep\.result == 'skipped'\)/, '跑了深测就要过，没跑的不拦');
  assert.match(yml, /\n  deep:\n    needs: build\n    if: needs\.build\.outputs\.deep != ''\n/);
});

test('深测只在动过安装、更新相关的文件时跑，只改版本号的不算，每 10 版兜底一次', () => {
  const cargo = (v, dep = '1.0') => `[package]\nversion = "${v}"\n[dependencies]\nwinapi = "${dep}"\n`;
  const same = (f, isNew) => cargo(isNew ? '1.2.87' : '1.2.86');
  const files = ['VERSION', 'product/launcher/Cargo.toml', 'product/window/Cargo.lock', 'product/notes/loop/1.2.87.txt', 'local/public/app.js', 'remote/flow.js'];
  assert.equal(need(files, '1.2.86', '1.2.87', same), '');
  assert.match(need(files, '1.2.86', '1.2.87', (f, isNew) => cargo(isNew ? '1.2.87' : '1.2.86', isNew ? '2.0' : '1.0')), /Cargo\.toml/);
  for (const f of ['product/installer.nsi', 'product/launcher/src/main.rs', 'local/update.js', 'local/cli-install.js', 'remote/cli-bins.js']) assert.match(need([f], '1.2.86', '1.2.87', () => ''), /动过/, f);
  assert.match(need(files, '1.2.89', '1.2.90', (f, isNew) => cargo(isNew ? '1.2.90' : '1.2.89')), /兜底/);
  assert.match(need([], '1.2.88', '1.2.91', same), /兜底/, '跳过了整十的版本号也要补');
});

test('安装包先关窗口、等它把设置写进硬盘，再结束 Node', () => {
  const nsi = fs.readFileSync(path.join(ROOT, 'product/installer.nsi'), 'utf8'), stop = /!macro StopApp([^]*?)!macroend/.exec(nsi)[1];
  assert.doesNotMatch(stop, /\/T \/IM \$\{UIEXE\}/, '连浏览器内核一起强杀，刚存的设置会丢');
  assert.ok(stop.indexOf('${UIEXE}') < stop.indexOf('Sleep 2500') && stop.indexOf('Sleep 2500') < stop.indexOf('${NODEEXE}'));
});

test('深测在开发机上直接拒绝，不装也不结束回环', () => {
  const env = { ...process.env }; delete env.RUNNER_ENVIRONMENT; delete env.GITHUB_ACTIONS;
  for (const mode of ['first', 'old', 'busy', 'user']) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/smoke-deep.js'), mode, 'a', 'b'], { encoding: 'utf8', env });
    assert.equal(r.status, 1); assert.match(r.stderr, /只在 GitHub 的一次性机器上跑/, mode);
  }
});
