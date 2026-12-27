'use strict';
// Windows 上三家命令行程序的自动更新：节点空闲时每 6 小时查一次，节奏在 agy-update.js。
// 发布间隔中位数（12-21 查近 60 天）：Claude 24 小时、反重力 25 小时、Codex 45 小时。查得勤是为了新模型当天能用上，
//   查到不等于就换：大版本、大补丁、带新模型的马上换，小补丁攒着一起换（cli-worth.js）。
// Linux 执行机上程序归 root、节点改不了，由装机脚本装的 flow-cli-update.timer 更新（tools/worker/install.sh）。
// npm 装的和解压装的由这里换：npm 官方源取版本 → 下包核对 sha512 → 解开试跑 → 替换，换不成就原样放回。
//   官方源连不上时换国内镜像，镜像给的东西要过 npm 官方签名（npm-official.js）。
//   不用 claude update：npm 装在某个目录里的它认成全局安装，新版装去全局，再把原来的 exe 改名，
//   原位置就没程序了，还报成功（12-21 用 2.1.334 真跑）。codex update 直接跑 exe 时认不出装法。
// 官方安装脚本装的（~/.local/bin）用它自带的 update；认不出的装法不动。
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { keeper } = require('./agy-update.js');
const { worth, newer } = require('./cli-worth.js');
const npm = require('./npm-official.js');

