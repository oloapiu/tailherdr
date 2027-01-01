'use strict';

// Web Push without a dependency: message encryption (RFC 8291, aes128gcm),
// sender identification (RFC 8292, VAPID), and the small file that holds this
// server's key and the devices that asked for notifications.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (text) => Buffer.from(String(text), 'base64url');

// Messages are only ever posted to a push service, never to an address a
// page made up.
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const MAX_DEVICES = 8;

function hkdf(salt, ikm, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info), length));
}

// Encrypts one message for one device. `sender` and `salt` are fixed only in
// tests; otherwise each message gets a fresh key pair and salt.
function encrypt(plaintext, keys, { sender, salt = crypto.randomBytes(16) } = {}) {
  const device = unb64(keys.p256dh);
  const ecdh = crypto.createECDH('prime256v1');
  if (sender) ecdh.setPrivateKey(sender);
  else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(device);
  const ikm = hkdf(unb64(keys.auth), shared, Buffer.concat([Buffer.from('WebPush: info\0'), device, ours]), 32);
  const key = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12);
  const text = Buffer.from(plaintext);
  if (text.length > 3000) throw new Error('Message is too long for one push record');
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
  // One record: the text, then 0x02 to mark it as the last.
  const body = Buffer.concat([cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head[20] = ours.length;
  return Buffer.concat([head, ours, body]);
}

function newKey() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { d, x, y } = privateKey.export({ format: 'jwk' });
  return { d, x, y };
}

// The public half, in the form a browser wants when it subscribes.
function publicKey(key) {
  return b64(Buffer.concat([Buffer.from([4]), unb64(key.x), unb64(key.y)]));
}

// Tells the push service who is sending: a token signed with this server's
// key, good for twelve hours and for that one service.
function authorization(endpoint, key, contact, now = Date.now()) {
  const head = b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact }));
  const signer = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', ...key } });
  const signature = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), { key: signer, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64(signature)}, k=${publicKey(key)}`;
}

// Checks what a page sent as its subscription. Returns a clean copy or null.
function cleanSubscription(sub, hosts = PUSH_HOSTS) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 2000 || !sub.keys) return null;
  let url;
  try {
    url = new URL(sub.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || !hosts.some((h) => h.test(url.hostname))) return null;
  const { p256dh, auth } = sub.keys;
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  const point = unb64(p256dh);
  if (point.length !== 65 || point[0] !== 4 || unb64(auth).length !== 16) return null;
  return { endpoint: url.href, keys: { p256dh: b64(point), auth: b64(unb64(auth)) } };
}

// The key and the devices, kept in one private file.
function openStore(file) {
  let data = { key: null, devices: [] };
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  if (!data.key || !Array.isArray(data.devices)) data = { key: newKey(), devices: [] };

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  save();

  return {
    key: data.key,
    publicKey: publicKey(data.key),
    devices: () => data.devices.slice(),
    // Adds a device, or refreshes one already known. `added` says which.
    add(sub, where) {
      const id = crypto.createHash('sha256').update(sub.endpoint).digest('hex').slice(0, 16);
      const known = data.devices.find((d) => d.id === id);
      data.devices = data.devices.filter((d) => d.id !== id);
      data.devices.push({ id, ...sub, where, since: known ? known.since : new Date().toISOString() });
      data.devices = data.devices.slice(-MAX_DEVICES);
      save();
      return { id, added: !known };
    },
    remove(match) {
      const before = data.devices.length;
      data.devices = data.devices.filter((d) => d.id !== match && d.endpoint !== match);
      if (data.devices.length !== before) save();
      return data.devices.length !== before;
    },
  };
}

// Posts one message to one device's push service and returns the HTTP
// status: 201 is accepted, 404 and 410 mean the device has unsubscribed.
async function send(device, message, { key, contact, fetch = globalThis.fetch, ttl = 3600 }) {
  const res = await fetch(device.endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: authorization(device.endpoint, key, contact),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: 'high',
    },
    body: encrypt(JSON.stringify(message), device.keys),
  });
  return res.status;
}

// A notification the phone shows by itself, without any code of the page
// running ("declarative" Web Push). A tap opens `navigate`.
function notification(title, body, navigate) {
  return { web_push: 8030, notification: { title, body, navigate } };
}

module.exports = { encrypt, newKey, publicKey, authorization, cleanSubscription, openStore, send, notification };
