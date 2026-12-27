#!/usr/bin/env node
'use strict';
// Linux 执行节点的命令行设置（执行机没有窗口）。以节点账户运行：
//   node local/node-cli.js join <登记文件>            导入窗口「登记远程节点」生成的文件（令牌只交付这一次，导入后删掉文件）
//   node local/node-cli.js executor <id> <绝对路径>   设执行者程序（codex / claude / agy / opencode；空串表示不用）
//   node local/node-cli.js project add <编号> <仓库顶层目录> [--label 名称] [--verify 命令]... [--executors codex,claude] [--ignored 模式]... [--untracked|--no-untracked] [--deps|--no-deps]（依赖目录默认用得上才带，--deps 有就带，--no-deps 不带）
//   node local/node-cli.js project rm <编号>
//   node local/node-cli.js login <id> [账号槽位] [--own-exit]  在这台上登录官方账号，走这个号自己的专属出口；槽位默认 default。--own-exit：没配专属出口就不登（回环的登录按钮用）；--web：网页开在回环那台电脑上，经标准输入输出对话（local/login-relay.js）
//   node local/node-cli.js enable | disable | show | check
// 状态目录默认 ~/.vpsc-node，可用 --dir 或 VPSC_NODE_DIR 改。改完节点程序自己会读到新配置。
const fs = require('fs');
const os = require('os');
const path = require('path');
const settings = require('./node-config.js');
const platform = require('../remote/platform/index.js');
const { readJson } = require('../remote/jsonfile.js');

function parse(argv) {
  const pos = [], opt = { verify: [], ignored: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--untracked') opt.untracked = true;
    else if (a === '--no-untracked') opt.untracked = false;
    else if (a === '--deps') opt.deps = true;
    else if (a === '--no-deps') opt.deps = false;
    else if (a === '--own-exit') opt.ownExit = true;
    else if (a === '--web') opt.web = true;
    else if (/^--(dir|label|executors|verify|ignored)$/.test(a)) {
      if (i + 1 >= argv.length) throw Error(a + ' 后面缺值');
      const k = a.slice(2), v = argv[++i];
      if (Array.isArray(opt[k])) opt[k].push(v); else opt[k] = v;
    } else if (a.startsWith('--')) throw Error('不认识的选项 ' + a);
    else pos.push(a);
  }
  return { pos, opt };
}

async function terminalLogin(bin, args, opts) {
  const [program, argv] = require('../remote/platform/account-cli.js').command(bin, args);
  return new Promise((resolve, reject) => {
    const proc = require('child_process').spawn(program, argv, { ...opts, stdio: 'inherit' });
    require('./exit-bridge.js').attachChild(proc, opts.env?.HTTPS_PROXY);
    proc.once('error', () => reject(Error('无法启动执行者登录')));
    proc.once('close', code => code === 0 ? resolve() : reject(Error('官方登录未完成')));
  });
}
// 回环的登录按钮：网页开在那台电脑的隔离窗口里，这边只跑官方程序。先看版本支不支持，不支持的让回环退回终端
const webLaunch = (dir, tool) => (bin, _args, opts) => require('./login-relay.js').serve({ tool, bin, cwd: opts.cwd, env: opts.env,
  version: readJson(path.join(dir, 'node-status.json'), {}).checks?.[tool]?.version, killTree: platform.processGroup === false ? platform.killTree : undefined,
  attach: child => require('./exit-bridge.js').attachChild(child, opts.env?.HTTPS_PROXY) });
async function officialLogin(dir, id, launch = terminalLogin) {
  const file = path.join(dir, 'browser-login.json'), request = readJson(file, {});
  if (!/^[a-f0-9-]{36}$/.test(id) || request.id !== id || !(Date.now() < request.until)) throw Error('当前执行机没有此次登录请求或请求已过期');
  // 两个终端竞争时只有一个能取走同一凭单。
  const claimed = file + '.' + id;
  fs.renameSync(file, claimed);
  try {
    const confirmed = readJson(claimed, {});
    if (confirmed.id !== id || !settings.ids.includes(confirmed.executor)) throw Error('登录请求已变化');
    const { executor, slot } = confirmed, cfg = settings.read(dir);
    if (!cfg.enabled || !cfg.executors[executor].bin) throw Error('节点或执行者未启用');
    // 有回调端口转发的（Codex）照常走网页回调，别的把网址显示在终端里
    const quiet = !require('../remote/executor-caps.js').capsOf(executor).loginForwardPort;
    await login(dir, cfg, executor, slot, slot === 'default' ? undefined : slot, argsOf(dir, executor, quiet), launch);
  } finally { fs.unlinkSync(claimed); }
}
// 登录参数按装着的版本定；版本取节点体检记下的，没体检过就按新版
const argsOf = (dir, executor, quiet) => require('../remote/platform/account-cli.js')
  .loginArgs(executor, readJson(path.join(dir, 'node-status.json'), {}).checks?.[executor]?.version, quiet);
