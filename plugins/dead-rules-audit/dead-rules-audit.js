#!/usr/bin/env node
/**
 * Dead Rules Audit - CLAUDE.md compliance flight-recorder (observability)
 *
 * Parses CLAUDE.md into numbered atomic rules at SessionStart, then on every
 * Edit/Write passively tallies: per rule: how often it was RELEVANT to the
 * change and whether it was FOLLOWED or VIOLATED. Tallies persist in one local
 * ledger per project under ~/.claude/dead-rules-audit/projects/. At SessionEnd
 * (and on manual invocation) it renders that project's worst-first compliance
 * scorecard: rule text, times relevant, times violated, compliance %, plus a
 * "promote to hook?" suggestion for chronically-ignored rules. Zero deps, zero
 * network, fully deterministic.
 *
 * Registers on THREE events (branch on hook_event_name):
 *   - SessionStart : parse CLAUDE.md, snapshot which rules loaded this session
 *   - PostToolUse (Edit|MultiEdit|Write) : score the diff against each rule, update ledger
 *   - SessionEnd   : render the compliance scorecard via `systemMessage`
 * The SessionEnd scorecard is surfaced to you through `systemMessage` (a
 * universal hook-output field the docs show to the user across all events) and
 * is ALSO persisted to ~/.claude/hooks-logs/<date>.jsonl (SCORECARD entries) so
 * it stays durable and re-viewable. You can re-render on demand any time with
 * the --render flag (`node dead-rules-audit.js --render`, e.g. as a weekly
 * maintenance/cron command), run from the project's folder, or by piping an
 * explicit `{"hook_event_name":"Manual","cwd":"/path/to/project"}` payload.
 * `--render --unattributed` shows the history recorded before ledgers were kept
 * per project. On malformed, empty, or unrecognized stdin the hook prints `{}`
 * and exits 0: a hook must never turn garbage input into output.
 *
 * COST CAVEAT (verified, issue #11008): hooks do NOT receive token/cost data.
 * The "relevant vs violated" judgement here is a deterministic keyword/pattern
 * heuristic: no model call, no network. An optional Haiku prompt-hook can be
 * layered on top for fuzzier judgement (documented below) but is NOT required
 * and tests never touch the network.
 *
 * Setup in .claude/settings.json:
 * {
 *   "hooks": {
 *     "SessionStart": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-rules-audit.js" }]
 *     }],
 *     "PostToolUse": [{
 *       "matcher": "Edit|MultiEdit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-rules-audit.js", "async": true }]
 *     }],
 *     "SessionEnd": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-rules-audit.js" }]
 *     }]
 *   }
 * }
 *
 * Or install as a plugin (no settings.json edit needed):
 *   /plugin install dead-rules-audit@claude-code-hooks
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function home() {
  return process.env.HOME || os.homedir();
}

const LOG_DIR = () => path.join(home(), '.claude', 'hooks-logs');
const STATE_DIR = () => path.join(home(), '.claude', 'dead-rules-audit');

// A rule is flagged "promote to hook?" when it is violated at least this often
// AND its violation rate crosses PROMOTE_RATE.
const PROMOTE_MIN_VIOLATIONS = 3;
const PROMOTE_RATE = 0.5;
// Cost/latency guard: never read a CLAUDE.md bigger than this many bytes,
// never keep more than this many rules.
const MAX_CLAUDE_MD_BYTES = 256 * 1024;
const MAX_RULES = 200;
// Session parse caches left behind by crashed sessions (SessionEnd never fired)
// are pruned after this many milliseconds.
const SESSION_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function log(data) {
  try {
    const dir = LOG_DIR();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'dead-rules-audit', ...data }) + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule parsing: turn a CLAUDE.md into numbered, atomic, scorable rules.
// ─────────────────────────────────────────────────────────────────────────────

// Directive-y lines that read as an actual instruction, not prose/headings.
const DIRECTIVE_RE = /\b(always|never|do not|don'?t|must|should|prefer|avoid|use|don'?t use|ensure|require[sd]?|no |only |use only|make sure|keep|write|run)\b/i;

// Strip markdown scaffolding but KEEP inline `code` backticks: they carry the
// highest-signal tokens for relevance matching (see ruleKeywords).
function stripMarkdown(line) {
  return line
    .replace(/^\s*[-*+]\s+/, '')       // bullet, nested or not
    .replace(/^\s*\d+[.)]\s+/, '')     // ordered list "1. "
    .replace(/^#{1,6}\s+/, '')         // heading marker
    .replace(/^\s*>\s+/, '')           // blockquote
    .replace(/[*_]/g, '')              // inline emphasis (leave ` for ruleKeywords)
    .trim();
}

// Human-facing rule text: strip the leftover backticks for display.
function displayText(cleaned) {
  return cleaned.replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

// Build a compact set of keyword tokens used for relevance matching.
function ruleKeywords(text) {
  const STOP = new Set([
    'always', 'never', 'do', 'not', 'dont', 'must', 'should', 'prefer', 'avoid',
    'use', 'ensure', 'require', 'requires', 'required', 'only', 'no', 'make',
    'sure', 'keep', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or',
    'with', 'this', 'that', 'when', 'all', 'any', 'is', 'are', 'be', 'you', 'your',
    'we', 'it', 'if', 'as', 'at', 'by', 'from', 'into', 'run', 'write', 'code',
  ]);
  const words = new Set();
  const codey = new Set();
  // Preserve `code`/`file.ext` tokens: they are the strongest relevance signal.
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const inner = m[1].toLowerCase().trim();
    // A backticked token that looks like a file extension (.ts, .min.js) is kept
    // whole so path-suffix matching works in isRelevant/judge.
    const extMatch = inner.match(/(\.[a-z0-9]+(?:\.[a-z0-9]+)*)$/);
    if (extMatch && inner.startsWith('.')) codey.add(inner);
    for (const tok of inner.split(/[\s(){}.,;:]+/)) {
      const t = tok.trim();
      if (t.length > 1) codey.add(t);
    }
  }
  for (const raw of text.toLowerCase().split(/[^a-z0-9_.$/-]+/)) {
    const w = raw.trim();
    if (w.length < 3) continue;
    if (STOP.has(w)) continue;
    words.add(w);
  }
  return { words: [...words], codey: [...codey] };
}

// Detect whether a rule is a hard prohibition (never/do not/avoid): those are
// the ones we can meaningfully flag as VIOLATED from a diff heuristic.
function isProhibition(text) {
  return /\b(never|do not|don'?t|avoid|no longer|must not|cannot)\b/i.test(text);
}

function parseRules(mdText) {
  const rules = [];
  if (!mdText || typeof mdText !== 'string') return rules;
  const lines = mdText.split(/\r?\n/);
  let inFence = false;
  let n = 0;
  for (const rawLine of lines) {
    const fence = /^\s*(?:```|~~~)/.test(rawLine);
    if (fence) { inFence = !inFence; continue; }
    if (inFence) continue;
    // A line is a candidate rule only if it is structurally instruction-shaped:
    // a list item (bullet/numbered) or blockquote. Free-flowing prose sentences
    // that merely mention "never"/"use" mid-sentence are NOT rules.
    const isListItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(rawLine) || /^\s*>\s+/.test(rawLine);
    const cleaned = stripMarkdown(rawLine);      // still has `backticks`
    const display = displayText(cleaned);        // human-readable, no ticks
    if (display.length < 6) continue;
    if (!DIRECTIVE_RE.test(display)) continue;
    // Non-list lines qualify only if the imperative leads the sentence AND the
    // line is short/checklist-y: otherwise it is almost certainly prose.
    const startsImperative = /^(always|never|do not|don'?t|must|should|prefer|avoid|use|ensure|require|no |only |keep|make sure|write|run)\b/i.test(display);
    if (!isListItem && !startsImperative) continue;
    // Skip long prose sentences even if they lead with a directive-ish word.
    if (!isListItem && display.split(/\s+/).length > 18) continue;
    n += 1;
    if (n > MAX_RULES) break;
    rules.push({
      id: n,
      key: ruleKey({ text: display }),          // from the whole text, not the shortened one
      text: display.length > 240 ? display.slice(0, 237) + '...' : display,
      prohibition: isProhibition(display),
      keywords: ruleKeywords(cleaned),          // parse tokens from ticked text
    });
  }
  return rules;
}

// Find the nearest CLAUDE.md walking up from cwd, then fall back to ~/.claude.
function findClaudeMd(cwd) {
  const candidates = [];
  let dir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : null;
  let guard = 0;
  while (dir && guard < 40) {
    candidates.push(path.join(dir, 'CLAUDE.md'));
    candidates.push(path.join(dir, '.claude', 'CLAUDE.md'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    guard += 1;
  }
  candidates.push(path.join(home(), '.claude', 'CLAUDE.md'));
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      if (st.isFile() && st.size > 0 && st.size <= MAX_CLAUDE_MD_BYTES) return c;
    } catch {}
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Project identity: which project a folder, a rule set or an edit belongs to.
// ─────────────────────────────────────────────────────────────────────────────

// Canonical path, also for a path whose last parts do not exist (yet, or any
// more). A hook's cwd and process.cwd() can spell one folder two ways (/var and
// /private/var on macOS), and that must not make two projects of it.
function realPath(p) {
  const full = path.resolve(p);
  let dir = full;
  let tail = '';
  for (;;) {
    try { return path.join(fs.realpathSync.native(dir), tail); } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return full;
    tail = path.join(path.basename(dir), tail);
    dir = parent;
  }
}

// Which repository a path is in and where in it: the one answer behind every
// question of ownership. `repo` is git's common directory, which all worktrees of
// a repository share and no other repository has; null outside git. `checkout` is
// the folder of the checkout the path is really in, and `path` the place there.
// Outside git `path` is the whole path.
function locate(p) {
  const real = realPath(p);
  for (let dir = real; ; dir = path.dirname(dir)) {
    const repo = gitCommonDir(path.join(dir, '.git'));
    if (repo) return { repo, checkout: dir, path: path.relative(dir, real) || '.' };
    if (path.dirname(dir) === dir) return { repo: null, checkout: null, path: real };
  }
}

// `.git` is git's directory, or a file naming it. In a linked worktree that
// directory names the common one in turn. Like git, take only one with a HEAD.
function gitCommonDir(dotGit) {
  try {
    let common = dotGit;
    if (!fs.statSync(dotGit).isDirectory()) {
      common = path.resolve(path.dirname(dotGit), fs.readFileSync(dotGit, 'utf-8').match(/^gitdir:\s*(.+?)\s*$/m)[1]);
      try { common = path.resolve(common, fs.readFileSync(path.join(common, 'commondir'), 'utf-8').trim()); } catch {}
    }
    fs.lstatSync(path.join(common, 'HEAD'));
    return realPath(common);
  } catch {
    return null;
  }
}

// A project is a repository and a folder in it, whichever worktree that is seen
// in. Both are needed: two repositories can have the same folder at one path.
function owns(project, place) {
  if (project.repo !== place.repo) return false;
  if (project.repo && project.path === '.') return true;
  const folder = project.path.endsWith(path.sep) ? project.path : project.path + path.sep;
  return place.path === project.path || place.path.startsWith(folder);
}

// The folder a CLAUDE.md speaks for: the one it sits in, or the one around its
// `.claude`. Read from the path as found, because `.claude` may be a link to a
// folder shared by several projects. The personal file speaks for no folder.
function configFolder(source) {
  const dir = path.dirname(source);
  if (path.basename(dir) !== '.claude') return dir;
  const folder = path.dirname(dir);
  return realPath(folder) === realPath(home()) ? null : folder;
}

// The project of a session working in `cwd` with the rules in `source`: the
// repository, or the folder inside it that has its own CLAUDE.md. Outside git it
// is the folder that has the CLAUDE.md, or `cwd` when no folder has one.
function resolveProject(cwd, source) {
  const { repo, checkout, path: here } = locate(cwd);
  const folder = source ? configFolder(source) : null;
  const config = folder ? locate(folder) : null;
  // A CLAUDE.md above the checkout covers several projects and names none, also
  // when that checkout is a worktree inside another checkout of the repository.
  const place = config && config.checkout === checkout ? config.path : repo ? '.' : here;
  return { repo, path: place, name: projectName(repo, place) };
}

// The name is printed on the card, which the skill puts in front of the model:
// a folder name must not be able to add lines there.
function projectName(repo, place) {
  const main = repo && path.basename(repo) === '.git' ? path.dirname(repo) : repo;
  const name = main ? path.join(path.basename(main) || main, place) : path.basename(place) || place;
  return name.replace(/[\x00-\x1f\x7f]/g, '');
}

// What a project is saved and logged under.
function projectId({ repo, path: place }) {
  return { repo, path: place };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scoring: deterministic heuristic judgement of a single Edit/Write diff.
// ─────────────────────────────────────────────────────────────────────────────

// Pull the text that Claude is trying to introduce from a tool_input payload.
function extractAddedText(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  const parts = [];
  if (typeof toolInput.content === 'string') parts.push(toolInput.content);       // Write
  if (typeof toolInput.new_string === 'string') parts.push(toolInput.new_string); // Edit
  if (Array.isArray(toolInput.edits)) {                                            // MultiEdit-ish
    for (const e of toolInput.edits) {
      if (e && typeof e.new_string === 'string') parts.push(e.new_string);
    }
  }
  return parts.join('\n');
}

function extractFilePath(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  return typeof toolInput.file_path === 'string' ? toolInput.file_path : '';
}

// A rule is RELEVANT to a change when its distinctive keywords / code tokens
// appear in either the target file path or the introduced text. Matching is
// whole-word (containsToken) so `any` does not fire on `company` and `log`
// does not fire on `blog.ts`.
function isRelevant(rule, filePath, addedText) {
  const hayFile = (filePath || '').toLowerCase();
  const hayText = (addedText || '').toLowerCase();
  const kw = rule.keywords || { words: [], codey: [] };
  // Code tokens are the highest-signal relevance match.
  for (const c of kw.codey) {
    if (c.startsWith('.') && hayFile.endsWith(c)) return true; // extension rule
    if (containsToken(hayText, c) || containsToken(hayFile, c)) return true;
  }
  let hits = 0;
  for (const w of kw.words) {
    if (containsToken(hayText, w) || containsToken(hayFile, w)) hits += 1;
    if (hits >= 2) return true; // two distinct keyword hits => relevant
  }
  return false;
}

// Strip source comments so a prohibited token that is only *mentioned* in a
// comment ("// replaced console.log with logger") does not read as a violation.
// Deliberately conservative: handles the common //, #, and /* */ comment forms
// that cover JS/TS/Py/sh/CSS. Non-comment code is preserved verbatim.
function stripComments(text) {
  if (!text) return '';
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')     // /* block */
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')  // // line (skip :// in URLs)
    .replace(/(^|\s)#[^\n]*/g, '$1')       // # line (shell/py/yaml)
    .replace(/<!--[\s\S]*?-->/g, ' ');     // <!-- html -->
}

// Match a token as a *whole word* rather than a substring, so the prohibition
// `log` does not fire on `logger` and `any` does not fire on `company`. Token
// boundaries respect code punctuation (a dot counts as a boundary so that
// `console.log` still matches both `console` and `log`).
function containsToken(hay, token) {
  if (!hay || !token) return false;
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A "word char" for our purposes excludes '.' so member accesses split.
  const re = new RegExp(`(^|[^a-z0-9_$])${esc}(?![a-z0-9_$])`, 'i');
  return re.test(hay);
}

// For a RELEVANT prohibition rule, decide FOLLOWED vs VIOLATED by checking
// whether the prohibited token was actually introduced as live code (comments
// are stripped first, matching is whole-word).
//
// Only prohibitions that name a concrete code token (backticked `identifier` or
// `.ext`) are judgeable. Everything else is UN-JUDGEABLE and counted as
// relevant-only (judged=false, never violated):
//   - non-prohibitions ("Always run tests", "Prefer X over Y"): a diff can't
//     prove they were followed or broken;
//   - word-only prohibitions ("Never leave debugging statements"): their
//     violation tokens would be the same generic words that made them relevant,
//     so "relevant" would collapse into "violated" and manufacture false
//     violations. They still surface as "seen" (advisory) on the scorecard.
//
// NOTE: this remains a HEURISTIC upper bound on violations: it counts a
// prohibited token appearing in newly-added live code, which usually but not
// always means the rule was broken. The scorecard labels the figure accordingly.
function judge(rule, filePath, addedText) {
  const relevant = isRelevant(rule, filePath, addedText);
  if (!relevant) return { relevant: false, violated: false };
  const kw = rule.keywords || { words: [], codey: [] };
  if (!rule.prohibition || !kw.codey.length) {
    return { relevant: true, violated: false, judged: false };
  }
  const codeText = stripComments(addedText || '');
  const hayFile = (filePath || '').toLowerCase();
  // Violated if a prohibited code token / extension shows up in live code.
  for (const c of kw.codey) {
    if (c.startsWith('.') && hayFile.endsWith(c)) return { relevant: true, violated: true, judged: true };
    if (containsToken(codeText, c)) return { relevant: true, violated: true, judged: true };
  }
  return { relevant: true, violated: false, judged: true };
}

// Ledger entries are keyed by a stable hash of the full rule TEXT, not the rule's
// positional id: ids renumber whenever CLAUDE.md is edited, so keying by id would
// merge unrelated rules' tallies.
function ruleKey(rule) {
  return rule.key || crypto.createHash('sha1').update(String(rule.text)).digest('hex').slice(0, 12);
}

// Apply one diff to a ledger object (in place) and return the touched rule ids.
// A rule written several times in CLAUDE.md is still one rule: its copies count
// once, with the strongest verdict among them.
function scoreDiff(ledger, rules, filePath, addedText) {
  const hits = new Map();
  for (const rule of rules) {
    const verdict = judge(rule, filePath, addedText);
    if (!verdict.relevant) continue;
    const key = ruleKey(rule);
    const hit = hits.get(key) || { rule, judged: false, violated: false };
    hit.judged = hit.judged || !!verdict.judged;
    hit.violated = hit.violated || verdict.violated;
    hits.set(key, hit);
  }
  const touched = [];
  for (const [key, { rule, judged, violated }] of hits) {
    const entry = ledger.rules[key] || (ledger.rules[key] = {
      id: rule.id, text: rule.text, prohibition: rule.prohibition,
      relevant: 0, violated: 0, judged: 0,
    });
    entry.id = rule.id; // display id from the latest parse
    entry.relevant += 1;
    if (judged) entry.judged += 1;
    if (violated) entry.violated += 1;
    touched.push({ id: rule.id, violated });
  }
  ledger.diffs = (ledger.diffs || 0) + 1;
  return touched;
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger persistence: one rolled-up state file per project.
// ─────────────────────────────────────────────────────────────────────────────

function ledgerPath(project) {
  const hash = crypto.createHash('sha1').update(JSON.stringify([project.repo, project.path])).digest('hex').slice(0, 16);
  const name = path.basename(project.name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
  return path.join(STATE_DIR(), 'projects', `${name}-${hash}.json`);
}

// Versions up to 1.0.4 kept every project in this one file. Its entries do not
// say which project they came from, so it is only ever read, never split up.
function unattributedLedgerPath() {
  return path.join(STATE_DIR(), 'ledger.json');
}

function emptyLedger() {
  return { rules: {}, diffs: 0, sessions: 0, updated: null };
}

function readLedger(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (parsed && typeof parsed === 'object' && parsed.rules) return parsed;
  } catch {}
  return emptyLedger();
}

function loadLedger(project) {
  return readLedger(ledgerPath(project));
}

// Write-temp-then-rename so a concurrent reader never sees a torn file. This
// does not serialize concurrent sessions (a simultaneous read-modify-write can
// still lose one increment) but it guarantees the ledger stays parseable, and a
// lost tally is self-healing noise in a heuristic counter.
function saveLedger(project, ledger) {
  const target = ledgerPath(project);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  ledger.project = projectId(project);
  ledger.updated = new Date().toISOString();
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2));
  fs.renameSync(tmp, target);
}

