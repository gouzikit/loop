'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const makePush = require('../push.js');
const makeNotify = require('../notify.js');
const { partialWrite } = require('./fixtures/partial-write.js');

test('通知钩子改写失败保留用户设置，成功保留排版、结尾换行和用户钩子', async t => {
  // 钩子按 realpath 写文件；Windows 临时目录可能是 8.3 短名，先取真实路径，拦截才能对上
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notify-hooks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const notify = makeNotify({ HOME: dir, CONF_DIR: dir, listSlotNames: async () => ['default'], slotPaths: () => ({ dir }) });
  const file = path.join(dir, 'settings.json');
  const user = { language: '中文', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } };
  fs.writeFileSync(file, JSON.stringify(user));
  await partialWrite(t, file, () => assert.rejects(notify.setup(true), /钩子设置保存失败/));
  assert.equal((await notify.setup(true)).slots[0].changed, true);
  assert.equal((await notify.status()).all, true);
  assert.equal((await notify.setup(true)).slots[0].changed, false);
  await notify.setup(false);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(user, null, 2) + '\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('手机提醒写入失败返回错误，配置原样保留，重试能完整覆盖', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-save-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  const file = path.join(dir, 'push.json');
  fs.writeFileSync(file, '{"on":false}');
  const push = makePush({ CONF_DIR: dir });
  const save = () => push.handle('', 'POST', {}, async () => ({ action: 'set', kinds: { Stop: true } }));
  await partialWrite(t, file, async () => {
    const [status, body] = await save();
    assert.equal(status, 400);
    assert.match(body.error, /手机提醒设置保存失败/);
  });
  assert.equal((await save())[0], 200);
  assert.equal(JSON.parse(fs.readFileSync(file)).kinds.Stop, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('启动时手机提醒配置被占用：读到之前不许保存，地址和密钥不会被冲掉', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  const file = path.join(dir, 'push.json'), saved = { on: false, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh1234', secret: 's' };
  fs.writeFileSync(file, JSON.stringify(saved));
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (p, ...a) => { if (p === file) throw Object.assign(Error('占用'), { code: 'EBUSY' }); return read(p, ...a); });
  const push = makePush({ CONF_DIR: dir });
  const save = () => push.handle('', 'POST', {}, async () => ({ action: 'set', kinds: { Stop: true } }));
  const [status, body] = await save();
  assert.equal(status, 400); assert.match(body.error, /读不出来/);
  mock.mock.restore();
  assert.equal((await save())[0], 200);
  const now = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([now.url, now.secret, now.kinds.Stop], [saved.url, 's', true]);
});

test('旧 Chat 事件即使带有完整回复，同批群提醒也只发送状态', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-private-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  let tick, sent;
  t.mock.method(global, 'setInterval', fn => { tick = fn; return { unref() {} }; });
  t.mock.method(global, 'fetch', async (_, opts) => { sent = JSON.parse(opts.body).content.text; return new Response('{"code":0}'); });
  const list = [{ t: 2, ev: 'Chat', cwd: '/home/private', slot: 'work', msg: '旧标题 · 私人回复' },
    { t: 3, ev: 'Notify', title: '渲染', msg: '完成' }];
  const push = makePush({ CONF_DIR: dir, events: async from => from === 'end' ? { list: [], next: 'p0' } : from === 'p0' ? { list, next: 'p1' } : { list: [], next: from } });
  const [code] = await push.handle('', 'POST', {}, () => ({
    action: 'set', on: true, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test1234',
  }));
  assert.equal(code, 200);
  await tick();
  await tick();
  assert.match(sent, /主控 Claude 回复.*控制台/);
  assert.match(sent, /渲染：完成/);
  assert.doesNotMatch(sent, /旧标题|私人回复|private|work/);
});

