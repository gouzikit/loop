#!/usr/bin/env node
/**
 * workspace-sandbox-guard.mjs — Zero-dependency Claude Code Workspace Sandbox PreToolUse Hook & CLI
 *
 * Confines every Claude Code account slot strictly to:
 *   - Writable: the active project workspace (launch cwd or slot-pinned allowedRoots)
 *   - Read-only: its OWN skill/command/agent/plugin dirs + shared ~/.agents/skills
 *   - Built-in Skill / MCP / Task / Agent tools
 *
 * Strictly blocks (Fail-Closed, exit code 2):
 *   1. Reading, searching, or editing any file/folder outside the allowed workspace
 *      (including `../` traversal, `~` home browsing, cross-drive paths, and symlink escapes).
 *   2. Cross-slot contamination: reading/touching ANY other Claude/Codex slot directory
 *      (e.g. `.claude-2`, `.claude-3`, `.codex`) or credential files (`.credentials.json`,
 *      `.claude.json`, `auth.json`).
 *   3. Secret & proxy leakage: reading `.ssh`, `.gnupg`, `.aws`, Clash Verge `Script.js`,
 *      Loop `node.json` / `node.token`, or Defender `accounts.json`.
 *   4. Self-tampering: writing/editing `settings.json`, `sandbox-policy.json`, or this guard.
 *   5. Shell escapes (`Bash` / `PowerShell`): `cd` outside workspace, parent traversal,
 *      referencing out-of-workspace absolute user paths, or reading sensitive files.
 *
 * Works uniformly across:
 *   - Local Windows / macOS / Linux Claude Code CLI (`claude-1..N`)
 *   - Local Loop (`VPSCLoop`) automated jobs
 *   - Remote Linux VPS execution nodes (both direct SSH and inside `bwrap` sandboxes)
 *
 * Usage:
 *   # Hook mode (invoked automatically by Claude Code PreToolUse via stdin JSON):
 *   node workspace-sandbox-guard.mjs --hook
 *
 *   # CLI management:
 *   node workspace-sandbox-guard.mjs install [--apply] [--home <dir>] [--node-bin <path>] [--script-path <path>]
 *   node workspace-sandbox-guard.mjs policy set --slot <name> [--mode cwd|allowlist] [--roots <dir1,dir2>]
 *   node workspace-sandbox-guard.mjs policy show
 *   node workspace-sandbox-guard.mjs status [--home <dir>]
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const HOOK_MARKER = 'workspace-sandbox-guard.mjs';

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'View', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Shell']);
const ALWAYS_ALLOWED_TOOLS = new Set([
  'Skill',
  'SlashCommand',
  'TodoWrite',
  'TodoRead',
  'Task',
  'Agent',
  'AskUserQuestion',
  'WebFetch',
  'WebSearch',
  'EnterPlanMode',
  'ExitPlanMode',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TaskOutput',
  'BashOutput',
  'ToolSearch',
  'ListMcpResourcesTool',
]);
const BLOCKED_RESOURCE_TOOLS = new Set(['ReadMcpResourceTool']);
const WEBFETCH_INTERNAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|arpa)$/i;
const WEBFETCH_FORBIDDEN_V4 = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['192.88.99.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32],
]) WEBFETCH_FORBIDDEN_V4.addSubnet(ip, bits, 'ipv4');
const POLICY_VERSION = 1;
const PATTERN_MAX_LENGTH = 4096;
const HOOK_TIMEOUT_SECONDS = 10;

// Sensitive path fragments that are ALWAYS blocked (even on Read, even if inside an allowed root)
const HARD_DENY_PATTERNS = [
  /(?:^|\/)\.credentials\.json(?:$|\/)/i,
  /(?:^|\/)\.claude\.json(?:$|\/)/i,
  /(?:^|\/)auth\.json(?:$|\/)/i,
  /(?:^|\/)node\.token(?:$|\/)/i,
  /(?:^|\/)local\.json(?:$|\/)/i,
  /(?:^|\/)\.ssh(?:$|\/)/i,
  /(?:^|\/)\.gnupg(?:$|\/)/i,
  /(?:^|\/)\.aws(?:$|\/)/i,
  /(?:^|\/)\.kube(?:$|\/)/i,
  /(?:^|\/)authorized_keys(?:$|\/)/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)(?:\.pub)?(?:$|\/)/i,
  /(?:^|\/)clash-verge-rev(?:$|\/)/i,
  /(?:^|\/)io\.github\.clash-verge-rev\.clash-verge-rev(?:$|\/)/i,
  /(?:^|\/)profiles\/script\.js(?:$|\/)/i,
  /(?:^|\/)vpscloop\/control(?:$|\/)/i,
  /(?:^|\/)\.vpsc-node\/node\.json(?:$|\/)/i,
  /(?:^|\/)\.claude-defender\/accounts\.json(?:$|\/)/i,
  /(?:^|\/)claude-multi-account\/accounts\.json(?:$|\/)/i,
  /(?:^|\/)etc\/shadow(?:$|\/)/i,
  /(?:^|\/)etc\/gshadow(?:$|\/)/i,
  /(?:^|\/)etc\/passwd(?:$|\/)/i,
  /(?:^|\/)proc\/self\/(?:environ|cmdline|mem|fd)(?:$|\/)/i,
  /(?:^|\/)run\/vpsc-(?:code-perm|gateway|relay)/i,
  /(?:^|\/)(?:\.npmrc|\.pypirc|\.netrc)(?:$|\/)/i,
  /(?:^|\/)\.config\/gcloud(?:$|\/)/i,
];

const SELF_PROTECT_PATTERNS = [
  /(?:^|\/)workspace-sandbox-guard\.mjs(?:$|\/)/i,
  /(?:^|\/)sandbox-policy\.json(?:$|\/)/i,
  /(?:^|\/)\.claude(?:-[^/]*)?\/settings\.json(?:$|\/)/i,
  /(?:^|\/)\.claude(?:-[^/]*)?\/settings\.local\.json(?:$|\/)/i,
];

// Read-only safe subdirectories inside the active slot's OWN config dir
const OWN_SLOT_RO_SUBDIRS = ['skills', 'commands', 'agents', 'plugins', 'hooks', 'tools'];

// Safe system/runtime binary prefixes allowed in shell commands (executables only, never user data)
const SAFE_BIN_PREFIXES = [
  '/' + 'usr/bin/',
  '/' + 'usr/local/bin/',
  '/' + 'usr/local/lib/',
  '/' + 'bin/',
  '/' + 'sbin/',
  '/' + 'opt/node',
  '/' + 'dev/null',
  'c:/program files/',
  'c:/program files (x86)/',
  'c:/windows/system32/',
];
const SAFE_RUNTIME_NAMES = new Set([
  'node', 'node.exe', 'npm', 'npm.cmd', 'npx', 'npx.cmd', 'git', 'git.exe',
  'bash', 'sh', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe',
  'cat', 'type', 'head', 'tail', 'rg', 'grep', 'find', 'ls', 'dir', 'python', 'python.exe', 'null',
]);

function isSafeRuntimeBinary(normPath) {
  const base = normPath.split('/').pop() || '';
  if (!SAFE_RUNTIME_NAMES.has(base.toLowerCase())) return false;
  if (SAFE_BIN_PREFIXES.some((p) => normPath.startsWith(p))) return true;
  if (/\/appdata\/local\/programs\//i.test(normPath)) return true;
  if (/\/\.claude\/tools\/node[^/]*\/node(?:\.exe)?$/i.test(normPath)) return true;
  return /(?:^|\/)node(?:\.exe)?$/i.test(normPath) && /(?:^|\/)(?:opt|usr|program files|appdata)\//i.test(normPath);
}

function isWindowsDriveRelative(raw) {
  return /^[a-zA-Z]:[^\\/]/.test(String(raw || '').trim());
}

function isWindowsDevicePath(raw) {
  return /^\\\\[?.]\\/.test(String(raw || '').trim());
}

function stripWindowsDevicePrefix(raw) {
  const s = String(raw || '').trim();
  if (/^\\\\\?\\UNC\\/i.test(s)) return `\\\\${s.slice(8)}`;
  const drive = /^\\\\\?\\([a-zA-Z]:)\\(.*)$/.exec(s);
  if (drive) return `${drive[1]}\\${drive[2]}`;
  return s;
}

function pathSyntaxError(raw, { pattern = false } = {}) {
  const s = String(raw || '').trim();
  if (!s) return 'Empty path';
  if (s.includes('\0')) return 'NUL byte in path';
  if (/^(?:file|data|javascript):/i.test(s)) return `URI path is blocked: ${s}`;
  if (isWindowsDriveRelative(s)) return `Drive-relative path is blocked: ${s}`;
  if (isWindowsDevicePath(s) && /^\\\\\.\\/i.test(s)) return `Windows device path is blocked: ${s}`;
  if (pattern && s.length > PATTERN_MAX_LENGTH) return 'Glob pattern is too long';
  if (!pattern && s.length > 32768) return 'Path is too long';
  return null;
}

function isPathLikeToken(raw, previous = '') {
  const s = String(raw || '');
  if (!s || s.startsWith('-') || /^https?:\/\//i.test(s) || /^git@/i.test(s)) return false;
  return s === '~' || s.startsWith('~') || s.startsWith('.') || s.includes('/') || s.includes('\\') ||
    /^[a-zA-Z]:/.test(s) || /\.[a-zA-Z0-9]{1,12}$/.test(s) ||
    /^(?:-C|--work-tree|--git-dir|--directory|--cwd|--chdir)$/i.test(previous);
}

function insideAny(target, roots) {
  return roots.some((root) => isInsideDir(target, root));
}

function rejectSymlinkedRoot(root, label) {
  let cur = path.resolve(root);
  for (let i = 0; i < 128; i++) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return `${label} contains a symlink/reparse point: ${cur}`;
      return null;
    } catch (err) {
      if (err.code !== 'ENOENT') return `${label} cannot be inspected: ${cur}`;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return `${label} has too many path components`;
}

export function toPosixNorm(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed = s.length > 1 && !/^[a-zA-Z]:\/$/.test(s) ? s.replace(/\/+$/, '') : s;
  return IS_WIN ? trimmed.toLowerCase() : trimmed;
}

/**
 * Resolve path canonically, resolving symlinks on the deepest existing ancestor
 * so symlink/junction escapes outside the workspace cannot bypass containment.
 */
