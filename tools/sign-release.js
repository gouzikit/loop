#!/usr/bin/env node
'use strict';
// GitHub 上打好的安装包，取回本机签更新清单（私钥只在这台电脑上，不进 GitHub）：
//   node tools/sign-release.js 1.2.80     之后照常 node tools/publish-update.js --edition loop
// 签之前逐条核对，任何一条不对就停：
//   1. 打包任务成功，用的提交是本机导出的那个（../loop-public 里有，提交信息带私有仓库提交号，VERSION 一致）；
//   2. 安装包、程序包、清单都有 GitHub 的来源证明，证明是这个提交、这个流程、GitHub 自己的机器打的；
//   3. 清单里的版本、更新源、大小、sha256 和文件一致。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { signedText, releaseText } = require('../local/update.js');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.github/workflows/windows.yml';

function signManifest(m, key) {
  const { sig, sigV2, ...body } = m;
  return { ...body, sig: crypto.sign(null, Buffer.from(signedText(body)), key).toString('base64'), sigV2: crypto.sign(null, Buffer.from(releaseText(body)), key).toString('base64') };
}

// 取回的目录和预期对得上才返回清单
function checkBuild(dir, { version, commit, feed }) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const m = read('latest.unsigned.json'), b = read('build.json');
  if (m.version !== version || m.edition !== 'loop') throw Error(`取回的是 ${m.edition} ${m.version}，不是回环 ${version}`);
  if (b.commit !== commit) throw Error('打包用的提交不对：' + b.commit);
  if (b.feed !== feed) throw Error('更新源不对：' + b.feed);
  if (m.file !== `Loop-Setup-${version}.exe` || m.app?.file !== `Loop-App-${version}.pkg`) throw Error('文件名不对');
  for (const f of [m, m.app]) {
    const buf = fs.readFileSync(path.join(dir, f.file));
    if (buf.length !== f.size || crypto.createHash('sha256').update(buf).digest('hex') !== f.sha256) throw Error(f.file + ' 和清单对不上');
  }
  return m;
}

function main() {
  const version = String(process.argv[2] || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('用法：node tools/sign-release.js 1.2.80');
  const conf = JSON.parse(fs.readFileSync(path.join(__dirname, 'export-public.json'), 'utf8'));
  const pub = path.resolve(ROOT, conf.out), repo = conf.repo, run = (cmd, args, cwd = ROOT) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000 }).trim();
  const [job] = JSON.parse(run('gh', ['run', 'list', '-R', repo, '-w', path.basename(WORKFLOW), '--branch', 'v' + version, '--event', 'push', '-L', '1', '--json', 'databaseId,headSha,status,conclusion']));
  if (!job) throw Error(`GitHub 上没有 v${version} 的打包任务`);
  if (job.conclusion !== 'success') throw Error(`打包任务还没成功（${job.conclusion || job.status}）`);
  const commit = job.headSha;
  let msg = '', ver = '';
  try { msg = run('git', ['log', '-1', '--format=%B', commit], pub); ver = run('git', ['show', commit + ':VERSION'], pub); } catch { throw Error('打包用的提交 ' + commit + ' 本机导出目录里没有，不签'); }
  if (!/导出自私有仓库提交 [0-9a-f]{40}/.test(msg) || ver !== version) throw Error('打包用的提交不是本机导出的 ' + version + '，不签');
  const dir = path.join(ROOT, 'dist', 'ci-' + version);
  fs.rmSync(dir, { recursive: true, force: true });
  run('gh', ['run', 'download', String(job.databaseId), '-R', repo, '-n', 'loop-release', '-D', dir]);
  const feed = JSON.parse(fs.readFileSync(path.join(ROOT, 'product', 'update.json'), 'utf8')).loopFeed;
  const m = checkBuild(dir, { version, commit, feed });
  for (const f of [m.file, m.app.file, 'latest.unsigned.json', 'build.json']) {
    run('gh', ['attestation', 'verify', path.join(dir, f), '-R', repo, '--source-digest', commit, '--signer-workflow', repo + '/' + WORKFLOW, '--deny-self-hosted-runners', '--format', 'json']);
    console.log('  ✔ 来源证明 ' + f);
  }
  const { signKey, pubkey } = require('./publish-plugin.js').releaseKeys();
  const signed = signManifest(m, signKey);
  require('../local/update.js').verifyManifest(signed, { pubkey, edition: 'loop' });
  const upd = path.join(ROOT, 'dist', 'update-loop');
  fs.rmSync(upd, { recursive: true, force: true }); fs.mkdirSync(upd, { recursive: true });
  for (const f of [m.file, m.app.file, 'build.json']) fs.copyFileSync(path.join(dir, f), path.join(upd, f));
  fs.writeFileSync(path.join(upd, 'latest.json'), JSON.stringify(signed, null, 2)); // guard:ok 发布产物，不是状态文件
  console.log(`✓ ${version} 已签好，放在 dist/update-loop：接着 node tools/publish-update.js --edition loop`);
}

module.exports = { signManifest, checkBuild };
if (require.main === module) { try { main(); } catch (e) { console.error('✗ ' + e.message); process.exitCode = 1; } }
