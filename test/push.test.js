'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const push = require('../lib/push');

const unb64 = (s) => Buffer.from(s, 'base64url');

// The worked example of RFC 8291, section 5 and appendix A.
const RFC = {
  text: 'When I grow up, I want to be a watermelon',
  keys: {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  },
  sender: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('encryption matches the example in the standard', () => {
  const out = push.encrypt(RFC.text, RFC.keys, { sender: unb64(RFC.sender), salt: unb64(RFC.salt) });
  assert.strictEqual(out.toString('base64url'), RFC.body);
});

test('each message gets its own key and salt', () => {
  const a = push.encrypt('hello', RFC.keys);
  const b = push.encrypt('hello', RFC.keys);
  assert.notDeepStrictEqual(a, b);
  assert.strictEqual(a.length, 86 + 5 + 1 + 16);
});

test('the sender token is signed with the server key and names the push service', () => {
  const key = push.newKey();
  const now = Date.UTC(2027, 0, 1);
  const header = push.authorization('https://web.push.apple.com/abc', key, 'https://example.com/contact', now);
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m);
  assert.strictEqual(m[4], push.publicKey(key));
  assert.deepStrictEqual(JSON.parse(unb64(m[1])), { typ: 'JWT', alg: 'ES256' });
  assert.deepStrictEqual(JSON.parse(unb64(m[2])), { aud: 'https://web.push.apple.com', exp: now / 1000 + 12 * 3600, sub: 'https://example.com/contact' });
  const verifier = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: verifier, dsaEncoding: 'ieee-p1363' }, unb64(m[3])));
  assert.strictEqual(unb64(m[4]).length, 65);
});

test('a subscription is accepted only for a push service, with well-formed keys', () => {
  const good = { endpoint: 'https://web.push.apple.com/QGuQ', keys: RFC.keys, expirationTime: null };
  assert.deepStrictEqual(push.cleanSubscription(good), { endpoint: good.endpoint, keys: RFC.keys });
  for (const endpoint of ['http://web.push.apple.com/x', 'https://127.0.0.1/x', 'https://push.apple.com.evil.example/x', 'https://u@web.push.apple.com/x', 'nonsense']) {
    assert.strictEqual(push.cleanSubscription({ ...good, endpoint }), null, endpoint);
  }
  assert.strictEqual(push.cleanSubscription({ ...good, keys: { ...RFC.keys, auth: 'short' } }), null);
  assert.strictEqual(push.cleanSubscription({ ...good, keys: { ...RFC.keys, p256dh: RFC.keys.auth } }), null);
  assert.strictEqual(push.cleanSubscription(null), null);
});

test('the store keeps its key, is private, and knows its devices', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-push-'));
  const file = path.join(dir, 'sub', 'push.json');
  const sub = push.cleanSubscription({ endpoint: 'https://web.push.apple.com/one', keys: RFC.keys });
  const store = push.openStore(file);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const first = store.add(sub, '/');
  assert.strictEqual(first.added, true);
  assert.deepStrictEqual(store.add(sub, '/'), { id: first.id, added: false });
  assert.strictEqual(store.devices().length, 1);

  const again = push.openStore(file);
  assert.strictEqual(again.publicKey, store.publicKey);
  assert.strictEqual(again.devices()[0].endpoint, sub.endpoint);
  assert.strictEqual(again.remove(first.id), true);
  assert.strictEqual(again.remove(first.id), false);
  assert.strictEqual(push.openStore(file).devices().length, 0);

  for (let i = 0; i < 12; i++) again.add({ ...sub, endpoint: `https://web.push.apple.com/${i}` }, '/');
  assert.strictEqual(again.devices().length, 8);
  fs.rmSync(dir, { recursive: true });
});

test('a message is posted encrypted, and only the device can read it', async () => {
  // A stand-in for the phone: its own key pair and secret.
  const phone = crypto.createECDH('prime256v1');
  phone.generateKeys();
  const auth = crypto.randomBytes(16);
  const device = { endpoint: 'https://web.push.apple.com/dev', keys: { p256dh: phone.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const key = push.newKey();
  let seen;
  const status = await push.send(device, push.notification('webshop', 'Waiting for you', 'https://h.example/?pane=w1:p1'), {
    key,
    contact: 'https://example.com',
    fetch: async (url, init) => ((seen = { url, init }), { status: 201 }),
  });
  assert.strictEqual(status, 201);
  assert.strictEqual(seen.url, device.endpoint);
  assert.strictEqual(seen.init.headers['Content-Encoding'], 'aes128gcm');
  assert.strictEqual(seen.init.headers.TTL, '3600');
  assert.match(seen.init.headers.Authorization, /^vapid t=/);
  assert.ok(!seen.init.body.includes('webshop'));

  // Decrypt as the phone would.
  const body = seen.init.body;
  const salt = body.subarray(0, 16);
  const sender = body.subarray(21, 21 + body[20]);
  const hk = (s, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, Buffer.from(info), n));
  const ikm = hk(auth, phone.computeSecret(sender), Buffer.concat([Buffer.from('WebPush: info\0'), phone.getPublicKey(), sender]), 32);
  const decipher = crypto.createDecipheriv('aes-128-gcm', hk(salt, ikm, 'Content-Encoding: aes128gcm\0', 16), hk(salt, ikm, 'Content-Encoding: nonce\0', 12));
  const sealed = body.subarray(21 + body[20]);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  assert.strictEqual(plain[plain.length - 1], 2);
  assert.deepStrictEqual(JSON.parse(plain.subarray(0, -1)), {
    web_push: 8030,
    notification: { title: 'webshop', body: 'Waiting for you', navigate: 'https://h.example/?pane=w1:p1' },
  });
});
