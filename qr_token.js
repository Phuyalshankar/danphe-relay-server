/**
 * qr_token.js
 * Zero-dependency HTTPS QR Studio, Queue Token (with Turn Chime & Notification),
 * Nurse Call Bell, Service Worker, and Danphe SISO Sync API for Render Relay.
 */
'use strict';

// --- Pure JS ISO/IEC 18004 QR Code (Versions 1..6, Byte Mode, ECC-L) -> SVG ---
const QR_EXP = new Int32Array(512);
const QR_LOG = new Int32Array(256);
(function initGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_EXP[i] = x;
    QR_LOG[x] = i;
    x <<= 1;
    if (x >= 256) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_EXP[i] = QR_EXP[i - 255];
})();

function qrGfMul(a, b) {
  return a === 0 || b === 0 ? 0 : QR_EXP[QR_LOG[a] + QR_LOG[b]];
}

function qrRsGenPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = QR_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function qrRsRemainder(data, eccLen) {
  const gen = qrRsGenPoly(eccLen);
  const res = new Array(eccLen).fill(0);
  for (let idx = 0; idx < data.length; idx++) {
    const factor = data[idx] ^ res[0];
    for (let k = 0; k < eccLen - 1; k++) res[k] = res[k + 1];
    res[eccLen - 1] = 0;
    for (let j = 0; j < eccLen; j++) res[j] ^= qrGfMul(gen[j + 1], factor);
  }
  return res;
}

const QR_SPECS = [
  { ver: 1, size: 21, totalData: 19, blocks: 1, blockData: 19, eccBytes: 7, align: [] },
  { ver: 2, size: 25, totalData: 34, blocks: 1, blockData: 34, eccBytes: 10, align: [6, 18] },
  { ver: 3, size: 29, totalData: 55, blocks: 1, blockData: 55, eccBytes: 15, align: [6, 22] },
  { ver: 4, size: 33, totalData: 80, blocks: 1, blockData: 80, eccBytes: 20, align: [6, 26] },
  { ver: 5, size: 37, totalData: 108, blocks: 1, blockData: 108, eccBytes: 26, align: [6, 30] },
  { ver: 6, size: 41, totalData: 136, blocks: 2, blockData: 68, eccBytes: 18, align: [6, 34] }
];

function toQrSvg(text, pxSize = 230) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const spec = QR_SPECS.find(s => bytes.length + 2 <= s.totalData) || QR_SPECS[QR_SPECS.length - 1];
  const payload = bytes.subarray(0, Math.max(1, spec.totalData - 2));

  const bits = [];
  const pushBits = (v, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i] & 0xff, 8);
  const maxBits = spec.totalData * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  let padIdx = 0;
  while (bits.length < maxBits) pushBits(padIdx++ % 2 === 0 ? 0xec : 0x11, 8);

  const dataCW = new Array(spec.totalData);
  for (let idx = 0; idx < spec.totalData; idx++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[idx * 8 + b];
    dataCW[idx] = v;
  }

  let allCW;
  if (spec.blocks === 1) {
    allCW = dataCW.concat(qrRsRemainder(dataCW, spec.eccBytes));
  } else {
    const dataBlocks = [];
    const eccBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = dataCW.slice(b * spec.blockData, (b + 1) * spec.blockData);
      dataBlocks.push(slice);
      eccBlocks.push(qrRsRemainder(slice, spec.eccBytes));
    }
    allCW = [];
    for (let i = 0; i < spec.blockData; i++) {
      for (let b = 0; b < spec.blocks; b++) allCW.push(dataBlocks[b][i]);
    }
    for (let j = 0; j < spec.eccBytes; j++) {
      for (let b = 0; b < spec.blocks; b++) allCW.push(eccBlocks[b][j]);
    }
  }

  const n = spec.size;
  const grid = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
  const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

  const setFunc = (r, c, black) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      grid[r][c] = black ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };
  const drawFinder = (tr, tc) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = tr + r;
        const cc = tc + c;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        const inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const black = inBox && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFunc(rr, cc, black);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  setFunc(n - 8, 8, true);

  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (isFunc[ar][ac]) continue;
      for (let r = -2; r <= 2; r++) {
        for (let c = -2; c <= 2; c++) {
          setFunc(ar + r, ac + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
        }
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) { isFunc[8][i] = 1; grid[8][i] = 0; }
    if (!isFunc[i][8]) { isFunc[i][8] = 1; grid[i][8] = 0; }
  }
  for (let i = n - 8; i < n; i++) {
    isFunc[8][i] = 1; grid[8][i] = 0;
    isFunc[i][8] = 1; grid[i][8] = 0;
  }

  let bitIdx = 0;
  const totalBits = allCW.length * 8;
  let col = n - 1;
  let up = true;
  while (col > 0) {
    if (col === 6) col--;
    for (let step = 0; step < n; step++) {
      const r = up ? n - 1 - step : step;
      for (let dc = 0; dc <= 1; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          const bit = bitIdx < totalBits ? (allCW[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
          bitIdx++;
          grid[r][c] = (r + c) % 2 === 0 ? bit ^ 1 : bit;
        }
      }
    }
    col -= 2;
    up = !up;
  }

  // Format info: ECC-L (01) + Mask 0 (000) -> 0b111011111000100
  const fmt = 0b111011111000100;
  for (let i = 0; i <= 5; i++) {
    const b = ((fmt >>> (14 - i)) & 1) === 1 ? 1 : 0;
    grid[8][i] = b;
    grid[n - 1 - i][8] = b;
  }
  grid[8][7] = (fmt >>> 8) & 1;
  grid[8][8] = (fmt >>> 7) & 1;
  grid[7][8] = (fmt >>> 6) & 1;
  for (let i = 0; i <= 6; i++) {
    const b = ((fmt >>> i) & 1) === 1 ? 1 : 0;
    grid[i][8] = b;
    grid[8][n - 1 - i] = b;
  }

  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c] === 1) path += `M${c} ${r}h1v1h-1z`;
    }
  }
  return `<svg xmlns='http://www.w3.org/2000/svg' width='${pxSize}' height='${pxSize}' viewBox='-2 -2 ${n + 4} ${n + 4}' shape-rendering='crispEdges'><rect x='-2' y='-2' width='${n + 4}' height='${n + 4}' fill='#ffffff'/><path fill='#000000' d='${path}'/></svg>`;
}

