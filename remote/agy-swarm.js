'use strict';
// 反重力蜂群（/swarm，agy 1.6.1 起）进度。协调者（主会话）的工具调用照常走 ACP 主流，
// 工人的不走：12-20 实测，工人干活那二十来秒主流一声不响，回合要等蜂群做完才收。
// 工人的状况只落在协调者会话的目录里：
//   <HOME>/.gemini/antigravity*/brain/<会话>/.system_generated/swarm/
//     members.json  {title, members:{名字:{role:'coordinator'|'worker', conversation_id, killed, …}}}
//     plan.json     {goal:{title}, tasks:{名字:任务}}
//     board.jsonl   留言板，一行一条 {seq, agent, text, kind?:'brief'}；做完的留言带 [done]（常跟在「@谁」后面）
//   每个工人有自己的 conversation_id，它干了什么记在同一个 brain 下它自己那份
//     <会话号>/.system_generated/logs/transcript.jsonl（格式同 agy-progress 读的那份：PLANNER_RESPONSE 带 tool_calls，
//     参数值是 JSON 编码过的字符串，要再解一层）
// 只读：链接 / 联接一律不读、大小有上限，复用 agy-progress 的检查。读不到、格式变了：什么都不报。
// 协调者自己的留言不报（它的 swarm add / post_message 已经是主流里的工具步骤）。
const fs = require('fs');
const path = require('path');
const { plainFile, readFrom } = require('./agy-progress.js');

const MAX_JSON = 256 << 10;
const MAX_WORKERS = 40;
const MAX_POSTS = 300;
const MAX_TOOLS = 400; // 每个工人最多报这么多步
const MAX_TEXT = 4000;
const SID_RE = /^[\w-]{1,100}$/;
const NAME_RE = /^[\w.-]{1,60}$/;
const TOOL_RE = /^[\w.-]{1,80}$/;
// 碰留言板的调用不单列：留言本身已经成步骤；子代理的 send_message 是给用户的话，主代理会转述进主对话
const BOARD_TOOLS = new Set(['post_message', 'read_board', 'swarm_wait', 'send_message']);

const isDone = (text) => /(^|[\s>:：])\[done\]/i.test(text);

function swarmDirs(home, sid) {
  if (!home || !SID_RE.test(String(sid || ''))) return [];
  const g = path.join(home, '.gemini');
  let tops;
  try { tops = fs.readdirSync(g).filter((n) => /^antigravity/i.test(n)); } catch { return []; }
  return tops.map((t) => path.join(g, t, 'brain', String(sid), '.system_generated', 'swarm'));
}

function readJson(home, f) {
  try {
    const st = plainFile(home, f);
    if (!st || st.size > MAX_JSON) return null;
    const r = readFrom(home, f, 0);
    return r && r.text ? JSON.parse(r.text) : null;
  } catch { return null; }
}

// 工具参数：值多半是 JSON 编码过的字符串（"\"C:\\a.txt\""），能解就解一层
function decodeArgs(args) {
  const out = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) return out;
  for (const [k, v] of Object.entries(args).slice(0, 30)) {
    let x = v;
    if (typeof v === 'string' && v.length < 20000 && /^\s*["[{]/.test(v)) { try { x = JSON.parse(v); } catch { /* 原样 */ } }
    out[k] = typeof x === 'string' ? x.slice(0, MAX_TEXT) : x;
  }
  return out;
}

// 增量读一个 jsonl：只交出写完的整行，半行等下次（at.pos 记读到哪个字节）
function readNewLines(home, f, at) {
  const r = readFrom(home, f, at.pos);
  if (!r) return [];
  if (r.size < at.pos) { at.pos = 0; return []; } // 被截短：下次从头读（极少见）
  const cut = r.text.lastIndexOf('\n');
  if (cut < 0) return [];
  const whole = r.text.slice(0, cut + 1);
  at.pos += Buffer.byteLength(whole, 'utf8');
  return whole.split('\n').filter((l) => l.trim());
}
// 某个会话（工人 / 子代理）transcript 里新增的工具调用。c = { f, pos, n }，n 是已经报了几步
function transcriptTools(home, c) {
  const out = [];
  for (const line of readNewLines(home, c.f, c)) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o?.type !== 'PLANNER_RESPONSE' || !Array.isArray(o.tool_calls)) continue;
    const at = Number.isSafeInteger(o.step_index) && o.step_index >= 0 ? String(o.step_index) : 'x' + c.n;
    o.tool_calls.forEach((call, i) => {
      const name = typeof call?.name === 'string' ? call.name : '';
      if (!TOOL_RE.test(name) || BOARD_TOOLS.has(name) || c.n >= MAX_TOOLS) return;
      c.n++;
      out.push({ key: at + '-' + i, name, args: decodeArgs(call.args) });
    });
  }
  return out;
}
const convLog = (brain, conv) => path.join(brain, conv, '.system_generated', 'logs', 'transcript.jsonl');

