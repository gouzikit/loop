'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('workspace guard blocks shell expansions, patterns, unknown tools and keeps hook settings fail-closed', async () => {
  const { evaluateToolCall, installSandboxHookInSlot } = await import('../workspace-sandbox-guard.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-guard-cjs-'));
  try {
    const home = path.join(tmp, 'home'), work = path.join(tmp, 'work'), outside = path.join(tmp, 'outside');
    const slot = path.join(home, '.claude');
    fs.mkdirSync(path.join(slot, 'skills'), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(work, 'ok.txt'), 'ok');
    const policy = { version: 1, mode: 'cwd', allowSkillDirs: true, extraReadOnlyRoots: [], trustedMcpTools: [], slots: {} };
    const ctx = { env: { CLAUDE_CONFIG_DIR: slot }, homeDir: home };
    const call = (tool_name, tool_input) => evaluateToolCall({ tool_name, cwd: work, tool_input }, policy, ctx);
    assert.equal(call('Read', { file_path: path.join(work, 'ok.txt') }).allow, true);
    assert.equal(call('Bash', {}).allow, false);
    assert.equal(call('Glob', { path: work }).allow, false);
    for (const command of ['cat $HOME/secret', 'node -e "require(\'fs\').readFileSync(\'../outside/secret\')"', 'git -C C:outside status',
      // 只在 Windows 上是盘符路径；Linux 的 shell 会去掉反斜杠，变成工作目录里的普通文件名
      ...(process.platform === 'win32' ? ['cat \\?\\C:\\outside\\secret'] : ['cat /etc/passwd'])])
      assert.equal(call('Bash', { command }).allow, false, command);
    assert.equal(call('Glob', { path: work, pattern: '../outside/**' }).allow, false);
    assert.equal(call('Grep', { path: work, pattern: 'secret', glob: '../outside/**' }).allow, false);
    assert.equal(call('mcp__filesystem__read_file', {}).allow, false);
    assert.equal(call('FutureFileTool', { file_path: path.join(work, 'ok.txt') }).allow, false);
    const link = path.join(work, 'linkdir');
    try {
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(call('Bash', { command: 'cat linkdir/secret.txt' }).allow, false);
      assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: work, tool_input: { file_path: path.join(work, 'ok.txt') } },
        { ...policy, extraReadOnlyRoots: [link] }, ctx).allow, false);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) throw err;
    }

    const settingsDir = path.join(home, '.claude-foo');
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, 'settings.json'), '{}');
    const result = installSandboxHookInSlot(settingsDir, {
      nodeBin: path.posix.join('/', 'usr', 'bin', 'node'),
      scriptPath: '/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs',
      apply: true,
    });
    assert.equal(result.status, 'installed');
    const settings = JSON.parse(fs.readFileSync(path.join(settingsDir, 'settings.json'), 'utf8'));
    const hook = settings.hooks.PreToolUse.find((x) => x.hooks?.[0]?.args?.includes('/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs'));
    assert.deepEqual(hook.hooks[0].args, ['/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs', '--hook']);
    assert.equal(hook.hooks[0].onFailure, 'block');
    assert.equal(hook.matcher, '*');
    assert.equal(call('ReadMcpResourceTool', {}).allow, false);
    assert.equal(call('WebFetch', { url: 'https://metadata.google.internal/' }).allow, false);
    assert.equal(call('WebFetch', { url: 'https://0x7f000001/' }).allow, false);
    assert.equal(call('WebFetch', { url: 'https://api.example.org/' }).allow, true);
    assert.equal(Array.isArray(settings.hooks.PreSkillShellCommand), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Guard preserves malformed settings and hook checks hosts without local DNS', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-egress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { installSandboxHookInSlot } = await import('../workspace-sandbox-guard.mjs');
  const { spawnSync } = require('node:child_process');
  const settings = path.join(dir, 'settings.json');
  const scriptPath = require.resolve('../workspace-sandbox-guard.mjs');
  const raw = 'private-sentinel{';
  fs.writeFileSync(settings, raw);
  const res = installSandboxHookInSlot(dir, { scriptPath, apply: true });
  assert.equal(res.status, 'error');
  assert.doesNotMatch(JSON.stringify(res), /private-sentinel/);
  assert.equal(fs.readFileSync(settings, 'utf8'), raw);
  const backup = fs.readdirSync(dir).filter(f => f.startsWith('settings.json.corrupt-'));
  assert.equal(backup.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backup[0]), 'utf8'), raw);
  const preload = path.join(dir, 'block-dns.cjs');
  fs.writeFileSync(preload, [
    "const dns = require('node:dns');",
    "for (const api of [dns, dns.promises]) for (const k of Object.keys(api)) {",
    "  if (/^(lookup|resolve|reverse)/.test(k)) api[k] = () => process.exit(91);",
    "}",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  for (const [url, status] of [['https://api.example.org/', 0], ['https://metadata.google.internal/', 2], ['https://127.1/', 2]]) {
    const result = spawnSync(process.execPath, ['--require', preload, scriptPath, '--hook'], {
      input: JSON.stringify({ tool_name: 'WebFetch', tool_input: { url }, cwd: dir }),
      env: { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir },
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    assert.equal(result.status, status, url);
    if (status === 2) assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('工作区包含家目录时仍保护命名 Codex 和反重力资料，无法解析的路径一律拒绝', async t => {
  const { evaluateToolCall } = await import('../workspace-sandbox-guard.mjs');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-accounts-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = { homeDir: home, env: { CLAUDE_CONFIG_DIR: path.join(home, '.claude') } };
  const policy = { version: 1, mode: 'cwd', extraReadOnlyRoots: [], trustedMcpTools: [], slots: {} };
  const check = (tool_name, tool_input) => evaluateToolCall({ tool_name, cwd: home, tool_input }, policy, ctx);
  for (const dir of ['.codex-other', '.agy-homes']) {
    const file_path = path.join(home, dir, 'notes.txt');
    assert.equal(check('Read', { file_path }).allow, false);
    assert.equal(check('Write', { file_path }).allow, false);
    assert.equal(check('Bash', { command: 'cat ' + dir + '/notes.txt' }).allow, false);
  }
  const file_path = path.join(home, 'new.txt');
  assert.equal(check('Write', { file_path }).allow, true);
  const real = fs.realpathSync;
  for (const code of ['EACCES', 'EIO', 'ELOOP']) {
    const broken = t.mock.method(fs, 'realpathSync', (file, ...args) => {
      if (file === file_path) throw Object.assign(Error('fixture'), { code });
      return real(file, ...args);
    });
    assert.equal(check('Write', { file_path }).allow, false);
    broken.mock.restore();
  }
});