export function resolveCanonical(targetPath, cwd, homeDir = os.homedir()) {
  let raw = stripWindowsDevicePrefix(String(targetPath || '').trim());
  if (!raw) return '';
  if (raw === '~') raw = homeDir;
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = path.join(homeDir, raw.slice(2));
  // Translate Git Bash MSYS drive paths (/c/Users/... -> C:/Users/...) on Windows
  if (IS_WIN) {
    const msys = /^\/([a-zA-Z])\/(.*)$/.exec(raw);
    if (msys) raw = `${msys[1].toUpperCase()}:/${msys[2]}`;
  }

  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd || process.cwd(), raw);

  // Walk up until an existing ancestor is found, then realpath it and re-append the non-existent tail
  const tail = [];
  let cur = abs;
  for (let guard = 0; guard < 64; guard++) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      // A dangling link is an existing entry, never a safe missing leaf.
      if (fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  throw Error('Too many unresolved path components');
}

export function isInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  const t = toPosixNorm(targetPath);
  const r = toPosixNorm(rootDir);
  if (t === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return t.startsWith(prefix);
}

export function detectActiveSlot(env = process.env, homeDir = os.homedir()) {
  const cfgDir = env.CLAUDE_CONFIG_DIR
    ? resolveCanonical(env.CLAUDE_CONFIG_DIR, homeDir, homeDir)
    : path.join(resolveCanonical(homeDir, homeDir, homeDir), '.claude');
  const base = path.basename(cfgDir);
  if (base === '.claude') return { slot: 'default', configDir: cfgDir };
  const m = /^\.claude-(.+)$/.exec(base);
  if (m) return { slot: m[1], configDir: cfgDir };
  return { slot: base || 'default', configDir: cfgDir };
}

function isOtherAccountDir(canonicalPath, activeConfigDir, homeDir) {
  const norm = toPosixNorm(canonicalPath);
  const homeNorm = toPosixNorm(resolveCanonical(homeDir, homeDir, homeDir));
  const activeNorm = toPosixNorm(activeConfigDir);

  // Account-private roots stay private even under a wider read-only allowlist.
  if (norm.startsWith(homeNorm + '/') && /^(?:\.codex(?:-[^/]*)?|\.agy-homes)(?:\/|$)/i.test(norm.slice(homeNorm.length + 1))) return true;

  // Check ~/.claude* under homeDir
  if (norm.startsWith(`${homeNorm}/.claude`)) {
    const rest = norm.slice(homeNorm.length + 1);
    const topDir = rest.split('/')[0]; // e.g. ".claude", ".claude-2", ".claude-3"
    const fullTop = `${homeNorm}/${topDir}`;
    if (fullTop !== activeNorm) {
      // Allow ONLY ~/.claude-defender (not accounts.json, handled by HARD_DENY_PATTERNS) if explicitly in RO roots
      if (topDir === '.claude-defender') return false;
      return true;
    }
  }
  return false;
}

