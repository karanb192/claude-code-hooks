#!/usr/bin/env node
/**
 * Standup Autopilot - SessionEnd + Stop + SessionStart Hook
 *
 * Turns what your agents ACTUALLY did into a standup, captured from session
 * transcripts (not commits/tickets, which miss uncommitted work, real test
 * exit codes, and unresolved errors) and rolled up cross-repo.
 *
 *   Stop / SessionEnd -> snapshot the latest outcome of the session (task
 *                   summary, git branch + diffstat, tests run + exit codes,
 *                   PRs, blockers) to ~/.claude/standup/<date>.jsonl. Both
 *                   events run the SAME idempotent upsert keyed by session_id,
 *                   so Stop keeps the digest fresh mid-session and SessionEnd
 *                   captures the final state: whichever fires last wins.
 *   SessionStart -> (matcher: startup) re-injects the PREVIOUS ledger day's
 *                   unresolved blockers/open threads back into the agent via
 *                   additionalContext, and on the first session of the day
 *                   shows you a standup-ready card via systemMessage.
 *
 * Ledger:   ~/.claude/standup/<YYYY-MM-DD>.jsonl  (append-only; one snapshot
 *           per line, deduped on read by session_id with last-write-wins, so
 *           concurrent sessions never clobber each other's digests)
 * Marker:   ~/.claude/standup/<YYYY-MM-DD>.card  (empty; that day's card has
 *           been shown)
 * Logs:     ~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl
 *
 * Dates are LOCAL calendar days (your standup is in your timezone, not UTC).
 * A session spanning midnight leaves a snapshot in both days' ledgers: the
 * later day has the final state. A session start looks at the most recent prior
 * day that has a ledger (looking back up to 7 days), so Monday pulls Friday and
 * days off are skipped naturally. A card asked for by hand starts at today.
 *
 * Secret hygiene: task summaries, test commands, and blocker snippets are
 * derived from transcript text; common credential shapes (ghp_/sk-/xox
 * tokens, AWS keys, JWTs, Authorization headers, --password style flags, key=value
 * secrets) are redacted before anything touches disk, and again when a ledger is
 * shown, because older ledgers were written with weaker rules. Everything is local: no network calls, ever.
 *
 * Render a standup card any time:   node standup-autopilot.js --card [YYYY-MM-DD]
 *
 * Install as a plugin:   /plugin install standup-autopilot@claude-code-hooks
 * (then /standup-autopilot:standup renders today's card on demand)
 *
 * Setup in .claude/settings.json:
 * {
 *   "hooks": {
 *     "Stop": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/standup-autopilot.js", "async": true }]
 *     }],
 *     "SessionEnd": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/standup-autopilot.js" }]
 *     }],
 *     "SessionStart": [{
 *       "matcher": "startup",
 *       "hooks": [{ "type": "command", "command": "node /path/to/standup-autopilot.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = () => process.env.HOME || process.env.USERPROFILE || require('os').homedir();
const STANDUP_DIR = () => path.join(HOME(), '.claude', 'standup');
const LOG_DIR = () => path.join(HOME(), '.claude', 'hooks-logs');

// Cost/latency discipline: never read more than this many bytes of a transcript.
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_TRANSCRIPT_LINES = 4000;
// Append-only ledgers grow with every Stop; never read more than the tail.
const MAX_LEDGER_BYTES = 5 * 1024 * 1024; // 5 MB
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// LOCAL calendar date: a standup day is the user's day, not UTC's.
function today(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Pure calendar-day arithmetic on a YYYY-MM-DD string (timezone-independent).
function shiftDate(dateStr, days) {
  const base = new Date(dateStr + 'T00:00:00Z');
  return new Date(base.getTime() + days * 86400000).toISOString().slice(0, 10);
}

function log(data) {
  try {
    const dir = LOG_DIR();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${today()}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'standup-autopilot', ...data }) + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Which repo a folder is in. This block is the same in context-hogs, dead-end-registry
// and standup-autopilot, so that each script still works as one copied file.
//
// It reads git's own files and never runs git: a repository's settings can make git
// start a program, and a hook has a time limit.
// ─────────────────────────────────────────────────────────────────────────────

// .git, commondir and gitdir files hold one path, and a config is small.
const MAX_GIT_FILE_BYTES = 64 * 1024;

/** The one spelling of a path, also when its last parts do not exist any more. */
function realPath(p) {
  const full = path.resolve(p);
  let tail = '';
  for (let dir = full; ; dir = path.dirname(dir)) {
    try { return path.join(fs.realpathSync.native(dir), tail); } catch {}
    if (path.dirname(dir) === dir) return full;
    tail = path.join(path.basename(dir), tail);
  }
}

/** Only an ordinary file is read: opening a named pipe would wait forever. */
function readGitFile(file) {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > MAX_GIT_FILE_BYTES) throw new Error('not a git file');
  return fs.readFileSync(file, 'utf8').trim();
}

/**
 * The git directory a .git entry leads to, or null. All worktrees of a repo share it.
 * linked: the entry is that of a linked worktree.
 */
function gitDirOf(dotGit) {
  try {
    let git = dotGit;
    let linked = false;
    if (!fs.statSync(dotGit).isDirectory()) {
      git = path.resolve(path.dirname(dotGit), /^gitdir:\s*(.+)$/m.exec(readGitFile(dotGit))[1]);
      linked = fs.existsSync(path.join(git, 'commondir'));
      if (linked) git = path.resolve(git, readGitFile(path.join(git, 'commondir')));
    }
    fs.lstatSync(path.join(git, 'HEAD')); // git does not accept one without it either
    return { git: realPath(git), linked };
  } catch {
    return null;
  }
}

