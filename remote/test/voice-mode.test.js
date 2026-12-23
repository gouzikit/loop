'use strict';
// 语音 V2 前端交互（local/public/voice.js）：执行者提问念出来并可以说着回答、按住 Alt+V 说话（PTT）、连续语音自动发送的轻量防抖
// 假窗口写法同 voice-ui.test.js；时钟用假的 Date.now（防抖的间隔、PTT 的最短按住都按它算），测试不硬等固定时间
const test = require('node:test');
const live = []; // 开着的语音模式：每个测试完都关掉，断言失败也不让 pump 循环挂住进程
test.afterEach(() => { for (const m of live.splice(0)) m.exit(); });
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUB = path.join(__dirname, '../../local/public');
const SRC = fs.readFileSync(path.join(PUB, 'voice.js'), 'utf8');
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('等不到：' + fn); await tick(10); }
}

// 什么都能接的假元素（mount 要的按钮、样式、事件）
function fakeEl(extra = {}) {
  const e = { dataset: {}, hidden: false, disabled: false, title: '', innerHTML: '', style: { setProperty() {} }, classList: { add() {}, toggle() {}, remove() {} },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], focus() {}, ...extra };
  return e;
}
function page({ routes = {}, forms = [] } = {}) {
  const notices = [], reqs = [], on = {}, won = {};
  const clock = { t: 1000000 };
  const document = {
    documentElement: { dataset: {} }, hidden: false, activeElement: null, contains: () => true, body: { append() {} },
    addEventListener(type, fn) { (on[type] = on[type] || []).push(fn); }, removeEventListener() {},
    querySelector: () => null, querySelectorAll: (sel) => (sel === 'form.cm-ask' ? forms : []),
  };
  const fetch = async (url, o = {}) => {
    const p = url.replace('/api/voice/', '');
    reqs.push(p);
    const key = Object.keys(routes).find((k) => p === k || p.startsWith(k + '?'));
    const r = key ? await routes[key](p, o) : { error: 'no route' };
    return { ok: true, status: 200, json: async () => r, headers: { get: () => 'application/json' } };
  };
  const ctx = vm.createContext({
    document, location: { hostname: '127.0.0.1' }, navigator: { mediaDevices: { getUserMedia: async () => ({}) } },
    S: { features: { voice: true } }, toast: (...a) => notices.push(a), fetch, setTimeout, clearTimeout, setInterval, clearInterval,
    Event: class { constructor(type, o) { this.type = type; Object.assign(this, o); } }, encodeURIComponent, Math, Date: { now: () => clock.t }, Promise,
    Uint8Array, Int16Array, Float32Array, DataView, JSON, String, Number, Boolean, Array, Object, RegExp, Error, Set, Map,
    addEventListener(type, fn) { (won[type] = won[type] || []).push(fn); },
  });
  ctx.window = ctx;
  vm.runInContext(SRC, ctx, { filename: 'voice.js' });
  const fire = (type, e = {}) => { const ev = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...e }; for (const fn of on[type] || []) fn(ev); return ev; };
  const fireWin = (type) => { for (const fn of won[type] || []) fn({ type }); };
  return { V: ctx.LPV, ctx, document, notices, reqs, clock, fire, fireWin };
}
const READY = { ready: { dictation: true, listen: true, punct: true, melo: true }, settings: { lang: 'auto', tts: 'melo', speed: 1, autoListen: true }, packs: {}, need: {}, words: [], langs: ['auto'] };
function fakeMic(V) {
  const mics = [];
  V.openMic = async (o) => { const m = { ...o, closed: false, close() { m.closed = true; } }; mics.push(m); return m; };
  return mics;
}
const loud = () => new Int16Array(4000).fill(3000);
const quiet = () => new Int16Array(4000).fill(20);
// 语音模式的一套假环境：listen 接口按队列回；朗读记下文字，手动念完
function modeRig(extra = {}) {
  const listenQ = [], heard = { text: '' }; // heard：念的时候麦克风里听到的是什么
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }), peek: () => ({ text: heard.text }) }, ...extra });
  const mics = fakeMic(pg.V);
  const spoken = [], plays = [];
  pg.V.speak = (t) => { spoken.push(t); let fin; const done = new Promise((r) => { fin = r; }); const p = { done, stopped: false, finish: fin, stop() { p.stopped = true; fin(); } }; plays.push(p); return p; };
  const sent = [], answers = [];
  const host = { sess: () => host.s, send: async (t) => { sent.push(t); return host.sendOk; }, hints: () => [], answer: (q, pick) => { answers.push(plain(pick)); return true; }, s: { id: 'cs1', running: false, msgs: [] }, sendOk: true };
  const listens = () => pg.reqs.filter((r) => r.startsWith('listen?') && !r.includes('end=1')).length;
  const mk = pg.V.voiceMode;
  pg.V.voiceMode = (...a) => { const m = mk(...a); live.push(m); return m; };
  // 一句断出来后再看 0.2 秒有没有接着说才发：把假时钟拨过这一小会儿
  const settle = async (m, ms = 250) => { await until(() => m.pend); pg.clock.t += ms; };
  return { ...pg, heard, listenQ, mics, spoken, plays, sent, answers, host, listens, settle };
}

test('防抖的判断：空、只有语气词、太轻、单字又极短的丢掉；正常的话和单字「好」照发', () => {
  const { V } = page();
  const ok = { peak: 0.1, voicedMs: 500 };
  assert.equal(V.dropWhy('帮我跑一下测试', ok), '');
  assert.equal(V.dropWhy('嗯。', ok), '只有语气词');
  assert.equal(V.dropWhy('嗯嗯，啊', ok), '只有语气词');
  assert.equal(V.dropWhy('Um...', ok), '只有语气词');
  assert.equal(V.dropWhy('，。', ok), '没听出字');
  assert.equal(V.dropWhy('继续', { peak: 0.003, voicedMs: 800 }), '声音太轻');
  assert.equal(V.dropWhy('的', { peak: 0.1, voicedMs: 0 }), '太短');
  assert.equal(V.dropWhy('好', { peak: 0.1, voicedMs: 300 }), '', '说清楚的单字回答不丢');
  assert.equal(V.dropWhy('嗯好的', ok), '', '带了实词就不是语气词');
  // 峰值按最响的 0.1 秒算，前面的静音不拉低它
  const pcm = new Int16Array(16000); pcm.fill(16384, 8000, 9600);
  assert.ok(Math.abs(V.pcmPeak(pcm) - 0.5) < 0.001);
  assert.equal(V.pcmPeak(new Int16Array(3200)), 0);
  // 合并：中文补逗号、已有标点不补、英文之间补空格
  assert.equal(V.joinSaid('', '你好'), '你好');
  assert.equal(V.joinSaid('先跑测试', '再提交'), '先跑测试，再提交');
  assert.equal(V.joinSaid('先跑测试。', '再提交'), '先跑测试。再提交');
  assert.equal(V.joinSaid('run npm', 'test'), 'run npm test');
});

test('防抖：断完句（没在接着说）过 0.2 秒就发，不等下一块；语气词和太轻的段不发，状态条轻提示，连着几段提示杂音', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  // 杂音冒出一个「嗯」：不发，状态条说明
  r.listenQ.push({ speech: false, texts: ['嗯。'] });
  r.mics[0].sink(loud());
  await until(() => m.note.includes('只有语气词'));
  assert.equal(m.state, 'listening');
  // 很轻的一段：不发
  r.listenQ.push({ speech: false, texts: ['那个'] });
  r.mics[0].sink(quiet());
  await until(() => m.drops === 2);
  // 第三段还是杂音：提示可能有杂音（不弹窗）
  r.listenQ.push({ speech: false, texts: ['啊'] });
  r.mics[0].sink(loud());
  await until(() => m.drops === 3);
  assert.match(m.note, /连着 3 段没发.*杂音/);
  assert.equal(r.notices.length, 0, '只在状态条提示，不弹 toast');
  assert.deepEqual(plain(m.dropLog.map((x) => x.why)), ['只有语气词', '声音太轻', '只有语气词']);
  assert.deepEqual(r.sent, []);
  // 正常说一句：过了 0.2 秒就发，不等下一块
  const before = r.listens();
  r.listenQ.push({ speech: false, texts: ['帮我看看日志'] });
  r.mics[0].sink(loud());
  await until(() => m.pend === '帮我看看日志');
  await tick(200);
  assert.deepEqual(r.sent, [], '0.2 秒没到先不发');
  await r.settle(m);
  await until(() => r.sent.length === 1);
  assert.equal(r.listens(), before + 1, '发送没有等下一块录音');
  assert.deepEqual(r.sent, ['帮我看看日志']);
  assert.equal(m.drops, 0, '发出去后杂音计数清零');
  m.exit();
});

