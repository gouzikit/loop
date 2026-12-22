'use strict';
// 回环「执行机（VPS）」（W1-4，docs/executor-migration-plan.md）：设置页列表（在线、开关、账号出口、重试 / 移除），
// 「添加 VPS」登录框（填 IP / 端口 / 用户名 / 密码或私钥 → 核对主机指纹 → 进度），「账号出口」弹窗（Clash 导入 → 在执行机上测 → 存）。
// 全走本机 /api/vps-hosts。密码只在登录框的输入框里，发出去就清空，不进状态、不进草稿（弹窗带 data-nodraft）；
// 代理账密不经这里：从 Clash 导入时页面只拿到 协议://主机:端口。
(() => {
  const V = { list: null, err: '', busy: '', timer: 0, seq: 0 };
  const A = { open: false, step: 'form', form: {}, fp: null, job: '', st: null, err: '', busy: false, timer: 0, seq: 0 };
  const X = { open: false, name: '', cur: null, pool: null, rows: [], test: null, testedKey: '', err: '', note: '', busy: false, direct: false };
  const EX_IDS = ['claude', 'codex', 'agy', 'opencode'];
  const EX_NAME = { claude: 'Claude', codex: 'Codex', agy: '反重力', opencode: 'OpenCode' };
  const DIRECT_ACK = '我知道这样会用机房 IP 登录账号';
  const TZ = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London'];
  const call = (body) => api('/api/vps-hosts', body ? { method: 'POST', body } : {});
  const errText = (e) => (typeof friendlyErr === 'function' ? friendlyErr(e) : String(e?.message || e));
  const setHtml = (el, html) => { if (el && el.lpH !== html) { el.lpH = html; el.innerHTML = html; } }; // guard:ok 内容没变不写
  function available() {
    if (window.LoopPhone || window.lpPhone?.inPhone?.()) return false; // 手机页不接执行机：要输服务器密码、要本机 ssh（lpPhone 电脑页也有，只看 inPhone）
    return typeof S === 'object' && S.features?.vpsHosts === true;
  }

  // =================================================================== 设置页列表
  const panel = document.createElement('div');
  panel.className = 'lps-panel lp-vps';
  panel.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-vps]');
    if (b && !b.disabled) rowAct(b.dataset.vps, b.dataset.name).catch((x) => { V.busy = ''; toast(errText(x), 'err'); paint(); });
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset?.vpsToggle) rowAct(t.checked ? 'on' : 'off', t.dataset.vpsToggle).catch((x) => { V.busy = ''; toast(errText(x), 'err'); paint(); });
  });
  function state(h) {
    if (h.pending) return ['warn', '没装完'];
    if (!h.enabled) return ['', '已关'];
    if (h.online) return ['pos', '在线'];
    if (h.tunnel?.state === 'up') return ['warn', '等节点上线'];
    return ['warn', h.tunnel?.err ? '连不上' : '连接中'];
  }
  function rowHtml(h) {
    const [pill, word] = state(h), busy = V.busy === h.name;
    const lines = [];
    if (h.pending && h.error) lines.push(`<span class="bad">${esc(h.error)}</span>`);
    else if (h.enabled && !h.online && h.tunnel?.err) lines.push(`<span class="bad">${esc(h.tunnel.err)}</span>`);
    if (h.updating) lines.push('正在更新执行机上的程序…');
    else if (h.updateError) lines.push(`<span class="bad">自动更新没成功：${esc(h.updateError)}</span>`);
    else if (h.codeMismatch && h.online) lines.push('程序版本和回环不一致，空闲时会自动更新');
    const acts = h.pending
      ? `<button type="button" class="btn sm" data-vps="retry" data-name="${esc(h.name)}"${busy ? ' disabled' : ''}>继续接入</button>`
      : `<button type="button" class="btn sm" data-vps="exits" data-name="${esc(h.name)}">账号出口</button>`;
    return `<div class="lps-li lp-vps-li"><span class="lp-pill ${pill}">${word}</span><span class="lps-pn">${esc(h.name)}</span>
      <span class="mono muted">${esc(h.host)}${h.port !== 22 ? ':' + esc(h.port) : ''}</span>
      <span class="lps-acts lps-row">${acts}<button type="button" class="btn sm ghost" data-vps="remove" data-name="${esc(h.name)}"${busy ? ' disabled' : ''} aria-label="移除 ${esc(h.name)}">移除</button>
      ${h.pending ? '' : `<label class="sw" title="${h.enabled ? '关掉：断开隧道，不再往这台派单' : '打开：接上隧道，可以派单'}"><input type="checkbox" data-vps-toggle="${esc(h.name)}"${h.enabled ? ' checked' : ''}${busy ? ' disabled' : ''} aria-label="${esc(h.name)} 开关"><i></i></label>`}</span>
      ${lines.length ? `<p class="lps-hooks lpa-note">${lines.join(' · ')}</p>` : ''}</div>`;
  }
  function paint() {
    if (!available()) return setHtml(panel, '');
    const L = V.list;
    const body = V.err && !L ? `<p class="lpa-note bad">读取失败：${esc(V.err)}</p><button type="button" class="btn sm" data-vps="reload">重新读取</button>`
      : !L ? '<p class="lpa-note">读取中…</p>'
      : `<div class="lps-list">${L.length ? L.map(rowHtml).join('') : '<div class="lps-li muted">还没有执行机。买一台 Ubuntu 服务器，填 IP 和密码就能接上；电脑关机时单子也能在上面接着跑。</div>'}</div>`;
    setHtml(panel, `<div class="lps-field">${body}</div><div class="lps-field lps-row"><button type="button" class="btn sm" data-vps="add">添加 VPS</button></div>`);
  }
  async function load() {
    clearTimeout(V.timer); V.timer = 0;
    if (!available()) return paint();
    const seq = ++V.seq;
    V.loading = true;
    try { const r = await call(); if (seq === V.seq) { V.list = r.list || []; V.err = ''; } }
    catch (e) { if (seq === V.seq) V.err = errText(e); }
    V.loading = false;
    paint();
    schedule();
  }
  // 设置页开着时 5 秒刷一次（在线、隧道、更新状态）；离开设置页就停，回来由 kick 接上
  function schedule() {
    clearTimeout(V.timer); V.timer = 0;
    if (typeof S === 'object' && S.page === 'settings' && panel.isConnected) V.timer = setTimeout(load, 5000);
  }
  // 设置页每次重画都会调：已经在刷就不重复
  function kick() { if (!V.timer && !V.loading) load(); else paint(); }
  async function rowAct(k, name) {
    if (k === 'reload') return load();
    if (k === 'add') return add();
    if (k === 'exits') return exits(name);
    if (k === 'retry') return add({ resume: name });
    if (k === 'on' || k === 'off') {
      V.busy = name; paint();
      const r = await call({ action: 'toggle', name, on: k === 'on' });
      V.busy = ''; V.list = r.list || V.list; paint();
      return toast(k === 'on' ? `已打开 ${name}，正在接隧道` : `已关掉 ${name}，不再往这台派单`, 'ok');
    }
    if (k === 'remove') {
      const v = await ask(`移除执行机 ${name}？`, {
        text: '回环会撤掉这台的登记，在上面停掉节点、撤掉隧道授权和回环的管理钥匙，再删掉本机存的钥匙。服务器上没有你自己的 SSH 钥匙时，会把装机时关掉的密码登录恢复，免得你登不上去；两样都没有就不移除。',
        fields: [{ name: 'wipe', type: 'checkbox', label: '同时删掉执行机上的账号登录数据（Claude / Codex 等）', value: false }],
        ok: '移除',
      });
      if (!v) return;
      V.busy = name; paint();
      const r = await call({ action: 'remove', name, wipe: v.wipe === true });
      V.busy = '';
      const more = r.warning || r.note;
      toast(more ? `已移除 ${name}；${more}` : `已移除 ${name}`, r.warning ? 'warn' : 'ok');
      return load();
    }
  }

  // =================================================================== 添加 VPS 登录框
  // 两个弹窗共用：st 是各自的状态（A / X），repaint 是各自的画法；点按钮出错写进 st.err
  function dialog(id, onClick, st, repaint, onClose) {
    let d = document.getElementById(id);
    if (d) return d;
    d = document.createElement('dialog'); d.id = id; d.className = 'lp-bug lp-vps-d';
    d.setAttribute('aria-labelledby', id + '-h'); d.dataset.nodraft = '1';
    d.addEventListener('click', (e) => { const b = e.target.closest?.('[data-va]'); if (b && !b.disabled) onClick(b.dataset.va, b).catch((x) => { st.err = errText(x); st.busy = false; repaint(); }); });
    d.addEventListener('close', onClose);
    document.body.append(d);
    return d;
  }
  const field = (lab, inner, note = '') => `<label class="field">${lab}${inner}${note ? `<small class="muted">${note}</small>` : ''}</label>`;
  function formView() {
    const f = A.form, key = f.mode === 'key';
    const tz = f.timezone || 'America/New_York';
    return `<p class="lp-bug-p">在服务商后台建一台 <b>Ubuntu 22.04 / 24.04</b>，把它给你的 IP 和 root 密码填进来。回环会给它装好沙箱、防火墙和节点程序，换成只认钥匙登录；密码只用这一次，不保存。</p>
      <div class="lp-vps-f">
        ${field('服务器 IP 或域名', `<input id="lp-va-host" value="${esc(f.host || '')}" placeholder="例如 203.0.113.10" autocomplete="off" spellcheck="false">`)}
        ${field('SSH 端口', `<input id="lp-va-port" type="number" min="1" max="65535" value="${esc(f.port || 22)}">`)}
        ${field('用户名', `<input id="lp-va-user" value="${esc(f.user || 'root')}" autocomplete="off" spellcheck="false">`, '不是 root 也行，要能用 sudo')}
        ${field('名字', `<input id="lp-va-name" value="${esc(f.name || '')}" placeholder="例如 exec-la" autocomplete="off" spellcheck="false">`, '英文、数字、- 和 _')}
      </div>
      <fieldset class="field ask-radios"><legend>登录方式</legend>
        <label class="ask-radio"><input type="radio" name="lp-va-mode" value="pw"${key ? '' : ' checked'}><span class="ask-radio-b"><b>密码</b></span></label>
        <label class="ask-radio"><input type="radio" name="lp-va-mode" value="key"${key ? ' checked' : ''}><span class="ask-radio-b"><b>已有私钥</b><small>已经能用钥匙登录这台服务器时选</small></span></label></fieldset>
      ${key ? field('私钥文件的完整路径', `<input id="lp-va-identity" value="${esc(f.identity || '')}" placeholder="例如 C:\\Users\\你\\.ssh\\id_ed25519" autocomplete="off" spellcheck="false">`, '用户名不是 root 时还要填下面的 sudo 密码')
        + field('sudo 密码（可不填）', '<input id="lp-va-pw" type="password" autocomplete="new-password">')
        : field('密码', '<input id="lp-va-pw" type="password" autocomplete="new-password">')}
      ${field('时区', `<select id="lp-va-tz">${TZ.map((z) => `<option value="${z}"${z === tz ? ' selected' : ''}>${z}</option>`).join('')}</select>`, '跟账号出口（住宅 IP）所在地一致')}
      <label class="field check"><input id="lp-va-keep" type="checkbox"${f.keepPassword ? ' checked' : ''}>装好后保留密码登录（不建议）</label>`;
  }
  function readForm() {
    const d = document.getElementById('lp-vps'), g = (id) => d.querySelector('#' + id);
    const f = { host: g('lp-va-host').value.trim(), port: Number(g('lp-va-port').value) || 22, user: g('lp-va-user').value.trim() || 'root',
      name: g('lp-va-name').value.trim(), mode: d.querySelector('[name="lp-va-mode"]:checked')?.value || 'pw',
      identity: g('lp-va-identity')?.value.trim() || '', timezone: g('lp-va-tz').value, keepPassword: g('lp-va-keep').checked };
    if (!f.name && f.host) f.name = ('vps-' + f.host.replace(/[^a-zA-Z0-9]+/g, '-')).slice(0, 40).replace(/-+$/, '');
    return f;
  }
  function aPaint() {
    const d = document.getElementById('lp-vps');
    if (!d) return;
    let body;
    if (A.step === 'form') {
      body = formView() + `<div class="lp-bug-a"><button type="button" class="btn primary sm" data-va="probe"${A.busy ? ' disabled' : ''}>${A.busy ? '正在连接…' : '下一步：核对服务器'}</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-va="close">取消</button></div>`;
    } else if (A.step === 'confirm') {
      body = `<p class="lp-bug-p">第一次连到 <b>${esc(A.form.host)}</b>。这台服务器报的指纹是：</p>
        <p class="mono lp-vps-fp">${esc(A.fp.fingerprint)}</p>
        <p class="lp-bug-p">服务商后台的网页控制台里运行 <span class="mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</span> 能看到同一串；一致说明没连错、没被人中途冒充。确认后回环会记住它，之后每次都核对。</p>
        <div class="lp-bug-a"><button type="button" class="btn primary sm" data-va="start"${A.busy ? ' disabled' : ''}>指纹对，开始接入</button><button type="button" class="btn sm" data-va="back">返回修改</button><span class="lp-grow"></span><button type="button" class="btn sm ghost" data-va="close">取消</button></div>`;
    } else {
      const st = A.st || { steps: [] };
      const steps = st.steps.map((s) => `<li>${esc(s.s)}</li>`).join('') || '<li>开始…</li>';
      const done = st.done && !st.error, failed = st.done && st.error;
      body = `<p class="lp-bug-p">${done ? `已接上 <b>${esc(st.result?.name || A.form.name)}</b>${st.result?.online ? '，节点在线。' : '，节点还在上线中，稍后在列表里看状态。'}下一步给每个号配账号出口（住宅 IP），配好前这台不会接单。`
          : failed ? '' : '正在接入，大约 5–15 分钟（装系统包最慢）。可以关掉这个框，进度在后台继续。'}</p>
        <ol class="lp-vps-steps" aria-live="polite">${steps}</ol>
        ${failed ? `<p class="lp-bug-p bad" role="alert">${esc(st.error)}</p>` : ''}
        <div class="lp-bug-a">${done ? `<button type="button" class="btn primary sm" data-va="to-exits">配置账号出口</button>` : ''}${failed && A.retryName ? '<button type="button" class="btn primary sm" data-va="retry">重试</button>' : ''}${failed && !A.retryName ? '<button type="button" class="btn sm" data-va="back">返回修改</button>' : ''}<span class="lp-grow"></span><button type="button" class="btn sm ghost" data-va="close">${st.done ? '关闭' : '后台继续'}</button></div>`;
    }
    setHtml(d, `<h2 id="lp-vps-h">添加 VPS</h2>${A.err ? `<p class="lp-bug-p bad" role="alert">${esc(A.err)}</p>` : ''}${body}`);
  }
  async function aAct(k) {
    const d = document.getElementById('lp-vps');
    if (k === 'close') { d.close(); return; }
    if (k === 'back') { A.step = 'form'; A.err = ''; return aPaint(); }
    if (k === 'probe') {
      A.form = readForm(); A.err = '';
      const f = A.form;
      if (!f.host) { A.err = '请填服务器 IP'; return aPaint(); }
      if (f.mode === 'key' && !f.identity) { A.err = '请填私钥文件的完整路径'; return aPaint(); }
      if (f.mode === 'pw' && !d.querySelector('#lp-va-pw').value) { A.err = '请填密码'; return aPaint(); }
      // 密码只在内存：画面切换前读走（输入框随之销毁），核对完指纹随添加请求发出就清掉；关弹窗也清
      A.secret = d.querySelector('#lp-va-pw').value;
      A.busy = true; aPaint();
      try { A.fp = await call({ action: 'probe', host: f.host, port: f.port }); A.step = 'confirm'; }
      catch (e) { A.err = errText(e); A.secret = ''; }
      A.busy = false; return aPaint();
    }
    if (k === 'start') {
      const f = A.form;
      A.busy = true; aPaint();
      const body = { action: 'add', host: f.host, port: f.port, user: f.user, name: f.name, fingerprint: A.fp.fingerprint, timezone: f.timezone, keepPassword: f.keepPassword,
        ...(f.mode === 'key' && { identity: f.identity }), ...(A.secret && { password: A.secret }) };
      A.secret = '';
      try { const r = await call(body); A.job = r.id; A.retryName = ''; A.step = 'progress'; A.st = null; }
      catch (e) { A.err = errText(e); A.step = 'form'; }
      A.busy = false; aPaint();
      return poll();
    }
    if (k === 'retry') return add({ resume: A.retryName });
    if (k === 'to-exits') { const name = A.st?.result?.name || A.form.name; d.close(); return exits(name); }
  }
  async function poll() {
    clearTimeout(A.timer);
    if (!A.job) return;
    const seq = ++A.seq;
    try {
      const st = await call({ action: 'add-status', id: A.job });
      if (seq !== A.seq) return;
      A.st = st;
      if (st.done) {
        A.job = '';
        await load();
        // 管理钥匙已装好、后面失败的会留一条「没装完」：给重试
        A.retryName = st.error && (V.list || []).some((h) => h.name === A.form.name && h.pending) ? A.form.name : '';
      }
    } catch (e) { if (seq === A.seq) A.err = errText(e); }
    aPaint();
    if (A.job) A.timer = setTimeout(poll, 1500);
  }
  // 打开登录框；{ resume: 名字 } 直接从「没装完」那一步接着装
  async function add(opts = {}) {
    if (!available()) { toast('添加 VPS 要在电脑上的回环窗口里做', 'warn'); return; }
    const d = dialog('lp-vps', aAct, A, aPaint, () => { A.open = false; A.secret = ''; clearTimeout(A.timer); });
    // 切登录方式要重画表单（私钥路径 / sudo 密码两栏随之换）；已填的 IP、名字等先读回来（12-21 真窗口验收发现切不过去）
    if (!d.dataset.modeWired) { d.dataset.modeWired = '1'; d.addEventListener('change', (e) => { if (e.target?.name === 'lp-va-mode' && A.step === 'form') { A.form = readForm(); aPaint(); } }); }
    if (opts.resume) {
      Object.assign(A, { open: true, step: 'progress', err: '', st: null, busy: false, form: { ...A.form, name: opts.resume }, retryName: '' });
      if (!d.open) d.showModal();
      aPaint();
      try { A.job = (await call({ action: 'retry', name: opts.resume })).id; } catch (e) { A.err = errText(e); return aPaint(); }
      return poll();
    }
    if (A.job) { A.open = true; if (!d.open) d.showModal(); aPaint(); return poll(); } // 正在接的那台：回到进度
    Object.assign(A, { open: true, step: 'form', err: '', st: null, busy: false, fp: null, form: {}, secret: '' });
    aPaint();
    if (!d.open) d.showModal();
    d.querySelector('#lp-va-host')?.focus();
  }

  // =================================================================== 账号出口
  const rowKey = (r) => r.ex + '/' + r.slot;
  function assignOf() {
    const out = {};
    for (const r of X.rows) {
      if (r.pick === 'keep') continue;
      const v = r.pick === 'drop' ? null : r.pick === 'url' ? (r.url ? { url: r.url } : undefined) : { pool: Number(r.pick) };
      if (v === undefined) continue;
      (out[r.ex] ||= {})[r.slot] = v;
    }
    return out;
  }
  const assignKey = () => JSON.stringify(Object.entries(assignOf()).sort().map(([k, v]) => [k, Object.entries(v).sort()]));
  function rowsFrom(cur, suggest = {}) {
    const rows = [], seen = new Set();
    const push = (ex, slot, pick = 'keep') => { const k = ex + '/' + slot; if (seen.has(k)) return; seen.add(k); rows.push({ ex, slot, pick, url: '' }); };
    for (const ex of EX_IDS) for (const slot of Object.keys(cur?.executors?.[ex] || {})) push(ex, slot);
    for (const [ex, slots] of Object.entries(suggest)) for (const [slot, v] of Object.entries(slots)) {
      const r = rows.find((x) => x.ex === ex && x.slot === slot);
      if (r) r.pick = String(v.pool); else { push(ex, slot, String(v.pool)); }
    }
    return rows;
  }
  function xRow(r, i) {
    const cur = X.cur?.executors?.[r.ex]?.[r.slot] || '';
    const t = X.test?.results?.find((x) => x.key === rowKey(r));
    const opts = [['keep', cur ? '保持不变' : '不配（这个号不能跑）'], ...(X.pool || []).map((p) => [String(p.port), `Clash ${p.port} · ${p.label}${p.name ? ' · ' + p.name : ''}`]), ['url', '手填代理地址…'], ...(cur ? [['drop', '去掉这个号的出口']] : [])];
    const res = !t ? '' : t.ok ? `<span class="lp-pill pos">通</span><span class="muted">${esc(t.ip)}${t.country ? ' · ' + esc(t.country) : ''}${t.city ? ' ' + esc(t.city) : ''}${t.org ? ' · ' + esc(t.org) : ''}</span>`
      : `<span class="lp-pill bad">不通</span><span class="bad">${esc(t.error || '探测失败')}</span>`;
    return `<div class="lps-li lp-vps-xr"><span class="lps-pn">${esc(EX_NAME[r.ex] || r.ex)} · ${esc(r.slot)}</span><span class="mono muted">${cur ? '现在：' + esc(cur) : '现在：没配'}</span>
      <select class="lps-sel" data-vx-pick="${i}" aria-label="${esc(r.ex)} ${esc(r.slot)} 的出口">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === r.pick ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
      ${r.pick === 'url' ? `<input class="lps-in mono" data-vx-url="${i}" value="${esc(r.url)}" placeholder="socks5h://用户名:密码@主机:端口 或 http://…" autocomplete="off" spellcheck="false">` : ''}
      ${res ? `<p class="lps-hooks lps-row">${res}</p>` : ''}</div>`;
  }
  function xPaint() {
    const d = document.getElementById('lp-vps-ex');
    if (!d) return;
    const changed = Object.keys(assignOf()).length > 0;
    const onlyDrops = changed && Object.values(assignOf()).every((s) => Object.values(s).every((v) => v === null));
    const tested = X.test?.passed && X.testedKey === assignKey();
    const lock = X.cur ? (X.cur.requireSlotProxy ? '<span class="lp-pill pos">只认专属出口</span>' : '<span class="lp-pill warn">允许机房直连</span>') : '';
    const body = !X.cur ? (X.err ? '' : '<p class="lp-bug-p" role="status">正在读执行机上的设置…</p>')
      : `<p class="lp-bug-p">每个号固定走一个住宅 IP（一号一 IP），没配的号在这台上不能跑。代理先在执行机上逐条测出口，全部通、互不相同才能保存。${lock}</p>
        <div class="lps-row"><button type="button" class="btn sm" data-va="import"${X.busy ? ' disabled' : ''}>从本机 Clash 导入</button><span class="muted">本机白名单专线（7904 / Claude 槽位 3）不导出</span></div>
        <div class="lps-list lp-vps-xl">${X.rows.length ? X.rows.map(xRow).join('') : '<div class="lps-li muted">还没有号。点「从本机 Clash 导入」，或在下面加一个。</div>'}</div>
        <div class="lps-row lp-vps-add"><select class="lps-sel" id="lp-vx-ex" aria-label="执行者">${EX_IDS.map((x) => `<option value="${x}">${EX_NAME[x]}</option>`).join('')}</select>
          <input class="lps-in" id="lp-vx-slot" placeholder="号的名字，例如 default 或 2" autocomplete="off" spellcheck="false"><button type="button" class="btn sm ghost" data-va="add-row">加一个号</button></div>
        ${X.note ? `<p class="lp-bug-p" role="status">${esc(X.note)}</p>` : ''}
        <label class="field check lp-vps-direct"><input type="checkbox" id="lp-vx-direct"${X.direct ? ' checked' : ''}>允许没配出口的号走机房直连（不建议：机房 IP 登录容易被封号）</label>
        <div class="lp-bug-a"><button type="button" class="btn sm" data-va="test"${X.busy || !changed || onlyDrops ? ' disabled' : ''}>${X.busy === 'test' ? '正在执行机上测…' : '测试出口'}</button>
          <button type="button" class="btn primary sm" data-va="save"${X.busy || !(tested || onlyDrops || (X.direct !== Boolean(X.cur && !X.cur.requireSlotProxy) && !changed)) ? ' disabled' : ''}>${X.busy === 'save' ? '正在保存…' : '保存到执行机'}</button>
          <span class="lp-grow"></span><button type="button" class="btn sm ghost" data-va="close">关闭</button></div>`;
    setHtml(d, `<h2 id="lp-vps-ex-h">账号出口 · ${esc(X.name)}</h2>${X.err ? `<p class="lp-bug-p bad" role="alert">${esc(X.err)}</p>` : ''}${body}`);
  }
  async function xAct(k) {
    const d = document.getElementById('lp-vps-ex');
    if (k === 'close') { d.close(); return; }
    X.err = '';
    if (k === 'import') {
      X.busy = 'import'; xPaint();
      try {
        const r = await call({ action: 'exits-import' });
        X.pool = r.pool || [];
        X.rows = rowsFrom(X.cur, r.suggest || {}).map((row) => X.rows.find((o) => rowKey(o) === rowKey(row) && o.pick !== 'keep') || row);
        X.note = X.pool.length ? `从 Clash 读到 ${X.pool.length} 条上游，按本机的分配先填好了；没对上的号请手动选。` : 'Clash 里没读到可用的上游。';
      } catch (e) { X.err = errText(e); }
      X.busy = false; return xPaint();
    }
    if (k === 'add-row') {
      const ex = d.querySelector('#lp-vx-ex').value, slot = d.querySelector('#lp-vx-slot').value.trim();
      if (!/^[A-Za-z0-9][\w-]{0,31}$/.test(slot)) { X.err = '号的名字只能用英文、数字、- 和 _'; return xPaint(); }
      if (!X.rows.some((r) => r.ex === ex && r.slot === slot)) X.rows.push({ ex, slot, pick: X.pool?.length ? 'keep' : 'url', url: '' });
      return xPaint();
    }
    if (k === 'test') {
      X.busy = 'test'; X.test = null; xPaint();
      const key = assignKey();
      try { X.test = await call({ action: 'exits-test', name: X.name, assign: assignOf() }); X.testedKey = key; X.note = X.test.passed ? '全部测通，可以保存。' : '有出口没通过，改好后再测。'; }
      catch (e) { X.err = errText(e); }
      X.busy = false; return xPaint();
    }
    if (k === 'save') {
      if (X.direct && !await ask('允许机房直连？', { text: '没配专属出口的号会直接用这台服务器的机房 IP 登录和干活。机房 IP 很容易被 AI 服务判成异常、封号，而且几个号会共用一个 IP。\n只建议临时测试用。', ok: DIRECT_ACK })) return;
      X.busy = 'save'; xPaint();
      try {
        X.cur = await call({ action: 'exits-save', name: X.name, assign: assignOf(), allowDirect: X.direct, ...(X.direct && { ack: DIRECT_ACK }) });
        X.rows = rowsFrom(X.cur); X.test = null; X.testedKey = '';
        X.note = '已保存。执行机下一单就按新的出口走。';
        toast(`${X.name} 的账号出口已保存`, 'ok');
      } catch (e) { X.err = errText(e); }
      X.busy = false; return xPaint();
    }
  }
  async function exits(name) {
    if (!available()) return;
    const d = dialog('lp-vps-ex', xAct, X, xPaint, () => { X.open = false; });
    if (!d.lpWired) {
      d.lpWired = true;
      d.addEventListener('change', (e) => {
        const t = e.target;
        if (t.dataset.vxPick != null) { const r = X.rows[Number(t.dataset.vxPick)]; if (r) { r.pick = t.value; xPaint(); } }
        if (t.id === 'lp-vx-direct') { X.direct = t.checked; xPaint(); }
      });
      d.addEventListener('input', (e) => { const t = e.target; if (t.dataset.vxUrl != null) { const r = X.rows[Number(t.dataset.vxUrl)]; if (r) r.url = t.value.trim(); } });
      d.addEventListener('focusout', (e) => { if (e.target.dataset?.vxUrl != null) xPaint(); }); // 手填完再刷按钮状态，不在打字时换掉输入框
    }
    Object.assign(X, { open: true, name, cur: null, pool: null, rows: [], test: null, testedKey: '', err: '', note: '', busy: false, direct: false });
    xPaint();
    if (!d.open) d.showModal();
    try { X.cur = await call({ action: 'exits-get', name }); X.rows = rowsFrom(X.cur); X.direct = !X.cur.requireSlotProxy; }
    catch (e) { X.err = errText(e); }
    xPaint();
  }

  window.lpVps = { panel, available, load, kick, paint, add, exits };
})();
