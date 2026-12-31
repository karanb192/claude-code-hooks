#!/usr/bin/env node
/**
 * Nerf Receipts - a personal flight recorder for Claude Code quality
 *
 * Silently records YOUR own per-session quality signals, keyed by model ID and
 * Claude Code version, so that when the next "they nerfed it" wave hits you have
 * data instead of vibes. Zero interaction required. Signals tracked per session:
 *   - tool-failure rate         (failed tool calls / total tool calls)
 *   - same-file edit churn      (edit -> fail -> re-edit loops on one file)
 *   - stop-event count          (Stop/SubagentStop fires: turn-end frequency)
 *   - tokens-per-completed-task (transcript token usage / prompts answered)
 * At the next session start it shows a recent-sessions sparkline trend card and flags
 * meaningful shifts (>=25% relative change in the mean, heuristic: not a
 * significance test) that coincide with a model change
 * ("retry/failure rate +82% (5.0% → 9.1%) vs claude-x-1 since claude-x-2,
 * n=140": n is the count of sessions in the two compared runs that measured
 * that metric).
 *
 * Registers on 6 events (branch on hook_event_name):
 *   - PostToolUse / PostToolUseFailure : count every tool call, failure + churn
 *   - Stop / SubagentStop              : count turn-end events
 *   - SessionEnd                       : finalize + append the record to the ledger,
 *                                        leave a waiting card for the next session
 *   - SessionStart                     : show the trend card once for the waiting
 *                                        cards of this project, via systemMessage
 *                                        (the person sees it, the model does not)
 *
 * MODEL/VERSION SOURCING (verified against the hooks docs): hook input carries
 * a `model` field ONLY on SessionStart, and even there it is optional. So the
 * model is primarily recovered from the transcript JSONL: assistant lines
 * carry message.model (the dominant one across the session wins) and every
 * line carries a top-level `version` (the Claude Code version). Sessions with
 * no recoverable model bucket as "unknown"; the trend card says so and shift
 * detection excludes them rather than claiming a shift "since unknown".
 *
 * COST/TOKEN CAVEAT (verified, GitHub issue #11008): hooks do NOT receive
 * token/cost numbers in their input. Token counts are parsed from the transcript
 * JSONL at input.transcript_path (usage lives on assistant messages; a message
 * split across several JSONL lines repeats the same usage, so usage is deduped
 * by message id). When the transcript is absent/unparseable, token signals
 * degrade to null (omitted), never faked. Reads are capped (tail window) so a
 * huge transcript never blows up SessionEnd.
 *
 * Persists a JSONL ledger under ~/.claude/nerf-receipts/ (zero deps, no SQLite).
 * In-flight per-session state is an append-only JSONL event log (safe under
 * concurrent PostToolUse hooks: no read-modify-write races). Only counts, tool
 * call ids and edited file paths are persisted; tool inputs/commands/transcript
 * text never are, so secrets in commands cannot land in the ledger.
 * Logs meaningful events to ~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl
 *
 * Setup in .claude/settings.json:
 * {
 *   "hooks": {
 *     "PostToolUse":        [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js", "async": true }] }],
 *     "PostToolUseFailure": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js", "async": true }] }],
 *     "Stop":               [{ "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js", "async": true }] }],
 *     "SubagentStop":       [{ "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js", "async": true }] }],
 *     "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js" }] }],
 *     "SessionStart":       [{ "hooks": [{ "type": "command", "command": "node /path/to/nerf-receipts.js" }] }]
 *   }
 * }
 *
 * Or install it as a plugin (no settings.json edits, hooks auto-wired):
 *   /plugin install nerf-receipts@claude-code-hooks
 * The plugin also exposes the trend card on demand via /nerf-receipts:receipts,
 * which runs this script with `--render`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
const LOG_DIR = path.join(HOME, '.claude', 'hooks-logs');
const DATA_DIR = path.join(HOME, '.claude', 'nerf-receipts');
const LEDGER = path.join(DATA_DIR, 'sessions.jsonl');
const STATE_DIR = path.join(DATA_DIR, 'sessions'); // per-session in-flight event logs

// Cost/latency discipline: never parse more than this many transcript lines...
const MAX_TRANSCRIPT_LINES = 20000;
// ...and never read more than this many bytes (tail window on huge transcripts).
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
// Only tell a version/model story once at least this many sessions measured it.
const MIN_SESSIONS_FOR_TREND = 6;
// Trend card considers at most this many recent sessions.
const TREND_WINDOW = 200;
// Stamped on every record and in-flight tool event. Those up to 1.0.4 have none:
// their failure and prompt counts ran high, so next to newer ones they would
// show a false shift.
const COUNTING = 2;

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'nerf-receipts', ...data }) + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (unit-tested)
// ─────────────────────────────────────────────────────────────────────────────

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * Whether a PostToolUse result reports a failure. A call that fails arrives as
 * PostToolUseFailure, so this only covers built-in tools that return a refusal
 * as a normal result: `success: false` (SendMessage, TaskUpdate) or an `error`
 * string (NotebookEdit, Workflow). Free text is never read: output may mention
 * errors and still be a success. Nor is an MCP result: a server reports failure
 * with isError, which Claude Code turns into PostToolUseFailure, and any other
 * field is the tool's own data.
 */