// --- Cloud Queue & Bell Sync State ---
const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const EVENT_TTL_MS = 120 * 1000;
const queues = new Map(); // `${host}|${zoneLower}` -> { host, zone, serving, issued, updatedAt }
const hostEvents = new Map(); // host -> Array<{ line, at }>
let hostEventListener = null;

function cleanHost(raw) {
  return String(raw || '').trim() || 'default';
}

function cleanZone(raw, fallback = 'OPD-1') {
  return String(raw || '').replace(/\|/g, ' ').trim() || fallback;
}

function getOrCreateQueue(host, zone) {
  const h = cleanHost(host);
  const z = cleanZone(zone);
  const key = `${h}|${z.toLowerCase()}`;
  let q = queues.get(key);
  if (!q) {
    q = { host: h, zone: z, serving: 0, issued: 0, updatedAt: Date.now() };
    queues.set(key, q);
  } else {
    q.zone = z;
    q.updatedAt = Date.now();
  }
  return q;
}

function pushHostEvent(host, line) {
  const h = cleanHost(host);
  if (!hostEvents.has(h)) hostEvents.set(h, []);
  const arr = hostEvents.get(h);
  arr.push({ line, at: Date.now() });
  if (arr.length > 120) arr.shift();
  if (hostEventListener) hostEventListener(h, line);
}

function drainHostEvents(host) {
  const h = cleanHost(host);
  const arr = hostEvents.get(h);
  if (!arr || arr.length === 0) return [];
  const out = [];
  while (arr.length > 0) out.push(arr.shift().line);
  return out;
}

function syncQueueState(host, zone, serving, issued, isReset) {
  const q = getOrCreateQueue(host, zone);
  q.serving = Math.max(0, serving | 0);
  q.issued = isReset ? Math.max(0, issued | 0) : Math.max(q.issued, issued | 0);
  q.updatedAt = Date.now();
  return q;
}

function pruneQrState() {
  const now = Date.now();
  for (const [k, q] of queues.entries()) {
    if (now - q.updatedAt > QUEUE_TTL_MS) queues.delete(k);
  }
  for (const [h, arr] of hostEvents.entries()) {
    while (arr.length > 0 && now - arr[0].at > EVENT_TTL_MS) arr.shift();
    if (arr.length === 0) hostEvents.delete(h);
  }
}

function padTok(n) {
  return 'T-' + String(Math.max(0, n | 0)).padStart(3, '0');
}

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '').replace(/\|/g, '');
}

