#!/usr/bin/env bash
# 标准 Linux 执行节点：一条命令装机（Ubuntu 24.04，root 运行，可重复跑）。
#   TUNNEL_PUBKEY='ssh-ed25519 AAAA… loop-tunnel' TIMEZONE=America/New_York bash install.sh
# 回环主动连进来：用只能转发的隧道钥匙登 flowtunnel，ssh -R 把回环的节点接口送到本机 127.0.0.1:17690。
# 执行机不保存回环的任何地址和钥匙，也不主动连回去。
# 可选环境变量：
#   TUNNEL_PUBKEY    回环的隧道公钥；不给就不动 flowtunnel 的授权
#   TIMEZONE         如 America/New_York，跟出口住宅 IP 所在地对齐
#   DISABLE_PASSWORD=1  关 SSH 密码登录，root 只许钥匙登录。先确认管理钥匙能登录再给
#   NODE_MEM_GB / NODE_CPU_PCT / NODE_TASKS / AUX_MEM_GB  节点服务限额，默认按本机内存和核数算
#   SWAP_GB          默认 2
# 只装环境，不启动节点：节点登记后再 systemctl enable --now flow-node。
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo '要用 root 跑'; exit 1; }
. /etc/os-release
[ "$ID" = ubuntu ] || { echo "只支持 Ubuntu，当前 $ID"; exit 1; }

NODE_VERSION=${NODE_VERSION:-v22.23.5}
WORKER=worker          # 节点程序和各家 AI 都以它运行，没有 sudo
TUNNEL=flowtunnel      # 只给回环的反向隧道登录用，不能开终端、不能执行命令
NODE_PORT=17690        # 节点程序在本机连这个端口 = 隧道另一头的回环节点接口
SWAP_GB=${SWAP_GB:-2}
log() { printf '\n== %s\n' "$*"; }

log '1/9 系统包'
export DEBIAN_FRONTEND=noninteractive
# 新开的机器常在跑自动更新，等 dpkg 锁最多 30 分钟（首次开机的安全更新实测超过 10 分钟），不直接失败。
apt() { apt-get -o DPkg::Lock::Timeout=1800 "$@"; }
apt update -q
apt install -yq bubblewrap git nftables curl ca-certificates xz-utils

