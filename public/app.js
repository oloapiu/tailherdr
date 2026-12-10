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

  function overlay(message, withButton) {
    $('overlay').hidden = !message;
    $('overlay-msg').textContent = message || '';
    $('overlay-btn').hidden = !withButton;
  }

  function sendCtl(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function connect() {
    clearTimeout(retryTimer);
    if (ws && ws.readyState <= WebSocket.OPEN) return;
    overlay('Connecting…');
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
      overlay('Disconnected. Reconnecting…', retry > 2);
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    lastActivity = Date.now();
    checkAlive();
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
  term.onResize(({ cols, rows }) => sendCtl({ type: 'resize', cols, rows }));

  // `prefix` is herdr's prefix key. Change `seq` here if yours is not
  // ctrl+space (herdr's default is ctrl+b, which would be '\x02').
  const KEYS = [
    { label: 'esc', seq: '\x1b' },
    { label: '⇧tab', seq: '\x1b[Z', raw: true },
    { label: 'tab', seq: '\t' },
    { label: '↑', arrow: 'A' },
    { label: '↓', arrow: 'B' },
    { label: '⏎', seq: '\r' },
    { label: '←', arrow: 'D' },
    { label: '→', arrow: 'C' },
    { label: '^C', seq: '\x03', raw: true },
    { label: 'prefix', seq: '\x00' },
    { label: 'ctrl', mod: 'ctrl' },
    { label: 'alt', mod: 'alt' },
    { gap: true },
    { label: 'keyboard', action: 'keyboard' },
    { label: 'A−', action: 'smaller' },
    { label: 'A+', action: 'bigger' },
  ];

  function pressKey(key) {
    if (key.mod) {
      sticky[key.mod] = !sticky[key.mod];
      return renderKeys();
    }
    if (key.action === 'keyboard') return setKeyboard(!keyboardOn);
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

  function renderKeys() {
    const nav = $('keys');
    const left = nav.scrollLeft;
    nav.textContent = '';
    for (const key of KEYS) {
      if (key.gap) {
        const gap = document.createElement('span');
        gap.className = 'gap';
        nav.append(gap);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = key.label;
      const on = (key.mod && sticky[key.mod]) || (key.action === 'keyboard' && keyboardOn);
      btn.classList.toggle('on', !!on);
      if (key.mod || key.action === 'keyboard') btn.setAttribute('aria-pressed', String(!!on));
      // Keep focus (and the phone keyboard) wherever it already is.
      btn.addEventListener('mousedown', (ev) => ev.preventDefault());
      btn.addEventListener('click', () => pressKey(key));
      nav.append(btn);
    }
    nav.scrollLeft = left;
  }

  // herdr captures the mouse, so the wheel scrolls its panes. Phones have no
  // wheel: turn a vertical drag into wheel events and let xterm.js encode them.
  (() => {
    const SLOP = 12;
    let startX = 0;
    let startY = 0;
    let lastY = null;
    let acc = 0;
    let scrolling = false;

    termEl.addEventListener('touchstart', (ev) => {
      scrolling = false;
      acc = 0;
      if (ev.touches.length !== 1) return (lastY = null);
      startX = ev.touches[0].clientX;
      startY = lastY = ev.touches[0].clientY;
    }, { passive: true });

    termEl.addEventListener('touchmove', (ev) => {
      if (lastY === null || ev.touches.length !== 1) return;
      const touch = ev.touches[0];
      if (!scrolling) {
        // A sloppy tap or a sideways swipe is not a scroll.
        const dx = Math.abs(touch.clientX - startX);
        const dy = Math.abs(touch.clientY - startY);
        if (dy < SLOP || dy < dx) return;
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
      if (scrolling) {
        // A drag must not also count as a tap on whatever is under the finger.
        ev.preventDefault();
      } else if (composing) {
        // First tap while writing only puts the keyboard away; it should not
        // also click something in herdr that was half hidden a moment ago.
        ev.preventDefault();
        text.blur();
      }
    }, { passive: false });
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

  function fitNow() {
    clearTimeout(fitTimer);
    if (pinnedHeight) return;
    try {
      fit.fit();
    } catch {}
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

  function layout() {
    const vv = window.visualViewport;
    const app = $('app');
    const height = vv ? vv.height : window.innerHeight;
    app.style.height = height + 'px';
    app.style.top = (vv ? vv.offsetTop : 0) + 'px';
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

  let state = { focused_pane_id: null, focused_area: null, panes: [] };
  let stateError = '';
  let lastActivity = 0;
  let lastClaim = 0;

  function paneName(p) {
    return `${p.workspace} · ${p.agent || 'shell'}`;
  }

  function currentTarget() {
    return state.panes.find((p) => p.pane_id === state.focused_pane_id) || null;
  }

  function renderTarget() {
    const target = currentTarget();
    text.placeholder = target ? `Message ${paneName(target)}` : stateError || 'No pane focused';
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
      state = await api('GET', 'api/state');
      stateError = '';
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
      state = { focused_pane_id: null, focused_area: null, panes: [] };
      stateError = err.message;
    }
    renderTarget();
    // Only while this page is in use: an open but idle page must not keep
    // taking the size away from someone typing at the computer.
    if (!moved && Date.now() - lastActivity < 4000) claimSize();
    return moved;
  }

  function noteActivity() {
    lastActivity = Date.now();
    claimSize();
  }
  document.addEventListener('pointerdown', noteActivity, true);
  document.addEventListener('keydown', noteActivity, true);

  setInterval(() => {
    if (!document.hidden) refreshState();
  }, 2500);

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

  // ------------------------------------------------------------ start

  renderKeys();
  layout();
  fitNow();
  renderTarget();
  connect();
})();