function isToolFailure(toolResponse, toolName) {
  if (!toolResponse || typeof toolResponse !== 'object') return false;
  if (String(toolName || '').startsWith('mcp__')) return false;
  if (toolResponse.is_error === true || toolResponse.isError === true) return true;
  if (toolResponse.success === false) return true;
  if (typeof toolResponse.error === 'string' && toolResponse.error.trim()) return true;
  return SHELL_TOOLS.has(toolName) &&
    typeof toolResponse.exit_code === 'number' && toolResponse.exit_code !== 0;
}

/**
 * Resolve the file path an Edit/Write-family tool acted on (for churn tracking).
 */
function editTargetPath(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
  if (!EDIT_TOOLS.has(toolName)) return null;
  return toolInput.file_path || toolInput.notebook_path || toolInput.path || null;
}

/**
 * Fold one already-classified tool event ({failed, target}) into a mutable
 * in-flight session state. Returns the same state object (mutated).
 */
function applyFoldedTool(state, failed, target) {
  state.toolCalls = (state.toolCalls || 0) + 1;
  if (failed) state.toolFailures = (state.toolFailures || 0) + 1;

  if (target) {
    state.fileEdits = state.fileEdits || {};
    const f = state.fileEdits[target] || { edits: 0, fails: 0, churn: 0, lastFailed: false };
    f.edits += 1;
    // edit -> fail -> re-edit loop: a re-edit that arrives right after a failure
    // on the same file counts as one unit of churn.
    if (f.lastFailed) f.churn += 1;
    f.lastFailed = failed;
    if (failed) f.fails += 1;
    state.fileEdits[target] = f;
  }
  return state;
}

/**
 * Fold a single PostToolUse event into a mutable in-flight session state.
 * Returns the same state object (mutated) for convenience.
 */
function applyToolEvent(state, toolName, toolInput, toolResponse) {
  return applyFoldedTool(state, isToolFailure(toolResponse, toolName), editTargetPath(toolName, toolInput));
}

/**
 * Of two events for one call, the one whose edit target counts: one that has a
 * target, then the failed one, then the path that sorts first. Hooks run in
 * parallel, so the choice must not depend on which event was logged first.
 */
function preferredTarget(a, b) {
  if (!a.target || !b.target) return a.target ? a : b;
  if (a.failed !== b.failed) return a.failed ? a : b;
  return a.target <= b.target ? a : b;
}

/**
 * Fold an append-only event log (see appendStateEvent) into a session state.
 * Hooks from managed settings can get PostToolUse for a failed call as well as
 * PostToolUseFailure, so events sharing a tool_use_id are one call: failed if
 * either says so, with the target preferredTarget picks. Tool events an older
 * version classified are not folded, only noted in `oldCounting`.
 */
function foldState(events) {
  const state = { toolCalls: 0, toolFailures: 0, fileEdits: {}, stopEvents: 0 };
  const calls = [];
  const byId = new Map();
  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.t === 'tool') {
      if (ev.counting !== COUNTING) { state.oldCounting = true; continue; }
      const event = { failed: !!ev.failed, target: typeof ev.target === 'string' && ev.target ? ev.target : null };
      const call = ev.id ? byId.get(ev.id) : null;
      if (call) {
        call.failed = call.failed || event.failed;
        call.source = preferredTarget(call.source, event);
      } else {
        calls.push({ failed: event.failed, source: event });
        if (ev.id) byId.set(ev.id, calls[calls.length - 1]);
      }
    } else if (ev.t === 'stop') {
      state.stopEvents += 1;
    } else if (ev.t === 'meta') {
      if (typeof ev.model === 'string' && ev.model) state.model = ev.model;
      if (typeof ev.cc_version === 'string' && ev.cc_version) state.cc_version = ev.cc_version;
    }
  }
  for (const call of calls) applyFoldedTool(state, call.failed, call.source.target);
  return state;
}

/**
 * Sum edit-churn across all files in an in-flight session state.
 */
function totalChurn(state) {
  const files = state.fileEdits || {};
  return Object.values(files).reduce((n, f) => n + (f.churn || 0), 0);
}

const EMPTY_TRANSCRIPT_STATS = Object.freeze({
  inputTokens: null, outputTokens: null, totalTokens: null, userPrompts: 0, model: null, ccVersion: null,
});

// User rows Claude Code writes itself: `!` shell input and output, built-in
// commands such as /compact, background-task notices and interrupt markers.
const GENERATED_TAG = /\s*<(bash-(?:input|stdout|stderr)|local-command-[a-z]+|command-(?:name|message|args)|task-notification)>/y;
const INTERRUPT_MARKER = /\s*\[Request interrupted by user(?: for tool use)?\]/y;
// Who can start a task. Rows without an origin come from `claude -p` and older
// versions; the other kinds (task-notification, peer, ...) are not a person.
const PROMPT_ORIGINS = new Set(['human', 'channel']);

/**
 * Whether a text is nothing but complete generated blocks. Each block has to end
 * at its own closing tag, and anything else than whitespace around them makes the
 * text a prompt that quotes them. <command-message> and <command-args> belong to
 * the built-in command named before them: a custom command, which is a prompt,
 * starts with <command-message>.
 */
