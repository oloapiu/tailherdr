'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadConfig } = require('../lib/config');

const base = { TAILHERDR_HOST: 'box.example.ts.net', TAILHERDR_ALLOWED_LOGINS: 'me@example.com', TAILHERDR_PATH_SECRET: 'a'.repeat(24) };

test('voice is off unless a voice service is named', () => {
  assert.strictEqual(loadConfig(base).voiceUrl, '');
  assert.strictEqual(loadConfig({ ...base, TAILHERDR_VOICE_URL: 'http://127.0.0.1:7870/' }).voiceUrl, 'http://127.0.0.1:7870');
});

test('a voice address that is not a plain origin is refused', () => {
  for (const bad of ['7870', 'ftp://127.0.0.1:7870', 'http://127.0.0.1:7870/api', 'http://user@127.0.0.1:7870', 'http://127.0.0.1:7870/?x=1']) {
    assert.throws(() => loadConfig({ ...base, TAILHERDR_VOICE_URL: bad }), /TAILHERDR_VOICE_URL/, bad);
  }
});
