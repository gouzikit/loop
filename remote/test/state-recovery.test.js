'use strict';
// 桌面控制面状态恢复。只在独立目录写虚构数据，故障按文件名注入，不依赖宿主机权限。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadJsonState } = require('../jsonfile.js');
const flow = require('../flow.js');
const chat = require('../flow-chat.js');
const relay = require('../phone-relay.js');
const feishu = require('../feishu-app.js');

function home(t, beforeCleanup) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'state-recovery-')));
  const store = path.join(dir, 'flow');
  fs.mkdirSync(store);
  t.after(async () => {
    try { beforeCleanup?.(); }
    finally { await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
  return { dir, store, file: name => path.join(store, name), start: () => flow({ HOME: dir, CONF_DIR: dir }, { noTimers: true }) };
}
const io = code => Object.assign(Error('模拟读写失败'), { code });
function failRead(t, file, code) {
  const read = fs.readFileSync;
  let hits = 0;
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p === file && !hits++) throw io(code);
    return read(p, ...args);
  });
  return () => assert.ok(hits, '应命中模拟读取失败');
}
const post = (api, route, b) => api.handle('/flow/' + route, 'POST', new URLSearchParams(), () => b, 'console');

test('统一加载区分缺失、权限、占用、语法和结构损坏，只有缺失和有效记录能写回', t => {
  const file = home(t).file('example.json');
  const missing = loadJsonState(file, {});
  assert.equal(missing.status, 'missing');
  assert.equal(missing.save({ id: 'ok' }), true);
  assert.equal(loadJsonState(file, {}).status, 'ok');
  for (const code of ['EBUSY', 'EACCES', 'EIO']) {
    const s = loadJsonState(file, {}, undefined, () => { throw io(code); });
    assert.equal(s.status, 'io_error');
    assert.equal(s.save({}), false);
  }
  for (const text of ['', '{', 'null', '[]', '"string"']) {
    const s = loadJsonState(file, {}, undefined, () => text);
    assert.equal(s.status, 'corrupt');
    assert.equal(s.save({}), false);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{"id":"ok"}');
});

for (const fault of ['EBUSY', 'EACCES', 'corrupt', 'structure']) {
  test('任务表和补丁、预览、追踪记录受保护 ' + fault, async t => {
    const h = home(t), file = h.file('jobs.json');
    const text = fault === 'corrupt' ? '[{' : fault === 'structure' ? '[null]' : '[{"id":"j1","status":"awaiting"}]';
    fs.writeFileSync(file, text);
    const artifacts = ['j1.patch', 'j1.r1.delta.patch', 'j1.preview', 'j1.trace.json'];
    for (const f of artifacts) fs.writeFileSync(h.file(f), '原始内容');
    const hit = fault.startsWith('E') && failRead(t, file, fault);
    const api = h.start();
    if (hit) hit();
    assert.equal(api._t.saveNow(), false);
    api._t.pruneArtifacts();
    assert.equal(await api._t.sweepWorktrees(), 0);
    await assert.rejects(api._t.create({}), /任务表/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    for (const f of artifacts) assert.equal(fs.readFileSync(h.file(f), 'utf8'), '原始内容');
    if (hit) assert.equal(h.start()._t.jobs()[0].id, 'j1');
  });
  test('配置异常时不迁移代批且拒绝回写 ' + fault, async t => {
    const h = home(t), file = h.file('config.json');
    const text = fault === 'corrupt' ? '{' : fault === 'structure' ? '{"mcpApprove":"off"}' : '{"mcpApprove":false}';
    fs.writeFileSync(h.file('jobs.json'), '[]');
    fs.writeFileSync(file, text);
    const hit = fault.startsWith('E') && failRead(t, file, fault);
    const api = h.start();
    if (hit) hit();
    assert.equal(api.cfg().mcpApprove, false);
    const [rc] = await post(api, 'config', { retries: 2 });
    assert.equal(rc, 503);
    api._t.saveNow();
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  });
}

for (const [route, fault] of [['schedules', 'EBUSY'], ['templates', 'EACCES'], ['pipes', 'corrupt'], ['runs', 'EACCES']]) {
  test('表加载异常后拒绝修改，其他表仍可读 ' + route, async t => {
    const h = home(t), file = h.file(route + '.json'), text = fault === 'corrupt' ? '[{' : '[{"id":"old"}]';
    fs.writeFileSync(file, text);
    const hit = fault !== 'corrupt' && failRead(t, file, fault);
    const api = h.start();
    if (hit) hit();
    const [rc, out] = await post(api, route, { action: route === 'runs' ? 'cancel' : 'save', id: 'old', name: 'new' });
    assert.equal(rc, 503, out.error);
    assert.match(out.error, /暂停写入/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    const other = route === 'templates' ? 'schedules' : 'templates';
    assert.equal((await api.handle('/flow/' + other, 'GET', new URLSearchParams(), () => ({}), 'console'))[0], 200);
  });
}

test('流程记录缺少步骤或步骤位置越界，禁止推进、代批和历史写回', async t => {
  const h = home(t), file = h.file('runs.json');
  for (const fields of [{}, { steps: [{ type: 'confirm' }], i: 2 }]) {
    const text = JSON.stringify([{ id: 'r1', status: 'running', ...fields }]);
    fs.writeFileSync(file, text);
    const pipes = require('../flow-pipe.js')({ DIR: h.store });
    await pipes._tick();
    assert.equal(pipes.readyToApprove({ pipe: 'r1' }, true), false);
    await assert.rejects(pipes.handle('/flow/runs', 'POST', new URLSearchParams(), () => ({ action: 'stop', id: 'r1' })), /格式损坏/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('审计过期清理与新事件交错，完成后只删过期项，新事件恰好一次', async t => {
  const h = home(t), file = h.file('audit.jsonl');
  fs.writeFileSync(file, [{ t: 1, id: 'gone' }, { t: Date.now(), id: 'recent' }].map(x => JSON.stringify(x) + '\n').join(''));
  const read = fs.promises.readFile;
  let signal, release;
  const entered = new Promise(resolve => { signal = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.mock.method(fs.promises, 'readFile', async (f, ...a) => {
    const text = await read(f, ...a);
    if (f === file) { signal(); await blocked; }
    return text;
  });
  const api = h.start();
  await entered;
  const append = api._t.audit({ who: 'you', act: '测试', id: 'new' });
  await new Promise(resolve => setImmediate(resolve));
  release();
  await append;
  const ids = fs.readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s).id);
  assert.deepEqual(ids, ['recent', 'new']);
});

test('手机密钥启动时被占用，不能创建新配对或覆盖旧配对', async t => {
  const { dir } = home(t);
  let busy = true, writes = 0, calls = 0;
  const platform = {
    privateRead(f) {
      if (!f.endsWith('relay-keys.json')) throw io('ENOENT');
      if (busy) { busy = false; throw io('EBUSY'); }
      return JSON.stringify({ phones: { old: { key: 'fixture' } }, pending: {} });
    },
    privateWrite() { writes++; },
  };
  const create = () => relay({ dir, autoRun: false, platform, cloud: { token: () => 'fixture' },
    fetchImpl: () => { calls++; throw Error('不应请求配对'); } });
  const first = create();
  t.after(() => first.stop());
  await assert.rejects(first.pair(), /配对记录/);
  assert.deepEqual([writes, calls], [0, 0]);
  const again = create();
  t.after(() => again.stop());
  assert.ok(again._keys().phones.old);
});

test('飞书配置截断或根结构错误，切换提醒不能覆盖，修复配置后可以保存', t => {
  const { dir } = home(t), file = path.join(dir, 'feishu-app.json');
  for (const text of ['{"secret":', '[]', '', 'null']) {
    fs.writeFileSync(file, text);
    const app = feishu({ CONF_DIR: dir });
    assert.throws(() => app.configure({ id: 'board-off' }), /读不出来/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    fs.writeFileSync(file, '{"owner":"fixture"}');
    app.configure({ id: 'board-off' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { owner: 'fixture', boardCards: false });
    app.stop();
  }
});

function chats(t, count, all = false) {
  const h = home(t, () => api.flush()), file = h.file('chats.json');
  const rows = Array.from({ length: count }, (_, i) => ({
    id: 'c' + i, cwd: h.dir, n: 1, msgs: [{ role: 'user', n: 1, text: '消息' }],
    queueHold: true, queue: all || i === 0 ? [{ t: 1, text: '草稿', attachments: ['a'] }, { t: 2, text: '第二条' }] : [],
  }));
  fs.writeFileSync(file, JSON.stringify(rows));
  const api = chat({ HOME: h.dir, CONF_DIR: h.dir });
  return { api, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    act: (action, extra) => post(api, 'chat', { id: 'c0', action, ...extra }) };
}
for (const count of [29, 30, 31]) {
  test('分叉时保留原会话、其他草稿和运行中的对话 ' + count, async t => {
    const { act, api, read } = chats(t, count);
    api.diagChats()[1].running = true;
    const [rc, out] = await act('fork', { id: 'c2', n: 1 });
    assert.equal(rc, 200, out.error);
    const rows = read();
    assert.equal(rows.length, 30);
    for (const id of ['c0', 'c1', 'c2', out.id]) assert.ok(rows.some(c => c.id === id), id);
    assert.equal(rows[0].queue[0].text, '草稿');
    assert.equal(rows[0].queue[0].attachments[0], 'a');
    assert.equal(rows.at(-1).queue.length, 0);
  });
}
test('30 个对话都有草稿时拒绝分叉，无静默淘汰', async t => {
  const { act, read, api } = chats(t, 30, true);
  const before = read();
  assert.equal((await act('fork', { n: 1 }))[0], 409);
  api.flush();
  assert.deepEqual(read(), before);
});
test('中断最终改名，取回、暂停、排序、删除、分叉都不确认，内存和重启后一致', async t => {
  const { api, act, read, file } = chats(t, 1);
  const before = read();
  const platform = require('../platform/index.js'), rename = platform.rename;
  const mock = t.mock.method(platform, 'rename', (from, to) => {
    if (to === file) throw io('EACCES');
    return rename(from, to);
  });
  for (const [action, extra] of [['queue-take', { i: 0 }], ['queue-hold', { on: false }],
    ['queue-move', { from: 0, to: 1 }], ['unqueue', { i: 0 }], ['delete'], ['fork', { n: 1 }]]) {
    assert.equal((await act(action, extra))[0], 503, action);
    assert.deepEqual(api.diagChats(), before);
    assert.deepEqual(read(), before);
  }
  mock.mock.restore();
  failRead(t, file, 'EBUSY');
  assert.equal((await act('queue-take', { i: 0 }))[0], 503);
  assert.deepEqual(read(), before);
  assert.equal((await act('queue-take', { i: 0 }))[0], 200);
  assert.equal(read()[0].queue[0].text, '第二条');
});
