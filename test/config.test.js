'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadConfig } = require('../lib/config');

const base = { TAILHERDR_HOST: 'box.example.ts.net', TAILHERDR_ALLOWED_LOGINS: 'me@example.com', TAILHERDR_PATH_SECRET: 'a'.repeat(24) };

test('voice is off unless a voice service is named', () => {
  assert.strictEqual(loadConfig(base).voiceUrl, '');
  assert.strictEqual(loadConfig({ ...base, TAILHERDR_VOICE_URL: 'http://127.0.0.1:7870/' }).voiceUrl, 'http://127.0.0.1:7870');
});

test('notifications are off unless switched on, and need a contact a push service accepts', () => {
  assert.strictEqual(loadConfig(base).pushFile, '');
  assert.strictEqual(loadConfig({ ...base, TAILHERDR_PUSH_FILE: '/tmp/x.json' }).pushFile, '');
  const on = loadConfig({ ...base, TAILHERDR_PUSH: 'on' });
  assert.match(on.pushFile, /\.config\/tailherdr\/push\.json$/);
  assert.match(on.pushContact, /^https:\/\//);
  assert.strictEqual(loadConfig({ ...base, TAILHERDR_PUSH: '1', TAILHERDR_PUSH_FILE: '/tmp/x.json' }).pushFile, '/tmp/x.json');
  assert.strictEqual(loadConfig({ ...base, TAILHERDR_PUSH: 'on', TAILHERDR_PUSH_CONTACT: 'mailto:me@example.com' }).pushContact, 'mailto:me@example.com');
  for (const bad of ['me@example.com', 'http://example.com', 'mailto: me@example.com']) {
    assert.throws(() => loadConfig({ ...base, TAILHERDR_PUSH: 'on', TAILHERDR_PUSH_CONTACT: bad }), /TAILHERDR_PUSH_CONTACT/, bad);
  }
});

test('a voice address that is not a plain origin is refused', () => {
  for (const bad of ['7870', 'ftp://127.0.0.1:7870', 'http://127.0.0.1:7870/api', 'http://user@127.0.0.1:7870', 'http://127.0.0.1:7870/?x=1']) {
    assert.throws(() => loadConfig({ ...base, TAILHERDR_VOICE_URL: bad }), /TAILHERDR_VOICE_URL/, bad);
  }
});

test('the files and assistant folders are off unless set, and must be folders of their own', () => {
  const os = require('node:os');
  const path = require('node:path');
  const cfg = loadConfig(base);
  assert.strictEqual(cfg.filesDir, '');
  assert.strictEqual(cfg.assistantDir, '');
  const set = loadConfig({ ...base, TAILHERDR_FILES_DIR: '~/shared/', TAILHERDR_ASSISTANT_DIR: '/srv/assistant', TAILHERDR_ASSISTANT_ARGS: ' --permission-mode  auto ' });
  assert.strictEqual(set.filesDir, path.join(os.homedir(), 'shared'));
  assert.strictEqual(set.assistantDir, '/srv/assistant');
  assert.deepStrictEqual(set.assistantArgs, ['--permission-mode', 'auto']);
  for (const bad of ['files', './files', '/', '~', '~/', os.homedir()]) {
    assert.throws(() => loadConfig({ ...base, TAILHERDR_FILES_DIR: bad }), /TAILHERDR_FILES_DIR/, bad);
  }
});
