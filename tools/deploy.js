#!/usr/bin/env node
'use strict';
if (require.main !== module) throw new Error('tools/deploy.js 是命令行脚本，不能 require（测试要读 FILES 就按文本读）');
// 发布前「检查 + 测试」（名字沿用 deploy.js）。12-21 起不再往旧 VPS 部署控制面：上传、install.sh、体检、退回都去掉了，
// 执行机上的节点程序由回环空闲时自动更新（remote/platform/worker-update.js），不经这里。
//   1. 本机检查：FILES 清单（服务端模块清单，守卫和节点代码摘要也认它）里每个 .js 语法、每个 require('./x') 都在清单里；节点端代码摘要不过期
//   2. 测试：本机只跑从上次检查通过以来改到的测试 + 直接用到 local/、remote/platform/ 改动模块的；
//      全量按提交交给 Linux 测试机（config.json 的 fullTest 节，12-21 起是执行机 exec-la 上的独立测试账户），和本机同时跑
//   3. 守卫规则；问题台账只提示
// 全部通过后记下本次提交（.state/deployed.json，文件名沿用），下次从这里算改动。
// 用法：node tools/deploy.js            检查 + 本机增量 + Linux 全量
//       --check                         只做本机检查和本机测试，不跑全量、不记录
//       --full                          本机跑全量（不交给 Linux）
//       --skip-local-tests              本机只做语法和清单检查，单元测试全看 Linux 全量
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

if (process.argv.includes('--rollback') || process.argv.includes('--force')) {
  console.error('12-21 起 deploy.js 只做检查 + 测试，不再部署到 VPS，没有 --rollback / --force 了');
  process.exit(1);
}

const ROOT = path.resolve(__dirname, '..');
const FT = require('./vps-conn.js').fullTest.name;
const REMOTE = path.join(ROOT, 'remote');
const { execFileSync } = require('child_process');
const gitOut = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim();
const DEPLOYED = path.join(ROOT, '.state', 'deployed.json'); // 上次检查全部通过的提交
const FULL_LOCAL = process.argv.includes('--full');

