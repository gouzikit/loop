'use strict';
// 往 Clash Verge 的 Script.js 里装 AI 专用前置（docs/ai-front.md）：只追加、先备份、备份不成不写、移除后一字不差。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cf = require('../../local/clash-front.js');
const { generateClashScript } = require('../../local/slot-proxy.js');

const PORT = 17897;
function verge(t, text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-verge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(root, 'profiles')); fs.writeFileSync(path.join(root, 'profiles.yaml'), '');
  const file = path.join(root, 'profiles', 'Script.js');
  fs.writeFileSync(file, text);
  return file;
}
const names = (file) => fs.readdirSync(path.dirname(file)).sort();
const OLD = generateClashScript({ text: 'http://u:p@203.0.113.8:80\nsocks5://u:p@203.0.113.9:1080' }).script; // 以前按号开端口的整份脚本
const SCRIPTS = {
  默认内容: '// Define main function (script entry)\n\nfunction main(config, profileName) {\n  return config;\n}\n',
  空文件: '',
  自己写的: 'function main(config) {\r\n  config.dns = { enable: false };\r\n  config.rules.unshift("DOMAIN,a.com,DIRECT");\r\n  return config;\r\n}',
  带BOM: '\uFEFFlet main = (c) => c;\n',
  回环以前生成的: OLD,
};

test('装和卸：原内容一字不动，备份一致，卸掉后回到原样；重复装不再写', (t) => {
  for (const [name, text] of Object.entries(SCRIPTS)) {
    const file = verge(t, text), before = cf.inspect(file);
    assert.equal(before.installed, false); assert.equal(before.custom, !['默认内容', '空文件'].includes(name), name);
    const { backup } = cf.install(file, PORT, before.hash);
    assert.match(path.basename(backup), /^Script\.js\.bak-\d{8}-\d{6}$/);
    assert.equal(fs.readFileSync(backup, 'utf8'), text, name);
    const now = fs.readFileSync(file, 'utf8'), after = cf.inspect(file);
    assert.ok(now.startsWith(text), name + '：只追加');
    assert.equal(after.port, PORT); assert.equal(after.current, true);
    assert.equal(cf.install(file, PORT, after.hash).unchanged, true, name);
    if (text) { cf.remove(file, after.hash); assert.equal(fs.readFileSync(file, 'utf8'), text, name); }
    assert.equal(names(file).some((n) => n.endsWith('.tmp')), false);
  }
});

test('写不成就一个字节都不改：备份失败、备份不一致、确认后变过、替换失败', (t) => {
  const file = verge(t, SCRIPTS.自己写的), { hash } = cf.inspect(file), same = () => assert.equal(fs.readFileSync(file, 'utf8'), SCRIPTS.自己写的);
  const io = (over) => ({ ...fs, ...over });
  assert.throws(() => cf.install(file, PORT, hash, { io: io({ copyFileSync() { throw Object.assign(Error('x'), { code: 'EACCES' }); } }) }), /备份没成功，没有改/); same();
  assert.throws(() => cf.install(file, PORT, hash, { io: io({ copyFileSync(_a, b) { fs.writeFileSync(b, '半截'); } }) }), /对不上，没有改/); same();
  assert.throws(() => cf.install(file, PORT, hash, { io: io({ renameSync() { throw Object.assign(Error('x'), { code: 'EBUSY' }); } }) }), /没有改 Script\.js：EBUSY/); same();
  assert.throws(() => cf.install(file, PORT, 'old'), /确认之后变过/); same();
  assert.equal(names(file).some((n) => n.endsWith('.tmp')), false, '临时文件收走');
  // 同一秒里备份两次，不覆盖前一份
  const now = new Date(2026, 11, 27, 4, 5, 6);
  const a = cf.install(file, PORT, hash, { now }), b = cf.remove(file, cf.inspect(file).hash, { now });
  assert.deepEqual([path.basename(a.backup), path.basename(b.backup)], ['Script.js.bak-20261227-040506', 'Script.js.bak-20261227-040506-1']);
});

