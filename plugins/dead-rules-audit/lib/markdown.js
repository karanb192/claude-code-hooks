/**
 * The visible text of an instruction file and the imports in it. Comments and code
 * blocks go on until they end, whatever lists and titles are in between. Nothing in
 * them, and no code span, is an import, and no comment or code block holds a rule.
 *
 * The text may be anybody's, and a pattern that is at work cannot be stopped. So lines are
 * cut before any pattern sees them, and each pattern takes time in line with its text.
 */

const MAX_LINE = 2000; // characters of a line that are looked at
const MAX_PATH_LENGTH = 1024;

const ITEM_RE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)/;
const MARK_RE = /\s*(?:[-*+]|\d{1,9}[.)]|>)\s+/y;
const FENCE_RE = /\s*(`{3,}|~{3,})/y;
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

// Where a line is cut: not within a path, because its first half may name another file.
function limitOf(line) {
  if (line.length <= MAX_LINE) return MAX_LINE;
  const at = line.lastIndexOf('@', MAX_LINE - 1);
  return at > 3 && !/[^\\]\s/.test(line.slice(at, MAX_LINE + 1)) ? at : MAX_LINE;
}

// The "```" or "~~~" that a line begins a code block with, also behind list marks, or null.
function fenceOf(line) {
  let at = 0;
  for (MARK_RE.lastIndex = 0; MARK_RE.test(line);) at = MARK_RE.lastIndex;
  FENCE_RE.lastIndex = at;
  const m = FENCE_RE.exec(line);
  return m && !(m[1][0] === '`' && line.includes('`', FENCE_RE.lastIndex)) ? m[1] : null;
}

// For each run of "`" in a text, by where it begins: the end of the next one as long.
function spanEnds(text) {
  const ends = new Map();
  const last = new Map();
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    if (last.has(run.length)) ends.set(last.get(run.length), index + run.length);
    last.set(run.length, index);
  }
  return ends;
}

// A text with its comments hidden, and its code spans too if asked. Every character
// keeps its place. A span may go on over several lines.
function hideInline(text, { spans }) {
  if (!text.includes('<!--') && !(spans && text.includes('`'))) return text;
  const open = /`+|<!--/g;
  const ends = spanEnds(text);
  let out = '';
  let from = 0;
  let comments = true;
  for (let m; (m = open.exec(text));) {
    let end = -1;
    if (m[0] !== '<!--') {
      end = ends.get(m.index) ?? -1;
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
 * Returns { lines, imports, cut }. `imports` has the paths, '' for one that is too long.
 * A line is { text, own }: what is visible of it, and that without the imports. `cut`
 * tells whether there may be imports behind the part of a line that is looked at.
 * `check` is called for every line and throws when the time is up.
 */
function readMarkdown(source, check = () => {}) {
  const lines = source.split(/\r\n|\r|\n/);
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
  let cut = false;
  lines.forEach((raw, n) => {
    check();
    // Of the part behind the limit it only counts whether a comment ends or begins there.
    const limit = limitOf(raw);
    const rest = raw.length > limit ? raw.slice(limit - 3) : '';
    const closed = rest.lastIndexOf('-->');
    readLine(raw.slice(0, limit).replace(/\0/g, ' '), n, closed >= 0);
    if (!rest || fence) return;
    if (visible[n] && /\s@/.test(rest)) cut = true;
    const opened = rest.lastIndexOf('<!--');
    if (closed > opened) comment = false;
    else if (opened > closed && visible[n] && lastEnd > n) { comment = true; flush(); }
  });
  flush();

  function readLine(line, n, endsLater) {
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
    const begun = fenceOf(line);
    if (begun) { flush(); fence = begun; blank = false; return; }
    if (!html && (BLOCK_TAG_RE.test(line) || (blank && LONE_TAG_RE.test(line)))) { flush(); html = true; }
    const ends = !html && BREAK_RE.test(line);
    const item = !ends && ITEM_RE.exec(line);
    if (item || ends) flush();
    if (item && !html) base = item[1].replace(/\t/g, '    ').length;
    const open = line.includes('<!--') ? hideInline(line, { spans: true }).indexOf('<!--') : -1;
    // Without an end it hides what follows only where it begins the line.
    comment = open >= 0 && (lastEnd > n || endsLater || !line.slice(0, open).trim());
    if (comment) line = line.slice(0, open);
    blank = false;
    visible[n] = line;
    block.push(n);
    if (ends || comment) flush();
    if (ends) { base = 0; blank = true; }
  }

  const imports = [];
  return {
    imports,
    cut,
    lines: visible.map((line, n) => {
      check();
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
    const written = (m[1] === '[' ? m[2].slice(0, m[2].indexOf('](')) : m[2]).split('#')[0];
    const target = withoutEnd(written).replace(/\\ /g, ' ');
    if (target) out.push({ ...place, target });
  }
  return out;
}

// A path without the punctuation behind it. From the end, because a pattern would try again
// from every character before it.
function withoutEnd(target) {
  const chars = [...target];
  while (chars.length && !/[\p{L}\p{N}_]/u.test(chars[chars.length - 1])) chars.pop();
  return chars.join('');
}

module.exports = { readMarkdown, MAX_LINE };
