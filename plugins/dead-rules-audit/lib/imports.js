/**
 * The files that a CLAUDE.md brings in with `@path`, found the way Claude Code finds
 * them: https://code.claude.com/docs/en/memory#import-additional-files
 *
 * A path is relative to the real location of the file that names it, or to the home
 * folder after `~/`, and an import is followed for four hops. Which "@" is an import is
 * decided in lib/markdown.js.
 *
 * The files belong to whatever project is open, so every step has a limit, and only
 * an ordinary file is opened.
 */

const fs = require('fs');
const path = require('path');
const { readMarkdown } = require('./markdown.js');

const MAX_HOPS = 4;
// Paths looked up for one CLAUDE.md. "@someone" in a sentence is one of them.
const MAX_LOOKUPS = 100;
const OUTSIDE = 'outside the project';
const MISSING = 'not found';
const NO_FILE = 'not a file';
const TOO_DEEP = `more than ${MAX_HOPS} imports deep`;
const TOO_MANY = `more than ${MAX_LOOKUPS} imports`;
// Where a look at a path can reach another computer.
const NETWORK_RE = /^(?:[\\/]{2}|\/net\/|\/Network\/)/;

function isInside(folder, file) {
  const rel = path.relative(folder, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Rules are looked for in text and Markdown only. In another file, such as a package.json,
// a "# never" is a comment of a program. Claude reads that file all the same, so it is
// read here as one block of code.
const isProse = (file) => ['', '.md', '.markdown', '.mdx', '.txt'].includes(path.extname(file).toLowerCase());
const MEDIA_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|tiff?|heic|pdf|docx?|xlsx?|pptx?|zip|gz|tar|mp[34]|mov|wav|woff2?|ttf|otf|exe|dll|so|dylib|wasm)$/i;

/**
 * A CLAUDE.md and what it imports, in the order in which Claude Code loads them.
 *
 *   options.root      imports from outside this folder are not read; null for no limit
 *   options.home      what `~/` stands for
 *   options.maxBytes  for all files together
 *
 * Returns { files, unread }. A file is { lines, imports, under }: the lines and imports
 * as in lib/markdown.js, and the import that brought this file in, or null. `unread` has
 * { target, why, known } for every other import that names a file. `known`: Claude Code
 * loads nothing for it either. Of the others Claude may have read what the caller has
 * not, and an import of one is marked `unknown`.
 */
function loadInstructions(source, { root, home, maxBytes }) {
  const files = [];
  const unread = new Map(); // by the whole path
  const seen = new Set();
  let left = maxBytes;
  let lookups = 0;

  function read(real, under, hops) {
    const text = fs.readFileSync(real, 'utf-8');
    if (under && text.includes('\0')) return 'not text';
    seen.add(real);
    left -= Buffer.byteLength(text);
    const { lines, imports } = readMarkdown(text);
    if (!isProse(real)) for (const line of lines) Object.assign(line, { own: '', fenced: true });
    const file = { lines, imports: [], under };
    files.push(file);
    for (const found of imports) if (follow(found, path.dirname(real), hops + 1)) file.imports.push(found);
    return null;
  }

  // Whether an import is one: a file that has been read, now or before, or the name of
  // a file. Without an ending or a "./" it may be no path at all, but "@someone".
  function follow(found, folder, hops) {
    const { target } = found;
    const file = path.resolve(folder, /^~(?=\/|$)/.test(target) ? path.join(home, target.slice(1)) : target);
    if (MEDIA_RE.test(file)) return false;
    const why = target ? lookAt(file, found, hops) : 'path too long';
    if (!why) return true;
    const known = [MISSING, NO_FILE, TOO_DEEP].includes(why);
    const ending = path.extname(file) !== '';
    const named = /^(?:~|\.{1,2})\//.test(target) || (known ? ending && isProse(file) : why !== OUTSIDE || ending || isFile(target, file));
    if (!named) return false;
    found.unknown = !known;
    const key = why === TOO_MANY ? '' : file;
    if (!unread.has(key) && (!known || unread.size < MAX_LOOKUPS)) unread.set(key, { target: key && target, why, known });
    return true;
  }

  function isFile(target, file) {
    if (NETWORK_RE.test(target)) return true;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }

  // Reads the file of an import. Returns why not, or null.
  function lookAt(file, under, hops) {
    if (seen.has(file)) return null;
    if (hops > MAX_HOPS) return TOO_DEEP;
    if (lookups >= MAX_LOOKUPS) return TOO_MANY;
    lookups += 1;
    // Told by the path alone where possible: a look at it could already reach another computer.
    if (root && !isInside(root, file)) return OUTSIDE;
    try {
      const real = fs.realpathSync.native(file);
      if (seen.has(real)) return null;
      if (root && !isInside(root, real)) return OUTSIDE;
      const st = fs.statSync(real);
      if (!st.isFile()) return NO_FILE;
      if (st.size > left) return 'too large';
      return read(real, under, hops);
    } catch (e) {
      if (!e.code) throw e;
      return ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(e.code) ? MISSING : 'not readable';
    }
  }

  read(fs.realpathSync.native(source), null, 0);
  // Another import may have led to it since.
  return { files, unread: [...unread].filter(([file]) => !seen.has(file)).map(([, skipped]) => skipped) };
}

module.exports = { loadInstructions };
