#!/usr/bin/env node
'use strict';
// 打包流程用：在 GitHub 的干净 Windows 上，从上一版真的升到这一版，过了才许发布。
//   node tools/smoke-upgrade.js <放新版产物的目录> <上一版安装包.exe>
// 走的是用户那条路：装上一版 → 打开窗口 → 点「检查更新」「下载并更新」→ 自己关掉、换好、重新打开。
//   1. 上一版 → 这一版（按清单自己选：只换程序文件，或完整安装包）
//   2. 另一条更新方式再走一遍（第 1 步没用到的完整安装包）
//   3. 这一版自己还能再往上升：更新器写坏的版本发出去，用户就再也收不到更新了
//   4. 新版起不来时自动换回，不再推同一个坏包；签名不对的清单不认
// 每一步都核对：窗口重新打开、版本对、升级前建的单子和设置还在。
//
// 正式私钥不在这里，清单用临时生成的钥匙签，所以会把测试机上装好的程序认的公钥（app\local\release-root.js）换成临时的，
// 别的都是真程序。会结束并覆盖本机的回环，只许在 GitHub 的一次性机器上跑，开发机上直接拒绝。
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const { signManifest } = require('./sign-release.js');
const { packApp, verCmp } = require('../local/update.js');
const { loopBrand } = require('../remote/features.js');
const UI_PORT = 3920;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// 自己写的递归拷贝（fs.cpSync 在中文目录上会无声崩溃，安装目录就叫「回环」）
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, e.name), to = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(from, to); else fs.copyFileSync(from, to);
  }
}
const bump = (v) => v.replace(/\d+$/, (n) => Number(n) + 1);
// 在这一版的清单上改出「下一版」：只换版本号、时间和程序包
function nextManifest(m, version, pkg, now = Date.now()) {
  return { ...m, version, issuedAt: now, expiresAt: now + 86400e3, notes: '升级实测 ' + version,
    app: { file: `Loop-App-${version}.pkg`, sha256: sha256(pkg), size: pkg.length } };
}
// 候选里比 current 低的最高一版
const previous = (tags, current) => tags.map((t) => String(t).replace(/^v/, '')).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && verCmp(v, current) < 0).sort(verCmp).pop() || '';

