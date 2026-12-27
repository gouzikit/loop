'use strict';
const { capsOf } = require('../executor-caps.js');
const cliBins = require('../cli-bins.js');
const path = require('path');
const { spawn } = require('child_process');

// 回环使用本机节点已经配置的官方程序；未配置、或 Windows 上配置的文件已经不在，再找 PATH 和已知安装位置。
function executable(tool, home, conf, win) {
  const config = require('../jsonfile.js').readJson(path.join(conf, 'node.json'), {});
  const configured = config?.executors?.[tool]?.bin;
  if (configured && path.isAbsolute(configured) && (!win || cliBins.isFile(configured))) return configured;
  const dirs = [path.join(home, '.local', 'bin'), ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)];
  // Windows 上 npm 装的官方 CLI 只有 codex.cmd 这类转接脚本，没有 .exe（12-05 终审实测本机就是）
  const at = (name) => dirs.map((dir) => path.join(dir, name));
  const files = win ? [...at(tool + '.exe'), ...cliBins.known(tool, { home }), ...at(tool + '.cmd')] : at(tool);
  return files.find(cliBins.isFile) || (path.isAbsolute(configured || '') ? configured : '');
}
function command(bin, args) {
  if (/\.[cm]?js$/i.test(bin)) return [process.execPath, [bin, ...args]];
  // .cmd 不能直接 spawn；参数都是本文件写死的子命令（app-server、login），不含用户输入
  if (/\.cmd$/i.test(bin)) return [process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...args]];
  return [bin, args];
}
// Windows 环境变量名不分大小写，清掉继承的同名项再写入槽位目录。
// 反重力自带的自动更新约 20 分钟一次：起一个脱离控制台的后台进程，它再跑 agy --version 时 Windows 给它新开可见控制台，
// 这就是工作流和 Code 里的闪窗（12-10 实测，日志 auto_updater.go "Spawned background update process"）。
// 只认 true：以前各处写的 '1' 不生效（同日实测照样起后台进程）。关掉后由节点空闲时自己跑 agy update（local/agy-update.js）。
const AGY_NO_UPDATE = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
function agyEnv(env, dir, { windows }) {
  for (const key of Object.keys(env)) {
    if (/^AGY_CLI_FORCE_FILE_TOKEN_STORAGE$/i.test(key) || windows && /^(?:HOME|USERPROFILE)$/i.test(key)) delete env[key];
  }
  Object.assign(env, AGY_NO_UPDATE);
  env.HOME = dir;
  if (windows) {
    env.USERPROFILE = dir;
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}
// 绑了出口的号登录时，不让 CLI 自己去开默认浏览器：那边不走这个号的出口，还带着别的号的网页登录。
// - Claude、反重力按 PATH 找 rundll32 来开网页（12-22 用假程序实测）：PATH 里去掉系统目录就找不到，它们改为显示网址、等人贴回代码。
// - Codex 直接问系统要默认浏览器的路径，拦不住，改用设备码登录（只显示网址和一次性代码，从不开浏览器）。
// - 反重力 1.5.28 起有 agy login（12-22 实测 1.6.1）：不带参数的 agy 已登录时直接进聊天，不会重新登录；更老的版本仍用不带参数的（LOGIN_SINCE）。
const LOGIN_ARGS = { codex: ['login'], claude: ['auth','login'], opencode: ['auth','login'], agy: ['login'] };
const LOGIN_SINCE = { agy: [1, 5, 28] };
function hasLogin(tool, version) {
  const since = LOGIN_SINCE[tool], v = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  return !since || !v || (v[1] - since[0] || v[2] - since[1] || v[3] - since[2]) >= 0;
}
const NO_BROWSER_ARGS = { codex: ['login', '--device-auth'], agy: ['login', '--no-browser'] };
// 登录用的参数：本机窗口和执行机终端都从这里取。quiet：不弹浏览器，把网址或代码显示在终端里
const loginArgs = (tool, version, quiet) => !hasLogin(tool, version) ? [] : quiet && NO_BROWSER_ARGS[tool] || LOGIN_ARGS[tool];
function hideBrowser(env, win) {
  if (!win) return Object.assign(env, { BROWSER: 'true' });
  const root = path.win32.resolve(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows').toLowerCase();
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') env[k] = String(env[k]).split(';').filter(p => {
    const dir = path.win32.resolve(p.replace(/"/g, '').replace(/%(?:SystemRoot|windir)%/ig, root) || '.').toLowerCase();
    return p.trim() && dir !== root && !dir.startsWith(root + '\\');
  }).join(';');
  env.BROWSER = 'none';
  return env;
}
// 登录进程的环境：去掉别处的登录变量，写进这个号的目录，走这个号的出口。终端登录和网页登录（web-login.js）共用
function loginEnv(tool, dir, win, { proxy = '', quiet = false } = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(?:VPSC_|ANTHROPIC_|OPENAI_|CODEX_API_KEY$|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CODE_OAUTH_REFRESH_TOKEN$|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$|GEMINI_API_KEY$|GOOGLE_API_KEY$|CLAUDECODE$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/i.test(k)) delete env[k];
  if (proxy && typeof proxy === 'string') {
    for (const k of Object.keys(env)) if (/^(?:http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(k)) delete env[k];
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[k] = env[k.toLowerCase()] = proxy;
    env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
  }
  if (quiet) hideBrowser(env, win);
  const caps = capsOf(tool);
  const { homeEnv } = caps.accounts;
  if (caps.privacyEnv) {
    for (const [k, v] of Object.entries(caps.privacyEnv)) {
      if (env[k] === undefined) env[k] = v;
    }
  }
  if (homeEnv === 'profile-dir') agyEnv(env, dir, { windows: win });
  else if (homeEnv) env[homeEnv] = dir;
  return env;
}
// opts：proxy 走这个号的出口；noBrowser 不弹默认浏览器（在隔离窗口里登录），有出口时一定不弹；version 装着的 CLI 版本，不知道就按新版
function login(tool, dir, bin, win, start = spawn, opts = {}) {
  if (!bin) throw Error('本机找不到官方 CLI，请在节点设置中选择程序');
  const quiet = Boolean(opts?.proxy || opts?.noBrowser);
  const args = loginArgs(tool, opts?.version, quiet);
  const [file, argv] = command(bin, args);
  const env = loginEnv(tool, dir, win, { proxy: opts?.proxy, quiet });
  let exe = 'x-terminal-emulator', params = ['-e', file, ...argv];
  if (win) {
    // 参数不拼进命令文本。独立窗口有真正的控制台输入，父进程只取得退出码。
    exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    env.VPSC_LOGIN_EXE = file;
    env.VPSC_LOGIN_ARGS = argv.map(a => '"' + a + '"').join(' ');
    params = ['-NoProfile','-NonInteractive','-Command',
      "$p=@{FilePath=$env:VPSC_LOGIN_EXE;Wait=$true;PassThru=$true}; if($env:VPSC_LOGIN_ARGS){$p.ArgumentList=$env:VPSC_LOGIN_ARGS}; exit (Start-Process @p).ExitCode"];
  }
  return new Promise((resolve, reject) => {
    // Windows 上不能把账号目录当工作目录：反重力登录后留下的后台更新进程会继承它，目录被锁住就删不掉号（12-05 实测）
    const cwd = win ? require('os').tmpdir() : dir;
    const child = start(exe, params, { cwd, env, windowsHide: true, stdio: 'ignore' });
    if (opts.proxy) require('../slot-exit.js').attachChild(child, opts.proxy);
    child.once('error', () => reject(Error('无法打开本机登录窗口')));
    child.once('exit', code => code === 0 ? resolve() : reject(Error('官方 CLI 登录未完成')));
  });
}
module.exports = { executable, command, login, loginEnv, loginArgs, agyEnv, AGY_NO_UPDATE };
