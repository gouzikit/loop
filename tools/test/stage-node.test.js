'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const { stageNode } = require('../stage-node.js');

test('构建和暂存 Node 分别报告版本、架构及实际文件摘要', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-runtime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = process.env.VPSC_TEST_RUNTIME || process.execPath;
  const target = path.join(root, 'runtime', 'vpsc-node.exe');
  const hash = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const report = stageNode(source, target);
  const query = expression => cp.execFileSync(source, ['-p', expression], { encoding: 'utf8' }).trim();
  assert.deepEqual(report.build, { version: process.version, arch: process.arch, sha256: hash(process.execPath) });
  assert.deepEqual(report.runtime, { version: query('process.version'), arch: query('process.arch'), sha256: hash(source) });
  assert.equal(hash(target), report.runtime.sha256);
  if (process.env.VPSC_TEST_RUNTIME) {
    assert.notEqual(report.build.version, report.runtime.version);
    assert.notEqual(report.build.sha256, report.runtime.sha256);
  }
  t.diagnostic(JSON.stringify(report));
  assert.throws(() => stageNode(path.join(root, 'missing'), target), /ENOENT/);
});
