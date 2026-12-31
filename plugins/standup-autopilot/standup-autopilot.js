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
        const refused = !!(msg.permissionDecision && msg.permissionDecision.decision === 'reject');
        // Claude Code's own notes on a shell call. It reports some non-zero exits as no error,
        // such as that of a line that ends in a grep, and then says how it read the status.
        const { interrupted, backgroundTaskId: taskId, returnCodeInterpretation } = Object(msg.toolUseResult);
        const unfinished = interrupted === true || !!taskId || !!returnCodeInterpretation;
        events.push({ kind: 'result', id: block.tool_use_id || null, is_error: !!block.is_error, text: t, refused, unfinished, taskId, ...where });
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

const REDIRECT_RE = /(?<!\s)\s*(?:\b\d|&)?>{1,2}(?:&\d|\s*\S+)/g;
const HEREDOC_RE = /<<(-?)[ \t]*(?:(['"])([\w.-]+)\2|(\\?)([\w.-]+))(?=[\s;&|)<>]|$)/y;

// Splits a command line into its simple commands. `op` is what joins one to the
// command before it, `text` is its source with single spaces between arguments and
// without "2>&1", and `core` is that without any redirect.
// `bare` has a placeholder for every quoted text and heredoc, so that an argument is
// never read as shell. `live` leaves out what the shell takes literally: single quotes,
// escaped characters and the text of a quoted heredoc. A quote or heredoc that is never
// closed leaves a quote character in `bare`: what follows it cannot be read for certain.
function shellSegments(command) {
  const src = command.replace(/\0/g, '');
  const held = [];
  const literal = [];
  const hold = (text, inert) => {
    literal.push(inert);
    return `\0${held.push(text) - 1}\0`;
  };
  let bare = '';
  let waiting = []; // heredocs whose text starts on the next line
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (c === '\\') {
      const newline = /\\\r?\n/y;
      newline.lastIndex = i;
      const m = newline.exec(src);
      bare += m ? ' ' : hold(src.slice(i, i + 2), true);
      i += m ? m[0].length : 2;
    } else if (c === "'" && src.indexOf("'", i + 1) !== -1) {
      const end = src.indexOf("'", i + 1) + 1;
      bare += hold(src.slice(i, end), true);
      i = end;
    } else if (c === '"') {
      let end = i + 1;
      while (end < src.length && src[end] !== '"') end += src[end] === '\\' ? 2 : 1;
      const closed = end < src.length;
      bare += closed ? hold(src.slice(i, end + 1), false) : src.slice(i);
      i = closed ? end + 1 : src.length;
    } else if (c === '#' && /(?:^|[\s;])$/.test(src.slice(Math.max(0, i - 1), i))) {
      const end = src.indexOf('\n', i);
      i = end === -1 ? src.length : end;
    } else if (src.startsWith('<<<', i)) {
      bare += '<<<';
      i += 3;
    } else if (src.startsWith('<<', i)) {
      HEREDOC_RE.lastIndex = i;
      const m = HEREDOC_RE.exec(src);
      if (m) {
        bare += ` ${hold(m[0], !!(m[2] || m[4]))}`;
        waiting.push({ index: held.length - 1, word: m[3] || m[5], tabs: !!m[1] });
      } else {
        bare += ' " ';
      }
      i += m ? m[0].length : 2;
    } else if (c === '\n' && waiting.length) {
      for (const { index, word, tabs } of waiting) {
        const start = i;
        let line = null;
        while (i < src.length && line !== word) {
          const end = src.indexOf('\n', i + 1);
          line = src.slice(i + 1, end === -1 ? src.length : end).replace(/\r$/, '');
          if (tabs) line = line.replace(/^\t+/, '');
          i = end === -1 ? src.length : end;
        }
        held[index] += src.slice(start, i);
        if (line !== word) bare += ' " ';
      }
      waiting = [];
    } else {
      bare += c;
      i++;
    }
  }

  const restore = (t, all = true) => t.replace(/\0(\d+)\0/g, (_, i) => (all || !literal[i] ? held[i] : ''));
  const parts = bare.split(/(&&|\|\||\|&|[|;\n]|(?<![<>])&(?!>))/);
  const segments = [];
  let op = '';
  for (let i = 0; i < parts.length; i += 2) {
    const text = parts[i].trim();
    if (text) {
      const oneSpaced = (t) => restore(t.replace(/\s+/g, ' ').trim());
      segments.push({
        op, bare: text, live: restore(text, false), words: text.split(/\s+/).map((w) => restore(w)),
        text: oneSpaced(text.replace(/\s*\b2>&1/g, '')), core: oneSpaced(text.replace(REDIRECT_RE, '')),
      });
      op = '';
    }
    // In "a &&\n b" the line break only continues what && began.
    if (i + 1 < parts.length && (!op || op === '\n')) op = parts[i + 1];
  }
  if (op === '&') segments.push({ op, bare: '', live: '', words: [], text: '', core: '' });
  return segments;
}

// True when exit status 0 of the whole line proves that every command in it from segment i
// on succeeded.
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

// A command inside $(...), backquotes or <(...).
const SUBSTITUTION_RE = /\$\(|`|[<>]\(/;

function substitutesTest(s) {
  let rest = s.live;
  for (let i = 0; i < 5; i++) {
    const m = SUBSTITUTION_RE.exec(rest);
    if (!m) return false;
    rest = rest.slice(m.index + m[0].length);
    if (shellSegments(rest).some(runsTest)) return true;
  }
  return false;
}

const runsTest = (s) => !isLookup(s) && TEST_RUNNER_RE.test(afterPrefixes(s.bare));
// A test is a runner that is run. A runner's name among the arguments of another
// command (grep pytest, echo npm test, a commit message) is none.
const isTestSegment = (s) => runsTest(s) || (!isLookup(s) && shellSegments(quotedScript(s)).some(runsTest)) || substitutesTest(s);
const MOVES_RE = /^[({!\s]*(?:(?:builtin|command)\s+)?(?:cd|chdir|pushd|popd|sl|(?:Set|Push|Pop)-Location)(?:\s|$)/i;
// The commands below decide what the reader understands. Both lists name what is known;
// a command that is on neither can have moved the shell or switched the branch, so what
// ran next to it ran in an unknown place.
//
// PROGRAMS run as a process of their own, so they cannot move the shell to another
// directory. A name without a path could also be a function or an alias that does.
const PROGRAMS_RE = /^(?:[\w.@+~-]*\/\S+|git|gh|npm|npx|pnpm|pnpx|yarn|bun|bunx|deno|node|tsx|ts-node|python[\d.]*|pip[\d.]*|pipenv|poetry|uv|uvx|hatch|ruby|bundle|rake|perl|php|composer|java|javac|mvn|gradle|make|cmake|ninja|cargo|rustc|go|docker|docker-compose|podman|kubectl|helm|terraform|aws|gcloud|curl|wget|tar|zip|unzip|gzip|rsync|scp|ssh|psql|mysql|sqlite3|redis-cli|patch|mv|ln|find|xargs|kill|pkill|open)(?=\s|$)/;
// STAYS change neither the directory nor the branch.
const STAYS_RE = new RegExp(String.raw`^(?:${[
  String.raw`true|false|:|sleep|date|echo|printf|pwd|test|\[|type|which|command\s+-v|ls|cat|head|tail|less|stat|file|wc|grep|egrep|fgrep|rg|ag|diff|jq|sort|uniq|cut|tr|tree|du|sed|awk|tee|mkdir|touch|rm|cp|chmod`,
  String.raw`set\s+[-+][a-z]+(?:\s+pipefail)?|nvm\s+use|(?:source|\.)\s+\S*bin/activate|export\s+(?!GIT_|CDPATH=|HOME=|PWD=|OLDPWD=)[A-Za-z_]\w*=\S*$`,
  String.raw`(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:ci|install|i|add|build|compile|clean|lint|format|typecheck|type-check)|(?:npx\s+)?(?:tsc|eslint|prettier)|ruff|black|mypy`,
  String.raw`pip[\d.]*\s+install|poetry\s+install|bundle\s+install|cargo\s+(?:build|check|clippy|fmt)|go\s+(?:build|vet|fmt|mod)`,
  String.raw`git\s+(?:-c\s+\S+\s+|-C\s+\S+\s+|--no-pager\s+)*(?:add|status|diff|log|show|commit|push|fetch|pull|merge|cherry-pick|revert|tag|blame|grep|rev-parse|rev-list|ls-files|ls-remote|describe|reflog|restore|remote|clean|rm|mv|reset|apply|merge-base|shortlog|check-ignore|stash(?!\s+branch)|branch(?!.*\s-(?:\w*[mM]|-move)))`,
  String.raw`gh\s+(?:(?:pr|issue|run|release|label|workflow)\s+(?:view|list|diff|checks|status|create|new|comment|edit|ready|review|reopen|watch)|api|status|search)`,
].join('|')})(?=\s|$)`);
const ASSIGNED_RE = /^(?:(?!GIT_|CDPATH=|HOME=|PWD=|OLDPWD=)[A-Za-z_]\w*=\S*\s+)+/;
const RESTORES_FILES_RE = /^git\s+checkout\s(?!.*\s-[bB]\s).*(?:(?<=\s)--\s+\S|(?<=\s)\.$)/;

const nameFirst = (s) => s.bare.replace(REDIRECT_RE, '').trim().replace(ASSIGNED_RE, '');
const isPlain = (s) => !!s.bare && !SUBSTITUTION_RE.test(s.live) && !/[(){}'"]|\$\0/.test(s.bare);
const stays = (s) => isPlain(s) && (STAYS_RE.test(nameFirst(s)) || RESTORES_FILES_RE.test(nameFirst(s)) || isLocalTest(s));
const keepsDirectory = (s) => stays(s) || (isPlain(s) && PROGRAMS_RE.test(nameFirst(s)));

// A test that runs on this machine, in the directory of the shell: not in a container, on
// another host, in a script of its own, or with variables or a git setting that point
// elsewhere.
const ELSEWHERE_RE = /^(?:\S*\/)?(?:docker|docker-compose|kubectl|ssh|xargs|eval|sudo\s+-|env\s+(?:.*\s)?(?:-C|-S|--chdir|--split-string))/;
const SHELL_WORD_RE = /^(?:if|while|until|then|do|else|!)(?=\s)/;
function isLocalTest(s) {
  if (!runsTest(s) || !isPlain(s) || /[$~]/.test(s.live) || SHELL_WORD_RE.test(s.bare)) return false;
  let rest = s.bare;
  for (let i = 0; i < 20 && !TEST_RUNNER_RE.test(rest); i++) {
    if (ELSEWHERE_RE.test(rest) || /^(?:GIT_\w*|CDPATH|HOME|PWD|OLDPWD)=|\s(?:GIT_\w*|HOME|PWD)=/.test(rest)) return false;
    const m = RUN_BY_RE.exec(rest);
    if (!m) return false;
    rest = rest.slice(m[0].length);
  }
  return true;
}

// PowerShell has its own syntax, quoting and names for commands (Set-Location, sl). Only a
// single command made of plain words is read.
const PLAIN_POWERSHELL_RE = /^\s*[\w.@:/=-]+(?:[ \t]+[\w.@:/=-]+)*(?:[ \t]+2>&1)?\s*$/;

// Whether the reader understands in which directory the test, or the whole line when it
// holds none, ran. The leading `cd` is not judged here: see cdWorked.
function knowsDirectory({ all, segments, test, tool, command }) {
  if (tool === 'PowerShell') return PLAIN_POWERSHELL_RE.test(command) && segments.length === 1 && keepsDirectory(segments[0]);
  if (all.some((s) => s.op === '&' || /['"]/.test(s.bare))) return false;
  if (test === -1) {
    return segments.every((s, i) => (i === segments.length - 1 ? isPlain(s) : keepsDirectory(s)) && !/\$/.test(s.live));
  }
  return segments.every((s, i) => (i > test ? true : i === test ? isLocalTest(s) : keepsDirectory(s)) && (i > test || /^(?:|&&|;|\n)$/.test(s.op)));
}

// The words of a command that can be paths, with what follows "=" or a one-letter option.
function* pathsIn(segments) {
  for (const quoted of segments.flatMap((s) => s.words)) {
    const word = quoted.replace(/\\([\s\S])/g, '$1').replace(/['"]/g, '');
    yield word;
    if (word.includes('=')) yield word.slice(word.indexOf('=') + 1);
    if (/^-[A-Za-z]./.test(word)) yield word.slice(2);
  }
}

// Takes a command line apart. `line` is what identifies it: the whole line as it was typed,
// apart from spacing, comments, "2>&1" and a leading `cd`, which becomes `dir`. `from` and
// `whole` are the call with that `cd`, and `cd` holds what joins it to the rest. `test` is
// the position of the first test in `segments`, or -1. `item` is that test alone, so that
// the card counts it once however its output was shown; it settles nothing.
function readCommand(command, cwd, realpath = (d) => d, tool = 'Bash') {
  const all = shellSegments(command);
  let segments = all;
  const place = (d) => d && realpath(path.resolve(d));
  let dir = cwd || '';
  const cd = all.length > 1 && /^(?:&&|;|\n)$/.test(all[1].op)
    && /^cd\s+(?:"([^"$`\\]+)"|'([^']+)'|((?!\+\d+$)[\w./@+][\w./@+-]*))$/.exec(all[0].text);
  if (cd) {
    dir = path.resolve(dir || '/', cd[1] || cd[2] || cd[3]);
    segments = all.slice(1);
  }
  const lineOf = (list) => list.map((s, i) => `${i ? s.op : ''} ${s.text}`.trim()).join(' ');
  const line = lineOf(segments);
  const tests = segments.filter(isTestSegment);
  return {
    segments, dir: place(dir), line, test: segments.indexOf(tests[0]), item: tests.length === 1 ? tests[0].core : line,
    cd: cd ? all[1].op : '', cdTo: cd ? cd[1] || cd[2] || cd[3] : '', from: place(cwd || ''), whole: lineOf(all), all, tool, command,
  };
}

