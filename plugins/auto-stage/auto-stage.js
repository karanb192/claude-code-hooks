#!/usr/bin/env node
/**
 * Auto Stage - PostToolUse Hook for Edit|Write
 * Runs `git add` on each file after Claude Code modifies it, when the file had
 * no unstaged changes before.
 * Logs to: ~/.claude/hooks-logs/
 *
 * Benefit: review starts from the index, where the files Claude modified
 * normally already are.
 *
 * `git add` stages the whole file. So it runs only when the file, as it was just
 * before the edit, was the version in the index. In every other case, and
 * whenever the hook cannot tell, the index stays as it is and the log says why.
 *
 * Note: Relies on .gitignore to exclude sensitive files (.env, keys, etc.)
 *
 * Install as a plugin: /plugin install auto-stage@claude-code-hooks
 *
 * Or wire it up the classic way (copy the script somewhere, then in
 * .claude/settings.json):
 * {
 *   "hooks": {
 *     "PostToolUse": [{
 *       "matcher": "Edit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/auto-stage.js" }]
 *     }]
 *   }
 * }
 *
 * Keep the hook synchronous (no "async": true): staging must complete before
 * any later `git commit` in the same turn sees the index.
 *
 * Git lets one process write the index at a time. While another one holds
 * index.lock, staging is retried for up to 2 seconds. The lock is never removed.
 */

const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'auto-stage', ...data }) + '\n');
  } catch {}
}

