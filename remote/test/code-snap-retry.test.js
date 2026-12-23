'use strict';
// 12-16：电脑一时很忙时拍快照的 git 过了时限，用户的消息直接发不出去（「创建 Git 快照失败：Git 命令执行超时」）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const codeView = require('../code-view.js');

function repo(t) {
  const base = process.env.VPSC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'vpsc-snapretry-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  const g = (...a) => cp.execFileSync('git', a, { cwd: dir, windowsHide: true });
  g('init', '-q'); g('config', 'user.name', 't'); g('config', 'user.email', 't@example.com');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); g('add', '.'); g('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');
  return dir;
}

test('快照的 git 超时：放宽时限自动再拍一次，拍成功、新文件也在快照里', async (t) => {
  const dir = repo(t);
  // 拍到一半（列改动文件那步）第一次模拟超时；第二次放宽到 90 秒照常拍完
  const seen = [];
  let failed = 0;
  const onGitSpawn = (args) => {
    seen.push(args[0]);
    if (args[0] === 'ls-files' && !failed++) throw Object.assign(new Error('Git 命令执行超时'), { status: 504 });
  };
  const snap = await codeView.takeSnapshot(dir, 'cs33333333-3333-4333-8333-333333333333', 'base', { onGitSpawn });
  assert.equal(failed > 0, true, '模拟的超时要真的发生过');
  assert.ok(snap.isGit && /^[0-9a-f]{40}$/.test(snap.commit));
  const files = cp.execFileSync('git', ['ls-tree', '--name-only', snap.tree], { cwd: dir }).toString().split('\n');
  assert.ok(files.includes('new.txt'));
});


test('没忽略的文件太大：不写对象、不重试，直接说出是哪个文件夹；忽略以后照常拍', async (t) => {
  const dir = repo(t), sid = 'cs33333333-3333-4333-8333-333333333333', seen = [];
  fs.mkdirSync(path.join(dir, 'out', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'out', 'a.bin'), Buffer.alloc(3000));
  fs.writeFileSync(path.join(dir, 'out', 'sub', 'b.bin'), Buffer.alloc(3000));
  const opts = { maxBytes: 5000, onGitSpawn: (a) => seen.push(a[0]) };
  await assert.rejects(codeView.takeSnapshot(dir, sid, 'base', opts), (e) => e.code === 'snap_too_big' && /out\/ 里有 2 个要存的文件.*\.gitignore/.test(e.message));
  assert.ok(!seen.includes('hash-object'), '没有白写对象');
  assert.equal(seen.filter((x) => x === 'ls-files').length <= 3, true, '没有再拍一遍');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'out/\n');
  const snap = await codeView.takeSnapshot(dir, sid, 'base', opts);
  assert.ok(snap.isGit && /^[0-9a-f]{40}$/.test(snap.commit));
});
