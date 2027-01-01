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

// The code of a system error, such as EACCES, and nothing of its message.
const codeOf = (error) => (/^[A-Z0-9_]+$/.test(error?.code) ? ` (${error.code})` : '');

// What the log says when a program failed. Never what it printed: a formatter
// quotes the lines it cannot read, and a Git filter can print the whole file.
function failure(command, result) {
  if (result.error) {
    const missing = result.error.code === 'ENOENT' && !path.isAbsolute(command);
    return `Could not start ${command}${missing ? ': not found on PATH' : codeOf(result.error)}`;
  }
  if (result.status === 0) return null;
  const name = path.basename(command);
  return result.signal ? `${name} was stopped by ${result.signal}` : `${name} exited with code ${result.status}`;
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

// FORMAT_CODE_STAGE: unset or `auto` allows the rule below. Any other value means
// that the index is neither read nor written.
const mayStage = () => ['', 'auto'].includes((process.env.FORMAT_CODE_STAGE || '').trim().toLowerCase());

const LOCK_WAIT_MS = 2000;

// Whether a folder of the file is itself an entry in the index: a tracked file
// that became a folder. `git add` leaves such an entry alone only while it is in
// a merge conflict, and that is not for a formatter to stage around.
function hasParentEntry(runGit, file) {
  const folders = runGit(['rev-parse', '--show-prefix']).replace(/\n$/, '').split('/').slice(0, -1);
  if (!folders.length) return false;
  const names = folders.map((_, i) => folders.slice(0, i + 1).join('/').normalize());
  const paths = folders.map((_, i) => path.resolve(path.dirname(file), '../'.repeat(i)));
  return runGit(['ls-files', '--stage', '-z', '--full-name', '--', ...paths]).split('\0')
    .some((entry) => names.includes(entry.slice(entry.indexOf('\t') + 1).normalize()));
}

// Whether Git runs a program on the content of this file. `check-attr filter`
// prints the same word for no filter and for a filter that is called `unspecified`
// or `unset`. With `-a` a file without a value is not listed at all, so only
// `unset` stays open: `-filter`, or a filter of that name.
function hasFilter(git, file) {
  const fields = git(['check-attr', '-a', '-z', '--', file]).split('\0');
  const at = fields.findIndex((field, i) => i % 3 === 1 && field === 'filter');
  if (at < 0) return false;
  if (fields[at + 1] !== 'unset') return true;
  try {
    git(['config', '--null', '--name-only', '--get-regexp', '^filter\\.unset\\.']);
    return true;
  } catch (error) {
    if (error.status !== 1) throw error;
    return false; // Git found no such filter
  }
}

// The only answer that leads to `git add`. Any other is a reason not to, or null
// when there is nothing to say: no repository, or another version in the index.
const STAGE = 'stage';

// Whether the content in the index is staged: it is not what the last commit has
// at this path. Throws when Git cannot read that, which also happens before the
// first commit: Git gives the same answer for no commit and for a branch it
// cannot read, so neither is taken for "nothing committed".
function isStaged(git, name, blob) {
  const committed = git(['ls-tree', '-z', 'HEAD', '--', name]);
  return !committed || !committed.includes(` blob ${blob}\t`);
}

// auto-stage reacts to the same edit. When it ran first, the index holds exactly
// what the edit wrote, did not hold it before the edit, and differs from the last
// commit. Only then the formatted file takes its place. Any other version in the index is somebody's
// work and stays. Every check has to pass before the one line that says STAGE.
//
// What the file held before the edit and what the edit wrote come from the event
// (`edit`, see textsOf). What is on disk is compared with that and never taken for
// it: something else can have changed the file since. `edited` and `after` are the
// bytes on disk before and after the formatter.
//
// The index is read only when no git command is writing it. `git add` takes
// index.lock before it reads the file, so one that read the unformatted file
// still has the lock or has written the index, and one that starts later reads
// the formatted file. The lock is never taken or removed here.
function decideRestage(git, file, edited, after, { before, wrote }) {
  let index;
  try {
    index = path.resolve(path.dirname(file), git(['rev-parse', '--git-path', 'index']).replace(/\n$/, ''));
  } catch {
    return null;
  }
  for (const end = Date.now() + LOCK_WAIT_MS; fs.existsSync(`${index}.lock`);) {
    if (Date.now() >= end) return 'the index stayed locked';
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  // Exactly one entry, of exactly this file: a path that was a folder finds the files in it.
  const inIndex = () => git(['ls-files', '--stage', '-z', '--', file]);
  const listed = inIndex();
  const entry = /^(100\d+) (\S+) 0\t([^\0]*)\0$/.exec(listed);
  if (!entry || entry[3].normalize() !== path.basename(file).normalize()) return null;
  // Before anything that converts content. A filter can turn different texts into
  // one, so the index does not show what the file held; it is not run here at all.
  if (hasFilter(git, file)) return 'the file has a Git filter';
  if (hasParentEntry(git, file)) return 'the index has a file where this file has a folder';
  const inIndexAs = (content) => git(['hash-object', `--path=${entry[3]}`, '--stdin'], content).trim() === entry[2];
  if (!inIndexAs(edited)) return null;
  if (before === undefined || wrote === undefined) return 'the event does not say what the file held before and after the edit';
  // The event has text with LF. That is enough for a file with CRLF only when Git
  // stores it with LF, which the comparison with the index then shows.
  const text = edited.toString('utf8');
  if (!Buffer.from(text).equals(edited) || ![text, text.replaceAll('\r\n', '\n')].includes(wrote)) return 'the file is not exactly what the event says the edit wrote';
  if (!inIndexAs(wrote)) return 'the index is not exactly what the event says the edit wrote';
  if (before !== null && (before === wrote.replaceAll('\r\n', '\n') || inIndexAs(before))) return 'the index had this version before the edit';
  // An edit can also bring back what was committed. Then nothing has to be staged.
  if (!isStaged(git, entry[3], entry[2])) return 'the index has what the last commit has, so nothing is staged';
  const fileMode = git(['config', '--type=bool', '--default', 'true', 'core.fileMode']).trim();
  // Last, right before `git add`: still the entry all of this was decided on, and
  // still the file that was formatted, not a folder that `git add` would walk into.
  if (inIndex() !== listed) return 'the index has changed since it was checked';
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !fs.readFileSync(file).equals(after)) return 'the file has changed since it was formatted';
  if (((stat.mode & 0o100) !== 0) !== (entry[1] === '100755') && fileMode !== 'false') return 'the executable bit is not the one in the index';
  return STAGE;
}

// Returns what to log, or undefined.
function restage(file, edited, after, edit) {
  const git = (args, input) => execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: path.dirname(file), input, encoding: 'utf8', stdio: 'pipe', maxBuffer: Infinity,
  });
  let decision;
  try {
    decision = decideRestage(git, file, edited, after, edit);
  } catch (e) {
    decision = `a check failed${typeof e.status === 'number' ? ` with exit code ${e.status}` : codeOf(e)}`;
  }
  if (decision !== STAGE) return decision ? { level: 'SKIP', reason: `the formatted version is not staged: ${decision}` } : undefined;
  try {
    git(['add', '--', file]);
    return { level: 'STAGED', reason: 'the edit was staged before it was formatted' };
  } catch (e) {
    return { level: 'ERROR', error: `the formatted version is not staged: git add failed${typeof e.status === 'number' ? ` with exit code ${e.status}` : codeOf(e)}` };
  }
}

