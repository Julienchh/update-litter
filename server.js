'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DPS, decodeFaults, TuyaV35Client } = require('./tuya');

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function initDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      weight_g INTEGER,
      duration_s INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_visits_ts ON visits(ts);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
  `);
  return db;
}

const FAULT_LABELS_FR = {
  motor_fault: 'Erreur moteur',
  program_fault: 'Erreur programme',
  g_sensor_fault: 'Erreur capteur de poids',
};

function validateCommand(body) {
  if (!body || typeof body !== 'object') throw new Error('Corps JSON invalide');
  const { action, value, confirm } = body;
  switch (action) {
    case 'clean': {
      const start = value === undefined ? true : Boolean(value);
      return { dps: { [DPS.CLEAN_NOW]: start }, label: start ? 'Nettoyage lancé' : 'Nettoyage arrêté' };
    }
    case 'empty': {
      const start = value === undefined ? true : Boolean(value);
      if (start && confirm !== true) throw new Error('Confirmation requise pour la vidange');
      return { dps: { [DPS.EMPTY_LITTER]: start }, label: start ? 'Vidange lancée' : 'Vidange arrêtée' };
    }
    case 'stop':
      return { dps: { [DPS.CLEAN_NOW]: false, [DPS.EMPTY_LITTER]: false }, label: 'Cycle arrêté' };
    case 'deodorize':
      return { dps: { [DPS.DEODORIZE]: value === undefined ? true : Boolean(value) }, label: 'Déodorant' };
    case 'auto_clean':
      if (typeof value !== 'boolean') throw new Error('Booléen attendu');
      return { dps: { [DPS.AUTO_CLEAN]: value }, label: `Auto ${value ? 'ON' : 'OFF'}` };
    case 'child_lock':
      if (typeof value !== 'boolean') throw new Error('Booléen attendu');
      return { dps: { [DPS.CHILD_LOCK]: value }, label: `Verrou enfant ${value ? 'ON' : 'OFF'}` };
    case 'ir_disabled':
      if (typeof value !== 'boolean') throw new Error('Booléen attendu');
      return { dps: { [DPS.IR_DISABLED]: value }, label: `Infrarouge ${value ? 'désactivé' : 'activé'}` };
    case 'wait_time': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 60) throw new Error('Temps d’attente : 0 à 60 min');
      return { dps: { [DPS.WAIT_TIME]: n }, label: `Attente ${n} min` };
    }
    case 'interval': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 60) throw new Error('Intervalle : 0 à 60 min');
      return { dps: { [DPS.CLEAN_INTERVAL]: n }, label: `Intervalle ${n} min` };
    }
    case 'bin_cal': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('Calibrage poubelle : 1 à 5');
      return { dps: { [DPS.BIN_CALIBRATION]: n }, label: `Calibrage poubelle ${n}` };
    }
    case 'sand_cal': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error('Calibrage sable : 1 à 5');
      return { dps: { [DPS.SAND_CALIBRATION]: n }, label: `Calibrage sable ${n}` };
    }
    default:
      throw new Error(`Action inconnue : ${String(action)}`);
  }
}

// Merges cat_weight (DP 6) and visit duration (DP 8) that Tuya may emit in separate pushes a few seconds apart.
class VisitDebouncer {
  constructor(delayMs, onVisit) {
    this.delayMs = delayMs;
    this.onVisit = onVisit;
    this._pending = null;
    this._timer = null;
  }

  ingest({ delta, prev, isPush }) {
    const hasWeight = Object.prototype.hasOwnProperty.call(delta, DPS.CAT_WEIGHT) && Number(delta[DPS.CAT_WEIGHT]) > 0;
    const hasDur = Object.prototype.hasOwnProperty.call(delta, DPS.VISIT_DURATION) && Number(delta[DPS.VISIT_DURATION]) > 0;
    const countIncreased =
      Object.prototype.hasOwnProperty.call(delta, DPS.VISITS_TODAY) &&
      Number(delta[DPS.VISITS_TODAY]) > Number(prev[DPS.VISITS_TODAY] || 0);

    // Only treat as a new visit on live pushes or when the daily counter actually incremented.
    if (!isPush && !countIncreased) return;
    if (!hasWeight && !hasDur && !countIncreased) return;

    if (!this._pending) this._pending = { ts: Date.now(), weight_g: null, duration_s: null };
    if (hasWeight) this._pending.weight_g = Number(delta[DPS.CAT_WEIGHT]);
    if (hasDur) this._pending.duration_s = Number(delta[DPS.VISIT_DURATION]);

    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush() {
    clearTimeout(this._timer);
    this._timer = null;
    if (!this._pending) return;
    const visit = this._pending;
    this._pending = null;
    this.onVisit(visit);
  }
}

async function sendTelegram(cfg, text) {
  if (!cfg.token || !cfg.chatId) return { sent: false, reason: 'not_configured' };
  const url = `https://api.telegram.org/bot${cfg.token}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: cfg.chatId, text }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Telegram HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return { sent: true };
}