const FILES = ['cli-bins.js', 'spawn-relay.js', 'plugins.js', 'plugin-manifest.js', 'plugin-sandbox.js', 'plugin-channel.js', 'mail-signal.js', 'release-manifest.js', 'plugins/loop.test-lock/plugin.json', 'plugins/loop.test-lock/index.js', 'abort-timeout.js', 'features.js', 'actions.js', 'diagnostics-report.js', 'executor-caps.js', 'code-session.js', 'code-driver.js', 'code-view.js', 'code-base.js', 'snap-store.js', 'snap-shadow.js', 'snap-big.js', 'snap-idle.js', 'code-fork.js', 'slot-exit.js', 'web-login.js', 'security-egress.js', 'code-perm-mcp.js', 'code-write-gate.js', 'code-codex.js', 'tools.js', 'tools-toml.js', 'tools-catalog.js', 'tools-catalog.json', 'tools-catalog-data.json', 'tools-directory.js', 'tools-policy.json', 'tools-policy.js', 'tools-overrides.js', 'tools-own.js', 'tools-nominate.js', 'tools-refresh/policy-doc.js', 'tools-icons.js', 'tools-control.js', 'tools-taxonomy.js', 'tools-score.js', 'tools-quarantine.js', 'tools-switch.js', 'tools-maintainer.js', 'tools-refresh/collect.js', 'tools-refresh/discover.js', 'tools-refresh/generate.js', 'tools-refresh/network.js', 'tools-refresh/run.js', 'tools-refresh/scan.js', 'tools-refresh/seeds.json', 'tools-refresh/vet.js', 'tools-refresh/wheel.js', 'acp-client.js', 'acp-standby.js', 'acp-elicitation.js', 'acp-policy.js', 'flow-chat-agy.js', 'text-model.js', 'tmux-idle.js', 'platform/account-cli.js', 'platform/account-procs.js', 'board.js', 'board-store.js', 'board-github.js', 'cloud-account.js', 'phone-relay.js', 'phone-push.js', 'gateway.js', 'gateway-core.js', 'gateway-trace.js', 'gateway-plan.js', 'node-gateway.js', 'gateway-sync.js', 'flow-gateway.js', 'run-slots.js', 'platform/run-sampler.js', 'agent.js', 'ws-client.js', 'feishu-frame.js', 'feishu-app.js', 'backup.js', 'window-proof.js', 'ai.js', 'ai-balance.js', 'opencode-auth.js', 'codex-usage-files.js', 'account-dedupe.js', 'account-reap.js', 'codex-mcp.js', 'flow.js', 'sandbox.js', 'workspace-sandbox-guard.mjs', 'flow-acct.js', 'flow-acct-cost.js', 'flow-mcp.js', 'flow-output-store.js', 'flow-outline.js', 'flow-job-file.js', 'flow-solo.js', 'flow-hook.js', 'flow-chat.js', 'flow-chat-pick.js', 'flow-allow.js', 'flow-pipe.js', 'flow-model.js', 'flow-preview.js', 'flow-team.js', 'flow-suggest.js', 'flow-size.js', 'flow-usage.js', 'flow-ledger.js', 'flow-products.js', 'loopdata.js', 'flow-rules.js', 'flow-repo.js', 'flow-rootcause.js', 'flow-memory.js', 'node-presence.js', 'reldate.js', 'file-update.js', 'flow-idle-auto.js', 'flow-learn.js', 'flow-classify.js', 'flow-private-output.js', 'flow-recovery.js', 'node-protection.js', 'free-health.js', 'agy-progress.js', 'agy-swarm.js', 'agy-readonly.js', 'exec-act.js', 'proc-cpu.js', 'flow-batch.js', 'flow-limits.js', 'flow-scope.js', 'flow-place.js', 'flow-chain.js', 'flow-pace.js', 'flow-changelog.js', 'flow-relay.js', 'flow-context.js', 'flow-verify.js', 'redlines.js', 'flow-beat.js', 'flow-patrol.js', 'flow-steps.js', 'flow-month.js', 'flow-orphan.js', 'flow-nodes.js', 'node-proto.js', 'flow-view.js', 'flow-file.js', 'sensitive-places.js', 'node-code.js', 'node-code-reference.json', 'node-output.js', 'platform/linux.js', 'platform/win32.js', 'platform/private-file.ps1', 'platform/ps-host.js', 'platform/ps-host.ps1', 'platform/proc-cpu.ps1', 'platform/account-lockers.ps1', 'platform/agy-credential.ps1', 'platform/job-power.ps1', 'platform/node-logon.ps1', 'platform/node-activity.ps1', 'platform/worker-update.js', 'platform/worker-ssh.js', 'platform/ssh-env.js', 'platform/index.js', 'platform/paths.js', 'jsonfile.js', 'stall.js', 'time.js', 'push.js', 'quota-watch.js', 'claude-quota.js', 'flow-lessons.js', 'flow-reply.js', 'brief.js', 'sync.js', 'sync-conf.js', 'gate.js', 'notify.js', 'notify-hook.js', 'hooks.js', 'shadow.js', 'shadow-hook.js', 'vpsc-notify.js', 'vpsc-render.js', 'sessions.js', 'workbench.js', 'ops.js', 'claude-wb.sh', 'term.sh', 'desktop.sh', 'rotate-fec.sh', 'install.sh', 'harden.sh', 'exam.js', 'exam-advice.js', 'exam-budget.js', 'exam-room.js', 'exam-flow.js'];
const WEB = ['web/viewer.html', 'web/wb-bar.js'];
const ALL = [...FILES, ...WEB];

function fail(msg) { console.error('\n失败：' + msg); process.exit(1); }