/** The main checkout of a git directory: the folder around it, or for a submodule the one its config names. */
function mainCheckout(git) {
  const uses = (folder) => (gitDirOf(path.join(folder, '.git')) || {}).git === git;
  if (uses(path.dirname(git))) return path.dirname(git);
  try {
    const folder = realPath(path.resolve(git, /^\s*worktree\s*=\s*"?([^"\n]+)/m.exec(readGitFile(path.join(git, 'config')))[1].trim()));
    if (uses(folder)) return folder;
  } catch {}
  return null;
}

const userHome = () => realPath(process.env.HOME || process.env.USERPROFILE || require('os').homedir());

/**
 * The repo a folder is in, or null. A home folder kept in git is a repo for itself only:
 * the folders in it are projects of their own.
 *   git:  its git directory
 *   root: the folder that stands for the repo, the same from all its folders and worktrees
 *   top:  the checkout this folder is in
 */
function repoAt(folder) {
  const real = realPath(folder);
  for (let top = real; ; top = path.dirname(top)) {
    const found = gitDirOf(path.join(top, '.git'));
    if (found) {
      if (top !== real && top === userHome()) return null;
      const root = mainCheckout(found.git) || (found.linked ? found.git : top);
      return { git: found.git, root, top, folder, name: nameOf(root) };
    }
    if (path.dirname(top) === top) return null;
  }
}

/** A folder name for display. It is shown to the model too, so it cannot add lines. */
function nameOf(root) {
  return path.basename(root).replace(/(?<=.)\.git$/, '').replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * What a session's records belong to: the repo of the folder Claude is in. A folder in no
 * repo counts for the folder the session started in, and without that for itself.
 */
function projectOf(cwd, start) {
  const own = (folder) => ({ git: null, root: folder, top: realPath(folder), folder, name: nameOf(folder) });
  if (!cwd || typeof cwd !== 'string') return { git: null, root: cwd, top: cwd, folder: cwd, name: '' };
  return repoAt(cwd) || (start ? repoAt(start) || own(start) : own(cwd));
}

// ─────────────────────────────────────────────────────────────────────────────
// Transcript parsing (pure): extract standup-worthy signal from a session.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Read up to a bounded chunk of a JSONL transcript and return parsed message
 * objects. Time/size-bounded so hooks stay fast. Returns [] on any problem.
 */
function readTranscript(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
    const stat = fs.statSync(transcriptPath);
    let raw;
    if (stat.size > MAX_TRANSCRIPT_BYTES) {
      // Read only the tail so we still capture the most recent outcome.
      const fd = fs.openSync(transcriptPath, 'r');
      const buf = Buffer.alloc(MAX_TRANSCRIPT_BYTES);
      fs.readSync(fd, buf, 0, MAX_TRANSCRIPT_BYTES, stat.size - MAX_TRANSCRIPT_BYTES);
      fs.closeSync(fd);
      raw = buf.toString('utf-8');
      raw = raw.slice(raw.indexOf('\n') + 1); // drop partial first line
    } else {
      raw = fs.readFileSync(transcriptPath, 'utf-8');
    }
    const lines = raw.split('\n').filter(Boolean);
    const slice = lines.length > MAX_TRANSCRIPT_LINES ? lines.slice(-MAX_TRANSCRIPT_LINES) : lines;
    const out = [];
    for (const line of slice) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

// Flatten a message's textual content regardless of shape.
function messageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const m = msg.message || msg;
  const content = m.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c.text === 'string') return c.text;
        return '';
      })
      .join(' ');
  }
  if (typeof m.text === 'string') return m.text;
  return '';
}

function role(msg) {
  const m = (msg && msg.message) || msg || {};
  return m.role || msg.type || '';
}

// Redact common credential shapes before transcript-derived text hits disk.
// Conservative by design: better to mangle a fake token than persist a real one.
//
// Two lists. BASE_RES is frozen: what it hides stays hidden, whatever is added
// to EXTRA_RES. See redactSecrets for why that holds.
const BASE_RES = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, // GitHub tokens
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic-style keys
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, // JWTs
  /((?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|authorization|bearer)["']?\s*[=:]\s*)["']?[^\s"']{6,}/gi,
];

const SECRET_NAME = String.raw`(?:token|passw(?:or)?d|pwd|secret|(?:api|access|private)[-_]?key|credentials?|auth)`;
// One whole shell argument: quoted segments, escaped quotes and escaped spaces
// included. A quote that never closes runs to the end of the text.
const ARG = String.raw`(?:\\{1,8}"[\s\S]*?(?:\\{1,8}"|$)|\\{1,8}'[\s\S]*?(?:\\{1,8}'|$)|"(?:\\[\s\S]?|[^"\\])*"?|'[^']*'?|\\[\s\S]?|[^\s"'\\])+`;
// For values inside a quoted header, where the next quote ends the value.
const WORD = String.raw`(?:\\[\s\S]?|[^\s"'\\])+`;
const QUOTED_OR_WORD = String.raw`(?:"[^"]*"?|'[^']*'?|${WORD})`;