// home：登录写进哪个账号目录；不给就是节点自己的默认目录
async function login(dir, cfg, executor, slot, home, args, launch, ready = () => {}) {
  const exit = await require('./exit-bridge.js').openExit(cfg, executor, slot);
  try {
    await ready(exit);
    const env = exit.env(require('./node-executor.js').executorEnv(executor, dir, home));
    Object.assign(env, { DISPLAY: '', WAYLAND_DISPLAY: '', BROWSER: 'true' });
    // 从 SSH 直接跑时 PATH 里没有 Node（服务里才配了），npm 装的 Codex 要靠它启动
    const PATH = Object.keys(env).find(k => /^path$/i.test(k)) || 'PATH';
    env[PATH] = [path.dirname(process.execPath), env[PATH]].filter(Boolean).join(path.delimiter);
    await launch(cfg.executors[executor].bin, args, { cwd: os.homedir(), env });
    require('../remote/jsonfile.js').writeJson(path.join(dir, 'node-check'), Date.now());
  } finally { await exit.close(); }
}
// 人在执行机终端里直接登录：写进 Code 会话和派单读的那个账号目录；先报出口 IP，出口不通就不开始
async function slotLogin(dir, cfg, executor, slot, out, { ownExit = false, launch = terminalLogin, probeExit = require('./slot-proxy.js').probeExitIp } = {}) {
  const { capsOf } = require('../remote/executor-caps.js'), caps = settings.ids.includes(executor) && capsOf(executor);
  if (!caps) throw Error('执行者只能是 ' + settings.ids.join(' / '));
  if (!cfg.executors[executor].bin) throw Error('这台没装 ' + executor);
  if (ownExit && !settings.hasSlotProxy(cfg, executor, slot)) throw Error('这个号没配专属出口，没有开始登录');
  const { accountHome, safeSlot } = require('../remote/node-proto.js'), multi = caps.accounts.multiSlot;
  if (!safeSlot(slot) || !multi && slot !== 'default') throw Error('账号槽位无效');
  if (multi) fs.mkdirSync(accountHome(os.homedir(), executor, slot), { recursive: true, mode: 0o700 });
  // 执行机上没有浏览器：Codex 用设备码，不用回本机端口的那种；反重力显示网址，贴回代码
  await login(dir, cfg, executor, slot, multi ? slot : undefined, argsOf(dir, executor, true), launch, async exit => {
    if (!exit.url) return;
    const r = await probeExit(exit.url, { timeoutMs: 15000 });
    if (!r.ok) throw Error('专属出口不通，没有开始登录：' + r.error);
    if (r.isIPv6) throw Error('专属出口是 IPv6，没有开始登录；账号要固定在一个 IPv4 住宅出口上');
    out('这个号的出口：' + [r.ip, r.city, r.country, r.org].filter(Boolean).join(' · '));
  });
  out('已登录 ' + executor + ' / ' + slot);
}
async function main(argv, out = s => process.stdout.write(s + '\n')) {
  const { pos, opt } = parse(argv);
  const dir = path.resolve(opt.dir || process.env.VPSC_NODE_DIR || path.join(os.homedir(), '.vpsc-node'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = path.join(dir, 'node.token');
  const cfg = () => settings.read(dir);
  const update = changes => settings.update(dir, changes);
  const [cmd, ...rest] = pos;
  switch (cmd) {
    case 'browser-login':
      return officialLogin(dir, rest[0]);
    case 'login':
      return slotLogin(dir, cfg(), rest[0], rest[1] || 'default', out, { ownExit: opt.ownExit, ...(opt.web && { launch: webLaunch(dir, rest[0]) }) });
    case 'join': {
      if (!rest[0]) throw Error('用法：join <登记文件 | - 读标准输入>');
      if (fs.existsSync(tokenFile)) throw Error('这台已经登记过；要换名先在窗口工作流页移除旧节点，再删 ' + tokenFile);
      // '-'：直接读继承来的 fd 0。runuser 降权后再 open('/dev/stdin') 会 EACCES（管道属 root，12-21 exec-la 真机验收）
      const j = JSON.parse(fs.readFileSync(rest[0] === '-' ? 0 : rest[0], 'utf8').replace(/^﻿/, ''));
      if (j?.v !== 1 || typeof j.name !== 'string' || !/^[a-f0-9]{64}$/.test(j.token || '')) throw Error('登记文件格式无效');
      // 先写配置再交令牌：节点程序看到令牌时配置已经齐了。沙箱只在 Linux 上开。
      // 预先放好的 node.json（例如回环先写了账号出口）可能只有部分字段：缺的按默认补齐，已有的（代理、开关）原样保留
      update(cur => {
        const d = settings.defaults(dir);
        const executors = Object.fromEntries(Object.entries(d.executors).map(([id, ex]) => [id, { ...ex, ...(cur.executors?.[id] || {}) }]));
        return { concurrency: cur.concurrency ?? d.concurrency, projects: cur.projects ?? d.projects, executors,
          name: j.name, enabled: true, isolation: process.platform === 'linux' ? 'bwrap' : 'off' };
      });
      platform.privateWrite(tokenFile, j.token);
      out('已导入 ' + j.name + '。请删掉登记文件：' + path.resolve(rest[0]));
      return;
    }
    case 'tags':
      update({ tags: rest });
      out('节点标签已保存'); return;
    case 'executor': {
      const [id, bin = ''] = rest;
      if (!settings.ids.includes(id)) throw Error('执行者只能是 ' + settings.ids.join(' / '));
      update(c => ({ executors: { ...c.executors, [id]: { ...c.executors[id], bin } } }));
      out(id + ' → ' + (bin || '（不用）'));
      return;
    }
    case 'project': {
      const [op, id, where] = rest;
      if (op === 'rm') {
        update(c => {
          if (!c.projects.some(p => p.id === id)) throw Error('没有这个项目：' + id);
          return { projects: c.projects.filter(p => p.id !== id) };
        });
        out('已删除项目 ' + id);
        return;
      }
      if (op !== 'add' || !id || !where) throw Error('用法：project add <编号> <仓库顶层目录> [选项] | project rm <编号>');
      const next = update(c => {
        const executors = opt.executors ? opt.executors.split(',').map(s => s.trim()).filter(Boolean) : settings.ids.filter(x => c.executors[x]?.bin);
        const project = { id, label: opt.label || id, path: path.resolve(where), verify: opt.verify, copyIgnored: opt.ignored,
          copyUntracked: opt.untracked !== false, copyDeps: opt.deps === undefined ? 'auto' : opt.deps, executors };
        return { projects: [...c.projects.filter(p => p.id !== id), project] };
      });
      const executors = next.projects.find(p => p.id === id).executors;
      out('已登记项目 ' + id + '（执行者 ' + (executors.join('、') || '无') + '，验收 ' + (opt.verify.join('；') || '无') + '）');
      return;
    }
    case 'enable': case 'disable': {
      if (cmd === 'enable' && !fs.existsSync(tokenFile)) throw Error('还没登记：先 join');
      update({ enabled: cmd === 'enable' });
      out(cmd === 'enable' ? '已开启' : '已停用（控制面上的登记还在，移除请到窗口工作流页）');
      return;
    }
    case 'show': {
      const c = cfg(), st = readJson(path.join(dir, 'node-status.json'), {});
      out(JSON.stringify({ dir, registered: fs.existsSync(tokenFile), config: settings.publicConfig(c), online: !!st.online, lastSeen: st.lastSeen || 0,
        sandbox: st.isolation?.box || null, checks: st.checks || {}, running: st.running || [], logs: (st.logs || []).slice(-10) }, null, 2));
      return;
    }
    case 'check': {
      const { probe } = require('./node-executor.js');
      const c = cfg(), report = { sandbox: await require('./linux-box.js').probe() };
      for (const id of settings.ids) report[id] = c.executors[id].bin ? await probe(id, c.executors[id].bin, dir, undefined, undefined, undefined, undefined, undefined, c) : '（不用）';
      out(JSON.stringify(report, null, 2));
      return;
    }
    default:
      throw Error('用法见文件开头：join / login / executor / project / enable / disable / show / check');
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { process.stderr.write(e.message + '\n'); process.exitCode = 1; });
module.exports = { officialLogin, slotLogin, main, parse };
