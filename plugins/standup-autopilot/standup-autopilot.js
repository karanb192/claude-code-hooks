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

// The conversation itself. Claude Code writes each call once in an `assistant` row and
// its result once in a `user` row, with the directory, branch and time. Other rows can
// repeat both later on (`api-request-blob` holds what was sent to the model), and a
// repeated failure would look like a new one.
const isConversationRow = (msg) => !!msg && (msg.type === 'assistant' || msg.type === 'user');

// Pull tool_use / tool_result pairs out of the transcript for signal extraction.
function extractToolEvents(messages) {
  const events = [];
  for (const msg of messages) {
    const m = (msg && msg.message) || msg || {};
    const content = m.content;
    if (!isConversationRow(msg) || !Array.isArray(content)) continue;
    const where = { cwd: msg.cwd || '', at: msg.timestamp || '', branch: msg.gitBranch };
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use' && msg.type === 'assistant') {
        events.push({ kind: 'use', id: block.id || null, name: block.name, input: block.input || {}, ...where });
      } else if (block.type === 'tool_result' && msg.type === 'user') {
        const t = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => (c && c.text) || '').join(' ')
            : '';
        const refused = !!(msg.permissionDecision && msg.permissionDecision.decision === 'reject')
          || !!(msg.toolUseResult && msg.toolUseResult.interrupted === true);
        events.push({ kind: 'result', id: block.tool_use_id || null, is_error: !!block.is_error, text: t, refused, ...where });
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
      byId.delete(ev.id); // one call has one result, also when its row is there twice
    } else if (ev.kind === 'use') {
      waiting.push(ev);
    } else if (!ev.id) {
      if (waiting.length === 1) pairs.set(waiting[0], ev);
      waiting = [];
    }
  }
  return pairs;
}

// Claude Code's shell tools. Another tool can have a `command` field of its own, and what
// it returns says nothing about a shell command.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

function commandOf(ev) {
  if (!SHELL_TOOLS.has(ev.name)) return '';
  const cmd = ev.input && (ev.input.command || ev.input.cmd);
  return typeof cmd === 'string' ? cmd : '';
}

// Splits a command line into its simple commands. `op` is what joins one to the
// command before it, `text` is its source with single spaces between arguments and
// without "2>&1", and `core` is that without any redirect.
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
      const oneSpaced = (t) => restore(t.replace(/\s+/g, ' ').trim());
      segments.push({ op, bare: text, text: oneSpaced(text.replace(/\s*\b2>&1/g, '')), core: oneSpaced(text.replace(REDIRECT_RE, '')) });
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

// What may stand in front of a test runner: shell keywords, VAR=x, and programs that run
// the command after them.
const OPTIONS = String.raw`(?:\s+(?:-\S+|\d+[smhd]?|[A-Za-z_]\w*=\S*))*`;
const QUOTED = String.raw`(?:'([^']*)'|"([^"\\]*(?:\\[\s\S][^"\\]*)*)")`;
const RUN_BY_RE = new RegExp(String.raw`^(?:[({!\s]+|(?:if|while|until|then|do|else)\s+|[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+|(?:\S*\/)?(?:env|time|command|exec|nohup|sudo|nice|timeout|xargs|xvfb-run|cross-env|npx|pnpx|bunx|uvx|(?:yarn|pnpm|bun|npm)(?:\s+(?:exec|run|dlx|x))?|(?:poetry|pipenv|uv|hatch|rye)\s+run|bundle\s+exec|python[\d.]*\s+-m|coverage\s+run\s+-m|docker(?:-compose|\s+compose)?\s+(?:exec|run)(?:\s+-\S+)*\s+[^\s-]\S*|kubectl\s+exec\s.*?\s--|ssh(?:\s+-\S+)*\s+[^\s'"-]\S*)${OPTIONS}\s+)`);
const TEST_RUNNER_RE = /^(?:\S*\/)?(?:npm\s+(?:run\s+)?test[\w:.-]*|jest|vitest|mocha|pytest|rspec|phpunit|go\s+test|cargo\s+test|node(?:\s+-\S+)*\s+(?:--test|\S*node_modules\/\S*(?:jest|vitest|mocha)))(?![\w-])/i;
const SCRIPT_RE = new RegExp(String.raw`^(?:\S*\/)?(?:(?:ba|z|da)?sh(?:\s+-\w+)*?\s+-\w*c|eval)\s+${QUOTED}`);
const SSH_SCRIPT_RE = new RegExp(String.raw`^(?:\S*\/)?ssh(?:\s+-\S+)*\s+[^\s'"-]\S*\s+${QUOTED}`);

