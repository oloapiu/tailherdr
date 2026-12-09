'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGuard } = require('../lib/guard');
const { loadConfig } = require('../lib/config');

const SECRET = 'abcdefghijklmnop0123';
const cfg = { host: 'box.example.ts.net', logins: ['me@example.com'], ips: ['100.64.0.2'], secret: SECRET };
const guard = createGuard(cfg);

function req(url, headers = {}) {
  return {
    url,
    headers: {
      host: 'box.example.ts.net',
      'tailscale-user-login': 'me@example.com',
      'x-forwarded-for': '100.64.0.2',
      ...headers,
    },
  };
}

test('accepts a proxied request and strips the path secret', () => {
  const r = guard.check(req(`/${SECRET}/api/state?x=1`));
  assert.equal(r.ok, true);
  assert.equal(r.pathname, '/api/state');
  assert.equal(r.query.get('x'), '1');
  assert.equal(guard.check(req(`/${SECRET}/`)).pathname, '/');
  assert.equal(guard.check(req(`/${SECRET}`)).pathname, '/');
});

test('hides everything without the path secret', () => {
  for (const url of ['/', '/api/state', '/wrongsecretwrongsecret/', `/${SECRET}x/`, `/x/${SECRET}/`]) {
    const r = guard.check(req(url));
    assert.equal(r.ok, false, url);
    assert.equal(r.status, 404, url);
  }
});

test('rejects a wrong or missing Host', () => {
  assert.equal(guard.check(req(`/${SECRET}/`, { host: 'evil.example' })).why, 'host');
  assert.equal(guard.check(req(`/${SECRET}/`, { host: undefined })).why, 'host');
});

test('rejects a missing, unknown or doubled login', () => {
  assert.equal(guard.check(req(`/${SECRET}/`, { 'tailscale-user-login': undefined })).why, 'login');
  assert.equal(guard.check(req(`/${SECRET}/`, { 'tailscale-user-login': 'other@example.com' })).why, 'login');
  assert.equal(guard.check(req(`/${SECRET}/`, { 'tailscale-user-login': 'me@example.com, other@example.com' })).why, 'login');
  assert.equal(guard.check(req(`/${SECRET}/`, { 'tailscale-user-login': 'ME@Example.com' })).ok, true);
});

test('trusts only the last forwarded address', () => {
  assert.equal(guard.check(req(`/${SECRET}/`, { 'x-forwarded-for': '100.64.0.9' })).why, 'ip');
  assert.equal(guard.check(req(`/${SECRET}/`, { 'x-forwarded-for': '100.64.0.2, 100.64.0.9' })).why, 'ip');
  assert.equal(guard.check(req(`/${SECRET}/`, { 'x-forwarded-for': '100.64.0.9, 100.64.0.2' })).ok, true);
  assert.equal(guard.check(req(`/${SECRET}/`, { 'x-forwarded-for': undefined })).why, 'ip');
});

test('skips the address check when no allowlist is set', () => {
  const open = createGuard({ ...cfg, ips: [] });
  assert.equal(open.check(req(`/${SECRET}/`, { 'x-forwarded-for': '100.64.0.9' })).ok, true);
});

test('sameOrigin requires an exact Origin, or a same-origin fetch', () => {
  const ok = (headers) => guard.sameOrigin({ headers });
  assert.equal(ok({ origin: 'https://box.example.ts.net' }), true);
  assert.equal(ok({ origin: 'https://evil.example' }), false);
  assert.equal(ok({ origin: 'http://box.example.ts.net' }), false);
  assert.equal(ok({ origin: 'null' }), false);
  assert.equal(ok({ 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(ok({ 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(ok({}), false);
  assert.equal(ok({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }), false);
});

test('config refuses to load unprotected', () => {
  const base = { TAILHERDR_HOST: 'box.example.ts.net', TAILHERDR_ALLOWED_LOGINS: 'me@example.com', TAILHERDR_PATH_SECRET: SECRET };
  assert.equal(loadConfig(base).listen.port, 7433);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_HOST: '' }), /TAILHERDR_HOST/);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_ALLOWED_LOGINS: ' , ' }), /ALLOWED_LOGINS/);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_PATH_SECRET: '' }), /PATH_SECRET/);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_PATH_SECRET: 'short' }), /PATH_SECRET/);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_LISTEN: '0.0.0.0:7433' }), /loopback/);
  assert.throws(() => loadConfig({ ...base, TAILHERDR_LISTEN: '100.64.0.1:7433' }), /loopback/);
  assert.deepEqual(loadConfig({ ...base, TAILHERDR_PATH_SECRET: '', TAILHERDR_LISTEN: '/run/user/1000/t.sock' }).listen, { path: '/run/user/1000/t.sock' });
});
