/**
 * titan_server_bus.js
 * Server-Side Pure Titan-Bus SISO Register Core (Zero-JSON, O(1) Slot Routing, Zero-GC Media Buffer).
 * Owns ALL server state & heavy work: Peers, Signals, Gate Pulses, QR/Token/Bell, Media Relay, Stats.
 * HTTP & WebSocket endpoints are thin adapters over this single register bus.
 */
'use strict';

const TITAN_SHIELD_SEED = 0xA596;
const TTL_MS = 45000;
const INVITE_TTL_MS = 20000;
const VIDEO_BACKLOG_LIMIT = 65536;

// Server-Side 16-bit Register Addresses
const REG_PEER_SLOT   = 0x1000; // slot 1..4095: peer presence & O(1) lookup
const REG_PEER_COUNT  = 0x1001; // slot 0: online peer count
const REG_BUS_SIG     = 0x1100; // Signal delivery register
const REG_MEDIA_FRAME = 0x1200; // Heavy audio/video relay register
const REG_GATE_PULSE  = 0x1300; // 7-byte 'SS' Titan-Shield Gate Pulse
const REG_QR_CMD      = 0x2000; // Browser HTTP -> SISO Token/Bell bridge
const REG_ADMIN_ACT   = 0x3000; // kick / block / unblock / clear_inbox
const REG_STATS_BYTES = 0x3001; // relayedBytes / frames

// Binary /bus wire opcodes (matching TitanBusWanClient.kt)
const OP_REG   = 0x01;
const OP_SIG   = 0x02;
const OP_PEERS = 0x03;
const OP_QR    = 0x04;
const OP_PING  = 0x05;
const OP_FCM   = 0x06;

function computeRollingToken(epochSec = Math.floor(Date.now() / 1000)) {
  return (((TITAN_SHIELD_SEED ^ (epochSec & 0xFFFF)) * 109 + 89) & 0xFF);
}