// ─────────────────────────────────────────────────────────────────────────────
// Scorecard rendering: the screenshot-able artifact.
// ─────────────────────────────────────────────────────────────────────────────

function compliancePct(entry) {
  // Compliance is measured over JUDGED (prohibition) observations. When nothing
  // could be judged, compliance is unknown (null): reported as "n/a".
  if (!entry.judged) return null;
  return Math.round(((entry.judged - entry.violated) / entry.judged) * 100);
}

function shouldPromote(entry) {
  return entry.violated >= PROMOTE_MIN_VIOLATIONS &&
    entry.judged > 0 &&
    (entry.violated / entry.judged) >= PROMOTE_RATE;
}

// Sort worst-first: highest violation count, then lowest compliance %.
function rankRules(ledger) {
  const rows = Object.values(ledger.rules || {});
  return rows.sort((a, b) => {
    if (b.violated !== a.violated) return b.violated - a.violated;
    const pa = compliancePct(a); const pb = compliancePct(b);
    const na = pa === null ? 101 : pa; const nb = pb === null ? 101 : pb;
    if (na !== nb) return na - nb;
    return b.relevant - a.relevant;
  });
}

// Ranked rows for the card. Given the rules CLAUDE.md holds now, a row takes its
// number from them. A rule that is no longer there is `retired`: its old number
// may belong to another rule by now.
function scorecardRows(ledger, rules) {
  if (!rules) return rankRules(ledger);
  const ids = new Map();
  for (const r of rules) if (!ids.has(ruleKey(r))) ids.set(ruleKey(r), r.id);
  return rankRules({
    rules: Object.entries(ledger.rules || {}).map(([key, r]) => (
      ids.has(key) ? { ...r, id: ids.get(key) } : { ...r, id: '-', retired: true })),
  });
}

