'use strict';

const net = require('node:net');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const PREFIX_6699 = 0x00006699;
const SUFFIX_9966 = Buffer.from([0x00, 0x00, 0x99, 0x66]);
const UDP_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
const V35_HEADER = Buffer.concat([Buffer.from('3.5'), Buffer.alloc(12)]);

const CMD = {
  SESS_KEY_NEG_START: 0x03,
  SESS_KEY_NEG_RESP: 0x04,
  SESS_KEY_NEG_FINISH: 0x05,
  STATUS: 0x08,
  HEART_BEAT: 0x09,
  CONTROL_NEW: 0x0d,
  DP_QUERY_NEW: 0x10,
  UPDATEDPS: 0x12,
  REQ_DEVINFO: 0x25,
};

// Confirmed DP mapping for Mon Ami Luki 6004 / MSP-08 (01C ZY, pid pcaoysccfmbuycz5)
const DPS = {
  CAT_WEIGHT: '6',          // int, grams (scale 3 -> kg)
  VISITS_TODAY: '7',        // int, count
  VISIT_DURATION: '8',      // int, seconds
  FAULT: '22',              // bitmap: bit0 motor, bit1 program, bit2 g_sensor
  CLEAN_NOW: '101',         // bool, triggers manual clean cycle
  EMPTY_LITTER: '102',      // bool, dumps all litter (also turns off auto_clean)
  AUTO_CLEAN: '105',        // bool, sensor auto-clean enabled
  IR_DISABLED: '111',       // bool, true = infrared sensor disabled
  CHILD_LOCK: '114',        // bool, child safety lock
  WAIT_TIME: '117',         // int, minutes before auto-clean after cat leaves
  CLEAN_INTERVAL: '118',    // int, minimum minutes between clean cycles
  DEODORIZE: '120',         // bool, immediate deodorization
  BIN_CALIBRATION: '124',   // int, full-bin sensitivity (1-5)
  SAND_CALIBRATION: '125',  // int, sand surface calibration (1-5)
  FIRMWARE: '128',          // int, e.g. 250411
};

const FAULT_BITS = ['motor_fault', 'program_fault', 'g_sensor_fault'];

function decodeFaults(bitmap) {
  const n = Number(bitmap) || 0;
  const out = [];
  for (let i = 0; i < FAULT_BITS.length; i++) {
    if (n & (1 << i)) out.push(FAULT_BITS[i]);
  }
  return out;
}

function pack6699(seq, cmd, payloadBuf, key) {
  const iv = crypto.randomBytes(12);
  const header = Buffer.alloc(18);
  header.writeUInt32BE(PREFIX_6699, 0);
  header.writeUInt16BE(0, 4);
  header.writeUInt32BE(seq >>> 0, 6);
  header.writeUInt32BE(cmd >>> 0, 10);
  header.writeUInt32BE(iv.length + payloadBuf.length + 16, 14);
  const aad = header.subarray(4, 18);
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(payloadBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, iv, enc, tag, SUFFIX_9966]);
}

// Extracts all complete 0x6699 frames from `buf`, returning { frames, remainder }.
function unpack6699Stream(buf, key) {
  const frames = [];
  let off = 0;
  while (off + 22 <= buf.length) {
    if (buf.readUInt32BE(off) !== PREFIX_6699) {
      off++;
      continue;
    }
    const len = buf.readUInt32BE(off + 14);
    const total = 18 + len + 4;
    if (len < 28 || len > 65535) {
      off += 4;
      continue;
    }
    if (off + total > buf.length) break;
    const frame = buf.subarray(off, off + total);
    off += total;
    const seq = frame.readUInt32BE(6);
    const cmd = frame.readUInt32BE(10);
    const aad = frame.subarray(4, 18);
    const iv = frame.subarray(18, 30);
    const enc = frame.subarray(30, 18 + len - 16);
    const tag = frame.subarray(18 + len - 16, 18 + len);
    try {
      const decipher = crypto.createDecipheriv('aes-128-gcm', key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
      frames.push({ seq, cmd, plain });
    } catch {
      // Ignore undecryptable frame (e.g. key transition race)
    }
  }
  return { frames, remainder: off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0) };
}

