'use strict';
// 回环「添加执行机」发到执行机（Ubuntu）上跑的脚本，以及本机 ssh 程序的位置。流程在 local/vps-hosts.js。
const path = require('path');
const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

function sshBin(name, plat = process.platform) {
  if (plat !== 'win32') return '/usr/bin/' + name;
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', name + '.exe');
}

// 装管理钥匙：登录账户是 root 直接装；否则经 sudo（密码从标准输入第一行给 sudo -S）。
// 顺手让 root 只许钥匙登录（PermitRootLogin prohibit-password），后面全部以 root 钥匙管理。
const BOOT = `set -e
. /etc/os-release; [ "$ID" = ubuntu ] || { echo "VPSC_ERR 只支持 Ubuntu，这台是 $ID"; exit 3; }
S='set -e; umask 077
install -d -m 700 /root/.ssh; f=/root/.ssh/authorized_keys; touch "$f"; chmod 600 "$f"
grep -qxF "$1" "$f" || printf "%s\n" "$1" >> "$f"
c=/etc/ssh/sshd_config.d/00-flow.conf
if ! grep -qx "PermitRootLogin prohibit-password" "$c" 2>/dev/null; then
  printf "%s\n" "PermitRootLogin prohibit-password" >> "$c"; sshd -t; systemctl reload ssh 2>/dev/null || systemctl restart ssh
fi
echo VPSC_BOOT_OK'
if [ "$(id -u)" = 0 ]; then sh -c "$S" _ "$1"
else command -v sudo >/dev/null || { echo "VPSC_ERR 这个账户不是 root，也没有 sudo"; exit 3; }; sudo -S -p "" sh -c "$S" _ "$1"; fi`;
// 首次放代码：节点程序归档（gzip 的 JSON：路径 → base64）先核 SHA-256，再整目录换上，旧目录留一份。
const UNPACK = `const zlib=require('zlib'),fs=require('fs'),path=require('path'),crypto=require('crypto');const b=[];
process.stdin.on('data',d=>b.push(d)).on('end',()=>{const buf=Buffer.concat(b);
if(crypto.createHash('sha256').update(buf).digest('hex')!==process.argv[1]){console.error('归档校验不符');process.exit(2);}
const files=JSON.parse(zlib.gunzipSync(buf)),root='/opt/vps-console.new';fs.rmSync(root,{recursive:true,force:true});
for(const [n,d] of Object.entries(files)){if(!/^(local|remote)\\/[\\w./-]+$/.test(n)||n.split('/').includes('..'))process.exit(3);
const f=path.join(root,n);fs.mkdirSync(path.dirname(f),{recursive:true,mode:0o755});fs.writeFileSync(f,Buffer.from(d,'base64'),{mode:0o644});}
fs.rmSync('/opt/vps-console.old',{recursive:true,force:true});if(fs.existsSync('/opt/vps-console'))fs.renameSync('/opt/vps-console','/opt/vps-console.old');
fs.renameSync(root,'/opt/vps-console');console.log('VPSC_CODE_OK');});`;

// 防火墙安全绳：新开一条连接能进，才解除三分钟后的自动撤销
const ROPE = 'systemctl stop flow-fw-undo.timer 2>/dev/null; echo ok';
// 令牌经 SSH 标准输入交给 worker 导入，不落执行机临时文件；旧登记（接过别的回环）作废。
// 用 join -（读 fd 0）不用 /dev/stdin：worker 打不开 root 会话的管道
const JOIN = 'rm -f /home/worker/.vpsc-node/node.token; runuser -u worker -- /opt/node22/bin/node /opt/vps-console/local/node-cli.js join - && systemctl enable --now flow-node && echo VPSC_JOIN_OK';
// 放好节点程序后装工作区守卫（装机脚本放好的 flow-guard-install）：守卫文件在程序包里，装机那一步还没有
const GUARD_INSTALL = '/usr/local/sbin/flow-guard-install && echo VPSC_GUARD_OK';
// 节点上线后装 Claude、Codex（装机脚本放好的更新器，见 tools/worker/install.sh）。官方包从 npm 下载，不碰账号；没装成的定时器接着装
const CLI_INSTALL = '/usr/local/sbin/flow-cli-update install && echo VPSC_CLI_OK';
const WIPE = ['.vpsc-node', '.codex', '.codex-*', '.claude', '.claude-*', '.claude.json', '.agy-homes', '.gemini', '.config/opencode', '.local/share/opencode']
  .map((p) => '/home/worker/' + p).join(' ');