function isGeneratedText(text) {
  const end = text.trimEnd().length;
  let at = 0;
  let inCommand = false;
  while (at < end) {
    INTERRUPT_MARKER.lastIndex = at;
    if (INTERRUPT_MARKER.test(text)) {
      at = INTERRUPT_MARKER.lastIndex;
      inCommand = false;
      continue;
    }
    GENERATED_TAG.lastIndex = at;
    const open = GENERATED_TAG.exec(text);
    if (!open) return false;
    const tag = open[1];
    const commandPart = tag === 'command-message' || tag === 'command-args';
    if (commandPart && !inCommand) return false;
    inCommand = commandPart || tag === 'command-name';
    const bodyStart = GENERATED_TAG.lastIndex;
    const close = text.indexOf(`</${tag}>`, bodyStart);
    if (close < 0 || text.slice(bodyStart, close).includes(`<${tag}>`)) return false;
    at = close + tag.length + 3;
  }
  return true;
}

function hasPromptContent(content, sentByPerson) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks)) return false;
  return blocks.some((b) => b && (b.type === 'image' || b.type === 'document' ||
    (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '' &&
      (sentByPerson || !isGeneratedText(b.text)))));
}

/**
 * Whether a transcript row is a prompt someone sent. A message sent while
 * Claude is working is stored as a queued_command attachment, not a user row.
 */
function isPromptRow(row) {
  if (row.isSidechain || row.isMeta || row.isCompactSummary) return false;
  const queued = row.type === 'attachment' && row.attachment && row.attachment.type === 'queued_command' &&
    row.attachment.commandMode === 'prompt' ? row.attachment : null;
  if (row.type !== 'user' && !queued) return false;
  const origin = queued ? queued.origin : row.origin;
  const kind = origin && origin.kind;
  if (kind && !PROMPT_ORIGINS.has(kind)) return false;
  return hasPromptContent(queued ? queued.prompt : (row.message && row.message.content) || row.content, !!kind);
}

/**
 * Parse a transcript JSONL string into token/prompt/model aggregates.
 * Returns { inputTokens, outputTokens, totalTokens, userPrompts, model, ccVersion }
 * with nulls when nothing usable is found. Bounded by MAX_TRANSCRIPT_LINES.
 *
 * Real-transcript quirks handled (verified against ~/.claude/projects JSONL):
 *   - one assistant message spans several lines (one per content block), each
 *     repeating the same message.usage -> dedupe usage by message id;
 *   - other row types can carry a user or assistant message too (an
 *     api-request-blob repeats what was sent), so only the row's own type counts;
 *   - many "user" lines are not genuine prompts (see isPromptRow);
 *   - assistant lines carry message.model ("<synthetic>" entries are skipped);
 *   - every line carries a top-level `version` = the Claude Code version.
 */
function parseTranscript(raw) {
  if (!raw || typeof raw !== 'string') return { ...EMPTY_TRANSCRIPT_STATS };
  let lines = raw.split('\n');
  if (lines.length > MAX_TRANSCRIPT_LINES) lines = lines.slice(-MAX_TRANSCRIPT_LINES);

  const usageById = new Map();
  const modelCounts = new Map();
  let userPrompts = 0;
  let ccVersion = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg || typeof msg !== 'object') continue;

    if (typeof msg.version === 'string' && msg.version) ccVersion = msg.version;

    if (isPromptRow(msg)) userPrompts += 1;
    if (msg.type !== 'assistant') continue;

    const model = msg.message && msg.message.model;
    if (typeof model === 'string' && model && !model.startsWith('<')) {
      modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    }

    // Dedupe usage by message id: a message split across N content-block lines
    // repeats the same usage N times.
    const usage = (msg.message && msg.message.usage) || msg.usage;
    if (usage && typeof usage === 'object') {
      const key = (msg.message && msg.message.id) || msg.uuid || `line-${i}`;
      usageById.set(key, usage);
    }
  }

  // Dominant assistant model across the session (ties -> last seen wins).
  let model = null;
  let best = 0;
  for (const [m, c] of modelCounts) {
    if (c >= best) { best = c; model = m; }
  }

  if (usageById.size === 0) {
    return { ...EMPTY_TRANSCRIPT_STATS, userPrompts, model, ccVersion };
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (const usage of usageById.values()) {
    inputTokens += (usage.input_tokens || 0) +
      (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    outputTokens += usage.output_tokens || 0;
  }
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, userPrompts, model, ccVersion };
}

/**
 * Read a transcript file from disk into parsed aggregates. Degrades to nulls.
 * Huge transcripts are read as a bounded tail window (dropping the first
 * partial line) so memory and latency stay flat; tokens and prompts remain
 * self-consistent because both come from the same window.
 */
function readTranscriptStats(transcriptPath) {
  try {
    if (!transcriptPath || typeof transcriptPath !== 'string' || !fs.existsSync(transcriptPath)) {
      return { ...EMPTY_TRANSCRIPT_STATS };
    }
    const size = fs.statSync(transcriptPath).size;
    let raw;
    if (size > MAX_TRANSCRIPT_BYTES) {
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.alloc(MAX_TRANSCRIPT_BYTES);
        const read = fs.readSync(fd, buf, 0, MAX_TRANSCRIPT_BYTES, size - MAX_TRANSCRIPT_BYTES);
        raw = buf.toString('utf-8', 0, read);
      } finally {
        fs.closeSync(fd);
      }
      const nl = raw.indexOf('\n');
      raw = nl >= 0 ? raw.slice(nl + 1) : '';
    } else {
      raw = fs.readFileSync(transcriptPath, 'utf-8');
    }
    return parseTranscript(raw);
  } catch {
    return { ...EMPTY_TRANSCRIPT_STATS };
  }
}

