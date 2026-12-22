'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { keepers, updateAgy, updateClaude, updateCodex, codexRoot } = require('../../local/cli-update.js');
const { worth, newer, WAIT } = require('../../local/cli-worth.js');
const { claudeModels } = require('../../local/claude-models.js');

const reply = (code, out = '') => ({ code, stdout: Buffer.from(out), stderr: Buffer.alloc(0) });
const REL = path.join('vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
function put(root, version) {
  fs.mkdirSync(path.dirname(path.join(root, REL)), { recursive: true });
  fs.writeFileSync(path.join(root, REL), version);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@openai/codex', version: version + '-win32-x64' }));
}
// 假的 codex.exe 内容就是版本号；curl / tar 换成桩，只核对参数和落盘
function codex(t, { latest = '0.180.0', packed = latest, tamper = false, broken = false } = {}) {
  const root = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, '0.179.0');
  const exe = path.join(root, REL), calls = [];
  const body = Buffer.from('tgz ' + latest), integrity = 'sha512-' + crypto.createHash('sha512').update(body).digest('base64');
  const run = async (bin, args, opts) => {
    const name = path.basename(bin).toLowerCase();
    calls.push([name, ...args]);
    if (name === 'curl.exe') {
      assert.equal(opts.env.HTTPS_PROXY, 'http://p');
      const url = args.at(-1), out = args.indexOf('-o');
      if (url.includes('github')) return reply(22);
      if (out > 0) { fs.writeFileSync(args[out + 1], tamper ? 'bad' : body); return reply(0); }
      if (url.endsWith('/latest')) return reply(0, JSON.stringify({ version: latest }));
      return reply(0, JSON.stringify({ dist: { integrity, tarball: `https://registry.npmjs.org/@openai/codex/-/codex-${latest}-win32-x64.tgz` } }));
    }
    if (name === 'tar.exe') { put(path.join(args[3], 'package'), packed); return reply(0); }
    if (args[0] === '--version') return broken && bin === exe && fs.readFileSync(bin, 'utf8') !== '0.179.0' ? reply(1) : reply(0, 'codex-cli ' + fs.readFileSync(bin, 'utf8'));
    return reply(0, 'self');
  };
  return { root, exe, calls, now: () => fs.readFileSync(exe, 'utf8'),
    update: plan => updateCodex(exe, { env: { HTTPS_PROXY: 'http://p' } }, run, { arch: 'x64', ...plan }) };
}
const leftovers = root => fs.readdirSync(root).filter(n => n.startsWith('.update-'));

test('解压装的 Codex：核对 sha512、试跑通过才换，旧版留一份，不碰用户自己的备份', async t => {
  const c = codex(t);
  fs.mkdirSync(path.join(c.root, '_backup-0.177.3'));
  await c.update();
  assert.equal(c.now(), '0.180.0');
  assert.equal(JSON.parse(fs.readFileSync(path.join(c.root, 'package.json'), 'utf8')).version, '0.180.0-win32-x64');
  assert.equal(fs.readFileSync(path.join(c.root, '_previous', REL), 'utf8'), '0.179.0');
  assert.ok(fs.existsSync(path.join(c.root, '_backup-0.177.3')));
  assert.deepEqual(leftovers(c.root), []);
});

test('Codex 已是最新或源上更旧时不下载', async t => {
  for (const latest of ['0.179.0', '0.178.9']) {
    const c = codex(t, { latest });
    assert.match((await c.update()).stdout.toString(), /already on the latest/);
    assert.equal(c.calls.filter(a => a[0] === 'curl.exe').length, 1);
  }
});

test('Codex 包被改、解开的版本不对、换上后跑不起来：都保持旧版', async t => {
  for (const [opts, why] of [[{ tamper: true }, /校验不符/], [{ packed: '0.1.0' }, /不能运行/], [{ broken: true }, /已退回/]]) {
    const c = codex(t, opts);
    await assert.rejects(c.update(), why);
    assert.equal(c.now(), '0.179.0');
    assert.equal(JSON.parse(fs.readFileSync(path.join(c.root, 'package.json'), 'utf8')).version, '0.179.0-win32-x64');
    assert.deepEqual(leftovers(c.root), []);
  }
});

