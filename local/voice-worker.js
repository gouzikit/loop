'use strict';
// 语音常驻进程：由本机服务（voice.js）用 fork 起，模型加载一次（识别约 7 秒、朗读约 8 秒）后一直留着，空闲一段时间由父进程关掉。
// 不开任何端口（sherpa-onnx 自带的 websocket 服务会监听 0.0.0.0，弹防火墙、局域网可连），只走父子进程的 IPC。
// 原生插件崩了只崩这个子进程，本机服务不受影响，下次用时重起。
// 消息：{ id, op, ... } → { id, ok, ... }；朗读另外多次回 { id, chunk, rate } 再回 { id, ok, done }。
const path = require('path');
const Q = require('./voice-qwen3.js');
const { pausePunct } = require('./voice-text.js');

const RT = process.env.VPSC_VOICE_RT;
let sh;
const load = () => sh || (sh = require(path.join(RT, 'node_modules', 'sherpa-onnx-node')));

const cache = new Map(); // 键 → 已加载的对象（配置变了重建）
function get(kind, cfg, make) {
  const key = kind + JSON.stringify(cfg);
  const cur = cache.get(kind);
  if (cur && cur.key === key) return cur.obj;
  cache.delete(kind); // 旧的交给 GC 释放
  const obj = make(cfg);
  cache.set(kind, { key, obj });
  return obj;
}

// 默认识别和高精度各留一个：「自动」档一句话可能两个都用，共用一格会来回重新加载
const asr = (c) => get(c.qwen3 ? 'asr-qwen3' : 'asr', c, () => new (load().OfflineRecognizer)({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: c.qwen3 // 高精度档：Qwen3-ASR（自带标点；热词写在配置里，换词要重建，键里带着热词所以词表变了下次自动重建）
    ? { qwen3Asr: { convFrontend: c.convFrontend, encoder: c.encoder, decoder: c.decoder, tokenizer: c.tokenizer, hotwords: c.hotwords || '' }, tokens: '', numThreads: c.threads || 4, provider: 'cpu', debug: 0 }
    : { senseVoice: { model: c.model, useInverseTextNormalization: 1, language: c.lang || 'auto' }, tokens: c.tokens, numThreads: c.threads || 4, provider: 'cpu', debug: 0 },
}));
const newVad = (c, max) => new (load().Vad)({ sileroVad: { model: c.model, threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: c.silence || 0.8, maxSpeechDuration: max, windowSize: 512 }, sampleRate: 16000, debug: 0, numThreads: 1 }, 60);
// 长录音切段（Qwen3 单段超过约 25 秒会截断）：断句模型找说话段，切点放在停顿里；没有断句模型就按最轻处硬切
function pieces(samples, split) {
  if (!split || samples.length <= split.max * 16000) return [samples];
  const spans = [];
  if (split.vad) {
    const v = newVad({ model: split.vad, silence: 0.3 }, split.vadMax || split.max - 2);
    const take = () => { while (!v.isEmpty()) { const s = v.front(); spans.push({ start: Number(s.start), end: Number(s.start) + s.samples.length }); v.pop(); } };
    let i = 0;
    for (; i + 512 <= samples.length; i += 512) { v.acceptWaveform(samples.subarray(i, i + 512)); take(); }
    v.flush(); take();
  }
  return Q.planCuts(samples, spans, { maxSec: split.max }).map(([a, b]) => samples.subarray(a, b));
}
const punct = (c) => get('punct', c, () => new (load().OfflinePunctuation)({ model: { ctTransformer: c.model, numThreads: 2, provider: 'cpu', debug: 0 } }));
const tts = (c) => get('tts', c, () => new (load().OfflineTts)({
  model: { vits: { model: c.model, lexicon: c.lexicon, tokens: c.tokens, dictDir: c.dictDir }, numThreads: c.threads || 4, provider: 'cpu', debug: 0 },
  ruleFsts: c.ruleFsts || '', maxNumSentences: 1,
}));