// 真装、真开窗口、真点更新的一套动作，深测（smoke-deep.js）也用。dir 是放新版产物的目录
async function bench(dir) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw Error('只在 GitHub 的一次性机器上跑：它会装上、结束并覆盖本机的回环');
  const { run, until, connect } = require('./readme-shots.js');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'latest.unsigned.json'), 'utf8'));
  const inst = path.join(process.env.LOCALAPPDATA, 'Programs', loopBrand.title), app = path.join(inst, 'app');
  const data = path.join(process.env.APPDATA, loopBrand.data);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });

  // 更新源：内容随步骤换
  const files = new Map();
  const put = (manifest, extra = {}, key = privateKey) => {
    files.set('latest.json', Buffer.from(JSON.stringify(signManifest(manifest, key))));
    for (const [name, buf] of Object.entries(extra)) files.set(name, buf);
  };
  const feed = http.createServer((req, res) => {
    const buf = files.get(new URL(req.url, 'http://x').pathname.slice(1));
    res.writeHead(buf ? 200 : 404, { 'content-length': buf ? buf.length : 0 }); res.end(buf);
  });
  await new Promise((r) => feed.listen(0, '127.0.0.1', r));
  const CDP_PORT = Number(process.env.SMOKE_CDP) || await new Promise((r) => { const x = http.createServer().listen(0, '127.0.0.1', () => { const { port } = x.address(); x.close(() => r(port)); }); });
  const env = { ...process.env, VPSC_UPDATE_FEED: `http://127.0.0.1:${feed.address().port}/latest.json` };
  // 测试机上什么都是管理员身份，WebView2 这时不认环境变量里的参数，只认机器级策略
  // （换普通账户跑的时候写不了机器级策略，由外面管理员身份的那一步先写好，端口用 SMOKE_CDP 传进来）
  const policy = process.env.SMOKE_CDP ? { status: 0 } : spawnSync('reg', ['add', 'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', loopBrand.window, '/d', '--remote-debugging-port=' + CDP_PORT, '/f'], { encoding: 'utf8' });
  if (policy.status !== 0) throw Error('开不了窗口调试口：' + policy.stderr);

  const installed = () => { try { return fs.readFileSync(path.join(app, 'VERSION'), 'utf8').trim(); } catch { return ''; } };
  const setup = (exe) => {
    const r = spawnSync(exe, ['/S'], { stdio: 'inherit', timeout: 180000 });
    if (r.status !== 0) throw Error(path.basename(exe) + ' 退出码 ' + r.status);
  };
  const stop = () => { for (const exe of [loopBrand.runtime, loopBrand.window]) spawnSync('taskkill', ['/F', '/T', '/IM', exe], { stdio: 'ignore' }); };
  async function open() { // 换上临时公钥再打开
    stop();
    await wait(1500);
    fs.writeFileSync(path.join(app, 'local', 'release-root.js'), `'use strict';\nmodule.exports = ${JSON.stringify(pem)};\n`); // guard:ok 一次性测试机上的临时安装，不是用户数据
    spawn(path.join(inst, 'vps-console.exe'), [], { detached: true, stdio: 'ignore', env }).unref();
  }
  // 等到真窗口里的页面连上这个版本
  async function ready(version, ms = 150000) {
    let seen = '没有窗口';
    for (const end = Date.now() + ms; Date.now() < end; await wait(1000)) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
        const page = list.find((t) => t.type === 'page' && new URL(t.url).host.endsWith('.localhost:' + UI_PORT));
        if (!page) { seen = '窗口里还不是回环的页面'; continue; }
        const cdp = await connect(page.webSocketDebuggerUrl);
        seen = await run(cdp, async () => (typeof S === 'object' && S.st ? (await api('/api/hello')).version : '页面还没读出状态')); // eslint-disable-line no-undef
        if (seen === version) return cdp;
        cdp.close();
      } catch (e) { seen = e.message; }
    }
    throw Error(`没等到 ${version} 的窗口，最后看到：${seen}`);
  }
  // 点「检查更新」，返回页面看到的状态
  const check = (cdp) => run(cdp, async () => { await checkUpdate(); return api('/api/update/state'); }); // eslint-disable-line no-undef
  async function upgrade(cdp, version, mode) {
    const u = await check(cdp);
    if (!u.available || u.latest?.version !== version) throw Error(`没看到新版 ${version}：` + JSON.stringify({ ...u, latest: u.latest?.version }));
    if (mode && u.latest.mode !== mode) throw Error(`更新方式是 ${u.latest.mode}，应该是 ${mode}`);
    kept = 'kept-' + Date.now();
    await run(cdp, (x) => { localStorage.setItem('upgrade-smoke', x); }, kept); // eslint-disable-line no-undef -- 点更新前刚存的也不许丢（没发出去的草稿也存在这里）
    await run(cdp, () => { doUpdate(); }); // eslint-disable-line no-undef
    await until(cdp, () => document.querySelector('#dlg')?.open && document.querySelector('#dlg-ok').textContent === '下载并更新', '更新确认框', 20000); // eslint-disable-line no-undef
    await run(cdp, () => { document.querySelector('#dlg-ok').click(); }); // eslint-disable-line no-undef
    cdp.close();
    return u.latest.mode;
  }
  // 升级前建练手文件夹、一张单子和一项窗口设置，每次升完都核对，执行机也要重新上线
  let ticket, folder, kept;
  const seed = async (cdp) => {
    folder = (await run(cdp, async () => api('/api/practice-folder', { method: 'POST', body: {} }))).path; // eslint-disable-line no-undef
    let why = '';
    for (const end = Date.now() + 90000; !ticket && Date.now() < end; await wait(2000)) { // 执行机上线、报上文件夹要一会儿
      try {
        ticket = await run(cdp, async (cwd) => vps('/board/tickets', { method: 'POST', body: { title: '升级前建的单子', cwd, ifVersion: 0, assignee: { kind: 'person', who: '我' } } }), folder); // eslint-disable-line no-undef
      } catch (e) { why = e.message; }
    }
    if (!ticket?.id) throw Error('建单子失败：' + (why || JSON.stringify(ticket)));
  };
  const intact = async (cdp, what) => {
    // 刚重新打开时控制面还在启动，读不到就再等；读到了但东西不在，直接算没过
    let got;
    for (const end = Date.now() + 90000; !got; await wait(1500)) {
      try { got = await run(cdp, async () => ({ list: (await vps('/board/tickets')).list, kept: localStorage.getItem('upgrade-smoke') })); } // eslint-disable-line no-undef
      catch (e) { if (Date.now() > end) throw Error(what + '：90 秒还读不到看板：' + e.message); }
    }
    if (!got.list?.some((t) => t.id === ticket.id && t.title === '升级前建的单子')) throw Error(what + '：升级前建的单子不见了');
    if (got.kept !== kept) throw Error(`${what}：点更新前存的窗口设置不见了（应该是 ${kept}，读到 ${got.kept}）`);
    let list;
    for (const end = Date.now() + 90000; ; await wait(2000)) {
      list = (await run(cdp, async () => vps('/flow/nodes')).catch(() => ({}))).list || []; // eslint-disable-line no-undef
      if (list.some((n) => n.online && n.projects?.some((x) => x.path === folder))) return;
      if (Date.now() > end) throw Error(what + '：执行机没重新上线，或开放过的文件夹不见了：' + JSON.stringify(list).slice(0, 600));
    }
  };
  const done = (text) => console.log('✓ ' + text);
  // 没过时把现场打出来
  const dump = () => {
    const tail = (f, n = 60) => { try { console.error(`--- ${f}\n` + fs.readFileSync(f, 'utf8').split('\n').slice(-n).join('\n')); } catch { /* 没有 */ } };
    const ps = spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(loop-|vps-console|msedge)' } | ForEach-Object { '{0} {1} s{2} {3}' -f $_.ProcessId, $_.Name, $_.SessionId, $_.CommandLine }"], { encoding: 'utf8' });
    console.error('--- 进程（调试口 ' + CDP_PORT + '）\n' + String(ps.stdout).split('\n').map((l) => l.slice(0, 900)).join('\n'));
    tail(path.join(inst, 'update.log')); tail(path.join(data, 'state', 'app.log'));
  };
  // 装上老版本 → 点更新升到这一版。between：升级前、点更新前要做的事
  async function fromOld(oldSetup, between = async () => {}) {
    setup(oldSetup);
    const from = installed();
    if (!from || verCmp(from, m.version) >= 0) throw Error(`上一版应该比 ${m.version} 低，装上的是 ${from || '空的'}`);
    put(m, { [m.file]: fs.readFileSync(path.join(dir, m.file)), [m.app.file]: fs.readFileSync(path.join(dir, m.app.file)) });
    await open();
    let cdp = await ready(from);
    await seed(cdp);
    done(`${from} 打开了，建了一张单子`);
    await between(cdp);
    const mode = await upgrade(cdp, m.version);
    cdp = await ready(m.version, 240000);
    await intact(cdp, from + ' → ' + m.version);
    done(`${from} → ${m.version}（${mode === 'app' ? '只换程序文件' : '完整安装包'}），窗口自己重新打开，数据还在`);
    return { cdp, from, mode };
  }
  return { m, inst, app, data, put, run, until, installed, setup, stop, open, ready, check, upgrade, intact, folder: () => folder, fromOld, done, dump, close: () => { stop(); feed.close(); } };
}