// --- Shared HTML Shell + Pages (/qr, /token, /nurse, /bell) ---
function wrapPage(title, bodyHtml, scriptCode, maxWidth = 420) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
  <title>${title}</title>
  <style>
    *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
    body{font-family:system-ui,-apple-system,sans-serif;background:#030712;color:#f8fafc;margin:0;padding:16px;min-height:100vh}
    .flex-col{display:flex;flex-direction:column}.flex-row{display:flex;flex-direction:row}
    .items-center{align-items:center}.justify-center{justify-content:center}.justify-between{justify-content:space-between}
    .text-center{text-align:center}.w-full{width:100%}.flex-1{flex:1}
    .gap-1{gap:4px}.gap-2{gap:8px}.gap-3{gap:12px}.gap-4{gap:16px}
    .p-1{padding:4px}.p-2{padding:8px}.p-3{padding:12px}.p-4{padding:16px}.p-6{padding:24px}
    .px-3{padding-left:12px;padding-right:12px}.py-1\\.5{padding-top:6px;padding-bottom:6px}.py-2{padding-top:8px;padding-bottom:8px}.py-3{padding-top:12px;padding-bottom:12px}
    .rounded-xl{border-radius:12px}.rounded-2xl{border-radius:16px}.rounded-full{border-radius:9999px}
    .border{border:1px solid #334155}.border-2{border:2px solid #334155}
    .border-slate-700{border-color:#334155}.border-sky-400{border-color:#38bdf8}.border-sky-500{border-color:#0ea5e9}
    .border-emerald-300{border-color:#6ee7b7}.border-rose-500{border-color:#f43f5e}
    .bg-slate-900{background:#0f172a}.bg-slate-800{background:#1e293b}.bg-slate-700{background:#334155}
    .bg-emerald-400{background:#34d399}.bg-emerald-600{background:#059669}.bg-sky-600{background:#0284c7}.bg-rose-600{background:#e11d48}
    .text-white{color:#fff}.text-slate-200{color:#e2e8f0}.text-slate-400{color:#94a3b8}
    .text-emerald-100{color:#d1fae5}.text-emerald-400{color:#34d399}.text-sky-400{color:#38bdf8}.text-rose-400{color:#fb7185}.text-amber-300{color:#fcd34d}
    .text-xs{font-size:12px}.text-sm{font-size:14px}.text-base{font-size:16px}.text-lg{font-size:18px}.text-2xl{font-size:24px}.text-5xl{font-size:52px}
    .font-bold{font-weight:700}.font-black{font-weight:900}
    button{cursor:pointer;border:none;color:inherit;font:inherit}
    .card-wrap{max-width:${maxWidth}px;margin:0 auto}
    @media print{body{background:#fff!important;color:#000!important}.no-print{display:none!important}}
  </style>
</head>
<body>
  <div class="card-wrap">${bodyHtml}</div>
  <script>
    const $url = new URLSearchParams(location.search);
    const $host = ($url.get('host') || 'default').trim() || 'default';
    function sisoTx(reg, val, str) {
      const q = 'host=' + encodeURIComponent($host) + '&reg=' + encodeURIComponent(reg) + '&val=' + encodeURIComponent(val ?? 1) + (str !== undefined ? '&str=' + encodeURIComponent(str) : '');
      return fetch('/siso/tx?' + q).then(r => r.text());
    }
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    ${scriptCode}
  </script>
</body>
</html>`;
}

function renderTokenPage() {
  const body = `
    <div class="w-full flex-col gap-3">
      <div class="w-full p-3 bg-slate-800 rounded-2xl border border-slate-700 flex-row items-center justify-between">
        <button id="backBtn" class="px-3 py-1.5 bg-slate-700 rounded-xl text-sm font-bold text-slate-200">←</button>
        <span class="text-base font-bold text-white">Queue Token</span>
        <button id="refreshBtn" class="px-3 py-1.5 bg-slate-700 rounded-xl text-sm font-bold text-slate-200">⟳</button>
      </div>

      <div class="w-full flex-row items-center justify-center gap-2">
        <span class="text-sm">🔒</span>
        <span id="statusBanner" class="text-xs font-bold text-emerald-400">HTTPS Connected</span>
      </div>

      <div id="turnAlert" class="w-full p-4 bg-emerald-600 rounded-2xl border-2 border-emerald-300 flex-col items-center text-center gap-1" style="display:none">
        <span class="text-lg font-black text-white">🔔 IT'S YOUR TURN!</span>
        <span id="turnAlertSub" class="text-xs font-bold text-emerald-100">Please proceed to counter</span>
      </div>

      <div class="w-full p-6 bg-sky-600 rounded-2xl border-2 border-sky-400 flex-col items-center text-center gap-3">
        <span class="text-xs font-bold text-slate-200">YOUR TOKEN</span>
        <span id="myTokenNum" class="text-5xl font-black text-white">T-...</span>
        <div class="w-full p-1 bg-slate-900 rounded-full">
          <div id="progressFill" class="p-1 bg-emerald-400 rounded-full" style="width:25%"></div>
        </div>
        <span id="progressText" class="text-xs font-bold text-white">Queue progress: --%</span>
        <span id="ringPill" class="px-3 py-1.5 rounded-full text-xs font-bold bg-slate-900 text-amber-300" style="cursor:pointer">🔇 Tap here once to enable Turn Ring</span>
      </div>

      <div class="w-full flex-row gap-3">
        <div class="flex-1 p-4 bg-slate-800 rounded-2xl border border-slate-700 flex-col gap-1">
          <span class="text-lg">▶️</span>
          <span class="text-xs text-slate-400">Now Serving</span>
          <span id="nowServing" class="text-base font-bold text-white">T-000</span>
        </div>
        <div class="flex-1 p-4 bg-slate-800 rounded-2xl border border-slate-700 flex-col gap-1">
          <span class="text-lg">👥</span>
          <span class="text-xs text-slate-400">Ahead of You</span>
          <span id="ahead" class="text-base font-bold text-white">--</span>
        </div>
      </div>

      <div class="w-full p-3 bg-slate-800 rounded-2xl border border-slate-700 flex-row items-center gap-3">
        <span class="text-lg">⏱️</span>
        <div class="flex-col">
          <span class="text-xs text-slate-400">Estimated Wait</span>
          <span id="waitTime" class="text-sm font-bold text-white">Checking...</span>
        </div>
      </div>

      <div class="w-full p-3 bg-slate-800 rounded-2xl border border-slate-700 flex-row items-center gap-3">
        <span class="text-lg">📍</span>
        <div class="flex-col">
          <span class="text-xs text-slate-400">Service Center</span>
          <span id="zoneLabel" class="text-sm font-bold text-white">OPD-1</span>
        </div>
      </div>

      <div class="w-full p-3 bg-slate-800 rounded-2xl border border-slate-700 flex-row items-center gap-3">
        <span class="text-lg">🔄</span>
        <div class="flex-col">
          <span class="text-xs text-slate-400">Live Status</span>
          <span id="liveConnText" class="text-sm font-bold text-emerald-400">Auto-updating via HTTPS Cloud</span>
        </div>
      </div>

      <div id="adminControls" class="flex-row gap-2 no-print" style="display:none">
        <button id="prevBtn" class="flex-1 py-3 bg-slate-700 rounded-xl text-sm font-bold text-white">- Prev</button>
        <button id="nextBtn" class="flex-1 py-3 bg-emerald-600 rounded-xl text-sm font-bold text-white">+ Next</button>
        <button id="resetBtn" class="py-3 px-3 bg-rose-600 rounded-xl text-sm font-bold text-white">Reset</button>
      </div>

      <button id="notifyBtn" class="w-full py-3 bg-sky-600 rounded-xl text-sm font-bold text-white no-print">🔔 Enable Turn Ring &amp; Alerts</button>
      <button id="cancelBtn" class="w-full py-3 bg-slate-800 rounded-xl border border-rose-500 text-sm font-bold text-rose-400 no-print">✖ Cancel Token</button>
    </div>`;

  const script = `
    const z = ($url.get('zone') || 'OPD-1').trim() || 'OPD-1';
    const tokKey = 'danphe_tok_' + $host + '_' + z.toLowerCase();
    let savedTok = parseInt(localStorage.getItem(tokKey) || sessionStorage.getItem(tokKey) || '0', 10);
    let myTokenInt = savedTok > 0 ? savedTok : null;
    let notifyOn = true;
    let notifiedTurn = false;
    let cancelled = false;
    let audioCtx = null;
    let ringReady = false;
    let ringTimers = [];

    function updateRingPill() {
      const pill = document.getElementById('ringPill');
      if (!pill) return;
      if (!notifyOn) {
        pill.textContent = '🔕 Turn Ring Muted';
        pill.style.color = '#94a3b8';
      } else if (ringReady) {
        pill.textContent = '🔊 Turn Ring READY';
        pill.style.color = '#34d399';
      } else {
        pill.textContent = '🔇 Tap here once to enable Turn Ring';
        pill.style.color = '#fcd34d';
      }
    }

    function unlockAudio() {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().then(() => {
            ringReady = audioCtx && audioCtx.state === 'running';
            updateRingPill();
          }).catch(() => {});
        } else {
          ringReady = audioCtx.state === 'running';
          updateRingPill();
        }
      } catch (e) {}
    }
    document.addEventListener('touchstart', unlockAudio, { passive: true });
    document.addEventListener('click', unlockAudio);

    function playSingleChime() {
      try {
        unlockAudio();
        if (!audioCtx) return;
        [660, 880, 1046, 1318].forEach((freq, idx) => {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          osc.type = 'triangle';
          osc.frequency.value = freq;
          const t0 = audioCtx.currentTime + idx * 0.14;
          gain.gain.setValueAtTime(0.28, t0);
          gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.36);
          osc.connect(gain);
          gain.connect(audioCtx.destination);
          osc.start(t0);
          osc.stop(t0 + 0.38);
        });
      } catch (e) {}
    }

    function showTurnNotification(tokLabel) {
      const title = 'Danphe Queue · Your Turn!';
      const opts = { body: 'Please proceed to ' + z + ' (' + tokLabel + ')', vibrate: [300, 120, 300], tag: 'danphe-turn-' + z };
      if ('serviceWorker' in navigator && window.Notification && Notification.permission === 'granted') {
        navigator.serviceWorker.ready.then(reg => {
          if (reg && reg.showNotification) return reg.showNotification(title, opts);
          new Notification(title, opts);
        }).catch(() => {
          try { new Notification(title, opts); } catch (e) {}
        });
      } else if (window.Notification && Notification.permission === 'granted') {
        try { new Notification(title, opts); } catch (e) {}
      }
    }

    function clearRingTimers() {
      while (ringTimers.length) clearTimeout(ringTimers.pop());
    }

    function playTurnChime() {
      clearRingTimers();
      playSingleChime();
      ringTimers.push(setTimeout(playSingleChime, 1300));
      ringTimers.push(setTimeout(playSingleChime, 2600));
      if (navigator.vibrate) navigator.vibrate([300, 120, 300, 120, 400]);
      showTurnNotification(document.getElementById('myTokenNum').textContent);
    }

    function issueFreshToken() {
      return sisoTx(61007, 1, z).then(txt => {
        const num = parseInt(String(txt || '').split('|')[0], 10) || 1;
        myTokenInt = num;
        localStorage.setItem(tokKey, String(num));
        sessionStorage.setItem(tokKey, String(num));
        document.getElementById('myTokenNum').textContent = 'T-' + String(num).padStart(3, '0');
      }).catch(() => {});
    }

    function parseNum(s) {
      const m = String(s || '').match(/(\\d+)/);
      return m ? parseInt(m[1], 10) : 0;
    }

    function updateQueueUi(servingInt, issuedInt) {
      if (cancelled) return;
      if (issuedInt === 0 && myTokenInt !== null && myTokenInt > 0 && $url.get('admin') !== '1') {
        localStorage.removeItem(tokKey);
        sessionStorage.removeItem(tokKey);
        myTokenInt = null;
        issueFreshToken();
        return;
      }
      const sInt = servingInt || 0;
      document.getElementById('nowServing').textContent = 'T-' + String(sInt).padStart(3, '0');
      const myFmt = myTokenInt ? ('T-' + String(myTokenInt).padStart(3, '0')) : 'T-000';
      document.getElementById('myTokenNum').textContent = myFmt;
      const ahead = myTokenInt !== null ? Math.max(0, myTokenInt - sInt) : 0;
      document.getElementById('ahead').textContent = ahead + (ahead === 1 ? ' person' : ' people');
      document.getElementById('waitTime').textContent = ahead > 0 ? ('~' + (ahead * 3) + ' minutes') : 'Your turn now!';
      const pct = (myTokenInt && myTokenInt > 0) ? Math.min(100, Math.max(5, Math.round((sInt / myTokenInt) * 100))) : 100;
      document.getElementById('progressFill').style.width = pct + '%';
      document.getElementById('progressText').textContent = 'Queue progress: ' + pct + '%';
      const alertEl = document.getElementById('turnAlert');
      if (myTokenInt !== null && sInt >= myTokenInt) {
        alertEl.style.display = 'flex';
        document.getElementById('turnAlertSub').textContent = 'Please proceed to ' + document.getElementById('zoneLabel').textContent + ' (' + myFmt + ')';
        document.getElementById('statusBanner').textContent = '🔔 Your Turn Now!';
        if (!notifiedTurn) {
          notifiedTurn = true;
          if (notifyOn) playTurnChime();
        }
      } else {
        notifiedTurn = false;
        clearRingTimers();
        alertEl.style.display = 'none';
        document.getElementById('statusBanner').textContent = '🔒 HTTPS Live · ' + $host;
      }
    }

    function pollQueue() {
      if (cancelled) return Promise.resolve();
      return fetch('/siso/rx?host=' + encodeURIComponent($host) + '&zone=' + encodeURIComponent(z) + '&regs=61001,61007,61005')
        .then(r => r.text())
        .then(txt => {
          document.getElementById('liveConnText').textContent = 'Auto-updating via HTTPS Cloud';
          document.getElementById('liveConnText').style.color = '#34d399';
          const map = {};
          txt.split('\\n').forEach(line => {
            if (!line) return;
            const p = line.split('|');
            map[p[0]] = { i: parseInt(p[1] || '0', 10) || 0, s: p.slice(2).join('|') };
          });
          if (map['61005'] && map['61005'].s) document.getElementById('zoneLabel').textContent = map['61005'].s;
          const sInt = map['61001'] ? (map['61001'].i || parseNum(map['61001'].s)) : 0;
          const iInt = map['61007'] ? (map['61007'].i || parseNum(map['61007'].s)) : 0;
          updateQueueUi(sInt, iInt);
        })
        .catch(() => {
          document.getElementById('liveConnText').textContent = 'Reconnecting...';
          document.getElementById('liveConnText').style.color = '#fbbf24';
        });
    }

    function enableRingAndNotif(testSound) {
      notifyOn = true;
      notifiedTurn = false;
      unlockAudio();
      if (window.Notification && Notification.permission === 'default') {
        try { Notification.requestPermission(); } catch (e) {}
      }
      const b = document.getElementById('notifyBtn');
      b.textContent = '🔔 Turn Ring & Alerts ON';
      b.style.background = '#059669';
      updateRingPill();
      if (testSound) playSingleChime();
    }

    document.getElementById('ringPill').onclick = () => enableRingAndNotif(true);
    document.getElementById('backBtn').onclick = () => history.back();
    document.getElementById('refreshBtn').onclick = () => pollQueue();
    document.getElementById('notifyBtn').onclick = () => {
      if (!notifyOn) {
        enableRingAndNotif(true);
        return;
      }
      if (!ringReady) {
        enableRingAndNotif(true);
        return;
      }
      notifyOn = false;
      clearRingTimers();
      const b = document.getElementById('notifyBtn');
      b.textContent = '🔕 Turn Ring Muted (Tap to Enable)';
      b.style.background = '#0284c7';
      updateRingPill();
    };
    document.getElementById('cancelBtn').onclick = () => {
      if (cancelled) return;
      const t = document.getElementById('myTokenNum').textContent;
      if (confirm('Cancel token ' + t + '?')) {
        cancelled = true;
        clearRingTimers();
        localStorage.removeItem(tokKey);
        sessionStorage.removeItem(tokKey);
        sisoTx(61006, 1, z + '|token|Cancelled ' + t);
        document.getElementById('statusBanner').textContent = '❌ Token Cancelled';
        document.getElementById('myTokenNum').textContent = 'CANCELLED';
        document.getElementById('cancelBtn').disabled = true;
        document.getElementById('notifyBtn').disabled = true;
      }
    };

    document.getElementById('prevBtn').onclick = () => sisoTx(61003, 1, z).then(pollQueue);
    document.getElementById('nextBtn').onclick = () => sisoTx(61002, 1, z).then(pollQueue);
    document.getElementById('resetBtn').onclick = () => sisoTx(61004, 1, z).then(pollQueue);

    document.getElementById('zoneLabel').textContent = z;
    document.getElementById('notifyBtn').textContent = '🔔 Turn Ring & Alerts ON';
    document.getElementById('notifyBtn').style.background = '#059669';
    updateRingPill();
    if ($url.get('admin') === '1') {
      document.getElementById('adminControls').style.display = 'flex';
      pollQueue();
    } else if (myTokenInt !== null) {
      pollQueue();
    } else {
      issueFreshToken().then(pollQueue);
    }
    setInterval(() => { if (!cancelled) pollQueue(); }, 1000);
  `;

  return wrapPage('Danphe · Queue Token', body, script, 420);
}

function renderNursePage() {
  const body = `
    <style>
      .nurse-wrap{min-height:92vh;display:flex;flex-direction:column;align-items:center;justify-content:space-between;gap:18px}
      .glass{background:rgba(15,23,42,0.72);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px)}
      .top-bar{width:100%;display:flex;align-items:center;justify-content:space-between}
      .pill{border-radius:9999px;padding:6px 12px;border:1px solid rgba(255,255,255,0.1);display:flex;align-items:center;gap:6px;font-size:11px;color:#cbd5e1}
      .pulse-dot{width:6px;height:6px;border-radius:9999px;background:#34d399}
      .call-btn{position:relative;width:210px;height:210px;border-radius:9999px;background:linear-gradient(180deg,#ef4444,#b91c1c);color:#fff;border:none;box-shadow:0 20px 60px -15px rgba(239,68,68,0.6);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;cursor:pointer}
      .call-btn:active{transform:scale(0.95)}
      .call-sent{opacity:0.65}
      .note-ta{width:100%;resize:none;border-radius:16px;border:1px solid rgba(255,255,255,0.12);padding:14px 16px;font-size:14px;color:#f1f5f9;outline:none}
      .status-box{display:none;width:100%;border-radius:16px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.35);padding:14px 16px;text-align:center;font-size:14px;font-weight:500;color:#6ee7b7}
      .quick-grid{width:100%;display:grid;grid-template-columns:1fr 1fr;gap:12px}
      .quick-btn{border-radius:16px;border:1px solid rgba(255,255,255,0.1);padding:16px;display:flex;flex-direction:column;align-items:flex-start;gap:8px;text-align:left;cursor:pointer}
    </style>
    <div class="nurse-wrap">
      <header class="top-bar">
        <div>
          <div style="font-size:15px;font-weight:700;color:#fff">Bedside Call (HTTPS)</div>
          <input id="zoneInput" type="text" placeholder="Ward / Bed No." style="margin-top:4px;padding:6px 10px;font-size:12px;color:#e2e8f0;background:rgba(15,23,42,0.85);border:1px solid rgba(56,189,248,0.4);border-radius:8px;width:180px;outline:none" />
        </div>
        <div class="glass pill"><span class="pulse-dot"></span><span>HTTPS</span></div>
      </header>

      <button id="callBtn" class="call-btn">
        <span style="font-size:48px">🔔</span>
        <span style="font-size:18px;font-weight:700">Call Nurse</span>
        <span style="font-size:12px;opacity:0.85">Tap to ring</span>
      </button>

      <div class="w-full">
        <textarea id="note" rows="2" maxlength="200" placeholder="Message to Nurse (optional)..." class="glass note-ta"></textarea>
        <button id="sendNoteBtn" style="margin-top:8px;width:100%;padding:12px;border-radius:14px;background:linear-gradient(135deg,#0ea5e9,#0284c7);color:#fff;font-size:14px;font-weight:700">Send Message →</button>
      </div>

      <div id="statusBox" class="status-box"><span id="statusText">✓ Request sent</span></div>

      <div class="quick-grid">
        <button class="quickBtn glass quick-btn" data-q="Need water"><span style="font-size:20px">💧</span><span style="font-size:14px;font-weight:600">Need water</span></button>
        <button class="quickBtn glass quick-btn" data-q="Medication"><span style="font-size:20px">💊</span><span style="font-size:14px;font-weight:600">Medication</span></button>
        <button class="quickBtn glass quick-btn" data-q="Bathroom help"><span style="font-size:20px">🚶</span><span style="font-size:14px;font-weight:600">Bathroom help</span></button>
        <button class="quickBtn glass quick-btn" data-q="Emergency Help"><span style="font-size:20px">🚨</span><span style="font-size:14px;font-weight:600;color:#fca5a5">Emergency</span></button>
      </div>
    </div>`;

  const script = `
    const zoneInput = document.getElementById('zoneInput');
    const initZone = $url.get('zone') || localStorage.getItem('danphe_nurse_zone') || 'Ward 1 · Bed 1';
    zoneInput.value = initZone;
    function getZone() {
      const v = (zoneInput.value || '').trim() || 'Ward 1 · Bed 1';
      localStorage.setItem('danphe_nurse_zone', v);
      return v.replace(/\\|/g, ' ');
    }
    const callBtn = document.getElementById('callBtn');
    const statusBox = document.getElementById('statusBox');
    const statusText = document.getElementById('statusText');
    const note = document.getElementById('note');
    function sendNurse(msgText, label) {
      const cleanMsg = (msgText || 'Call Nurse').replace(/\\|/g, ' ').trim();
      statusBox.style.display = 'block';
      statusText.textContent = 'Sending...';
      sisoTx(61006, 1, getZone() + '|nurse|' + cleanMsg)
        .then(() => { statusText.textContent = label || ('✓ Sent: ' + cleanMsg); })
        .catch(() => { statusText.textContent = '⚠ Connection error — tap again'; });
    }
    callBtn.onclick = () => {
      callBtn.classList.add('call-sent');
      const txt = note.value.trim();
      sendNurse(txt || 'Call Nurse', '✓ Request sent — nurse station alerted');
      if (txt) note.value = '';
      setTimeout(() => callBtn.classList.remove('call-sent'), 2000);
    };
    document.getElementById('sendNoteBtn').onclick = () => {
      const txt = note.value.trim();
      if (!txt) { note.focus(); return; }
      sendNurse(txt, '✓ Message sent: ' + txt);
      note.value = '';
    };
    document.querySelectorAll('.quickBtn').forEach(b => {
      b.onclick = () => sendNurse(b.getAttribute('data-q'), '✓ Sent: ' + b.getAttribute('data-q'));
    });
  `;
  return wrapPage('Danphe · Bedside Call', body, script, 440);
}

function renderBellPage() {
  const body = `
    <div class="w-full flex-col gap-3">
      <div class="p-6 bg-slate-800 rounded-2xl border-2 border-sky-500 flex-col items-center text-center gap-2">
        <span class="text-xs font-bold text-sky-400">SMART DEVICE (HTTPS)</span>
        <span id="zoneTxt" class="text-2xl font-black text-white">Device</span>
        <span id="msgTxt" class="text-sm font-bold text-emerald-400">Sending Bell...</span>
      </div>
    </div>`;
  const script = `
    const z = ($url.get('zone') || 'Device').replace(/\\|/g, ' ').trim();
    const m = ($url.get('msg') || 'Connected').replace(/\\|/g, ' ').trim();
    document.getElementById('zoneTxt').textContent = z;
    sisoTx(61006, 1, z + '|bell|' + m)
      .then(() => { document.getElementById('msgTxt').textContent = '🔔 Bell Sent (' + m + ')'; })
      .catch(() => { document.getElementById('msgTxt').textContent = '⚠ Connection failed'; });
  `;
  return wrapPage('Danphe · Bell', body, script, 400);
}

function renderQrPage() {
  const body = `
    <style>
      .glass{background:rgba(15,23,42,0.72);border:1px solid rgba(255,255,255,0.1);border-radius:20px;padding:18px}
      .lbl{display:block;font-size:11px;font-weight:700;color:#94a3b8;margin:10px 0 6px 2px;text-transform:uppercase;letter-spacing:0.6px}
      .inp{width:100%;padding:11px 13px;border-radius:12px;border:1px solid rgba(255,255,255,0.12);background:rgba(2,6,23,0.85);color:#f8fafc;font-size:14px;outline:none}
      .gen-btn{width:100%;margin-top:14px;padding:13px;border-radius:14px;background:linear-gradient(180deg,#0ea5e9,#0284c7);color:#fff;font-size:14px;font-weight:700}
      .sticker{background:#fff;color:#0f172a;border-radius:24px;padding:24px 20px;text-align:center;border:2px solid #e2e8f0;display:flex;flex-direction:column;align-items:center;gap:6px}
      .mode-badge{display:inline-block;padding:4px 12px;border-radius:9999px;background:#e0f2fe;color:#0369a1;font-size:11px;font-weight:800;letter-spacing:1px;text-transform:uppercase}
      .actions{display:grid;grid-template-columns:1fr 1fr;gap:12px}
      .act-btn{padding:13px;border-radius:14px;font-size:14px;font-weight:700;text-align:center;text-decoration:none;color:#fff}
    </style>
    <div class="flex-col gap-4">
      <div class="flex-row items-center justify-between no-print">
        <div>
          <div style="font-size:16px;font-weight:800;color:#fff">Danphe HTTPS QR Studio</div>
          <div style="font-size:12px;color:#94a3b8">Turn Ring + Push Alert · Works on 4G &amp; Wi-Fi</div>
        </div>
        <span style="font-size:11px;color:#34d399;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.35);padding:5px 10px;border-radius:9999px;font-weight:700">🔒 HTTPS</span>
      </div>

      <div class="glass no-print">
        <label class="lbl">Hospital Phone / Host ID</label>
        <input id="hostInp" list="hostList" class="inp" placeholder="e.g. DEV-xxxx or default" />
        <datalist id="hostList"></datalist>
        <label class="lbl">Page / Mode</label>
        <select id="modeSel" class="inp">
          <option value="token">TOKEN (Queue &amp; Turn Ring)</option>
          <option value="nurse">NURSE (Bedside Call Bell)</option>
          <option value="bell">BELL (Instant Smart Trigger)</option>
        </select>
        <label class="lbl">Zone / Counter / Bed</label>
        <input id="zoneInp" class="inp" value="OPD-1" placeholder="e.g. OPD-1 or Ward 3 Bed 12" />
        <label class="lbl">Label (Optional)</label>
        <input id="msgInp" class="inp" value="" placeholder="e.g. Take Token" />
        <button id="genBtn" class="gen-btn">Generate HTTPS QR Sticker</button>
      </div>

      <div class="sticker">
        <span id="qrModeLabel" class="mode-badge">TOKEN</span>
        <div id="qrTitle" style="font-size:22px;font-weight:900;color:#0f172a;margin-top:4px">OPD-1</div>
        <div id="qrBox" style="padding:10px;background:#fff;border-radius:16px"></div>
        <div style="font-size:12px;font-weight:700;color:#475569">Scan with Phone Camera</div>
        <div id="qrUrlText" style="font-size:10px;color:#64748b;word-break:break-all;max-width:290px"></div>
      </div>

      <div class="actions no-print">
        <a id="testLink" href="/token?zone=OPD-1" class="act-btn" style="background:linear-gradient(180deg,#10b981,#059669)">Open &amp; Test</a>
        <button onclick="window.print()" class="act-btn" style="background:linear-gradient(180deg,#6366f1,#4f46e5)">Print Sticker</button>
      </div>
    </div>`;

  const script = `
    async function refreshQr() {
      const host = (document.getElementById('hostInp').value || '').trim();
      const mode = document.getElementById('modeSel').value || 'token';
      const zone = (document.getElementById('zoneInp').value || '').trim() || 'OPD-1';
      const msg = (document.getElementById('msgInp').value || '').trim();
      let q = '?zone=' + encodeURIComponent(zone);
      if (host && host !== 'default') q += '&host=' + encodeURIComponent(host);
      if (msg) q += '&msg=' + encodeURIComponent(msg);
      const url = location.origin + '/' + encodeURIComponent(mode) + q;
      document.getElementById('qrModeLabel').textContent = mode.toUpperCase();
      document.getElementById('qrTitle').textContent = msg ? (zone + ' · ' + msg) : zone;
      document.getElementById('qrUrlText').textContent = url;
      document.getElementById('testLink').href = '/' + encodeURIComponent(mode) + q;
      const svg = await fetch('/siso/qr?url=' + encodeURIComponent(url)).then(r => r.text());
      document.getElementById('qrBox').innerHTML = svg;
    }

    fetch('/siso/hosts').then(r => r.text()).then(txt => {
      const dl = document.getElementById('hostList');
      const lines = txt.split('\\n').map(s => s.trim()).filter(Boolean);
      dl.innerHTML = lines.map(l => {
        const p = l.split('|');
        return '<option value="' + p[0] + '">' + (p[1] || p[0]) + '</option>';
      }).join('');
      const urlHost = ($url.get('host') || '').trim();
      if (urlHost) document.getElementById('hostInp').value = urlHost;
      else if (lines.length) document.getElementById('hostInp').value = lines[0].split('|')[0];
      else document.getElementById('hostInp').value = 'default';
      if ($url.get('mode')) document.getElementById('modeSel').value = $url.get('mode');
      if ($url.get('zone')) document.getElementById('zoneInp').value = $url.get('zone');
      if ($url.get('msg')) document.getElementById('msgInp').value = $url.get('msg');
      refreshQr();
    }).catch(() => refreshQr());

    document.getElementById('genBtn').onclick = refreshQr;
    document.getElementById('modeSel').onchange = refreshQr;
  `;
  return wrapPage('Danphe · QR Studio', body, script, 440);
}

const SW_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length > 0 && 'focus' in list[0]) return list[0].focus();
    return self.clients.openWindow('/token');
  }));
});
`;

function writeCorsText(res, code, contentType, body) {
  res.writeHead(code, {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function handleQrHttp(req, res, ctx) {
  pruneQrState();
  const { u, peers, logEvent, onHostEvent } = ctx;
  if (typeof onHostEvent === 'function') hostEventListener = onHostEvent;
  const p = u.pathname;

  if (req.method === 'OPTIONS' && p.startsWith('/siso/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return true;
  }

  if (p === '/sw.js') {
    writeCorsText(res, 200, 'application/javascript; charset=utf-8', SW_JS);
    return true;
  }
  if (p === '/token') {
    writeCorsText(res, 200, 'text/html; charset=utf-8', renderTokenPage());
    return true;
  }
  if (p === '/nurse') {
    writeCorsText(res, 200, 'text/html; charset=utf-8', renderNursePage());
    return true;
  }
  if (p === '/bell') {
    writeCorsText(res, 200, 'text/html; charset=utf-8', renderBellPage());
    return true;
  }
  if (p === '/qr') {
    writeCorsText(res, 200, 'text/html; charset=utf-8', renderQrPage());
    return true;
  }

  if (p === '/siso/pages') {
    writeCorsText(res, 200, 'text/plain; charset=utf-8', 'bell\nnurse\ntoken');
    return true;
  }

  if (p === '/siso/hosts') {
    const seen = new Set();
    const lines = [];
    for (const peer of peers.values()) {
      if (!seen.has(peer.id)) {
        seen.add(peer.id);
        lines.push(`${peer.id}|${peer.name || peer.id}|${peer.lanIp || ''}`);
      }
    }
    for (const q of queues.values()) {
      if (q.host !== 'default' && !seen.has(q.host)) {
        seen.add(q.host);
        lines.push(`${q.host}|${q.host}|`);
      }
    }
    writeCorsText(res, 200, 'text/plain; charset=utf-8', lines.join('\n'));
    return true;
  }

  if (p === '/siso/qr') {
    const targetUrl = u.searchParams.get('url') || 'https://danphe-relay-server.onrender.com/token?zone=OPD-1';
    const px = Math.min(480, Math.max(120, parseInt(u.searchParams.get('size') || '230', 10) || 230));
    writeCorsText(res, 200, 'image/svg+xml; charset=utf-8', toQrSvg(targetUrl, px));
    return true;
  }

  if (p === '/siso/rx') {
    const host = cleanHost(u.searchParams.get('host'));
    const zone = cleanZone(u.searchParams.get('zone'));
    const regs = String(u.searchParams.get('regs') || '61001,61007,61005')
      .split(',')
      .map(s => parseInt(s.trim(), 10))
      .filter(Boolean);
    const q = getOrCreateQueue(host, zone);
    const lines = regs.map(r => {
      if (r === 61001) return `${r}|${q.serving}|${padTok(q.serving)}`;
      if (r === 61007) return `${r}|${q.issued}|${padTok(q.issued)}`;
      if (r === 61005) return `${r}|0|${q.zone}`;
      return `${r}|0|`;
    });
    writeCorsText(res, 200, 'text/plain; charset=utf-8', lines.join('\n'));
    return true;
  }

  if (p === '/siso/tx') {
    const host = cleanHost(u.searchParams.get('host'));
    const reg = parseInt(u.searchParams.get('reg') || '0', 10) || 0;
    const val = parseInt(u.searchParams.get('val') || '1', 10) || 0;
    const str = (u.searchParams.get('str') || '').trim();
    const fromIp = getClientIp(req);
    let resp = 'OK';

    if (reg === 61007) {
      const z = cleanZone(str);
      const q = getOrCreateQueue(host, z);
      q.issued += 1;
      q.updatedAt = Date.now();
      pushHostEvent(host, `I|${q.zone}|${q.issued}|${q.serving}`);
      if (logEvent) logEvent(`TOKEN ISSUE ${host}/${q.zone} -> ${padTok(q.issued)}`);
      resp = `${q.issued}|${padTok(q.issued)}`;
    } else if (reg === 61002 || reg === 61003 || reg === 61004 || reg === 61008) {
      const z = cleanZone(str);
      const q = getOrCreateQueue(host, z);
      if (reg === 61002) q.serving += 1;
      else if (reg === 61003) q.serving = Math.max(0, q.serving - 1);
      else if (reg === 61004) { q.serving = 0; q.issued = 0; }
      else if (reg === 61008) q.serving = Math.max(0, val);
      q.updatedAt = Date.now();
      const tag = reg === 61004 ? 'R' : 'S';
      pushHostEvent(host, `${tag}|${q.zone}|${q.serving}|${q.issued}`);
      if (logEvent) logEvent(`TOKEN ${tag} ${host}/${q.zone} srv=${q.serving} iss=${q.issued}`);
      resp = `${q.serving}|${padTok(q.serving)}`;
    } else if (reg === 61006 && str.includes('|')) {
      const parts = str.split('|');
      const bz = cleanZone(parts[0], 'Device');
      const bm = (parts[1] || 'bell').replace(/\|/g, ' ').trim().toLowerCase() || 'bell';
      const bmsg = parts.slice(2).join(' ').replace(/\|/g, ' ').trim() || 'Alert';
      pushHostEvent(host, `B|${fromIp}|${bz}|${bm}|${bmsg}`);
      if (logEvent) logEvent(`CLOUD BELL ${host}/${bz} [${bm}] ${bmsg}`);
    }
    writeCorsText(res, 200, 'text/plain; charset=utf-8', resp);
    return true;
  }

  if (p === '/siso/sync') {
    const host = cleanHost(u.searchParams.get('host'));
    const zone = cleanZone(u.searchParams.get('zone'));
    const serving = parseInt(u.searchParams.get('serving') || '0', 10) || 0;
    const issued = parseInt(u.searchParams.get('issued') || '0', 10) || 0;
    const isReset = u.searchParams.get('reset') === '1';
    const q = getOrCreateQueue(host, zone);
    q.serving = Math.max(0, serving);
    q.issued = isReset ? Math.max(0, issued) : Math.max(q.issued, issued);
    q.updatedAt = Date.now();
    writeCorsText(res, 200, 'text/plain; charset=utf-8', `${q.serving}|${q.issued}`);
    return true;
  }

  if (p === '/siso/pull') {
    const out = drainHostEvents(u.searchParams.get('host'));
    writeCorsText(res, 200, 'text/plain; charset=utf-8', out.join('\n'));
    return true;
  }

  return false;
}

module.exports = { handleQrHttp, toQrSvg, drainHostEvents, syncQueueState };
