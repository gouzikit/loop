'use strict';
// 发行版的本机登录钥匙：和执行机、SSH 专线同一套存法（ssh-keys.js 密文 + ssh-agent.js 内存签名）。
// ssh 从 host-keys.js 生成的配置里得知 agent 地址，所以登录、隧道、单独打开的终端都用得上；程序关着时用备份的钥匙登。
const fs = require('fs');
const keys = require('./ssh-keys.js');
const { agent: newAgent } = require('./ssh-agent.js');

/** file：钥匙路径（密文是 file.sealed）；dir：放主密钥的状态目录 */
function ownKey(file, dir) {
  const store = keys.store(dir), agent = newAgent();
  const load = () => { const jwk = store.get(file); agent.add(file, jwk); return jwk; };
  /** 没有就生成；公钥文件丢了就重算 */
  function ensure(comment) {
    if (!store.has(file)) { fs.rmSync(file + '.pub', { force: true }); store.create(file, keys.generate(), comment); }
    store.ensurePub(file, comment);
    if (!agent.has(file)) load();
  }
  /** 换成另一把。原来的改名留底（也是密文）；新的没存成就放回原来的 */
  function replace(jwk, comment, backup) {
    let old = null;
    if (store.has(file)) try { old = store.get(file); } catch (e) {
      if (e.code !== 'SEALED') throw e;
      for (const x of ['.sealed', '.pub']) if (fs.existsSync(file + x)) fs.renameSync(file + x, backup + x); // 现在解不开的也留着，不删
    }
    if (old) store.create(backup, old, comment);
    try { store.put(file, jwk, comment); } catch (e) { if (old) store.remove(backup); throw e; }
    load();
  }
  return { ensure, replace, load, has: () => store.has(file), is: (jwk) => { try { return store.has(file) && keys.same(store.get(file), jwk); } catch { return false; } }, get: () => store.get(file), option: agent.option, close: agent.close,
    /** 旧明文迁成密文；prove 用新办法真登录一次，成了才删明文 */
    seal: async (prove) => { load(); return store.migrate(file, prove); }, isPlain: () => store.isPlain(file), recover: () => store.recover(file) };
}
module.exports = { ownKey };
