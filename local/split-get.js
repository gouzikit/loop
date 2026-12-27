'use strict';
// 一个大文件分几段同时下。给按连接限速的源用：反重力在 Google 上，国内单连接约 0.2 MB/s，6 条同时下约 1.2 MB/s（2026-12-27 实测，走不走代理差不多）。
// 文件先占好大小，各段写到自己的位置；每段下到哪记在旁边的 .json 里，暂停、断线、重开都从各段断的地方接着下。
// 整个文件的哈希由调用方核对，这里只管下全。
const fsp = require('fs').promises;
const { readJson, writeJson } = require('../remote/jsonfile.js');

async function splitGet({ url, tmp, size, get, signal, onBytes = () => {}, n = 8, chunk = 4 << 20, connectMs = 20000, stallMs = 30000, tries = 5, waitMs = 1000 }) {
  const map = tmp + '.json', count = Math.ceil(size / chunk), len = (i) => Math.min(chunk, size - i * chunk);
  const old = readJson(map, null), kept = old?.size === size && old.chunk === chunk && Array.isArray(old.done) && old.done.length === count &&
    old.done.every((v, i) => Number.isInteger(v) && v >= 0 && v <= len(i)) && (await fsp.stat(tmp).catch(() => null))?.size === size;
  const done = kept ? old.done : Array(count).fill(0), busy = new Set();
  const report = () => onBytes(done.reduce((a, b) => a + b, 0));
  const save = () => writeJson(map, { size, chunk, done });
  const file = await fsp.open(tmp, kept ? 'r+' : 'w+');
  const all = new AbortController(), stop = () => all.abort();
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  let fatal = null, last = null, timer = 0;
  async function one(i) {
    const ac = new AbortController(), end = () => ac.abort(), from = i * chunk + done[i];
    let at = Date.now(), began = false;
    all.signal.addEventListener('abort', end, { once: true });
    const dog = setInterval(() => { if (Date.now() - at > (began ? stallMs : connectMs)) ac.abort(Error('连接停住了')); }, Math.min(1000, stallMs));
    try {
      const r = await get(url, { headers: { range: `bytes=${from}-${i * chunk + len(i) - 1}` }, signal: ac.signal });
      if (r.status !== 206) { await r.body?.cancel?.(); throw Object.assign(Error(r.ok ? '下载源不支持分段' : `HTTP ${r.status}`), { fatal: r.ok }); }
      began = true;
      for await (const c of r.body) {
        at = Date.now();
        const part = c.subarray(0, len(i) - done[i]);
        try { for (let o = 0; o < part.length;) o += (await file.write(part, o, part.length - o, i * chunk + done[i] + o)).bytesWritten; } catch (e) { throw Object.assign(e, { fatal: true }); }
        done[i] += part.length; report();
        if (done[i] === len(i)) break;
      }
      if (done[i] < len(i)) throw Error('没下完就断了');
    } finally { clearInterval(dog); all.signal.removeEventListener('abort', end); }
  }
  async function worker() {
    for (let bad = 0; !all.signal.aborted;) {
      const i = done.findIndex((v, k) => v < len(k) && !busy.has(k));
      if (i < 0) return;
      busy.add(i);
      const had = done[i];
      try { await one(i); bad = 0; busy.delete(i); } catch (e) {
        if (all.signal.aborted) return;
        if (e.fatal) { fatal = e; return stop(); }
        last = e; bad = done[i] > had ? 1 : bad + 1; // 有进展的断线不算到头，接着下
        busy.delete(i); // 只在这里放开一次：等待期间这一段可能已经被别的连接接走，不能再动它的标记
        if (bad >= tries) return;
        await new Promise((r) => setTimeout(r, waitMs * bad));
      }
    }
  }
  try {
    if (!kept) await file.truncate(size); // 硬盘不够在这一步就知道
    report(); timer = setInterval(save, 3000);
    await Promise.all(Array.from({ length: Math.min(n, count) }, worker));
    if (fatal) throw fatal;
    signal?.throwIfAborted();
    if (done.some((v, i) => v < len(i))) throw last || Error('没下完');
  } finally {
    clearInterval(timer); signal?.removeEventListener('abort', stop);
    await file.close(); save();
  }
}

module.exports = { splitGet };
