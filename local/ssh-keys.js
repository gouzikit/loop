'use strict';
// 回环自管的 SSH 私钥：怎么存、怎么读（docs/ssh-lane.md）。
// - 存：AES-256-GCM 密文（<钥匙>.sealed）。解密用的主密钥在 Windows 上由 DPAPI 按当前用户封装（caller-token.ps1 -Seal），
//   别的系统退回 0600 的密钥文件，只相当于文件权限保护。
// - 用：解开后只在内存里，交给 ssh-agent.js 签名；ssh 那边只看得到公钥文件（.pub）。
// - 以前的明文钥匙照常能读；确认新办法真能登录以后才删（vps-hosts.js、setup.js）。
// 防的是文件被拷走、备份或同步带出去；防不了同一个 Windows 账户下的恶意程序，它自己就能解 DPAPI。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const platform = require('../remote/platform/index.js');
const { writeText } = require('../remote/jsonfile.js');
const { bcryptPbkdf } = require('./bcrypt-pbkdf.js');

const MASTER = 'ssh-keys.key';
const bad = (message, code) => Object.assign(Error(message), code && { code });

// ---------------------------------------------------------------- SSH 的二进制写法
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const str = (v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v); return Buffer.concat([u32(b.length), b]); };
function trim(b) { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.subarray(i); }
// 正整数：去掉前导零，最高位是 1 时补一个零
function mpint(b) {
  const v = trim(b);
  if (v.length === 1 && v[0] === 0) return u32(0);
  return str(v[0] & 0x80 ? Buffer.concat([Buffer.alloc(1), v]) : v);
}
function reader(buf) {
  let at = 0;
  const take = (n) => { if (n > buf.length - at) throw bad('私钥内容不完整'); const b = buf.subarray(at, at + n); at += n; return b; };
  const int = () => take(4).readUInt32BE(0);
  return { byte: () => take(1)[0], u32: int, str: () => take(int()), rest: () => buf.subarray(at) };
}