const { TRIPLE } = require('../remote/cli-bins.js');
const REGISTRY = npm.OFFICIAL;
const system = name => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const versionOf = text => (String(text).match(/\d+\.\d+\.\d+/) || [])[0] || '';
function packageName(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name; } catch { return ''; }
}
async function tryVersion(exe, opts, run) {
  try {
    const r = await run(exe, ['--version'], { ...opts, timeout: 60e3 });
    return r.code === 0 ? versionOf(r.stdout) : '';
  } catch (e) { if (opts.signal?.aborted) throw e; return ''; }
}
// 更新到一半节点可能被直接结束（关回环就是整树结束）：先写到旁边再改名，不留半个文件
async function copyOver(from, to) {
  await fsp.copyFile(from, to + '.vpsc-new');
  await fsp.rename(to + '.vpsc-new', to);
}
// 程序不在原位：等一会儿再看，另一个回环可能正好换到一半；还不在才算上次断在了半路
async function gone(file, settle = 5000) {
  if (fs.existsSync(file)) return false;
  await new Promise(r => setTimeout(r, settle));
  return !fs.existsSync(file);
}
// 上次断在半路留下的下载目录，一天以上的清掉（新的可能是另一个回环正在用）
async function sweep(home) {
  for (const f of await fsp.readdir(home)) {
    if (!/^\.vpsc-update-\w{6}$/.test(f)) continue;
    const dir = path.join(home, f), stat = await fsp.stat(dir).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > 864e5) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
const result = text => ({ code: 0, stdout: Buffer.from(text), stderr: Buffer.alloc(0) });

// 系统自带的 curl 认代理环境变量，和执行者走同一个出口
async function curl(url, opts, run, more = []) {
  const r = await run(system('curl.exe'), ['-fsSL', '--proto', '=https', '--proto-redir', '=https', ...more, url], opts);
  if (r.code !== 0) throw Error('下载失败');
  return r.stdout.toString();
}
// 小补丁要不要先攒着：要攒就返回给 keeper 记下的结果，last 是上次记的
async function hold(id, cur, latest, opts, run, { last, now = Date.now() } = {}) {
  const since = last?.cur === cur ? last.since : now;
  const get = (url, bytes) => curl(url, opts, run, ['--max-time', '60', '-A', 'flow-cli-update', ...(bytes ? ['-r', '0-' + (bytes - 1)] : [])]);
  return (await worth(id, cur, latest, { get, since, now })).go ? null : { ...result(''), wait: { cur, since, latest } };
}
// 用程序自带的 update 换；查不到最新版本时照旧直接跑它
async function selfUpdate(id, source, exe, opts, run, plan) {
  let latest = '';
  try { latest = JSON.parse(await curl(source, opts, run, ['--max-time', '60'])).version; } catch { /* 见上 */ }
  if (/^\d+\.\d+\.\d+$/.test(latest)) {
    const cur = await tryVersion(exe, opts, run);
    if (cur && !newer(latest, cur)) return result('already on the latest ' + cur);
    const wait = await hold(id, cur, latest, opts, run, plan);
    if (wait) return wait;
  }
  return run(exe, ['update'], opts);
}
const AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_';
const updateAgy = (exe, opts, run, plan) => selfUpdate('agy', AGY + (process.arch === 'arm64' ? 'arm64' : 'amd64') + '.json', exe, opts, run, plan);

const QUICK = ['--max-time', '60'];
const mirrored = (name, version, opts, run) => npm.lookup(name, version, { registries: [npm.MIRROR], getJson: async (url) => JSON.parse(await curl(url, opts, run, QUICK)) });
async function latest(name, opts, run) {
  try { return JSON.parse(await curl(REGISTRY + name + '/latest', opts, run, QUICK)).version; }
  catch (e) { if (opts.signal?.aborted) throw e; return (await mirrored(name, 'latest', opts, run).catch(() => { throw e; })).version; }
}
// 下一个 npm 包到 stage/<into>，核对后解开，返回包目录
async function fetchPackage(name, version, stage, into, opts, run) {
  const info = async () => {
    const { dist } = JSON.parse(await curl(REGISTRY + name + '/' + version, opts, run, QUICK));
    if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(dist?.integrity) || !String(dist.tarball).startsWith(REGISTRY + name + '/-/')) throw Error('包信息无效');
    return dist;
  };
  const out = path.join(stage, into), tgz = out + '.tgz';
  await fsp.mkdir(out);
  const take = async ({ tarball, integrity }) => {
    await curl(tarball, opts, run, ['--connect-timeout', '20', '--speed-limit', '20480', '--speed-time', '60', '-o', tgz]);
    const hash = crypto.createHash('sha512');
    await pipeline(fs.createReadStream(tgz), hash);
    if ('sha512-' + hash.digest('base64') !== integrity) throw Error('包校验不符');
  };
  try { await take(await info()); } catch (e) {
    if (opts.signal?.aborted) throw e;
    const m = await mirrored(name, version, opts, run).catch(() => { throw e; });
    await take({ tarball: m.urls[0], integrity: 'sha512-' + m.sha512 });
  }
  if ((await run(system('tar.exe'), ['-xf', tgz, '-C', out], opts)).code !== 0) throw Error('解包失败');
  await fsp.rm(tgz, { force: true });
  return path.join(out, 'package');
}
// 查版本、下包、试跑、替换、再试跑。fetch(version, stage) 返回新程序位置；swap(stage) 换上并返回退回用的函数
async function replace(id, exe, name, home, opts, run, plan, { fetch, swap }) {
  const current = await tryVersion(exe, opts, run), version = await latest(name, opts, run);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('版本号无效');
  if (current && !newer(version, current)) return result('already on the latest ' + current);
  const wait = await hold(id, current, version, opts, run, plan);
  if (wait) return wait;
  const stage = await fsp.mkdtemp(path.join(home, '.vpsc-update-'));
  try {
    if (await tryVersion(await fetch(version, stage), opts, run) !== version) throw Error('新版不能运行');
    const undo = await swap(stage);
    if (await tryVersion(exe, opts, run) !== version) { await undo(); throw Error('换上后不能运行，已退回'); }
    return result(version);
  } finally { await fsp.rm(stage, { recursive: true, force: true }).catch(() => {}); }
}

// Codex 的平台包：<目录>/vendor/<平台>/bin/codex.exe，npm 装的和解压装的都是这个样子
function codexRoot(exe, arch = process.arch) {
  const root = path.resolve(exe, '..', '..', '..', '..');
  return same(path.join(root, 'vendor', TRIPLE[arch] || '?', 'bin', 'codex.exe'), exe) && packageName(root) === '@openai/codex' ? root : null;
}
async function updateCodex(exe, opts, run, { arch = process.arch, settle, ...plan } = {}) {
  const root = codexRoot(exe, arch);
  if (!root) return { unknown: true };
  const previous = path.join(root, '_previous'), vendor = path.join(root, 'vendor'), meta = path.join(root, 'package.json');
  let fresh;
  const undo = async () => {
    await fsp.rm(vendor, { recursive: true, force: true });
    await fsp.rename(path.join(previous, 'vendor'), vendor);
    await copyOver(path.join(previous, 'package.json'), meta);
  };
  // 上次断在两次改名之间：_previous 里是唯一能用的一份，先搬回来，不然下面会把它当旧备份删掉
  if (fs.existsSync(path.join(previous, 'vendor')) && await gone(vendor, settle)) await undo();
  await sweep(root);
  return replace('codex', exe, '@openai/codex', root, opts, run, plan, {
    async fetch(version, stage) {
      fresh = await fetchPackage('@openai/codex', `${version}-win32-${arch}`, stage, 'codex', opts, run);
      return path.join(fresh, path.relative(root, exe));
    },
    async swap() {
      await fsp.rm(previous, { recursive: true, force: true });
      await fsp.mkdir(previous);
      await fsp.copyFile(meta, path.join(previous, 'package.json'));
      // 有 Codex 在跑时 Windows 不让挪目录，在这一步就失败，什么都没动
      await fsp.rename(vendor, path.join(previous, 'vendor'));
      try {
        await fsp.rename(path.join(fresh, 'vendor'), vendor);
        await copyOver(path.join(fresh, 'package.json'), meta);
      } catch (e) { await undo(); throw e; }
      return undo;
    },
  });
}

