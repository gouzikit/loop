'use strict';
// OpenSSH 私钥口令用的密钥派生（bcrypt_pbkdf）。Node 自带的加密库没有它；有了它，给备份加口令、读带口令的私钥都不用把明文写到盘上再交给 ssh-keygen。
// 只给 ssh-keys.js 用。结果由测试拿真的 ssh-keygen 对过（tools/test/product-security.test.js）。
const { createHash } = require('crypto');
const sha512 = (...parts) => { const h = createHash('sha512'); for (const p of parts) h.update(p); return h.digest(); };

// Blowfish 的初始表就是圆周率小数部分的前 1042 个 32 位字：现算，不抄一大张表
let initial = null;
function piWords() {
  if (initial) return initial;
  const bits = 1042 * 32, one = 1n << BigInt(bits + 64);
  const atan = (x) => { const n = BigInt(x), sq = n * n; let term = one / n, sum = term, k = 1n; while (term) { term = -term / sq; k += 2n; sum += term / k; } return sum; };
  const frac = ((4n * (4n * atan(5) - atan(239))) - 3n * one) >> 64n;
  const hex = frac.toString(16).padStart(bits / 4, '0');
  return initial = Uint32Array.from({ length: 1042 }, (_, i) => parseInt(hex.slice(i * 8, i * 8 + 8), 16));
}
const words = (buf) => Uint32Array.from({ length: buf.length / 4 }, (_, i) => buf.readUInt32BE(i * 4));

function bcryptHash(pass, salt) {
  const s = Uint32Array.from(piWords()); // 前 18 个是 P，后面 1024 个是 4 张 S 表
  let l = 0, r = 0;
  const encipher = () => {
    for (let i = 0; i < 16; i += 2) {
      l ^= s[i]; r ^= (((s[18 + (l >>> 24)] + s[274 + (l >>> 16 & 255)]) ^ s[530 + (l >>> 8 & 255)]) + s[786 + (l & 255)]) | 0;
      r ^= s[i + 1]; l ^= (((s[18 + (r >>> 24)] + s[274 + (r >>> 16 & 255)]) ^ s[530 + (r >>> 8 & 255)]) + s[786 + (r & 255)]) | 0;
    }
    const t = l ^ s[16]; l = r ^ s[17]; r = t;
  };
  const expand = (key, data) => {
    for (let i = 0; i < 18; i++) s[i] ^= key[i % 16];
    l = r = 0;
    for (let i = 0, j = 0; i < 1042; i += 2) {
      if (data) { l ^= data[j++ % 16]; r ^= data[j++ % 16]; }
      encipher(); s[i] = l; s[i + 1] = r;
    }
  };
  const p = words(pass), d = words(salt);
  expand(p, d);
  for (let i = 0; i < 64; i++) { expand(d); expand(p); }
  const text = words(Buffer.from('OxychromaticBlowfishSwatDynamite')), out = Buffer.alloc(32);
  for (let i = 0; i < 8; i += 2) {
    l = text[i]; r = text[i + 1];
    for (let n = 0; n < 64; n++) encipher();
    out.writeUInt32LE(l >>> 0, i * 4); out.writeUInt32LE(r >>> 0, i * 4 + 4);
  }
  return out;
}
/** 口令 + 盐 → length 字节 */
function bcryptPbkdf(passphrase, salt, rounds, length) {
  const pass = sha512(Buffer.from(passphrase)), key = Buffer.alloc(length), stride = Math.ceil(length / 32);
  for (let block = 0; block < stride; block++) {
    const n = Buffer.alloc(4); n.writeUInt32BE(block + 1);
    let t = bcryptHash(pass, sha512(salt, n));
    const out = Buffer.from(t);
    for (let i = 1; i < rounds; i++) { t = bcryptHash(pass, sha512(t)); for (let j = 0; j < 32; j++) out[j] ^= t[j]; }
    for (let i = 0; i < 32 && i * stride + block < length; i++) key[i * stride + block] = out[i];
  }
  return key;
}
module.exports = { bcryptPbkdf };
