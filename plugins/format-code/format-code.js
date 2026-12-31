#!/usr/bin/env node
/**
 * Format Code - PostToolUse Hook for Write|Edit
 * Auto-formats files after Claude Code modifies them.
 * Supports Python (ruff) and Markdown/YAML/JSON (prettier).
 * Logs to: ~/.claude/hooks-logs/
 *
 * Install as a plugin (recommended): /plugin install format-code@claude-code-hooks
 * The plugin registers the PostToolUse hook automatically; updates arrive via
 * the marketplace instead of hand-edited copies.
 *
 * Classic setup in .claude/settings.json still works (copy this file anywhere):
 * {
 *   "hooks": {
 *     "PostToolUse": [{
 *       "matcher": "Write|Edit",
 *       "hooks": [{ "type": "command", "command": "node /path/to/format-code.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

const PRETTIER_EXTS = new Set(['.js', '.ts', '.json', '.md', '.yaml', '.yml', '.html']);

const FORMATTERS = {
  // Format only: lint fixes delete code, such as an import whose first use comes
  // in the next edit.
  '.py': (fp) => [['ruff', 'format', '--no-cache', fp]],
};

function prettierIgnoreArgs(file) {
  // Keep npx in the file's directory so it still selects the local Prettier.
  const start = path.dirname(file);
  for (let dir = start; ; dir = path.dirname(dir)) {
    const ignore = path.join(dir, '.prettierignore');
    if (fs.existsSync(ignore)) {
      // Explicit paths replace Prettier 3's defaults, including .gitignore.
      return dir === start ? [] : ['--ignore-path', '.gitignore', '--ignore-path', ignore];
    }
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return [];
  }
}

for (const ext of PRETTIER_EXTS) {
  FORMATTERS[ext] = (fp) => [['npx', '--yes', 'prettier', ...prettierIgnoreArgs(fp), '--write', fp]];
}

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'format-code', ...data }) + '\n');
  } catch {}
}

function getFormatter(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return FORMATTERS[ext] || null;
}

// Where the file system says a path leads. `path.join`, `path.resolve` and plain
// `fs.realpathSync` drop `link/..` as text, which can name a different file.
const realPath = fs.realpathSync.native;

function isProgram(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// PATH is the user's own choice, so it is the only place to look: a program must not
// run because the repository contains it. A relative entry would be looked up in the
// edited file's folder.
function findRuff() {
  const name = process.platform === 'win32' ? 'ruff.exe' : 'ruff';
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)) {
    try {
      const program = path.join(realPath(dir), name);
      if (isProgram(program)) return program;
    } catch {}
  }
  return null;
}

function failure(command, result) {
  if (result.error) {
    const missing = result.error.code === 'ENOENT' && !path.isAbsolute(command);
    return `Could not start ${command}: ${missing ? 'not found on PATH' : result.error.message}`;
  }
  if (result.status === 0) return null;
  return result.stderr.toString().trim()
    || (result.signal ? `${command} was stopped by ${result.signal}` : `${command} exited with code ${result.status}`);
}

// The one file to format, at its real path. Formatters walk into a folder named like
// a file, write through a link, and change every name of a file that has several.
function locate(given) {
  try {
    const stat = fs.lstatSync(given);
    if (!stat.isFile()) return { reason: 'not a regular file' };
    if (stat.nlink > 1) return { reason: 'the file has more than one name (hard links)' };
    return { file: realPath(given) };
  } catch {
    return { reason: 'file not found' };
  }
}

const LOCK_WAIT_MS = 2000;

// Whether a folder of the file is itself an entry in the index: a tracked file
// that became a folder. `git add` leaves such an entry alone only while it is in
// a merge conflict, and that is not for a formatter to stage around.
function hasParentEntry(runGit, file) {
  const folders = runGit(['rev-parse', '--show-prefix']).replace(/\r?\n$/, '').split('/').slice(0, -1);
  if (!folders.length) return false;
  const names = folders.map((_, i) => folders.slice(0, i + 1).join('/').normalize());
  const paths = folders.map((_, i) => path.resolve(path.dirname(file), '../'.repeat(i)));
  return runGit(['ls-files', '--stage', '-z', '--full-name', '--', ...paths]).split('\0')
    .some((entry) => names.includes(entry.slice(entry.indexOf('\t') + 1).normalize()));
}

// The only answer that leads to `git add`. Any other is a reason not to, or null
// when there is nothing to say: no repository, or another version in the index.
const STAGE = 'stage';

// auto-stage reacts to the same edit. When it ran first, the index holds exactly
// what was on disk before formatting, and the formatted file takes its place.
// Any other version in the index is somebody's work and stays. Every check has to
// pass before the one line that says STAGE. `git` runs in the file's folder.
//
// The index is read only when no git command is writing it. `git add` takes
// index.lock before it reads the file, so one that read the unformatted file
// still has the lock or has written the index, and one that starts later reads
// the formatted file. The lock is never taken or removed here.
function decideRestage(git, file, before, after) {
  let index;
  try {
    index = path.resolve(path.dirname(file), git(['rev-parse', '--git-path', 'index']).replace(/\r?\n$/, ''));
  } catch {
    return null;
  }
  const id = git(['hash-object', `--path=${path.basename(file)}`, '--stdin'], before).trim();
  for (const end = Date.now() + LOCK_WAIT_MS; fs.existsSync(`${index}.lock`);) {
    if (Date.now() >= end) return 'the index stayed locked';
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  // Exactly one entry, of exactly this file: a path that was a folder finds the files in it.
  const entry = /^(100\d+) (\S+) 0\t([^\0]*)\0$/.exec(git(['ls-files', '--stage', '-z', '--', file]));
  if (!entry || entry[2] !== id || entry[3].normalize() !== path.basename(file).normalize()) return null;
  if (hasParentEntry(git, file)) return 'the index has a file where this file has a folder';
  const fileMode = git(['config', '--type=bool', '--default', 'true', 'core.fileMode']).trim();
  // Last, right before `git add`, which walks into a folder: still the file that was formatted.
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !fs.readFileSync(file).equals(after)) return 'the file has changed since it was formatted';
  if (((stat.mode & 0o100) !== 0) !== (entry[1] === '100755') && fileMode !== 'false') return 'the executable bit is not the one in the index';
  return STAGE;
}

// Returns what to log, or undefined. `git` is for the Codex adapter.
function restage(file, before, after, git = (args, input) => execFileSync('git', ['--literal-pathspecs', ...args], {
  cwd: path.dirname(file), input, encoding: 'utf8', stdio: 'pipe', maxBuffer: Infinity,
})) {
  let decision;
  try {
    decision = decideRestage(git, file, before, after);
  } catch (e) {
    decision = `a check failed: ${e.message}`;
  }
  if (decision !== STAGE) return decision ? { level: 'SKIP', reason: `the formatted version is not staged: ${decision}` } : undefined;
  try {
    git(['add', '--', file]);
    return { level: 'STAGED', reason: 'the index held the version from before formatting' };
  } catch (e) {
    return { level: 'ERROR', error: `the formatted version is not staged: ${e.message}` };
  }
}

function formatFile(filePath, cwd, sessionId) {
  const given = path.isAbsolute(filePath) ? filePath : `${cwd}${path.sep}${filePath}`;
  const { file: absPath, reason } = locate(given);
  if (reason) {
    log({ level: 'SKIP', reason, file: given, session_id: sessionId });
    return { success: false, error: reason };
  }

  const ext = path.extname(absPath).toLowerCase();
  const getCommands = FORMATTERS[ext];
  if (!getCommands) {
    log({ level: 'SKIP', reason: 'unsupported file type', file: absPath, session_id: sessionId });
    return { success: false, error: 'unsupported file type' };
  }

  const formatterName = PRETTIER_EXTS.has(ext) ? 'prettier' : 'ruff';
  const dir = path.dirname(absPath);
  let changed, staging;

  for (const [command, ...args] of getCommands(absPath)) {
    try {
      const before = fs.readFileSync(absPath);
      const program = command === 'ruff' ? findRuff() : command;
      const msg = program
        ? failure(program, spawnSync(program, args, { cwd: dir, stdio: 'pipe' }))
        : 'Could not start ruff: not found on PATH';
      if (msg) {
        log({ level: 'ERROR', formatter: formatterName, file: absPath, error: msg, session_id: sessionId });
        return { success: false, error: msg, formatter: formatterName };
      }
      const after = fs.readFileSync(absPath);
      changed = !before.equals(after);
      if (changed) staging = restage(absPath, before, after);
    } catch (e) {
      log({ level: 'ERROR', formatter: formatterName, file: absPath, error: e.message, session_id: sessionId });
      return { success: false, error: e.message, formatter: formatterName };
    }
  }

  log({ level: changed ? 'FORMATTED' : 'UNCHANGED', formatter: formatterName, file: absPath, session_id: sessionId });
  if (staging) log({ ...staging, file: absPath, session_id: sessionId });
  return { success: true, formatter: formatterName };
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    return console.log('{}');
  }
  if (data === null || typeof data !== 'object') data = {};

  const { tool_name, tool_input, session_id, cwd } = data;

  if (!['Write', 'Edit'].includes(tool_name) || !tool_input?.file_path) {
    return console.log('{}');
  }

  formatFile(tool_input.file_path, cwd || process.cwd(), session_id);
  console.log('{}');
}

if (require.main === module) {
  main();
} else {
  module.exports = { getFormatter, formatFile, log, restage, FORMATTERS };
}
