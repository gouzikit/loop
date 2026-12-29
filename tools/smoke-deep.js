#!/usr/bin/env node
'use strict';
// 安装升级深测：普通发版的升级实测（smoke-upgrade.js，约 2 分钟）之外，把容易出事、又不必每版都查的几种情况真走一遍。
//   node tools/smoke-deep.js --need <上一版标签> <这一版标签>    这一版要不要跑：要就打印原因，不要就什么都不打印
//   node tools/smoke-deep.js first <放新版产物的目录>            新电脑：装正式安装包 → 点「一键安装」装齐三家 → 重开还认得
//   node tools/smoke-deep.js old <目录> <老安装包.exe>           隔了很多版的老用户：点更新直接升上来
//   node tools/smoke-deep.js busy <目录> <上一版安装包.exe>      任务正跑着就更新：消息不丢、旧任务不留着跑、还能接着发
//   node tools/smoke-deep.js user <目录> <上一版安装包.exe>      换成不是管理员的普通账户，走一遍 old
// 什么时候跑（.github/workflows/deep.yml）：发版时动过安装、更新相关的文件才跑，跑了就必须过；每 10 版兜底跑一次；平时可以手动点。
// 只许在 GitHub 的一次性机器上跑，开发机上直接拒绝（smoke-upgrade.js bench）。
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawnSync } = require('child_process');
const { bench, wait } = require('./smoke-upgrade.js');

// ---- 要不要跑 ----
// 只放「改坏了用户会装不上、升不了、开不了」的文件。放宽了就会每版都跑，拖慢发版。
const RISKY = [/^product\/(?:installer\.nsi|(?:launcher|window)\/(?:src\/|build\.rs$|Cargo\.)|update\.json$|update-pubkey\.pem$)/,
  /^local\/(?:update|edition|cli-install|split-get|npm-official|proxy-fetch|voice-packs)\.js$/, /^remote\/cli-bins\.js$/,
  /^tools\/(?:build-product|smoke-deep|smoke-upgrade)\.js$/, /^\.github\/workflows\/deep\.yml$/];
const EVERY = 10;
// files：这一版改过的文件；read(文件, 新的?)：取两版的内容。Cargo 文件每版都会改版本号，只改了版本号的不算
function need(files, from, to, read) {
  const bare = (f, isNew) => String(read(f, isNew)).replace(/\r\n/g, '\n').split(`"${isNew ? to : from}"`).join('""');
  const hit = files.filter((f) => RISKY.some((re) => re.test(f)) && !(/\/Cargo\.(?:toml|lock)$/.test(f) && bare(f, false) === bare(f, true)));
  if (hit.length) return '动过安装、更新相关的文件：' + hit.join('、');
  const batch = (v) => { const [a, b, c] = v.split('.').map(Number); return `${a}.${b}.${Math.floor(c / EVERY)}`; };
  return batch(from) !== batch(to) ? `每 ${EVERY} 版兜底跑一次` : '';
}
function needFromGit(prevTag, tag) {
  const git = (...args) => {
    const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw Error('git ' + args.join(' ') + '：' + r.stderr);
    return r.stdout;
  };
  const files = git('diff', '--name-only', '--no-renames', prevTag, tag).split('\n').filter(Boolean);
  const read = (f, isNew) => { try { return git('show', `${isNew ? tag : prevTag}:${f}`); } catch { return isNew ? '新' : '旧'; } }; // 新加或删掉的文件，算改了
  return need(files, prevTag.replace(/^v/, ''), tag.replace(/^v/, ''), read);
}

