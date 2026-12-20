'use strict';
// tools/oss-cert.js：CSR 编码、续期时机、ACME 账号指纹（不连网）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { csr, oid, der, thumbprint, jwkOf, due } = require('../oss-cert.js');

test('DER 长度和 OID 编码', () => {
  assert.deepEqual(oid('2.5.29.17'), Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]));
  assert.deepEqual(oid('1.2.840.113549.1.1.11').subarray(2, 5), Buffer.from([0x2a, 0x86, 0x48]));
  assert.deepEqual(der(0x04, Buffer.alloc(200)).subarray(0, 3), Buffer.from([0x04, 0x81, 200]));
  assert.deepEqual(der(0x04, Buffer.alloc(300)).subarray(0, 4), Buffer.from([0x04, 0x82, 0x01, 0x2c]));
});

test('CSR 带域名、签名能用公钥验过', () => {
  const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const b = csr('dl.example.cn', key);
  assert.equal(b[0], 0x30);
  assert.ok(b.includes(Buffer.from('dl.example.cn')));
  // 拆出 certificationRequestInfo 和签名，用公钥验
  const len = (o) => b[o + 1] < 0x80 ? [2, b[o + 1]] : [2 + (b[o + 1] & 0x7f), b.readUIntBE(o + 2, b[o + 1] & 0x7f)];
  const [h0] = len(0), [ih, il] = len(h0), info = b.subarray(h0, h0 + ih + il);
  const alg = h0 + ih + il, [ah, al] = len(alg), bits = alg + ah + al, [bh] = len(bits);
  const sig = b.subarray(bits + bh + 1);
  assert.ok(crypto.verify('sha256', info, crypto.createPublicKey(key), sig));
  assert.throws(() => csr('bad domain', key), /域名不合法/);
});

test('续期：剩不到有效期三分之一才续，没记录就续', () => {
  const s = Date.parse('2026-12-01T00:00:00Z'), e = s + 90 * 864e5;
  const st = { notBefore: new Date(s).toISOString(), notAfter: new Date(e).toISOString() };
  assert.equal(due(st, s + 10 * 864e5), false);
  assert.equal(due(st, e - 31 * 864e5), false);
  assert.equal(due(st, e - 29 * 864e5), true);
  assert.equal(due(null), true);
});

test('账号指纹按 RFC 7638 只取 crv/kty/x/y', () => {
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.deepEqual(Object.keys(jwkOf(k)), ['crv', 'kty', 'x', 'y']);
  assert.match(thumbprint(k), /^[A-Za-z0-9_-]{43}$/);
});