function promotions(rows) {
  return rows.filter(r => !r.retired && shouldPromote(r));
}

function hasHistory(ledger) {
  return !!(Object.keys(ledger.rules).length || ledger.diffs || ledger.sessions);
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length);
}

// opts.project: name for the header. opts.rules: the rules in force now.
// opts.unattributed: the pre-1.0.5 ledger, to mention under a project's card.
// opts.note: a line for the header.
function renderScorecard(ledger, opts = {}) {
  const rows = scorecardRows(ledger, opts.rules);
  const lines = [];
  lines.push('┌─ CLAUDE.md Dead-Rules Audit ' + '─'.repeat(40));
  if (opts.project) lines.push(`│ project: ${opts.project}`);
  if (opts.note) lines.push(`│ ${opts.note}`);
  const totalViol = rows.reduce((s, r) => s + r.violated, 0);
  const totalJudged = rows.reduce((s, r) => s + r.judged, 0);
  const overall = totalJudged ? Math.round(((totalJudged - totalViol) / totalJudged) * 100) : null;
  lines.push(`│ ${rows.length} rules tracked · ${ledger.diffs || 0} diffs observed · ${ledger.sessions || 0} sessions`);
  lines.push(`│ overall compliance on judgeable rules: ${overall === null ? 'n/a' : overall + '%'} (heuristic est.)`);
  lines.push('├' + '─'.repeat(68));
  const older = opts.unattributed;
  const close = () => {
    if (older && hasHistory(older)) {
      lines.push('├' + '─'.repeat(68));
      lines.push(`│ Not counted here: ${Object.keys(older.rules).length} rules, ${older.diffs || 0} diffs, ${older.sessions || 0} sessions recorded before 1.0.5 without a project (see README).`);
    }
    lines.push('└' + '─'.repeat(68));
    return lines.join('\n');
  };
  if (rows.length === 0) {
    lines.push(opts.note ? (hasHistory(ledger) ? '│ No rules were exercised.' : '│ Nothing recorded.')
      : '│ No rules have been exercised in this project yet: edit some files, then run /dead-rules-audit:scorecard again.');
    return close();
  }
  lines.push(`│ ${pad('#', 3)} ${pad('rule', 34)} ${pad('rel', 4)} ${pad('viol', 5)} ${pad('comp', 5)} flag`);
  lines.push('├' + '─'.repeat(68));
  for (const r of rows.slice(0, 20)) {
    const pct = compliancePct(r);
    const flag = r.retired ? (opts.note ? '' : '· not in CLAUDE.md now')
      : shouldPromote(r) ? '⚠ promote→hook' : (r.judged === 0 ? '· advisory' : '');
    lines.push(`│ ${pad(r.id, 3)} ${pad(r.text, 34)} ${pad(r.relevant, 4)} ${pad(r.violated, 5)} ${pad(pct === null ? 'n/a' : pct + '%', 5)} ${flag}`);
  }
  const promote = promotions(rows);
  if (promote.length) {
    lines.push('├' + '─'.repeat(68));
    lines.push('│ Suggested promotions (Claude ignores these: make them deterministic):');
    for (const r of promote) {
      lines.push(`│   #${r.id} "${r.text}": violated ${r.violated}/${r.judged}`);
    }
  }
  return close();
}