function queryStats(db, days) {
  const safeDays = Math.max(1, Math.min(365, Number(days) || 30));
  const since = Date.now() - safeDays * 86400_000;

  const visits = db
    .prepare('SELECT id, ts, weight_g, duration_s FROM visits WHERE ts >= ? ORDER BY ts DESC LIMIT 500')
    .all(since);

  const lastVisit = db
    .prepare('SELECT id, ts, weight_g, duration_s FROM visits ORDER BY ts DESC LIMIT 1')
    .get() || null;

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayCount = db
    .prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?')
    .get(startOfToday.getTime()).n;

  const events = db
    .prepare('SELECT id, ts, kind, detail FROM events ORDER BY ts DESC LIMIT 30')
    .all();

  return { days: safeDays, todayCount, lastVisit, visits, events };
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108">
  <rect width="108" height="108" rx="24" fill="#4E5D6C"/>
  <rect x="23" y="72" width="62" height="13" rx="6.5" fill="#DDD9CE"/>
  <rect x="26" y="70" width="56" height="6" rx="3" fill="#F7F6F2"/>
  <circle cx="54" cy="52" r="26" fill="#FFFFFF"/>
  <circle cx="54" cy="55" r="16.5" fill="#CFCBC0"/>
  <path d="M40 65 C41 56 47 54 54 54 C61 54 67 56 68 65 A16.5 16.5 0 0 1 40 65 Z" fill="#1F2024"/>
  <path d="M42.5 47 Q40 34 43 33 Q46 32 52.5 40.5 Z" fill="#1F2024"/>
  <path d="M65.5 47 Q68 34 65 33 Q62 32 55.5 40.5 Z" fill="#1F2024"/>
  <path d="M44 44.5 Q42.8 37.5 44.3 36.8 Q46 36.4 49.5 41 Z" fill="#E89FA8"/>
  <path d="M64 44.5 Q65.2 37.5 63.7 36.8 Q62 36.4 58.5 41 Z" fill="#E89FA8"/>
  <ellipse cx="54" cy="50" rx="12.5" ry="11" fill="#1F2024"/>
  <circle cx="48.8" cy="49.5" r="3.2" fill="#FFFDF8"/>
  <circle cx="59.2" cy="49.5" r="3.2" fill="#FFFDF8"/>
  <circle cx="49.1" cy="49.7" r="2.2" fill="#1F2024"/>
  <circle cx="59.5" cy="49.7" r="2.2" fill="#1F2024"/>
  <circle cx="48.2" cy="48.5" r="0.9" fill="#FFFFFF"/>
  <circle cx="58.6" cy="48.5" r="0.9" fill="#FFFFFF"/>
  <path d="M52.5 52.8 Q54 52.3 55.5 52.8 Q54.8 54.6 54 54.6 Q53.2 54.6 52.5 52.8 Z" fill="#F0A3AD"/>
  <path d="M51.2 55.6 Q52.6 57.2 54 55.5 Q55.4 57.2 56.8 55.6" fill="none" stroke="#8C8E96" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>
  <ellipse cx="45" cy="69" rx="3.8" ry="2.6" fill="#1F2024"/>
  <ellipse cx="63" cy="69" rx="3.8" ry="2.6" fill="#1F2024"/>
</svg>`;

const MANIFEST_JSON = JSON.stringify({
  name: 'Update',
  short_name: 'Update',
  start_url: '/',
  display: 'standalone',
  background_color: '#F6F5F1',
  theme_color: '#F6F5F1',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
});

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        return reject(new Error('Payload trop grand'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('JSON invalide'));
      }
    });
    req.on('error', reject);
  });
}

function createServer({ client, db, telegram, indexHtmlPath }) {
  const sseClients = new Set();
  let initialized = false;
  let lastFaultBitmap = 0;

  const insertVisit = db.prepare('INSERT INTO visits (ts, weight_g, duration_s) VALUES (?, ?, ?)');
  const insertEvent = db.prepare('INSERT INTO events (ts, kind, detail) VALUES (?, ?, ?)');

  const logEvent = (kind, detail) => {
    insertEvent.run(Date.now(), kind, detail);
  };

  const getState = () => ({
    connected: client.connected,
    ip: client.ip,
    lastSeen: client.lastSeen,
    dps: client.dps,
    faults: decodeFaults(client.dps[DPS.FAULT]),
    telegramConfigured: Boolean(telegram.token && telegram.chatId),
  });

  const broadcast = (event, payload) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch { sseClients.delete(res); }
    }
  };

  const notify = (text) => {
    sendTelegram(telegram, text).catch((err) => console.error('[telegram]', err.message));
  };

  const visitDebouncer = new VisitDebouncer(5000, (visit) => {
    insertVisit.run(visit.ts, visit.weight_g, visit.duration_s);
    const kg = visit.weight_g ? `${(visit.weight_g / 1000).toFixed(2)} kg` : 'poids n/a';
    const dur = visit.duration_s ? `${visit.duration_s} s` : 'durée n/a';
    logEvent('visit', `${kg} • ${dur}`);
    broadcast('visit', visit);
    if (telegram.notifyVisits) {
      notify(`Update est passé à la litière : ${kg} (${dur})`);
    }
  });

  client.on('connected', (ip) => {
    console.log(`[tuya] Connecté à ${ip}`);
    broadcast('state', getState());
  });
  client.on('disconnected', (reason) => {
    console.log(`[tuya] Déconnecté (${reason})`);
    broadcast('state', getState());
  });
  client.on('discovered', (ip) => {
    console.log(`[tuya] Découvert sur ${ip}`);
  });

  client.on('dps', ({ dps, delta, prev, isPush }) => {
    const faultBitmap = Number(dps[DPS.FAULT]) || 0;
    if (!initialized) {
      initialized = true;
      lastFaultBitmap = faultBitmap;
    } else {
      visitDebouncer.ingest({ delta, prev, isPush });
      if (faultBitmap !== lastFaultBitmap) {
        const faults = decodeFaults(faultBitmap);
        if (faults.length) {
          const txt = faults.map((f) => FAULT_LABELS_FR[f] || f).join(', ');
          logEvent('fault', txt);
          notify(`Alerte litière d'Update : ${txt}`);
        } else if (lastFaultBitmap !== 0) {
          logEvent('fault_cleared', 'Retour à la normale');
          notify(`Litière d'Update : erreur résolue`);
        }
        lastFaultBitmap = faultBitmap;
      }
    }
    broadcast('state', getState());
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const sendJson = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };

    try {
      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(indexHtmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname === '/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
        return res.end(MANIFEST_JSON);
      }
      if (req.method === 'GET' && url.pathname === '/icon.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        return res.end(ICON_SVG);
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(200, getState());
      }
      if (req.method === 'GET' && url.pathname === '/api/stats') {
        return sendJson(200, queryStats(db, url.searchParams.get('days')));
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`);
        sseClients.add(res);
        // ponytail: single-process in-memory SSE set; fine for a home NAS (<50 clients), swap to Redis pubsub if scaled out.
        const keepalive = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { clearInterval(keepalive); }
        }, 25000);
        req.on('close', () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/command') {
        const body = await readJsonBody(req);
        const { dps, label } = validateCommand(body);
        client.setDps(dps);
        logEvent('command', label);
        return sendJson(200, { ok: true, sent: dps, label });
      }
      if (req.method === 'POST' && url.pathname === '/api/telegram/test') {
        const r = await sendTelegram(telegram, 'Litière d\'Update : notifications Telegram opérationnelles.');
        if (!r.sent) return sendJson(400, { ok: false, error: 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID non configurés' });
        return sendJson(200, { ok: true });
      }
      sendJson(404, { error: 'Not found' });
    } catch (err) {
      sendJson(400, { ok: false, error: err.message });
    }
  });

  server.on('close', () => {
    visitDebouncer.flush();
    for (const res of sseClients) res.end();
    sseClients.clear();
  });

  return server;
}

if (require.main === module) {
  loadEnv(path.join(__dirname, '.env'));

  const deviceId = process.env.DEVICE_ID || '';
  const localKey = process.env.LOCAL_KEY || '';
  const deviceIp = process.env.DEVICE_IP || '';
  const port = Number(process.env.PORT) || 3080;
  const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'litter.db');

  const telegram = {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    notifyVisits: (process.env.TELEGRAM_NOTIFY_VISITS || 'true').toLowerCase() !== 'false',
  };

  const db = initDb(dbPath);
  const client = new TuyaV35Client({ deviceId, localKey, ip: deviceIp });
  const server = createServer({
    client,
    db,
    telegram,
    indexHtmlPath: path.join(__dirname, 'public', 'index.html'),
  });

  client.start();
  server.listen(port, '0.0.0.0', () => {
    console.log(`[update] Interface prête sur http://0.0.0.0:${port}`);
  });

  const shutdown = () => {
    console.log('[update] Arrêt...');
    client.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { loadEnv, initDb, validateCommand, VisitDebouncer, queryStats, createServer };