test('手机提醒按机器人协议核对成功码，拒绝跳转和无效回执，在状态中显示失败', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-check-'));
  const real = global.fetch;
  t.after(() => { global.fetch = real; fs.rmSync(dir, { force: true, recursive: true }); });
  const push = makePush({ CONF_DIR: dir });
  const post = b => push.handle('', 'POST', {}, async () => b);
  let result, opts;
  global.fetch = async (_, o) => { opts = o; return result; };
  async function check(body, expected, status = 200) {
    result = new Response(body, { status });
    const [code] = await post({ action: 'test' });
    assert.equal(opts.redirect, 'error');
    assert.equal(code, expected ? 200 : 400);
    const last = (await push.handle('', 'GET'))[1].last;
    assert.equal(last.ok, expected);
    if (!expected) assert.match(last.err, /HTTP/);
  }
  assert.equal((await post({ action: 'set', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefghij' }))[0], 200);
  for (const value of ['', 'null', '{}', '{"code":false}', '{"code":0,"StatusCode":3}', '{"errcode":0}']) await check(value, false);
  await check('{"code":0}', false, 503);
  await check('{"StatusCode":0}', true);
  await check('{"code":0}', true);
  assert.equal((await post({ action: 'set', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcfeishu' }))[0], 200);
  await check('{"code":0}', false);
  await check('{"errcode":0}', true);
  assert.equal(JSON.parse(opts.body).msgtype, 'text');
});

// #22：群提醒按事件位置投递，失败 / 限频不丢，重试有限次，重启不重推
function pushRig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-pos-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  let mono = 0, wall = 1e12, fail = 0;
  const ticks = [], texts = [];
  t.mock.method(global, 'setInterval', (fn, ms) => { if (ms === 5e3) ticks.push(fn); return { unref() {} }; });
  t.mock.method(performance, 'now', () => mono);
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(global, 'fetch', async (_, opts) => {
    if (fail > 0) { fail--; throw Error('网络断了'); }
    texts.push(JSON.parse(opts.body).content.text);
    return new Response('{"code":0}');
  });
  const { events } = makeNotify({ HOME: dir, CONF_DIR: dir });
  const add = (...msgs) => fs.appendFileSync(path.join(dir, 'events.jsonl'), msgs.map(msg => JSON.stringify({ t: 7, ev: 'Notify', msg }) + '\n').join(''));
  const open = () => makePush({ CONF_DIR: dir, events });
  return { dir, add, open, texts, tick: () => ticks.at(-1)(), later: ms => { mono += ms; wall += ms; }, failNext: n => { fail = n; } };
}

test('群提醒：发送失败不前移，退避后合并补发；重启接着推不重推；首次打开不推旧事件', async t => {
  const r = pushRig(t);
  r.add('打开前的旧事件');
  const push = r.open();
  assert.equal((await push.handle('', 'POST', {}, async () => ({ action: 'set', on: true, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test1234' })))[0], 200);
  await r.tick(); // 记下末尾
  r.add('同毫秒一', '同毫秒二');
  r.failNext(1);
  await r.tick();
  assert.deepEqual(r.texts, []);
  await r.tick(); // 还在退避
  assert.deepEqual(r.texts, []);
  r.later(10e3);
  await r.tick();
  assert.equal(r.texts.length, 1);
  assert.match(r.texts[0], /2 条提醒[\s\S]*同毫秒一[\s\S]*同毫秒二/);
  assert.doesNotMatch(r.texts.join(), /旧事件/);
  r.open(); // 模拟重启：游标从 push.json 读回
  await r.tick();
  assert.equal(r.texts.length, 1);
  r.add('重启后');
  await r.tick();
  assert.match(r.texts[1], /重启后/);
});

test('群提醒：限频时这一批留到下一分钟合并发；连败 5 次放弃这一批并显示', async t => {
  const r = pushRig(t);
  const push = r.open();
  await push.handle('', 'POST', {}, async () => ({ action: 'set', on: true, url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test1234' }));
  await r.tick();
  for (let i = 0; i < 10; i++) { r.add('第' + i); await r.tick(); }
  r.add('超额一', '超额二');
  await r.tick();
  assert.equal(r.texts.length, 10);
  r.later(61e3);
  await r.tick();
  assert.match(r.texts[10], /超额一[\s\S]*超额二/);
  r.later(61e3);
  r.add('一直发不出去');
  r.failNext(5);
  for (let i = 0; i < 5; i++) { await r.tick(); r.later(400e3); }
  assert.match((await push.handle('', 'GET'))[1].last.err, /已放弃这 1 条/);
  r.add('恢复后');
  await r.tick();
  assert.match(r.texts.at(-1), /^【VPS】VPS 提醒：恢复后$/);
});
