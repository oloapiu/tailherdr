'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pageFile } = require('../lib/pagefiles');

test('a page file is sent compressed once, then only confirmed until it changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailherdr-pages-'));
  const file = path.join(dir, 'app.js');
  const text = 'console.log("hello");\n'.repeat(200);
  fs.writeFileSync(file, text);

  const first = await pageFile(file, 'text/javascript', { 'accept-encoding': 'gzip, br' });
  assert.equal(first.status, 200);
  assert.equal(first.headers['Cache-Control'], 'no-cache');
  assert.equal(first.headers['Content-Encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(first.body).toString(), text);
  assert.ok(first.body.length < text.length / 4);

  const again = await pageFile(file, 'text/javascript', { 'if-none-match': first.headers.ETag });
  assert.equal(again.status, 304);
  assert.equal(again.body, null);
  // A proxy that compresses may hand the tag back marked as weak.
  assert.equal((await pageFile(file, 'text/javascript', { 'if-none-match': `W/${first.headers.ETag}` })).status, 304);

  const plain = await pageFile(file, 'text/javascript', {});
  assert.equal(plain.headers['Content-Encoding'], undefined);
  assert.equal(plain.body.toString(), text);

  fs.writeFileSync(file, text + '// changed\n');
  const changed = await pageFile(file, 'text/javascript', { 'if-none-match': first.headers.ETag, 'accept-encoding': 'gzip' });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.ETag, first.headers.ETag);
  fs.rmSync(dir, { recursive: true });
});
