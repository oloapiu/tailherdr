'use strict';

// The page's own files (script, styles, xterm.js). They are the same for
// everyone and hold nothing private, so the phone may keep them: it asks
// whether its copy is still current and mostly gets a short "yes" back. They
// are also sent compressed, which makes a first open about a quarter the size.
// Everything else the server answers stays uncached.

const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);
const kept = new Map();

async function load(file) {
  const st = await fsp.stat(file);
  const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  let hit = kept.get(file);
  if (!hit || hit.etag !== etag) {
    const raw = await fsp.readFile(file);
    hit = { etag, raw, gz: await gzip(raw, { level: 9 }) };
    kept.set(file, hit);
  }
  return hit;
}

// The answer for one file: its status, headers and body (none for "still current").
async function pageFile(file, type, requestHeaders) {
  const hit = await load(file);
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: hit.etag, Vary: 'Accept-Encoding' };
  if ((requestHeaders['if-none-match'] || '').includes(hit.etag)) return { status: 304, headers, body: null };
  const compressed = /\bgzip\b/.test(requestHeaders['accept-encoding'] || '');
  const body = compressed ? hit.gz : hit.raw;
  if (compressed) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = body.length;
  return { status: 200, headers, body };
}

module.exports = { pageFile };
