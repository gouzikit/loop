'use strict';
// 反重力 Code 会话的备用进程。新起一个 agy acp 到能收消息约 5 秒，几乎全花在第一次打开会话上；
// 热好的进程续接旧会话或换文件夹只要 0.1 秒左右（12-23 本机实测，1.6）。只握手、闲着等不会自己变热。
// 每个账号最多备一个，全部最多 max 个；用一次就交给那一轮，由它照常关掉；闲置 idleMs 收回。
// 标记（stamp）里有程序、登录、出口和配置：变了就不能再用，闲着时也定时核对，免得拿着旧账号跑。
const { open: openAcp } = require('./acp-client.js');

// 续接一个不存在的会话：进程照样把登录、模型清单这些准备好，又不会在历史里留下空会话
const NOBODY = '00000000-0000-4000-8000-000000000000';

function createStandby({ open = openAcp, idleMs = 10 * 60e3, checkMs = 15e3, warmMs = 30e3, max = 2, enough = () => true } = {}) {
  const spares = new Map(); // who（哪个账号）-> { client, stamp, ready, stampNow, timers }
  const leaving = new Set(); // 正在关的，停机时等它们
  let closed = false;

  function forget(who, spare) {
    clearTimeout(spare.idle); clearTimeout(spare.late); clearInterval(spare.check);
    if (spares.get(who) === spare) spares.delete(who);
  }
  function drop(who) {
    const spare = spares.get(who); if (!spare) return;
    forget(who, spare);
    const gone = spare.client.close().catch(() => { /* 已经退出 */ }).finally(() => leaving.delete(gone));
    leaving.add(gone);
  }
  const stampOf = fn => { try { return fn() || ''; } catch { return ''; } };

  // stampNow：现算标记，返回空表示现在不能备（没登录、出口读不到）
  function prime(who, stampNow, options) {
    if (closed) return;
    const stamp = stampOf(stampNow), old = spares.get(who);
    if (old && old.stamp === stamp) return;
    drop(who);
    if (!stamp || !enough()) return;
    while (spares.size >= max) drop(spares.keys().next().value); // 最早备的先让位
    let client, opts;
    try { opts = options(); client = open(opts); } catch { return; }
    const spare = { client, stamp, stampNow };
    spare.ready = client.initialize().then(async init => {
      await client.resumeSession({ sessionId: NOBODY, cwd: opts.cwd, mcpServers: [] }).catch(() => { /* 本来就没有这个会话 */ });
      clearTimeout(spare.late);
      return init;
    });
    spare.ready.catch(() => { if (spares.get(who) === spare) drop(who); });
    spare.late = setTimeout(() => drop(who), warmMs);
    spare.idle = setTimeout(() => drop(who), idleMs);
    spare.check = setInterval(() => { if (client.exited || stampOf(stampNow) !== stamp) drop(who); }, checkMs);
    for (const t of [spare.late, spare.idle, spare.check]) t.unref?.();
    spares.set(who, spare);
  }

  // 还在热的也交出去：接着等它，不会比从头新起更慢
  function take(who, stamp) {
    const spare = spares.get(who); if (!spare) return null;
    if (!stamp || spare.stamp !== stamp || spare.client.exited) { drop(who); return null; }
    forget(who, spare);
    return { client: spare.client, ready: spare.ready };
  }

  function close() {
    closed = true;
    for (const who of [...spares.keys()]) drop(who);
    return Promise.all([...leaving]);
  }
  return { prime, take, drop, close, get size() { return spares.size; } };
}

module.exports = { createStandby, NOBODY };
