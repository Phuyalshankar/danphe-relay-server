/**
 * server.js
 * Danphe WAN Relay & Rendezvous Server
 * Thin HTTP + RFC 6455 WebSocket edge powered entirely by TitanServerBus.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { handleAdminHttp } = require('./admin_ui');
const { handleQrHttp, drainHostEvents, syncQueueState } = require('./qr_token');
const { FcmDoorbell } = require('./fcm_doorbell');
const {
  TitanServerBus,
  WsSlabBuffer,
  REG_BUS_SIG,
  REG_MEDIA_FRAME,
  sendWsBinary
} = require('./titan_server_bus');
const { handleBusUpgrade } = require('./bus_ws');

const PORT = parseInt(process.env.PORT || '9096', 10);
const WAIT_TIMEOUT_MS = 35000;

const serverBus = new TitanServerBus();
serverBus.drainHostEvents = drainHostEvents;
serverBus.syncQrFromPhone = syncQueueState;
const fcmDoorbell = new FcmDoorbell((m) => serverBus.logEvent(m));
serverBus.fcmDoorbell = fcmDoorbell;

setInterval(() => serverBus.prune(), 15000).unref();

const server = http.createServer(async (req, res) => {
  serverBus.prune();
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);

  try {
    const adminRes = await handleAdminHttp(req, res, {
      pathname: u.pathname,
      logEvent: (m) => serverBus.logEvent(m),
      getSnapshot: () => serverBus.getSnapshot(),
      applyAction: (a, id, extra) => serverBus.applyAction(a, id, extra)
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
    peers: serverBus.peers,
    logEvent: (m) => serverBus.logEvent(m),
    onHostEvent: (host, line) => serverBus.pushQrEvent(host, line)
  })) return;

  if (u.pathname === '/' || u.pathname === '/health') {
    const fcmState = fcmDoorbell.isConfigured() ? `ready(${fcmDoorbell.tokens.size})` : 'off';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(
      `OK ${serverBus.peers.size} peers ${serverBus.mediaClients.size} media ${serverBus.waiters.size} wait ${serverBus.busClients.size} bus fcm=${fcmState}\n`
    );
  }

  if (u.pathname === '/fcm' && req.method === 'POST') {
    const id = (u.searchParams.get('id') || '').trim();
    const qTok = (u.searchParams.get('token') || '').trim();
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      const tok = qTok || body.trim();
      const ok = serverBus.registerFcmToken(id, tok);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(ok ? 'OK' : 'IGNORED');
    });
    return;
  }

  if (u.pathname === '/wait') {
    const id = (u.searchParams.get('id') || '').trim();
    if (!id) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('Missing id'); }
    if (serverBus.blockedIds.has(id)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Blocked'); }
    const name = (u.searchParams.get('name') || id).trim();
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const clientIp = (fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    serverBus.upsertPeer(id, { name, pubIp: clientIp, pubPort: 0, lanIp });
    const immediate = serverBus.flushWaiterPayload(id);
    if (immediate.length > 0) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(immediate.join('\n'));
    }
    serverBus.finishWaiter(id, '');
    const timer = setTimeout(() => {
      const cur = serverBus.peers.get(id);
      if (cur) cur.updatedAt = Date.now();
      serverBus.finishWaiter(id, '');
    }, WAIT_TIMEOUT_MS);
    const entry = { res, timer, closed: false };
    serverBus.waiters.set(id, entry);
    const cleanup = () => {
      if (serverBus.waiters.get(id) === entry) {
        entry.closed = true;
        clearTimeout(entry.timer);
        serverBus.waiters.delete(id);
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
    if (serverBus.blockedIds.has(fromId)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Blocked');
    }
    const fromPeer = serverBus.peers.get(fromId);
    const fromIp = fromPeer ? fromPeer.pubIp : (req.socket.remoteAddress || '');
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16384) req.destroy();
    });
    req.on('end', () => {
      const wire = body.trim();
      if (wire && (toId || toIp)) {
        serverBus.txStr(REG_BUS_SIG, fromPeer ? fromPeer.slot : 0, wire, { fromId, fromIp, toId, toIp });
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
    });
    return;
  }

  if (u.pathname === '/reg') {
    const id = (u.searchParams.get('id') || '').trim();
    if (serverBus.blockedIds.has(id)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Blocked');
    }
    const name = (u.searchParams.get('name') || id).trim();
    const pubIp = (u.searchParams.get('pubIp') || '').trim();
    const pubPort = parseInt(u.searchParams.get('pubPort') || '0', 10) || 0;
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    if (id && pubIp && pubPort > 0) {
      serverBus.upsertPeer(id, { name, pubIp, pubPort, lanIp });
    }
    const out = [];
    const peerTxt = serverBus.buildPeerListText(id);
    if (peerTxt) out.push(peerTxt);
    const mail = serverBus.inbox.get(id);
    if (mail && mail.length > 0) {
      while (mail.length > 0) {
        const m = mail.shift();
        out.push(`M|${m.fromIp}|${m.wire}`);
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(out.join('\n'));
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.on('upgrade', (req, socket) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/bus') return handleBusUpgrade(serverBus, req, socket, u);
  if (u.pathname !== '/media') return socket.destroy();

  const id = (u.searchParams.get('id') || '').trim();
  if (serverBus.blockedIds.has(id)) {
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
  socket.setKeepAlive(true, 30000);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const prevMedia = serverBus.mediaClients.get(id);
  if (prevMedia && prevMedia.socket && prevMedia.socket !== socket && !prevMedia.socket.destroyed) {
    prevMedia.socket.destroy();
  }

  const toIp = (u.searchParams.get('toIp') || '').trim();
  const toId = (u.searchParams.get('toId') || '').trim();
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const peerRec = serverBus.peers.get(id);
  const myPubIp = (fwd || (peerRec ? peerRec.pubIp : req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const slot = peerRec ? peerRec.slot : serverBus.allocSlot(id);
  const clientRec = { id, slot, socket, pubIp: myPubIp, toIp, toId, waitKey: false, lastActive: Date.now(), txFrames: 0, txBytes: 0 };
  serverBus.mediaClients.set(id, clientRec);
  serverBus.logEvent(`MEDIA WS ${id} (slot=${slot}) -> ${toId || toIp || 'unknown'}`);

  const slab = new WsSlabBuffer(65536, 2 * 1024 * 1024);
  let fragChunks = [];
  let fragActive = false;
  let fragBytes = 0;

  socket.on('data', chunk => {
    clientRec.lastActive = Date.now();
    if (!slab.push(chunk)) { socket.destroy(); return; }

    while (slab.len >= 2) {
      const b = slab.buf;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0F;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7F;
      let off = 2;
      if (len === 126) {
        if (slab.len < 4) break;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (slab.len < 10) break;
        len = b.readUInt32BE(6); off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (slab.len < need) break;

      const payStart = off + (masked ? 4 : 0);
      if (masked && len > 0) {
        const m0 = b[off], m1 = b[off + 1], m2 = b[off + 2], m3 = b[off + 3];
        for (let i = 0; i < len; i++) {
          const m = (i & 3) === 0 ? m0 : (i & 3) === 1 ? m1 : (i & 3) === 2 ? m2 : m3;
          b[payStart + i] ^= m;
        }
      }
      const pEnd = payStart + len;
      let payload = Buffer.from(b.subarray(payStart, pEnd));
      slab.consume(need);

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
        if (ch === 0) { sendWsBinary(socket, payload); continue; }
        serverBus.forwardMediaDirect(id, ch, payload, toId, toIp);
      }
    }
  });

  const onDrop = () => {
    if (serverBus.mediaClients.get(id)?.socket === socket) serverBus.mediaClients.delete(id);
  };
  socket.on('close', onDrop);
  socket.on('error', onDrop);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 [Danphe TitanBus Relay] Listening on http://0.0.0.0:${PORT}`);
});
