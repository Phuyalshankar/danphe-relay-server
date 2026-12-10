/**
 * server.js
 * Danphe WAN Relay & Rendezvous Server
 * Zero-dependency HTTP Signaling + RFC 6455 WebSocket Binary Media Relay.
 * Compatible with Danphe StunHolePuncher (/reg, /tx) & WanMediaRelay (/media).
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { handleAdminHttp } = require('./admin_ui');
const { handleQrHttp, drainHostEvents, syncQueueState } = require('./qr_token');
const { createBusRouter } = require('./bus_ws');

const PORT = parseInt(process.env.PORT || '9096', 10);
const TTL_MS = 45000;
const WAIT_TIMEOUT_MS = 35000;
const VIDEO_BACKLOG_LIMIT = 65536;
const startedAt = Date.now();
const peers = new Map(); // devId -> { id, name, pubIp, pubPort, lanIp, updatedAt }
const inbox = new Map(); // devId -> Array<{ fromIp, wire, at }>
const waiters = new Map(); // devId -> { res, timer, closed }
const mediaClients = new Map(); // id -> { socket, pubIp, toIp, toId, waitKey, lastActive, txFrames, txBytes }
const blockedIds = new Set();
const recentEvents = [];
const stats = { relayedBytes: 0, relayedFrames: 0 };
const busRouter = createBusRouter({
  peers,
  inbox,
  blockedIds,
  sendWsBinary,
  logEvent,
  syncQrFromPhone: syncQueueState,
  drainHostEvents
});

function logEvent(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  recentEvents.unshift({ ts, msg });
  if (recentEvents.length > 50) recentEvents.length = 50;
}

function getSnapshot() {
  const now = Date.now();
  return {
    stats: {
      uptimeMs: now - startedAt,
      relayedBytes: stats.relayedBytes,
      relayedFrames: stats.relayedFrames
    },
    peers: Array.from(peers.values()).map(p => ({
      id: p.id,
      name: p.name,
      pubIp: p.pubIp,
      pubPort: p.pubPort,
      lanIp: p.lanIp || '',
      ageMs: now - p.updatedAt
    })),
    media: Array.from(mediaClients.entries()).map(([id, c]) => ({
      id,
      pubIp: c.pubIp,
      toId: c.toId || '',
      toIp: c.toIp || '',
      writableLength: c.socket ? c.socket.writableLength : 0,
      waitKey: Boolean(c.waitKey),
      txFrames: c.txFrames || 0,
      txBytes: c.txBytes || 0
    })),
    blocked: Array.from(blockedIds),
    events: recentEvents
  };
}

function flushWaiterPayload(id) {
  const out = [];
  const mail = inbox.get(id);
  if (mail && mail.length > 0) {
    while (mail.length > 0) {
      const m = mail.shift();
      out.push(`M|${m.fromIp}|${m.wire}`);
    }
  }
  const qrEvents = drainHostEvents(id);
  for (const ev of qrEvents) {
    out.push(`Q|${ev}`);
  }
  return out;
}

function finishWaiter(id, body) {
  const w = waiters.get(id);
  if (!w || w.closed) return;
  w.closed = true;
  clearTimeout(w.timer);
  waiters.delete(id);
  if (!w.res.headersSent) {
    w.res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    w.res.end(body || '');
  }
}

function notifyWaiter(id) {
  const w = waiters.get(id);
  if (!w || w.closed) return;
  const lines = flushWaiterPayload(id);
  if (lines.length > 0) finishWaiter(id, lines.join('\n'));
}

function applyAction(action, id) {
  if (action === 'kick' && id) {
    const c = mediaClients.get(id);
    if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
    mediaClients.delete(id);
    logEvent(`KICK media ${id}`);
    return true;
  }
  if (action === 'block' && id) {
    blockedIds.add(id);
    peers.delete(id);
    inbox.delete(id);
    finishWaiter(id, '');
    const c = mediaClients.get(id);
    if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
    mediaClients.delete(id);
    logEvent(`BLOCK device ${id}`);
    return true;
  }
  if (action === 'unblock' && id) {
    blockedIds.delete(id);
    logEvent(`UNBLOCK device ${id}`);
    return true;
  }
  if (action === 'clear_inbox') {
    inbox.clear();
    logEvent('CLEARED inbox queue');
    return true;
  }
  return false;
}

function prune() {
  const now = Date.now();
  for (const [bid, b] of busRouter.busClients.entries()) {
    if (!b || !b.socket || b.socket.destroyed) { busRouter.busClients.delete(bid); continue; }
    const p = peers.get(bid);
    if (p) p.updatedAt = now;
  }
  for (const [k, v] of peers.entries()) {
    if (now - v.updatedAt > TTL_MS) peers.delete(k);
  }
  for (const [k, mail] of inbox.entries()) {
    if (!mail || mail.length === 0) { inbox.delete(k); continue; }
    while (mail.length > 0 && mail[0].at && (now - mail[0].at > TTL_MS)) mail.shift();
    if (mail.length === 0) inbox.delete(k);
  }
  for (const [cid, c] of mediaClients.entries()) {
    if (!c || !c.socket || c.socket.destroyed || (now - (c.lastActive || 0) > 35000)) {
      if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
      mediaClients.delete(cid);
    }
  }
}

setInterval(prune, 15000).unref();

const server = http.createServer(async (req, res) => {
  prune();
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);

  try {
    const adminRes = await handleAdminHttp(req, res, {
      pathname: u.pathname,
      logEvent,
      getSnapshot,
      applyAction
    });
    if (adminRes !== null) return;
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end(err.message || 'Bad Request');
    }
    return;
  }

  if (handleQrHttp(req, res, {
    u,
    peers,
    logEvent,
    onHostEvent: (host, line) => {
      if (busRouter.pushQrToHost(host, line)) drainHostEvents(host);
      else notifyWaiter(host);
    }
  })) return;

  if (u.pathname === '/' || u.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`OK ${peers.size} peers ${mediaClients.size} media ${waiters.size} wait ${busRouter.busClients.size} bus\n`);
  }

  if (u.pathname === '/wait') {
    const id = (u.searchParams.get('id') || '').trim();
    if (!id) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Missing id');
    }
    if (blockedIds.has(id)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Blocked');
    }
    const name = (u.searchParams.get('name') || id).trim();
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const clientIp = (fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const old = peers.get(id);
    peers.set(id, {
      id,
      name,
      pubIp: (old && old.pubIp) || clientIp,
      pubPort: (old && old.pubPort) || 0,
      lanIp: lanIp || (old ? old.lanIp : ''),
      updatedAt: Date.now()
    });
    const immediate = flushWaiterPayload(id);
    if (immediate.length > 0) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(immediate.join('\n'));
    }
    finishWaiter(id, '');
    const timer = setTimeout(() => {
      const cur = peers.get(id);
      if (cur) cur.updatedAt = Date.now();
      finishWaiter(id, '');
    }, WAIT_TIMEOUT_MS);
    const entry = { res, timer, closed: false };
    waiters.set(id, entry);
    const cleanup = () => {
      if (waiters.get(id) === entry) {
        entry.closed = true;
        clearTimeout(entry.timer);
        waiters.delete(id);
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return;
  }

  if (u.pathname === '/tx' && req.method === 'POST') {
    const toIp = (u.searchParams.get('toIp') || '').trim();
    const toId = (u.searchParams.get('toId') || '').trim();
    const fromId = (u.searchParams.get('from') || '').trim();
    if (blockedIds.has(fromId)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Blocked');
    }
    const fromPeer = peers.get(fromId);
    const fromIp = fromPeer ? fromPeer.pubIp : (req.socket.remoteAddress || '');
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16384) req.destroy();
    });
    req.on('end', () => {
      const wire = body.trim();
      if (wire && (toId || toIp)) {
        for (const p of peers.values()) {
          if (p.id === fromId) continue;
          const match = toId ? (p.id === toId) : (p.pubIp === toIp || p.id === toIp);
          if (match) {
            if (!busRouter.pushSigToPeer(p.id, fromIp, wire)) {
              if (!inbox.has(p.id)) inbox.set(p.id, []);
              const q = inbox.get(p.id);
              if (q.length < 50) q.push({ fromIp, wire, at: Date.now() });
              notifyWaiter(p.id);
            }
            console.log(`📨 [WAN RELAY] ${fromId} -> ${p.id} (${toId || toIp}): ${wire.slice(0, 48)}`);
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
    });
    return;
  }

  if (u.pathname === '/reg') {
    const id = (u.searchParams.get('id') || '').trim();
    if (blockedIds.has(id)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Blocked');
    }
    const name = (u.searchParams.get('name') || id).trim();
    const pubIp = (u.searchParams.get('pubIp') || '').trim();
    const pubPort = parseInt(u.searchParams.get('pubPort') || '0', 10) || 0;
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    if (id && pubIp && pubPort > 0) {
      const old = peers.get(id);
      peers.set(id, { id, name, pubIp, pubPort, lanIp: lanIp || (old ? old.lanIp : ''), updatedAt: Date.now() });
      if (!old || old.pubIp !== pubIp || old.pubPort !== pubPort || (lanIp && old.lanIp !== lanIp)) {
        const msg = `WAN REG ${id} (${name}) -> ${pubIp}:${pubPort}${lanIp ? ' lan=' + lanIp : ''}`;
        logEvent(msg);
        console.log(`✅ [${msg}]`);
      }
    }
    const list = [];
    for (const p of peers.values()) {
      if (p.id !== id) {
        list.push(`${p.id}|${p.name}|${p.pubIp}|${p.pubPort}|${p.lanIp || ''}`);
      }
    }
    const mail = inbox.get(id);
    if (mail && mail.length > 0) {
      while (mail.length > 0) {
        const m = mail.shift();
        list.push(`M|${m.fromIp}|${m.wire}`);
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(list.join('\n'));
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

function sendWsBinary(sock, payload) {
  if (!sock || sock.destroyed) return;
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([0x82, len]);
  } else if (len < 65536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.allocUnsafe(10);
    hdr[0] = 0x82; hdr[1] = 127; hdr.writeUInt32BE(0, 2); hdr.writeUInt32BE(len, 6);
  }
  sock.cork();
  sock.write(hdr);
  sock.write(payload);
  sock.uncork();
}

function forwardToClient(c, ch, payload) {
  if (!c || !c.socket || c.socket.destroyed) return;
  if (ch === 2) {
    const vidFlags = payload.length >= 10 ? payload[9] : 0;
    const isConfig = (vidFlags & 2) !== 0;
    const isKey = (vidFlags & 1) !== 0;
    if (c.socket.writableLength > VIDEO_BACKLOG_LIMIT && !isConfig && !isKey) {
      c.waitKey = true;
      return;
    }
    if (c.waitKey) {
      if (isKey) c.waitKey = false;
      else if (!isConfig) return;
    }
  }
  c.txFrames = (c.txFrames || 0) + 1;
  c.txBytes = (c.txBytes || 0) + payload.length;
  stats.relayedFrames++;
  stats.relayedBytes += payload.length;
  sendWsBinary(c.socket, payload);
}

server.on('upgrade', (req, socket) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/bus') return busRouter.handleUpgrade(req, socket, u);
  if (u.pathname !== '/media') return socket.destroy();
  const id = (u.searchParams.get('id') || '').trim();
  if (blockedIds.has(id)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.setNoDelay(true);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const toIp = (u.searchParams.get('toIp') || '').trim();
  const toId = (u.searchParams.get('toId') || '').trim();
  const peerRec = peers.get(id);
  const myPubIp = peerRec ? peerRec.pubIp : (req.socket.remoteAddress || '');
  const clientRec = { socket, pubIp: myPubIp, toIp, toId, waitKey: false, lastActive: Date.now(), txFrames: 0, txBytes: 0 };
  mediaClients.set(id, clientRec);
  logEvent(`MEDIA WS ${id} (${myPubIp}) -> ${toId || toIp || 'unknown'}`);
  console.log(`🎙️ [WAN MEDIA WS] ${id} (${myPubIp}) -> target=${toId || toIp}`);

  let buf = Buffer.alloc(0);
  let fragChunks = [];
  let fragActive = false;
  let fragBytes = 0;
  socket.on('data', chunk => {
    clientRec.lastActive = Date.now();
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 2 * 1024 * 1024) {
      socket.destroy();
      return;
    }
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0F;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7F;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = buf.readUInt32BE(6); off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) break;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked && len > 0) {
        const mask = buf.subarray(off, off + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      buf = buf.subarray(need);
      if (opcode === 0x8) { socket.destroy(); break; }
      if (opcode === 0x9) { socket.write(Buffer.from([0x8A, 0])); continue; }
      if (opcode === 0x2 && !fin) {
        fragChunks = [payload];
        fragBytes = payload.length;
        fragActive = true;
        continue;
      }
      if (opcode === 0x0 && fragActive) {
        if (fragBytes + payload.length <= 262144) {
          fragChunks.push(payload);
          fragBytes += payload.length;
        }
        if (!fin) continue;
        payload = Buffer.concat(fragChunks);
        fragChunks = [];
        fragBytes = 0;
        fragActive = false;
      } else if (opcode !== 0x2) {
        continue;
      }
      if (payload.length > 1) {
        const ch = payload[0];
        if (ch === 0) {
          sendWsBinary(socket, payload);
          continue;
        }
        if (toId) {
          const direct = mediaClients.get(toId);
          if (direct && toId !== id) forwardToClient(direct, ch, payload);
        } else {
          for (const [cid, c] of mediaClients.entries()) {
            if (cid === id) continue;
            if (c.pubIp === toIp || cid === toIp) forwardToClient(c, ch, payload);
          }
        }
      }
    }
  });
  socket.on('close', () => { if (mediaClients.get(id)?.socket === socket) mediaClients.delete(id); });
  socket.on('error', () => { if (mediaClients.get(id)?.socket === socket) mediaClients.delete(id); });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 [Danphe WAN Relay] Listening on http://0.0.0.0:${PORT}`);
});