export function isHardDeniedPath(canonicalPath, { activeConfigDir, homeDir, isWrite = false }) {
  const norm = toPosixNorm(canonicalPath);
  for (const re of HARD_DENY_PATTERNS) {
    if (re.test(norm)) return `Blocked sensitive credential/proxy path: ${canonicalPath}`;
  }
  if (isWrite) {
    for (const re of SELF_PROTECT_PATTERNS) {
      if (re.test(norm)) return `Blocked self-tampering write to protected config/guard: ${canonicalPath}`;
    }
  }
  if (isOtherAccountDir(canonicalPath, activeConfigDir, homeDir)) {
    return `Blocked cross-account directory access (anti-contamination): ${canonicalPath}`;
  }
  // Inside OWN slot config dir, ONLY allow safe read-only skill/command/agent/plugin/hook subdirs
  if (isInsideDir(canonicalPath, activeConfigDir)) {
    if (isWrite) return `Blocked write inside Claude config directory: ${canonicalPath}`;
    const rel = toPosixNorm(path.relative(activeConfigDir, canonicalPath));
    const top = rel.split('/')[0];
    if (!OWN_SLOT_RO_SUBDIRS.includes(top)) {
      return `Blocked access to private Claude slot file (${top || 'root'}): ${canonicalPath}`;
    }
  }
  return null;
}

export function defaultPolicyPath(homeDir = os.homedir()) {
  const systemPaths = IS_WIN ? [] : ['/etc/claude-defender/sandbox-policy.json', '/usr/local/lib/sandbox-policy.json'];
  for (const systemPath of systemPaths) if (fs.existsSync(systemPath)) return systemPath;
  return path.join(homeDir, '.claude-defender', 'sandbox-policy.json');
}

