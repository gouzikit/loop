'use strict';
// 沙箱出网走上游住宅代理（W2）：目标不在本机解析、IPv6 和内网一律拒、上游连不上直接 502 不回落直连；
// http://（CONNECT + Basic）和 socks5h://（RFC 1929 账密 + 域名交给远端解析）两种上游都要通。
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { upstreamTarget, outboundProxy, boxCommand } = require('../sandbox.js');
const { connectThroughProxy } = require('../../local/slot-proxy.js');
const nodeConfig = require('../../local/node-config.js');
const wire = require('./fixtures/http-wire.js');

test('上游模式的目标检查：域名原样交出不解析，拒 IPv6、内网、本机名、非规范 IP 写法和发信端口', () => {
  assert.deepEqual(upstreamTarget('API.Anthropic.com.:443'), { host: 'api.anthropic.com', port: 443 });
  assert.deepEqual(upstreamTarget('1.1.1.1:443'), { host: '1.1.1.1', port: 443 });
  for (const bad of ['[2606:4700::1111]:443', '[::1]:443', '127.0.0.1:443', '10.0.0.8:80', '169.254.169.254:80',
    '100.100.100.200:80', 'localhost:443', 'db.internal:5432', 'printer.local:631', 'intranet:80', '127.1:443',
    '2130706433:443', '0x7f.0x1:443', 'a.b.1234:443', '-bad.example.com:443', 'a..b.com:443',
    'smtp.example.com:25', 'smtp.example.com:465', 'smtp.example.com:587', 'example.com:0', 'example.com:65536',
    'https://example.com', 'user@example.com:443', 'example.com:443/path']) {
    assert.throws(() => upstreamTarget(bad), undefined, bad);
  }
});

test('上游拨号返回 Promise：接通后转发首包；拨号失败回 502，不改走直连', async (t) => {
  const dials = [];
  let received = '', fail = false;
  const proxy = outboundProxy(upstreamTarget, async (target) => {
    dials.push(target);
    if (fail) throw new Error('上游不可达');
    const [client, peer] = wire.pair();
    peer.on('data', (d) => { received += d; });
    return client;
  });
  t.after(() => proxy.close());
  async function handshake(target, body = '') {
    const client = wire.connect(proxy.server);
    const data = once(client, 'data');
    client.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: localhost\r\n\r\n' + body);
    return (await data)[0].toString();
  }
  assert.match(await handshake('[2606:4700::1111]:443'), /403 Forbidden/);
  assert.match(await handshake('10.1.2.3:443'), /403 Forbidden/);
  assert.deepEqual(dials, []);
  assert.match(await handshake('api.anthropic.com:443', 'hello'), /200 Connection Established/);
  assert.deepEqual(dials, [{ host: 'api.anthropic.com', port: 443 }]);
  for (let i = 0; i < 50 && !received; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(received, 'hello');
  fail = true;
  assert.match(await handshake('api.anthropic.com:443'), /502 Bad Gateway/);
});

// 假上游：HTTP CONNECT（核对 Basic 账密）和 SOCKS5（RFC 1929 账密，记下收到的地址类型和目标）。
function fakeHttpProxy(user, pass, seen) {
  const want = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
  return net.createServer((sock) => {
    let buf = '';
    sock.on('data', function onData(d) {
      buf += d;
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.off('data', onData);
      const head = buf.slice(0, end), rest = buf.slice(end + 4);
      const line = head.split('\r\n')[0];
      const auth = /\r\nproxy-authorization: *([^\r\n]+)/i.exec(head)?.[1];
      seen.push({ line, authed: auth === want });
      if (auth !== want) return sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.on('data', (x) => sock.write('echo:' + x));
      if (rest) sock.write('echo:' + rest);
    });
    sock.on('error', () => {});
  });
}
function fakeSocks5(user, pass, seen) {
  return net.createServer((sock) => {
    let buf = Buffer.alloc(0), stage = 0;
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]) {
        const methods = [...buf.subarray(2, 2 + buf[1])];
        buf = buf.subarray(2 + buf[1]);
        if (!methods.includes(2)) return sock.end(Buffer.from([5, 0xff]));
        sock.write(Buffer.from([5, 2])); stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1]; if (buf.length < 3 + ul) return;
        const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString(), p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== user || p !== pass) { seen.push({ authed: false }); return sock.end(Buffer.from([1, 1])); }
        sock.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        const atyp = buf[3];
        const len = atyp === 3 ? 5 + buf[4] + 2 : atyp === 1 ? 4 + 4 + 2 : 4 + 16 + 2;
        if (buf.length < len) return;
        const host = atyp === 3 ? buf.subarray(5, 5 + buf[4]).toString() : null;
        const port = buf.readUInt16BE(len - 2);
        seen.push({ authed: true, atyp, host, port });
        buf = buf.subarray(len);
        sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); stage = 3;
        if (buf.length) sock.write('echo:' + buf);
        return;
      }
      if (stage === 3) { sock.write('echo:' + d); }
    });
  });
}
async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}
// 沙箱这一侧：从本单代理发 CONNECT，拿到 200 后发一句，读回上游回声。
async function through(proxy, target, payload) {
  const client = wire.connect(proxy.server);
  let got = '';
  client.on('data', (d) => { got += d; });
  client.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: localhost\r\n\r\n');
  for (let i = 0; i < 200 && !/\r\n\r\n/.test(got); i++) await new Promise((r) => setTimeout(r, 10));
  if (!/^HTTP\/1\.1 200/.test(got)) { client.destroy(); return got; }
  client.write(payload);
  for (let i = 0; i < 200 && !got.includes('echo:' + payload); i++) await new Promise((r) => setTimeout(r, 10));
  client.destroy();
  return got;
}

