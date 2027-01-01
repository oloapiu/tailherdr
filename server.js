#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');
const { loadConfig } = require('./lib/config');
const { createGuard } = require('./lib/guard');
const { createKeeper } = require('./lib/awake');
const { listFiles, resolveFile, fileHeaders, streamFile } = require('./lib/files');
const { prepareFolder, locate } = require('./lib/assistant');
const { pageFile } = require('./lib/pagefiles');
const push = require('./lib/push');
const { createWatcher, wording } = require('./lib/watch');

let cfg;
try {
  cfg = loadConfig(process.env);
} catch (err) {
  console.error(`tailherdr: ${err.message}`);
  process.exit(78);
}
const guard = createGuard(cfg);

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------- herdr CLI

// herdr refuses to run nested, and the service may have been started from
// inside a herdr pane, so its own variables never reach child processes.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERDR_') || key.startsWith('TAILHERDR_')) delete env[key];
  }
  return env;
}

const sessionArgs = cfg.session ? ['--session', cfg.session] : [];

// With `text`, a successful call resolves to its output as it is: what a pane
// printed is never parsed, so it cannot pass for a herdr error.
function herdr(args, { text = false, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cfg.herdr, [...sessionArgs, ...args], { env: childEnv(), timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (text && !err) return resolve(stdout);
      let body = null;
      for (const out of [stdout, stderr]) {
        try {
          body = JSON.parse(out);
          break;
        } catch {}
      }
      if (body && body.error) {
        const status = body.error.code === 'server_not_running' ? 503 : 409;
        return reject(new HttpError(status, body.error.code, body.error.message));
      }
      if (err) {
        const text = (stderr || stdout || err.message).trim().split('\n')[0].slice(0, 300);
        return reject(new HttpError(502, 'herdr_failed', text));
      }
      resolve(body ? body.result : null);
    });
  });
}

let stateCache = null;
function getState({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && stateCache && now - stateCache.at < 1000) return stateCache.promise;
  const promise = herdr(['api', 'snapshot']).then((result) => {
    const snap = result.snapshot;
    const workspaces = new Map(snap.workspaces.map((w) => [w.workspace_id, w]));
    const tabs = new Map(snap.tabs.map((t) => [t.tab_id, t]));
    const layout = snap.layouts.find((l) => l.tab_id === snap.focused_tab_id);
    const panes = snap.panes.map((p) => {
      const w = workspaces.get(p.workspace_id) || {};
      const t = tabs.get(p.tab_id) || {};
      return {
        pane_id: p.pane_id,
        workspace_id: p.workspace_id,
        workspace: w.label || p.workspace_id,
        workspace_number: w.number || null,
        tab_number: (w.tab_count || 1) > 1 ? t.number || null : null,
        agent: p.agent || null,
        status: p.agent ? p.agent_status : null,
        title: p.terminal_title_stripped || '',
        cwd: p.foreground_cwd || p.cwd || '',
      };
    });
    const assistant = cfg.assistantDir ? locate(snap.panes, assistantDir()) : null;
    return {
      focused_pane_id: snap.focused_pane_id || null,
      // Size herdr currently gives the focused tab. It follows whichever
      // client last typed or resized, so it can be larger than the phone.
      focused_area: layout ? { width: layout.area.width, height: layout.area.height } : null,
      panes,
      // Optional extras, for the page to offer or leave out.
      files: !!cfg.filesDir,
      assistant: assistant ? { pane_id: assistant.agent, shell_pane_id: assistant.shell } : null,
      // The key a device subscribes to notifications with, or null.
      push: pushStore ? pushStore.publicKey : null,
    };
  });
  stateCache = { at: now, promise };
  promise.catch(() => {
    if (stateCache && stateCache.promise === promise) stateCache = null;
  });
  return promise;
}

// ---------------------------------------------------------------- uploads

const UPLOAD_NAME = /^img-\d{8}-\d{6}-[0-9a-f]{8}\.(png|jpg|gif|webp)$/;

function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  const head = buf.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'webp';
  return null;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'too_large', `Larger than the ${Math.round(limit / 1024 / 1024)} MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function saveUpload(req) {
  const buf = await readBody(req, cfg.maxUploadBytes);
  const ext = sniffImage(buf);
  if (!ext) throw new HttpError(415, 'not_an_image', 'Only PNG, JPEG, GIF and WebP images are accepted');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const name = `img-${stamp}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  await fsp.mkdir(cfg.uploadDir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(cfg.uploadDir, name), buf, { mode: 0o600, flag: 'wx' });
  return { name, path: path.join(cfg.uploadDir, name) };
}

