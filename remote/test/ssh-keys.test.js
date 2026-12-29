'use strict';
// 回环自管的 SSH 私钥（docs/ssh-lane.md）：读得懂常见格式、存成密文、从旧明文安全迁过来；内置 agent 只签名不给钥匙。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const keys = require('../../local/ssh-keys.js');
const { agent, MSG } = require('../../local/ssh-agent.js');

const MASTER = 'ab'.repeat(32);
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-keys-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
// 主密钥由假的 DPAPI 给；create 时才落地文件，和真的一样
const store = (dir, hex = MASTER) => keys.store(dir, { secret: (create) => { const f = path.join(dir, keys.MASTER); if (create && !fs.existsSync(f)) fs.writeFileSync(f, 'sealed'); return hex; } });
const pem = (type, opts, enc = {}) => crypto.generateKeyPairSync(type, { ...opts, privateKeyEncoding: { type: 'pkcs8', format: 'pem', ...enc }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
const KINDS = [['ed25519', {}], ['rsa', { modulusLength: 2048 }], ['ec', { namedCurve: 'P-256' }], ['ec', { namedCurve: 'P-384' }], ['ec', { namedCurve: 'P-521' }]];

test('常见格式都认，转成 OpenSSH 再读回来是同一把；公钥行能直接放进服务器', () => {
  for (const [type, o] of KINDS) {
    const k = keys.parse(pem(type, o)), back = keys.parse(keys.toOpenSSH(k, 'x').replace(/\n/g, '\r\n'));
    assert.ok(keys.same(k, back), type);
    assert.match(keys.pubLine(k, 'a\nb'), /^(ssh-|ecdsa-)\S+ AAAA\S+ a b$/);
  }
  assert.ok(keys.same(keys.parse(pem('ed25519', {}, { cipher: 'aes-256-cbc', passphrase: 'p' }), 'p'), keys.parse(pem('ed25519', {}))) === false);
});

test('贴错东西说得清楚是什么、该怎么办', () => {
  const k = keys.generate();
  for (const [text, want, pass] of [
    ['', /没有填私钥/], ['PuTTY-User-Key-File-3: ssh-ed25519\n', /PuTTYgen/], [keys.pubLine(k), /这是公钥/], ['hello', /BEGIN 和 END/],
    [pem('ed25519', {}, { cipher: 'aes-256-cbc', passphrase: 'p' }), /有口令/], [pem('ed25519', {}, { cipher: 'aes-256-cbc', passphrase: 'p' }), /口令不对/, 'q'],
    [pem('rsa', { modulusLength: 1024 }), /太短/], [pem('x25519', {}), /不支持这种私钥/], [keys.toOpenSSH(k).replace(/.{30}\n-----END/, '\n-----END'), /不完整|无效/],
  ]) assert.throws(() => keys.parse(text, pass), want);
  const other = keys.generate(); // 公钥私钥拼错的不能收
  assert.throws(() => keys.parse(keys.toOpenSSH({ ...k, x: other.x })), /对不上/);
});

test('存下去只有密文和公钥；换主密钥、改内容、挪文件名都打不开，而且不会动原文件', (t) => {
  const dir = tmp(t), s = store(dir), k = keys.generate(), f = path.join(dir, 'a.admin');
  const pub = s.create(f, k, 'me');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.admin.pub', 'a.admin.sealed', keys.MASTER]);
  for (const n of fs.readdirSync(dir)) assert.doesNotMatch(fs.readFileSync(path.join(dir, n), 'utf8'), /PRIVATE KEY/);
  assert.equal(fs.readFileSync(f + '.pub', 'utf8').trim(), pub);
  assert.ok(keys.same(store(dir).get(f), k));
  assert.throws(() => s.create(f, keys.generate()), (e) => e.code === 'EEXIST');
  const before = fs.readFileSync(f + '.sealed', 'utf8');
  assert.throws(() => store(dir, 'cd'.repeat(32)).get(f), (e) => e.code === 'SEALED' && /Windows 账户/.test(e.message));
  fs.renameSync(f + '.sealed', path.join(dir, 'b.admin.sealed')); // 改名而不是复制：复制出来的权限不对，还没到解密就被拒
  assert.throws(() => s.get(path.join(dir, 'b.admin')), /解不开/);
  fs.renameSync(path.join(dir, 'b.admin.sealed'), f + '.sealed');
  const x = JSON.parse(before); x.ct = x.ct.replace(/^./, (c) => c === 'A' ? 'B' : 'A'); fs.writeFileSync(f + '.sealed', JSON.stringify(x));
  assert.throws(() => store(dir).get(f), /解不开/);
  fs.writeFileSync(f + '.sealed', before);
  const broken = keys.store(dir, { secret: () => { throw Error('DPAPI'); } });
  assert.throws(() => broken.create(path.join(dir, 'c.admin'), k), /换过 Windows 账户/); assert.equal(fs.existsSync(path.join(dir, 'c.admin.sealed')), false);
  fs.rmSync(path.join(dir, keys.MASTER));
  assert.throws(() => store(dir).get(f), /解不开/);
  assert.equal(fs.existsSync(path.join(dir, keys.MASTER)), false, '读的时候不许悄悄换一把主密钥');
});

test('旧明文迁移：真登录成了才删明文；没成放回去；中途退出下次收尾', async (t) => {
  const dir = tmp(t), s = store(dir), k = keys.generate(), f = path.join(dir, 'h.admin');
  fs.writeFileSync(f, keys.toOpenSSH(k, 'old')); fs.writeFileSync(f + '.pub', keys.pubLine(k, 'old') + '\n');
  assert.ok(keys.same(s.get(f), k), '没迁之前照常能读');
  assert.equal(await s.migrate(f, async () => { assert.equal(fs.existsSync(f), false, '试登录时明文已挪开'); return false; }), false);
  assert.ok(fs.existsSync(f), '没登上：明文放回原处');
  await assert.rejects(s.migrate(f, async () => { throw Error('net'); }), /net/);
  assert.ok(fs.existsSync(f));
  assert.equal(await s.migrate(f, async () => true), true);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => /admin/.test(n)).sort(), ['h.admin.pub', 'h.admin.sealed']);
  assert.ok(keys.same(s.get(f), k));
  // 停在「挪开了还没确认」：密文好的就清掉明文，密文坏的就放回
  fs.writeFileSync(f + '.moving', keys.toOpenSSH(k)); s.recover(f);
  assert.deepEqual([fs.existsSync(f + '.moving'), fs.existsSync(f)], [false, false]);
  fs.writeFileSync(f + '.moving', keys.toOpenSSH(k)); fs.writeFileSync(f + '.sealed', '{}'); s.recover(f);
  assert.deepEqual([fs.existsSync(f + '.moving'), fs.existsSync(f)], [false, true]);
  assert.ok(keys.same(s.get(f), k));
  s.remove(f);
  assert.deepEqual(fs.readdirSync(dir), [keys.MASTER]);
});