// The text before an edit (null when there was no file) and the text it wrote, as
// Claude Code reports them. Undefined is what the event does not say.
function textsOf({ tool_name, tool_response }) {
  const { type, content, originalFile, oldString, newString, replaceAll } = tool_response ?? {};
  const isText = (value) => typeof value === 'string';
  const before = type === 'create' ? null : isText(originalFile) ? originalFile : undefined;
  if (tool_name === 'Write') return { before, wrote: isText(content) ? content : undefined };
  if (![originalFile, oldString, newString].every(isText)) return { before };
  if (oldString === '') return { before, wrote: originalFile === '' ? newString : undefined };
  // Text that is replaced by nothing takes the line break after it along.
  const old = newString === '' && !oldString.endsWith('\n') && originalFile.includes(`${oldString}\n`) ? `${oldString}\n` : oldString;
  const parts = originalFile.split(old);
  if (parts.length < 2 || (parts.length > 2 && replaceAll !== true)) return { before };
  return { before, wrote: parts.join(newString) };
}

function formatFile(filePath, cwd, sessionId, edit = {}) {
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
      if (changed && mayStage()) staging = restage(absPath, before, after, edit);
    } catch (e) {
      const error = `the file could not be formatted${codeOf(e)}`;
      log({ level: 'ERROR', formatter: formatterName, file: absPath, error, session_id: sessionId });
      return { success: false, error, formatter: formatterName };
    }
  }

  log({ level: changed ? 'FORMATTED' : 'UNCHANGED', formatter: formatterName, file: absPath, session_id: sessionId });
  if (staging) log({ ...staging, file: absPath, session_id: sessionId });
  return { success: true, formatter: formatterName };
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    log({ level: 'ERROR', error: 'the hook event is not valid JSON' });
    return console.log('{}');
  }
  if (data === null || typeof data !== 'object') data = {};

  const { tool_name, tool_input, session_id, cwd } = data;

  if (!['Write', 'Edit'].includes(tool_name) || !tool_input?.file_path) {
    return console.log('{}');
  }

  formatFile(tool_input.file_path, cwd || process.cwd(), session_id, textsOf(data));
  console.log('{}');
}

if (require.main === module) {
  main();
} else {
  module.exports = { getFormatter, codeOf, failure, formatFile, log, FORMATTERS };
}