export function loadSandboxPolicy(policyPath = defaultPolicyPath()) {
  const policyLink = (() => {
    try { return fs.lstatSync(policyPath).isSymbolicLink(); } catch (err) { return err.code !== 'ENOENT'; }
  })();
  if (policyLink) throw new Error(`Refusing symlinked sandbox policy: ${policyPath}`);
  if (!fs.existsSync(policyPath)) {
    return {
      version: POLICY_VERSION,
      mode: 'cwd',
      allowSkillDirs: true,
      extraReadOnlyRoots: [],
      trustedMcpTools: [],
      webFetchAllowedHosts: [],
      webFetchAllowHttp: false,
      slots: {},
    };
  }
  const raw = fs.readFileSync(policyPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw); // Fail-closed: throws if corrupted JSON
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid sandbox-policy.json');
  if (Number(parsed.version) !== POLICY_VERSION) throw new Error(`Unsupported sandbox-policy version: ${parsed.version}`);
  if (!['cwd', 'allowlist'].includes(parsed.mode)) throw new Error(`Invalid sandbox-policy mode: ${parsed.mode}`);
  if (parsed.allowSkillDirs !== undefined && typeof parsed.allowSkillDirs !== 'boolean') throw new Error('Invalid allowSkillDirs');
  if (parsed.extraReadOnlyRoots !== undefined && (!Array.isArray(parsed.extraReadOnlyRoots) || parsed.extraReadOnlyRoots.some((x) => typeof x !== 'string' || !x.trim())))
    throw new Error('Invalid extraReadOnlyRoots');
  if (parsed.trustedMcpTools !== undefined && (!Array.isArray(parsed.trustedMcpTools) || parsed.trustedMcpTools.some((x) => typeof x !== 'string' || !(/^(?:mcp__[A-Za-z0-9_.-]+(?:\*|[A-Za-z0-9_.-]*)|ReadMcpResourceTool)$/.test(x)))))
    throw new Error('Invalid trustedMcpTools');
  if (parsed.webFetchAllowedHosts !== undefined && (!Array.isArray(parsed.webFetchAllowedHosts) || parsed.webFetchAllowedHosts.some((x) => typeof x !== 'string' || !/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(x))))
    throw new Error('Invalid webFetchAllowedHosts');
  if (parsed.webFetchAllowHttp !== undefined && typeof parsed.webFetchAllowHttp !== 'boolean') throw new Error('Invalid webFetchAllowHttp');
  if (parsed.slots !== undefined && (!parsed.slots || typeof parsed.slots !== 'object' || Array.isArray(parsed.slots))) throw new Error('Invalid slots');
  for (const [slot, value] of Object.entries(parsed.slots || {})) {
    if (!/^[A-Za-z0-9_-]+$/.test(slot) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid slot policy: ${slot}`);
    if (value.mode !== undefined && !['cwd', 'allowlist'].includes(value.mode)) throw new Error(`Invalid slot mode: ${slot}`);
    for (const key of ['roots', 'readOnlyRoots']) {
      if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].some((x) => typeof x !== 'string' || !x.trim()))) throw new Error(`Invalid ${key}: ${slot}`);
    }
  }
  return {
    version: POLICY_VERSION,
    mode: parsed.mode,
    allowSkillDirs: parsed.allowSkillDirs !== false,
    extraReadOnlyRoots: Array.isArray(parsed.extraReadOnlyRoots) ? parsed.extraReadOnlyRoots : [],
    trustedMcpTools: Array.isArray(parsed.trustedMcpTools) ? [...parsed.trustedMcpTools] : [],
    webFetchAllowedHosts: Array.isArray(parsed.webFetchAllowedHosts) ? [...parsed.webFetchAllowedHosts] : [],
    webFetchAllowHttp: parsed.webFetchAllowHttp === true,
    slots: parsed.slots && typeof parsed.slots === 'object' ? parsed.slots : {},
  };
}

function buildEffectiveRoots(event, policy, env, homeDir) {
  const { slot, configDir } = detectActiveSlot(env, homeDir);
  const slotPolicy = (policy.slots && policy.slots[slot]) || {};
  const mode = slotPolicy.mode || policy.mode || 'cwd';
  const sessionRaw = event.cwd || process.cwd();
  const rootErrors = [];
  const sessionLinkErr = rejectSymlinkedRoot(sessionRaw, 'Session cwd');
  if (sessionLinkErr) rootErrors.push(sessionLinkErr);
  const sessionCwd = resolveCanonical(sessionRaw, process.cwd(), homeDir);
  if (!sessionCwd || !fs.statSync(sessionCwd, { throwIfNoEntry: false })?.isDirectory?.()) rootErrors.push(`Invalid session cwd: ${sessionCwd}`);
  const configuredRoots = Array.isArray(slotPolicy.roots) && slotPolicy.roots.length ? slotPolicy.roots : [];

  let writableRoots = [];
  if (mode === 'allowlist' || configuredRoots.length > 0) {
    writableRoots = configuredRoots.map((r) => {
      if (typeof r !== 'string' || !r.trim()) { rootErrors.push('Invalid configured writable root'); return ''; }
      const syntax = pathSyntaxError(r);
      if (syntax || !(path.isAbsolute(r) || r.startsWith('~') || (IS_WIN && /^\/[a-zA-Z]\//.test(r)))) {
        rootErrors.push(`Configured writable root must be absolute: ${r}`);
        return '';
      }
      const rawLinkErr = rejectSymlinkedRoot(r, 'Writable root');
      if (rawLinkErr) rootErrors.push(rawLinkErr);
      const resolved = resolveCanonical(r, sessionCwd, homeDir);
      const linkErr = rejectSymlinkedRoot(resolved, 'Writable root');
      if (linkErr) rootErrors.push(linkErr);
      return resolved;
    }).filter(Boolean);
  } else {
    writableRoots = [sessionCwd];
  }
  for (const root of writableRoots) {
    const linkErr = rejectSymlinkedRoot(root, 'Writable root');
    if (linkErr && !rootErrors.includes(linkErr)) rootErrors.push(linkErr);
  }

  const readOnlyRoots = [];
  if (policy.allowSkillDirs !== false) {
    const sharedRaw = path.join(homeDir, '.agents', 'skills');
    const sharedRawErr = rejectSymlinkedRoot(sharedRaw, 'Shared skills root');
    if (sharedRawErr) rootErrors.push(sharedRawErr);
    const sharedSkills = resolveCanonical(sharedRaw, homeDir, homeDir);
    const sharedErr = rejectSymlinkedRoot(sharedSkills, 'Shared skills root');
    if (sharedErr) rootErrors.push(sharedErr); else readOnlyRoots.push(sharedSkills);
    for (const sub of OWN_SLOT_RO_SUBDIRS) {
      const ownRaw = path.join(configDir, sub);
      const ownRawErr = rejectSymlinkedRoot(ownRaw, `Own ${sub} root`);
      if (ownRawErr) rootErrors.push(ownRawErr);
      const own = resolveCanonical(ownRaw, homeDir, homeDir);
      const ownErr = rejectSymlinkedRoot(own, `Own ${sub} root`);
      if (ownErr) rootErrors.push(ownErr); else readOnlyRoots.push(own);
    }
  }
  for (const extra of [...(policy.extraReadOnlyRoots || []), ...(slotPolicy.readOnlyRoots || [])]) {
    if (typeof extra !== 'string' || !extra.trim() || (!path.isAbsolute(extra) && !extra.startsWith('~'))) {
      rootErrors.push(`Configured read-only root must be absolute: ${extra}`);
      continue;
    }
    const rawLinkErr = rejectSymlinkedRoot(extra, 'Read-only root');
    if (rawLinkErr) rootErrors.push(rawLinkErr);
    const resolved = resolveCanonical(extra, sessionCwd, homeDir);
    const linkErr = rejectSymlinkedRoot(resolved, 'Read-only root');
    if (linkErr) rootErrors.push(linkErr); else readOnlyRoots.push(resolved);
  }

  return { slot, configDir, mode, sessionCwd, writableRoots, readOnlyRoots, rootErrors };
}

function inspectShellCommand(command, ctx, homeDir) {
  if (typeof command !== 'string' || !command.trim()) return 'Invalid shell command (Fail-Closed)';
  const cmd = String(command || '').trim();
  if (!cmd) return null;
  const normCmd = cmd.replace(/\\/g, '/');

  const dynamicShellPatterns = [
    /(?:^|[\s;&|()])\$env:[A-Za-z_][A-Za-z0-9_]*/i,
    /(?:^|[\s;&|()])\$[A-Za-z_][A-Za-z0-9_]*/,
    /%[A-Za-z_][A-Za-z0-9_]*%/,
    /\$\(|\$\{|`[^`]*`/,
    /(?:^|[\s;&|()])(?:node|node\.exe|python|python3|perl|ruby|deno|bun)\s+(?:-e|-c|--eval|--exec|--compile|--input-type)/i,
    /(?:^|[\s;&|()])(?:bash|sh|zsh|cmd|cmd\.exe|powershell|powershell\.exe|pwsh|pwsh\.exe)\s+(?:-c|\/c|\/k|-command|-encodedcommand|-encodedarguments)/i,
    /(?:^|[\s;&|()])(?:eval|invoke-expression|iex)\b/i,
  ];
  for (const re of dynamicShellPatterns) {
    if (re.test(cmd)) return `Shell expansion or nested interpreter is blocked (${re.source})`;
  }

  // 1. Direct sensitive keywords/paths anywhere in shell command
  const shellDenyPatterns = [
    /\.credentials\.json/i,
    /\.claude\.json/i,
    /clash-verge-rev/i,
    /profiles\/script\.js/i,
    /vpscloop\/control/i,
    /\.vpsc-node\/node\.json/i,
    /node\.token/i,
    /workspace-sandbox-guard\.mjs/i,
    /sandbox-policy\.json/i,
    /\/etc\/shadow\b/i,
    /authorized_keys/i,
    /\.ssh(?:\/|\b)/i,
    /\.gnupg(?:\/|\b)/i,
    /\.aws(?:\/|\b)/i,
    /id_(?:rsa|ed25519|ecdsa)\b/i,
  ];
  for (const re of shellDenyPatterns) {
    if (re.test(normCmd)) {
      return `Shell command references blocked sensitive path (${re.source})`;
    }
  }

  // Enforce account boundaries even when the shell expands the home directory.
  const slotDirMatches = normCmd.match(/\.claude(?:-[a-zA-Z0-9_-]+)?|\.codex(?:-[a-zA-Z0-9_-]+)?\b|\.agy-homes\b/gi) || [];
  const activeBase = path.basename(ctx.configDir).toLowerCase();
  for (const m of slotDirMatches) {
    const ml = m.toLowerCase();
    if (ml === '.claude-defender') continue;
    // Allow invoking the shared Node runtime under .claude/tools/node*
    if (ml === '.claude' && /\.claude\/tools\/node[^/\s]*\/node(?:\.exe)?/i.test(normCmd)) continue;
    if (ml === '.codex' || ml !== activeBase) {
      return `Shell command references cross-account directory (${m})`;
    }
  }

  // Block writing/modifying settings.json via shell
  if (/settings\.json/i.test(normCmd) && /(?:>|tee\b|sed\s+-i|Set-Content|Out-File|rm\b|del\b|mv\b|cp\b|Move-Item|Remove-Item)/i.test(normCmd)) {
    return 'Shell command attempts to modify protected settings.json';
  }

  // 2. Check `cd` / `Set-Location` / `pushd` targets
  const cdRegex = /(?:^|[;&|]\s*)(?:cd|chdir|pushd|Set-Location|sl)\s+(?:-[A-Za-z]+\s+)*("([^"]+)"|'([^']+)'|([^\s;&|]+))/gi;
  let cdMatch;
  while ((cdMatch = cdRegex.exec(cmd)) !== null) {
    const target = cdMatch[2] || cdMatch[3] || cdMatch[4] || '';
    if (!target || target === '-') continue;
    const resolved = resolveCanonical(target, ctx.sessionCwd, homeDir);
    if (!ctx.writableRoots.some((r) => isInsideDir(resolved, r))) {
      return `Shell directory change escapes allowed workspace: ${target} -> ${resolved}`;
    }
  }

  // 3. Check explicit parent traversal (`../` or `..\`) tokens that escape workspace
  const tokenRegex = /"([^"]+)"|'([^']+)'|([^\s;&|<>]+)/g;
  let tok;
  let tokenIndex = 0;
  let previousToken = '';
  while ((tok = tokenRegex.exec(cmd)) !== null) {
    const rawTok = tok[1] || tok[2] || tok[3] || '';
    tokenIndex++;
    if (!rawTok) continue;

    const syntax = pathSyntaxError(rawTok);
    if (syntax && isPathLikeToken(rawTok, previousToken)) return `Shell path rejected: ${syntax}`;

    // Handle `~` home paths
    if (rawTok === '~' || rawTok.startsWith('~/') || rawTok.startsWith('~\\')) {
      const resolved = resolveCanonical(rawTok, ctx.sessionCwd, homeDir);
      const denyReason = isHardDeniedPath(resolved, { activeConfigDir: ctx.configDir, homeDir, isWrite: false });
      if (denyReason) return denyReason;
      const inWritable = ctx.writableRoots.some((r) => isInsideDir(resolved, r));
      const inReadOnly = ctx.readOnlyRoots.some((r) => isInsideDir(resolved, r));
      if (!inWritable && !inReadOnly) {
        return `Shell path escapes workspace via home (~): ${rawTok}`;
      }
      previousToken = rawTok;
      continue;
    }

    // Handle parent traversal (`..`)
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawTok)) {
      const resolved = resolveCanonical(rawTok, ctx.sessionCwd, homeDir);
      if (!ctx.writableRoots.some((r) => isInsideDir(resolved, r))) {
        return `Shell relative path escapes allowed workspace: ${rawTok} -> ${resolved}`;
      }
      previousToken = rawTok;
      continue;
    }

    // Handle Windows drive paths, UNC/device paths, Git Bash MSYS paths and every POSIX absolute path.
    const isWinAbs = /^[a-zA-Z]:[\\/]/.test(rawTok) || /^\\[^\\]/.test(rawTok) || /^\\\\/.test(rawTok);
    const isMsysAbs = IS_WIN && /^\/[a-zA-Z]\//.test(rawTok);
    const isUnixAbs = /^\//.test(rawTok);
    const pathLike = isPathLikeToken(rawTok, previousToken);
    if (isWinAbs || isMsysAbs || isUnixAbs || pathLike) {
      const resolved = resolveCanonical(rawTok, ctx.sessionCwd, homeDir);
      const normTok = toPosixNorm(resolved);
      // Safe runtime exceptions are limited to the first executable token. A data file
      // under /usr, Program Files, or System32 never inherits executable trust.
      if (tokenIndex === 1 && isSafeRuntimeBinary(normTok)) {
        previousToken = rawTok;
        continue;
      }
      const denyReason = isHardDeniedPath(resolved, { activeConfigDir: ctx.configDir, homeDir, isWrite: false });
      if (denyReason) return denyReason;
      const inWritable = ctx.writableRoots.some((r) => isInsideDir(resolved, r));
      const inReadOnly = ctx.readOnlyRoots.some((r) => isInsideDir(resolved, r));
      if (!inWritable && !inReadOnly) {
        return `Shell absolute path outside allowed workspace: ${rawTok}`;
      }
    }
    previousToken = rawTok;
  }

  return null;
}