async function sweepUploads() {
  let names;
  try {
    names = await fsp.readdir(cfg.uploadDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - cfg.uploadTtlMs;
  for (const name of names) {
    if (!UPLOAD_NAME.test(name)) continue;
    const file = path.join(cfg.uploadDir, name);
    try {
      if ((await fsp.stat(file)).mtimeMs < cutoff) await fsp.unlink(file);
    } catch {}
  }
}

// ---------------------------------------------------------------- composer

// Everything below 0x20 except tab and newline is dropped, so pasted text
// cannot smuggle escape sequences (or an end-of-paste marker) into a pane.
function cleanText(text) {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

async function sendPrompt(body) {
  if (!body || typeof body.pane_id !== 'string' || typeof body.text !== 'string') {
    throw new HttpError(400, 'bad_request', 'pane_id and text are required');
  }
  if (body.text.length > 200000) throw new HttpError(413, 'too_large', 'Prompt is too long');
  const images = body.images === undefined ? [] : body.images;
  if (!Array.isArray(images) || images.length > 20) throw new HttpError(400, 'bad_request', 'Invalid images list');

  const paths = [];
  for (const name of images) {
    if (typeof name !== 'string' || !UPLOAD_NAME.test(name)) throw new HttpError(400, 'bad_request', 'Invalid image name');
    const file = path.join(cfg.uploadDir, name);
    if (!fs.existsSync(file)) throw new HttpError(410, 'image_gone', 'An attached image is no longer on disk');
    paths.push(file);
  }

  let text = [cleanText(body.text).trim(), ...paths].filter(Boolean).join(' ');
  if (!text) throw new HttpError(400, 'empty', 'Nothing to send');

  const state = await getState({ fresh: true });
  const pane = state.panes.find((p) => p.pane_id === body.pane_id);
  if (!pane) throw new HttpError(404, 'pane_not_found', 'That pane no longer exists');

  if (pane.agent) {
    // `herdr agent prompt` has no end-of-options marker, so a prompt that
    // starts with a dash would be parsed as a flag.
    if (text.startsWith('-')) text = ' ' + text;
    await herdr(['agent', 'prompt', pane.pane_id, text]);
  } else {
    await herdr(['pane', 'send-text', pane.pane_id, text]);
    await herdr(['pane', 'send-keys', pane.pane_id, 'enter']);
  }
  stateCache = null;
  return { ok: true, pane_id: pane.pane_id, agent: pane.agent };
}

// Brings an agent's pane to the front, for everyone attached to the session:
// herdr's focus is shared. Used during a voice call, so that the terminal
// shows the agent the call is about.
async function focusAgent(body) {
  if (!body || typeof body.pane_id !== 'string') throw new HttpError(400, 'bad_request', 'pane_id is required');
  // Checked against the live list, so the id is never read as an option.
  const state = await getState({ fresh: true });
  const pane = state.panes.find((p) => p.pane_id === body.pane_id);
  if (!pane) throw new HttpError(404, 'pane_not_found', 'That pane no longer exists');
  if (!pane.agent) throw new HttpError(409, 'not_an_agent', 'That pane has no agent');
  if (state.focused_pane_id !== pane.pane_id) {
    await herdr(['agent', 'focus', pane.pane_id]);
    stateCache = null;
  }
  return { ok: true, pane_id: pane.pane_id };
}

// ---------------------------------------------------------- notifications

// Optional. A device that asked for it is told, through its push service,
// when an agent starts waiting for an answer or finishes after working for a
// while (see lib/watch.js). The message is encrypted for that device; it
// carries the workspace's name and one short line, never terminal content.
const pushStore = cfg.pushFile ? push.openStore(cfg.pushFile) : null;
// When each device last had the page in view: the page says so with every
// check of the state it makes while it is visible, and stops when it is put
// away. A device looking at an agent is not told about that agent. HERE_MS
// is a little over two of the page's checks.
const lastHere = new Map();
// When each device last said it was on a voice call. The call itself says when
// an agent waits or finishes, and a tap on a notification reloads the page,
// which ends the call: such a device is not notified at all.
const lastCall = new Map();
const HERE_MS = 6000;
const PUSH_CHECK_MS = 5000;

async function pushSend(device, title, body, paneId) {
  const navigate = `https://${cfg.host}${device.where}${paneId ? '?pane=' + encodeURIComponent(paneId) : ''}`;
  let status = 0;
  try {
    status = await push.send(device, push.notification(title.slice(0, 60), body, navigate), { key: pushStore.key, contact: cfg.pushContact });
  } catch (err) {
    log(`push: could not reach the push service (${err.name})`);
    return 0;
  }
  if (status === 404 || status === 410) {
    pushStore.remove(device.id);
    log('push: a device has unsubscribed, forgotten');
  } else if (status < 200 || status > 299) {
    log(`push: the push service answered ${status}`);
  } else {
    log('push: sent, the push service accepted it');
  }
  return status;
}

async function pushOn(body) {
  if (!pushStore) throw new HttpError(404, 'push_off', 'Notifications are not set up');
  const sub = push.cleanSubscription(body && body.subscription);
  if (!sub) throw new HttpError(400, 'bad_request', 'That is not a push subscription');
  // The path the page is served under, for the address a tap opens.
  const where = typeof body.path === 'string' && /^\/[A-Za-z0-9_\-/]{0,200}$/.test(body.path) ? body.path : '/';
  const { id, added } = pushStore.add(sub, where);
  lastHere.set(id, Date.now());
  if (!added) return { ok: true, id };
  log('push: a device subscribed');
  // Said at once, so that a setup that does not work shows now and not when
  // an agent is waiting.
  return { ok: true, id, test: await pushSend({ id, ...sub, where }, 'tailherdr', 'Notifications are on') };
}

function pushOff(body) {
  if (!pushStore) throw new HttpError(404, 'push_off', 'Notifications are not set up');
  if (!body || typeof body.endpoint !== 'string') throw new HttpError(400, 'bad_request', 'endpoint is required');
  if (pushStore.remove(body.endpoint)) log('push: a device unsubscribed');
  return { ok: true };
}

if (pushStore) {
  let look = createWatcher();
  const check = async () => {
    // Nobody to tell: start from scratch when somebody subscribes.
    if (!pushStore.devices().length) return void (look = createWatcher());
    let state;
    try {
      state = await getState();
    } catch {
      return;
    }
    for (const event of look(state.panes, Date.now())) {
      const at = Date.now();
      const { title, body } = wording(event);
      const tell = (device) => pushSend(device, title, body, event.pane.pane_id);
      // Only a device that may be looking at this very agent is in doubt: it
      // had the page in view a moment ago, and the page shows the agent in
      // front. It gets HERE_MS to show that it still is. Every other device
      // is told at once.
      const inFront = event.pane.pane_id === state.focused_pane_id;
      const all = pushStore.devices();
      const devices = all.filter((d) => at - (lastCall.get(d.id) || 0) >= HERE_MS);
      if (devices.length < all.length) log(`push: ${all.length - devices.length} device(s) on a call, not notified`);
      const unsure = devices.filter((d) => inFront && at - (lastHere.get(d.id) || 0) < HERE_MS);
      const what = event.kind === 'waiting' ? 'is waiting' : 'finished';
      log(`push: an agent ${what}, telling ${devices.length - unsure.length} of ${devices.length} device(s)${unsure.length ? `, ${unsure.length} may be looking` : ''}`);
      devices.filter((d) => !unsure.includes(d)).forEach(tell);
      if (unsure.length) {
        setTimeout(() => {
          const left = unsure.filter((d) => (lastHere.get(d.id) || 0) <= at);
          log(left.length ? `push: ${left.length} device(s) had put the page away, telling them` : 'push: it was in view, nothing sent');
          left.forEach(tell);
        }, HERE_MS).unref();
      }
    }
  };
  setInterval(check, PUSH_CHECK_MS).unref();
  check();
  log(`push: on, ${pushStore.devices().length} device(s)`);
}

// A workspace's name is what the page shows for its panes and what a voice
// call says, so a short one that is easy to say is worth having.
async function renameWorkspace(body) {
  if (!body || typeof body.pane_id !== 'string' || typeof body.name !== 'string') {
    throw new HttpError(400, 'bad_request', 'pane_id and name are required');
  }
  const name = cleanText(body.name).replace(/\s+/g, ' ').trim();
  // herdr would read a leading dash as one of its options.
  if (!name || name.length > 40 || name.startsWith('-')) {
    throw new HttpError(400, 'bad_name', 'A name has 1 to 40 characters and does not start with a dash');
  }
  const state = await getState({ fresh: true });
  const pane = state.panes.find((p) => p.pane_id === body.pane_id);
  if (!pane) throw new HttpError(404, 'pane_not_found', 'That pane no longer exists');
  await herdr(['workspace', 'rename', pane.workspace_id, name]);
  stateCache = null;
  return { ok: true, name };
}

// ---------------------------------------------------------------- assistant

// Brings the assistant's session to the front, starting it first if no agent
// runs in its folder: a workspace there, then the agent in it. The folder and
// its instructions file are created when missing.
let assistantStarting = null;

// herdr reports real paths, so the folder is compared by its real path once it exists.
let assistantReal = '';
function assistantDir() {
  if (!assistantReal) {
    try {
      assistantReal = fs.realpathSync(cfg.assistantDir);
    } catch {
      return cfg.assistantDir;
    }
  }
  return assistantReal;
}

async function openAssistant() {
  if (!cfg.assistantDir) throw new HttpError(404, 'assistant_off', 'The assistant is not set up');
  const state = await getState({ fresh: true });
  const running = state.assistant.pane_id;
  if (running) {
    if (state.focused_pane_id !== running) await herdr(['agent', 'focus', running]);
    stateCache = null;
    return { ok: true, started: false, pane_id: running };
  }
  if (assistantStarting) throw new HttpError(409, 'assistant_starting', 'The assistant is already starting');
  assistantStarting = startAssistant().finally(() => {
    assistantStarting = null;
    stateCache = null;
  });
  return assistantStarting;
}

async function startAssistant() {
  if (await prepareFolder(cfg.assistantDir, { repo: __dirname, filesDir: cfg.filesDir })) log('assistant: wrote CLAUDE.md in its folder');
  // A shell left in that folder by an earlier try is used again.
  let pane = (await getState({ fresh: true })).assistant.shell_pane_id;
  if (!pane) {
    await herdr(['workspace', 'create', '--cwd', assistantDir(), '--label', 'assistant', '--focus']);
    for (let i = 0; i < 20 && !pane; i++) {
      await new Promise((r) => setTimeout(r, 250));
      pane = (await getState({ fresh: true })).assistant.shell_pane_id;
    }
    if (!pane) throw new HttpError(502, 'assistant_failed', 'The new workspace did not appear');
  }
  try {
    await herdr(['agent', 'start', 'assistant', '--kind', 'claude', '--pane', pane, '--timeout', '30000', ...(cfg.assistantArgs.length ? ['--', ...cfg.assistantArgs] : [])], { timeout: 40000 });
  } catch (err) {
    // The agent is up but asks something first, such as whether to trust the
    // folder. That is for the person to answer, in the terminal.
    if (err.code !== 'agent_not_ready') throw err;
    return { ok: true, started: true, pane_id: pane, waiting: true };
  }
  log('assistant: started');
  return { ok: true, started: true, pane_id: pane, waiting: false };
}

// ---------------------------------------------------------------- files

async function serveFile(req, res, ctx) {
  if (!cfg.filesDir) throw new HttpError(404, 'files_off', 'No files folder is set up');
  let rel;
  try {
    rel = decodeURIComponent(ctx.pathname.slice('/files/'.length));
  } catch {
    throw new HttpError(400, 'bad_request', 'Bad file name');
  }
  // Asked for by this page or opened directly, never by another site or by a
  // page that is itself shown from the files folder.
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'cross_origin', 'Cross-origin request refused');
  const file = await resolveFile(cfg.filesDir, rel);
  if (!file) throw new HttpError(404, 'not_found', 'No such file');
  // The page's own rules do not fit a file: these replace them.
  res.removeHeader('X-Frame-Options');
  res.writeHead(200, fileHeaders(file, { download: ctx.query.get('download') === '1' }));
  if (req.method === 'HEAD') return res.end();
  await streamFile(file, res);
}

// ---------------------------------------------------------------- copy

// herdr keeps about this many lines per pane.
const READ_LINES = 1000;

// A pane's recent output as plain text, for the page's copy view. Lines that
// only wrapped because the pane is narrow come back joined, so a long command
// or link copies in one piece.
async function readPane(paneId) {
  if (typeof paneId !== 'string' || !paneId) throw new HttpError(400, 'bad_request', 'pane_id is required');
  // Checked against the live list, so the id is never read as an option.
  const state = await getState();
  if (!state.panes.some((p) => p.pane_id === paneId)) throw new HttpError(404, 'pane_not_found', 'That pane no longer exists');
  const out = await herdr(['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', String(READ_LINES), '--format', 'text'], { text: true });
  const text = cleanText(out)
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
  return { pane_id: paneId, text };
}

// ---------------------------------------------------------------- voice

// Call setup for the optional voice service. The page asks here, behind the
// same checks as everything else, and only these three requests are passed on:
// start a session, offer a connection, add network candidates. The audio then
// flows between the browser and the voice service as WebRTC, not through here.

const VOICE_SESSION = /^[A-Za-z0-9-]{8,64}$/;
const str = (v, max) => typeof v === 'string' && v.length <= max;

async function voice(method, pathname, body) {
  if (!cfg.voiceUrl) throw new HttpError(404, 'voice_off', 'Voice is not set up');
  let res;
  try {
    res = await fetch(cfg.voiceUrl + pathname, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new HttpError(502, 'voice_unreachable', 'The voice service is not answering');
  }
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok || !data || typeof data !== 'object') {
    throw new HttpError(502, 'voice_failed', `The voice service refused the call (${res.status})`);
  }
  return data;
}

async function voiceStart() {
  const data = await voice('POST', '/start', { transport: 'webrtc' });
  if (!str(data.sessionId, 64) || !VOICE_SESSION.test(data.sessionId)) throw new HttpError(502, 'voice_failed', 'The voice service gave no session');
  const servers = data.iceConfig && Array.isArray(data.iceConfig.iceServers) ? data.iceConfig.iceServers : [];
  return { session: data.sessionId, ice_servers: servers };
}

function voiceSession(body) {
  if (!body || !str(body.session, 64) || !VOICE_SESSION.test(body.session)) throw new HttpError(400, 'bad_request', 'session is required');
  return `/sessions/${body.session}/api/offer`;
}

async function voiceOffer(body) {
  const to = voiceSession(body);
  if (!str(body.sdp, 100000) || body.type !== 'offer') throw new HttpError(400, 'bad_request', 'An offer is required');
  const out = { sdp: body.sdp, type: body.type };
  if (body.pc_id !== undefined) {
    if (!str(body.pc_id, 100)) throw new HttpError(400, 'bad_request', 'Invalid pc_id');
    out.pc_id = body.pc_id;
  }
  const data = await voice('POST', to, out);
  if (!str(data.sdp, 100000) || !str(data.pc_id, 100)) throw new HttpError(502, 'voice_failed', 'The voice service gave no answer');
  return { sdp: data.sdp, type: 'answer', pc_id: data.pc_id };
}

async function voiceCandidates(body) {
  const to = voiceSession(body);
  const list = body.candidates;
  const valid = (c) => c && str(c.candidate, 2000) && str(c.sdp_mid, 100) && Number.isInteger(c.sdp_mline_index);
  if (!str(body.pc_id, 100) || !Array.isArray(list) || list.length > 50 || !list.every(valid)) {
    throw new HttpError(400, 'bad_request', 'Invalid candidates');
  }
  await voice('PATCH', to, {
    pc_id: body.pc_id,
    candidates: list.map((c) => ({ candidate: c.candidate, sdp_mid: c.sdp_mid, sdp_mline_index: c.sdp_mline_index })),
  });
  return { ok: true };
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request', 'Body must be JSON');
  }
}

// ---------------------------------------------------------------- http

const ROOT = __dirname;
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['public/markdown.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['public/style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['public/icon.svg', 'image/svg+xml'],
  // iOS takes a Home Screen icon only as a PNG.
  '/icon.png': ['public/icon.png', 'image/png'],
  '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json'],
  '/vendor/xterm.js': ['node_modules/@xterm/xterm/lib/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['node_modules/@xterm/addon-fit/lib/addon-fit.js', 'text/javascript; charset=utf-8'],
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    // Only for the Files view, which shows a page from the files folder in a sandbox.
    "frame-src 'self'",
    "manifest-src 'self'",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  // The microphone is for voice calls; nothing else is ever asked for.
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function route(req, res, ctx) {
  const { pathname } = ctx;

  if (pathname.startsWith('/api/')) {
    if (!guard.sameOrigin(req)) throw new HttpError(403, 'cross_origin', 'Cross-origin request refused');

    if (pathname === '/api/state' && req.method === 'GET') {
      // A subscribed device says so while its page is in view.
      const here = ctx.query.get('here');
      if (here && pushStore && pushStore.devices().some((d) => d.id === here)) {
        lastHere.set(here, Date.now());
        if (ctx.query.get('call') === '1') lastCall.set(here, Date.now());
      }
      return sendJson(res, 200, await getState());
    }
    if (pathname === '/api/push/on' && req.method === 'POST') {
      return sendJson(res, 200, await pushOn(await readJson(req, 8192)));
    }
    if (pathname === '/api/push/off' && req.method === 'POST') {
      return sendJson(res, 200, pushOff(await readJson(req, 8192)));
    }
    if (pathname === '/api/read' && req.method === 'GET') {
      return sendJson(res, 200, await readPane(ctx.query.get('pane_id')));
    }
    if (pathname === '/api/send' && req.method === 'POST') {
      return sendJson(res, 200, await sendPrompt(await readJson(req, 1024 * 1024)));
    }
    if (pathname === '/api/focus' && req.method === 'POST') {
      return sendJson(res, 200, await focusAgent(await readJson(req, 4096)));
    }
    if (pathname === '/api/voice' && req.method === 'GET') {
      return sendJson(res, 200, { enabled: !!cfg.voiceUrl });
    }
    if (pathname === '/api/voice/start' && req.method === 'POST') {
      return sendJson(res, 200, await voiceStart());
    }
    if (pathname === '/api/voice/offer' && req.method === 'POST') {
      return sendJson(res, 200, await voiceOffer(await readJson(req, 256 * 1024)));
    }
    if (pathname === '/api/voice/offer' && req.method === 'PATCH') {
      return sendJson(res, 200, await voiceCandidates(await readJson(req, 256 * 1024)));
    }
    if (pathname === '/api/upload' && req.method === 'POST') {
      return sendJson(res, 200, await saveUpload(req));
    }
    if (pathname === '/api/files' && req.method === 'GET') {
      if (!cfg.filesDir) throw new HttpError(404, 'files_off', 'No files folder is set up');
      return sendJson(res, 200, { files: await listFiles(cfg.filesDir) });
    }
    if (pathname === '/api/rename' && req.method === 'POST') {
      return sendJson(res, 200, await renameWorkspace(await readJson(req, 4096)));
    }
    if (pathname === '/api/assistant' && req.method === 'POST') {
      return sendJson(res, 200, await openAssistant());
    }
    throw new HttpError(404, 'not_found', 'Not found');
  }

  if (pathname.startsWith('/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveFile(req, res, ctx);
  }

  const entry = STATIC[pathname];
  if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) throw new HttpError(404, 'not_found', 'Not found');
  const page = await pageFile(path.join(ROOT, entry[0]), entry[1], req.headers);
  res.writeHead(page.status, page.headers);
  res.end(req.method === 'HEAD' || !page.body ? undefined : page.body);
}

const server = http.createServer((req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const ctx = guard.check(req);
  if (!ctx.ok) {
    log(`denied http (${ctx.why}) ${req.method}`);
    res.writeHead(ctx.status, { 'Content-Type': 'text/plain' });
    res.end(ctx.status === 404 ? 'Not found\n' : 'Forbidden\n');
    return;
  }
  route(req, res, ctx).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) log('error', req.method, ctx.pathname, err.message);
    if (res.headersSent) return res.destroy();
    sendJson(res, status, { error: { code: err.code || 'internal', message: err.status ? err.message : 'Internal error' } });
  });
});

