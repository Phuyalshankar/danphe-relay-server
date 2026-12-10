/**
 * bus_ws.js
 * Thin RFC 6455 Binary SISO transport adapter over TitanServerBus.
 * Uses WsSlabBuffer (Zero per-frame Buffer.concat) and delegates all routing/state to TitanServerBus.
 */
'use strict';

const crypto = require('crypto');
const {
  WsSlabBuffer,
  REG_BUS_SIG,
  REG_GATE_PULSE,
  OP_REG,
  OP_SIG,
  OP_PEERS,
  OP_QR,
  OP_PING,
  OP_FCM,
  computeRollingToken,
  buildShieldGatePulse,
  buildSisoFrame,
  gateCodeForWire,
  sendWsBinary
} = require('./titan_server_bus');

function handleBusUpgrade(serverBus, req, socket, u) {
  const id = (u.searchParams.get('id') || '').trim();
  if (!id || serverBus.blockedIds.has(id)) {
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
  socket.setKeepAlive(true, 60000);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const prev = serverBus.busClients.get(id);
  if (prev && prev.socket && prev.socket !== socket && !prev.socket.destroyed) {
    prev.socket.destroy();
  }

  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const myPubIp = (fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const name = (u.searchParams.get('name') || id).trim();
  const pubPort = parseInt(u.searchParams.get('pubPort') || '0', 10) || 0;
  const lanIp = (u.searchParams.get('lanIp') || '').trim();
  const qFcm = (u.searchParams.get('fcm') || '').trim();
  const peer = serverBus.upsertPeer(id, { name, pubIp: myPubIp, pubPort, lanIp });
  if (qFcm) serverBus.registerFcmToken(id, qFcm);

  const rec = { id, slot: peer.slot, socket, pubIp: myPubIp, updatedAt: Date.now() };
  serverBus.busClients.set(id, rec);
  serverBus.logEvent(`SISO BUS ${id} (slot=${peer.slot}) online`);

  // Flush peer list + offline inbox + pending QR events via TitanServerBus
  sendWsBinary(socket, buildSisoFrame(OP_PEERS, serverBus.buildPeerListText(id)));
  for (const m of serverBus.drainInbox(id)) {
    const gate = gateCodeForWire(m.wire);
    if (gate > 0) serverBus.tx(REG_GATE_PULSE, gate, gate, rec);
    sendWsBinary(socket, buildSisoFrame(OP_SIG, `${m.fromIp}|${m.wire}`));
  }
  for (const ev of serverBus.drainHostEvents(id)) {
    const gate = ev.startsWith('B|') ? 5 : 6;
    serverBus.tx(REG_GATE_PULSE, gate, gate, rec);
    sendWsBinary(socket, buildSisoFrame(OP_QR, ev));
  }
  serverBus.broadcastPeers();

  const slab = new WsSlabBuffer(32768, 524288);
  socket.on('data', chunk => {
    rec.updatedAt = Date.now();
    const curPeer = serverBus.peers.get(id);
    if (curPeer) curPeer.updatedAt = Date.now();
    if (!slab.push(chunk)) { socket.destroy(); return; }

    while (slab.len >= 2) {
      const b = slab.buf;
      const opcode = b[0] & 0x0F;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7F;
      let off = 2;
      if (len === 126) {
        if (slab.len < 4) break;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (slab.len < 10) break;
        len = b.readUInt32BE(6);
        off = 10;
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
      if (opcode === 0x8) { slab.consume(need); socket.destroy(); break; }
      if (opcode === 0x9) { slab.consume(need); socket.write(Buffer.from([0x8A, 0])); continue; }
      if (opcode === 0xA || opcode !== 0x2 || len < 4) { slab.consume(need); continue; }

      if (len === 7 && b[payStart] === 0x53 && b[payStart + 1] === 0x53) {
        slab.consume(need);
        sendWsBinary(socket, buildShieldGatePulse(0x0002, computeRollingToken()));
        continue;
      }
      if (b[payStart] !== 0xDA) { slab.consume(need); continue; }

      const op = b[payStart + 1];
      const fLen = b.readUInt16BE(payStart + 2);
      const textStart = payStart + 4;
      const text = (fLen > 0 && textStart + fLen <= pEnd) ? b.toString('utf8', textStart, textStart + fLen) : '';
      slab.consume(need);

      if (op === OP_PING) {
        sendWsBinary(socket, buildSisoFrame(OP_PING, ''));
      } else if (op === OP_REG) {
        const p = text.split('|');
        serverBus.upsertPeer(id, {
          name: (p[1] || name).trim(),
          pubIp: (p[2] || myPubIp).trim() || myPubIp,
          pubPort: parseInt(p[3] || '0', 10) || 0,
          lanIp: (p[4] || '').trim()
        });
        sendWsBinary(socket, buildSisoFrame(OP_PEERS, serverBus.buildPeerListText(id)));
        serverBus.broadcastPeers();
      } else if (op === OP_SIG) {
        const i1 = text.indexOf('|');
        const i2 = i1 >= 0 ? text.indexOf('|', i1 + 1) : -1;
        if (i2 > i1) {
          const toId = text.slice(0, i1).trim();
          const toIp = text.slice(i1 + 1, i2).trim();
          const wire = text.slice(i2 + 1).trim();
          const fromIp = serverBus.peers.get(id)?.pubIp || myPubIp;
          serverBus.txStr(REG_BUS_SIG, peer.slot, wire, { fromId: id, fromIp, toId, toIp });
        }
      } else if (op === OP_QR) {
        const p = text.split('|');
        if (p[0] === 'SYNC' && serverBus.syncQrFromPhone) {
          serverBus.syncQrFromPhone(id, p[1] || 'OPD-1', parseInt(p[2] || '0', 10) || 0, parseInt(p[3] || '0', 10) || 0, p[4] === '1');
        }
      } else if (op === OP_FCM) {
        if (text.trim()) serverBus.registerFcmToken(id, text.trim());
      }
    }
  });

  const onDrop = () => {
    if (serverBus.busClients.get(id)?.socket === socket) {
      serverBus.busClients.delete(id);
      serverBus.broadcastPeers();
    }
  };
  socket.on('close', onDrop);
  socket.on('error', onDrop);
}

module.exports = { handleBusUpgrade };
