#!/usr/bin/env node
'use strict';
// 给存储桶绑定的自定义域名签 Let's Encrypt 证书、挂到 OSS 上、到期前自动续（零依赖，ACME 按 RFC 8555 手写）。
//
// 为什么要：阿里云不让 .apk 经 OSS 默认域名公开下载（ApkDownloadForbidden），安卓安装包要走自己绑的域名；
// 那个域名的 HTTPS 证书由这里签和续。
//
//   node tools/oss-cert.js issue --domain dl.example.cn [--staging] [--dry]
//       签一张并挂到 OSS（--staging 用 Let's Encrypt 测试环境，--dry 只签不挂；两个常一起用来先走通流程）
//   node tools/oss-cert.js renew        到期前（剩不到有效期的三分之一）才重签；计划任务每天跑这个
//   node tools/oss-cert.js status       看线上挂着的证书到哪天
//
// 验证用 HTTP-01：把验证文件写到桶根目录 .well-known/acme-challenge/<token>，Let's Encrypt 经 http://<域名>/ 读到即通过，
// 读完就删。要求：域名已在 OSS 控制台绑到这个桶（CNAME 已生效），且 http:// 能访问。
//
// 凭据：沿用 tools/publish-update.js 的 OSS RAM 子账号（~/.vpsc-release/oss.json）。它本来能写对象，还要加：
//   oss:DeleteObject（删验证文件，没有也能签，只是留下几十字节的小文件）、oss:ListCname / oss:PutCname（读、换证书）、
//   yundun-cert:CreateSSLCertificate（OSS 绑证书时会把证书存进阿里云数字证书管理服务）。
// 计划任务：Windows 计划任务「VPSC 下载域名证书续期」每天 10:00（错过就开机补跑）执行 renew，输出追加到 oss-cert.log。
// 本机状态（不进仓库）：~/.vpsc-release/acme-account[-staging].pem（ACME 账号私钥）、oss-cert.json（域名和上次签发）、
//   oss-cert.log（计划任务的输出）。证书私钥只交给 OSS，不落盘。
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), '.vpsc-release');
const STATE = path.join(DIR, 'oss-cert.json');
const ACME = { prod: 'https://acme-v02.api.letsencrypt.org/directory', staging: 'https://acme-staging-v02.api.letsencrypt.org/directory' };
const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a);
const fail = (m) => { const e = Error(m); e.oss = true; throw e; };
const b64u = (b) => Buffer.from(b).toString('base64url');

// ---------------------------------------------------------------- DER / CSR
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const der = (tag, ...parts) => { const body = Buffer.concat(parts.map((p) => Buffer.from(p))); return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); };
function oid(s) {
  const [a, b, ...rest] = s.split('.').map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk = [];
    for (let v = n; ; v = Math.floor(v / 128)) { chunk.unshift((v & 0x7f) | (chunk.length ? 0x80 : 0)); if (v < 128) break; }
    out.push(...chunk);
  }
  return der(0x06, Buffer.from(out));
}
const SEQ = (...p) => der(0x30, ...p), SET = (...p) => der(0x31, ...p);

// PKCS#10：CN 和 SAN 都是这个域名，sha256WithRSAEncryption 签名
function csr(domain, key) {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) fail('域名不合法：' + domain);
  const name = SEQ(SET(SEQ(oid('2.5.4.3'), der(0x0c, Buffer.from(domain)))));
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const san = SEQ(oid('2.5.29.17'), der(0x04, SEQ(der(0x82, Buffer.from(domain)))));
  const attrs = der(0xa0, SEQ(oid('1.2.840.113549.1.9.14'), SET(SEQ(san))));
  const info = SEQ(der(0x02, Buffer.from([0])), name, spki, attrs);
  const sig = crypto.sign('sha256', info, key);
  return SEQ(info, SEQ(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])), der(0x03, Buffer.concat([Buffer.from([0]), sig])));
}