log '2/9 Node（官方包，核对 SHA256）'
# 上次断在换目录的两步之间：先把原来的放回去
[ -d /opt/node22 ] || [ ! -d /opt/node22.old ] || mv /opt/node22.old /opt/node22
if [ "$(/opt/node22/bin/node -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  tmp=$(mktemp -d); file="node-$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSLo "$tmp/$file" "https://nodejs.org/dist/$NODE_VERSION/$file"
  curl -fsSLo "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  next=/opt/node22.new; rm -rf "$next" /opt/node22.old && mkdir -p "$next"
  tar -xJf "$tmp/$file" -C "$next" --strip-components=1 --no-same-owner
  rm -rf "$tmp"
  [ "$("$next/bin/node" -v)" = "$NODE_VERSION" ] || { echo '新的 Node 跑不起来，没有换'; exit 1; }
  if [ -d /opt/node22 ]; then
    # Claude、Codex 装在同一个目录里，跟着搬过去；自动更新正在换它们的话等它换完
    exec 8>/run/flow-cli-update.lock; flock -w 1800 8
    for from in /opt/node22/cli /opt/node22/lib/node_modules/* /opt/node22/bin/*; do
      to=$next${from#/opt/node22}
      # 新 Node 自带的（npm 等）用新的；链接按链接搬
      if [ -e "$from" ] || [ -L "$from" ]; then [ -e "$to" ] || [ -L "$to" ] || cp -a "$from" "$to"; fi
    done
    mv /opt/node22 /opt/node22.old
  fi
  mv "$next" /opt/node22
  rm -rf /opt/node22.old
  exec 8>&-
fi
# 官方包里的文件属主是 1000 号，正好是 worker；早先装过的机器重跑时也在这里改回 root
chown -hR root:root /opt/node22
/opt/node22/bin/node -v

log '3/9 账户'
id "$WORKER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$WORKER"
id "$TUNNEL" >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin "$TUNNEL"
passwd -l "$WORKER" >/dev/null; passwd -l "$TUNNEL" >/dev/null
chmod 700 "/home/$WORKER"; chown root:root "/home/$TUNNEL"; chmod 755 "/home/$TUNNEL"
for g in sudo adm docker lxd; do gpasswd -d "$WORKER" "$g" >/dev/null 2>&1 || true; done

log '4/9 bwrap 的 AppArmor 放行（Ubuntu 24.04 默认不许普通账户建用户命名空间）'
if [ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
  cat > /etc/apparmor.d/flow-bwrap <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile flow-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/flow-bwrap>
}
EOF
  apparmor_parser -r /etc/apparmor.d/flow-bwrap
fi
runuser -u "$WORKER" -- bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all --die-with-parent \
  /bin/sh -c 'test "$(id -un)" = worker && ! getent hosts example.com >/dev/null' \
  && echo 'bwrap：worker 能起沙箱，沙箱里断网' || { echo 'bwrap 实测失败'; exit 1; }

log '5/9 swap、关 IPv6、时区'
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  [ -f /swapfile ] || { fallocate -l "${SWAP_GB}G" /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
cat > /etc/sysctl.d/90-flow-worker.conf <<'EOF'
net.ipv6.conf.all.disable_ipv6 = 1
net.ipv6.conf.default.disable_ipv6 = 1
vm.swappiness = 10
EOF
sysctl -q --system
if [ -n "${TIMEZONE:-}" ]; then
  [ -f "/usr/share/zoneinfo/$TIMEZONE" ] || { echo "时区不存在：$TIMEZONE"; exit 1; }
  timedatectl set-timezone "$TIMEZONE"
fi
echo "时区：$(timedatectl show -p Timezone --value)"

log '6/9 防火墙（入站只放 SSH；worker 不许连内网和云元数据、不许发邮件）'
# 放行 sshd 实际监听的端口，改过 SSH 端口的机器不会被锁在外面。
ssh_ports=$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -un | paste -sd, -)
[ -n "$ssh_ports" ] || ssh_ports=22
# 只重建自己这张表，不 flush 整个规则集：以后装 Docker，它的转发和 NAT 规则不会被清掉。
cat > /etc/nftables.conf <<EOF
#!/usr/sbin/nft -f
table inet flowworker
delete table inet flowworker
table inet flowworker {
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    ip protocol icmp accept
    tcp dport { $ssh_ports } accept
  }
  chain output {
    type filter hook output priority 0; policy accept;
    oif lo accept
    meta skuid "$WORKER" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } reject
    meta skuid "$WORKER" tcp dport { 25, 465, 587 } reject
  }
}
EOF
nft -c -f /etc/nftables.conf
# 安全绳：3 分钟后自动删掉本表，除非另一条 SSH 连接确认能进后执行 systemctl stop flow-fw-undo.timer
systemctl stop flow-fw-undo.timer flow-fw-undo.service >/dev/null 2>&1 || true
systemctl reset-failed flow-fw-undo.timer flow-fw-undo.service >/dev/null 2>&1 || true
systemd-run --quiet --unit flow-fw-undo --on-active=180 /usr/sbin/nft delete table inet flowworker
nft -f /etc/nftables.conf
systemctl enable --quiet nftables
echo "防火墙已加载（SSH 端口 $ssh_ports）；3 分钟内用新连接确认 SSH 能进，再 systemctl stop flow-fw-undo.timer"

log '7/9 SSH：断线及时释放隧道端口；flowtunnel 只许反向转发到本机 17690'
# 全局项放最前面的文件（sshd 取第一次出现的值，压过云镜像自带的设置）。
{
  echo '# flow 执行节点（install.sh 生成，重跑会覆盖）'
  echo 'ClientAliveInterval 30'
  echo 'ClientAliveCountMax 3'
  # 关过一次就一直关：重跑（比如更新）不带 DISABLE_PASSWORD 也不会把密码登录又打开。
  if [ "${DISABLE_PASSWORD:-0}" = 1 ] || grep -qx 'PasswordAuthentication no' /etc/ssh/sshd_config.d/00-flow.conf 2>/dev/null; then
    echo 'PasswordAuthentication no'
    echo 'KbdInteractiveAuthentication no'
    echo 'PermitRootLogin prohibit-password'
  fi
} > /etc/ssh/sshd_config.d/00-flow.conf
# Match 放最后的文件，只管 flowtunnel。
cat > /etc/ssh/sshd_config.d/99-flow-tunnel.conf <<EOF
# flow 执行节点（install.sh 生成，重跑会覆盖）
Match User $TUNNEL
  AllowTcpForwarding remote
  PermitListen 127.0.0.1:$NODE_PORT
  PermitOpen none
  GatewayPorts no
  AllowAgentForwarding no
  X11Forwarding no
  PermitTTY no
  PermitTunnel no
  ForceCommand /bin/false
EOF
install -d -m 755 -o root -g root "/home/$TUNNEL/.ssh"
if [ -n "${TUNNEL_PUBKEY:-}" ]; then
  case "$TUNNEL_PUBKEY" in ssh-ed25519\ *|ecdsa-sha2-*\ *|ssh-rsa\ *) ;; *) echo 'TUNNEL_PUBKEY 不像 SSH 公钥'; exit 1;; esac
  [ "$(printf '%s' "$TUNNEL_PUBKEY" | wc -l)" = 0 ] || { echo 'TUNNEL_PUBKEY 只能一行'; exit 1; }
  # 钥匙本身也带限制：哪怕 sshd 设置被改，这把钥匙也只能反向转发到 127.0.0.1:17690。
  printf 'restrict,port-forwarding,permitlisten="127.0.0.1:%s",permitopen="127.0.0.1:1",command="/bin/false" %s\n' \
    "$NODE_PORT" "$TUNNEL_PUBKEY" > "/home/$TUNNEL/.ssh/authorized_keys"
  chown root:root "/home/$TUNNEL/.ssh/authorized_keys"; chmod 644 "/home/$TUNNEL/.ssh/authorized_keys"
  echo '隧道公钥已授权（root 所有，flowtunnel 自己改不了）'
fi
sshd -t
# 核对：flowtunnel 被限住了，其他账户（含 root）不受 Match 影响。
# 先存变量再查：pipefail 下 grep -q 提前退出会让 sshd 吃 SIGPIPE，整条管道误判失败
tun_cfg=$(sshd -T -C "user=$TUNNEL,host=check,addr=192.0.2.1"); root_cfg=$(sshd -T -C "user=root,host=check,addr=192.0.2.1")
grep -qx 'allowtcpforwarding remote' <<<"$tun_cfg" && grep -qx "permitlisten 127.0.0.1:$NODE_PORT" <<<"$tun_cfg" \
  || { echo 'flowtunnel 限制没生效'; exit 1; }
if grep -qxE 'forcecommand /bin/false|allowtcpforwarding remote' <<<"$root_cfg"; then echo 'Match 漏到了 root'; exit 1; fi
systemctl reload ssh 2>/dev/null || systemctl restart ssh
# 旧版本装的「执行机连控制面」隧道服务不再用
if [ -f /etc/systemd/system/flow-tunnel.service ]; then
  systemctl disable --now flow-tunnel >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/flow-tunnel.service
fi

log '8/9 节点服务限额（按本机算，可用环境变量覆盖）'
mem_gib=$(awk '/^MemTotal:/{printf "%d", $2/1048576}' /proc/meminfo)
cores=$(nproc)
# 32G 以上的机器给 Docker 辅助服务（aux.slice）预留 16G，系统再留 2G，其余给节点。
AUX_MEM_GB=${AUX_MEM_GB:-$([ "$mem_gib" -ge 30 ] && echo 16 || echo 0)}
NODE_MEM_GB=${NODE_MEM_GB:-$(( mem_gib - AUX_MEM_GB - 2 ))}
[ "$NODE_MEM_GB" -ge 1 ] || NODE_MEM_GB=1
NODE_CPU_PCT=${NODE_CPU_PCT:-$(( cores > 1 ? (cores - 1) * 100 : 100 ))}
NODE_TASKS=${NODE_TASKS:-$(( cores * 512 > 1024 ? cores * 512 : 1024 ))}
echo "内存 ${mem_gib}G / ${cores} 核 → 节点 MemoryMax=${NODE_MEM_GB}G CPUQuota=${NODE_CPU_PCT}% TasksMax=${NODE_TASKS}（预留辅助服务 ${AUX_MEM_GB}G）"

log '9/9 节点服务（只装不启）'
cat > /etc/systemd/system/flow-node.service <<EOF
[Unit]
Description=执行节点
After=network-online.target
Wants=network-online.target
[Service]
User=$WORKER
WorkingDirectory=/home/$WORKER
Environment=PATH=/opt/node22/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/opt/node22/bin/node /opt/vps-console/local/node-agent.js /home/$WORKER/.vpsc-node $NODE_PORT
Restart=always
RestartSec=10
MemoryMax=${NODE_MEM_GB}G
MemorySwapMax=1G
CPUQuota=${NODE_CPU_PCT}%
TasksMax=${NODE_TASKS}
ProtectSystem=full
PrivateTmp=yes
[Install]
WantedBy=multi-user.target
EOF
# 执行者自动更新：程序归 root，worker 改不了，由 root 的定时器更新。定时器只更新已经装了的；
# 没装的由回环接入时跑 flow-cli-update install 装上，那次没装成的定时器接着装。
# 和回环一致：每 6 小时查一次；大版本、大补丁、带新模型的马上换，小补丁攒着一起换。
# 下面这段和 local/cli-worth.js 一字不差（tools/test/setup-scripts.test.js 比对）；root 不能去跑 worker 名下的那份。
cat > /usr/local/lib/flow-cli-worth.js <<'WORTH'
'use strict';
// 命令行程序有新版时，现在就换还是再攒攒（12-21 用户定）：
//   大版本、大补丁、带新模型的 → 马上换；小补丁 → 攒够 5 版或等满 7 天一起换。
// 从发布说明里只按固定格式取版本号、条目数和模型名；说明取不到就只看版本号。
// 回环（cli-update.js）和执行机共用：装机脚本 tools/worker/install.sh 里嵌着同一份，改这里要同步那边（有测试比对）。
const BATCH = 5, WAIT = 7 * 864e5;
// Claude 几乎只动最后一位，只能看条目数：近 25 版一般 75–180 条，只有 3 版到 200
const BIG = 200;

const parts = v => v.split('.').map(Number);
function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
const items = text => (text.match(/^\s*[-*] /gm) || []).length;

// 每个系列提到的最高版本：{ opus: 5.06, 'gemini-neon': 4 }（次版本按两位算，5.10 比 5.9 新）；代号不同算不同系列
const MODEL = /\b([Oo]pus|[Ss]onnet|[Hh]aiku|[Ff]able|[Gg]emini|GPT|gpt)[ -](\d{1,2})(?:[.-](\d{1,2}))?(?!\d)(?: ([A-Z][a-z]+)|-([a-z]+))?/g;
// 只有这样说的那一行才算出新模型；修复、停用里提到的不算
const ADDED = /\b(add(ed|s)?|new|introduc\w+|support for|now (available|the default)|default to)\b/i;
function mentioned(text) {
  const top = {};
  for (const [, family, major, minor, name, tail] of text.matchAll(MODEL)) {
    const key = [family, name || tail].filter(Boolean).join('-').toLowerCase(), v = Number(major) + Number(minor || 0) / 100;
    if (!(top[key] >= v)) top[key] = v;
  }
  return top;
}

const github = (repo, tail) => `https://api.github.com/repos/${repo}/releases${tail}`;
const release = r => ({ version: (String(r.tag_name).match(/\d+\.\d+\.\d+$/) || [])[0], text: String(r.body || '') });
// 各家的发布说明：[{ version, text }]。get(url, 只取前多少字节) 返回正文
const NOTES = {
  async claude(cur, latest, get) {
    const text = await get('https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md', 1 << 19);
    return text.split(/^## /m).slice(1).map(s => ({ version: (s.match(/^\d+\.\d+\.\d+(?=\s)/) || [])[0], text: s }));
  },
  // 发布列表一页十几 MB（每版带上百个附件），按版本号一个个取；差够 5 个号反正要换，不用取
  async codex(cur, latest, get) {
    const [major, minor, from] = parts(cur), to = parts(latest)[2], list = [];
    for (let p = from; p <= to && to - from < BATCH; p++) {
      try { list.push(release(JSON.parse(await get(github('openai/codex', `/tags/rust-v${major}.${minor}.${p}`))))); } catch { /* 没发过这个号 */ }
    }
    return list;
  },
  async agy(cur, latest, get) {
    return JSON.parse(await get(github('google-antigravity/antigravity-cli', '?per_page=15'))).map(release);
  },
};