// Group 1 is what stays visible in front of the secret.
const EXTRA_RES = [
  // Earlier versions wrote "[REDACTED]" and could leave the rest of the secret
  // after it, with nothing to show where it ends, so all that follows goes.
  // New masks are lower case, so this never fires on them.
  /((?:[=:]|--?[\w-]{1,60})\s*[\\"']*)\[REDACTED\][\s\S]*/g,
  // Authorization header: the scheme and the credential after it.
  new RegExp(String.raw`(authorization[\\"']*\s*[=:]\s*[\\"']*)(?!\[redacted\]|[\\"'])${WORD}(?:\s+${QUOTED_OR_WORD})?`, 'gi'),
  // Bearer credential, but not the plain words "bearer token", "bearer auth".
  new RegExp(String.raw`\b(bearer\s+)(?!(?:tokens?|auth|authentication)[.,:;!?)]*(?:\s|$))${QUOTED_OR_WORD}`, 'gi'),
  // --password foo, --db-token=foo. A following --flag is not the value.
  new RegExp(String.raw`((?<![\w-])(?!--?author[=\s])--?[\w-]{0,40}?${SECRET_NAME}[\w-]{0,40}(?:=|\s+(?!--[a-z])))${ARG}`, 'gi'),
  // PASSWORD=foo, "token": "foo"
  new RegExp(String.raw`((?:${SECRET_NAME}|bearer)[\\"']*\s*[=:]+>?\s*)${ARG}`, 'gi'),
];

const MASK = '[redacted]';
const MAX_NESTED_MATCHES = 500;

// Marks what the frozen list hides, running it exactly as it always ran: one rule
// after the other, each on the last one's output. origin maps that output back to
// the characters of the text.
function markBase(text, hidden) {
  let cur = text;
  let origin = null;
  for (const re of BASE_RES) {
    const out = [];
    const from = [];
    let end = 0;
    const keep = (a, b) => {
      out.push(cur.slice(a, b));
      for (let i = a; i < b; i++) from.push(origin ? origin[i] : i);
    };
    for (const m of cur.matchAll(re)) {
      const secret = m.index + (m[1] || '').length;
      keep(end, secret);
      end = m.index + m[0].length;
      for (let i = secret; i < end; i++) {
        const at = origin ? origin[i] : i;
        if (at >= 0) hidden[at] = 1;
      }
      out.push('[REDACTED]');
      for (let i = 0; i < '[REDACTED]'.length; i++) from.push(-1);
    }
    if (!end) continue;
    keep(end, cur.length);
    cur = out.join('');
    origin = from;
  }
}

// Marks every match of the newer rules in the text itself. The search resumes at
// the start of each secret, not its end, so a match that runs over the name of the
// next secret cannot stop that one from being found.
function markExtra(text, hidden) {
  for (const re of EXTRA_RES) {
    let nested = 0;
    let done = 0;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      const secret = m.index + m[1].length;
      let end = m.index + m[0].length;
      if (m.index < done && ++nested > MAX_NESTED_MATCHES) end = text.length; // keeps the scan short
      hidden.fill(1, secret, end);
      done = Math.max(done, end);
      if (nested > MAX_NESTED_MATCHES) break;
      re.lastIndex = secret;
    }
  }
}

// Both lists read the original text and only ever mark characters as hidden, so no
// rule can undo or hide another's match. Running one list on the other's output
// would not do: a mask in the wrong place hides where a secret begins or ends.
function redactOnce(text) {
  const hidden = new Uint8Array(text.length);
  markBase(text, hidden);
  markExtra(text, hidden);
  let out = '';
  for (let i = 0; i < text.length;) {
    const start = i;
    const state = hidden[i];
    while (i < text.length && hidden[i] === state) i++;
    out += state ? MASK : text.slice(start, i);
  }
  return out;
}

// Repeats until nothing changes, so redacting stored text again cannot change it.
// The bound is a safety net: each pass only hides more, and two are nearly always enough.
function redactSecrets(text) {
  if (!text) return text;
  let out = redactOnce(text);
  for (let i = 0, prev = text; out !== prev && i < 10; i++) {
    prev = out;
    out = redactOnce(out);
  }
  return out;
}

// Pull tool_use / tool_result pairs out of the transcript for signal extraction.
function extractToolEvents(messages) {
  const events = [];
  for (const msg of messages) {
    const m = (msg && msg.message) || msg || {};
    const content = m.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        events.push({ kind: 'use', id: block.id || null, name: block.name, input: block.input || {} });
      } else if (block.type === 'tool_result') {
        const t = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => (c && c.text) || '').join(' ')
            : '';
        events.push({ kind: 'result', id: block.tool_use_id || null, is_error: !!block.is_error, text: t });
      }
    }
  }
  return events;
}

const TEST_CMD_RE = /\b(npm (run )?test|npx (jest|vitest|mocha)|pytest|jest|vitest|go test|cargo test|mocha|node --test|rspec|phpunit)\b/i;
const PR_URL_RE = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/g;
const PR_HASH_RE = /\bPR\s*#(\d+)\b/gi;
// Broad error-word match: used only to decide whether a LATER result looks
// clean enough to consider an earlier error resolved (conservative on purpose).
const ERROR_RE = /\b(error|failed|failure|exception|traceback|cannot|not found|ENOENT|refused|timed out|flaky)\b/i;
// Strict error match for FLAGGING blockers: an incidental "failed"/"cannot"
// in ordinary output (file contents, grep hits, prose) must not become a
// blocker unless the tool itself reported is_error.
const STRONG_ERROR_RE = /(?:error:|\bexception\b|\btraceback\b|panic:|fatal:|\bENOENT\b|\bEACCES\b|command not found|segmentation fault|\btimed out\b)/i;