test('认不出的装法不动：Codex 和 Claude 都不跑它们自带的 update', async t => {
  const root = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, '0.179.0');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"别的"}');
  assert.equal(codexRoot(path.join(root, REL), 'x64'), null);
  const run = async () => assert.fail('不该运行');
  assert.deepEqual(await updateCodex(path.join(root, REL), {}, run, { arch: 'x64' }), { unknown: true });
  assert.deepEqual(await updateClaude(path.join(root, 'claude.exe'), {}, run, { home: path.join(root, 'home') }), { unknown: true });
  // 不记日志，6 小时后再看
  const logs = [], k = keepers({ dir: root, platform: 'win32', run, idle: () => true, log: m => logs.push(m), now: () => 5,
    of: id => ({ bin: () => id === 'codex' && path.join(root, REL), env: () => ({}) }) });
  await k.tick();
  assert.deepEqual(logs, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'codex-update.json'), 'utf8')).unknown, true);
});

test('小补丁先攒着，不下包；等满 7 天再换，换到别的版本就重新算', async t => {
  const c = codex(t, { latest: '0.179.2' });
  const { wait } = await c.update({ now: 1000 });
  assert.deepEqual(wait, { cur: '0.179.0', since: 1000, latest: '0.179.2' });
  assert.equal((await c.update({ now: 1000 + WAIT - 1, last: wait })).wait.since, 1000);
  assert.ok((await c.update({ now: 1000 + WAIT, last: { ...wait, cur: '0.178.0' } })).wait, '上次记的是别的版本，不能接着算');
  assert.ok(!c.calls.some(a => a.includes('-o')));
  assert.equal((await c.update({ now: 1000 + WAIT, last: wait })).wait, undefined);
  assert.equal(c.now(), '0.179.2');
});

test('攒着时记进记录、不写日志；下次更新失败也不丢等待的起点', async t => {
  const c = codex(t, { latest: '0.179.1' }), logs = [];
  if (process.arch !== 'x64') return;
  let clock = 5, down = false;
  const run = async (bin, args) => {
    const url = args.at(-1);
    if (url.endsWith('/latest')) { if (down) throw Error('断网'); return reply(0, '{"version":"0.179.1"}'); }
    return /curl/.test(bin) ? reply(22) : reply(0, '0.179.0');
  };
  const k = keepers({ dir: c.root, platform: 'win32', run, idle: () => true, log: m => logs.push(m), now: () => clock,
    of: id => ({ bin: () => id === 'codex' && c.exe, env: () => ({}) }) });
  const record = () => JSON.parse(fs.readFileSync(path.join(c.root, 'codex-update.json'), 'utf8'));
  await k.tick();
  assert.deepEqual(record(), { at: 5, next: 5 + 6 * 3600e3, ok: true, wait: { cur: '0.179.0', since: 5, latest: '0.179.1' } });
  assert.deepEqual(logs, []);
  clock = record().next; down = true;
  await k.tick();
  assert.equal(record().ok, false);
  assert.equal(record().wait.since, 5);
});

