'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { egressStatus, freshEvidence, appendSecurityAudit, maskProxy } = require('../security-egress.js');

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