function trustedMcpTool(toolName, policy) {
  const list = Array.isArray(policy?.trustedMcpTools) ? policy.trustedMcpTools : [];
  return list.some((entry) => {
    if (entry === toolName) return true;
    if (entry.endsWith('*')) return toolName.startsWith(entry.slice(0, -1));
    return false;
  });
}

function normalizedWebHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function nonCanonicalNumericHost(host) {
  const labels = host.split('.');
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (labels.length < 2) return true;
  if (labels.some((label) => /^0x[0-9a-f]+$/i.test(label))) return true;
  if (/^(?:0[0-7]+|\d+)(?:\.(?:0[0-7]+|\d+)){1,3}$/.test(host)) return true;
  if (labels.every((label) => /^\d+$/.test(label))) return true;
  if (/^\d+$/.test(labels.at(-1))) return true;
  return false;
}

function webHostAllowed(host, policy) {
  const allowlist = Array.isArray(policy?.webFetchAllowedHosts) ? policy.webFetchAllowedHosts : [];
  if (!allowlist.length) return true;
  return allowlist.some((entry) => {
    const value = normalizedWebHost(entry);
    if (!value) return false;
    if (value.startsWith('*.')) return host.endsWith(`.${value.slice(2)}`);
    return host === value;
  });
}

function skillInputError(toolName, input) {
  if (!['Skill', 'SlashCommand'].includes(toolName)) return null;
  const value = input?.skill ?? input?.command ?? input?.name;
  if (value === undefined) return 'Missing Skill or SlashCommand name';
  if (typeof value !== 'string' || !value.trim() || value.length > 256) return 'Invalid Skill or SlashCommand name';
  if (pathSyntaxError(value) || /[\\/]/.test(value) || /\.\./.test(value)) return `Skill path is blocked: ${value}`;
  return null;
}

