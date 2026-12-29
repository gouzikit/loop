'use strict';

// Shared egress diagnostics. This module deliberately stores only masked proxy
// labels and short reasons, so audit records cannot become a credential cache.
const fs = require('fs');
const path = require('path');
const net = require('net');

function maskProxy(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'ssh:'].includes(url.protocol) || !url.hostname || url.port === '0') return '<invalid-proxy>';
    if ((url.pathname && url.pathname !== '/') || url.search) return '<invalid-proxy>';
    // 账号绑定可以固定经本机 Clash 中转（local/proxy-front.js 的 #via）；别的 # 后缀仍算格式无效
    // SSH 专线的编号必须有（local/ssh-lane.js）
    const ssh = url.protocol === 'ssh:', lane = /^#lane=l[0-9a-f]{12}(?=$|&via=)/.exec(url.hash)?.[0] || '';
    if (ssh && !lane) return '<invalid-proxy>';
    const rest = ssh ? url.hash.slice(lane.length).replace(/^&/, '#') : url.hash;
    const via = /^#via=127\.0\.0\.1:([1-9]\d{0,4})$/.exec(rest)?.[1];
    if (rest && !(Number(via) <= 65535)) return '<invalid-proxy>';
    const port = url.port || (ssh ? '22' : url.protocol.startsWith('socks') ? '1080' : url.protocol === 'https:' ? '443' : '80');
    const host = net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ? '<ip>' : url.hostname;
    return `${url.protocol}//${host}:${port}${via ? ` via 127.0.0.1:${via}` : ''}`;
  } catch {
    return '<invalid-proxy>';
  }
}

