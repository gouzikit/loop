'use strict';
// AI 账号页一键安装：国内镜像 + 官方签名核对、进度 / 暂停 / 续传、反重力经代理、装完真跑一次
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { installer, unpacker, cleanProxy } = require('../../local/cli-install.js');
const npm = require('../../local/npm-official.js');
const bins = require('../cli-bins.js');

const tmp = (t) => { const d = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-inst-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const sha512 = (b, enc = 'base64') => crypto.createHash('sha512').update(b).digest(enc);
const until = async (ok) => { for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), '等不到'); };
function tarOf(entries) {
  const blocks = [];
  for (const [name, data] of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KEYS = { test: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
const signs = (name, version, integrity) => [{ keyid: 'test', sig: crypto.sign('sha256', Buffer.from(`${name}@${version}:${integrity}`), pair.privateKey).toString('base64') }];

// 假的两个 npm 源 + 反重力官方源。mirror / official 为 false 就是连不上；google(proxy) 决定经哪条网络能到 Google
function world({ mirror = true, official = true, google = () => true, tamper = () => {} } = {}) {
  const exe = { claude: Buffer.concat([Buffer.from('claude'), crypto.randomBytes(5000)]), codex: crypto.randomBytes(4000), agy: crypto.randomBytes(6000) };
  const pkgs = {}, files = {};
  const add = (name, version, entries, tag) => {
    const tgz = tarOf(entries.map(([n, d]) => ['package/' + n, Buffer.from(d)])), integrity = 'sha512-' + sha512(tgz);
    const meta = { name, version, dist: { integrity, size: tgz.length, signatures: signs(name, version, integrity) } };
    pkgs[`${name}/${version}`] = meta; if (tag) pkgs[`${name}/${tag}`] = meta;
    files[`${name}/-/${name.split('/').pop()}-${version}.tgz`] = tgz;
  };
  add('@anthropic-ai/claude-code', '2.1.9', [['package.json', '{"name":"@anthropic-ai/claude-code","version":"2.1.9"}'], ['cli.js', 'x']], 'latest');
  add('@anthropic-ai/claude-code-win32-x64', '2.1.9', [['package.json', '{}'], ['claude.exe', exe.claude]]);
  add('@openai/codex', '0.5.0', [['package.json', '{}']], 'latest');
  add('@openai/codex', '0.5.0-win32-x64', [['package.json', '{"name":"@openai/codex","version":"0.5.0-win32-x64"}'], ['vendor/x86_64-pc-windows-msvc/bin/codex.exe', exe.codex], ['vendor/x86_64-pc-windows-msvc/codex-path/rg.exe', 'rg']]);
  tamper(pkgs, files);
  const log = [], state = { gate: 0 };
  const route = (proxy) => async (url, { headers = {}, signal } = {}) => {
    log.push([proxy, url, headers.range || '']);
    signal?.throwIfAborted();
    const send = (data) => {
      const range = headers.range && /bytes=(\d+)-(\d*)/.exec(headers.range), from = range ? Number(range[1]) : 0;
      const body = data.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined), h = range ? { 'content-range': `bytes ${from}-${from + body.length - 1}/${data.length}` } : {};
      if (state.gate && !(range?.[2]) && data.length > 3000) return new Response(new ReadableStream({ start(c) { c.enqueue(body.subarray(0, state.gate)); signal.addEventListener('abort', () => c.error(Error('aborted'))); } }), { status: range ? 206 : 200, headers: h });
      return new Response(body, { status: range ? 206 : 200, headers: h });
    };
    const u = new URL(url);
    for (const [base, up] of [[npm.MIRROR, mirror], [npm.OFFICIAL, official]]) if (url.startsWith(base)) {
      if (!up) throw Error('connect ETIMEDOUT');
      const key = url.slice(base.length);
      if (files[key]) return send(files[key]);
      const meta = pkgs[key]; if (!meta) return new Response('no', { status: 404 });
      return Response.json(base === npm.OFFICIAL ? { ...meta, dist: { ...meta.dist, size: undefined } } : meta); // 官方源不给大小
    }
    if (!google(proxy)) throw Error('connect ECONNRESET');
    if (u.pathname.startsWith('/manifests/')) return Response.json({ version: '1.6.4', url: 'https://storage.googleapis.com/antigravity-public/a/cli.exe', sha512: sha512(exe.agy, 'hex') });
    return send(exe.agy);
  };
  return { exe, route, log, state };
}
function make(t, w, more = {}) {
  const home = tmp(t), dir = path.join(home, 'node'), ran = [], ready = [];
  const I = installer(dir, { route: w.route, keys: KEYS, where: { home }, plat: 'win32', arch: 'x64', net: { tickMs: 20 }, unpack: unpacker(process.platform === 'win32' ? undefined : 'tar'),
    check: async (id, exe) => { ran.push([id, exe]); return true; }, onReady: (id) => ready.push(id), ...more });
  return { I, home, dir, ran, ready, exe: (id) => bins.ownExe(id, { home, arch: 'x64' }) };
}

test('npm 官方签名：真公钥认得真签名，改一个字就不认；没见过的公钥向官方要；不认识又要不到就拒绝', async () => {
  const dist = { integrity: 'sha512-b9yS5gEnQTGbNsu3FIhbqlgQ9g7Yplc9VCZWuOHR2Y4Wc996iZ/u8+3BE8W2IkPGn0+iqnaX/7gQ+NZbL3OHGA==',
    signatures: [{ sig: 'MEYCIQD3fkV/C54hqZFFicCNeZFMM+pVJFD8dMZz0lj7zw50pQIhAJlvSng9brM2b45qUbXwByJZ85ALTSjA9BY7ZOCexU4U', keyid: 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U' }] };
  const name = '@anthropic-ai/claude-code-win32-x64';
  assert.equal(npm.signed(name, '2.1.358', dist, npm.KEYS), true);
  assert.equal(npm.signed(name, '2.1.359', dist, npm.KEYS), false);
  assert.equal(npm.signed(name, '2.1.358', { ...dist, integrity: 'sha512-' + sha512('x') }, npm.KEYS), false);
  const integrity = 'sha512-' + sha512('pkg'), meta = { name: 'a', version: '1.0.0', dist: { integrity, signatures: signs('a', '1.0.0', integrity) } };
  const ask = (keys) => npm.lookup('a', 'latest', { registries: [npm.MIRROR], getJson: async (url) => url === npm.OFFICIAL + '-/npm/v1/keys' ? { keys } : meta });
  assert.equal((await ask([{ keyid: 'test', key: KEYS.test, expires: null }])).version, '1.0.0', 'npm 换了公钥');
  await assert.rejects(ask([{ keyid: 'test', key: KEYS.test, expires: '2020-01-01T00:00:00Z' }]), /签名/, '过期的不用');
  await assert.rejects(ask([]), /签名/);
});

test('Claude：从国内镜像装好，目录和 npm 装的一样，装完真跑一次再报好；再点不重下', async (t) => {
  const w = world(), h = make(t, w);
  assert.deepEqual([h.I.view('claude').state, h.I.view('claude').supported], ['none', true]);
  assert.equal(h.I.start('claude').state, 'resolving');
  await h.I.idle('claude');
  const v = h.I.view('claude');
  assert.equal(v.state, 'ready', v.err); assert.equal(v.version, '2.1.9'); assert.equal(v.got, v.size);
  assert.deepEqual(fs.readFileSync(h.exe('claude')), w.exe.claude);
  assert.equal(require('../../local/cli-update.js').claudeRoot(h.exe('claude')), bins.ownHome('claude', { home: h.home }), '自动更新认得');
  assert.deepEqual([h.ran, h.ready], [[['claude', h.exe('claude')]], ['claude']]);
  assert.ok(w.log.every(([p, u]) => p === '' && u.startsWith(npm.MIRROR)), '不走代理、不碰官方源');
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'tools', 'dl')), [], '压缩包清掉');
  const n = w.log.length;
  h.I.start('claude'); await h.I.idle('claude');
  assert.equal(w.log.length, n, '装过又能跑：不重下');
  // 程序被杀毒软件删了：再点会重新装回来
  fs.rmSync(h.exe('claude'));
  assert.equal(h.I.view('claude').state, 'none');
  h.I.start('claude'); await h.I.idle('claude');
  assert.equal(h.I.view('claude').state, 'ready', h.I.view('claude').err); assert.ok(fs.existsSync(h.exe('claude')));
});

test('Codex：镜像连不上换官方源（官方源不给大小，自己问）；整个包解出来，自动更新认得', async (t) => {
  const w = world({ mirror: false }), h = make(t, w);
  h.I.start('codex'); await h.I.idle('codex');
  assert.equal(h.I.view('codex').state, 'ready', h.I.view('codex').err);
  assert.deepEqual(fs.readFileSync(h.exe('codex')), w.exe.codex);
  assert.ok(fs.existsSync(path.join(bins.ownHome('codex', { home: h.home }), 'vendor', 'x86_64-pc-windows-msvc', 'codex-path', 'rg.exe')));
  assert.equal(require('../../local/cli-update.js').codexRoot(h.exe('codex'), 'x64'), bins.ownHome('codex', { home: h.home }));
});

test('被动过手脚的不装：镜像改了哈希过不了签名、改了包过不了哈希；两个源都坏就报错，什么都不留下', async (t) => {
  const swap = world({ official: false, tamper: (pkgs, files) => {
    const evil = tarOf([['package/claude.exe', Buffer.alloc(5000, 1)]]), k = '@anthropic-ai/claude-code-win32-x64';
    files[`${k}/-/claude-code-win32-x64-2.1.9.tgz`] = evil; pkgs[k + '/2.1.9'] = { ...pkgs[k + '/2.1.9'], dist: { ...pkgs[k + '/2.1.9'].dist, integrity: 'sha512-' + sha512(evil), size: evil.length } };
  } });
  const a = make(t, swap);
  a.I.start('claude'); await a.I.idle('claude');
  assert.equal(a.I.view('claude').state, 'error');
  assert.ok(!fs.existsSync(a.exe('claude'))); assert.deepEqual([a.ran, a.ready], [[], []]);
  const body = world({ tamper: (_, files) => { const k = '@openai/codex/-/codex-0.5.0-win32-x64.tgz'; files[k] = Buffer.alloc(files[k].length, 1); } }), b = make(t, body);
  b.I.start('codex'); await b.I.idle('codex');
  assert.match(b.I.view('codex').err, /校验不通过/); assert.ok(!fs.existsSync(b.exe('codex')));
});

test('暂停后接着下；下好但打不开的说是杀毒软件拦了，不报「装好了」', async (t) => {
  const w = world(); w.state.gate = 1000;
  let ok = false; const h = make(t, w, { check: async () => ok });
  h.I.start('codex');
  await until(() => h.I.view('codex').got >= 1000);
  assert.equal(h.I.view('codex').state, 'downloading');
  assert.equal(h.I.start('codex').state, 'downloading', '连点两次还是同一次安装');
  assert.equal((await h.I.cancel('codex')).state, 'paused');
  w.state.gate = 0;
  h.I.start('codex'); await h.I.idle('codex');
  assert.ok(w.log.some(([, u, r]) => u.includes('win32-x64') && r === 'bytes=1000-'), '从断的地方接着');
  assert.equal(h.I.view('codex').state, 'error'); assert.match(h.I.view('codex').err, /打不开.*杀毒软件/); assert.deepEqual(h.ready, []);
  ok = true; h.I.start('codex'); await h.I.idle('codex');
  assert.equal(h.I.view('codex').state, 'ready'); assert.deepEqual(h.ready, ['codex']);
});

test('反重力：系统代理和直连都不通就要代理；填了代理装好，地址不出现在状态和日志里', async (t) => {
  const good = 'http://user:secret@127.0.0.1:7897', w = world({ google: (p) => p === good }), logs = [];
  const h = make(t, w, { sysProxy: () => 'http://127.0.0.1:1080', own: () => 'http://u:p@far.example:1', log: (m) => logs.push(m) });
  h.I.start('agy'); await h.I.idle('agy');
  const v = h.I.view('agy');
  assert.deepEqual([v.state, v.needProxy], ['error', true]); assert.match(v.err, /代理软件/);
  assert.deepEqual([...new Set(w.log.map(([p]) => p))], ['http://127.0.0.1:1080', ''], '先系统代理再直连；账号自己的按量代理不拿来下几百 MB');
  assert.throws(() => h.I.start('agy', { proxy: '随便写' }), /照这个样子填/);
  h.I.start('agy', { proxy: good }); await h.I.idle('agy');
  assert.equal(h.I.view('agy').state, 'ready', h.I.view('agy').err);
  assert.equal(h.exe('agy'), path.join(h.home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'), '和官方脚本同一个位置');
  assert.deepEqual(fs.readFileSync(h.exe('agy')), w.exe.agy);
  assert.ok(!JSON.stringify([h.I.views(), logs]).includes('secret'));
  assert.ok(!fs.existsSync(path.join(h.dir, 'tools', 'agy')), '中转的那份删掉');
});

test('反重力分段同时下：断线、暂停都从各段断的地方接着下，拼出来逐字节一样；源不支持分段就明说', async (t) => {
  const { splitGet } = require('../../local/split-get.js');
  const dir = tmp(t), file = path.join(dir, 'a.split'), data = crypto.randomBytes(100003), chunk = 16 << 10;
  let cut = 3, open = 0, most = 0, served = 0, hold = false;
  const get = async (_url, { headers, signal }) => {
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.range).map(Number); most = Math.max(most, ++open);
    async function* body() {
      try {
        for (let o = a; o <= b; o += 4000) {
          if (o > a && cut > 0) { cut--; throw Error('reset'); }
          if (hold && o > a) await new Promise((_, no) => { signal.addEventListener('abort', () => no(Error('aborted'))); if (signal.aborted) no(Error('aborted')); });
          await new Promise((r) => setImmediate(r));
          const c = data.subarray(o, Math.min(b + 1, o + 4000)); served += c.length; yield c;
        }
      } finally { open--; }
    }
    return { status: 206, ok: true, body: body() };
  };
  const opts = { url: 'x', tmp: file, size: data.length, get, n: 4, chunk, waitMs: 1 };
  hold = true; cut = 0;
  const ac = new AbortController(); let got = 0;
  const first = splitGet({ ...opts, signal: ac.signal, onBytes: (n) => { got = n; if (n >= 16000) ac.abort(); } });
  await assert.rejects(first); assert.equal(got, 16000); assert.equal(most, 4, '四条同时');
  hold = false; cut = 3;
  await splitGet({ ...opts, onBytes: (n) => { assert.ok(n >= 16000, '进度不倒退'); got = n; } });
  assert.equal(got, data.length); assert.equal(served, data.length, '已下的不重下'); assert.deepEqual(fs.readFileSync(file), data);
  await assert.rejects(splitGet({ ...opts, tmp: file + '2', get: async () => new Response('all') }), /不支持分段/);
  await assert.rejects(splitGet({ ...opts, tmp: file + '3', tries: 2, get: async () => { throw Error('ECONNRESET'); } }), /ECONNRESET/);
});

test('填代理：只写主机和端口也认；不是 Windows 不给装', (t) => {
  assert.equal(cleanProxy(' 127.0.0.1:7897 '), 'http://127.0.0.1:7897');
  assert.equal(cleanProxy('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(cleanProxy(''), '');
  const h = make(t, world(), { plat: 'linux' });
  assert.equal(h.I.view('claude').supported, false);
  assert.throws(() => h.I.start('claude'), /只支持 Windows/);
  assert.throws(() => make(t, world()).I.start('opencode'), /不能一键安装/);
});

test('经代理下载：走隧道、跟 https 跳转、能续传、证书不对就断；http 地址不下', async (t) => {
  const https = require('node:https'), net = require('node:net');
  const { proxyFetch } = require('../../local/proxy-fetch.js');
  const cert = require('./fixtures/tls-localhost.js');
  const srv = https.createServer(cert, (req, res) => {
    if (req.url === '/go') { res.writeHead(302, { location: '/file' }); return res.end(); }
    if (req.url === '/http') { res.writeHead(302, { location: 'http://localhost/x' }); return res.end(); }
    res.writeHead(req.headers.range ? 206 : 200); res.end(req.headers.range ? 'llo' : 'hello');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const dialed = [], dial = async (proxy, host, port) => { dialed.push([proxy, host, port]); return net.connect(srv.address().port, '127.0.0.1'); };
  const text = async (r) => { let s = ''; for await (const c of r.body) s += c; return s; };
  const get = proxyFetch('http://127.0.0.1:7', { dial, tlsOptions: { ca: cert.cert } });
  const r = await get('https://localhost/go');
  assert.deepEqual([r.ok, await text(r)], [true, 'hello']);
  assert.deepEqual(dialed[0], ['http://127.0.0.1:7', 'localhost', 443]);
  const part = await get('https://localhost/file', { headers: { range: 'bytes=2-' } });
  assert.deepEqual([part.status, await text(part)], [206, 'llo']);
  await assert.rejects(get('https://localhost/http'), /不是 https/);
  await assert.rejects(proxyFetch('http://127.0.0.1:7', { dial })('https://localhost/file'), /certificate|self.signed/i);
  await assert.rejects(get('https://localhost/file', { signal: AbortSignal.abort() }), /abort/i);
});
