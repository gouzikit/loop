#!/usr/bin/env node
'use strict';
// W4：把工具目录每天的刷新从旧 VPS 挪到本机回环（12-21 用户定：只本机、3 点起补跑、到期前从 VPS 直接拉、新建只读细粒度令牌）。
//   node tools/catalog-maintainer.js status        看这台回环现在是维护者还是跟随者、刷新状态到哪天
//   node tools/catalog-maintainer.js pull          从旧 VPS 拉维护者那边的目录状态（本机同名文件先挪进备份目录）
//   node tools/catalog-maintainer.js on [--fresh]  从标准输入读细粒度令牌，写 tools-maintainer.json；重启回环生效
//   node tools/catalog-maintainer.js off           关掉（开关文件改名留底，不删）；重启回环生效
// 都可加 --dir <控制目录>，默认是本机回环的 %APPDATA%\VPSCLoop\control（隔离实例测试时指到别处）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { parseArgs } = require('util');
const maintainer = require('../remote/tools-maintainer.js');
const { validateSnapshot, liveName, historyName } = require('../remote/tools-directory.js');
const { loopBrand } = require('../remote/features.js');
const { sshEnv } = require('../remote/platform/ssh-env.js');

// 维护者那边要搬的：成品目录、变更历史、头像、翻译缓存、刷新状态（候选 / 冷却 / 发现游标 / 当天日期）、网络条件请求缓存，
// 以及 VPS 上目前没有、但有了也属于维护者的下架原因 / 已看签名 / 自家条目 / 提名 / 上报
const PULL = [liveName, historyName, 'tools-catalog-icons.json', 'tools-catalog-translations.json', 'tools-refresh-state.json', 'tools-refresh-cache',
  'tools-catalog-overrides.json', 'tools-catalog-reviews.json', 'tools-catalog-own.json', 'tools-node-own.json', 'tools-nominations.json', 'tools-reports.json'];
// 跟随者自己的缓存：切成维护者以后用不上，挪进备份目录免得和拉来的混在一起
const FOLLOWER = ['tools-catalog-changes.json', 'tools-nominations-upstream.json', 'tools-own-recheck.json'];
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');

function controlDir(dir) {
  if (dir) return path.resolve(dir);
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, loopBrand.data, 'control');
}
const flowDir = control => path.join(control, 'flow');
const exists = p => { try { fs.lstatSync(p); return true; } catch { return false; } };

function status(control) {
  const flow = flowDir(control);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(path.join(flow, 'tools-refresh-state.json'), 'utf8')); } catch { /* 没有 */ }
  let live = null;
  try { live = JSON.parse(fs.readFileSync(path.join(flow, liveName), 'utf8')); } catch { /* 没有 */ }
  let token = '没开';
  if (maintainer.enabled(control)) {
    try { token = maintainer.token(control) ? '已填（细粒度）' : '没填，GitHub 每小时只有 60 次'; } catch (e) { token = '读不出：' + e.message; }
  }
  console.log('控制目录：' + control);
  console.log('目录角色：' + (maintainer.enabled(control) ? '维护者（自己每天刷新）' : '跟随者（跟上游或用内置目录）'));
  console.log('专用令牌：' + token);
  console.log('线上目录：' + (live ? `${live.items?.length ?? '?'} 条，更新于 ${live.updatedAt || '?'}${live.upstream ? '，从上游拉的 ' + live.upstream : ''}` : '没有'));
  console.log('刷新状态：' + (state.date ? `上次跑完 ${state.date}，候选 ${(state.pending || []).length}，冷却 ${Object.keys(state.rejected || {}).length}` : '没有（还没当过维护者，也没从 VPS 拉过）'));
}

function sshArgs() {
  const conn = require('./vps-conn.js');
  // bw 的主机配置里有 LocalForward 6080 + ExitOnForwardFailure；这里只拉文件，不要任何转发
  return { bin: conn.SSH_BIN, args: [...conn.common, '-o', 'ClearAllForwardings=yes', '-p', conn.PORT, conn.target], target: conn.target };
}