// 每次 read() 只报新出现的：标题、工人（名字 + 任务）、留言、工人的工具调用。
// 开读时留言板上已有的算旧账（同一会话上一轮的蜂群），不报。
function createSwarmReader({ home, sid }) {
  let dir = null, title = '', posts = 0;
  const board = { pos: -1 };
  const workers = new Map(); // 名字 → 任务
  const convs = new Map(); // 名字 → { f: 它的 transcript, pos, n }
  const coordinators = new Set(['coordinator']);

  function find() {
    for (const d of swarmDirs(home, sid)) {
      try { if (plainFile(home, path.join(d, 'members.json')) || plainFile(home, path.join(d, 'board.jsonl'))) return d; } catch { /* 下一个 */ }
    }
    return null;
  }
  const newLines = (f, at) => readNewLines(home, f, at);
  // 刚开读：已有的留言不算
  try {
    dir = find();
    if (dir) board.pos = plainFile(home, path.join(dir, 'board.jsonl'))?.size || 0;
  } catch { dir = null; }

  function readMembers(out) {
    const members = readJson(home, path.join(dir, 'members.json'));
    const plan = readJson(home, path.join(dir, 'plan.json'));
    const t = String(members?.title || plan?.goal?.title || '').trim().slice(0, 200);
    if (t && t !== title) { title = t; out.title = t; }
    const tasks = plan && plan.tasks && typeof plan.tasks === 'object' ? plan.tasks : {};
    const list = members && members.members && typeof members.members === 'object' ? members.members : {};
    for (const [name, v] of Object.entries(list)) {
      if (!NAME_RE.test(name) || !v || typeof v !== 'object') continue;
      if (v.role === 'coordinator') { coordinators.add(name); continue; }
      if (v.role !== 'worker' || v.killed === true) continue;
      const task = typeof tasks[name] === 'string' ? tasks[name].trim().slice(0, 300) : '';
      if (!workers.has(name)) {
        if (workers.size >= MAX_WORKERS) continue;
        workers.set(name, task);
        out.workers.push({ name, task });
      } else if (task && !workers.get(name)) {
        workers.set(name, task);
        out.workers.push({ name, task, update: true });
      }
      const conv = typeof v.conversation_id === 'string' && SID_RE.test(v.conversation_id) && v.conversation_id !== String(sid) ? v.conversation_id : '';
      if (conv && !convs.has(name)) {
        // swarm/ → .system_generated → <会话> → brain：工人那份在 brain/<它的会话号>/ 下
        convs.set(name, { f: path.join(dir, '..', '..', '..', conv, '.system_generated', 'logs', 'transcript.jsonl'), pos: 0, n: 0 });
      }
    }
  }
  // 工人自己的工具调用（读写文件、跑命令…）：工人会话是这一轮新开的，它那份从头读
  function readTools(out) {
    for (const [agent, c] of convs) for (const tc of transcriptTools(home, c)) out.tools.push({ agent, ...tc });
  }
  function readBoard(out) {
    for (const line of newLines(path.join(dir, 'board.jsonl'), board)) {
      if (posts >= MAX_POSTS) break;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const agent = typeof o?.agent === 'string' ? o.agent : '';
      const text = typeof o?.text === 'string' ? o.text.trim() : '';
      if (!NAME_RE.test(agent) || !text || coordinators.has(agent)) continue;
      posts++;
      out.posts.push({
        seq: Number.isSafeInteger(o.seq) && o.seq >= 0 ? o.seq : null,
        agent,
        text: text.slice(0, MAX_TEXT),
        done: isDone(text),
      });
    }
  }

  function read() {
    const out = { title: '', workers: [], posts: [], tools: [] };
    try {
      if (!dir) { dir = find(); if (!dir) return out; }
      if (board.pos < 0) board.pos = 0; // 开读时目录还没有：之后写的全是这一轮的
      readMembers(out);
      readTools(out);
      readBoard(out);
    } catch { /* 读不到就当没动静 */ }
    return out;
  }
  return { read, task: (name) => workers.get(name) || '', get title() { return title; } };
}