// ---------------------------------------------------------------- terminal

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
const clients = new Set();

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

server.on('upgrade', (req, socket, head) => {
  const ctx = guard.check(req);
  const refuse = (why) => {
    log(`denied ws (${why})`);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  };
  if (!ctx.ok) return refuse(ctx.why);
  if (ctx.pathname !== '/pty') return refuse('path');
  if (!guard.sameOrigin(req)) return refuse('origin');
  wss.handleUpgrade(req, socket, head, (ws) => attach(ws, ctx.query));
});

async function attach(ws, query) {
  const finish = (code, message) => {
    try {
      ws.send(JSON.stringify({ type: 'end', message }));
    } catch {}
    ws.close(code, message.slice(0, 100));
  };

  if (clients.size >= cfg.maxClients) return finish(4003, 'Too many open terminals');

  // Bare `herdr` would start a server if none is running, and that server
  // would then live and die with this service. Only ever attach.
  try {
    await getState({ fresh: true });
  } catch (err) {
    return finish(4002, err.code === 'server_not_running' ? 'herdr is not running on this machine' : `herdr: ${err.message}`);
  }
  if (ws.readyState !== ws.OPEN) return;

  let term;
  try {
    term = pty.spawn(cfg.herdr, sessionArgs, {
      name: 'xterm-256color',
      cols: clampInt(query.get('cols'), 10, 500, 80),
      rows: clampInt(query.get('rows'), 5, 300, 24),
      cwd: process.env.HOME || '/',
      env: childEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }),
      encoding: null,
    });
  } catch (err) {
    log('pty spawn failed', err.message);
    return finish(4002, 'Could not start herdr');
  }

  const client = { ws, term, alive: true };
  clients.add(client);
  log(`terminal attached (${clients.size} open)`);

  let paused = false;
  term.onData((data) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(data, { binary: true });
    if (!paused && ws.bufferedAmount > 2 * 1024 * 1024) {
      paused = true;
      term.pause();
      const timer = setInterval(() => {
        if (ws.readyState !== ws.OPEN) return clearInterval(timer);
        if (ws.bufferedAmount < 256 * 1024) {
          clearInterval(timer);
          paused = false;
          term.resume();
        }
      }, 50);
    }
  });

  term.onExit(() => {
    if (ws.readyState === ws.OPEN) finish(4001, 'Detached from herdr');
  });

  ws.on('pong', () => {
    client.alive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      term.write(msg.binary ? Buffer.from(msg.data, 'binary') : msg.data);
    } else if (msg.type === 'resize') {
      try {
        term.resize(clampInt(msg.cols, 10, 500, 80), clampInt(msg.rows, 5, 300, 24));
      } catch {}
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
    }
  });

  ws.on('close', () => {
    clients.delete(client);
    try {
      term.kill();
    } catch {}
    log(`terminal closed (${clients.size} open)`);
  });
  ws.on('error', () => ws.terminate());
}