function webInputError(toolName, input, policy) {
  if (toolName !== 'WebFetch') return null;
  if (typeof input?.url !== 'string' || !input.url.trim()) return 'WebFetch.url is required';
  // URL 会把数字、八进制和十六进制 IPv4 改写为点分十进制，须保留原始主机名。
  const rawHost = /^https?:\/\/([^\s\\/?#@:]+)(?::\d+)?(?:[/?#]|$)/i.exec(input.url)?.[1];
  if (!rawHost || /[\x00-\x1f\x7f\\]/.test(input.url)) return 'WebFetch URL authority is invalid';
  let parsed;
  try { parsed = new URL(input.url); } catch { return 'WebFetch.url is invalid'; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return `WebFetch protocol is blocked: ${parsed.protocol}`;
  if (parsed.protocol === 'http:' && policy?.webFetchAllowHttp !== true) return 'WebFetch plain HTTP is disabled by policy';
  if (parsed.username || parsed.password) return 'WebFetch URLs with embedded credentials are blocked';
  const host = normalizedWebHost(parsed.hostname);
  if (!host) return 'WebFetch URL has no host';
  if (host.includes(':') || net.isIP(host) === 6) return 'WebFetch IPv6 literals are blocked';
  if (net.isIP(host) === 4) {
    if (rawHost !== host) return 'WebFetch non-canonical IPv4 is blocked';
    if (WEBFETCH_FORBIDDEN_V4.check(host, 'ipv4')) return `WebFetch private or reserved IPv4 is blocked: ${host}`;
  } else {
    if (host.length > 253 || host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return 'WebFetch invalid hostname';
    if (WEBFETCH_INTERNAL_SUFFIX.test(host)) return `WebFetch internal hostname is blocked: ${host}`;
    if (nonCanonicalNumericHost(host)) return `WebFetch non-canonical numeric hostname is blocked: ${host}`;
  }
  if (!webHostAllowed(host, policy)) return `WebFetch host is outside the configured allowlist: ${host}`;
  return null;
}

function patternError(toolName, input, ctx, homeDir) {
  const checks = [];
  if (toolName === 'Glob') {
    if (typeof input.pattern !== 'string' || !input.pattern.trim()) return 'Glob.pattern is required and must be a non-empty string';
    checks.push(['Glob.pattern', input.pattern]);
  }
  if (toolName === 'Grep' && input.glob !== undefined) {
    if (typeof input.glob !== 'string' || !input.glob.trim()) return 'Grep.glob must be a non-empty string when provided';
    checks.push(['Grep.glob', input.glob]);
  }
  for (const [label, raw] of checks) {
    const syntax = pathSyntaxError(raw, { pattern: true });
    if (syntax) return `${label} rejected: ${syntax}`;
    const baseRaw = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : ctx.sessionCwd;
    const base = resolveCanonical(baseRaw, ctx.sessionCwd, homeDir);
    const resolved = resolveCanonical(raw, base, homeDir);
    const hardDeny = isHardDeniedPath(resolved, { activeConfigDir: ctx.configDir, homeDir, isWrite: false });
    if (hardDeny) return hardDeny;
    if (!insideAny(resolved, [...ctx.writableRoots, ...ctx.readOnlyRoots])) {
      return `${label} escapes allowed roots: ${raw} -> ${resolved}`;
    }
  }
  return null;
}

/**
 * Evaluate a Claude Code PreToolUse hook event against the workspace sandbox policy.
 * Returns { allow: boolean, reason?: string }.
 */
export function evaluateToolCall(event, policy, options) {
  try { return checkToolCall(event, policy, options); }
  catch { return { allow: false, reason: 'Cannot verify workspace paths or access policy (Fail-Closed)' }; }
}

function checkToolCall(event, policy, { env = process.env, homeDir = os.homedir() } = {}) {
  if (!event || typeof event !== 'object') {
    return { allow: false, reason: 'Invalid PreToolUse event payload (Fail-Closed)' };
  }
  const toolName = String(event.tool_name || '');
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};

  const skillErr = skillInputError(toolName, input);
  if (skillErr) return { allow: false, reason: skillErr };
  const webErr = webInputError(toolName, input, policy);
  if (webErr) return { allow: false, reason: webErr };
  if (BLOCKED_RESOURCE_TOOLS.has(toolName)) {
    return trustedMcpTool(toolName, policy)
      ? { allow: true }
      : { allow: false, reason: `MCP resource reads are blocked by the workspace sandbox unless explicitly trusted: ${toolName}` };
  }
  if (ALWAYS_ALLOWED_TOOLS.has(toolName)) {
    return { allow: true };
  }
  if (toolName.startsWith('mcp__')) {
    return trustedMcpTool(toolName, policy)
      ? { allow: true }
      : { allow: false, reason: `Untrusted MCP tool is blocked: ${toolName}` };
  }
  if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName) && !SHELL_TOOLS.has(toolName)) {
    return { allow: false, reason: `Unknown Claude tool is blocked: ${toolName || '(empty)'}` };
  }

  const ctx = buildEffectiveRoots(event, policy, env, homeDir);
  if (ctx.rootErrors.length) return { allow: false, reason: ctx.rootErrors.join('; ') };

  // In strict allowlist mode, verify session cwd itself is inside an allowed root
  if (ctx.mode === 'allowlist') {
    if (!ctx.writableRoots.length) {
      return { allow: false, reason: `Slot "${ctx.slot}" is in allowlist mode with no configured roots` };
    }
    if (!ctx.writableRoots.some((r) => isInsideDir(ctx.sessionCwd, r))) {
      return {
        allow: false,
        reason: `Slot "${ctx.slot}" is restricted to [${ctx.writableRoots.join(', ')}]; current cwd "${ctx.sessionCwd}" is outside sandbox`,
      };
    }
  }

  // File read / search / write tools
  if (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
    const isWrite = WRITE_TOOLS.has(toolName);
    const candidates = [];
    for (const key of ['file_path', 'path', 'notebook_path', 'directory']) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim()))
        return { allow: false, reason: `${toolName} path field is invalid: ${key}` };
      if (typeof input[key] === 'string' && input[key].trim()) candidates.push(input[key].trim());
    }
    // Glob / Grep without explicit path defaults to sessionCwd
    if (!candidates.length) {
      candidates.push(ctx.sessionCwd);
    }

    for (const rawTarget of candidates) {
      const syntax = pathSyntaxError(rawTarget);
      if (syntax) return { allow: false, reason: `${toolName} path rejected: ${syntax}` };
      const resolved = resolveCanonical(rawTarget, ctx.sessionCwd, homeDir);
      const hardDeny = isHardDeniedPath(resolved, {
        activeConfigDir: ctx.configDir,
        homeDir,
        isWrite,
      });
      if (hardDeny) return { allow: false, reason: hardDeny };

      const inWritable = ctx.writableRoots.some((r) => isInsideDir(resolved, r));
      if (isWrite) {
        if (!inWritable) {
          return {
            allow: false,
            reason: `Sandbox blocked ${toolName} outside allowed workspace: "${resolved}" (allowed: ${ctx.writableRoots.join(', ')})`,
          };
        }
      } else {
        const inReadOnly = ctx.readOnlyRoots.some((r) => isInsideDir(resolved, r));
        if (!inWritable && !inReadOnly) {
          return {
            allow: false,
            reason: `Sandbox blocked ${toolName} outside allowed workspace & skill dirs: "${resolved}" (allowed workspace: ${ctx.writableRoots.join(', ')})`,
          };
        }
      }
    }
    const patternErr = patternError(toolName, input, ctx, homeDir);
    if (patternErr) return { allow: false, reason: patternErr };
    return { allow: true };
  }

  // Shell execution tools (Bash / PowerShell)
  if (SHELL_TOOLS.has(toolName)) {
    const shellErr = inspectShellCommand(input.command, ctx, homeDir);
    if (shellErr) return { allow: false, reason: shellErr };
    return { allow: true };
  }

  return { allow: false, reason: `Tool is not in the sandbox allowlist: ${toolName}` };
}