test('防抖：一句话中间停顿被断成两段（下一段已经开口）时合成一条发', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: true, texts: ['先把测试跑一遍'] }); // 断出一段，但这一块里已经接着在说
  r.mics[0].sink(loud());
  await until(() => m.pend === '先把测试跑一遍');
  assert.deepEqual(r.sent, []);
  r.listenQ.push({ speech: false, texts: ['然后提交'] });
  r.mics[0].sink(loud());
  await until(() => m.pend.endsWith('然后提交'));
  await r.settle(m);
  await until(() => r.sent.length === 1);
  assert.deepEqual(r.sent, ['先把测试跑一遍，然后提交']);
  m.exit();
});

test('防抖：两次自动发送最少隔 1.5 秒，间隔里说的合成一条；麦克风卡住不会一直攒着', async () => {
  const r = modeRig();
  r.host.sendOk = false; // 第一次没发出去 → 回到听
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: false, texts: ['第一句'] });
  r.mics[0].sink(loud());
  await r.settle(m);
  await until(() => r.sent.length === 1 && m.state === 'listening');
  r.host.sendOk = true;
  r.clock.t += 500; // 还在 1.5 秒内
  r.listenQ.push({ speech: false, texts: ['第二句'] });
  r.mics[0].sink(loud());
  await until(() => m.pend === '第二句');
  r.listenQ.push({ speech: false, texts: ['第三句'] });
  r.mics[0].sink(loud());
  await until(() => m.pend === '第二句，第三句');
  assert.equal(r.sent.length, 1, '间隔内不发');
  r.clock.t += 1100; // 过了 1.5 秒：合成一条发
  await until(() => r.sent.length === 2);
  assert.deepEqual(r.sent, ['第一句', '第二句，第三句']);
  m.exit();
  // 接着在说（speech 一直是真）但麦克风不来数据了：超过卡住时限就发，不一直攒
  const r2 = modeRig();
  const m2 = r2.V.voiceMode(r2.host, () => {});
  await m2.enter();
  r2.listenQ.push({ speech: true, texts: ['说到一半'] });
  r2.mics[0].sink(loud());
  await until(() => m2.pend === '说到一半');
  assert.deepEqual(r2.sent, []);
  r2.clock.t += 700;
  await until(() => r2.sent.length === 1);
  m2.exit();
});

test('断句：听着没说完（停在「然后」「把」）多等一会儿，接上了合成一条；等的时候又有声音再缓一缓，但有上限', async () => {
  const { V } = page();
  for (const t of ['先跑测试，然后', '把', '因为。', '改一下那个，', '如果没过的话']) assert.equal(V.unfinished(t), true, t);
  for (const t of ['帮我跑一下测试', '先别提交，等我看完再说。', '就用这个', '是', '']) assert.equal(V.unfinished(t), false, t);
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: false, texts: ['先跑测试，然后'] });
  r.mics[0].sink(loud());
  await until(() => m.pend);
  r.clock.t += 700;
  await tick(200);
  assert.deepEqual(r.sent, [], '没说完的等 0.9 秒');
  r.listenQ.push({ speech: false, texts: ['告诉我结果'] });
  r.mics[0].sink(loud());
  await until(() => m.pend.endsWith('结果'));
  // 等发的这会儿又有响动（还没判成说话）：往后缓，但从断句起最多 0.6 秒
  r.clock.t += 150;
  const before = r.listens();
  r.mics[0].sink(loud());
  await until(() => r.listens() === before + 1);
  r.clock.t += 150;
  await tick(200);
  assert.deepEqual(r.sent, []);
  r.clock.t += 400;
  await until(() => r.sent.length === 1);
  assert.deepEqual(r.sent, ['先跑测试，然后，告诉我结果']);
  m.exit();
});

test('打断朗读：听到别的话就停，短促的响动不停；打断的话说得短也照发，不当成「声音太轻」', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  const bit = () => new Int16Array(1600).fill(8000), hush = () => new Int16Array(1600).fill(20);
  await m.enter();
  m.state = 'thinking'; m.sess = 'cs1'; m.sawRun = true;
  m.onSess({ id: 'cs1', running: false, msgs: [{ n: 1, role: 'assistant', text: '改好了。' }] });
  await until(() => m.state === 'speaking' && r.spoken.length === 1);
  const feed = async (pcm, res) => { r.listenQ.push(res); r.mics[0].sink(pcm); await until(() => !r.listenQ.length); await tick(20); };
  await feed(bit(), { speech: true, texts: [] });
  await feed(bit(), { speech: true, texts: [] });
  await feed(hush(), { speech: false, texts: [] });
  assert.equal(m.state, 'speaking', '0.2 秒的响动不算打断');
  r.heard.text = '先别发';
  for (let i = 0; i < 6; i++) await feed(bit(), { speech: true, texts: [] });
  assert.equal(r.plays[0].stopped, true);
  assert.equal(m.state, 'listening');
  // 停一下说完了，后面录到的都是安静的
  r.listenQ.push({ speech: false, texts: ['先别发布'] });
  r.mics[0].sink(quiet());
  await r.settle(m);
  await until(() => r.sent.length === 1);
  assert.deepEqual(r.sent, ['先别发布']);
  assert.equal(m.drops, 0);
  m.exit();
});

test('喇叭的声音不当成人说的：真出过的几句、听错字、数字和英文听成别的写法都认得出；夹着的真话留下', () => {
  const { V } = page();
  // 12-22 真机：系统声音外放，念的话被收回来又当成新消息发出去，自己跟自己聊了好几轮
  const real = [['中午可以吃。', '中午可以吃鸡丝米线或者烤鸡腿饭，想清淡一点就选鸡丝米线。'], ['那就订番茄。', '那就定番茄牛肉饭吧，配一份青菜和汤。'], ['好，就定番茄。', '好，就订番茄牛肉饭吧，记得加一份青菜和汤。'],
    ['就这么定。', '就这么定，今天中午吃番茄。'], ['成交。', '成交。中午就吃番茄。'], ['开吃。', '开吃，祝你午餐愉快！'], ['好，番茄安排上。', '好，番茄安排上。']];
  for (const [heard, spoken] of real) assert.equal(V.notEcho(heard, spoken), '', heard);
  const say = '提示文字找到了，正在改登录页。npm test 跑完 12 条，都过了，说「批准」就继续。';
  for (const t of ['正在改灯露页', 'NPM TEST跑完十二条都过了', '提示文字找到了正在', '批准就继续', '改', 'OK', '', '。']) assert.equal(V.notEcho(t, say), '', t);
  // 人说的
  assert.equal(V.notEcho('先别发布', say), '先别发布');
  assert.equal(V.notEcho('停一下', say), '停一下');
  assert.equal(V.notEcho('别念了', say), '别念了');
  assert.equal(V.notEcho('正在改登录页停一下', say), '停一下');
  // 叫停夹在喇叭声中间、听错一个字（真识别模型模拟外放时的原样输出）
  const r2 = '登录页改好了，提示文字更友好，按钮换成了蓝色。npm test 跑完 12 条，都过了。';
  assert.equal(V.notEcho('中午可以吃鸡丝米线或者停一下饭', '中午可以吃鸡丝米线，或者烤鸡腿饭。'), '停一下');
  assert.equal(V.notEcho('分布页改好了提示文字更友好按钮听一下蓝色', r2), '别念了', '可能是旁边人说的「听一下」：只停朗读');
  assert.equal(V.notEcho('听一下 12 条会。', r2), '别念了');
  for (const [t, s] of [['嘿嘿嘿嘿，你继续说。', '对，你继续说。'], ['别别别别别保持好心情。', '继续保持好心情。'], ['这这句话好像还没说完。', '这句话好像还没说完，你可以继续说。'], ['哈哈就这么与。', '哈哈，就这么愉快地决定了。']]) assert.equal(V.notEcho(t, s), '', t);
  for (const t of ['登录液改好了', '分布页改好了提示文字更有', '登布液改好了提示文字更友好按钮换成了来', '登布液改好了提示文字更友好按钮换成', 'f test', '下']) assert.equal(V.notEcho(t, r2), '', t);
  assert.equal(V.notEcho('你先听一下再说', '改好了，你可以打开看一下再说。'), '', '念的话里有「看一下」，多半是听错');
  assert.equal(V.notEcho('停一下，我想先问个别的问题', say), '停一下，我想先问个别的问题');
  assert.equal(V.notEcho('正在改登录页，颜色换成深蓝', say), '颜色换成深蓝');
  assert.equal(V.notEcho('颜色换成深蓝，都过了说批准', say), '颜色换成深蓝');
  assert.equal(V.notEcho('新建一个分支', '它问：用哪个分支？', true), '新建一个分支', '确认是人在说了，碰巧有词一样也不能切短');
  assert.equal(V.notEcho('正在改登录页，颜色换成深蓝', say, true), '颜色换成深蓝');
  assert.equal(V.notEcho('成教', '成交。中午就吃番茄。'), '');
  assert.equal(V.notEcho('停止', '服务已停止。'), '', '念的话里就有停止');
  assert.equal(V.notEcho('stop reading please', 'Done. All tests passed'), 'stop reading please');
  assert.equal(V.notEcho('all tests past', 'Done. All tests passed'), '');
});

