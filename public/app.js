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
      term.reset();
      overlay(null);
      sendCtl({ type: 'resize', cols: term.cols, rows: term.rows });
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
    if (!document.hidden) {
      checkAlive();
      refreshState();
    }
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

  let resizeTimer = 0;
  term.onResize(({ cols, rows }) => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => sendCtl({ type: 'resize', cols, rows }), 80);
  });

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
      return refit();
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
    const el = $('term');
    let lastY = null;
    let acc = 0;
    let moved = false;

    el.addEventListener('touchstart', (ev) => {
      lastY = ev.touches.length === 1 ? ev.touches[0].clientY : null;
      acc = 0;
      moved = false;
    }, { passive: true });

    el.addEventListener('touchmove', (ev) => {
      if (lastY === null || ev.touches.length !== 1) return;
      const touch = ev.touches[0];
      acc += lastY - touch.clientY;
      lastY = touch.clientY;
      const cell = Math.max(8, el.clientHeight / term.rows);
      while (Math.abs(acc) >= cell) {
        const dir = Math.sign(acc);
        acc -= dir * cell;
        moved = true;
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

    // A drag must not also count as a tap on whatever is under the finger.
    el.addEventListener('touchend', (ev) => {
      if (moved) ev.preventDefault();
      lastY = null;
    }, { passive: false });
  })();

  // ------------------------------------------------------------ layout

  let fitFrame = 0;
  function refit() {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      try {
        fit.fit();
      } catch {}
    });
  }

  function layout() {
    const vv = window.visualViewport;
    const app = $('app');
    app.style.height = (vv ? vv.height : window.innerHeight) + 'px';
    app.style.top = (vv ? vv.offsetTop : 0) + 'px';
    refit();
  }

  if (window.visualViewport) {
    visualViewport.addEventListener('resize', layout);
    visualViewport.addEventListener('scroll', layout);
  }
  window.addEventListener('resize', layout);
  new ResizeObserver(refit).observe($('term-wrap'));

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

  // ------------------------------------------------------------ target

  let state = { focused_pane_id: null, panes: [] };
  let stateError = '';
  let pinned = store.get('pinned', '') || null;

  function paneName(p) {
    let where = p.workspace;
    if (p.workspace_number) where = `${p.workspace_number} ${where}`;
    if (p.tab_number) where += ` / tab ${p.tab_number}`;
    return `${where} · ${p.agent || 'shell'}`;
  }

  function currentTarget() {
    const id = pinned || state.focused_pane_id;
    return state.panes.find((p) => p.pane_id === id) || null;
  }

  function dotClass(p) {
    return 'dot ' + (p ? (p.agent ? p.status || '' : 'shell') : '');
  }

  function renderTarget() {
    const target = currentTarget();
    $('target-dot').className = dotClass(target);
    $('target-label').textContent = target ? paneName(target) : stateError || 'No pane focused';
    $('target-mode').textContent = target ? (pinned ? 'pinned' : 'focused') : '';
    updateSend();
  }

  async function refreshState() {
    try {
      state = await api('GET', 'api/state');
      stateError = '';
      if (pinned && !state.panes.some((p) => p.pane_id === pinned)) setPinned(null);
    } catch (err) {
      state = { focused_pane_id: null, panes: [] };
      stateError = err.message;
    }
    renderTarget();
    if ($('picker').open) renderPicker();
  }

  function setPinned(id) {
    pinned = id;
    store.set('pinned', id || '');
    renderTarget();
  }

  function pickRow(name, sub, dot, isCurrent, onPick) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pick' + (isCurrent ? ' current' : '');
    const mark = document.createElement('span');
    mark.className = dot;
    const body = document.createElement('span');
    body.className = 'body';
    const title = document.createElement('div');
    title.className = 'name';
    title.textContent = name;
    const detail = document.createElement('div');
    detail.className = 'sub';
    detail.textContent = sub;
    body.append(title, detail);
    row.append(mark, body);
    row.addEventListener('click', () => {
      onPick();
      $('picker').close();
    });
    return row;
  }

  function renderPicker() {
    const list = $('picker-list');
    list.textContent = '';
    const focused = state.panes.find((p) => p.pane_id === state.focused_pane_id);
    list.append(pickRow(
      'Follow focus',
      focused ? `Now: ${paneName(focused)}` : 'Whichever pane is focused in herdr',
      dotClass(focused),
      !pinned,
      () => setPinned(null),
    ));
    for (const p of state.panes) {
      const sub = [p.agent ? p.status : '', p.title || p.cwd].filter(Boolean).join(' · ');
      list.append(pickRow(paneName(p), sub, dotClass(p), pinned === p.pane_id, () => setPinned(p.pane_id)));
    }
  }

  $('target').addEventListener('click', () => {
    renderPicker();
    $('picker').showModal();
    refreshState();
  });
  $('picker-close').addEventListener('click', () => $('picker').close());
  $('picker').addEventListener('click', (ev) => {
    if (ev.target === $('picker')) $('picker').close();
  });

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

  function renderThumbs() {
    const box = $('thumbs');
    box.textContent = '';
    box.hidden = attachments.length === 0;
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
      box.append(el);
    }
    updateSend();
  }

  function removeAttachment(item) {
    attachments = attachments.filter((a) => a !== item);
    URL.revokeObjectURL(item.preview);
    renderThumbs();
  }

  async function addImage(file) {
    const item = { preview: URL.createObjectURL(file), name: null };
    attachments.push(item);
    renderThumbs();
    try {
      const blob = await toUploadable(file);
      const saved = await api('POST', 'api/upload', blob, blob.type);
      item.name = saved.name;
      renderThumbs();
    } catch (err) {
      removeAttachment(item);
      toast(err.message, true);
    }
  }

  $('attach').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (ev) => {
    for (const file of ev.target.files) addImage(file);
    ev.target.value = '';
  });

  // ------------------------------------------------------------ composer

  const text = $('text');
  let sending = false;

  function autosize() {
    text.style.height = 'auto';
    text.style.height = text.scrollHeight + 2 + 'px';
  }

  function updateSend() {
    const ready = text.value.trim() !== '' || attachments.length > 0;
    const uploading = attachments.some((a) => !a.name);
    $('send').disabled = sending || uploading || !ready || !currentTarget();
  }

  async function send() {
    const target = currentTarget();
    if (!target || $('send').disabled) return;
    sending = true;
    updateSend();
    try {
      await api('POST', 'api/send', {
        pane_id: target.pane_id,
        text: text.value,
        images: attachments.map((a) => a.name),
      });
      text.value = '';
      store.set('draft', '');
      for (const a of attachments) URL.revokeObjectURL(a.preview);
      attachments = [];
      renderThumbs();
      autosize();
      toast(`Sent to ${paneName(target)}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      sending = false;
      updateSend();
      refreshState();
    }
  }

  text.value = store.get('draft', '');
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
  autosize();
  layout();
  // Wait a frame so the first connection asks for the fitted size.
  requestAnimationFrame(() => requestAnimationFrame(connect));
  refreshState();
})();