test('该不该换：大版本、大补丁、新模型马上换，小补丁攒够 5 版换', async () => {
  const log = (...list) => list.map(([v, ...lines]) => '## ' + v + '\n\n' + lines.map(l => '- ' + l).join('\n')).join('\n\n');
  const old = ['2.1.9', 'Added Claude Opus 5.6', 'Fixed Sonnet 5.6 and Haiku 5.5'];
  const claude = async (cur, latest, ...list) => {
    const r = await worth('claude', cur, latest, { since: 0, now: 0, get: async () => '# Changelog\n\n' + log(...list, old) });
    return r.go && r.why;
  };
  assert.equal(await claude('2.1.9', '2.2.0'), '大版本');
  assert.equal(await claude('', '2.1.10'), '现在这版跑不起来');
  assert.equal(await claude('2.1.9', '2.1.10', ['2.1.10', 'Added fast mode for Opus 5.6']), false);
  assert.equal(await claude('2.1.9', '2.1.10', ['2.1.10', 'Added Claude Opus 5.7 (`claude-opus-5-7`)']), '新模型 opus');
  assert.equal(await claude('2.1.9', '2.1.10', ['2.1.10', 'Fixed a crash that mentions Opus 6']), false, '修复里提到的不算');
  assert.equal(await claude('2.1.9', '2.1.10', ['2.1.11', 'Added Claude Opus 5.7']), false, '还没发到源上的不算');
  assert.equal(await claude('2.1.9', '2.1.10', ['2.1.10', ...Array(200).fill('Fixed x')]), '大补丁');
  assert.equal(await claude('2.1.9', '2.1.16', ['2.1.16', 'x'], ['2.1.10', 'x']), false, '跳号没发的不算数');
  assert.equal(await claude('2.1.9', '2.1.14', ...[14, 13, 12, 11, 10].map(n => ['2.1.' + n, 'x'])), '小补丁攒够了');
  // 说明取不到就按版本号
  const blind = (id, cur, latest) => worth(id, cur, latest, { since: 0, now: 0, get: async () => { throw Error('断网'); } }).then(r => r.go);
  assert.deepEqual([await blind('claude', '2.1.9', '2.1.13'), await blind('claude', '2.1.9', '2.1.14')], [false, true]);
  assert.deepEqual([await blind('codex', '0.179.0', '0.179.4'), await blind('agy', '1.6.0', '1.6.4')], [false, false]);
});

test('Codex、反重力的说明从发布页取，认得带代号的新模型', async () => {
  const urls = [], body = 'GPT-6.3 Astra is now the default model';
  const codexGet = async url => { urls.push(url); if (url.endsWith('.2')) throw Error('404'); return JSON.stringify({ tag_name: url.split('/').pop(), body: url.endsWith('.3') ? body : 'x' }); };
  assert.equal((await worth('codex', '0.177.1', '0.177.3', { get: codexGet, since: 0, now: 0 })).why, '新模型 gpt-astra');
  assert.deepEqual(urls.map(u => u.split('-v')[1]), ['0.177.1', '0.177.2', '0.177.3']);
  assert.equal((await worth('codex', '0.177.0', '0.177.5', { get: codexGet, since: 0, now: 0 })).why, '小补丁攒够了');
  assert.equal(urls.length, 3, '差够 5 个号就不去取说明');
  const agy = text => worth('agy', '1.5.11', '1.5.12', { since: 0, now: 0, get: async () => JSON.stringify([
    { tag_name: '1.5.12', body: '- ' + text }, { tag_name: '1.5.8', body: '- Added Gemini 4 Hydrogen' }]) }).then(r => r.go);
  assert.equal(await agy('Added Gemini 4 Neon to `/model`'), true);
  assert.equal(await agy('Added a retry for Gemini 4 Hydrogen'), false);
  assert.equal(await agy('Fixed errors by replacing the retired gemini-3.1-flash'), false);
});

test('从 Claude 程序里认模型号：各系列取最高，跨块的也认得，文件没变不重扫', async t => {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'claude-models-')), exe = path.join(dir, 'claude.exe');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pad = Buffer.alloc((8 << 20) - 14), text = s => Buffer.from('"' + s + '"');
  fs.writeFileSync(exe, Buffer.concat([pad, text('claude-opus-5-7'), pad, text('claude-opus-5'), text('claude-sonnet-4-20250514'), text('claude-sonnet-5-6[1m]'), text('claude-haiku-4-5-20251001'), text('claude-mythos-9')]));
  assert.deepEqual(await claudeModels(exe), ['claude-opus-5-7', 'claude-sonnet-5-6']);
  fs.writeFileSync(exe, 'claude-fable-6');
  assert.deepEqual(await claudeModels(exe), ['claude-fable-6'], '号在文件最末尾');
  assert.deepEqual(await claudeModels(path.join(dir, '没有')), []);
});