// ---------------------------------------------------------------- 钥匙本身：内部一律用 JWK
const CURVES = { 'ecdsa-sha2-nistp256': ['nistp256', 'P-256', 32], 'ecdsa-sha2-nistp384': ['nistp384', 'P-384', 48], 'ecdsa-sha2-nistp521': ['nistp521', 'P-521', 66] };
const b64 = (b) => Buffer.from(b).toString('base64url');
const un64 = (s) => Buffer.from(s, 'base64url');
const big = (b) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const unbig = (n) => { const h = n.toString(16); return Buffer.from(h.length % 2 ? '0' + h : h, 'hex'); };
function typeOf(jwk) {
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') return 'ssh-ed25519';
  if (jwk.kty === 'RSA') return 'ssh-rsa';
  const hit = jwk.kty === 'EC' && Object.entries(CURVES).find(([, c]) => c[1] === jwk.crv);
  if (!hit) throw bad('不支持这种私钥，请用 ED25519、RSA 或 ECDSA');
  return hit[0];
}
/** 私钥字段（OpenSSH 私钥文件和 ssh-agent 的「添加钥匙」是同一种排法）→ JWK */
function readFields(r) {
  const type = r.str().toString();
  if (type === 'ssh-ed25519') {
    const x = r.str(), d = r.str();
    if (x.length !== 32 || d.length !== 64) throw bad('ED25519 私钥长度不对');
    return check({ kty: 'OKP', crv: 'Ed25519', x: b64(x), d: b64(d.subarray(0, 32)) });
  }
  if (type === 'ssh-rsa') {
    const [n, e, d, qi, p, q] = Array.from({ length: 6 }, () => trim(r.str()));
    const D = big(d), P = big(p), Q = big(q);
    if (P < 2n || Q < 2n) throw bad('RSA 私钥无效');
    return check({ kty: 'RSA', n: b64(n), e: b64(e), d: b64(d), p: b64(p), q: b64(q), dp: b64(unbig(D % (P - 1n))), dq: b64(unbig(D % (Q - 1n))), qi: b64(qi) });
  }
  const c = CURVES[type];
  if (!c) throw bad(/^sk-/.test(type) ? '这是硬件密钥（FIDO），回环用不了，请换一把普通私钥' : '不支持这种私钥，请用 ED25519、RSA 或 ECDSA');
  const [name, crv, size] = c;
  if (r.str().toString() !== name) throw bad('ECDSA 私钥的曲线对不上');
  const point = r.str(), d = trim(r.str());
  if (point.length !== 1 + size * 2 || point[0] !== 4 || d.length > size) throw bad('ECDSA 私钥无效');
  return check({ kty: 'EC', crv, x: b64(point.subarray(1, 1 + size)), y: b64(point.subarray(1 + size)), d: b64(Buffer.concat([Buffer.alloc(size - d.length), d])) });
}
const RSA_MIN = 2048;
/** 公私两半对得上才收：签一次再验 */
function check(jwk) {
  let key;
  try { key = crypto.createPrivateKey({ key: jwk, format: 'jwk' }); } catch { throw bad('私钥无效'); }
  if (jwk.kty === 'RSA' && big(un64(jwk.n)).toString(2).length < RSA_MIN) throw bad(`RSA 私钥太短，至少要 ${RSA_MIN} 位`);
  const hash = jwk.kty === 'OKP' ? null : 'sha256', probe = crypto.randomBytes(32);
  const pub = crypto.createPublicKey({ key: Object.fromEntries(['kty', 'crv', 'x', 'y', 'n', 'e'].filter((k) => jwk[k]).map((k) => [k, jwk[k]])), format: 'jwk' });
  let ok = false;
  try { ok = crypto.verify(hash, probe, pub, crypto.sign(hash, probe, key)); } catch { /* 下面统一报 */ }
  if (!ok) throw bad('私钥无效：公钥和私钥对不上');
  return jwk;
}
const point = (jwk) => Buffer.concat([Buffer.from([4]), un64(jwk.x), un64(jwk.y)]);
/** 公钥的二进制（authorized_keys 里那串 base64 的原文） */
function blobOf(jwk) {
  const type = typeOf(jwk);
  if (type === 'ssh-ed25519') return Buffer.concat([str(type), str(un64(jwk.x))]);
  if (type === 'ssh-rsa') return Buffer.concat([str(type), mpint(un64(jwk.e)), mpint(un64(jwk.n))]);
  return Buffer.concat([str(type), str(CURVES[type][0]), str(point(jwk))]);
}
function fieldsOf(jwk) {
  const type = typeOf(jwk);
  if (type === 'ssh-ed25519') return Buffer.concat([str(type), str(un64(jwk.x)), str(Buffer.concat([un64(jwk.d), un64(jwk.x)]))]);
  if (type === 'ssh-rsa') return Buffer.concat([str(type), ...['n', 'e', 'd', 'qi', 'p', 'q'].map((k) => mpint(un64(jwk[k])))]);
  return Buffer.concat([str(type), str(CURVES[type][0]), str(point(jwk)), mpint(un64(jwk.d))]);
}
const pubLine = (jwk, comment = '') => [typeOf(jwk), blobOf(jwk).toString('base64'), String(comment).replace(/[\r\n]/g, ' ').trim()].filter(Boolean).join(' ');
const same = (a, b) => blobOf(a).equals(blobOf(b)) && fieldsOf(a).equals(fieldsOf(b));
const generate = () => { const { x, d, kty, crv } = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }); return check({ kty, crv, x, d }); };