function afterPrefixes(text) {
  let rest = text;
  for (let i = 0; i < 20 && !TEST_RUNNER_RE.test(rest); i++) {
    const m = RUN_BY_RE.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  return rest;
}

// The text of `sh -c "..."`, or ''.
function quotedScript(s) {
  const m = SSH_SCRIPT_RE.exec(s.text) || SCRIPT_RE.exec(afterPrefixes(s.text));
  return m ? m[1] || m[2] || '' : '';
}

const runsTest = (s) => !isLookup(s) && TEST_RUNNER_RE.test(afterPrefixes(s.bare));
// A test is a runner that is run. A runner's name among the arguments of another
// command (grep pytest, echo npm test, a commit message) is none.
const isTestSegment = (s) => runsTest(s) || (!isLookup(s) && shellSegments(quotedScript(s)).some(runsTest));
const MOVES_RE = /^[({\s]*(?:cd|pushd|popd)(?:\s|$)/;
// Commands that change what a later command in the same call runs on.
const CHANGES_SETTING_RE = /^[({\s]*(?:(?:cd|pushd|popd|export|unset|source|\.|nvm|fnm|asdf|conda|pyenv|eval|alias)(?:\s|$)|[A-Za-z_]\w*=\S*$)/;

// Takes a command line apart into what identifies it. `test` is the position of the
// test command in `segments`, or -1. `item` is that test command alone, so that it stays
// the same test after a build step or with its output cut; where the call holds several
// tests, or changes the setting first, it is the whole line. A leading `cd` becomes
// `dir`, and `cd` holds what joins it to the rest; `from` and `whole` are the call as it
// was made.
function readCommand(command, cwd, realpath = (d) => d) {
  const all = shellSegments(command);
  let segments = all;
  const place = (d) => d && realpath(path.resolve(d));
  let dir = cwd || '';
  const cd = all.length > 1 && /^(?:&&|;|\n)$/.test(all[1].op)
    && /^cd\s+(?:"([^"$`\\]+)"|'([^']+)'|([\w./@+][\w./@+-]*))$/.exec(all[0].text);
  if (cd) {
    dir = path.resolve(dir || '/', cd[1] || cd[2] || cd[3]);
    segments = all.slice(1);
  }
  const lineOf = (list) => list.map((s, i) => `${i ? s.op : ''} ${s.text}`.trim()).join(' ');
  const line = lineOf(segments);
  const tests = segments.filter(isTestSegment);
  const test = segments.indexOf(tests[0]);
  const plain = tests.length === 1 && !segments.slice(0, test).some((s) => CHANGES_SETTING_RE.test(s.bare));
  return {
    segments, dir: place(dir), line, test, item: plain ? tests[0].core : line,
    cd: cd ? all[1].op : '', from: place(cwd || ''), whole: lineOf(all),
  };
}

const CD_FAILED_RE = /(?:^|[\s:])cd:(?:\d+:)?\s/m;

// True when all that a `cd ... && ...` call printed is that the `cd` failed.
function onlyCdFailed(read, result) {
  const lines = result.text.replace(/^\s*Exit code \d+/, '').trim();
  return read.cd === '&&' && result.is_error && CD_FAILED_RE.test(lines) && !lines.includes('\n');
}

// Whether the leading `cd` of a call is known to have worked. With `&&` the rest only runs
// after it did, so success or output of the rest proves it. After `;` the rest runs
// anyway, and only the directory in the result's row tells.
function cdWorked(read, result, realpath = (d) => d) {
  if (!read.cd || read.dir === read.from) return true;
  if (result.cwd && realpath(path.resolve(result.cwd)) === read.dir) return true;
  if (onlyCdFailed(read, result)) return false;
  if (read.cd !== '&&' || !read.segments.slice(1).every((s) => /^(?:&&|\|&?)$/.test(s.op))) return false;
  return !result.is_error || /\S/.test(result.text.replace(/^\s*Exit code \d+/, ''));
}

// Strict error match for FLAGGING blockers: an incidental "failed"/"cannot"
// in ordinary output (file contents, grep hits, prose) must not become a
// blocker unless the tool itself reported is_error.
const STRONG_ERROR_RE = /(?:error:|\bexception\b|\btraceback\b|panic:|fatal:|\bENOENT\b|\bEACCES\b|command not found|segmentation fault|\btimed out\b)/i;

// The closing summary of `node --test`: "# pass 10", "# fail 0", "# cancelled 0".
const NODE_SUMMARY_RE = /^[#\u2139] pass (\d+)\s*\n[#\u2139] fail (\d+)\b(?:\s*\n[#\u2139] cancelled (\d+))?/gm;

// Parse a test result blob into { passed, failed } when possible.
// Handles: mocha/npm ("14 passing", "2 failing"), jest ("Tests: 5 passed"),
// pytest summary ("3 passed, 1 failed", "5 passed"), and go test
// (a bare "FAIL"/"ok" verdict when no numeric counts are present).
function parseTestCounts(text) {
  if (!text) return null;
  const node = [...text.matchAll(NODE_SUMMARY_RE)];
  if (node.length) {
    const sum = (i) => node.reduce((n, m) => n + Number(m[i] || 0), 0);
    return { passed: sum(1), failed: sum(2) + sum(3) };
  }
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
const DID_NOT_RUN_RE = /^\s*(?:<tool_use_error>|\[Request interrupted|\[?Tool call |The user doesn't want to|Permission (?:to|for) |This command requires approval|Claude requested permissions|(?:Hook )?PreToolUse:|Output redirection to [^\n]* needs approval)/;
const IN_BACKGROUND_RE = /^\s*Command\b[^\n]{0,60}\bbackground/;
const didNotRun = (result) => result.refused || (result.is_error && DID_NOT_RUN_RE.test(result.text));
const inBackground = (use, result) => use.input.run_in_background === true || IN_BACKGROUND_RE.test(result.text);
// A runner's own verdict that something failed, for output whose exit status says nothing.
const RUNNER_FAILED_RE = /^[ \t]*(?:not ok\b(?!.*#\s*(?:TODO|SKIP)\b)|(?:--- )?FAIL\b|test result: FAILED|[#\u2139] fail [1-9])/m;

// What a call that holds a test proves about that test: 'fail', 'pass', or 'unknown'
// when the outcome could be that of another command in the call, or cannot be told.
function judgeTestRun({ segments, test }, result, counts) {
  const before = segments.slice(0, test);
  const after = segments.slice(test + 1);
  // The verdict comes last, so tail keeps it. grep and head can drop it.
  const shown = after.every((s) => /^\|&?$/.test(s.op) && /^(?:tail|tee|cat)\b/.test(s.bare));
  const alone = !before.length && shown;
  const quoted = runsTest(segments[test]) ? '' : segments[test].text;
  const script = /[|;\n`]|\$\(|(?<![&>])&(?![&>])/.test(quoted);
  const succeeded = !result.is_error && !script && statusCovers(segments, test);
  // After another change of directory the test only ran where it should if that worked.
  const move = before.findIndex((s) => MOVES_RE.test(s.bare));
  if (move !== -1 && !segments.slice(move + 1, test + 1).every((s) => s.op === '&&')) return 'unknown';
  if (counts && counts.failed > 0) {
    if (alone) return 'fail'; // also when a script swallowed the exit status
    return !succeeded && (test === 0 || result.is_error) ? 'fail' : 'unknown';
  }
  if (result.is_error) {
    if (/\b(?:cd|pushd)\s/.test(quoted)) return 'unknown';
    const own = alone || (!after.length && /^[;\n]$/.test(segments[test].op)) || segments.every(isTestSegment);
    return own ? 'fail' : 'unknown';
  }
  if (succeeded) return 'pass';
  if (!alone || script) return 'unknown';
  if (RUNNER_FAILED_RE.test(result.text)) return 'fail';
  return counts && counts.passed > 0 && !counts.verdict && !/\b[1-9]\d* errors?\b/i.test(result.text) ? 'pass' : 'unknown';
}

// Commands and tools that only look something up. When one finds nothing, no work is
// left undone, so it is no blocker.
const LOOKUP_RE = /^(?:\S*\/)?(?:ls|cat|head|tail|less|stat|file|wc|find|grep|egrep|fgrep|rg|ag|which|type|test|\[|diff|jq|sort|uniq|cd|pwd|echo|printf|tree|du|git\s+(?:log|show|diff|status|blame|grep|rev-parse|ls-files|reflog|describe)|gh\s+(?:pr|issue|run|repo|release)\s+(?:view|list|diff|checks|status)|command\s+-v)(?:\s|$)/;
const isLookup = (s) => LOOKUP_RE.test(s.bare) && !/>(?!&|\s*\/dev\/null)|\s-(?:exec|delete)/.test(s.bare);
const LOOKUP_TOOL_RE = /^(?:Read|Grep|Glob|LS|NotebookRead|WebFetch|WebSearch|ToolSearch|BashOutput|TaskOutput|ListMcpResourcesTool|ReadMcpResourceTool)$/;
const EDIT_TOOL_RE = /^(?:Edit|MultiEdit|Write|NotebookEdit)$/;
// An error that ended a program, printed at the start of a line. For output with exit
// status 0, where the looser words of STRONG_ERROR_RE also turn up in ordinary logs.
const CRASH_RE = /^[ \t]*(?:(?:Uncaught )?[\w.$]*(?:Error|Exception)(?: \[\w+\])?:|fatal:|panic:|Traceback \(most recent call last\))|command not found|segmentation fault/im;

// Whether a command that is no test failed: true, false, or null for "says nothing".
function judgeCommand({ segments }, result) {
  if (!segments.length || segments.every(isLookup)) return null;
  const last = segments[segments.length - 1];
  if (result.is_error) return !(segments.length > 1 && /^(?:\|&?|;|\n)$/.test(last.op) && isLookup(last)) || null;
  return (statusCovers(segments, 0) ? CRASH_RE : STRONG_ERROR_RE).test(result.text);
}

const GIT_SWITCH_RE = /^(?:\S*\/)?(?:git\s+(?:-c\s+\S+\s+|-C\s+(\S+)\s+)*(?:checkout|switch)|gh\s+pr\s+checkout)\b/;

// Groups directories by repository. `rootOf` finds the root on disk. Where it cannot, a
// directory counts as part of the one that holds it.
function repositories(rootOf = () => null) {
  const known = new Map();
  const bases = [];
  const within = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
  return (dir) => {
    if (!known.has(dir)) {
      let repo = rootOf(dir);
      if (!repo) {
        repo = bases.find((b) => within(dir, b) || within(b, dir));
        if (!repo) bases.push(repo = dir);
      }
      known.set(dir, repo);
    }
    return known.get(dir);
  };
}

// The branch each call ran on, kept per repository. A row's gitBranch lags some seconds
// behind a checkout and behind a `cd` into another repository. So it counts for the
// repository the session starts in, and after that when it changes while the session
// stays in one. After a checkout the name comes from git's answer or the command. Where
// nothing tells, the branch gets a label of its own ("?1") that matches no other branch,
// until the rows name it.
function branchesOf(events, results, ctx = {}) {
  const useOf = new Map([...results].map(([use, result]) => [result, use]));
  const repoOf = repositories(ctx.rootOf);
  const place = (cwd) => (ctx.realpath || ((d) => d))(path.resolve(cwd || ctx.cwd || '/'));
  const branches = new Map();
  const named = new Map(); // label -> name
  const repos = new Map(); // repository -> { name, switches }
  let labels = 0;
  const label = () => `?${++labels}`;
  const stateOf = (repo) => {
    if (!repos.has(repo)) repos.set(repo, { name: label(), switches: 0 });
    return repos.get(repo);
  };
  let last;
  for (const ev of events) {
    const here = repoOf(place(ev.cwd));
    if (ev.branch !== undefined) {
      if (!last || (last.repo === here && last.branch !== ev.branch)) {
        const state = stateOf(here);
        if (state.name[0] === '?') named.set(state.name, ev.branch);
        state.name = String(ev.branch);
      }
      last = { repo: here, branch: ev.branch };
    }
    if (ev.kind === 'use') {
      const read = readCommand(commandOf(ev), ev.cwd || ctx.cwd, ctx.realpath);
      const state = stateOf(repoOf(read.dir || place('')));
      branches.set(ev, { name: state.name, read, state, switches: state.switches });
      continue;
    }
    const call = branches.get(useOf.get(ev));
    if (!call) continue;
    // Another call that ran at the same time switched the branch.
    if (call.switches !== call.state.switches) call.name = label();
    const { segments, test } = call.read;
    const at = segments.findIndex((s) => GIT_SWITCH_RE.test(s.bare) && !/\s(?:--|\.)(?:\s|$)/.test(s.bare));
    if (at === -1 || didNotRun(ev) || onlyCdFailed(call.read, ev)) continue;
    const said = [...ev.text.matchAll(/(?:Switched to (?:a new |and reset )?branch|Already on) '([^'\n]+)'/g)].pop();
    if (!said && (/^Updated \d+ paths? from/m.test(ev.text) || /^(?:Exit code \d+\s*)?(?:error|fatal):/.test(ev.text))) continue;
    const asked = !ev.is_error && /\s(?:switch(?:\s+-q)?|-[bBcC])\s+([\w./][\w./-]*)(?:\s|$)/.exec(segments[at].bare.replace(/\s-C\s+\S+/, ''));
    const name = said ? said[1] : asked ? asked[1] : label();

    const other = GIT_SWITCH_RE.exec(segments[at].bare)[1];
    const sure = cdWorked(call.read, ev, ctx.realpath) && !segments.slice(0, at).some((s) => MOVES_RE.test(s.bare))
      && (!other || /^[\w./@+-]+$/.test(other));
    if (!sure) {
      // It can have been any repository, so what was known of each is in doubt.
      for (const state of repos.values()) Object.assign(state, { name: label(), switches: state.switches + 1 });
      call.name = label();
      continue;
    }
    const state = stateOf(repoOf(other ? place(path.resolve(call.read.dir || '/', other)) : call.read.dir || place('')));
    Object.assign(state, { name, switches: state.switches + 1 });
    if (state === call.state && at < (test === -1 ? segments.length - 1 : test)) call.name = name;
  }
  for (const call of branches.values()) {
    if (named.has(call.name)) call.name = named.get(call.name);
  }
  return branches;
}

// gh prints the address of a new pull request alone on a line.
const PR_LINE_RE = /^[ \t]*https?:\/\/[^\s/]+\/[\w.-]+\/[\w.-]+\/pull\/(\d+)[ \t]*$/gm;
// `gh pr create` or its alias `gh pr new`, run as a command, also after VAR=x.
const PR_CREATE_RE = /^(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?gh\s+(?:(?:-R|--repo)[=\s]\s*\S+\s+)?pr\s+(?:(?:-R|--repo)[=\s]\s*\S+\s+)?(?:create|new)(?=\s|$)/;
// What may run before it in the same call: commands that never print such an address
// alone on a line (git push puts "remote:" in front).
const PR_QUIET_RE = /^(?:(?:cd|export|set|sleep|true|exit)(?:\s|$)|(?:\S*\/)?git\s+(?:-C\s+\S+\s+)?(?:add|commit|push|pull|fetch|checkout|switch)\b|[A-Za-z_]\w*=\S*$)/;
const PR_NOT_CREATED_RE = /^(?:.*\balready exists:|.*pull request create failed|.*no pull request was created|aborted:|Would have created a Pull Request)/m;
// gh's words for "created, but a label or reviewer could not be added".
const PR_CREATED_ANYWAY_RE = /^pull request update failed:/m;
const PR_TOOL_RE = /^mcp__.*github.*__create_pull_request$/i;
const PR_ADDRESS_RE = /^https?:\/\/[^\s/]+\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/;

// The pull request this one call created, as ['#12'], judged by its own result only.
// When the address can come from anything else, none.
function createdPrs(use, result) {
  if (didNotRun(result)) return [];
  const text = result.text || '';
  if (PR_TOOL_RE.test(use.name || '')) {
    if (result.is_error) return [];
    try {
      const pr = JSON.parse(text);
      const m = PR_ADDRESS_RE.exec(pr.html_url || pr.url || '');
      const asked = `${use.input.owner}/${use.input.repo}`.toLowerCase();
      return m && `${m[1]}/${m[2]}`.toLowerCase() === asked ? ['#' + m[3]] : [];
    } catch {
      return [];
    }
  }

  const segments = shellSegments(commandOf(use));
  const create = segments.pop();
  if (!create || !PR_CREATE_RE.test(create.bare) || create.op === '||' || /\s--(?:dry-run|help)\b/.test(create.bare)) return [];
  if (!segments.every((s) => PR_QUIET_RE.test(s.bare))) return [];
  if (PR_NOT_CREATED_RE.test(text) || (result.is_error && !PR_CREATED_ANYWAY_RE.test(text))) return [];
  const found = new Map([...text.matchAll(PR_LINE_RE)].map((m) => [m[0].trim(), '#' + m[1]]));
  return found.size === 1 ? [...found.values()] : [];
}

function failingLine(t) {
  return `tests failing: ${t.command}${t.failed ? ` (${t.failed} failed)` : ''}`;
}

const isFailing = (t) => t.failed > 0 || !!t.exitError;

// Lets a later session's run of the same test replace this one on the day's card. Left
// out when redaction changed it, because the masked text can stand for several tests.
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
function buildDigest(allMessages, ctx = {}) {
  const messages = allMessages.filter(isConversationRow);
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
  const branches = branchesOf(toolEvents, results, ctx);
  const position = new Map(toolEvents.map((ev, i) => [ev, i]));
  const prs = [...new Set([...results].flatMap(([use, result]) => createdPrs(use, result)))];

  // Every failure belongs to the test, command or file whose call failed, and only a
  // later call for the same one in the same directory changes its state. The branch does
  // not matter here: a branch made to fix a test is part of the session's work.
  const realpath = ctx.realpath || ((d) => d);
  const testRuns = new Map(); // owner -> latest conclusive run, or an unknown one if there is none
  const errors = new Map(); // owner -> output of its latest run, while that failed
  for (const [use, result] of [...results].sort((x, y) => position.get(x[1]) - position.get(y[1]))) {
    if (didNotRun(result)) continue;
    const setError = (owner, failed) => {
      if (failed === null) return;
      errors.delete(owner);
      if (failed) errors.set(owner, result.text);
    };
    const command = commandOf(use);
    if (!command) {
      const file = use.input.file_path || use.input.notebook_path;
      if (EDIT_TOOL_RE.test(use.name)) setError(`file\n${realpath(path.resolve(use.cwd || ctx.cwd || '/', String(file)))}`, result.is_error);
      else if (!LOOKUP_TOOL_RE.test(use.name)) setError(`tool\n${use.name}\n${JSON.stringify(use.input)}`, result.is_error);
      continue;
    }

    const { read, name: branch } = branches.get(use);
    const moved = cdWorked(read, result, realpath);
    const background = inBackground(use, result);
    // Without proof of its `cd`, a call is known only as it was made. When the `cd` is what
    // failed, nothing else ran.
    const asMade = `command\n${read.from}\n${read.whole}`;
    const lineOwner = moved ? `command\n${read.dir}\n${read.line}` : asMade;
    if (onlyCdFailed(read, result)) continue;
    const setLine = (failed) => {
      if (failed !== null) errors.delete(asMade);
      setError(lineOwner, failed);
    };
    if (read.test === -1) {
      if (!background) setLine(judgeCommand(read, result));
      continue;
    }
    if (!moved) {
      if (!background) setLine(judgeCommand(read, result) && result.is_error);
      continue;
    }
    const counts = parseTestCounts(result.text);
    const state = background ? 'unknown' : judgeTestRun(read, result, counts);
    const owner = `test\n${read.dir}\n${read.item}`;
    // Two sessions on two branches are two pieces of work, so what they compare holds the
    // branch. Only a certain branch and time can be compared.
    const certain = state !== 'unknown' && result.at && branch && branch !== 'HEAD' && branch[0] !== '?';
    const stamp = certain ? { key: storedKey(`${branch}\n${owner}`), at: result.at } : {};
    if (state !== 'unknown' || !testRuns.has(owner)) {
      const byBranch = new Map(testRuns.has(owner) ? testRuns.get(owner).byBranch : []);
      if (stamp.key) byBranch.set(stamp.key, { ...stamp, state });
      testRuns.set(owner, { command, state, counts, result, stamp, byBranch });
    }
    if (state !== 'unknown') setLine(false);
    else if (!background) setLine(judgeCommand(read, result) && result.is_error);
  }

  const tests = [];
  const found = []; // { text, owner }
  const snippetOf = (text) => redactSecrets((text || '').replace(/\s+/g, ' ').trim()).slice(0, 160);
  for (const run of testRuns.values()) {
    const counts = run.state === 'unknown' ? null : run.counts;
    const entry = {
      command: redactSecrets(run.command).slice(0, 120),
      exitError: run.state === 'fail' && (run.result.is_error || !(counts && counts.failed)),
      passed: counts ? counts.passed : null,
      failed: counts ? counts.failed : null,
      ...run.stamp,
    };
    // Passes on branches this session left again. They still answer an earlier session.
    const passed = [...run.byBranch.values()].filter((b) => b.state === 'pass' && b.key !== entry.key);
    if (passed.length) entry.passed_before = passed.map(({ key, at }) => ({ key, at }));
    tests.push(entry);
    if (run.state !== 'fail') continue;
    found.push({ text: failingLine(entry), owner: entry.key || null });
    if (!entry.failed) found.push({ text: snippetOf(run.result.text), owner: entry.key || null });
  }
  for (const text of [...errors.values()].reverse()) found.push({ text: snippetOf(text), owner: null });

  // One line can have several owners: two commands that both say "Exit code 1".
  const byText = new Map();
  for (const { text, owner } of found) {
    if (!text) continue;
    if (!byText.has(text)) byText.set(text, new Set());
    byText.get(text).add(owner);
  }
  const blockers = [...byText].slice(0, 5);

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
    blockers: blockers.map(([text]) => text),
    blocker_owners: blockers.map(([, owners]) => [...owners]),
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

// A record of an earlier version lists every test run and every PR number that came up
// in any text. No PR is shown from it. A test counts with its last run, and its blocker
// goes only when the very same command passed later in that record. Its other error lines
// do not say which command they came from, so nothing can settle them and they stay.
// The ledger file itself is never rewritten.
function readOldRecord(r) {
  const last = new Map();
  const settled = new Set();
  for (const t of r.tests || []) {
    const whole = typeof t.command === 'string' && t.command.length < 120 && !/\[redacted\]/i.test(t.command);
    const owner = whole ? t.command : t;
    const before = last.get(owner);
    const read = whole && readCommand(t.command);
    const passed = !!read && read.test !== -1 && read.cd !== ';' && read.cd !== '\n' && t.passed > 0 && !isFailing(t) && statusCovers(read.segments, read.test);
    if (before && !isFailing(t) && !passed) continue;
    if (before && isFailing(before)) settled.add(failingLine(before));
    last.set(owner, t);
  }
  const tests = [...last.values()];
  for (const t of tests) if (isFailing(t)) settled.delete(failingLine(t));
  return { ...r, prs: [], tests, blockers: (r.blockers || []).filter((b) => !settled.has(b)) };
}

// Two sessions can run the same test in the same directory and on the same branch. The
// later run is the state of that test, so the earlier entry goes, and with it the
// blocker lines that no one else owns.
function dropReplacedTests(rows) {
  const newest = new Map();
  for (const t of rows.flatMap((r) => r.tests || []).flatMap((t) => [t, ...(t.passed_before || [])])) {
    if (t.key && t.at && !(newest.get(t.key) > t.at)) newest.set(t.key, t.at);
  }
  return rows.map((r) => {
    const gone = (r.tests || []).filter((t) => t.key && t.at < newest.get(t.key));
    if (!gone.length) return r;
    const keys = new Set(gone.map((t) => t.key));
    const owners = r.blocker_owners || [];
    return {
      ...r,
      tests: r.tests.filter((t) => !gone.includes(t)),
      blockers: (r.blockers || []).filter((_, i) => !owners[i] || !owners[i].every((k) => keys.has(k))),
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
  const once = (find) => {
    const seen = new Map();
    return (dir) => {
      if (!seen.has(dir)) seen.set(dir, find(dir));
      return seen.get(dir);
    };
  };
  const digest = buildDigest(messages, {
    session_id: data.session_id,
    cwd: data.cwd,
    reason: data.reason,
    branch: git.branch,
    diffstat: git.diffstat,
    realpath: once((dir) => {
      try { return fs.realpathSync(dir); } catch { return dir; }
    }),
    rootOf: once((dir) => {
      for (let d = dir; ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, '.git'))) return d;
        if (d === path.dirname(d)) return null;
      }
    }),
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