// 语音模式：每个会话一个 VAD，边收边断句。断句器判「开口」偏晚：平常少句首约 0.2 秒（「停一下」听成「听一下」），
// 开头说得轻时整个词都会漏（「打开回环，看一下…」只剩「看一下…」）。调高它的灵敏度会让杂音、回声更容易误触发，所以判断照旧，
// 只在断出一句后从自己留的录音里往回找真正的开头：至少多带 0.3 秒；再往前有明显声音、中间没静够 0.6 秒的也算这一句，最多 2 秒，不越过上一段
const LEAD = 4800, LEAD_MAX = 32000, LEAD_GAP = 9600, KEEP = 48000, FRAME = 1600;
const rms = (a, from) => { let s = 0; for (let i = from; i < from + FRAME; i++) s += a[i] * a[i]; return Math.sqrt(s / FRAME); };
function leadFrom(v, start) {
  const low = Math.max(v.histAt, v.lastEnd, start - LEAD_MAX);
  let floor = Infinity; // 环境底噪：留着的录音里最轻的 0.1 秒
  for (let p = v.histAt; p + FRAME <= start; p += FRAME) floor = Math.min(floor, rms(v.hist, p - v.histAt));
  const loud = Math.max(0.012, floor * 3);
  let first = start;
  for (let p = start - FRAME; p >= low && first - p <= LEAD_GAP; p -= FRAME) if (rms(v.hist, p - v.histAt) >= loud) first = p;
  return Math.max(low, Math.min(start - LEAD, first - FRAME));
}
function takeSegs(v, segs) {
  while (!v.isEmpty()) {
    const s = v.front(), body = Float32Array.from(s.samples), start = Number(s.start);
    const from = leadFrom(v, start), pre = start > from ? v.hist.subarray(from - v.histAt, start - v.histAt) : [];
    const out = new Float32Array(pre.length + body.length);
    out.set(pre); out.set(body, pre.length);
    segs.push(out);
    if (Number.isFinite(start)) v.lastEnd = start + body.length;
    v.pop();
  }
}
const vads = new Map();
function vadOf(sid, c) {
  let v = vads.get(sid);
  if (!v) {
    v = newVad(c, c.max || 30); // 高精度档时 max 降到 18 秒，一句话不超过它能识别的长度
    v.rest = new Float32Array(0);
    v.openAt = -1; // 正在说的这一段从哪开始（没人说话是 -1），边说边出字用
    v.hist = new Float32Array(0); v.histAt = 0; v.lastEnd = 0; // 留着的录音、它从第几个采样开始、上一段的结尾
    vads.set(sid, v);
  }
  return v;
}

// 识别放到插件自己的线程里做，断句和打断不用等它（8 秒录音默认识别约 0.3 秒，高精度要一两秒）；同一个识别器一次只做一段
const lines = new WeakMap();
function decode(rec, s) {
  if (typeof rec.decodeAsync !== 'function') { rec.decode(s); return rec.getResult(s); }
  const run = (lines.get(rec) || Promise.resolve()).catch(() => {}).then(() => rec.decodeAsync(s)).then(() => rec.getResult(s));
  lines.set(rec, run);
  return run;
}

const stops = new Set();
const ops = {
  warm(m) { if (m.asr) asr(m.asr); if (m.punct) punct(m.punct); if (m.tts) tts(m.tts); return {}; },
  async asr(m) {
    const rec = asr(m.asr), texts = [];
    let last = null;
    for (const samples of pieces(m.samples, m.split)) {
      const s = rec.createStream();
      s.acceptWaveform({ samples, sampleRate: 16000 });
      last = await decode(rec, s);
      texts.push(last.text || '');
    }
    let text = Q.joinTexts(texts);
    if (text && m.punct) {
      text = punct(m.punct).addPunct(text);
      if (texts.length === 1) text = pausePunct(text, last.tokens, last.timestamps); // 时间只在整段一次识别时对得上
    }
    return { text, pieces: texts.length };
  },
  listen(m) {
    const v = vadOf(m.sid, m.vad);
    let buf = m.samples;
    if (v.rest.length) { const b = new Float32Array(v.rest.length + buf.length); b.set(v.rest); b.set(buf, v.rest.length); buf = b; }
    let i = 0;
    const segs = [], whole = buf.length - buf.length % 512;
    const h = new Float32Array(v.hist.length + whole); h.set(v.hist); h.set(buf.subarray(0, whole), v.hist.length); v.hist = h;
    for (; i < whole; i += 512) {
      v.acceptWaveform(buf.subarray(i, i + 512));
      takeSegs(v, segs);
    }
    v.rest = buf.slice(i);
    if (m.end) { v.flush(); takeSegs(v, segs); vads.delete(m.sid); }
    if (!v.isDetected()) v.openAt = -1;
    else if (v.openAt < 0 || segs.length) v.openAt = leadFrom(v, Math.max(v.histAt, v.histAt + v.hist.length - LEAD));
    if (!v.isDetected() && v.hist.length > KEEP) { v.histAt += v.hist.length - KEEP; v.hist = v.hist.slice(-KEEP); } // 没人说话时只留 3 秒
    return { speech: !m.end && v.isDetected(), segs };
  },
  // 正在说、还没断句的这一段（最多最近 max 秒）；没人在说回空。只读，不影响断句
  peek(m) {
    const v = vads.get(m.sid);
    if (!v || v.openAt < 0) return { samples: null };
    const from = Math.max(0, v.openAt - v.histAt, v.hist.length - m.max * 16000);
    return { samples: v.hist.slice(from), cut: from > v.openAt - v.histAt };
  },
  'listen-end'(m) { vads.delete(m.sid); return {}; },
  async tts(m) {
    const t = tts(m.tts);
    await t.generateAsync({
      text: m.text, sid: 0, speed: m.speed || 1,
      onProgress: (info) => {
        if (stops.has(m.id)) return 0;
        process.send({ id: m.id, chunk: Float32Array.from(info.samples), rate: t.sampleRate });
        return 1;
      },
    });
    stops.delete(m.id);
    return { done: true };
  },
  stop(m) { stops.add(m.target); return {}; },
};

process.on('message', async (m) => {
  if (!m || typeof m.op !== 'string' || !ops[m.op]) return;
  try { process.send({ id: m.id, ok: true, ...(await ops[m.op](m)) }); }
  catch (e) { process.send({ id: m.id, ok: false, err: String(e && e.message || e) }); }
});
process.on('disconnect', () => process.exit(0)); // 父进程没了就退
