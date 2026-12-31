#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { home, record, run } = require('./lib/codex-workflow');
const { parsePatch } = require('./lib/host');
const {
  LOCK_WAIT_MS, SKIPPED, asCheckedOut, bytes, callId, gitEnv, headBlob, indexEntry, openState, readState, sha256, stage, stageEdit,
  stagedByOthers, stateFile, toCRLF, toLF, usesCRLF, utf8, writeState,
} = require('./auto-stage');

const gitArgs = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '--literal-pathspecs'];
function git(dir, args, input) {
  return execFileSync('git', [...gitArgs, ...args], { cwd: dir, input, stdio: 'pipe', timeout: 10000, env: gitEnv(), maxBuffer: Infinity });
}
const gitText = (dir, args) => git(dir, args).toString();

// Options that switch off every configured filter driver.
function filterOverrides(root) {
  let keys;
  try {
    keys = gitText(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$']);
  } catch (error) {
    if (error.status !== 1) throw error;
    keys = '';
  }
  return keys.split('\0').filter(Boolean).flatMap((key) => ['-c', `${key}=`]);
}

// The repository of the session, and git for it with filters switched off.
// Throws for a file that must not be staged from here.
function repositoryOf(cwd, files) {
  const root = fs.realpathSync(gitText(cwd, ['rev-parse', '--show-toplevel']).trim());
  for (const file of files) {
    // Deleting the last file can also remove its parent directory.
    let dir = path.dirname(file);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (fs.realpathSync(gitText(dir, ['rev-parse', '--show-toplevel']).trim()) !== root) throw new Error('Refusing to stage a different repository');
    const filter = gitText(root, ['check-attr', '-z', 'filter', '--', file]).split('\0')[2];
    if (filter !== 'unspecified' && filter !== 'unset') throw new Error('Filtered files require manual staging');
  }
  // Disable configured drivers too: attributes can change between inspection and staging.
  const filters = filterOverrides(root);
  return { root, git: (dir, args, input) => git(dir, [...filters, ...args], input) };
}

// The hunks of each updated file, in order. parsePatch has accepted the patch.
// A line read differently from Codex gives a result that is not on disk, and
// such a file is not staged.
function updateHunks(text) {
  const updates = [];
  let hunks = null;
  for (const line of text.split('\n').map((l) => l.replace(/\r$/, ''))) {
    const header = hunks ? line.trimEnd() : line.trim();
    if (/^\*\*\* (?:(?:Add|Delete) File: |End Patch$)/.test(header)) { hunks = null; continue; }
    if (header.startsWith('*** Update File: ')) { updates.push(hunks = []); continue; }
    if (!hunks || (!hunks.length && header.startsWith('*** Move to: '))) continue;
    if (header === '@@' || header.startsWith('@@ ')) { hunks.push({ context: header.slice(3), old: [], new: [] }); continue; }
    if (!hunks.length) hunks.push({ context: '', old: [], new: [] });
    const hunk = hunks[hunks.length - 1];
    if (header === '*** End of File') { hunk.eof = true; continue; }
    if (hunk.eof && !header) continue;
    const content = utf8(line.slice(1));
    if (line[0] !== '+') hunk.old.push(content);
    if (line[0] !== '-') hunk.new.push(content);
  }
  return updates;
}

// As Codex applies them, for exact matches only: each hunk is looked for after
// the one before it, and the file ends with a line break.
function applyHunks(text, hunks) {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const find = (wanted, start) => {
    for (let i = start; i + wanted.length <= lines.length; i++) if (wanted.every((line, k) => lines[i + k] === line)) return i;
    return -1;
  };
  const edits = [];
  let next = 0;
  for (const hunk of hunks) {
    if (hunk.context) {
      const at = find([utf8(hunk.context)], next);
      if (at < 0) return null;
      next = at + 1;
    }
    let { old, new: added } = hunk;
    if (!old.length) {
      edits.push([lines.length, 0, added]);
      continue;
    }
    const start = (wanted) => (hunk.eof ? Math.max(next, lines.length - wanted.length) : next);
    let at = find(old, start(old));
    if (at < 0 && old[old.length - 1] === '') {
      old = old.slice(0, -1);
      if (added[added.length - 1] === '') added = added.slice(0, -1);
      at = find(old, start(old));
    }
    if (at < 0) return null;
    edits.push([at, old.length, added]);
    next = at + old.length;
  }
  for (const [at, count, added] of edits.reverse()) lines.splice(at, count, ...added);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function patched(before, hunks, was) {
  if (before === null) return { skipped: SKIPPED.existed };
  if (was && !wasStaged(was, before)) return { skipped: SKIPPED.dirty };
  const crlf = usesCRLF(before);
  const text = applyHunks(crlf ? toLF(before) : before, hunks);
  return text === null ? [] : [crlf ? toCRLF(text) : text];
}

// What each file of a patch held before it: 'absent', 'other' or a hash.
function snapshot(file) {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return 'absent';
    return stat.isFile() ? sha256(fs.readFileSync(file)) : 'other';
  } catch {
    return 'other';
  }
}

const wasStaged = (hash, before) => [before, toLF(before), toCRLF(before)].some((text) => sha256(bytes(text)) === hash);

function added(content, was) {
  return (before) => {
    if (before === null) return was === 'absent' ? [content] : { skipped: was ? SKIPPED.existed : SKIPPED.unknown };
    if (!was) return { skipped: SKIPPED.unknown };
    return wasStaged(was, before) ? [content] : { skipped: SKIPPED.dirty };
  };
}

// Stages a deletion, unless the index has changes in the file that exist nowhere else.
function stageDeletion({ git: run, root, state }, file, was, beforeAdd) {
  const skip = (skipped) => ({ success: false, skipped });
  if (fs.lstatSync(file, { throwIfNoEntry: false })) return skip(SKIPPED.existed);
  const entry = indexEntry(run, root, file);
  if (!entry) return skip('Git does not track the file');
  if (entry.skipped) return skip(entry.skipped);
  if (!was) return skip(SKIPPED.unknown);
  if (!wasStaged(was, asCheckedOut(run, root, entry))) return skip(SKIPPED.dirty);
  if (stagedByOthers(readState(stateFile(state, file)), entry, headBlob(run, root, entry.name))) return skip(SKIPPED.yours);
  beforeAdd();
  run(root, ['update-index', '--force-remove', '--', entry.name]);
  return {};
}

// One task for each file, with the paths it concerns.
function tasks(cwd, patch, text, was) {
  const updates = updateHunks(text);
  return patch.ops.map((op) => {
    const file = path.resolve(cwd, op.path);
    if (op.kind === 'delete') return { file, paths: [file], stage: (context, beforeAdd) => stageDeletion(context, file, was[file], beforeAdd) };
    if (op.kind === 'add') {
      const contents = added(op.added.map((line) => `${utf8(line)}\n`).join(''), was[file]);
      return { file, paths: [file], stage: (context, beforeAdd) => stageEdit(context, file, contents, beforeAdd) };
    }
    const hunks = updates.shift() || [];
    const contents = (before) => patched(before, hunks, was[file]);
    if (op.moveTo === undefined) return { file, paths: [file], stage: (context, beforeAdd) => stageEdit(context, file, contents, beforeAdd) };
    const to = path.resolve(cwd, op.moveTo);
    return {
      file: to,
      paths: [file, to],
      stage(context, beforeAdd) {
        if (fs.lstatSync(file, { throwIfNoEntry: false })) return { success: false, skipped: SKIPPED.existed };
        if (was[to] !== 'absent') return { success: false, skipped: was[to] ? SKIPPED.existed : SKIPPED.unknown };
        return stageEdit(context, to, contents, beforeAdd, file);
      },
    };
  });
}

const main = (clock) => run('auto-stage', (data) => {
  const text = data.tool_input?.command ?? data.tool_input?.input;
  const patch = data.tool_name === 'apply_patch' ? parsePatch(text) : { ok: false };
  if (!patch.ok) return;
  const state = path.join(home(), 'auto-stage');
  const id = callId(data);
  const before = path.join(state, 'before', `${sha256(String(id))}.json`);

  if (data.hook_event_name === 'PreToolUse') {
    if (!id) return;
    openState(state);
    const files = patch.ops.flatMap((op) => [op.path, op.moveTo]).filter((file) => file !== undefined).map((file) => path.resolve(data.cwd, file));
    writeState(before, Object.fromEntries(files.map((file) => [file, snapshot(file)])));
    return;
  }
  if (data.hook_event_name !== 'PostToolUse') return;

  openState(state);
  const was = id ? readState(before) : {};
  try { fs.rmSync(before, { force: true }); } catch {}
  const list = tasks(data.cwd, patch, text, was);
  const times = new Map();
  for (const file of list.flatMap((task) => task.paths)) times.set(file, (times.get(file) || 0) + 1);
  // One allowance for the whole patch: the hook is stopped after 10 seconds.
  let waitMs = LOCK_WAIT_MS;
  for (const { file, paths, stage: tryOnce } of list) {
    const context = { state, id, filters: false };
    const { success, skipped, error, attempts, waitedMs, note } = stage(context, (beforeAdd) => {
      if (paths.some((name) => times.get(name) > 1)) return { success: false, skipped: 'the patch changes this file more than once' };
      Object.assign(context, repositoryOf(data.cwd, paths));
      return tryOnce(context, beforeAdd);
    }, file, { waitMs, clock });
    waitMs -= waitedMs;
    for (const name of paths) {
      record('auto-stage', skipped
        ? { level: 'SKIP', file: name, reason: skipped, session_id: data.session_id }
        : { level: success ? 'STAGED' : 'ERROR', file: name, error, attempts, note, session_id: data.session_id });
    }
  }
});

if (require.main === module) main();
else module.exports = { main, updateHunks, applyHunks };
