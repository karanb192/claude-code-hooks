/**
 * The files that a CLAUDE.md brings in with `@path`.
 *
 * A copy of the import reading in plugins/instructions-audit/instructions-audit.js
 * (importsOf() and the add() of startupFiles(), with their limits), because each plugin is
 * installed alone. A test compares the two. Added for a card that people and the model read:
 *
 *   - only files that are really in the project's folder are read, and nothing outside it
 *     is looked at, not even to tell whether it exists;
 *   - files of another checkout inside that folder are not read;
 *   - only Markdown and text files are read, told by the name as it is written and by the
 *     name of the file that a link leads to;
 *   - `check` is called at every step and throws when the time is up.
 */

const fs = require('fs');
const path = require('path');

const MAX_FILES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_READS = 1000;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 5;
const MAX_IMPORTS_PER_FILE = 64;
const MAX_LINKS = 40;
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);
const TEXT_RE = /\.(?:md|markdown|mdc|txt)$/i;
const NOT_TEXT = 'not a Markdown or text file';
const OUTSIDE = 'outside the project';
const OTHER_CHECKOUT = 'belongs to another checkout';
const FROM_OUTSIDE = 'named by a CLAUDE.md outside the project';

// The lines outside code fences. A fence closes only on the same character, at least as
// long, with nothing after it, so a shorter fence inside a longer example stays inside it.
function* proseLines(content, check = () => {}) {
  let fence = null;
  for (const raw of content.split('\n')) {
    check();
    const line = raw.replace(/\r$/, '');
    // Matched in two steps, so that the time is in line with the length of the line.
    let m = /^ {0,3}(`{3,}|~{3,})([^]*)$/.exec(line);
    if (m && /[\r\u2028\u2029]/.test(m[2])) m = null;
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
      continue;
    }
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { fence = m[1]; continue; }
    yield line;
  }
}

// @path imports outside code fences and inline code, the way Claude Code
// expands them: relative to the importing file, or ~/ for the home directory.
function importsOf(content, check) {
  const out = [];
  for (const line of proseLines(content, check)) {
    const text = line.replace(/`[^`]*`/g, ' ');
    for (const i of text.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[^\s`'"()<>[\]]+)/g)) {
      if (out.length >= MAX_IMPORTS_PER_FILE) throw new Error(`more than ${MAX_IMPORTS_PER_FILE} @ imports in one instruction file`);
      out.push(withoutEnd(i[1]));
    }
  }
  return out;
}

// The name without the punctuation behind it.
function withoutEnd(name) {
  let end = name.length;
  while (end && '.,;:!?'.includes(name[end - 1])) end -= 1;
  return name.slice(0, end);
}

function isInside(folder, file) {
  const rel = path.relative(folder, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// The real path of a file in `root`, or null when it leads out of there. fs.realpathSync()
// would follow a link to the end, so links are followed one by one: the folders above
// `root` are known to be real, and nothing else outside it is touched.
function realIn(root, file) {
  const parts = (p) => p.slice(path.parse(p).root.length).split(path.sep === '\\' ? /[\\/]/ : '/').reverse();
  let at = path.parse(root).root;
  if (path.parse(file).root !== at) return null;
  const rest = parts(file);
  let links = 0;
  while (rest.length) {
    const name = rest.pop();
    if (!name || name === '.') continue;
    const next = path.join(at, name);
    if (name === '..' || !isInside(root, next)) {
      if (!isInside(next, root) && !isInside(root, next)) return null;
      at = next;
      continue;
    }
    if (!fs.lstatSync(next).isSymbolicLink()) { at = next; continue; }
    if (++links > MAX_LINKS) throw Object.assign(new Error('too many links'), { code: 'ELOOP' });
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) {
      if (path.parse(target).root !== path.parse(root).root) return null;
      at = path.parse(root).root;
    }
    rest.push(...parts(target));
  }
  return isInside(root, at) ? at : null;
}

// Whether a file in `root` belongs to a checkout further in: a nested repository, a submodule
// or a worktree. Each has a ".git" in its folder, which is a file for the last two.
function isInOtherCheckout(root, real) {
  for (let dir = path.dirname(real); dir !== root && isInside(root, dir); dir = path.dirname(dir)) {
    try {
      fs.lstatSync(path.join(dir, '.git'));
      return true;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return false;
}

// Where a file really is, and why it is left out, if it is.
function placeOf(root, file) {
  const real = realIn(root, file);
  if (real === null) return { real, why: OUTSIDE };
  if (!TEXT_RE.test(real)) return { real, why: NOT_TEXT };
  return { real, why: isInOtherCheckout(root, real) ? OTHER_CHECKOUT : null };
}

// The project's folder is not the one any more that the card is about.
class RootChanged extends Error {}

const isSame = (a, b) => a.ino === b.ino && a.dev === b.dev;

// Calls `use` with the descriptor of the file that was found at `real`. Something else can
// be put in its place, or in that of a folder above it, at any time. So all that was looked
// at before is looked at again, between two proofs that the open file is the one there.
function withFile(file, real, found, look, use) {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fs.constants;
  const fd = fs.openSync(real, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    const isThere = () => isSame(st, fs.lstatSync(real));
    const wasThere = st.isFile() && isThere();
    const now = look(file);
    if (now.why) throw Object.assign(new Error(now.why), { leftOut: true });
    if (!wasThere || !isSame(st, found) || now.real !== real || !isThere()) throw new Error('it was replaced');
    return use(fd, st);
  } finally {
    fs.closeSync(fd);
  }
}

// No more than the size that was charged for, also when the file has grown.
function readText(fd, size) {
  const buffer = Buffer.alloc(size);
  let length = 0;
  for (let n = -1; n !== 0 && length < size; length += n) n = fs.readSync(fd, buffer, length, size - length, length);
  return buffer.toString('utf8', 0, length);
}

/**
 * What a CLAUDE.md imports.
 *
 *   source         where the CLAUDE.md is, `text` what is in it
 *   options.root   the project's own folder, as a real path, or null when there is none
 *   options.isSameRoot  whether that folder is still the one, and the checkout, that it was
 *                  when the project was found. If not, nothing is used.
 *   options.home   what `~/` stands for
 *   options.check  called at every step, throws when the time is up
 *
 * Returns { files, unread }: the text of each file, in the order in which they are reached,
 * and { target, why } for each import that is left out, as it is written.
 * Every limit, and every error on a file that exists, throws.
 */
function readImports(source, text, { root, isSameRoot, home, check = () => {} }) {
  const entries = new Map();
  const expanded = new Map();
  const files = [];
  const unread = new Map();
  let reads = 1;
  let readBytes = Buffer.byteLength(text);
  let total = readBytes;
  const reject = (target, why) => unread.set(target, { target, why });

  const rejectAll = (why) => {
    for (const imp of importsOf(text, check)) reject(imp, TEXT_RE.test(imp) ? why : NOT_TEXT);
  };
  const look = (file) => {
    if (!isSameRoot()) throw new RootChanged();
    return placeOf(root, file);
  };

  // Returns why the file is left out, or null when it is not there, or '' when it was used.
  const add = (file, depth = 0) => {
    check();
    let real;
    let st;
    try {
      const place = look(file);
      real = place.real;
      if (place.why && !entries.has(real)) return place.why;
      st = fs.lstatSync(real);
    } catch (e) {
      if (e instanceof RootChanged) throw e;
      if (ABSENT.has(e.code)) return null;
      throw new Error(`cannot read ${file} (${e.code || e.message})`);
    }
    if (st.isDirectory()) return '';
    // A FIFO or device would hang the hook; Claude Code cannot load one as text either.
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    let entry = entries.get(real);
    if (!entry) {
      if (files.length + 1 >= MAX_FILES) throw new Error(`more than ${MAX_FILES} imported files`);
      if (++reads > MAX_READS) throw new Error(`more than ${MAX_READS} instruction files to classify`);
      const charge = (fd, { size }) => {
        if (size > MAX_FILE_BYTES) throw new Error(`larger than ${MAX_FILE_BYTES} bytes`);
        readBytes += size;
        if (readBytes > MAX_READ_BYTES) throw new Error(`instruction files to classify exceed ${MAX_READ_BYTES} bytes`);
        return readText(fd, size);
      };
      let content;
      try { content = withFile(file, real, st, look, charge); } catch (e) {
        if (e instanceof RootChanged) throw e;
        if (e.leftOut) return e.message;
        throw new Error(`cannot read ${file} (${e.code || e.message})`);
      }
      total += Buffer.byteLength(content);
      if (total > MAX_TOTAL_BYTES) throw new Error(`imported files exceed ${MAX_TOTAL_BYTES} bytes`);
      entry = { content };
      entries.set(real, entry);
      files.push(content);
    }
    const key = `${path.dirname(file)}\0${real}`;
    if (expanded.has(key) && expanded.get(key) <= depth) return '';
    expanded.set(key, depth);
    if (depth >= MAX_IMPORT_DEPTH) return '';
    for (const imp of importsOf(entry.content, check)) {
      if (!TEXT_RE.test(imp)) { reject(imp, NOT_TEXT); continue; }
      const target = imp.startsWith('~/') ? path.join(home, imp.slice(2)) : imp;
      const found = [];
      for (const dir of new Set([path.dirname(file), path.dirname(real)])) found.push(add(path.resolve(dir, target), depth + 1));
      if (!found.includes('') && found.some(Boolean)) reject(imp, found.find(Boolean));
    }
    return '';
  };

  const real = fs.realpathSync.native(source);
  if (root === null || !isInside(root, real) || isInOtherCheckout(root, real)) {
    rejectAll(FROM_OUTSIDE);
    return { files, unread: [...unread.values()] };
  }
  entries.set(real, { content: text });
  const linked = path.join(fs.realpathSync.native(path.dirname(source)), path.basename(source));
  try {
    add(isInside(root, linked) ? linked : real);
    if (!isSameRoot()) throw new RootChanged();
  } catch (e) {
    if (!(e instanceof RootChanged)) throw e;
    files.length = 0;
    unread.clear();
    rejectAll(OTHER_CHECKOUT);
  }
  return { files, unread: [...unread.values()] };
}

module.exports = { readImports, importsOf, proseLines };
