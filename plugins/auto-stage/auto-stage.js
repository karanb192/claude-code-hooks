#!/usr/bin/env node
/**
 * Auto Stage - PostToolUse Hook for Edit|Write
 * Automatically stages files after Claude Code modifies them.
 * Logs to: ~/.claude/hooks-logs/
 *
 * Benefits:
 *   - `git status` shows exactly what Claude modified
 *   - Easy to review changes before committing
 *   - No manual staging needed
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

// Only "File exists" means that another process holds the lock. A missing
// folder or a denied permission names index.lock too, and waiting cannot help.
function isLockHeld(error) {
  return /^fatal: Unable to create '.*\.lock': File exists/m.test(String(error.stderr || ''));
}

// Calls run() until it returns, fails for another reason, or waitMs is used up.
// Synchronous, because the hook must not end before the file is staged.
// codex.js uses it too. It lives here so that this file still works when copied alone.
function retryWhileLocked(run, waitMs = LOCK_WAIT_MS) {
  let attempts = 0, firstFailure;
  const waitedMs = () => (firstFailure === undefined ? 0 : performance.now() - firstFailure);
  for (;;) {
    attempts++;
    try {
      run();
      return { success: true, attempts, waitedMs: waitedMs() };
    } catch (error) {
      firstFailure ??= performance.now();
      const left = waitMs - waitedMs();
      if (!isLockHeld(error) || left <= 0) {
        return { success: false, error: error.message, attempts, waitedMs: waitedMs() };
      }
      // Random, so that hooks which met the lock together do not meet it again.
      const pause = 10 + Math.random() * Math.min(150, 20 * 2 ** attempts);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(pause, left));
    }
  }
}

function stageFile(filePath, waitMs) {
  const dir = path.dirname(filePath);
  return retryWhileLocked(() => {
    // No shell: the path is passed as an argv element, so quotes, $(), and
    // backticks in a filename cannot break out. `--` stops a leading dash
    // from being read as a git option.
    execFileSync('git', ['--literal-pathspecs', 'add', '--', filePath], { cwd: dir, stdio: 'pipe', env: gitEnv() });
  }, waitMs);
}

async function main() {
  let input = '';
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

    if (!isInGitRepo(absPath)) {
      log({ level: 'SKIP', reason: 'not in git repo', file: absPath, session_id });
      return console.log('{}');
    }

    const { success, error, attempts } = stageFile(absPath);
    if (success) {
      log({ level: 'STAGED', file: absPath, tool: tool_name, attempts, session_id });
    } else {
      log({ level: 'ERROR', file: absPath, error, attempts, session_id });
    }

    console.log('{}');
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { LOCK_WAIT_MS, gitEnv, isInGitRepo, retryWhileLocked, stageFile, log };
}