// 移除前先看撤掉管理钥匙后人还能不能登上去（只读，不改任何东西）。装机时可能关了密码登录，直接撤会把人锁在外面。
// 回答 keys：root 或 sudo 用户有别的钥匙；password：去掉装机写的那三行后密码能登；none：都不行。
// 带 command= 的钥匙不算（云厂商给 root 放的那种只会提示换用户）。
const LOCKED = '/^(PasswordAuthentication no|KbdInteractiveAuthentication no|PermitRootLogin prohibit-password)$/d';
const doorScript = (adminPub) => 'K=' + q(adminPub) + `
A="root $(getent group sudo | cut -d: -f4 | tr , ' ')"
for u in $A; do h=$(getent passwd "$u" | cut -d: -f6)
grep -vE '^[[:space:]]*(#|$)' "$h/.ssh/authorized_keys" 2>/dev/null | grep -v 'command=' | grep -qvF "$K" && { echo VPSC_DOOR keys; exit 0; }; done
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; cp -r /etc/ssh/sshd_config.d "$t/d"
[ ! -f "$t/d/00-flow.conf" ] || sed -i -E '${LOCKED}' "$t/d/00-flow.conf"
sed "s#/etc/ssh/sshd_config.d/#$t/d/#" /etc/ssh/sshd_config > "$t/c"
c=$(/usr/sbin/sshd -T -C user=root,host=x,addr=203.0.113.1 -f "$t/c") || c=
if echo "$c" | grep -qx 'passwordauthentication yes'; then for u in $A; do
[ "$u" != root ] || echo "$c" | grep -qx 'permitrootlogin yes' || continue
[ "$(passwd -S "$u" 2>/dev/null | cut -d' ' -f2)" != P ] || { echo VPSC_DOOR password; exit 0; }; done; fi
echo VPSC_DOOR none`;
// 移除：停节点、撤隧道授权（wipe 时连账号登录数据一起删）、最后撤掉回环自己的管理钥匙。
// reopen：人只能靠密码登，先把装机时关掉的密码登录恢复，配置有误就停在这里、不撤钥匙
function removeScript(adminPub, wipe, reopen) {
  return ['systemctl disable --now flow-node 2>/dev/null || true', 'rm -f /home/flowtunnel/.ssh/authorized_keys /home/worker/.vpsc-node/node.token',
    ...(wipe ? ['rm -rf ' + WIPE] : []),
    ...(reopen ? ["sed -i -E '" + LOCKED + "' /etc/ssh/sshd_config.d/00-flow.conf && /usr/sbin/sshd -t && { systemctl reload ssh 2>/dev/null || systemctl restart ssh; } || exit 4"] : []),
    ...(adminPub ? ['f=/root/.ssh/authorized_keys; grep -vF ' + q(adminPub) + ' "$f" > "$f.new" || true; chmod 600 "$f.new"; mv "$f.new" "$f"'] : []), 'echo VPSC_RM_OK'].join('; ');
}

