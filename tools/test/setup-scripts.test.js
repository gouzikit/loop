'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const sysSh = fs.readFileSync(path.join(ROOT, 'remote', 'setup', 'sys.sh'), 'utf8');
const installSh = fs.readFileSync(path.join(ROOT, 'remote', 'install.sh'), 'utf8');

test('L3-03：sys.sh 与 install.sh 静态安全检查（无固定 /tmp 名、口令长度检查、local.json 原子写、Node 先解压临时目录）', () => {
  // sys.sh：不能再出现固定 /tmp/xxx 文件名，必须用 mktemp -d + trap 清理
  assert.ok(!/\/tmp\/[\w.$"-]+/.test(sysSh), 'sys.sh 不应使用固定 /tmp 文件名');
  assert.ok((sysSh.match(/mktemp -d/g) || []).length >= 2, 'sys.sh 下载 Chrome/Selkies 均应使用 mktemp -d');
  assert.ok((sysSh.match(/trap 'rm -rf -- "\$T"' EXIT/g) || []).length >= 2, 'sys.sh 临时目录应带 EXIT trap 清理');

  // install.sh：无固定 /tmp 路径
  assert.ok(!/\/tmp\/[\w.$"-]+/.test(installSh), 'install.sh 不应使用固定 /tmp 文件名');

  // install.sh：口令生成必须循环补足并断言长度
  assert.match(installSh, /gen_alnum\s*\(\)\s*\{/);
  assert.match(installSh, /while \[ "\$\{#out\}" -lt "\$len" \]/);
  assert.match(installSh, /\[ "\$\{#out\}" -eq "\$len" \]/);
  assert.match(installSh, /gen_alnum 8 >"\$CONF\/vnc\.pass"/);
  assert.match(installSh, /gen_alnum 20 >"\$CONF\/fec\.key"/);
  assert.ok(!/head -c 64 \/dev\/urandom \| tr -dc/.test(installSh), '不应再用单次 head -c 64 | tr -dc 生成口令');

  // install.sh：local.json 必须走同目录临时文件 + mv 原子替换
  assert.ok(!/>"\$CONF\/local\.json"/.test(installSh), 'local.json 不应直接重定向写入目标文件');
  assert.match(installSh, /mktemp "\$CONF\/\.local\.json\.XXXXXXXX"/);
  assert.match(installSh, /mv -f -- "\$local_tmp" "\$CONF\/local\.json"/);

  // install.sh：Node 22 必须先解压到临时目录、校验 --version 后再 mv 替换
  assert.ok(!/tar -xJ -C "\$NODE22"/.test(installSh), 'Node 不应直接解压到 $NODE22 目标目录');
  assert.match(installSh, /NODE_TMP=\$\(mktemp -d "\$APP\/\.node22\.XXXXXXXX"\)/);
  assert.match(installSh, /tar -xJ -C "\$NODE_TMP" --strip-components=1/);
  assert.match(installSh, /"\$NODE_TMP\/bin\/node" --version/);
  assert.match(installSh, /mv -- "\$NODE_TMP" "\$NODE22"/);
});

test('L3-03：从 install.sh 抽出的口令生成函数连跑 100 次长度均为 20，脚本通过 bash -n 语法检查', () => {
  const fnMatch = installSh.match(/gen_alnum\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '应在 install.sh 中找到 gen_alnum 函数');
  const hasBash = spawnSync('bash', ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0;
  if (!hasBash) {
    assert.equal(process.platform, 'win32', '非 Windows 环境应具备 bash');
    return;
  }
  const syn1 = spawnSync('bash', ['-n', path.join(ROOT, 'remote', 'setup', 'sys.sh')], { encoding: 'utf8', windowsHide: true });
  assert.equal(syn1.status, 0, syn1.stderr);
  const syn2 = spawnSync('bash', ['-n', path.join(ROOT, 'remote', 'install.sh')], { encoding: 'utf8', windowsHide: true });
  assert.equal(syn2.status, 0, syn2.stderr);

  const script = `set -euo pipefail\n${fnMatch[0]}\nfor i in $(seq 1 100); do\n  gen_alnum 20\n  printf '\\n'\ndone\n`;
  const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.equal(lines.length, 100);
  for (const pw of lines) {
    assert.equal(pw.length, 20, '口令长度必须严格为 20：' + pw);
    assert.match(pw, /^[A-Za-z0-9]{20}$/);
  }
});

test('执行机装机脚本：Node 目录归 root，新装和已装过的机器重跑都改回来', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'tools', 'worker', 'install.sh'), 'utf8');
  const start = sh.indexOf("log '2/9"), end = sh.indexOf("log '3/9");
  assert.ok(start >= 0 && end > start, '应能取出装 Node 的一节');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-worker-node-'));
  try {
    // 真跑这一节：目录换成临时的，下载、解压、改属主换成只记参数的桩
    const block = sh.slice(start, end).replaceAll('/opt/node22', '$NODE_ROOT');
    const stubs = `set -euo pipefail
NODE_VERSION=v22.0.0; NODE_ROOT="$PWD/node22"
log() { :; }
curl() { :; }
sha256sum() { cat >/dev/null; }
grep() { echo ok; }
chown() { echo "chown $*"; }
tar() { echo "tar $*"; mkdir -p "$4/bin"; printf '#!/bin/sh\\necho v22.0.0\\n' > "$4/bin/node"; chmod +x "$4/bin/node"; }
`;
    const script = path.join(dir, 'node-step.sh');
    fs.writeFileSync(script, stubs + block);
    const run = () => {
      const r = spawnSync('bash', ['node-step.sh'], { cwd: dir, encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim().split(/\r?\n/);
    };
    const fresh = run();
    assert.match(fresh[0], /^tar .*--no-same-owner/);
    assert.match(fresh[1], /^chown -hR root:root .*node22$/);
    const again = run();
    assert.ok(!again.some(l => l.startsWith('tar ')), '版本一致时不重装');
    assert.match(again[0], /^chown -hR root:root .*node22$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 真跑装机脚本里换 Node 那一节：目录换成临时的，下载换成现做的包
test('装机脚本换 Node 版本：已装的 Codex、Claude 跟着搬过去，自带的 npm 用新的；断在半路重跑也不丢', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'tools', 'worker', 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
  const part = sh.split("log '2/9 ")[1].split("log '3/9 ")[0];
  assert.doesNotMatch(part, /rm -rf \/opt\/node22(?:\s|$)/m, '不许先删再装');
  if (process.platform !== 'linux') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-node-swap-'));
  try {
    const put = (p, body, mode = 0o755) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body, { mode }); };
    const node = v => `#!/bin/bash\necho ${v}\n`, live = path.join(dir, 'opt', 'node22'), stub = path.join(dir, 'stub');
    const name = 'node-v22.9.0-linux-x64', pkg = path.join(dir, name);
    put(path.join(pkg, 'bin', 'node'), node('v22.9.0'));
    put(path.join(pkg, 'lib', 'node_modules', 'npm', 'v'), 'new');
    fs.symlinkSync('../lib/node_modules/npm/v', path.join(pkg, 'bin', 'npm'));
    spawnSync('tar', ['-cJf', path.join(dir, name + '.tar.xz'), '-C', dir, name]);
    put(path.join(dir, 'SHASUMS256.txt'), spawnSync('sha256sum', [name + '.tar.xz'], { cwd: dir, encoding: 'utf8' }).stdout);
    put(path.join(stub, 'curl'), `#!/bin/bash\ncp "${dir}/$(basename "$3")" "$2"\n`);
    put(path.join(stub, 'chown'), '#!/bin/bash\n');
    const old = () => {
      fs.rmSync(live, { recursive: true, force: true });
      put(path.join(live, 'bin', 'node'), node('v22.8.0'));
      put(path.join(live, 'lib', 'node_modules', 'npm', 'v'), 'old');
      put(path.join(live, 'lib', 'node_modules', '@openai', 'codex', 'codex.js'), 'codex');
      put(path.join(live, 'cli', 'claude-2.1.0', 'claude'), 'claude');
      fs.symlinkSync('../lib/node_modules/@openai/codex/codex.js', path.join(live, 'bin', 'codex'));
      fs.symlinkSync(path.join(live, 'cli', 'claude-2.1.0', 'claude'), path.join(live, 'bin', 'claude'));
    };
    const script = 'set -euo pipefail\nNODE_VERSION=v22.9.0\nlog() { :; }\nlog \'' + part.split('/opt/node22').join(live).split('/run/flow-cli-update.lock').join(path.join(dir, 'lock'));
    const run = () => {
      const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: stub + ':' + process.env.PATH } });
      assert.equal(r.status, 0, r.stderr);
      const read = p => fs.readFileSync(path.join(live, p), 'utf8');
      assert.match(read('bin/node'), /v22\.9\.0/);
      assert.deepEqual([read('bin/codex'), read('bin/claude'), read('bin/npm')], ['codex', 'claude', 'new']);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'opt')), ['node22']);
    };
    old(); run(); run();
    old(); fs.renameSync(live, live + '.old'); fs.mkdirSync(live + '.new'); run();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 真跑执行机上的更新脚本：目录换成临时的，npm / runuser 等换成桩。Windows 的 Git Bash 建不了真符号链接，只核对语法和 PATH
test('执行机自动更新执行者：试跑通过才换链接，坏版本继续用旧的，只留上一版', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'tools', 'worker', 'install.sh'), 'utf8');
  const script = sh.split("cat > /usr/local/sbin/flow-cli-update <<'EOF'\n")[1].split('\nEOF\n')[0];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-cli-update-'));
  try {
    const bin = path.join(dir, 'bin'), file = path.join(dir, 'update.sh');
    fs.writeFileSync(file, script);
    assert.equal(spawnSync('bash', ['-n', 'update.sh'], { cwd: dir, windowsHide: true }).status, 0);
    const lf = s => s.replace(/\r\n/g, '\n');
    assert.equal(lf(sh).split("cat > /usr/local/lib/flow-cli-worth.js <<'WORTH'\n")[1].split('WORTH\n')[0],
      lf(fs.readFileSync(path.join(ROOT, 'local', 'cli-worth.js'), 'utf8')), '改了 local/cli-worth.js 要同步到 install.sh');
    assert.match(script, /^export PATH=.*:\/usr\/sbin:/m, 'runuser 在 /usr/sbin（12-21 真机漏过）');
    if (process.platform === 'win32') return;
    fs.mkdirSync(bin);
    const exe = (p, body) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, '#!/bin/bash\n' + body + '\n', { mode: 0o755 }); };
    exe(path.join(dir, 'lib', 'codex'), 'echo codex-cli 1.0.0');
    fs.symlinkSync(path.join(dir, 'lib', 'codex'), path.join(bin, 'codex'));
    // 只装了 codex：没装的 claude 不许去查、去装
    exe(path.join(bin, 'npm'), `echo "$*" >> ${dir}/npm.log
if [ "$1" = view ]; then cat ${dir}/latest; exit; fi
mkdir -p "$3/node_modules/.bin"; printf '#!/bin/bash\\necho codex-cli %s\\n' "$(cat ${dir}/packed)" > "$3/node_modules/.bin/codex"; chmod +x "$3/node_modules/.bin/codex"`);
    exe(path.join(bin, 'runuser'), `echo "$2 $*" >> ${dir}/runuser.log; shift 3; exec "$@"`);
    for (const n of ['useradd', 'chown', 'pkill']) exe(path.join(bin, n), 'exit 0');
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const stub = path.join(dir, 'stub.js');
    fs.writeFileSync(stub, 'process.exit(3)');
    const run = (latest, packed = latest, { mode, judge = path.join(ROOT, 'local', 'cli-worth.js') } = {}) => {
      fs.writeFileSync(path.join(dir, 'latest'), latest); fs.writeFileSync(path.join(dir, 'packed'), packed);
      const r = spawnSync('bash', [file, ...(mode ? [mode] : [])], { encoding: 'utf8', env: { ...process.env, FLOW_CLI_ROOT: dir, FLOW_CLI_LOCK: path.join(dir, 'lock'), FLOW_CLI_WORTH: judge } });
      return { code: r.status, out: r.stdout.trim(), now: spawnSync(path.join(bin, 'codex'), { encoding: 'utf8' }).stdout.trim() };
    };
    assert.deepEqual(run('1.0.0'), { code: 0, out: '', now: 'codex-cli 1.0.0' });
    assert.deepEqual(run('1.1.0'), { code: 0, out: 'codex：1.0.0 → 1.1.0，大版本\ncodex：已换到 1.1.0', now: 'codex-cli 1.1.0' });
    assert.deepEqual(run('1.1.1', '1.1.1', { judge: stub }), { code: 0, out: '', now: 'codex-cli 1.1.0' }, '小补丁先攒着');
    assert.equal(run('1.1.1', '1.1.1', { judge: path.join(dir, '没有.js') }).now, 'codex-cli 1.1.1', '判断脚本坏了照旧更新');
    assert.equal(run('1.1.2', '1.1.2', { judge: stub, mode: 'now' }).now, 'codex-cli 1.1.2', '手动传 now 不攒');
    assert.deepEqual(run('1.2.0', '0.0.1'), { code: 1, out: 'codex：1.1.2 → 1.2.0，大版本\ncodex：1.2.0 没装好或跑不起来，继续用 1.1.2', now: 'codex-cli 1.1.2' });
    assert.deepEqual(run('1.0.5'), { code: 0, out: '', now: 'codex-cli 1.1.2' });
    assert.equal(run('1.10.0').now, 'codex-cli 1.10.0');
    assert.equal(run('1.11.0').now, 'codex-cli 1.11.0');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'cli')).filter(n => n !== '.codex-wait').sort(), ['codex-1.10.0', 'codex-1.11.0']);
    assert.equal(run('坏的').code, 1);
    // npm 包带安装脚本：只许用专门的账户跑，不用 root 和 worker；留下的主目录清掉
    const installs = fs.readFileSync(path.join(dir, 'runuser.log'), 'utf8').split('\n').filter(l => / npm install /.test(l));
    assert.ok(installs.length > 0 && installs.every(l => l.startsWith('flow-install ')));
    assert.equal(fs.readFileSync(path.join(dir, 'npm.log'), 'utf8').split('\n').filter(l => l.startsWith('install ')).length, installs.length);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'cli', 'codex-1.11.0')), ['node_modules']);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'npm.log'), 'utf8'), /claude/);
    // 接入时传 install：没装的也装上并填进节点设置；这次没装成留记号，定时器接着装；人填过的程序不改
    const nodeDir = path.join(dir, 'node'), nodeConfig = require('../../local/node-config.js');
    exe(path.join(bin, 'npm'), `if [ "$1" = view ]; then cat ${dir}/latest; exit; fi
[ ! -e ${dir}/down ] || exit 1
for b in codex claude; do case "$*" in *$b*) mkdir -p "$3/node_modules/.bin"; printf '#!/bin/bash\\necho %s\\n' "$(cat ${dir}/latest)" > "$3/node_modules/.bin/$b"; chmod +x "$3/node_modules/.bin/$b";; esac; done`);
    const first = mode => {
      const r = spawnSync('bash', [file, ...(mode ? [mode] : [])], { encoding: 'utf8', env: { ...process.env, FLOW_CLI_ROOT: dir, FLOW_CLI_LOCK: path.join(dir, 'lock'), FLOW_CLI_WORTH: stub, FLOW_NODE_APP: ROOT, FLOW_NODE_DIR: nodeDir } });
      return { code: r.status, out: r.stdout.trim() + r.stderr.trim() };
    };
    const bins = () => { const x = nodeConfig.read(nodeDir).executors; return [x.codex.bin, x.claude.bin]; };
    fs.mkdirSync(nodeDir);
    nodeConfig.update(nodeDir, c => ({ executors: { ...c.executors, codex: { ...c.executors.codex, bin: '/usr/bin/my-codex' }, claude: { ...c.executors.claude, bin: '' } } })); // 不给就会探测到这台真装的
    fs.writeFileSync(path.join(dir, 'latest'), '1.11.0'); fs.writeFileSync(path.join(dir, 'down'), '');
    assert.deepEqual(first(), { code: 0, out: '' }, '定时器不装没装的');
    assert.deepEqual(first('install'), { code: 1, out: 'claude：1.11.0 没装好或跑不起来' });
    assert.deepEqual(bins(), ['/usr/bin/my-codex', '']);
    fs.rmSync(path.join(dir, 'down'));
    assert.deepEqual(first(), { code: 0, out: 'claude：已换到 1.11.0' }, '上次没装成的，定时器接着装');
    assert.deepEqual(bins(), ['/usr/bin/my-codex', path.join(bin, 'claude')]);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'cli')).filter(n => n.endsWith('-want')), []);
    fs.rmSync(path.join(bin, 'claude'));
    assert.deepEqual(first(), { code: 0, out: '' }, '装好以后人自己卸掉的不装回来');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