function isInGitRepo(filePath) {
  try {
    const dir = path.dirname(filePath);
    execSync('git rev-parse --git-dir', { cwd: dir, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const LOCK_WAIT_MS = 2000;

// The same locale with git's messages in English, so that isLockHeld can read
// them. LC_ALL would override LC_MESSAGES, so its value moves to LANG. A clean
// filter that git starts keeps its character encoding.
function gitEnv(env = process.env) {
  const out = { ...env };
  if (out.LC_ALL) {
    for (const key of Object.keys(out)) if (key.startsWith('LC_')) delete out[key];
    out.LANG = env.LC_ALL;
  }
  delete out.LC_ALL;
  out.LC_MESSAGES = 'C';
  return out;
}

// True when the last thing git said is that its index lock exists. A missing
// folder or a denied permission names the lock too, and waiting cannot help.
// After a clean filter's own output, git ends with another fatal line.
// Plain searches: the text can be long, and the path can hold line breaks.
function isLockHeld(error) {
  const text = '\n' + String(error.stderr || '');
  const last = text.lastIndexOf('fatal: ');
  return error.status === 128
    && text.startsWith("\nfatal: Unable to create '", last - 1)
    && text.includes(".lock': File exists.\n", last);
}

const CLOCK = {
  now: () => performance.now(),
  // Synchronous, because the hook must not end before the file is staged.
  pause: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
};

// What the log says about an error. Never its message: that has what Git, or a
// filter that Git started, wrote to stderr, and a filter can print the file.
function describeFailure(error) {
  if (isLockHeld(error)) return 'another Git process kept the index locked';
  if (typeof error.status === 'number') return `a Git command failed with exit code ${error.status}`;
  return `the hook could not finish${/^[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : ''}`;
}

// Runs tryOnce until it returns, fails for another reason than the index lock,
// or waitMs is used up. tryOnce is everything the hook does for one file, from
// its first look at the repository to `git add`, and must keep nothing from an
// earlier try: the repository can change during the wait. It calls beforeAdd()
// right before `git add`.
// codex.js uses it too. It lives here so that this file still works when copied alone.
function retryWhileLocked(tryOnce, { waitMs = LOCK_WAIT_MS, clock = CLOCK } = {}) {
  let attempts = 0, firstFailure, lockError;
  const waitedMs = () => (firstFailure === undefined ? 0 : clock.now() - firstFailure);
  const beforeAdd = () => {
    if (attempts && waitedMs() >= waitMs) throw lockError;
    attempts++;
  };
  for (;;) {
    try {
      return { success: true, ...tryOnce(beforeAdd), attempts, waitedMs: waitedMs() };
    } catch (error) {
      firstFailure ??= clock.now();
      const left = waitMs - waitedMs();
      if (left <= 0 || !isLockHeld(error)) {
        return { success: false, error: describeFailure(error), attempts, waitedMs: waitedMs() };
      }
      lockError = error;
      // Random, so that hooks which met the lock together do not meet it again.
      clock.pause(Math.min(left, 10 + Math.random() * Math.min(150, 20 * 2 ** attempts)));
    }
  }
}

// The only answer of a check that leads to `git add`. Any other is a reason not to.
const STAGE = 'stage';

// Why a file is left alone, as the log gives it.
const SKIPPED = {
  dirty: 'the file had unstaged changes before this edit',
  untracked: 'the file was there before this edit and Git does not track it',
  unknown: 'the hook event does not say what the file held before this edit',
  taken: 'the index already had a file at this path, which was not on disk before this edit',
  conflict: 'the file has a merge conflict',
  folder: 'the index has a folder at this path',
  parent: 'the index has a file where this file has a folder',
  notFile: 'not a regular file',
  endings: 'the file mixes line endings, or is not UTF-8 text',
  large: 'the patch is too large to undo exactly',
  filter: 'the file has a Git filter, so the hook cannot compare it',
  driver: 'the repository has a Git filter whose name this hook cannot switch off',
  ignored: 'Git ignores the file, or reaches it only through a link',
  repository: 'the file is not in the repository of the session',
  twice: 'the patch names this file more than once',
  moved: 'the file has changed its kind since it was checked',
};

// The closest folder of the file that exists. Deleting a file can remove its folder too.
function folderOf(file) {
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

// The one index entry of exactly this path, null when there is nothing, or
// { skipped }. A path that was a folder also finds the files in it.
// `git(file, args, input)` runs in folderOf(file).
function indexEntry(git, file) {
  const entries = git(file, ['ls-files', '--stage', '-z', '--', file]).split('\0').filter(Boolean)
    .map((entry) => /^(\d+) (\S+) (\d)\t([\s\S]*)$/.exec(entry));
  if (!entries.length) return null;
  const own = path.relative(folderOf(file), file).split(path.sep).join('/').normalize();
  if (entries.some(([, , , , name]) => name.normalize() !== own)) return { skipped: SKIPPED.folder };
  if (entries.length > 1 || entries[0][3] !== '0') return { skipped: SKIPPED.conflict };
  const [, mode, blob, , name] = entries[0];
  return { mode, blob, name };
}

// Whether a folder of the file is itself an entry in the index: a tracked file
// that became a folder. `git add` of a file in it would drop that entry.
function hasParentEntry(git, file) {
  const folders = git(file, ['rev-parse', '--show-prefix']).replace(/\n$/, '').split('/').slice(0, -1);
  if (!folders.length) return false;
  const names = folders.map((_, i) => folders.slice(0, i + 1).join('/').normalize());
  const paths = folders.map((_, i) => path.resolve(folderOf(file), '../'.repeat(i)));
  return git(file, ['ls-files', '--stage', '-z', '--full-name', '--', ...paths]).split('\0')
    .some((entry) => names.includes(entry.slice(entry.indexOf('\t') + 1).normalize()));
}

// Whether Git runs a program on the content of this file. Such a program can turn
// different texts into one, so the index does not show what the file held.
//
// `check-attr filter` prints the same word for no filter and for a filter that
// is called `unspecified` or `unset`. With `-a` a file without a value is not
// listed at all, so only `unset` stays open: `-filter`, or a filter of that name.
function hasFilter(git, file) {
  const fields = git(file, ['check-attr', '-a', '-z', '--', file]).split('\0');
  const at = fields.findIndex((field, i) => i % 3 === 1 && field === 'filter');
  if (at < 0) return false;
  if (fields[at + 1] !== 'unset') return true;
  try {
    git(file, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.unset\\.']);
    return true;
  } catch (error) {
    if (error.status !== 1) throw error;
    return false; // Git found no such filter
  }
}

const isRegularFile = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;

// STAGE when the version in the index is the file as it was before the edit, so
// that `git add` stages the edit and nothing else. Otherwise the reason not to.
// Every check has to pass before the one line that says STAGE; a check that
// throws reaches the caller, which then does not stage either.
//
// `before` is the text the file held: null when the edit created the file,
// undefined when that is not known. Its line endings do not count, because the
// hosts report text with LF; the file on disk has kept them. A moved file is
// compared with the entry of its old path.
function decide(git, file, before, entryPath = file) {
  if (!isRegularFile(file)) return SKIPPED.notFile;
  if (before === undefined) return SKIPPED.unknown;
  if (hasParentEntry(git, file)) return SKIPPED.parent;
  const entry = indexEntry(git, entryPath);
  if (before === null) {
    if (entry) return SKIPPED.taken;
  } else if (!entry) {
    // An empty file looks the same in the event as no file, and holds no work.
    if (before !== '') return SKIPPED.untracked;
  }
  if (!entry) {
    if (!git(file, ['ls-files', '--others', '--exclude-standard', '-z', '--', file])) return SKIPPED.ignored;
  } else {
    if (entry.skipped) return entry.skipped;
    const { mode, blob, name } = entry;
    if (!mode.startsWith('100')) return SKIPPED.notFile;
    if (hasFilter(git, file) || (entryPath !== file && hasFilter(git, entryPath))) return SKIPPED.filter;
    const bytes = fs.readFileSync(file);
    const text = bytes.toString('utf8');
    const crlf = text.includes('\r\n');
    if (!Buffer.from(text).equals(bytes) || (crlf && /(^|[^\r])\n/.test(text))) return SKIPPED.endings;
    const content = crlf ? before.replace(/\r?\n/g, '\r\n') : before;
    // Git's own conversion, so that attributes and line endings are its business.
    if (git(entryPath, ['hash-object', `--path=${name}`, '--stdin'], content).trim() !== blob) return SKIPPED.dirty;
    const executable = (fs.lstatSync(file).mode & 0o100) !== 0;
    if (executable !== (mode === '100755') && git(entryPath, ['config', '--type=bool', '--default', 'true', 'core.fileMode']).trim() !== 'false') return SKIPPED.dirty;
  }
  return STAGE;
}

// The text a file held before an edit, as Claude Code reports it.
function textBefore({ tool_response }) {
  if (tool_response?.type === 'create') return null;
  return typeof tool_response?.originalFile === 'string' ? tool_response.originalFile : undefined;
}

function runGit(cwd, args, input) {
  return execFileSync('git', ['--literal-pathspecs', ...args], { cwd, input, encoding: 'utf8', stdio: 'pipe', env: gitEnv(), maxBuffer: Infinity });
}

// `check` says STAGE, or why not. Without one nothing is staged.
function stageFile(filePath, { check = () => SKIPPED.unknown, ...options } = {}) {
  return retryWhileLocked((beforeAdd) => {
    if (!isInGitRepo(filePath)) return { success: false, skipped: 'not in git repo' };
    const decision = check((file, args, input) => runGit(folderOf(file), args, input));
    if (decision !== STAGE) return { success: false, skipped: decision || SKIPPED.unknown };
    // Again, because the checks take time and `git add` walks into a folder.
    if (!isRegularFile(filePath)) return { success: false, skipped: SKIPPED.notFile };
    beforeAdd();
    // No shell: the path is passed as an argv element, so quotes, $(), and
    // backticks in a filename cannot break out. `--` stops a leading dash
    // from being read as a git option.
    execFileSync('git', ['--literal-pathspecs', 'add', '--', filePath], { cwd: path.dirname(filePath), stdio: 'pipe', env: gitEnv() });
  }, options);
}

async function main(clock) {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  try {
    const data = JSON.parse(input);
    const { tool_name, tool_input, session_id, cwd } = data;

    if (!['Edit', 'Write'].includes(tool_name)) {
      return console.log('{}');
    }

    const filePath = tool_input?.file_path;
    if (!filePath) {
      log({ level: 'SKIP', reason: 'no file_path', tool: tool_name, session_id });
      return console.log('{}');
    }

    // Resolve to absolute path if relative
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(cwd || process.cwd(), filePath);

    const { success, skipped, error, attempts } = stageFile(absPath, {
      clock, check: (git) => decide(git, absPath, textBefore(data)),
    });
    if (skipped) {
      log({ level: 'SKIP', reason: skipped, file: absPath, session_id });
    } else if (success) {
      log({ level: 'STAGED', file: absPath, tool: tool_name, attempts, session_id });
    } else {
      log({ level: 'ERROR', file: absPath, error, attempts, session_id });
    }

    console.log('{}');
  } catch (e) {
    // Not its message, which quotes the event.
    log({ level: 'ERROR', error: e instanceof SyntaxError ? 'the hook event is not valid JSON' : describeFailure(e) });
    console.log('{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    LOCK_WAIT_MS, SKIPPED, STAGE, decide, describeFailure, folderOf, gitEnv, hasFilter, indexEntry, isInGitRepo, isLockHeld, isRegularFile, log,
    main, retryWhileLocked, stageFile,
  };
}