/**
 * Build the finalized per-session ledger record from in-flight state + transcript.
 * Model/version precedence: transcript (what actually generated) > hook input /
 * SessionStart-provided > "unknown".
 */
function buildSessionRecord(state, transcriptStats, meta) {
  const toolCalls = state.toolCalls || 0;
  const toolFailures = state.toolFailures || 0;
  const churn = totalChurn(state);
  // Part of the session was counted by an older version: its tool figures are
  // unknown, while stops and transcript figures still hold.
  const counted = !state.oldCounting;
  const stopEvents = state.stopEvents || 0;
  const tokens = transcriptStats && transcriptStats.totalTokens;
  const prompts = (transcriptStats && transcriptStats.userPrompts) || 0;
  const tokensPerTask = tokens != null && prompts > 0 ? Math.round(tokens / prompts) : null;
  const model = (transcriptStats && transcriptStats.model) ||
    (meta.model && meta.model !== 'unknown' ? meta.model : null) || 'unknown';
  const ccVersion = (transcriptStats && transcriptStats.ccVersion) ||
    (meta.cc_version && meta.cc_version !== 'unknown' ? meta.cc_version : null) || 'unknown';

  return {
    ts: new Date().toISOString(),
    counting: COUNTING,
    session_id: meta.session_id || null,
    model,
    cc_version: ccVersion,
    cwd: meta.cwd || null,
    tool_calls: counted ? toolCalls : null,
    tool_failures: counted ? toolFailures : null,
    failure_rate: !counted ? null : toolCalls > 0 ? +(toolFailures / toolCalls).toFixed(4) : 0,
    edit_churn: counted ? churn : null,
    stop_events: stopEvents,
    total_tokens: tokens != null ? tokens : null,
    prompts,
    tokens_per_task: tokensPerTask,
  };
}

/**
 * Extract model + Claude Code version from a hook payload (best-effort).
 * Per the hooks docs only SessionStart (optionally) carries `model`; there is
 * no model env var, so no env fallback: the transcript is the real source.
 */
function extractMeta(data) {
  const model = typeof data.model === 'string' && data.model ? data.model : 'unknown';
  const cc_version = data.cc_version || data.claude_code_version || 'unknown';
  return { model, cc_version, session_id: data.session_id, cwd: data.cwd };
}

// ─────────────────────────────────────────────────────────────────────────────
// Trend analysis (unit-tested)
// ─────────────────────────────────────────────────────────────────────────────

function mean(arr) {
  const nums = arr.filter((n) => typeof n === 'number' && isFinite(n));
  if (!nums.length) return null;
  return nums.reduce((a, b) => a + b, 0) / nums.length;
}

/**
 * A session's value for one metric, or null when the session did not measure it.
 * A session without tool calls has no failure rate or edit churn; its record
 * says 0.
 */
function measured(record, key) {
  if (key !== 'tokens_per_task' && record.tool_calls === 0) return null;
  const v = record[key];
  return typeof v === 'number' && isFinite(v) ? v : null;
}

const METRICS = [
  { key: 'failure_rate', name: 'failure rate', format: (v) => `${(v * 100).toFixed(1)}%`, shiftLabel: 'retry/failure rate' },
  { key: 'tokens_per_task', name: 'tokens/task', format: (v) => String(Math.round(v)), shiftLabel: 'tokens per task' },
  { key: 'edit_churn', name: 'edit churn', format: (v) => v.toFixed(1) },
];

const SPARK_CHARS = '▁▂▃▄▅▆▇█';

/**
 * Render a unicode sparkline for a numeric series.
 */
function sparkline(series) {
  const nums = series.filter((n) => typeof n === 'number' && isFinite(n));
  if (nums.length === 0) return '';
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  return series
    .map((n) => {
      if (typeof n !== 'number' || !isFinite(n)) return ' ';
      const idx = Math.min(SPARK_CHARS.length - 1, Math.floor(((n - min) / span) * (SPARK_CHARS.length - 1)));
      return SPARK_CHARS[idx];
    })
    .join('');
}

const measuredAnything = (record) => METRICS.some((m) => measured(record, m.key) != null);

/**
 * What the ledger holds for a trend: the records that can be compared (see
 * COUNTING) and measured something, the most recent of them, and how many of
 * those measured each metric. A metric needs MIN_SESSIONS_FOR_TREND of them.
 */
function trendData(ledger) {
  const counted = (ledger || []).filter((r) => r.counting === COUNTING);
  const records = counted.filter(measuredAnything);
  const recent = records.slice(-TREND_WINDOW);
  const sessions = {};
  for (const m of METRICS) sessions[m.key] = recent.filter((r) => measured(r, m.key) != null).length;
  return {
    records,
    recent,
    sessions,
    mostSessions: Math.max(...Object.values(sessions)),
    oldCount: (ledger || []).length - counted.length,
    unmeasuredCount: counted.length - records.length,
  };
}

