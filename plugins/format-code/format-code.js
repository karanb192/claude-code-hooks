#!/usr/bin/env node
/**
 * Format Code - PostToolUse Hook for Write|Edit
 * Auto-formats files after Claude Code modifies them.
 * Supports Python (ruff) and Markdown/YAML/JSON (prettier).
 * With auto-stage installed too, the formatted version is what ends up staged.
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

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const CLAUDE_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude');
const LOG_DIR = path.join(CLAUDE_DIR, 'hooks-logs');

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

// ─── Together with auto-stage ────────────────────────────────────────────────
// auto-stage reacts to the same tool call, in no fixed order, and stages the
// edit. Its header says how the two find each other: each writes down what it
// did, then reads what the other wrote. When auto-stage was first, the staged
// version is replaced here. Nothing else in the index is touched, and without
// auto-stage none of this runs.

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_WAIT_MS = 2000;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeState(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(`${file}.${process.pid}`, file);
}

// auto-stage sets the time of its folder on every run.
function inUse(dir) {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs < WEEK_MS;
  } catch {
    return false;
  }
}

// Whether the new version changes lines that you had staged yourself, as
// auto-stage noted them. An empty range is a place between two lines.
function changesStagedLines(git, { theirs, lines }, blob) {
  if (!theirs) return false;
  const diff = git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--inter-hunk-context=0', theirs, blob]);
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)];
  if (!lines || (!hunks.length && theirs !== blob)) return true;
  return hunks.some(([, start, count = '1']) => {
    const from = Number(start) - (count === '0' ? 0 : 1), to = from + Number(count);
    return lines.some(([a, b]) => (from === to && a === b ? from === a : from === to ? a < from && from < b : a === b ? from < a && a < to : Math.max(from, a) < Math.min(to, b)));
  });
}

// Puts the formatted version in place of the one auto-stage staged, when the
// index still has that one. Returns its object id when it did.
function restage(record, after, gitArgs) {
  const git = (args, { input, env = process.env } = {}) => execFileSync('git', [...gitArgs, '--literal-pathspecs', ...args], {
    cwd: record.root, input, env, stdio: 'pipe', maxBuffer: Infinity,
  }).toString();
  // The same conversion auto-stage found for this file: none, CRLF to LF, or Git's filters.
  const content = record.convert === 'eol' ? Buffer.from(after.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : after;
  const blob = git(['hash-object', '-w', '--stdin', record.convert === 'filters' ? `--path=${record.name}` : '--no-filters'], { input: content }).trim();
  if (changesStagedLines(git, record, blob)) throw new Error('the formatter changed lines you had staged yourself');
  for (const start = Date.now(); ;) {
    if (!git(['ls-files', '--stage', '-z', '--', record.name]).startsWith(`${record.mode} ${record.blob} 0\t`)) return false;
    try {
      git(['update-index', '--cacheinfo', `${record.mode},${blob},${record.name}`], { env: { ...process.env, LC_ALL: 'C' } });
      break;
    } catch (e) {
      if (!String(e.stderr).includes("index.lock': File exists") || Date.now() - start > LOCK_WAIT_MS) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 80);
    }
  }
  // Could start a filter of the repository, which Codex hooks must not.
  if (!gitArgs.length) try { git(['add', '--refresh', '--', record.name]); } catch {}
  return blob;
}

// The same formatter with the same options, from stdin to stdout.
function fromStdin(program, args, file, options) {
  const rest = args.filter((arg) => arg !== '--write' && arg !== file);
  const result = spawnSync(program, [...rest, ...(args.includes('--write') ? ['--stdin-filepath', file] : ['--stdin-filename', file, '-'])], { stdio: 'pipe', maxBuffer: Infinity, ...options });
  if (result.error || result.status !== 0) throw new Error(`the formatter failed on its input: ${result.error?.message || String(result.stderr).trim()}`);
  return result.stdout;
}

// Returns a function to call with the file's content after formatting. It
// returns what to log, or nothing. `rerun(before)` formats that content without
// touching the file: only a result that comes from the edit alone is staged,
// so not one that also has something you saved while the formatter was running.
function withAutoStage({ dir, data, file, before, rerun, gitArgs = [] }) {
  const id = data?.session_id && data.tool_use_id ? `${data.session_id} ${data.tool_use_id}` : null;
  const name = `${sha256(file)}.json`;
  const note = { id, from: sha256(before) };
  const tell = (value) => { try { writeState(path.join(dir, 'formatted', name), value); } catch {} };
  if (id && inUse(dir)) tell(note);
  return (after) => {
    if (!id || before.equals(after) || !inUse(dir)) return undefined;
    try {
      if (!after.equals(rerun(before))) return { level: 'SKIP', reason: 'the formatted version is not staged: the file is not what the formatter makes of the edit' };
      tell({ ...note, to: sha256(after) });
      const record = readState(path.join(dir, name));
      if (record.id !== id || record.from !== note.from) return undefined;
      const blob = restage(record, after, gitArgs);
      if (!blob) return undefined;
      writeState(path.join(dir, name), { ...record, blob });
      return { level: 'STAGED', reason: 'auto-stage had staged the version from before formatting' };
    } catch (e) {
      return { level: 'SKIP', reason: `the formatted version is not staged: ${e.message}` };
    }
  };
}

function formatFile(filePath, cwd, sessionId, data) {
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
      const finish = withAutoStage({
        dir: path.join(CLAUDE_DIR, 'auto-stage'), data, file: absPath, before,
        rerun: (input) => fromStdin(program, args, absPath, { cwd: dir, input }),
      });
      const msg = program
        ? failure(program, spawnSync(program, args, { cwd: dir, stdio: 'pipe' }))
        : 'Could not start ruff: not found on PATH';
      if (msg) {
        log({ level: 'ERROR', formatter: formatterName, file: absPath, error: msg, session_id: sessionId });
        return { success: false, error: msg, formatter: formatterName };
      }
      const after = fs.readFileSync(absPath);
      changed = !before.equals(after);
      staging = finish(after);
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

  formatFile(tool_input.file_path, cwd || process.cwd(), session_id, data);
  console.log('{}');
}

if (require.main === module) {
  main();
} else {
  module.exports = { getFormatter, formatFile, fromStdin, log, withAutoStage, FORMATTERS };
}
