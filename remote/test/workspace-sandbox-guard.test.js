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
    assert.equal(Array.isArray(settings.hooks.PreSkillShellCommand), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
