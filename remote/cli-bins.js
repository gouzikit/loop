'use strict';
// 四家命令行程序装在电脑哪里：全项目只有这一张表（节点设置、Code 会话、主控对话、账号登录都从这里找）。
// 装完程序后，已经开着的回环拿到的 PATH 还是旧的，所以 PATH 之外要把官方脚本、npm、回环自己装的位置都列上。
// 顺序：PATH → 官方脚本装的 → npm 全局装的 → 回环「一键安装」装的（local/cli-install.js）。用户自己装的永远优先。
const fs = require('fs');
const os = require('os');
const path = require('path');

const TRIPLE = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' };
const isFile = (f) => Boolean(fs.statSync(f, { throwIfNoEntry: false })?.isFile());
const pathDirs = (value = process.env.PATH) => (value || '').split(path.delimiter)
  .map((d) => (path.sep === '\\' ? d.replace(/^"(.*)"$/, '$1') : d)).filter(path.isAbsolute);

// 这个用户的几个系统目录。给了别的 home 就按那个 home 推，不混进当前用户的环境变量
function folders({ home = os.homedir(), localAppData, appData } = {}) {
  const own = home === os.homedir();
  return { home,
    local: localAppData || own && process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    roaming: appData || own && process.env.APPDATA || path.join(home, 'AppData', 'Roaming') };
}
// 回环「一键安装」放程序的地方：claude、codex 是 npm 包原样的目录（自动更新认得，见 cli-update.js），反重力和官方脚本同一个位置
function ownHome(id, where) {
  const { local } = folders(where), apps = path.join(local, 'Programs');
  return { claude: path.join(apps, 'claude-code', 'node_modules', '@anthropic-ai', 'claude-code'),
    codex: path.join(apps, 'codex', 'node_modules', '@openai', 'codex'),
    agy: path.join(local, 'agy', 'bin') }[id] || '';
}
function ownExe(id, where = {}) {
  const tail = { claude: ['bin', 'claude.exe'], codex: ['vendor', TRIPLE[where.arch || process.arch] || TRIPLE.x64, 'bin', 'codex.exe'], agy: ['agy.exe'] }[id];
  return tail ? path.join(ownHome(id, where), ...tail) : '';
}
// Windows 上 PATH 之外的已知位置。npm 装的在 PATH 上只有 .cmd（Node 不经 shell 起不了），真程序在包里
function known(id, where = {}) {
  const { home, local, roaming } = folders(where), apps = path.join(local, 'Programs'), npm = path.join(roaming, 'npm', 'node_modules');
  const arch = where.arch || process.arch, vendor = ['vendor', TRIPLE[arch] || TRIPLE.x64, 'bin', 'codex.exe'];
  const list = {
    claude: [path.join(home, '.local', 'bin', 'claude.exe'), path.join(apps, 'claude-code', 'claude.exe'),
      path.join(npm, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')],
    codex: [path.join(apps, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      path.join(npm, '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-' + arch, ...vendor),
      path.join(npm, '@openai', 'codex-win32-' + arch, ...vendor)],
    agy: [path.join(home, '.local', 'bin', 'agy.exe'), path.join(apps, 'antigravity', 'agy.exe')],
    opencode: [path.join(apps, 'ai.opencode.desktop', 'resources', 'opencode-cli.exe'),
      path.join(npm, '@opencode', 'cli', 'node_modules', '@opencode', 'cli-windows-x64', 'bin', 'opencode.exe'),
      path.join(npm, '@opencode', 'cli-windows-x64', 'bin', 'opencode.exe'),
      path.join(npm, 'opencode-ai', 'node_modules', 'opencode-windows-x64', 'bin', 'opencode.exe'),
      path.join(npm, 'opencode-windows-x64', 'bin', 'opencode.exe'), path.join(home, '.opencode', 'bin', 'opencode.exe')],
  }[id] || [];
  const own = ownExe(id, where);
  return own ? [...list, own] : list;
}
// 按顺序列出要看的位置（不管在不在）
const candidates = (id, { win = process.platform === 'win32', ...where } = {}) =>
  [...pathDirs().map((d) => path.join(d, id + (win ? '.exe' : ''))), ...(win ? known(id, where) : [])];

module.exports = { TRIPLE, isFile, pathDirs, known, candidates, ownHome, ownExe };
