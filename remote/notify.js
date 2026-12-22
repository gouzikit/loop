'use strict';
// ============================================================================
// 完成通知（VPS 这一侧）：
//   setup(on)  在每个 Claude 账号的 settings.json 里加 / 去掉 Stop、Notification 钩子（notify-hook.js）
//   events(from, { limit })  读 ~/.config/vpsc/events.jsonl 里的事件，本机控制台、群机器人、飞书私聊各自按位置取
// 只动我们自己那一条钩子（命令里带 notify-hook.js 的），用户自己配的钩子原样保留。
//
// 事件位置（#22）：写方（钩子、vpsc-notify、控制台各模块）只管 O_APPEND 追加一整行，不分配编号；
// 位置 = 「本机纪元.段号.字节偏移」，由文件系统决定，不看墙钟，同毫秒、时钟回拨、重启都不影响先后和去重。
//   - 当前段是 events.jsonl，超过 256 KB 由本进程整段改名成 events.jsonl.<段号>，只留最近 2 段旧的；不再读改写截尾
//   - 段号和纪元存 events-seq.json；改名后没来得及记段号就崩了，下次看到 events.jsonl.<段号> 已存在会自己补上
//   - 改名那一刻正在追加的写方可能晚一点写进旧段：改名后 3 秒（单调时钟）内读到旧段末尾先停在那里，过了宽限再翻到下一段
//   - 只消费以换行结束的整行；坏的半行后面接着别人的整行时，从行里找回能解析的那一段
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJson, readJsonStrict } = require('./jsonfile.js');

const SEG_MAX = 256e3, KEEP = 2, GRACE = 3e3, CHUNK = 1 << 20, LEGACY = 50;