const CD_FAILED_RE = /(?:^|[\s:])cd:(?:\d+:)?\s/m;

// True when all that a `cd ... && ...` call printed is that the `cd` failed.
function onlyCdFailed(read, result) {
  const lines = result.text.replace(/^\s*Exit code \d+/, '').trim();
  return read.cd === '&&' && result.is_error && CD_FAILED_RE.test(lines) && !lines.includes('\n');
}

// Whether the leading `cd` of a call is known to have worked. The directory in the result's
// row tells. Without it, `&&` runs the rest only after a `cd` that worked, so success or
// output of the rest proves it, unless that output holds the error of a `cd`.
function cdWorked(read, result, realpath = (d) => d) {
  if (!read.cd || read.dir === read.from) return true;
  if (result.cwd && realpath(path.resolve(result.cwd)) === read.dir) return true;
  if (CD_FAILED_RE.test(result.text)) return false;
  if (read.cd !== '&&' || !read.segments.slice(1).every((s) => /^(?:&&|\|&?)$/.test(s.op))) return false;
  return !result.is_error || /\S/.test(result.text.replace(/^\s*Exit code \d+/, ''));
}

// Broad error-word match: a result with one of these words is not clean, so it settles
// nothing by itself.
const ERROR_RE = /\b(error|failed|failure|exception|traceback|cannot|not found|ENOENT|refused|timed out|flaky)\b/i;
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

