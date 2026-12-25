'use strict';
// 在 Linux 全量测试机上按提交跑全量 npm test，通过后留记录 ~/.cache/vpsc-fulltest/<提交>.ok，部署时认这个记录。
// 测试机见 config.json 的 fullTest 节（12-21 起是执行机 exec-la，没有该节就用部署目标的旧 VPS）。
// fullTest.runAs 设了就用 root 登录、再 runuser 切到该独立测试账户跑（执行机上是 vpsc-fulltest，不许 worker / root），环境清空只给 HOME / PATH（nodeBin 排前面）。
// 用法：node tools/vps-test.js [提交或分支，默认 HEAD] [--force 有记录也重跑]
// 全量里偶发失败的（机器忙时删临时目录 / 请求超时），把失败的文件单独复跑，复跑通过也算通过并在记录里写明。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, fullTest: T } = require('./vps-conn.js');
const { sshOut, scp } = T;
if (T.runAs && !/^[a-z_][a-z0-9_-]{0,31}$/.test(T.runAs)) throw new Error('config.json fullTest.runAs 不是合法用户名');
// 全量只许用独立测试账户（执行机上是 vpsc-fulltest）：生产 worker 的主目录里有 node.json 和账号出口，测试会往 HOME 写东西（12-21 查出写过 ~/.config/vpsc）
const FORBIDDEN = ['root', 'worker'];
if (FORBIDDEN.includes(T.runAs)) throw new Error(`config.json fullTest.runAs 不能是 ${T.runAs}：要用独立测试账户（如 vpsc-fulltest）`);
if (T.nodeBin && !/^\/[\w./-]+$/.test(T.nodeBin)) throw new Error('config.json fullTest.nodeBin 要是绝对路径');

const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' }).trim();
// ~worker 这种写法在 root 登录和切过去之后都展开到同一个目录
const STAMPS = (T.runAs ? '~' + T.runAs : '~') + '/.cache/vpsc-fulltest';

function stamps() {
  const r = sshOut(`ls ${STAMPS} 2>/dev/null || true`);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').map((s) => s.trim().replace(/\.ok$/, '')).filter((s) => /^[0-9a-f]{40}$/.test(s));
}

