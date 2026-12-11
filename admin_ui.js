/**
 * admin_ui.js
 * Zero-dependency Login + Live Admin Dashboard for Danphe WAN Relay.
 */
'use strict';

const crypto = require('crypto');

const ADMIN_USER = (process.env.ADMIN_USER || 'admin').trim();
const ADMIN_PASS = process.env.ADMIN_PASS || 'danphe@2026';
const SESSION_SECRET = process.env.ADMIN_SECRET || crypto
  .createHash('sha256')
  .update(`${ADMIN_USER}:${ADMIN_PASS}:danphe-relay-v1`)
  .digest('hex');
const COOKIE_NAME = 'danphe_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const loginFailures = new Map(); // ip -> { count, resetAt }

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function signToken(user) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = `${user}|${exp}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const b64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let payload = '';
  try {
    payload = Buffer.from(b64, 'base64url').toString('utf8');
  } catch (_) {
    return null;
  }
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  if (!safeEqual(sig, expected)) return null;
  const bar = payload.lastIndexOf('|');
  if (bar <= 0) return null;
  const user = payload.slice(0, bar);
  const exp = parseInt(payload.slice(bar + 1), 10) || 0;
  if (Date.now() > exp || !safeEqual(user, ADMIN_USER)) return null;
  return user;
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      out[k] = v;
    }
  }
  return out;
}

function getAuthedAdmin(req) {
  const cookies = parseCookies(req);
  return verifyToken(cookies[COOKIE_NAME]);
}

function isHttpsReq(req) {
  const xf = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return xf.includes('https') || Boolean(req.socket && req.socket.encrypted);
}

function makeSessionCookie(req, token, clear = false) {
  const parts = [
    `${COOKIE_NAME}=${clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isHttpsReq(req)) parts.push('Secure');
  return parts.join('; ');
}

function readRequestBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function parseBody(req, raw) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json')) {
    try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
  }
  const params = new URLSearchParams(raw || '');
  const obj = {};
  for (const [k, v] of params.entries()) obj[k] = v;
  return obj;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderLoginHtml(errMsg = '') {
  const errBanner = errMsg
    ? `<div class="err">${escapeHtml(errMsg)}</div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Danphe Relay · Admin Login</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #020617; color: #e2e8f0; padding: 16px; }
  .card { width: 100%; max-width: 390px; background: #0f172a; border: 1px solid #1e293b; border-radius: 18px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,.55); }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
  .dot { width: 11px; height: 11px; border-radius: 99px; background: #22d3ee; box-shadow: 0 0 12px #22d3ee; }
  h1 { margin: 0; font-size: 20px; font-weight: 700; color: #f8fafc; }
  p.sub { margin: 0 0 20px; font-size: 13px; color: #94a3b8; }
  label { display: block; font-size: 12px; font-weight: 600; color: #94a3b8; margin-bottom: 6px; }
  input { width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #334155; background: #020617; color: #f8fafc; font-size: 14px; margin-bottom: 14px; outline: none; }
  input:focus { border-color: #22d3ee; }
  button { width: 100%; padding: 12px; border: 0; border-radius: 11px; background: linear-gradient(135deg, #06b6d4, #2563eb); color: #fff; font-weight: 700; font-size: 14px; cursor: pointer; }
  button:hover { filter: brightness(1.08); }
  .err { background: rgba(244,63,94,.14); border: 1px solid rgba(244,63,94,.45); color: #fda4af; padding: 10px 12px; border-radius: 10px; font-size: 13px; margin-bottom: 14px; }
  .foot { margin-top: 16px; font-size: 11px; color: #64748b; text-align: center; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/login">
    <div class="brand"><div class="dot"></div><h1>Danphe WAN Relay</h1></div>
    <p class="sub">Sign in to manage phones, calls &amp; relay traffic</p>
    ${errBanner}
    <label for="u">Username</label>
    <input id="u" name="username" autocomplete="username" placeholder="admin" required />
    <label for="p">Password</label>
    <input id="p" name="password" type="password" autocomplete="current-password" placeholder="••••••••" required />
    <button type="submit">Sign In to Dashboard</button>
    <div class="foot">Protected by HMAC session · Render Cloud Relay</div>
  </form>
</body>
</html>`;
}

