'use strict';
// W4（12-21 定）：旧 VPS 撤掉以后，由用户自己那台本机回环兼任公共目录维护者——每天自己刷新目录，不再跟 17690 上游走。
// 开关就是控制目录下的 tools-maintainer.json（私有权限，内容 { v: 1, githubToken }），只在本机控制面上认；
// 没有这个文件的回环照旧：接了上游跟上游，没接用随包带来的目录。开关只在启动时读一次，改了要重启回环。
// 令牌只给目录刷新和提名体检查 GitHub 公开数据用，要求是不带任何仓库权限的细粒度令牌（github_pat_ 开头）；
// 不和取活配置 idle-sources.json 混放，免得本机因为多了一份令牌开始自动取活。
const fs = require('node:fs'),
  path = require('node:path');

const FILE = 'tools-maintainer.json';
const PAT_FORMAT = /^github_pat_[A-Za-z0-9_]{20,250}$/;
const file = confDir => path.join(confDir, FILE);

function enabled(confDir) {
  try { return fs.lstatSync(file(confDir)).isFile(); } catch { return false; }
}
// 没开维护：undefined（调用方照旧读取活配置里的令牌）；开了但没填令牌：''；文件坏了直接抛，不悄悄退回无令牌
function token(confDir, read = f => require('./platform/index.js').privateRead(f)) {
  if (!enabled(confDir)) return undefined;
  let conf;
  try { conf = JSON.parse(read(file(confDir))); } catch { throw Error('目录维护配置读不出'); }
  if (!conf || typeof conf !== 'object' || conf.v !== 1) throw Error('目录维护配置无效');
  if (conf.githubToken === undefined || conf.githubToken === '') return '';
  if (typeof conf.githubToken !== 'string' || !PAT_FORMAT.test(conf.githubToken)) throw Error('目录维护配置里的 GitHub 令牌不是细粒度令牌');
  return conf.githubToken;
}
function save(confDir, githubToken, write = (f, d) => require('./platform/index.js').privateWrite(f, d)) {
  if (githubToken !== '' && !PAT_FORMAT.test(githubToken)) throw Error('只收细粒度令牌（github_pat_ 开头）');
  write(file(confDir), JSON.stringify({ v: 1, githubToken }) + '\n');
}

module.exports = { FILE, PAT_FORMAT, enabled, token, save };
