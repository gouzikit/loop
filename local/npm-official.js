'use strict';
// 从国内镜像下 npm 官方包，并确认是官方发布的那一份：
//   npm 对每个版本的「包名@版本:integrity」用自己的私钥签名，镜像原样转发、改不了。公钥写死在这里，
//   所以镜像给的版本号、哈希都要过签名，包再按哈希核对；镜像被动过手脚也装不进来。
// 公钥来自 https://registry.npmjs.org/-/npm/v1/keys（2026-12-27 核对）。以后 npm 换了公钥，会直接向 npm 官方要新的。
const crypto = require('crypto');

const MIRROR = 'https://registry.npmmirror.com/', OFFICIAL = 'https://registry.npmjs.org/';
const KEYS = { 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U': 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==' };

function signed(name, version, dist, keys) {
  return (Array.isArray(dist?.signatures) ? dist.signatures : []).some((s) => {
    if (!s || !Object.hasOwn(keys, s.keyid)) return false;
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(keys[s.keyid], 'base64'), format: 'der', type: 'spki' });
      return crypto.verify('sha256', Buffer.from(`${name}@${version}:${dist.integrity}`), key, Buffer.from(String(s.sig), 'base64'));
    } catch { return false; }
  });
}
// 只有签名用的公钥一把都不认识时才去问官方
async function keysFor(dist, getJson, keys) {
  const ids = (Array.isArray(dist?.signatures) ? dist.signatures : []).map((s) => s?.keyid);
  if (!ids.length || ids.some((id) => Object.hasOwn(keys, id))) return keys;
  const list = (await getJson(OFFICIAL + '-/npm/v1/keys')).keys;
  return Object.fromEntries((Array.isArray(list) ? list : []).filter((k) => !k.expires || Date.parse(k.expires) > Date.now()).map((k) => [k.keyid, k.key]));
}
// 查一个版本（或 latest）。getJson(url) 由调用方给；返回 { version, sha512, size, urls }，size 可能是 0（官方源不给）
async function lookup(name, want, { getJson, registries = [MIRROR, OFFICIAL], keys = KEYS } = {}) {
  let last;
  for (const reg of registries) {
    try {
      const meta = await getJson(reg + name + '/' + want), { version, dist } = meta || {};
      if (meta?.name !== name || !/^\d+\.\d+\.\d+(?:-[\w.-]{1,40})?$/.test(version) || want !== 'latest' && version !== want ||
          !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist?.integrity)) throw Error('包信息无效');
      if (!signed(name, version, dist, await keysFor(dist, getJson, keys))) throw Error('官方签名核对不通过');
      const file = `${name}/-/${name.split('/').pop()}-${version}.tgz`;
      return { version, sha512: dist.integrity.slice(7), size: Number.isSafeInteger(dist.size) && dist.size > 0 ? dist.size : 0, urls: registries.map((r) => r + file) };
    } catch (e) { last = e; }
  }
  throw last;
}

module.exports = { MIRROR, OFFICIAL, KEYS, signed, lookup };
