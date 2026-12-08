'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { CMD, DPS, decodeFaults, pack6699, unpack6699Stream, parseJsonPayload } = require('./tuya');
const {
  SHORT_VISIT_MAX_S,
  LONG_VISIT_MIN_S,
  VISIT_POOLS,
  formatDuration,
  formatWeight,
  classifyVisit,
  formatVisitMessage,
  formatBagFullMessage,
  formatFaultMessage,
  formatFaultClearedMessage,
  formatTestMessage,
} = require('./messages');
const {
  loadEnv,
  initDb,
  getConfig,
  updateConfig,
  isTimeInRange,
  validateCommand,
  VisitDebouncer,
  getWeightBaselineG,
  isWeightOutlier,
  evaluateVisitHealth,
  queryStats,
  buildVisitsCsv,
  createServer,
} = require('./server');

async function main() {
  // 1. Tuya v3.5 AES-GCM framing + TCP fragmentation & multi-frame stream
  const key = crypto.randomBytes(16);
  const f1 = pack6699(1, CMD.DP_QUERY_NEW, Buffer.from('\x00\x00\x00\x00{"dps":{"105":true}}'), key);
  const f2 = pack6699(2, CMD.STATUS, Buffer.from('\x00\x00\x00\x003.5\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00{"dps":{"6":4250}}'), key);
  const combined = Buffer.concat([f1, f2]);
  const partA = combined.subarray(0, f1.length + 10);
  const partB = combined.subarray(f1.length + 10);

  const r1 = unpack6699Stream(partA, key);
  assert.equal(r1.frames.length, 1);
  assert.deepEqual(parseJsonPayload(r1.frames[0].plain), { dps: { '105': true } });
  const r2 = unpack6699Stream(Buffer.concat([r1.remainder, partB]), key);
  assert.equal(r2.frames.length, 1);
  assert.equal(r2.remainder.length, 0);
  assert.deepEqual(parseJsonPayload(r2.frames[0].plain), { dps: { '6': 4250 } });

  // 2. Fault bitmap decoding
  assert.deepEqual(decodeFaults(0), []);
  assert.deepEqual(decodeFaults(1), ['motor_fault']);
  assert.deepEqual(decodeFaults(5), ['motor_fault', 'g_sensor_fault']);
  assert.deepEqual(decodeFaults(7), ['motor_fault', 'program_fault', 'g_sensor_fault']);

  // 3. Command validation (trust boundaries)
  assert.deepEqual(validateCommand({ action: 'clean' }).dps, { [DPS.CLEAN_NOW]: true });
  assert.deepEqual(validateCommand({ action: 'clean', value: false }).dps, { [DPS.CLEAN_NOW]: false });
  assert.throws(() => validateCommand({ action: 'empty' }), /Confirmation/);
  assert.deepEqual(validateCommand({ action: 'empty', confirm: true }).dps, { [DPS.EMPTY_LITTER]: true });
  assert.deepEqual(validateCommand({ action: 'empty', value: false }).dps, { [DPS.EMPTY_LITTER]: false });
  assert.deepEqual(validateCommand({ action: 'stop' }).dps, { [DPS.CLEAN_NOW]: false, [DPS.EMPTY_LITTER]: false });
  assert.throws(() => validateCommand({ action: 'wait_time', value: 99 }), /0 à 60/);
  assert.throws(() => validateCommand({ action: 'bin_cal', value: 0 }), /1 à 5/);
  assert.throws(() => validateCommand({ action: 'unknown' }), /inconnue/);

  // 4. Overnight & daytime DND time range checks
  assert.equal(isTimeInRange(new Date(2026, 0, 1, 23, 30), '23:00', '07:30'), true);
  assert.equal(isTimeInRange(new Date(2026, 0, 2, 3, 15), '23:00', '07:30'), true);
  assert.equal(isTimeInRange(new Date(2026, 0, 2, 7, 30), '23:00', '07:30'), false);
  assert.equal(isTimeInRange(new Date(2026, 0, 2, 14, 0), '23:00', '07:30'), false);
  assert.equal(isTimeInRange(new Date(2026, 0, 2, 14, 30), '14:00', '16:00'), true);

  // 5. .env parser preserves internal single quotes in unquoted Tuya keys
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-litter-test-'));
  const envFile = path.join(tmpDir, '.env');
  fs.writeFileSync(envFile, "TEST_KEY_QUOTE=AbCdEf>1234?'Xy/\nTEST_QUOTED=\"hello\"\n");
  delete process.env.TEST_KEY_QUOTE;
  delete process.env.TEST_QUOTED;
  loadEnv(envFile);
  assert.equal(process.env.TEST_KEY_QUOTE, "AbCdEf>1234?'Xy/");
  assert.equal(process.env.TEST_QUOTED, 'hello');

  // 6. VisitDebouncer merges weight & duration pushed separately
  const recorded = [];
  const deb = new VisitDebouncer(20, (v) => recorded.push(v));
  deb.ingest({ delta: { [DPS.CAT_WEIGHT]: 4300 }, prev: {}, isPush: true });
  deb.ingest({ delta: { [DPS.VISIT_DURATION]: 42 }, prev: {}, isPush: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].weight_g, 4300);
  assert.equal(recorded[0].duration_s, 42);

  // 7. Health alerts (long visit, burst, weight drift) + CSV export
  const db = initDb(path.join(tmpDir, 'test.db'));
  const now = Date.now();
  const ins = db.prepare('INSERT INTO visits (ts, weight_g, duration_s) VALUES (?, ?, ?)');
  // 3 baseline weighings 15 days ago (~4.50 kg)
  ins.run(now - 15 * 86400_000, 4500, 40);
  ins.run(now - 14 * 86400_000, 4520, 35);
  ins.run(now - 13 * 86400_000, 4480, 45);
  // 4 recent weighings in last 1 hour (~4.00 kg -> -11% drift + burst >= 4)
  ins.run(now - 50 * 60_000, 4000, 30);
  ins.run(now - 35 * 60_000, 4020, 30);
  ins.run(now - 20 * 60_000, 3980, 30);
  ins.run(now - 5 * 60_000, 4000, 210);

  const cfg = getConfig(db);
  const alerts = evaluateVisitHealth(db, { ts: now, weight_g: 4000, duration_s: 210 }, cfg, now);
  assert.equal(alerts.length, 3); // long visit + burst + weight drift
  const csv = buildVisitsCsv(db);
  assert.ok(csv.includes('Date;Heure;Poids (kg);Duree (s)'));
  assert.ok(csv.includes('4,00;210'));

  // 8. Config validation, DND scheduler & HTTP API integration
  assert.throws(() => updateConfig(db, { dnd_start: '99:99' }), /Heure début/);
  assert.throws(() => updateConfig(db, { bag_limit: 1 }), /Seuil sac/);
  updateConfig(db, { dnd_enabled: true, dnd_start: '23:00', dnd_end: '07:30', bag_limit: 10 });

  class FakeClient extends EventEmitter {
    constructor() {
      super();
      this.connected = true;
      this.ip = '127.0.0.1';
      this.lastSeen = Date.now();
      this.dps = { '22': 0, '105': true, '117': 3, '118': 15, '124': 3, '125': 3 };
      this.sent = [];
    }
    setDps(d) {
      this.sent.push(d);
      Object.assign(this.dps, d);
    }
  }
  const client = new FakeClient();
  const server = createServer({
    client,
    db,
    telegram: { token: '', chatId: '', notifyVisits: false },
    indexHtmlPath: path.join(__dirname, 'public', 'index.html'),
  });

  // Trigger DND enter at 23:15 -> disables AUTO (105)
  server.runSchedulerTick(new Date(2026, 0, 1, 23, 15));
  assert.equal(client.dps[DPS.AUTO_CLEAN], false);
  // Exit DND at 07:45 -> restores AUTO (105)
  server.runSchedulerTick(new Date(2026, 0, 2, 7, 45));
  assert.equal(client.dps[DPS.AUTO_CLEAN], true);

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const stateRes = await (await fetch(`${base}/api/state`)).json();
  assert.equal(stateRes.connected, true);
  assert.equal(stateRes.config.bag_limit, 10);

  const resetRes = await (await fetch(`${base}/api/bag/reset`, { method: 'POST' })).json();
  assert.equal(resetRes.ok, true);
  const statsAfterReset = await (await fetch(`${base}/api/stats?days=30`)).json();
  assert.equal(statsAfterReset.bag.used, 0);
  assert.equal(statsAfterReset.hourly.length, 24);
  assert.ok(statsAfterReset.health.warnings.some((w) => w.includes('Variation poids')));

  const csvRes = await fetch(`${base}/api/export.csv`);
  assert.equal(csvRes.status, 200);
  assert.ok((await csvRes.text()).includes('Date;Heure;Poids (kg);Duree (s)'));

  const badEmpty = await fetch(`${base}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'empty' }),
  });
  assert.equal(badEmpty.status, 400);

  // 9. Natural randomized Telegram messages & visit classification
  assert.equal(formatDuration(12), '12 sec');
  assert.equal(formatDuration(60), '1 min');
  assert.equal(formatDuration(65), '1 min 05');
  assert.equal(formatDuration(0), null);
  assert.equal(formatWeight(4250), '4,25 kg');
  assert.equal(formatWeight(null), null);

  assert.equal(classifyVisit(10), 'short');
  assert.equal(classifyVisit(SHORT_VISIT_MAX_S), 'short');
  assert.equal(classifyVisit(SHORT_VISIT_MAX_S + 1), 'normal');
  assert.equal(classifyVisit(LONG_VISIT_MIN_S - 1), 'normal');
  assert.equal(classifyVisit(LONG_VISIT_MIN_S), 'long');
  assert.equal(classifyVisit(null), 'unknown');

  const cases = [
    { duration_s: 9, weight_g: 4250 },
    { duration_s: 9, weight_g: null },
    { duration_s: 45, weight_g: 4250 },
    { duration_s: 45, weight_g: null },
    { duration_s: 145, weight_g: 4250 },
    { duration_s: 145, weight_g: null },
    { duration_s: null, weight_g: 4250 },
    { duration_s: null, weight_g: null },
  ];
  for (const sample of cases) {
    for (let i = 0; i < 30; i++) {
      const msg = formatVisitMessage(sample);
      assert.ok(msg.length > 10);
      assert.ok(!/\{|\}|null|undefined/.test(msg), `Invalid visit message: ${msg}`);
    }
  }
  // Never repeats the exact same template back-to-back even with identical rng output
  const firstShort = formatVisitMessage({ duration_s: 12, weight_g: 4200 }, () => 0);
  const secondShort = formatVisitMessage({ duration_s: 12, weight_g: 4200 }, () => 0);
  assert.notEqual(firstShort, secondShort);
  assert.ok(VISIT_POOLS.short.length >= 10);
  assert.ok(VISIT_POOLS.normal.length >= 10);
  assert.ok(VISIT_POOLS.long.length >= 8);

  const bagMsg = formatBagFullMessage(15, 15);
  assert.ok(bagMsg.includes('15') && !/\{|\}/.test(bagMsg));
  const faultMsg = formatFaultMessage('Erreur moteur');
  assert.ok(faultMsg.includes('Erreur moteur') && !/\{|\}/.test(faultMsg));
  assert.ok(formatFaultClearedMessage().length > 10);
  assert.ok(formatTestMessage().length > 10);

  // 10. Weight outlier filtering, visit duration categories & feeding correlation API
  // Insert a normal visit (45s) at -40m so feeding correlation has a real visit > SHORT_VISIT_MAX_S
  ins.run(now - 40 * 60_000, 4010, SHORT_VISIT_MAX_S + 15);
  // Insert a 1.00 kg paw-tap (short visit) right after the valid ~4.00 kg visits
  ins.run(now - 2 * 60_000, 1000, 11);
  // Insert a 2.20 kg half-step outlier (45% below ~4.00 kg baseline)
  ins.run(now - 1 * 60_000, 2200, 15);

  const baseline = getWeightBaselineG(db);
  assert.ok(baseline >= 3900 && baseline <= 4600);
  assert.equal(isWeightOutlier(1000, baseline), true);
  assert.equal(isWeightOutlier(2200, baseline), true);
  assert.equal(isWeightOutlier(4000, baseline), false);

  const statsOut = queryStats(db, 30, now);
  assert.equal(statsOut.outlierCount, 2);
  assert.equal(statsOut.lastValidWeight, 4000);
  assert.equal(statsOut.visits[0].weightOutlier, true);
  assert.equal(statsOut.visits[0].kind, 'short');
  assert.equal(statsOut.visits.find((v) => v.duration_s === 210).kind, 'long');
  assert.equal(statsOut.visits.find((v) => v.duration_s === SHORT_VISIT_MAX_S + 15).kind, 'normal');
  // Aberrant weight must not leak into CSV export
  const csvClean = buildVisitsCsv(db);
  assert.ok(!csvClean.includes('1,00;11'));
  assert.ok(!csvClean.includes('2,20;15'));

  // Feedings API & meal -> litter delay correlation
  // Log two feedings: 90 min ago (followed by real visit at -40m -> 50m delay, ignoring 30s short visit at -50m)
  // and 10 min ago (followed by real visit at -5m -> 5m delay, ignoring short visits at -2m/-1m)
  const feed1 = await (await fetch(`${base}/api/feedings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ts: now - 90 * 60_000 }),
  })).json();
  assert.equal(feed1.ok, true);
  const feed2 = await (await fetch(`${base}/api/feedings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ts: now - 10 * 60_000 }),
  })).json();
  assert.equal(feed2.ok, true);

  const statsFeed = await (await fetch(`${base}/api/stats?days=30`)).json();
  assert.equal(statsFeed.feedings.length, 2);
  assert.equal(statsFeed.hourlyFeedings.length, 24);
  assert.equal(statsFeed.feedingCorrelation.sampleCount, 2);
  // Delays are 50 min and 5 min -> avg ~28 min
  assert.ok(statsFeed.feedingCorrelation.avgDelayMin >= 25 && statsFeed.feedingCorrelation.avgDelayMin <= 30);
  const longVisit = statsFeed.visits.find((v) => v.duration_s === 210);
  assert.equal(longVisit.sinceFeedingMin, 5);

  // Delete a feeding (undo)
  const delRes = await (await fetch(`${base}/api/feedings/${feed2.id}`, { method: 'DELETE' })).json();
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deleted, true);
  const statsAfterDel = await (await fetch(`${base}/api/stats?days=30`)).json();
  assert.equal(statsAfterDel.feedings.length, 1);

  await new Promise((r) => server.close(r));
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