// ---------------------------------------------------------------- ACME
function accountKey(staging) {
  const file = path.join(DIR, staging ? 'acme-account-staging.pem' : 'acme-account.pem');
  if (!fs.existsSync(file)) {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  return crypto.createPrivateKey(fs.readFileSync(file));
}
// RFC 7638：EC 公钥的必要成员按字典序 crv, kty, x, y
function jwkOf(key) {
  const j = crypto.createPublicKey(key).export({ format: 'jwk' });
  return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
}
const thumbprint = (key) => b64u(crypto.createHash('sha256').update(JSON.stringify(jwkOf(key))).digest());

function acmeClient(dirUrl, key, { fetchImpl = fetch } = {}) {
  let dir, nonce, kid;
  const take = (r) => { const n = r.headers.get('replay-nonce'); if (n) nonce = n; return r; };
  async function newNonce() { take(await fetchImpl(dir.newNonce, { method: 'HEAD', signal: AbortSignal.timeout(30000) })); }
  async function post(url, payload, { accept, retry = 2 } = {}) {
    if (!nonce) await newNonce();
    const prot = b64u(JSON.stringify({ alg: 'ES256', nonce, url, ...(kid ? { kid } : { jwk: jwkOf(key) }) }));
    const body = payload === null ? '' : b64u(JSON.stringify(payload));
    const signature = b64u(crypto.sign('sha256', Buffer.from(prot + '.' + body), { key, dsaEncoding: 'ieee-p1363' }));
    nonce = null;
    const r = take(await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/jose+json', ...(accept && { accept }) },
      body: JSON.stringify({ protected: prot, payload: body, signature }), signal: AbortSignal.timeout(60000) }));
    const type = r.headers.get('content-type') || '';
    const data = type.includes('json') ? await r.json() : await r.text();
    if (r.status >= 400) {
      if (data?.type === 'urn:ietf:params:acme:error:badNonce' && retry > 0) return post(url, payload, { accept, retry: retry - 1 });
      fail(`ACME ${r.status}：${data?.detail || data?.type || String(data).slice(0, 200)}`);
    }
    return { data, location: r.headers.get('location'), headers: r.headers };
  }
  async function poll(url, done, what) {
    for (let i = 0; i < 60; i++) {
      const { data } = await post(url, null);
      if (done.includes(data.status)) return data;
      if (data.status === 'invalid') fail(`${what}失败：` + JSON.stringify(data.error || data.challenges?.find((c) => c.error)?.error || data).slice(0, 400));
      await new Promise((ok) => setTimeout(ok, 2000));
    }
    fail(what + '超时');
  }
  return {
    async init() {
      dir = await (await fetchImpl(dirUrl, { signal: AbortSignal.timeout(30000) })).json();
      const { location } = await post(dir.newAccount, { termsOfServiceAgreed: true });
      kid = location;
    },
    async order(domain) {
      const { data, location } = await post(dir.newOrder, { identifiers: [{ type: 'dns', value: domain }] });
      return { ...data, url: location };
    },
    authz: (url) => post(url, null).then((r) => r.data),
    accept: (url) => post(url, {}),
    poll,
    finalize: (url, csrDer) => post(url, { csr: b64u(csrDer) }),
    cert: (url) => post(url, null, { accept: 'application/pem-certificate-chain' }).then((r) => r.data),
  };
}

// ---------------------------------------------------------------- OSS（V4 签名，和 tools/publish-update.js 同一套）
function ossClient() {
  const pm = require('./publish-mobile.js');
  const info = pm.feedInfo(), cred = pm.loadCred();
  const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  async function req(method, key, query, body, type) {
    const now = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''), day = now.slice(0, 8);
    const headers = { 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': now };
    if (body) Object.assign(headers, { 'content-md5': crypto.createHash('md5').update(body).digest('base64'), 'content-type': type });
    const signedH = Object.keys(headers).sort();
    const uri = '/' + info.bucket + '/' + key.split('/').map(enc).join('/');
    const canon = [method, uri, query, signedH.map((h) => `${h}:${headers[h]}\n`).join(''), '', 'UNSIGNED-PAYLOAD'].join('\n');
    const scope = `${day}/${info.region}/oss/aliyun_v4_request`;
    const sts = ['OSS4-HMAC-SHA256', now, scope, crypto.createHash('sha256').update(canon).digest('hex')].join('\n');
    const kk = hmac(hmac(hmac(hmac('aliyun_v4' + cred.accessKeySecret, day), info.region), 'oss'), 'aliyun_v4_request');
    headers.authorization = `OSS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope},Signature=${hmac(kk, sts).toString('hex')}`;
    const url = `https://${info.bucket}.oss-${info.region}.aliyuncs.com/${key.split('/').map(enc).join('/')}${query ? '?' + query : ''}`;
    const r = await fetch(url, { method, headers, body: body || undefined, signal: AbortSignal.timeout(60000) });
    const text = await r.text();
    if (!r.ok) {
      const code = (/<Code>([^<]*)/.exec(text) || [])[1] || '';
      fail(`OSS ${method} ${key || '?' + query} 失败：HTTP ${r.status} ${code}` + (code === 'AccessDenied' ? '（RAM 子账号缺权限，见本文件开头）' : ''));
    }
    return text;
  }
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {
    put: (key, body) => req('PUT', key, '', Buffer.from(body), 'text/plain'),
    del: (key) => req('DELETE', key, ''),
    async cnames() {
      const t = await req('GET', '', 'cname');
      return [...t.matchAll(/<Cname>([\s\S]*?)<\/Cname>/g)].map(([, c]) => ({
        domain: (/<Domain>([^<]*)/.exec(c) || [])[1], status: (/<Status>([^<]*)/.exec(c) || [])[1],
        certEnd: (/<ValidEndDate>([^<]*)/.exec(c) || [])[1] || '', certId: (/<CertId>([^<]*)/.exec(c) || [])[1] || '',
      }));
    },
    setCert: (domain, certPem, keyPem) => req('POST', '', 'cname&comp=add', Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<BucketCnameConfiguration><Cname>' +
      `<Domain>${xml(domain)}</Domain><CertificateConfiguration><Certificate>${xml(certPem)}</Certificate>` +
      `<PrivateKey>${xml(keyPem)}</PrivateKey><Force>true</Force></CertificateConfiguration></Cname></BucketCnameConfiguration>`), 'application/xml'),
  };
}