function redactText(value) {
  return String(value ?? '')
    .replace(/((?:https?|socks5h?|ssh):\/\/)[^\s/?#]*@/gi, '$1***@')
    .replace(/((?:proxy-)?authorization\s*:\s*)[^\r\n]*/gi, '$1[redacted]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[redacted]')
    .replace(/(\b(?:code|state|code_challenge|code_verifier|(?:refresh|access|id)_token|authToken)["']?\s*(?:[=:]|%3d)\s*["']?)[^&\s"']+/gi, '$1[redacted]')
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)[^\s&]+/gi, '$1[redacted]');
}

function freshEvidence(evidence, { maxAgeMs = 60_000, now = Date.now } = {}) {
  if (!evidence || evidence.ok !== true || !net.isIP(evidence.ip) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return false;
  const at = Date.parse(String(evidence.observedAt || ''));
  if (!Number.isFinite(at)) return false;
  const current = typeof now === 'function' ? now() : Number(now);
  if (!Number.isFinite(current)) return false;
  const age = current - at;
  return age >= -5_000 && age <= maxAgeMs;
}

function egressStatus({ proxy = '', explicitDirect = false, evidence = null, warnings = [], blocked = [], now = Date.now, maxAgeMs = 60_000 } = {}) {
  if (explicitDirect === true && !proxy && !blocked.length && !evidence) {
    return { status: 'WARN', mode: 'direct', allowed: true, reason: '已允许此账号使用本机网络，未验证代理出口' };
  }
  if (!String(proxy || '').trim()) return { status: 'BLOCK', reason: '未配置出口代理' };
  if (maskProxy(proxy) === '<invalid-proxy>') return { status: 'BLOCK', reason: '出口代理格式无效' };
  if (evidence?.ok === false) return { status: 'BLOCK', reason: '代理探测失败' };
  if (Array.isArray(blocked) && blocked.length) return { status: 'BLOCK', reason: redactText(blocked[0]) };
  if (!freshEvidence(evidence, { now, maxAgeMs })) return { status: 'UNKNOWN', reason: '缺少新鲜有效的出口探测证据' };
  if (Array.isArray(warnings) && warnings.length) return { status: 'WARN', reason: redactText(warnings[0]) };
  return { status: 'PASS', reason: '出口代理与探测证据均有效' };
}

function auditText(value) {
  return redactText(value)
    .replace(/[a-f\d:.]+/gi, s => s.includes(':') && net.isIPv6(s) ? '<ip>' : s)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>');
}

function safeRecord(record = {}, depth = 0) {
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    if (/pass|secret|token|credential|authorization|user(?:name)?|api[-_]?key|cookie|^ip$|__proto__/i.test(key)) continue;
    if (/proxy|upstream/i.test(key)) out[key] = maskProxy(value);
    else if (typeof value === 'string') out[key] = auditText(value).slice(0, 1000);
    else if (Array.isArray(value)) out[key] = depth >= 4 ? '[truncated]' : value.slice(0, 32).map((item) => {
      if (typeof item === 'string') return auditText(item).slice(0, 500);
      if (item && typeof item === 'object') return safeRecord(item, depth + 1);
      return item;
    });
    else if (value && typeof value === 'object') out[key] = depth >= 4 ? '[truncated]' : safeRecord(value, depth + 1);
    else out[key] = value;
  }
  return out;
}

const auditCounters = new Map();
const WEEK = 7 * 86400_000;
function securityAuditStats(confDir) {
  return { failures: 0, lastSuccessAt: null, ...auditCounters.get(path.resolve(confDir)) };
}

// 只操作本日志的固定槽位。用原有私有追加入口收紧旧文件，原地改名保留 ACL。
function rotateAudit(file, bytes, maxBytes, now) {
  const files = [file, file + '.1', file + '.2', file + '.3'];
  const stats = files.map(name => {
    const st = fs.lstatSync(name, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('出口诊断日志类型不安全');
    return st;
  });
  const active = stats[0];
  const rotate = active?.size && (active.size + bytes > maxBytes ||
    now - (active.birthtimeMs || active.mtimeMs) >= WEEK || now - active.mtimeMs >= WEEK);
  for (let i = files.length - 1; i >= 0; --i) {
    const st = stats[i];
    if (!st) continue;
    if (now - st.mtimeMs >= 4 * WEEK || (rotate && i === files.length - 1)) {
      fs.unlinkSync(files[i]);
    } else if (rotate) {
      fs.closeSync(require('./platform/index.js').privateAppendFd(files[i]));
      fs.renameSync(files[i], files[i + 1]);
    }
  }
}

function appendSecurityAudit(confDir, record = {}, { maxBytes = 1024 * 1024, now = Date.now() } = {}) {
  if (!confDir) return '';
  const stats = securityAuditStats(confDir);
  auditCounters.set(path.resolve(confDir), stats);
  try {
    const file = writeAudit(confDir, record, stats, maxBytes, now);
    stats.lastSuccessAt = new Date(now).toISOString();
    return file;
  } catch (e) {
    stats.failures++;
    throw e;
  }
}

function writeAudit(confDir, record, stats, maxBytes, now) {
  const file = path.join(confDir, 'flow', 'security-egress.jsonl');
  const safe = safeRecord({
    ...record,
    at: new Date(now).toISOString(),
    auditFailures: stats.failures,
    status: ['PASS', 'WARN', 'BLOCK', 'UNKNOWN'].includes(record.status) ? record.status : 'UNKNOWN',
  });
  const line = JSON.stringify(safe) + '\n';
  const bytes = Buffer.byteLength(line);
  if (bytes > maxBytes) throw Error('出口诊断记录过大');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  rotateAudit(file, bytes, maxBytes, now);
  // flow 是共享目录，不改变已有目录权限。仅收紧这份日志。
  const fd = require('./platform/index.js').privateAppendFd(file);
  try { fs.appendFileSync(fd, line, 'utf8'); }
  finally { fs.closeSync(fd); }
  return file;
}

function auditDirect(confDir, tool, slot) {
  const result = egressStatus({ explicitDirect: true });
  try { appendSecurityAudit(confDir, { event: 'node-slot-ready', tool, slot: slot || 'default', ...result }); }
  catch { console.warn('[egress] 直连审计写入失败'); }
}

module.exports = { maskProxy, freshEvidence, egressStatus, appendSecurityAudit, securityAuditStats, auditDirect, redactText };
