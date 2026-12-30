// A small Markdown reader for the Files view. It turns text into a plain tree
// of blocks and inline pieces; the page builds the elements itself, one by
// one, so nothing from a file is ever inserted as HTML. It covers what agents
// usually write: headings, paragraphs, lists, code, quotes, tables, links and
// pictures. Raw HTML in a file is shown as the text it is.
(function (root) {
  'use strict';

  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
  const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const QUOTE = /^\s{0,3}>\s?/;
  const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

  const indentOf = (line) => line.search(/\S|$/);
  const blank = (line) => line.trim() === '';

  function startsBlock(lines, i) {
    const line = lines[i];
    return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || isTable(lines, i);
  }

  function isTable(lines, i) {
    return lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && TABLE_RULE.test(lines[i + 1]) && cells(lines[i]).length === cells(lines[i + 1]).length;
  }

  // Splits a table row at the bars that are not escaped or inside code.
  function cells(line) {
    const out = [];
    let cur = '';
    let code = false;
    const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\' && s[i + 1] === '|') {
        cur += '|';
        i++;
      } else if (ch === '`') {
        code = !code;
        cur += ch;
      } else if (ch === '|' && !code) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  function parseBlocks(lines, depth) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) {
        i++;
        continue;
      }

      let m = FENCE.exec(line);
      if (m) {
        const close = new RegExp('^\\s*' + (m[2][0] === '`' ? '`' : '~') + '{' + m[2].length + ',}\\s*$');
        const body = [];
        i++;
        while (i < lines.length && !close.test(lines[i])) {
          body.push(lines[i].slice(Math.min(m[1].length, indentOf(lines[i]))));
          i++;
        }
        i++;
        out.push({ type: 'code', lang: m[3], text: body.join('\n') });
        continue;
      }

      m = HEADING.exec(line);
      if (m) {
        out.push({ type: 'heading', level: m[1].length, inline: parseInline(m[2]) });
        i++;
        continue;
      }

      if (RULE.test(line)) {
        out.push({ type: 'rule' });
        i++;
        continue;
      }

      if (QUOTE.test(line)) {
        const body = [];
        while (i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines, i))) {
          body.push(lines[i].replace(QUOTE, ''));
          i++;
        }
        out.push({ type: 'quote', blocks: depth < 6 ? parseBlocks(body, depth + 1) : [{ type: 'para', inline: parseInline(body.join('\n')) }] });
        continue;
      }

      if (isTable(lines, i)) {
        const head = cells(line).map(parseInline);
        const rows = [];
        i += 2;
        while (i < lines.length && !blank(lines[i]) && lines[i].includes('|')) {
          const row = cells(lines[i]).map(parseInline);
          while (row.length < head.length) row.push([]);
          rows.push(row.slice(0, head.length));
          i++;
        }
        out.push({ type: 'table', head, rows });
        continue;
      }

      m = ITEM.exec(line);
      if (m) {
        const base = m[1].length;
        const ordered = /\d/.test(m[2]);
        const list = { type: 'list', ordered, start: ordered ? Number.parseInt(m[2], 10) : 1, items: [] };
        while (i < lines.length) {
          const im = ITEM.exec(lines[i]);
          if (!im || im[1].length > base + 1 || im[1].length < base || /\d/.test(im[2]) !== ordered) break;
          // What belongs to this item: its first line, then everything indented
          // under it, and text that simply continues the paragraph.
          const content = im[1].length + im[2].length + 1;
          const body = [im[3]];
          i++;
          while (i < lines.length) {
            const next = lines[i];
            if (blank(next)) {
              let j = i;
              while (j < lines.length && blank(lines[j])) j++;
              if (j < lines.length && indentOf(lines[j]) > base + 1) {
                body.push('');
                i = j;
                continue;
              }
              break;
            }
            const ind = indentOf(next);
            if (ind > base + 1) body.push(next.slice(Math.min(content, ind)));
            else if (!startsBlock(lines, i) && !blank(body[body.length - 1])) body.push(next.trim());
            else break;
            i++;
          }
          list.items.push(depth < 6 ? parseBlocks(body, depth + 1) : [{ type: 'para', inline: parseInline(body.join('\n')) }]);
          while (i < lines.length && blank(lines[i]) && i + 1 < lines.length && ITEM.test(lines[i + 1]) && indentOf(lines[i + 1]) === base) i++;
        }
        out.push(list);
        continue;
      }

      const para = [line.trim()];
      i++;
      while (i < lines.length && !blank(lines[i]) && !startsBlock(lines, i)) {
        para.push(lines[i].replace(/^\s+/, ''));
        i++;
      }
      out.push({ type: 'para', inline: parseInline(para.join('\n')) });
    }
    return out;
  }

  const INLINE = new RegExp(
    [
      '\\\\([\\\\`*_{}\\[\\]()#+\\-.!|~>])', // 1 escaped character
      '(`+)([\\s\\S]*?[^`])\\2(?!`)', // 2,3 code
      '!\\[([^\\]]*)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+"[^"]*")?\\s*\\)', // 4,5 picture
      '\\[((?:[^\\[\\]]|\\[[^\\]]*\\])*)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+"[^"]*")?\\s*\\)', // 6,7 link
      '<(https?:\\/\\/[^>\\s]+)>', // 8 link in angle brackets
      '(https?:\\/\\/[^\\s<>]*[^\\s<>.,;:!?)\\]\'"*_])', // 9 bare link
      '\\*\\*([\\s\\S]+?)\\*\\*(?!\\*)', // 10 strong
      '__([\\s\\S]+?)__(?!_)', // 11 strong
      '~~([\\s\\S]+?)~~', // 12 struck out
      '\\*([^\\s*](?:[\\s\\S]*?[^\\s*])?)\\*(?!\\*)', // 13 emphasis
      '_([^\\s_](?:[\\s\\S]*?[^\\s_])?)_(?![A-Za-z0-9])', // 14 emphasis
      '( {2,}|\\\\)\\n', // 15 line break
    ].join('|'),
    'g',
  );

  function parseInline(text, depth) {
    depth = depth || 0;
    const out = [];
    const push = (s) => {
      if (!s) return;
      const last = out[out.length - 1];
      if (last && last.t === 'text') last.v += s;
      else out.push({ t: 'text', v: s });
    };
    const inner = (s) => (depth < 6 ? parseInline(s, depth + 1) : [{ t: 'text', v: s }]);
    let at = 0;
    let m;
    const re = new RegExp(INLINE.source, 'g');
    while ((m = re.exec(text))) {
      // An underscore inside a word (snake_case) is not emphasis.
      if ((m[14] !== undefined || m[11] !== undefined) && m.index > 0 && /[A-Za-z0-9]/.test(text[m.index - 1])) {
        re.lastIndex = m.index + 1;
        continue;
      }
      push(text.slice(at, m.index));
      at = re.lastIndex;
      if (m[1] !== undefined) push(m[1]);
      else if (m[2] !== undefined) out.push({ t: 'code', v: m[3].replace(/\n/g, ' ').replace(/^ (.+) $/, '$1') });
      else if (m[5] !== undefined) out.push({ t: 'image', src: m[5], alt: m[4] });
      else if (m[7] !== undefined) out.push({ t: 'link', href: m[7], c: inner(m[6]) });
      else if (m[8] !== undefined) out.push({ t: 'link', href: m[8], c: [{ t: 'text', v: m[8] }] });
      else if (m[9] !== undefined) out.push({ t: 'link', href: m[9], c: [{ t: 'text', v: m[9] }] });
      else if (m[10] !== undefined) out.push({ t: 'strong', c: inner(m[10]) });
      else if (m[11] !== undefined) out.push({ t: 'strong', c: inner(m[11]) });
      else if (m[12] !== undefined) out.push({ t: 'del', c: inner(m[12]) });
      else if (m[13] !== undefined) out.push({ t: 'em', c: inner(m[13]) });
      else if (m[14] !== undefined) out.push({ t: 'em', c: inner(m[14]) });
      else out.push({ t: 'br' });
    }
    push(text.slice(at));
    // A plain line end inside a paragraph is a space.
    for (const piece of out) if (piece.t === 'text') piece.v = piece.v.replace(/\s*\n\s*/g, ' ');
    return out;
  }

  function parseMarkdown(text) {
    const lines = String(text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
    // Front matter at the very top is settings for some tool, not text to read.
    if (lines[0] === '---') {
      const end = lines.indexOf('---', 1);
      if (end > 0 && end < 60) lines.splice(0, end + 1);
    }
    return parseBlocks(lines, 0);
  }

  root.parseMarkdown = parseMarkdown;
})(typeof module !== 'undefined' && module.exports ? module.exports : window);
