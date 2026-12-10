/**
 * bus_ws.js
 * Zero-JSON, Zero-dependency RFC 6455 Binary SISO & Titan-Shield ('SS') Gate Pulse Server (/bus).
 * Replaces phone HTTP polling (/reg, /wait, /tx, /siso/pull) with a single persistent binary pipe.
 */
'use strict';

const TITAN_SHIELD_SEED = 0xA596;
const OP_REG = 0x01;
const OP_SIG = 0x02;
const OP_PEERS = 0x03;
const OP_QR = 0x04;
const OP_PING = 0x05;

function computeRollingToken(epochSec = Math.floor(Date.now() / 1000)) {
  return (((TITAN_SHIELD_SEED ^ (epochSec & 0xFFFF)) * 109 + 89) & 0xFF);
}

function buildShieldGatePulse(reg, val) {
  const tok = computeRollingToken();
  const mask = (tok | (tok << 8)) & 0xFFFF;
  const buf = Buffer.allocUnsafe(7);
  buf[0] = 0x53; // 'S'
  buf[1] = 0x53; // 'S'
  buf[2] = tok;
  buf.writeUInt16BE((reg ^ mask) & 0xFFFF, 3);
  buf.writeUInt16BE((val ^ mask) & 0xFFFF, 5);
  return buf;
}

function buildSisoFrame(op, strPayload = '') {
  const body = Buffer.from(String(strPayload || ''), 'utf8');
  const len = Math.min(65535, body.length);
  const out = Buffer.allocUnsafe(4 + len);
  out[0] = 0xDA;
  out[1] = op & 0xFF;
  out.writeUInt16BE(len, 2);
  if (len > 0) body.copy(out, 4, 0, len);
  return out;
}

function gateCodeForWire(wire) {
  if (wire.includes('CALL_INVITE') || wire.includes('DANPHE_CALL|RING')) return 1;
  if (wire.includes('CALL_END') || wire.includes('CALL_REJECT')) return 9;
  if (wire.includes('CHAT_GRP') || wire.includes('GROUP_CHAT')) return 3;
  if (wire.includes('FILE_OFFER')) return 4;
  if (wire.includes('BELL_ALERT')) return 5;
  if (wire.includes('MEET_LIVE') || wire.includes('MEET_JOIN')) return 7;
  return 2;
}

