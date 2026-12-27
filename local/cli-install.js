'use strict';
// AI 账号页「一键安装」Claude / Codex / 反重力（只在本机回环 Windows 上）。给第一次用的人：不用 Node.js、不用管理员、不开终端，国内不用代理就能装 Claude 和 Codex。
//   以前跑的是官方脚本（irm https://claude.ai/install.ps1），国内多半连不上，连上了也没有进度、断了要重来。
//   Claude、Codex：两家都把同一个程序发在 npm 上，从国内镜像下（不通再试 npm 官方源），官方签名 + 哈希都对上才装（npm-official.js）。
//   反重力：只有 Google 的服务器上有。先走电脑上开着的系统代理，再直连；都不通就请用户填一个代理地址，只在这次安装里用，不存盘。
//   下载器和语音、OpenCode 同一个（voice-packs.js）：有进度、能暂停、断了接着下。
// 装到哪：cli-bins.js ownHome。装好的目录和 npm 装的一模一样，之后由 cli-update.js 自动更新。不改系统 PATH，回环按完整路径调用。
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const cliBins = require('../remote/cli-bins.js');
const { packs } = require('./voice-packs.js');
const npm = require('./npm-official.js');
const { proxyFetch } = require('./proxy-fetch.js');

// 三家的差别都在这张表里：rough 还没问到准确大小时先显示的下载量，disk 装的时候要的空间（MB），plan 问清楚下哪个版本、哪几个文件，
// google：只有 Google 有，先走系统代理，连不上就请用户填代理；single：只有一个程序文件，先下到节点目录再放过去（另两家整个包目录就是装好的样子）
const TOOLS = {
  claude: { name: 'Claude', rough: 170e6, disk: 500, async plan({ npmFind, tgz, arch }) {
    const wrapper = await npmFind('@anthropic-ai/claude-code', 'latest'), { version } = wrapper;
    const native = await npmFind('@anthropic-ai/claude-code-win32-' + arch, version);
    return { version, parts: [await tgz(wrapper, { file: `claude-${version}-meta.tgz`, keep: ['package.json'] }),
      await tgz(native, { file: `claude-${version}-${arch}.tgz`, keep: ['claude.exe'], into: 'bin' })] };
  } },
  codex: { name: 'Codex', rough: 173e6, disk: 500, async plan({ npmFind, tgz, arch }) {
    const { version } = await npmFind('@openai/codex', 'latest'), m = await npmFind('@openai/codex', `${version}-win32-${arch}`);
    return { version, parts: [await tgz(m, { file: `codex-${version}-${arch}.tgz` })] };
  } },
  agy: { name: '反重力', rough: 335e6, disk: 700, google: true, single: 'agy.exe', async plan({ getJson, sizeOf, split, arch }) {
    const m = await getJson(AGY + (arch === 'arm64' ? 'arm64' : 'amd64') + '.json');
    if (!/^\d+\.\d+\.\d+$/.test(m?.version) || !/^[a-f0-9]{128}$/i.test(m.sha512) || !/^https:\/\/storage\.googleapis\.com\/antigravity-public\//.test(m.url)) throw shown('反重力官方的版本信息认不出来，请用下面的办法自己装');
    return { version: m.version, parts: [{ file: `agy-${m.version}.exe`, to: 'agy.exe', kind: 'file', split, urls: [m.url], size: await sizeOf([m.url]), sha512: Buffer.from(m.sha512, 'hex').toString('base64') }] };
  } },
};
const AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_';
const BUSY = ['resolving', 'queued', 'downloading', 'unpacking', 'checking'];
// 两个源都慢（家里宽带本来就只有这么快）时回到第一个源慢慢下完；低于 200 KB/s 才算慢
const NET = { minBps: 200 << 10 };

const systemTar = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const exec = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 600000 }, (e) => (e ? reject(Error('解包失败')) : resolve()));
});
// 系统自带的 tar 边读边写；三百多 MB 的程序不整个读进内存。npm 包最外层固定是 package/
const unpacker = (tar = systemTar(), run = exec) => async ({ src, out, keep }) => {
  await fs.promises.mkdir(out, { recursive: true });
  await run(tar, ['-xf', src, '-C', out, '--strip-components', '1', ...(keep || []).map((k) => 'package/' + k)]);
};
const loopback = (proxy) => { try { const u = new URL(proxy); return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username ? proxy : ''; } catch { return ''; } };
// 新手常只填 127.0.0.1:7897
function cleanProxy(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const url = /^[a-z][\w+.-]*:\/\//i.test(s) ? s : 'http://' + s;
  if (!/:\d{1,5}\/?$/.test(url) || !require('./node-config.js').validProxyUrl(url)) throw Error('代理地址不对，照这个样子填：http://127.0.0.1:7897');
  return url;
}
function explain(id, e) {
  if (e.code === 'ENOSPC') return `硬盘空间不够，${TOOLS[id].name} 要占大约 ${TOOLS[id].disk} MB，清理一下再点「重试」`;
  if (['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) return '写不进安装文件夹，可能被杀毒软件拦下或文件正被占用。关掉正在用的 ' + TOOLS[id].name + ' 窗口再点「重试」';
  return e.shown ? e.message : `下载没成功（${e.message}）。检查网络后点「重试」，已经下好的部分会接着用`;
}
const shown = (message, more) => Object.assign(Error(message), { shown: true, ...more });

// check(id, exe) 真跑一次程序；sysProxy() 电脑的系统代理；own(id) 节点设置里给这家填的代理
function installer(dir, { check, onReady = () => {}, sysProxy = () => '', own = () => '', route = (p) => proxyFetch(p), unpack = unpacker(), where = {},
  plat = process.platform, arch = process.arch, net = {}, split = { n: 8 }, keys, jsonMs = 12000, log = () => {} } = {}) {
  const jobs = {};
  const supported = plat === 'win32' && ['x64', 'arm64'].includes(arch);
  const at = { ...where, arch }, exeOf = (id) => cliBins.ownExe(id, at), dlDir = path.join(dir, 'tools', 'dl');

  async function sizeOf(urls, get, signal) {
    for (const url of urls) try {
      const r = await get(url, { headers: { range: 'bytes=0-0' }, signal: AbortSignal.any([signal, AbortSignal.timeout(jsonMs)]) });
      await r.body?.cancel?.();
      const n = Number(/\/(\d+)$/.exec(r.headers.get('content-range') || '')?.[1]);
      if (n > 0) return n;
    } catch { signal.throwIfAborted(); }
    throw Error('问不到安装包大小');
  }
  // 问清楚下哪个版本、哪几个文件
  async function plan(id, get, signal) {
    const getJson = async (url) => {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(jsonMs)]), r = await get(url, { signal: limit });
      if (!r.ok) { await r.body?.cancel?.(); throw Error('HTTP ' + r.status); }
      const parts = []; let n = 0;
      for await (const c of r.body) { n += c.length; if (n > 4 << 20) throw Error('返回内容太大'); parts.push(Buffer.from(c)); }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    };
    const ask = (urls) => sizeOf(urls, get, signal);
    // 镜像慢就换官方源，官方源也慢再回镜像下完（最后一个地址不会因为慢被换掉）
    const tgz = async (m, more) => ({ kind: 'tgz', urls: [...m.urls, m.urls[0]], sha512: m.sha512, size: m.size || await ask(m.urls), ...more });
    return TOOLS[id].plan({ getJson, tgz, sizeOf: ask, split, arch, npmFind: (name, v) => npm.lookup(name, v, { getJson, ...(keys && { keys }) }) });
  }
  // 依次试几条网络，用第一条能问到版本信息的
  async function reach(id, s) {
    const auto = [...new Set([loopback(own(id)), sysProxy()].filter(Boolean))];
    const { google } = TOOLS[id], ways = s.proxy ? [s.proxy] : google ? [...auto, ''] : ['', ...auto];
    let last;
    for (const p of ways) {
      const get = route(p);
      try { return { get, ...await plan(id, get, s.ctl.signal) }; } catch (e) { s.ctl.signal.throwIfAborted(); if (e.shown) throw e; last = e; log(`install ${id}: ${e.message}`); }
    }
    if (google) throw shown(s.proxy ? '用这个代理还是连不上 Google 的下载服务器。确认代理软件开着、端口没填错，再试一次' : '连不上 Google 的下载服务器。反重力只能从 Google 下载，国内要先打开代理软件', { needProxy: true });
    throw shown(/签名/.test(last.message) ? '下载源给的安装包信息没通过官方签名核对，没有安装。换个网络再试' : '国内镜像和官方源都没连上，检查网络后点「重试」');
  }
  async function work(id, s) {
    const exe = exeOf(id);
    if (cliBins.isFile(exe)) { // 以前装过：能用就不重下
      s.state = 'checking';
      if (await check(id, exe)) return;
      s.state = 'resolving';
    }
    const { get, version, parts } = await reach(id, s);
    s.version = version;
    // 换了版本：上次没下完的旧文件用不上了
    const keep = parts.flatMap((p) => ['', ...(p.split ? ['.split', '.split.json'] : ['.part'])].map((x) => p.file + x));
    for (const f of await fs.promises.readdir(dlDir).catch(() => [])) if (f.startsWith(id + '-') && !keep.includes(f)) await fs.promises.rm(path.join(dlDir, f), { force: true });
    const { name, google, single } = TOOLS[id], home = single ? path.join(dir, 'tools', id) : cliBins.ownHome(id, at), key = path.basename(home);
    const P = s.packs = packs({ root: path.dirname(home), dlDir, cat: { [key]: { label: name, parts } }, fetchImpl: get, unpack, log, net: { ...NET, ...net } });
    s.key = key;
    if (P.has(key)) await fs.promises.rm(path.join(home, '.ok'), { force: true }); // 记着装过，程序却没了或跑不起来（常见是被杀毒软件删了）：重新装
    s.ctl.signal.throwIfAborted();
    await P.download([key]);
    const v = P.view()[key];
    if (v.state === 'paused') return s.ctl.abort();
    if (v.state !== 'ready') throw google && !/校验|空间|ENOSPC/.test(v.err) ? Object.assign(Error(v.err), { needProxy: true }) : Object.assign(Error(v.err), { code: /^(E[A-Z]+):/.exec(v.err)?.[1] });
    if (single) {
      await fs.promises.mkdir(path.dirname(exe), { recursive: true });
      await fs.promises.copyFile(path.join(home, single), exe + '.vpsc-new');
      await fs.promises.rename(exe + '.vpsc-new', exe);
      await fs.promises.rm(home, { recursive: true, force: true });
    }
    s.state = 'checking';
    if (!await check(id, exe)) throw shown(`${name} 下载好了，但打不开。常见原因是杀毒软件拦下了它：放行 ${exe} 后点「重试」`);
  }
  function view(id) {
    const s = jobs[id];
    if (!supported) return { supported: false, state: 'unsupported' };
    if (!s) return { supported: true, state: 'none', got: 0, size: TOOLS[id].rough, version: '', err: '' };
    const d = s.packs?.view()[s.key], live = s.state !== 'resolving' || !d ? s.state : d.state === 'ready' ? 'checking' : BUSY.includes(d.state) ? d.state : s.state; // 下好到放好之间也算收尾
    const state = live === 'ready' && !cliBins.isFile(exeOf(id)) ? 'none' : live, size = d?.size || TOOLS[id].rough;
    return { supported: true, state, got: Math.min(d?.got || 0, size), size, version: s.version || '', err: state === 'error' ? s.err : '', ...(s.needProxy && state === 'error' && { needProxy: true }) };
  }
  function start(id, { proxy } = {}) {
    if (!Object.hasOwn(TOOLS, id)) throw Error('这一家不能一键安装');
    if (!supported) throw Error('一键安装只支持 Windows，请按官方说明安装');
    if (jobs[id] && BUSY.includes(view(id).state)) return view(id);
    const s = jobs[id] = { state: 'resolving', ctl: new AbortController(), proxy: proxy === undefined ? jobs[id]?.proxy || '' : cleanProxy(proxy) };
    s.done = work(id, s).then(() => { s.state = s.ctl.signal.aborted ? 'paused' : 'ready'; }, (e) => {
      if (s.ctl.signal.aborted) { s.state = 'paused'; return; }
      s.state = 'error'; s.err = explain(id, e); s.needProxy = e.needProxy === true;
      log(`install ${id}: ${e.message}`);
    }).then(() => { if (s.state === 'ready') onReady(id); });
    return view(id);
  }
  async function cancel(id) {
    const s = jobs[id];
    if (s && ['resolving', 'queued', 'downloading'].includes(view(id).state)) { s.packs?.cancel(); s.ctl.abort(); await s.done; }
    return view(id);
  }
  return { start, cancel, view, views: () => Object.fromEntries(Object.keys(TOOLS).map((id) => [id, view(id)])), idle: (id) => jobs[id]?.done };
}

module.exports = { installer, unpacker, cleanProxy };