test('试跑不过就不写：语法错、const main、标记被改乱、不是 UTF-8、不是 Clash Verge 的文件', (t) => {
  for (const [text, why] of [['function main( {', /试跑就出错/], ['const main = (c) => c;', /const 定义了 main/], ['const a = 1;', /试跑就出错/]]) {
    const file = verge(t, text), { hash } = cf.inspect(file);
    assert.throws(() => cf.install(file, PORT, hash), why); assert.deepEqual(names(file), ['Script.js'], '没到备份那一步');
  }
  const broken = verge(t, cf.compose('', PORT).replace('// <<<', '//'));
  assert.throws(() => cf.inspect(broken), /改乱了/);
  const gbk = verge(t, ''); fs.writeFileSync(gbk, Buffer.from([0xc4, 0xe3, 0x0a]));
  assert.throws(() => cf.inspect(gbk), /UTF-8/);
  const loose = path.join(path.dirname(gbk), '..', 'Script.js'); fs.writeFileSync(loose, '');
  for (const bad of [loose, 'Script.js', path.join(path.dirname(gbk), 'x.js'), '']) assert.throws(() => cf.checkPath(bad), /不是 Clash Verge/);
  assert.equal(cf.checkPath(gbk), gbk);
});

test('跑出来只多一组线路和一个端口：不碰规则、DNS、别的线路组；专属代理和专线不当前置；里面没有账密', () => {
  const node = (name, type = 'trojan', more = {}) => ({ name, type, server: 'example.com', port: 443, ...more });
  const config = { dns: { enable: true }, rules: ['MATCH,主线路'], tun: { enable: true }, listeners: [{ name: 'x', type: 'mixed', port: 7898 }], 'proxy-groups': [{ name: '主线路', type: 'select', proxies: ['香港 01'] }],
    proxies: [node('香港 01'), node('日本 01'), node('剩余流量 1G'), node('Static-ISP', 'http', { password: 'secret' }), node('家宽', 'socks5'), node('专线', 'ssh'), node('链式', 'vless', { 'dialer-proxy': 'a' }), node('美国 01'), node('RUS 01')] };
  const { ok } = cf.run(cf.compose('', PORT), config);
  const pick = ok['proxy-groups'].find((g) => g.name === cf.PICK), auto = ok['proxy-groups'].find((g) => g.name === cf.AUTO);
  assert.deepEqual(auto.proxies, ['美国 01', '日本 01', 'RUS 01']);
  assert.deepEqual(pick.proxies, [cf.AUTO, ...auto.proxies]);
  assert.deepEqual(ok.listeners.at(-1), { name: cf.LISTENER, type: 'mixed', listen: '127.0.0.1', port: PORT, udp: false, users: [], proxy: cf.PICK });
  assert.deepEqual({ ...ok, listeners: ok.listeners.slice(0, 1), 'proxy-groups': ok['proxy-groups'].slice(0, 1) }, config, '别的原样');
  assert.doesNotMatch(cf.block(PORT), /secret|password|username/);
  // 只有香港节点时才用它；节点来自订阅提供者的按名字筛；一个能用的都没有就不开端口，不拿直连凑数
  assert.deepEqual(cf.run(cf.compose('', PORT), { proxies: [node('香港 01')] }).ok['proxy-groups'][1].proxies, ['香港 01']);
  const use = cf.run(cf.compose('', PORT), { 'proxy-providers': { a: {} } }).ok['proxy-groups'];
  assert.deepEqual([use[0].use, use[1].use, use[1].proxies], [['a'], ['a'], undefined]);
  assert.match(use[1]['exclude-type'], /Http\|Socks5\|Ssh\|Direct/);
  assert.equal(cf.run(cf.compose('', PORT), { proxies: [node('家宽', 'http')] }).ok.listeners, undefined);
});

test('和回环以前生成的整份脚本放一起：原来每个号的端口照旧', () => {
  const config = { proxies: [{ name: '美国 01', type: 'trojan', server: 'a.com', port: 443 }], 'proxy-groups': [], rules: ['MATCH,DIRECT'] };
  const a = cf.run(OLD, config).ok, b = cf.run(cf.compose(OLD, PORT), config).ok;
  assert.deepEqual(b.listeners.map((l) => l.port), [...a.listeners.map((l) => l.port), PORT]);
  assert.deepEqual(b.rules, a.rules); assert.deepEqual(b.dns, a.dns);
  assert.deepEqual(b['proxy-groups'].find((g) => g.name === cf.AUTO).proxies, ['美国 01'], '住宅代理节点没混进前置');
});

test('各系统上脚本的位置', () => {
  const tail = path.join('io.github.clash-verge-rev.clash-verge-rev', 'profiles', 'Script.js');
  assert.equal(cf.scriptFile({ platform: 'win32', env: { APPDATA: 'D:\\a' } }), path.join('D:\\a', tail));
  assert.equal(cf.scriptFile({ platform: 'win32', env: {} }), '');
  assert.equal(cf.scriptFile({ platform: 'darwin', env: {}, home: 'h' }), path.join('h', 'Library', 'Application Support', tail));
  assert.equal(cf.scriptFile({ platform: 'linux', env: {}, home: 'h' }), path.join('h', '.local', 'share', tail));
});
