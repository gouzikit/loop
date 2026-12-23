'use strict';
// 本机语音：听写 + 语音模式（Code 页输入框、Flow 主控对话框共用）。
//   听写：点麦克风开始，再点结束 → 本机识别（Fun-ASR-Nano）→ 词表纠正 → 插到光标处；「··· 取消」丢弃。
//   语音模式（只在 Code 页）：边听边断句 → 识别 → 当一句消息发给当前会话的执行者 → 回复正文朗读 → 读完接着听；朗读时开口就打断。
// 浏览器自带的 SpeechRecognition 在回环窗口（WebView2）里一开始就报 network，所以不用它：录音（getUserMedia）后交给本机服务识别。
// 只在本机窗口出现：手机页、远程打开的页面都不显示。录音只在这台电脑上处理，不落盘、不上传。
(function () {
  const V = window.LPV = {};
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (d, w = 18) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    mic: ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/>'),
    chev: ic('<path d="m7 10 5 5 5-5"/>', 14),
    wave: ic('<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>'),
    right: ic('<path d="m10 7 5 5-5 5"/>', 14),
  };
  const LANG_NAME = { auto: '自动', zh: '中文', en: 'English', yue: '粤语', ja: '日本語', ko: '한국어' };
  const MB = (n) => Math.max(1, Math.round(n / 1048576));
  const isPhone = () => document.documentElement.dataset.phone === '1' || Boolean(window.lpPhone?.inPhone?.()) || typeof window.LoopPhone?.request === 'function';
  // 本机窗口走 caller-auth 的专用回环域名 vpsc-….localhost（*.localhost 浏览器只解析到本机），也算本机
  const loopback = () => !location.hostname || /^(127\.0\.0\.1|localhost|\[::1\])$|\.localhost$/i.test(location.hostname);
  V.can = () => Boolean(typeof S !== 'undefined' && S.features && S.features.voice) && !isPhone() && loopback()
    && Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const say = (m, kind) => (typeof toast === 'function' ? toast(m, kind) : null);

  // ---------------------------------------------------------------- 本机服务
  async function call(p, body, raw) {
    const o = { method: body === undefined && !raw ? 'GET' : 'POST', headers: { 'x-voice': '1' } };
    if (raw) { o.headers['content-type'] = 'application/octet-stream'; o.body = raw; }
    else if (body !== undefined) { o.headers['content-type'] = 'application/json'; o.body = JSON.stringify(body); }
    const r = await fetch('/api/voice/' + p, o); // guard:ok 只给本机窗口（手机页不显示、接口拒手机），要传录音二进制，api() 只收发 JSON
    let j = null;
    try { j = await r.json(); } catch { j = null; }
    if (!r.ok) throw Object.assign(new Error((j && j.error) || '语音服务出错（' + r.status + '）'), { status: r.status, code: j && j.code });
    return j;
  }
  V.call = call;
  V.st = null;
  async function refresh() { V.st = await call('state'); return V.st; }
  V.refresh = refresh;

  // ---------------------------------------------------------------- 录音：麦克风 → 16 kHz 单声道 PCM16
  // 把任意采样率的 Float32 降到 16 kHz，输出 Int16Array。先滤掉 8 kHz 以上再取点：不滤的话「s、sh、c」的高频会折回来变成杂音，影响识别。
  // 录音是一块块来的：记住上一块的尾巴和取点位置，块与块之间不丢采样、不断开（整体晚约 1 毫秒）
  function resampler(rate) {
    const ratio = rate / 16000, wide = Math.max(1, ratio), half = Math.ceil(16 * wide), fc = 0.92 / wide;
    const kernels = new Map(); // 取点落在两个采样之间的哪个位置 → 滤波系数（48k 只有 1 种，44.1k 有 160 种）
    const kernel = (frac) => {
      const key = Math.round(frac * 4096);
      let k = kernels.get(key);
      if (k) return k;
      k = new Float32Array(2 * half + 1);
      let sum = 0;
      for (let i = 0; i < k.length; i++) {
        const d = i - half - key / 4096;
        k[i] = Math.abs(d) >= half ? 0 : (0.5 + 0.5 * Math.cos(Math.PI * d / half)) * (d ? Math.sin(Math.PI * fc * d) / (Math.PI * d) : fc);
        sum += k[i];
      }
      for (let i = 0; i < k.length; i++) k[i] /= sum;
      kernels.set(key, k);
      return k;
    };
    let buf = new Float32Array(half), at = half; // at：下一个取点在 buf 里的位置（带小数）
    return (f) => {
      const b = new Float32Array(buf.length + f.length); b.set(buf); b.set(f, buf.length);
      const n = Math.max(0, Math.ceil((b.length - half - 1 - at) / ratio)), out = new Int16Array(n);
      for (let i = 0; i < n; i++, at += ratio) {
        const c = Math.floor(at), k = kernel(at - c);
        let v = 0;
        for (let j = 0, p = c - half; j < k.length; j++, p++) v += b[p] * k[j];
        out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      const cut = Math.max(0, Math.floor(at) - half);
      buf = b.slice(cut); at -= cut;
      return out;
    };
  }
  V.resampler = resampler;
  const level = (f) => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i] * f[i]; return Math.min(1, Math.sqrt(s / (f.length || 1)) * 6); };

  // 一个打开的麦克风。onLevel(0..1) 给电平；sink(Int16Array) 收数据（不设就只看电平）
  // 用哪个麦克风：在 ▾ 菜单里选，只记在这台电脑的这个窗口里；选的那个拔掉了就回到系统默认
  const MIC_KEY = 'lpv.mic';
  const micPick = () => { try { return localStorage.getItem(MIC_KEY) || ''; } catch { return ''; } };
  V.setMic = (id) => { try { if (id) localStorage.setItem(MIC_KEY, id); else localStorage.removeItem(MIC_KEY); } catch { /* 存不了就只这次不记 */ } };
  async function openMic({ onLevel, sink } = {}) {
    const base = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const pick = micPick();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: pick ? { ...base, deviceId: { exact: pick } } : base }); }
    catch (e) { if (!pick || !['NotFoundError', 'OverconstrainedError'].includes(e && e.name)) throw e; V.setMic(''); stream = await navigator.mediaDevices.getUserMedia({ audio: base }); }
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    // 等授权 / 读状态之后才建，可能已经不算「刚点过」，建出来是暂停的：不恢复就一帧声音都收不到（12-16「没听清」）
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(2048, 1, 1); // AudioWorklet 要单独脚本文件，页面的 nonce 规则不放行；这个够用
    const to16k = resampler(ctx.sampleRate);
    const m = { ctx, stream, sink, onLevel, closed: false };
    proc.onaudioprocess = (e) => {
      if (m.closed) return;
      const d = e.inputBuffer.getChannelData(0);
      if (m.onLevel) m.onLevel(level(d));
      if (m.sink) m.sink(to16k(d));
    };
    src.connect(proc); proc.connect(ctx.destination); // 不接到输出不会触发回调；输出是静音
    m.close = () => {
      if (m.closed) return; m.closed = true;
      try { src.disconnect(); proc.disconnect(); } catch { /* 已断 */ }
      for (const t of stream.getTracks()) t.stop();
      ctx.close().catch(() => {});
    };
    return m;
  }
  V.openMic = openMic;
  const micErr = (e) => {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return '没有麦克风权限：在 Windows「设置 → 隐私 → 麦克风」里允许桌面应用使用麦克风';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return '找不到麦克风';
    if (n === 'NotReadableError') return '麦克风被别的程序占用了';
    return '麦克风没打开：' + ((e && e.message) || e);
  };
  // 识别结果是空的时候，说清是哪一种：没收到声音 / 录到的是静音 / 真没听清
  function emptyWhy(pcm) {
    if (pcm.length < 1600) return '没收到麦克风的声音：再点一次试试，还不行就重开回环';
    let peak = 0; for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
    if (peak < 330) return '录到的几乎是静音，可能用错了麦克风：点麦克风旁的 ▾ →「麦克风」换一个，对着说话看音量条跳不跳';
    return '没听清，再说一次试试';
  }
  V.emptyWhy = emptyWhy;
  // 能用的麦克风（没授权过时没有名字，只列个数）
  async function micList() {
    try { return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); } catch { return []; }
  }
  const joinPcm = (parts) => {
    const n = parts.reduce((s, p) => s + p.length, 0), out = new Int16Array(n);
    let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };

  // 把识别的文字插到光标处：前后是英文 / 数字时补空格；替换选中的部分
  function insertAt(value, start, end, t) {
    const head = value.slice(0, start), tail = value.slice(end);
    const sp = (a, b) => (a && b && /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '');
    const mid = sp(head, t) + t + sp(t, tail);
    return { value: head + mid + tail, caret: head.length + mid.length };
  }
  V.insertAt = insertAt;

  // ---------------------------------------------------------------- 听写
  const MAX_MS = 120000;
  const PEEK_MS = 1000, PEEK_N = 100000; // 边说边出字：约每 1 秒一次；最近 6 秒多一点的录音
  // 边说边出字：拿正在说的这几秒去识别个大概，只给人看。上一次没回来就跳过；clear() 之后才回来的旧结果不显示
  function peeker(show) {
    const p = { busy: false, at: 0, off: false, gen: 0 };
    p.clear = () => { p.gen++; show(''); };
    p.reset = () => { p.off = false; p.clear(); };
    p.go = async (path, pcm) => {
      if (p.busy || p.off || Date.now() - p.at < PEEK_MS) return;
      p.busy = true; p.at = Date.now();
      const g = p.gen;
      try { const r = await call('peek' + path, undefined, pcm || new Uint8Array(0)); if (r && r.off) p.off = true; if (g === p.gen && r && r.text) show(r.text); }
      catch { p.off = true; } // 旧版服务没有这个接口、或识别出错：这次就不显示，不打扰
      p.busy = false;
    };
    return p;
  }
  function dictation(input, hints, paint) {
    const d = { state: 'idle', parts: [], mic: null, timer: 0, gen: 0, live: '' };
    let peek = null;
    const hintQ = (sep) => { const h = (hints && hints()) || []; return h.length ? sep + 'hints=' + encodeURIComponent(h.join(',')) : ''; };
    function onPcm(p) {
      d.parts.push(p);
      if (d.state !== 'rec' || !peek || peek.busy || pcmPeak(p) < SPOKEN) return;
      const tail = []; let n = 0; // 从后往前取够最近几秒
      for (let i = d.parts.length - 1; i >= 0 && n < PEEK_N; i--) { tail.unshift(d.parts[i]); n += d.parts[i].length; }
      const pcm = joinPcm(tail);
      if (pcm.length >= 8000) peek.go(hintQ('?'), new Uint8Array(pcm.buffer));
    }
    async function start() {
      if (d.state !== 'idle') return;
      // 先占住 starting：按住说话（PTT）可能在读状态时就松开了，松开走 finish → cancel（gen 变了），下面就不开麦克风
      const g = ++d.gen;
      d.state = 'starting'; paint();
      const mine = () => d.gen === g && d.state === 'starting';
      let st = V.st;
      try { st = await refresh(); } catch (e) { if (mine()) { d.state = 'idle'; paint(); } return say('语音服务没响应：' + e.message, 'err'); }
      if (!mine()) return;
      if (!st.ready.dictation) { d.state = 'idle'; paint(); return V.openSettings({ need: 'dictation' }); }
      call('warm', { what: 'dictation' }).catch(() => {});
      let mic;
      d.parts = [];
      try {
        mic = await V.openMic({ sink: (p) => { if (d.gen === g) onPcm(p); }, onLevel: (l) => paint(l) });
      } catch (e) { if (mine()) { d.state = 'idle'; paint(); } return say(micErr(e), 'err'); }
      if (!mine()) { mic.close(); return; } // 等授权时已经取消（或松开了）
      d.mic = mic; d.live = '';
      peek = peeker((t) => { if (d.gen === g && (d.state === 'rec' || d.state === 'busy')) { d.live = t; paint(); } });
      d.state = 'rec'; paint();
      d.timer = setTimeout(() => { if (d.state === 'rec' && d.gen === g) { say('一次最多听写 2 分钟，先识别这一段', 'warn'); finish(); } }, MAX_MS);
    }
    function cancel() {
      d.gen++;
      clearTimeout(d.timer);
      if (d.mic) d.mic.close();
      d.mic = null; d.parts = []; d.live = ''; d.state = 'idle'; paint();
    }
    async function finish() {
      if (d.state === 'starting') return cancel();
      if (d.state !== 'rec') return;
      clearTimeout(d.timer);
      d.mic.close(); d.mic = null;
      const pcm = joinPcm(d.parts); d.parts = [];
      d.state = 'busy'; paint();
      try {
        const r = await call('recognize' + hintQ('?'), undefined, new Uint8Array(pcm.buffer));
        const t = (r && r.text || '').trim();
        if (r && r.note) say(r.note, 'warn'); // 云端识别失败，这次改用了本机
        const el = input();
        if (!t) say(emptyWhy(pcm), 'warn');
        else if (el) {
          const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? s;
          const x = insertAt(el.value, s, e, t);
          el.value = x.value;
          el.focus(); el.setSelectionRange?.(x.caret, x.caret);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } catch (e) {
        if (e.code === 'need-download' || e.code === 'need-key') V.openSettings({ need: 'dictation' });
        else say('识别没成功：' + e.message, 'err');
      } finally { d.live = ''; d.state = 'idle'; paint(); }
    }
    d.toggle = () => (d.state === 'idle' ? start() : finish());
    Object.assign(d, { start, cancel, finish });
    return d;
  }

  // ---------------------------------------------------------------- 朗读
  // 回复正文 → 要念的话：跳过代码块、表格、工具步骤、链接和长路径；太长念开头几句，提示其余见屏幕
  function speechText(md, max = 220) {
    let t = String(md || '');
    t = t.replace(/```[\s\S]*?(```|$)/g, '\n').replace(/~~~[\s\S]*?(~~~|$)/g, '\n');
    t = t.split('\n').filter((l) => !/^\s*\|/.test(l) && !/^\s*(?:[-*_]\s*){3,}$/.test(l)).join('\n');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    t = t.replace(/`([^`\n]{1,24})`/g, '$1').replace(/`[^`\n]*`/g, '');
    t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '').replace(/^\s*>\s?/gm, '').replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(/(\*\*|__|\*|_|~~)(?=\S)([^\n]*?\S)\1/g, '$2');
    t = t.replace(/\s*\n+\s*/g, '\n').trim();
    // 一行一句：列表项没有句号时补上，念起来有停顿
    t = t.split('\n').filter(Boolean).map((l) => (/[。！？!?.；;：:]$/.test(l) ? l : l + '。')).join('');
    if (t.length <= max) return t;
    const sents = t.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [t];
    let out = '';
    for (const s of sents) { if (out && (out + s).length > max * 0.7) break; out += s; }
    if (out.length > max) out = out.slice(0, max) + '。';
    return out + '其余见屏幕。';
  }
  V.speechText = speechText;

  // 朗读流：每帧 [采样率 u32][字节数 u32][PCM16]，网络可能在任意位置切开
  function frameReader(onFrame) {
    let buf = new Uint8Array(0);
    return (chunk) => {
      const b = new Uint8Array(buf.length + chunk.length); b.set(buf); b.set(chunk, buf.length); buf = b;
      while (buf.length >= 8) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const rate = dv.getUint32(0, true), n = dv.getUint32(4, true);
        if (buf.length < 8 + n) break;
        const pcm = new Int16Array(buf.slice(8, 8 + n).buffer);
        buf = buf.slice(8 + n);
        onFrame(pcm, rate);
      }
    };
  }
  V.frameReader = frameReader;

  // 播放一段回复。返回 { done: Promise, stop() }。本机声音没下好或出错时退回系统声音。
  // 选了云端（通义千问）一律走本机服务：服务那头先试云端、不行改用本机声音，原因放在 x-voice-note 头里，这里提示一次
  function speak(textToSay, st) {
    const s = st.settings || {};
    const local = s.tts === 'qwen' || (s.tts !== 'system' && st.ready.melo);
    return local ? speakLocal(textToSay, s) : speakSystem(textToSay, s);
  }
  // 选的是本机声音、但模型还没下载（或删了）：实际念的是系统声音，要让人知道
  V.voiceMissing = (st) => Boolean(st && st.settings && (st.settings.tts || 'melo') === 'melo' && st.ready && !st.ready.melo && !(st.packs && st.packs.melo && st.packs.melo.state === 'unsupported'));
  let ttsNoteSaid = '';
  function ttsNote(n) {
    if (n && n !== ttsNoteSaid) say(n, 'warn'); // 同一条原因只说一次，云端好了再坏才再说
    ttsNoteSaid = n || '';
  }
  function speakLocal(t, s) {
    const ctl = new AbortController(), AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    let at = 0, stopped = false;
    const srcs = new Set();
    const done = (async () => {
      const r = await fetch('/api/voice/speak', { method: 'POST', headers: { 'x-voice': '1', 'content-type': 'application/json' }, body: JSON.stringify({ text: t, speed: s.speed }), signal: ctl.signal }); // guard:ok 同上，朗读要边收边播
      if (!r.ok) { const j = await r.json().catch(() => null); throw new Error((j && j.error) || '朗读没成功（' + r.status + '）'); }
      if ((r.headers.get('content-type') || '').includes('json')) return;
      if (s.tts === 'qwen') { const n = r.headers.get('x-voice-note'); ttsNote(n ? decodeURIComponent(n) : ''); }
      const feed = frameReader((pcm, rate) => {
        if (stopped || !pcm.length) return;
        const ab = ctx.createBuffer(1, pcm.length, rate), ch = ab.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
        const src = ctx.createBufferSource(); src.buffer = ab; src.connect(ctx.destination);
        at = Math.max(at, ctx.currentTime + 0.05); src.start(at); at += ab.duration;
        srcs.add(src); src.onended = () => srcs.delete(src);
      });
      const rd = r.body.getReader();
      for (;;) { const { value, done: end } = await rd.read(); if (end) break; feed(value); }
      // 等最后一段放完
      while (!stopped && ctx.currentTime < at) await new Promise((res) => setTimeout(res, 120));
    })().catch((e) => { if (!stopped) throw e; }).finally(() => { ctx.close().catch(() => {}); });
    return { done, stop() { stopped = true; ctl.abort(); for (const x of srcs) { try { x.stop(); } catch { /* 已停 */ } } } };
  }
  function speakSystem(t, s) {
    const ss = window.speechSynthesis;
    if (!ss) return { done: Promise.resolve(), stop() {} };
    const vs = ss.getVoices();
    const voice = vs.find((v) => v.name === s.systemVoice) || vs.find((v) => /^zh/i.test(v.lang) && v.localService) || vs.find((v) => /^zh/i.test(v.lang)) || null;
    // 一口气念太长的会中途没声音：切成小段排着念
    const parts = String(t).match(/[\s\S]{1,80}(?:[。！？!?；;，,]|$)|[\s\S]{1,80}/g) || [''];
    let cur = 0, us = [], finish;
    const done = new Promise((res) => {
      finish = res;
      us = parts.map((x, i) => {
        const u = new SpeechSynthesisUtterance(x);
        u.voice = voice; u.lang = 'zh-CN'; u.rate = s.speed || 1;
        u.onstart = () => { cur = i; };
        u.onend = u.onerror = () => { if (i === parts.length - 1) res(); };
        return u;
      });
    });
    ss.cancel(); for (const u of us) ss.speak(u);
    // near：正在念的这一小段和前后各一段，认回声时只跟它们比
    return { done, near: () => parts.slice(Math.max(0, cur - 1), cur + 2).join(''), stop() { for (const u of us) u.onend = u.onerror = null; ss.cancel(); finish(); } }; // 停了也要让 done 结束，等它的（批准卡念完才听「批准」）才接得下去
  }
  V.speak = speak;
  V.speakSystem = speakSystem;
  V.dictation = dictation;

  // ---------------------------------------------------------------- 语音模式（Code 页）
  // ---- 连续语音的轻量防抖：杂音最容易冒出「嗯」「啊」或很轻、很短的一小段，这些不发；正常说话断完句照常立刻发
  const FILLER = /^(?:[嗯啊呃哦噢喔唔哎诶欸额呀哈嘿哼咦嗐]|um+|uh+|ah+|oh+|hm+|mm+)+$/i;
  const SPOKEN = 0.02; // 这一小块有这么响才值得边说边出字：说完停顿时不再起新的识别，最后那次不用排队等
  const QUIET = 0.012; // 这段里最响的 0.1 秒也低于它（约 -38 dBFS，麦克风开着自动增益，正常说话远高于此）：算太轻
  const MIN_GAP = 1500; // 两次自动发送最少隔这么久，期间断出来的句子合成一条
  const STALL = 600; // 等着合并时麦克风这么久没新数据（卡了 / 拔了）就不等了
  const PEND_MAX = 15000; // 一直在说也最多攒这么久
  // 断句器停 0.55 秒就先断出来识别；识别的同时再看一小会儿有没有接着说，接上了就合成一条
  const HOLD = 200, HOLD_OPEN = 900, HOLD_MAX = 600; // 平常 / 听着没说完 / 有声音但还没判成说话时最多多等
  const LOUD = 0.03; // 等的这会儿录音里有这么响：可能又开口了，再等等
  const DROP_HINT = 3; // 连着丢这么多段，状态条提示可能有杂音
  // 一段 PCM16 里最响的 0.1 秒的均方根（0..1）
  function pcmPeak(pcm) {
    let best = 0;
    for (let i = 0; i < pcm.length; i += 1600) {
      const end = Math.min(pcm.length, i + 1600);
      let s = 0; for (let j = i; j < end; j++) s += pcm[j] * pcm[j];
      best = Math.max(best, Math.sqrt(s / (end - i)) / 32768);
    }
    return best;
  }
  V.pcmPeak = pcmPeak;
  // 这段该不该丢：返回原因（空 = 照发）。peak：这段的峰值；voicedMs：断句接口说「有人声」的时长（整段都落在一块里时是 0）
  function dropWhy(text, { peak, voicedMs } = {}) {
    const c = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '');
    if (!c) return '没听出字';
    if (FILLER.test(c)) return '只有语气词';
    if (typeof peak === 'number' && peak < QUIET) return '声音太轻';
    if ([...c].length <= 1 && voicedMs === 0) return '太短';
    return '';
  }
  V.dropWhy = dropWhy;
  const joinSaid = (a, b) => (!a ? b : a + (/[。！？!?，,；;.…、]$/.test(a) ? '' : /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '，') + b);
  V.joinSaid = joinSaid;
  // 听着没说完：停在连词、语气填充或「把 / 和」这类后面必有下文的字上
  const unfinished = (t) => /(?:然后|而且|但是|不过|因为|所以|如果|就是说?|那个|还有|以及|或者|比如说?|的话|把|和|跟|嗯|呃|额)$/.test(String(t || '').replace(/[\s\p{P}]+$/u, ''));
  V.unfinished = unfinished;

  // ---- 执行者提问：念问题和选项（简短），回答可以说也可以点
  const plainText = (s) => String(s || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_~#>|]/g, '').replace(/\s+/g, ' ').trim();
  const clip = (s, n) => { const a = [...plainText(s)]; return a.length > n ? a.slice(0, n).join('') + '…' : a.join(''); };
  function questionText(qq, max = 150) {
    const qs = (qq && Array.isArray(qq.questions) ? qq.questions : []).filter(Boolean);
    if (!qs.length) return '它在问你问题，请看屏幕。';
    const x = qs[0];
    let t = (qs.length > 1 ? `它有 ${qs.length} 个问题，第一个：` : '它问：') + clip(x.question || x.header, 60).replace(/[。？?！!.：:，,]+$/, '') + '？';
    const os = (x.options || []).map((o) => clip(o && o.label, 16)).filter(Boolean);
    if (os.length) t += '选项：' + os.slice(0, 4).join('、') + (os.length > 4 ? `，共 ${os.length} 个` : '') + '。';
    t += qs.length > 1 ? '请在屏幕上回答。' : '说出选项，或在屏幕上点。';
    return [...t].length > max ? [...t].slice(0, max).join('') + '……其余见屏幕。' : t;
  }
  V.questionText = questionText;
  // 说的话对上哪个选项：序号（第一个 / 第2个 / 选三 / 2号）或直接说选项名；单选说出两个、都没对上返回 null
  const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const normAns = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  function matchAnswer(x, text) {
    const opts = ((x && x.options) || []).map((o) => o && o.label).filter(Boolean);
    let t = normAns(text);
    if (!t || !opts.length) return null;
    const picked = new Set();
    for (const mm of t.matchAll(/(?:第|选项?|option)([一二两三四五六七八九十]|\d{1,2})|([一二两三四五六七八九十]|\d{1,2})号/g)) {
      const k = mm[1] || mm[2], n = CN_NUM[k] || Number(k);
      if (n >= 1 && n <= opts.length) picked.add(opts[n - 1]);
    }
    const byLen = opts.map((l) => [normAns(l), l]).filter(([n]) => n).sort((a, b) => b[0].length - a[0].length);
    for (const [n, l] of byLen) if (t.includes(n)) { picked.add(l); t = t.split(n).join('\u0000'); } // 长的先认，免得「是」吃掉「是的，全部」
    if (!picked.size) { const t0 = normAns(text); const hit = t0.length >= 2 ? byLen.filter(([n]) => n.includes(t0)) : []; if (hit.length === 1) picked.add(hit[0][1]); }
    const labels = opts.filter((l) => picked.has(l));
    if (!labels.length || (!x.multiSelect && labels.length > 1)) return null;
    return labels;
  }
  V.matchAnswer = matchAnswer;
  const qidOf = (q) => String(q.qid || q.id || (q.questions || []).map((x) => x && x.question).join('|') || '1');
  // 默认的作答：找到页面上这张问题卡，勾上选项后提交（走 Code 页自己的提交流程和过期校验）；没对上就填进「其他」不提交
  function answerByForm(qq, pick) {
    const f = [...document.querySelectorAll('form.cm-ask')].find((x) => x.dataset.request === qq.qid);
    if (!f) return false;
    if (pick.labels) {
      f.querySelectorAll('input[name="q0"]').forEach((el) => { el.checked = pick.labels.includes(el.value); });
      if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return true;
    }
    const o = f.querySelector('input[name="q0"][value="__other"]'), tx = f.querySelector('input[name="o0"]');
    if (!o || !tx) return false;
    f.querySelectorAll('input[name="q0"]').forEach((el) => { el.checked = el === o; });
    tx.value = pick.other;
    return true;
  }
  V.answerByForm = answerByForm;

  // host：{ send(text) → Promise<bool>, sess() → 当前会话, hints(), answer(问题卡, { labels } | { other }) → bool }
  const CHUNK = 4000; // 0.25 秒
  const SEND_MAX = 48000; // 一次最多送 3 秒
  const FAST = 1600; // 0.1 秒：有人在说、正在念（等人打断）、攒着话等发时送得勤一点
  const BARGE = 4800; // 朗读时连续这么多录音（0.3 秒）都有人声才算打断
  const HEAR = new Set(['listening', 'speaking', 'asking', 'answer']); // 这些状态收录音
  const WAITING = ['thinking', 'blocked', 'asking', 'answer']; // 这些状态看会话刷新
  const WORK = new Set(['thinking', 'blocked']); // 执行者在干活：也听，但只认下面这几句明确的说法，别的一概不理、不发
  const ADD_WAIT = 8000; // 只说了「补充一句」就停下来想：这么久以内的下一句算补充的内容
  // 干活久了报进展：这一轮跑了 20 秒以上才报，每次一句，两次至少隔 15 秒，攒了几条只念最新的；一直没新话说，3 分钟报一次还在做
  const REPORT_AFTER = 20000, REPORT_GAP = 15000, STILL_GAP = 180000;
  // ---- 喇叭的声音会被麦克风收回来（系统声音不经过浏览器，回声消除管不到）：听到的先和正在念的比一比，一样的当回声
  const TAIL = 400; // 念完后这么快就开始的声音，也算在念的时候开始的
  const HUSH = /^(?:别|不用|不要)(?:再)?(?:念|说|读|讲)了?$|^等一?下$|^等等$/; // 只是叫它别念了
  const HUSH_IN = /停一下|停下来|[听等]一下|(?:别|不用|不要)再?(?:念|说|读|讲)了/; // 夹在喇叭声里的叫停；「停一下」常听成「听一下」
  // 拿来比的字：汉字（数字除外，「3 条」会听成「三条」）；念的几乎没有汉字时才比英文词
  function echoToks(s, latin) {
    const out = [];
    for (const x of String(s || '').matchAll(/\p{Script=Han}|[a-z]+/giu)) {
      const han = /\p{Script=Han}/u.test(x[0]);
      if (han ? !/[零〇一二三四五六七八九十百千万亿两]/.test(x[0]) : latin) out.push({ t: x[0].toLowerCase(), i: x.index, e: x.index + x[0].length });
    }
    return out;
  }
  // a 开头有多少个字是在 b 里某处连着念的（允许听错约三分之一）。只碰巧有一两个字一样不算
  function echoRun(a, b, min = 3) {
    let prev = new Array(b.length + 1).fill(0), best = 0, at = 0;
    for (let i = 1; i <= a.length; i++) {
      const row = [i]; let low = i;
      for (let j = 1; j <= b.length; j++) { row[j] = Math.min(prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), prev[j] + 1, row[j - 1] + 1); low = Math.min(low, row[j]); }
      if (i - 3 * low >= best) { best = i - 3 * low; at = i; }
      prev = row;
    }
    return at === a.length || best >= min ? at : 0;
  }
  // 念着的时候听到 heard：去掉和 spoken 一样的头尾，剩下的才是人说的；分不出来的返回空。
  // sure：已经确认是人在说（刚把朗读打断），这时宁可多留，别把人说的话切短
  function notEcho(heard, spoken, sure = false) {
    const n = normAns(heard), s = normAns(spoken);
    if (!n) return '';
    if ((HUSH.test(n) || (workCommand(heard) || {}).kind === 'stop') && !s.includes(n)) return String(heard).trim();
    const latin = echoToks(spoken).length < 2;
    const a = echoToks(heard, latin), b = echoToks(spoken, latin).map((x) => x.t);
    const min = sure ? 4 : 3, head = echoRun(a.map((x) => x.t), b, min);
    let rest = a.slice(head);
    const tail = echoRun(rest.map((x) => x.t).reverse(), b.slice().reverse(), min);
    rest = rest.slice(0, rest.length - tail);
    // 「嘿嘿嘿嘿」只算一个字：回声里常有这种叠字
    const fresh = new Set(rest.map((x) => x.t).filter((x) => !b.includes(x))).size, w = (HUSH_IN.exec(n) || [''])[0];
    // 夹着叫停的话、又没别的内容：只当叫停。念的话里本来就有「看一下」这类的不算；听成「听一下」的只停朗读，不去停正在干的活
    if (w && fresh < 5 && !s.includes(w.endsWith('一下') ? '一下' : w)) return /^停/.test(w) ? w : '别念了';
    // 剩得太少的多半是听错的字，不当成人说的
    if (sure ? !rest.length : fresh < 2 || rest.length < (head || tail ? 4 : 2)) return '';
    return String(heard).slice(head ? rest[0].i : 0, tail ? rest[rest.length - 1].e : undefined).trim();
  }
  V.notEcho = notEcho;
  const ECHO_MS = 1500; // 念完这么久以内听到的、和刚念的一样的话，当成喇叭的回声
  // 口头批准：说了「批准」先等 2 秒，这时能撤回；到点时还在说话就再等，等太久当撤回（宁可不批）
  // 看的是录音听到了哪一刻，不是现在几点：识别卡住时喊的「停一下」还排在录音里，要先听完；LAG：刚开口到判出有人说话的时间
  const UNDO_MS = 2000, UNDO_MAX = 7000, UNDO_LAG = 300, AFTER_READ = 300;
  // 只认明确的说法。「好」「可以」「行」太容易随口说出来，不算
  function approvalWord(text) {
    const c = String(text || '').replace(/[\s\p{P}\p{S}]/gu, '').replace(/^(?:嗯|呃|额|啊|那个|好的?)+/, '');
    if (/^我?(?:不批准|不同意|不允许|拒绝|别批准|不要批准)(?:这个|这一步|吧|了)?$/.test(c)) return 'reject';
    return /^我?(?:批准|同意批准|确认批准|可以批准|同意|允许)(?:这个|这一步|这一次|吧|了|执行)?$/.test(c) ? 'allow' : '';
  }
  V.approvalWord = approvalWord;
  function approvalText(a) {
    const what = a.kind === 'execute' && a.command ? '运行 ' + clip(a.command, 60) : a.kind === 'edit' && a.file ? '修改 ' + clip(a.file, 60) : clip(a.title || a.tool || '一步操作', 40);
    return a.voiceOk === true ? `要你批准：${what}。同意就说批准，不要就说拒绝。` : `${clip(a.title || a.tool || '这一步', 40)}，要在屏幕上手动确认。不要的话可以说拒绝。`;
  }
  V.approvalText = approvalText;
  const READ_MAX = 1500, REPORT_MAX = 300; // 回复 / 进展最多念这么多字，再长的说「其余见屏幕」
  const progressText = (md) => speechText(md, REPORT_MAX);
  V.progressText = progressText;
  const ADD_GONE = 10000; // 补充的那句迟迟没开始做，最多等这么久就照常念回复
  // 干活时说的话：整句就是「停一下」才停；「补充……」开头才收。返回 { kind: 'stop' } / { kind: 'add', text } / null
  function workCommand(text) {
    const t = String(text || '').trim().replace(/^(?:(?:嗯|呃|额|啊|哎|诶|欸|那个|好了?|等等|等一下)[\s，,。.、！!]*)+/, '');
    const c = t.replace(/[\s\p{P}\p{S}]/gu, '').replace(/^(.{2,5}?)\1+$/u, '$1'); // 着急时会连着喊「停一下停一下」
    if (/^(?:先|快|赶紧|马上|立刻)?(?:停一下|停一停|停下来?|停止|暂停(?:一下)?|停停停?|别做了|不要做了|不用做了)(?:吧|啊|呀|了)?$/.test(c)) return { kind: 'stop' };
    // 一轮里可以补充很多次，说法也不用一字不差：「再补充……」「还要补充一点……」「补充第二点……」；「捕充」是常见的听错
    const a = /^(?:(?:我|那|然后|另外|此外|还|再|继续|要|想|需要)[\s，,]*){0,4}(?:[补捕]充(?!协议|材料|剂)(?:(?:一|两|几)?(?:句话?|下|点|条)|第[一二三四五六七八九十\d]+[点条句个])?|再?加一[句条])[\s，,。.、：:；;！!]*([\s\S]*)$/.exec(t);
    return a ? { kind: 'add', text: a[1].trim() } : null;
  }
  V.workCommand = workCommand;
  function voiceMode(host, paint) {
    const m = { on: false, state: 'off', note: '', mic: null, q: [], sending: false, sid: '', base: 0, sawRun: false, sess: '', play: null, hits: 0,
      said: '', qid: '', pend: '', pendAt: 0, holdTo: 0, holdEnd: 0, lastSend: 0, lastResp: 0, talking: false, peak: 0, voicedMs: 0, drops: 0, dropLog: [],
      canWork: false, local: false, tip: '', addTo: 0, added: [], addN: 0, idleAt: 0, stopping: false, lastStop: 0, live: '',
      runAt: 0, seenN: 0, saidAt: 0, saidOne: '', saidN: 0, echo: '', echoTo: 0,
      aid: '', apReady: 0, voiceAt: 0, heardTo: 0, confirm: null, spoke: '', playEnd: 0, novel: 0, broke: false, hush: false, last: null, log: [] };
    V.trace = m.log; // 朗读为什么停、什么被当成回声：只放在内存里，查问题用
    const note = (k, x) => { m.log.push([Date.now(), k, String(x || '').slice(0, 80)]); if (m.log.length > 200) m.log.shift(); };
    const spoken = () => (m.last && m.last.near ? m.last.near() : m.spoke);
    const peek = peeker((t) => { if (t && m.state !== 'listening' && m.state !== 'answer') return; m.live = t; paint(); });
    const set = (state, note = '', tip = '') => { m.state = state; m.note = note; m.tip = tip; m.live = ''; paint(); };
    const working = () => WORK.has(m.state);
    const hears = () => HEAR.has(m.state) || (working() && m.canWork);
    const stopPlay = () => { if (m.play) { const p = m.play; m.play = null; m.playEnd = Date.now(); p.stop(); } };
    const overPlay = () => Boolean(m.spoke) && (Boolean(m.play) || m.voiceAt < m.playEnd + TAIL); // 这句是念的时候开始的
    // 念的时候有人声：听听是什么。是它自己的声音就接着念；连着两次都有别的话（或一听就是叫停）才算开口打断
    async function barged() {
      const p = m.play;
      let r = null;
      try { r = await call('peek?sid=' + m.sid, undefined, new Uint8Array(0)); } catch { /* 听不了就等这句说完再判断 */ }
      if (!m.on || !p || m.play !== p) return false;
      const t = notEcho(r && r.text, spoken());
      m.novel = t ? m.novel + 1 : 0;
      note(t ? '念时听到别的' : '念时听到回声', r && r.text);
      m.hush = Boolean(t) && isHush(t);
      return m.novel >= 2 || m.hush;
    }
    const isHush = (t) => HUSH.test(normAns(t)) || (workCommand(t) || {}).kind === 'stop';
    async function enter() {
      if (m.on) return;
      let st;
      try { st = await refresh(); } catch (e) { return say('语音服务没响应：' + e.message, 'err'); }
      if (!st.ready.listen) return V.openSettings({ need: 'listen' });
      call('warm', { what: 'dictation' }).catch(() => {});
      if (st.ready.melo && st.settings.tts !== 'system') call('warm', { what: 'melo' }).catch(() => {});
      peek.reset(); // 上次出过错就停了的临时文字，重新开语音模式时再试
      m.sid = 'vm' + Math.random().toString(36).slice(2, 12);
      m.canWork = Boolean(st.ready.local && host.stop); // 干活时只用本机识别：没下载本机识别就不听
      Object.assign(m, { local: false, addTo: 0, added: [], stopping: false, lastStop: 0, q: [], pend: '', qid: '', said: '', spoke: '', playEnd: 0, novel: 0, drops: 0, peak: 0, voicedMs: 0, talking: false, lastSend: 0, lastResp: Date.now() });
      m.on = true; set('listening', V.voiceMissing(st) ? '朗读先用系统声音' : '');
      const now = host.sess(); if (now) joinRun(now);
      try { m.mic = await V.openMic({ sink: (p) => { if (hears()) m.q.push(p); }, onLevel: (l) => paint(l) }); }
      catch (e) { m.on = false; set('off'); return say(micErr(e), 'err'); }
      if (!m.on) { m.mic.close(); m.mic = null; return; }
      pump();
    }
    function exit() {
      if (!m.on) return;
      m.on = false;
      stopPlay();
      m.confirm = null; m.aid = '';
      if (m.mic) { m.mic.close(); m.mic = null; }
      call('listen?sid=' + m.sid + '&end=1', undefined, new Uint8Array(0)).catch(() => {});
      m.q = []; m.pend = ''; m.qid = ''; set('off');
    }
    // 攒着的话能不能发了：没在接着说（或麦克风卡住）、离上次自动发送够 1.5 秒；一直在说也有上限
    const queued = () => m.q.reduce((s, p) => s + p.length, 0);
    const paced = () => m.state === 'listening' || working();
    const ready = () => Boolean(m.pend) && (!paced() || Date.now() >= m.holdTo) && (!paced() || Date.now() - m.lastSend >= MIN_GAP)
      && (!m.talking || Date.now() - m.lastResp > STALL || Date.now() - m.pendAt > PEND_MAX);
    async function flush() {
      const t = m.pend; m.pend = '';
      if (m.state === 'answer') return answerText(t);
      if (working()) return workText(t);
      if (m.state !== 'listening') return; // 攒的时候状态变了（退出、换会话…）：不发
      const c = workCommand(t), s = host.sess();
      if (HUSH.test(normAns(t)) && Date.now() - m.playEnd < 5000) return set('listening', '不念了，接着说');
      if (c && c.kind === 'stop') return s && s.running && host.stop ? stopWork() : set('listening', '停了，接着说'); // 打断朗读说的「停一下」：别当成新任务发出去
      if (m.local) return set('listening', '刚才那句没发：是它干活时开始说的，要发就再说一次'); // 可能是旁边人在说话
      m.lastSend = Date.now();
      await sendText(c && c.text ? c.text : t);
    }
    // 正在念 / 刚念完的话里就有这几个字：多半是喇叭的声音又被麦克风收进来，不能当成命令
    const echoed = (t) => Boolean(m.echo) && (m.play || Date.now() < m.echoTo) && normAns(m.echo).includes(normAns(t));
    // 干活时听到的话
    async function workText(t) {
      if (echoed(t)) return;
      const c = workCommand(t);
      if (c && c.kind === 'stop') return stopWork();
      const text = c ? c.text : Date.now() < m.addTo ? t : '';
      if (c && !text) { m.addTo = Date.now() + ADD_WAIT; return set(m.state, m.note, '说吧，补充什么？'); }
      if (!text) return set(m.state, m.note, '没照做：干活时只认「停一下」和「补充……」');
      m.addTo = 0; m.lastSend = Date.now();
      let ok = false;
      try { ok = await (host.add || host.send)(text); } catch { ok = false; }
      if (!m.on) return;
      if (ok !== false) { m.added.push(text); m.addN++; }
      if (working()) set(m.state, m.note, ok === false ? '没加上，请再说一次或打字发' : `已补充${m.addN > 1 ? '第 ' + m.addN + ' 条' : ''}「${clip(text, 16)}」，它忙完手上这一步就看，赶不上就下一轮做。还能接着补充`);
    }
    // 干活时一听到就办的：撤回批准、停、批准 / 拒绝。返回 true = 办了
    async function instant(t) {
      const c = workCommand(t), stop = Boolean(c && c.kind === 'stop'), w = m.state === 'blocked' && m.aid && host.approve ? approvalWord(t) : '';
      if (m.confirm && (stop || w === 'reject' || /^(?:取消|撤回|不要|算了|等等|等一下)$/.test(normAns(t)))) { undo(); return true; }
      if (stop) { await stopWork(); return true; }
      if (!w) return false;
      const a = (host.sess() || {}).pendingApproval, aid = m.aid;
      if (!a || a.aid !== aid) return true;
      if (m.play || !m.apReady || m.voiceAt < m.apReady) { set('blocked', m.note, '等我念完再说'); return true; } // 念的时候听到的「批准」可能是喇叭里的
      if (w === 'allow' && a.voiceOk !== true) { set('blocked', m.note, '这一步不能口头批准，请在屏幕上点'); return true; }
      if (w === 'allow') {
        m.confirm = { aid, at: Date.now() + UNDO_MS, end: Date.now() + UNDO_MAX };
        say('听到「批准」：2 秒后批准这一步，说「停一下」可以撤回');
        set('blocked', m.note, '2 秒后批准，说「停一下」撤回');
      } else await decideNow(aid, 'reject');
      return true;
    }
    function undo() { m.confirm = null; set('blocked', m.note, '撤回了，没有批准'); }
    async function decideNow(aid, decision) {
      m.confirm = null;
      let ok = false;
      try { ok = await host.approve(aid, decision); } catch { ok = false; }
      if (!m.on || m.state !== 'blocked' || m.aid !== aid) return;
      set('blocked', m.note, ok === true ? (decision === 'allow' ? '已批准这一次' : '已拒绝') : '没成功，请在屏幕上点');
    }
    // 到点了才真正批准。卡片换了、状态变了、还在说话，都不批
    async function confirmDue() {
      const c = m.confirm, a = (host.sess() || {}).pendingApproval;
      if (m.state !== 'blocked' || !a || a.aid !== c.aid || m.aid !== c.aid || a.voiceOk !== true) { m.confirm = null; return; }
      if (m.heardTo >= c.end || (Date.now() >= c.end && queued() < FAST)) return undo();
      if (m.heardTo >= c.at + UNDO_LAG && !m.talking) await decideNow(c.aid, 'allow');
    }
    // 新的批准卡：念清楚是什么，念完才开始听「批准」「拒绝」
    async function askApprove(a) {
      Object.assign(m, { aid: a.aid, apReady: 0, confirm: null, pend: '', echo: '', hits: 0 });
      stopPlay();
      set('blocked', a.voiceOk === true ? '可以说「批准」或「拒绝」' : '需要你在屏幕上确认');
      await play(approvalText(a)).catch(() => {});
      if (m.on && m.aid === a.aid) m.apReady = Date.now() + AFTER_READ;
    }
    async function stopWork() {
      if (m.stopping || Date.now() - m.lastStop < MIN_GAP) return; // 防抖：连着喊几声只停一次
      m.lastStop = Date.now(); m.stopping = true; m.pend = ''; m.addTo = 0;
      if (!working()) { m.sawRun = true; set('thinking', m.said); }
      set(m.state, m.note, '正在停下…');
      let ok = false;
      try { ok = await host.stop(); } catch { ok = false; }
      if (!m.on || ok !== false) return;
      m.stopping = false;
      if (working()) set(m.state, m.note, '没停成，请在屏幕上点停止');
    }
    function dropped(t, why) {
      m.drops++;
      m.dropLog.push({ text: t, why }); if (m.dropLog.length > 20) m.dropLog.shift();
      const note = m.drops >= DROP_HINT ? `连着 ${m.drops} 段没发（${why}）：周围可能有杂音，靠近麦克风说` : `没发「${clip(t, 8)}」：${why}`;
      if (m.state === 'listening' || m.state === 'answer') set(m.state, note); // 只在状态条轻提示，不弹窗
    }
    // 把攒下的录音一块块送去断句；断出整句就识别，过一遍防抖再发出去
    async function pump() {
      while (m.on) {
        if (host.active && !host.active()) { exit(); break; } // 离开 Code 页或输入框被重建：关麦克风
        if (m.confirm) await confirmDue();
        const n = queued();
        if (!hears() || n < (m.pend || m.talking || m.confirm || m.state === 'speaking' || m.state === 'asking' ? FAST : CHUNK)) {
          if (ready()) await flush(); else await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        let take = 0; // 识别卡了一阵（刚加载模型）会攒下很多：分几次送，一次太长会被拒收
        for (let k = 0; take < m.q.length && k + m.q[take].length <= SEND_MAX; take++) k += m.q[take].length;
        const pcm = joinPcm(m.q.splice(0, Math.max(1, take))), t0 = Date.now(), upTo = t0 - queued() / 16; // upTo：这一块录到了什么时候
        const pk = pcmPeak(pcm);
        m.peak = Math.max(m.peak, pk);
        if (working()) m.local = true; // 从干活时开始的声音，直到安静下来为止都只在本机识别
        let r;
        try {
          const h = (host.hints && host.hints()) || [];
          r = await call('listen?sid=' + m.sid + (m.local ? '&local=1' : '') + (h.length ? '&hints=' + encodeURIComponent(h.join(',')) : ''), undefined, new Uint8Array(pcm.buffer));
        } catch (e) {
          if (!m.on) return;
          say('语音模式出错：' + e.message, 'err'); return exit();
        }
        if (!m.on) return;
        if (r.note && r.note !== m.cloudNote) say(r.note, 'warn'); // 云端识别失败、这段改用本机：同一条提示只说一次（m.note 是状态条文字，别占）
        m.cloudNote = r.note || '';
        m.lastResp = Date.now(); m.heardTo = upTo;
        if (!m.talking) m.voiceAt = t0 - pcm.length / 16; // 这句最早从什么时候开始说的
        m.talking = Boolean(r.speech);
        if (r.speech) m.voicedMs += pcm.length / 16;
        else if (!working() && !m.pend && !(r.texts || []).length) m.local = false;
        let t = (r.texts || []).join('').trim();
        const early = m.state === 'blocked' && Boolean(approvalWord(t)); // 念批准卡时说的「批准」：不算数，但要提示念完再说（instant 里拦）
        if (t && overPlay() && !early) { // 念的时候开始的一句：去掉喇叭里的，剩下的才是人说的
          const all = t;
          t = notEcho(t, spoken(), m.broke);
          note(t ? '断句：人说的' : '断句：回声', all);
          if (t && !working() && (isHush(t) || (m.hush && [...normAns(t)].length < 8))) { // 只是叫停：剩下的零碎字别当消息发出去
            m.hush = false; stopPlay(); m.hits = 0; m.novel = 0; m.peak = 0; m.voicedMs = 0;
            set(m.state === 'asking' || m.state === 'answer' ? 'answer' : 'listening', '停了，接着说');
            continue;
          }
          if (!t && !m.play) { m.peak = r.speech ? pk : 0; m.voicedMs = 0; }
        }
        if (m.play) { // 正在念（回复、问题、进展、批准卡）
          const reading = m.state === 'speaking' || m.state === 'asking';
          m.hits = r.speech ? m.hits + pcm.length : 0;
          if (!r.speech) m.novel = 0;
          let cut = Boolean(t) && !early;
          if (!cut && m.hits >= BARGE) { m.hits = 0; cut = await barged(); if (!m.on) return; }
          if (cut) { note('打断朗读', t); m.hits = 0; m.novel = 0; stopPlay(); m.broke = !t; if (reading) set(m.state === 'asking' ? 'answer' : 'listening'); }
          // 有人声就留着音量：打断的话说得短，靠它才不会被当成「声音太轻」丢掉
          if (!t && !r.speech) { m.peak = 0; m.voicedMs = 0; }
          if (!t && (reading || !cut)) continue;
        }
        if (!r.speech) m.broke = m.hush = false; // 打断的那句说完了
        // 干活时不出字：那可能是旁边人在说话；念的时候开始的也不出：多半是喇叭
        if (r.speech && !t && pk >= SPOKEN && !working() && !m.local && !overPlay()) peek.go('?sid=' + m.sid + (host.hints && host.hints().length ? '&hints=' + encodeURIComponent(host.hints().join(',')) : ''));
        if (t) {
          peek.clear();
          const why = dropWhy(t, { peak: m.peak, voicedMs: m.voicedMs });
          // 这一块里已经开始下一段了：下一段从这块算起
          m.peak = r.speech ? pk : 0; m.voicedMs = r.speech ? pcm.length / 16 : 0;
          if (why) dropped(t, why);
          else if (working() && !echoed(t) && await instant(t)) m.pend = ''; // 停、批准这类马上办，不等有没有下文
          else { if (!m.pend) m.pendAt = Date.now(); m.pend = joinSaid(m.pend, t); m.drops = 0; m.holdTo = t0 + (unfinished(t) ? HOLD_OPEN : HOLD); m.holdEnd = t0 + HOLD_MAX; }
        } else if (!r.speech) {
          m.peak = 0; m.voicedMs = 0;
          if (m.pend && pk >= LOUD) m.holdTo = Math.max(m.holdTo, Math.min(t0 + HOLD, m.holdEnd));
        }
        if (ready() && queued() < FAST) await flush(); // 识别时又录到的先看完：可能已经接着说了
      }
    }
    async function sendText(t) {
      const s = host.sess();
      m.base = s && Array.isArray(s.msgs) ? s.msgs.reduce((x, y) => Math.max(x, Number(y && y.n) || 0), 0) : 0;
      m.sess = s ? s.id : ''; m.sawRun = false; m.said = t; m.added = []; m.addN = 0; m.idleAt = 0; m.stopping = false; m.addTo = 0;
      Object.assign(m, { runAt: 0, seenN: m.base, saidAt: 0, saidOne: '', saidN: 0 });
      set('thinking', t);
      let ok = false;
      try { ok = await host.send(t); } catch { ok = false; }
      if (!m.on) return;
      if (ok !== false) return;
      // 听懂了但没发成：说清原因。能说出原因的地方，这句话都还留在输入框里，不用再说一遍
      const why = host.why ? String(host.why() || '').trim() : '';
      set('listening', why ? '听到了，但没发出去：' + clip(why, 60) + '（这句话在输入框里）' : '没发出去，再说一次');
    }
    // 活不是从这里发出去的（先跑了才开语音模式、换到正在跑的会话、打字发的、待发里自己开跑的）：
    // 也算在干活，别把旁边的话当新消息发出去。正说到一半的不接：那句是它空着时开始说的，照发
    function joinRun(s) {
      if (!s.running || m.pend || m.talking) return;
      const msgs = Array.isArray(s.msgs) ? s.msgs : [], mine = msgs.filter((x) => x && x.role === 'user').pop();
      const top = msgs.reduce((x, y) => Math.max(x, Number(y && y.n) || 0), 0);
      Object.assign(m, { base: mine ? Number(mine.n) || 0 : top, sess: s.id, sawRun: true, said: String((mine && mine.text) || ''), added: [], addN: 0, idleAt: 0, stopping: false, addTo: 0 });
      Object.assign(m, { runAt: 0, seenN: top, saidAt: 0, saidOne: '', saidN: 0 });
      set('thinking', m.said);
    }
    // 等回答时说了一句：对上选项就勾上提交；没对上填进「其他」，等用户在屏幕上点
    async function answerText(t) {
      const s = host.sess(), q = s && s.pendingQuestion;
      if (!q || qidOf(q) !== m.qid) return;
      const qs = q.questions || [];
      if (qs.length !== 1) return set('blocked', '有几个问题：在屏幕上回答');
      const labels = matchAnswer(qs[0], t);
      let ok = false;
      try { ok = Boolean(host.answer && host.answer(q, labels ? { labels } : { other: t })); } catch { ok = false; }
      if (!m.on || m.state !== 'answer') return;
      if (labels && ok) set('thinking', '回答：' + labels.join('、'));
      else if (labels) set('answer', '没填上，请在屏幕上点');
      else set('answer', ok ? `没对上选项，「${clip(t, 12)}」已填进「其他」：在屏幕上点「回答」，或再说一次选项` : '没对上选项，再说一次或在屏幕上点');
    }
    // 会话每次刷新时调：等回复做完、遇到要确认的卡片暂停、遇到提问念出来
    function onSess(s) {
      if (m.on && s && m.state === 'listening') joinRun(s);
      if (!m.on || !s || !WAITING.includes(m.state)) return;
      if (m.sess && s.id !== m.sess) { stopPlay(); m.qid = ''; return set('listening', '换了会话，接着听'); } // 不替别的会话念
      if (!m.sess) m.sess = s.id;
      if (s.running) m.sawRun = true;
      if (s.pendingApproval && m.canWork && host.approve && s.pendingApproval.aid) {
        if (m.stopping || (m.state === 'blocked' && m.aid === s.pendingApproval.aid)) return;
        askApprove(s.pendingApproval);
        return;
      }
      m.aid = ''; m.confirm = null;
      if (s.pendingApproval) {
        if (m.state === 'blocked') return;
        stopPlay(); m.pend = '';
        set('blocked', '需要你在屏幕上确认');
        if (V.st) { const p = V.speak('需要你在屏幕上确认。', V.st); p.done.catch(() => {}); } // 只提示，不用语音批准
        return;
      }
      const q = s.pendingQuestion;
      if (q) {
        const id = qidOf(q);
        if (id === m.qid) return; // 已经在念 / 等回答 / 刚用语音答过（等刷新撤卡）
        m.qid = id; m.pend = '';
        stopPlay();
        askOut(q);
        return;
      }
      m.qid = '';
      if (m.state !== 'thinking') { stopPlay(); m.pend = ''; set('thinking', m.said); }
      const msgs = Array.isArray(s.msgs) ? s.msgs : [];
      const mine = msgs.filter((x) => x && x.role === 'user' && Number(x.n) > m.base);
      if (s.running) { m.idleAt = 0; report(s, msgs); }
      if (s.running || !(m.sawRun || mine.length)) return;
      if (m.stopping) { m.stopping = false; m.pend = ''; return set('listening', (s.queue || []).length ? '停下了，补充的话留在待发里' : '停下了，接着说'); }
      // 补充的那句排在这一轮后面：等它也做完再念回复（暂停了自动发送、或等太久就不等了）
      const took = msgs.filter((x) => x && Number(x.n) > m.base && (x.role === 'user' || x.into)); // into：这一轮中途就看到了
      m.added = m.added.filter((t) => !took.some((x) => String(x.text || '').includes(t)));
      if (m.added.length && !s.queueHold) {
        if (!m.idleAt) m.idleAt = Date.now();
        if (Date.now() - m.idleAt < ADD_GONE) return;
      }
      m.added = [];
      const replies = msgs.filter((x) => x && x.role === 'assistant' && Number(x.n) > m.base && x.text);
      const last = replies[replies.length - 1];
      if (m.play) return; // 进展还没念完：念完再念结果（report 里接着办）
      if (!last) return set('listening', m.sawRun ? '这一轮没有回复正文' : '');
      readOut(last.text, Number(last.n) === m.saidN ? m.saidOne : '');
    }
    // 干活久了念一句进展。状态还是「正在想」：念的时候照样能说「停一下」
    async function report(s, msgs) {
      const now = Date.now();
      if (!m.runAt) m.runAt = now;
      if (m.state !== 'thinking' || m.stopping || m.play || m.talking || m.pend || now < m.addTo) return;
      if (!V.st || (V.st.settings || {}).progress === false) return;
      if (now - m.runAt < REPORT_AFTER || (m.saidAt && now - m.saidAt < REPORT_GAP)) return;
      const fresh = msgs.filter((x) => x && x.role === 'assistant' && Number(x.n) > m.seenN && x.text);
      const last = fresh[fresh.length - 1];
      let t = '';
      if (last) {
        m.seenN = Number(last.n); t = progressText(last.text);
        if (t) { m.saidOne = t; m.saidN = m.seenN; }
        for (const x of fresh.slice(0, -1).reverse()) { const y = progressText(x.text); if (y.length + t.length > REPORT_MAX) break; t = y + t; } // 前面没来得及念的一起念，太多就只念新的
      }
      if (!t && now - (m.saidAt || m.runAt) >= STILL_GAP) t = `还在做，已经 ${Math.round((now - m.runAt) / 60000)} 分钟了。`;
      if (!t) return;
      m.saidAt = now; m.hits = 0; m.echo = t;
      await play(t).catch(() => {});
      m.saidAt = Date.now(); m.echoTo = m.saidAt + ECHO_MS;
      const c = host.sess();
      if (m.on && m.state === 'thinking' && c && c.id === m.sess && !c.running) onSess(c); // 念的时候活已经干完了
    }
    // 念一段；念完返回设置（真），被打断 / 退出返回 null。本机声音出错这一段改用系统声音
    async function play(t) {
      const st = V.st || await refresh().catch(() => null);
      if (!m.on || !st) return null;
      Object.assign(m, { spoke: t, hits: 0, novel: 0, broke: false, hush: false });
      let p = m.play = m.last = V.speak(t, st);
      note('开始念 ' + t.length + ' 字', t);
      try { await p.done; } catch (e) {
        if (m.on && m.play === p) {
          say(((st.settings || {}).tts === 'qwen' ? '' : '本机') + '朗读没成功，改用系统声音：' + e.message, 'warn');
          p = m.play = m.last = V.speakSystem(t, st.settings || {});
          await p.done;
        }
      }
      note(m.play === p ? '念完' : '没念完');
      if (!m.on || m.play !== p) return null; // 被打断或退出
      m.play = null; m.playEnd = Date.now();
      return st;
    }
    async function askOut(q) {
      const one = (q.questions || []).length === 1;
      set('asking', one ? '' : '有几个问题：在屏幕上回答');
      m.hits = 0;
      const st = await play(questionText(q));
      if (!st || m.state !== 'asking') return;
      if (one) set('answer', '说出选项，或在屏幕上点'); else set('blocked', '有几个问题：在屏幕上回答');
    }
    // said：报进展时已经念过这条的第一句，不再重复
    async function readOut(md, said = '') {
      const whole = speechText(md, READ_MAX);
      const t = said && whole.startsWith(said) ? whole.slice(said.length) : whole;
      if (!t) return set('listening');
      set('speaking');
      m.hits = 0;
      const st = await play(t);
      if (!st) return;
      if (st.settings && st.settings.autoListen === false) return exit();
      set('listening');
    }
    Object.assign(m, { enter, exit, onSess, undo: () => { if (m.confirm) undo(); }, toggle: () => (m.on ? exit() : enter()) });
    return m;
  }
  V.voiceMode = voiceMode;

  // ---------------------------------------------------------------- 按钮组：麦克风 + 小箭头（+ 语音模式波形）
  const STATE_TEXT = { listening: '正在听', thinking: '正在想', blocked: '等你确认', speaking: '正在说', asking: '它在问你', answer: '等你回答' };
  const MIC_TITLE = '听写（说完再点一下，文字会插到光标处；也可以按住 Alt+V 说、松开出字）';
  const off = (el, why) => { if (window.LPUX && typeof window.LPUX.whyOff === 'function') window.LPUX.whyOff(el, why); else el.disabled = Boolean(why); };
  // slot：放按钮的位置；opts：{ input() → 文本框, hints(), mode: { send, sess, stop } 有才显示语音模式（没给 stop 就不在干活时听）, bar() → 放语音条的容器 }
  function mount(slot, opts) {
    if (!slot || slot.dataset.lpv) return slot && slot._lpv;
    slot.dataset.lpv = '1';
    slot.classList.add('lpv-slot');
    const ui = { menu: null, monitor: null };
    let api = null;
    slot.innerHTML = `<span class="lpv-grp"><button type="button" class="lpv-mic" aria-label="听写" aria-keyshortcuts="Alt+V" title="${MIC_TITLE}">${I.mic}</button>`
      + `<button type="button" class="lpv-cancel" hidden title="丢掉这次录音（Esc）">··· 取消</button>`
      + `<button type="button" class="lpv-more" aria-label="听写选项" aria-haspopup="menu" aria-expanded="false" title="听写选项">${I.chev}</button></span>`
      + (opts.mode ? `<button type="button" class="lpv-wave" aria-label="使用语音模式" aria-pressed="false" title="使用语音模式：说完自动发给执行者，回复会念出来">${I.wave}</button>` : '');
    const mic = slot.querySelector('.lpv-mic'), more = slot.querySelector('.lpv-more'), cancelBtn = slot.querySelector('.lpv-cancel'), wave = slot.querySelector('.lpv-wave');
    let lvl = 0;
    const paint = (l) => {
      if (typeof l === 'number' && !document.contains(slot)) { dict.cancel(); if (vm) vm.exit(); return; } // 输入框被重建了
      if (typeof l === 'number') { lvl = l; mic.style.setProperty('--lpv-l', String(Math.round(l * 100) / 100)); const bar = ui.menu && ui.menu.querySelector('.lpv-meter i'); if (bar) bar.style.width = Math.round(l * 100) + '%'; paintBar(); return; }
      const s = dict.state;
      mic.classList.toggle('on', s === 'rec' || s === 'starting');
      mic.classList.toggle('busy', s === 'busy');
      mic.setAttribute('aria-label', s === 'rec' ? '结束听写，插入文字' : s === 'busy' ? '正在识别' : '听写');
      mic.title = s === 'rec' ? (api && api.ptt ? '松开 Alt+V 把文字插到光标处' : '结束听写，把文字插到光标处') : s === 'busy' ? '正在识别…' : MIC_TITLE;
      // 点不了时悬停 / 读屏说清为什么（回环里走 LPUX.whyOff；Flow 旧页面没有 LPUX 就只置灰）
      off(mic, s === 'busy' ? '正在识别刚才那段，稍等' : vm && vm.on ? '语音模式开着：先结束语音模式再听写' : '');
      cancelBtn.hidden = !(s === 'rec' || s === 'starting');
      more.hidden = !cancelBtn.hidden;
      if (wave && vm) { wave.setAttribute('aria-pressed', vm.on ? 'true' : 'false'); wave.classList.toggle('on', vm.on); off(wave, s !== 'idle' ? '正在听写：先结束或取消这次听写' : ''); }
      paintBar();
    };
    const dict = dictation(opts.input, opts.hints, paint);
    const vm = opts.mode ? voiceMode({ send: opts.mode.send, stop: opts.mode.stop, add: opts.mode.add, approve: opts.mode.approve, why: opts.mode.why, sess: opts.mode.sess, hints: opts.hints, answer: opts.mode.answer || answerByForm, active:() => document.contains(slot) && !slot.hidden && (!opts.mode.active || opts.mode.active()) }, paint) : null;
    const nLive = (bar, on) => bar.classList.toggle('live', Boolean(on));
    // 听写时的临时文字：输入框上方一行，说完就撤；最后插进去的以整段识别为准
    function paintLive(host) {
      let el = host.querySelector('.lpv-live');
      if (!dict.live) { if (el) el.remove(); return; }
      if (!el) { el = document.createElement('div'); el.className = 'lpv-live'; el.setAttribute('aria-hidden', 'true'); host.prepend(el); }
      if (el.textContent !== dict.live) { el.textContent = dict.live; el.scrollTop = el.scrollHeight; }
    }
    function paintBar() {
      if (!opts.bar) return;
      const host = opts.bar();
      if (!host) return;
      paintLive(host);
      if (!vm) return;
      let bar = host.querySelector('.lpv-bar');
      if (!vm.on) { if (bar) bar.remove(); return; }
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'lpv-bar';
        bar.innerHTML = '<span class="lpv-lv" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span class="lpv-st" role="status" aria-live="polite"></span><span class="lpv-note"></span>'
          + '<button type="button" class="lpv-get" hidden title="本机朗读声音还没下载，现在念的是系统声音">下载朗读声音</button>'
          + '<button type="button" class="lpv-undo" hidden>撤回批准</button>'
          + '<button type="button" class="lpv-end">结束语音模式</button>';
        bar.querySelector('.lpv-undo').addEventListener('click', () => vm.undo());
        bar.querySelector('.lpv-end').addEventListener('click', () => vm.exit());
        bar.querySelector('.lpv-get').addEventListener('click', () => V.openSettings({ need: 'melo' }));
        host.prepend(bar);
      }
      bar.dataset.state = vm.state;
      const st = bar.querySelector('.lpv-st'), txt = STATE_TEXT[vm.state] || '';
      if (st.textContent !== txt) st.textContent = txt;
      const note = vm.state === 'blocked' ? vm.tip || vm.note || '需要你在屏幕上确认' : vm.state === 'thinking' ? vm.tip || (vm.canWork ? '可以说「停一下」「补充……」（能补充多次） ' : '') + (vm.note ? '“' + vm.note.slice(0, 40) + (vm.note.length > 40 ? '…' : '') + '”' : '') : vm.live || vm.note;
      nLive(bar, vm.live);
      const nEl = bar.querySelector('.lpv-note'); if (nEl.textContent !== note) nEl.textContent = note;
      const get = bar.querySelector('.lpv-get'); if (get) get.hidden = !V.voiceMissing(V.st);
      const un = bar.querySelector('.lpv-undo'); if (un) un.hidden = !vm.confirm;
      const live = vm.state === 'listening' || vm.state === 'answer' ? lvl : 0;
      bar.querySelectorAll('.lpv-lv i').forEach((x, i) => { x.style.transform = `scaleY(${(0.25 + Math.min(1, live * (1 + (i % 3) * 0.4))).toFixed(2)})`; });
    }
    mic.addEventListener('click', () => dict.toggle());
    cancelBtn.addEventListener('click', () => dict.cancel());
    if (wave) wave.addEventListener('click', () => vm.toggle());
    more.addEventListener('click', () => (ui.menu ? closeMenu() : openMenu()));
    slot.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dict.state !== 'idle') { e.stopPropagation(); dict.cancel(); } });
    const inputEl = opts.input();
    if (inputEl) inputEl.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dict.state !== 'idle') { e.preventDefault(); e.stopPropagation(); dict.cancel(); } });

    function closeMenu() {
      if (ui.monitor) { ui.monitor.close(); ui.monitor = null; }
      if (ui.menu) { ui.menu.remove(); ui.menu = null; }
      more.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
    }
    function outside(e) { if (ui.menu && !ui.menu.contains(e.target) && !slot.contains(e.target)) closeMenu(); }
    async function openMenu(sub) {
      closeMenu();
      const st = V.st || await refresh().catch(() => null);
      const lang = (st && st.settings && st.settings.lang) || 'auto';
      const menu = ui.menu = document.createElement('div');
      menu.className = 'lpv-menu'; menu.setAttribute('role', 'menu');
      const mics = await micList();
      if (ui.menu !== menu) return; // 列设备时菜单已被关掉 / 换了
      const pick = micPick(), cur = mics.find((d) => d.deviceId === pick);
      const micName = (d) => (d.label || '麦克风').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '');
      menu.innerHTML = sub === 'lang'
        ? (st ? st.langs : ['auto']).map((k) => `<button type="button" role="menuitemradio" aria-checked="${k === lang}" data-lang="${k}">${esc(LANG_NAME[k] || k)}</button>`).join('')
        : sub === 'mic'
          ? `<div class="lpv-meter" aria-hidden="true"><i></i></div><button type="button" role="menuitemradio" aria-checked="${!cur}" data-mic="">系统默认</button>`
            + mics.map((d) => `<button type="button" role="menuitemradio" aria-checked="${d.deviceId === pick}" data-mic="${esc(d.deviceId)}">${esc(micName(d))}</button>`).join('')
          : `<div class="lpv-meter" aria-hidden="true"><i></i></div>`
            + `<button type="button" role="menuitem" data-v="settings">听写设置</button>`
            + (mics.length > 1 ? `<button type="button" role="menuitem" data-v="mic" aria-haspopup="menu"><span>麦克风：${esc(cur ? micName(cur) : '系统默认')}</span>${I.right}</button>` : '')
            + `<button type="button" role="menuitem" data-v="lang" aria-haspopup="menu"><span>语言：${esc(LANG_NAME[lang] || lang)}</span>${I.right}</button>`;
      document.body.append(menu);
      const r = slot.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(r.left, innerWidth - 268)) + 'px';
      menu.style.bottom = Math.max(8, innerHeight - r.top + 6) + 'px';
      more.setAttribute('aria-expanded', 'true');
      menu.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.v === 'settings') { closeMenu(); openSettings({}); }
        else if (b.dataset.v === 'lang') openMenu('lang');
        else if (b.dataset.v === 'mic') openMenu('mic');
        else if (b.dataset.mic != null) { V.setMic(b.dataset.mic); openMenu('mic'); } // 留在列表里：换了马上看音量条跳不跳
        else if (b.dataset.lang) { call('settings', { lang: b.dataset.lang }).then((s) => { V.st = s; }).catch((er) => say(er.message, 'err')); closeMenu(); more.focus(); }
      });
      menu.addEventListener('keydown', (e) => {
        const items = [...menu.querySelectorAll('button')], i = items.indexOf(document.activeElement);
        if (e.key === 'Escape') { e.preventDefault(); closeMenu(); more.focus(); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
        else if (e.key === 'ArrowRight' && ['lang', 'mic'].includes(document.activeElement?.dataset.v)) openMenu(document.activeElement.dataset.v);
        else if (e.key === 'ArrowLeft' && sub) openMenu();
      });
      document.addEventListener('pointerdown', outside, true);
      (menu.querySelector('[aria-checked="true"]') || menu.querySelector('button')).focus();
      // 音量条：菜单开着时看实时电平（只看，不录）；选麦克风的列表里也有，换了马上看得出来
      if (sub !== 'lang' && dict.state === 'idle' && !(vm && vm.on)) {
        openMic({ onLevel: (l) => { const bar = menu.querySelector('.lpv-meter i'); if (bar) bar.style.width = Math.round(l * 100) + '%'; } })
          .then((mm) => { if (ui.menu === menu) ui.monitor = mm; else mm.close(); })
          .catch(() => { const m2 = menu.querySelector('.lpv-meter'); if (m2) { m2.classList.add('off'); m2.title = '麦克风没打开'; } });
      }
    }
    api = { slot, input: opts.input, ptt: false, dict, vm, closeMenu, openMenu, paint, sync() { slot.hidden = !V.can(); if (slot.hidden) { if (vm) vm.exit(); dict.cancel(); } if (opts.onSync) opts.onSync(!slot.hidden); } };
    slot._lpv = api;
    mounted.push(api);
    api.sync();
    // 功能列表可能比页面脚本晚到：等它到了再决定显不显示
    if (typeof S === 'undefined' || !S.features || !('voice' in S.features)) { let n = 0; const t = setInterval(() => { if (++n > 360 || (typeof S !== 'undefined' && S.features && Object.keys(S.features).length)) { clearInterval(t); api.sync(); } }, 500); }
    paint();
    return api;
  }
  V.mount = mount;

  // ---------------------------------------------------------------- 按住说话（PTT）：按住 Alt+V 出声，松开出字
  // 键位登记在 LPUX.KEYS（v-ptt）。Alt 组合不往输入框里打字，按下和自动重复都 preventDefault；
  // 窗口失焦 / 切到后台算松开；按得太短（< 0.25 秒）当误触，丢掉不识别。语音模式开着时不用按。
  const mounted = [];
  const PTT_MIN_MS = 250;
  const isV = (e) => e.code === 'KeyV' || String(e.key || '').toLowerCase() === 'v';
  const pttKey = (e) => Boolean(e && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && isV(e));
  V.pttKey = pttKey;
  const ptt = { api: null, t0: 0 };
  V.ptt = ptt;
  // 按给哪个输入框：焦点所在的那个优先，否则最后挂上的、还显示着的那个
  function pttTarget() {
    for (let i = mounted.length - 1; i >= 0; i--) if (!document.contains(mounted[i].slot)) mounted.splice(i, 1);
    // 几个页面各有一个：只看现在露着的，免得在 Flow 页按下、字却插到看不见的输入框里
    const live = mounted.filter((a) => !a.slot.hidden && (typeof a.slot.getClientRects !== 'function' || a.slot.getClientRects().length));
    const ae = document.activeElement;
    return live.find((a) => a.input && ae && a.input() === ae) || live[live.length - 1] || null;
  }
  function pttDown(e) {
    if (!pttKey(e)) return;
    const a = ptt.api || pttTarget();
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    if (e.repeat || ptt.api) return;
    if (document.querySelector && document.querySelector('dialog[open]')) return; // 弹窗开着：别往后面的输入框里插字
    if (a.vm && a.vm.on) return say('语音模式开着：不用按住，直接说就行', 'warn');
    if (a.dict.state !== 'idle') return; // 正在识别上一段，或已经点开了听写
    ptt.api = a; ptt.t0 = Date.now(); a.ptt = true;
    a.dict.start();
  }
  function pttUp(e) {
    if (!ptt.api) return;
    if (e && e.type === 'keyup') {
      if (!isV(e) && e.key !== 'Alt') return;
      e.preventDefault(); // 松开 Alt 时别激活窗口菜单
    }
    const a = ptt.api;
    ptt.api = null; a.ptt = false;
    if (Date.now() - ptt.t0 < PTT_MIN_MS) a.dict.cancel(); else a.dict.finish();
  }
  V.pttDown = pttDown; V.pttUp = pttUp;
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', pttDown, true);
    document.addEventListener('keyup', pttUp, true);
    document.addEventListener('visibilitychange', () => { if (document.hidden) pttUp(); });
  }
  if (typeof window.addEventListener === 'function') window.addEventListener('blur', () => pttUp());

  // ---------------------------------------------------------------- 听写设置
  let dlg = null, poll = 0;
  function openSettings({ need } = {}) {
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.className = 'lpv-dlg'; dlg.setAttribute('aria-labelledby', 'lpv-dlg-h');
      dlg.addEventListener('close', () => { clearInterval(poll); poll = 0; });
      dlg.addEventListener('click', onClick);
      dlg.addEventListener('change', onChange);
      document.body.append(dlg);
    }
    dlg.dataset.need = need || '';
    renderSettings();
    if (!dlg.open) dlg.showModal();
    if (need === 'melo') { const b = dlg.querySelector('[data-dl="melo"]'); if (b) { b.scrollIntoView({ block: 'center' }); b.focus({ preventScroll: true }); } } // 只在打开时滚过去一次
    refresh().then(renderSettings).catch((e) => say('语音服务没响应：' + e.message, 'err'));
  }
  V.openSettings = openSettings;
  function packLine(st, what, title, hint) {
    const ids = { listen: ['runtime', 'asr', 'vad'], punct: ['punct'], melo: ['melo'], qwen3: ['qwen3'] }[what];
    const ps = ids.map((id) => st.packs[id]).filter(Boolean);
    if (ps.some((p) => p.state === 'unsupported')) return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">这台电脑的系统暂不支持</span></p>`;
    const ready = ps.every((p) => p.state === 'ready');
    const total = ps.reduce((s, p) => s + p.size, 0), got = ps.reduce((s, p) => s + (p.state === 'ready' ? p.size : p.got || 0), 0);
    const busy = ps.some((p) => ['queued', 'downloading', 'unpacking'].includes(p.state));
    const err = ps.map((p) => p.err).find(Boolean);
    if (ready) return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">已就绪（${MB(total)} MB）</span>${what === 'listen' ? '' : `<button type="button" class="btn sm ghost" data-rm="${what}">删除</button>`}</p>`;
    if (busy) {
      const unpack = ps.some((p) => p.state === 'unpacking');
      return `<div class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">${unpack ? '正在解开…' : `正在下载 ${MB(got)} / ${MB(total)} MB`}</span><button type="button" class="btn sm ghost" data-v="pause">暂停</button>
        <progress max="${total}" value="${got}" aria-label="${esc(title)}下载进度"></progress></div>`;
    }
    const left = st.need[what] || total;
    return `<p class="lpv-row"><b>${esc(title)}</b><span class="lpv-sub">${err ? esc(err) : esc(hint)}</span><button type="button" class="btn sm${what === 'listen' ? ' primary' : ''}" data-dl="${what}">${got ? '继续下载' : '下载'}（约 ${MB(left)} MB）</button></p>`;
  }
  function renderSettings() {
    if (!dlg) return;
    const st = V.st;
    if (!st) { dlg.innerHTML = '<div class="lpv-box"><h2 id="lpv-dlg-h">听写设置</h2><p>正在读取…</p></div>'; return; }
    const s = st.settings, need = dlg.dataset.need;
    const sysVoices = (window.speechSynthesis ? speechSynthesis.getVoices() : []).filter((v) => /^zh/i.test(v.lang));
    const focus = document.activeElement && dlg.contains(document.activeElement) ? (document.activeElement.dataset.k || document.activeElement.dataset.dl || document.activeElement.dataset.v || '') : '';
    // 下载时每秒整块重画：记住各处滚动位置，画完放回去，不然一滚就被拉回原处
    const scrolled = (root) => [root, root.querySelector('.lpv-box'), root.querySelector('.lpv-words')].map((el) => (el ? el.scrollTop : 0));
    const keep = scrolled(dlg);
    const rowsHtml = st.words.map((w, i) => `<tr data-i="${i}"><td><input data-k="w${i}" data-f="word" value="${esc(w.word)}" aria-label="写法"></td><td><input data-k="s${i}" data-f="say" value="${esc(w.say)}" aria-label="读法"></td>`
      + `<td><input data-k="h${i}" data-f="heard" value="${esc((w.heard || []).join('，'))}" aria-label="常被听成"></td><td><button type="button" class="lpv-x" data-del="${i}" aria-label="删掉 ${esc(w.word)}" title="删掉这一行">×</button></td></tr>`).join('');
    dlg.innerHTML = `<div class="lpv-box"><h2 id="lpv-dlg-h">听写和语音设置</h2>
      ${need === 'melo' ? '<p class="lpv-need">本机朗读声音还没下载，现在念的是系统声音。在下面「语音模式」里下载，只需一次。<button type="button" class="btn sm ghost" data-v="tts-system">一直用系统声音，不再提示</button></p>' : need ? (cloudOf(st, s) && need !== 'listen'
        ? `<p class="lpv-need">选了${esc(cloudOf(st, s).vendor)}识别：先在下面填 Key；也可以下载本机识别，云端没成功时自动改用。</p>`
        : `<p class="lpv-need">第一次用${need === 'listen' ? '语音模式' : '听写'}要先下载语音识别，只需一次。识别在这台电脑上做，录音不上传。</p>`) : ''}
      <section><h3>识别</h3>
        ${packLine(st, 'listen', '语音识别', '本机识别（Fun-ASR-Nano），下载到回环数据目录，可随时删除')}
        ${packLine(st, 'punct', '自动加标点', '不下载也能用，只是识别结果没有标点')}
        <label class="lpv-row"><input type="checkbox" data-v="punct" ${s.punct ? 'checked' : ''} ${st.ready.punct ? '' : 'disabled'}> 识别后自动加标点</label>
        ${st.packs.qwen3 ? `${packLine(st, 'qwen3', '高精度识别（Qwen3-ASR）', '英文词和专有名词准很多，占内存约 1.5 GB，首次加载较慢。下载后「自动」档就会用上，也可以在下面「识别引擎」里固定用它')}` : ''}
        <label class="lpv-row">语言 <select data-v="lang">${st.langs.map((k) => `<option value="${k}" ${k === s.lang ? 'selected' : ''}>${esc(LANG_NAME[k] || k)}</option>`).join('')}</select></label>
        ${engineRows(st, s)}
      </section>
      <section><h3>词表</h3><p class="lpv-sub">听写时把「常被听成」的写法改回「写法」；朗读时按「读法」念（本机声音念不出的英文词在这里给读法）。多个听法用逗号隔开。</p>
        <div class="lpv-words"><table><thead><tr><th>写法</th><th>读法</th><th>常被听成</th><th></th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
        <button type="button" class="btn sm ghost" data-v="add">加一行</button></section>
      <section><h3>语音模式</h3>
        ${packLine(st, 'melo', '本机朗读声音（MeloTTS）', '没下载时用系统声音朗读')}
        ${ttsRows(st, s, sysVoices)}
        <label class="lpv-row">语速 <input type="range" data-v="speed" min="0.5" max="2" step="0.1" value="${s.speed}"> <span class="lpv-sub">${s.speed}×</span></label>
        <label class="lpv-row"><input type="checkbox" data-v="autoListen" ${s.autoListen !== false ? 'checked' : ''}> 念完自动继续听</label>
        <label class="lpv-row"><input type="checkbox" data-v="progress" ${s.progress !== false ? 'checked' : ''}> 干活久了念一句进展（20 秒以后，最多每 15 秒一句）</label>
      </section>
      <div class="lpv-foot"><button type="button" class="btn sm ghost" data-rm="all">删除全部语音文件</button><span class="grow"></span><button type="button" class="btn sm primary" data-v="close">完成</button></div></div>`;
    const back = focus && dlg.querySelector(`[data-k="${focus}"],[data-dl="${focus}"],[data-v="${focus}"]`);
    [dlg, dlg.querySelector('.lpv-box'), dlg.querySelector('.lpv-words')].forEach((el, i) => { if (el && keep[i]) el.scrollTop = keep[i]; });
    // 焦点放回原处，但不许滚动：原来没处可放时落到下载键，会把页面拽到最下面的「下载（约 159 MB）」
    (back || dlg.querySelector('[data-dl],[data-v="close"]')).focus({ preventScroll: true });
    clearInterval(poll); poll = 0;
    if (st.busy && dlg.open) poll = setInterval(() => refresh().then((x) => { if (!x.busy || !wordsEditing()) renderSettings(); }).catch(() => {}), 1000);
  }
  // 识别引擎：本机 / 云端（百炼、OpenAI 兼容）。选云端时明示声音会发给服务商；Key 只收不回，界面只看得到尾号
  function cloudOf(st, s) {
    const e = ((st.engines && st.engines.asr) || []).find((x) => x.id === s.asr);
    return e && e.cloud && st.cloud && st.cloud[s.asr] ? { id: s.asr, ...st.cloud[s.asr] } : null;
  }
  function engineRows(st, s) {
    const list = (st.engines && st.engines.asr) || [];
    if (list.length < 2) return '';
    const cur = list.some((e) => e.id === s.asr) ? s.asr : 'local', base = (id) => id === 'local' || id === 'auto'; // 这两个用基础的语音识别，不用另外下载
    const c = cloudOf(st, s);
    const sel = `<label class="lpv-row">识别引擎 <select data-v="asr">${list.map((e) => { const off = !e.cloud && !base(e.id) && !e.ready; return `<option value="${esc(e.id)}" ${e.id === cur ? 'selected' : ''}${off ? ' disabled' : ''}>${esc((e.cloud ? '云端 · ' : '') + e.label + (off ? '（先在上面下载）' : ''))}</option>`; }).join('')}</select></label>`;
    if (!c) return sel;
    const id = esc(c.id);
    return sel + `<p class="lpv-need" role="note">声音会发给你选的服务商（${esc(c.vendor)}）识别，不再只在这台电脑上处理。云端没成功时自动改用本机识别（要先下载）。</p>
        ${keyRow(c)}
        <label class="lpv-row">接口地址 <input data-v="cbase" data-cb="${id}" value="${esc(c.base)}" placeholder="${esc(c.defBase)}" spellcheck="false"></label>
        <label class="lpv-row">模型 <input data-v="cmodel" data-cb="${id}" value="${esc(c.model)}" placeholder="${esc(c.defModel)}" spellcheck="false"></label>
        <p class="lpv-sub">${c.id === 'openai' ? 'OpenAI 填 https://api.openai.com/v1；Groq 填 https://api.groq.com/openai/v1，模型如 whisper-large-v3-turbo。清空回到默认。'
          : '默认北京地域。用业务空间专属域名就改成 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1。清空回到默认。'}</p>`;
  }
  // Key 一行：识别和朗读共用同一个（同一个存储、同一个保存接口），只显示尾号
  function keyRow(c) {
    const id = esc(c.id);
    return `<div class="lpv-row">Key <input type="password" data-v="key" data-ck="${id}" autocomplete="off" spellcheck="false" aria-label="${esc(c.vendor)} 的 Key"
          placeholder="${c.hasKey ? '已填，尾号 ' + esc(c.tail) + '；要换就粘贴新的' : '粘贴 Key'}">
          <button type="button" class="btn sm" data-v="key-save" data-ck="${id}">保存</button>${c.hasKey ? `<button type="button" class="btn sm ghost" data-v="key-clear" data-ck="${id}">清除</button>` : ''}</div>
        <p class="lpv-sub">${c.keyErr ? esc(c.keyErr) + '。' : ''}Key 只存在这台电脑的回环数据目录（只有你的账号能读），界面只显示尾号。</p>`;
  }
  // 朗读声音：本机 MeloTTS（默认）/ 系统声音 / 云端通义千问。选云端明示文字会发给百炼；Key 复用识别那里的百炼 Key：
  // 上面识别已经显示了百炼 Key 就不再重复；还没填、上面也没显示时才在这里给同一个 Key 行（存的是同一份）
  function ttsRows(st, s, sysVoices) {
    const bl = st.cloud && st.cloud.bailian;
    const cur = s.tts === 'qwen' && bl ? 'qwen' : s.tts === 'system' || !st.ready.melo ? 'system' : 'melo';
    const opt = (v, label, off) => `<option value="${v}" ${v === cur ? 'selected' : ''}${off ? ' disabled' : ''}>${label}</option>`;
    let html = `<label class="lpv-row">朗读声音 <select data-v="tts">${opt('melo', '本机声音（MeloTTS）', !st.ready.melo)}${opt('system', '系统声音')}${bl ? opt('qwen', '云端 · 通义千问') : ''}</select>
          ${sysVoices.length ? `<select data-v="systemVoice" aria-label="系统声音">${sysVoices.map((v) => `<option ${v.name === s.systemVoice ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>` : ''}</label>`;
    if (cur !== 'qwen') return html;
    const t = bl.tts || {}, voices = t.voices || [];
    html += `<p class="lpv-need" role="note">要念的文字会发给阿里云百炼（通义千问）合成，不再只在这台电脑上处理。云端没成功时自动改用本机声音（${st.ready.melo ? 'MeloTTS' : '本机声音没下载就用系统声音'}），会提示原因。</p>`;
    if (voices.length) html += `<label class="lpv-row">音色 <select data-v="ttsVoice">${voices.map((v) => `<option value="${esc(v.id)}" ${v.id === t.voice ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label>`;
    const shown = (cloudOf(st, s) || {}).id === 'bailian';
    if (bl.hasKey) html += `<p class="lpv-sub">用百炼 Key（尾号 ${esc(bl.tail)}），和云端识别共用${shown ? '，在上面「识别」里换' : ''}。云端声音不跟语速设置。</p>`;
    else if (shown) html += '<p class="lpv-sub">先在上面「识别」里填百炼 Key（和云端识别共用一个）。</p>';
    else html += `<p class="lpv-sub">还没填百炼 Key（和云端识别共用一个，填一次两边都能用）：</p>${keyRow({ id: 'bailian', ...bl })}`;
    return html;
  }
  async function saveKey(id, key) {
    try { V.st = await call('key', { provider: id, key }); say(key ? 'Key 已保存' : 'Key 已清除', 'ok'); } catch (e) { say('Key 没保存上：' + e.message, 'err'); }
    renderSettings();
  }
  const wordsEditing = () => dlg && dlg.contains(document.activeElement) && (document.activeElement.dataset.f || document.activeElement.dataset.ck || document.activeElement.dataset.cb);
  function collectWords() {
    return [...dlg.querySelectorAll('.lpv-words tbody tr')].map((tr) => {
      const f = (k) => tr.querySelector(`[data-f="${k}"]`).value.trim();
      return { word: f('word'), say: f('say'), heard: f('heard').split(/[,，、]/).map((x) => x.trim()).filter(Boolean) };
    }).filter((r) => r.word);
  }
  async function save(body) {
    try { V.st = await call('settings', body); } catch (e) { say('没保存上：' + e.message, 'err'); }
  }
  async function onClick(e) {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.v === 'close') return dlg.close();
    if (b.dataset.v === 'tts-system') { try { V.st = await call('settings', { tts: 'system' }); dlg.dataset.need = ''; } catch (er) { say(er.message, 'err'); } renderSettings(); return mounted.forEach((a) => a.paint()); }
    if (b.dataset.dl) { try { V.st = await call('download', { what: b.dataset.dl }); } catch (er) { say(er.message, 'err'); } return renderSettings(); }
    if (b.dataset.v === 'pause') { V.st = await call('pause', {}).catch(() => V.st); return renderSettings(); }
    if (b.dataset.v === 'key-save') {
      const inp = dlg.querySelector(`input[data-ck="${b.dataset.ck}"]`), k = inp ? inp.value.trim() : '';
      if (!k) return say('先把 Key 粘贴进来', 'warn');
      inp.value = ''; // 不在页面里多留
      return saveKey(b.dataset.ck, k);
    }
    if (b.dataset.v === 'key-clear') return saveKey(b.dataset.ck, '');
    if (b.dataset.rm) {
      const all = b.dataset.rm === 'all';
      if (all && typeof ask === 'function' && !(await ask('删除全部语音文件？', { text: '会删掉下载的语音程序和模型（不删词表和设置）。以后再用听写要重新下载。', ok: '删除' }))) return;
      try { V.st = await call('remove', { what: b.dataset.rm }); } catch (er) { say(er.message, 'err'); }
      return renderSettings();
    }
    if (b.dataset.v === 'add') {
      const words = collectWords(); words.push({ word: '', say: '', heard: [] });
      V.st.words = words; renderSettings();
      const last = dlg.querySelectorAll('.lpv-words [data-f="word"]'); last[last.length - 1]?.focus();
      return;
    }
    if (b.dataset.del) {
      const tr = b.closest('tr'); tr.remove();
      await save({ wordsFull: collectWords() }); return renderSettings();
    }
  }
  function onChange(e) {
    const t = e.target;
    if (t.dataset.f) return save({ wordsFull: collectWords() });
    const k = t.dataset.v;
    if (k === 'punct' || k === 'autoListen' || k === 'progress') return save({ [k]: t.checked });
    if (k === 'speed') return save({ speed: Number(t.value) }).then(renderSettings);
    if (k === 'lang' || k === 'systemVoice') return save({ [k]: t.value });
    if (k === 'tts') return save({ tts: t.value }).then(renderSettings);
    if (k === 'ttsVoice') return save({ cloud: { bailian: { ttsVoice: t.value } } });
    if (k === 'asr') return save({ asr: t.value }).then(renderSettings);
    if (k === 'cbase' || k === 'cmodel') return save({ cloud: { [t.dataset.cb]: { [k === 'cbase' ? 'base' : 'model']: t.value } } }).then(renderSettings);
  }
})();