function buildShieldGatePulse(reg, val) {
  const tok = computeRollingToken();
  const mask = (tok | (tok << 8)) & 0xFFFF;
  const buf = Buffer.allocUnsafe(7);
  buf[0] = 0x53;
  buf[1] = 0x53;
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

/** Strict wake-worthy filter: NEVER fire 'SS' Gate Pulse on telemetry (WAN_STAT, CAM_FACING, KF_REQ, ACK). */
function gateCodeForWire(wire) {
  if (!wire || wire.startsWith('ACK|') || wire.startsWith('WAN_STAT|') || wire.startsWith('KF_REQ|')) return 0;
  if (wire.includes('|WAN_STAT|') || wire.includes('|KF_REQ|') || wire.includes('|CAM_FACING|') ||
      wire.includes('|DEV_SEEN|') || wire.includes('|DEV_DEL|') || wire.includes('|GRP_MEMBER|') ||
      wire.includes('|PROF_SYNC|')) return 0;
  if (wire.includes('CALL_INVITE') || wire.includes('DANPHE_CALL|RING')) return 1;
  if (wire.includes('CALL_END') || wire.includes('CALL_REJECT')) return 9;
  if (wire.includes('CHAT_GRP') || wire.includes('GROUP_CHAT') || wire.includes('DANPHE_GRP_MSG')) return 3;
  if (wire.includes('CHAT_MSG') || wire.includes('DANPHE_MSG')) return 2;
  if (wire.includes('FILE_OFFER')) return 4;
  if (wire.includes('BELL_ALERT')) return 5;
  if (wire.includes('MEET_LIVE') || wire.includes('MEET_JOIN') || wire.includes('MEET_RING')) return 7;
  return 0;
}

function isCallInviteWire(wire) {
  return Boolean(wire && (wire.includes('CALL_INVITE') || wire.includes('DANPHE_CALL|RING')));
}

function isCallEndWire(wire) {
  return Boolean(wire && (wire.includes('CALL_END') || wire.includes('CALL_REJECT') || wire.includes('CALL_BUSY')));
}

function wireSenderId(wire) {
  if (!wire) return '';
  const p = wire.split('|');
  if (p[0] === 'SIG' && p.length >= 4) return p[3].trim();
  return p.length >= 2 ? p[1].trim() : '';
}

function sendWsBinary(sock, payload) {
  if (!sock || sock.destroyed) return false;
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
  return true;
}

/** Reusable slab buffer per WebSocket: avoids per-frame Buffer.concat allocations & GC pauses at 60fps. */
class WsSlabBuffer {
  constructor(initialCap = 65536, maxCap = 2 * 1024 * 1024) {
    this.buf = Buffer.allocUnsafe(initialCap);
    this.len = 0;
    this.maxCap = maxCap;
  }

  push(chunk) {
    if (this.len + chunk.length > this.maxCap) return false;
    if (this.len + chunk.length > this.buf.length) {
      let nextCap = this.buf.length * 2;
      while (nextCap < this.len + chunk.length) nextCap *= 2;
      const grown = Buffer.allocUnsafe(Math.min(nextCap, this.maxCap));
      this.buf.copy(grown, 0, 0, this.len);
      this.buf = grown;
    }
    chunk.copy(this.buf, this.len);
    this.len += chunk.length;
    return true;
  }

  consume(bytes) {
    if (bytes <= 0) return;
    if (bytes >= this.len) { this.len = 0; return; }
    this.buf.copy(this.buf, 0, bytes, this.len);
    this.len -= bytes;
  }
}

class TitanServerBus {
  constructor() {
    this.startedAt = Date.now();
    this.intRegs = new Map();
    this.strRegs = new Map();
    this.listeners = new Map();

    // O(1) Peer & Channel Tables managed inside Titan-Bus
    this.peers = new Map();        // devId -> peer record (with numeric slot)
    this.idToSlot = new Map();     // devId -> uint16 slot
    this.slotToPeer = new Array(4096).fill(null);
    this.nextSlot = 1;

    this.inbox = new Map();        // devId -> Array<{ fromIp, wire, at }>
    this.waiters = new Map();      // devId -> { res, timer, closed }
    this.busClients = new Map();   // devId -> { id, slot, socket, pubIp, updatedAt }
    this.mediaClients = new Map(); // devId -> { id, slot, socket, pubIp, toIp, toId, waitKey, lastActive, txFrames, txBytes }
    this.blockedIds = new Set();
    this.recentEvents = [];
    this.stats = { relayedBytes: 0, relayedFrames: 0 };

    // Optional hooks wired by qr_token.js, bus & fcm_doorbell.js
    this.drainHostEvents = () => [];
    this.syncQrFromPhone = null;
    this.fcmDoorbell = null;

    this._installRegisterHandlers();
  }

  _key(reg, slot) { return ((reg & 0xFFFF) << 16) | (slot & 0xFFFF); }

  tx(reg, slot, val, meta = null) {
    const k = this._key(reg, slot);
    this.intRegs.set(k, val | 0);
    const list = this.listeners.get(reg);
    if (list) for (const fn of list) fn(slot, val, meta);
  }

  txStr(reg, slot, str, meta = null) {
    const k = this._key(reg, slot);
    this.strRegs.set(k, String(str || ''));
    const list = this.listeners.get(reg);
    if (list) for (const fn of list) fn(slot, str, meta);
  }

  read(reg, slot = 0, fallback = 0) {
    const v = this.intRegs.get(this._key(reg, slot));
    return v === undefined ? fallback : v;
  }

  readStr(reg, slot = 0, fallback = '') {
    const v = this.strRegs.get(this._key(reg, slot));
    return v === undefined ? fallback : v;
  }

  rx(reg, fn) {
    if (!this.listeners.has(reg)) this.listeners.set(reg, []);
    this.listeners.get(reg).push(fn);
  }

  logEvent(msg) {
    const ts = new Date().toISOString().slice(11, 19);
    this.recentEvents.unshift({ ts, msg });
    if (this.recentEvents.length > 50) this.recentEvents.length = 50;
  }

  allocSlot(devId) {
    const existing = this.idToSlot.get(devId);
    if (existing) return existing;
    for (let i = 0; i < 4095; i++) {
      const cand = ((this.nextSlot + i - 1) % 4095) + 1;
      if (!this.slotToPeer[cand]) {
        this.nextSlot = (cand % 4095) + 1;
        this.idToSlot.set(devId, cand);
        return cand;
      }
    }
    return 1;
  }

  upsertPeer(id, { name, pubIp, pubPort, lanIp }) {
    const old = this.peers.get(id);
    const slot = old ? old.slot : this.allocSlot(id);
    const rec = {
      id,
      slot,
      name: name || (old ? old.name : id),
      pubIp: pubIp || (old ? old.pubIp : ''),
      pubPort: pubPort || (old ? old.pubPort : 0),
      lanIp: lanIp || (old ? old.lanIp : ''),
      updatedAt: Date.now()
    };
    this.peers.set(id, rec);
    this.slotToPeer[slot] = rec;
    this.tx(REG_PEER_SLOT, slot, 1, rec);
    this.tx(REG_PEER_COUNT, 0, this.peers.size);
    return rec;
  }

  buildPeerListText(excludeId) {
    const out = [];
    for (const p of this.peers.values()) {
      if (p.id !== excludeId) out.push(`${p.id}|${p.name}|${p.pubIp}|${p.pubPort}|${p.lanIp || ''}`);
    }
    return out.join('\n');
  }

  broadcastPeers() {
    for (const [cid, c] of this.busClients.entries()) {
      if (!c.socket || c.socket.destroyed) continue;
      sendWsBinary(c.socket, buildSisoFrame(OP_PEERS, this.buildPeerListText(cid)));
    }
  }

  _installRegisterHandlers() {
    this.rx(REG_GATE_PULSE, (_slot, gateCode, target) => {
      if (!gateCode || !target || !target.socket || target.socket.destroyed) return;
      sendWsBinary(target.socket, buildShieldGatePulse(0x0651, gateCode));
    });

    this.rx(REG_BUS_SIG, (_slot, wire, meta) => {
      if (!meta || !wire) return;
      const { fromId, fromIp, toId, toIp } = meta;
      if (!toId && !toIp) return;
      if (toId) {
        const direct = this.peers.get(toId);
        if (direct && direct.id !== fromId) this._deliverSignalToPeer(direct, fromIp, wire);
        return;
      }
      for (const p of this.peers.values()) {
        if (p.id === fromId) continue;
        if (p.pubIp === toIp || p.id === toIp) this._deliverSignalToPeer(p, fromIp, wire);
      }
    });

    this.rx(REG_MEDIA_FRAME, (ch, _len, meta) => {
      if (!meta || !meta.payload) return;
      const { fromId, toId, toIp, payload } = meta;
      if (toId) {
        const direct = this.mediaClients.get(toId);
        if (direct && toId !== fromId) this._forwardMediaClient(direct, ch, payload);
        return;
      }
      for (const [cid, c] of this.mediaClients.entries()) {
        if (cid !== fromId && (c.pubIp === toIp || cid === toIp)) {
          this._forwardMediaClient(c, ch, payload);
        }
      }
    });

    this.rx(REG_ADMIN_ACT, (_slot, act, id) => {
      if (act === 'kick' && id) {
        const c = this.mediaClients.get(id);
        if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
        this.mediaClients.delete(id);
        this.logEvent(`KICK media ${id}`);
      } else if (act === 'block' && id) {
        this.blockedIds.add(id);
        const old = this.peers.get(id);
        if (old) this.slotToPeer[old.slot] = null;
        this.peers.delete(id);
        this.idToSlot.delete(id);
        this.inbox.delete(id);
        this.finishWaiter(id, '');
        const b = this.busClients.get(id);
        if (b && b.socket && !b.socket.destroyed) b.socket.destroy();
        this.busClients.delete(id);
        const c = this.mediaClients.get(id);
        if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
        this.mediaClients.delete(id);
        this.logEvent(`BLOCK device ${id}`);
      } else if (act === 'unblock' && id) {
        this.blockedIds.delete(id);
        this.logEvent(`UNBLOCK device ${id}`);
      } else if (act === 'clear_inbox') {
        this.inbox.clear();
        this.logEvent('CLEARED inbox queue');
      }
    });
  }

  _queueInboxSignal(peerId, fromIp, wire) {
    if (!this.inbox.has(peerId)) this.inbox.set(peerId, []);
    const q = this.inbox.get(peerId);
    const now = Date.now();
    const senderId = wireSenderId(wire);
    for (let i = q.length - 1; i >= 0; i--) {
      if (now - q[i].at > (q[i].ttlMs || TTL_MS)) q.splice(i, 1);
    }
    if (isCallEndWire(wire)) {
      for (let i = q.length - 1; i >= 0; i--) {
        if (isCallInviteWire(q[i].wire) &&
            ((senderId && q[i].senderId === senderId) || q[i].fromIp === fromIp || !senderId)) {
          q.splice(i, 1);
        }
      }
      this.logEvent(`INBOX purge invite on end (${senderId || fromIp} -> ${peerId})`);
    } else if (isCallInviteWire(wire)) {
      for (let i = q.length - 1; i >= 0; i--) {
        if (isCallInviteWire(q[i].wire) &&
            ((senderId && q[i].senderId === senderId) || q[i].fromIp === fromIp)) {
          q.splice(i, 1);
        }
      }
    }
    const ttlMs = isCallInviteWire(wire) ? INVITE_TTL_MS : TTL_MS;
    if (q.length < 50) q.push({ fromIp, wire, senderId, at: now, ttlMs });
  }

  drainInbox(id) {
    const mail = this.inbox.get(id);
    if (!mail || mail.length === 0) return [];
    const now = Date.now();
    const out = [];
    while (mail.length > 0) {
      const m = mail.shift();
      if (now - m.at <= (m.ttlMs || TTL_MS)) out.push(m);
    }
    this.inbox.delete(id);
    return out;
  }

  registerFcmToken(devId, token) {
    if (this.fcmDoorbell) return this.fcmDoorbell.registerToken(devId, token);
    return false;
  }

  _deliverSignalToPeer(peer, fromIp, wire) {
    const c = this.busClients.get(peer.id);
    const gate = gateCodeForWire(wire);
    const online = Boolean(c && c.socket && !c.socket.destroyed);
    const senderId = wireSenderId(wire);
    if (online) {
      if (gate > 0) this.tx(REG_GATE_PULSE, gate, gate, c);
      sendWsBinary(c.socket, buildSisoFrame(OP_SIG, `${fromIp}|${wire}`));
    } else {
      this._queueInboxSignal(peer.id, fromIp, wire);
      this.notifyWaiter(peer.id);
    }
    if (this.fcmDoorbell && gate > 0) {
      const staleSocket = !online || (Date.now() - (c.updatedAt || 0) > 15000);
      const mustWake = !online || staleSocket || gate === 1 || gate === 5 || gate === 7 ||
        (gate === 9 && this.fcmDoorbell.hadRecentCallPush(peer.id));
      if (mustWake) {
        this.fcmDoorbell.sendDoorbell(peer.id, { kind: 'SIG', gate, fromIp, fromDev: senderId, wire });
      }
    }
    return online;
  }

  pushQrEvent(hostId, line) {
    const c = this.busClients.get(hostId);
    const gate = line.startsWith('B|') ? 5 : 6;
    const online = Boolean(c && c.socket && !c.socket.destroyed);
    if (online) {
      this.tx(REG_GATE_PULSE, gate, gate, c);
      sendWsBinary(c.socket, buildSisoFrame(OP_QR, line));
      this.drainHostEvents(hostId);
    } else {
      this.notifyWaiter(hostId);
    }
    if (this.fcmDoorbell && (!online || gate === 5)) {
      this.fcmDoorbell.sendDoorbell(hostId, { kind: 'QR', gate, fromIp: '', fromDev: hostId, wire: line });
    }
    return online;
  }

  forwardMediaDirect(fromId, ch, payload, toId, toIp) {
    if (toId) {
      const direct = this.mediaClients.get(toId);
      if (direct && toId !== fromId) this._forwardMediaClient(direct, ch, payload);
      return;
    }
    for (const [cid, c] of this.mediaClients.entries()) {
      if (cid !== fromId && (c.pubIp === toIp || cid === toIp)) {
        this._forwardMediaClient(c, ch, payload);
      }
    }
  }

  _forwardMediaClient(c, ch, payload) {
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
    this.stats.relayedFrames++;
    this.stats.relayedBytes += payload.length;
    sendWsBinary(c.socket, payload);
  }

  flushWaiterPayload(id) {
    const out = [];
    for (const m of this.drainInbox(id)) out.push(`M|${m.fromIp}|${m.wire}`);
    for (const ev of this.drainHostEvents(id)) out.push(`Q|${ev}`);
    return out;
  }

  finishWaiter(id, body) {
    const w = this.waiters.get(id);
    if (!w || w.closed) return;
    w.closed = true;
    clearTimeout(w.timer);
    this.waiters.delete(id);
    if (!w.res.headersSent) {
      w.res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      w.res.end(body || '');
    }
  }

  notifyWaiter(id) {
    const w = this.waiters.get(id);
    if (!w || w.closed) return;
    const lines = this.flushWaiterPayload(id);
    if (lines.length > 0) this.finishWaiter(id, lines.join('\n'));
  }

  prune() {
    const now = Date.now();
    for (const [bid, b] of this.busClients.entries()) {
      if (!b || !b.socket || b.socket.destroyed) { this.busClients.delete(bid); continue; }
      const p = this.peers.get(bid);
      if (p) p.updatedAt = now;
    }
    for (const [k, v] of this.peers.entries()) {
      if (now - v.updatedAt > TTL_MS) {
        this.slotToPeer[v.slot] = null;
        this.idToSlot.delete(k);
        this.peers.delete(k);
        this.tx(REG_PEER_SLOT, v.slot, 0);
      }
    }
    this.tx(REG_PEER_COUNT, 0, this.peers.size);
    for (const [k, mail] of this.inbox.entries()) {
      if (!mail || mail.length === 0) { this.inbox.delete(k); continue; }
      for (let i = mail.length - 1; i >= 0; i--) {
        if (mail[i].at && (now - mail[i].at > (mail[i].ttlMs || TTL_MS))) mail.splice(i, 1);
      }
      if (mail.length === 0) this.inbox.delete(k);
    }
    for (const [cid, c] of this.mediaClients.entries()) {
      if (!c || !c.socket || c.socket.destroyed || (now - (c.lastActive || 0) > 35000)) {
        if (c && c.socket && !c.socket.destroyed) c.socket.destroy();
        this.mediaClients.delete(cid);
      }
    }
  }

  getSnapshot() {
    const now = Date.now();
    return {
      stats: {
        uptimeMs: now - this.startedAt,
        relayedBytes: this.stats.relayedBytes,
        relayedFrames: this.stats.relayedFrames
      },
      peers: Array.from(this.peers.values()).map(p => ({
        id: p.id,
        name: p.name,
        pubIp: p.pubIp,
        pubPort: p.pubPort,
        lanIp: p.lanIp || '',
        ageMs: now - p.updatedAt
      })),
      media: Array.from(this.mediaClients.entries()).map(([id, c]) => ({
        id,
        pubIp: c.pubIp,
        toId: c.toId || '',
        toIp: c.toIp || '',
        writableLength: c.socket ? c.socket.writableLength : 0,
        waitKey: Boolean(c.waitKey),
        txFrames: c.txFrames || 0,
        txBytes: c.txBytes || 0
      })),
      blocked: Array.from(this.blockedIds),
      events: this.recentEvents
    };
  }

  applyAction(action, id, extra) {
    if (action === 'group_invite') {
      const hostId = String((extra && extra.host) || '').trim();
      const grp = String((extra && extra.group) || '').trim();
      const isDev = Boolean(extra && (extra.dev === true || extra.dev === '1' || extra.dev === 1));
      const targets = (extra && Array.isArray(extra.targets) ? extra.targets : []).map(s => String(s).trim()).filter(Boolean);
      const hostPeer = this.peers.get(hostId);
      if (!hostId || !grp || !hostPeer || targets.length === 0) return false;
      const seq = () => (Date.now() % 90000000) + 10000000;
      const inviteArg = isDev ? `${grp}|DEV` : grp;
      const devFlag = isDev ? '1' : '0';
      const memberWire = (fromId, mId, mNm, mIp) => `SIG|${seq()}|GRP_MEMBER|${fromId}|${grp}|${devFlag}|${mId}|${mNm}|${mIp}`;
      for (const tid of targets) {
        if (tid === hostId) continue;
        const tp = this.peers.get(tid);
        const inviteWire = `SIG|${seq()}|GRP_INVITE|${hostId}|${inviteArg}`;
        if (tp) this._deliverSignalToPeer(tp, hostPeer.pubIp, inviteWire);
        else this._queueInboxSignal(tid, hostPeer.pubIp, inviteWire);
        const roster = [hostId, ...targets.filter(t => t !== tid)];
        for (const oid of roster) {
          const op = this.peers.get(oid);
          if (!op) continue;
          const mw = memberWire(hostId, oid, op.name || oid, op.lanIp || '');
          if (tp) this._deliverSignalToPeer(tp, hostPeer.pubIp, mw);
          else this._queueInboxSignal(tid, hostPeer.pubIp, mw);
        }
        const np = this.peers.get(tid);
        const dw = memberWire(hostId, tid, (np && np.name) || tid, (np && np.lanIp) || '');
        for (const oid of [hostId, ...targets.filter(t => t !== tid)]) {
          const op = this.peers.get(oid);
          if (op) this._deliverSignalToPeer(op, hostPeer.pubIp, dw);
          else this._queueInboxSignal(oid, hostPeer.pubIp, dw);
        }
        this.logEvent(`ADMIN PROXY INVITE ${hostId} -> ${tid} (${grp})`);
      }
      return true;
    }
    if (!['kick', 'block', 'unblock', 'clear_inbox'].includes(action)) return false;
    this.txStr(REG_ADMIN_ACT, 0, action, id);
    return true;
  }
}

module.exports = {
  TitanServerBus,
  WsSlabBuffer,
  REG_PEER_SLOT,
  REG_PEER_COUNT,
  REG_BUS_SIG,
  REG_MEDIA_FRAME,
  REG_GATE_PULSE,
  REG_QR_CMD,
  REG_ADMIN_ACT,
  REG_STATS_BYTES,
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
};