// npm 装的 Claude：wrapper 包里是占位程序，真程序在平台包里
function claude(t, { broken = false, tamper = false } = {}) {
  const top = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-update-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const root = path.join(top, 'node_modules', '@anthropic-ai', 'claude-code'), exe = path.join(root, 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '2.1.334');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"@anthropic-ai/claude-code","version":"2.1.334"}');
  const calls = [], sha = b => 'sha512-' + crypto.createHash('sha512').update(b).digest('base64');
  const run = async (bin, args) => {
    const name = path.basename(bin).toLowerCase(), url = args.at(-1);
    calls.push([name, ...args]);
    if (name === 'curl.exe') {
      if (url.includes('github')) return reply(22);
      const out = args.indexOf('-o'), pkg = url.includes('-win32-x64') ? 'claude-code-win32-x64' : 'claude-code';
      if (out > 0) { fs.writeFileSync(args[out + 1], tamper ? 'bad' : pkg); return reply(0); }
      return reply(0, JSON.stringify({ version: '2.1.354', dist: { integrity: sha(pkg), tarball: `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-2.1.354.tgz` } }));
    }
    if (name === 'tar.exe') {
      const dir = path.join(args[3], 'package');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"@anthropic-ai/claude-code","version":"2.1.354"}');
      if (path.basename(args[3]) === 'native') fs.writeFileSync(path.join(dir, 'claude.exe'), '2.1.354');
      return reply(0);
    }
    const v = fs.readFileSync(bin, 'utf8');
    return broken && bin === exe && v !== '2.1.334' ? reply(1) : reply(0, v + ' (Claude Code)');
  };
  return { root, exe, calls, now: () => [fs.readFileSync(exe, 'utf8'), JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version],
    update: plan => updateClaude(exe, {}, run, { arch: 'x64', home: path.join(top, 'home'), ...plan }) };
}
test('npm 装的 Claude：原位换新，旧程序改名留到下次清，从不调用 claude update', async t => {
  const c = claude(t);
  await c.update();
  assert.deepEqual(c.now(), ['2.1.354', '2.1.354']);
  const bin = path.dirname(c.exe);
  assert.equal(fs.readdirSync(bin).filter(n => /\.vpsc-old-\d+$/.test(n)).length, 1);
  assert.match((await c.update()).stdout.toString(), /already on the latest/);
  assert.deepEqual(fs.readdirSync(bin), ['claude.exe']);
  assert.deepEqual(fs.readdirSync(c.root).sort(), ['bin', 'package.json']);
  assert.ok(!c.calls.some(a => a[1] === 'update'));
});

// 关回环会直接结束节点，更新可能断在两次改名之间
const aged = (root, days) => { const d = fs.mkdtempSync(path.join(root, '.vpsc-update-')), at = new Date(Date.now() - days * 864e5); fs.writeFileSync(path.join(d, 'x'), ''); fs.utimesSync(d, at, at); return d; };
test('Codex 上次断在半路：先把唯一的旧版搬回来再更新，这次又失败也不丢；清一天前留下的下载目录', async t => {
  for (const tamper of [true, false]) {
    const c = codex(t, { tamper }), old = aged(c.root, 2), fresh = aged(c.root, 0);
    fs.mkdirSync(path.join(c.root, '_previous'));
    fs.copyFileSync(path.join(c.root, 'package.json'), path.join(c.root, '_previous', 'package.json'));
    fs.renameSync(path.join(c.root, 'vendor'), path.join(c.root, '_previous', 'vendor'));
    if (tamper) await assert.rejects(c.update({ settle: 1 }), /校验不符/); else await c.update({ settle: 1 });
    assert.equal(c.now(), tamper ? '0.179.0' : '0.180.0');
    assert.deepEqual([fs.existsSync(old), fs.existsSync(fresh)], [false, true]);
  }
});
test('Claude 上次断在半路：最近换下来的改回原名再更新，这次又失败也不丢；新程序跑不起来时不清旧程序', async t => {
  for (const tamper of [true, false]) {
    const c = claude(t, { tamper }), old = aged(c.root, 2);
    fs.renameSync(c.exe, c.exe + '.vpsc-old-2000000000000');
    fs.writeFileSync(c.exe + '.vpsc-old-1000000000000', '2.1.300');
    if (tamper) await assert.rejects(c.update({ settle: 1 }), /校验不符/); else await c.update({ settle: 1 });
    assert.equal(c.now()[0], tamper ? '2.1.334' : '2.1.354');
    assert.ok(!fs.existsSync(c.exe + '.vpsc-old-1000000000000'));
    assert.ok(!fs.existsSync(old));
  }
  const c = claude(t, { tamper: true, broken: true });
  fs.renameSync(c.exe, c.exe + '.vpsc-old-1000000000000');
  fs.writeFileSync(c.exe, 'half');
  await assert.rejects(c.update({ settle: 1 }));
  assert.ok(fs.existsSync(c.exe + '.vpsc-old-1000000000000'));
});