// 账号出口（每个号的专属上游代理）：读、探、写都以 worker 身份跑执行机上已装的节点程序，代理账密只走 SSH 标准输入，
// 不进命令行（ps 看得见）、不进输出；读回来的只有 协议://主机:端口。
const asWorker = (js) => 'runuser -u worker -- /opt/node22/bin/node -e ' + q(js);
const EXITS_READ = asWorker(`const c=require('/opt/vps-console/local/node-config.js');const cfg=c.read('/home/worker/.vpsc-node');
const out={requireSlotProxy:cfg.requireSlotProxy===true,isolation:cfg.isolation||'off',executors:{},installed:{},loggedIn:{}};
let checks={};try{checks=JSON.parse(require('fs').readFileSync('/home/worker/.vpsc-node/node-status.json','utf8')).checks||{};}catch{}
for(const [id,ex] of Object.entries(cfg.executors||{})){const k=checks[id]||{};out.installed[id]=!!(ex&&ex.bin);out.loggedIn[id]=k.accounts?k.accounts.map(a=>a.slot):k.loggedIn?['default']:[];const s=(ex&&ex.slotProxies)||{};out.executors[id]=Object.fromEntries(Object.entries(s).map(([k,v])=>[k,c.proxySummary(v)]));}
process.stdout.write('VPSC_EXITS'+JSON.stringify(out)+'\\n');`);
// 一号一住宅 IP 要按「合并后的全部槽位」算：页面只提交改动的号，没动的老槽位账密只在执行机上，所以合并和查重都在那边做。
// merged：现有槽位叠上本次改动（null 是删掉）；unique：同一条上游（主机 + 端口 + 用户名）不许给两个号；stamp：这套合并结果的指纹。
const EXITS_MERGE = `const c=require('/opt/vps-console/local/node-config.js');
const merged=(cur,next)=>{const out=[];for(const id of new Set([...Object.keys(cur||{}),...Object.keys(next)])){const s={...((cur||{})[id]||{}).slotProxies};
for(const [k,v] of Object.entries(next[id]||{})){if(v)s[k]=v;else delete s[k];}for(const [k,url] of Object.entries(s))out.push({key:id+'/'+k,url});}
return out.sort((a,b)=>a.key<b.key?-1:1);};
const upstream=url=>{const u=new URL(url);return [u.hostname.toLowerCase(),u.port||({'http:':80,'https:':443})[u.protocol]||1080,decodeURIComponent(u.username)].join(':');};
const unique=list=>{const seen=new Map();for(const {key,url} of list){const k=upstream(url);
if(seen.has(k))throw Error(seen.get(k)+' 和 '+key+' 用了同一条上游，一个号要独占一个住宅 IP');seen.set(k,key);}return list;};
const stamp=list=>require('crypto').createHash('sha256').update(JSON.stringify(list)).digest('hex');
`;
const EXITS_PROBE = asWorker(EXITS_MERGE + `const b=[];process.stdin.on('data',d=>b.push(d)).on('end',async()=>{const next=JSON.parse(Buffer.concat(b));
const list=unique(merged(c.read('/home/worker/.vpsc-node').executors,next));
const {probeExitIp}=require('/opt/vps-console/local/slot-proxy.js');
const out=await Promise.all(list.map(async({key,url})=>{const r=await probeExitIp(url,{timeoutMs:15000});
return {key,label:c.proxySummary(url),kept:!(next[key.split('/')[0]]||{})[key.split('/')[1]],ok:!!r.ok,ip:r.ip||'',country:r.country||'',region:r.region||'',city:r.city||'',org:r.org||'',latencyMs:r.latencyMs||0,error:r.ok?'':String(r.error||'').slice(0,200),isIPv6:!!r.isIPv6};}));
process.stdout.write('VPSC_PROBE'+JSON.stringify({stamp:stamp(list),results:out})+'\\n');});`);
// expect：测通的那套合并结果的指纹。锁里重新合并一遍，对不上就不写（测试之后有人改过执行机上的出口）
const EXITS_SAVE = asWorker(EXITS_MERGE + `const b=[];process.stdin.on('data',d=>b.push(d)).on('end',async()=>{const p=JSON.parse(Buffer.concat(b));
await c.update('/home/worker/.vpsc-node',cur=>{
if(p.requireSlotProxy===true&&cur.isolation!=='bwrap')throw Error('这台没开 bwrap 沙箱，锁不了专属代理（会静默放开），不写');
if(p.expect&&stamp(unique(merged(cur.executors,p.executors)))!==p.expect)throw Error('执行机上的账号出口在测试之后变过，没有写入，请重新点「测试出口」');
const executors={...(cur.executors||{})};
for(const [id,slots] of Object.entries(p.executors)){const ex={bin:'',...(executors[id]||{})};const s={...(ex.slotProxies||{})};
for(const [k,v] of Object.entries(slots)){if(v)s[k]=v;else delete s[k];}
if(Object.keys(s).length)ex.slotProxies=s;else delete ex.slotProxies;executors[id]=ex;}
return {executors,requireSlotProxy:p.requireSlotProxy===true};});
process.stdout.write('VPSC_SAVE_OK\\n');});`);

