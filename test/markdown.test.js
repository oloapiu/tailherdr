'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMarkdown } = require('../public/markdown.js');

const text = (inline) => inline.map((p) => (p.t === 'text' || p.t === 'code' ? p.v : p.c ? text(p.c) : p.t === 'br' ? '\n' : '')).join('');

test('headings, paragraphs and a rule', () => {
  const blocks = parseMarkdown('# Plan\n\nFirst line\nsecond line.\n\n---\n\n### Next ###\n');
  assert.deepEqual(blocks.map((b) => b.type), ['heading', 'para', 'rule', 'heading']);
  assert.equal(blocks[0].level, 1);
  assert.equal(text(blocks[1].inline), 'First line second line.');
  assert.equal(text(blocks[3].inline), 'Next');
});

test('inline pieces', () => {
  const [p] = parseMarkdown('Run `npm test` in **the repo**, see [docs](https://example.com/a_b) or https://example.com/x. *Really*, snake_case_name stays.');
  const kinds = p.inline.map((x) => x.t);
  assert.deepEqual(kinds, ['text', 'code', 'text', 'strong', 'text', 'link', 'text', 'link', 'text', 'em', 'text']);
  assert.equal(p.inline[1].v, 'npm test');
  assert.equal(p.inline[5].href, 'https://example.com/a_b');
  assert.equal(p.inline[7].href, 'https://example.com/x');
  assert.equal(p.inline[10].v, ', snake_case_name stays.');
});

test('raw HTML stays text', () => {
  const [p] = parseMarkdown('<script>alert(1)</script> and <b>bold</b>');
  assert.deepEqual(p.inline, [{ t: 'text', v: '<script>alert(1)</script> and <b>bold</b>' }]);
});

test('fenced code keeps its text as it is', () => {
  const [code, after] = parseMarkdown('```js\nconst a = "**x**";\n\n  indented();\n```\nafter');
  assert.deepEqual(code, { type: 'code', lang: 'js', text: 'const a = "**x**";\n\n  indented();' });
  assert.equal(after.type, 'para');
});

test('lists, nested and numbered', () => {
  const blocks = parseMarkdown('- one\n- two\n  continued\n  - inner a\n  - inner b\n- three\n\n1. first\n2. second\n\n   more on second\n\ntail');
  assert.deepEqual(blocks.map((b) => b.type), ['list', 'list', 'para']);
  const [ul, ol] = blocks;
  assert.equal(ul.ordered, false);
  assert.equal(ul.items.length, 3);
  assert.equal(text(ul.items[1][0].inline), 'two continued');
  assert.equal(ul.items[1][1].type, 'list');
  assert.equal(ul.items[1][1].items.length, 2);
  assert.equal(ol.ordered, true);
  assert.equal(ol.items.length, 2);
  assert.deepEqual(ol.items[1].map((b) => b.type), ['para', 'para']);
});

test('a table', () => {
  const [t, p] = parseMarkdown('| Check | Result |\n| --- | :---: |\n| Tests | **pass** |\n| `a|b` | x \\| y |\n\nafter');
  assert.equal(t.type, 'table');
  assert.deepEqual(t.head.map(text), ['Check', 'Result']);
  assert.deepEqual(t.rows.map((r) => r.map(text)), [['Tests', 'pass'], ['a|b', 'x | y']]);
  assert.equal(p.type, 'para');
});

test('a quote and a picture', () => {
  const [q, p] = parseMarkdown('> Note\n> well\n\n![chart](out/chart.png)');
  assert.equal(q.type, 'quote');
  assert.equal(text(q.blocks[0].inline), 'Note well');
  assert.deepEqual(p.inline, [{ t: 'image', src: 'out/chart.png', alt: 'chart' }]);
});

test('front matter is skipped and odd input does not throw', () => {
  assert.deepEqual(parseMarkdown('---\ntitle: x\n---\n# T').map((b) => b.type), ['heading']);
  for (const s of ['', '***', '* ', '[a](', '`', '|', '| a |\n| - |', '>'.repeat(50), '- '.repeat(50), '**'.repeat(500) + 'x']) parseMarkdown(s);
});