function renderAdminHtml(adminUser) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Danphe Relay · Admin Dashboard</title>
<style>
  * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  body { margin: 0; background: #020617; color: #e2e8f0; padding: 16px; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .top { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin-bottom: 18px; padding: 14px 18px; background: #0f172a; border: 1px solid #1e293b; border-radius: 16px; }
  .title { display: flex; align-items: center; gap: 10px; }
  .pulse { width: 10px; height: 10px; border-radius: 99px; background: #10b981; box-shadow: 0 0 12px #10b981; }
  .title h1 { margin: 0; font-size: 18px; }
  .badge { font-size: 11px; padding: 3px 9px; border-radius: 99px; background: #1e293b; color: #38bdf8; font-weight: 700; }
  .actions { display: flex; align-items: center; gap: 8px; }
  .btn { padding: 7px 12px; border-radius: 9px; border: 1px solid #334155; background: #1e293b; color: #e2e8f0; font-size: 12px; font-weight: 600; cursor: pointer; text-decoration: none; }
  .btn:hover { background: #334155; }
  .btn.red { background: rgba(225,29,72,.2); border-color: rgba(244,63,94,.45); color: #fda4af; }
  .btn.green { background: rgba(16,185,129,.2); border-color: rgba(16,185,129,.45); color: #6ee7b7; }
  .btn.amber { background: rgba(245,158,11,.2); border-color: rgba(245,158,11,.45); color: #fcd34d; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .stat { background: #0f172a; border: 1px solid #1e293b; border-radius: 14px; padding: 14px 16px; }
  .stat .k { font-size: 11px; color: #94a3b8; text-transform: uppercase; letter-spacing: .04em; }
  .stat .v { font-size: 24px; font-weight: 800; margin-top: 4px; color: #f8fafc; }
  .panel { background: #0f172a; border: 1px solid #1e293b; border-radius: 16px; padding: 16px; margin-bottom: 16px; overflow-x: auto; }
  .panel h2 { margin: 0 0 12px; font-size: 14px; color: #38bdf8; display: flex; align-items: center; justify-content: space-between; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #1e293b; white-space: nowrap; }
  th { color: #94a3b8; font-size: 11px; text-transform: uppercase; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .tag-ok { color: #34d399; font-weight: 700; }
  .tag-warn { color: #fbbf24; font-weight: 700; }
  .tag-bad { color: #fb7185; font-weight: 700; }
  .logs { max-height: 240px; overflow-y: auto; background: #020617; border: 1px solid #1e293b; border-radius: 10px; padding: 10px; font-family: ui-monospace, monospace; font-size: 12px; line-height: 1.55; }
  .empty { color: #64748b; font-size: 13px; padding: 8px 0; }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="title">
      <div class="pulse"></div>
      <h1>Danphe WAN Admin Console</h1>
      <span class="badge">${escapeHtml(adminUser)}</span>
    </div>
    <div class="actions">
      <button class="btn" onclick="refreshNow()">Refresh</button>
      <a class="btn red" href="/logout">Logout</a>
    </div>
  </div>

  <div class="grid">
    <div class="stat"><div class="k">Online Phones</div><div class="v" id="sPeers">0</div></div>
    <div class="stat"><div class="k">Active Streams</div><div class="v" id="sMedia">0</div></div>
    <div class="stat"><div class="k">Traffic Relayed</div><div class="v" id="sBytes">0 MB</div></div>
    <div class="stat"><div class="k">Blocked Devices</div><div class="v" id="sBlocked">0</div></div>
    <div class="stat"><div class="k">Uptime</div><div class="v" id="sUp">0s</div></div>
  </div>

  <div class="panel">
    <h2><span>Connected Phones (/reg)</span><span id="lastSync" class="mono" style="color:#64748b;font-weight:400"></span></h2>
    <div id="peersBox"></div>
  </div>

  <div class="panel">
    <h2><span>Group Invite (Proxy as Host TV)</span></h2>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
      <select id="giHost" class="btn"></select>
      <input id="giGroup" class="btn" placeholder="Group name e.g. Ward-1" style="min-width:160px" />
      <select id="giDev" class="btn"><option value="1">Device Group</option><option value="0">User Group</option></select>
    </div>
    <div id="giTargets" style="margin:10px 0;display:flex;flex-wrap:wrap;gap:6px"></div>
    <button class="btn green" onclick="doGroupInvite()">Send Invite via Host</button>
  </div>

  <div class="panel">
    <h2><span>Active Media Streams (/media WebSocket)</span></h2>
    <div id="mediaBox"></div>
  </div>

  <div class="panel">
    <h2><span>Blocked Devices</span></h2>
    <div id="blockedBox"></div>
  </div>

  <div class="panel">
    <h2><span>Recent Relay Activity</span><button class="btn amber" onclick="doAction('clear_inbox','')">Clear Inbox</button></h2>
    <div class="logs" id="logsBox"></div>
  </div>
</div>

<script>
function fmtAge(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}
function fmtMb(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(2) + ' MB';
}
function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
async function doAction(action, id) {
  await fetch('/admin/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, id })
  });
  refreshNow();
}
async function doGroupInvite() {
  const host = document.getElementById('giHost').value;
  const group = document.getElementById('giGroup').value.trim();
  const dev = document.getElementById('giDev').value;
  const targets = Array.from(document.querySelectorAll('#giTargets input:checked')).map(i => i.value).filter(id => id && id !== host);
  if (!host || !group || targets.length === 0) { alert('Host, group name ra kamtimaa 1 target chhannuhos'); return; }
  const r = await fetch('/admin/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'group_invite', id: '', host, group, dev, targets })
  });
  const j = await r.json().catch(() => ({}));
  alert(j.ok ? 'Invite pathaiyo: ' + targets.join(', ') : 'Invite pathauna sakiena (host online chha?)');
  refreshNow();
}
async function refreshNow() {
  try {
    const r = await fetch('/admin/api/state');
    if (r.status === 401) { location.href = '/login'; return; }
    const d = await r.json();
    document.getElementById('sPeers').textContent = d.peers.length;
    document.getElementById('sMedia').textContent = d.media.length;
    document.getElementById('sBytes').textContent = fmtMb(d.stats.relayedBytes);
    document.getElementById('sBlocked').textContent = d.blocked.length;
    document.getElementById('sUp').textContent = fmtAge(d.stats.uptimeMs);
    document.getElementById('lastSync').textContent = new Date().toLocaleTimeString();

    document.getElementById('peersBox').innerHTML = d.peers.length === 0
      ? '<div class="empty">No phones registered right now.</div>'
      : '<table><thead><tr><th>Device ID</th><th>Name</th><th>Public IP:Port</th><th>LAN IP</th><th>Seen</th><th>Control</th></tr></thead><tbody>' +
        d.peers.map(p => '<tr><td class="mono tag-ok">' + esc(p.id) + '</td><td>' + esc(p.name) + '</td><td class="mono">' + esc(p.pubIp) + ':' + p.pubPort + '</td><td class="mono">' + esc(p.lanIp || '-') + '</td><td>' + fmtAge(p.ageMs) + ' ago</td><td><button class="btn red" onclick="doAction(\\'block\\',\\'' + esc(p.id) + '\\')">Block</button></td></tr>').join('') +
        '</tbody></table>';

    const hostSel = document.getElementById('giHost');
    const tgtBox = document.getElementById('giTargets');
    if (hostSel && tgtBox && hostSel.options.length !== d.peers.length) {
      const prevHost = hostSel.value;
      const checked = new Set(Array.from(tgtBox.querySelectorAll('input:checked')).map(i => i.value));
      hostSel.innerHTML = d.peers.map(p => '<option value="' + esc(p.id) + '">' + esc(p.id) + ' (' + esc(p.name || '') + ')</option>').join('');
      if (prevHost) hostSel.value = prevHost;
      tgtBox.innerHTML = d.peers.map(p => '<label class="badge mono" style="cursor:pointer"><input type="checkbox" value="' + esc(p.id) + '"' + (checked.has(p.id) ? ' checked' : '') + '> ' + esc(p.id) + '</label>').join('') || '<div class="empty">No phones online.</div>';
    }

    document.getElementById('mediaBox').innerHTML = d.media.length === 0
      ? '<div class="empty">No active WAN media calls.</div>'
      : '<table><thead><tr><th>Client ID</th><th>Public IP</th><th>Target</th><th>Queue</th><th>Relayed</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
        d.media.map(m => '<tr><td class="mono">' + esc(m.id) + '</td><td class="mono">' + esc(m.pubIp) + '</td><td class="mono">' + esc(m.toId || m.toIp || '-') + '</td><td class="mono">' + fmtMb(m.writableLength) + '</td><td class="mono">' + m.txFrames + ' frm / ' + fmtMb(m.txBytes) + '</td><td>' + (m.waitKey ? '<span class="tag-warn">CONGESTED</span>' : '<span class="tag-ok">LIVE</span>') + '</td><td><button class="btn amber" onclick="doAction(\\'kick\\',\\'' + esc(m.id) + '\\')">Kick</button></td></tr>').join('') +
        '</tbody></table>';

    document.getElementById('blockedBox').innerHTML = d.blocked.length === 0
      ? '<div class="empty">No blocked devices.</div>'
      : d.blocked.map(id => '<span class="badge mono" style="margin-right:8px">' + esc(id) + ' <button class="btn green" style="padding:2px 8px;margin-left:6px" onclick="doAction(\\'unblock\\',\\'' + esc(id) + '\\')">Unblock</button></span>').join('');

    document.getElementById('logsBox').innerHTML = d.events.length === 0
      ? '<div class="empty">No events yet.</div>'
      : d.events.map(e => '<div>[' + esc(e.ts) + '] ' + esc(e.msg) + '</div>').join('');
  } catch (_) {}
}
refreshNow();
setInterval(refreshNow, 2000);
</script>
</body>
</html>`;
}

async function handleAdminHttp(req, res, ctx) {
  const pathname = ctx.pathname;
  const ip = req.socket.remoteAddress || '';

  if (pathname === '/login' && req.method === 'GET') {
    if (getAuthedAdmin(req)) {
      res.writeHead(302, { Location: '/admin' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderLoginHtml());
  }

  if (pathname === '/login' && req.method === 'POST') {
    const now = Date.now();
    const fail = loginFailures.get(ip);
    if (fail && now < fail.resetAt && fail.count >= 8) {
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderLoginHtml('Too many failed attempts. Wait 60 seconds.'));
    }
    const raw = await readRequestBody(req);
    const body = parseBody(req, raw);
    const u = String(body.username || '').trim();
    const p = String(body.password || '');
    if (safeEqual(u, ADMIN_USER) && safeEqual(p, ADMIN_PASS)) {
      loginFailures.delete(ip);
      ctx.logEvent(`ADMIN LOGIN OK (${u}) from ${ip}`);
      res.writeHead(302, {
        Location: '/admin',
        'Set-Cookie': makeSessionCookie(req, signToken(ADMIN_USER), false)
      });
      return res.end();
    }
    const nextFail = (!fail || now >= fail.resetAt)
      ? { count: 1, resetAt: now + 60000 }
      : { count: fail.count + 1, resetAt: fail.resetAt };
    loginFailures.set(ip, nextFail);
    ctx.logEvent(`ADMIN LOGIN FAILED (${u}) from ${ip}`);
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderLoginHtml('Invalid username or password.'));
  }

  if (pathname === '/logout') {
    res.writeHead(302, {
      Location: '/login',
      'Set-Cookie': makeSessionCookie(req, '', true)
    });
    return res.end();
  }

  if (pathname === '/admin' && req.method === 'GET') {
    const user = getAuthedAdmin(req);
    if (!user) {
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(renderAdminHtml(user));
  }

  if (pathname === '/admin/api/state' && req.method === 'GET') {
    if (!getAuthedAdmin(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"error":"unauthorized"}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(ctx.getSnapshot()));
  }

  if (pathname === '/admin/api/action' && req.method === 'POST') {
    if (!getAuthedAdmin(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"error":"unauthorized"}');
    }
    const raw = await readRequestBody(req);
    const body = parseBody(req, raw);
    const ok = ctx.applyAction(String(body.action || ''), String(body.id || '').trim(), body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok }));
  }

  return null;
}

module.exports = { handleAdminHttp };