function parseJsonPayload(plain) {
  // Responses start with 4-byte retcode, and 0x08 status pushes also carry the 15-byte "3.5\0..." prefix.
  const idx = plain.indexOf(0x7b); // '{'
  if (idx === -1) return null;
  try {
    return JSON.parse(plain.subarray(idx).toString('utf8'));
  } catch {
    return null;
  }
}

function getLocalIPv4s() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
    }
  }
  return ips;
}

function discoverDevice(deviceId, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const localIps = getLocalIPv4s();
    const primaryIp = localIps[0] || '0.0.0.0';
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let settled = false;
    const finish = (ip) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve(ip);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);

    sock.on('error', () => finish(null));
    sock.on('message', (msg, rinfo) => {
      if (localIps.includes(rinfo.address)) return;
      const { frames } = unpack6699Stream(msg, UDP_KEY);
      for (const { plain } of frames) {
        const data = parseJsonPayload(plain);
        if (data && data.gwId === deviceId) {
          return finish(data.ip || rinfo.address);
        }
      }
    });

    sock.bind(7000, () => {
      try {
        sock.setBroadcast(true);
        const pkt = pack6699(1, CMD.REQ_DEVINFO, Buffer.from(JSON.stringify({ from: 'app', ip: primaryIp })), UDP_KEY);
        sock.send(pkt, 7000, '255.255.255.255');
        for (const ip of localIps) {
          sock.send(pkt, 7000, ip.replace(/\.\d+$/, '.255'));
        }
      } catch {
        finish(null);
      }
    });
  });
}

class TuyaV35Client extends EventEmitter {
  constructor({ deviceId, localKey, ip = '' }) {
    super();
    if (!deviceId) throw new Error('deviceId is required');
    const keyBuf = Buffer.from(localKey || '', 'utf8');
    if (keyBuf.length !== 16) throw new Error('localKey must be exactly 16 UTF-8 bytes');

    this.deviceId = deviceId;
    this.localKey = keyBuf;
    this.ip = ip;
    this.connected = false;
    this.dps = {};
    this.lastSeen = null;

    this._sock = null;
    this._seq = 1;
    this._sessionKey = null;
    this._localNonce = null;
    this._rxBuf = Buffer.alloc(0);
    this._hbTimer = null;
    this._pollTimer = null;
    this._reconnectTimer = null;
    this._failCount = 0;
    this._stopped = false;
  }

  start() {
    this._stopped = false;
    this._connectLoop();
  }

  stop() {
    this._stopped = true;
    this._cleanupSocket();
    clearTimeout(this._reconnectTimer);
  }

  async _connectLoop() {
    if (this._stopped) return;
    this._cleanupSocket();

    if (!this.ip || this._failCount >= 3) {
      const found = await discoverDevice(this.deviceId, 4000);
      if (found) {
        this.ip = found;
        this._failCount = 0;
        this.emit('discovered', found);
      }
    }

    if (!this.ip) {
      this._scheduleReconnect();
      return;
    }

    this._seq = 1;
    this._sessionKey = null;
    this._localNonce = crypto.randomBytes(16);
    this._rxBuf = Buffer.alloc(0);

    const sock = net.connect({ host: this.ip, port: 6668 });
    this._sock = sock;
    sock.setTimeout(35000);

    sock.on('connect', () => {
      sock.write(pack6699(this._seq++, CMD.SESS_KEY_NEG_START, this._localNonce, this.localKey));
    });

    sock.on('data', (chunk) => {
      this._rxBuf = Buffer.concat([this._rxBuf, chunk]);
      const key = this._sessionKey || this.localKey;
      const { frames, remainder } = unpack6699Stream(this._rxBuf, key);
      this._rxBuf = remainder;
      for (const frame of frames) this._handleFrame(frame);
    });

    const onDisconnect = (err) => {
      if (this._sock !== sock) return;
      const wasConnected = this.connected;
      this._cleanupSocket();
      this._failCount++;
      if (wasConnected) this.emit('disconnected', err ? err.message : 'closed');
      this._scheduleReconnect();
    };

    sock.on('timeout', () => onDisconnect(new Error('socket timeout')));
    sock.on('error', (err) => onDisconnect(err));
    sock.on('close', () => onDisconnect());
  }

