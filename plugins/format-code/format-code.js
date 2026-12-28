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
const { spawnSync } = require('child_process');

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

// Ruff runs with the user's rights. The hook looks for one by itself only inside the
// repository that holds the file: a .venv above it, or one that links out of it, is
// somebody else's. PATH is the user's own choice and is taken as it is.
function findRuff(file) {
  const [bin, name] = process.platform === 'win32' ? ['Scripts', 'ruff.exe'] : ['bin', 'ruff'];
  const venvs = [];
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    venvs.push(path.join(dir, '.venv', bin, name));
    if (fs.existsSync(path.join(dir, '.git'))) {
      const own = venvs.find((p) => isProgram(p) && realPath(p).startsWith(path.join(dir, path.sep)));
      if (own) return own;
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  // A relative PATH entry would be looked up in the edited file's folder.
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
  let changed;

  for (const [command, ...args] of getCommands(absPath)) {
    try {
      const before = fs.readFileSync(absPath);
      const program = command === 'ruff' ? findRuff(absPath) : command;
      const msg = program
        ? failure(program, spawnSync(program, args, { cwd: dir, stdio: 'pipe' }))
        : "Could not start ruff: not found in the repository's .venv or on PATH";
      if (msg) {
        log({ level: 'ERROR', formatter: formatterName, file: absPath, error: msg, session_id: sessionId });
        return { success: false, error: msg, formatter: formatterName };
      }
      changed = !before.equals(fs.readFileSync(absPath));
    } catch (e) {
      log({ level: 'ERROR', formatter: formatterName, file: absPath, error: e.message, session_id: sessionId });
      return { success: false, error: e.message, formatter: formatterName };
    }
  }

  log({ level: changed ? 'FORMATTED' : 'UNCHANGED', formatter: formatterName, file: absPath, session_id: sessionId });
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
  module.exports = { getFormatter, formatFile, log, FORMATTERS };
}
