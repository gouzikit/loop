'use strict';
// SSH 专线的 ProxyCommand（docs/ssh-lane.md）：ssh 的网络流量都从这个小进程过。两个用处：
// - 决定怎么连服务器：direct 是从本机用 IPv4 直连；写端口就是经那个 AI 专用前置。日常端口（7890–7904、17904）一律拒绝。
//   两条路互不替补：前置不通就退出，ssh 跟着失败，不会改成直连。
// - 生命线：一直连着回环进程的管道。回环退出或被强行结束，管道一断这里就退，ssh 也跟着退，不会留在后台开着本机端口。
const net = require('net');
const front = require('./proxy-front.js');

function direct(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, family: 4 });
    const fail = (e) => { clearTimeout(timer); s.destroy(); reject(Error(/ENOTFOUND|EAI_/.test(e?.code) ? '找不到这台服务器：域名解析不到 IPv4 地址' : '从这台电脑直连不上服务器的 SSH。请核对地址和端口；在国内直连海外常被拦，可以改成经 AI 专用前置连')); };
    const timer = setTimeout(fail, timeoutMs);
    s.once('error', fail);
    s.once('connect', () => { clearTimeout(timer); s.off('error', fail); resolve(s); });
  });
}
async function relay([how, host, hostPort], { input = process.stdin, output = process.stdout, connect = front.connectFront, dial = direct, lifeline = process.env.VPSC_LIFELINE } = {}) {
  const p = Number(how), hp = Number(hostPort);
  if ((how !== 'direct' && !front.canFront(p)) || !host || !Number.isInteger(hp) || hp < 1 || hp > 65535 || !lifeline) throw Error('中转参数无效');
  let sock = null, lost = false;
  const life = net.connect(lifeline), gone = new Promise((resolve) => { life.on('error', () => {}); life.once('close', () => { lost = true; sock?.destroy(); resolve(); }); });
  try {
    sock = await Promise.race([how === 'direct' ? dial(host, hp, 15000) : connect(p, host, hp, 15000), gone.then(() => { throw Error('回环已经退出'); })]);
    if (lost) return sock.destroy();
    await new Promise((resolve) => {
      sock.on('error', resolve); sock.on('close', resolve);
      output.on('error', () => sock.destroy());
      input.on('error', () => sock.destroy());
      input.pipe(sock); sock.pipe(output, { end: false });
    });
  } finally { life.destroy(); }
}
module.exports = { relay };
if (require.main === module) {
  relay(process.argv.slice(2)).then(() => process.exit(0), (e) => { process.stderr.write('VPSC_FRONT ' + e.message + '\n'); process.exit(1); });
}