// ---------------------------------------------------------------- 流程
async function issue(domain, { staging = false, dry = false } = {}) {
  const oss = ossClient(), key = accountKey(staging);
  const acme = acmeClient(staging ? ACME.staging : ACME.prod, key);
  log(`签 ${domain}（${staging ? '测试环境' : '正式'}${dry ? '，只签不挂' : ''}）`);
  await acme.init();
  const order = await acme.order(domain);
  const uploaded = [];
  try {
    for (const url of order.authorizations) {
      const a = await acme.authz(url);
      if (a.status === 'valid') continue;
      const ch = a.challenges.find((c) => c.type === 'http-01');
      if (!ch) fail('Let\'s Encrypt 没给 HTTP 验证方式');
      const k = '.well-known/acme-challenge/' + ch.token;
      await oss.put(k, ch.token + '.' + thumbprint(key));
      uploaded.push(k);
      await acme.accept(ch.url);
      await acme.poll(url, ['valid'], '域名验证');
      log('  域名验证通过');
    }
  } finally {
    for (const k of uploaded) await oss.del(k).catch((e) => log('  验证文件没删掉（不影响证书）：' + e.message));
  }
  const certKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await acme.finalize(order.finalize, csr(domain, certKey));
  const done = await acme.poll(order.url, ['valid'], '签发');
  const chain = await acme.cert(done.certificate);
  const leaf = new crypto.X509Certificate(chain);
  if (!leaf.checkPrivateKey(certKey)) fail('签回来的证书和私钥对不上');
  log(`  已签发，有效期到 ${new Date(leaf.validTo).toISOString().slice(0, 10)}`);
  if (dry) return { notAfter: leaf.validTo };
  await oss.setCert(domain, chain, certKey.export({ type: 'pkcs1', format: 'pem' }));
  log('  已挂到 OSS 自定义域名');
  const state = { domain, notBefore: new Date(leaf.validFrom).toISOString(), notAfter: new Date(leaf.validTo).toISOString(), issuedAt: new Date().toISOString() };
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  return state;
}

// 剩不到有效期三分之一就续（90 天证书约在剩 30 天时；以后证书变短也跟着变）
function due(state, now = Date.now()) {
  if (!state?.notAfter) return true;
  const end = Date.parse(state.notAfter), start = Date.parse(state.notBefore || '') || end - 90 * 864e5;
  return end - now < (end - start) / 3;
}

async function main(argv) {
  const cmd = argv[0], arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : null;
  if (cmd === 'issue') {
    const domain = arg('--domain') || state?.domain;
    if (!domain) fail('第一次要给 --domain');
    return issue(domain, { staging: argv.includes('--staging'), dry: argv.includes('--dry') });
  }
  if (cmd === 'renew') {
    if (!state?.domain) fail('还没签过：先跑 issue --domain <域名>');
    // 以 OSS 上实际挂着的为准（控制台手动换过也认）；读不到就用本机记录
    const live = await ossClient().cnames().then((l) => l.find((c) => c.domain === state.domain)).catch(() => null);
    const cur = live?.certEnd ? { ...state, notAfter: new Date(live.certEnd).toISOString() } : state;
    if (!due(cur)) return log(`${state.domain} 证书到 ${cur.notAfter.slice(0, 10)}，还不用续`);
    return issue(state.domain);
  }
  if (cmd === 'status') {
    for (const c of await ossClient().cnames()) log(`${c.domain}  ${c.status}  证书到 ${c.certEnd || '（没挂证书）'}`);
    return;
  }
  fail('用法：node tools/oss-cert.js issue --domain <域名> [--staging] [--dry] | renew | status');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { log('失败：' + (e.oss ? e.message : e.stack || e)); process.exit(1); });
}
module.exports = { csr, der, oid, thumbprint, jwkOf, acmeClient, due };