// Parse a test result blob into { passed, failed } when possible.
// Handles: mocha/npm ("14 passing", "2 failing"), jest ("Tests: 5 passed"),
// pytest summary ("3 passed, 1 failed", "5 passed"), and go test
// (a bare "FAIL"/"ok" verdict when no numeric counts are present).
function parseTestCounts(text) {
  if (!text) return null;
  let passed = null;
  let failed = null;
  const passM = text.match(/(\d+)\s+(?:passing|passed)\b(?!\s+to\b)/i);
  if (passM) passed = parseInt(passM[1], 10);
  // "(?!\s+to\b)" keeps compile-error prose like "2 modules failed to
  // compile" from being counted as 2 failing tests.
  const failM = text.match(/(\d+)\s+(?:failing|failed)\b(?!\s+to\b)/i);
  if (failM) failed = parseInt(failM[1], 10);
  if (passed !== null || failed !== null) {
    return { passed: passed || 0, failed: failed || 0 };
  }
  // go test / generic: no numeric counts, but a clear verdict line.
  // "--- FAIL", "FAIL\tpkg", "ok  \tpkg": record pass/fail as a boolean-ish
  // signal (0/0 counts is uninformative, so encode the verdict instead).
  if (/^\s*(?:---\s*)?FAIL\b/im.test(text) || /\bFAIL\b/.test(text)) {
    return { passed: 0, failed: 1, verdict: 'fail' };
  }
  if (/^\s*ok\s/im.test(text) || /\bPASS\b/.test(text)) {
    return { passed: 1, failed: 0, verdict: 'pass' };
  }
  return null;
}

// A whole PR address on any host. A branch or path such as fix/pull/12 is none.
const PR_ADDRESS = String.raw`https?:\/\/([\w.:-]{1,255})\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/(\d{1,10})`;
const PR_ADDRESS_RE = new RegExp(`^${PR_ADDRESS}\\/?$`);
const PR_ADDRESS_IN_TEXT_RE = new RegExp(`${PR_ADDRESS}(?![\\w-])`, 'g');
// A create prints a line or two, and returns little more than the PR it made. What
// is longer than this is not read, and lists nothing.
const MAX_CREATE_OUTPUT = 256 * 1024;