// ---------------------------------------------------------------- 文件格式
const PEM_HEAD = '-----BEGIN OPENSSH PRIVATE KEY-----', PEM_TAIL = '-----END OPENSSH PRIVATE KEY-----';
const MAGIC = Buffer.from('openssh-key-v1\0');
const CIPHERS = { 'aes256-ctr': 32, 'aes192-ctr': 24, 'aes128-ctr': 16, 'aes256-cbc': 32, 'aes128-cbc': 16 }; // ssh-keygen 默认 aes256-ctr
const cipherName = (c) => c.replace('aes', 'aes-'); // Node 的叫法多一条横线
/** 给了口令就按 ssh-keygen 的默认办法加密，明文不经过磁盘 */
function toOpenSSH(jwk, comment = '', passphrase = '') {
  const n = crypto.randomBytes(4), block = passphrase ? 16 : 8;
  let body = Buffer.concat([n, n, fieldsOf(jwk), str(comment)]);
  const pad = (block - body.length % block) % block;
  body = Buffer.concat([body, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  let head = [str('none'), str('none'), str('')];
  if (passphrase) {
    const salt = crypto.randomBytes(16), rounds = 24, k = bcryptPbkdf(passphrase, salt, rounds, 48);
    const c = crypto.createCipheriv('aes-256-ctr', k.subarray(0, 32), k.subarray(32));
    body = Buffer.concat([c.update(body), c.final()]);
    head = [str('aes256-ctr'), str('bcrypt'), str(Buffer.concat([str(salt), u32(rounds)]))];
  }
  const all = Buffer.concat([MAGIC, ...head, u32(1), str(blobOf(jwk)), str(body)]);
  return PEM_HEAD + '\n' + all.toString('base64').replace(/.{1,70}/g, '$&\n') + PEM_TAIL + '\n';
}
/** 私钥文件的文字 → JWK。有口令的在内存里解 */
function parse(text, passphrase = '') {
  const s = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!s) throw bad('没有填私钥');
  if (s.length > 64 * 1024) throw bad('私钥内容太长，请确认选对了文件');
  if (/^PuTTY-User-Key-File/.test(s)) throw bad('这是 PuTTY 的 .ppk 私钥。请用 PuTTYgen 打开它，选 Conversions → Export OpenSSH key 导出后再用');
  if (/^(?:ssh-|ecdsa-sha2-|sk-)\S+ AAAA/.test(s)) throw bad('这是公钥。这里要填私钥，也就是没有 .pub 后缀的那个文件');
  const m = s.startsWith(PEM_HEAD + '\n') && s.endsWith('\n' + PEM_TAIL) && /^([A-Za-z0-9+/=\s]+)$/.exec(s.slice(PEM_HEAD.length + 1, -PEM_TAIL.length - 1));
  if (m) {
    const raw = Buffer.from(m[1], 'base64');
    if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw bad('私钥内容不完整');
    const r = reader(raw.subarray(MAGIC.length)), cipher = r.str().toString(), kdf = r.str().toString(), kdfOpts = r.str();
    if (r.u32() !== 1) throw bad('一个文件里有多把私钥，请只留一把');
    const pub = r.str(); let body = r.str();
    if (cipher !== 'none') {
      if (!passphrase) throw bad('这把私钥有口令，请把口令也填上');
      const o = reader(kdfOpts), size = CIPHERS[cipher], salt = size && kdf === 'bcrypt' && o.str(), rounds = salt && o.u32();
      if (!salt || rounds < 1 || rounds > 500) throw bad('这把私钥的加密方式回环读不了。请用 ssh-keygen -p 重新设一次口令再用');
      const k = bcryptPbkdf(passphrase, salt, rounds, size + 16), d = crypto.createDecipheriv(cipherName(cipher), k.subarray(0, size), k.subarray(size)).setAutoPadding(false);
      try { body = Buffer.concat([d.update(body), d.final()]); } catch { throw bad('私钥内容不完整'); }
    }
    const inner = reader(body);
    if (inner.u32() !== inner.u32()) throw bad(cipher === 'none' ? '私钥内容不完整' : '私钥解不开：口令不对，或文件不完整');
    const jwk = readFields(inner);
    if (!blobOf(jwk).equals(pub)) throw bad('私钥无效：公钥和私钥对不上');
    return jwk;
  }
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(s)) throw bad('看不懂这份私钥。请把整个私钥文件的内容贴进来，包括 BEGIN 和 END 两行');
  if (!passphrase && /^-----BEGIN ENCRYPTED|^Proc-Type: 4,ENCRYPTED/m.test(s)) throw bad('这把私钥有口令，请把口令也填上');
  let key;
  try { key = crypto.createPrivateKey({ key: s, ...(passphrase && { passphrase }) }); }
  catch { throw bad(passphrase ? '私钥解不开：口令不对，或文件不完整' : '私钥读不出来，文件可能不完整'); }
  let jwk;
  try { jwk = key.export({ format: 'jwk' }); } catch { throw bad('不支持这种私钥，请用 ED25519、RSA 或 ECDSA'); }
  typeOf(jwk);
  return check(jwk);
}

