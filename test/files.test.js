'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listFiles, resolveFile, fileHeaders } = require('../lib/files');

function folder() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tailherdr-files-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tailherdr-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan');
  fs.writeFileSync(path.join(root, '.hidden'), 'x');
  fs.mkdirSync(path.join(root, 'report'));
  fs.writeFileSync(path.join(root, 'report', 'index.html'), '<h1>hi</h1>');
  fs.writeFileSync(path.join(root, 'report', 'data.bin'), 'bin');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
  fs.symlinkSync(outside, path.join(root, 'linkdir'));
  fs.utimesSync(path.join(root, 'plan.md'), new Date(), new Date(Date.now() + 5000));
  return { root, outside };
}

test('lists real files, newest first, without dot files and links', async () => {
  const { root } = folder();
  const files = await listFiles(root);
  assert.deepEqual(files.map((f) => [f.path, f.kind]).sort(), [['plan.md', 'markdown'], ['report/data.bin', 'other'], ['report/index.html', 'html']]);
  assert.equal(files[0].path, 'plan.md');
  assert.deepEqual(await listFiles(path.join(root, 'missing')), []);
});

test('serves only files that live inside the folder', async () => {
  const { root } = folder();
  assert.equal((await resolveFile(root, 'plan.md')).kind, 'markdown');
  assert.equal((await resolveFile(root, 'report/index.html')).kind, 'html');
  for (const bad of ['', '.hidden', '../x', 'report/../plan.md', 'report/../../etc/passwd', '/etc/passwd', 'link.txt', 'linkdir/secret.txt', 'report', 'nope.txt', 'a/b/c/d.txt', 'plan.md/', 'report\\index.html', 'plan.md\u0000']) {
    assert.equal(await resolveFile(root, bad), null, bad);
  }
});

test('a page from the folder is sandboxed, an unknown type is a download', async () => {
  const { root } = folder();
  const html = fileHeaders(await resolveFile(root, 'report/index.html'));
  assert.match(html['Content-Security-Policy'], /^sandbox allow-scripts;/);
  assert.doesNotMatch(html['Content-Security-Policy'], /allow-same-origin|connect-src|'self'(?!$)/);
  assert.equal(html['Content-Type'], 'text/html; charset=utf-8');
  assert.match(html['Content-Disposition'], /^inline/);

  const bin = fileHeaders(await resolveFile(root, 'report/data.bin'));
  assert.equal(bin['Content-Type'], 'application/octet-stream');
  assert.match(bin['Content-Disposition'], /^attachment/);

  const md = fileHeaders(await resolveFile(root, 'plan.md'));
  assert.equal(md['Content-Type'], 'text/plain; charset=utf-8');
  assert.match(fileHeaders(await resolveFile(root, 'plan.md'), { download: true })['Content-Disposition'], /^attachment; filename="plan.md"/);
});