const prNumber = (match) => (match && match[1] === 'github.com' ? match[2] : '');
// One command and nothing else: no list, pipe, redirect, substitution or second line.
const PLAIN_CREATE_RE = /^[ \t]*gh[ \t]+pr[ \t]+(?:create|new)(?![\w-])(?!.*\$\()[^;&|<>`\r\n]*$/;
const MCP_CREATE_RE = /^mcp__[\w-]{0,128}github[\w-]{0,128}__create_pull_request$/i;
// With is_error false, any of these still means the call did not finish with exit zero.
const NOT_EXIT_ZERO = ['interrupted', 'backgroundTaskId', 'timedOutAfterMs', 'returnCodeInterpretation', 'exitMeaning', 'hiddenRunFailure'];

const numberOfAddress = (text) => (typeof text === 'string' && text.length <= MAX_CREATE_OUTPUT ? prNumber(PR_ADDRESS_RE.exec(text.trim())) : '');

// Adds the PR numbers an object gives in its own fields. Its title and body are free text.
function addNumbersOf(pr, found) {
  if (!pr || typeof pr !== 'object') return;
  if (Number.isInteger(pr.number)) found.add(String(pr.number));
  for (const address of [pr.html_url, pr.url]) {
    const number = numberOfAddress(address);
    if (number) found.add(number);
  }
}

const theOnly = (found) => (found.size === 1 ? found.values().next().value : '');

// Claude Code records what a gh command did, wherever in the command line it stood.
// Returns the PR it created, '' when it did something else, null without a record.
// The field is not documented, so any shape but the one seen counts as no record.
function recordedCreate({ details }) {
  const pr = details && details.gitOperation && details.gitOperation.pr;
  if (!pr || typeof pr.action !== 'string' || !pr.action) return null;
  if (pr.action !== 'created') return '';
  const found = new Set();
  addNumbersOf(pr, found);
  return theOnly(found) || null;
}

function printedPr(results) {
  let only = null;
  for (const { block, texts, details } of results) {
    if (block.is_error !== false || NOT_EXIT_ZERO.some((field) => details && details[field])) return '';
    const shown = texts.join(' ');
    let inShown = false;
    for (const output of [shown, details && details.stdout, details && details.stderr]) {
      if (typeof output !== 'string') continue;
      if (output.length > MAX_CREATE_OUTPUT || /already exists/i.test(output)) return '';
      for (const match of output.matchAll(PR_ADDRESS_IN_TEXT_RE)) {
        if (only && match[0] !== only[0]) return '';
        only = match;
        if (output === shown) inShown = true;
      }
    }
    if (!inShown) return '';
  }
  return prNumber(only);
}

function returnedPr(results) {
  const found = new Set();
  for (const { block, texts, structured } of results) {
    if (block.is_error) return '';
    addNumbersOf(structured, found);
    if (texts.length === 1 && numberOfAddress(texts[0])) found.add(numberOfAddress(texts[0]));
    for (const text of texts) {
      if (text.length > MAX_CREATE_OUTPUT) return '';
      try { addNumbersOf(JSON.parse(text), found); } catch {}
      if (found.size > 1) return '';
    }
  }
  return theOnly(found);
}

/**
 * PRs this session created, as '#12'. A call's own record decides when it has one.
 * Without it, only a plain gh pr create or a GitHub MCP create counts, and only for
 * the one PR it reports. A call can be written several times; copies must agree.
 */
function createdPrs(messages) {
  const calls = new Map();
  for (const msg of messages) {
    const content = ((msg && msg.message) || msg || {}).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || (block.type !== 'tool_use' && block.type !== 'tool_result')) continue;
      const key = (block.type === 'tool_use' ? block.id : block.tool_use_id) || block;
      if (!calls.has(key)) calls.set(key, { uses: [], results: [] });
      if (block.type === 'tool_use') {
        calls.get(key).uses.push(block);
      } else {
        const texts = (Array.isArray(block.content) ? block.content.map((c) => c && c.text) : [block.content]).filter((t) => typeof t === 'string');
        calls.get(key).results.push({ block, texts, details: msg.toolUseResult, structured: msg.mcpMeta && msg.mcpMeta.structuredContent });
      }
    }
  }
  const created = new Set();
  for (const { uses, results } of calls.values()) {
    const records = results.map(recordedCreate).filter((pr) => pr !== null);
    const command = (use) => use.input && use.input.command;
    if (records.length) {
      created.add('#' + theOnly(new Set(records)));
    } else if (uses.length && results.length && uses.every((u) => u.name === uses[0].name && command(u) === command(uses[0]))) {
      if (uses[0].name === 'Bash' && PLAIN_CREATE_RE.test(command(uses[0]))) created.add('#' + printedPr(results));
      if (MCP_CREATE_RE.test(uses[0].name)) created.add('#' + returnedPr(results));
    }
  }
  return created;
}

function listPrs(messages, toolEvents) {
  // Scan all text for PR urls / #numbers, then keep the ones created here.
  const prSet = new Set();
  const allText = messages.map(messageText).join('\n') + '\n' +
    toolEvents.filter((e) => e.kind === 'result').map((e) => e.text).join('\n');
  let m;
  PR_URL_RE.lastIndex = 0;
  while ((m = PR_URL_RE.exec(allText))) prSet.add('#' + m[1]);
  PR_HASH_RE.lastIndex = 0;
  while ((m = PR_HASH_RE.exec(allText))) prSet.add('#' + m[1]);
  const created = createdPrs(messages);
  return [...prSet].filter((n) => created.has(n));
}

/**
 * Given transcript messages + the hook input, build the per-session digest.
 * Pure: no I/O. This is the heart of the hook.
 */
function buildDigest(messages, ctx = {}) {
  const toolEvents = extractToolEvents(messages);

  // Task summary: last substantive assistant text, trimmed to one line.
  let taskSummary = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (role(messages[i]) === 'assistant') {
      const t = messageText(messages[i]).replace(/\s+/g, ' ').trim();
      if (t && t.length > 12) { taskSummary = t; break; }
    }
  }
  // Fallback: first user prompt (the ask).
  if (!taskSummary) {
    for (const msg of messages) {
      if (role(msg) === 'user') {
        const t = messageText(msg).replace(/\s+/g, ' ').trim();
        if (t) { taskSummary = t; break; }
      }
    }
  }
  taskSummary = redactSecrets(taskSummary).slice(0, 240);

  // Tests: find bash tool_use running tests, pair with the matching result -
  // by tool_use_id when present (parallel tool calls interleave results),
  // falling back to the next result in sequence.
  const tests = [];
  for (let i = 0; i < toolEvents.length; i++) {
    const ev = toolEvents[i];
    if (ev.kind !== 'use') continue;
    const cmd = ev.input && (ev.input.command || ev.input.cmd || '');
    if (typeof cmd !== 'string' || !TEST_CMD_RE.test(cmd)) continue;
    let resultText = '';
    let isError = false;
    let paired = false;
    if (ev.id) {
      for (const r of toolEvents) {
        if (r.kind === 'result' && r.id && r.id === ev.id) {
          resultText = r.text || '';
          isError = r.is_error;
          paired = true;
          break;
        }
      }
    }
    if (!paired) {
      for (let j = i + 1; j < toolEvents.length; j++) {
        if (toolEvents[j].kind === 'result') {
          resultText = toolEvents[j].text || '';
          isError = toolEvents[j].is_error;
          break;
        }
      }
    }
    const counts = parseTestCounts(resultText);
    tests.push({
      command: redactSecrets(cmd).slice(0, 120),
      exitError: isError,
      passed: counts ? counts.passed : null,
      failed: counts ? counts.failed : null,
    });
  }

  // The PR list is never worth losing the rest of the digest for.
  let prs = [];
  try {
    prs = listPrs(messages, toolEvents);
  } catch {
    if (ctx.onError) ctx.onError('PR list not built');
  }

  // Blockers: unresolved errors: tool_results flagged is_error, or result
  // text with a STRONG error signature (error:/traceback/ENOENT/…) that was
  // NOT followed by a clean success later. Loose words like "failed" alone
  // don't qualify: they show up in ordinary file contents and prose.
  const blockers = [];
  for (let i = 0; i < toolEvents.length; i++) {
    const ev = toolEvents[i];
    if (ev.kind !== 'result') continue;
    const errish = ev.is_error || STRONG_ERROR_RE.test(ev.text || '');
    if (!errish) continue;
    // Consider it resolved if a later result in the same session succeeded
    // for a similar action (heuristic: any later non-error result).
    let resolvedLater = false;
    for (let j = i + 1; j < toolEvents.length; j++) {
      if (toolEvents[j].kind === 'result' && !toolEvents[j].is_error && !ERROR_RE.test(toolEvents[j].text || '')) {
        resolvedLater = true;
        break;
      }
    }
    if (resolvedLater) continue;
    const snippet = redactSecrets((ev.text || '').replace(/\s+/g, ' ').trim()).slice(0, 160);
    if (snippet) blockers.push(snippet);
  }
  // Any failing tests are blockers too.
  for (const t of tests) {
    if ((t.failed && t.failed > 0) || t.exitError) {
      blockers.push(`tests failing: ${t.command}${t.failed ? ` (${t.failed} failed)` : ''}`);
    }
  }
  // Dedup + cap.
  const blockerSet = [...new Set(blockers)].slice(0, 5);

  return {
    session_id: ctx.session_id || '',
    cwd: ctx.cwd || '',
    repo: ctx.repo || (ctx.cwd ? path.basename(ctx.cwd) : ''),
    root: ctx.root || '', // two repos can have one name
    branch: ctx.branch || '',
    diffstat: ctx.diffstat || '',
    task: taskSummary,
    tests,
    prs,
    blockers: blockerSet,
    reason: ctx.reason || '',
    updated_at: new Date().toISOString(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Git context: branch + diffstat for the digest. execFileSync only (no shell
// interpolation), timeboxed, and silently tolerant of non-git / missing cwds.
// ─────────────────────────────────────────────────────────────────────────────

function gitContext(cwd) {
  const out = { branch: '', diffstat: '' };
  if (!cwd || typeof cwd !== 'string') return out;
  const opts = { cwd, timeout: 1500, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    out.branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts).trim();
  } catch {
    return out; // not a git repo, git missing, or cwd gone: all fine
  }
  try {
    // Staged + unstaged vs HEAD, e.g. "3 files changed, 42 insertions(+)".
    out.diffstat = execFileSync('git', ['diff', 'HEAD', '--shortstat'], opts).trim().slice(0, 120);
  } catch {}
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger (JSONL, upsert-per-session-per-day)
//
// Writes are APPEND-ONLY: a read-filter-rewrite upsert is a read-modify-write
// race: two sessions hitting Stop/SessionEnd at the same moment would clobber
// each other's digests. appendFileSync of a single line is atomic enough
// (O_APPEND), and readLedger dedupes by session_id with last-write-wins, which
// gives identical upsert semantics without the lost-update window.
// ─────────────────────────────────────────────────────────────────────────────

function ledgerPath(date = today()) {
  return path.join(STANDUP_DIR(), `${date}.jsonl`);
}

function readLedger(date = today()) {
  try {
    const file = ledgerPath(date);
    if (!fs.existsSync(file)) return [];
    const stat = fs.statSync(file);
    let raw;
    if (stat.size > MAX_LEDGER_BYTES) {
      // Tail read: newest snapshots win anyway, so dropping the oldest is safe.
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(MAX_LEDGER_BYTES);
      fs.readSync(fd, buf, 0, MAX_LEDGER_BYTES, stat.size - MAX_LEDGER_BYTES);
      fs.closeSync(fd);
      raw = buf.toString('utf-8');
      raw = raw.slice(raw.indexOf('\n') + 1); // drop partial first line
    } else {
      raw = fs.readFileSync(file, 'utf-8');
    }
    const bySession = new Map();
    let anon = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const key = row.session_id || `__anon_${anon++}`;
      bySession.delete(key); // re-insert so row order follows last write
      bySession.set(key, row);
    }
    return [...bySession.values()];
  } catch {
    return [];
  }
}

// Upsert a digest keyed by session_id: append a fresh snapshot line; the
// latest one wins at read time. Safe under concurrent sessions.
function upsertLedger(digest, date = today()) {
  try {
    const dir = STANDUP_DIR();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(ledgerPath(date), JSON.stringify(digest) + '\n');
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering: the screenshot-able standup card + the blocker re-injection text.
// ─────────────────────────────────────────────────────────────────────────────

function testSummary(tests) {
  if (!tests || !tests.length) return '';
  let passed = 0;
  let total = 0;
  let anyFail = false;
  for (const t of tests) {
    if (t.passed != null) { passed += t.passed; total += t.passed; }
    if (t.failed != null) { total += t.failed; if (t.failed > 0) anyFail = true; }
    if (t.exitError) anyFail = true;
  }
  if (total === 0) return anyFail ? 'tests failed' : 'tests run';
  return `tests ${passed}/${total}${anyFail ? ' (failing)' : ''}`;
}

/**
 * Which repo a row is about. Rows of earlier versions have the folder the session ended
 * in as their repo, which can be a subfolder or a worktree: their cwd tells the repo.
 */
function repoOfRow(r) {
  const [root, cwd] = [r.root, r.cwd].map((folder) => (typeof folder === 'string' ? folder : ''));
  if (root) return { root, name: r.repo || nameOf(root) };
  return (cwd && repoAt(cwd)) || { root: cwd, name: r.repo || cwd || 'unknown' };
}

// Repos with one name are told apart by the folders above them: work/api, oss/api.
function repoLabel(group, groups) {
  const tail = (g, parts) => g.root.split(/[\\/]/).filter(Boolean).slice(-parts).join('/').replace(/[\x00-\x1f\x7f]/g, '');
  const twins = groups.filter((g) => g !== group && g.repo === group.repo && g.root !== group.root);
  if (!twins.length || !group.root) return group.repo;
  let parts = 2;
  while (parts < group.root.length && twins.some((g) => tail(g, parts) === tail(group, parts))) parts++;
  return tail(group, parts);
}

// One-line-per-repo standup summary from a day's rows.
function summarizeDay(rows) {
  const byRepo = new Map();
  for (const r of rows) {
    const { root, name } = repoOfRow(r);
    const key = root || name;
    if (!byRepo.has(key)) byRepo.set(key, { repo: name, root, tasks: [], prs: new Set(), blockers: new Set(), tests: [], diffstat: '' });
    const g = byRepo.get(key);
    if (r.task) g.tasks.push(redactSecrets(r.task));
    if (r.diffstat) g.diffstat = r.diffstat; // latest snapshot wins
    (r.prs || []).forEach((p) => g.prs.add(p));
    (r.blockers || []).forEach((b) => g.blockers.add(redactSecrets(b)));
    (r.tests || []).forEach((t) => g.tests.push(t));
  }
  return [...byRepo.values()].map((g, _, groups) => ({
    repo: repoLabel(g, groups),
    task: g.tasks[g.tasks.length - 1] || '',
    tasks: g.tasks,
    prs: [...g.prs],
    blockers: [...g.blockers],
    tests: testSummary(g.tests),
    diffstat: g.diffstat,
  }));
}

// Whether a session, or a repo's day, has something to report. This decides which day a
// card asked for by hand shows and which repos Slack lists, so neither can miss the other.
// A diffstat alone is no work: it is there whenever the tree was dirty.
const hasWork = (s) => [s.task, s.prs, s.tests, s.blockers].some((v) => v && v.length);

function dayHeading(date, now) {
  if (date === now) return 'Today:';
  return date === shiftDate(now, -1) ? 'Yesterday:' : `${date}:`;
}

const taskText = (task, width) =>
  task.slice(0, width).replace(/\p{Cc}/gu, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));

// Several sessions in one repo: a line for each task, oldest first, the newest kept.
const MAX_TASK_LINES = 8;

function taskLines(tasks, width) {
  const lines = tasks.slice(-MAX_TASK_LINES).map((task) => taskText(task, width));
  if (tasks.length > lines.length) lines.unshift(`…and ${tasks.length - lines.length} earlier`);
  return lines;
}

function renderCard(rows, date = today(), now = today()) {
  const lines = [];
  lines.push('┌─────────────────────────────────────────────────────────┐');
  lines.push(`│  📋 STANDUP · ${date}${' '.repeat(Math.max(0, 42 - date.length))}│`);
  lines.push('└─────────────────────────────────────────────────────────┘');
  if (!rows.length) {
    lines.push('  (no sessions recorded): run /standup-autopilot:standup again after your next session.');
    return lines.join('\n');
  }
  const summary = summarizeDay(rows);
  lines.push(dayHeading(date, now));
  for (const s of summary) {
    const several = s.tasks.length > 1;
    const bits = [];
    if (s.task && !several) bits.push(taskText(s.task, 80));
    if (s.prs.length) bits.push(`PR ${s.prs.join(', ')}`);
    if (s.tests) bits.push(s.tests);
    if (s.diffstat) bits.push(s.diffstat);
    lines.push(`  • [${s.repo}] ${bits.join(': ')}`);
    if (several) lines.push(...taskLines(s.tasks, 80).map((t) => `      - ${t}`));
  }
  const allBlockers = summary.flatMap((s) => s.blockers.map((b) => ({ repo: s.repo, b })));
  if (allBlockers.length) {
    lines.push('Blocked on:');
    for (const { repo, b } of allBlockers.slice(0, 8)) {
      lines.push(`  ⚠ [${repo}] ${b}`);
    }
  } else {
    lines.push('Blocked on: nothing 🎉');
  }
  return lines.join('\n');
}

// Slack-friendly plain text (for the optional CLI post / clipboard).
function renderSlack(rows, date = today(), now = today()) {
  const summary = summarizeDay(rows);
  const parts = [`*Standup: ${date}*`];
  const done = summary
    .filter(hasWork)
    .map((s) => {
      const extra = [s.prs.length ? `PR ${s.prs.join(', ')}` : '', s.tests].filter(Boolean).join(', ');
      const several = s.tasks.length > 1;
      const line = [`• [${s.repo}]`, several ? '' : taskText(s.task, 100), extra && `(${extra})`].filter(Boolean).join(' ');
      return several ? [line, ...taskLines(s.tasks, 100).map((t) => `    - ${t}`)].join('\n') : line;
    });
  if (done.length) parts.push(`*${dayHeading(date, now)}*\n` + done.join('\n'));
  const blockers = summary.flatMap((s) => s.blockers.map((b) => `• [${s.repo}] ${b}`));
  parts.push(blockers.length ? '*Blocked:*\n' + blockers.join('\n') : '*Blocked:* none');
  return parts.join('\n');
}

// The SessionStart re-injection: yesterday's open threads, as additionalContext.
const MAX_INJECTED_BLOCKERS = 8;

function renderResumeContext(rows, date = today()) {
  const summary = summarizeDay(rows);
  const blockers = summary.flatMap((s) => s.blockers.map((b) => `[${s.repo}] ${b}`));
  if (!blockers.length) return '';
  const lines = ['Unresolved blockers / open threads from your last standup session(s):'];
  blockers.slice(0, MAX_INJECTED_BLOCKERS).forEach((b) => lines.push(`- ${b}`));
  if (blockers.length > MAX_INJECTED_BLOCKERS) {
    lines.push(`- …and ${blockers.length - MAX_INJECTED_BLOCKERS} more (run \`node "${__filename}" --render ${date} --slack\` for the full list)`);
  }
  lines.push('If any of these are still relevant to the current work, consider resuming them.');
  return lines.join('\n');
}

