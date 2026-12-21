'use strict';
// W4：旧 VPS 撤掉后，本机回环靠控制目录里的 tools-maintainer.json 兼任公共目录维护者
const test = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const maintainer = require('../tools-maintainer.js');
const { catalogGithub } = require('../board-github.js');
const { machines } = require('../tools-control.js');
const { seed, liveName, historyName } = require('../tools-directory.js');
const { writeJson } = require('../jsonfile.js');
const { testWindow } = require('./fixtures/window.js');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// 只是长得像细粒度令牌的假值，不是真令牌
const fake = 'github' + '_pat_' + 'A'.repeat(22) + '_' + 'b'.repeat(59);

test('开关文件：没有就不是维护者；令牌只收细粒度的，文件坏了直接报错不退回无令牌', t => {
  const conf = temp(t);
  assert.equal(maintainer.enabled(conf), false);
  assert.equal(maintainer.token(conf), undefined);
  maintainer.save(conf, '');
  assert.equal(maintainer.enabled(conf), true);
  assert.equal(maintainer.token(conf), '');
  maintainer.save(conf, fake);
  assert.equal(maintainer.token(conf), fake);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(conf, maintainer.FILE)).mode & 0o777, 0o600);
  for (const bad of ['ghp_' + 'a'.repeat(36), 'github_pat_short', fake + ' ', fake + '\n'])
    assert.throws(() => maintainer.save(conf, bad), /细粒度/);
  assert.equal(maintainer.token(conf), fake); // 拒绝的不落盘
  const read = text => () => text;
  assert.throws(() => maintainer.token(conf, read('{')), /读不出/);
  assert.throws(() => maintainer.token(conf, read('{"v":2}')), /无效/);
  assert.throws(() => maintainer.token(conf, read('null')), /无效/);
  assert.throws(() => maintainer.token(conf, read('{"v":1,"githubToken":"ghp_x"}')), /细粒度/);
  assert.throws(() => maintainer.token(conf, read('{"v":1,"githubToken":7}')), /细粒度/);
  assert.equal(maintainer.token(conf, read('{"v":1}')), '');
  // 目录不是文件（比如同名文件夹）不算开
  const other = temp(t);
  fs.mkdirSync(path.join(other, maintainer.FILE));
  assert.equal(maintainer.enabled(other), false);
});

test('目录查 GitHub：开了维护用专用令牌，不碰取活配置里的令牌；没开照旧', async t => {
  const conf = temp(t);
  const idle = 'test' + '_idle_token_1234567890';
  fs.writeFileSync(path.join(conf, 'idle-sources.json'), JSON.stringify({ repos: [], tokens: { acme: idle } }));
  const auth = gh => gh.request('https://api.github.com/rate_limit', { headers: {} });
  const seen = [];
  const request = async (_url, o) => { seen.push(o.headers.Authorization); return new Response('{}'); };
  assert.equal(catalogGithub(conf, request).authenticated, true);
  await auth(catalogGithub(conf, request));
  maintainer.save(conf, fake);
  await auth(catalogGithub(conf, request));
  maintainer.save(conf, '');
  const anon = catalogGithub(conf, request);
  assert.equal(anon.authenticated, false);
  assert.equal(anon.budget, 55);
  await auth(anon);
  assert.deepEqual(seen, ['Bearer ' + idle, 'Bearer ' + fake, undefined]);
  fs.writeFileSync(path.join(conf, maintainer.FILE), '坏了');
  assert.throws(() => catalogGithub(conf, request), /读不出/);
});