// ---------------------------------------------------------------- 存取
/** dir：放主密钥的目录。钥匙文件可以在别处；密文认文件名，互相调换打不开 */
function store(dir, { secret = (create) => require('./caller-auth.js').readSecret(dir, MASTER, create, true) } = {}) {
  let cached = null;
  // 只有要存新钥匙时才许建主密钥：读的时候发现没了就报错，不能悄悄换一把
  function master(create) {
    if (!cached) {
      const fresh = !fs.existsSync(path.join(dir, MASTER));
      if (!create && fresh) throw bad('SSH 钥匙的解密密钥不见了');
      let k;
      try { k = Buffer.from(secret(create), 'hex'); }
      catch (e) { throw bad(`打不开 SSH 钥匙的解密密钥 ${path.join(dir, MASTER)}（${e.message}）。如果换过 Windows 账户，把这个文件改个名再试；用它存的钥匙要重新添加`); }
      if (k.length !== 32) throw bad('SSH 钥匙的解密密钥格式不对');
      if (fresh && !k.equals(Buffer.from(secret(false), 'hex'))) throw bad('SSH 钥匙的解密密钥存下后读不回来，没有继续'); // 刚建的先从盘上读回一遍，再拿它加密
      cached = k;
    }
    return cached;
  }
  const sealed = (file) => file + '.sealed';
  const aad = (file) => Buffer.from('vpsc-ssh-key/v1\0' + path.basename(file));
  function seal(file, text) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', master(true), iv);
    c.setAAD(aad(file));
    const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') });
  }
  const open = (file) => parse(openText(file));
  function openText(file) {
    const raw = platform.privateRead(sealed(file)); // 没有就抛 ENOENT
    try {
      const x = JSON.parse(raw);
      if (x.v !== 1) throw Error();
      const d = crypto.createDecipheriv('aes-256-gcm', master(false), Buffer.from(x.iv, 'base64'), { authTagLength: 16 });
      d.setAAD(aad(file));
      d.setAuthTag(Buffer.from(x.tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(x.ct, 'base64')), d.final()]).toString('utf8');
    } catch { throw bad('SSH 钥匙解不开。它只能由当初保存它的 Windows 账户在这台电脑上打开', 'SEALED'); }
  }
  const exists = (f) => fs.existsSync(f);
  const plain = (file) => parse(fs.readFileSync(file, 'utf8'));
  /** 有明文的先用明文（还没迁移完，或装回过旧版），没有再开密文 */
  const get = (file) => exists(file) ? plain(file) : open(file);
  const has = (file) => exists(file) || exists(sealed(file));
  function writePub(file, jwk, comment) {
    if (!writeText(file + '.pub', pubLine(jwk, comment) + '\n')) throw bad('本机公钥保存失败');
  }
  /** 存一把新的。已经有同名的（私钥或公钥）就拒绝，原来的不动 */
  function create(file, jwk, comment = '') {
    if (has(file) || exists(file + '.pub')) throw bad('已经有同名的钥匙', 'EEXIST');
    platform.privateWrite(sealed(file), seal(file, toOpenSSH(jwk, comment)), { exclusive: true });
    try {
      if (!same(open(file), jwk)) throw bad('钥匙存下后核对不一致');
      writePub(file, jwk, comment);
    } catch (e) { fs.rmSync(sealed(file), { force: true }); throw e; }
    return pubLine(jwk, comment);
  }
  /** 换成另一把：公钥没写成就把原来的密文放回去，两个文件始终是一对 */
  function put(file, jwk, comment = '') {
    const old = has(file) ? get(file) : null, was = commentOf(file);
    platform.privateWrite(sealed(file), seal(file, toOpenSSH(jwk, comment)));
    try {
      if (!same(open(file), jwk)) throw bad('钥匙存下后核对不一致');
      writePub(file, jwk, comment);
    } catch (e) {
      if (old) platform.privateWrite(sealed(file), seal(file, toOpenSSH(old, was))); else fs.rmSync(sealed(file), { force: true });
      throw e;
    }
    if (exists(file)) wipe(file);
  }
  /** 公钥文件丢了就从私钥重算 */
  function ensurePub(file, comment = '') { if (!exists(file + '.pub')) writePub(file, get(file), comment); }
  /**
   * 明文迁成密文。任何一步出错，明文都还在：
   * 原文加密落盘 → 从盘上重新解封、解密，和原文逐字比 → 挪开明文，prove 用密文那条路真登录一次 → 成了才覆写删除明文，不成就放回去
   */
  async function migrate(file, prove) {
    if (!exists(file)) return false;
    const text = fs.readFileSync(file, 'utf8'), jwk = parse(text);
    platform.privateWrite(sealed(file), seal(file, text));
    for (const f of [path.join(dir, MASTER), sealed(file)]) flush(f);
    cached = null; // 不用内存里那份：重新从盘上解封，才算真能打开
    let back = '';
    try { back = openText(file); } catch { /* 下面统一报 */ }
    if (back !== text) { fs.rmSync(sealed(file), { force: true }); throw bad('加密后的钥匙读回来和原来不一致，没有动原来的'); }
    if (!exists(file + '.pub')) writePub(file, jwk, commentOf(file));
    const aside = file + '.moving';
    fs.renameSync(file, aside);
    let ok = false;
    try { ok = await prove(); } finally { if (!ok) fs.renameSync(aside, file); }
    if (ok) wipe(aside);
    return ok;
  }
  /** 上次迁到一半退出：密文能开就清掉挪开的明文，不能开就放回去 */
  function recover(file) {
    const aside = file + '.moving';
    if (!exists(aside)) return;
    let ok = false;
    try { ok = same(open(file), plain(aside)); } catch { /* 开不了：放回去 */ }
    if (ok) wipe(aside); else if (!exists(file)) fs.renameSync(aside, file);
  }
  function commentOf(file) { try { return fs.readFileSync(file + '.pub', 'utf8').trim().split(/\s+/).slice(2).join(' '); } catch { return ''; } }
  // 断电也不能丢：确认真写到盘上，才轮得到删明文
  function flush(file) { if (!exists(file)) return; const fd = fs.openSync(file, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  // 先盖掉内容再删。固态硬盘上不保证盖到原来那几块，挡的是误恢复，不是取证
  function wipe(file) {
    try { const fd = fs.openSync(file, 'r+'); try { fs.writeSync(fd, Buffer.alloc(fs.fstatSync(fd).size)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* 盖不了也要删 */ }
    fs.rmSync(file, { force: true });
  }
  function remove(file) {
    for (const f of [file, file + '.moving']) if (exists(f)) wipe(f);
    for (const f of [sealed(file), file + '.pub']) fs.rmSync(f, { force: true });
  }
  /** 导出一份能直接用的明文私钥（人要自己登服务器时） */
  const exportPlain = (file, target) => platform.privateWrite(target, toOpenSSH(get(file), commentOf(file)), { exclusive: true });
  return { get, has, create, put, ensurePub, migrate, recover, remove, exportPlain, isPlain: exists };
}

module.exports = { store, parse, generate, toOpenSSH, pubLine, blobOf, typeOf, readFields, same, reader, u32, str, mpint, MASTER };
