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
if [ "$(/opt/node22/bin/node -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  tmp=$(mktemp -d); file="node-$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSLo "$tmp/$file" "https://nodejs.org/dist/$NODE_VERSION/$file"
  curl -fsSLo "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  rm -rf /opt/node22 && mkdir -p /opt/node22
  tar -xJf "$tmp/$file" -C /opt/node22 --strip-components=1
  rm -rf "$tmp"
fi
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
systemctl daemon-reload
systemctl is-active --quiet flow-node && systemctl restart flow-node || true
echo '装机完成。节点登记后 systemctl enable --now flow-node。'