test('迁移防失联：读回来对不上、解不开、主密钥没存住，都不动明文', async (t) => {
  const dir = tmp(t), k = keys.generate(), f = path.join(dir, 'h.admin'), text = keys.toOpenSSH(k, '备注').replace(/\n/g, '\r\n'), never = async () => assert.fail('没核对过就不该去登录');
  fs.writeFileSync(f, text);
  // 主密钥写下去和读回来不是同一把：连密文都不留
  let n = 0; const flaky = keys.store(dir, { secret: () => (n++ ? 'cd' : 'ab').repeat(32) });
  await assert.rejects(flaky.migrate(f, never), /读不回来/);
  assert.deepEqual([fs.readFileSync(f, 'utf8') === text, fs.existsSync(f + '.sealed')], [true, false]);
  // 存完以后从盘上重新解封得到另一把：读不回原文
  fs.writeFileSync(path.join(dir, keys.MASTER), 'x'); n = 0;
  await assert.rejects(keys.store(dir, { secret: () => (n++ ? 'cd' : 'ab').repeat(32) }).migrate(f, never), /和原来不一致/);
  assert.deepEqual([fs.readFileSync(f, 'utf8') === text, fs.existsSync(f + '.sealed')], [true, false]);
  assert.equal(await store(dir).migrate(f, async () => true), true);
  assert.equal(fs.existsSync(f), false); assert.ok(keys.same(store(dir).get(f), k));
});

test('导出：人要自己登服务器时给一份能直接用的明文，已有同名文件不覆盖', (t) => {
  const dir = tmp(t), s = store(dir), k = keys.generate(), f = path.join(dir, 'a.admin'), out = path.join(dir, 'a.left');
  s.create(f, k); s.exportPlain(f, out);
  assert.ok(keys.same(keys.parse(fs.readFileSync(out, 'utf8')), k));
  assert.throws(() => s.exportPlain(f, out), (e) => e.code === 'EEXIST');
});