// 登录前先看这个号能不能登：程序装了、有自己的专属出口、出口是通的 IPv4。真正开始登录时 node-cli 还会再查一遍（--own-exit）
const LOGIN_CHECK = asWorker(`const c=require('/opt/vps-console/local/node-config.js');const b=[];process.stdin.on('data',d=>b.push(d)).on('end',async()=>{
const {executor,slot}=JSON.parse(Buffer.concat(b)),cfg=c.read('/home/worker/.vpsc-node'),done=o=>process.stdout.write('VPSC_LOGIN'+JSON.stringify(o)+'\\n');
if(!(cfg.executors[executor]||{}).bin)return done({error:'这台还没装这个程序'});
const url=c.hasSlotProxy(cfg,executor,slot);if(!url)return done({error:'这个号没配专属出口'});
const r=await require('/opt/vps-console/local/slot-proxy.js').probeExitIp(url,{timeoutMs:15000});
if(!r.ok)return done({error:'专属出口不通：'+String(r.error||'').slice(0,200)});
if(r.isIPv6)return done({error:'专属出口是 IPv6，账号要固定在一个 IPv4 住宅出口上'});
done({ip:r.ip||'',country:r.country||'',city:r.city||'',org:r.org||''});});`);
// 登录用的临时转接（local/vps-login-window.js）：在 worker 自己的 0700 目录里开一个 socket，只有 SSH 上的 root 连得到，转给这个号的专属出口；
// 代理账密不离开执行机，连接一断（标准输入结束）就退出并删掉 socket
const LOGIN_BRIDGE = asWorker(`const c=require('/opt/vps-console/local/node-config.js'),x=require('/opt/vps-console/remote/sandbox.js'),p=require('/opt/vps-console/local/slot-proxy.js');
const fs=require('fs'),dir='/home/worker/.vpsc-node';
process.umask(0o077);const say=s=>process.stdout.write(s+'\\n');let buf='',sock='',owned=null;
function bye(){
  try {
    const st=owned && fs.lstatSync(sock);
    if(st && st.isSocket() && st.dev===owned.dev && st.ino===owned.ino) fs.unlinkSync(sock);
  } catch {}
  process.exit();
}
for(const s of ['SIGHUP','SIGTERM'])process.on(s,bye);
process.stdin.on('end',bye).on('error',bye);
process.stdin.on('data',async d=>{
  if(sock)return;
  buf+=d;
  if(buf.length>8192)return bye();
  const i=buf.indexOf('\\n');if(i<0)return;
  try {
    const b=JSON.parse(buf.slice(0,i));buf='';
    if(typeof b.authToken!=='string'||!/^[0-9a-f]{64}$/.test(b.authToken)){say('VPSC_BRIDGE_ERR 缺少有效的会话凭据');return bye();}
    const root=fs.lstatSync(dir);
    if(typeof b.sock!=='string'||!b.sock.startsWith(dir+'/')||!/^login-[a-f0-9]{16}[.]sock$/.test(b.sock.slice(dir.length+1))||
       !root.isDirectory()||fs.realpathSync(dir)!==dir||root.uid!==require('os').userInfo().uid||(root.mode&0o077)||fs.existsSync(b.sock)){
      say('VPSC_BRIDGE_ERR 临时转接路径不安全');return bye();
    }
    const url=c.hasSlotProxy(c.read(dir),b.executor,b.slot);
    if(!url){say('VPSC_BRIDGE_ERR 这个号没配专属出口');return bye();}
    sock=b.sock;
    await x.outboundProxy(x.upstreamTarget,t=>p.connectThroughProxy(url,t.host,t.port,15000),
      {requireAuth:true,authToken:b.authToken,writeAuthFile:false}).listen({path:sock});
    owned=fs.lstatSync(sock);
    if(!owned.isSocket()||owned.uid!==root.uid)throw Error();
    fs.chmodSync(sock, 0o600);
    if((fs.statSync(sock).mode&0o777)!==0o600)throw Error();
    say('VPSC_BRIDGE_UP');
  } catch {say('VPSC_BRIDGE_ERR 转接没开起来');bye();}
});`);

module.exports = { sshBin, BOOT, UNPACK, ROPE, JOIN, WIPE, doorScript, removeScript, q, EXITS_READ, EXITS_PROBE, EXITS_SAVE, LOGIN_CHECK, LOGIN_BRIDGE, CLI_INSTALL, GUARD_INSTALL };