test('npm 装的 Claude 换不成时原程序还在、还能跑', async t => {
  for (const [opts, why] of [[{ tamper: true }, /校验不符/], [{ broken: true }, /已退回/]]) {
    const c = claude(t, opts);
    await assert.rejects(c.update(), why);
    assert.deepEqual(c.now(), ['2.1.334', '2.1.334']);
    assert.deepEqual(fs.readdirSync(path.dirname(c.exe)), ['claude.exe']);
  }
});

test('官方安装脚本装的 Claude 和反重力用自带的 update，小补丁一样先攒着', async () => {
  const home = path.resolve('home');
  const go = async (update, latest) => {
    const calls = [];
    const r = await update('exe', {}, async (bin, args) => {
      const url = args.at(-1);
      if (/curl/.test(bin)) return /github/.test(url) || !latest ? reply(22) : reply(0, JSON.stringify({ version: latest }));
      calls.push(args[0]); return reply(0, '2.1.9');
    });
    return [calls.join(' '), Boolean(r.wait)];
  };
  for (const update of [updateAgy, (exe, ...rest) => updateClaude(path.join(home, '.local', 'bin', 'claude.exe'), ...rest, { home })]) {
    assert.deepEqual(await go(update, '2.2.0'), ['--version update', false]);
    assert.deepEqual(await go(update, '2.1.10'), ['--version', true]);
    assert.deepEqual(await go(update, '2.1.9'), ['--version', false]);
    assert.deepEqual(await go(update, ''), ['update', false], '查不到最新版本时照旧直接跑');
  }
});

test('三家依次更新、各记各的；Linux 节点只管反重力', async t => {
  const dir = fs.mkdtempSync(path.join(process.env.VPSC_TEST_TMP || os.tmpdir(), 'cli-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let live = 0, most = 0;
  const ran = [], logs = [];
  const run = async (bin, args) => {
    most = Math.max(most, ++live);
    await new Promise(r => setImmediate(r));
    live--; if (/curl/.test(bin)) return reply(22);
    ran.push(bin + ' ' + args[0]);
    return reply(0, 'updated to 9.9.9');
  };
  const make = platform => keepers({ dir, platform, run, idle: () => true, log: m => logs.push(m), now: () => 1e6, of: id => ({ bin: () => id, env: () => ({}) }) });
  const w = make('win32');
  await Promise.all([w.tick(), w.tick()]);
  assert.deepEqual(ran, ['agy update']); // 假路径的 claude / codex 认不出装法，跳过
  assert.equal(most, 1);
  assert.deepEqual(logs, ['反重力已更新到 9.9.9']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['agy-update.json', 'claude-update.json', 'codex-update.json']);
  fs.rmSync(path.join(dir, 'agy-update.json')); fs.rmSync(path.join(dir, 'claude-update.json')); ran.length = 0;
  await make('linux').tick();
  assert.deepEqual(ran, ['agy update']);
});

test('三家都是查完隔 6 小时', async t => {
  const c = codex(t, { latest: '0.179.0' }), at = name => JSON.parse(fs.readFileSync(path.join(c.root, name), 'utf8')).next / 3600e3;
  const run = async (bin, args) => args.at(-1).endsWith('/latest') ? reply(0, '{"version":"0.179.0"}') : reply(0, '0.179.0');
  await keepers({ dir: c.root, platform: 'win32', run, idle: () => true, log() {}, now: () => 0,
    of: id => ({ bin: () => id === 'codex' ? c.exe : id + '.exe', env: () => ({}) }) }).tick();
  assert.deepEqual(['agy-update.json', 'claude-update.json', 'codex-update.json'].map(at), [6, 6, 6]);
});

test('版本号按数字比', () => {
  assert.ok(newer('0.180.0', '0.179.9') && newer('1.10.0', '1.9.9'));
  assert.ok(!newer('0.179.0', '0.179.0') && !newer('0.9.0', '0.10.0'));
});
