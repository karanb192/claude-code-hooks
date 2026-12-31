#!/usr/bin/env node
/**
 * Auto Stage - PostToolUse Hook for Edit|Write
 * Stages each edit after Claude Code makes it, and nothing else.
 * Logs to: ~/.claude/hooks-logs/   State: ~/.claude/auto-stage/
 *
 * Benefit: review starts from the index, where the files Claude modified
 * normally already are.
 *
 * The rule: apply the edit to the version in the index. If the result is what
 * is now on disk, the file held no unstaged changes before the edit, and that
 * result is staged. If it is anything else, the file is left as it is and the
 * log says why. So your own unfinished work is never staged.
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

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CLAUDE_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude');
const LOG_DIR = path.join(CLAUDE_DIR, 'hooks-logs');
const STATE_DIR = path.join(CLAUDE_DIR, 'auto-stage');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'auto-stage', ...data }) + '\n');
  } catch {}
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

// Runs tryOnce until it returns, fails for another reason than the index lock,
// or waitMs is used up. tryOnce is everything the hook does for one file, from
// its first look at the repository to the write of the index, and must keep
// nothing from an earlier try: the repository can change during the wait. It
// calls beforeAdd() right before it starts to stage.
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
        return { success: false, error: error.message, attempts, waitedMs: waitedMs() };
      }
      lockError = error;
      // Random, so that hooks which met the lock together do not meet it again.
      clock.pause(Math.min(left, 10 + Math.random() * Math.min(150, 20 * 2 ** attempts)));
    }
  }
}

// Every reason to leave a file alone, as the log gives it.
const SKIPPED = {
  dirty: 'the file had unstaged changes before this edit, or something else has changed it since',
  same: 'the index already has this version',
  existed: 'Git does not track the file, and it was there before this edit',
  unknown: 'the hook event does not say what the file held before this edit',
  ignored: 'Git ignores the file, or reaches it only through a link',
  removed: 'the staged changes delete this file',
  notFile: 'the file is gone, or is not a regular file',
  flagged: 'the file has a merge conflict, or you told Git to ignore changes in it',
  yours: 'the edit changes lines that you had staged yourself and not committed',
  converted: 'Git stores the file in a form this hook cannot reproduce',
};

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// Text is handled one byte per character, so any encoding comes back unchanged.
const bytes = (text) => Buffer.from(text, 'latin1');
const utf8 = (text) => Buffer.from(text, 'utf8').toString('latin1');
const toLF = (text) => text.replaceAll('\r\n', '\n');
const toCRLF = (text) => toLF(text).replaceAll('\n', '\r\n');
const usesCRLF = (text) => text.includes('\n') && toCRLF(text) === text;

// The object id Git gives this content when it converts nothing.
function rawId(content, idLength) {
  const hash = crypto.createHash(idLength === 64 ? 'sha256' : 'sha1');
  return hash.update(`blob ${content.length}\0`).update(content).digest('hex');
}

// git(cwd, args, input) returns stdout as a Buffer.
function runGit(cwd, args, input) {
  // No shell: a path is one argument, so quotes, $(), and backticks in a
  // filename cannot break out. `--` before a path stops a leading dash.
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd, input, stdio: 'pipe', env: gitEnv(), maxBuffer: Infinity,
  });
}

// The top folder of the working tree that holds the file, or null.
function repositoryRoot(file) {
  try {
    return runGit(path.dirname(file), ['rev-parse', '--show-toplevel']).toString().replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

// { name, mode, blob } for a tracked file, null for one the index does not
// have, { skipped } for an entry that must not be replaced.
function indexEntry(git, cwd, file) {
  const found = git(cwd, ['ls-files', '--stage', '-v', '-z', '--full-name', '--', file]).toString().split('\0').filter(Boolean);
  if (!found.length) return null;
  const [, flag, mode, blob, stage, name] = /^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(found[0]);
  // A folder that became a file still has its old files here.
  if (found.length > 1 || path.basename(name).normalize() !== path.basename(file).normalize()) return { skipped: SKIPPED.flagged };
  if (flag !== 'H' || stage !== '0') return { skipped: SKIPPED.flagged };
  if (!mode.startsWith('100')) return { skipped: SKIPPED.notFile };
  return { name, mode, blob };
}

// The file as a checkout of the index would write it.
const asCheckedOut = (git, root, { name, blob }) => git(root, ['cat-file', '--filters', `--path=${name}`, blob]).toString('latin1');

function headBlob(git, root, name) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${name}`]).toString().trim();
  } catch {
    return null;
  }
}

// Line ranges of a zero-context diff between two blobs, on one of its sides.
// A pure insertion or deletion is an empty range between two lines.
function changedLines(git, root, from, to, side) {
  const diff = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--inter-hunk-context=0', from, to]).toString('latin1');
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)];
  if (!hunks.length && from !== to) return null;
  return hunks.map((h) => {
    const [start, count] = side === 'from' ? [h[1], h[2]] : [h[3], h[4]];
    const lines = Number(count ?? 1);
    const first = lines ? Number(start) - 1 : Number(start);
    return [first, first + lines];
  });
}

function overlaps([a, b], [c, d]) {
  if (a === b && c === d) return a === c;
  return Math.max(a, c) < Math.min(b, d) || (a === b && c < a && a < d) || (c === d && a < c && c < b);
}

// Whether the lines you staged yourself come out of a change as they were. The
// index is the only place that has them. `theirs` is the version you staged, and
// `lines` are the ranges in it that differ from the last commit.
function keepsLines(git, root, theirs, lines, blob) {
  const edited = theirs === blob ? [] : changedLines(git, root, theirs, blob, 'from');
  return !!lines && !!edited && !lines.some((l) => edited.some((e) => overlaps(l, e)));
}

// ─── State shared with format-code ───────────────────────────────────────────
// Both plugins react to the same tool call, in no fixed order. Each first writes
// down what it did and then reads what the other wrote, so the second of them
// sees both, and it stages the formatted version.
//   <key>.json            by auto-stage: what it staged last for a file
//   formatted/<key>.json  by format-code: { id, from, to }, hashes of the file
//                         before and after; no `to` until it is done
//   before/<key>.json     Codex only: what the files of a patch held before it
// The first also says which staged content is this hook's own.

const DAY_MS = 24 * 60 * 60 * 1000;
const callId = ({ session_id, tool_use_id }) => (session_id && tool_use_id ? `${session_id} ${tool_use_id}` : null);

function stateFile(dir, file) {
  let real = path.resolve(file);
  try {
    real = fs.realpathSync.native(file);
  } catch {
    try { real = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)); } catch {}
  }
  return path.join(dir, `${sha256(real)}.json`);
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

// Without its state the hook still works. It then takes its own earlier
// staging for yours, and does not hear from format-code.
function writeState(file, value) {
  try {
    const temp = `${file}.${process.pid}`;
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {}
}

// Also sets the folder's time, which tells format-code that auto-stage is in use.
function openState(dir) {
  try {
    for (const [folder, days] of [[dir, 30], [path.join(dir, 'formatted'), 1], [path.join(dir, 'before'), 1]]) {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(folder)) {
        const file = path.join(folder, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && Date.now() - stat.mtimeMs > days * DAY_MS) fs.rmSync(file, { force: true });
      }
    }
    fs.utimesSync(dir, new Date(), new Date());
  } catch {}
}

// The staged version when it holds changes that are not this hook's, or null.
// The commit has to be the same as well: `git reset --soft` stages old commits.
function stagedByOthers(record, entry, head) {
  if (!entry || entry.blob === head) return null;
  return record.blob === entry.blob && record.head === head ? record.theirs : entry.blob;
}

// ─── Staging ─────────────────────────────────────────────────────────────────

function hashObject(git, root, name, text, { write = false, filters = true } = {}) {
  const args = ['hash-object', '--stdin', filters ? `--path=${name}` : '--no-filters'];
  return git(root, write ? [...args, '-w'] : args, bytes(text)).toString().trim();
}

// How Git turns this text into what it stores: 'none', 'eol' (CRLF becomes LF)
// or 'filters'. null when the staged version was not stored that way. `write`
// also adds it to Git's objects, which saves a call when it is going to be staged.
function store(git, root, entry, before, name, text, write) {
  const blob = hashObject(git, root, name, text, { write });
  const id = (t) => rawId(bytes(t), blob.length);
  const convert = blob === id(text) ? 'none' : blob === id(toLF(text)) ? 'eol' : 'filters';
  if (!entry) return { convert, blob, written: write };
  // `git add` leaves the line endings of a file alone when it is staged with
  // CRLF. hash-object does not look at the index.
  if (convert === 'eol' && before.includes('\r') && id(before) === entry.blob) return { convert: 'none', blob: id(text) };
  const was = convert === 'filters' ? [hashObject(git, root, name, before)] : [id(before), id(toLF(before))];
  return was.includes(entry.blob) ? { convert, blob, written: write } : null;
}

function writeBlob(git, root, name, text, convert) {
  return convert === 'filters'
    ? hashObject(git, root, name, text, { write: true })
    : hashObject(git, root, name, convert === 'eol' ? toLF(text) : text, { write: true, filters: false });
}

// Changes the index entry of this file, and nothing else in the index.
function writeIndex(git, root, name, mode, blob, remove) {
  git(root, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${name}`, ...(remove ? ['--force-remove', '--', remove] : [])]);
  // Without the file's times in the index, `git diff-files` lists it as changed.
  try { git(root, ['add', '--refresh', '--', name]); } catch {}
}

// Stages one edited file. `contents(before)` lists what the edit can have made
// of a file that held `before` (null: Git has no such file), or gives
// { skipped }. `source` is the old path of a file that was moved.
function stageEdit({ git, root, state, id, filters = true }, file, contents, beforeAdd, source) {
  const skip = (skipped) => ({ success: false, skipped });
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return skip(SKIPPED.notFile);

  const present = indexEntry(git, root, file);
  if (present && source) return skip(SKIPPED.existed);
  const entry = source ? indexEntry(git, root, source) : present;
  if (entry?.skipped) return skip(entry.skipped);
  if (source && !entry) return skip(SKIPPED.dirty);

  let name = present?.name;
  if (!name) {
    name = git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name', '--', file]).toString().split('\0')[0];
    if (!name) return skip(SKIPPED.ignored);
    if (headBlob(git, root, name)) return skip(SKIPPED.removed);
  }

  const before = entry && asCheckedOut(git, root, entry);
  const possible = contents(before);
  if (possible.skipped) return skip(possible.skipped);

  const text = fs.readFileSync(file, 'latin1');
  const onDisk = sha256(bytes(text));
  const note = readState(stateFile(path.join(state, 'formatted'), file));
  // format-code can have changed the file already. It says what it started from.
  const found = id && note.id === id ? [onDisk, note.from] : [onDisk];

  for (const expected of new Set(possible)) {
    const stored = store(git, root, entry, before, name, expected, text === expected);
    if (!stored || (stored.convert === 'filters' && !filters)) return skip(SKIPPED.converted);
    const { convert, blob } = stored;
    const same = (convert === 'eol' ? [expected, toLF(expected), toCRLF(expected)] : [expected]).map((t) => sha256(bytes(t)));
    const from = found.find((hash) => same.includes(hash))
      || (convert === 'filters' && hashObject(git, root, name, text) === blob && onDisk);
    if (!from) continue;

    const head = entry && headBlob(git, root, entry.name);
    const theirs = stagedByOthers(readState(stateFile(state, source || file)), entry, head);
    if (!stored.written) writeBlob(git, root, name, expected, convert);
    const lines = theirs && head ? changedLines(git, root, head, theirs, 'to') : null;
    if (theirs && !keepsLines(git, root, theirs, lines, blob)) return skip(SKIPPED.yours);
    const mode = entry?.mode ?? '100644';
    beforeAdd();
    writeIndex(git, root, name, mode, blob, source && entry.name);
    const record = { id, from, root, name, mode, blob, convert, head: source ? null : head, theirs, lines };
    writeState(stateFile(state, file), record);
    return { record };
  }
  return skip(entry && !source && (text === before || rawId(bytes(text), entry.blob.length) === entry.blob) ? SKIPPED.same : SKIPPED.dirty);
}

// Replaces the version this hook has just staged with the formatted one, when
// format-code made it from exactly that version. When format-code is not done
// yet, it does the same itself.
function stageFormatted({ git, root, state, id }, file, record, beforeAdd) {
  const note = readState(stateFile(path.join(state, 'formatted'), file));
  if (!id || note.id !== id || note.from !== record.from) return {};
  const text = note.to && fs.readFileSync(file, 'latin1');
  if (!text || sha256(bytes(text)) !== note.to) return {};
  const blob = writeBlob(git, root, record.name, text, record.convert);
  if (record.theirs && !keepsLines(git, root, record.theirs, record.lines, blob)) return { note: 'not the formatted version: the formatter changed lines you had staged yourself' };
  if (indexEntry(git, root, file)?.blob === record.blob) {
    beforeAdd();
    writeIndex(git, root, record.name, record.mode, blob);
    writeState(stateFile(state, file), { ...record, blob });
  }
  return { note: 'the formatted version' };
}

// Both steps for one file, with one allowance for a locked index.
function stage(context, tryOnce, file, { waitMs = LOCK_WAIT_MS, clock } = {}) {
  const { record, ...result } = retryWhileLocked(tryOnce, { waitMs, clock });
  if (!record) return result;
  const formatted = retryWhileLocked((beforeAdd) => stageFormatted(context, file, record, beforeAdd), { waitMs: waitMs - result.waitedMs, clock });
  return {
    ...result,
    waitedMs: result.waitedMs + formatted.waitedMs,
    note: formatted.success ? formatted.note : `not the formatted version: ${formatted.error}`,
  };
}

// ─── What an edit of Claude Code leaves in a file ────────────────────────────

function replaceText(text, from, to, all) {
  if (from === '') return text === '' ? to : null;
  const parts = text.split(from);
  return parts.length === 2 || (all && parts.length > 2) ? parts.join(to) : null;
}

// The hunks Claude Code reports, applied only where every old line matches. The
// edit tool can adapt what was asked for, such as the style of quotes.
function applyHunks(text, hunks) {
  const lines = text.split('\n');
  for (const { oldStart, lines: diff } of [...hunks].reverse()) {
    const side = (skip) => diff.filter((l) => l[0] !== skip && l[0] !== '\\').map((l) => utf8(l.slice(1)));
    const old = side('+');
    if (old.some((line, i) => lines[oldStart - 1 + i] !== line)) return null;
    lines.splice(oldStart - 1, old.length, ...side('-'));
  }
  return lines.join('\n');
}

function claudeEdit({ tool_name, tool_input: input, tool_response }) {
  const result = tool_response && typeof tool_response === 'object' ? tool_response : {};
  const original = typeof result.originalFile === 'string' ? utf8(result.originalFile) : null;
  // Claude Code reports the file with LF, and without a byte order mark.
  const plain = (text) => toLF(text).replace(/^\xef\xbb\xbf/, '');
  const wasOther = (before) => original !== null && plain(original) !== plain(before);
  if (tool_name === 'Write') {
    const content = [utf8(String(result.content ?? input.content ?? ''))];
    return (before) => {
      if (before === null) return result.type === 'create' ? content : { skipped: result.type ? SKIPPED.existed : SKIPPED.unknown };
      // The whole file is new text, so only the event says what was there before.
      if (original === null) return { skipped: result.type === 'create' ? SKIPPED.dirty : SKIPPED.unknown };
      return wasOther(before) ? { skipped: SKIPPED.dirty } : content;
    };
  }
  const from = utf8(String(result.oldString ?? input.old_string ?? '')), to = utf8(String(result.newString ?? input.new_string ?? ''));
  return (before) => {
    if (before === null) return from === '' ? [to] : { skipped: SKIPPED.existed };
    // Your change and the edit can add up to what the edit alone would give, as
    // when you had already replaced one of the words that it replaces.
    if (wasOther(before)) return { skipped: SKIPPED.dirty };
    // The tool reads and matches with LF, and writes the file's own line endings.
    const crlf = usesCRLF(before), text = crlf ? toLF(before) : before;
    const possible = [
      replaceText(text, from, to, result.replaceAll ?? input.replace_all),
      Array.isArray(result.structuredPatch) ? applyHunks(text, result.structuredPatch) : null,
    ];
    return possible.filter((t) => t !== null).map((t) => (crlf ? toCRLF(t) : t));
  };
}

function stageFile(filePath, contents, { state = STATE_DIR, id = null, ...options } = {}) {
  const context = { git: runGit, state, id };
  return stage(context, (beforeAdd) => {
    context.root = repositoryRoot(filePath);
    if (!context.root) return { success: false, skipped: 'not in git repo' };
    return stageEdit(context, filePath, contents, beforeAdd);
  }, filePath, options);
}

async function main(clock) {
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

    openState(STATE_DIR);
    const { success, skipped, error, attempts, note } = stageFile(absPath, claudeEdit(data), { clock, id: callId(data) });
    if (skipped) {
      log({ level: 'SKIP', reason: skipped, file: absPath, session_id });
    } else if (success) {
      log({ level: 'STAGED', file: absPath, tool: tool_name, attempts, note, session_id });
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
  module.exports = {
    LOCK_WAIT_MS, SKIPPED, asCheckedOut, bytes, callId, claudeEdit, gitEnv, headBlob, indexEntry, isLockHeld, log, main, openState,
    readState, repositoryRoot, sha256, stage, stageEdit, stageFile, stagedByOthers, stateFile, toCRLF, toLF, usesCRLF, utf8, writeState,
  };
}
