'use strict';
// 命令行程序装在哪：全项目一张表；回环里空的、失效的路径会自己找回来（1.2.85 之前第一次打开时没装程序，之后怎么装都检测不到）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bins = require('../cli-bins.js');
const settings = require('../../local/node-config.js');
const { executable } = require('../platform/account-cli.js');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-bins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const put = (file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); return file; };
// 换一套环境变量，测试完还原
function env(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}

test('位置表：官方脚本、npm、回环自己装的都收录，用户自己装的排在回环装的前面', (t) => {
  const home = tmp(t), at = (id) => bins.known(id, { home, arch: 'x64' }).map((f) => path.relative(home, f).split(path.sep).join('/'));
  assert.ok(at('codex').includes('AppData/Local/Programs/OpenAI/Codex/bin/codex.exe'), 'Codex 官方脚本');
  assert.ok(at('codex').includes('AppData/Roaming/npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'), 'npm 全局装的 Codex');
  assert.ok(at('claude').includes('AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'), 'npm 全局装的 Claude');
  assert.equal(at('claude')[0], '.local/bin/claude.exe');
  assert.equal(at('agy').at(-1), 'AppData/Local/agy/bin/agy.exe', '反重力官方脚本');
  for (const id of ['claude', 'codex', 'agy']) assert.equal(bins.known(id, { home }).at(-1), bins.ownExe(id, { home }), id + '：回环装的排最后');
  assert.equal(bins.ownExe('opencode', { home }), '');
  // 自动更新要认得回环装的目录
  const up = require('../../local/cli-update.js');
  for (const [id, name, root] of [['claude', '@anthropic-ai/claude-code', up.claudeRoot], ['codex', '@openai/codex', up.codexRoot]]) {
    const dir = bins.ownHome(id, { home });
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
    assert.equal(root(bins.ownExe(id, { home })), dir, id);
  }
});

test('空路径、失效路径自动找回；填了且文件在的不动；找不到原样留着；不是回环不动', (t) => {
  const dir = tmp(t), mine = put(path.join(dir, 'mine.exe')), gone = path.join(dir, 'gone.exe'), found = path.join(dir, 'found.exe');
  const cfg = { executors: { codex: { bin: '', proxy: 'http://127.0.0.1:1' }, claude: { bin: mine }, agy: { bin: gone }, opencode: { bin: gone } } };
  const find = (id) => id === 'opencode' ? '' : found;
  const r = settings.withFound(cfg, { on: true, find });
  assert.deepEqual(r.executors, { codex: { bin: found, proxy: 'http://127.0.0.1:1' }, claude: { bin: mine }, agy: { bin: found }, opencode: { bin: gone } });
  assert.equal(cfg.executors.codex.bin, '', '不改传进来的');
  assert.equal(settings.withFound(cfg, { on: false, find }), cfg);
  assert.equal(settings.withFound(cfg, { on: true, find: () => '' }), cfg);
});

test('真读设置：第一次打开时没装，装好后不改设置也能找到（只在回环 Windows；别的系统留空就是不用）', (t) => {
  const home = tmp(t), dir = path.join(home, 'node');
  env(t, { PATH: path.join(home, 'none'), USERPROFILE: home, LOCALAPPDATA: path.join(home, 'la'), APPDATA: path.join(home, 'ra'), VPSC_EXTRA_BINS: '', VPSC_EDITION: 'loop' });
  fs.mkdirSync(dir);
  // 路径写死成空：和 1.2.84 及以前第一次打开时存下的一样
  require('../platform/index.js').privateWrite(path.join(dir, 'node.json'), JSON.stringify({ name: 'local-pc', enabled: false, projects: [], executors: Object.fromEntries(settings.ids.map((id) => [id, { bin: '' }])) }));
  assert.equal(settings.read(dir).executors.claude.bin, '');
  const exe = put(path.join(home, '.local', 'bin', 'claude.exe'));
  assert.equal(settings.read(dir).executors.claude.bin, process.platform === 'win32' ? exe : '');
  process.env.VPSC_EDITION = 'personal';
  assert.equal(settings.read(dir).executors.claude.bin, '', '控制台版：留空就是不用');
});

test('账号登录找程序：配置的文件没了就换已知位置，.exe 优先于 .cmd', (t) => {
  const home = tmp(t), conf = path.join(home, 'conf'), bin = path.join(home, 'path');
  env(t, { PATH: bin });
  fs.mkdirSync(conf);
  fs.writeFileSync(path.join(conf, 'node.json'), JSON.stringify({ executors: { codex: { bin: path.join(home, 'gone.exe') } } }));
  const cmd = put(path.join(bin, 'codex.cmd'));
  assert.equal(executable('codex', home, conf, true), cmd);
  const exe = put(bins.known('codex', { home })[0]);
  assert.equal(executable('codex', home, conf, true), exe);
  const own = put(path.join(home, 'gone.exe'));
  assert.equal(executable('codex', home, conf, true), own, '配置的文件在就用它');
});
