'use strict';

// Decides, from one look at the agents to the next, what is worth telling
// someone who is not looking: an agent started waiting for an answer, or
// finished after working for a while.

function createWatcher({ minWorkMs = 60 * 1000, maxGapMs = 60 * 1000 } = {}) {
  const seen = new Map(); // pane id -> { status, worked }
  let lastAt = null;

  return function look(panes, now) {
    // A long gap is the computer having slept, not an agent having worked.
    const elapsed = lastAt === null ? 0 : Math.min(Math.max(now - lastAt, 0), maxGapMs);
    lastAt = now;
    const events = [];
    const here = new Set();
    for (const pane of panes) {
      if (!pane.agent) continue;
      here.add(pane.pane_id);
      const before = seen.get(pane.pane_id);
      // Nothing is said about an agent on first sight.
      if (!before) {
        seen.set(pane.pane_id, { status: pane.status, worked: 0 });
        continue;
      }
      if (before.status === 'working') before.worked += elapsed;
      if (pane.status !== before.status) {
        if (pane.status === 'blocked') {
          events.push({ kind: 'waiting', pane });
        } else if (before.status === 'working' && pane.status !== 'working' && before.worked >= minWorkMs) {
          events.push({ kind: 'finished', pane, workedMs: before.worked });
        }
      }
      // Time spent waiting for an answer is not work, but the work before
      // and after it is one piece.
      if (pane.status !== 'working' && pane.status !== 'blocked') before.worked = 0;
      before.status = pane.status;
    }
    for (const id of seen.keys()) if (!here.has(id)) seen.delete(id);
    return events;
  };
}

// The words of a notification: the agent's name, and one short line.
function wording(event) {
  const title = event.pane.workspace || event.pane.agent;
  if (event.kind === 'waiting') return { title, body: 'Waiting for you' };
  const minutes = Math.max(1, Math.round(event.workedMs / 60000));
  return { title, body: `Finished after ${minutes} min` };
}

module.exports = { createWatcher, wording };
