'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareFolder, locate } = require('../lib/assistant');

test('the folder gets its instructions once, and the person\'s own file is kept', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tailherdr-assistant-')), 'assistant');
  assert.equal(await prepareFolder(dir, { repo: '/opt/tailherdr', filesDir: '/srv/files' }), true);
  const text = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
  assert.match(text, /`\/opt\/tailherdr`/);
  assert.match(text, /`\/srv\/files`/);
  assert.doesNotMatch(text, /\{\{/);
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'mine');
  assert.equal(await prepareFolder(dir, { repo: '/opt/tailherdr', filesDir: '' }), false);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), 'mine');
});

test('the assistant is the agent in its folder, also while it works elsewhere', () => {
  const panes = [
    { pane_id: 'w1:p1', agent: 'claude', cwd: '/code/app', foreground_cwd: '/code/app' },
    { pane_id: 'w2:p1', agent: 'claude', cwd: '/srv/assistant', foreground_cwd: '/tmp/elsewhere' },
    { pane_id: 'w3:p1', agent: null, cwd: '/srv/assistant', foreground_cwd: '/srv/assistant' },
  ];
  assert.deepEqual(locate(panes, '/srv/assistant'), { agent: 'w2:p1', shell: 'w3:p1' });
  assert.deepEqual(locate(panes, '/srv/other'), { agent: null, shell: null });
});
