'use strict';

// The optional files folder: agents put something there for the person to
// look at, and the page lists it and shows or downloads it. Read-only from
// here. Only regular files that really live inside the folder are served:
// no dot files, no links, nothing reached through "..".

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_FILES = 200;
const MAX_DEPTH = 3;
const MAX_ENTRIES = 5000;

// extension -> [kind for the page, content type when shown, shown in the browser]
// Anything not listed is a download: its bytes are never handed to the browser
// as something to render.
const TYPES = {
  png: ['image', 'image/png'],
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'],
  svg: ['image', 'image/svg+xml'],
  md: ['markdown', 'text/plain; charset=utf-8'],
  markdown: ['markdown', 'text/plain; charset=utf-8'],
  html: ['html', 'text/html; charset=utf-8'],
  htm: ['html', 'text/html; charset=utf-8'],
  pdf: ['pdf', 'application/pdf'],
};
for (const ext of ['txt', 'log', 'json', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'xml', 'diff', 'patch', 'py', 'js', 'ts', 'sh', 'css', 'sql', 'rs', 'go']) {
  TYPES[ext] = ['text', 'text/plain; charset=utf-8'];
}

function typeOf(name) {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  const [kind, contentType] = TYPES[ext] || ['other', 'application/octet-stream'];
  return { kind, contentType };
}

function visible(name) {
  return name !== '' && !name.startsWith('.') && !/[\u0000-\u001f\u007f/\\]/.test(name);
}

// Newest first. Folders are walked a few levels deep; links are not followed.
async function listFiles(root) {
  const found = [];
  let seen = 0;
  async function walk(dir, rel, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return;
      if (!visible(entry.name)) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(full, relPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = await fsp.stat(full);
          found.push({ path: relPath, size: st.size, mtime: Math.round(st.mtimeMs), kind: typeOf(entry.name).kind });
        } catch {}
      }
    }
  }
  await walk(root, '', 1);
  found.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  return found.slice(0, MAX_FILES);
}

// Turns the path from a request into a file inside `root`, or null.
async function resolveFile(root, relPath) {
  if (typeof relPath !== 'string' || relPath.length > 1024) return null;
  const parts = relPath.split('/');
  if (parts.length > MAX_DEPTH || !parts.every((p) => visible(p) && p !== '..')) return null;
  try {
    const realRoot = await fsp.realpath(root);
    const full = path.join(realRoot, ...parts);
    // A link anywhere on the way makes the real path differ: refused.
    if ((await fsp.realpath(full)) !== full) return null;
    const st = await fsp.lstat(full);
    if (!st.isFile()) return null;
    return { full, size: st.size, name: parts[parts.length - 1], ...typeOf(parts[parts.length - 1]) };
  } catch {
    return null;
  }
}

// What a file is served with. A page from the folder is shown in a sandbox:
// its scripts run without this site's identity and cannot make requests, so
// a file can never drive the terminal or the API. Everything else that is
// not a known type is a download.
const FILE_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

function fileHeaders(file, { download = false } = {}) {
  const inline = !download && file.kind !== 'other';
  // Only plain ASCII in the header; the browser takes the name from the URL otherwise.
  const safeName = file.name.replace(/[^A-Za-z0-9._ -]/g, '_');
  const headers = {
    'Content-Type': inline ? file.contentType : 'application/octet-stream',
    'Content-Length': file.size,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`,
    'X-Frame-Options': 'SAMEORIGIN',
  };
  // Browsers refuse to show a PDF inside a sandbox, and a PDF cannot act as
  // this site, so it is the one type served without one.
  headers['Content-Security-Policy'] = file.kind === 'pdf' && inline ? "frame-ancestors 'self'" : FILE_CSP;
  return headers;
}

function streamFile(file, res) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file.full);
    stream.on('error', reject);
    res.on('close', resolve);
    stream.pipe(res);
  });
}

module.exports = { listFiles, resolveFile, fileHeaders, streamFile, typeOf, FILE_CSP };