  _handleFrame({ cmd, plain }) {
    if (cmd === CMD.SESS_KEY_NEG_RESP && !this._sessionKey) {
      if (plain.length < 20) return;
      const remoteNonce = plain.subarray(4, 20);
      const hmac = crypto.createHmac('sha256', this.localKey).update(remoteNonce).digest();
      this._sock.write(pack6699(this._seq++, CMD.SESS_KEY_NEG_FINISH, hmac, this.localKey));

      const xored = Buffer.alloc(16);
      for (let i = 0; i < 16; i++) xored[i] = this._localNonce[i] ^ remoteNonce[i];
      const cipher = crypto.createCipheriv('aes-128-gcm', this.localKey, this._localNonce.subarray(0, 12));
      this._sessionKey = Buffer.concat([cipher.update(xored), cipher.final()]);

      this.connected = true;
      this._failCount = 0;
      this.lastSeen = Date.now();
      this.emit('connected', this.ip);

      this.query();
      this._hbTimer = setInterval(() => this._sendRaw(CMD.HEART_BEAT, Buffer.alloc(0)), 12000);
      this._pollTimer = setInterval(() => this.query(), 60000);
      return;
    }

    this.lastSeen = Date.now();

    if (cmd === CMD.DP_QUERY_NEW || cmd === CMD.STATUS) {
      const msg = parseJsonPayload(plain);
      const incoming = msg && (msg.dps || (msg.data && msg.data.dps));
      if (!incoming || typeof incoming !== 'object') return;
      const prev = { ...this.dps };
      Object.assign(this.dps, incoming);
      this.emit('dps', { dps: { ...this.dps }, delta: incoming, prev, isPush: cmd === CMD.STATUS });
    }
  }

  _sendRaw(cmd, buf) {
    if (!this._sock || !this._sessionKey || this._sock.destroyed) {
      throw new Error('Litière non connectée');
    }
    this._sock.write(pack6699(this._seq++, cmd, buf, this._sessionKey));
  }

  query() {
    this._sendRaw(CMD.DP_QUERY_NEW, Buffer.from('{}'));
  }

  setDps(dpsObj) {
    const body = JSON.stringify({
      protocol: 5,
      t: Math.floor(Date.now() / 1000),
      data: { dps: dpsObj },
    });
    this._sendRaw(CMD.CONTROL_NEW, Buffer.concat([V35_HEADER, Buffer.from(body, 'utf8')]));
  }

  _cleanupSocket() {
    clearInterval(this._hbTimer);
    clearInterval(this._pollTimer);
    this._hbTimer = null;
    this._pollTimer = null;
    this.connected = false;
    this._sessionKey = null;
    if (this._sock) {
      const s = this._sock;
      this._sock = null;
      s.removeAllListeners();
      s.destroy();
    }
  }

  _scheduleReconnect() {
    if (this._stopped) return;
    clearTimeout(this._reconnectTimer);
    const delay = Math.min(30000, 2000 * Math.pow(1.5, Math.min(this._failCount, 6)));
    this._reconnectTimer = setTimeout(() => this._connectLoop(), delay);
  }
}

module.exports = {
  CMD,
  DPS,
  FAULT_BITS,
  decodeFaults,
  pack6699,
  unpack6699Stream,
  parseJsonPayload,
  discoverDevice,
  TuyaV35Client,
};
