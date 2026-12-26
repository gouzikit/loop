#!/usr/bin/env node
'use strict';
// node tools/publish-plugin.js --from <插件目录> [--dry]
// node tools/publish-plugin.js --presign   改了 remote/plugins/ 后跑：更新 product/signed-plugins/，GitHub 上打包没有私钥，用它
// plugin.json 的 files 只需列出 path。按原始字节计算 size、sha256 后签名，用随包公钥复验。
// --dry 只生成 dist/plugins/<id>/<version>/。独立分发只允许 sandbox。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const manifest = require('../remote/plugin-manifest.js');
const ROOT = path.resolve(__dirname, '..');

function releaseKeys() {
  const file = process.env.VPSC_SIGN_KEY || path.join(os.homedir(), '.vpsc-release', 'update_ed25519.pem');
  if (!fs.existsSync(file)) throw Error('找不到发行签名私钥，请从备份恢复或设置 VPSC_SIGN_KEY');
  return {
    signKey: crypto.createPrivateKey(fs.readFileSync(file)),
    pubkey: fs.readFileSync(path.join(ROOT, 'product', 'update-pubkey.pem'), 'utf8'),
  };
}
function packPlugin(dir, { signKey, pubkey }, runtime = 'sandbox') {
  const m = manifest.readManifest(dir);
  if (m?.runtime !== runtime || m.kind !== 'plugin' || !Array.isArray(m.files)) throw Error('插件清单或运行方式不对');
  const files = new Map();
  let available = manifest.PACKAGE_MAX;
  m.files = m.files.map(f => {
    const name = manifest.filePath(f?.path);
    let bytes = manifest.readFile(dir, name, available);
    // VPS 部署会将 .js 转 LF。内置入口在签名前统一，安装包和 VPS 拿到相同字节。
    if (runtime === 'builtin' && name.endsWith('.js')) bytes = Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'));
    available -= bytes.length;
    files.set(name, bytes);
    return { path: name, sha256: manifest.sha256(bytes), size: bytes.length };
  });
  m.sig = crypto.sign(null, Buffer.from(manifest.signedText(m)), signKey).toString('base64');
  manifest.verifyPluginManifest(m, pubkey);
  const bytes = Buffer.from(JSON.stringify(m, null, 2) + '\n');
  if (bytes.length > manifest.MANIFEST_MAX) throw Error('插件清单太大');
  files.set('plugin.json', bytes); // 正文传完才发布清单
  return { m, files };
}

function writeFiles(dir, files) {
  for (const [name, bytes] of files) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
  }
}
// 没有私钥时用预先签好的清单：验签，再逐个核对文件和现在的源码一样
const SIGNED = path.join(ROOT, 'product', 'signed-plugins');
function signedBuiltin(id, pubkey, dir = path.join(ROOT, 'remote', 'plugins', id), signed = path.join(SIGNED, id + '.json')) {
  const bytes = fs.readFileSync(signed), m = JSON.parse(bytes), files = new Map();
  manifest.verifyPluginManifest(m, pubkey);
  const bare = ({ sig, files: list, ...rest }) => JSON.stringify([rest, list.map(f => f.path)]);
  let same = bare(m) === bare(manifest.readManifest(dir));
  for (const f of m.files) {
    let b = manifest.readFile(dir, manifest.filePath(f.path), manifest.PACKAGE_MAX);
    if (f.path.endsWith('.js')) b = Buffer.from(b.toString('utf8').replace(/\r\n/g, '\n'));
    if (b.length !== f.size || manifest.sha256(b) !== f.sha256) same = false;
    files.set(f.path, b);
  }
  if (!same) throw Error(`内置插件 ${id} 改过，签好的清单还是旧的：在有私钥的电脑上跑 node tools/publish-plugin.js --presign`);
  return { m, files: files.set('plugin.json', Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'))) };
}
// 发行版搭建向导只传 remote/，独立部署也只带这一层。把同一把公钥和实际应用版本随程序带过去。
function stageBuiltins(remote, version, keys) {
  const id = 'loop.test-lock';
  const { m, files } = keys.signKey ? packPlugin(path.join(ROOT, 'remote', 'plugins', id), keys, 'builtin') : signedBuiltin(id, keys.pubkey);
  if (m.id !== id || !manifest.version(version) || m.type !== 'verifier') throw Error('内置插件或应用版本不对');
  writeFiles(path.join(remote, 'plugins', id), files);
  fs.writeFileSync(path.join(remote, 'plugin-release.json'), JSON.stringify({ pubkey: keys.pubkey, version }) + '\n');
}

async function main() {
  if (process.argv.includes('--presign')) {
    for (const id of fs.readdirSync(path.join(ROOT, 'remote', 'plugins'))) {
      const { files } = packPlugin(path.join(ROOT, 'remote', 'plugins', id), releaseKeys(), 'builtin');
      writeFiles(SIGNED, [[id + '.json', files.get('plugin.json')]]);
      console.log('✓ product/signed-plugins/' + id + '.json');
    }
    return;
  }
  const i = process.argv.indexOf('--from'), dir = i > 0 && process.argv[i + 1];
  if (!dir) throw Error('用法：node tools/publish-plugin.js --from <插件目录> [--dry]');
  const { m, files } = packPlugin(dir, releaseKeys());
  const rel = 'plugins/' + m.id + '/' + m.version + '/';
  if (process.argv.includes('--dry')) {
    writeFiles(path.join(ROOT, 'dist', rel), files);
    console.log('✓ 试跑：写到了 dist/' + rel);
    return;
  }
  const { putTo, CRED } = require('./publish-update.js');
  const feed = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')).loopFeed;
  const match = /^https:\/\/([a-z0-9-]+)\.oss-([a-z0-9-]+)\.aliyuncs\.com\/(.*)latest\.json$/.exec(feed);
  if (!match) throw Error('product/update.json 的 loopFeed 不是 OSS 地址');
  if (!fs.existsSync(CRED)) throw Error('没有配置发布凭据');
  const [, bucket, region, prefix] = match;
  const cred = JSON.parse(fs.readFileSync(CRED, 'utf8'));
  for (const [name, bytes] of files) {
    const last = name === 'plugin.json';
    await putTo({ bucket, region }, cred, prefix + rel + name, bytes, last ? 'application/json' : 'application/octet-stream',
      last ? { 'cache-control': 'no-cache' } : {});
  }
  console.log('✓ 已发布 ' + m.id + ' ' + m.version);
}

module.exports = { packPlugin, stageBuiltins, signedBuiltin, releaseKeys };
if (require.main === module) main().catch(e => { console.error('✗ ' + e.message); process.exitCode = 1; });