test('外放时念完整段：听到自己的声音不停、不发、不出字；念完才断出来的那句也不发；「别念了」马上停', async () => {
  const r = modeRig(), m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  const say = '那就定番茄牛肉饭吧，配一份青菜和汤。';
  const read = async () => { const n = r.plays.length; Object.assign(m, { state: 'thinking', sess: 'cs1', sawRun: true, base: 0 }); m.onSess({ id: 'cs1', running: false, msgs: [{ n: 1, role: 'assistant', text: say }] }); await until(() => r.plays.length > n && m.play); return r.plays[n]; };
  const feed = async (res) => { r.clock.t += 250; const n = r.listenQ.push(res); r.mics[0].sink(loud()); await until(() => r.listenQ.length < n); await tick(15); };
  const p = await read();
  r.heard.text = '那就订番茄'; for (let i = 0; i < 8; i++) await feed({ speech: true, texts: [] });
  await feed({ speech: false, texts: ['那就订番茄牛肉饭吧。'] });
  for (let i = 0; i < 3; i++) await feed({ speech: true, texts: [] });
  assert.equal(p.stopped, false); assert.equal(m.state, 'speaking');
  p.finish(); await until(() => m.state === 'listening'); r.reqs.length = 0;
  await feed({ speech: true, texts: [] }); await feed({ speech: false, texts: ['配一份青菜和汤。'] });
  r.clock.t += 5000; await tick(200);
  assert.deepEqual(r.sent, []); assert.equal(m.pend, ''); assert.equal(r.reqs.some((x) => x.startsWith('peek')), false);
  // 念完以后人自己说的，哪怕和念过的一样也照发
  await feed({ speech: true, texts: [] }); await feed({ speech: false, texts: ['番茄牛肉饭'] }); await r.settle(m); await until(() => r.sent.length === 1);
  r.clock.t += 5000; const q = await read(); r.heard.text = '别念了';
  await feed({ speech: true, texts: [] }); await feed({ speech: true, texts: [] }); await until(() => q.stopped);
  await feed({ speech: false, texts: ['别念了。'] }); await until(() => /停了/.test(m.note)); assert.equal(m.pend, '');
  // 叫停和喇叭声混在一起，断出来的零碎字不发；叫停后接着说了正事的照发
  r.clock.t += 5000; const u = await read(); r.heard.text = '那就定番茄停一下肉饭';
  await feed({ speech: true, texts: [] }); await feed({ speech: true, texts: [] }); await until(() => u.stopped);
  await feed({ speech: false, texts: ['以下色蓝色。'] }); r.clock.t += 5000; await tick(200); assert.equal(m.pend, ''); assert.equal(r.sent.length, 1);
  const w = await read(); r.heard.text = '停一下';
  await feed({ speech: true, texts: [] }); await feed({ speech: true, texts: [] }); await until(() => w.stopped);
  await feed({ speech: false, texts: ['停一下，帮我把按钮改成深绿色。'] }); await r.settle(m, 5000); await until(() => r.sent.length === 2); assert.match(r.sent[1], /按钮改成深绿色/);
});

test('识别卡了一阵、攒下很多录音：分几次送，不会因为太长被拒收而退出', async () => {
  const sizes = []; let open; const gate = new Promise((r) => { open = r; });
  const r = modeRig({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: async (p, o) => { if (o.body && o.body.length) sizes.push(o.body.length); if (sizes.length === 1) await gate; return { speech: false, texts: [] }; } } });
  const m = r.V.voiceMode(r.host, () => {}); await m.enter();
  r.mics[0].sink(quiet()); await until(() => sizes.length === 1);
  for (let i = 0; i < 60; i++) r.mics[0].sink(quiet()); // 15 秒
  open(); await until(() => sizes.reduce((a, b) => a + b, 0) === 61 * 8000);
  assert.ok(Math.max(...sizes) <= 96000, String(sizes)); assert.equal(m.on, true);
});

test('朗读声音没下载的按钮：不能和「结束语音模式」共用类名（共用过一次，点下载等于关掉语音模式）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../local/public/voice.js'), 'utf8');
  assert.equal((src.match(/class="[^"]*lpv-end[^"]*"/g) || []).length, 1);
  assert.match(src, /class="lpv-get"/);
});

test('朗读声音没下载：选的是本机声音才提示；选了系统 / 云端声音、已下载、这台电脑不支持都不提示', async () => {
  const { V } = page();
  const st = (tts, melo, state) => ({ settings: { tts }, ready: { melo }, packs: state ? { melo: { state } } : {} });
  assert.equal(V.voiceMissing(st('melo', false)), true);
  assert.equal(V.voiceMissing(st(undefined, false)), true);
  for (const x of [st('melo', true), st('system', false), st('qwen', false), st('melo', false, 'unsupported'), null]) assert.equal(V.voiceMissing(x), false);
});

test('提问念出来：问题 + 选项，简短；超长截断；多个问题只念第一个并提示在屏幕上答', () => {
  const { V } = page();
  const q = { qid: 'qa-1', questions: [{ header: '方案', question: '用 **哪种** 方式部署？', options: [{ label: '直接部署', description: '很长的说明不念' }, { label: '先灰度' }] }] };
  assert.equal(V.questionText(q), '它问：用 哪种 方式部署？选项：直接部署、先灰度。说出选项，或在屏幕上点。');
  const many = { questions: [{ question: '选哪个', options: 'ABCDEF'.split('').map((x) => ({ label: '选项' + x })) }] };
  assert.match(V.questionText(many), /选项：选项A、选项B、选项C、选项D，共 6 个。/);
  const long = { questions: [{ question: '很长的问题'.repeat(40), options: [{ label: '长选项'.repeat(20) }] }] };
  const said = V.questionText(long);
  assert.ok([...said].length <= 160, said);
  assert.ok(said.includes('…'));
  assert.match(V.questionText({ questions: [{ question: '第一问', options: [] }, { question: '第二问' }] }), /^它有 2 个问题，第一个：第一问？请在屏幕上回答。$/);
  assert.equal(V.questionText({}), '它在问你问题，请看屏幕。');
});

