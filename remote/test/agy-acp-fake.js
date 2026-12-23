'use strict';
// 假的 `agy acp` 进程：只会握手和新建会话，结果里带（或不带）档位
const { EventEmitter } = require('node:events');
function agyAcp(tier, { onCall = () => {} } = {}) {
  const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 0, kill() {} });
  p.stdin = Object.assign(new EventEmitter(), {
    write(line) {
      const m = JSON.parse(line);
      onCall(m.method);
      const result = m.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 's1', ...(tier && { _meta: { antigravity: { tier } } }) };
      setImmediate(() => p.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n')));
      return true;
    },
    end() {},
  });
  return p;
}
module.exports = { agyAcp };