/**
 * Compare the most-recent model run against the run just before it and report
 * shifts on failure_rate and tokens_per_task (>= threshold relative change in
 * the mean, both runs >= minPerGroup sessions that measured that metric). Runs
 * are CONTIGUOUS stretches of the same model in chronological order: this keeps
 * eras honest when a user bounces between models (A, B, A never blames B for
 * A's numbers), and n is the number of sessions behind that metric's two means.
 * Sessions with an unknown model are never used to claim a shift.
 * Returns { shifts, tooFew }: tooFew names the metrics a model change left
 * without enough data to compare.
 */
function compareRuns(records, opts = {}) {
  const minPerGroup = opts.minPerGroup !== undefined ? opts.minPerGroup : 3;
  const threshold = opts.threshold !== undefined ? opts.threshold : 0.25; // 25% relative change

  const runs = [];
  for (const r of records) {
    const key = r.model || 'unknown';
    const last = runs[runs.length - 1];
    if (last && last.model === key) last.records.push(r);
    else runs.push({ model: key, records: [r] });
  }
  if (runs.length < 2) return { shifts: [], tooFew: [] };

  const curr = runs[runs.length - 1];
  const prev = runs[runs.length - 2];
  const shiftMetrics = METRICS.filter((m) => m.shiftLabel);
  if (curr.model === 'unknown' || prev.model === 'unknown') {
    return { shifts: [], tooFew: shiftMetrics.map((m) => m.name) };
  }

  const shifts = [];
  const tooFew = [];
  for (const m of shiftMetrics) {
    const beforeValues = prev.records.map((r) => measured(r, m.key)).filter((v) => v != null);
    const afterValues = curr.records.map((r) => measured(r, m.key)).filter((v) => v != null);
    if (beforeValues.length < minPerGroup || afterValues.length < minPerGroup) {
      tooFew.push(m.name);
      continue;
    }
    const before = mean(beforeValues);
    const after = mean(afterValues);
    if (before == null || after == null || before === 0) continue;
    const rel = (after - before) / before;
    if (Math.abs(rel) >= threshold) {
      shifts.push({
        metric: m.key,
        label: m.shiftLabel,
        before,
        after,
        relChange: rel,
        direction: rel > 0 ? 'up' : 'down',
        fromModel: prev.model,
        toModel: curr.model,
        n: beforeValues.length + afterValues.length,
      });
    }
  }
  return { shifts, tooFew };
}

function detectShifts(records, opts) {
  return compareRuns(records, opts).shifts;
}

function pct(n) {
  const sign = n > 0 ? '+' : '';
  return `${sign}${Math.round(n * 100)}%`;
}

/**
 * Wrap text to rows of at most `width` characters, indenting every row after
 * the first. A word longer than a row continues on the next one, so a long
 * model id is never cut short.
 */
function wrapText(text, width, indent = '  ') {
  const rows = [];
  let line = '';
  for (let word of text.split(' ')) {
    if (line.trim() && [...line, ...word].length + 1 > width) {
      rows.push(line);
      line = indent;
    }
    if (line.trim()) line += ' ';
    while ([...line, ...word].length > width) {
      const room = width - [...line].length;
      rows.push(line + [...word].slice(0, room).join(''));
      word = [...word].slice(room).join('');
      line = indent;
    }
    line += word;
  }
  if (line.trim()) rows.push(line);
  return rows;
}

/**
 * Render the shareable trend card (plain text, screenshot-friendly).
 */
function renderTrendCard(ledger) {
  const { records, recent, sessions, mostSessions, oldCount, unmeasuredCount } = trendData(ledger);
  if (mostSessions < MIN_SESSIONS_FOR_TREND) return null;
  const window = recent.slice(-14); // last ~14 sessions for the sparkline

  // Clamp every body row to the card width (matching the 64-char borders) so
  // long values can't break the frame. A shift line is wrapped instead: its
  // model ids and n are the point of it.
  const row = (text) => ('│ ' + text).slice(0, 62).padEnd(62) + ' │';

  const lines = [];
  lines.push('╭─ NERF RECEIPTS ── your own session flight recorder ──────────╮');
  lines.push(row(`sessions recorded: ${String(records.length).padEnd(6)}   window: last ${recent.length}`));
  lines.push('├──────────────────────────────────────────────────────────────┤');
  for (const m of METRICS) {
    const name = m.name.padEnd(14);
    if (sessions[m.key] < MIN_SESSIONS_FOR_TREND) {
      lines.push(row(`${name} not enough data: ${sessions[m.key]} of ${MIN_SESSIONS_FOR_TREND} sessions`));
      continue;
    }
    const average = mean(recent.map((r) => measured(r, m.key)));
    lines.push(row(`${name} ${sparkline(window.map((r) => measured(r, m.key))).padEnd(16)} avg ${m.format(average)}`));
  }

  const { shifts, tooFew } = compareRuns(recent);
  lines.push('├──────────────────────────────────────────────────────────────┤');
  if (shifts.length) {
    for (const s of shifts) {
      const { format } = METRICS.find((m) => m.key === s.metric);
      const detail = `${s.label} ${pct(s.relChange)} (${format(s.before)} → ${format(s.after)})`;
      const warning = `⚠ ${detail} vs ${s.fromModel} since ${s.toModel}, n=${s.n}`;
      lines.push(...wrapText(warning, 60).map(row));
    }
    lines.push(row(`  it's not in your head: you have the receipts.`));
  } else if (tooFew.length < METRICS.filter((m) => m.shiftLabel).length) {
    lines.push(row('no meaningful model/version shift detected.'));
  }
  if (tooFew.length) lines.push(row(`not enough data to compare models: ${tooFew.join(', ')}`));

  // Be honest about degraded data: unknown-model sessions never drive claims.
  const unknownCount = recent.filter((r) => !r.model || r.model === 'unknown').length;
  if (unknownCount > 0) {
    lines.push(row(`note: ${unknownCount}/${recent.length} sessions missing a model id`));
  }
  if (oldCount > 0) lines.push(row(`note: sessions left out, recorded before 1.0.5: ${oldCount}`));
  if (unmeasuredCount > 0) lines.push(row(`note: sessions left out, nothing measured: ${unmeasuredCount}`));
  lines.push('╰──────────────────────────────────────────────────────────────╯');
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger / state persistence
// ─────────────────────────────────────────────────────────────────────────────

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
}

function statePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(STATE_DIR, `${safe}.jsonl`);
}

/**
 * Append one event to the per-session in-flight log. Append-only JSONL: safe
 * under concurrent hook invocations (parallel tool calls), unlike a
 * read-modify-write state blob which would drop events.
 * Events: {t:'tool', counting, id, failed, target} | {t:'stop'} | {t:'meta', model?, cc_version?}
 */
function appendStateEvent(sessionId, event) {
  try {
    ensureDirs();
    fs.appendFileSync(statePath(sessionId), JSON.stringify(event) + '\n');
  } catch {}
}

function readStateEvents(sessionId) {
  try {
    const p = statePath(sessionId);
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && typeof e === 'object');
  } catch {
    return [];
  }
}

function clearState(sessionId) {
  try { fs.unlinkSync(statePath(sessionId)); } catch {}
}

/** Throws when the record cannot be written: the session's state is then kept, and no card is left. */
function appendLedger(record) {
  ensureDirs();
  fs.appendFileSync(LEDGER, JSON.stringify(record) + '\n');
}

/** With `strict` an unreadable ledger throws; one that is not there is always empty. */
function readLedger(strict = false) {
  try {
    return fs.readFileSync(LEDGER, 'utf-8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw e;
    return [];
  }
}

// >>> waiting-cards
// Claude Code discards what a hook returns at SessionEnd. So SessionEnd saves a
// waiting card, and the next SessionStart in the same project returns its text as
// `systemMessage`, which is shown to the person and is not sent to the model.
// A waiting card names the session and holds what the plugin needs to build the
// text when it is shown, so totals are never older than the ledger.
// This block is the same in every plugin that carries it
// (tests/waiting-cards.test.js); each plugin installs alone.

const MAX_WAITING = 20; // a setup without the SessionStart entry must not pile up files
const LOCK_MS = 10 * 60 * 1000; // no hook runs longer: Claude Code stops it at 600 seconds
const WAITING_NAME = /^waiting-card-\d{13}-([0-9a-f]{32})\.json$/;
const LOCK_NAME = /^showing-(\d{13})-[0-9a-f]{32}\.lock$/;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Whether a person is looking at this session. `claude -p` does not display a
 * systemMessage, so it must not use up a card. Neither variable is documented:
 * both were read from a running 2.1.358, and the second is for a version that
 * does not set the first. Without both the answer is yes.
 */
function isAttended(env = process.env) {
  if (env.CLAUDE_CODE_SESSION_ATTENDED) return env.CLAUDE_CODE_SESSION_ATTENDED !== '0';
  return !/^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT || '');
}

/** One spelling per folder: links resolved, also above a part that no longer exists. */
function realFolder(dir) {
  if (!dir) return '';
  try { return fs.realpathSync.native(dir); } catch {}
  const parent = path.dirname(dir);
  return parent === dir ? dir : path.join(realFolder(parent), path.basename(dir));
}

/** The folder the session started in. `cwd` follows Claude's `cd`, so it is only the fallback. */
const projectOf = (data) => realFolder(process.env.CLAUDE_PROJECT_DIR || data.cwd);

/**
 * Names the folder that is at this path now, so that another one put in its place, or
 * a link that leads elsewhere since, does not pass for it. Throws when there is none.
 * The device number is left out: it can change with a restart.
 */
const folderKey = (dir) => sha256(`${realFolder(dir)}\n${fs.statSync(dir, { bigint: true }).ino}`);

// lstat, so that a link is not taken for the folder or file it points to
const isFolder = (dir) => { try { return fs.lstatSync(dir).isDirectory(); } catch { return false; } };
const namesIn = (dir) => { try { return isFolder(dir) ? fs.readdirSync(dir) : []; } catch { return []; } };

/**
 * A waiting card, or null for anything this plugin did not write for this project
 * and for a file that cannot be read now. Nothing else may be deleted.
 */