test('说着回答：序号、选项名都认，长的选项先认；单选说出两个或都没对上返回 null；多选可以说几个', () => {
  const { V } = page();
  const x = { options: [{ label: '是' }, { label: '是的，全部' }, { label: 'Skip' }] };
  assert.deepEqual(plain(V.matchAnswer(x, '第二个')), ['是的，全部']);
  assert.deepEqual(plain(V.matchAnswer(x, '第2个吧')), ['是的，全部']);
  assert.deepEqual(plain(V.matchAnswer(x, '选三')), ['Skip']);
  assert.deepEqual(plain(V.matchAnswer(x, '1号')), ['是']);
  assert.deepEqual(plain(V.matchAnswer(x, '是的，全部。')), ['是的，全部'], '不会被短的「是」抢走');
  assert.deepEqual(plain(V.matchAnswer(x, 'skip')), ['Skip']);
  assert.equal(V.matchAnswer(x, '第五个'), null, '超出选项个数');
  assert.equal(V.matchAnswer(x, '我想想别的办法'), null);
  assert.equal(V.matchAnswer(x, '第一个和第三个'), null, '单选说了两个算没对上');
  assert.deepEqual(plain(V.matchAnswer({ ...x, multiSelect: true }, '第一个和第三个')), ['是', 'Skip']);
  assert.deepEqual(plain(V.matchAnswer({ options: [{ label: '先跑全部测试再说' }, { label: '直接提交' }] }, '全部测试')), ['先跑全部测试再说'], '说出选项里的一截也认（只对上一个时）');
});

test('提问：语音模式下念问题，念完等回答；说出选项就替你勾上提交，不再重复念；卡片撤掉后照常念回复', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  r.listenQ.push({ speech: false, texts: ['帮我部署'] });
  r.mics[0].sink(loud());
  await r.settle(m);
  await until(() => r.sent.length === 1);
  const q = { qid: 'qa-1', questions: [{ question: '部署到哪？', options: [{ label: '测试机' }, { label: '正式机' }] }] };
  r.host.s = { id: 'cs1', running: true, msgs: [{ n: 1, role: 'user', text: '帮我部署' }], pendingQuestion: q };
  m.onSess(r.host.s);
  await until(() => r.spoken.length === 1);
  assert.equal(r.spoken[0], '它问：部署到哪？选项：测试机、正式机。说出选项，或在屏幕上点。');
  assert.equal(m.state, 'asking');
  m.onSess(r.host.s); // 同一张卡再刷新：不重念
  r.plays[0].finish();
  await until(() => m.state === 'answer');
  assert.equal(r.spoken.length, 1);
  // 回答时也过防抖：语气词不算回答
  r.clock.t += 1000;
  r.listenQ.push({ speech: false, texts: ['嗯'] });
  r.mics[0].sink(loud());
  await until(() => m.drops === 1);
  assert.deepEqual(r.answers, []);
  r.listenQ.push({ speech: false, texts: ['第一个'] });
  r.mics[0].sink(loud());
  await until(() => r.answers.length === 1);
  assert.deepEqual(r.answers, [{ labels: ['测试机'] }]);
  assert.equal(m.state, 'thinking');
  assert.equal(r.sent.length, 1, '回答不当新消息发');
  m.onSess(r.host.s); // 卡片还没撤（刷新慢）：不重念
  assert.equal(r.spoken.length, 1);
  // 卡片撤掉、回复做完：念回复
  r.host.s = { id: 'cs1', running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '已部署到测试机。' }] };
  m.onSess(r.host.s);
  await until(() => r.spoken.length === 2);
  assert.equal(r.spoken[1], '已部署到测试机。');
  m.exit();
});

test('提问：念的时候开口就打断，直接等回答；没对上选项填进「其他」等你点；在屏幕上点掉了就停念', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  m.state = 'thinking'; m.sess = 'cs1';
  const q = { qid: 'qa-2', questions: [{ question: '用哪个分支？', options: [{ label: 'master' }, { label: 'dev' }] }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q });
  r.host.s = { id: 'cs1', running: true, msgs: [], pendingQuestion: q };
  await until(() => r.spoken.length === 1);
  r.heard.text = '新建一个';
  for (let i = 0; i < 4; i++) { const n = r.listenQ.push({ speech: true, texts: [] }); r.mics[0].sink(loud()); await until(() => r.listenQ.length < n); }
  await until(() => m.state === 'answer');
  assert.equal(r.plays[0].stopped, true);
  r.listenQ.push({ speech: false, texts: ['新建一个分支'] });
  r.mics[0].sink(loud());
  await until(() => r.answers.length === 1);
  assert.deepEqual(r.answers, [{ other: '新建一个分支' }]);
  assert.equal(m.state, 'answer');
  assert.match(m.note, /填进「其他」/);
  // 用户在屏幕上点了回答：卡片撤掉 → 回到等回复
  r.host.s = { id: 'cs1', running: true, msgs: [] };
  m.onSess(r.host.s);
  assert.equal(m.state, 'thinking');
  // 另一张卡正在念时被点掉：停念
  const q2 = { qid: 'qa-3', questions: [{ question: '继续吗？', options: [{ label: '继续' }] }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q2 });
  await until(() => r.spoken.length === 2);
  m.onSess({ id: 'cs1', running: true, msgs: [] });
  assert.equal(r.plays[1].stopped, true);
  assert.equal(m.state, 'thinking');
  // 多个问题：念第一个，念完停在「在屏幕上回答」，不收语音回答
  const q3 = { qid: 'qa-4', questions: [{ question: '一' }, { question: '二' }] };
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: q3 });
  await until(() => r.spoken.length === 3);
  r.plays[2].finish();
  await until(() => m.state === 'blocked');
  assert.match(m.note, /在屏幕上回答/);
  // 要批准的卡优先，只提示不用语音批准
  m.exit();
});

test('提问：没开语音模式时不念', async () => {
  const r = modeRig();
  const m = r.V.voiceMode(r.host, () => {});
  m.onSess({ id: 'cs1', running: true, msgs: [], pendingQuestion: { qid: 'q', questions: [{ question: '问' }] } });
  await tick(20);
  assert.deepEqual(r.spoken, []);
  assert.equal(m.state, 'off');
});

test('默认作答：在页面上找这张问题卡，对上选项就勾上并走页面自己的提交；没对上只填「其他」不提交', () => {
  const mk = (request) => {
    const ins = [{ value: '测试机', checked: false }, { value: '正式机', checked: true }, { value: '__other', checked: false }];
    const other = { value: '' };
    let submitted = 0;
    const f = fakeEl({ dataset: { request }, requestSubmit() { submitted++; },
      querySelectorAll: (s) => (s === 'input[name="q0"]' ? ins : []),
      querySelector: (s) => (s === 'input[name="q0"][value="__other"]' ? ins[2] : s === 'input[name="o0"]' ? other : null) });
    return { f, ins, other, submits: () => submitted };
  };
  const a = mk('qa-old'), b = mk('qa-1');
  const { V } = page({ forms: [a.f, b.f] });
  assert.equal(V.answerByForm({ qid: 'qa-1' }, { labels: ['测试机'] }), true);
  assert.deepEqual(b.ins.map((x) => x.checked), [true, false, false]);
  assert.equal(b.submits(), 1);
  assert.equal(a.submits(), 0, '只动对应的那张卡');
  assert.equal(V.answerByForm({ qid: 'qa-1' }, { other: '新建分支' }), true);
  assert.deepEqual(b.ins.map((x) => x.checked), [false, false, true]);
  assert.equal(b.other.value, '新建分支');
  assert.equal(b.submits(), 1, '没对上选项不替你提交');
  assert.equal(V.answerByForm({ qid: 'qa-x' }, { labels: ['测试机'] }), false);
});

// ---------------------------------------------------------------- 边说边出字
test('边说边出字：约每秒一次、上次没回来就跳过；断句后撤掉；临时的字不会发出去；停顿时不再起新的', async () => {
  const waits = [], listenQ = [];
  const r = modeRig({ routes: { state: () => READY, warm: () => ({ ok: true }), peek: () => new Promise((f) => waits.push(f)),
    listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }) } });
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  const feed = async (pcm, res) => { listenQ.push(res); r.mics[0].sink(pcm); await until(() => !listenQ.length); await tick(20); };
  await feed(loud(), { speech: true, texts: [] }); assert.equal(waits.length, 1);
  r.clock.t += 1500; await feed(loud(), { speech: true, texts: [] }); assert.equal(waits.length, 1, '上一次没回来');
  waits[0]({ text: '停一下' }); await until(() => m.live === '停一下');
  assert.equal(r.sent.length, 0);
  await feed(loud(), { speech: true, texts: [] }); assert.equal(waits.length, 2);
  r.clock.t += 1500; waits[1]({ text: '停一下那个' }); await until(() => m.live === '停一下那个');
  await feed(quiet(), { speech: true, texts: [] }); assert.equal(waits.length, 2, '停顿时不起新的');
  await feed(loud(), { speech: true, texts: [] }); assert.equal(waits.length, 3);
  await feed(quiet(), { speech: false, texts: ['停一下那个服务'] }); assert.equal(m.live, '');
  waits[2]({ text: '迟到的' }); await tick(30); assert.equal(m.live, '', '断句以后才回来的不显示');
  await r.settle(m); await until(() => r.sent.length === 1); assert.deepEqual(r.sent, ['停一下那个服务']);
});