// What Claude Code says about a call that went to the background, also after its time limit.
// A command can print such a line as well, so this only ever stops a call from counting as a
// success. The ID comes back in the call that reads the output.
const IN_BACKGROUND_RE = /^\s*Command\b[^\n]{0,200}\bbackground(?:[^\n]{0,80}\bID: ([\w-]+))?/m;
const inBackground = (use, result) => !!result.taskId || use.input.run_in_background === true || IN_BACKGROUND_RE.test(result.text);
// A runner's own verdict that something failed, for output whose exit status says nothing.
const RUNNER_FAILED_RE = /^[ \t]*(?:not ok\b(?!.*#\s*(?:TODO|SKIP)\b)|(?:--- )?FAIL\b|test result: FAILED|[#\u2139] fail [1-9])/m;
const FAILED_COUNT_RE = /\b([1-9]\d*)\s+(?:failing|failed)\b(?!\s+to\b)/i;

// The counts of a call. A summary without failures does not speak for other failures that
// the same output shows.
function countsOf(text) {
  const counts = parseTestCounts(text);
  const failed = counts && !counts.failed && FAILED_COUNT_RE.exec(text);
  return failed ? { ...counts, failed: Number(failed[1]) } : counts;
}
const showsFailure = (text) => ((countsOf(text) || {}).failed || 0) > 0 || RUNNER_FAILED_RE.test(text);

// Commands that show what comes through the pipe and read nothing else.
const SHOWS_PIPE_RE = /^(?:tail(?:\s+-(?:\d+|[nc]\s*[-+]?\d+))*|cat|tee(?:\s+-a)?(?:\s+[\w./][\w./-]*)*)$/;
// Claude Code reads exit status 1 of these as "nothing found", not as an error.
const STATUS_READ_AS_OK_RE = /^(?:\S*\/)?(?:[ef]?grep|rg|find|diff|test|\[)(?=\s|$)/;
const NO_FAILURES_RE = /\b(?:0 (?:failed|failing|failures?|errors?)|(?:fail|failed|failures?|errors?):? 0)\b/gi;
const TROUBLE_RE = /\b(?:errors?|err!|fail(?:s|ed|ing|ures?)?|exception|traceback|cannot|not found|not met|refused|denied|timed out|killed|aborted|crashed|ENOENT|ELIFECYCLE)\b|err!/i;

// Whether a call proves that everything in its line succeeded. Either the exit status covers
// every command, or the line is one test whose output comes through a pipe: that hides the
// status, so the output must show passed tests and no sign of trouble.
function provesSuccess({ segments, test }, use, result) {
  if (result.is_error || result.unfinished || inBackground(use, result) || showsFailure(result.text)) return false;
  const counts = countsOf(result.text);
  const passed = !!counts && counts.passed > 0;
  if (statusCovers(segments, 0) && segments.every((s) => !/^(?:!|if|while|until)(?=\s)/.test(s.bare))) {
    return !STATUS_READ_AS_OK_RE.test(segments[segments.length - 1].bare) && (passed || !STRONG_ERROR_RE.test(result.text));
  }
  return test === 0 && passed && !counts.verdict && !TROUBLE_RE.test(result.text.replace(NO_FAILURES_RE, ''))
    && segments.slice(1).every((s) => /^\|&?$/.test(s.op) && SHOWS_PIPE_RE.test(s.bare));
}

// Commands and tools that only look something up. When one finds nothing, no work is left
// undone, so any later result without an error settles it.
const LOOKUP_RE = /^(?:\S*\/)?(?:ls|cat|head|tail|less|stat|file|wc|find|grep|egrep|fgrep|rg|ag|which|type|test|\[|diff|jq|sort|uniq|cd|pwd|echo|printf|tree|du|git\s+(?:log|show|diff|status|blame|grep|rev-parse|ls-files|reflog|describe)|gh\s+(?:pr|issue|run|repo|release)\s+(?:view|list|diff|checks|status)|command\s+-v)(?:\s|$)/;
const isLookup = (s) => LOOKUP_RE.test(s.bare) && !/>(?!&|\s*\/dev\/null)|\s-(?:exec|delete)/.test(s.bare);
const LOOKUP_TOOL_RE = /^(?:Read|Grep|Glob|LS|NotebookRead|WebFetch|WebSearch|ToolSearch|BashOutput|TaskOutput|ListMcpResourcesTool|ReadMcpResourceTool)$/;
const EDIT_TOOL_RE = /^(?:Edit|MultiEdit|Write|NotebookEdit)$/;
// An error that ended a program, printed at the start of a line. For output with exit
// status 0, where the looser words of STRONG_ERROR_RE also turn up in ordinary logs.
const CRASH_RE = /^[ \t]*(?:(?:Uncaught )?[\w.$]*(?:Error|Exception)(?: \[\w+\])?:|fatal:|panic:|Traceback \(most recent call last\))|command not found|segmentation fault/im;

const TEST_NAME_RE = /\b(?:npm (?:run )?test|pytest|jest|vitest|mocha|go test|cargo test|node --test|rspec|phpunit)\b/i;

// Whether a command that is no test failed.
function commandFailed({ segments, command }, result) {
  // A command that names a runner can be about a test, as in `cat jest.log`.
  if (TEST_NAME_RE.test(command) && (result.is_error || showsFailure(result.text))) return true;
  if (!segments.length || segments.every(isLookup)) return false;
  return result.is_error || (statusCovers(segments, 0) ? CRASH_RE : STRONG_ERROR_RE).test(result.text);
}

const GIT_SWITCH_RE = /^git\s+(?:-c\s+\S+\s+|-C\s+([\w./@+-]+)\s+)*(?:checkout|switch)(?=\s)/;
const NEW_BRANCH_RE = /\s(?:switch|checkout)\s+(?:-q\s+|--quiet\s+)?-[bc]\s+(?:-q\s+)?([\w][\w./-]*)\s*$/;
const NAMED_BRANCH_RE = /\s(?:switch|checkout)\s+(?:(?:-q|--quiet)\s+)?(-[bBcC]\s+)?(\w[\w./-]*)(?:\s+--|\s+\w\S*)?\s*$/;

// Tools that leave the directory and the branch as they are. A subagent, or a tool of an
// MCP server, can switch the branch.
const STAYING_TOOL_RE = /^(?:TodoWrite|Task(?:Create|Update|List|Get)|AskUserQuestion|EnterPlanMode|ExitPlanMode)$/;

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

// The branch that a repository was on during a call, from the log git keeps of every
// checkout. That log also holds what a script, an alias or another terminal did. `name` is
// the branch before the call and `moves` what happened during it. Null when the log does
// not say. The log does not tell a commit or a tag from a branch that was deleted since;
// `named` holds the branches that the session itself switched to.
function branchInLog(log, use, result, named) {
  if (!log) return null;
  const nameOf = (move) => (move.branch || named.has(move.to) ? move.to : `?${move.sha}`);
  const [start, end] = [use.at, result.at].map((at) => Math.floor(Date.parse(at) / 1000));
  if (!log.moves.length && log.since === undefined) return { name: log.now, moves: [] };
  if (!(start >= log.since) || !(end >= start)) return null;
  const earlier = log.moves.filter((m) => m.at < start);
  const during = log.moves.filter((m) => m.at >= start && m.at <= end);
  const next = log.moves.find((m) => m.at >= start);
  const name = earlier.length ? nameOf(earlier[earlier.length - 1]) : next ? next.from : log.now;
  return { name, moves: during.map(nameOf) };
}

// Where each call ran: its command taken apart, whether the directory is known, and the
// branch. The branch comes from git's own log where there is one. Without it, the branch
// is followed from the first row through every checkout the reader understands; any
// command that could have switched it another way gives it a label of its own ("?1") that
// matches no other branch. gitBranch in the rows lags behind a checkout and behind a `cd`
// into another repository, so later rows can only raise a doubt.
//
// `made` lists the branches created from the one the session was on: the work goes on there.
function placesOf(events, results, ctx = {}) {
  const useOf = new Map([...results].map(([use, result]) => [result, use]));
  const repoOf = repositories(ctx.rootOf);
  const realpath = ctx.realpath || ((d) => d);
  const place = (cwd) => realpath(path.resolve(cwd || ctx.cwd || '/'));
  const logOf = (repo) => (ctx.checkoutsOf && ctx.checkoutsOf(repo)) || null;
  const calls = new Map();
  const made = [];
  const named = new Set();
  const repos = new Map(); // repository -> { name, switches }
  let labels = 0;
  let doubted = false;
  let running = false; // a call in the background can switch the branch at any later moment
  const label = () => `?${++labels}`;
  const stateOf = (repo) => {
    if (!repos.has(repo)) repos.set(repo, { name: label(), switches: 0 });
    return repos.get(repo);
  };
  const doubtAll = () => {
    doubted = true;
    for (const state of repos.values()) Object.assign(state, { name: label(), switches: state.switches + 1 });
  };
  // The directory is that of the row, unless a call changed it and no row shows that.
  let astray = false;
  let lastCwd;
  let lastRow;

  // Whether a command names a path in another repository, whose branch is not followed.
  const leavesRepo = (read, dir) => {
    const list = read.test === -1 ? read.segments : [read.segments[read.test]];
    for (const word of pathsIn(list)) {
      if (!word || word.includes('://')) continue;
      const glob = word.search(/[*?[]/);
      const target = realpath(path.resolve(dir, glob === -1 ? word : word.slice(0, glob)));
      if (!ctx.rootOf) {
        if (path.relative(dir, target).split(path.sep)[0] === '..' || path.isAbsolute(path.relative(dir, target))) return true;
        continue;
      }
      const root = ctx.rootOf(target);
      if (root !== ctx.rootOf(dir) && (root || glob !== -1)) return true;
    }
    return false;
  };

  events.forEach((ev, position) => {
    const here = repoOf(place(ev.cwd));
    if (ev.cwd && ev.cwd !== lastCwd) {
      if (lastCwd !== undefined) astray = false;
      lastCwd = ev.cwd;
    }
    if (ev.branch !== undefined) {
      const state = stateOf(here);
      if (!lastRow) {
        if (!doubted) state.name = String(ev.branch);
      } else if (lastRow.repo === here && lastRow.branch !== ev.branch && state.name !== ev.branch) {
        Object.assign(state, { name: label(), switches: state.switches + 1 });
      }
      lastRow = { repo: here, branch: ev.branch };
    }

    if (ev.kind === 'use') {
      const command = commandOf(ev);
      const read = readCommand(command, ev.cwd || ctx.cwd, realpath, ev.name);
      const quiet = command ? read.segments.every(stays) && (ev.name !== 'PowerShell' || PLAIN_POWERSHELL_RE.test(command))
        : SHELL_TOOLS.has(ev.name) || EDIT_TOOL_RE.test(ev.name) || LOOKUP_TOOL_RE.test(ev.name) || STAYING_TOOL_RE.test(ev.name);
      const repo = repoOf(read.dir || place(''));
      const state = stateOf(repo);
      calls.set(ev, { read, repo, state, quiet, position, branch: state.name, switches: state.switches, astray });
      // A call without a result can still have run.
      if (!quiet && !results.has(ev)) {
        doubtAll();
        running = true;
      }
      return;
    }

    const use = useOf.get(ev);
    const call = calls.get(use);
    if (!call || ev.refused) return;
    const { read } = call;
    const moved = cdWorked(read, ev, realpath);
    const inRow = !ev.cwd || [read.from, read.dir].includes(place(ev.cwd));
    const placed = !(call.astray && !(moved && path.isAbsolute(read.cdTo || ''))) && inRow && knowsDirectory(read) && !leavesRepo(read, read.dir);
    call.dirKnown = placed && moved;
    // After a `cd ... &&` that may not have worked, the line as typed still names one place.
    call.typedKnown = placed && read.cd === '&&';
    if (!ev.is_error && movesShell(read) && (!ev.cwd || place(ev.cwd) === read.from) && !/^Shell cwd was reset to /m.test(ev.text)) astray = true;

    // Another call that ran at the same time can have switched the branch.
    if (running || call.switches !== call.state.switches) call.branch = label();
    if (!call.quiet && inBackground(use, ev)) running = true;
    let switched = null;
    // A call that was stopped or went on in the background may not have got to its checkout.
    if (!call.quiet && !ev.unfinished && !inBackground(use, ev)) switched = readSwitch(read, ev, moved);
    if (switched && switched.none) switched = null;
    else if (switched && switched.name) {
      named.add(switched.name);
      const target = switched.other ? repoOf(place(path.resolve(read.dir || '/', switched.other))) : call.repo;
      const state = stateOf(target);
      const before = state.name;
      Object.assign(state, { name: switched.name, switches: state.switches + 1 });
      if (target === call.repo) {
        // The test ran on the new branch only if that came first and worked.
        if (read.test > switched.at && !running && read.segments.slice(switched.at + 1, read.test + 1).every((s) => s.op === '&&')) call.branch = switched.name;
        else if (read.test !== -1) call.branch = label();
      }
      if (switched.created) made.push({ repo: target, name: switched.name, from: before, position, use });
    } else if (!call.quiet) {
      call.branch = label();
      doubtAll();
    }

    const log = branchInLog(logOf(call.repo), use, ev, named);
    if (log && !log.moves.length) call.branch = log.name;
    else if (log) call.branch = switched && log.moves.length === 1 && log.moves[0] === call.branch ? call.branch : label();
    else if (ctx.rootOf && !ctx.rootOf(read.dir || place('')) && (!ev.branch || ev.branch === 'HEAD')) call.branch = NO_REPOSITORY;
  });

  // git's log knows the branch a new one was made from better than the rows do.
  for (const branch of made) {
    const log = branchInLog(logOf(branch.repo), branch.use, results.get(branch.use), named);
    if (log) branch.from = log.moves.length === 1 && log.moves[0] === branch.name ? log.name : label();
  }
  return { calls, made };
}

// The label of a directory that is in no repository.
const NO_REPOSITORY = '?none';

// Whether a call can have moved the shell itself. Inside ( ... ) it cannot, and a leading
// `cd` to the directory it is in already does not.
function movesShell({ all, cd, dir, from }) {
  let depth = 0;
  return all.some((s, i) => {
    const inside = depth > 0 || s.bare.startsWith('(');
    depth += (s.bare.match(/\(/g) || []).length - (s.bare.match(/\)/g) || []).length;
    return !inside && MOVES_RE.test(s.bare) && !(i === 0 && cd && dir === from);
  });
}

// The one checkout of a call whose other commands all stay on the branch: { name, at,
// created, other }, { none } when it switched nothing, or null when that cannot be told.
function readSwitch(read, result, moved) {
  const { segments, tool } = read;
  const at = segments.findIndex((s) => isPlain(s) && GIT_SWITCH_RE.test(s.bare));
  if (at === -1 || tool === 'PowerShell' || !segments.every((s, i) => i === at || stays(s))) return null;
  if (!segments.every((s) => /^(?:|&&|;|\n)$/.test(s.op)) || !moved) return null;
  const { bare } = segments[at];
  const said = [...result.text.matchAll(/(?:Switched to (?:a new |and reset )?branch|Already on) '([^'\n]+)'/g)].map((m) => m[1]);
  if (!said.length && segments.length === 1 && /^(?:Exit code \d+\s*)?(?:error|fatal):/.test(result.text)) return { none: true };
  if (!said.length && !result.is_error && /^Updated \d+ paths? from/m.test(result.text)) return { none: true };
  // git's answer counts when it is all the call printed, or when it is the name asked for:
  // a test can print such a line as well. Without an answer, "git checkout x" could have
  // restored a file.
  const asked = NAMED_BRANCH_RE.exec(bare);
  const [answer] = said;
  if (said.some((n) => n !== answer) || (answer && (asked ? answer !== asked[2] : segments.length > 1))) return null;
  const proven = !result.is_error && statusCovers(segments, at) && asked && (asked[1] || /\sswitch\s/.test(bare));
  const name = answer || (proven && asked[2]);
  if (!name) return null;
  const created = NEW_BRANCH_RE.exec(bare);
  return { name, at, created: !!created && created[1] === name, other: GIT_SWITCH_RE.exec(bare)[1] };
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
  if (result.refused) return [];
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
const MAX_OTHER_ERRORS = 5;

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
  const { calls, made } = placesOf(toolEvents, results, ctx);
  const position = new Map(toolEvents.map((ev, i) => [ev, i]));
  const prs = [...new Set([...results].flatMap(([use, result]) => createdPrs(use, result)))];

  // Every failure belongs to the whole command line that was typed. Only a later call of the
  // same line, known to have run in the same directory and on the same branch, settles it,
  // and only when it proves that everything in the line succeeded. A branch made from the one
  // that failed carries on its work, so a success there settles what failed before it was made.
  const realpath = ctx.realpath || ((d) => d);
  const runs = new Map(); // tests: the latest run per line and place
  const errors = new Map(); // anything else that failed, in the same way
  const stamps = new Map(); // key for other sessions -> latest conclusive run
  const told = new Set(); // results that are reported above, or that prove a success
  const settles = (call, failure) => {
    let { branch, position: at } = call;
    if (failure.branch === branch) return true;
    for (const step of [...made].reverse()) {
      if (step.repo !== call.repo || step.name !== branch || step.position >= at) continue;
      ({ from: branch, position: at } = step);
      if (failure.branch === branch && failure.position < at) return true;
    }
    return false;
  };

  const background = new Map(); // ID -> the line that runs there
  const inOrder = [...results].sort((x, y) => position.get(x[1]) - position.get(y[1]));
  for (const [use, result] of inOrder) {
    if (result.refused) continue;
    const call = calls.get(use);
    const { read, dirKnown, branch } = call;
    const seen = { position: position.get(result), result, branch };
    const fail = (list, key, failure) => {
      told.add(result);
      list.delete(key);
      list.set(key, { ...seen, ...failure });
    };
    const command = commandOf(use);

    // The output of a call in the background can show that it failed. It does not show the
    // exit status, so it never settles anything.
    if (background.size && (LOOKUP_TOOL_RE.test(use.name) || (command && read.segments.every(isLookup)))) {
      const input = JSON.stringify(use.input);
      const id = [...background.keys()].find((k) => input.includes(k));
      if (id && (showsFailure(result.text) || STRONG_ERROR_RE.test(result.text))) {
        fail(errors, `background\n${id}`, { ...background.get(id), test: true });
      }
    }

    if (!command) {
      // Where another tool works is not known. What it reports is settled by a later call with
      // the same input, or for an edit on the same file, whose result shows no trouble at all.
      const file = EDIT_TOOL_RE.test(use.name) && (use.input.file_path || use.input.notebook_path);
      if (LOOKUP_TOOL_RE.test(use.name)) continue;
      const owner = file ? `file\n${realpath(path.resolve(use.cwd || ctx.cwd || '/', String(file)))}` : `tool\n${use.name}\n${JSON.stringify(use.input)}`;
      const runsTests = !file && TEST_NAME_RE.test(String(use.input.command || use.input.cmd || ''));
      if (result.is_error || (runsTests && showsFailure(result.text))) fail(errors, owner, { test: runsTests });
      else if (!runsTests && !ERROR_RE.test(result.text)) errors.delete(owner);
      continue;
    }

    const place = `${dirKnown ? 'in' : call.typedKnown ? 'typed in' : 'unknown'}\n`;
    const line = place + (dirKnown ? `${read.dir}\n${read.line}` : `${read.from}\n${read.whole}`);
    const key = `${line}\n${branch}`;
    const succeeded = provesSuccess(read, use, result);
    if (succeeded && dirKnown) {
      const lines = [line, ...(call.typedKnown ? [`typed in\n${read.from}\n${read.whole}`] : [])];
      for (const list of [runs, errors]) {
        for (const [k, failure] of list) if (lines.includes(failure.line) && failure.settleable && settles(call, failure)) list.delete(k);
      }
    }
    const [, id] = (inBackground(use, result) && IN_BACKGROUND_RE.exec(result.text)) || [];
    if (result.taskId || id) background.set(result.taskId || id, { line, settleable: dirKnown, branch });
    const failure = { line, settleable: dirKnown || call.typedKnown };

    // When the `cd` is what failed, no test ran.
    if (read.test === -1 || onlyCdFailed(read, result)) {
      if (commandFailed(read, result)) fail(errors, key, { ...failure, test: TEST_NAME_RE.test(command) });
      continue;
    }
    const state = result.is_error || showsFailure(result.text) ? 'fail' : succeeded ? 'pass' : 'unknown';
    if (state === 'unknown') {
      if (![...runs.values()].some((r) => r.line === line)) runs.set(key, { ...seen, line, read, dirKnown, command, state, counts: null, stamp: {} });
      // Something in the call can have failed, and it can have been the test.
      if (STRONG_ERROR_RE.test(result.text)) fail(errors, key, { ...failure, test: true });
      continue;
    }
    told.add(result);
    // Two sessions on two branches are two pieces of work, so what they compare holds the
    // branch. Only a certain place and time can be compared.
    const certain = dirKnown && result.at && branch && branch !== 'HEAD' && branch[0] !== '?';
    const stamp = certain ? { key: storedKey(`${branch}\n${line}`), at: result.at } : {};
    if (stamp.key) stamps.set(stamp.key, { at: stamp.at, state });
    for (const [k, r] of runs) if (r.line === line && r.state !== 'fail') runs.delete(k);
    runs.set(`${key}\n${state}`, { ...seen, ...failure, read, dirKnown, command, state, counts: countsOf(result.text), stamp });
  }

  const tests = [];
  const failing = []; // { text, owner }
  const found = []; // { text, owner, position }
  const snippetOf = (text) => redactSecrets((text || '').replace(/\s+/g, ' ').trim()).slice(0, 160);
  for (const run of runs.values()) {
    // The same test can pass in several lines, or in an unknown place. The card counts it once.
    if (run.state !== 'fail' && [...runs.values()].some((r) => r !== run && r.read.item === run.read.item
      && (run.dirKnown ? r.dirKnown && r.read.dir === run.read.dir && r.position > run.position && r.state !== 'unknown' : r.dirKnown || r.position > run.position))) continue;
    const { counts } = run;
    const entry = {
      command: redactSecrets(run.command).slice(0, 120),
      exitError: run.state === 'fail' && (run.result.is_error || !(counts && counts.failed)),
      passed: counts ? counts.passed : null,
      failed: counts ? counts.failed : null,
      ...run.stamp,
    };
    tests.push(entry);
    if (run.state !== 'fail') continue;
    failing.push({ text: failingLine(entry), owner: entry.key || null });
    if (!entry.failed) found.push({ text: snippetOf(run.result.text), owner: entry.key || null, position: run.position });
  }
  // Passes that are not the last word of an entry above. They still answer an earlier session.
  const passed = [...stamps].filter(([key, { state }]) => state === 'pass' && !tests.some((t) => t.key === key));
  if (passed.length) tests[0].passed_before = passed.map(([key, { at }]) => ({ key, at }));

  for (const { result, position: at, test } of errors.values()) {
    if (test || showsFailure(result.text)) failing.push({ text: snippetOf(result.text), owner: null });
    else found.push({ text: snippetOf(result.text), owner: null, position: at });
  }
  // Errors of look-ups, of calls that never ran and in ordinary output stand until any later
  // result shows no error.
  const ownResults = new Set(results.values());
  const ids = new Set([...results.keys()].map((use) => use.id).filter(Boolean));
  const outputs = toolEvents.filter((ev) => ev.kind === 'result' && (ownResults.has(ev) || !ids.has(ev.id)));
  const lastClean = position.get(outputs.filter((ev) => !ev.is_error && !ERROR_RE.test(ev.text)).pop()) ?? -1;
  for (const ev of outputs) {
    const at = position.get(ev);
    if (at >= lastClean && !told.has(ev) && (ev.is_error || STRONG_ERROR_RE.test(ev.text))) found.push({ text: snippetOf(ev.text), owner: null, position: at });
  }
  // Of the other errors, those since the last clean result come first, then the latest.
  const age = ({ position: at }) => (at >= lastClean ? at - toolEvents.length : toolEvents.length - at);
  found.sort((x, y) => age(x) - age(y));

  // One line can have several owners: two commands that both say "Exit code 1".
  const byText = new Map();
  for (const { text, owner } of [...failing, ...found]) {
    if (!text) continue;
    if (!byText.has(text)) byText.set(text, new Set());
    byText.get(text).add(owner);
  }
  // Every failing test is kept, and up to five other errors.
  const blockers = [...byText].slice(0, new Set(failing.map((f) => f.text).filter(Boolean)).size + MAX_OTHER_ERRORS);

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

const MAX_CHECKOUTS_READ = 5000;

// Every change of branch in a repository, oldest first, from git's log of HEAD:
// { since, now, moves }. Null when there is no such log, or when it does not agree with the
// branch that is checked out.
function readCheckouts(root) {
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined };
  const git = (...args) => execFileSync('git', ['-c', 'log.showSignature=false', ...args],
    { cwd: root, env, timeout: 1500, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 }).trim();
  try {
    if (!fs.existsSync(path.join(root, '.git'))) return null;
    const entries = git('log', '-g', `-n${MAX_CHECKOUTS_READ}`, '--date=unix', '--format=%gd %H %gs', 'HEAD', '--').split('\n').reverse();
    const branches = new Set(git('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n'));
    let now = '';
    try { now = git('symbolic-ref', '-q', 'HEAD').replace(/^refs\/heads\//, ''); } catch {} // a commit is checked out

    const moves = [];
    let since;
    for (const entry of entries) {
      const m = /^\S*@\{(\d+)\} (\S+) ?(.*)$/.exec(entry);
      if (!m) return null;
      const [at, sha, what] = [Number(m[1]), m[2], m[3]];
      const last = moves.length ? moves[moves.length - 1].at : since;
      if (at < last) return null; // times that were set by hand say nothing
      if (since === undefined) since = at;
      const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(what);
      const back = /: returning to refs\/heads\/(\S+)$/.exec(what) || /^Branch: renamed \S+ to refs\/heads\/(\S+)$/.exec(what);
      if (moved) moves.push({ at, from: branches.has(moved[1]) ? moved[1] : `?${moved[1]}`, to: moved[2], sha, branch: branches.has(moved[2]) });
      else if (back) moves.push({ at, from: '?', to: back[1], sha, branch: true });
      else if (/^[^:]*\(start\): checkout /.test(what)) moves.push({ at, from: '?', to: '', sha, branch: false });
    }
    const end = moves[moves.length - 1];
    if (end && (now ? end.to !== now : end.branch)) return null;
    return { since, now: now || '?', moves };
  } catch {
    return null;
  }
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

// A record of an earlier version lists every PR number that came up in any text, so no PR
// is shown from it. It does not say in which directory or on which branch a test ran, so
// a later pass in it settles nothing. The ledger file itself is never rewritten.
const readOldRecord = (r) => ({ ...r, prs: [] });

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
    checkoutsOf: once(readCheckouts),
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
    readCheckouts,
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