// 子代理（/teamwork、/boost 派的；主流里是一次 invoke_subagent，之后它干的活主流里看不到）。12-20 实测 agy 1.6.1：
//   brain/<会话>/.system_generated/subagents/<子会话号>.json  {conversationId, subagentDescriptor:{typeName, role}, state}
//   它自己干了什么在 brain/<子会话号>/ 那份 transcript 里（格式同工人）。
// 子代理还会再派子代理（teamwork 协调者再派队员），往下多看一层。蜂群工人（typeName worker）归 createSwarmReader 管。
// 开读时已经登记的是之前几轮派的，不报。/teamwork 访谈完本轮就收了，团队在后台接着跑：轮外的动静这里不追。
function createSubagentReader({ home, sid, depth = 2 }) {
  const known = new Map(); // 子会话号 → { f, pos, n }
  const old = new Set();
  function scan(each) {
    for (const d of swarmDirs(home, sid)) {
      const brain = path.join(d, '..', '..', '..');
      let parents = [String(sid)];
      for (let level = 0; level < depth && parents.length; level++) {
        const next = [];
        for (const p of parents) {
          const dir = path.join(brain, p, '.system_generated', 'subagents');
          let names;
          try { names = fs.readdirSync(dir).filter((n) => /^[\w-]{1,100}\.json$/.test(n)).slice(0, MAX_WORKERS); } catch { continue; }
          for (const n of names) {
            const j = readJson(home, path.join(dir, n));
            const conv = typeof j?.conversationId === 'string' ? j.conversationId : '';
            if (conv + '.json' !== n || !SID_RE.test(conv) || conv === String(sid)) continue;
            const desc = j.subagentDescriptor && typeof j.subagentDescriptor === 'object' ? j.subagentDescriptor : {};
            next.push(conv);
            each({ brain, conv, parent: p === String(sid) ? '' : p,
              typeName: typeof desc.typeName === 'string' ? desc.typeName.slice(0, 60) : '',
              role: typeof desc.role === 'string' ? desc.role.trim().slice(0, 120) : '' });
          }
        }
        parents = next;
      }
    }
  }
  try { scan((e) => old.add(e.conv)); } catch { /* 读不到就当没有 */ }
  function read() {
    const out = { agents: [], tools: [] };
    try {
      scan((e) => {
        if (old.has(e.conv) || known.has(e.conv) || e.typeName === 'worker' || known.size >= MAX_WORKERS) return;
        known.set(e.conv, { f: convLog(e.brain, e.conv), pos: 0, n: 0 });
        out.agents.push({ conv: e.conv, parent: known.has(e.parent) ? e.parent : '', typeName: e.typeName, role: e.role });
      });
      for (const [conv, c] of known) for (const tc of transcriptTools(home, c)) out.tools.push({ conv, ...tc });
    } catch { /* 读不到就当没动静 */ }
    return out;
  }
  return { read };
}

module.exports = { createSwarmReader, createSubagentReader, swarmDirs, isDone, decodeArgs };