async function pull(control, { force = false } = {}) {
  const flow = flowDir(control);
  if (!exists(flow)) throw Error('没有 ' + flow + '：先启动一次回环');
  if (maintainer.enabled(control) && !force) throw Error('这台已经是维护者了，再拉会盖掉本机刷新出来的状态；确实要拉加 --force');
  const staging = path.join(flow, '.w4-pull-' + stamp());
  fs.mkdirSync(staging);
  const tgz = path.join(staging, 'pull.tgz');
  const { bin, args, target } = sshArgs();
  // 远端只打包白名单里存在的那些；名字是写死的常量，不拼用户输入
  const remote = 'cd ~/.config/vpsc/flow && set -- && for n in ' + PULL.join(' ') + '; do [ -e "$n" ] && set -- "$@" "$n"; done; ' +
    '[ $# -gt 0 ] || { echo "VPS 上没有目录状态" >&2; exit 3; }; tar czf - "$@"';
  console.log('从 ' + target + ' 拉目录状态…');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tgz);
    const child = spawn(bin, [...args, remote], { stdio: ['ignore', 'pipe', 'inherit'], env: sshEnv() });
    child.stdout.pipe(out);
    child.on('error', reject);
    child.on('close', code => out.end(() => code === 0 ? resolve() : reject(Error('ssh 退出码 ' + code))));
  });
  const x = spawnSync('tar', ['-xzf', 'pull.tgz'], { cwd: staging, stdio: 'inherit' });
  if (x.status !== 0) throw Error('解包失败');
  fs.rmSync(tgz);
  const got = fs.readdirSync(staging);
  // 核对：线上目录要能按读取时同一套规则读回来，其余 JSON 至少要解析得了；不过关就整个不换
  if (!got.includes(liveName) || !got.includes('tools-refresh-state.json')) throw Error('拉回来的缺线上目录或刷新状态，没换：' + staging);
  const live = validateSnapshot(JSON.parse(fs.readFileSync(path.join(staging, liveName), 'utf8')));
  for (const n of got.filter(n => n.endsWith('.json'))) JSON.parse(fs.readFileSync(path.join(staging, n), 'utf8'));
  // 本机现有的同名文件和跟随者缓存整体挪进备份目录（不删），再把拉来的挪进去
  const backup = path.join(flow, 'tools-follower-backup-' + stamp());
  fs.mkdirSync(backup);
  for (const n of [...PULL, ...FOLLOWER]) if (exists(path.join(flow, n))) fs.renameSync(path.join(flow, n), path.join(backup, n));
  for (const n of got) fs.renameSync(path.join(staging, n), path.join(flow, n));
  fs.rmdirSync(staging);
  console.log(`已换：${got.join('、')}`);
  console.log(`线上目录 ${live.items.length} 条，更新于 ${live.updatedAt}；本机原来的挪到 ${backup}`);
}

function readSecret(prompt) {
  return new Promise(resolve => {
    const input = process.stdin;
    if (!input.isTTY) {
      let s = '';
      input.setEncoding('utf8');
      input.on('data', d => { s += d; });
      input.on('end', () => resolve(s.trim()));
      return;
    }
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.setEncoding('utf8');
    let s = '';
    const onData = ch => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { input.setRawMode(false); input.pause(); input.off('data', onData); process.stderr.write('\n'); return resolve(s.trim()); }
        if (c === '\u0003') { process.stderr.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1); else s += c;
      }
    };
    input.on('data', onData);
    input.resume();
  });
}

async function on(control, { fresh = false } = {}) {
  if (!exists(control)) throw Error('没有控制目录 ' + control);
  if (!fresh && !exists(path.join(flowDir(control), 'tools-refresh-state.json')))
    throw Error('本机还没有维护者的刷新状态：先 pull 从 VPS 拉过来；确实要从零开始加 --fresh');
  const token = await readSecret('粘贴细粒度令牌（github_pat_ 开头，不显示）：');
  if (!maintainer.PAT_FORMAT.test(token)) throw Error('只收细粒度令牌（github_pat_ 开头）');
  // 先试一下令牌能用：认证过的额度应该是每小时 5000
  const rateUrl = 'https://api.github.com/rate_limit';
  const r = await fetch(rateUrl, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'vpsc-tools' }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw Error('GitHub 不认这个令牌（过期或填错了）');
  const limit = r.ok ? (await r.json()).resources?.core?.limit : 0;
  if (!(limit >= 5000)) throw Error('令牌试用没过：HTTP ' + r.status + (limit ? '，额度 ' + limit : ''));
  maintainer.save(control, token);
  console.log('已开：' + path.join(control, maintainer.FILE) + '（额度 ' + limit + '/小时）。重启回环生效；之后在回环「插件」页把试跑机器指定成 exec-la。');
}

function off(control) {
  const file = path.join(control, maintainer.FILE);
  if (!exists(file)) return console.log('本来就没开');
  const kept = file + '.off-' + stamp();
  fs.renameSync(file, kept);
  console.log('已关，开关文件留在 ' + kept + '。重启回环后回到跟随者。');
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, fresh: { type: 'boolean' }, force: { type: 'boolean' } } });
  const control = controlDir(values.dir);
  const cmd = positionals[0] || 'status';
  if (cmd === 'status') return status(control);
  if (cmd === 'pull') return pull(control, { force: values.force });
  if (cmd === 'on') return on(control, { fresh: values.fresh });
  if (cmd === 'off') return off(control);
  throw Error('不认识的命令：' + cmd + '（status / pull / on / off）');
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { PULL, FOLLOWER, controlDir };