// A phone that goes to sleep leaves a half-open socket; drop those so their
// herdr clients don't linger.
setInterval(() => {
  for (const client of clients) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }
    client.alive = false;
    try {
      client.ws.ping();
    } catch {}
  }
}, 30000).unref();

// ---------------------------------------------------------------- keep awake

// Optional. While an agent is working, and for a little while after, the
// computer is kept from going to sleep by itself (see lib/awake.js).
const KEEP_AWAKE_CHECK_MS = 20000;
const KEEP_AWAKE_AFTER_MS = 2 * 60 * 1000;
const keeper = createKeeper({ log });
if (cfg.keepAwake) {
  let lastWorking = 0;
  const check = async () => {
    try {
      const state = await getState();
      if (state.panes.some((p) => p.status === 'working')) lastWorking = Date.now();
    } catch {}
    const before = keeper.held;
    if (Date.now() - lastWorking < KEEP_AWAKE_AFTER_MS) keeper.hold();
    else keeper.release();
    if (keeper.held !== before) log(keeper.held ? 'keeping the computer awake: an agent is working' : 'no longer keeping the computer awake');
  };
  setInterval(check, KEEP_AWAKE_CHECK_MS).unref();
  check();
}

// ---------------------------------------------------------------- start

sweepUploads();
setInterval(sweepUploads, 6 * 60 * 60 * 1000).unref();

function shutdown() {
  keeper.release();
  for (const client of clients) client.ws.close(1001, 'Server restarting');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.on('error', (err) => {
  console.error(`tailherdr: ${err.message}`);
  process.exit(1);
});

if (cfg.listen.path) {
  try {
    fs.unlinkSync(cfg.listen.path);
  } catch {}
  process.umask(0o077);
  server.listen(cfg.listen.path, () => log(`listening on unix:${cfg.listen.path}`));
} else {
  server.listen(cfg.listen.port, cfg.listen.host, () => log(`listening on ${cfg.listen.host}:${cfg.listen.port}`));
}
