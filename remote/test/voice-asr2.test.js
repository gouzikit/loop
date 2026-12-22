'use strict';
// 语音识别 V2：数字还原（听写纠错层）、本机高精度档 Qwen3-ASR（下载包、切段、热词条数、引擎接线）。不碰真模型
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const text = require('../../local/voice-text.js');
const Q = require('../../local/voice-qwen3.js');
const { catalog, NEEDS } = require('../../local/voice-packs.js');
const { createVoice, workerMgr, floatToPcm } = require('../../local/voice.js');

const tmpRoot = process.env.VPSC_TEST_TMP || os.tmpdir();
const tmp = (t) => { const d = fs.mkdtempSync(path.join(tmpRoot, 'voice2-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// ---------------------------------------------------------------- 数字还原
test('数字还原：版本号、带单位的数、百分比、小数、逐位念的长串转回阿拉伯数字', () => {
  const cases = [
    ['一点二点二五', '1.2.25'],
    ['一点二点二十五', '1.2.25'],
    ['三百二十', '320'],
    ['二十五', '25'],
    ['十五', '15'],
    ['三百二', '320'], // 口语省掉末位单位
    ['三千八', '3800'],
    ['一万二', '12000'],
    ['三十万', '300000'],
    ['两千零五', '2005'],
    ['一千零二十', '1020'],
    ['三百零五', '305'],
    ['百分之三十', '30%'],
    ['百分之五', '5%'],
    ['百分之九十九点九', '99.9%'],
    ['三点一四', '3.14'],
    ['零点五', '0.5'],
    ['八零八零', '8080'],
    ['二零二六', '2026'],
  ];
  for (const [input, want] of cases) assert.equal(text.fixNumbers(input), want, input);
});

test('数字还原：口语里的「一下」「一个」「快一点」、时间、成语、千万别 / 万一都不动', () => {
  const same = ['看一下', '开一个新的', '测试挂了三个', '语速调快一点', '一点一点地改', '下午三点半开会', '三点二十开会', '三点零五分',
    '十分感谢', '十分钟后', '千万别删', '万一失败', '十万火急', '七七八八', '三三两两', '两三个', '三四十个', '统一一下', '九九八十一',
    '第一次', '第一步', '四五个', '一一对应'];
  for (const s of same) assert.equal(text.fixNumbers(s), s, s);
});

test('数字还原：一两位的数只在「第…行 / 页 / 条」和「端口…」后面转', () => {
  assert.equal(text.fixNumbers('第三行'), '第3行');
  assert.equal(text.fixNumbers('第二十条'), '第20条');
  assert.equal(text.fixNumbers('第三个'), '第三个');
  assert.equal(text.fixNumbers('端口改成八零'), '端口改成80');
  assert.equal(text.fixNumbers('端口号是三千八'), '端口号是3800');
  assert.equal(text.fixNumbers('八零'), '八零');
});

test('数字还原接在听写纠错里：和中文之间补空格；词表里写成中文数字的听法先按词表换', () => {
  const rows = text.mergeRows([]);
  assert.equal(text.fixHeard('把版本号改成一点二点二十五，然后重新打一个安装包。', rows), '把版本号改成 1.2.25，然后重新打一个安装包。');
  assert.equal(text.fixHeard('loop-ux.js 第三百二十行那个判断写反了', rows), 'loop-ux.js 第 320 行那个判断写反了');
  assert.equal(text.fixHeard('覆盖率到百分之九十九点九了', rows), '覆盖率到 99.9% 了');
  assert.equal(text.fixHeard('端口八零八零被占了', rows), '端口 8080 被占了');
  assert.equal(text.fixHeard('测试挂了三个，看一下', rows), '测试挂了三个，看一下');
  assert.equal(text.fixHeard('三百六十行', rows), '360 行');
  const mine = text.mergeRows([{ word: '三百六十行', say: '', heard: ['三百六十行'] }]);
  assert.equal(text.fixHeard('三百六十行，行行出状元', mine), '三百六十行，行行出状元');
});

// ---------------------------------------------------------------- Qwen3-ASR：下载包
test('高精度档下载包：大小和 sha256 写死、带国内镜像（钉在固定提交）、要用的文件都在 keep 里；功能表带上断句模型', () => {
  const cat = catalog('win32-x64');
  const p = cat.qwen3.parts[0];
  assert.equal(p.size, 878702423);
  assert.equal(p.sha256, '393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96');
  assert.match(p.urls[0], /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/asr-models\/sherpa-onnx-qwen3-asr-0\.6B-int8-2026-03-25\.tar\.bz2$/);
  const m = cat.qwen3.mirror;
  for (const f of m) {
    assert.ok(p.keep.some((k) => (k.endsWith('/') ? f.to.startsWith(k) : f.to === k)), f.to);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(f.urls.length === 2 && f.urls.every((u) => /^https:\/\/(hf-mirror\.com|huggingface\.co)\/csukuangfj2\/sherpa-onnx-qwen3-asr-0\.6B-int8-2026-03-25\/resolve\/[0-9a-f]{40}\//.test(u)), f.urls[0]);
  }
  for (const k of p.keep.filter((k) => !k.endsWith('/'))) assert.ok(m.some((f) => f.to === k), '镜像缺 ' + k);
  assert.ok(m.some((f) => f.to.startsWith('tokenizer/')));
  assert.equal(new Set(m.map((f) => f.file)).size, m.length);
  assert.deepEqual(NEEDS.qwen3, ['runtime', 'qwen3', 'vad']);
  assert.deepEqual(NEEDS.dictation, ['runtime', 'asr'], '默认仍是 Fun-ASR-Nano');
});

// ---------------------------------------------------------------- Qwen3-ASR：热词、切段、拼接（纯函数）
test('热词：用户的词排前面，最多 24 条、合计 200 字；带逗号、单个字的跳过；词表 300 条也不超', () => {
  const rows = text.mergeRows([{ word: 'Qwen3', say: '', heard: [] }, { word: '小程序', say: '', heard: [] }, { word: 'a,b', say: '', heard: [] }, { word: 'X', say: '', heard: [] }]);
  const hw = Q.hotwords(rows).split(',');
  assert.deepEqual(hw.slice(0, 2), ['Qwen3', '小程序']);
  assert.ok(['Codex', 'Claude', '回环', 'SOCKS5'].every((w) => hw.includes(w)), '回环自己的词排在内置词最前，名额内一定有');
  assert.ok(!hw.includes('a') && !hw.includes('X'));
  assert.ok(hw.length <= Q.HOT_MAX);
  const many = text.mergeRows(Array.from({ length: 300 }, (_, i) => ({ word: 'projectword' + i, say: '', heard: [] })));
  const big = Q.hotwords(many);
  assert.ok(big.split(',').length <= Q.HOT_MAX, String(big.split(',').length));
  assert.ok(big.length <= Q.HOT_CHARS, String(big.length));
  assert.equal(Q.hotwords([]), '');
});

test('切段：短录音不切；长录音切点落在停顿正中、每段 ≤ 20 秒、首尾相接不丢采样；没有停顿就在最轻处硬切', () => {
  const R = 16000;
  assert.deepEqual(Q.planCuts(new Float32Array(R * 19), []), [[0, R * 19]]);
  // 50 秒：每 7 秒一句（说 6 秒、停 1 秒）
  const n = R * 50, f = new Float32Array(n), spans = [];
  for (let s = 0; s < 50; s += 7) { const a = s * R, b = Math.min(n, (s + 6) * R); f.fill(0.3, a, b); spans.push({ start: a, end: b }); }
  const cuts = Q.planCuts(f, spans);
  assert.deepEqual(cuts.map(([a]) => a / R), [0, 13.5, 27.5, 41.5]);
  for (let i = 0; i < cuts.length; i++) {
    assert.ok(cuts[i][1] - cuts[i][0] <= Q.MAX_SEC * R);
    assert.equal(cuts[i][1], i + 1 < cuts.length ? cuts[i + 1][0] : n);
    if (i) assert.equal(f[cuts[i][0]], 0, '切在停顿里');
  }
  // 一直在说（没有停顿）：最后 3 秒里能量最低的地方切
  const g = new Float32Array(R * 45).fill(0.3);
  g.fill(0.01, R * 18.5, R * 18.7); g.fill(0.01, R * 37, R * 37.2);
  const hard = Q.planCuts(g, []);
  assert.equal(hard.length, 3);
  assert.ok(hard[1][0] >= R * 18.5 && hard[1][0] <= R * 18.7, '切在最轻的那 0.2 秒里：' + hard[1][0] / R);
  for (const [a, b] of hard) assert.ok(b - a <= Q.MAX_SEC * R);
  assert.equal(hard[2][1], g.length);
});

test('几段结果拼接：中文直接接，两边是英文 / 数字补空格，空段跳过', () => {
  assert.equal(Q.joinTexts(['先跑 npm test，', '', '再 git commit。']), '先跑 npm test，再 git commit。');
  assert.equal(Q.joinTexts(['run npm', 'test now']), 'run npm test now');
});

// ---------------------------------------------------------------- Qwen3-ASR：常驻进程（假 sherpa 插件，真 fork）
// 假识别器：结果写成「Q<第几次建>b<热词条数>h<每段长度，0.1 秒>d」；假断句：|x| > 0.1 算说话，停 0.3 秒断句，超过 maxSpeechDuration 强切
const FAKE_SHERPA = `'use strict';
let builds = 0;
class OfflineRecognizer {
  constructor(cfg) { builds++; this.n = builds; this.q = cfg.modelConfig.qwen3Asr; this.hot = this.q ? (this.q.hotwords ? this.q.hotwords.split(',').length : 0) : -1; }
  createStream() { return { len: 0, acceptWaveform({ samples }) { this.len += samples.length; } }; }
  decode() {}
  getResult(s) { return { text: (this.q ? 'Q' : 'S') + this.n + 'b' + this.hot + 'h' + Math.round(s.len / 1600) + 'd' }; }
}
class Vad {
  constructor(cfg) { this.max = cfg.sileroVad.maxSpeechDuration * 16000; this.q = []; this.cur = null; this.pos = 0; this.quiet = 0; }
  acceptWaveform(f) {
    for (let i = 0; i < f.length; i++, this.pos++) {
      const loud = Math.abs(f[i]) > 0.1;
      if (loud) { if (!this.cur) this.cur = { start: this.pos, n: 0 }; this.quiet = 0; } else if (this.cur) this.quiet++;
      if (this.cur) { this.cur.n++; if (this.quiet >= 4800 || this.cur.n >= this.max) this.end(); }
    }
  }
  end() { const c = this.cur; this.q.push({ start: c.start, samples: new Float32Array(c.n - this.quiet) }); this.cur = null; this.quiet = 0; }
  flush() { if (this.cur) this.end(); }
  isEmpty() { return !this.q.length; } front() { return this.q[0]; } pop() { this.q.shift(); } isDetected() { return Boolean(this.cur); }
}
module.exports = { OfflineRecognizer, Vad };
`;
function fakeRuntime(t) {
  const rt = tmp(t), dir = path.join(rt, 'node_modules', 'sherpa-onnx-node');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), FAKE_SHERPA);
  const w = workerMgr({ rt: () => rt, idleMs: 60e3 });
  t.after(() => w.stop());
  return w;
}
const qcfg = (hotwords) => ({ qwen3: true, convFrontend: 'c', encoder: 'e', decoder: 'd', tokenizer: 't', hotwords });

test('常驻进程：Qwen3 长录音按停顿切段逐段识别再拼起来；断句模型没下也按最轻处硬切', async (t) => {
  const w = fakeRuntime(t);
  const R = 16000, f = new Float32Array(R * 50);
  for (let s = 0; s < 50; s += 7) f.fill(0.3, s * R, Math.min(f.length, (s + 6) * R));
  const r = await w.call('asr', { samples: f, asr: qcfg('回环,README'), split: { max: 20, vadMax: 18, vad: 'silero.onnx' } });
  assert.equal(r.pieces, 4);
  assert.deepEqual(r.text.split(' '), ['Q1b2h135d', 'Q1b2h140d', 'Q1b2h140d', 'Q1b2h85d'], '只建一次识别器、每段 ≤ 20 秒');
  const hard = await w.call('asr', { samples: new Float32Array(R * 45).fill(0.3), asr: qcfg('回环,README'), split: { max: 20, vad: '' } });
  assert.equal(hard.pieces, 3);
  for (const p of hard.text.split(' ')) assert.ok(Number(/h(\d+)d$/.exec(p)[1]) <= 200, p);
  const short = await w.call('asr', { samples: new Float32Array(R * 5).fill(0.3), asr: qcfg('回环,README'), split: { max: 20, vad: 'silero.onnx' } });
  assert.equal(short.text, 'Q1b2h50d', '短录音整段送');
});

test('常驻进程：热词变了下次识别时才重建识别器（懒重建），没变就复用；换回默认识别不切段', async (t) => {
  const w = fakeRuntime(t);
  const f = new Float32Array(16000).fill(0.3), split = { max: 20, vad: '' };
  assert.equal((await w.call('asr', { samples: f, asr: qcfg('回环'), split })).text, 'Q1b1h10d');
  assert.equal((await w.call('asr', { samples: f, asr: qcfg('回环'), split })).text, 'Q1b1h10d', '热词没变不重建');
  assert.equal((await w.call('asr', { samples: f, asr: qcfg('回环,Qwen3'), split })).text, 'Q2b2h10d', '换词后重建');
  const long = new Float32Array(16000 * 40).fill(0.3);
  assert.equal((await w.call('asr', { samples: long, asr: { model: 'm', tokens: 't' } })).text, 'S3b-1h400d', 'Fun-ASR-Nano 照旧整段识别');
});

test('常驻进程：语音模式每段往前多带 0.3 秒录音（断句器开口判得晚，会少句首的字）；不越过上一段，一直说被强切的两段不重叠', async (t) => {
  const w = fakeRuntime(t), R = 16000;
  // 0–3 秒安静；3–4 秒说话；停 0.4 秒；4.4–5 秒又说。0.05 是断句器没认出来的轻声开头
  const f = new Float32Array(R * 6);
  f.fill(0.05, R * 2.8, R * 3); f.fill(0.3, R * 3, R * 4); f.fill(0.05, R * 4.35, R * 4.4); f.fill(0.3, R * 4.4, R * 5);
  const segs = [];
  for (let i = 0; i < f.length; i += 1600) segs.push(...(await w.call('listen', { sid: 'lead', samples: f.slice(i, i + 1600), vad: { model: 'v', max: 30 } })).segs);
  assert.equal(segs.length, 2);
  assert.ok(Math.abs(segs[0].length - R * 1.3) < 600, String(segs[0].length));
  assert.ok(Math.abs(segs[0][4000] - 0.05) < 0.001 && segs[0][500] === 0, '带上的是开口前真实的录音');
  assert.ok(segs[1].length > R * 0.85 && segs[1].length < R * 0.95, String(segs[1].length));
  // 开头说得轻、断句器没认出来：往回找到真正的开头；隔了 0.6 秒以上的响动、持续的底噪不算
  const lead = async (sid, build) => { const g = new Float32Array(R * 6); build(g); return (await w.call('listen', { sid, samples: g, end: true, vad: { model: 'v', max: 30 } })).segs[0].length / R; };
  const talk = (g) => g.fill(0.3, R * 4, R * 5);
  assert.ok(Math.abs(await lead('soft', (g) => { g.fill(0.08, R * 2.7, R * 3.6); talk(g); }) - 2.4) < 0.2);
  assert.ok(Math.abs(await lead('far', (g) => { g.fill(0.08, R * 2, R * 3.1); talk(g); }) - 1.3) < 0.1);
  assert.ok(Math.abs(await lead('hum', (g) => { g.fill(0.08); talk(g); }) - 1.3) < 0.1);
  const long = (await w.call('listen', { sid: 'cut', samples: new Float32Array(R * 5).fill(0.3), end: true, vad: { model: 'v', max: 2 } })).segs;
  assert.equal(long.reduce((n, s) => n + s.length, 0), Math.floor(R * 5 / 512) * 512, '强切的几段首尾相接，不重复');
});

test('常驻进程：边说边出字取正在说的这一段（带开头、最多最近几秒），没人说话回空，不影响断句', async (t) => {
  const w = fakeRuntime(t), R = 16000, vad = { model: 'v', max: 30 };
  const feed = (n, v) => w.call('listen', { sid: 'pk', samples: new Float32Array(R * n).fill(v), vad });
  assert.equal((await w.call('peek', { sid: 'none', max: 6 })).samples, null);
  await feed(2, 0);
  assert.equal((await w.call('peek', { sid: 'pk', max: 6 })).samples, null);
  await feed(2, 0.3);
  const a = await w.call('peek', { sid: 'pk', max: 6 });
  assert.ok(a.samples.length > R * 1.9 && a.samples.length < R * 2.7, String(a.samples.length)); assert.equal(a.cut, false);
  await feed(8, 0.3);
  const b = await w.call('peek', { sid: 'pk', max: 6 });
  assert.equal(b.samples.length, R * 6); assert.equal(b.cut, true);
  const end = await feed(1, 0);
  assert.equal(end.segs.length, 1); assert.ok(end.segs[0].length > R * 10, '偷看过以后整段还是完整的');
  assert.equal((await w.call('peek', { sid: 'pk', max: 6 })).samples, null);
});

test('语音服务：边说边出字只用本机默认识别、不加标点；没下载就说明不可用；没这个会话回空', async (t) => {
  const have = new Set(['runtime', 'asr', 'vad', 'punct', 'qwen3']), s = service(t, have);
  s.say = '把 readmi 改一下';
  assert.deepEqual(await s.post('peek', null, pcm(2)), { text: '把 README 改一下' });
  let m = s.calls.at(-1)[1];
  assert.equal(m.asr.qwen3, undefined); assert.ok(!m.punct); assert.equal(m.samples.length, 32000);
  assert.deepEqual(await s.post('peek', null, pcm(7)), { text: '…把 README 改一下' });
  assert.equal(s.calls.at(-1)[1].samples.length, 96000);
  assert.deepEqual(await s.post('peek?sid=vmnobody1', null, pcm(0)), { text: '' });
  have.delete('asr');
  assert.deepEqual(await s.post('peek', null, pcm(2)), { text: '', off: true });
});

// ---------------------------------------------------------------- Qwen3-ASR：接到语音服务（假常驻进程）
function service(t, have) {
  const dir = tmp(t), calls = [], removed = [], s = { dir, calls, removed, say: '把版本号改成一点二点二五' };
  const worker = {
    async call(op, msg) { calls.push([op, msg]); if (op === 'asr' && msg.asr.qwen3 && s.qwenFails) throw new Error('坏了'); return op === 'asr' ? { text: s.say } : op === 'listen' ? { speech: false, segs: msg.end ? [new Float32Array(16000)] : [] } : {}; },
    stream() { return { id: 1, done: Promise.resolve() }; }, stop() {}, running: () => false, hold() {}, release() {},
  };
  const P = { view: () => ({}), busy: () => false, sizeOf: () => 0, has: (id) => have.has(id), ready: (...ids) => ids.every((id) => have.has(id)), download() {}, cancel() {},
    remove: async (ids) => { removed.push(ids); for (const id of ids) have.delete(id); }, cat: { runtime: {}, asr: {}, qwen3: {}, vad: {}, punct: {}, melo: {} }, dirOf: (id) => path.join(dir, 'm', id) };
  const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  const readBody = async (req) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const voice = createVoice({ dataDir: dir, json, readBody, worker, packs: P });
  const srv = http.createServer((req, res) => voice(req, res, new URL(req.url, 'http://x')));
  t.after(() => { voice.close(); srv.close(); });
  const base = new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}/api/voice/`)));
  const post = async (p, body, raw) => (await fetch((await base) + p, { method: 'POST', headers: { 'x-voice': '1', ...(raw ? {} : { 'content-type': 'application/json' }) }, body: raw || JSON.stringify(body || {}) })).json();
  return Object.assign(s, { post });
}
const pcm = (sec) => floatToPcm(new Float32Array(16000 * sec).fill(0.3));

test('常驻进程：默认识别和高精度轮着用不重新加载；识别走插件的异步接口时不堵断句', async (t) => {
  const w = fakeRuntime(t), f = new Float32Array(16000).fill(0.3), nano = { model: 'm', tokens: 't' }, split = { max: 20, vad: '' };
  const say = async (asr) => (await w.call('asr', { samples: f, asr, split: asr.qwen3 ? split : undefined })).text;
  assert.deepEqual([await say(nano), await say(qcfg('回环')), await say(nano), await say(qcfg('回环'))], ['S1b-1h10d', 'Q2b1h10d', 'S1b-1h10d', 'Q2b1h10d']);
  const rt = tmp(t), dir = path.join(rt, 'node_modules', 'sherpa-onnx-node');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), FAKE_SHERPA + // 假的异步识别：等断句收到录音才算识别完（断句要是被识别堵住，这里就永远等不到）
    `let busy = 0, heard; const gate = new Promise((r) => { heard = r; });
    const feed = Vad.prototype.acceptWaveform; Vad.prototype.acceptWaveform = function (f) { heard(); return feed.call(this, f); };
    OfflineRecognizer.prototype.decodeAsync = async function () { if (busy++) throw new Error('同一个识别器叠着用了'); await gate; busy--; };\n`);
  const w2 = workerMgr({ rt: () => rt, idleMs: 60e3 });
  t.after(() => w2.stop());
  const order = [];
  await Promise.all([
    w2.call('asr', { samples: f, asr: nano }).then(() => order.push('识别一')), w2.call('asr', { samples: f, asr: nano }).then(() => order.push('识别二')),
    w2.call('listen', { sid: 'x', samples: f, vad: { model: 'v', max: 30 } }).then(() => order.push('断句')),
  ]);
  assert.deepEqual(order, ['断句', '识别一', '识别二']);
});

test('语音服务：自动档——没下高精度就用默认识别；下了以后听写用高精度，语音模式先用默认、听到英文词才复核；高精度出错退回默认', async (t) => {
  const have = new Set(['runtime', 'asr', 'vad']);
  const s = service(t, have);
  const used = () => s.calls.splice(0).filter(([op]) => op === 'asr').map(([, m]) => (m.asr.qwen3 ? '高精度' : '默认'));
  assert.equal((await s.post('settings', {})).settings.asr, 'auto', '新装默认自动');
  await s.post('recognize', null, pcm(2));
  assert.deepEqual(used(), ['默认']);
  have.add('qwen3');
  await s.post('recognize', null, pcm(2));
  assert.deepEqual(used(), ['高精度']);
  await s.post('listen?sid=vmauto0001&end=1', null, pcm(1));
  assert.deepEqual(used(), ['默认'], '没有英文词不复核，保持快');
  s.say = '用 clock 看一下';
  await s.post('listen?sid=vmauto0002&end=1', null, pcm(1));
  assert.deepEqual(used(), ['默认', '高精度']);
  s.qwenFails = true;
  assert.equal((await s.post('recognize', null, pcm(2))).text, '用 clock 看一下');
  assert.deepEqual(used(), ['高精度', '默认']);
  assert.equal((await s.post('settings', { asr: 'local' })).settings.asr, 'local', '也能固定用默认识别');
});

test('语音服务：高精度档没下好不让选；选上后识别走 Qwen3（带热词、切段，不叠标点），结果照样过纠错和数字还原', async (t) => {
  const have = new Set(['runtime', 'asr', 'vad', 'punct']);
  const s = service(t, have);
  let st = await s.post('settings', { asr: 'qwen3' });
  assert.equal(st.settings.asr, 'auto', '没下载不让选');
  assert.ok(st.engines.asr.some((e) => e.id === 'qwen3' && !e.ready));
  have.add('qwen3');
  st = await s.post('settings', { asr: 'qwen3' });
  assert.equal(st.settings.asr, 'qwen3');
  assert.equal((await s.post('settings', { asr: 'nope' })).settings.asr, 'qwen3');
  const r = await s.post('recognize', null, pcm(2));
  assert.equal(r.text, '把版本号改成 1.2.25');
  const [op, msg] = s.calls.at(-1);
  assert.equal(op, 'asr');
  assert.equal(msg.asr.qwen3, true);
  assert.equal(msg.punct, undefined, 'Qwen3 自带标点');
  assert.deepEqual(msg.split, { max: 20, vadMax: 18, vad: path.join(s.dir, 'm', 'vad', 'silero_vad.onnx') });
  assert.equal(msg.asr.tokenizer, path.join(s.dir, 'm', 'qwen3', 'tokenizer'));
  const hw = msg.asr.hotwords.split(',');
  assert.ok(hw.includes('README') && hw.length <= Q.HOT_MAX);
  // 词表改了：下一次识别的配置跟着变（常驻进程据此重建识别器）
  await s.post('settings', { words: [{ word: 'Qwen3', say: '', heard: ['千问三'] }] });
  await s.post('recognize', null, pcm(2));
  assert.equal(s.calls.at(-1)[1].asr.hotwords.split(',')[0], 'Qwen3');
  // 语音模式：断句的最长一句跟着降到 18 秒
  await s.post('listen?sid=vmqwen001', null, pcm(0.25));
  assert.equal(s.calls.find(([o]) => o === 'listen')[1].vad.max, 18);
});

test('语音服务：删掉高精度档就回到默认识别；默认识别不带切段和热词', async (t) => {
  const have = new Set(['runtime', 'asr', 'vad', 'qwen3']);
  const s = service(t, have);
  assert.equal((await s.post('settings', { asr: 'qwen3' })).settings.asr, 'qwen3');
  const st = await s.post('remove', { what: 'qwen3' });
  assert.deepEqual(s.removed, [['qwen3']]);
  assert.equal(st.settings.asr, 'local');
  await s.post('recognize', null, pcm(2));
  const msg = s.calls.at(-1)[1];
  assert.equal(msg.asr.qwen3, undefined);
  assert.equal(msg.split, undefined);
  await s.post('listen?sid=vmlocal001', null, pcm(0.25));
  assert.equal(s.calls.find(([o]) => o === 'listen')[1].vad.max, undefined);
});

