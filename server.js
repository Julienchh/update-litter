'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DPS, decodeFaults, TuyaV35Client } = require('./tuya');
const {
  SHORT_VISIT_MAX_S,
  LONG_VISIT_MIN_S,
  classifyVisit,
  formatDuration,
  formatWeight,
  formatVisitMessage,
  formatBagFullMessage,
  formatFaultMessage,
  formatFaultClearedMessage,
  formatTestMessage,
} = require('./messages');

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

const DEFAULT_CONFIG = {
  dnd_enabled: false,
  dnd_start: '23:00',
  dnd_end: '07:30',
  dnd_clean_morning: true,
  bag_limit: 15,
  bag_reset_ts: 0,
  health_alerts: true,
  alert_no_visit_h: 24,
  alert_burst_count: 4,
  alert_long_visit_s: 180,
};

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
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feedings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedings_ts ON feedings(ts);
  `);
  return db;
}

function getSetting(db, key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

function getConfig(db) {
  const cfg = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const v = getSetting(db, key, undefined);
    if (v !== undefined) cfg[key] = v;
  }
  return cfg;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function updateConfig(db, patch) {
  if (!patch || typeof patch !== 'object') throw new Error('Configuration invalide');
  const next = getConfig(db);
  if ('dnd_enabled' in patch) next.dnd_enabled = Boolean(patch.dnd_enabled);
  if ('dnd_clean_morning' in patch) next.dnd_clean_morning = Boolean(patch.dnd_clean_morning);
  if ('health_alerts' in patch) next.health_alerts = Boolean(patch.health_alerts);
  if ('dnd_start' in patch) {
    if (typeof patch.dnd_start !== 'string' || !HHMM_RE.test(patch.dnd_start)) throw new Error('Heure début invalide (HH:MM)');
    next.dnd_start = patch.dnd_start;
  }
  if ('dnd_end' in patch) {
    if (typeof patch.dnd_end !== 'string' || !HHMM_RE.test(patch.dnd_end)) throw new Error('Heure fin invalide (HH:MM)');
    next.dnd_end = patch.dnd_end;
  }
  if ('bag_limit' in patch) {
    const n = Number(patch.bag_limit);
    if (!Number.isInteger(n) || n < 3 || n > 100) throw new Error('Seuil sac : 3 à 100 passages');
    next.bag_limit = n;
  }
  if ('alert_no_visit_h' in patch) {
    const n = Number(patch.alert_no_visit_h);
    if (!Number.isInteger(n) || n < 6 || n > 72) throw new Error('Seuil absence : 6 à 72 h');
    next.alert_no_visit_h = n;
  }
  if ('alert_burst_count' in patch) {
    const n = Number(patch.alert_burst_count);
    if (!Number.isInteger(n) || n < 2 || n > 15) throw new Error('Seuil passages rapprochés : 2 à 15');
    next.alert_burst_count = n;
  }
  if ('alert_long_visit_s' in patch) {
    const n = Number(patch.alert_long_visit_s);
    if (!Number.isInteger(n) || n < 60 || n > 900) throw new Error('Seuil durée : 60 à 900 s');
    next.alert_long_visit_s = n;
  }
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    setSetting(db, key, next[key]);
  }
  return next;
}

function isTimeInRange(nowDate, startHHMM, endHHMM) {
  const toMin = (s) => {
    const [h, m] = s.split(':').map(Number);
    return h * 60 + m;
  };
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
  const s = toMin(startHHMM);
  const e = toMin(endHHMM);
  if (s === e) return false;
  return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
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
  const ids = String(cfg.chatId || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!cfg.token || !ids.length) return { sent: false, reason: 'not_configured' };
  const url = `https://api.telegram.org/bot${cfg.token}/sendMessage`;
  await Promise.all(
    ids.map(async (chat_id) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id, text }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Telegram HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
    }),
  );
  return { sent: true, count: ids.length };
}

const MIN_PLAUSIBLE_WEIGHT_G = 1500;
const MAX_PLAUSIBLE_WEIGHT_G = 15000;
const MAX_WEIGHT_DEVIATION_RATIO = 0.25;