test('边说边出字：听写时显示临时的字，结束后插进去的是整段识别的；接口不可用就不再请求', async () => {
  for (const off of [false, true]) {
    const { V, reqs, clock } = page({ routes: { state: () => READY, warm: () => ({}), peek: () => (off ? { text: '', off: true } : { text: '大概是这句' }), recognize: () => ({ text: '最后是这句。' }) } });
    const mics = fakeMic(V), input = { value: '', focus() {}, setSelectionRange() {}, dispatchEvent() {} };
    const d = V.dictation(() => input, null, () => {});
    await d.start();
    for (let i = 0; i < 3; i++) { clock.t += 1100; mics[0].sink(new Int16Array(8000).fill(3000)); await tick(20); }
    assert.equal(reqs.filter((p) => p.startsWith('peek')).length, off ? 1 : 3);
    assert.equal(d.live, off ? '' : '大概是这句'); assert.equal(input.value, '');
    await d.finish(); assert.equal(input.value, '最后是这句。'); assert.equal(d.live, '');
  }
});

// ---------------------------------------------------------------- 干活时也听
test('干活时只认明确的说法：整句「停一下」才停，「补充一句」开头才收，别的都不算', () => {
  const { V } = page();
  const k = (t) => plain(V.workCommand(t));
  for (const t of ['停一下', '停一下。', '嗯，停一下吧', '先停一下', '停止', '停下来', '暂停一下！', '别做了', '停停停', '好，停下', '停一下停一下。', '停一下，停一下，停一下', '别做了别做了']) assert.deepEqual(k(t), { kind: 'stop' }, t);
  for (const t of ['停一下那个服务', '不要停', '把停止按钮改成红色', '听一下', '等一下', '公交车停下来了我先走', '停车', '', '这个别做了那个继续']) assert.equal(k(t), null, t);
  assert.deepEqual(k('补充一句，测试也要一起改。'), { kind: 'add', text: '测试也要一起改。' });
  assert.deepEqual(k('那个，再补充一下 README 也要改'), { kind: 'add', text: 'README 也要改' });
  assert.deepEqual(k('补充一句。'), { kind: 'add', text: '' });
  for (const t of ['再补充一句，按钮大一点', '补充，按钮大一点', '补充按钮大一点', '还要补充一点，按钮大一点', '我想再补充一下：按钮大一点', '补充第二点，按钮大一点', '捕充一句，按钮大一点', '再加一句，按钮大一点', '然后再补充两句，按钮大一点']) assert.deepEqual(k(t), { kind: 'add', text: '按钮大一点' }, t);
  for (const t of ['补充协议签了没有', '他还要补充', '按钮大一点', '再加一点糖', '我想再看看']) assert.equal(k(t), null, t);
  assert.equal(k('他说要补充一句话'), null);
});

const LOCAL = { ...READY, ready: { ...READY.ready, local: true } };
// 说一句：一块录音，断出文字
async function saying(r, t) { r.listenQ.push({ speech: false, texts: [t] }); r.mics[0].sink(loud()); await until(() => !r.listenQ.length); }
async function workRig(extra = {}) {
  const listenQ = [], heard = { text: '' };
  const r = modeRig({ routes: { state: () => LOCAL, warm: () => ({ ok: true }), peek: () => ({ text: heard.text }), listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }) } });
  r.listenQ = listenQ; r.heard = heard; r.stops = 0; r.stopOk = true;
  r.host.stop = async () => { r.stops++; return r.stopOk; };
  Object.assign(r.host, extra);
  const m = r.V.voiceMode(r.host, () => {});
  await m.enter();
  await saying(r, '把登录页改成蓝色'); await r.settle(m); await until(() => r.sent.length === 1);
  r.reqs.length = 0;
  const upd = (o) => { r.host.s = { ...r.host.s, ...o }; m.onSess(r.host.s); };
  upd({ running: true, msgs: [{ n: 1, role: 'user', text: '把登录页改成蓝色' }] });
  assert.equal(m.state, 'thinking');
  return { r, m, upd };
}

test('干活时：别的话不发也不停，录音只在本机识别；说「停一下」马上停，停下后接着听、不念半截回复', async () => {
  const { r, m, upd } = await workRig();
  r.listenQ.push({ speech: true, texts: [] }); r.mics[0].sink(loud()); await until(() => !r.listenQ.length); await tick(20);
  assert.equal(r.reqs.some((p) => p.startsWith('peek')), false, '干活时不出字');
  await saying(r, '晚上吃什么'); await until(() => m.pend); r.clock.t += 2000; await until(() => !m.pend);
  assert.equal(r.stops, 0); assert.equal(r.sent.length, 1);
  assert.match(m.tip, /只认/); assert.ok(!m.tip.includes('晚上'), '旁人的话不显示出来');
  assert.ok(r.reqs.filter((p) => p.startsWith('listen')).length >= 1 && r.reqs.filter((p) => p.startsWith('listen')).every((p) => p.includes('&local=1')));
  await saying(r, '停一下'); await until(() => r.stops === 1);
  await saying(r, '停一下'); await tick(120);
  assert.equal(r.stops, 1, '连着喊只停一次');
  upd({ running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '我先看看' }] });
  assert.equal(m.state, 'listening'); assert.match(m.note, /停下了/); assert.deepEqual(r.spoken, []);
});

test('它已经在干活才开语音模式、换到正在跑的会话、打字开的头：都按干活时听，闲聊不排进待发；做完照样念回复', async () => {
  const run = { id: 'a', running: true, msgs: [{ n: 1, role: 'assistant', text: '上一轮的旧回复' }, { n: 2, role: 'user', text: '改登录页' }, { n: 3, role: 'assistant', text: '我先看看' }] };
  for (const how of ['先跑再开', '换会话', '打字发']) {
    const listenQ = [], added = [];
    const r = modeRig({ routes: { state: () => LOCAL, warm: () => ({ ok: true }), listen: (p) => (p.includes('end=1') ? { speech: false, texts: [] } : listenQ.shift() || { speech: false, texts: [] }) } });
    Object.assign(r, { listenQ }); r.host.stop = async () => true; r.host.add = async (t) => { added.push(t); return true; };
    if (how === '先跑再开') r.host.s = run; else r.host.s = { id: how === '换会话' ? 'b' : 'a', running: false, msgs: run.msgs.slice(0, 1) };
    const m = r.V.voiceMode(r.host, () => {});
    await m.enter();
    if (how !== '先跑再开') { assert.equal(m.state, 'listening'); r.host.s = run; m.onSess(run); }
    assert.equal(m.state, 'thinking', how); assert.equal(m.note, '改登录页');
    await saying(r, '今天中午吃什么'); await until(() => m.pend); r.clock.t += 2000; await until(() => !m.pend);
    assert.match(m.tip, /没照做/, how); assert.deepEqual([r.sent, added], [[], []], how);
    await saying(r, '补充一句，按钮改成蓝色'); await until(() => m.pend); r.clock.t += 2000; await until(() => added.length === 1);
    r.host.s = { ...run, running: false, msgs: [...run.msgs, { n: 4, role: 'sys', text: '补充：按钮改成蓝色', into: true }, { n: 5, role: 'assistant', text: '都改好了' }] }; m.onSess(r.host.s);
    await until(() => r.spoken.length === 1); assert.match(r.spoken[0], /都改好了/, how); m.exit();
  }
});

