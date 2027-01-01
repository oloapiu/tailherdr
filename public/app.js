(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem('tailherdr.' + key);
        return v === null ? fallback : v;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem('tailherdr.' + key, value);
      } catch {}
    },
  };

  let toastTimer = 0;
  function toast(message, isError) {
    const el = $('toast');
    el.textContent = message;
    el.classList.toggle('error', !!isError);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), isError ? 5000 : 2200);
  }

  // ------------------------------------------------------------ terminal

  let fontSize = clamp(parseInt(store.get('fontSize', '13'), 10) || 13, 8, 24);

  const term = new Terminal({
    fontSize,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
    cursorBlink: false,
    scrollback: 0,
    macOptionIsMeta: true,
    theme: { background: '#0b0d10', foreground: '#d7dce3', cursor: '#d7dce3' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('term'));

  const wrap = $('term-wrap');
  const termEl = $('term');
  const text = $('text');

  // Typing happens in the composer, so tapping the terminal should not raise
  // the phone keyboard unless it has been switched on from the key strip.
  let keyboardOn = false;
  term.textarea.setAttribute('inputmode', 'none');

  function setKeyboard(on) {
    keyboardOn = on;
    term.textarea.setAttribute('inputmode', on ? 'text' : 'none');
    term.textarea.blur();
    if (on) term.focus();
    renderKeys();
  }

  // ------------------------------------------------------------ connection

  let ws = null;
  let retry = 0;
  let retryTimer = 0;
  let endMessage = '';
  let pongTimer = 0;
  let lastTermInput = 0;

  // The pane this page's herdr client is showing. herdr keeps one shared
  // "focused pane" for all clients, but each client has its own view: a fresh
  // client opens on the shared focus and moves it when it navigates. Undefined
  // until the first state arrives after attaching.
  let shownFocus;

  let overlayTimer = 0;
  function overlay(message, withButton) {
    clearTimeout(overlayTimer);
    overlayTimer = 0;
    $('overlay').hidden = !message;
    $('overlay-msg').textContent = message || '';
    $('overlay-btn').hidden = !withButton;
  }
  // A connection that comes back within a moment should not darken the screen:
  // the message waits, and the last screen stays readable meanwhile.
  function overlaySoon(message) {
    if (!$('overlay').hidden) return overlay(message);
    $('overlay-msg').textContent = message;
    if (!overlayTimer) overlayTimer = setTimeout(() => overlay($('overlay-msg').textContent), 900);
  }

  function sendCtl(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connect() {
    clearTimeout(retryTimer);
    if (ws && ws.readyState <= WebSocket.OPEN) return;
    overlaySoon('Connecting…');
    endMessage = '';

    const url = new URL('pty', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('cols', term.cols);
    url.searchParams.set('rows', term.rows);

    const sock = (ws = new WebSocket(url));
    sock.binaryType = 'arraybuffer';

    sock.onopen = () => {
      retry = 0;
      shownFocus = undefined;
      term.reset();
      overlay(null);
      sendCtl({ type: 'resize', cols: term.cols, rows: term.rows });
      refreshState();
    };

    sock.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return term.write(new Uint8Array(ev.data));
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'end') endMessage = msg.message;
      if (msg.type === 'pong') clearTimeout(pongTimer);
    };

    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      clearTimeout(pongTimer);
      if (ev.code >= 4001 && ev.code <= 4003) {
        // herdr exited, isn't running, or the server is full: retrying on a
        // loop would not help, so wait for a tap.
        overlay(endMessage || ev.reason || 'Disconnected', true);
        return;
      }
      if (retry > 2) overlay('Disconnected. Reconnecting…', true);
      else overlaySoon('Disconnected. Reconnecting…');
      retryTimer = setTimeout(connect, Math.min(5000, 400 * 2 ** retry++));
    };
  }

  // Replaces this page's herdr client with a fresh one, which opens on the
  // shared focus.
  function reattach() {
    if (ws) {
      const old = ws;
      ws = null;
      old.onclose = old.onmessage = null;
      old.close();
    }
    shownFocus = undefined;
    connect();
  }

  // After the phone sleeps the socket can look open while being dead.
  function checkAlive() {
    if (!ws || ws.readyState > WebSocket.OPEN) return connect();
    if (ws.readyState !== WebSocket.OPEN) return;
    const sock = ws;
    sendCtl({ type: 'ping' });
    clearTimeout(pongTimer);
    pongTimer = setTimeout(() => sock.close(), 2500);
  }

  $('overlay-btn').addEventListener('click', () => {
    retry = 0;
    connect();
  });
  // A page that was out of sight for more than a moment has almost certainly
  // lost its connection, whatever the socket says. Asking it first would cost
  // seconds of waiting for no answer, so it gets a new one straight away.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    lastActivity = Date.now();
    if (hiddenAt && Date.now() - hiddenAt > 5000) reattach();
    else checkAlive();
    refreshState();
  });
  window.addEventListener('pageshow', checkAlive);
  window.addEventListener('online', checkAlive);

  // ------------------------------------------------------------ input

  const sticky = { ctrl: false, alt: false };

  function clearSticky() {
    if (!sticky.ctrl && !sticky.alt) return;
    sticky.ctrl = sticky.alt = false;
    renderKeys();
  }

  function sendInput(data, binary) {
    lastTermInput = Date.now();
    sendCtl(binary ? { type: 'input', data, binary: true } : { type: 'input', data });
  }

  // Applies a pending ctrl/alt from the key strip to typed characters.
  term.onData((data) => {
    if ((sticky.ctrl || sticky.alt) && data.length === 1) {
      let out = data;
      if (sticky.ctrl) {
        const code = data.toUpperCase().charCodeAt(0);
        if (data === ' ') out = '\x00';
        else if (code >= 0x40 && code <= 0x5f) out = String.fromCharCode(code & 0x1f);
      }
      if (sticky.alt) out = '\x1b' + out;
      clearSticky();
      return sendInput(out);
    }
    sendInput(data);
  });
  term.onBinary((data) => sendInput(data, true));
  term.onResize(({ cols, rows }) => {
    // A frozen copy of the old grid would no longer line up.
    closeSelect();
    closeLink();
    sendCtl({ type: 'resize', cols, rows });
  });

  // `herdr` is herdr's prefix key: the next key is a command for herdr itself.
  // Change `seq` here if yours is not ctrl+space (herdr's default is ctrl+b,
  // which would be '\x02').
  const KEYS = [
    { label: 'esc', seq: '\x1b' },
    { label: '⇧tab', seq: '\x1b[Z', raw: true },
    { label: '↑', arrow: 'A' },
    { label: '↓', arrow: 'B' },
    { label: '⏎', seq: '\r' },
    { label: '⋯', action: 'more', name: 'More keys' },
  ];
  // `clear` empties what is typed in the terminal, such as the message an
  // agent puts back in its input box after Escape. It is ctrl+u, which deletes
  // back to the start of a line, repeated so that a text of many lines goes.
  const CLEAR_INPUT = '\x15'.repeat(40);
  // Behind `⋯`: the keys needed less often, then the tools for the page itself.
  const MORE_KEYS = [
    [
      { label: 'tab', seq: '\t' },
      { label: '←', arrow: 'D' },
      { label: '→', arrow: 'C' },
      { label: '^C', seq: '\x03', raw: true, name: 'Control C' },
      { label: 'clear', seq: CLEAR_INPUT, raw: true, name: 'Clear what is typed in the terminal' },
      { label: 'ctrl', mod: 'ctrl' },
      { label: 'alt', mod: 'alt' },
    ],
    [
      { label: 'copy', action: 'copy' },
      { label: 'paste', action: 'paste' },
      { label: 'keyboard', action: 'keyboard', name: 'Type straight into the terminal' },
      { label: 'A−', action: 'smaller', name: 'Smaller text' },
      { label: 'A+', action: 'bigger', name: 'Bigger text' },
      { label: 'herdr', seq: '\x00', name: 'herdr prefix key: the next key is a herdr command' },
    ],
  ];
  // A third row: what this tailherdr has set up (see the state), and a new
  // name for the workspace in front.
  function extraKeys() {
    const row = [];
    if (state.files) row.push({ label: 'files', action: 'files' });
    if (state.assistant) row.push({ label: 'assistant', action: 'assistant', tone: 'assistant', name: state.assistant.pane_id ? 'Go to the assistant' : 'Start the assistant' });
    if (canPush()) row.push({ label: 'notify', action: 'notify', name: pushId ? 'Turn notifications off' : 'Notify this device when an agent waits or finishes' });
    row.push({ label: 'rename', action: 'rename', name: 'Rename this workspace' });
    return row;
  }
  let moreOpen = false;

  function setMore(open) {
    if (moreOpen === open) return;
    moreOpen = open;
    renderKeys();
  }

  function pressKey(key) {
    if (key.mod) {
      sticky[key.mod] = !sticky[key.mod];
      return renderKeys();
    }
    if (key.action === 'more') return setMore(!moreOpen);
    // These take the screen or the keyboard, so the sheet gets out of the way.
    if (['keyboard', 'copy', 'paste', 'files', 'assistant', 'rename', 'notify'].includes(key.action)) moreOpen = false;
    if (key.action === 'notify') return renderKeys(), toggleNotify();
    if (key.action === 'rename') return renderKeys(), renameWorkspace();
    if (key.action === 'files') return renderKeys(), openFiles();
    if (key.action === 'assistant') return renderKeys(), openAssistant();
    if (key.action === 'keyboard') return setKeyboard(!keyboardOn);
    if (key.action === 'copy') return renderKeys(), openSelect();
    if (key.action === 'paste') return renderKeys(), pasteClipboard();
    if (key.action === 'smaller' || key.action === 'bigger') {
      fontSize = clamp(fontSize + (key.action === 'bigger' ? 1 : -1), 8, 24);
      store.set('fontSize', String(fontSize));
      term.options.fontSize = fontSize;
      return fitNow();
    }

    let out;
    if (key.arrow) {
      const mod = 1 + (sticky.alt ? 2 : 0) + (sticky.ctrl ? 4 : 0);
      if (mod > 1) out = `\x1b[1;${mod}${key.arrow}`;
      else out = (term.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + key.arrow;
    } else {
      out = key.seq;
      if (sticky.alt && !key.raw) out = '\x1b' + out;
    }
    clearSticky();
    sendInput(out);
  }

  function keyButton(key) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = key.label;
    if (key.name) btn.setAttribute('aria-label', key.name);
    if (key.name) btn.title = key.name;
    if (key.tone) btn.dataset.tone = key.tone;
    // `⋯` is also lit while ctrl or alt waits for its key, which may be out of sight.
    const on =
      (key.mod && sticky[key.mod]) ||
      (key.action === 'keyboard' && keyboardOn) ||
      (key.action === 'notify' && pushId) ||
      (key.action === 'more' && (moreOpen || sticky.ctrl || sticky.alt));
    btn.classList.toggle('on', !!on);
    if (key.mod || key.action === 'keyboard' || key.action === 'notify') btn.setAttribute('aria-pressed', String(!!on));
    if (key.action === 'more') btn.setAttribute('aria-expanded', String(moreOpen));
    // Keep focus (and the phone keyboard) wherever it already is.
    btn.addEventListener('mousedown', (ev) => ev.preventDefault());
    btn.addEventListener('click', () => pressKey(key));
    return btn;
  }

  function renderKeys() {
    $('keys').replaceChildren(...KEYS.map(keyButton));
    const more = $('keys-more');
    more.hidden = !moreOpen;
    const extra = extraKeys();
    more.replaceChildren(
      ...[...MORE_KEYS, ...(extra.length ? [extra] : [])].map((group) => {
        const row = document.createElement('div');
        row.append(...group.map(keyButton));
        return row;
      }),
    );
  }

  // A touch on the terminal puts the sheet of extra keys away.
  termEl.addEventListener('pointerdown', () => setMore(false));

  // herdr captures the mouse, so the wheel scrolls its panes. Phones have no
  // wheel: turn a vertical drag into wheel events and let xterm.js encode them.
  (() => {
    const SLOP = 12;
    const HOLD_MS = 600;
    let holdTimer = 0;
    let held = false;
    let single = false;
    let startX = 0;
    let startY = 0;
    let lastY = null;
    let acc = 0;
    let scrolling = false;

    termEl.addEventListener('touchstart', (ev) => {
      scrolling = false;
      held = false;
      acc = 0;
      clearTimeout(holdTimer);
      single = ev.touches.length === 1;
      if (!single) return (lastY = null);
      startX = ev.touches[0].clientX;
      startY = lastY = ev.touches[0].clientY;
      // Holding a finger still is how phones start a text selection.
      if (!composing) {
        holdTimer = setTimeout(() => {
          held = true;
          openSelect();
        }, HOLD_MS);
      }
    }, { passive: true });

    termEl.addEventListener('touchmove', (ev) => {
      if (lastY === null || ev.touches.length !== 1) return;
      const touch = ev.touches[0];
      if (!scrolling) {
        // A sloppy tap or a sideways swipe is not a scroll.
        const dx = Math.abs(touch.clientX - startX);
        const dy = Math.abs(touch.clientY - startY);
        if (dx >= SLOP || dy >= SLOP) clearTimeout(holdTimer);
        if (held || dy < SLOP || dy < dx) return;
        scrolling = true;
        lastY = touch.clientY;
        // Reading takes over from writing: put the keyboard away.
        if (composing) text.blur();
      }
      acc += lastY - touch.clientY;
      lastY = touch.clientY;
      const cell = Math.max(8, termEl.clientHeight / term.rows);
      while (Math.abs(acc) >= cell) {
        const dir = Math.sign(acc);
        acc -= dir * cell;
        // One line per event; pixel deltas get damped as trackpad input.
        term.element.dispatchEvent(new WheelEvent('wheel', {
          deltaY: dir,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: touch.clientX,
          clientY: touch.clientY,
          bubbles: true,
          cancelable: true,
        }));
      }
      ev.preventDefault();
    }, { passive: false });

    termEl.addEventListener('touchend', (ev) => {
      lastY = null;
      clearTimeout(holdTimer);
      if (held) {
        // The hold froze the screen for selecting; it is not also a tap in
        // herdr. Start the selection with the word that was under the finger.
        ev.preventDefault();
        setTimeout(() => selectWordAt(startX, startY), 0);
      } else if (scrolling) {
        // A drag must not also count as a tap on whatever is under the finger.
        ev.preventDefault();
      } else if (composing) {
        // First tap while writing only puts the keyboard away; it should not
        // also click something in herdr that was half hidden a moment ago.
        ev.preventDefault();
        text.blur();
      } else if (single) {
        // A tap on a web address offers to open it instead of clicking herdr.
        const url = linkAtPoint(startX, startY);
        if (url) {
          ev.preventDefault();
          showLink(url, startY);
        }
      }
    }, { passive: false });

    // With a mouse, plain clicks belong to herdr; ctrl or cmd makes it a link click.
    termEl.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || !(ev.metaKey || ev.ctrlKey)) return;
      const url = linkAtPoint(ev.clientX, ev.clientY);
      if (!url) return;
      ev.preventDefault();
      ev.stopPropagation();
      showLink(url, ev.clientY);
    }, true);

    termEl.addEventListener('touchcancel', () => {
      lastY = null;
      clearTimeout(holdTimer);
    });
  })();

  // ------------------------------------------------------------ layout

  // While the composer is open the terminal keeps its size and is anchored to
  // the bottom of the shrinking space, so the keyboard covers its top rows
  // instead of forcing herdr to re-wrap everything (twice per message, and on
  // the computer's screen too).
  let composing = false;
  let pinnedHeight = 0;
  let fitTimer = 0;
  let unpinTimer = 0;
  let lastWidth = window.innerWidth;
  let tallBack = null; // the size to go back to after a tall moment (see setTall)
  let tallTimer = 0;

  function fitNow() {
    clearTimeout(fitTimer);
    if (pinnedHeight || tallBack) return;
    try {
      fit.fit();
    } catch {}
  }

  // While the call's voice reads an agent, the terminal is tall for a moment:
  // a full-screen agent then draws its whole reply, which the voice reads off
  // the screen. A cover hides the terminal until it is back to its size.
  function setTall(rows) {
    clearTimeout(tallTimer);
    if (rows && !tallBack) {
      tallBack = { cols: term.cols, rows: term.rows };
      $('term-wrap').classList.add('reading');
      term.resize(term.cols, rows);
      // Never left tall, whatever becomes of the call.
      tallTimer = setTimeout(() => setTall(0), 4000);
    } else if (!rows && tallBack) {
      const back = tallBack;
      tallBack = null;
      term.resize(back.cols, back.rows);
      scheduleFit();
      setTimeout(() => tallBack || $('term-wrap').classList.remove('reading'), 250);
    }
  }

  // The keyboard animates the viewport through many sizes; resize once at the end.
  function scheduleFit() {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(fitNow, 120);
  }

  function pin() {
    clearTimeout(unpinTimer);
    if (pinnedHeight) return;
    pinnedHeight = termEl.clientHeight;
    if (!pinnedHeight) return;
    termEl.style.top = 'auto';
    termEl.style.height = pinnedHeight + 'px';
  }

  function unpin() {
    clearTimeout(unpinTimer);
    if (!pinnedHeight) return;
    pinnedHeight = 0;
    termEl.style.top = '';
    termEl.style.height = '';
    fitNow();
  }

  // Once the composer has closed, let go as soon as the space is back to what
  // it was (no resize needed), or when the layout has been still for a while.
  function settleUnpin() {
    if (!pinnedHeight || composing) return;
    if (wrap.clientHeight >= pinnedHeight - 1) return unpin();
    clearTimeout(unpinTimer);
    unpinTimer = setTimeout(unpin, 700);
  }

  function onSpaceChanged() {
    if (pinnedHeight) settleUnpin();
    else scheduleFit();
  }

  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  document.documentElement.classList.toggle('standalone', standalone);

  function layout() {
    const vv = window.visualViewport;
    const app = $('app');
    const root = document.documentElement;
    const height = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;
    // Opened from the Home Screen, iOS shrinks innerHeight along with the
    // visual viewport, so the height without a keyboard comes from the document.
    const closed = Math.max(window.innerHeight, root.clientHeight);
    root.classList.toggle('keyboard', !!vv && closed - vv.height > 100);
    if (standalone) {
      // See the notes on these classes in style.css.
      const probe = $('lvh');
      root.classList.toggle('short-view', probe.getBoundingClientRect().height - closed > 20);
      root.classList.toggle('under-bar', parseFloat(getComputedStyle(probe).paddingTop) > 0);
    }
    app.style.height = height + 'px';
    app.style.top = top + 'px';
    // About five lines, but never more than 40% of what the keyboard leaves.
    app.style.setProperty('--composer-max', Math.round(Math.min(130, height * 0.4)) + 'px');
    onSpaceChanged();
  }

  if (window.visualViewport) {
    visualViewport.addEventListener('resize', layout);
    visualViewport.addEventListener('scroll', layout);
  }
  window.addEventListener('resize', () => {
    if (window.innerWidth !== lastWidth) {
      // Rotation changes the column count; that cannot wait for the composer.
      lastWidth = window.innerWidth;
      text.blur();
      unpin();
    }
    layout();
  });
  new ResizeObserver(onSpaceChanged).observe(wrap);

  // ------------------------------------------------------------ api

  async function api(method, path, body, contentType) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      const raw = body instanceof Blob;
      init.headers['Content-Type'] = raw ? contentType : 'application/json';
      init.body = raw ? body : JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new Error('Cannot reach tailherdr');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) throw new Error((data && data.error && data.error.message) || `Request failed (${res.status})`);
    return data;
  }

  // ------------------------------------------------------------ herdr state

  let state = { focused_pane_id: null, focused_area: null, panes: [], files: false, assistant: null, push: null };
  let stateError = '';
  let extrasShown = '';
  let lastActivity = 0;
  let lastClaim = 0;

  function paneName(p) {
    return `${p.workspace} · ${p.agent || 'shell'}`;
  }

  function currentTarget() {
    return state.panes.find((p) => p.pane_id === state.focused_pane_id) || null;
  }

  // herdr calls an agent "done" only until its tab is looked at, so the agent
  // in front of you would never be shown as done: it goes from working
  // straight to idle, and one that finished unseen turns idle the moment focus
  // reaches it. The page keeps "done" for it: an agent that finished while it
  // had focus, or was done when focus came to it, stays done here until focus
  // leaves it or it starts working again.
  let finishedPane = null;
  const statusBefore = new Map();
  function noteFinished() {
    const target = currentTarget();
    if (!target || target.pane_id !== finishedPane) finishedPane = null;
    if (target) {
      const before = statusBefore.get(target.pane_id);
      if (target.status !== 'idle') finishedPane = null;
      else if (before === 'working' || before === 'done') finishedPane = target.pane_id;
    }
    statusBefore.clear();
    for (const p of state.panes) statusBefore.set(p.pane_id, p.status);
  }

  function renderTarget() {
    const target = currentTarget();
    text.placeholder = target ? paneName(target) : stateError || 'No pane focused';
    // The line of light above the keys takes the colour of this state.
    const finished = target && target.pane_id === finishedPane && target.status === 'idle';
    document.documentElement.dataset.agent = finished ? 'done' : (target && target.status) || '';
    updateSend();
  }

  // herdr sizes a tab for whichever client last typed in it or resized.
  // Prompts sent from the composer are neither, so after a keypress on the
  // computer the tab stays computer-sized and this page shows a cropped corner
  // of it, without the newest lines. Nudging the size takes the tab back.
  function claimSize() {
    const area = state.focused_area;
    if (!area || (area.width <= term.cols && area.height <= term.rows)) return;
    if (!ws || ws.readyState !== WebSocket.OPEN || Date.now() - lastClaim < 1500) return;
    lastClaim = Date.now();
    const { cols, rows } = term;
    sendCtl({ type: 'resize', cols, rows: rows - 1 });
    setTimeout(() => sendCtl({ type: 'resize', cols: term.cols, rows: term.rows }), 60);
  }

  // Returns true if this page had to re-attach because focus moved elsewhere.
  async function refreshState() {
    let moved = false;
    try {
      // A device that gets notifications says when its page is in view, so
      // that it is not also notified of what it can see, and when it is on a
      // call, where the voice says it and a tap would end the call. A call
      // whose line is lost says nothing, so it does not count.
      const onCall = document.body.classList.contains('calling') && $('callbar').dataset.state !== 'lost' ? '&call=1' : '';
      state = await api('GET', pushId && !document.hidden ? `api/state?here=${pushId}${onCall}` : 'api/state');
      stateError = '';
      noteFinished();
      pushResume();
      openNotified();
      const focus = state.focused_pane_id;
      if (shownFocus === undefined || Date.now() - lastTermInput < 4000) {
        shownFocus = focus;
      } else if (focus !== shownFocus) {
        // Focus changed without any input from this page, so it was changed on
        // another screen and this view is now showing something else. Prompts
        // go to the shared focus: follow it rather than send somewhere unseen.
        moved = true;
        reattach();
      }
    } catch (err) {
      // What is set up does not change because one request failed.
      state = { focused_pane_id: null, focused_area: null, panes: [], files: state.files, assistant: state.assistant, push: state.push };
      stateError = err.message;
    }
    renderTarget();
    const extras = JSON.stringify([state.files, state.assistant && !!state.assistant.pane_id, !!state.push]);
    if (extras !== extrasShown) {
      extrasShown = extras;
      renderKeys();
    }
    if (call) tellFocus(call);
    // Only while this page is in use: an open but idle page must not keep
    // taking the size away from someone typing at the computer.
    if (!moved && Date.now() - lastActivity < 4000) claimSize();
    return moved;
  }

  // ------------------------------------------------------------ notifications

  // Optional (see the server's settings): this device is told, through its
  // push service, when an agent starts waiting or finishes. Offered where the
  // page itself can subscribe, which is Safari and Home Screen apps from iOS
  // 18.4: there the phone shows the notification without code of this page.
  let pushId = null; // set while this device is subscribed
  let pushResumed = false;
  const canPush = () => !!state.push && 'pushManager' in window && 'Notification' in window;

  const keyBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const keyText = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function pushRegister(sub) {
    const res = await api('POST', 'api/push/on', { subscription: sub.toJSON(), path: new URL('.', location.href).pathname });
    pushId = res.id;
    return res;
  }

  // Once per page load: a device that subscribed earlier says so again. A
  // subscription made for another server key is of no use and is dropped.
  async function pushResume() {
    if (pushResumed || !canPush()) return;
    pushResumed = true;
    try {
      const sub = await window.pushManager.getSubscription();
      if (!sub) return;
      const made = sub.options && sub.options.applicationServerKey;
      if (made && keyText(made) !== state.push) return void (await sub.unsubscribe());
      await pushRegister(sub);
      renderKeys();
    } catch {}
  }

  async function toggleNotify() {
    // Asked before anything else: a phone only lets a tap ask this.
    const allowed = pushId ? null : Notification.requestPermission();
    try {
      if (pushId) {
        const sub = await window.pushManager.getSubscription();
        if (sub) {
          await api('POST', 'api/push/off', { endpoint: sub.endpoint }).catch(() => {});
          await sub.unsubscribe();
        }
        pushId = null;
        toast('Notifications off');
      } else {
        if ((await allowed) !== 'granted') throw new Error('Notifications are not allowed for this app');
        const sub = await window.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(state.push) });
        const res = await pushRegister(sub);
        if (res.test === undefined || (res.test >= 200 && res.test < 300)) toast('Notifications on. A test is on its way.');
        else toast(`Subscribed, but the test was not accepted (${res.test || 'no answer'})`, true);
      }
    } catch (err) {
      toast(err.message || 'Could not set up notifications', true);
    }
    renderKeys();
  }

  // A tap on a notification opens the page with the agent it was about.
  let notifiedPane = new URLSearchParams(location.search).get('pane');
  if (notifiedPane !== null) history.replaceState(null, '', location.pathname);

  function openNotified() {
    const id = notifiedPane;
    if (id === null) return;
    notifiedPane = null;
    if (id === state.focused_pane_id || !state.panes.some((p) => p.pane_id === id && p.agent)) return;
    // Not this page's own doing as far as the terminal knows: re-attach.
    api('POST', 'api/focus', { pane_id: id })
      .then(() => ((lastTermInput = 0), refreshState()))
      .catch(() => {});
  }

  function noteActivity() {
    // A touch on the locked screen is not somebody using the page.
    if (!$('touchlock').hidden) return;
    lastActivity = Date.now();
    claimSize();
  }
  document.addEventListener('pointerdown', noteActivity, true);
  document.addEventListener('keydown', noteActivity, true);

  setInterval(() => {
    if (!document.hidden) refreshState();
  }, 2500);

  // ------------------------------------------------------------ copy and paste

  // Same rule as the server applies to prompts: no control characters, so
  // clipboard contents cannot carry escape sequences into a pane.
  function plainText(s) {
    return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  }

  async function toClipboard(s) {
    try {
      await navigator.clipboard.writeText(s);
      return true;
    } catch {
      return false;
    }
  }

  // Line-drawing and block characters: herdr's borders, never part of a word.
  const isWordChar = (ch) => ch.trim() !== '' && !/[\u2500-\u259f]/.test(ch);

  // ---- selecting on the screen
  //
  // The live terminal cannot be selected: xterm.js redraws its rows many times
  // a second, which would drop a selection, and herdr takes taps and drags as
  // clicks and scrolling. So selecting works on a frozen copy of the rows laid
  // over the terminal. The copy is ordinary page text, and the browser's own
  // selection (handles, Copy bubble) works on it.

  const snap = $('snap');
  let selecting = false;
  let lastSel = '';
  let snapCols = 0;

  // What a selection in the frozen copy should put on the clipboard: rows are
  // padded with spaces to the full width, which nobody wants pasted.
  function tidy(s) {
    return s
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((line) => line.replace(/\s+$/, ''))
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
  }

  // Whether the break between two screen rows is only there because the text
  // ran out of room, and if so what to put in its place. The program in the
  // pane wraps its own text, so this is worked out from the rows: a break is a
  // wrap when the next row's first word would not have fitted on this one.
  // Returns null for a real line break.
  function wrapJoin(above, below, width) {
    const a = above.replace(/\s+$/, '');
    const b = below.replace(/\s+$/, '');
    const hasText = (t) => /[^\s\u2500-\u259f]/.test(t);
    if (!hasText(a) || !hasText(b)) return null;
    const indent = b.length - b.trimStart().length;
    const first = b.trimStart().split(/\s/)[0];
    // A list or prompt marker starts something new however full the row above
    // is. It has text after it; a lone "404." is the end of a sentence.
    if (/^([-*+•●❯>$#]|\d{1,2}[.)])\s+\S/.test(b.trimStart())) return null;
    if (a.length + 1 + first.length <= width - 1) return null;
    // Cut in the middle of something: a word too long for any row (an
    // address, a path), or a terminal wrapping a full row at the left edge.
    const last = a.split(/\s/).pop();
    const full = a.length >= width - 1;
    if (full && (last.length + first.length > width - indent || (indent === 0 && a.length >= width))) return '';
    return ' ';
  }

  // The selected text, with rows that were only wrapped put back together.
  function unwrapSelection(range) {
    const rowsEl = snap.querySelector('.xterm-rows');
    if (!rowsEl) return null;
    const rows = [...rowsEl.children];
    const texts = rows.map((r) => r.textContent.replace(/\u00a0/g, ' '));
    const locate = (node, offset) => {
      if (node === rowsEl) return offset < rows.length ? { i: offset, at: 0 } : { i: rows.length - 1, at: texts[rows.length - 1].length };
      let row = node;
      while (row && row.parentNode !== rowsEl) row = row.parentNode;
      if (!row) return null;
      const r = document.createRange();
      r.selectNodeContents(row);
      r.setEnd(node, offset);
      return { i: rows.indexOf(row), at: r.toString().length };
    };
    const from = locate(range.startContainer, range.startOffset);
    const to = locate(range.endContainer, range.endOffset);
    if (!from || !to || to.i < from.i) return null;
    let out = '';
    for (let i = from.i; i <= to.i; i++) {
      const part = texts[i].slice(i === from.i ? from.at : 0, i === to.i ? to.at : undefined).replace(/\s+$/, '');
      if (i === from.i) {
        out = part;
        continue;
      }
      const join = wrapJoin(texts[i - 1], texts[i], snapCols);
      out += join === null ? '\n' + part : join + part.replace(/^\s+/, '');
    }
    return out.replace(/^\n+|\n+$/g, '');
  }

  function liveSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed || !snap.contains(sel.anchorNode)) return '';
    const joined = unwrapSelection(sel.getRangeAt(0));
    return joined === null ? tidy(sel.toString()) : joined;
  }

  function renderSelection() {
    // Tapping a button can clear the selection before the tap arrives, so the
    // last one made stays on offer.
    $('sel-copy').disabled = !lastSel;
    $('sel-hint').textContent = lastSel ? lastSel.replace(/\s+/g, ' ') : 'Hold a word to select';
  }

  function openSelect() {
    const screen = term.element.querySelector('.xterm-screen');
    const rows = term.element.querySelector('.xterm-rows');
    if (!screen || !rows) return openCopy();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    setTray(false);
    closeLink();
    const outer = wrap.getBoundingClientRect();
    const box = screen.getBoundingClientRect();
    const holder = document.createElement('div');
    // xterm.js scopes its font and colour rules to these classes.
    holder.className = [...term.element.classList].filter((c) => c === 'xterm' || c.startsWith('xterm-dom-renderer-owner-')).join(' ');
    holder.style.cssText = `position:absolute;left:${box.left - outer.left}px;top:${box.top - outer.top}px;width:${box.width}px;height:${box.height}px`;
    holder.append(rows.cloneNode(true));
    snap.textContent = '';
    snap.append(holder);
    snap.hidden = false;
    $('selbar').hidden = false;
    document.body.classList.add('selecting');
    selecting = true;
    snapCols = term.cols;
    lastSel = '';
    renderSelection();
  }

  function closeSelect() {
    if (!selecting) return;
    selecting = false;
    snap.hidden = true;
    snap.textContent = '';
    $('selbar').hidden = true;
    document.body.classList.remove('selecting');
    lastSel = '';
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }

  // Selects the run of non-space characters at a point of the frozen copy.
  function selectWordAt(x, y) {
    if (!selecting) return;
    let node = null;
    let offset = 0;
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) [node, offset] = [r.startContainer, r.startOffset];
    } else if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) [node, offset] = [p.offsetNode, p.offset];
    }
    if (!node || node.nodeType !== Node.TEXT_NODE || !snap.contains(node)) return;
    const rows = snap.querySelector('.xterm-rows');
    let row = node.parentNode;
    while (row && row.parentNode !== rows) row = row.parentNode;
    if (!row) return;

    const nodes = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const line = nodes.map((n) => n.data).join('');
    let at = offset;
    for (const n of nodes) {
      if (n === node) break;
      at += n.data.length;
    }
    // The caret sits between two characters; either may be the one touched.
    if (at >= line.length || !isWordChar(line[at])) at -= 1;
    if (at < 0 || !isWordChar(line[at])) return;
    let start = at;
    let end = at + 1;
    while (start > 0 && isWordChar(line[start - 1])) start--;
    while (end < line.length && isWordChar(line[end])) end++;

    const locate = (pos) => {
      for (const n of nodes) {
        if (pos <= n.data.length) return [n, pos];
        pos -= n.data.length;
      }
      return [nodes[nodes.length - 1], nodes[nodes.length - 1].data.length];
    };
    const range = document.createRange();
    range.setStart(...locate(start));
    range.setEnd(...locate(end));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  document.addEventListener('selectionchange', () => {
    if (!selecting) return;
    const now = liveSelection();
    if (now) lastSel = now;
    renderSelection();
  });

  // The phone's own Copy bubble: same tidying as the button.
  snap.addEventListener('copy', (ev) => {
    const s = liveSelection();
    if (!s || !ev.clipboardData) return;
    ev.clipboardData.setData('text/plain', s);
    ev.preventDefault();
    toast('Copied');
    setTimeout(closeSelect, 0);
  });

  $('sel-copy').addEventListener('click', async () => {
    const s = liveSelection() || lastSel;
    if (!s) return;
    if (!(await toClipboard(s))) return toast('Could not copy. Use the Copy bubble on the selection.', true);
    closeSelect();
    toast('Copied');
  });
  $('sel-all').addEventListener('click', () => {
    closeSelect();
    openCopy();
  });
  $('sel-done').addEventListener('click', closeSelect);
  for (const id of ['sel-copy', 'sel-all', 'sel-done']) $(id).addEventListener('mousedown', (ev) => ev.preventDefault());

  // ---- links
  //
  // herdr draws each pane itself, so a long address reaches this page already
  // cut into screen rows, with nothing saying the rows belong together. A row
  // that runs to the right edge is taken to continue on the next one.

  const EDGE = 2;
  const MAX_ROWS = 8;

  // One string per column; '' is the second half of a wide character.
  function rowCells(y) {
    const buf = term.buffer.active;
    const line = y >= 0 && y < term.rows ? buf.getLine(buf.viewportY + y) : null;
    if (!line) return null;
    const cells = [];
    for (let x = 0; x < term.cols; x++) {
      const cell = line.getCell(x);
      cells.push(!cell ? ' ' : cell.getWidth() === 0 ? '' : cell.getChars() || ' ');
    }
    return cells;
  }

  const inWord = (cells, x) => cells[x] === '' || isWordChar(cells[x]);

  function wordAround(cells, x) {
    if (!inWord(cells, x)) return null;
    let start = x;
    let end = x;
    while (start > 0 && inWord(cells, start - 1)) start--;
    while (end < cells.length - 1 && inWord(cells, end + 1)) end++;
    return [start, end];
  }

  function firstWord(cells) {
    const x = cells.findIndex((_, i) => inWord(cells, i));
    return x < 0 ? null : wordAround(cells, x);
  }

  function lastWord(cells) {
    for (let x = cells.length - 1; x >= 0; x--) if (inWord(cells, x)) return wordAround(cells, x);
    return null;
  }

  const reachesEdge = (word) => word[1] >= term.cols - 1 - EDGE;

  function trimUrl(url) {
    for (;;) {
      const last = url[url.length - 1];
      const count = (ch) => url.split(ch).length - 1;
      if ('.,;:!?\'"*>'.includes(last)) url = url.slice(0, -1);
      else if (last === ')' && count(')') > count('(')) url = url.slice(0, -1);
      else if (last === ']' && count(']') > count('[')) url = url.slice(0, -1);
      else if (last === '}' && count('}') > count('{')) url = url.slice(0, -1);
      else return url;
    }
  }

  // The web address at a cell of the screen, or null.
  function linkAt(row, col) {
    let cells = rowCells(row);
    const word = cells && wordAround(cells, col);
    if (!word) return null;
    let joined = cells.slice(word[0], word[1] + 1).join('');
    let at = cells.slice(word[0], col + 1).join('').length - 1;

    // Rows above, when this word starts its row and the one before ran out of room.
    let head = word;
    let headCells = cells;
    for (let y = row - 1; y > row - MAX_ROWS; y--) {
      const first = firstWord(headCells);
      const above = rowCells(y);
      const prev = above && lastWord(above);
      if (!prev || first[0] !== head[0] || !reachesEdge(prev)) break;
      const part = above.slice(prev[0], prev[1] + 1).join('');
      joined = part + joined;
      at += part.length;
      head = prev;
      headCells = above;
    }
    // Rows below, while the word runs to the edge.
    let tail = word;
    let tailCells = cells;
    for (let y = row + 1; y < row + MAX_ROWS; y++) {
      const last = lastWord(tailCells);
      const below = rowCells(y);
      const next = below && firstWord(below);
      if (!next || last[1] !== tail[1] || !reachesEdge(tail)) break;
      joined += below.slice(next[0], next[1] + 1).join('');
      tail = next;
      tailCells = below;
    }

    for (const m of joined.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
      const url = trimUrl(m[0]);
      if (at < m.index || at >= m.index + url.length) continue;
      try {
        const parsed = new URL(url);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) return url;
      } catch {}
    }
    return null;
  }

  function linkAtPoint(x, y) {
    const screen = term.element.querySelector('.xterm-screen');
    if (!screen) return null;
    const box = screen.getBoundingClientRect();
    if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return null;
    const col = clamp(Math.floor((x - box.left) / (box.width / term.cols)), 0, term.cols - 1);
    const row = clamp(Math.floor((y - box.top) / (box.height / term.rows)), 0, term.rows - 1);
    // A finger is wider than a character: try the neighbours on the same row.
    for (const c of [col, col - 1, col + 1]) {
      const url = c >= 0 && c < term.cols ? linkAt(row, c) : null;
      if (url) return url;
    }
    return null;
  }

  // Nothing opens on the first tap: the address is shown in full first, both
  // because rows may have been joined wrongly and because it came from a
  // program's output.
  function showLink(url, y) {
    setTray(false);
    const box = wrap.getBoundingClientRect();
    $('link-url').textContent = url;
    $('link-open').href = url;
    $('link').classList.toggle('top', y > box.top + box.height / 2);
    $('link').hidden = false;
  }

  function closeLink() {
    $('link').hidden = true;
    $('link-open').removeAttribute('href');
  }

  $('link-open').addEventListener('click', () => setTimeout(closeLink, 0));
  $('link-copy').addEventListener('click', async () => {
    const ok = await toClipboard($('link-url').textContent);
    closeLink();
    toast(ok ? 'Link copied' : 'Could not copy the link', !ok);
  });

  // A touch anywhere else puts the link card and the frozen screen away.
  document.addEventListener('pointerdown', (ev) => {
    if (!$('link').hidden && !ev.target.closest('#link')) closeLink();
    if (selecting && !ev.target.closest('#snap, #selbar')) closeSelect();
  }, true);

  // ---- all of a pane's text

  let copyText = '';

  function closeCopy() {
    $('copy').hidden = true;
    $('copy-text').textContent = '';
    copyText = '';
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
  }

  // Shows the focused pane's recent output as selectable text. Select part of
  // it the way the phone normally does, or take all of it with one button.
  async function openCopy() {
    const target = currentTarget();
    if (!target) return toast(stateError || 'No pane is focused', true);
    const view = $('copy');
    const body = $('copy-text');
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    setTray(false);
    $('copy-title').textContent = paneName(target);
    $('copy-all').disabled = true;
    body.className = 'note';
    body.textContent = 'Loading…';
    copyText = '';
    view.hidden = false;
    try {
      const res = await api('GET', 'api/read?pane_id=' + encodeURIComponent(target.pane_id));
      if (view.hidden) return;
      copyText = res.text;
      body.className = copyText ? '' : 'note';
      body.textContent = copyText || 'This pane has no text yet.';
      $('copy-all').disabled = !copyText;
      // Newest output is at the end, as in the terminal.
      body.scrollTop = body.scrollHeight;
    } catch (err) {
      if (view.hidden) return;
      body.className = 'note';
      body.textContent = err.message;
    }
  }

  async function copyAll() {
    if (!copyText) return;
    let ok = await toClipboard(copyText);
    if (!ok) {
      // Older browsers: select everything and use the legacy command.
      try {
        const range = document.createRange();
        range.selectNodeContents($('copy-text'));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        ok = document.execCommand('copy');
      } catch {}
    }
    if (!ok) return toast('Could not copy. Select the text and copy it by hand.', true);
    closeCopy();
    toast('Copied');
  }

  // Types the clipboard into the terminal. xterm.js marks it as a paste when
  // the program asked for that, so a shell does not run it line by line.
  async function pasteClipboard() {
    let data;
    try {
      data = await navigator.clipboard.readText();
    } catch {
      return toast('The browser did not allow reading the clipboard. Paste into the message box instead.', true);
    }
    data = plainText(data || '');
    if (!data) return toast('Nothing to paste');
    clearSticky();
    term.paste(data);
  }

  $('copy-all').addEventListener('click', copyAll);
  $('copy-done').addEventListener('click', closeCopy);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    closeCopy();
    closeFiles();
    closeSelect();
    closeLink();
  });

  // ------------------------------------------------------------ files
  //
  // Optional. Agents put something in the files folder for you to look at;
  // this lists it, newest first, and shows or downloads a file. A page from
  // the folder is shown in a sandbox (the server says so too), and Markdown is
  // built element by element, so a file never becomes part of this page.

  const TEXT_LIMIT = 1.5 * 1024 * 1024;
  let filesShown = 0;

  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  function sizeText(n) {
    if (n < 1000) return `${n} B`;
    if (n < 1e6) return `${Math.round(n / 1000)} kB`;
    return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
  }

  function ageText(ms) {
    const min = Math.round((Date.now() - ms) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
    if (min < 7 * 24 * 60) return `${Math.round(min / 60 / 24)} d ago`;
    return new Date(ms).toLocaleDateString();
  }

  const fileUrl = (path, download) => 'files/' + path.split('/').map(encodeURIComponent).join('/') + (download ? '?download=1' : '');

  // Where a picture named in a Markdown file is, if it is in the files folder.
  function nearbyFile(dir, src) {
    if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src)) return src;
    if (/^[a-z][a-z0-9+.-]*:|^\/|\\/i.test(src)) return null;
    const parts = dir ? dir.split('/') : [];
    for (const part of src.split(/[?#]/)[0].split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else {
        try {
          parts.push(decodeURIComponent(part));
        } catch {
          return null;
        }
      }
    }
    return parts.length ? fileUrl(parts.join('/')) : null;
  }

  function mdInline(parent, pieces, dir) {
    for (const p of pieces) {
      if (p.t === 'text') parent.append(p.v);
      else if (p.t === 'code') parent.append(el('code', p.v));
      else if (p.t === 'br') parent.append(el('br'));
      else if (p.t === 'image') {
        const src = nearbyFile(dir, p.src);
        if (!src) {
          parent.append(p.alt || p.src);
          continue;
        }
        const img = el('img');
        img.alt = p.alt;
        img.loading = 'lazy';
        img.src = src;
        parent.append(img);
      } else {
        let node;
        if (p.t === 'link' && /^(https?:\/\/|mailto:)/i.test(p.href)) {
          node = el('a');
          node.href = p.href;
          node.target = '_blank';
          node.rel = 'noopener noreferrer';
        } else {
          node = el({ strong: 'strong', em: 'em', del: 'del' }[p.t] || 'span');
        }
        mdInline(node, p.c, dir);
        parent.append(node);
      }
    }
  }

  function mdBlocks(parent, blocks, dir) {
    for (const b of blocks) {
      if (b.type === 'heading') {
        const h = el('h' + b.level);
        mdInline(h, b.inline, dir);
        parent.append(h);
      } else if (b.type === 'para') {
        const para = el('p');
        mdInline(para, b.inline, dir);
        parent.append(para);
      } else if (b.type === 'code') {
        const pre = el('pre');
        pre.append(el('code', b.text));
        parent.append(pre);
      } else if (b.type === 'rule') {
        parent.append(el('hr'));
      } else if (b.type === 'quote') {
        const quote = el('blockquote');
        mdBlocks(quote, b.blocks, dir);
        parent.append(quote);
      } else if (b.type === 'list') {
        const list = el(b.ordered ? 'ol' : 'ul');
        if (b.ordered && b.start !== 1) list.start = b.start;
        for (const item of b.items) {
          const li = el('li');
          // A plain item is its text; only a longer one keeps paragraphs.
          if (item.length && item[0].type === 'para' && item.slice(1).every((x) => x.type === 'list')) {
            mdInline(li, item[0].inline, dir);
            mdBlocks(li, item.slice(1), dir);
          } else {
            mdBlocks(li, item, dir);
          }
          list.append(li);
        }
        parent.append(list);
      } else if (b.type === 'table') {
        const table = el('table');
        const row = (cells, tag) => {
          const tr = el('tr');
          for (const cell of cells) {
            const td = el(tag);
            mdInline(td, cell, dir);
            tr.append(td);
          }
          return tr;
        };
        const head = el('thead');
        head.append(row(b.head, 'th'));
        const body = el('tbody');
        body.append(...b.rows.map((cells) => row(cells, 'td')));
        table.append(head, body);
        const wrap = el('div', '', 'table');
        wrap.append(table);
        parent.append(wrap);
      }
    }
  }

  function closeFiles() {
    filesShown++;
    $('files').hidden = true;
    // Also stops a page that was being shown.
    $('files-view').replaceChildren();
    $('files-list').replaceChildren();
  }

  function openFiles() {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    setTray(false);
    $('files').hidden = false;
    listFiles();
  }

  async function listFiles() {
    const shown = ++filesShown;
    const list = $('files-list');
    const view = $('files-view');
    $('files-title').textContent = 'Files';
    $('files-back').hidden = true;
    $('files-download').hidden = true;
    view.hidden = true;
    view.replaceChildren();
    list.hidden = false;
    if (!list.childElementCount) list.replaceChildren(el('p', 'Loading…', 'note'));
    let files;
    try {
      files = (await api('GET', 'api/files')).files;
    } catch (err) {
      if (shown === filesShown) list.replaceChildren(el('p', err.message, 'note'));
      return;
    }
    if (shown !== filesShown) return;
    if (!files.length) {
      list.replaceChildren(el('p', 'Nothing here yet. What an agent puts in the files folder shows up here.', 'note'));
      return;
    }
    list.replaceChildren(
      ...files.map((f) => {
        const cut = f.path.lastIndexOf('/');
        const row = el('button');
        row.type = 'button';
        row.append(el('span', f.path.slice(cut + 1), 'name'), el('span', [cut > 0 ? f.path.slice(0, cut) : '', ageText(f.mtime), sizeText(f.size)].filter(Boolean).join(' · '), 'about'));
        row.addEventListener('click', () => showFile(f));
        return row;
      }),
    );
  }

  async function showFile(f) {
    const shown = ++filesShown;
    const cut = f.path.lastIndexOf('/');
    const name = f.path.slice(cut + 1);
    const dir = cut > 0 ? f.path.slice(0, cut) : '';
    const view = $('files-view');
    $('files-title').textContent = name;
    $('files-back').hidden = false;
    const download = $('files-download');
    download.href = fileUrl(f.path, true);
    download.setAttribute('download', name);
    download.hidden = false;
    $('files-list').hidden = true;
    view.className = '';
    view.replaceChildren();
    view.hidden = false;
    view.scrollTop = 0;
    const note = (message) => view.replaceChildren(el('p', message, 'note'));

    if (f.kind === 'image') {
      const img = el('img');
      img.alt = name;
      img.src = fileUrl(f.path);
      // A tap switches between fitting the screen and full size.
      img.addEventListener('click', () => view.classList.toggle('zoomed'));
      view.className = 'picture';
      view.append(img);
    } else if (f.kind === 'html') {
      const frame = el('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.title = name;
      frame.src = fileUrl(f.path);
      view.append(frame);
    } else if (f.kind === 'markdown' || f.kind === 'text') {
      if (f.size > TEXT_LIMIT) return note('Too large to show here. Download it instead.');
      note('Loading…');
      let body;
      try {
        const res = await fetch(fileUrl(f.path));
        if (!res.ok) throw new Error(res.status === 404 ? 'This file is no longer there.' : `Could not load it (${res.status})`);
        body = await res.text();
      } catch (err) {
        if (shown === filesShown) note(err.message || 'Cannot reach tailherdr');
        return;
      }
      if (shown !== filesShown) return;
      let page = null;
      if (f.kind === 'markdown' && typeof window.parseMarkdown === 'function') {
        try {
          page = el('div', '', 'md');
          mdBlocks(page, window.parseMarkdown(body), dir);
        } catch {
          page = null;
        }
      }
      view.replaceChildren(page || el('pre', body, 'plain'));
    } else if (f.kind === 'pdf') {
      const open = el('a', 'Open the PDF');
      open.href = fileUrl(f.path);
      open.target = '_blank';
      open.rel = 'noopener';
      const para = el('p', '', 'note');
      para.append(open, ' in the browser, or download it.');
      view.append(para);
    } else {
      note('No preview for this kind of file. Download it instead.');
    }
  }

  $('files-done').addEventListener('click', closeFiles);
  $('files-back').addEventListener('click', listFiles);

  // ------------------------------------------------------------ assistant
  //
  // Optional. One agent session with a folder of its own, for what is not
  // about a code repository. The button goes to it, starting it first if it
  // is not running.

  let assistantBusy = false;

  // The workspace's name is the one in the composer's hint, and the one a
  // voice call says and listens for.
  async function renameWorkspace() {
    const target = currentTarget();
    if (!target) return toast('No pane focused', true);
    const name = window.prompt('Name for this workspace', target.workspace);
    if (name === null || !name.trim() || name.trim() === target.workspace) return;
    try {
      await api('POST', 'api/rename', { pane_id: target.pane_id, name });
      await refreshState();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function openAssistant() {
    if (assistantBusy) return;
    assistantBusy = true;
    const starting = !(state.assistant && state.assistant.pane_id);
    if (starting) toast('Starting the assistant…');
    try {
      const res = await api('POST', 'api/assistant');
      // Not this page's own doing as far as the terminal knows: re-attach.
      lastTermInput = 0;
      await refreshState();
      if (res.waiting) toast('The assistant asks something before it starts. Answer it in the terminal.');
      else if (res.started) toast('The assistant is ready');
    } catch (err) {
      toast(err.message, true);
    } finally {
      assistantBusy = false;
    }
  }

  // ------------------------------------------------------------ images

  const UPLOADABLE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  let attachments = [];

  // Phones hand over formats the agents can't read (HEIC); re-encode those.
  async function toUploadable(file) {
    if (UPLOADABLE.includes(file.type)) return file;
    let source;
    try {
      source = await createImageBitmap(file);
    } catch {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('This image format is not supported'));
        img.src = URL.createObjectURL(file);
      });
    }
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    canvas.getContext('2d').drawImage(source, 0, 0);
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not convert image'))), 'image/jpeg', 0.9);
    });
  }

  // Nothing about attachments takes up layout space: the picture button shows
  // how many there are, and tapping it opens a tray to review or remove them.
  function setTray(open) {
    $('tray').hidden = !open;
    $('attach').setAttribute('aria-expanded', String(open));
  }

  function renderAttachments() {
    const count = attachments.length;
    const badge = $('attach-count');
    badge.hidden = count === 0;
    badge.textContent = String(count);
    badge.classList.toggle('pending', attachments.some((a) => !a.name));
    $('attach').classList.toggle('has', count > 0);
    $('attach').setAttribute('aria-label', count === 0 ? 'Attach image' : `${count} image${count === 1 ? '' : 's'} attached`);

    const tray = $('tray');
    tray.textContent = '';
    if (count === 0) setTray(false);
    for (const item of attachments) {
      const el = document.createElement('div');
      el.className = 'thumb' + (item.name ? '' : ' pending');
      const img = document.createElement('img');
      img.src = item.preview;
      img.alt = 'Attached image';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Remove image');
      remove.addEventListener('click', () => removeAttachment(item));
      el.append(img, remove);
      tray.append(el);
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'thumb add';
    add.textContent = '+';
    add.setAttribute('aria-label', 'Attach another image');
    add.addEventListener('click', () => $('file').click());
    tray.append(add);
    updateSend();
  }

  function removeAttachment(item) {
    attachments = attachments.filter((a) => a !== item);
    URL.revokeObjectURL(item.preview);
    renderAttachments();
  }

  async function addImage(file) {
    const item = { preview: URL.createObjectURL(file), name: null };
    attachments.push(item);
    renderAttachments();
    try {
      const blob = await toUploadable(file);
      const saved = await api('POST', 'api/upload', blob, blob.type);
      item.name = saved.name;
      renderAttachments();
    } catch (err) {
      removeAttachment(item);
      toast(err.message, true);
    }
  }

  $('attach').addEventListener('mousedown', (ev) => ev.preventDefault());
  $('attach').addEventListener('click', () => {
    if (attachments.length === 0) $('file').click();
    else setTray($('tray').hidden);
  });
  $('tray').addEventListener('mousedown', (ev) => ev.preventDefault());
  // A touch anywhere else closes the tray.
  document.addEventListener('pointerdown', (ev) => {
    if (!$('tray').hidden && !ev.target.closest('#tray, #attach')) setTray(false);
  }, true);
  $('file').addEventListener('change', (ev) => {
    for (const file of ev.target.files) addImage(file);
    ev.target.value = '';
  });

  // ------------------------------------------------------------ composer

  let sending = false;

  // One line when closed (the draft is kept); grows with the text while open,
  // up to --composer-max, then scrolls inside.
  function autosize() {
    if (!composing) {
      text.style.height = '';
      text.scrollTop = 0;
      return;
    }
    const atEnd = text.selectionEnd === text.value.length;
    text.style.height = 'auto';
    text.style.height = text.scrollHeight + 2 + 'px';
    if (atEnd) text.scrollTop = text.scrollHeight;
  }

  function updateSend() {
    const ready = text.value.trim() !== '' || attachments.length > 0;
    const uploading = attachments.some((a) => !a.name);
    $('send').disabled = sending || uploading || !ready || !currentTarget();
  }

  async function send() {
    if ($('send').disabled) return;
    sending = true;
    updateSend();
    try {
      if (await refreshState()) throw new Error('Focus moved on another screen. Check the terminal, then send again.');
      const target = currentTarget();
      if (!target) throw new Error(stateError || 'No pane is focused');
      await api('POST', 'api/send', {
        pane_id: target.pane_id,
        text: text.value,
        images: attachments.map((a) => a.name),
      });
      text.value = '';
      store.set('draft', '');
      for (const a of attachments) URL.revokeObjectURL(a.preview);
      attachments = [];
      renderAttachments();
      toast(`Sent to ${paneName(target)}`);
      // Back to the full terminal to watch the reply.
      text.blur();
      autosize();
    } catch (err) {
      toast(err.message, true);
    } finally {
      sending = false;
      updateSend();
    }
  }

  // A draft wraps differently once the field has taken the call button's place.
  $('call').addEventListener('transitionend', (ev) => {
    if (ev.propertyName === 'margin-left') autosize();
  });

  text.value = store.get('draft', '');
  text.addEventListener('focus', () => {
    pin();
    composing = true;
    document.body.classList.add('composing');
    autosize();
  });
  text.addEventListener('blur', () => {
    composing = false;
    document.body.classList.remove('composing');
    autosize();
    settleUnpin();
  });
  text.addEventListener('input', () => {
    autosize();
    store.set('draft', text.value);
    updateSend();
  });
  text.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      send();
    }
  });
  text.addEventListener('paste', (ev) => {
    const files = [...(ev.clipboardData ? ev.clipboardData.files : [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    ev.preventDefault();
    files.forEach(addImage);
  });
  $('send').addEventListener('mousedown', (ev) => ev.preventDefault());
  $('send').addEventListener('click', send);

  // ------------------------------------------------------------ voice call

  // Optional. When the server has a voice service set up (voice/ in the repo),
  // a microphone button starts a call with it: the page offers a WebRTC
  // connection through the server, and the audio then flows directly between
  // this device and the voice service. During a call the composer makes room
  // for a call bar that shows what the service is doing and what it waits for.

  const callbar = $('callbar');
  const callAudio = $('call-audio');
  let call = null;

  const CALL_STATES = {
    connecting: 'Connecting…',
    lost: 'Reconnecting…',
    listening: 'Listening',
    hearing: 'Listening',
    thinking: 'Thinking…',
    speaking: 'Speaking',
    muted: 'Muted',
    hold: 'On hold',
  };

  function callState(c) {
    if (c.lost) return 'lost';
    if (!c.ready) return 'connecting';
    if (c.botSpeaking) return 'speaking';
    if (c.muted || c.micMuted) return 'muted';
    if (c.screen && c.screen.awake === false) return 'hold';
    if (c.userSpeaking) return 'hearing';
    return c.thinking ? 'thinking' : 'listening';
  }

  // Sounds, for a caller who is not looking: it listens again, it stopped
  // listening, the line is lost. Each is a few short notes: [hertz, start].
  const TONES = {
    wake: [[660, 0], [880, 0.1]],
    hold: [[660, 0], [440, 0.1]],
    lost: [[330, 0], [330, 0.2], [330, 0.4]],
  };
  let toneCtx = null;

  // Called from the tap that starts the call: a browser only lets a page make
  // sound once the user has touched it.
  function primeTones() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx && !toneCtx) toneCtx = new Ctx();
      if (toneCtx && toneCtx.state === 'suspended') toneCtx.resume().catch(() => {});
    } catch {}
  }

  function tone(kind) {
    if (!toneCtx) return;
    try {
      if (toneCtx.state === 'suspended') toneCtx.resume().catch(() => {});
      const start = toneCtx.currentTime + 0.02;
      for (const [hertz, at] of TONES[kind]) {
        const osc = toneCtx.createOscillator();
        const gain = toneCtx.createGain();
        osc.frequency.value = hertz;
        gain.gain.setValueAtTime(0.0001, start + at);
        gain.gain.exponentialRampToValueAtTime(0.2, start + at + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + at + 0.14);
        osc.connect(gain).connect(toneCtx.destination);
        osc.start(start + at);
        osc.stop(start + at + 0.15);
      }
    } catch {}
  }

  function actionButton(label, primary, onPress) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    if (primary) btn.className = 'primary';
    btn.addEventListener('click', onPress);
    return btn;
  }

  function renderCall() {
    const c = call;
    if (!c) return;
    const now = callState(c);
    callbar.dataset.state = now;
    const screen = c.screen || {};
    $('call-state').textContent = CALL_STATES[now];
    $('touchlock-state').textContent = CALL_STATES[now];
    $('touchlock').dataset.state = now;
    // With a service that can go on hold, a tap here wakes it or holds it.
    $('call-status').classList.toggle('tappable', typeof screen.awake === 'boolean' && c.ready && !c.lost);
    const waiting = screen.draft || screen.question;
    const about = waiting || screen.focus;
    // The number is what the user can say in place of the name.
    const number = screen.focus && about.pane_id === screen.focus.pane_id ? screen.focus.number : null;
    $('call-agent').textContent = about ? (number ? `${number} · ${about.agent}` : about.agent) : '';

    // A message that waits for its yes is shown in full on a card over the
    // bottom of the terminal. An agent's own question is on the terminal.
    const card = $('call-card-text');
    const shown = screen.draft ? `${screen.draft.agent}\n${screen.draft.text}` : '';
    $('call-card').hidden = !screen.draft;
    // Written only when it changes, so the place the user scrolled to stays.
    if (card.dataset.shown !== shown) {
      card.dataset.shown = shown;
      card.textContent = '';
      if (screen.draft) {
        const b = document.createElement('b');
        b.textContent = `Message for ${screen.draft.agent}: `;
        card.append(b, screen.draft.text);
      }
      card.scrollTop = 0;
    }

    const line = $('call-line');
    line.textContent = '';
    // On hold the caption says how to wake it, and a tap on it does.
    const asleep = now === 'hold' && !waiting;
    $('call-text').classList.toggle('tappable', asleep);
    if (asleep) {
      line.textContent = screen.wake_phrase ? `Say “${screen.wake_phrase}” or tap here to wake it.` : 'Tap here to wake it.';
    } else if (c.said) {
      line.textContent = c.said;
    } else if (c.heard) {
      const b = document.createElement('b');
      b.textContent = 'You: ';
      line.append(b, c.heard);
    }

    // The locked screen shows the same words. A tap does nothing there, so
    // on hold it only names the phrase.
    const cover = $('touchlock-line');
    if (asleep) cover.textContent = screen.wake_phrase ? `Say “${screen.wake_phrase}” to wake it.` : '';
    else cover.replaceChildren(...line.cloneNode(true).childNodes);

    // Rebuilt only when what is waiting changes, so a button is never swapped
    // out from under a finger by a new line of speech.
    // The buttons take the place of the caption while something waits.
    const actions = $('call-actions');
    actions.hidden = !waiting;
    $('call-text').hidden = !!waiting;
    const key = JSON.stringify([screen.draft || null, screen.question || null]);
    if (key !== c.actionsKey) {
      c.actionsKey = key;
      actions.textContent = '';
      if (screen.draft) {
        const send = actionButton('Send', true, () => callAsk(c, 'send'));
        // Auto-send: the button fills up over the time left before the
        // message goes out by itself.
        if (screen.draft.countdown) {
          send.classList.add('counting');
          send.style.setProperty('--secs', `${screen.draft.countdown}s`);
        }
        actions.append(actionButton('Drop', false, () => callAsk(c, 'drop')), send);
      } else if (screen.question) {
        const q = screen.question;
        actions.append(actionButton('Decline', false, () => callAsk(c, 'answer', { agent: q.agent, choice: 'no' })));
        if (q.plain_yes) actions.append(actionButton('Allow', true, () => callAsk(c, 'answer', { agent: q.agent, choice: 'yes' })));
      }
    }
    // Not while the service is still working out what to say about it: a
    // press then would be answered before the question has been put.
    for (const btn of actions.children) btn.disabled = c.busy || c.thinking;
    // The switch that makes a message go out without "Send it?".
    const auto = $('call-auto');
    auto.setAttribute('aria-pressed', String(c.autoSend));
    auto.disabled = !c.ready;
  }

  function setAutoSend(c, on) {
    if (c !== call) return;
    c.autoSend = on;
    store.set('voice.autosend', on ? '1' : '');
    rtviSend(c, 'client-message', { t: 'auto_send', d: { on } });
    renderCall();
  }

  // The call is on the agent this page shows: tell the service when that
  // changes, whoever changed it.
  function tellFocus(c) {
    const pane = state.focused_pane_id;
    if (c !== call || !c.ready || !pane || pane === c.toldPane) return;
    if (rtviSend(c, 'client-message', { t: 'focus', d: { pane_id: pane } })) c.toldPane = pane;
  }

  function rtviSend(c, type, data) {
    if (!c.dc || c.dc.readyState !== 'open') return false;
    c.dc.send(JSON.stringify({ label: 'rtvi-ai', type, id: String(++c.nextId), data }));
    return true;
  }

  // A button on the call bar. The service acts and says what it did.
  function callAsk(c, what, data) {
    if (c !== call || c.busy) return;
    if (!rtviSend(c, 'client-message', { t: what, d: data || {} })) return toast('The call is not connected', true);
    c.busy = true;
    clearTimeout(c.busyTimer);
    c.busyTimer = setTimeout(() => {
      c.busy = false;
      renderCall();
    }, 6000);
    renderCall();
  }

  function onCallMessage(c, raw) {
    if (c !== call || typeof raw !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg) return;
    if (msg.type === 'signalling') {
      // The service went away, for example for a restart: call it again.
      if (msg.message && msg.message.type === 'peerLeft') lostCall(c);
      return;
    }
    if (msg.label !== 'rtvi-ai') return;
    const d = msg.data || {};
    switch (msg.type) {
      case 'bot-ready':
        c.ready = true;
        c.lost = false;
        c.retries = 0;
        if (c.autoSend) rtviSend(c, 'client-message', { t: 'auto_send', d: { on: true } });
        tellFocus(c);
        break;
      case 'user-started-speaking':
        c.userSpeaking = true;
        break;
      case 'user-stopped-speaking':
        c.userSpeaking = false;
        break;
      case 'user-transcription':
        if (d.final && typeof d.text === 'string' && d.text.trim()) {
          c.heard = d.text.trim();
          c.said = '';
        }
        break;
      case 'bot-llm-started':
        clearTimeout(c.thinkTimer);
        c.thinking = true;
        break;
      case 'bot-llm-stopped':
        // A tool call sits between two runs of the model; don't flicker.
        clearTimeout(c.thinkTimer);
        c.thinkTimer = setTimeout(() => {
          c.thinking = false;
          renderCall();
        }, 1500);
        break;
      case 'bot-started-speaking':
        c.botSpeaking = true;
        break;
      case 'bot-stopped-speaking':
        c.botSpeaking = false;
        c.fresh = true;
        break;
      case 'bot-output':
        // Sent twice per sentence: when it starts to be spoken, and after.
        if (typeof d.text === 'string' && d.spoken === false && d.will_be_spoken !== false) {
          // A new stretch of speech replaces the last one.
          if (c.fresh) c.said = '';
          c.fresh = false;
          c.said = (c.said + ' ' + d.text).trim().slice(-600);
        }
        break;
      case 'server-message':
        if (d.kind === 'screen') {
          // The sound says what the bar shows: listening again, or on hold.
          const before = c.screen ? c.screen.awake : undefined;
          if (typeof before === 'boolean' && typeof d.awake === 'boolean' && before !== d.awake) {
            tone(d.awake ? 'wake' : 'hold');
          }
          c.screen = d;
          c.busy = false;
          setTall(d.tall || 0);
          // A countdown means the model is done: the buttons work at once.
          if (d.draft && d.draft.countdown) {
            clearTimeout(c.thinkTimer);
            c.thinking = false;
          }
          followCall(c);
        }
        break;
      case 'server-response':
        c.busy = false;
        break;
      case 'error-response':
        c.busy = false;
        toast(typeof d.error === 'string' ? d.error : 'That did not work', true);
        break;
      default:
        return;
    }
    renderCall();
  }

  // Shows the agent the call is about. herdr's focus is shared, so this moves
  // it on every screen attached to the session, as picking the agent in herdr
  // would. Only when the call turns to another agent, so that switching by
  // hand during a call is not undone a moment later.
  async function followCall(c) {
    const about = c.screen && (c.screen.draft || c.screen.question || c.screen.focus);
    if (!about || about.pane_id === c.followed) return;
    c.followed = about.pane_id;
    if (about.pane_id === state.focused_pane_id) return;
    try {
      await api('POST', 'api/focus', { pane_id: about.pane_id });
      // Not this page's own doing as far as the terminal knows: re-attach.
      lastTermInput = 0;
      if (c === call) await refreshState();
    } catch {}
  }

  async function sendCandidates(c) {
    if (!c.pcId || !c.candidates.length) return;
    const list = c.candidates.splice(0);
    try {
      await api('PATCH', 'api/voice/offer', { session: c.session, pc_id: c.pcId, candidates: list });
    } catch {}
  }

  async function keepAwake(c) {
    try {
      if (navigator.wakeLock && !document.hidden) c.wake = await navigator.wakeLock.request('screen');
    } catch {}
  }

  function micProblem(err) {
    if (err && err.name === 'NotAllowedError') return 'The microphone is not allowed for this page';
    if (err && err.name === 'NotFoundError') return 'No microphone found';
    return (err && err.message) || 'The call could not start';
  }

  async function startCall() {
    if (call) return;
    const c = (call = {
      pc: null,
      dc: null,
      mic: null,
      session: '',
      pcId: '',
      candidates: [],
      nextId: 0,
      ready: false,
      lost: false,
      retries: 0,
      muted: false,
      micMuted: false,
      userSpeaking: false,
      botSpeaking: false,
      thinking: false,
      fresh: true,
      said: '',
      heard: '',
      screen: null,
      busy: false,
      autoSend: store.get('voice.autosend') === '1',
      toldPane: null,
    });
    text.blur();
    primeTones();
    callbar.hidden = false;
    document.body.classList.add('calling');
    $('call-mute').setAttribute('aria-pressed', 'false');
    renderCall();
    try {
      c.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (call !== c) return c.mic.getTracks().forEach((t) => t.stop());
      // The system can mute the microphone itself, for example on a press of
      // an earbud's stem: show it, with the sounds for hold and wake.
      for (const track of c.mic.getAudioTracks()) {
        for (const kind of ['mute', 'unmute']) {
          track.addEventListener(kind, () => {
            if (call !== c || c.micMuted === track.muted) return;
            c.micMuted = track.muted;
            tone(c.micMuted ? 'hold' : 'wake');
            renderCall();
          });
        }
      }
      await connectCall(c);
      keepAwake(c);
    } catch (err) {
      if (call === c) endCall(micProblem(err), true);
    }
  }

  // One connection to the voice service. A call makes a new one when the line
  // is lost; the microphone and the screen lock stay.
  async function connectCall(c) {
    const start = await api('POST', 'api/voice/start');
    if (call !== c) return;
    c.session = start.session;
    c.pcId = '';
    c.candidates = [];
    c.toldPane = null;
    const pc = (c.pc = new RTCPeerConnection({ iceServers: start.ice_servers || [] }));
    const mine = () => call === c && c.pc === pc;
    for (const track of c.mic.getAudioTracks()) pc.addTrack(track, c.mic);
    pc.addEventListener('track', (ev) => {
      if (!mine()) return;
      callAudio.srcObject = ev.streams[0] || new MediaStream([ev.track]);
      callAudio.play().catch(() => {});
    });
    pc.addEventListener('icecandidate', (ev) => {
      if (!mine() || !ev.candidate || !ev.candidate.candidate) return;
      c.candidates.push({
        candidate: ev.candidate.candidate,
        sdp_mid: ev.candidate.sdpMid || '0',
        sdp_mline_index: ev.candidate.sdpMLineIndex || 0,
      });
      sendCandidates(c);
    });
    pc.addEventListener('connectionstatechange', () => {
      if (!mine()) return;
      if (pc.connectionState === 'failed') return lostCall(c);
      // A network blip often mends itself. Say so only if it lasts.
      clearTimeout(c.blipTimer);
      if (pc.connectionState === 'disconnected') {
        c.blipTimer = setTimeout(() => {
          if (!mine() || pc.connectionState !== 'disconnected') return;
          c.lost = true;
          tone('lost');
          renderCall();
        }, LOST_AFTER_MS);
      } else if (pc.connectionState === 'connected' && c.lost && c.ready) {
        c.lost = false;
        tone('wake');
        renderCall();
      }
    });
    const dc = (c.dc = pc.createDataChannel('chat', { ordered: true }));
    dc.addEventListener('open', () => {
      if (!mine()) return;
      rtviSend(c, 'client-ready', { version: '1.0.0', about: { library: 'tailherdr' } });
      // The service takes a silent channel for a lost phone.
      clearInterval(c.ping);
      c.ping = setInterval(() => {
        if (dc.readyState === 'open') dc.send('ping: ' + Date.now());
      }, 1000);
    });
    dc.addEventListener('close', () => {
      if (mine()) lostCall(c);
    });
    dc.addEventListener('message', (ev) => {
      if (mine()) onCallMessage(c, ev.data);
    });
    await pc.setLocalDescription(await pc.createOffer());
    const answer = await api('POST', 'api/voice/offer', { session: c.session, sdp: pc.localDescription.sdp, type: 'offer' });
    if (!mine()) return;
    c.pcId = answer.pc_id;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    sendCandidates(c);
  }

  // How long a connection may be silent before the caller is told, and how
  // long to wait before each new try. After the last one the call ends.
  const LOST_AFTER_MS = 3000;
  const RETRY_AFTER_MS = [1000, 2000, 4000, 8000, 15000, 15000, 30000, 30000, 60000, 60000, 60000, 60000];

  function closeConnection(c) {
    clearInterval(c.ping);
    clearTimeout(c.blipTimer);
    clearTimeout(c.thinkTimer);
    clearTimeout(c.busyTimer);
    const { pc, dc } = c;
    c.pc = c.dc = null;
    try {
      if (dc) dc.close();
    } catch {}
    try {
      if (pc) pc.close();
    } catch {}
  }

  // The line is gone, and not because the user ended the call: say so with a
  // sound and call again. The new connection greets, which tells a caller
  // who is not looking that it is back.
  function lostCall(c) {
    if (c !== call || c.retryTimer) return;
    closeConnection(c);
    if (!c.lost) tone('lost');
    Object.assign(c, { lost: true, ready: false, userSpeaking: false, botSpeaking: false, thinking: false, busy: false, screen: null });
    c.actionsKey = null;
    renderCall();
    if (c.retries >= RETRY_AFTER_MS.length) return endCall('The call was lost', true);
    c.retryTimer = setTimeout(async () => {
      c.retryTimer = null;
      if (c !== call) return;
      c.retries += 1;
      try {
        await connectCall(c);
      } catch {
        lostCall(c);
      }
    }, RETRY_AFTER_MS[c.retries]);
  }

  function endCall(message, isError) {
    const c = call;
    if (!c) return;
    call = null;
    clearTimeout(c.retryTimer);
    closeConnection(c);
    if (c.mic) c.mic.getTracks().forEach((t) => t.stop());
    if (c.wake) c.wake.release().catch(() => {});
    callAudio.srcObject = null;
    callbar.hidden = true;
    setTouchLock(false);
    setTall(0);
    document.body.classList.remove('calling');
    $('call-actions').textContent = '';
    $('call-card').hidden = true;
    if (message) toast(message, isError);
  }

  $('call').addEventListener('mousedown', (ev) => ev.preventDefault());
  $('call').addEventListener('click', startCall);
  $('call-end').addEventListener('click', () => endCall());

  // A call may run with the phone in a pocket and its screen on. The lock is
  // a black cover that takes every touch; only sliding the knob to the end of
  // its track takes it off. The phone's own gestures, such as the swipe that
  // leaves the app, are out of a page's reach.
  const touchlock = $('touchlock');
  const knob = $('touchlock-knob');
  let slide = null;

  function setTouchLock(on) {
    if (on === !touchlock.hidden) return;
    // The keyboard goes away with whatever had it.
    if (on && document.activeElement) document.activeElement.blur();
    touchlock.hidden = !on;
    slide = null;
    knob.style.transform = '';
  }
  $('call-lock').addEventListener('click', () => setTouchLock(true));
  for (const type of ['touchstart', 'touchmove', 'contextmenu']) {
    touchlock.addEventListener(type, (ev) => ev.preventDefault(), { passive: false });
  }
  knob.addEventListener('pointerdown', (ev) => {
    knob.setPointerCapture(ev.pointerId);
    slide = { id: ev.pointerId, from: ev.clientX, by: 0, max: knob.parentElement.clientWidth - knob.offsetWidth - 8 };
  });
  knob.addEventListener('pointermove', (ev) => {
    if (!slide || ev.pointerId !== slide.id) return;
    slide.by = clamp(ev.clientX - slide.from, 0, slide.max);
    knob.style.transform = `translateX(${slide.by}px)`;
  });
  for (const type of ['pointerup', 'pointercancel']) {
    knob.addEventListener(type, (ev) => {
      if (!slide || ev.pointerId !== slide.id) return;
      const through = type === 'pointerup' && slide.by >= slide.max * 0.9;
      slide = null;
      knob.style.transform = '';
      if (through) setTouchLock(false);
    });
  }
  // A tap on the state wakes a call that is on hold, or puts it on hold.
  function setAwake(awake) {
    const c = call;
    if (!c || !c.ready || c.lost || !c.screen || typeof c.screen.awake !== 'boolean') return;
    if (awake === c.screen.awake) return;
    primeTones();
    rtviSend(c, 'client-message', { t: 'attention', d: { awake } });
  }
  $('call-status').addEventListener('click', () => call && call.screen && setAwake(!call.screen.awake));
  // On hold the caption is a second, larger place to tap.
  $('call-text').addEventListener('click', () => setAwake(true));
  $('call-auto').addEventListener('click', () => {
    if (call) setAutoSend(call, !call.autoSend);
  });
  $('call-mute').addEventListener('click', () => {
    const c = call;
    if (!c || !c.mic) return;
    c.muted = !c.muted;
    for (const track of c.mic.getAudioTracks()) track.enabled = !c.muted;
    $('call-mute').setAttribute('aria-pressed', String(c.muted));
    $('call-mute').setAttribute('aria-label', c.muted ? 'Unmute microphone' : 'Mute microphone');
    renderCall();
  });
  // The screen lock is lost when the page is hidden; take it again on return.
  document.addEventListener('visibilitychange', () => {
    if (call && !document.hidden) keepAwake(call);
  });
  window.addEventListener('pagehide', () => endCall());

  // An older server has no voice route and a server without the setting says
  // so; either way the button stays hidden.
  if (navigator.mediaDevices && window.RTCPeerConnection) {
    api('GET', 'api/voice')
      .then((v) => {
        $('call').hidden = !(v && v.enabled);
      })
      .catch(() => {});
  }

  // ------------------------------------------------------------ start

  renderKeys();
  layout();
  fitNow();
  renderTarget();
  connect();
})();
