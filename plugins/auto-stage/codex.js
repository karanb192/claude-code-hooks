#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { changes, record, run } = require('./lib/codex-workflow');
const { LOCK_WAIT_MS, existingDir, gitEnv, refuseDirectory, retryWhileLocked } = require('./auto-stage');

const gitArgs = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '--literal-pathspecs'];
function git(dir, args) {
  return execFileSync('git', [...gitArgs, ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe', timeout: 10000, env: gitEnv() });
}

// Options that switch off every configured filter driver.
function filterOverrides(root) {
  let keys;
  try {
    keys = git(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
  } catch (error) {
    if (error.status !== 1) throw error;
    keys = '';
  }
  return keys.split('\0').filter(Boolean).flatMap((key) => ['-c', `${key}=`]);
}

function checkFile(file, root) {
  if (fs.realpathSync(git(existingDir(file), ['rev-parse', '--show-toplevel']).trim()) !== root) throw new Error('Refusing to stage a different repository');
  const filter = git(root, ['check-attr', '-z', 'filter', '--', file]).split('\0')[2];
  if (filter !== 'unspecified' && filter !== 'unset') throw new Error('Filtered files require manual staging');
  refuseDirectory(file);
}

function stage(file, root, filters, waitMs) {
  checkFile(file, root);
  return retryWhileLocked({
    file,
    git,
    waitMs,
    recheck: () => {
      filters = filterOverrides(root);
      checkFile(file, root);
    },
    // Disable configured drivers too: attributes can change between inspection and add.
    add: () => git(root, [...filters, 'add', '--', file]),
  });
}

run('auto-stage', (data) => {
  const files = new Set(changes(data).map((change) => path.resolve(data.cwd, change.path)));
  if (!files.size) return;
  const root = fs.realpathSync(git(data.cwd, ['rev-parse', '--show-toplevel']).trim());
  const filters = filterOverrides(root);
  // One allowance for the whole patch: the hook is stopped after 10 seconds.
  let waitMs = LOCK_WAIT_MS;
  for (const file of files) {
    try {
      const { success, error, attempts, waitedMs } = stage(file, root, filters, waitMs);
      waitMs -= waitedMs;
      record('auto-stage', { level: success ? 'STAGED' : 'ERROR', file, error, attempts, session_id: data.session_id });
    } catch (error) {
      record('auto-stage', { level: 'ERROR', file, error: error.message, session_id: data.session_id });
    }
  }
});