test('空着的时候说到一半，待发里的下一条自己开跑了：这句是对着空闲的它说的，照发', async () => {
  const { r, m, upd } = await workRig();
  upd({ running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '好' }] });
  await until(() => m.state === 'speaking'); r.plays[0].finish(); await until(() => m.state === 'listening'); r.clock.t += 1000;
  await saying(r, '再加一个注册按钮'); await until(() => m.pend);
  upd({ running: true }); assert.equal(m.state, 'listening');
  r.clock.t += 2000; await until(() => r.sent.length === 2); assert.equal(r.sent[1], '再加一个注册按钮');
});

test('干活时：没停成要说清楚，还能再喊；等确认时也能停', async () => {
  const { r, m, upd } = await workRig();
  r.stopOk = false;
  await saying(r, '停一下'); await until(() => /没停成/.test(m.tip));
  upd({ pendingApproval: { aid: 'a1', tool: 'Bash' } });
  assert.equal(m.state, 'blocked');
  r.stopOk = true; r.clock.t += 2000;
  await saying(r, '停止'); await until(() => r.stops === 2);
});

test('干活时：「补充一句」发进待发，等它也做完才念最后的回复；只说了开头就等下一句', async () => {
  const { r, m, upd } = await workRig();
  await saying(r, '补充一句，测试也要改'); await until(() => m.pend); r.clock.t += 2000;
  await until(() => r.sent.length === 2);
  assert.equal(r.sent[1], '测试也要改'); await until(() => /已补充/.test(m.tip));
  await saying(r, '补充一句。'); await until(() => m.pend); r.clock.t += 2000; await until(() => /补充什么/.test(m.tip));
  await saying(r, '颜色用深蓝'); await until(() => m.pend); r.clock.t += 2000; await until(() => r.sent.length === 3);
  assert.equal(r.sent[2], '颜色用深蓝');
  for (const [t, n] of [['再补充一点，标题居中', 4], ['还要补充，字号大一点', 5]]) { await saying(r, t); await until(() => m.pend); r.clock.t += 2000; await until(() => r.sent.length === n); }
  await until(() => /第 4 条「字号大一点」/.test(m.tip));
  await saying(r, '今天好热'); await until(() => m.pend); r.clock.t += 2000; await until(() => !m.pend);
  assert.equal(r.sent.length, 5, '补充完就回到只认说法');
  const a = [...r.host.s.msgs, { n: 2, role: 'assistant', text: '第一轮好了' }];
  upd({ running: false, msgs: a }); assert.equal(m.state, 'thinking', '补充的还没做，先不念');
  const b = [...a, { n: 3, role: 'user', text: '测试也要改' }, { n: 4, role: 'user', text: '颜色用深蓝' }, { n: 5, role: 'user', text: '标题居中' }, { n: 6, role: 'user', text: '字号大一点' }];
  upd({ running: true, msgs: b });
  upd({ running: false, msgs: [...b, { n: 7, role: 'assistant', text: '都改好了' }] });
  await until(() => r.spoken.length === 1); assert.match(r.spoken[0], /都改好了/);
});

test('干活时：补充走专门的入口；这一轮中途就看到了的，做完直接念回复，不再等下一轮', async () => {
  const added = [], { r, m, upd } = await workRig({ add: async (t) => { added.push(t); return true; } });
  await saying(r, '补充一句，测试也要改'); await until(() => m.pend); r.clock.t += 2000; await until(() => m.added.length === 1);
  assert.deepEqual(added, ['测试也要改']); assert.equal(r.sent.length, 1);
  upd({ running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'sys', text: '补充：测试也要改', into: true }, { n: 3, role: 'assistant', text: '连测试一起改好了' }] });
  await until(() => r.spoken.length === 1); assert.match(r.spoken[0], /连测试一起/);
});

test('干活时：补充的那句迟迟没开始做，等 10 秒就照常念；待发暂停了不等', async () => {
  for (const hold of [false, true]) {
    const { r, m, upd } = await workRig();
    await saying(r, '补充一句，测试也要改'); await until(() => m.pend); r.clock.t += 2000; await until(() => m.added.length === 1);
    upd({ running: false, queueHold: hold, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '好了' }] });
    if (!hold) { assert.equal(m.state, 'thinking'); r.clock.t += 10001; m.onSess(r.host.s); }
    await until(() => r.spoken.length === 1);
  }
});

// ---------------------------------------------------------------- 报进展
test('进展念整段：跳过代码和符号，太长才截断', () => {
  const { V } = page();
  assert.equal(V.progressText('**先看日志**，找到两处报错。接着改 `a.js`。\n```\nx\n```'), '先看日志，找到两处报错。接着改 a.js。');
  assert.ok(V.progressText('很长。'.repeat(200)).endsWith('其余见屏幕。'));
  assert.equal(V.progressText('```\nonly code\n```'), '');
});

test('报进展：20 秒内不报；之后没念过的整段念、隔 15 秒；念着的时候活干完了先念完，最后的回复不重复念', async () => {
  const { r, m, upd } = await workRig();
  const say = (n, text) => ({ n, role: 'assistant', text });
  let msgs = [...r.host.s.msgs, say(2, '先看日志。')];
  upd({ msgs }); r.clock.t += 19000; m.onSess(r.host.s); assert.equal(r.spoken.length, 0);
  msgs = [...msgs, say(3, '找到两处报错。都在登录页。')]; r.clock.t += 2000; upd({ msgs });
  await until(() => r.spoken.length === 1); assert.equal(r.spoken[0], '先看日志。找到两处报错。都在登录页。', '没念过的整段念');
  assert.equal(m.state, 'thinking', '念进展时还算在干活');
  r.plays[0].finish(); await until(() => !m.play); await tick(10);
  msgs = [...msgs, say(4, '开始改了。')]; r.clock.t += 14000; upd({ msgs }); assert.equal(r.spoken.length, 1);
  r.clock.t += 1500; m.onSess(r.host.s); await until(() => r.spoken.length === 2); assert.equal(r.spoken[1], '开始改了。');
  upd({ running: false, msgs: [...msgs] });
  assert.equal(r.plays[1].stopped, false, '进展没念完不掐断'); assert.equal(m.state, 'thinking');
  r.plays[1].finish(); await until(() => m.state === 'listening'); assert.equal(r.spoken.length, 2, '就这一句，念过了');
  const b = await workRig();
  const all = [...b.r.host.s.msgs, say(2, '正在改。')];
  b.r.clock.t += 1; b.upd({ msgs: b.r.host.s.msgs }); b.r.clock.t += 21000; b.upd({ msgs: all }); await until(() => b.r.spoken.length === 1);
  b.upd({ running: false, msgs: [...all, say(3, '改好了。测试也过了。')] }); await tick(30); assert.equal(b.r.spoken.length, 1, '先把进展念完');
  b.r.plays[0].finish(); await until(() => b.r.spoken.length === 2);
  assert.deepEqual(b.r.spoken, ['正在改。', '改好了。测试也过了。']);
  const c = await workRig(), many = Array.from({ length: 9 }, (_, i) => say(i + 2, `第 ${i} 段` + '说明'.repeat(30) + '。'));
  c.r.clock.t += 1; c.m.onSess(c.r.host.s); c.r.clock.t += 21000; c.upd({ msgs: [...c.r.host.s.msgs, ...many] }); await until(() => c.r.spoken.length === 1);
  assert.ok(c.r.spoken[0].length <= 300 && c.r.spoken[0].includes('第 8 段') && !c.r.spoken[0].includes('第 0 段'), '攒太多只念新的');
});