// ---- 几种情况 ----
/* eslint-disable no-undef -- 传给 run / until 的函数在回环的页面里跑，api、vps、nodeApi 是页面全局 */
const TOOLS = ['claude', 'codex', 'agy'];
const userPath = () => spawnSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], { encoding: 'utf8' }).stdout.trim();
// 轮询页面，直到 ok(结果) 为真
async function poll(what, ms, read, ok) {
  let seen;
  for (const end = Date.now() + ms; Date.now() < end; await wait(2000)) {
    try { seen = await read(); if (ok(seen)) return seen; } catch (e) { if (e.fatal) throw e; seen = e.message; }
  }
  throw Error(`${what}：等了 ${Math.round(ms / 1000)} 秒，最后看到 ${JSON.stringify(seen)?.slice(0, 800)}`);
}
// 本机代理：数一数经它连了几次，确认填的代理真的用上了
async function proxy() {
  const hosts = [], server = http.createServer((q, s) => { s.writeHead(405); s.end(); });
  server.on('connect', (req, sock, head) => {
    const [host, port] = req.url.split(':');
    hosts.push(host);
    const up = net.connect(Number(port), host, () => { sock.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(sock).pipe(up); });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()); sock.on('close', () => up.destroy()); up.on('close', () => sock.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { hosts, url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() };
}
const node = (b, cdp, body) => b.run(cdp, (x) => nodeApi(x), body);

// 三家都装好并认出来。Claude、Codex 点页面上的按钮；反重力带代理地址装，顺便查「填代理再装」
async function installAll(b, cdp) {
  const before = await poll('首次检测', 120000, () => node(b, cdp), (s) => TOOLS.every((id) => typeof s.checks?.[id]?.installed === 'boolean'));
  const had = TOOLS.filter((id) => before.checks[id].installed);
  if (had.length) throw Error('这台不是新电脑，已经装了 ' + had.join('、'));
  await b.until(cdp, () => Boolean(document.querySelector('[data-lp-nav="claude"]')), '「AI 账号」入口', 30000);
  await b.run(cdp, () => { document.querySelector('[data-lp-nav="claude"]').click(); });
  for (const id of ['claude', 'codex']) {
    await b.until(cdp, `() => Boolean(document.querySelector('[data-lpa="install"][data-tool="${id}"]'))`, id + ' 的一键安装按钮', 30000);
    await b.run(cdp, (x) => { document.querySelector(`[data-lpa="install"][data-tool="${x}"]`).click(); }, id);
  }
  const via = await proxy();
  try {
    await node(b, cdp, { action: 'install', executor: 'agy', proxy: via.url });
    const tries = {};
    await poll('一键安装', 9 * 60000, async () => {
      const dl = (await node(b, cdp)).installDl;
      // 下载站偶尔会断：和用户一样点重试，每家最多两次，再不行才算没过
      for (const id of TOOLS) if (dl[id].state === 'error') {
        if ((tries[id] = (tries[id] || 0) + 1) > 2) throw Object.assign(Error(`${id}：${dl[id].err}`), { fatal: true });
        console.log(`  ${id} 第 ${tries[id]} 次没成（${dl[id].err}），重试`);
        await node(b, cdp, { action: 'install', executor: id });
      }
      return dl;
    }, (dl) => TOOLS.every((id) => dl[id].state === 'ready'));
  } finally { via.close(); }
  if (!via.hosts.some((h) => /googleapis\.com$/.test(h))) throw Error('反重力没有经填的代理下载：' + JSON.stringify(via.hosts));
  return known(b, cdp, '装好以后');
}
const known = async (b, cdp, what) => {
  const { checks } = await poll(what + '认程序', 120000, () => node(b, cdp), (s) => TOOLS.every((id) => s.checks?.[id]?.installed));
  if (TOOLS.some((id) => checks[id].loggedIn)) throw Error(what + '：没登录过却说已登录：' + JSON.stringify(checks));
  return TOOLS.map((id) => id + ' ' + (checks[id].version || '')).join('、');
};
async function first(b) {
  const PATH = userPath();
  b.setup(path.join(b.dir, b.m.file));
  await b.open();
  let cdp = await b.ready(b.m.version);
  b.done(b.m.version + ' 在新电脑上装好、打开了');
  b.done('三家都装好了：' + await installAll(b, cdp) + '；反重力走的是填的代理');
  cdp.close();
  await b.open();
  cdp = await b.ready(b.m.version);
  await known(b, cdp, '重新打开后');
  cdp.close();
  if (userPath() !== PATH) throw Error('用户的 PATH 被改了');
  b.done('重新打开还认得，用户的 PATH 没动');
}

// 假的 Claude 程序：回答检测用的几个命令；消息里有「慢慢做」就一直跑、每秒往 beat 里写一行，别的消息马上答完
const FAKE = String.raw`using System; using System.IO; using System.Text; using System.Threading;
static class P {
  static StreamWriter o;
  static void W(string s) { o.WriteLine(s); o.Flush(); }
  static int Main(string[] a) {
    o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    string all = " " + string.Join(" ", a) + " ";
    if (all.Contains(" --version ")) { W("2.1.331 (Claude Code)"); return 0; }
    if (all.Contains(" --help ")) { W("  --permission-mode <mode> (default, acceptEdits, auto, plan)\n  --permission-prompt-tool <tool>"); return 0; }
    if (all.Contains(" auth status ")) { W("{\"loggedIn\":true}"); return 0; }
    if (all.Contains(" --tools default ")) { W("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"probe\",\"tools\":[\"Read\",\"Write\",\"Edit\",\"Bash\"]}"); Thread.Sleep(1000); return 0; }
    string p = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8).ReadToEnd();
    W("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"5b0e7a52-6d0c-4f0e-9a39-0d6f0f1c2a11\",\"model\":\"claude-sonnet-5-5\",\"tools\":[\"Read\",\"Write\",\"Edit\",\"Bash\"]}");
    W("{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"SMOKE-REPLY\"}]}}");
    string beat = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "smoke-beat.log");
    if (p.Contains("慢慢做")) for (int i = 0; i < 1200; i++) { File.AppendAllText(beat, "1"); Thread.Sleep(1000); }
    W("{\"type\":\"result\",\"is_error\":false,\"session_id\":\"5b0e7a52-6d0c-4f0e-9a39-0d6f0f1c2a11\",\"result\":\"SMOKE-REPLY\",\"total_cost_usd\":0,\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}");
    return 0;
  }
}`;
function fakeClaude(home) {
  const dir = path.join(home, '.local', 'bin'), exe = path.join(dir, 'claude.exe'), src = path.join(dir, 'smoke-claude.cs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(src, '\uFEFF' + FAKE); // guard:ok 一次性测试机上的假程序
  const r = spawnSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', '/out:' + exe, src], { encoding: 'utf8' });
  if (r.status !== 0) throw Error('假程序没编出来：' + r.stdout + r.stderr);
  const beat = path.join(dir, 'smoke-beat.log');
  return { exe, beats: () => { try { return fs.statSync(beat).size; } catch { return 0; } } };
}
const session = (b, cdp, id) => b.run(cdp, (x) => vps('/flow/code/session?id=' + encodeURIComponent(x)), id);
// 派一个一直跑的任务，确认真的在跑
async function startSlow(b, cdp, cwd, fake) {
  const env = await poll('执行机能对话', 120000, async () => (await b.run(cdp, () => vps('/flow/code/envs'))).list?.find((x) => x.online && x.supported && /^node:/.test(x.id))?.id, Boolean);
  await poll('认出假程序', 120000, () => node(b, cdp), (s) => s.checks?.claude?.installed && s.checks.claude.loggedIn);
  const s = await b.run(cdp, (body) => vps('/flow/code/session', { method: 'POST', body }), { action: 'send', text: '慢慢做这件事', executor: 'claude', env, cwd });
  await poll('任务跑起来', 90000, async () => ({ n: fake.beats(), s: (await session(b, cdp, s.id)).status }), (x) => x.n >= 3);
  return s.id;
}
// 更新以后：会话和消息还在、不再显示正在跑、旧任务真停了、同一个会话还能接着发
async function afterUpdate(b, cdp, id, fake) {
  const s = await poll('更新后读会话', 120000, () => session(b, cdp, id), (x) => x.id === id && !x.running);
  if (!s.msgs?.some((x) => x.role === 'user' && x.text.includes('慢慢做'))) throw Error('更新前发的消息不见了：' + JSON.stringify(s.msgs).slice(0, 600));
  const n = fake.beats(); await wait(5000);
  if (fake.beats() !== n) throw Error('更新以后旧任务还在背后跑');
  const replies = (x) => x.msgs.filter((y) => y.role === 'assistant' && y.text?.includes('SMOKE-REPLY')).length, had = replies(s);
  await poll('接着发', 120000, () => b.run(cdp, (body) => vps('/flow/code/session', { method: 'POST', body }), { action: 'send', id, text: '接着说' }), (r) => r.id === id);
  await poll('接着发有回复', 90000, () => session(b, cdp, id), (x) => !x.running && replies(x) > had);
  return s.status;
}
async function busy(b, setup) {
  const fake = fakeClaude(process.env.USERPROFILE);
  let id;
  const { cdp } = await b.fromOld(setup, async (c) => { id = await startSlow(b, c, b.folder(), fake); b.done('任务在跑，这时候点更新'); });
  const status = await afterUpdate(b, cdp, id, fake);
  cdp.close();
  b.done(`更新后会话标成「${status}」，消息还在，旧任务停了，还能接着发`);
}
async function old(b, setup) {
  if (process.env.SMOKE_USER) { // 换了普通账户：先确认真的不是管理员
    if (spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0) throw Error('这个账户是管理员，没测到要测的情况');
    b.done('普通账户 ' + process.env.USERNAME + '，没有管理员权限');
  }
  (await b.fromOld(setup)).cdp.close();
}
/* eslint-enable no-undef */

// 建一个普通账户，用它的身份重新跑 old。机器级的窗口调试口策略普通账户写不了，在这里先写好
function user(dir, setup) {
  const { loopBrand } = require('../remote/features.js');
  const name = 'looptest', pass = 'Lp1!' + require('crypto').randomBytes(12).toString('hex'), port = 39222;
  const pub = path.join(process.env.PUBLIC, 'loop-smoke'), home = path.join(path.dirname(process.env.PUBLIC), name);
  // PSModulePath 是外面 PowerShell 7 的，带进来 Windows 自带的 PowerShell 会加载错模块
  const ps = (code, env) => { const r = spawnSync('powershell', ['-NoProfile', '-Command', "$ErrorActionPreference='Stop';" + code], { stdio: 'inherit', env: { ...process.env, PSModulePath: '', ...env } }); if (r.status !== 0) throw Error('普通账户那一步没成'); };
  if (spawnSync('reg', ['add', 'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', loopBrand.window, '/d', '--remote-debugging-port=' + port, '/f'], { stdio: 'ignore' }).status !== 0) throw Error('开不了窗口调试口');
  // 普通账户不一定读得到 D:\a 和临时目录：安装包放到公共目录
  fs.mkdirSync(path.join(pub, 'new'), { recursive: true }); fs.mkdirSync(path.join(pub, 'tmp'), { recursive: true });
  for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, f), path.join(pub, 'new', f));
  fs.copyFileSync(setup, path.join(pub, 'old.exe'));
  const log = path.join(pub, 'out.log'), bat = path.join(pub, 'run.cmd');
  const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: process.env.RUNNER_ENVIRONMENT, SMOKE_CDP: port, SMOKE_USER: 1, RUNNER_TEMP: path.join(pub, 'tmp'), USERNAME: name, USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: path.join(home, 'AppData', 'Local', 'Temp'), TMP: path.join(home, 'AppData', 'Local', 'Temp') };
  fs.writeFileSync(bat, ['@echo off', ...Object.entries(env).map(([k, v]) => `set "${k}=${v}"`), `"${process.execPath}" "${__filename}" old "${path.join(pub, 'new')}" "${path.join(pub, 'old.exe')}" > "${log}" 2>&1`, 'exit /b %errorlevel%', ''].join('\r\n')); // guard:ok 一次性测试机
  try {
    ps(`$p=ConvertTo-SecureString $env:SMOKE_PASS -AsPlainText -Force; New-LocalUser -Name '${name}' -Password $p | Out-Null; Add-LocalGroupMember -SID 'S-1-5-32-545' -Member '${name}'; icacls '${pub}' /grant '${name}:(OI)(CI)M' /T /Q | Out-Null;`
      + `$c=New-Object pscredential('${name}',$p); $x=Start-Process -FilePath "$env:SystemRoot\\System32\\cmd.exe" -ArgumentList '/d','/c','"${bat}"' -WorkingDirectory '${pub}' -Credential $c -LoadUserProfile -PassThru; $null=$x.Handle;`
      + 'if(-not $x.WaitForExit(900000)){throw \'15 分钟没跑完\'}; if($x.ExitCode -ne 0){throw "退出码 $($x.ExitCode)"}', { SMOKE_PASS: pass });
  } finally { try { console.log(fs.readFileSync(log, 'utf8')); } catch { console.log('（普通账户那边没有输出）'); } }
}

async function main([mode, dirArg, setupArg]) {
  const dir = path.resolve(dirArg || '.'), setup = setupArg && path.resolve(setupArg), run = { first, old, busy }[mode];
  if (mode !== 'user' && !run || mode !== 'first' && !setup) throw Error('用法见文件开头');
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw Error('只在 GitHub 的一次性机器上跑：它会装上、结束并覆盖本机的回环');
  if (mode === 'user') return user(dir, setup);
  const b = Object.assign(await bench(dir), { dir });
  try { await run(b, setup); } catch (e) { b.dump(); throw e; } finally { b.close(); }
}
module.exports = { need, installAll, known, fakeClaude, startSlow, afterUpdate };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--need') console.log(needFromGit(args[1], args[2]));
  else main(args).then(() => process.exit(0), (e) => { console.error('✗ ' + e.message); process.exit(1); });
}
