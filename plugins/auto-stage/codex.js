#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { record, run } = require('./lib/codex-workflow');
const { parsePatch } = require('./lib/host');
const { LOCK_WAIT_MS, SKIPPED, STAGE, decide, describeFailure, folderOf, gitEnv, hasFilter, indexEntry, isRegularFile, retryWhileLocked } = require('./auto-stage');

const gitArgs = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '--literal-pathspecs'];
function git(dir, args, input) {
  return execFileSync('git', [...gitArgs, ...args], { cwd: dir, input, maxBuffer: Infinity, encoding: 'utf8', stdio: 'pipe', timeout: 10000, env: gitEnv() });
}

// Options that switch off every configured filter driver, or null. `-c` ends the
// name at the first `=`, so a driver with one in its name cannot be switched off.
function filterOverrides(root) {
  let keys;
  try {
    keys = git(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
  } catch (error) {
    if (error.status !== 1) throw error;
    keys = '';
  }
  const drivers = keys.split('\0').filter(Boolean);
  return drivers.some((key) => key.includes('=')) ? null : drivers.flatMap((key) => ['-c', `${key}=`]);
}

const isGone = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) === undefined;

// Not trimmed: a folder can have a space at the end of its name, next to one without.
const topFolder = (dir) => fs.realpathSync(git(dir, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));

// Stages the files with one command, after every check of each of them has
// passed. `check` says STAGE, or why not. `gone` are the files whose deletion is staged.
function stage(cwd, { files, gone, check }, options) {
  return retryWhileLocked((beforeAdd) => {
    const root = topFolder(cwd);
    for (const file of files) {
      if (topFolder(folderOf(file)) !== root) return { success: false, skipped: SKIPPED.repository };
      if (hasFilter((f, args) => git(folderOf(f), args), file)) return { success: false, skipped: SKIPPED.filter };
    }
    // Disable configured drivers too: attributes can change between inspection and add.
    const filters = filterOverrides(root);
    if (!filters) return { success: false, skipped: SKIPPED.driver };
    const decision = check((file, args, input) => git(folderOf(file), [...filters, ...args], input));
    if (decision !== STAGE) return { success: false, skipped: decision || SKIPPED.unknown };
    // Again, because the checks take time and `git add` walks into a folder.
    if (!files.every((file) => (gone.includes(file) ? isGone(file) : isRegularFile(file)))) return { success: false, skipped: SKIPPED.moved };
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

// How much of a file one undo may compare: characters, and one more for each
// line looked at. Far more than an ordinary patch needs, and still under a second.
const UNDO_BUDGET = 200e6;

// The text before the patch, from the text after it. The event does not carry
// it, so this is an answer only where there is one: every hunk's new lines are
// in the file exactly once, in order. Otherwise undefined. Repeated lines can make
// the search long, so it stops when `budget.left` is used up, also undefined.
function undoHunks(text, hunks, budget = { left: UNDO_BUDGET }) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const isAt = (i, wanted) => {
    for (let k = 0; k < wanted.length; k++) {
      const line = lines[i + k], sameLength = line.length === wanted[k].length;
      budget.left -= sameLength ? 1 + line.length : 1;
      if (budget.left < 0 || !sameLength || line !== wanted[k]) return false;
    }
    return true;
  };
  const before = [];
  let done = 0;
  for (const { old, now } of hunks) {
    if (!now.length) return undefined;
    let found = -1;
    for (let i = 0; i + now.length <= lines.length; i++) {
      const here = isAt(i, now);
      if (budget.left < 0 || (here && found >= 0)) return undefined;
      if (here) found = i;
    }
    if (found < done) return undefined;
    // One at a time: a long file has more lines than a call can take arguments.
    for (let i = done; i < found; i++) before.push(lines[i]);
    for (const line of old) before.push(line);
    done = found + now.length;
  }
  return before.concat(lines.slice(done)).join('\n');
}

// STAGE for an updated file, or why not. `entryPath` is the old path of a moved file.
function decideUpdate(run, file, hunks, entryPath) {
  if (!isRegularFile(file)) return SKIPPED.notFile;
  const budget = { left: UNDO_BUDGET };
  const before = undoHunks(fs.readFileSync(file, 'utf8'), hunks, budget);
  if (budget.left < 0) return SKIPPED.large;
  return decide(run, file, before, entryPath);
}

// STAGE when the index has nothing for this path but what the last commit has, so
// that staging the deletion drops no work. What was on disk is not known.
function decideDeletion(run, file) {
  if (!isGone(file)) return 'the file is there again';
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
  if (committed !== `${mode} blob ${blob}\t${name}\0`) return 'the index has changes to this file that are not committed';
  return STAGE;
}

function decideMove(run, from, to, hunks) {
  for (const check of [() => decide(run, to, null), () => decideDeletion(run, from), () => decideUpdate(run, to, hunks, from)]) {
    const decision = check();
    if (decision !== STAGE) return decision;
  }
  return STAGE;
}

// The changes of the patch, each with its files and its check. The event does
// not say what an added or a deleted file held before.
function plan(cwd, text) {
  const patch = parsePatch(text);
  if (!patch.ok) return [];
  const updates = updateHunks(text);
  return patch.ops.map((op) => {
    const file = path.resolve(cwd, op.path);
    // An added file is all Codex's text, also when it replaced a file of yours.
    if (op.kind === 'add') return { files: [file], gone: [], check: (run) => decide(run, file, null) };
    if (op.kind === 'delete') return { files: [file], gone: [file], check: (run) => decideDeletion(run, file) };
    const hunks = updates.shift();
    if (op.moveTo === undefined) return { files: [file], gone: [], check: (run) => decideUpdate(run, file, hunks) };
    const to = path.resolve(cwd, op.moveTo);
    return { files: [to, file], gone: [file], check: (run) => decideMove(run, file, to, hunks) };
  });
}

function stagePatch(data, clock) {
  const changes = plan(data.cwd, data.tool_input?.command ?? data.tool_input?.input);
  const all = changes.flatMap((change) => change.files);
  // One allowance for the whole patch: the hook is stopped after 10 seconds.
  let waitMs = LOCK_WAIT_MS;
  for (const change of changes) {
    const { files } = change;
    const once = files.every((file) => all.indexOf(file) === all.lastIndexOf(file));
    const { success, skipped, error, attempts, waitedMs } = stage(data.cwd, once ? change : { ...change, check: () => SKIPPED.twice }, { waitMs, clock });
    waitMs -= waitedMs;
    for (const file of files) {
      record('auto-stage', skipped
        ? { level: 'SKIP', file, reason: skipped, session_id: data.session_id }
        : { level: success ? 'STAGED' : 'ERROR', file, error, attempts, session_id: data.session_id });
    }
  }
}

const main = (clock) => run('auto-stage', (data) => {
  if (data.hook_event_name !== 'PostToolUse' || data.tool_name !== 'apply_patch') return;
  try {
    stagePatch(data, clock);
  } catch (error) {
    record('auto-stage', { level: 'ERROR', error: describeFailure(error), session_id: data.session_id });
  }
});

if (require.main === module) main();
else module.exports = { UNDO_BUDGET, main, undoHunks, updateHunks };