async function main() {
  const dir = path.resolve(process.argv[2]), oldSetup = path.resolve(process.argv[3]);
  const b = await bench(dir), { m, inst, app, put, installed, setup, open, ready, check, upgrade, intact, done } = b;
  try {
    let { cdp, from, mode } = await b.fromOld(oldSetup); // eslint-disable-line prefer-const

    if (mode === 'app') {
      cdp.close();
      setup(oldSetup);
      fs.writeFileSync(path.join(app, 'runtime.id'), 'f'.repeat(16) + '\n'); // guard:ok 一次性测试机：装成「运行环境不同」的老版本，逼它走完整安装包
      await open();
      cdp = await ready(from);
      await upgrade(cdp, m.version, 'full');
      cdp = await ready(m.version, 240000);
      await intact(cdp, '完整安装包');
      done(`${from} → ${m.version}（完整安装包），数据还在`);
    }

    // 这一版自己往上升
    cdp.close();
    const v1 = bump(m.version), v2 = bump(v1), stage = path.join(process.env.RUNNER_TEMP, 'next-app');
    await open();
    cdp = await ready(m.version);
    copyDir(app, stage);
    fs.writeFileSync(path.join(stage, 'VERSION'), v1 + '\n'); // guard:ok 临时目录里的测试包
    const good = packApp(stage, v1), next = nextManifest(m, v1, good);
    put(next, { [next.app.file]: good }, crypto.generateKeyPairSync('ed25519').privateKey);
    const forged = await check(cdp);
    if (forged.available || !/签名/.test(forged.error)) throw Error('签名不对的清单没有被拒绝：' + JSON.stringify(forged));
    done('签名不对的更新清单不认');
    put(next);
    await upgrade(cdp, v1, 'app');
    cdp = await ready(v1);
    await intact(cdp, m.version + ' → ' + v1);
    done(`${m.version} 自己还能再升级（试升到 ${v1}）`);

    // 起不来的新版要自动换回
    fs.writeFileSync(path.join(stage, 'VERSION'), v2 + '\n'); // guard:ok 临时目录里的测试包
    fs.writeFileSync(path.join(stage, 'local', 'server.js'), 'process.exit(1);\n'); // guard:ok 故意做坏的测试包
    const bad = packApp(stage, v2), broken = nextManifest(m, v2, bad);
    put(broken, { [broken.app.file]: bad });
    await upgrade(cdp, v2, 'app');
    for (const end = Date.now() + 90000; !fs.existsSync(path.join(inst, 'update-failed.json')); await wait(500)) if (Date.now() > end) throw Error('坏的新版没有换回来');
    cdp = await ready(v1);
    await intact(cdp, '换回旧版');
    const after = await check(cdp);
    if (installed() !== v1 || after.available || after.failed?.version !== v2) throw Error('换回旧版后的状态不对：' + JSON.stringify(after));
    done(`起不来的 ${v2} 自动换回 ${v1}，不再推同一个坏包，数据还在`);
    cdp.close();
  } catch (e) { b.dump(); throw e; } finally { b.close(); }
}

module.exports = { previous, nextManifest, bump, bench, wait };
if (require.main === module && process.argv[2] === '--previous') console.log(previous(process.argv.slice(4), process.argv[3])); // 流程里挑上一版用
else if (require.main === module) main().then(() => process.exit(0), (e) => { console.error('✗ ' + e.message); process.exit(1); });
