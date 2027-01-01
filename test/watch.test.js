'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createWatcher, wording } = require('../lib/watch');

const pane = (status, id = 'w1:p1') => ({ pane_id: id, agent: 'claude', workspace: 'webshop', status });
const S = 1000;

// Feeds one status every ten seconds and collects what was worth telling.
function run(statuses, options) {
  const look = createWatcher(options);
  const out = [];
  statuses.forEach((status, i) => {
    for (const e of look(status ? [pane(status)] : [], i * 10 * S)) out.push(`${i}:${e.kind}`);
  });
  return out;
}

test('an agent that starts waiting is told once', () => {
  assert.deepStrictEqual(run(['working', 'blocked', 'blocked', 'working', 'blocked']), ['1:waiting', '4:waiting']);
  assert.deepStrictEqual(run(['idle', 'blocked']), ['1:waiting']);
});

test('nothing is said on first sight', () => {
  assert.deepStrictEqual(run(['blocked', 'blocked']), []);
  assert.deepStrictEqual(run(['done', 'idle']), []);
});

test('finishing is told only after a minute of work', () => {
  const work = (n) => ['idle', ...Array(n).fill('working'), 'idle'];
  assert.deepStrictEqual(run(work(3)), []);
  assert.deepStrictEqual(run(work(6)), ['7:finished']);
  assert.deepStrictEqual(run(['idle', ...Array(7).fill('working'), 'done', 'idle']), ['8:finished']);
});

test('waiting for an answer is not work, but does not split the work either', () => {
  const statuses = ['idle', 'working', 'working', 'working', 'working', 'blocked', 'blocked', 'blocked', 'blocked', 'working', 'working', 'working', 'idle'];
  assert.deepStrictEqual(run(statuses), ['5:waiting', '12:finished']);
  const look = createWatcher();
  let last;
  statuses.forEach((s, i) => (last = look([pane(s)], i * 10 * S)));
  assert.strictEqual(last[0].workedMs, 70 * S);
});

test('an answer that ends the work at once is not a finish', () => {
  assert.deepStrictEqual(run(['idle', ...Array(8).fill('working'), 'blocked', 'idle']), ['9:waiting']);
});

test('a sleeping computer does not count as work', () => {
  const look = createWatcher();
  look([pane('idle')], 0);
  look([pane('working')], 10 * S);
  assert.deepStrictEqual(look([pane('idle')], 8 * 3600 * S).map((e) => [e.kind, e.workedMs]), [['finished', 60 * S]]);
});

test('agents are followed one by one, shells are ignored, and a gone agent is forgotten', () => {
  const look = createWatcher();
  const shell = { pane_id: 'w3:p1', agent: null, status: null };
  look([pane('idle', 'a'), pane('idle', 'b'), shell], 0);
  assert.deepStrictEqual(look([pane('blocked', 'a'), pane('idle', 'b'), shell], 10 * S).map((e) => e.pane.pane_id), ['a']);
  look([pane('idle', 'b')], 20 * S);
  assert.deepStrictEqual(look([pane('blocked', 'a'), pane('idle', 'b')], 30 * S), []);
});

test('the words are the name and one short line', () => {
  assert.deepStrictEqual(wording({ kind: 'waiting', pane: pane('blocked') }), { title: 'webshop', body: 'Waiting for you' });
  assert.deepStrictEqual(wording({ kind: 'finished', pane: pane('idle'), workedMs: 12.4 * 60 * S }), { title: 'webshop', body: 'Finished after 12 min' });
  assert.deepStrictEqual(wording({ kind: 'finished', pane: pane('idle'), workedMs: 61 * S }).body, 'Finished after 1 min');
});
