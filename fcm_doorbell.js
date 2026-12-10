/**
 * fcm_doorbell.js
 * Zero-dependency Firebase Cloud Messaging (FCM HTTP v1) Doorbell for TitanServerBus.
 * Uses Node.js built-in crypto (RS256 JWT) + https to wake Dozed Android devices.
 * Credentials are loaded from Render env/secret or gitignored local service-account.json.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const TOKENS_FILE = path.join(__dirname, '.fcm_tokens.json');
const OAUTH_AUD = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function base64Url(input) {
  const b = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return b.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function loadServiceAccount() {
  try {
    if (process.env.FCM_SERVICE_ACCOUNT_B64) {
      const raw = Buffer.from(process.env.FCM_SERVICE_ACCOUNT_B64.trim(), 'base64').toString('utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
    }
  } catch (_) {}
  try {
    if (process.env.FCM_SERVICE_ACCOUNT_JSON) {
      const parsed = JSON.parse(process.env.FCM_SERVICE_ACCOUNT_JSON.trim());
      if (parsed && parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
    }
  } catch (_) {}
  if (process.env.FCM_PROJECT_ID && process.env.FCM_CLIENT_EMAIL && process.env.FCM_PRIVATE_KEY) {
    return {
      project_id: process.env.FCM_PROJECT_ID.trim(),
      client_email: process.env.FCM_CLIENT_EMAIL.trim(),
      private_key: process.env.FCM_PRIVATE_KEY.replace(/\\n/g, '\n')
    };
  }
  const paths = ['/etc/secrets/service-account.json', path.join(__dirname, 'service-account.json')];
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && parsed.project_id && parsed.client_email && parsed.private_key) return parsed;
      }
    } catch (_) {}
  }
  return null;
}

function httpsPostFormOrJson(urlStr, headers, bodyStr, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(bodyStr) },
        timeout: timeoutMs
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
      }
    );
    req.on('timeout', () => { req.destroy(new Error('HTTPS timeout')); });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

class FcmDoorbell {
  constructor(logFn = () => {}) {
    this.logEvent = logFn;
    this.creds = loadServiceAccount();
    this.tokens = new Map();
    this.accessToken = '';
    this.tokenExpiryMs = 0;
    this.tokenInflight = null;
    this.lastPushByKey = new Map();
    this.lastCallPushAt = new Map();
    this.stats = { sent: 0, failed: 0 };
    this._loadTokensDisk();
  }

  isConfigured() {
    return Boolean(this.creds && this.creds.project_id && this.creds.client_email && this.creds.private_key);
  }

  _loadTokensDisk() {
    try {
      if (!fs.existsSync(TOKENS_FILE)) return;
      const obj = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (k && typeof v === 'string' && v.length > 20) this.tokens.set(k, v);
        }
      }
    } catch (_) {}
  }

  _saveTokensDisk() {
    try {
      const obj = {};
      for (const [k, v] of this.tokens.entries()) obj[k] = v;
      fs.writeFileSync(TOKENS_FILE, JSON.stringify(obj), 'utf8');
    } catch (_) {}
  }

  registerToken(devId, fcmToken) {
    const id = String(devId || '').trim();
    const tok = String(fcmToken || '').trim();
    if (!id || tok.length < 20) return false;
    if (this.tokens.get(id) === tok) return false;
    this.tokens.set(id, tok);
    this._saveTokensDisk();
    this.logEvent(`FCM registered ${id} (${this.tokens.size} total)`);
    return true;
  }

  hadRecentCallPush(devId, windowMs = 60000) {
    const ts = this.lastCallPushAt.get(devId) || 0;
    return Date.now() - ts <= windowMs;
  }

  async getAccessToken() {
    if (!this.isConfigured()) throw new Error('FCM credentials missing');
    const now = Date.now();
    if (this.accessToken && now < this.tokenExpiryMs - 120000) return this.accessToken;
    if (this.tokenInflight) return this.tokenInflight;

    this.tokenInflight = (async () => {
      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + 3600;
      const hdr = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
      const claim = base64Url(JSON.stringify({
        iss: this.creds.client_email,
        scope: FCM_SCOPE,
        aud: OAUTH_AUD,
        iat,
        exp
      }));
      const unsigned = `${hdr}.${claim}`;
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(unsigned);
      signer.end();
      const sig = base64Url(signer.sign(this.creds.private_key));
      const jwt = `${unsigned}.${sig}`;
      const form = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`;
      const res = await httpsPostFormOrJson(OAUTH_AUD, {
        'Content-Type': 'application/x-www-form-urlencoded'
      }, form);
      const parsed = JSON.parse(res.body || '{}');
      if (res.status !== 200 || !parsed.access_token) {
        throw new Error(`OAuth failed (${res.status}): ${res.body}`);
      }
      this.accessToken = parsed.access_token;
      this.tokenExpiryMs = Date.now() + ((parsed.expires_in || 3600) * 1000);
      return this.accessToken;
    })();

    try {
      return await this.tokenInflight;
    } finally {
      this.tokenInflight = null;
    }
  }

  async sendDoorbell(devId, payload) {
    if (!this.isConfigured()) return { ok: false, reason: 'not_configured' };
    const token = this.tokens.get(devId);
    if (!token) return { ok: false, reason: 'no_token' };

    const kind = String(payload.kind || 'SIG');
    const gate = payload.gate || 0;
    const isEnd = gate === 9;
    const isCall = gate === 1;
    const now = Date.now();
    const throttleKey = `${devId}|${gate}`;
    if (!isEnd) {
      const prev = this.lastPushByKey.get(throttleKey) || 0;
      if (now - prev < 1800) return { ok: true, throttled: true };
    }
    this.lastPushByKey.set(throttleKey, now);
    if (isCall) this.lastCallPushAt.set(devId, now);

    try {
      const accessToken = await this.getAccessToken();
      const msgBody = JSON.stringify({
        message: {
          token,
          android: {
            priority: 'high',
            ttl: isCall ? '20s' : '120s'
          },
          data: {
            kind,
            gate: String(gate),
            fromIp: String(payload.fromIp || ''),
            fromDev: String(payload.fromDev || ''),
            wire: String(payload.wire || ''),
            ts: String(now)
          }
        }
      });
      const fcmUrl = `https://fcm.googleapis.com/v1/projects/${this.creds.project_id}/messages:send`;
      const res = await httpsPostFormOrJson(fcmUrl, {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`
      }, msgBody);

      if (res.status >= 200 && res.status < 300) {
        this.stats.sent++;
        this.logEvent(`FCM push OK -> ${devId} (gate=${gate})`);
        return { ok: true };
      }
      this.stats.failed++;
      if (res.status === 404 || res.body.includes('UNREGISTERED') || res.body.includes('INVALID_ARGUMENT')) {
        this.tokens.delete(devId);
        this._saveTokensDisk();
        this.logEvent(`FCM token pruned for ${devId}`);
      } else {
        this.logEvent(`FCM push err (${res.status}) -> ${devId}`);
      }
      return { ok: false, status: res.status, body: res.body };
    } catch (e) {
      this.stats.failed++;
      this.logEvent(`FCM error -> ${devId}: ${e.message}`);
      return { ok: false, reason: e.message };
    }
  }
}

module.exports = { FcmDoorbell };