module.exports = function notify({ HOME, CONF_DIR, listSlotNames, slotPaths, mono = () => performance.now(), segMax = SEG_MAX }) {
  const EVENTS = path.join(CONF_DIR, 'events.jsonl');
  const STATE = path.join(CONF_DIR, 'events-seq.json');
  const { setup, status } = require('./hooks.js')({ script: path.join(HOME, 'vps-console', 'notify-hook.js'), evs: ['Stop', 'Notification'], listSlotNames, slotPaths });
  const segFile = (seg, cur) => (seg === cur ? EVENTS : `${EVENTS}.${seg}`);
  const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const exists = (f) => { try { fs.statSync(f); return true; } catch { return false; } };
  const rotatedSegs = () => {
    let names = [];
    try { names = fs.readdirSync(CONF_DIR); } catch { /* 目录还没有 */ }
    return names.map((n) => /^events\.jsonl\.([1-9]\d*)$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  };
  const rotatedAt = new Map(); // 本进程改名的段号 → 改名时的单调时间；启动前就转好的段不用等

  let known = null; // 最近一次读到的纪元和段号
  function state() {
    let st;
    // 文件在但读不出来时不能换新纪元：各处存的位置会全部作废，没投递的事件就都跳过了。先用上次读到的，没有就等下次再读
    try { st = readJsonStrict(STATE, null); } catch (e) { if (!known) throw e; st = known; }
    const ok = st && /^[0-9a-f]{8,}$/.test(st.epoch) && Number.isSafeInteger(st.seg) && st.seg > 0;
    if (!ok) st = { epoch: crypto.randomBytes(6).toString('hex'), seg: (rotatedSegs().at(-1) || 0) + 1 };
    let fixed = !ok;
    while (exists(`${EVENTS}.${st.seg}`)) { st = { ...st, seg: st.seg + 1 }; fixed = true; } // 改名后崩在记段号之前
    if (fixed) { try { fs.mkdirSync(CONF_DIR, { recursive: true }); } catch { /* 下面写失败也照用内存里的 */ } writeJson(STATE, st); }
    return known = st;
  }

  function rotate() {
    if (size(EVENTS) <= segMax) return;
    const st = state();
    try { fs.renameSync(EVENTS, `${EVENTS}.${st.seg}`); } catch { return; } // Windows 上被占用：下次再转
    rotatedAt.set(st.seg, mono());
    writeJson(STATE, { ...st, seg: st.seg + 1 });
    try { fs.closeSync(fs.openSync(EVENTS, 'a', 0o600)); fs.chmodSync(EVENTS, 0o600); } catch { /* 写方追加时会自己建 */ }
    for (const n of rotatedSegs()) if (n <= st.seg - KEEP) try { fs.unlinkSync(`${EVENTS}.${n}`); } catch { /* 下次再删 */ }
  }
  setInterval(() => { try { rotate(); } catch { /* 段号文件这会儿读不出来，下次再转 */ } }, 60e3).unref(); // 没人读的时候也别让文件一直长

  function parse(l) {
    const ok = (e) => e && typeof e === 'object' && !Array.isArray(e);
    try { const e = JSON.parse(l); return ok(e) ? e : null; } catch { /* 前面可能粘着一段坏的半行 */ }
    for (let i = l.indexOf('{"', 1); i > 0; i = l.indexOf('{"', i + 1)) {
      try { const e = JSON.parse(l.slice(i)); if (ok(e)) return e; } catch { /* 接着找 */ }
    }
    return null;
  }

  // 从 off 开始读整行：返回 [{ e, end }]，end 是这一行之后的偏移；done = 读到了文件末尾
  function readLines(file, off, want) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch { return { rows: [], off, done: true }; }
    const rows = [];
    try {
      const total = fs.fstatSync(fd).size;
      for (;;) {
        const len = Math.min(CHUNK, total - off); // 按剩余字节分配，轮询时多半只有几百字节
        if (len <= 0) return { rows, off, done: true };
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, off);
        const nl = buf.subarray(0, n).lastIndexOf(10);
        if (nl < 0) {
          if (n === CHUNK) { off += n; continue; } // 一整块都没换行：当坏数据跳过
          return { rows, off, done: true }; // 末尾半行，等写完
        }
        let start = 0;
        while (start <= nl) {
          const end = buf.indexOf(10, start);
          const e = parse(buf.toString('utf8', start, end));
          if (e) rows.push({ e, end: off + end + 1 });
          start = end + 1;
          if (rows.length >= want) return { rows, off: off + start, done: false };
        }
        off += nl + 1;
      }
    } finally { fs.closeSync(fd); }
  }

  // 从位置 at = { seg, off } 往后取最多 limit 条，跨段时遵守宽限
  function scan(st, at, limit, { grace = true } = {}) {
    const out = [];
    let { seg, off } = at;
    for (;;) {
      const r = readLines(segFile(seg, st.seg), off, limit - out.length);
      for (const { e, end } of r.rows) out.push({ ...e, pos: `${st.epoch}.${seg}.${end}` });
      off = r.off;
      if (out.length >= limit) return { list: out, at: { seg, off }, more: true };
      if (seg >= st.seg || !r.done) return { list: out, at: { seg, off }, more: false };
      if (grace && rotatedAt.has(seg) && mono() - rotatedAt.get(seg) < GRACE) return { list: out, at: { seg, off }, more: false };
      seg += 1; off = 0;
      while (seg < st.seg && !exists(segFile(seg, st.seg))) seg += 1;
    }
  }

  const cursor = (st, { seg, off }) => `${st.epoch}.${seg}.${off}`;
  const oldest = (st) => ({ seg: rotatedSegs().find((n) => n < st.seg && n > st.seg - 1 - KEEP) || st.seg, off: 0 });

  // from：'end' = 只要当前末尾的位置（首次打开不推旧事件）；位置字符串 = 它之后的事件；
  //       数字 = 旧版按时间取（t 之后）。不带 limit 的数字是旧桌面版的接口，照旧回最近 50 条、不带位置。
  function endPos() {
    const st = state();
    return cursor(st, { seg: st.seg, off: size(EVENTS) });
  }
  async function events(from, { limit } = {}) {
    rotate();
    const st = state(), now = Date.now();
    const end = () => cursor(st, { seg: st.seg, off: size(EVENTS) });
    if (from === 'end') return { list: [], next: end(), more: false, now };
    if (typeof from === 'number' || (typeof from === 'string' && /^-?\d+(\.\d+)?(e\d+)?$/.test(from))) {
      const since = Number(from), all = scan(st, oldest(st), Infinity, { grace: false }).list.filter((e) => e.t > since);
      if (!limit) return { list: all.slice(-LEGACY).map(({ pos, ...e }) => e), now };
      const list = all.slice(0, limit);
      return { list, next: list.length ? list.at(-1).pos : end(), more: all.length > limit, now };
    }
    const m = /^([0-9a-f]{8,})\.(\d+)\.(\d+)$/.exec(String(from || ''));
    if (!m || m[1] !== st.epoch || Number(m[2]) > st.seg || (Number(m[2]) === st.seg && Number(m[3]) > size(EVENTS))) {
      return { list: [], next: end(), more: false, reset: true, now }; // 别的机器 / 重装前的位置：从现在起
    }
    let at = { seg: Number(m[2]), off: Number(m[3]) }, gap = false;
    if (at.seg < st.seg && !exists(segFile(at.seg, st.seg))) { at = oldest(st); gap = true; } // 落后太多，旧段已删
    const r = scan(st, at, Math.max(1, Math.min(Number(limit) || 50, 500)));
    return { list: r.list, next: cursor(st, r.at), more: r.more, ...(gap ? { gap } : {}), now };
  }
  events.end = endPos; // 同步取当前末尾：飞书绑定在校验和保存之间不能让出
  return { setup, status, events };
};
