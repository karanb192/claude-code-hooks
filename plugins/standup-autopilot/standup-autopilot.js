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
 * later day has the final state. "Yesterday" means the most recent prior day
 * that has a ledger (looking back up to 7 days), so Monday pulls Friday and
 * days off are skipped naturally.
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
const { createHash } = require('crypto');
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
    const where = { cwd: (msg && msg.cwd) || '', at: (msg && msg.timestamp) || '' };
    const m = (msg && msg.message) || msg || {};
    const content = m.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        events.push({ kind: 'use', id: block.id || null, name: block.name, input: block.input || {}, ...where });
      } else if (block.type === 'tool_result') {
        const t = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => (c && c.text) || '').join(' ')
            : '';
        events.push({ kind: 'result', id: block.tool_use_id || null, is_error: !!block.is_error, text: t, ...where });
      }
    }
  }
  return events;
}

// Map of each tool_use to its own tool_result. A call without a result stays out:
// it was cut off, and the next result belongs to something else. Events without an
// id pair up only while a single call is waiting, because then there is no doubt.
function pairResults(events) {
  const byId = new Map();
  for (const ev of events) {
    if (ev.kind === 'result' && ev.id && !byId.has(ev.id)) byId.set(ev.id, ev);
  }
  const pairs = new Map();
  let waiting = [];
  for (const ev of events) {
    if (ev.kind === 'use' && ev.id) {
      if (byId.has(ev.id)) pairs.set(ev, byId.get(ev.id));
    } else if (ev.kind === 'use') {
      waiting.push(ev);
    } else if (!ev.id) {
      if (waiting.length === 1) pairs.set(waiting[0], ev);
      waiting = [];
    }
  }
  return pairs;
}

function commandOf(ev) {
  const cmd = ev.input && (ev.input.command || ev.input.cmd);
  return typeof cmd === 'string' ? cmd : '';
}

// Splits a command line into its simple commands. `op` is what joins one to the
// command before it, `text` is its source, and `core` is that without redirects.
// `bare` has a placeholder for every quoted text and heredoc, so that an argument is
// never read as shell.
const REDIRECT_RE = /(?<!\s)\s*(?:\b\d|&)?>{1,2}(?:&\d|\s*\S+)/g;

function shellSegments(command) {
  const held = [];
  const hold = (t) => `\0${held.push(t) - 1}\0`;
  const restore = (t) => {
    while (/\0\d+\0/.test(t)) t = t.replace(/\0(\d+)\0/g, (_, i) => held[i]);
    return t;
  };
  const bare = command
    .replace(/\0/g, '')
    .replace(/\\\r?\n/g, ' ')
    .replace(/(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]{0,1000})(\n[\s\S]*?(?:\n[ \t]*\2(?=[\s)]|$)|$))/g,
      (_, q, word, rest, body) => ` ${hold(`<<${word}${body}`)}${rest}`)
    .replace(/\\[\s\S]|'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(^|[\s;])#[^\n]*/g,
      (t, before) => (before === undefined ? hold(t) : before));

  const parts = bare.split(/(&&|\|\||\|&|[|;\n]|(?<![<>])&(?!>))/);
  const segments = [];
  let op = '';
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i].trim();
    if (text) {
      segments.push({ op, bare: text, text: restore(text), core: restore(text.replace(REDIRECT_RE, '').trim()) });
      op = '';
    }
    // In "a &&\n b" the line break only continues what && began.
    if (i + 1 < parts.length && (!op || op === '\n')) op = parts[i + 1];
  }
  if (op === '&') segments.push({ op, bare: '', text: '', core: '' });
  return segments;
}

