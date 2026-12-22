'use strict';
// #22 事件投递位置：同毫秒、时钟回拨、轮转、重启、半行、分页、换机器
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const makeNotify = require('../notify.js');

function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-pos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(global, 'setInterval', () => ({ unref() {} }));
  let clock = 0;
  const open = () => makeNotify({ HOME: dir, CONF_DIR: dir, mono: () => clock, ...opts });
  const file = path.join(dir, 'events.jsonl');
  const add = (...recs) => fs.appendFileSync(file, recs.map((r) => JSON.stringify(r) + '\n').join(''));
  return { dir, file, add, open, advance: (ms) => { clock += ms; } };
}
// 一直读到没有更多，返回全部事件和最后位置
async function drain(n, from, limit = 50) {
  const all = [];
  for (;;) {
    const r = await n.events(from, { limit });
    all.push(...r.list); from = r.next;
    if (!r.more) return { all, next: from };
  }
}

test('同毫秒和时钟回拨的事件都按写入顺序各投一次，首次打开不推旧事件', async (t) => {
  const s = setup(t), n = s.open();
  s.add({ t: 5, ev: 'Old' });
  const start = (await n.events('end')).next;
  s.add({ t: 100, ev: 'A' }, { t: 100, ev: 'B' }, { t: 40, ev: 'C' }); // 同毫秒 + 回拨
  const r = await n.events(start, { limit: 50 });
  assert.deepEqual(r.list.map((e) => e.ev), ['A', 'B', 'C']);
  assert.equal(new Set(r.list.map((e) => e.pos)).size, 3);
  assert.deepEqual((await n.events(r.next, { limit: 50 })).list, []);
});

test('只消费整行；坏半行后面接着的整行能找回', async (t) => {
  const s = setup(t), n = s.open();
  const start = (await n.events('end')).next;
  fs.appendFileSync(s.file, '{"t":1,"ev":"half');
  let r = await n.events(start, { limit: 50 });
  assert.deepEqual(r.list, []);
  assert.equal(r.next, start); // 半行不前移
  s.add({ t: 2, ev: 'Whole' });
  r = await n.events(r.next, { limit: 50 });
  assert.deepEqual(r.list.map((e) => e.ev), ['Whole']);
});

test('积压分页取完不重不漏', async (t) => {
  const s = setup(t), n = s.open();
  const start = (await n.events('end')).next;
  for (let i = 0; i < 130; i++) s.add({ t: 1, ev: 'E' + i });
  const r1 = await n.events(start, { limit: 50 });
  assert.equal(r1.list.length, 50); assert.equal(r1.more, true);
  const { all } = await drain(n, start, 50);
  assert.deepEqual(all.map((e) => e.ev), Array.from({ length: 130 }, (_, i) => 'E' + i));
});

test('轮转不丢事件：改名后晚到旧段的追加在宽限内也能读到，过了宽限翻到新段', async (t) => {
  const s = setup(t, { segMax: 300 }), n = s.open();
  let at = (await n.events('end')).next;
  const got = [];
  const pull = async () => { const r = await drain(n, at); got.push(...r.all.map((e) => e.ev)); at = r.next; };
  for (let i = 0; i < 5; i++) s.add({ t: i, ev: 'a' + i, msg: 'x'.repeat(60) });
  await pull(); // 读的时候触发轮转
  assert.ok(fs.existsSync(s.file + '.1'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  fs.appendFileSync(s.file + '.1', JSON.stringify({ t: 9, ev: 'late' }) + '\n'); // 改名前打开的写方
  s.add({ t: 10, ev: 'b0' });
  await pull();
  assert.deepEqual(got, ['a0', 'a1', 'a2', 'a3', 'a4', 'late']); // 宽限内停在旧段
  s.advance(3001);
  await pull();
  assert.deepEqual(got.slice(-1), ['b0']);
  // 段号记盘：重启后旧位置照样能接着读
  s.add({ t: 11, ev: 'b1' });
  const r = await s.open().events(at, { limit: 50 });
  assert.deepEqual(r.list.map((e) => e.ev), ['b1']);
});

test('改名后没来得及记段号就崩了，重启自己补上段号，不把新段当旧段重读', async (t) => {
  const s = setup(t), n = s.open();
  s.add({ t: 1, ev: 'x' });
  const at = (await n.events('end')).next;
  const st = JSON.parse(fs.readFileSync(path.join(s.dir, 'events-seq.json'), 'utf8'));
  fs.renameSync(s.file, `${s.file}.${st.seg}`); // 模拟崩在改名和记段号之间
  s.add({ t: 2, ev: 'y' });
  const r = await s.open().events(at, { limit: 50 });
  assert.deepEqual(r.list.map((e) => e.ev), ['y']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'events-seq.json'), 'utf8')).seg, st.seg + 1);
});

test('段号文件一时读不出来：不换纪元、不丢事件，刚启动没读到过就报错等下次', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => require('../notify.js')({ CONF_DIR: dir, HOME: dir }).events, STATE = path.join(dir, 'events-seq.json');
  const events = open(), from = events.end(), saved = fs.readFileSync(STATE, 'utf8'), read = fs.readFileSync;
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '{"t":1,"ev":"Notify","msg":"要批准"}\n');
  const mock = t.mock.method(fs, 'readFileSync', (p, ...a) => { if (p === STATE) throw Object.assign(Error('占用'), { code: 'EBUSY' }); return read(p, ...a); });
  const r = await events(from, { limit: 5 });
  assert.equal(r.reset, undefined); assert.equal(r.list[0].msg, '要批准');
  await assert.rejects(open()(from, { limit: 5 }), /占用/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(STATE, 'utf8'), saved);
});

test('别的机器或重装前的位置从现在起，落后太多旧段已删就从最早保留的段接着', async (t) => {
  const s = setup(t, { segMax: 100 }), n = s.open();
  s.add({ t: 1, ev: 'x' });
  let r = await n.events('ffffffffffff.1.0', { limit: 50 });
  assert.equal(r.reset, true); assert.deepEqual(r.list, []);
  const old = (await n.events('end')).next; // 段 1
  for (let i = 0; i < 4; i++) { s.add({ t: i, ev: 'r' + i, msg: 'y'.repeat(120) }); await n.events('end'); } // 转 4 次，段 1、2 已删
  s.add({ t: 9, ev: 'now' });
  r = await n.events(old, { limit: 50 });
  assert.equal(r.gap, true);
  s.advance(3001);
  const { all } = await drain(n, old);
  assert.deepEqual(all.map((e) => e.ev), ['r2', 'r3', 'now']);
  assert.ok(!fs.existsSync(s.file + '.1') && !fs.existsSync(s.file + '.2'));
});

test('旧接口：数字 since 照旧回最近 50 条且不带位置；带 limit 时从最早一条按页给位置', async (t) => {
  const s = setup(t), n = s.open();
  for (let i = 0; i < 60; i++) s.add({ t: 100 + i, ev: 'E' + i });
  const legacy = await n.events(150);
  assert.deepEqual(legacy.list.map((e) => e.t), Array.from({ length: 9 }, (_, i) => 151 + i));
  assert.equal(legacy.list[0].pos, undefined);
  assert.equal((await n.events(0)).list.length, 50);
  const paged = await n.events(110, { limit: 20 });
  assert.equal(paged.list[0].ev, 'E11'); assert.equal(paged.more, true);
  const rest = await n.events(paged.next, { limit: 50 });
  assert.equal(rest.list[0].ev, 'E31'); assert.equal(rest.list.length, 29);
});
