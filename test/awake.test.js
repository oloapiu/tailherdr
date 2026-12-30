'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createKeeper } = require('../lib/awake');

function fakeRun(calls) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      ended: false,
      end() {
        this.ended = true;
        child.emit('exit', 0);
      },
    });
    calls.push({ cmd, args, opts, child });
    return child;
  };
}

test('holds one lock, and lets go by closing the helper\'s input', () => {
  const calls = [];
  const keeper = createKeeper({ platform: 'linux', run: fakeRun(calls) });
  assert.strictEqual(keeper.held, false);
  keeper.hold();
  keeper.hold();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].cmd, 'systemd-inhibit');
  assert.ok(calls[0].args.includes('--what=sleep:idle') && calls[0].args.at(-1) === 'cat');
  assert.strictEqual(calls[0].opts.stdio[0], 'pipe');
  assert.strictEqual(keeper.held, true);
  keeper.release();
  assert.strictEqual(calls[0].child.stdin.ended, true);
  assert.strictEqual(keeper.held, false);
  keeper.hold();
  assert.strictEqual(calls.length, 2);
});

test('a helper that ends by itself is started again when needed', () => {
  const calls = [];
  const keeper = createKeeper({ platform: 'darwin', run: fakeRun(calls) });
  keeper.hold();
  assert.strictEqual(calls[0].cmd, 'caffeinate');
  calls[0].child.emit('exit', 1);
  assert.strictEqual(keeper.held, false);
  keeper.hold();
  assert.strictEqual(calls.length, 2);
});

test('gives up quietly where there is no helper', () => {
  const said = [];
  const missing = createKeeper({ platform: 'linux', log: (m) => said.push(m), run: fakeRun([]) });
  const calls = [];
  const broken = createKeeper({ platform: 'linux', log: (m) => said.push(m), run: fakeRun(calls) });
  broken.hold();
  calls[0].child.emit('error', new Error('spawn systemd-inhibit ENOENT'));
  broken.hold();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(broken.held, false);
  const other = createKeeper({ platform: 'win32', log: (m) => said.push(m), run: fakeRun(calls) });
  other.hold();
  assert.strictEqual(other.held, false);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(said.length, 2);
  missing.release();
});
