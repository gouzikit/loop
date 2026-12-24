'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { egressStatus, freshEvidence, appendSecurityAudit, maskProxy } = require('../security-egress.js');
const { securityAuditStats, auditDirect } = require('../security-egress.js');

test('出口审计按大小与年龄轮换，保留私有权限，失败只计数', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-egress-roll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = path.join(dir, 'flow'), file = path.join(flow, 'security-egress.jsonl');
  const write = i => appendSecurityAudit(dir, { i, msg: 'a'.repeat(80), password: 'never' }, { maxBytes: 250 });
  for (let i = 0; i < 5; i++) write(i);
  assert.equal(fs.readdirSync(flow).length, 4);
  for (let i = 0; i < 4; ++i) {
    const f = file + (i ? '.' + i : ''), st = fs.statSync(f);
    assert.ok(st.size <= 250);
    if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
    const line = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(line, /never/);
    assert.equal(JSON.parse(line).i, 4 - i);
  }
  const old = new Date(Date.now() - 9 * 86400_000);
  fs.utimesSync(file, old, old);
  fs.utimesSync(file + '.1', 1, 1);
  appendSecurityAudit(dir, { i: 5 });
  assert.equal(JSON.parse(fs.readFileSync(file + '.1', 'utf8')).i, 4);
  assert.equal(fs.existsSync(file + '.2'), false);
  const { lastSuccessAt } = securityAuditStats(dir);
  assert.ok(Date.parse(lastSuccessAt));
  fs.mkdirSync(file + '.2');
  const decision = egressStatus({ explicitDirect: true });
  auditDirect(dir, 'claude');
  assert.deepEqual(securityAuditStats(dir), { failures: 1, lastSuccessAt });
  assert.deepEqual(egressStatus({ explicitDirect: true }), decision);
  fs.rmdirSync(file + '.2');
  appendSecurityAudit(dir, { i: 6 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).auditFailures, 1);
});

test('出口诊断区分 PASS/WARN/BLOCK/UNKNOWN，并拒绝旧探测证据', () => {
  const now = Date.now();
  const fresh = { ok: true, ip: '203.0.113.20', observedAt: new Date(now).toISOString() };
  assert.equal(freshEvidence(fresh, { now }), true);
  assert.equal(freshEvidence({ ...fresh, ip: 'not-an-ip' }, { now }), false);
  assert.equal(egressStatus({ proxy: 'invalid', evidence: fresh }).status, 'BLOCK');
  for (const proxy of ['socks5h://', 'http://proxy.invalid:0', 'http://proxy.invalid/?token=fake']) {
    assert.equal(egressStatus({ proxy, evidence: fresh }).status, 'BLOCK');
    assert.throws(() => require('../../local/node-config.js').boxUpstream({ executors: { claude: { proxy } } }, 'claude', 'default'));
  }
  assert.equal(egressStatus({ proxy: 'http://127.0.0.1', evidence: { ok: false } }).status, 'BLOCK');
  assert.equal(freshEvidence({ ...fresh, observedAt: new Date(now - 120000).toISOString() }, { now }), false);
  assert.equal(egressStatus({ proxy: '', evidence: fresh }).status, 'BLOCK');
  assert.equal(egressStatus({ proxy: 'socks5h://u:p@example.invalid:1080', evidence: null }).status, 'UNKNOWN');
  assert.equal(egressStatus({ proxy: 'http://127.0.0.1:7898', evidence: fresh, warnings: ['时区偏差'] }).status, 'WARN');
  assert.equal(egressStatus({ proxy: 'http://127.0.0.1:7898', evidence: fresh }).status, 'PASS');
  assert.equal(maskProxy('socks5h://user:secret@example.invalid:1080'), 'socks5h://example.invalid:1080');
});

test('安全审计日志自动脱敏凭据与认证头', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-egress-audit-'));
  try {
    const file = appendSecurityAudit(dir, {
      event: 'test',
      status: 'WARN',
      proxy: 'socks5h://user:secret@example.invalid:1080',
      error: 'Proxy-Authorization: Basic dXNlcjpzZWNyZXQ=',
    });
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /secret|dXNlcjpzZWNyZXQ=/);
    assert.match(text, /"status":"WARN"/);
    assert.match(text, /example\.invalid/);
    const invalid = appendSecurityAudit(dir, { status: 'LEAK', proxy: 'http://example.invalid:8080' });
    assert.match(fs.readFileSync(invalid, 'utf8').split(/\r?\n/).filter(Boolean).at(-1), /"status":"UNKNOWN"/);
    const nested = appendSecurityAudit(dir, { status: 'WARN', details: [{ proxy: 'http://user:secret@example.invalid:8080', password: 'secret' }] });
    const nestedText = fs.readFileSync(nested, 'utf8').split(/\r?\n/).filter(Boolean).at(-1);
    assert.doesNotMatch(nestedText, /secret|user/);
    assert.match(nestedText, /example\.invalid/);
    appendSecurityAudit(dir, {
      proxy: 'socks5h://alice:fake@192.0.2.123:1080',
      upstream: 'http://[2001:db8::2]:3128',
      status: 'BLOCK', details: ['connect 203.0.113.7:443', 'unreachable [2001:db8::1]'],
    });
    const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
    assert.doesNotMatch(JSON.stringify(last), /alice|fake|192\.0\.2|203\.0\.113|2001:db8/);
    assert.ok(Number.isFinite(Date.parse(last.at)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
