'use strict';
// 反重力的自动更新在每次启动时都关掉（remote/platform/account-cli.js AGY_NO_UPDATE：它的后台进程在 Windows 上会闪控制台窗口）。
// 改由节点自己在没有任务时隐藏运行 agy update，每 6 小时查一次，失败 1 小时后重试，版本不会一直停在旧的。
const path = require('path');
const { readJson, writeJson } = require('../remote/jsonfile.js');

const EVERY = 6 * 3600e3, RETRY = 3600e3;

// Claude、Codex 也用这套节奏（见 cli-update.js），各传自己的 name / file / update；小补丁先攒着时 update 返回 wait，记下来下次接着算
const selfUpdate = (exe, opts, run) => run(exe, ['update'], opts);
function keeper({ dir, bin, env, idle, run, log, signal, now = Date.now, name = '反重力', file: record = 'agy-update.json', update = selfUpdate }) {
  const file = path.join(dir, record);
  let busy = false;
  async function tick() {
    if (busy || signal?.aborted) return;
    const exe = bin();
    if (!exe || !idle()) return;
    const last = readJson(file, {});
    if (now() < (last.next || 0)) return;
    busy = true;
    let ok = false, text = '', wait = last.wait;
    try {
      const r = await update(exe, { cwd: dir, env: env(), signal, timeout: 10 * 60e3, limit: 1 << 20 }, run, { last: last.wait, now: now() });
      if (r.unknown) return writeJson(file, { at: now(), next: now() + EVERY, unknown: true }); // 认不出的装法，不动
      ok = r.code === 0;
      if (ok) wait = r.wait;
      text = r.stdout.toString() + r.stderr.toString();
    } catch { /* 超时、取消或启动失败，一律按失败稍后重试。 */ }
    finally { busy = false; }
    if (signal?.aborted) return;
    writeJson(file, { at: now(), next: now() + (ok ? EVERY : RETRY), ok, ...(wait && { wait }) });
    if (ok && wait) return;
    // 只记结果和版本号，不转贴它的输出。
    const version = (text.match(/\d+\.\d+\.\d+/g) || []).pop();
    if (!ok) log(name + '更新失败，1 小时后重试');
    else if (!/already on the latest|is up to date/i.test(text)) log(name + '已更新' + (version ? '到 ' + version : ''));
  }
  return { tick };
}

module.exports = { keeper, EVERY, RETRY };
