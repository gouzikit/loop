'use strict';
// 状态文件统一写法：先写一个独一无二的临时文件，再改名覆盖。
//   - 同步写：同一进程里连着两次保存不会交错（以前异步写同一个 .tmp，后一次可能把前一次写了一半的文件改名过去）
//   - 临时文件名带进程号和序号：两个进程（控制台、钩子）同时写也不会抢同一个 .tmp
//   - 改名是原子的：读的一方要么读到旧的整份，要么读到新的整份，不会读到半截
//   - 改名走平台层：Windows 上杀毒 / 索引短暂占用目标文件时重试几次
// 不走 platform.privateWrite：它在 Windows 上每次起一个 PowerShell 设 ACL（实测单次秒级），状态文件写得很勤（节点心跳每轮都写）。
// 本机版控制面的数据目录由 platform.privateDir 设成只有本人可访问且可继承，目录里新建的文件自动继承，不必逐个设。
const fs = require('fs');
const platform = require('./platform/index.js');
let seq = 0;
function writeJson(file, value, space, options) {
  let text;
  try { text = JSON.stringify(value, null, space); } catch { return false; }
  return writeText(file, text, options);
}
function writeText(file, text, { durable = false, preserveMode = false } = {}) {
  let tmp;
  try {
    // 原来按系统默认权限创建的文件才选用 preserveMode。替换普通文件时保留权限，新建仍受 umask 限制。
    // 私有状态默认 0600，Windows 由目录继承 ACL。
    const prev = preserveMode && process.platform !== 'win32' ? fs.lstatSync(file, { throwIfNoEntry: false }) : null;
    const oldMode = prev?.isFile() ? prev.mode & 0o777 : null;
    const mode = oldMode ?? (preserveMode ? 0o666 : 0o600);
    tmp = `${file}.${process.pid}.${++seq}.tmp`;
    if (durable) { // 仅在外部操作开始前必须持久化的记录上使用，不让每次心跳都等磁盘
      const fd = fs.openSync(tmp, 'wx', mode);
      try {
        fs.writeFileSync(fd, text);
        if (oldMode !== null) fs.fchmodSync(fd, oldMode);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } else {
      fs.writeFileSync(tmp, text, { flag: 'wx', mode });
      if (oldMode !== null) fs.chmodSync(tmp, oldMode);
    }
    platform.rename(tmp, file);
    if (durable && process.platform !== 'win32') {
      const dir = fs.openSync(require('path').dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
    return true;
  } catch (e) {
    if (tmp && e.code !== 'EEXIST') try { fs.unlinkSync(tmp); } catch { /* 没写出来 */ }
    return false;
  }
}
// 事件流水追加一行。同步写：以前异步追加没人等，进程退出会丢，日志轮转或删目录时也可能正好撞上。写不进去不影响主流程。
function appendJsonLine(file, rec) {
  try { fs.appendFileSync(file, JSON.stringify(rec) + '\n'); return true; } catch { return false; }
}
// 可写状态必须保留加载结果。空表仅用于展示或首次创建，读错后不能授权保存、清理或迁移。
// 私有文件仍由调用方提供受保护的读取函数，不能退回普通文件读取。
const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isRows = rows => Array.isArray(rows) && rows.every(x => isRecord(x) && typeof x.id === 'string' && x.id.length);
function loadJsonState(file, initial, valid = isRecord, read = f => fs.readFileSync(f, 'utf8')) {
  const state = {
    status: 'ok', value: initial,
    get writable() { return this.status === 'ok' || this.status === 'missing'; },
    require(label) {
      if (!this.writable) throw Object.assign(Error(label + (this.status === 'corrupt' ? '格式损坏' : '读取失败') +
        '，已暂停写入，请检查原文件后重试或重启'), { status: 503 });
      return this.value;
    },
    save(next, space, options) {
      return this.writable && writeJson(file, next, space, options);
    },
  };
  let text;
  try { text = read(file); }
  catch (e) { state.status = e.code === 'ENOENT' ? 'missing' : 'io_error'; return state; }
  try {
    const value = JSON.parse(text);
    if (valid(value)) state.value = value;
    else state.status = 'corrupt';
  } catch { state.status = 'corrupt'; }
  return state;
}

// 仅供不依赖读取结果回写的调用方使用
function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}

// 同上，但文件明明在、这会儿却读不出来（被占用、没权限）时照抛：拿默认值顶上再存回去，会把原来的内容冲掉
function readJsonStrict(file, def) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return def; throw e; }
  try { return JSON.parse(text); } catch { return def; }
}

// 限定本次打开时的长度，避免追着追加的记录一直读。超长坏行返回 null，后续行仍可读取。
async function* logLines(file) {
  let fd;
  try { fd = platform.openNoFollow(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  let stream;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Error('日志不是普通文件');
    if (!st.size) return;
    stream = fs.createReadStream(file, { fd, start: 0, end: st.size - 1, encoding: 'utf8' });
    let tail = '';
    for await (const block of stream) {
      let start = 0;
      while (start < block.length) {
        const lf = block.indexOf('\n', start);
        const end = lf < 0 ? block.length : lf;
        if (tail !== null) tail = tail.length + end - start > 4 * 1024 * 1024 ? null : tail + block.slice(start, end);
        if (lf < 0) break;
        yield tail;
        tail = '';
        start = end + 1;
      }
    }
    if (stream.bytesRead !== st.size) throw Error('日志读取期间被截短');
    if (tail !== '') yield tail;
  } finally {
    if (stream) stream.destroy();
    else fs.closeSync(fd);
  }
}

// fetch 自动解压，Content-Length 只能用于提前拒绝。按实际收到的字节限量，
// 避免保留所有小块；提前退出 for await 会取消 Web ReadableStream 的剩余读取。
async function readResponseJson(response, maxBytes) {
  const large = () => Object.assign(Error('返回的 JSON 超过大小限制'), { status: 502 });
  if (Number(response.headers?.get?.('content-length')) > maxBytes) {
    try { await response.body?.cancel(); } catch { /* 已断开 */ }
    throw large();
  }
  if (!('body' in response)) { // 兼容只提供已解析对象的注入传输
    const data = await response.json();
    if (Buffer.byteLength(JSON.stringify(data)) > maxBytes) throw large();
    return data;
  }
  let buf = Buffer.alloc(0), length = 0;
  for await (const chunk of response.body || []) {
    const next = length + chunk.byteLength;
    if (next > maxBytes) throw large();
    if (next > buf.length) {
      const bigger = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(next, buf.length * 2, 4096)));
      buf.copy(bigger, 0, 0, length);
      buf = bigger;
    }
    buf.set(chunk, length);
    length = next;
  }
  try { return JSON.parse(buf.toString('utf8', 0, length).replace(/^\uFEFF/, '')); }
  catch { throw Object.assign(Error('返回的 JSON 格式不对'), { status: 502 }); }
}
module.exports = { loadJsonState, isRecord, isRows, writeJson, writeText, appendJsonLine, readJson, readJsonStrict, readResponseJson, logLines };