function createBusRouter({
  peers,
  inbox,
  blockedIds,
  sendWsBinary,
  logEvent,
  syncQrFromPhone,
  drainHostEvents
}) {
  const busClients = new Map(); // devId -> { id, socket, pubIp, updatedAt }

  function pushToBus(id, payloadBuf) {
    const c = busClients.get(id);
    if (!c || !c.socket || c.socket.destroyed) return false;
    sendWsBinary(c.socket, payloadBuf);
    return true;
  }

  function pushSigToPeer(id, fromIp, wire) {
    const c = busClients.get(id);
    if (!c || !c.socket || c.socket.destroyed) return false;
    const code = gateCodeForWire(wire);
    sendWsBinary(c.socket, buildShieldGatePulse(0x0651, code));
    sendWsBinary(c.socket, buildSisoFrame(OP_SIG, `${fromIp}|${wire}`));
    return true;
  }

  function pushQrToHost(hostId, line) {
    const c = busClients.get(hostId);
    if (!c || !c.socket || c.socket.destroyed) return false;
    const code = line.startsWith('B|') ? 5 : 6;
    sendWsBinary(c.socket, buildShieldGatePulse(0x0651, code));
    sendWsBinary(c.socket, buildSisoFrame(OP_QR, line));
    return true;
  }

  function buildPeerListText(excludeId) {
    const lines = [];
    for (const p of peers.values()) {
      if (p.id !== excludeId) {
        lines.push(`${p.id}|${p.name}|${p.pubIp}|${p.pubPort}|${p.lanIp || ''}`);
      }
    }
    return lines.join('\n');
  }

  function broadcastPeers() {
    for (const [cid, c] of busClients.entries()) {
      if (!c.socket || c.socket.destroyed) continue;
      sendWsBinary(c.socket, buildSisoFrame(OP_PEERS, buildPeerListText(cid)));
    }
  }

  function handleUpgrade(req, socket, u) {
    const crypto = require('crypto');
    const id = (u.searchParams.get('id') || '').trim();
    if (!id || blockedIds.has(id)) {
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

    const prev = busClients.get(id);
    if (prev && prev.socket && prev.socket !== socket && !prev.socket.destroyed) {
      prev.socket.destroy();
    }

    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const myPubIp = (fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const name = (u.searchParams.get('name') || id).trim();
    const pubPort = parseInt(u.searchParams.get('pubPort') || '0', 10) || 0;
    const lanIp = (u.searchParams.get('lanIp') || '').trim();
    const oldPeer = peers.get(id);
    peers.set(id, {
      id,
      name,
      pubIp: myPubIp || (oldPeer ? oldPeer.pubIp : ''),
      pubPort: pubPort || (oldPeer ? oldPeer.pubPort : 0),
      lanIp: lanIp || (oldPeer ? oldPeer.lanIp : ''),
      updatedAt: Date.now()
    });

    const rec = { id, socket, pubIp: myPubIp, updatedAt: Date.now() };
    busClients.set(id, rec);
    logEvent(`SISO BUS ${id} (${name}) online`);

    // Initial sync: peer list + flush queued signals & QR events
    sendWsBinary(socket, buildSisoFrame(OP_PEERS, buildPeerListText(id)));
    const mail = inbox.get(id);
    if (mail && mail.length > 0) {
      while (mail.length > 0) {
        const m = mail.shift();
        pushSigToPeer(id, m.fromIp, m.wire);
      }
    }
    const qrEvs = drainHostEvents(id);
    for (const ev of qrEvs) pushQrToHost(id, ev);
    broadcastPeers();

    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      rec.updatedAt = Date.now();
      const curPeer = peers.get(id);
      if (curPeer) curPeer.updatedAt = Date.now();
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 524288) {
        socket.destroy();
        return;
      }
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0F;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7F;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = buf.readUInt32BE(6);
          off = 10;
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
        if (opcode === 0xA) continue;
        if (opcode !== 0x2 || payload.length < 4) continue;

        if (payload[0] === 0x53 && payload[1] === 0x53 && payload.length === 7) {
          // 7-byte Titan-Shield heartbeat/gate echo
          sendWsBinary(socket, buildShieldGatePulse(0x0002, computeRollingToken()));
          continue;
        }
        if (payload[0] !== 0xDA) continue;
        const op = payload[1];
        const fLen = payload.readUInt16BE(2);
        const text = fLen > 0 ? payload.subarray(4, 4 + fLen).toString('utf8') : '';

        if (op === OP_PING) {
          sendWsBinary(socket, buildSisoFrame(OP_PING, ''));
        } else if (op === OP_REG) {
          const p = text.split('|');
          const pName = (p[1] || name).trim();
          const pPubIp = (p[2] || myPubIp).trim() || myPubIp;
          const pPubPort = parseInt(p[3] || '0', 10) || 0;
          const pLanIp = (p[4] || '').trim();
          const old = peers.get(id);
          peers.set(id, {
            id,
            name: pName,
            pubIp: pPubIp,
            pubPort: pPubPort || (old ? old.pubPort : 0),
            lanIp: pLanIp || (old ? old.lanIp : ''),
            updatedAt: Date.now()
          });
          sendWsBinary(socket, buildSisoFrame(OP_PEERS, buildPeerListText(id)));
          broadcastPeers();
        } else if (op === OP_SIG) {
          const firstSep = text.indexOf('|');
          const secondSep = firstSep >= 0 ? text.indexOf('|', firstSep + 1) : -1;
          if (secondSep > firstSep) {
            const toId = text.slice(0, firstSep).trim();
            const toIp = text.slice(firstSep + 1, secondSep).trim();
            const wire = text.slice(secondSep + 1).trim();
            if (wire && (toId || toIp)) {
              const fromIp = peers.get(id)?.pubIp || myPubIp;
              for (const p of peers.values()) {
                if (p.id === id) continue;
                const match = toId ? (p.id === toId) : (p.pubIp === toIp || p.id === toIp);
                if (!match) continue;
                if (!pushSigToPeer(p.id, fromIp, wire)) {
                  if (!inbox.has(p.id)) inbox.set(p.id, []);
                  const q = inbox.get(p.id);
                  if (q.length < 50) q.push({ fromIp, wire, at: Date.now() });
                }
              }
            }
          }
        } else if (op === OP_QR) {
          const p = text.split('|');
          if (p[0] === 'SYNC' && syncQrFromPhone) {
            syncQrFromPhone(id, p[1] || 'OPD-1', parseInt(p[2] || '0', 10) || 0, parseInt(p[3] || '0', 10) || 0, p[4] === '1');
          }
        }
      }
    });

    const onDrop = () => {
      if (busClients.get(id)?.socket === socket) {
        busClients.delete(id);
        broadcastPeers();
      }
    };
    socket.on('close', onDrop);
    socket.on('error', onDrop);
  }

  return { busClients, handleUpgrade, pushSigToPeer, pushQrToHost, pushToBus };
}

module.exports = { createBusRouter, computeRollingToken, buildShieldGatePulse, buildSisoFrame };