// since：从什么时候起停在 cur 上等。返回 { go, why }
async function worth(id, cur, latest, { get, since, now = Date.now() }) {
  if (!cur) return { go: true, why: '现在这版跑不起来' };
  const [a, b] = [parts(cur), parts(latest)];
  if (a[0] !== b[0] || a[1] !== b[1]) return { go: true, why: '大版本' };
  if (now - since >= WAIT) return { go: true, why: '小补丁等满 7 天' };
  let notes = [];
  try { notes = (await NOTES[id](cur, latest, get)).filter(n => n.version && !newer(n.version, latest)); } catch { /* 取不到说明 */ }
  const fresh = notes.filter(n => newer(n.version, cur));
  if (fresh.some(n => items(n.text) >= BIG)) return { go: true, why: '大补丁' };
  const known = mentioned(notes.filter(n => !fresh.includes(n)).map(n => n.text).join('\n'));
  const lines = fresh.flatMap(n => n.text.split('\n')).filter(l => ADDED.test(l));
  const added = Object.entries(mentioned(lines.join('\n'))).filter(([k, v]) => !(known[k] >= v));
  if (added.length) return { go: true, why: '新模型 ' + added.map(([k]) => k).join('、') };
  // 有的号跳过没发，有说明时按实际发了几版算
  if ((fresh.length || b[2] - a[2]) >= BATCH) return { go: true, why: '小补丁攒够了' };
  return { go: false, why: '小补丁，再攒攒' };
}

