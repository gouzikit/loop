import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateToolCall, installSandboxHookInSlot } from '../workspace-sandbox-guard.mjs';

test('workspace-sandbox-guard enforces folder confinement, read-only skills, cross-slot/secret blocking, and Bash escapes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cd-sandbox-'));
  try {
    const fakeHome = path.join(tmp, 'home');
    const workA = path.join(tmp, 'proj-a');
    const workB = path.join(tmp, 'proj-b');
    const ownClaude = path.join(fakeHome, '.claude');
    const ownSkill = path.join(ownClaude, 'skills', 'demo');
    const sharedSkill = path.join(fakeHome, '.agents', 'skills', 'claude-defender');
    const otherClaude = path.join(fakeHome, '.claude-2');
    const sshDir = path.join(fakeHome, '.ssh');

    for (const d of [workA, workB, ownSkill, sharedSkill, otherClaude, sshDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(workA, 'index.js'), 'console.log(1);\n', 'utf8');
    fs.writeFileSync(path.join(workB, 'secret.txt'), 'nope\n', 'utf8');
    fs.writeFileSync(path.join(ownSkill, 'SKILL.md'), '# skill\n', 'utf8');
    fs.writeFileSync(path.join(sharedSkill, 'SKILL.md'), '# shared\n', 'utf8');
    fs.writeFileSync(path.join(ownClaude, '.credentials.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(otherClaude, 'settings.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'key', 'utf8');

    const policyCwd = { version: 1, mode: 'cwd', allowSkillDirs: true, extraReadOnlyRoots: [], trustedMcpTools: ['mcp__playwright__*'], slots: {} };
    const ctx = { env: { CLAUDE_CONFIG_DIR: ownClaude }, homeDir: fakeHome };

    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(workA, 'index.js') } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Write', cwd: workA, tool_input: { file_path: path.join(workA, 'new.js') } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Skill', cwd: workA, tool_input: { skill: 'claude-defender' } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Skill', cwd: workA, tool_input: {} }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'mcp__playwright__browser_navigate', cwd: workA, tool_input: {} }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'mcp__filesystem__read_file', cwd: workA, tool_input: {} }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'FutureFileTool', cwd: workA, tool_input: { file_path: path.join(workA, 'index.js') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(ownSkill, 'SKILL.md') } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(sharedSkill, 'SKILL.md') } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Write', cwd: workA, tool_input: { file_path: path.join(sharedSkill, 'SKILL.md') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(workB, 'secret.txt') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: '../proj-b/secret.txt' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Glob', cwd: workA, tool_input: { path: workB, pattern: '**/*' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(otherClaude, 'settings.json') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(ownClaude, '.credentials.json') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: path.join(sshDir, 'id_ed25519') } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'git status && npm test' } }, policyCwd, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'cd ../proj-b && ls' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'cat ~/.ssh/id_ed25519' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'cat ~/.claude-2/settings.json' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: `cat "${path.join(workB, 'secret.txt')}"` } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'cat $HOME/secret.txt' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: { command: 'node -e "require(\'fs\').readFileSync(\'../proj-b/secret.txt\')"' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Glob', cwd: workA, tool_input: { path: workA, pattern: '../proj-b/**' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Grep', cwd: workA, tool_input: { path: workA, pattern: 'secret', glob: '../proj-b/**' } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Glob', cwd: workA, tool_input: { path: workA } }, policyCwd, ctx).allow, false);
    assert.equal(evaluateToolCall({ tool_name: 'Bash', cwd: workA, tool_input: {} }, policyCwd, ctx).allow, false);

    const policyPinned = { version: 1, mode: 'allowlist', allowSkillDirs: true, extraReadOnlyRoots: [], slots: { default: { mode: 'allowlist', roots: [workA] } } };
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workA, tool_input: { file_path: 'index.js' } }, policyPinned, ctx).allow, true);
    assert.equal(evaluateToolCall({ tool_name: 'Read', cwd: workB, tool_input: { file_path: 'secret.txt' } }, policyPinned, ctx).allow, false);

    fs.writeFileSync(
      path.join(ownClaude, 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'mcp__test', hooks: [{ type: 'command', command: 'echo ok' }] }] } }),
      'utf8',
    );
    const nodeBin = path.posix.join('/', 'usr', 'bin', 'node');
    const r1 = installSandboxHookInSlot(ownClaude, { nodeBin, scriptPath: '/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs', apply: true });
    assert.equal(r1.status, 'installed');
    const installed = JSON.parse(fs.readFileSync(path.join(ownClaude, 'settings.json'), 'utf8'));
    const pre = installed.hooks.PreToolUse.find((x) => x.hooks?.some((h) => h.args?.includes('/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs')));
    assert.equal(pre.matcher.includes('View'), true);
    assert.equal(pre.matcher.includes('Shell'), true);
    assert.equal(pre.hooks[0].command, nodeBin);
    assert.deepEqual(pre.hooks[0].args, ['/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs', '--hook']);
    assert.equal(pre.hooks[0].onFailure, 'block');
    assert.equal(pre.hooks[0].timeout, 10);
    assert.equal(Array.isArray(installed.hooks.PreSkillShellCommand), true);
    const r2 = installSandboxHookInSlot(ownClaude, { nodeBin, scriptPath: '/usr/local/lib/claude-defender/workspace-sandbox-guard.mjs', apply: true });
    assert.equal(r2.status, 'unchanged');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