// True when exit status 0 of the whole line proves that segment i ran and succeeded.
function statusCovers(segments, i) {
  return !!segments[i] && segments[i].op !== '||'
    && segments.slice(i + 1).every((s) => s.op === '&&')
    && !/^!|^(?:if|while|until)\b|`|(?<!^\w+=)\$\(/.test(segments[i].bare);
}

// True when the output passed through something that can drop the runner's verdict.
// The verdict comes last, so tail keeps it.
function outputFiltered(segments, i) {
  return segments.slice(i + 1).some((s) => s.op[0] === '|' && s.op !== '||' && !/^(?:tail|tee|cat)\b/.test(s.bare));
}

const isTestSegment = (s) => TEST_CMD_RE.test(s.text);
const OUTPUT_ONLY_RE = /^(?:tail|head|tee|cat|grep|egrep|rg|sed|awk|sort|uniq|wc|echo|printf|true|exit)\b/;

// What makes two calls the same command: the directory and the whole command line.
// How the output of a test run is shown ("2>&1 | tail -5") does not change the tests.
function commandKey(command, cwd) {
  let segments = shellSegments(command);
  let dir = cwd || '';
  const cd = segments.length > 1 && /^(?:&&|;|\n)$/.test(segments[1].op)
    && /^cd\s+(?:"([^"$`\\]+)"|'([^']+)'|([\w./@+-]+))$/.exec(segments[0].text);
  if (cd) {
    dir = path.resolve(dir || '/', cd[1] || cd[2] || cd[3]);
    segments = segments.slice(1);
  }
  const test = segments.findIndex(isTestSegment);
  if (test !== -1) {
    while (segments.length > test + 1 && OUTPUT_ONLY_RE.test(segments[segments.length - 1].bare)) segments.pop();
  }
  const text = segments
    .map((s, i) => `${i ? s.op : ''} ${(test === -1 ? s.text : s.core).replace(/\s+/g, ' ')}`.trim())
    .join(' ');
  return `${dir}\n${text}`;
}

const TEST_CMD_RE = /\b(npm (run )?test|npx (jest|vitest|mocha)|pytest|jest|vitest|go test|cargo test|mocha|node --test|rspec|phpunit)\b/i;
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

