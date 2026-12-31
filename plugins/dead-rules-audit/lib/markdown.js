/**
 * The visible text of an instruction file and the imports in it. Comments and code
 * blocks go on until they end, whatever lists and titles are in between. Nothing in
 * them, and no code span, is an import, and no comment or code block holds a rule.
 */

const MAX_PATH_LENGTH = 1024;

const ITEM_RE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)/;
const FENCE_RE = /^\s*(?:(?:[-*+]|\d{1,9}[.)]|>)\s+)*(`{3,}|~{3,})(.*)$/;
// A title, or the line under one or between two parts: nothing goes on after it.
const BREAK_RE = /^\s{0,3}(?:#{1,6}\s|([-*_=])(?:\s*\1){2,}\s*$)/;
// What begins an HTML block, which goes on to the next empty line: one of these tags, or
// any tag alone on its line that does not go on with a paragraph. Claude Code imports
// nothing in one, but reads the rules there.
const BLOCK_TAG_RE = /^\s{0,3}<\/?(?:article|aside|blockquote|body|center|details|dialog|div|dl|fieldset|footer|form|h[1-6]|header|html|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?:[\s>]|\/>|$)/i;
const LONE_TAG_RE = /^\s{0,3}<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?>\s*$/i;
const HIDDEN = '\0';

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length;
const hide = (text) => text.replace(/[^\n]/g, HIDDEN);

// A text with its comments hidden, and its code spans too if asked. Every character
// keeps its place. A span may go on over several lines.
function hideInline(text, { spans }) {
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
    out += text.slice(from, m.index) + hide(text.slice(m.index, end));
    from = open.lastIndex = end;
  }
  return out + text.slice(from);
}

/**
 * Returns { lines, imports }. `imports` has the paths, '' for one that is too long.
 * A line is { text, own }: what is visible of it, and that without the imports.
 */
function readMarkdown(source) {
  const lines = source.split(/\r?\n/);
  const visible = lines.map(() => '');
  const importable = lines.map(() => '');
  let lastEnd = lines.length - 1;
  while (lastEnd >= 0 && !lines[lastEnd].includes('-->')) lastEnd -= 1;
  let block = [];
  let html = false;
  const flush = () => {
    if (!block.length) return;
    const text = block.map(n => visible[n]).join('\n');
    hideInline(text, { spans: false }).split('\n').forEach((line, i) => { visible[block[i]] = line; });
    if (!html) hideInline(text, { spans: true }).split('\n').forEach((line, i) => { importable[block[i]] = line; });
    block = [];
  };
  let comment = false;
  let fence = null;
  let base = 0;        // where the text of the list item that a line is in begins
  let blank = true;
  let indented = false;
  lines.forEach((raw, n) => {
    let line = raw.replace(/\0/g, ' ');
    if (comment) {
      const end = line.indexOf('-->') + 3;
      if (end < 3) return;
      comment = false;
      if (!line.slice(end).trim()) { blank = true; return; }
      line = hide(line.slice(0, end)) + line.slice(end);
    }
    if (fence) {
      const m = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) { fence = null; blank = true; }
      return;
    }
    if (!line.trim()) { flush(); blank = true; html = false; return; }
    if (!html) {
      const indent = indentOf(line);
      if (blank) base = Math.min(base, indent);
      indented = (blank || indented) && indent >= base + 4;
      if (indented) { blank = false; return; }
    }
    // Inside a tag too: that is no code block of Markdown, but whoever wrote it means one.
    const m = FENCE_RE.exec(line);
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { flush(); fence = m[1]; blank = false; return; }
    if (!html && (BLOCK_TAG_RE.test(line) || (blank && LONE_TAG_RE.test(line)))) { flush(); html = true; }
    const ends = !html && BREAK_RE.test(line);
    const item = !ends && ITEM_RE.exec(line);
    if (item || ends) flush();
    if (item && !html) base = item[1].replace(/\t/g, '    ').length;
    const open = line.includes('<!--') ? hideInline(line, { spans: true }).indexOf('<!--') : -1;
    // Without an end it hides what follows only where it begins the line.
    comment = open >= 0 && (lastEnd > n || !line.slice(0, open).trim());
    if (comment) line = line.slice(0, open);
    blank = false;
    visible[n] = line;
    block.push(n);
    if (ends || comment) flush();
    if (ends) { base = 0; blank = true; }
  });
  flush();

  const imports = [];
  return {
    imports,
    lines: visible.map((line, n) => {
      let own = '';
      let from = 0;
      for (const { start, end, target } of importsIn(importable[n])) {
        imports.push(target);
        own += line.slice(from, start);
        from = end;
      }
      return { text: line.replace(/\0+/g, ' '), own: (own + line.slice(from)).replace(/\0+/g, ' ') };
    }),
  };
}

// Every "@path" of a line: where it stands, and the path.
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
