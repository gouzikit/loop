#!/bin/sh
# 在转发机上只读验收本地转发专用账号。用法为 sh ssh-local-forward.sh 用户名
# 只输出不符合要求的字段名，绝不打印完整 sshd 配置或账号记录。
set -eu
export LC_ALL=C
user=${1-}
case "$user" in ''|-*|*[!a-zA-Z0-9_-]*) exit 2 ;; esac
sshd -t >/dev/null 2>&1 || { echo 'CHECK failed syntax'; exit 1; }
shell=$(getent passwd "$user" | cut -d: -f7)
case "$shell" in */nologin) ;; *) echo 'CHECK failed shell'; exit 1 ;; esac
effective=$(sshd -T -C "user=$user" 2>/dev/null) || { echo 'CHECK failed effective'; exit 1; }
printf '%s\n' "$effective" | awk '
BEGIN {
  expected["allowtcpforwarding"]="local"
  expected["permitlisten"]="none"
  expected["allowagentforwarding"]="no"
  expected["allowstreamlocalforwarding"]="no"
  expected["x11forwarding"]="no"
  expected["disableforwarding"]="no"
  expected["passwordauthentication"]="no"
  expected["pubkeyauthentication"]="yes"
}
$1 in expected {
  count[$1]++
  if (NF != 2 || $2 != expected[$1]) invalid[$1]=1
}
END {
  for (key in expected) {
    if (count[key]!=1 || invalid[key]) { print "CHECK failed " key; failed=1 }
  }
  if (failed) exit 1
  print "CHECK local_forward_only PASS"
}'
