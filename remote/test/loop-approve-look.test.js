'use strict';
// 高影响的单先看改动再批：服务端列表标记和界面判断是同一条线；看过这一版才恢复成批准
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const scope = require('../flow-scope.js');
const ledger = require('../../tools/ledger.js');

function ux() {
  const file = path.join(__dirname, '..', '..', 'local', 'public', 'loop', 'loop-ux.js'), win = {};
  const ctx = vm.createContext({ window: win, console, URL, setTimeout, clearTimeout, localStorage: { getItem: () => null, setItem() {} }, document: { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } }, navigator: {} });
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
  return win.LPUX;
}
const f = (n, more) => Array.from({ length: n }, (_, i) => ({ path: 'f' + i + '.js', add: 2, del: 1, st: 'M', ...more }));
const job = (more) => ({ id: 'j1', status: 'awaiting', mode: 'write', sha256: 'a1', files: f(2), risk: [], ...more });

test('服务端标记和界面的「高影响」判断一致', () => {
  const U = ux();
  const cases = {
    小改动: [job(), false], 十个文件: [job({ files: f(10) }), false], 十一个文件: [job({ files: f(11) }), true],
    三百行: [job({ files: f(1, { add: 300, del: 0 }) }), false], 过三百行: [job({ files: f(1, { add: 301, del: 0 }) }), true],
    有删除: [job({ files: f(1, { st: 'D' }) }), true], 有风险: [job({ risk: ['动了数据库迁移，任务里没提：a.sql'] }), true],
    只是没自动检查: [job({ risk: ['未自动检查：没找到测试'] }), false], 检查没过: [job({ verifyResult: { code: 1 } }), true],
    留着冲突标记: [job({ basicCheck: { ok: false } }), true], 没改文件: [job({ files: [], verifyResult: { code: 1 } }), false],
  };
  for (const [name, [j, want]] of Object.entries(cases)) {
    assert.equal(scope.look(j, j.risk), want, '服务端 ' + name);
    assert.equal(U.lookFirst({ ...j, fileList: j.files, files: j.files.length }), want, '界面 ' + name);
  }
});

test('看过就恢复成批准；返工出了新改动要重新看；硬挡和已结束的不归它管', () => {
  const U = ux(), d = { ...job({ files: 11 }), fileList: f(11) };
  assert.equal(U.lookFirst(d), true); assert.equal(U.lookMark(d), true);
  assert.equal(U.lookFirst(d), false); assert.equal(U.lookMark(d), false, '第二次不用再重画');
  assert.equal(U.lookFirst({ ...d, sha256: 'b2' }), true);
  assert.equal(U.lookFirst({ ...d, sha256: 'c3', hardBlock: true }), false);
  assert.equal(U.lookFirst({ ...d, sha256: 'c3', status: 'applied' }), false);
});

test('ledger pull 不盖手写台账', () => {
  assert.match(ledger.pullBlocked(fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'ledger', 'open.md'), 'utf8')), /没有导出/);
  assert.equal(ledger.pullBlocked(''), '');
  assert.equal(ledger.pullBlocked('# 台账：未处置的问题\n\n（2026 从 GitHub Issues 导出：…）\n\n- #1 【高】x\n'), '');
  assert.match(ledger.pullBlocked('（从 GitHub Issues 导出）\n\n## 手写的一节\n'), /没有导出/);
});

test('真的待处理接口：高影响的带 look，小改动不带', async (t) => {
  const os = require('os'), root = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'look-api-'));
  const conf = path.join(root, 'conf'), dir = path.join(root, '项目'); fs.mkdirSync(conf); fs.mkdirSync(dir);
  const api = require('../flow.js')({ HOME: root, CONF_DIR: conf }, { offlineExecutors: true, noTimers: true });
  t.after(() => { api._t.saveNow(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  await api.nodes.register({ action: 'add', name: 'worker' });
  await api.nodes.handle('worker', '/node/hello', { v: 1, node: 'worker', version: '1', platform: 'linux', sandboxed: 'bwrap', concurrency: 2, requiresApproval: false, executors: [{ id: 'opencode' }], projects: [{ id: 'p', label: '项目', path: dir }] });
  const make = async (files) => Object.assign(await api._t.create({ node: 'worker', project: 'p', executor: 'opencode', mode: 'write', prompt: '改标题' }), { status: 'awaiting', files, sha256: 'a'.repeat(64), endedAt: Date.now() });
  const small = await make([{ path: 'a.txt', st: 'M', add: 1, del: 1 }]), big = await make([{ path: 'b.txt', st: 'D', add: 0, del: 3 }]);
  const needs = (await api.handle('/flow/summary', 'GET', new URLSearchParams(), () => ({}), 'console'))[1].needs.filter((n) => n.kind === 'approve');
  assert.deepEqual(Object.fromEntries(needs.map((n) => [n.id, n.look === true])), { [small.id]: false, [big.id]: true });
});
