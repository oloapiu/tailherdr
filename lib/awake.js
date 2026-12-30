'use strict';

const { spawn } = require('node:child_process');

// Keeps the computer from going to sleep by itself while a coding agent is
// working: asleep, the agents stop and the page cannot be reached. Closing
// the lid still puts it to sleep.
//
// The lock is held by a system helper that reads from a pipe this process
// holds. Released, or with this process gone for any reason, the pipe closes
// and the lock goes with it: nothing can be left behind.
const HELPERS = {
  linux: ['systemd-inhibit', ['--what=sleep:idle', '--who=tailherdr', '--why=A coding agent is working', '--mode=block', 'cat']],
  darwin: ['caffeinate', ['-i', 'cat']],
};

function createKeeper({ platform = process.platform, run = spawn, log = () => {} } = {}) {
  let child = null;
  let broken = false;

  function fail(reason) {
    broken = true;
    child = null;
    log(`keep awake is off: ${reason}`);
  }

  return {
    get held() {
      return !!child;
    },
    hold() {
      if (child || broken) return;
      const helper = HELPERS[platform];
      if (!helper) return fail(`not supported on ${platform}`);
      let started;
      try {
        started = run(helper[0], helper[1], { stdio: ['pipe', 'ignore', 'ignore'] });
      } catch (err) {
        return fail(err.message);
      }
      child = started;
      started.on('error', (err) => {
        if (child === started) fail(`${helper[0]}: ${err.message}`);
      });
      started.on('exit', () => {
        if (child === started) child = null;
      });
      started.stdin.on('error', () => {});
    },
    release() {
      const held = child;
      child = null;
      if (!held) return;
      try {
        held.stdin.end();
      } catch {}
    },
  };
}

module.exports = { createKeeper };
