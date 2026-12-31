/**
 * What each part of an instruction file is. The search for imports and the search for
 * rules both start here, so that they cannot take the same text for different things.
 *
 * Claude Code removes a comment that stands on its own before Claude sees the file.
 * Code, and a comment inside a list or a sentence, stay in what Claude reads: they are
 * no rules, but they may still say something about one.
 */

const MAX_PATH_LENGTH = 1024;

const MARKS = '^\\s*(?:(?:[-*+]|\\d{1,9}[.)]|>)\\s+)*';
const ITEM_RE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)/;
const FENCE_RE = new RegExp(`${MARKS}(\`{3,}|~{3,})(.*)$`);
const COMMENT_RE = new RegExp(`${MARKS}<!--`);
// A title, or the line under one or between two parts: nothing goes on after it.
const BREAK_RE = /^\s{0,3}(?:#{1,6}\s|([-*_=])(?:\s*\1){2,}\s*$)/;
// What begins an HTML block, which goes on to the next empty line: one of these tags, or
// any tag alone on its line that does not go on with a paragraph.
const BLOCK_TAG_RE = /^\s{0,3}<\/?(?:article|aside|blockquote|body|center|details|dialog|div|dl|fieldset|footer|form|h[1-6]|header|html|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?:[\s>]|\/>|$)/i;
const LONE_TAG_RE = /^\s{0,3}<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?>\s*$/i;
const HIDDEN = '\0';

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length;
const hide = (text, by = HIDDEN) => text.replace(/[^\n]/g, by);

// A text with its comments hidden, and its code spans too if asked. Every character
// keeps its place. A span may go on over several lines.
function hideInline(text, { spans, by }) {
  if (!text.includes('<!--') && !(spans && text.includes('`'))) return text;
  const open = /`+|<!--/g;
  let out = '';
  let from = 0;
  let comments = true;
  for (let m; (m = open.exec(text));) {
    let end = -1;
    if (m[0] !== '<!--') {
      const run = /`+/g;
      run.lastIndex = open.lastIndex;
      for (let c; end < 0 && (c = run.exec(text));) if (c[0].length === m[0].length) end = run.lastIndex;
      if (end >= 0 && !spans) { open.lastIndex = end; continue; }
    } else if (comments) {
      // Looked for once: without this, a line of "<!--" takes quadratic time.
      end = text.indexOf('-->', open.lastIndex) + 3;
      if (end < 3) { comments = false; end = -1; }
    }
    if (end < 0) continue;
    out += text.slice(from, m.index) + hide(text.slice(m.index, end), by);
    from = open.lastIndex = end;
  }
  return out + text.slice(from);
}

/**
 * Returns { lines, imports }. A line is { text, own, fenced }:
 *
 *   text    what Claude reads
 *   own     the part of it in which a rule can be: no code block, comment or import
 *   fenced  whether it is in a fenced code block, or one of its marks
 *
 * An import is { line, start, end, target, quiet }: its place in `text`, the path, and
 * whether it stands in a comment. Claude Code loads it there too when the comment opens
 * inside a line and goes on over the next ones.
 *
 * A comment and a fence go on until they end, whatever titles and lists are in between.
 */