// npm 装的 Claude：<node_modules>/@anthropic-ai/claude-code/bin/claude.exe，返回包目录
function claudeRoot(exe) {
  const root = path.resolve(exe, '..', '..');
  return path.basename(exe).toLowerCase() === 'claude.exe' && path.basename(path.dirname(exe)).toLowerCase() === 'bin' &&
    packageName(root) === '@anthropic-ai/claude-code' ? root : null;
}
const OLD = /^claude\.exe\.vpsc-old-\d+$/;
async function updateClaude(exe, opts, run, { arch = process.arch, home = os.homedir(), settle, ...plan } = {}) {
  const name = '@anthropic-ai/claude-code';
  if (same(exe, path.join(home, '.local', 'bin', 'claude.exe'))) return selfUpdate('claude', REGISTRY + name + '/latest', exe, opts, run, plan);
  const root = claudeRoot(exe);
  if (!root) return { unknown: true };
  const bin = path.dirname(exe);
  const olds = (await fsp.readdir(bin)).filter(f => OLD.test(f)).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  // 上次断在两次改名之间：最近换下来的就是唯一能用的一份，改回原名
  if (olds.length && await gone(exe, settle)) await fsp.rename(path.join(bin, olds.pop()), exe);
  // 现在这份能跑才清以前换下来的；旧程序当时可能还在跑，删不掉就下次再删
  if (olds.length && await tryVersion(exe, opts, run)) for (const f of olds) await fsp.rm(path.join(bin, f), { force: true }).catch(() => {});
  await sweep(root);
  let wrapper, native;
  return replace('claude', exe, name, root, opts, run, plan, {
    async fetch(version, stage) {
      wrapper = await fetchPackage(name, version, stage, 'wrapper', opts, run);
      native = path.join(await fetchPackage(`${name}-win32-${arch}`, version, stage, 'native', opts, run), 'claude.exe');
      return native;
    },
    async swap(stage) {
      const old = exe + '.vpsc-old-' + Date.now(), meta = path.join(root, 'package.json'), keep = path.join(stage, 'old-package.json');
      await fsp.copyFile(meta, keep);
      // Windows 允许给正在跑的程序改名，在跑的会话不受影响
      await fsp.rename(exe, old);
      const undo = async () => {
        await fsp.rm(exe, { force: true });
        await fsp.rename(old, exe);
        await copyOver(keep, meta);
      };
      try {
        await fsp.rename(native, exe);
        await copyOver(path.join(wrapper, 'package.json'), meta);
      } catch (e) { await undo(); throw e; }
      return undo;
    },
  });
}

// 每家一份节奏记录，依次跑，不同时占网络和磁盘。of(id) 给出这家的程序位置和环境
function keepers({ of, platform = process.platform, ...common }) {
  const list = (platform === 'win32' ? [
    { id: 'agy', update: updateAgy },
    { id: 'claude', name: 'Claude Code ', file: 'claude-update.json', update: updateClaude },
    { id: 'codex', name: 'Codex ', file: 'codex-update.json', update: updateCodex },
  ] : [{ id: 'agy' }]).map(({ id, ...own }) => keeper({ ...common, ...own, ...of(id) }));
  let busy = false;
  return { async tick() {
    if (busy) return;
    busy = true;
    try { for (const k of list) await k.tick(); } finally { busy = false; }
  } };
}

module.exports = { keepers, updateAgy, updateClaude, updateCodex, codexRoot, claudeRoot };