// Claude Code's own words for a call that never ran, or that the user stopped.
const DID_NOT_RUN_RE = /^\s*(?:<tool_use_error>|\[Request interrupted|\[?Tool call |The user doesn't want to|Permission (?:to|for) |This command requires approval|Claude requested permissions|(?:Hook )?PreToolUse:)/;
const IN_BACKGROUND_RE = /^\s*Command\b[^\n]{0,60}\bbackground/;
// A runner's own verdict that something failed, for output whose exit status says nothing.
const RUNNER_FAILED_RE = /^\s*(?:not ok\b(?!.*#\s*(?:TODO|SKIP)\b)|(?:--- )?FAIL\b|test result: FAILED|[#\u2139] fail [1-9])|\b[1-9]\d*\s+(?:failing|failed)\b(?!\s+to\b)/m;

// What one test run proves: 'fail', 'pass', 'unknown' (it ran, the outcome cannot be
// told), or null when it never ran.
function judgeTestRun(command, input, result, counts) {
  const text = result.text || '';
  if (result.is_error && DID_NOT_RUN_RE.test(text)) return null;
  if (input.run_in_background === true || IN_BACKGROUND_RE.test(text)) return 'unknown';
  if (counts && counts.failed > 0) return 'fail';
  const segments = shellSegments(command);
  const i = Math.max(0, segments.findIndex(isTestSegment));
  const filtered = outputFiltered(segments, i);
  // "npm test | grep failing" exits 1 when nothing failed.
  if (result.is_error) return filtered ? 'unknown' : 'fail';
  const scriptInQuotes = segments[i] && !TEST_CMD_RE.test(segments[i].bare) && /[|;\n`]|\$\(|(?<![&>])&(?![&>])/.test(segments[i].text);
  if (!scriptInQuotes && statusCovers(segments, i)) return 'pass';
  if (RUNNER_FAILED_RE.test(text)) return 'fail';
  return counts && counts.passed > 0 && !filtered ? 'pass' : 'unknown';
}

// gh prints the address of a new pull request alone on a line.
const PR_LINE_RE = /^[ \t]*https?:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/pull\/(\d+)[ \t]*$/gm;
// `gh pr create` or its alias `gh pr new`, run as a command: also after VAR=x, in ( )
// and in VAR=$( ).
const PR_CREATE_RE = /^(?:[({\s]|[A-Za-z_]\w*=\$\(|[A-Za-z_]\w*=(?!\$\()\S*\s)*(?:\S*\/)?gh\s+(?:(?:-R|--repo)[=\s]\s*\S+\s+)?pr\s+(?:(?:-R|--repo)[=\s]\s*\S+\s+)?(?:create|new)(?=[\s)]|$)/;
const PR_NOT_CREATED_RE = /^(?:.*\balready exists:|.*pull request create failed|.*no pull request was created|aborted:|Would have created a Pull Request)/m;
// gh's words for "created, but a label or reviewer could not be added".
const PR_CREATED_ANYWAY_RE = /^pull request update failed:/m;
const PR_TOOL_RE = /^mcp__.+__create_pull_request$/;

// The pull requests this one call created, as ['#12'], judged by its own result only.
// When the result leaves room for doubt, none.
function createdPrs(use, result) {
  const text = result.text || '';
  if (PR_TOOL_RE.test(use.name || '')) {
    if (result.is_error) return [];
    try {
      const pr = JSON.parse(text);
      const m = /\/pull\/(\d+)$/.exec(pr.html_url || pr.url || '');
      return m ? ['#' + m[1]] : [];
    } catch {
      return [];
    }
  }

  const command = commandOf(use);
  const segments = shellSegments(command);
  const creates = segments.filter((s) => PR_CREATE_RE.test(s.bare));
  if (!creates.length || creates.some((s) => /\s--(?:dry-run|help)\b/.test(s.bare))) return [];
  if (PR_NOT_CREATED_RE.test(text) || (result.is_error && !PR_CREATED_ANYWAY_RE.test(text))) return [];

  const first = segments.indexOf(creates[0]);
  const whole = segments.map((s) => s.op + s.bare).join(' ');
  // Another command in the same call can print the address of an older pull request.
  // That matters when the creation may have failed or its own output is not shown.
  const others = segments.some((s) => !creates.includes(s) && /(?:^|[\s(/])(?:gh|hub|curl)\s/.test(s.bare));
  const outputHidden = creates.some((s) => /=\$\(|(?:^|[^2])>(?!&)/.test(s.bare));
  const certain = statusCovers(segments, first);
  if (others && (!certain || outputHidden)) return [];
  // On failure gh names the existing pull request on the last of two lines, so a filter
  // on both streams can drop the line that says so.
  const errorsPiped = /2>&1\s*\||\|&/.test(whole);
  if (!certain && (outputFiltered(segments, first) || (errorsPiped && /\btail\s+(?:-n\s*)?-?1\b/.test(whole)))) return [];

  // Nobody can write the address of a pull request into the command that creates it.
  const found = new Map([...text.matchAll(PR_LINE_RE)]
    .map((m) => [m[0].trim(), '#' + m[1]])
    .filter(([url]) => !command.includes(url)));
  return found.size <= creates.length ? [...found.values()] : [];
}

function failingLine(t) {
  return `tests failing: ${t.command}${t.failed ? ` (${t.failed} failed)` : ''}`;
}

const isFailing = (t) => t.failed > 0 || !!t.exitError;

// Lets a later session's run of the same command replace this one on the day's card.
// Left out when redaction changed the command: the masked text can stand for several.
function storedKey(key) {
  return redactSecrets(key) === key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : undefined;
}

// Ledger records without this number come from versions that listed every test run and
// every PR that was mentioned.
const LEDGER_FORMAT = 2;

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

  const results = pairResults(toolEvents);
  const position = new Map(toolEvents.map((ev, i) => [ev, i]));
  const commands = new Map(); // result -> { key, order }
  const proven = new Set(); // results whose exit status 0 covers the whole command
  for (const [use, result] of results) {
    const command = commandOf(use);
    if (!command) continue;
    commands.set(result, { key: commandKey(command, use.cwd || ctx.cwd), order: position.get(result) });
    if (!result.is_error && !IN_BACKGROUND_RE.test(result.text) && statusCovers(shellSegments(command), 0)) proven.add(result);
  }

  // Tests: one entry per test command, holding its latest conclusive run.
  const runs = new Map(); // result -> run
  for (const [use, result] of results) {
    const command = commandOf(use);
    if (!TEST_CMD_RE.test(command)) continue;
    const counts = parseTestCounts(result.text);
    const state = judgeTestRun(command, use.input, result, counts);
    if (state) runs.set(result, { ...commands.get(result), command, state, counts, result });
  }
  const latest = new Map();
  for (const run of [...runs.values()].sort((x, y) => x.order - y.order)) {
    if (run.state !== 'unknown' || !latest.has(run.key)) latest.set(run.key, run);
  }
  for (const run of latest.values()) {
    const counts = run.state === 'unknown' ? null : run.counts;
    run.entry = {
      command: redactSecrets(run.command).slice(0, 120),
      exitError: run.state === 'fail' && (run.result.is_error || !(counts && counts.failed)),
      passed: counts ? counts.passed : null,
      failed: counts ? counts.failed : null,
    };
    if (run.state !== 'unknown') Object.assign(run.entry, { key: storedKey(run.key), at: run.result.at || undefined });
  }
  const tests = [...latest.values()].map((run) => run.entry);

  const prs = [...new Set([...results].flatMap(([use, result]) => createdPrs(use, result)))];

  // Blockers: unresolved errors: tool_results flagged is_error, or result
  // text with a STRONG error signature (error:/traceback/ENOENT/…) that was
  // NOT followed by a clean success later. Loose words like "failed" alone
  // don't qualify: they show up in ordinary file contents and prose.
  const errish = (ev) => ev.is_error || STRONG_ERROR_RE.test(ev.text || '');
  const blockers = [];
  for (let i = 0; i < toolEvents.length; i++) {
    const ev = toolEvents[i];
    if (ev.kind !== 'result' || !errish(ev)) continue;
    const run = runs.get(ev);
    if (run) {
      // The test's latest run decides, whatever words a passing run prints.
      const last = latest.get(run.key);
      if (last.state !== 'unknown' && run.order < last.order) continue;
      if (run.state === 'pass') continue;
      if (run.state === 'unknown' && !STRONG_ERROR_RE.test(ev.text || '')) continue;
    }
    const command = commands.get(ev);
    let resolvedLater = false;
    for (let j = i + 1; j < toolEvents.length && !resolvedLater; j++) {
      const later = toolEvents[j];
      if (later.kind !== 'result' || later.is_error) continue;
      const again = !run && command && commands.has(later) && commands.get(later).key === command.key;
      if (again && !errish(later) && proven.has(later)) resolvedLater = true;
      // Heuristic: any later clean result. A test result speaks only for its test.
      else if (!ERROR_RE.test(later.text || '') && (run || !runs.has(later))) resolvedLater = true;
    }
    if (resolvedLater) continue;
    const snippet = redactSecrets((ev.text || '').replace(/\s+/g, ' ').trim()).slice(0, 160);
    if (!snippet) continue;
    blockers.push(snippet);
    if (run && run.entry && run.entry.key) (run.entry.blockers ||= []).push(snippet);
  }
  // Any failing tests are blockers too.
  for (const t of tests) {
    if (!isFailing(t)) continue;
    blockers.push(failingLine(t));
    if (t.key) (t.blockers ||= []).push(failingLine(t));
  }
  // Dedup + cap.
  const blockerSet = [...new Set(blockers)].slice(0, 5);

  return {
    format: LEDGER_FORMAT,
    session_id: ctx.session_id || '',
    cwd: ctx.cwd || '',
    repo: ctx.cwd ? path.basename(ctx.cwd) : '',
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

// A record of an earlier version lists every test run, and its error lines do not say
// which command they came from. Keep the last run of each command, drop the blockers of
// the runs before it, and when a failed test passed later, drop the other error lines
// too: they may be that test's output. Its PR numbers can come from any text, so none
// is shown. The ledger file itself is never rewritten.
function readOldRecord(r) {
  const last = new Map();
  const replaced = new Set();
  let fixed = false;
  for (const t of r.tests || []) {
    const key = typeof t.command === 'string' ? commandKey(t.command, '') : t;
    const before = last.get(key);
    if (before && isFailing(before)) {
      replaced.add(failingLine(before));
      if (!isFailing(t)) fixed = true;
    }
    last.set(key, t);
  }
  const tests = [...last.values()];
  for (const t of tests) if (isFailing(t)) replaced.delete(failingLine(t));
  const blockers = (r.blockers || []).filter((b) =>
    (String(b).startsWith('tests failing: ') ? !replaced.has(b) : !fixed));
  return { ...r, prs: [], tests, blockers };
}

// Two sessions can run the same test command in the same directory and branch. The
// later run is the state of that test, so the earlier entry goes, with its blockers.
function dropReplacedTests(rows) {
  const keyOf = (r, t) => (t.key && t.at ? `${r.repo}\n${r.branch}\n${t.key}` : null);
  const newest = new Map();
  for (const r of rows) {
    for (const t of r.tests || []) {
      const key = keyOf(r, t);
      if (key && !(newest.get(key) > t.at)) newest.set(key, t.at);
    }
  }
  return rows.map((r) => {
    const gone = (r.tests || []).filter((t) => keyOf(r, t) && t.at < newest.get(keyOf(r, t)));
    if (!gone.length) return r;
    const lines = new Set(gone.flatMap((t) => t.blockers || []));
    return {
      ...r,
      tests: r.tests.filter((t) => !gone.includes(t)),
      blockers: (r.blockers || []).filter((b) => !lines.has(b)),
    };
  });
}

// One-line-per-repo standup summary from a day's rows.
function summarizeDay(allRows) {
  const rows = dropReplacedTests(allRows.map((r) => (r.format >= LEDGER_FORMAT ? r : readOldRecord(r))));
  const byRepo = new Map();
  for (const r of rows) {
    const key = r.repo || r.cwd || 'unknown';
    if (!byRepo.has(key)) byRepo.set(key, { repo: key, tasks: [], prs: new Set(), blockers: new Set(), tests: [], diffstat: '' });
    const g = byRepo.get(key);
    if (r.task) g.tasks.push(redactSecrets(r.task));
    if (r.diffstat) g.diffstat = r.diffstat; // latest snapshot wins
    (r.prs || []).forEach((p) => g.prs.add(p));
    (r.blockers || []).forEach((b) => g.blockers.add(redactSecrets(b)));
    (r.tests || []).forEach((t) => g.tests.push(t));
  }
  return [...byRepo.values()].map((g) => ({
    repo: g.repo,
    task: g.tasks[g.tasks.length - 1] || '',
    prs: [...g.prs],
    blockers: [...g.blockers],
    tests: testSummary(g.tests),
    diffstat: g.diffstat,
  }));
}

function renderCard(rows, date = today()) {
  const lines = [];
  lines.push('┌─────────────────────────────────────────────────────────┐');
  lines.push(`│  📋 STANDUP · ${date}${' '.repeat(Math.max(0, 42 - date.length))}│`);
  lines.push('└─────────────────────────────────────────────────────────┘');
  if (!rows.length) {
    lines.push('  (no sessions recorded): run /standup-autopilot:standup again after your next session.');
    return lines.join('\n');
  }
  const summary = summarizeDay(rows);
  lines.push('Yesterday:');
  for (const s of summary) {
    const bits = [];
    if (s.task) bits.push(s.task.slice(0, 80));
    if (s.prs.length) bits.push(`PR ${s.prs.join(', ')}`);
    if (s.tests) bits.push(s.tests);
    if (s.diffstat) bits.push(s.diffstat);
    lines.push(`  • [${s.repo}] ${bits.join(': ')}`);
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
function renderSlack(rows, date = today()) {
  const summary = summarizeDay(rows);
  const parts = [`*Standup: ${date}*`];
  const done = summary
    .filter((s) => s.task)
    .map((s) => {
      const extra = [s.prs.length ? `PR ${s.prs.join(', ')}` : '', s.tests].filter(Boolean).join(', ');
      return `• [${s.repo}] ${s.task.slice(0, 100)}${extra ? ` (${extra})` : ''}`;
    });
  if (done.length) parts.push('*Yesterday:*\n' + done.join('\n'));
  const blockers = summary.flatMap((s) => s.blockers.map((b) => `• [${s.repo}] ${b}`));
  parts.push(blockers.length ? '*Blocked:*\n' + blockers.join('\n') : '*Blocked:* none');
  return parts.join('\n');
}

// The SessionStart re-injection: yesterday's open threads, as additionalContext.
const MAX_INJECTED_BLOCKERS = 8;

function renderResumeContext(rows) {
  const summary = summarizeDay(rows);
  const blockers = summary.flatMap((s) => s.blockers.map((b) => `[${s.repo}] ${b}`));
  if (!blockers.length) return '';
  const lines = ['Unresolved blockers / open threads from your last standup session(s):'];
  blockers.slice(0, MAX_INJECTED_BLOCKERS).forEach((b) => lines.push(`- ${b}`));
  if (blockers.length > MAX_INJECTED_BLOCKERS) {
    lines.push(`- …and ${blockers.length - MAX_INJECTED_BLOCKERS} more (run \`node standup-autopilot.js --card\` for the full list)`);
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
  const git = gitContext(data.cwd);
  const digest = buildDigest(messages, {
    session_id: data.session_id,
    cwd: data.cwd,
    reason: data.reason,
    branch: git.branch,
    diffstat: git.diffstat,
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
  const card = '\n' + renderCard(rows, prevDate);
  // A ledger that could not be read, or holds nothing to show, must not use up the day.
  const usable = rows.some((r) => r.repo || r.cwd || r.task || (r.blockers || []).length);
  const showCard = usable && claimDailyCard(date);
  if (showCard) out.systemMessage = card;

  const additionalContext = renderResumeContext(rows);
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
// CLI: render a card for any day (default = most recent prior ledger).
// ─────────────────────────────────────────────────────────────────────────────

function runCli(argv) {
  // `--render` is an accepted alias for `--card` (matches the render line used by
  // the other six plugin skills).
  let idx = argv.indexOf('--card');
  if (idx === -1) idx = argv.indexOf('--render');
  const slack = argv.includes('--slack');
  let date = argv[idx + 1];
  // Strict YYYY-MM-DD only: the date lands in a filesystem path.
  if (!date || !DATE_RE.test(date)) date = findPreviousLedgerDate(today(), 30) || today();
  const rows = readLedger(date);
  process.stdout.write((slack ? renderSlack(rows, date) : renderCard(rows, date)) + '\n');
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
    renderCard,
    renderSlack,
    renderResumeContext,
    findPreviousLedgerDate,
    claimDailyCard,
    handleStopOrEnd,
    handleSessionStart,
    today,
    shiftDate,
    runCli,
    renderCli,
  };
}