function readMarkdown(source) {
  const raw = source.split(/\r?\n/);
  const lines = raw.map(text => ({ text, own: '', fenced: false }));
  const importable = raw.map(() => '');
  const commented = raw.map(() => '');
  let block = [];
  let html = false;
  const flush = () => {
    if (!block.length) return;
    const text = block.map(n => lines[n].own).join('\n');
    hideInline(text, { spans: false }).split('\n').forEach((own, i) => { lines[block[i]].own = own; });
    if (!html) hideInline(text, { spans: true }).split('\n').forEach((own, i) => { importable[block[i]] = own; });
    block = [];
  };
  let comment = null;  // { removed, loads, base } inside a comment of several lines
  let fence = null;
  let base = 0;        // where the text of the list item that a line is in begins
  let blank = true;
  let indented = false;
  raw.forEach((_, n) => {
    const at = lines[n];
    let line = at.text;
    if (comment) {
      const end = line.indexOf('-->') + 3;
      const inside = end < 3 ? line : line.slice(0, end);
      if (comment.removed) at.text = hide(inside, ' ') + line.slice(inside.length);
      // The end of the list item or tag that it began in ends it for Markdown.
      else if (line.trim() ? indentOf(line) < comment.base : html) comment.loads = true;
      if (!line.trim()) html = false;
      if (comment.loads) commented[n] = inside;
      if (end < 3) return;
      comment = null;
      if (!line.slice(end).trim()) { blank = true; return; }
      line = hide(inside) + line.slice(end);
    }
    if (fence) {
      at.fenced = true;
      const m = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) { fence = null; blank = true; }
      return;
    }
    if (!line.trim()) { flush(); blank = true; html = false; return; }
    const indent = indentOf(line);
    if (!html) {
      if (blank) base = Math.min(base, indent);
      indented = (blank || indented) && indent >= base + 4;
      if (indented) { blank = false; return; }
    }
    // Inside a tag too: that is no code block of Markdown, but whoever wrote it means one.
    const m = FENCE_RE.exec(line);
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { flush(); fence = m[1]; at.fenced = true; blank = false; return; }
    const first = COMMENT_RE.exec(line);
    const alone = first && !html && indent <= 3 && !(base && indent >= base) && /^\s*</.test(line);
    if (alone && line.includes('-->', line.indexOf('<!--') + 4)) {
      at.text = line = hideInline(line, { spans: false, by: ' ' });
      if (!line.trim()) { flush(); blank = true; return; }
    }
    if (!html && (BLOCK_TAG_RE.test(line) || (blank && LONE_TAG_RE.test(line)))) { flush(); html = true; }
    const ends = !html && BREAK_RE.test(line);
    const item = !ends && ITEM_RE.exec(line);
    if (item || ends) flush();
    if (item && !html) base = item[1].replace(/\t/g, '    ').length;
    const open = line.includes('<!--') ? hideInline(line, { spans: true }).indexOf('<!--') : -1;
    if (open >= 0) {
      const begins = first && open === first[0].length - 4;
      // Without an end it is not removed.
      let end = n + 1;
      while (alone && begins && end < raw.length && !raw[end].includes('-->')) end += 1;
      comment = { removed: alone && begins && end < raw.length, loads: !begins && !html, base: begins ? base : 0 };
      if (comment.removed) at.text = '';
      if (comment.loads) commented[n] = hide(line.slice(0, open)) + line.slice(open);
      line = line.slice(0, open);
      blank = false;
      if (!line.trim()) { flush(); return; }
    }
    blank = false;
    at.own = line;
    block.push(n);
    if (ends || open >= 0) flush();
    if (ends) { base = 0; blank = true; }
  });
  flush();

  const imports = [];
  importable.forEach((line, n) => {
    const { own } = lines[n];
    let rest = '';
    let from = 0;
    const here = [...importsIn(line), ...importsIn(commented[n]).map(found => ({ ...found, quiet: true }))].sort((a, b) => a.start - b.start);
    for (const found of here) {
      imports.push({ line: n, ...found });
      if (found.quiet) continue;
      rest += own.slice(from, found.start) + ' '.repeat(found.end - found.start);
      from = found.end;
    }
    lines[n].own = (rest + own.slice(from)).replace(/\0/g, ' ');
  });
  return { lines, imports };
}

// Every "@path" of a line: where it stands, and the path, '' for one that is too long.
function importsIn(line) {
  const out = [];
  if (!line.includes('@')) return out;
  for (const m of line.matchAll(/(^|[\s*[])@((?=[\w.~/-])(?:[^\s\\\0]|\\ )+)/g)) {
    // "[@notes.md](notes.md)" is an import and a link, "[@notes.md]" is neither.
    if (m[1] === '[' && !m[2].includes('](')) continue;
    const place = { start: m.index + m[1].length, end: m.index + m[0].length };
    if (m[2].length > MAX_PATH_LENGTH) { out.push({ ...place, target: '' }); continue; }
    const target = (m[1] === '[' ? m[2].slice(0, m[2].indexOf('](')) : m[2]).split('#')[0]
      .replace(/[^\p{L}\p{N}_]+$/u, '').replace(/\\ /g, ' ');
    if (target) out.push({ ...place, target });
  }
  return out;
}

module.exports = { readMarkdown };