function readCard(dir, name, plugin, project) {
  const [, id] = WAITING_NAME.exec(name) || [];
  if (!id) return null;
  const file = path.join(dir, name);
  let fd;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const c = JSON.parse(fs.readFileSync(fd, 'utf8'));
    const own = c && c.waiting_card === 1 && c.id === id && c.plugin === plugin && c.project === folderKey(project) &&
      typeof c.ended_at === 'string' && c.data && typeof c.data === 'object';
    return own ? { ...c, name } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** Save the card of the session that is ending. `own` is what the plugin needs to build its text. */
function saveCard(dir, plugin, data, own) {
  if (!isAttended()) return false;
  const project = projectOf(data);
  const now = Date.now();
  const id = crypto.randomBytes(16).toString('hex'); // sessions that end together get a file each
  const file = path.join(dir, `waiting-card-${now}-${id}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!isFolder(dir)) return false;
    const fd = fs.openSync(`${file}.tmp`, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({
        waiting_card: 1, id, plugin, project: folderKey(project),
        session_id: data.session_id || null, folder: path.basename(project), ended_at: new Date(now).toISOString(), data: own,
      }));
      fs.closeSync(fd);
      fs.renameSync(`${file}.tmp`, file); // no half card ever has the final name
    } catch {
      try { fs.unlinkSync(`${file}.tmp`); } catch {}
      return false;
    }
  } catch { return false; }
  const waiting = namesIn(dir).sort().map((n) => readCard(dir, n, plugin, project)).filter(Boolean);
  for (const old of waiting.slice(0, -MAX_WAITING)) try { fs.unlinkSync(path.join(dir, old.name)); } catch {}
  return true;
}

/**
 * The waiting cards, oldest first, for one session start at a time. Each start adds
 * a lock file of its own and then looks for others: of two starts at least the later
 * one sees the other, and a start that sees one takes nothing. Both may, and then the
 * cards wait. The caller ends with settle(true) once the text is printed, which
 * removes the cards, or settle(false), which leaves them. A killed start leaves its
 * lock, and the cards wait until that has expired. `usable` says of a card whether
 * the plugin can still show it; any other is left where it is.
 */
function takeCards(dir, plugin, data, usable = () => true) {
  const none = { cards: [], settle: () => {} };
  // compact and fork do not start a new session in front of the person
  if (!isAttended() || !['startup', 'resume', 'clear'].includes(data.source)) return none;
  if (!namesIn(dir).some((n) => WAITING_NAME.test(n))) return none;

  const lock = `showing-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.lock`;
  try { fs.closeSync(fs.openSync(path.join(dir, lock), 'wx')); } catch { return none; }
  const project = projectOf(data);
  const cards = [];
  let open = true;
  const settle = (shown) => {
    if (!open) return;
    open = false;
    for (const c of shown ? cards : []) {
      try { if (readCard(dir, c.name, plugin, project)) fs.unlinkSync(path.join(dir, c.name)); } catch {}
    }
    try { fs.unlinkSync(path.join(dir, lock)); } catch {}
  };
  const names = namesIn(dir).sort();
  const held = names.some((n) => n !== lock && LOCK_NAME.test(n) && Date.now() - Number(LOCK_NAME.exec(n)[1]) < LOCK_MS);
  if (names.includes(lock) && !held) {
    cards.push(...names.map((n) => readCard(dir, n, plugin, project)).filter((c) => c && usable(c)));
  }
  if (!cards.length) settle(false);
  return { cards, settle };
}

/** Print the hook's answer, and settle the cards by whether it could be written. */
function printAndSettle(output, settle) {
  return new Promise((resolve) => {
    const end = (written) => { settle(written); resolve(); };
    process.stdout.once('error', () => end(false));
    process.stdout.write(JSON.stringify(output) + '\n', (err) => end(!err));
  });
}

const printable = (text) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ''); // names must not carry terminal codes

/** Which session the text is from and when that ended; the other sessions since the last card by name. */
function cardsHeading(plugin, cards) {
  const time = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? 'at an unknown time' : new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ');
  };
  const from = (c) => `session ${c.session_id || '(no id)'}${c.folder ? ` in ${c.folder}` : ''}, ended ${time(c.ended_at)}`
    .replace(/\s+/g, ' ');
  const earlier = cards.slice(0, -1);
  const named = earlier.slice(-5).map((c) => `  ${from(c)}`);
  if (earlier.length > named.length) named.unshift(`  ${earlier.length - named.length} older`);
  return [
    `${plugin}: card from ${from(cards[cards.length - 1])}`,
    ...(named.length ? ['Also ended since the last card:', ...named] : []),
  ].join('\n');
}
// <<< waiting-cards

const PLUGIN = 'nerf-receipts';
const waitingDir = (data) => path.join(DATA_DIR, 'projects', sha256(projectOf(data)), 'waiting-cards');

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handlePostToolUse(data, forceFailed = false) {
  const failed = forceFailed || isToolFailure(data.tool_response, data.tool_name);
  const target = editTargetPath(data.tool_name, data.tool_input);
  // Only the call id, failure bit + edit target path are persisted: never tool
  // inputs/commands (which can contain secrets).
  appendStateEvent(data.session_id, { t: 'tool', counting: COUNTING, id: data.tool_use_id, failed, target });
  return '{}';
}

function handleStop(data) {
  appendStateEvent(data.session_id, { t: 'stop' });
  return '{}';
}

function handleSessionEnd(data) {
  const events = readStateEvents(data.session_id); // since the session started or last ended
  const state = foldState(events);
  const meta = extractMeta(data);
  if (state.model) meta.model = state.model;
  if (state.cc_version) meta.cc_version = state.cc_version;
  const transcriptStats = readTranscriptStats(data.transcript_path);
  const record = buildSessionRecord(state, transcriptStats, meta);

  // Don't pollute the ledger with empty no-op sessions.
  if (record.tool_calls === 0 && record.stop_events === 0 && record.total_tokens == null) {
    clearState(data.session_id);
    return '{}';
  }

  appendLedger(record);
  clearState(data.session_id);
  log({
    level: 'RECORDED',
    session_id: record.session_id,
    model: record.model,
    failure_rate: record.failure_rate,
    edit_churn: record.edit_churn,
    tokens_per_task: record.tokens_per_task,
  });

  // A resumed session that did nothing repeats its old transcript figures, so ask for
  // events too.
  const didSomething = events.some((e) => e.t === 'tool' || e.t === 'stop');
  if (didSomething && measuredAnything(record) && trendIsReady() && saveCard(waitingDir(data), PLUGIN, data, {})) {
    log({ level: 'TREND_CARD', sessions: 'session-end' });
  }
  return '{}';
}

/** renderTrendCard gives no card until there are enough sessions to tell an honest story. */
function trendIsReady() {
  try { return renderTrendCard(readLedger(true)) !== null; } catch { return true; } // looked at again when shown
}

function buildCard(cards) {
  const trend = renderTrendCard(readLedger(true));
  return trend && printable(`${cardsHeading(PLUGIN, cards)}\nTotals as of now:\n${trend}`);
}

/**
 * Returns the hook's answer, and the call that says whether it reached Claude Code.
 * Without a text to show, the cards stay where they are.
 */
function handleSessionStart(data) {
  // SessionStart is the only event documented to (optionally) carry the model
  // id: stash it so SessionEnd can attribute the session even when the
  // transcript is missing or unreadable.
  if (typeof data.model === 'string' && data.model) {
    appendStateEvent(data.session_id, { t: 'meta', model: data.model });
  }
  const { cards, settle } = takeCards(waitingDir(data), PLUGIN, data);
  let card = null;
  try {
    if (cards.length) card = buildCard(cards);
  } finally {
    if (!card) settle(false);
  }
  if (!card) return { output: {}, settle };
  return {
    output: { systemMessage: card },
    settle: (shown) => {
      settle(shown);
      if (shown) log({ level: 'CARD_SHOWN', session_id: data.session_id, from: cards.map((c) => c.session_id) });
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// On-demand render (powers the /nerf-receipts:receipts skill)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Print the same trend card the hooks show at the next session start, straight to
 * stdout, so you never have to wait for it. Reads the personal ledger
 * (~/.claude/nerf-receipts/sessions.jsonl). Degrades to a friendly message when
 * the ledger is empty or hasn't yet reached MIN_SESSIONS_FOR_TREND. Never throws
 * and never prints a hook JSON envelope: this is human-facing plain text.
 */
function renderCli() {
  try {
    const records = readLedger();
    const card = renderTrendCard(records);
    if (card) {
      process.stdout.write(card + '\n');
      return;
    }
    if (!records.length) {
      process.stdout.write(
        'No nerf-receipts data recorded yet.\n' +
        'Keep using Claude Code: the hooks quietly record your per-session quality\n' +
        'signals (failure rate, edit churn, tokens/task) as you work. Then run\n' +
        '/nerf-receipts:receipts again to see your model-quality trend card.\n'
      );
    } else {
      const { mostSessions, oldCount, unmeasuredCount } = trendData(records);
      process.stdout.write(
        `Measured sessions so far: ${mostSessions}. ` +
        `An honest trend card needs at least ${MIN_SESSIONS_FOR_TREND} that measured the same signal.\n` +
        (oldCount > 0
          ? `Left out: ${oldCount} recorded before 1.0.5, which counted failures and prompts too high.\n`
          : '') +
        (unmeasuredCount > 0
          ? `Left out: ${unmeasuredCount} that measured nothing (no tool calls counted, no token data).\n`
          : '') +
        'Keep using Claude Code and check back after a few more sessions.\n'
      );
    }
  } catch (e) {
    process.stdout.write('nerf-receipts: could not render trend card (' + (e && e.message) + ')\n');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    return console.log('{}');
  }

  try {
    if (!data || typeof data !== 'object') return console.log('{}');
    const event = data.hook_event_name;

    switch (event) {
      case 'PostToolUse':
        return console.log(handlePostToolUse(data));
      case 'PostToolUseFailure':
        return console.log(handlePostToolUse(data, true));
      case 'Stop':
      case 'SubagentStop':
        return console.log(handleStop(data));
      case 'SessionEnd':
        return console.log(handleSessionEnd(data));
      case 'SessionStart': {
        const { output, settle } = handleSessionStart(data);
        return await printAndSettle(output, settle);
      }
      default:
        return console.log('{}');
    }
  } catch (e) {
    log({ level: 'ERROR', error: e && e.message });
    return console.log('{}');
  }
}

if (require.main === module) {
  if (process.argv.includes('--render')) {
    renderCli();
  } else {
    main();
  }
} else {
  module.exports = {
    isToolFailure,
    editTargetPath,
    applyToolEvent,
    foldState,
    totalChurn,
    parseTranscript,
    readTranscriptStats,
    buildSessionRecord,
    extractMeta,
    mean,
    sparkline,
    wrapText,
    detectShifts,
    renderTrendCard,
    renderCli,
    MIN_SESSIONS_FOR_TREND,
    COUNTING,
    MAX_TRANSCRIPT_BYTES,
    // persistence (exported for hermetic integration-ish unit tests)
    appendLedger,
    readLedger,
    appendStateEvent,
    readStateEvents,
    clearState,
    LEDGER,
    DATA_DIR,
  };
}