module.exports = { worth, mentioned, newer, BATCH, WAIT, BIG };

// 执行机：node flow-cli-worth.js <claude|codex> <现在的版本，可为空> <最新版本> <记录文件>；退出码 0 换、3 再等
if (require.main === module) {
  const fs = require('fs'), [id, cur, latest, file] = process.argv.slice(2);
  const get = async (url, bytes) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(30e3), headers: { 'user-agent': 'flow-cli-update', ...(bytes && { range: `bytes=0-${bytes - 1}` }) } });
    if (!r.ok) throw Error('HTTP ' + r.status);
    return r.text();
  };
  let last = {};
  try { last = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 第一次 */ }
  const since = last.cur === cur && last.since <= Date.now() ? last.since : Date.now();
  worth(id, cur, latest, { get, since }).then(r => {
    fs.writeFileSync(file, JSON.stringify({ cur, since, latest })); // guard:ok 执行机上单独运行，引不到 jsonfile.js；写坏了只是重新计时
    console.log(`${id}：${cur || '?'} → ${latest}，${r.why}`);
    process.exitCode = r.go ? 0 : 3;
  });
}
WORTH
# 新版装进单独目录，以 worker 身份试跑通过才换链接；在跑的单子继续用旧目录，上一版留着。
cat > /usr/local/sbin/flow-cli-update <<'EOF'
#!/bin/bash
# flow 执行节点（install.sh 生成，重跑会覆盖）
set -uo pipefail
umask 022
ROOT=${FLOW_CLI_ROOT:-/opt/node22}
WORTH=${FLOW_CLI_WORTH:-/usr/local/lib/flow-cli-worth.js}
# npm 包自带安装脚本，不能用 root 跑，也不用 worker（它的主目录里有账号登录）：专门一个没有主目录、不能登录的账户
INSTALLER=flow-install
MODE=${1:-} # now：有新版就换，不攒；install：没装的也装上，并登记到节点
APP=${FLOW_NODE_APP:-/opt/vps-console}
NODE_DIR=${FLOW_NODE_DIR:-/home/worker/.vpsc-node}
export PATH=$ROOT/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
number() { grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1; }
try() { (cd / && timeout 60 runuser -u worker -- env -i HOME=/tmp PATH="$PATH" DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 "$1" --version 2>/dev/null) | number; }
update() { # 包名 命令名
  local pkg=$1 bin=$2 link=$ROOT/bin/$2 want=$ROOT/cli/.$2-want cur new dir old d
  # 记下「要装」，登记到节点才算完（enroll）；不是链接的是人自己放的，不碰
  [ "$MODE" != install ] || : > "$want"
  [ -L "$link" ] || { [ -e "$want" ] && [ ! -e "$link" ]; } || return 0
  cur=$(try "$link"); new=$(timeout 60 npm view "$pkg" version 2>/dev/null | tail -n 1)
  [[ $new =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "$bin：查不到最新版本"; return 1; }
  [ "$cur" != "$new" ] || return 0
  # 源上比现在旧就不动；现在这版跑不起来（cur 为空）时照装
  [ "$(printf '%s\n' "$cur" "$new" | sort -V | tail -n 1)" = "$new" ] || return 0
  # 退出码 3 是先攒着；判断脚本自己出错时照旧更新
  if [ "$MODE" != now ] && [ -L "$link" ]; then node "$WORTH" "$bin" "$cur" "$new" "$ROOT/cli/.$bin-wait"; [ $? -ne 3 ] || return 0; fi
  dir=$ROOT/cli/$bin-$new
  id "$INSTALLER" >/dev/null 2>&1 || useradd -r -M -d /nonexistent -s /usr/sbin/nologin "$INSTALLER" || return 1
  rm -rf "$dir" && mkdir -p "$dir/.home" && chown -R "$INSTALLER:" "$dir" || return 1
  # 装完先结束它留下的进程，再把文件收归 root、去掉 setuid，之后谁都改不了
  if ! (cd / && timeout 600 runuser -u "$INSTALLER" -- env -i HOME="$dir/.home" PATH="$PATH" npm install --prefix "$dir" --no-fund --no-audit --no-update-notifier "$pkg@$new") >/dev/null 2>&1 ||
     { pkill -KILL -u "$INSTALLER"; rm -rf "$dir/.home"; ! chown -hR root:root "$dir"; } || ! chmod -R u-s,g-s,go-w "$dir" ||
     [ "$(try "$dir/node_modules/.bin/$bin")" != "$new" ]; then
    pkill -KILL -u "$INSTALLER"; rm -rf "$dir"; echo "$bin：$new 没装好或跑不起来${cur:+，继续用 $cur}"; return 1
  fi
  old=$(readlink -f "$link")
  ln -sfn "$dir/node_modules/.bin/$bin" "$link.new" && mv -Tf "$link.new" "$link" || return 1
  echo "$bin：已换到 $new"
  # 只留这一版和上一版
  for d in "$ROOT/cli/$bin"-[0-9]*; do
    [ -d "$d" ] && [ "$d" != "$dir" ] && [ "${old#"$d"/}" = "$old" ] && rm -rf "$d"
  done
  return 0
}
# 接入时装的：节点设置里还没填程序就填上（人填过的不改），填好才去掉记号
enroll() { # 命令名
  [ -e "$ROOT/cli/.$1-want" ] && [ -e "$ROOT/bin/$1" ] || return 0
  if (cd / && runuser -u worker -- "$ROOT/bin/node" -e 'const [app,dir,id,bin]=process.argv.slice(1);
Promise.resolve(require(app+"/local/node-config.js").update(dir,c=>{const e=(c.executors||{})[id]||{};return {executors:{...c.executors,[id]:{...e,bin:e.bin||bin}}};})).catch(e=>{console.error(e.message);process.exitCode=1})' \
    "$APP" "$NODE_DIR" "$1" "$ROOT/bin/$1"); then rm -f "$ROOT/cli/.$1-want"; else echo "$1：装好了，但没登记到节点"; return 1; fi
}
# 接入时等正在跑的那次更新完；定时器撞上就算了
exec 9>"${FLOW_CLI_LOCK:-/run/flow-cli-update.lock}"
if [ "$MODE" = install ]; then flock -w 900 9 || { echo '另一次更新一直没完'; exit 1; }; else flock -n 9 || exit 0; fi
rc=0
mkdir -p "$ROOT/cli"
update @openai/codex codex || rc=1
enroll codex || rc=1
update @anthropic-ai/claude-code claude || rc=1
enroll claude || rc=1
exit $rc
EOF
chmod 755 /usr/local/sbin/flow-cli-update
cat > /etc/systemd/system/flow-cli-update.service <<'EOF'
[Unit]
Description=更新执行者命令行程序
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/flow-cli-update
Environment=HOME=/root
Nice=10
TimeoutStartSec=30min
EOF
cat > /etc/systemd/system/flow-cli-update.timer <<'EOF'
[Unit]
Description=每 6 小时检查执行者更新
[Timer]
OnBootSec=10min
OnUnitActiveSec=6h
RandomizedDelaySec=10min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --quiet --now flow-cli-update.timer
systemctl is-active --quiet flow-node && systemctl restart flow-node || true
# Install the workspace guard as a root-owned immutable input for both direct
# Claude sessions and bwrap sessions. The policy lives outside worker's home so
# a child process cannot replace it and relaunch with a wider root set.
# 新机器装机时节点程序还没放上来，守卫文件要等程序包到了才有：做成单独的脚本，回环放好程序后调用，没装成就不登记节点。
cat > /usr/local/sbin/flow-guard-install <<'EOF'
#!/bin/bash
# flow 执行节点（install.sh 生成，重跑会覆盖）
set -euo pipefail
WORKER=worker
GUARD_SRC=/opt/vps-console/remote/workspace-sandbox-guard.mjs
GUARD_DIR=/usr/local/lib/claude-defender
GUARD_DST=$GUARD_DIR/workspace-sandbox-guard.mjs
if [ -f "$GUARD_SRC" ]; then
  install -d -m 755 -o root -g root "$GUARD_DIR"
  [ ! -L "$GUARD_DST" ] || { echo 'workspace guard target is a symlink'; exit 1; }
  install -o root -g root -m 0644 "$GUARD_SRC" "$GUARD_DST"
  POLICY=/etc/claude-defender/sandbox-policy.json
  install -d -m 755 -o root -g root "$(dirname "$POLICY")"
  if [ ! -e "$POLICY" ]; then
    printf '%s\n' '{"version":1,"mode":"cwd","allowSkillDirs":true,"extraReadOnlyRoots":[],"trustedMcpTools":[],"slots":{}}' > "$POLICY"
  fi
  [ ! -L "$POLICY" ] || { echo 'workspace guard policy is a symlink'; exit 1; }
  chown root:root "$POLICY"; chmod 0644 "$POLICY"
  runuser -u "$WORKER" -- env HOME="/home/$WORKER" /opt/node22/bin/node "$GUARD_DST" install --apply \
    --home "/home/$WORKER" --policy "$POLICY" --node-bin /opt/node22/bin/node --script-path "$GUARD_DST"
  chown root:root "$GUARD_DST" "$POLICY"; chmod 0644 "$GUARD_DST" "$POLICY"
  echo 'workspace sandbox guard installed'
else
  echo 'workspace guard source missing, refusing to advertise a protected worker'
  exit 1
fi
EOF
chmod 755 /usr/local/sbin/flow-guard-install
if [ -d /opt/vps-console/remote ]; then /usr/local/sbin/flow-guard-install
else echo '节点程序还没放上来，工作区守卫等放好程序后再装'; fi
echo '装机完成。节点登记后 systemctl enable --now flow-node。'