function runFull(rev = 'HEAD', { force = false } = {}) {
  const sha = git('rev-parse', '--verify', rev + '^{commit}');
  if (!force && (stamps() || []).includes(sha)) {
    console.log(`Linux 全量（${T.name}）：${sha.slice(0, 7)} 之前已跑通过，沿用记录`);
    return 0;
  }
  const short = sha.slice(0, 12), ref = 'refs/vpsc-test/' + short;
  const bundle = path.join(os.tmpdir(), `vpsc-fulltest-${short}.bundle`);
  git('update-ref', ref, sha);
  try { execFileSync('git', ['-C', ROOT, 'bundle', 'create', bundle, ref], { stdio: 'ignore' }); }
  finally { git('update-ref', '-d', ref); }
  const remoteBundle = `/tmp/vpsc-fulltest-${short}.bundle`;
  if (scp(bundle, remoteBundle) !== 0) { fs.rmSync(bundle, { force: true }); console.error('Linux 全量：上传代码失败'); return 1; }
  fs.rmSync(bundle, { force: true });
  console.log(`Linux 全量：在 ${T.name} 上跑 ${sha.slice(0, 7)} 的 npm test（执行机约 2–5 分钟，旧 VPS 10–15 分钟，不占本机）`);
  const script = String.raw`
dir=/tmp/vpsc-fulltest-${short}; log=$dir.log
# 测试自己的临时目录放进本轮专属目录，跑完整个删掉（12-21 执行机 /tmp 里留下过上一轮全量的 179 个测试目录）
export TMPDIR=$dir.tmp
rm -rf "$dir" "$TMPDIR" && mkdir -m 700 "$TMPDIR" && git init -q "$dir" && git -C "$dir" fetch -q ${remoteBundle} ${ref} && git -C "$dir" checkout -q FETCH_HEAD || { echo "!! 取代码失败"; exit 2; }
# 脚本本身经 bash -s 从标准输入喂进来：测试进程不能继承它（读标准输入的子进程会卡住或吃掉后面的脚本）
cd "$dir" && timeout 1800 npm test < /dev/null > "$log" 2>&1; code=$?
sum=$(grep -E '^# (tests|pass|fail)' "$log" | tr '\n' ' ')
# 124 = 跑满 30 分钟被 timeout 截停（12-11：一个卡死 4 天、吃满一核的旧测试进程把全量拖到 30 分钟以上）：说清楚，顺带列最吃 CPU 的进程
[ $code -eq 124 ] && { sum="跑满 30 分钟被截停（平常 10–15 分钟），最吃 CPU 的进程见上"; ps -eo pid,etime,pcpu,args --sort=-pcpu | sed -n '2,6p' | cut -c1-150; }
note=""
if [ $code -ne 0 ]; then
  files=$(grep -oE "location: '[^']+\.test\.js" "$log" | sed "s/location: '//" | sort -u)
  if [ -n "$files" ] && grep -q '守卫通过' "$log"; then
    echo "全量 $sum；单独复跑失败的文件："; echo "$files" | sed "s#^$dir/##"
    if timeout 900 node --test $files < /dev/null > "$log.retry" 2>&1; then code=0; note="（全量偶发失败，单文件复跑通过）"
      # 复跑过了也把第一次的失败留下：打出来，整份日志压缩存一份（留最近 5 份），不然偶发失败永远查不出原因
      echo "第一次失败的是："; grep -A14 -E '^ *not ok' "$log" | cut -c1-240 | head -60
      mkdir -p ${STAMPS}/flaky && gzip -c "$log" > ${STAMPS}/flaky/${short}.log.gz && ls -t ${STAMPS}/flaky/*.log.gz | tail -n +6 | xargs -r rm -f && echo "完整日志留在 ${T.name} 的 ${STAMPS}/flaky/${short}.log.gz"
    else grep -E '^not ok|^ +error:|^ +location:' "$log.retry" | head -30; cp "$log.retry" /tmp/vpsc-fulltest-last.retry.log 2>/dev/null; fi
  fi
fi
if [ $code -eq 0 ]; then mkdir -p ${STAMPS} && echo "$sum$note" > ${STAMPS}/${sha}.ok; echo "通过：$sum$note"
else echo "!! 没过：$sum（完整日志留在 VPS /tmp/vpsc-fulltest-last.log，复跑的在 last.retry.log）"; grep -E '^not ok' "$log" | head -20; cp "$log" /tmp/vpsc-fulltest-last.log 2>/dev/null; fi
cd /tmp && rm -rf "$dir" "$TMPDIR" "$log" "$log.retry" ${remoteBundle}
exit $code
`;
  // 切账户：先在远端核对它确实是独立测试账户（非 0 号、不在 sudo / docker 等特权组和 worker 组、主目录独占且不是 worker 的），
  // 包再交给该账户（/tmp 有粘滞位，root 的文件它删不掉），然后 runuser 清空环境跑；脚本仍经 fd 0 喂给 bash -s
  const u = T.runAs;
  const run = u
    ? `h=$(getent passwd ${u} | cut -d: -f6); wh=$(getent passwd worker | cut -d: -f6); ` +
      `[ -n "$h" ] || { echo "!! 执行机上没有测试账户 ${u}" >&2; exit 3; }; ` +
      `[ "$(id -u ${u})" != 0 ] || { echo "!! ${u} 是 0 号账户" >&2; exit 3; }; ` +
      `id -nG ${u} | tr ' ' '\\n' | grep -qxE 'root|sudo|admin|wheel|docker|lxd|worker' && { echo "!! ${u} 在特权组或 worker 组里：$(id -nG ${u})" >&2; exit 3; }; ` +
      `[ "$h" != "$wh" ] && [ "$(stat -c '%U %a' "$h")" = "${u} 700" ] || { echo "!! ${u} 的主目录 $h 不是它独占的 700 目录" >&2; exit 3; }; ` +
      `chown ${u}: ${remoteBundle} && exec runuser -u ${u} -- env -i HOME="$h" ` +
      `PATH=${T.nodeBin ? T.nodeBin + ':' : ''}/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 bash -s`
    : 'bash -s';
  const r = sshOut(run, script);
  process.stdout.write(r.stdout);
  return r.status === 0 ? 0 : 1;
}

module.exports = { runFull, stamps };

if (require.main === module) {
  const args = process.argv.slice(2);
  process.exit(runFull(args.find((a) => !a.startsWith('--')) || 'HEAD', { force: args.includes('--force') }));
}
