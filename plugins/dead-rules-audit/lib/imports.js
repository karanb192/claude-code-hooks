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
const { readMarkdown, MAX_LINE } = require('./markdown.js');

const MAX_HOPS = 4;
// Paths looked up for one CLAUDE.md. "@someone" in a sentence is one of them.
const MAX_LOOKUPS = 100;
const OUTSIDE = 'outside the project';
const FROM_OUTSIDE = 'named by a CLAUDE.md outside the project';
const CUT = `what follows the first ${MAX_LINE} characters of a line`;
const TOO_MANY = `more than ${MAX_LOOKUPS} imports`;
// Where a look at a path can reach another computer.
const NETWORK_RE = /^(?:[\\/]{2}|\/net\/|\/Network\/)/;

function isInside(folder, file) {
  const rel = path.relative(folder, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Rules are looked for in text and Markdown only. Claude Code also loads other files,
// such as a package.json, but a "# never" there is a comment of a program.
const isProse = (file) => ['', '.md', '.markdown', '.mdx', '.txt'].includes(path.extname(file).toLowerCase());

/**
 * What a CLAUDE.md imports, in the order in which Claude Code loads it.
 *
 *   text              the CLAUDE.md, which was read from `source`
 *   options.root      the project's own folder, as a real path. Only what is really in it is
 *                     read, whatever file names it, and nothing for a CLAUDE.md that is not
 *                     in it. null when there is no project.
 *   options.home      what `~/` stands for
 *   options.maxBytes  for the CLAUDE.md and all imports together
 *   options.check     called before every step, throws when the time is up
 *
 * Returns { files, unread }: the lines of each file as in lib/markdown.js, and
 * { target, why } for every other import that names a text file.
 */
function readImports(source, text, { root, home, maxBytes, check = () => {} }) {
  const files = [];
  const unread = new Map(); // by the whole path
  const real = fs.realpathSync.native(source);
  const inProject = root !== null && isInside(root, real);
  const seen = new Set([real]);
  let left = maxBytes - Buffer.byteLength(text);
  let lookups = 0;

  function follow(imports, folder, hops) {
    for (const target of imports) {
      check();
      const file = path.resolve(folder, /^~(?=\/|$)/.test(target) ? path.join(home, target.slice(1)) : target);
      if (!isProse(file)) continue;
      const why = !inProject ? FROM_OUTSIDE : target ? read(file, hops) : 'path too long';
      if (!why || !namesFile(target, file, why)) continue;
      const key = why === TOO_MANY ? '' : file;
      if (!unread.has(key) && unread.size < MAX_LOOKUPS) unread.set(key, { target: key && target, why });
    }
  }

  // Without an ending or a "./" it may be no path at all, but "@someone" or "@/components".
  function namesFile(target, file, why) {
    if (!target || path.extname(file) !== '' || /^(?:~|\.{1,2})\//.test(target)) return true;
    if (['too large', 'not readable', 'not text'].includes(why)) return true;
    if (!path.isAbsolute(target) || why !== OUTSIDE) return false;
    try { return NETWORK_RE.test(target) || fs.statSync(file).isFile(); } catch { return false; }
  }

  // Reads one file and what it imports. Returns why not, or null.
  function read(file, hops) {
    if (seen.has(file)) return null;
    if (hops > MAX_HOPS) return `more than ${MAX_HOPS} imports deep`;
    if (lookups >= MAX_LOOKUPS) return TOO_MANY;
    lookups += 1;
    // Told by the path alone where possible: a look at it could already reach another computer.
    if (!isInside(root, file)) return OUTSIDE;
    let found;
    let content;
    try {
      found = fs.realpathSync.native(file);
      if (seen.has(found)) return null;
      if (!isInside(root, found)) return OUTSIDE;
      const st = fs.statSync(found);
      if (!st.isFile()) return 'not a file';
      if (st.size > left) return 'too large';
      content = fs.readFileSync(found, 'utf-8');
    } catch (e) {
      return ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(e.code) ? 'not found' : 'not readable';
    }
    if (content.includes('\0')) return 'not text';
    seen.add(found);
    left -= Buffer.byteLength(content);
    const { lines, imports } = parse(content);
    files.push(lines);
    follow(imports, path.dirname(found), hops + 1);
    return null;
  }

  function parse(content) {
    const parsed = readMarkdown(content, check);
    if (parsed.cut) unread.set(CUT, { target: '', why: CUT });
    return parsed;
  }

  check();
  follow(parse(text).imports, path.dirname(real), 1);
  // Another import may have led to it since.
  return { files, unread: [...unread].filter(([file]) => !seen.has(file)).map(([, skipped]) => skipped) };
}

module.exports = { readImports };
