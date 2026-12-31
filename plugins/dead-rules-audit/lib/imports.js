/**
 * The files that a CLAUDE.md brings in with `@path`, found the way Claude Code finds
 * them: https://code.claude.com/docs/en/memory#import-additional-files
 *
 * A path is relative to the real location of the file that names it, or to the home
 * folder after `~/`. Code spans, code blocks, HTML blocks and comments import nothing,
 * a backslash keeps a space in a path, and an import is followed for four hops.
 *
 * The files belong to whatever project is open, so every step has a limit, and only
 * an ordinary file is opened.
 */

const fs = require('fs');
const path = require('path');

const MAX_HOPS = 4;
// Paths looked up for one CLAUDE.md. "@someone" in a sentence is one of them.
const MAX_LOOKUPS = 100;
const MAX_PATH_LENGTH = 1024;

const ITEM_RE = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)/;
const FENCE_RE = /^\s*(?:(?:[-*+]|\d{1,9}[.)]|>)\s+)*(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^\s{0,3}#{1,6}\s/;
// What begins an HTML block, which goes on to the next empty line: one of these tags, or
// any tag alone on its line that does not go on with a paragraph.
const BLOCK_TAG_RE = /^\s{0,3}<\/?(?:article|aside|blockquote|body|center|details|dialog|div|dl|fieldset|footer|form|h[1-6]|header|html|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?:[\s>]|\/>|$)/i;
const LONE_TAG_RE = /^\s{0,3}<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?>\s*$/i;
const HIDDEN = '\0';

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length;
const hide = (text) => text.replace(/[^\n]/g, HIDDEN);

// Code spans and comments of one paragraph. A span may go on over several of its lines.
function hideInline(text) {
  if (!/`|<!--/.test(text)) return text;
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

// The lines of a file with everything hidden in which an "@" imports nothing.
function visibleLines(lines) {
  const out = lines.map(() => '');
  let block = [];
  const flush = () => {
    if (!block.length) return;
    hideInline(block.map(n => out[n]).join('\n')).split('\n').forEach((text, i) => { out[block[i]] = text; });
    block = [];
  };
  let comment = false;
  let fence = null;
  let base = 0;        // where the text of the list item that a line is in begins
  let blank = true;
  let indented = false;
  let html = false;
  lines.forEach((raw, n) => {
    let line = raw;
    if (comment) {
      const end = line.indexOf('-->');
      if (end < 0) return;
      comment = false;
      line = hide(line.slice(0, end + 3)) + line.slice(end + 3);
    }
    if (fence) {
      const m = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) { fence = null; blank = true; }
      return;
    }
    if (!line.trim()) { flush(); blank = true; html = false; return; }
    if (html) return;
    const indent = indentOf(line);
    if (blank) base = Math.min(base, indent);
    indented = (blank || indented) && indent >= base + 4;
    html = !indented && (BLOCK_TAG_RE.test(line) || (blank && LONE_TAG_RE.test(line)));
    blank = false;
    if (html) flush();
    if (indented || html) return;
    const m = FENCE_RE.exec(line);
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { flush(); fence = m[1]; return; }
    if (/^\s*<!--/.test(line) && !line.includes('-->')) { flush(); comment = true; return; }
    const item = ITEM_RE.exec(line);
    const heading = HEADING_RE.test(line);
    if (item || heading) flush();
    if (item) base = item[1].replace(/\t/g, '    ').length;
    out[n] = line;
    block.push(n);
    if (heading) { flush(); base = 0; blank = true; }
  });
  flush();
  return out;
}

// Every "@path" of a file: its line, where it stands there, and the path.
function importsOf(text) {
  const out = [];
  if (!text.includes('@')) return out;
  visibleLines(text.split(/\r?\n/)).forEach((line, n) => {
    for (const m of line.matchAll(/(^|[\s*[])@((?:[^\s\\\0]|\\ )+)/g)) {
      const start = m.index + m[1].length;
      if (m[2].length > MAX_PATH_LENGTH) continue;
      // "[@notes.md](notes.md)" is an import and a link, "[@notes.md]" is neither.
      if (m[1] === '[' && !m[2].includes('](')) continue;
      const target = (m[1] === '[' ? m[2].slice(0, m[2].indexOf('](')) : m[2]).split('#')[0]
        .replace(/[^\p{L}\p{N}_]+$/u, '').replace(/\\ /g, ' ');
      if (target) out.push({ line: n, start, end: m.index + m[0].length, target });
    }
  });
  return out;
}

function isInside(folder, file) {
  const rel = path.relative(folder, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Rules are looked for in text and Markdown only. Claude Code also loads other files,
// such as a package.json, but a "# never" there is a comment of a program.
const isProse = (file) => ['', '.md', '.markdown', '.mdx', '.txt'].includes(path.extname(file).toLowerCase());

/**
 * A CLAUDE.md and what it imports, in the order in which Claude Code loads them.
 *
 *   options.root      imports from outside this folder are not read; null for no limit
 *   options.home      what `~/` stands for
 *   options.maxBytes  for all files together
 *
 * Returns { files, unread }. A file is { text, imports, under }: `imports` has those of
 * which nothing is unknown, and `under` is the one that brought this file in, or null.
 * `unread` has { target, why } for files that Claude may know and the caller does not.
 */
function loadInstructions(source, { root, home, maxBytes }) {
  const files = [];
  const unread = new Map();
  const seen = new Set();
  let left = maxBytes;
  let lookups = 0;

  const skip = (target, why) => { if (!unread.has(target)) unread.set(target, { target, why }); return false; };

  function read(real, under, hops) {
    const text = fs.readFileSync(real, 'utf-8');
    if (under && text.includes('\0')) return false;
    seen.add(real);
    left -= Buffer.byteLength(text);
    const file = { text, imports: [], under };
    files.push(file);
    if (hops < MAX_HOPS) {
      for (const found of importsOf(text)) if (follow(found, path.dirname(real), hops + 1)) file.imports.push(found);
    }
    return true;
  }

  // Whether everything that an import adds is known: its file has been read, now or
  // before, or there is none.
  function follow(found, folder, hops) {
    const { target } = found;
    const file = path.resolve(folder, /^~(?=\/|$)/.test(target) ? path.join(home, target.slice(1)) : target);
    if (!isProse(file)) return false;
    // Without an ending it may be no path at all, but "@someone" or "@/components".
    const named = path.extname(file) !== '';
    if (lookups >= MAX_LOOKUPS) return skip('', `more than ${MAX_LOOKUPS} imports`);
    lookups += 1;
    // Told by the path alone where possible: a look at it could already reach another computer.
    if (root && !isInside(root, file)) return named && skip(target, 'outside the project');
    try {
      const real = fs.realpathSync.native(file);
      if (seen.has(real)) return true;
      if (root && !isInside(root, real)) return skip(target, 'outside the project');
      const st = fs.statSync(real);
      if (!st.isFile()) return false;
      if (st.size > left) return skip(target, 'too large');
      return read(real, found, hops);
    } catch (e) {
      if (['EACCES', 'EPERM', 'EIO'].includes(e.code)) return skip(target, 'not readable');
      return named && e.code === 'ENOENT';
    }
  }

  read(fs.realpathSync.native(source), null, 0);
  return { files, unread: [...unread.values()] };
}

module.exports = { importsOf, loadInstructions };