function renderProjectCard(session, ledger) {
  return renderScorecard(ledger, {
    project: session.project.name,
    rules: session.rules,
    unattributed: readLedger(unattributedLedgerPath()),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Session state: remember which project THIS session started in and which rules
// loaded, so we can re-use the parse across many PostToolUse calls without
// re-reading CLAUDE.md, and a later `cd` does not move the session elsewhere.
// ─────────────────────────────────────────────────────────────────────────────

function sessionStatePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return path.join(STATE_DIR(), `session-${safe}.json`);
}

function loadSessionState(sessionId) {
  try {
    const raw = fs.readFileSync(sessionStatePath(sessionId), 'utf-8');
    const parsed = JSON.parse(raw);
    // A cache written before 1.0.5 has no project: parse again.
    if (parsed && Array.isArray(parsed.rules) && parsed.project && parsed.project.path) return parsed;
  } catch {}
  return null;
}

function saveSession(sessionId, { cwd, project, source, rules }) {
  if (!sessionId) return;
  const dir = STATE_DIR();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let mtimeMs = null;
  let size = null;
  if (source) {
    try {
      const st = fs.statSync(source);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {}
  }
  fs.writeFileSync(
    sessionStatePath(sessionId),
    JSON.stringify({ cwd, project, source, mtimeMs, size, ts: new Date().toISOString(), rules })
  );
}

// Remove parse caches abandoned by crashed sessions (SessionEnd never fired),
// so ~/.claude/dead-rules-audit does not grow without bound.
function pruneStaleSessionState() {
  try {
    const dir = STATE_DIR();
    const cutoff = Date.now() - SESSION_STATE_TTL_MS;
    for (const f of fs.readdirSync(dir)) {
      if (!/^session-.*\.json$/.test(f)) continue;
      const p = path.join(dir, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {}
    }
  } catch {}
}

// Read the rules and the project that apply in a folder. The folder is made
// canonical first, so the hooks and --render walk up the same parents.
function readProject(folder) {
  const cwd = realPath(folder || process.cwd());
  const source = findClaudeMd(cwd);
  let rules = [];
  try { if (source) rules = parseRules(fs.readFileSync(source, 'utf-8')); } catch {}
  return { cwd, project: resolveProject(cwd, source), source, rules };
}

// Rebuild the session's rule set lazily if SessionStart never ran (e.g. hook
// only registered on PostToolUse), and re-parse when CLAUDE.md changed on disk
// mid-session (mtime/size drift) so the session never scores against stale
// rules. Cheap and cost-bounded: one stat per PostToolUse.
function ensureSession(sessionId, cwd) {
  const state = sessionId ? loadSessionState(sessionId) : null;
  if (state) {
    if (!state.source) return state; // no CLAUDE.md at parse time
    try {
      const st = fs.statSync(state.source);
      if (st.mtimeMs === state.mtimeMs && st.size === state.size) return state;
    } catch {
      // Source vanished: fall through and re-resolve from scratch.
    }
  }
  const session = readProject(state ? state.cwd : cwd);
  saveSession(sessionId, session);
  return session;
}

// The project an edit counts for: the session's own when it owns the file, else
// the one the session has moved to. A file of neither is another project's: this
// session's rules were not written for it, and Claude was not given that
// project's rules.
function projectOfEdit(data, file) {
  const place = locate(file);
  const session = ensureSession(data.session_id, data.cwd);
  if (owns(session.project, place)) return session;
  const moved = readProject(data.cwd);
  return owns(moved.project, place) ? moved : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handleSessionStart(data) {
  pruneStaleSessionState();
  // A compaction fires this event again, maybe after a `cd`: keep the project.
  const state = data.source === 'compact' && data.session_id ? loadSessionState(data.session_id) : null;
  const session = readProject(state ? state.cwd : data.cwd);
  saveSession(data.session_id, session);
  if (!session.source) {
    log({ level: 'SESSION_START', rules: 0, reason: 'no CLAUDE.md found', session_id: data.session_id });
    return {};
  }
  log({
    level: 'SESSION_START', project: projectId(session.project), source: session.source,
    rules: session.rules.length, session_id: data.session_id,
  });
  return {};
}

function handlePostToolUse(data) {
  const tool = data.tool_name;
  if (tool !== 'Edit' && tool !== 'Write' && tool !== 'MultiEdit') return {};
  const named = extractFilePath(data.tool_input);
  const addedText = extractAddedText(data.tool_input);
  if (!addedText && !named) return {};
  // A link is its target, for whose file it is and for the rules about its name.
  const cwd = data.cwd || process.cwd();
  const filePath = named && realPath(path.resolve(cwd, named));
  const session = projectOfEdit(data, filePath || cwd);
  if (!session) {
    log({ level: 'OUTSIDE_PROJECT', file: filePath, session_id: data.session_id });
    return {};
  }
  if (!session.rules.length) return {};
  const ledger = loadLedger(session.project);
  const touched = scoreDiff(ledger, session.rules, filePath, addedText);
  saveLedger(session.project, ledger);
  const violations = touched.filter(t => t.violated);
  if (touched.length) {
    log({
      level: 'SCORED', project: projectId(session.project), file: filePath, session_id: data.session_id,
      relevant_rules: touched.map(t => t.id), violated_rules: violations.map(t => t.id),
    });
  }
  return {};
}

function handleSessionEnd(data) {
  const session = ensureSession(data.session_id, data.cwd);
  const ledger = loadLedger(session.project);
  // No file for a folder that has neither rules nor history.
  if (session.rules.length || ledger.updated) {
    ledger.sessions = (ledger.sessions || 0) + 1;
    saveLedger(session.project, ledger);
  }
  const card = renderProjectCard(session, ledger);
  // Surface the scorecard to the user via systemMessage (a universal hook-output
  // field the docs display across all events) AND persist the full card to the
  // JSONL log so it stays durable and re-renderable via
  // `node dead-rules-audit.js --render`. Then clean up this session's parse cache.
  log({
    level: 'SCORECARD', project: projectId(session.project), session_id: data.session_id,
    tracked: Object.keys(ledger.rules).length,
    promote: promotions(scorecardRows(ledger, session.rules)).map(r => r.id), card,
  });
  try { fs.unlinkSync(sessionStatePath(data.session_id)); } catch {}
  return { systemMessage: '\n' + card + '\n' };
}

async function readStdin() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

// On-demand scorecard for manual invocation: `node dead-rules-audit.js --render`
// prints the same worst-first card the SessionEnd hook renders, for the project
// of the current folder, straight to stdout (plain text, never a hook JSON
// envelope), without reading stdin. This is the ONLY no-stdin render path and it
// powers the /dead-rules-audit:scorecard skill. It degrades to a friendly message on empty state and NEVER throws.
function renderCli() {
  try {
    let card;
    if (process.argv.includes('--unattributed')) {
      card = renderScorecard(readLedger(unattributedLedgerPath()), {
        rules: [], note: 'recorded before 1.0.5: all projects together',
      });
    } else {
      const here = readProject(process.cwd());
      card = renderProjectCard(here, loadLedger(here.project));
    }
    process.stdout.write('\n' + card + '\n');
  } catch (e) {
    process.stdout.write(
      '\ndead-rules-audit: could not render scorecard (' + (e && e.message) + ')\n'
    );
  }
}

async function main() {
  let input = '';
  try {
    input = await readStdin();
  } catch {
    process.stdout.write('{}');
    return;
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch {
    // Empty or malformed stdin is NOT a render request: a hook must never turn
    // garbage input into a scorecard. Emit a no-op and exit cleanly.
    process.stdout.write('{}');
    return;
  }

  try {
    const event = data && data.hook_event_name;
    let out = {};
    if (event === 'SessionStart') out = handleSessionStart(data);
    else if (event === 'PostToolUse') out = handlePostToolUse(data);
    else if (event === 'SessionEnd') out = handleSessionEnd(data);
    else if (event === 'Manual') {
      // Explicit, well-formed manual payload: the documented scripted way to
      // fetch the card as hook-shaped JSON.
      const here = readProject(data.cwd);
      out = { systemMessage: '\n' + renderProjectCard(here, loadLedger(here.project)) + '\n' };
    }
    // Any other/missing event name is a deliberate no-op ({}).
    process.stdout.write(JSON.stringify(out || {}));
  } catch (e) {
    log({ level: 'ERROR', error: e && e.message });
    process.stdout.write('{}');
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
    parseRules, stripMarkdown, displayText, ruleKeywords, isProhibition, isRelevant, judge,
    stripComments, containsToken,
    scoreDiff, ruleKey, extractAddedText, extractFilePath, findClaudeMd,
    realPath, resolveProject, ledgerPath,
    emptyLedger, compliancePct, shouldPromote, rankRules, renderScorecard,
    PROMOTE_MIN_VIOLATIONS, PROMOTE_RATE,
    handleSessionStart, handlePostToolUse, handleSessionEnd,
    renderCli,
  };
}
