'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { CMD, DPS, decodeFaults, pack6699, unpack6699Stream, parseJsonPayload } = require('./tuya');
const { loadEnv, initDb, validateCommand, VisitDebouncer, queryStats, createServer } = require('./server');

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

  // 4. .env parser preserves internal single quotes in unquoted Tuya keys
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-litter-test-'));
  const envFile = path.join(tmpDir, '.env');
  fs.writeFileSync(envFile, "TEST_KEY_QUOTE=AbCdEf>1234?'Xy/\nTEST_QUOTED=\"hello\"\n");
  delete process.env.TEST_KEY_QUOTE;
  delete process.env.TEST_QUOTED;
  loadEnv(envFile);
  assert.equal(process.env.TEST_KEY_QUOTE, "AbCdEf>1234?'Xy/");
  assert.equal(process.env.TEST_QUOTED, 'hello');

  // 5. VisitDebouncer merges weight & duration pushed separately
  const recorded = [];
  const deb = new VisitDebouncer(20, (v) => recorded.push(v));
  deb.ingest({ delta: { [DPS.CAT_WEIGHT]: 4300 }, prev: {}, isPush: true });
  deb.ingest({ delta: { [DPS.VISIT_DURATION]: 42 }, prev: {}, isPush: true });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].weight_g, 4300);
  assert.equal(recorded[0].duration_s, 42);

  // 6. SQLite + HTTP API integration with fake Tuya client
  const db = initDb(path.join(tmpDir, 'test.db'));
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

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Initial snapshot shouldn't log a visit
  client.emit('dps', { dps: { ...client.dps }, delta: { ...client.dps }, prev: {}, isPush: false });
  // Push a real cat visit
  client.emit('dps', { dps: { ...client.dps, '6': 4150, '8': 35 }, delta: { '6': 4150, '8': 35 }, prev: client.dps, isPush: true });

  const stateRes = await (await fetch(`${base}/api/state`)).json();
  assert.equal(stateRes.connected, true);
  assert.equal(stateRes.dps['105'], true);

  const cmdRes = await (await fetch(`${base}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'wait_time', value: 5 }),
  })).json();
  assert.equal(cmdRes.ok, true);
  assert.deepEqual(client.sent[0], { '117': 5 });

  const badEmpty = await fetch(`${base}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'empty' }),
  });
  assert.equal(badEmpty.status, 400);

  await new Promise((r) => server.close(r)); // flushes pending debounced visit into SQLite
  const stats = queryStats(db, 30);
  assert.equal(stats.todayCount, 1);
  assert.equal(stats.lastVisit.weight_g, 4150);
  assert.equal(stats.lastVisit.duration_s, 35);

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('ALL TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