test('维护者回环查插件的机器：本机节点加在线、能查插件的执行机，不另算「vps」，离线的不算', async t => {
  const scanned = [];
  const nodes = {
    list: () => [
      { name: 'local-pc', online: true },
      { name: 'exec-la', online: true, toolsCheck: true },
      { name: 'old-box', online: false, toolsCheck: true },
      { name: 'plain', online: true },
      { name: 'vps', online: true, toolsCheck: true }
    ],
    toolsRequest: async name => { scanned.push(name); return { tools: { items: [], errors: {} } }; }
  };
  const store = { current: () => ({ items: [] }) };
  const base = { home: temp(t), nodes, localControl: true, defaultNode: () => 'local-pc', store, confirm: async () => true, audit: async () => {} };
  await machines({ ...base, maintainer: true }).inventory();
  assert.deepEqual(scanned.sort(), ['exec-la', 'local-pc']);
  scanned.length = 0;
  await machines(base).inventory(); // 跟随者只看本机
  assert.deepEqual(scanned, ['local-pc']);
});

test('回环角色：放了开关文件是维护者（标 maintainer、能立即刷新、3 点后补跑），没放是跟随者（403、不刷新）', async t => {
  const item = { ...seed.find(e => e.transport === 'http' && e.channel === 'official'), repo: '', url: 'https://example.invalid/demo' };
  let now = Date.parse('2026-12-08T02:00:00Z'); // 北京上午 10 点
  function loop(maint) {
    const home = temp(t), conf = path.join(home, 'conf'), dir = path.join(conf, 'flow');
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, liveName), { items: [item], updatedAt: 'old' });
    writeJson(path.join(dir, 'tools-refresh-state.json'), { week: now });
    if (maint) maintainer.save(conf, '');
    const flow = require('../flow.js')({ HOME: home, CONF_DIR: conf, edition: 'loop', localControl: true }, {
      noTimers: true, now: () => now, toolsFetch: () => { throw Error('离线夹具'); }
    });
    flow.nodes.toolsRequest = async () => ({ tools: { items: [], errors: {} } });
    const sign = testWindow(conf);
    return {
      flow, sign,
      post: b => flow.handle('/flow/tools', 'POST', new URLSearchParams(), () => b, 'console'),
      catalog: async () => (await flow.handle('/flow/tools/catalog', 'GET', new URLSearchParams('limit=1'), () => ({}), 'console'))[1],
      rounds: () => { try { return fs.readdirSync(path.join(dir, historyName)).length; } catch { return 0; } }
    };
  }
  const refresh = { action: 'catalog-refresh', id: 'all' };
  const review = { action: 'catalog-review', id: 'x', file: 'a', blob: 'b', pattern: 'iex' };

  const f = loop(false);
  const fc = await f.catalog();
  assert.equal(fc.maintainer, undefined);
  assert.equal(fc.upstream, false);
  for (const b of [refresh, review, { action: 'catalog-probe-node', id: '' }]) assert.equal((await f.post(f.sign(b)))[0], 403);
  await f.flow._t.catalogTick();
  assert.equal(f.rounds(), 0);
  assert.equal((await f.catalog()).refresh, undefined);

  const m = loop(true);
  const mc = await m.catalog();
  assert.equal(mc.maintainer, true);
  assert.equal(mc.upstream, undefined);
  assert.equal(mc.scanPending, 0);
  assert.equal((await m.post(m.sign(refresh)))[0], 409); // 刷新器在第一次定时检查时才建
  assert.equal((await m.post(m.sign(review)))[0], 404); // 过了角色这关，条目不在目录里
  assert.deepEqual(await m.post(m.sign({ action: 'catalog-probe-node', id: '' })), [200, { ok: true }]);
  await m.flow._t.catalogTick(); // 上午 10 点开机：补跑今天这一轮
  assert.equal(m.rounds(), 1);
  now += 3600000;
  await m.flow._t.catalogTick();
  assert.equal(m.rounds(), 1);
  assert.equal((await m.post(refresh))[0], 403); // 没有窗口签名
  assert.deepEqual(await m.post(m.sign(refresh)), [200, { ok: true }]);
  await m.flow._t.catalogTick();
  assert.equal(m.rounds(), 2);
  assert.deepEqual((await m.catalog()).refresh, { running: false, last: { at: now, ok: true } });
});