// ---------------------------------------------------------------- agent
const { str, u32, reader } = keys;
function client(address) {
  const s = net.connect(address); let buf = Buffer.alloc(0); const waiting = [];
  s.on('error', () => {});
  s.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) { const n = buf.readUInt32BE(0); waiting.shift()?.(buf.subarray(4, 4 + n)); buf = buf.subarray(4 + n); } });
  return { sock: s, ask: (m) => new Promise((r) => { waiting.push(r); s.write(str(m)); }) };
}
const signReq = (k, data, flags) => Buffer.concat([Buffer.from([MSG.SIGN]), str(keys.blobOf(k)), str(data), u32(flags)]);
const pubOf = (k) => crypto.createPublicKey({ key: Object.fromEntries(Object.entries(k).filter(([n]) => ['kty', 'crv', 'x', 'y', 'n', 'e'].includes(n))), format: 'jwk' });

test('agent：列公钥、签名都对；SHA-1 签名、不认识的钥匙、外面送来的钥匙都拒绝；关了就连不上', async (t) => {
  const a = agent(); t.after(() => a.close());
  const all = KINDS.map(([type, o]) => keys.parse(pem(type, o)));
  all.forEach((k, i) => a.add('k' + i, k, 'c' + i));
  const c = client(a.listen()), data = crypto.randomBytes(300);
  const list = reader(await c.ask(Buffer.from([MSG.LIST])));
  assert.deepEqual([list.byte(), list.u32()], [MSG.KEYS, all.length]);
  assert.ok(list.str().equals(keys.blobOf(all[0]))); assert.equal(list.str().toString(), 'c0');
  for (const k of all) {
    const r = reader(await c.ask(signReq(k, data, k.kty === 'RSA' ? 4 : 0)));
    assert.equal(r.byte(), MSG.SIGNED);
    const sig = reader(r.str()), type = sig.str().toString(), raw = sig.str();
    if (k.kty === 'EC') {
      const rs = reader(raw), n = { 'P-256': 32, 'P-384': 48, 'P-521': 66 }[k.crv];
      const pad = (b) => { b = b[0] === 0 ? b.subarray(1) : b; return Buffer.concat([Buffer.alloc(n - b.length), b]); };
      const joined = Buffer.concat([pad(rs.str()), pad(rs.str())]);
      assert.ok(crypto.verify({ 'P-256': 'sha256', 'P-384': 'sha384', 'P-521': 'sha512' }[k.crv], data, { key: pubOf(k), dsaEncoding: 'ieee-p1363' }, joined), k.crv);
    } else {
      assert.equal(type, k.kty === 'RSA' ? 'rsa-sha2-512' : 'ssh-ed25519');
      assert.ok(crypto.verify(k.kty === 'RSA' ? 'sha512' : null, data, pubOf(k), raw));
    }
  }
  const refused = async (m) => assert.equal((await c.ask(m))[0], MSG.FAILURE);
  await refused(signReq(all[1], data, 0));
  await refused(signReq(keys.generate(), data, 0));
  await refused(Buffer.concat([Buffer.from([MSG.ADD]), str('ssh-ed25519')]));
  await refused(Buffer.from([27, 1, 2, 3]));
  await refused(Buffer.from([MSG.SIGN, 0, 0, 1]));
  a.drop('k0'); await refused(signReq(all[0], data, 0));
  const closed = new Promise((r) => c.sock.once('close', r)); a.close(); await closed;
});

test('agent：超长的请求直接断开', async (t) => {
  const a = agent(); t.after(() => a.close());
  const c = client(a.listen()); const closed = new Promise((r) => c.sock.once('close', r));
  c.sock.write(Buffer.from([0x7f, 0xff, 0xff, 0xff])); await closed;
});

test('带口令的 OpenSSH 私钥：加密和解开都在内存里；口令不对、没填、改过内容都说清楚', () => {
  const k = keys.generate(), text = keys.toOpenSSH(k, 'c', '口令 1');
  assert.ok(keys.same(keys.parse(text, '口令 1'), k)); assert.notEqual(text, keys.toOpenSSH(k, 'c', '口令 1'), '每次换盐');
  assert.throws(() => keys.parse(text), /有口令/); assert.throws(() => keys.parse(text, 'x'), /口令不对/);
  const raw = Buffer.from(text.split('\n').slice(1, -2).join(''), 'base64'); raw.write('aes999', raw.indexOf('aes256'));
  assert.throws(() => keys.parse('-----BEGIN OPENSSH PRIVATE KEY-----\n' + raw.toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----', '口令 1'), /ssh-keygen -p/);
});
