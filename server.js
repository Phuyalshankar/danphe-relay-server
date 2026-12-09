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

const PORT = parseInt(process.env.PORT || '9096', 10);
const TTL_MS = 45000;
const peers = new Map(); // devId -> { id, name, pubIp, pubPort, updatedAt }
const inbox = new Map(); // devId -> Array<{ fromIp, wire }>
const mediaClients = new Map(); // id -> { socket, pubIp, toIp }

function prune() {
  const now = Date.now();
  for (const [k, v] of peers.entries()) {
    if (now - v.updatedAt > TTL_MS) peers.delete(k);
  }
}

const server = http.createServer((req, res) => {
  prune();
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (u.pathname === '/' || u.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(`OK ${peers.size} peers ${mediaClients.size} media\n`);
  }

  if (u.pathname === '/tx' && req.method === 'POST') {
    const toIp = (u.searchParams.get('toIp') || '').trim();
    const toId = (u.searchParams.get('toId') || '').trim();
    const fromId = (u.searchParams.get('from') || '').trim();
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
            if (!inbox.has(p.id)) inbox.set(p.id, []);
            const q = inbox.get(p.id);
            if (q.length < 50) q.push({ fromIp, wire });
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
    const name = (u.searchParams.get('name') || id).trim();
    const pubIp = (u.searchParams.get('pubIp') || '').trim();
    const pubPort = parseInt(u.searchParams.get('pubPort') || '0', 10) || 0;
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    if (id && pubIp && pubPort > 0) {
      const old = peers.get(id);
      peers.set(id, { id, name, pubIp, pubPort, lanIp: lanIp || (old ? old.lanIp : ''), updatedAt: Date.now() });
      if (!old || old.pubIp !== pubIp || old.pubPort !== pubPort || (lanIp && old.lanIp !== lanIp)) {
        console.log(`✅ [WAN REG] ${id} (${name}) -> ${pubIp}:${pubPort}${lanIp ? ' lan=' + lanIp : ''}`);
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
  sock.write(Buffer.concat([hdr, payload]));
}

server.on('upgrade', (req, socket) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname !== '/media') return socket.destroy();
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
  const id = (u.searchParams.get('id') || '').trim();
  const toIp = (u.searchParams.get('toIp') || '').trim();
  const toId = (u.searchParams.get('toId') || '').trim();
  const peerRec = peers.get(id);
  const myPubIp = peerRec ? peerRec.pubIp : (req.socket.remoteAddress || '');
  mediaClients.set(id, { socket, pubIp: myPubIp, toIp, toId, waitKey: false });
  console.log(`🎙️ [WAN MEDIA WS] ${id} (${myPubIp}) -> target=${toId || toIp}`);

  let buf = Buffer.alloc(0);
  let fragChunks = [];
  let fragActive = false;
  let fragBytes = 0;
  socket.on('data', chunk => {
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
        for (const [cid, c] of mediaClients.entries()) {
          if (cid === id) continue;
          const match = toId ? (cid === toId) : (c.pubIp === toIp || cid === toIp);
          if (match) {
            // GOP-safe latest-frame-wins on Video (ch=2): never drop CODEC_CONFIG (2) or KEY_FRAME (1),
            // and never starve Audio (ch=1). If congested on P-frames, wait cleanly for next keyframe.
            if (ch === 2) {
              const vidFlags = payload.length >= 10 ? payload[9] : 0;
              const isConfig = (vidFlags & 2) !== 0;
              const isKey = (vidFlags & 1) !== 0;
              if (c.socket.writableLength > 196608 && !isConfig && !isKey) {
                c.waitKey = true;
                continue;
              }
              if (c.waitKey) {
                if (isKey) c.waitKey = false;
                else if (!isConfig) continue;
              }
            }
            sendWsBinary(c.socket, payload);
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