test('http:// 上游：CONNECT 带 Proxy-Authorization，目标是原域名；账密不对就 502', async (t) => {
  const seen = [];
  const port = await listen(fakeHttpProxy('alice', 's3cret', seen), t);
  const ok = outboundProxy(upstreamTarget, (tg) => connectThroughProxy(`http://alice:s3cret@127.0.0.1:${port}`, tg.host, tg.port, 5000));
  t.after(() => ok.close());
  assert.match(await through(ok, 'api.anthropic.com:443', 'ping'), /echo:ping/);
  assert.deepEqual(seen[0], { line: 'CONNECT api.anthropic.com:443 HTTP/1.1', authed: true });
  const bad = outboundProxy(upstreamTarget, (tg) => connectThroughProxy(`http://alice:wrong@127.0.0.1:${port}`, tg.host, tg.port, 5000));
  t.after(() => bad.close());
  assert.match(await through(bad, 'api.anthropic.com:443', 'ping'), /502 Bad Gateway/);
});

test('socks5h:// 上游：RFC 1929 账密，域名按 ATYP=3 交给远端解析；账密不对或上游关了都 502', async (t) => {
  const seen = [];
  const server = fakeSocks5('bob', 'pw', seen);
  const port = await listen(server, t);
  const ok = outboundProxy(upstreamTarget, (tg) => connectThroughProxy(`socks5h://bob:pw@127.0.0.1:${port}`, tg.host, tg.port, 5000));
  t.after(() => ok.close());
  assert.match(await through(ok, 'claude.ai:443', 'ping'), /echo:ping/);
  assert.deepEqual(seen[0], { authed: true, atyp: 3, host: 'claude.ai', port: 443 });
  const bad = outboundProxy(upstreamTarget, (tg) => connectThroughProxy(`socks5h://bob:nope@127.0.0.1:${port}`, tg.host, tg.port, 5000));
  t.after(() => bad.close());
  assert.match(await through(bad, 'claude.ai:443', 'ping'), /502 Bad Gateway/);
  // 上游端口没人听：照样 502，不会改走直连。
  const dead = net.createServer(); const deadPort = await listen(dead, t); dead.close(); await once(dead, 'close');
  const gone = outboundProxy(upstreamTarget, (tg) => connectThroughProxy(`socks5h://bob:pw@127.0.0.1:${deadPort}`, tg.host, tg.port, 2000));
  t.after(() => gone.close());
  assert.match(await through(gone, 'claude.ai:443', 'ping'), /502 Bad Gateway/);
});

test('boxUpstream：要求专属代理的节点没配就拦，不回落执行者公共代理；没要求时沿用原优先级', () => {
  const ex = { claude: { bin: '/x', proxy: 'http://shared:1@1.2.3.4:8080', slotProxies: { a1: 'socks5h://u:p@5.6.7.8:1080' } } };
  assert.equal(nodeConfig.boxUpstream({ requireSlotProxy: true, executors: ex }, 'claude', 'a1'), 'socks5h://u:p@5.6.7.8:1080');
  assert.throws(() => nodeConfig.boxUpstream({ requireSlotProxy: true, executors: ex }, 'claude', 'a2'), /没配专属代理/);
  assert.throws(() => nodeConfig.boxUpstream({ requireSlotProxy: true, executors: ex }, 'claude'), /default/);
  assert.equal(nodeConfig.boxUpstream({ executors: ex }, 'claude', 'a2'), 'http://shared:1@1.2.3.4:8080');
  assert.equal(nodeConfig.boxUpstream({ executors: ex }, 'claude', 'a1'), 'socks5h://u:p@5.6.7.8:1080');
});

test('执行者沙箱固定注入 Claude 隐私变量，且排在当单变量之后（盖不掉）', () => {
  const [, a] = boxCommand('executor', ['--setenv', 'DISABLE_TELEMETRY', '0'], '/work', '/bin/true', [], 'claude');
  const last = (k) => { let v; for (let i = 0; i < a.length - 2; i++) if (a[i] === '--setenv' && a[i + 1] === k) v = a[i + 2]; return v; };
  assert.equal(last('DISABLE_TELEMETRY'), '1');
  assert.equal(last('DISABLE_ERROR_REPORTING'), '1');
  assert.equal(last('DISABLE_BUG_COMMAND'), '1');
  const [, v] = boxCommand('private', [], '/work', '/bin/true', [], 'claude');
  assert.ok(!v.includes('DISABLE_TELEMETRY'), '断网验收不需要');
});