test('报进展：念的时候能打断、能喊停；念的话里就有「停止」不会把自己停掉；关掉设置不报；没新话说 3 分钟报一次', async () => {
  const { r, m, upd } = await workRig();
  r.clock.t += 21000; upd({ msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '服务已停止。' }] });
  await until(() => r.spoken.length === 1);
  await saying(r, '停止'); await tick(60); assert.equal(r.stops, 0, '喇叭里念的，不算');
  const talk = async (n) => { for (let i = 0; i < n; i++) { const k = r.listenQ.push({ speech: true, texts: [] }); r.mics[0].sink(loud()); await until(() => r.listenQ.length < k); } };
  r.heard.text = '服务已停止'; await talk(4); await tick(30); assert.equal(r.plays[0].stopped, false, '是它自己的声音，接着念');
  r.heard.text = '那个日志'; await talk(4); await until(() => r.plays[0].stopped);
  assert.equal(m.state, 'thinking');
  r.clock.t += 3000; await saying(r, '停一下'); await until(() => r.stops === 1);
  const q = await workRig(); q.r.V.st = { ...LOCAL, settings: { ...LOCAL.settings, progress: false } };
  q.r.clock.t += 21000; q.upd({ msgs: [...q.r.host.s.msgs, { n: 2, role: 'assistant', text: '看日志。' }] }); await tick(30); assert.equal(q.r.spoken.length, 0);
  const z = await workRig(); z.r.clock.t += 100000; z.m.onSess(z.r.host.s); assert.equal(z.r.spoken.length, 0);
  z.r.clock.t += 81000; z.m.onSess(z.r.host.s); await until(() => z.r.spoken.length === 1); assert.equal(z.r.spoken[0], '还在做，已经 3 分钟了。');
});

test('打断朗读时说「停一下」：只停朗读，不当成新任务发出去；没下载本机识别或页面没给停止，干活时不收音', async () => {
  const { r, m, upd } = await workRig();
  upd({ running: false, msgs: [...r.host.s.msgs, { n: 2, role: 'assistant', text: '改好了' }] });
  await until(() => m.state === 'speaking');
  r.heard.text = '停一下';
  r.listenQ.push({ speech: false, texts: [] }, { speech: true, texts: [] }, { speech: true, texts: [] });
  for (let i = 0; i < 3; i++) { const left = r.listenQ.length; r.mics[0].sink(loud()); await until(() => r.listenQ.length < left); }
  await until(() => m.state === 'listening');
  r.clock.t += 2000;
  r.listenQ.push({ speech: false, texts: ['停一下'] }); r.mics[0].sink(loud()); await until(() => /停了/.test(m.note)); assert.equal(m.pend, '');
  assert.equal(r.sent.length, 1); assert.equal(r.stops, 0);
  const x = modeRig(); x.host.stop = async () => true;
  const n = x.V.voiceMode(x.host, () => {}); await n.enter(); assert.equal(n.canWork, false, 'READY 里没有本机识别');
});

// ---------------------------------------------------------------- 口头批准
test('批准的说法：只认整句明确的；「好」「可以」「行」和夹在句子里的都不算', () => {
  const { V } = page();
  for (const t of ['批准', '批准。', '嗯，批准', '好的，同意', '允许这一次', '我批准', '确认批准']) assert.equal(V.approvalWord(t), 'allow', t);
  for (const t of ['拒绝', '不批准', '不同意。', '我不同意', '别批准']) assert.equal(V.approvalWord(t), 'reject', t);
  for (const t of ['好', '可以', '行', '好的', '要不要批准', '批准之前先看看', '他批准了没有', '同意就说批准不要就说拒绝', '']) assert.equal(V.approvalWord(t), '', t);
});

const CARD = { aid: 'a1', kind: 'execute', tool: 'Bash', title: '运行命令', command: 'npm test', voiceOk: true };
async function cardRig(card = CARD) {
  const w = await workRig(), { r, m, upd } = w; r.done = [];
  r.host.approve = async (aid, d) => { r.done.push([aid, d]); return true; };
  upd({ pendingApproval: card });
  assert.equal(m.state, 'blocked'); await until(() => r.spoken.length === 1);
  const read = async () => { r.plays[0].finish(); await until(() => m.apReady); r.clock.t += 1000; };
  return { ...w, read };
}

test('口头批准：念完才算数，说了「批准」等 2 秒才提交，只提交一次', async () => {
  const { r, m, read } = await cardRig();
  assert.match(r.spoken[0], /运行 npm test/);
  await saying(r, '批准'); await until(() => /念完再说/.test(m.tip)); r.clock.t += 5000; await tick(120);
  assert.deepEqual(r.done, [], '念的时候听到的不算');
  await read();
  await saying(r, '可以'); await tick(100); assert.equal(m.confirm, null);
  await saying(r, '批准'); await until(() => m.confirm);
  assert.ok(r.notices.some(([t]) => /2 秒后批准/.test(t)), '有明确提示');
  r.clock.t += 1500; r.mics[0].sink(quiet()); await tick(120); assert.deepEqual(r.done, []);
  r.clock.t += 900; await tick(120); assert.deepEqual(r.done, [], '后面的录音还没听到，不批');
  r.mics[0].sink(quiet()); await until(() => r.done.length === 1); assert.deepEqual(r.done, [['a1', 'allow']]);
  m.onSess(r.host.s); await tick(120); assert.equal(r.done.length, 1); assert.equal(r.spoken.length, 1, '同一张卡不重复念');
});

test('口头批准：2 秒内喊「停一下」或点按钮只撤回、不停这一轮；卡片换了、撤了、还在说话都不批', async () => {
  for (const how of ['说', '点', '换卡', '撤卡', '一直说']) {
    const { r, m, upd, read } = await cardRig(); await read();
    await saying(r, '批准'); await until(() => m.confirm);
    if (how === '说') { await saying(r, '停一下'); await until(() => !m.confirm); assert.match(m.tip, /撤回/); }
    if (how === '点') m.undo();
    if (how === '换卡') upd({ pendingApproval: { ...CARD, aid: 'a2', command: 'npm run lint' } });
    if (how === '撤卡') upd({ pendingApproval: null });
    if (how === '一直说') { r.listenQ.push({ speech: true, texts: [] }); r.mics[0].sink(loud()); await until(() => m.talking); r.clock.t += 2500; await tick(120); assert.deepEqual(r.done, []); r.clock.t += 5000; await until(() => !m.confirm); }
    r.clock.t += 3000; r.mics[0].sink(quiet()); await tick(150);
    assert.deepEqual(r.done, [], how); assert.equal(r.stops, 0, how);
  }
});

test('口头批准：识别卡住时喊的「停一下」还排在录音里，先听完再决定，不会到点就批', async () => {
  for (const late of [2400, 9000]) { // 刚过 2 秒；连撤回的期限都过了
    const { r, m, read } = await cardRig(); await read();
    await saying(r, '批准'); await until(() => m.confirm);
    let go; r.listenQ.push(new Promise((ok) => { go = ok; }));
    r.mics[0].sink(quiet()); await until(() => !r.listenQ.length);
    for (let i = 0; i < 3; i++) r.mics[0].sink(loud());
    r.listenQ.push({ speech: false, texts: ['停一下'] });
    r.clock.t += late; go({ speech: false, texts: [] });
    await until(() => !m.confirm); assert.match(m.tip, /撤回/);
    r.clock.t += 3000; r.mics[0].sink(quiet()); await tick(120);
    assert.deepEqual(r.done, [], String(late)); assert.equal(r.stops, 0, '只撤回，不停这一轮');
  }
});

test('口头批准：系统声音念卡片时被打断，之后照样能说「批准」', async () => {
  const { r, m, upd } = await workRig(), us = []; r.done = [];
  r.ctx.SpeechSynthesisUtterance = function (text) { this.text = text; };
  r.ctx.speechSynthesis = { getVoices: () => [], speak: (u) => us.push(u), cancel() {} };
  r.V.speak = (t) => r.V.speakSystem(t, {});
  r.host.approve = async (aid, d) => { r.done.push([aid, d]); return true; };
  upd({ pendingApproval: CARD }); await until(() => us.length);
  await saying(r, '我先看看屏幕上写的什么东西'); await until(() => !m.play);
  await until(() => m.apReady); r.clock.t += 1000;
  await saying(r, '批准'); await until(() => m.confirm);
  r.clock.t += 2500; r.mics[0].sink(quiet()); await until(() => r.done.length === 1);
  assert.deepEqual(r.done, [['a1', 'allow']]);
});