function computeMedian(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function getWeightBaselineG(db) {
  const rows = db
    .prepare('SELECT weight_g FROM visits WHERE weight_g >= ? AND weight_g <= ? ORDER BY ts DESC LIMIT 200')
    .all(MIN_PLAUSIBLE_WEIGHT_G, MAX_PLAUSIBLE_WEIGHT_G);
  if (rows.length < 3) return null;
  return computeMedian(rows.map((r) => r.weight_g));
}

function getValidWeightRange(baselineG) {
  if (!baselineG) return [MIN_PLAUSIBLE_WEIGHT_G, MAX_PLAUSIBLE_WEIGHT_G];
  return [
    Math.max(MIN_PLAUSIBLE_WEIGHT_G, Math.round(baselineG * (1 - MAX_WEIGHT_DEVIATION_RATIO))),
    Math.min(MAX_PLAUSIBLE_WEIGHT_G, Math.round(baselineG * (1 + MAX_WEIGHT_DEVIATION_RATIO))),
  ];
}

function isWeightOutlier(weightG, baselineG) {
  const g = Number(weightG);
  if (!Number.isFinite(g) || g <= 0) return false;
  if (g < MIN_PLAUSIBLE_WEIGHT_G || g > MAX_PLAUSIBLE_WEIGHT_G) return true;
  if (baselineG && Math.abs(g - baselineG) / baselineG > MAX_WEIGHT_DEVIATION_RATIO) return true;
  return false;
}

const CORRELATION_WINDOW_MS = 12 * 3600_000;
const DELAY_BUCKETS = [
  { label: '< 30m', max: 30 },
  { label: '30m–1h', max: 60 },
  { label: '1–2h', max: 120 },
  { label: '2–4h', max: 240 },
  { label: '4–8h', max: 480 },
  { label: '8–12h', max: 721 },
];

function computeFeedingCorrelation(visitsDesc, feedingsDesc) {
  const visitsAsc = [...visitsDesc].reverse();
  const feedingsAsc = [...feedingsDesc].reverse();
  const sinceFeedingMap = new Map();

  if (feedingsAsc.length) {
    let fi = 0;
    for (const v of visitsAsc) {
      while (fi + 1 < feedingsAsc.length && feedingsAsc[fi + 1].ts <= v.ts) fi++;
      const f = feedingsAsc[fi];
      if (f.ts <= v.ts && v.ts - f.ts <= CORRELATION_WINDOW_MS) {
        sinceFeedingMap.set(v.id, Math.round((v.ts - f.ts) / 60_000));
      }
    }
  }

  const realVisitsAsc = visitsAsc.filter((v) => v.kind !== 'short');
  const delaysMin = [];
  let vi = 0;
  for (let i = 0; i < feedingsAsc.length; i++) {
    const f = feedingsAsc[i];
    const nextFeedTs = i + 1 < feedingsAsc.length ? feedingsAsc[i + 1].ts : Infinity;
    while (vi < realVisitsAsc.length && realVisitsAsc[vi].ts <= f.ts) vi++;
    if (vi < realVisitsAsc.length) {
      const v = realVisitsAsc[vi];
      if (v.ts < nextFeedTs && v.ts - f.ts <= CORRELATION_WINDOW_MS) {
        delaysMin.push(Math.round((v.ts - f.ts) / 60_000));
      }
    }
  }

  const buckets = DELAY_BUCKETS.map((b) => ({ label: b.label, count: 0 }));
  for (const m of delaysMin) {
    const idx = DELAY_BUCKETS.findIndex((b) => m < b.max);
    if (idx >= 0) buckets[idx].count++;
  }

  const avgDelayMin = delaysMin.length
    ? Math.round(delaysMin.reduce((a, b) => a + b, 0) / delaysMin.length)
    : null;
  const medianDelayMin = delaysMin.length ? Math.round(computeMedian(delaysMin)) : null;

  return {
    sampleCount: delaysMin.length,
    avgDelayMin,
    medianDelayMin,
    buckets,
    sinceFeedingMap,
  };
}

function evaluateVisitHealth(db, visit, cfg, now = Date.now()) {
  const alerts = [];
  if (!cfg.health_alerts) return alerts;

  // 1. Abnormally long visit
  if (visit.duration_s && visit.duration_s >= cfg.alert_long_visit_s) {
    alerts.push({
      key: null,
      text: `À surveiller : Update est restée vraiment longtemps dans la litière (${formatDuration(visit.duration_s)}).`,
    });
  }

  // 2. Frequent visits burst (>= N visits in last 2 hours)
  const twoHoursAgo = now - 2 * 3600_000;
  const recentCount = db.prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?').get(twoHoursAgo).n;
  const lastBurstAlert = getSetting(db, 'last_burst_alert_ts', 0);
  if (recentCount >= cfg.alert_burst_count && now - lastBurstAlert > 4 * 3600_000) {
    setSetting(db, 'last_burst_alert_ts', now);
    alerts.push({
      key: 'burst',
      text: `Petit point santé : Update est déjà passée ${recentCount} fois en moins de 2 h, à surveiller (gêne urinaire ou digestive ?).`,
    });
  }

  // 3. Rolling weight drift (7d avg vs prior 30d avg, >= 3 valid weighings in each window, >= 5% delta)
  const [minW, maxW] = getValidWeightRange(getWeightBaselineG(db));
  const sevenDaysAgo = now - 7 * 86400_000;
  const thirtySevenDaysAgo = now - 37 * 86400_000;
  const w7 = db
    .prepare('SELECT COUNT(*) AS n, AVG(weight_g) AS avg FROM visits WHERE weight_g BETWEEN ? AND ? AND ts >= ?')
    .get(minW, maxW, sevenDaysAgo);
  const wPrev = db
    .prepare('SELECT COUNT(*) AS n, AVG(weight_g) AS avg FROM visits WHERE weight_g BETWEEN ? AND ? AND ts >= ? AND ts < ?')
    .get(minW, maxW, thirtySevenDaysAgo, sevenDaysAgo);
  const lastWeightAlert = getSetting(db, 'last_weight_alert_ts', 0);
  if (w7.n >= 3 && wPrev.n >= 3 && wPrev.avg > 0 && now - lastWeightAlert > 7 * 86400_000) {
    const deltaPct = ((w7.avg - wPrev.avg) / wPrev.avg) * 100;
    if (Math.abs(deltaPct) >= 5) {
      setSetting(db, 'last_weight_alert_ts', now);
      const sign = deltaPct > 0 ? '+' : '';
      alerts.push({
        key: 'weight',
        text: `Petit point poids : Update tourne autour de ${formatWeight(w7.avg)} ces 7 derniers jours contre ${formatWeight(wPrev.avg)} avant (${sign}${deltaPct.toFixed(1)} %).`,
      });
    }
  }

  return alerts;
}

function queryStats(db, days, now = Date.now()) {
  const safeDays = Math.max(1, Math.min(365, Number(days) || 30));
  const since = now - safeDays * 86400_000;
  const cfg = getConfig(db);
  const baselineG = getWeightBaselineG(db);
  const [minW, maxW] = getValidWeightRange(baselineG);

  const rawVisits = db
    .prepare('SELECT id, ts, weight_g, duration_s FROM visits WHERE ts >= ? ORDER BY ts DESC LIMIT 500')
    .all(since);

  const rawFeedingsAll = db
    .prepare('SELECT id, ts FROM feedings WHERE ts >= ? ORDER BY ts DESC LIMIT 500')
    .all(since - CORRELATION_WINDOW_MS);
  const feedings = rawFeedingsAll.filter((f) => f.ts >= since);

  const lastVisit = db
    .prepare('SELECT id, ts, weight_g, duration_s FROM visits ORDER BY ts DESC LIMIT 1')
    .get() || null;

  const lastValidWeightRow = db
    .prepare('SELECT weight_g FROM visits WHERE weight_g BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1')
    .get(minW, maxW);

  const lastFeeding = db
    .prepare('SELECT id, ts FROM feedings ORDER BY ts DESC LIMIT 1')
    .get() || null;

  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayCount = db
    .prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?')
    .get(startOfToday.getTime()).n;
  const todayFeedings = db
    .prepare('SELECT COUNT(*) AS n FROM feedings WHERE ts >= ?')
    .get(startOfToday.getTime()).n;

  // Classify visits & flag weight outliers
  let outlierCount = 0;
  const hourly = new Array(24).fill(0);
  const hourlyFeedings = new Array(24).fill(0);
  let durSum = 0;
  let durCount = 0;

  const visits = rawVisits.map((v) => {
    const kind = classifyVisit(v.duration_s);
    const weightOutlier = isWeightOutlier(v.weight_g, baselineG);
    if (weightOutlier) outlierCount++;
    hourly[new Date(v.ts).getHours()]++;
    if (v.duration_s > 0) {
      durSum += v.duration_s;
      durCount++;
    }
    return { ...v, kind, weightOutlier, sinceFeedingMin: null };
  });

  for (const f of feedings) {
    hourlyFeedings[new Date(f.ts).getHours()]++;
  }

  const corr = computeFeedingCorrelation(visits, rawFeedingsAll);
  for (const v of visits) {
    if (corr.sinceFeedingMap.has(v.id)) v.sinceFeedingMin = corr.sinceFeedingMap.get(v.id);
  }

  // Rolling 7d vs prior 30d valid weight averages
  const sevenDaysAgo = now - 7 * 86400_000;
  const thirtySevenDaysAgo = now - 37 * 86400_000;
  const w7 = db
    .prepare('SELECT COUNT(*) AS n, AVG(weight_g) AS avg FROM visits WHERE weight_g BETWEEN ? AND ? AND ts >= ?')
    .get(minW, maxW, sevenDaysAgo);
  const wPrev = db
    .prepare('SELECT COUNT(*) AS n, AVG(weight_g) AS avg FROM visits WHERE weight_g BETWEEN ? AND ? AND ts >= ? AND ts < ?')
    .get(minW, maxW, thirtySevenDaysAgo, sevenDaysAgo);
  const avgWeight7d = w7.n > 0 ? Math.round(w7.avg) : null;
  const weightDeltaPct =
    w7.n >= 3 && wPrev.n >= 3 && wPrev.avg > 0
      ? Number((((w7.avg - wPrev.avg) / wPrev.avg) * 100).toFixed(1))
      : null;

  // Average visits per day over the last 14 days (or since first visit if newer)
  const firstVisit = db.prepare('SELECT MIN(ts) AS ts FROM visits').get();
  const fourteenDaysAgo = now - 14 * 86400_000;
  const v14 = db.prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?').get(fourteenDaysAgo).n;
  const activeDays = firstVisit && firstVisit.ts
    ? Math.max(1, Math.min(14, (now - firstVisit.ts) / 86400_000))
    : 1;
  const avgPerDay = v14 > 0 ? Number((v14 / activeDays).toFixed(1)) : 0;

  // Bag usage counter
  const bagUsed = db.prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?').get(cfg.bag_reset_ts || 0).n;
  const remaining = Math.max(0, cfg.bag_limit - bagUsed);
  const estDaysLeft = avgPerDay > 0 ? Number((remaining / avgPerDay).toFixed(1)) : null;

  // Health summary for UI
  const warnings = [];
  if (lastVisit && cfg.health_alerts) {
    const hoursSince = (now - lastVisit.ts) / 3600_000;
    if (hoursSince >= cfg.alert_no_visit_h) {
      warnings.push(`Aucun passage depuis ${Math.floor(hoursSince)} h`);
    }
  }
  if (weightDeltaPct !== null && Math.abs(weightDeltaPct) >= 5) {
    warnings.push(`Variation poids ${weightDeltaPct > 0 ? '+' : ''}${weightDeltaPct} % sur 7 j`);
  }

  const events = db
    .prepare('SELECT id, ts, kind, detail FROM events ORDER BY ts DESC LIMIT 30')
    .all();

  return {
    days: safeDays,
    todayCount,
    lastVisit: lastVisit ? { ...lastVisit, kind: classifyVisit(lastVisit.duration_s), weightOutlier: isWeightOutlier(lastVisit.weight_g, baselineG) } : null,
    lastValidWeight: lastValidWeightRow ? lastValidWeightRow.weight_g : null,
    outlierCount,
    thresholds: {
      shortMaxS: SHORT_VISIT_MAX_S,
      longMinS: LONG_VISIT_MIN_S,
      alertLongS: cfg.alert_long_visit_s,
    },
    avgWeight7d,
    weightDeltaPct,
    avgPerDay,
    avgDurationS: durCount > 0 ? Math.round(durSum / durCount) : null,
    hourly,
    hourlyFeedings,
    feedings,
    lastFeeding,
    todayFeedings,
    feedingCorrelation: {
      sampleCount: corr.sampleCount,
      avgDelayMin: corr.avgDelayMin,
      medianDelayMin: corr.medianDelayMin,
      buckets: corr.buckets,
    },
    bag: {
      used: bagUsed,
      limit: cfg.bag_limit,
      pct: Math.min(100, Math.round((bagUsed / cfg.bag_limit) * 100)),
      estDaysLeft,
      resetTs: cfg.bag_reset_ts || null,
    },
    health: {
      status: warnings.length ? 'watch' : 'ok',
      warnings,
    },
    visits,
    events,
  };
}

function buildVisitsCsv(db) {
  const baselineG = getWeightBaselineG(db);
  const rows = db
    .prepare('SELECT ts, weight_g, duration_s FROM visits ORDER BY ts DESC LIMIT 5000')
    .all();
  const lines = ['Date;Heure;Poids (kg);Duree (s)'];
  for (const r of rows) {
    const d = new Date(r.ts);
    const date = d.toLocaleDateString('fr-FR');
    const time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const kg = r.weight_g && !isWeightOutlier(r.weight_g, baselineG)
      ? (r.weight_g / 1000).toFixed(2).replace('.', ',')
      : '';
    const dur = r.duration_s != null ? String(r.duration_s) : '';
    lines.push(`${date};${time};${kg};${dur}`);
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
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
  const insertFeeding = db.prepare('INSERT INTO feedings (ts) VALUES (?)');
  const deleteFeeding = db.prepare('DELETE FROM feedings WHERE id = ?');

  const logEvent = (kind, detail) => {
    insertEvent.run(Date.now(), kind, detail);
  };

  const getState = () => ({
    connected: client.connected,
    ip: client.ip,
    lastSeen: client.lastSeen,
    dps: client.dps,
    faults: decodeFaults(client.dps[DPS.FAULT]),
    dndActive: Boolean(getSetting(db, 'dnd_active', false)),
    telegramConfigured: Boolean(telegram.token && telegram.chatId),
    config: getConfig(db),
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
    const outlier = isWeightOutlier(visit.weight_g, getWeightBaselineG(db));
    insertVisit.run(visit.ts, visit.weight_g, visit.duration_s);
    const kg = visit.weight_g
      ? `${(visit.weight_g / 1000).toFixed(2)} kg${outlier ? ' (aberrant)' : ''}`
      : 'poids n/a';
    const dur = visit.duration_s ? `${visit.duration_s} s` : 'durée n/a';
    logEvent('visit', `${kg} • ${dur}`);

    const cfg = getConfig(db);
    if (getSetting(db, 'dnd_active', false)) {
      setSetting(db, 'dnd_visits_during', Number(getSetting(db, 'dnd_visits_during', 0)) + 1);
    }

    if (telegram.notifyVisits) {
      notify(formatVisitMessage(outlier ? { ...visit, weight_g: null } : visit));
    }

    // Health checks
    for (const alert of evaluateVisitHealth(db, visit, cfg)) {
      logEvent('health', alert.text);
      notify(alert.text);
    }

    // Bag limit reminder (alert once per bag fill)
    const bagUsed = db.prepare('SELECT COUNT(*) AS n FROM visits WHERE ts >= ?').get(cfg.bag_reset_ts || 0).n;
    const lastBagAlert = getSetting(db, 'last_bag_alert_ts', 0);
    if (bagUsed >= cfg.bag_limit && lastBagAlert < (cfg.bag_reset_ts || 1)) {
      setSetting(db, 'last_bag_alert_ts', Date.now());
      logEvent('bag_full', `${bagUsed}/${cfg.bag_limit} passages`);
      notify(formatBagFullMessage(bagUsed, cfg.bag_limit));
    }

    broadcast('visit', visit);
  });

  // Periodic scheduler (1 min): Mode Nuit (DND) + absence-of-visit health check
  const runSchedulerTick = (nowDate = new Date()) => {
    const cfg = getConfig(db);
    const now = nowDate.getTime();

    // 1. Mode Nuit (DND)
    const shouldBeDnd = cfg.dnd_enabled && isTimeInRange(nowDate, cfg.dnd_start, cfg.dnd_end);
    const wasDnd = Boolean(getSetting(db, 'dnd_active', false));

    if (shouldBeDnd && !wasDnd && client.connected) {
      const prevAuto = Boolean(client.dps[DPS.AUTO_CLEAN]);
      setSetting(db, 'dnd_prev_auto', prevAuto);
      setSetting(db, 'dnd_visits_during', 0);
      setSetting(db, 'dnd_active', true);
      if (prevAuto) {
        try { client.setDps({ [DPS.AUTO_CLEAN]: false }); } catch {}
      }
      logEvent('dnd', `Mode nuit activé (${cfg.dnd_start}–${cfg.dnd_end})`);
      broadcast('state', getState());
    } else if (!shouldBeDnd && wasDnd && client.connected) {
      const prevAuto = Boolean(getSetting(db, 'dnd_prev_auto', true));
      const nightVisits = Number(getSetting(db, 'dnd_visits_during', 0));
      setSetting(db, 'dnd_active', false);
      setSetting(db, 'dnd_visits_during', 0);
      if (prevAuto) {
        try { client.setDps({ [DPS.AUTO_CLEAN]: true }); } catch {}
      }
      if (cfg.dnd_clean_morning && nightVisits > 0) {
        setTimeout(() => {
          if (client.connected) {
            try { client.setDps({ [DPS.CLEAN_NOW]: true }); } catch {}
          }
        }, 3000);
        logEvent('dnd', `Fin mode nuit (${nightVisits} passage(s), nettoyage lancé)`);
      } else {
        logEvent('dnd', 'Fin mode nuit');
      }
      broadcast('state', getState());
    }

    // 2. Absence of visit health alert (only once at least 1 visit exists in DB)
    if (cfg.health_alerts) {
      const last = db.prepare('SELECT ts FROM visits ORDER BY ts DESC LIMIT 1').get();
      if (last) {
        const hoursSince = (now - last.ts) / 3600_000;
        const lastAlert = getSetting(db, 'last_no_visit_alert_ts', 0);
        if (hoursSince >= cfg.alert_no_visit_h && now - lastAlert > 12 * 3600_000) {
          setSetting(db, 'last_no_visit_alert_ts', now);
          const msg = `Bizarre, Update n'est pas passée à la litière depuis ${Math.floor(hoursSince)} h. Tout va bien ?`;
          logEvent('health', msg);
          notify(msg);
        }
      }
    }
  };

  const schedulerTimer = setInterval(() => runSchedulerTick(), 60_000);
  schedulerTimer.unref();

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
          notify(formatFaultMessage(txt));
        } else if (lastFaultBitmap !== 0) {
          logEvent('fault_cleared', 'Retour à la normale');
          notify(formatFaultClearedMessage());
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
      if (req.method === 'GET' && url.pathname === '/api/export.csv') {
        const csv = buildVisitsCsv(db);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="update-historique.csv"',
          'Cache-Control': 'no-store',
        });
        return res.end(csv);
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return sendJson(200, getConfig(db));
      }
      if (req.method === 'POST' && url.pathname === '/api/config') {
        const body = await readJsonBody(req);
        const cfg = updateConfig(db, body);
        runSchedulerTick();
        broadcast('state', getState());
        return sendJson(200, { ok: true, config: cfg });
      }
      if (req.method === 'POST' && url.pathname === '/api/bag/reset') {
        const now = Date.now();
        setSetting(db, 'bag_reset_ts', now);
        logEvent('bag_reset', 'Sac poubelle changé');
        broadcast('visit', { bagReset: true });
        return sendJson(200, { ok: true, resetTs: now });
      }
      if (req.method === 'POST' && url.pathname === '/api/feedings') {
        const body = await readJsonBody(req);
        const ts = body && body.ts != null ? Number(body.ts) : Date.now();
        if (!Number.isFinite(ts) || ts <= 0) throw new Error('Horodatage repas invalide');
        const info = insertFeeding.run(Math.round(ts));
        const id = Number(info.lastInsertRowid);
        logEvent('feeding', 'Repas donné');
        broadcast('visit', { feedingId: id, ts: Math.round(ts) });
        return sendJson(200, { ok: true, id, ts: Math.round(ts) });
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/feedings/')) {
        const id = Number(url.pathname.slice('/api/feedings/'.length));
        if (!Number.isInteger(id) || id <= 0) throw new Error('Identifiant repas invalide');
        const info = deleteFeeding.run(id);
        broadcast('visit', { feedingDeleted: id });
        return sendJson(200, { ok: true, deleted: Number(info.changes) > 0 });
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
        const r = await sendTelegram(telegram, formatTestMessage());
        if (!r.sent) return sendJson(400, { ok: false, error: 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID non configurés' });
        return sendJson(200, { ok: true });
      }
      sendJson(404, { error: 'Not found' });
    } catch (err) {
      sendJson(400, { ok: false, error: err.message });
    }
  });

  server.runSchedulerTick = runSchedulerTick;

  server.on('close', () => {
    clearInterval(schedulerTimer);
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

module.exports = {
  loadEnv,
  initDb,
  getConfig,
  updateConfig,
  isTimeInRange,
  validateCommand,
  VisitDebouncer,
  computeMedian,
  getWeightBaselineG,
  getValidWeightRange,
  isWeightOutlier,
  computeFeedingCorrelation,
  evaluateVisitHealth,
  queryStats,
  buildVisitsCsv,
  createServer,
};