// ---------------------------------------------------------------- Installation & Policy CLI

function discoverClaudeSlotDirs(homeDir) {
  const dirs = [];
  try {
    for (const ent of fs.readdirSync(homeDir, { withFileTypes: true })) {
      if (!/^\.claude(?:-[A-Za-z0-9_-]+)?$/.test(ent.name) || ent.name === '.claude-defender') continue;
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      {
        dirs.push({
          slot: ent.name === '.claude' ? 'default' : ent.name.slice('.claude-'.length),
          dir: path.join(homeDir, ent.name),
        });
      }
    }
  } catch { /* ignore */ }
  return dirs.sort((a, b) => a.slot.localeCompare(b.slot));
}

export function installSandboxHookInSlot(slotDir, { nodeBin = process.execPath, scriptPath, apply = false } = {}) {
  const settingsFile = path.join(slotDir, 'settings.json');
  try {
    if (fs.lstatSync(slotDir).isSymbolicLink()) return { status: 'error', file: settingsFile, error: 'Refusing symlinked Claude slot directory' };
    if (fs.existsSync(settingsFile) && fs.lstatSync(settingsFile).isSymbolicLink()) return { status: 'error', file: settingsFile, error: 'Refusing symlinked settings file' };
  } catch (err) {
    if (err.code !== 'ENOENT') return { status: 'error', file: settingsFile, error: `Cannot inspect slot: ${err.message}` };
  }
  const command = String(nodeBin);
  const args = [String(scriptPath), '--hook'];
  const hookCommand = { type: 'command', command, args, timeout: HOOK_TIMEOUT_SECONDS, onFailure: 'block' };

  let settings = {};
  if (fs.existsSync(settingsFile)) {
    const raw = fs.readFileSync(settingsFile);
    try {
      settings = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
    } catch {
      // A parser error can include the contents of the private settings file.
      if (apply) {
        try { fs.writeFileSync(settingsFile + '.corrupt-' + Date.now(), raw, { mode: 0o600, flag: 'wx' }); }
        catch { return { status: 'error', file: settingsFile, error: 'Invalid settings, backup failed, refusing to overwrite' }; }
      }
      return { status: 'error', file: settingsFile, error: 'Invalid JSON object in settings.json, refusing to overwrite' };
    }
  }

  const hooks = settings.hooks && typeof settings.hooks === 'object' ? { ...settings.hooks } : {};
  const preList = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];
  const matcher = '*';
  const entry = {
    matcher,
    hooks: [hookCommand],
  };
  const skillEntry = {
    matcher: 'Bash|PowerShell|Shell',
    hooks: [{ ...hookCommand }],
  };

  const existingIdx = preList.findIndex((item) =>
    Array.isArray(item?.hooks) && item.hooks.some((h) => String(h?.command || '').includes(HOOK_MARKER) || (Array.isArray(h?.args) && h.args.some((x) => String(x).includes(HOOK_MARKER)))),
  );
  const preSkillList = Array.isArray(hooks.PreSkillShellCommand) ? [...hooks.PreSkillShellCommand] : [];
  const existingSkillIdx = preSkillList.findIndex((item) =>
    Array.isArray(item?.hooks) && item.hooks.some((h) => String(h?.command || '').includes(HOOK_MARKER) || (Array.isArray(h?.args) && h.args.some((x) => String(x).includes(HOOK_MARKER)))),
  );

  const existing = existingIdx >= 0 ? preList[existingIdx]?.hooks?.[0] || {} : {};
  const preUpToDate = existingIdx >= 0 && existing.command === command && JSON.stringify(existing.args) === JSON.stringify(args) &&
    existing.onFailure === 'block' && existing.timeout === HOOK_TIMEOUT_SECONDS && preList[existingIdx]?.matcher === matcher;
  const skillHook = existingSkillIdx >= 0 ? preSkillList[existingSkillIdx]?.hooks?.[0] || {} : {};
  const skillUpToDate = existingSkillIdx >= 0 && preSkillList[existingSkillIdx]?.matcher === skillEntry.matcher &&
    skillHook.command === command && JSON.stringify(skillHook.args) === JSON.stringify(args) && skillHook.onFailure === 'block' &&
    skillHook.timeout === HOOK_TIMEOUT_SECONDS;
  if (preUpToDate && skillUpToDate) return { status: 'unchanged', file: settingsFile, command, args };
  if (existingIdx >= 0) preList[existingIdx] = entry;
  else preList.push(entry);
  if (existingSkillIdx >= 0) preSkillList[existingSkillIdx] = skillEntry;
  else preSkillList.push(skillEntry);

  if (!apply) {
    return { status: existingIdx >= 0 ? 'would-update' : 'would-install', file: settingsFile, command, args };
  }

  fs.mkdirSync(slotDir, { recursive: true });
  if (fs.existsSync(settingsFile)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(settingsFile, `${settingsFile}.bak-${stamp}`);
  }
  hooks.PreToolUse = preList;
  hooks.PreSkillShellCommand = preSkillList;
  settings.hooks = hooks;
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { status: existingIdx >= 0 || existingSkillIdx >= 0 ? 'updated' : 'installed', file: settingsFile, command, args };
}

