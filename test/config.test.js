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