// ---------------------------------------------------------------- 1. 本机检查
console.log('== 本机检查');
const lf = (f) => fs.readFileSync(path.join(REMOTE, f), 'utf8').replace(/\r\n/g, '\n');
for (const f of ALL) if (!fs.existsSync(path.join(REMOTE, f))) fail('服务端模块清单里的文件不存在：remote/' + f);
for (const f of ALL.filter((x) => x.endsWith('.js'))) {
  const r = spawnSync(process.execPath, ['--check', path.join(REMOTE, f)], { encoding: 'utf8' });
  if (r.status !== 0) fail(`语法错误 remote/${f}\n${r.stderr}`);
  // 漏列检查：require('./x') 的文件必须也在清单里
  // 子目录里的文件（platform/）按它自己所在目录解析 ./x
  for (const m of lf(f).matchAll(/require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
    const rel = path.posix.join(path.posix.dirname(f), m[1]);
    const dep = rel.endsWith('.js') || rel.endsWith('.json') ? rel : rel + '.js';
    if (!ALL.includes(dep)) fail(`remote/${f} 引用了 ./${dep}，但它不在服务端模块清单（tools/deploy.js 的 FILES）里`);
  }
}
const testsIn = (d) => { try { return fs.readdirSync(d).filter((f) => f.endsWith('.test.js')).map((f) => path.join(d, f)); } catch { return []; } };
const allTests = [...testsIn(path.join(REMOTE, 'test')), ...testsIn(path.join(__dirname, 'test'))];
// 默认：本机只跑改到的测试文件 + 直接用到 local/、remote/platform/ 改动模块的测试（节点、回环在 Windows 上的行为只能本机测），
// 全量交给 Linux 测试机（tools/vps-test.js），和本机测试同时跑；--full 本机跑全量。
// 12-06 起不再按依赖图全选：改了 flow.js 这类人人都引用的文件，依赖图会选出九成测试，Windows 上要 15 分钟以上。
{ // 执行机只装节点程序，靠 node-code-reference.json 认节点端代码版本；改了节点文件忘了重算，执行机会一直标「版本不一致」。
  const refFile = path.join(REMOTE, 'node-code-reference.json');
  const now = require(path.join(REMOTE, 'node-code.js')).localDigest();
  let old = '';
  try { old = JSON.parse(fs.readFileSync(refFile, 'utf8')); } catch { /* 没有就重写 */ }
  if (old !== now) {
    fs.writeFileSync(refFile, JSON.stringify(now) + '\n');
    fail('节点端代码摘要已过期，已重写 remote/node-code-reference.json；提交它之后再跑');
  }
}
// 改动 = 上次检查全部通过的提交（.state/deployed.json）到现在，含没提交的改动。没有记录就本机全量。
let tests = allTests, vpsFull = false;
const head = gitOut('rev-parse', 'HEAD');
const dirtyCode = gitOut('status', '--porcelain', '--', 'remote', 'local', 'tools', 'package.json').split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ''));
if (!FULL_LOCAL) {
  let base = '';
  try { base = JSON.parse(fs.readFileSync(DEPLOYED, 'utf8')).rev || ''; } catch { /* 第一次 */ }
  try { if (base) gitOut('cat-file', '-e', base + '^{commit}'); } catch { base = ''; }
  if (!base) console.log('没有上次检查通过的记录，本机跑全量');
  else {
    const changed = [...gitOut('diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean), ...dirtyCode];
    const pick = require('./affected-tests.js').affected(ROOT, changed);
    if (pick.full) console.log(pick.reason + '，本机跑全量');
    else {
      const exists = (f) => fs.existsSync(path.join(ROOT, f));
      const changedTests = changed.filter((f) => /\.test\.js$/.test(f) && exists(f));
      // 按 require 的相对路径解析成仓库里的文件再比（只比文件名会撞：local/public/flow.js 和 remote/flow.js 都叫 flow）
      const winMods = new Set(changed.filter((f) => /^(local\/|remote\/platform\/).*\.js$/.test(f) && !/\/test\//.test(f)));
      const direct = allTests.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => {
        if (!winMods.size) return false;
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
          const rel = path.relative(ROOT, path.resolve(path.dirname(path.join(ROOT, f)), m[1])).split(path.sep).join('/');
          if (winMods.has(rel) || winMods.has(rel + '.js')) return true;
        }
        return false;
      });
      // 界面文件（local/public/）测试多半按文件名读进来跑（readFileSync / require.resolve('../../local/public/' + name)），
      // 不走 require：提到 local/public、又有这个文件名的字符串（'flow.js' 或 public/flow.js'）就算用到（12-11 漏过 pick-preview-ui）
      const uiFiles = changed.filter((f) => f.startsWith('local/public/') && exists(f));
      const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const ui = uiFiles.length ? allTests.map((f) => path.relative(ROOT, f).split(path.sep).join('/')).filter((f) => {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        if (!src.includes('local/public')) return false;
        return uiFiles.some((u) => src.includes(u) || new RegExp(`(['"]|${esc(path.posix.basename(path.posix.dirname(u)))}/)${esc(path.posix.basename(u))}['"]`).test(src));
      }) : [];
      tests = [...new Set([...changedTests, ...direct, ...ui])].map((f) => path.join(ROOT, f));
      vpsFull = true;
      console.log('从上次检查通过的 ' + base.slice(0, 7) + ' 起改了 ' + changed.length + ' 个文件；依赖图影响 ' + pick.tests.length + ' 个测试文件，' +
        '本机只跑改到的和直接用到 local/ 改动模块的 ' + tests.length + ' 个，其余交给 Linux 全量（同时跑）');
    }
  }
}
// Linux 全量先在后台开跑，和本机测试并行；本机测完再等它的结果。
let vpsJob = null, localFail = '';
if (vpsFull && !process.argv.includes('--check')) {
  if (dirtyCode.length) fail('有没提交的代码改动（' + dirtyCode.slice(0, 3).join('、') + (dirtyCode.length > 3 ? ' 等' : '') + '）：Linux 全量要按提交跑，先提交；或加 --full 在本机跑全量');
  const { stamps } = require('./vps-test.js');
  const done = stamps() || [];
  const inert = require('./affected-tests.js').INERT;
  const reuse = done.find((s) => { try { return gitOut('merge-base', '--is-ancestor', s, 'HEAD') === '' && gitOut('diff', '--name-only', s, 'HEAD').split('\n').filter(Boolean).every((f) => inert.some((re) => re.test(f))); } catch { return false; } });
  if (reuse) console.log('Linux 全量：' + reuse.slice(0, 7) + ' 已跑通过' + (reuse === head ? '' : '，之后只改了文档') + '，沿用');
  else {
    const dir = path.join(ROOT, '.state');
    fs.mkdirSync(dir, { recursive: true });
    vpsJob = { log: path.join(dir, 'vps-test.log'), status: path.join(dir, 'vps-test.status'), at: Date.now() };
    for (const f of [vpsJob.log, vpsJob.status]) fs.rmSync(f, { force: true });
    const out = fs.openSync(vpsJob.log, 'w');
    const wrapper = 'const r=require("child_process").spawnSync(process.execPath,[process.argv[1],process.argv[2]],{stdio:"inherit"});' +
      'require("fs").writeFileSync(process.argv[3],String(r.status===0?0:1))';
    require('child_process').spawn(process.execPath, ['-e', wrapper, path.join(__dirname, 'vps-test.js'), head, vpsJob.status],
      { stdio: ['ignore', out, out], windowsHide: true, detached: true }).unref(); // 自成进程组：本机这边 Ctrl+C 或出错退出，Linux 那轮照样跑完、留记录
    fs.closeSync(out);
    console.log('Linux 全量：已在 ' + FT + ' 后台开跑（' + head.slice(0, 7) + '），和本机测试同时进行');
  }
}
// --skip-local-tests：本机只做语法和清单检查，单元测试全靠 Linux 全量（同一提交必须已在 Linux 跑过或这次一起跑）。
// 用在本机只剩已知的性能误报、又急着发布的时候。
if (tests.length && process.argv.includes('--skip-local-tests')) console.warn('本机单元测试：按 --skip-local-tests 跳过（' + tests.length + ' 个文件），以 Linux 全量为准');
else if (tests.length) {
  // 和 npm test（tools/run-tests.js）同一个环境：Windows 上预加载删临时目录的重试，不然满负载时真机测试收尾偶发失败
  const env = { ...process.env };
  if (process.platform === 'win32') env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require=' + JSON.stringify(path.join(__dirname, 'test', 'win-rm-preload.js'))].filter(Boolean).join(' ');
  // Windows 限并发、只超时的文件单独复跑一次（见 tools/test/run-files.js）
  const r = require('./test/run-files.js').run(tests, { env });
  if (r.status !== 0) {
    console.error(r.out.split('\n').filter((l) => /^not ok|error:|expected|actual|单独复跑/.test(l.trim())).slice(0, 30).join('\n'));
    // Linux 全量还在后台跑，不能马上退出：12-20 本机一条偶发失败就退出，后台那个子进程被连带杀掉，
    // Linux 那边跑完了却没留记录、也没复跑失败文件，只能整轮重来。先等 Linux 出结果、两边一起报；Linux 过了会留记录，本机修好重跑时沿用
    if (!vpsJob) fail('单元测试没过（' + r.sum + '）');
    localFail = '本机单元测试没过（' + r.sum + '）';
    console.error('\n' + localFail + '；先等 Linux 全量出结果一起报告，这次不记录');
  } else console.log('单元测试：' + r.sum);
}
if (vpsFull && process.argv.includes('--check')) console.log('（--check：不跑 Linux 全量；正式检查时会跑或沿用记录）');
if (vpsJob) {
  // 全量在 Linux 测试机上按提交跑一次，通过留记录；同一提交（或之后只改了文档）直接沿用。
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let said = 0;
  while (!fs.existsSync(vpsJob.status)) {
    if (Date.now() - vpsJob.at > 40 * 60e3) fail('Linux 全量 40 分钟没结束（日志 .state/vps-test.log）');
    const min = Math.floor((Date.now() - vpsJob.at) / 60e3);
    if (min >= said + 3) { said = min; console.log('…等 Linux 全量（已 ' + min + ' 分钟）'); }
    Atomics.wait(tick, 0, 0, 2000);
  }
  const log = fs.readFileSync(vpsJob.log, 'utf8').trim();
  if (log) console.log(log);
  const vpsOk = fs.readFileSync(vpsJob.status, 'utf8').trim() === '0';
  console.log('Linux 全量用时 ' + Math.round((Date.now() - vpsJob.at) / 60e3) + ' 分钟' + (vpsOk ? '，通过（已留记录，同一提交重跑直接沿用）' : ''));
  if (!vpsOk) fail((localFail ? localFail + '；' : '') + 'Linux 全量测试没过（日志 .state/vps-test.log）');
}
if (localFail) fail(localFail);
{ // 守卫规则（tools/guard.js）：修过的问题不许回来
  const r = spawnSync(process.execPath, [path.join(__dirname, 'guard.js')], { encoding: 'utf8' });
  if (r.status !== 0) { console.error(r.stdout.trim()); fail('守卫规则没过'); }
  console.log(r.stdout.trim().split('\n').pop());
}
{ // 问题台账（GitHub Issues）：只提示、不拦（没装 gh 或没联网就跳过）
  const r = spawnSync(process.execPath, [path.join(__dirname, 'ledger.js'), 'status'], { encoding: 'utf8', timeout: 20e3 });
  if (r.status === 0 && r.stdout.trim()) console.log(r.stdout.trim());
}
if (process.argv.includes('--check')) { console.log('\n本机检查通过（--check：没跑 Linux 全量，不记录）'); process.exit(0); }
fs.mkdirSync(path.dirname(DEPLOYED), { recursive: true });
fs.writeFileSync(DEPLOYED, JSON.stringify({ rev: head, at: new Date().toISOString(), dirty: dirtyCode.length > 0 }) + '\n');
console.log('\n检查和测试全部通过（已记下 ' + head.slice(0, 7) + '，下次从这里算改动）。');