test('临时文字出过一次错就先停；重新开语音模式再试', async () => {
  let bad = true; const r = modeRig({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: () => ({ speech: true, texts: [] }), peek: () => { if (bad) throw Error('坏了'); return { text: '你好' }; } } });
  const m = r.V.voiceMode(r.host, () => {}), peeks = () => r.reqs.filter((p) => p.startsWith('peek')).length;
  await m.enter(); r.mics[0].sink(loud()); await until(() => peeks() === 1);
  bad = false; r.clock.t += 1500; r.mics[0].sink(loud()); await tick(120); assert.equal(peeks(), 1);
  m.exit(); await tick(120); await m.enter(); r.clock.t += 1500; r.mics[1].sink(loud()); await until(() => m.live === '你好');
});

test('口头批准：高危卡念出来提醒要手点，说「批准」没用，说「拒绝」可以；页面没接批准接口照旧只提示', async () => {
  const { r, m, read } = await cardRig({ aid: 'a9', kind: 'execute', tool: 'Bash', title: '删除 out 目录', command: 'rm -rf out' });
  assert.match(r.spoken[0], /手动确认/); assert.ok(!r.spoken[0].includes('说批准'));
  await read();
  await saying(r, '批准'); await until(() => /不能口头批准/.test(m.tip)); r.clock.t += 9000; await tick(120); assert.deepEqual(r.done, []);
  await saying(r, '拒绝'); await until(() => r.done.length === 1); assert.deepEqual(r.done, [['a9', 'reject']]);
  const w = await workRig(); w.upd({ pendingApproval: CARD }); assert.deepEqual(w.r.spoken, ['需要你在屏幕上确认。']);
});

// ---------------------------------------------------------------- 按住说话
test('按住说话：Alt+V 按住开始、松开识别插字；按太短当误触；自动重复和别的键不理；窗口失焦算松开', async () => {
  const recog = [];
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), recognize: () => { recog.push(1); return { text: '你好' }; } } });
  const { V, fire, fireWin, clock, document } = pg;
  const mics = fakeMic(V);
  // 键位判定：只认 Alt+V（不带 Ctrl / Shift / Win、不在输入法组字）
  const k = (o) => ({ key: 'v', code: 'KeyV', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, isComposing: false, ...o });
  assert.equal(V.pttKey(k({})), true);
  assert.equal(V.pttKey(k({ key: '√' })), true, 'Mac 上 Alt 改了字符也认');
  for (const bad of [{ altKey: false }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { isComposing: true }, { key: 'j', code: 'KeyJ' }]) assert.equal(V.pttKey(k(bad)), false, JSON.stringify(bad));
  // 挂上一个输入框（假 DOM）
  const input = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange() {}, dispatchEvent() {}, addEventListener() {} };
  const slot = fakeEl({ querySelector: () => fakeEl(), getBoundingClientRect: () => ({}) });
  const api = V.mount(slot, { input: () => input, hints: () => [] });
  document.activeElement = input;
  // 没按 Alt 的 v：不理（照常打字）
  const plainV = fire('keydown', k({ altKey: false }));
  assert.equal(plainV.defaultPrevented, false);
  assert.equal(api.dict.state, 'idle');
  // 按一下就松：当误触
  const down = fire('keydown', k({}));
  assert.equal(down.defaultPrevented, true, 'Alt+V 不落到输入框');
  await until(() => api.dict.state === 'rec');
  clock.t += 100;
  fire('keyup', k({}));
  assert.equal(api.dict.state, 'idle');
  assert.equal(mics[0].closed, true);
  assert.equal(recog.length, 0);
  // 正常按住：自动重复的 keydown 只拦不重开；先松 Alt 也算松开
  fire('keydown', k({}));
  await until(() => api.dict.state === 'rec');
  const rep = fire('keydown', k({ repeat: true }));
  assert.equal(rep.defaultPrevented, true);
  assert.equal(mics.length, 2);
  mics[1].sink(new Int16Array(8000));
  clock.t += 1200;
  fire('keyup', { key: 'Shift', code: 'ShiftLeft' }); // 别的键松开不算
  assert.equal(api.dict.state, 'rec');
  const up = fire('keyup', { key: 'Alt', code: 'AltLeft' });
  assert.equal(up.defaultPrevented, true, '松 Alt 不激活窗口菜单');
  await until(() => api.dict.state === 'idle');
  assert.equal(recog.length, 1);
  assert.equal(input.value, '你好');
  // 按住时窗口失焦：当松开，照常出字
  fire('keydown', k({}));
  await until(() => api.dict.state === 'rec');
  clock.t += 800;
  fireWin('blur');
  await until(() => api.dict.state === 'idle');
  assert.equal(recog.length, 2);
  assert.equal(V.ptt.api, null);
  // 还在读状态时就松开：不开麦克风
  const n = mics.length;
  fire('keydown', k({}));
  fire('keyup', k({}));
  await tick(20);
  assert.equal(mics.length, n);
  assert.equal(api.dict.state, 'idle');
});

test('按住说话：几个页面各有一个时，只用现在露着的那个输入框', async () => {
  const { V, fire } = page({ routes: { state: () => READY, warm: () => ({}), recognize: () => ({ text: '这句' }) } });
  fakeMic(V);
  const mk = (shown) => { const input = { value: '', focus() {}, setSelectionRange() {}, dispatchEvent() {}, addEventListener() {} };
    return { input, api: V.mount(fakeEl({ querySelector: () => fakeEl(), getBoundingClientRect: () => ({}), getClientRects: () => (shown ? [{}] : []) }), { input: () => input }) }; };
  const seen = mk(true), hidden = mk(false);
  fire('keydown', { key: 'v', code: 'KeyV', altKey: true });
  await until(() => seen.api.dict.state === 'rec');
  assert.equal(hidden.api.dict.state, 'idle');
  seen.api.dict.cancel();
});

test('按住说话：语音模式开着时只提示不录；弹窗开着不插字；登记在快捷键表且不和已有键撞', async () => {
  const pg = page({ routes: { state: () => READY, warm: () => ({ ok: true }), listen: () => ({ speech: false, texts: [] }) } });
  const { V, fire, document, notices } = pg;
  fakeMic(V);
  const input = { value: '', focus() {}, setSelectionRange() {}, dispatchEvent() {}, addEventListener() {} };
  const slot = fakeEl({ querySelector: () => fakeEl(), getBoundingClientRect: () => ({}) });
  const api = V.mount(slot, { input: () => input, hints: () => [], mode: { send: async () => true, sess: () => null } });
  live.push(api.vm);
  await api.vm.enter();
  const k = { key: 'v', code: 'KeyV', altKey: true };
  fire('keydown', k);
  assert.ok(notices.some((x) => /语音模式开着/.test(x[0])));
  assert.equal(api.dict.state, 'idle');
  api.vm.exit();
  document.querySelector = (s) => (s === 'dialog[open]' ? {} : null);
  fire('keydown', k);
  assert.equal(api.dict.state, 'idle');
  // 快捷键表
  const ctx = vm.createContext({ URL, Event, setTimeout });
  vm.runInContext(fs.readFileSync(path.join(PUB, 'loop/loop-ux.js'), 'utf8'), ctx);
  const KEYS = vm.runInContext('LPUX', ctx).KEYS;
  const p = KEYS.find((x) => x.id === 'v-ptt');
  assert.ok(p && p.keys === 'Alt+V' && p.group === '输入框' && /按住/.test(p.label));
  assert.equal(KEYS.filter((x) => /(^|\s)Alt\+V\b/i.test(x.keys)).length, 1, 'Alt+V 只这一处用');
  assert.match(SRC, /aria-keyshortcuts="Alt\+V"/);
});

test('听懂了但没发出去：状态条写真实原因并说明话还在输入框；说不出原因才让再说一次', async () => {
  for (const [why, note] of [[() => '先选一个可用的文件夹', '听到了，但没发出去：先选一个可用的文件夹（这句话在输入框里）'], [() => '', '没发出去，再说一次'], [undefined, '没发出去，再说一次']]) {
    const r = modeRig();
    r.host.sendOk = false; r.host.why = why;
    const m = r.V.voiceMode(r.host, () => {});
    await m.enter();
    r.listenQ.push({ speech: false, texts: ['跑一下测试'] });
    r.mics[0].sink(loud());
    await r.settle(m);
    await until(() => r.sent.length === 1 && m.state === 'listening');
    assert.equal(m.note, note);
    m.exit();
  }
});
