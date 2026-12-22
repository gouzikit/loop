'use strict';
// Claude 的命令行不报模型清单，但程序里写着它认得的模型号：每个系列取最高的一版，随节点报到带给界面，
// 换了新版 Claude，新模型就自己出现在清单里（local/public/flow.js fcSyncModels），不用等回环发版。
const fsp = require('fs').promises;

const ID = /claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d))?(?![\d-])/g, TAIL = 64;
const cache = new Map();

async function scan(file) {
  const top = {}, buf = Buffer.alloc((8 << 20) + TAIL), fd = await fsp.open(file, 'r');
  try {
    // 每次多留上一块末尾 64 字节，模型号跨块也认得
    for (let keep = 0, pos = 0; ;) {
      const { bytesRead } = await fd.read(buf, keep, buf.length - TAIL, pos);
      if (!bytesRead) break;
      const end = keep + bytesRead;
      // 正好断在块尾的号可能不完整（5-5 只读到 5），留给下一块；文件末尾补一次
      for (const m of buf.toString('latin1', 0, end).matchAll(ID)) {
        if (m.index + m[0].length === end && bytesRead === buf.length - TAIL) continue;
        const v = Number(m[2]) * 10 + Number(m[3] || 0);
        if (!(top[m[1]]?.v >= v)) top[m[1]] = { v, id: m[0] };
      }
      pos += bytesRead;
      keep = Math.min(TAIL, end);
      buf.copy(buf, 0, end - keep, end);
    }
  } finally { await fd.close(); }
  return Object.values(top).map(x => x.id).sort();
}
// 两百多 MB 扫一遍约 0.4 秒；程序没换就用上次的结果
async function claudeModels(exe) {
  try {
    const file = await fsp.realpath(exe), { size, mtimeMs } = await fsp.stat(file), stamp = size + ':' + mtimeMs;
    if (cache.get(file)?.stamp !== stamp) cache.set(file, { stamp, list: await scan(file) });
    return cache.get(file).list;
  } catch { return []; }
}

module.exports = { claudeModels };
