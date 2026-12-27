'use strict';
// 下载用的 fetch：可以经一个代理走（Node 自带的 fetch 不认代理）。只做 GET，返回值长得像 fetch 的 Response，够下载器（voice-packs.js）用。
// 证书校验写死打开：环境变量 NODE_TLS_REJECT_UNAUTHORIZED=0 关不掉它。跳转只跟 https 的。
const https = require('https');
const tls = require('tls');

function proxyFetch(proxy = '', { dial = require('./slot-proxy.js').connectThroughProxy, timeoutMs = 15000, tlsOptions = {} } = {}) {
  async function once(url, { headers = {}, signal }) {
    signal?.throwIfAborted();
    const u = new URL(url), verify = { ...tlsOptions, servername: u.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
    const socket = proxy ? await dial(proxy, u.hostname, Number(u.port) || 443, timeoutMs) : null;
    if (signal?.aborted) { socket?.destroy(); signal.throwIfAborted(); }
    // 有隧道时不能再给 agent（连 false 都不行）：给了 Node 就不理 createConnection，会绕开代理直连
    return new Promise((resolve, reject) => {
      const req = https.get(u, { headers, ...verify, ...(socket ? { createConnection: () => tls.connect({ socket, ...verify }) } : { agent: false }) }, resolve);
      const stop = () => req.destroy(signal.reason instanceof Error ? signal.reason : Error('已停止'));
      signal?.addEventListener('abort', stop, { once: true });
      req.once('close', () => signal?.removeEventListener('abort', stop));
      req.on('error', (e) => { socket?.destroy(); reject(e); });
    });
  }
  return async (url, opts = {}) => {
    for (let hop = 0; hop < 6; hop++) {
      if (new URL(url).protocol !== 'https:') throw Error('下载地址不是 https');
      const res = await once(url, opts);
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.destroy(); url = new URL(res.headers.location, url).href; continue;
      }
      res.cancel = async () => { res.destroy(); };
      return { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers: { get: (k) => res.headers[k.toLowerCase()] ?? null }, body: res };
    }
    throw Error('跳转次数太多');
  };
}

module.exports = { proxyFetch };