// Most recent prior LOCAL day that has a ledger, searching back up to
// `lookback` days: so a Monday standup naturally pulls Friday's ledger.
function findPreviousLedgerDate(fromDate = today(), lookback = 7) {
  for (let i = 1; i <= lookback; i++) {
    const ds = shiftDate(fromDate, -i);
    if (fs.existsSync(ledgerPath(ds))) return ds;
  }
  return null;
}

// The day a card asked for by hand shows: the most recent one with work in it, today
// included. A session closed without a prompt is recorded too, and must not hide the
// day before it, so a day of only those is used when there is nothing else.
function findLatestDay(now, lookback = 30) {
  let blank = null;
  for (let i = 0; i <= lookback; i++) {
    const date = shiftDate(now, -i);
    const rows = readLedger(date);
    if (rows.some(hasWork)) return { date, rows };
    if (rows.length && !blank) blank = { date, rows };
  }
  return blank || { date: now, rows: [] };
}

// True for one caller per day. Today's ledger cannot answer this: it stays empty
// until a session finishes a turn, and work past midnight fills it before morning.
function claimDailyCard(date = today()) {
  try {
    fs.writeFileSync(path.join(STANDUP_DIR(), `${date}.card`), '', { flag: 'wx' });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    log({ level: 'ERROR', event: 'SessionStart', error: `card marker not created: ${e.message}` });
    return true; // a repeated card beats none
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handleStopOrEnd(data) {
  const messages = readTranscript(data.transcript_path);
  const project = projectOf(data.cwd, process.env.CLAUDE_PROJECT_DIR);
  const git = gitContext(project.folder); // where the repo was found
  const digest = buildDigest(messages, {
    session_id: data.session_id,
    cwd: data.cwd,
    repo: project.name,
    root: project.root,
    reason: data.reason,
    branch: git.branch,
    diffstat: git.diffstat,
    onError: (error) => log({ level: 'ERROR', event: data.hook_event_name, error }),
  });
  const ok = upsertLedger(digest);
  log({
    event: data.hook_event_name,
    session_id: data.session_id,
    repo: digest.repo,
    tests: digest.tests.length,
    prs: digest.prs.length,
    blockers: digest.blockers.length,
    persisted: ok,
  });
  return '{}';
}

function handleSessionStart(data) {
  const date = today(); // read once: this start may cross midnight
  const prevDate = findPreviousLedgerDate(date);
  if (!prevDate) {
    log({ event: 'SessionStart', session_id: data.session_id, injected: false });
    return '{}';
  }
  const rows = readLedger(prevDate);

  const out = {};

  // systemMessage is the only output the user sees here: Claude Code hides the
  // stderr of a hook that exits 0. The leading newline keeps the box off the
  // "SessionStart:startup says:" line.
  const card = '\n' + renderCard(rows, prevDate, date);
  // A ledger that could not be read, or holds nothing to show, must not use up the day.
  const usable = rows.some((r) => r.repo || r.cwd || r.task || (r.blockers || []).length);
  const showCard = usable && claimDailyCard(date);
  if (showCard) out.systemMessage = card;

  const additionalContext = renderResumeContext(rows, prevDate);
  if (additionalContext) {
    out.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext };
  }
  log({
    event: 'SessionStart',
    session_id: data.session_id,
    from: prevDate,
    injected: !!additionalContext,
    card: showCard,
    ...(usable ? {} : { unusableLedger: true }),
  });
  return JSON.stringify(out);
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI: render a card for any day (default = the most recent with sessions).
// ─────────────────────────────────────────────────────────────────────────────

function runCli(argv) {
  // `--render` is an accepted alias for `--card` (matches the render line used by
  // the other six plugin skills).
  let idx = argv.indexOf('--card');
  if (idx === -1) idx = argv.indexOf('--render');
  const slack = argv.includes('--slack');
  const now = today(); // read once: this run may cross midnight
  const asked = argv[idx + 1];
  // Strict YYYY-MM-DD only: the date lands in a filesystem path.
  const { date, rows } = asked && DATE_RE.test(asked) ? { date: asked, rows: readLedger(asked) } : findLatestDay(now);
  process.stdout.write((slack ? renderSlack : renderCard)(rows, date, now) + '\n');
}

// On-demand standup card for the plugin skill (`node standup-autopilot.js --card`).
// Prints the same card the SessionStart hook shows, straight to stdout, so you
// never have to wait for a session boundary. Never throws: on any failure it
// degrades to a friendly empty-state card (plain text, never a hook JSON envelope).
function renderCli() {
  try {
    runCli(process.argv.slice(2));
  } catch {
    try { process.stdout.write(renderCard([], today()) + '\n'); } catch {}
  }
}

// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    log({ level: 'ERROR', error: 'bad input' });
    return console.log('{}');
  }

  try {
    const event = data && data.hook_event_name;
    if (event === 'SessionStart') {
      return console.log(handleSessionStart(data));
    }
    if (event === 'Stop' || event === 'SessionEnd') {
      return console.log(handleStopOrEnd(data));
    }
    // Unknown/unregistered event → no-op.
    console.log('{}');
  } catch (e) {
    log({ level: 'ERROR', error: e && e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  if (process.argv.includes('--card') || process.argv.includes('--render')) {
    renderCli();
  } else {
    main();
  }
} else {
  module.exports = {
    readTranscript,
    messageText,
    role,
    extractToolEvents,
    parseTestCounts,
    redactSecrets,
    gitContext,
    buildDigest,
    readLedger,
    upsertLedger,
    ledgerPath,
    testSummary,
    summarizeDay,
    repoAt,
    projectOf,
    renderCard,
    renderSlack,
    renderResumeContext,
    findPreviousLedgerDate,
    findLatestDay,
    claimDailyCard,
    handleStopOrEnd,
    handleSessionStart,
    today,
    shiftDate,
    runCli,
    renderCli,
  };
}