function saveSandboxPolicy(policy, policyPath = defaultPolicyPath()) {
  const dir = path.dirname(policyPath);
  fs.mkdirSync(dir, { recursive: true });
  try { if (fs.lstatSync(policyPath).isSymbolicLink()) throw new Error(`Refusing symlinked policy: ${policyPath}`); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (fs.existsSync(policyPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(policyPath, `${policyPath}.bak-${stamp}`);
  }
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function runHookMode() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const event = JSON.parse(raw);
    const homeDir = os.homedir();
    // Hook mode deliberately ignores policy environment overrides. A caller can
    // choose an alternate policy only through the administrative CLI.
    const policyPath = defaultPolicyPath(homeDir);
    const policy = loadSandboxPolicy(policyPath);
    const decision = evaluateToolCall(event, policy, { env: process.env, homeDir });
    if (!decision.allow) {
      const payload = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[Claude Defender Sandbox] ${decision.reason}`,
        },
      };
      process.stdout.write(JSON.stringify(payload) + '\n');
      process.stderr.write(`[Claude Defender Sandbox] BLOCKED: ${decision.reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    // Fail-Closed: never silently allow on parse/policy error
    process.stderr.write('[Claude Defender Sandbox] Fail-Closed block (invalid input or policy)\n');
    process.exit(2);
  }
}

function runCli(argv) {
  if (argv.includes('--hook')) {
    runHookMode();
    return;
  }

  const cmd = argv[0] || 'status';
  if (cmd === '-h' || cmd === '--help') {
    console.log(`Claude Defender · Workspace Sandbox Guard (PreToolUse Hook & CLI)

Usage:
  node workspace-sandbox-guard.mjs install [--apply] [--home <dir>] [--node-bin <path>] [--script-path <path>]
  node workspace-sandbox-guard.mjs policy show [--policy <path>]
  node workspace-sandbox-guard.mjs policy set --slot <name> [--mode cwd|allowlist] [--roots <dir1,dir2>] [--ro-roots <dir1,dir2>]
  node workspace-sandbox-guard.mjs status [--home <dir>]
  node workspace-sandbox-guard.mjs --hook   (invoked by Claude Code PreToolUse via stdin)
`);
    process.exit(0);
  }

  const getOpt = (flag, fallback = '') => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : fallback;
  };
  const homeDir = getOpt('--home', os.homedir());
  const policyPath = getOpt('--policy', defaultPolicyPath(homeDir));

  if (cmd === 'install') {
    const apply = argv.includes('--apply');
    const nodeBin = getOpt('--node-bin', process.execPath);
    const scriptPath = getOpt('--script-path', path.resolve(fileURLToPath(import.meta.url)));
    const slots = discoverClaudeSlotDirs(homeDir);
    if (!slots.length) {
      console.log(`[workspace-sandbox] No ~/.claude* slots found under ${homeDir}`);
      process.exit(0);
    }
    if (apply && !fs.existsSync(policyPath)) {
      saveSandboxPolicy(loadSandboxPolicy(policyPath), policyPath);
    }
    for (const s of slots) {
      const res = installSandboxHookInSlot(s.dir, { nodeBin, scriptPath, apply });
      console.log(`  [${s.slot}] ${res.status}: ${res.file}${res.error ? ` (${res.error})` : ''}`);
    }
    if (!apply) {
      console.log('Dry-run complete. Re-run with --apply to write PreToolUse sandbox hooks.');
    }
    return;
  }

  if (cmd === 'policy') {
    const sub = argv[1] || 'show';
    const policy = loadSandboxPolicy(policyPath);
    if (sub === 'show') {
      console.log(JSON.stringify({ policyPath, ...policy }, null, 2));
      return;
    }
    if (sub === 'set') {
      const slot = getOpt('--slot', '');
      const mode = getOpt('--mode', '');
      const rootsRaw = getOpt('--roots', '');
      const roRaw = getOpt('--ro-roots', '');
      if (mode && !['cwd', 'allowlist'].includes(mode)) throw new Error(`Invalid policy mode: ${mode}`);
      if (!slot) {
        if (mode) policy.mode = mode;
      } else {
        const cur = policy.slots[slot] && typeof policy.slots[slot] === 'object' ? { ...policy.slots[slot] } : {};
        if (mode) cur.mode = mode;
        if (rootsRaw) {
          cur.roots = rootsRaw.split(',').map((x) => x.trim()).filter(Boolean);
          if (!mode) cur.mode = 'allowlist';
        }
        if (roRaw) {
          cur.readOnlyRoots = roRaw.split(',').map((x) => x.trim()).filter(Boolean);
        }
        policy.slots[slot] = cur;
      }
      saveSandboxPolicy(policy, policyPath);
      console.log(`[workspace-sandbox] Policy updated: ${policyPath}`);
      console.log(JSON.stringify(policy, null, 2));
      return;
    }
    throw new Error(`Unknown policy subcommand: ${sub}`);
  }

  if (cmd === 'status') {
    const policy = loadSandboxPolicy(policyPath);
    const slots = discoverClaudeSlotDirs(homeDir);
    console.log(`=== Claude Defender · Workspace Sandbox Status ===`);
    console.log(`Policy: ${policyPath} (exists=${fs.existsSync(policyPath)}, defaultMode=${policy.mode})`);
    for (const s of slots) {
      const sf = path.join(s.dir, 'settings.json');
      let installed = false;
      if (fs.existsSync(sf)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(sf, 'utf8').replace(/^\uFEFF/, ''));
          installed = Array.isArray(parsed?.hooks?.PreToolUse) &&
            parsed.hooks.PreToolUse.some((item) =>
              Array.isArray(item?.hooks) && item.hooks.some((h) =>
                String(h?.command || '').includes(HOOK_MARKER) ||
                (Array.isArray(h?.args) && h.args.some((x) => String(x).includes(HOOK_MARKER)))),
            );
        } catch { /* ignore */ }
      }
      const sp = policy.slots[s.slot] || {};
      const rootsDesc = Array.isArray(sp.roots) && sp.roots.length ? sp.roots.join(', ') : '(dynamic session cwd)';
      console.log(`  [${s.slot}] hook=${installed ? 'INSTALLED' : 'MISSING'} | mode=${sp.mode || policy.mode} | roots=${rootsDesc}`);
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[workspace-sandbox] Error: ${err.message}`);
    process.exit(1);
  }
}
