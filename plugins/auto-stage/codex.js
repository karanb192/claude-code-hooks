#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { record, run } = require('./lib/codex-workflow');
const { parsePatch } = require('./lib/host');
const { LOCK_WAIT_MS, SKIPPED, folderOf, gitEnv, indexEntry, refuseDirectory, retryWhileLocked, whyNotStaged } = require('./auto-stage');

const gitArgs = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '--literal-pathspecs'];
function git(dir, args, input) {
  return execFileSync('git', [...gitArgs, ...args], { cwd: dir, input, maxBuffer: Infinity, encoding: 'utf8', stdio: 'pipe', timeout: 10000, env: gitEnv() });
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

// Stages the files with one command, after every check of each of them has
// passed. `check` gives the reason not to stage them, or null.
function stage(cwd, files, check, options) {
  return retryWhileLocked((beforeAdd) => {
    const root = fs.realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).trim());
    for (const file of files) {
      if (fs.realpathSync(git(folderOf(file), ['rev-parse', '--show-toplevel']).trim()) !== root) throw new Error('Refusing to stage a different repository');
      const filter = git(root, ['check-attr', '-z', 'filter', '--', file]).split('\0')[2];
      if (filter !== 'unspecified' && filter !== 'unset') throw new Error('Filtered files require manual staging');
      refuseDirectory(file);
    }
    // Disable configured drivers too: attributes can change between inspection and add.
    const filters = filterOverrides(root);
    const skipped = check((file, args, input) => git(folderOf(file), [...filters, ...args], input));
    if (skipped) return { success: false, skipped };
    beforeAdd();
    git(root, [...filters, 'add', '--', ...files]);
  }, options);
}

// The hunks of each updated file: the lines it had and the lines it got.
function updateHunks(text) {
  const updates = [];
  let hunks = null;
  for (const line of text.split('\n').map((l) => l.replace(/\r$/, ''))) {
    const header = hunks ? line.trimEnd() : line.trim();
    if (/^\*\*\* (?:(?:Add|Delete) File: |End Patch$)/.test(header)) hunks = null;
    else if (header.startsWith('*** Update File: ')) updates.push(hunks = []);
    else if (!hunks || /^\*\*\* (?:Move to: |End of File$)/.test(header)) continue;
    else if (header === '@@' || header.startsWith('@@ ')) hunks.push({ old: [], now: [] });
    else {
      if (!hunks.length) hunks.push({ old: [], now: [] });
      const { old, now } = hunks[hunks.length - 1];
      if (line[0] !== '+') old.push(line.slice(1));
      if (line[0] !== '-') now.push(line.slice(1));
    }
  }
  return updates;
}

// The text before the patch, from the text after it. The event does not carry
// it, so this is an answer only where there is one: every hunk's new lines are
// in the file exactly once, in order. Otherwise undefined.
function undoHunks(text, hunks) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const before = [];
  let done = 0;
  for (const { old, now } of hunks) {
    if (!now.length) return undefined;
    const found = [];
    for (let i = 0; i + now.length <= lines.length; i++) if (now.every((line, k) => lines[i + k] === line)) found.push(i);
    if (found.length !== 1 || found[0] < done) return undefined;
    // One at a time: a long file has more lines than a call can take arguments.
    for (let i = done; i < found[0]; i++) before.push(lines[i]);
    for (const line of old) before.push(line);
    done = found[0] + now.length;
  }
  return before.concat(lines.slice(done)).join('\n');
}

// null when the index has nothing for this path but what the last commit has, so
// that staging the deletion drops no work. What was on disk is not known.
function whyDeletionStays(run, file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return 'the file is there again';
  const entry = indexEntry(run, file);
  if (!entry) return 'Git does not track the file';
  if (entry.skipped) return entry.skipped;
  const { mode, blob, name } = entry;
  let committed;
  try {
    committed = run(file, ['ls-tree', '-z', 'HEAD', '--', name]);
  } catch {
    return 'there is no commit to compare the index with';
  }
  return committed === `${mode} blob ${blob}\t${name}\0` ? null : 'the index has changes to this file that are not committed';
}

const isIgnored = (run, file) => !run(file, ['ls-files', '--others', '--exclude-standard', '-z', '--', file]);

// The changes of the patch, each with its files and its check. The event does
// not say what an added or a deleted file held before.
function plan(cwd, text) {
  const patch = parsePatch(text);
  if (!patch.ok) return [];
  const updates = updateHunks(text);
  return patch.ops.map((op) => {
    const file = path.resolve(cwd, op.path);
    // An added file is all Codex's text, also when it replaced a file of yours.
    if (op.kind === 'add') return { files: [file], check: (run) => whyNotStaged(run, file, null) };
    if (op.kind === 'delete') return { files: [file], check: (run) => whyDeletionStays(run, file) };
    const hunks = updates.shift();
    const before = (now) => (fs.existsSync(now) ? undoHunks(fs.readFileSync(now, 'utf8'), hunks) : undefined);
    if (op.moveTo === undefined) return { files: [file], check: (run) => whyNotStaged(run, file, before(file)) };
    const to = path.resolve(cwd, op.moveTo);
    return {
      files: [to, file],
      check: (run) => whyNotStaged(run, to, null) || whyDeletionStays(run, file) || whyNotStaged(run, to, before(to), file)
        // `git add` would skip the new path and still stage the deletion.
        || (isIgnored(run, to) ? 'Git ignores the new path of this file' : null),
    };
  });
}

const main = (clock) => run('auto-stage', (data) => {
  if (data.hook_event_name !== 'PostToolUse' || data.tool_name !== 'apply_patch') return;
  const changes = plan(data.cwd, data.tool_input?.command ?? data.tool_input?.input);
  const all = changes.flatMap((change) => change.files);
  // One allowance for the whole patch: the hook is stopped after 10 seconds.
  let waitMs = LOCK_WAIT_MS;
  for (const { files, check } of changes) {
    const once = files.every((file) => all.indexOf(file) === all.lastIndexOf(file));
    const { success, skipped, error, attempts, waitedMs } = stage(data.cwd, files, once ? check : () => SKIPPED.unknown, { waitMs, clock });
    waitMs -= waitedMs;
    for (const file of files) {
      record('auto-stage', skipped
        ? { level: 'SKIP', file, reason: skipped, session_id: data.session_id }
        : { level: success ? 'STAGED' : 'ERROR', file, error, attempts, session_id: data.session_id });
    }
  }
});

if (require.main === module) main();
else module.exports = { main, undoHunks, updateHunks };
