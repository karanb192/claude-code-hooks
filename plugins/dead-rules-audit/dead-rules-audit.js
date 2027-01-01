#!/usr/bin/env node
/**
 * Dead Rules Audit - CLAUDE.md compliance flight-recorder (observability)
 *
 * Parses CLAUDE.md into numbered atomic rules at SessionStart, then on every
 * Edit/Write passively tallies: per rule: how often it was RELEVANT to the
 * change and whether it was FOLLOWED or VIOLATED. Tallies persist in one local
 * ledger per project under ~/.claude/dead-rules-audit/projects/. At SessionStart
 * (and on manual invocation) it shows that project's worst-first compliance
 * scorecard: rule text, times relevant, times violated, compliance %, plus a
 * "promote to hook?" suggestion for chronically-ignored rules. Rules of files that
 * CLAUDE.md imports with `@path` are listed below the scorecard and never judged. Zero
 * deps, zero network, fully deterministic.
 *
 * Registers on THREE events (branch on hook_event_name):
 *   - SessionStart : parse CLAUDE.md, remember which project the session counts for,
 *     and at a start, resume or clear show the compliance scorecard via `systemMessage`
 *   - PostToolUse (Edit|MultiEdit|Write) : score the diff against each rule of the
 *     project that has the file, update that project's ledger
 *   - SessionEnd   : count the session and log the scorecard to
 *     ~/.claude/hooks-logs/<date>.jsonl (SCORECARD entries). Claude Code discards
 *     what a hook returns at this event, so nothing is shown then.
 * Keep the SessionStart entry synchronous: the `systemMessage` of an async hook goes
 * to the model instead of the screen. You can re-render on demand any time with
 * the --render flag (`node dead-rules-audit.js --render`, e.g. as a weekly
 * maintenance/cron command), run from the project's folder, or by piping an
 * explicit `{"hook_event_name":"Manual","cwd":"/path/to/project"}` payload.
 * `--render --unattributed` shows the history recorded before ledgers were kept
 * per project. On malformed, empty, or unrecognized stdin the hook prints `{}`
 * and exits 0: a hook must never turn garbage input into output.
 *
 * COST CAVEAT (verified, issue #11008): hooks do NOT receive token/cost data.
 * The "relevant vs violated" judgement here is a deterministic keyword/pattern
 * heuristic: no model call, no network. A rule counts as violated only when the
 * code it forbids was added; one that cannot be judged is shown as seen. An
 * optional Haiku prompt-hook can be layered on top for fuzzier judgement
 * (documented below) but is NOT required and tests never touch the network.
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
const { readLines, banOf, stripMarkdown } = require('./lib/bans.js');
const { verdict } = require('./lib/evidence.js');
const { importedCard, printable } = require('./lib/imported.js');

function home() {
  return process.env.HOME || os.homedir();
}

const LOG_DIR = () => path.join(home(), '.claude', 'hooks-logs');
const STATE_DIR = () => path.join(home(), '.claude', 'dead-rules-audit');

// A rule is flagged "promote to hook?" when it is violated at least this often
// AND its violation rate crosses PROMOTE_RATE.
const PROMOTE_MIN_VIOLATIONS = 3;
const PROMOTE_RATE = 0.5;
// Which way of judging a ledger's verdicts come from. Raise it when lib/ judges
// differently enough that old and new verdicts must not be added up.
const JUDGEMENT = 2;
// Cost/latency guard: never read a CLAUDE.md bigger than this many bytes,
// never keep more than this many rules.
const MAX_CLAUDE_MD_BYTES = 256 * 1024;
const MAX_RULES = 200;
// `.git` and `commondir` files hold one path: anything bigger is not git's.
const MAX_GIT_FILE_BYTES = 64 * 1024;
// Session files left behind by crashed sessions (SessionEnd never fired)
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

// `projectName` is what titles may call the project: "# Acme Web" in acme-web.
function parseRules(mdText, projectName = '') {
  const rules = [];
  if (!mdText || typeof mdText !== 'string') return rules;
  const lines = mdText.split(/\r?\n/);
  const read = readLines(lines);
  const project = path.basename(projectName).toLowerCase().replace(/[^a-z0-9]+/g, '');
  let inFence = false;
  let n = 0;
  for (const [index, rawLine] of lines.entries()) {
    const fence = /^\s*(?:```|~~~)/.test(rawLine);
    if (fence) { inFence = !inFence; continue; }
    if (inFence) continue;
    const line = ruleLine(rawLine);
    if (!line) continue;
    const { cleaned, display } = line;
    n += 1;
    if (n > MAX_RULES) break;
    const entry = read.get(index);            // none for a line that goes on with another rule
    const ban = isProhibition(display) ? banOf(entry, read, project) : null;
    rules.push({
      id: n,
      // The whole rule with what limits it: another exception or section is another rule.
      key: ruleKey({ text: JSON.stringify([entry ? entry.text : cleaned, ban]) }),
      text: display.length > 240 ? display.slice(0, 237) + '...' : display,
      prohibition: isProhibition(display),
      keywords: ruleKeywords(cleaned),          // parse tokens from ticked text
      ban,
    });
  }
  return rules;
}

// The rule that a line holds: its text with and without `backticks`, or null.
function ruleLine(rawLine) {
  // A line is a candidate rule only if it is structurally instruction-shaped:
  // a list item (bullet/numbered) or blockquote. Free-flowing prose sentences
  // that merely mention "never"/"use" mid-sentence are NOT rules.
  const isListItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(rawLine) || /^\s*>\s+/.test(rawLine);
  const cleaned = stripMarkdown(rawLine);      // still has `backticks`
  const display = displayText(cleaned);        // human-readable, no ticks
  if (display.length < 6) return null;
  if (!DIRECTIVE_RE.test(display)) return null;
  // Non-list lines qualify only if the imperative leads the sentence AND the
  // line is short/checklist-y: otherwise it is almost certainly prose.
  const startsImperative = /^(always|never|do not|don'?t|must|should|prefer|avoid|use|ensure|require|no |only |keep|make sure|write|run)\b/i.test(display);
  if (!isListItem && !startsImperative) return null;
  // Skip long prose sentences even if they lead with a directive-ish word.
  if (!isListItem && display.split(/\s+/).length > 18) return null;
  return { cleaned, display };
}

// Find the nearest CLAUDE.md walking up from a folder, then fall back to ~/.claude.
// The folder itself may be gone by now: its parents still count.
function findClaudeMd(cwd) {
  for (const c of claudeMdPaths(cwd)) {
    try {
      const st = fs.statSync(c);
      if (st.isFile() && st.size > 0 && st.size <= MAX_CLAUDE_MD_BYTES) return c;
    } catch {}
  }
  return null;
}

function claudeMdPaths(cwd) {
  const candidates = [];
  let dir = cwd ? path.resolve(cwd) : null;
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
  return candidates;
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

// Only an ordinary file is read: opening a named pipe would wait forever.
function readGitFile(file) {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > MAX_GIT_FILE_BYTES) throw new Error('not a git file');
  return fs.readFileSync(file, 'utf-8').trim();
}

// `.git` is git's directory, or a file naming it. In a linked worktree that
// directory names the common one in turn. Like git, take only one with a HEAD.
function gitCommonDir(dotGit) {
  try {
    let common = dotGit;
    if (!fs.statSync(dotGit).isDirectory()) {
      common = path.resolve(path.dirname(dotGit), readGitFile(dotGit).match(/^gitdir:\s*(.+?)\s*$/m)[1]);
      const pointer = path.join(common, 'commondir');
      if (fs.existsSync(pointer)) common = path.resolve(common, readGitFile(pointer));
    }
    fs.lstatSync(path.join(common, 'HEAD'));
    return realPath(common);
  } catch {
    return null;
  }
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

// The project a folder belongs to, given the CLAUDE.md that applies there: the
// repository, or the folder inside it that has the CLAUDE.md. Both parts are
// needed, because two repositories can have the same folder at one path. Outside
// git it is the folder that has the CLAUDE.md. With only the personal one,
// nothing says where a project begins, so all such folders are together in none.
function resolveProject(folder, source) {
  return placeProject(folder, source).project;
}

// The same with the project's own folder: the checkout, or outside git the folder that has
// the CLAUDE.md. null for folders outside any project.
function placeProject(folder, source) {
  const { repo, checkout } = locate(folder);
  const owner = source ? configFolder(source) : null;
  const config = owner ? locate(owner) : null;
  // A CLAUDE.md above the checkout covers several projects and names none, also
  // when that checkout is a worktree inside another checkout of the repository.
  const place = config && config.checkout === checkout ? config.path : repo ? '.' : null;
  return { project: { repo, path: place, name: projectName(repo, place) }, root: repo ? checkout : place };
}

// Returns a function that tells whether `root` is still the folder it is now, with the same
// repository or none. A card is made in steps, and all of it has to be about one project.
function pinRoot(root, repo) {
  const identity = () => {
    const git = path.join(root, '.git');
    const ids = [root, git].map((p) => {
      try { const { dev, ino } = fs.lstatSync(p); return `${dev}:${ino}`; } catch (e) {
        if (e.code === 'ENOENT') return '';
        throw e;
      }
    });
    return JSON.stringify([gitCommonDir(git), ...ids]);
  };
  let pinned = null;
  try { pinned = identity(); } catch {}
  if (pinned === null || JSON.parse(pinned)[0] !== repo) return () => false;
  return () => {
    try { return identity() === pinned; } catch { return false; }
  };
}

// The name is printed on the card, which the skill puts in front of the model:
// a folder name must not be able to add lines there.
function projectName(repo, place) {
  if (!place) return 'folders outside any project';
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

// Match a token as a *whole word* rather than a substring, so `log` does not fire
// on `logger` and `any` does not fire on `company`. A dot counts as a boundary, so
// `console.error` makes a rule about `console.log` relevant. This only says that a
// rule has to do with an edit: whether it was broken is decided in lib/evidence.js.
function containsToken(hay, token) {
  if (!hay || !token) return false;
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A "word char" for our purposes excludes '.' so member accesses split.
  const re = new RegExp(`(^|[^a-z0-9_$])${esc}(?![a-z0-9_$])`, 'i');
  return re.test(hay);
}

// Decide FOLLOWED vs VIOLATED for a RELEVANT rule, or neither: `judged` is false
// when the rule or the edit leaves room for doubt, and the scorecard then shows the
// rule as seen, never as broken. That is the case for
//   - rules that forbid nothing ("Always run tests", "Prefer X over Y");
//   - prohibitions without a code token ("Never leave debugging statements");
//   - prohibitions that lib/bans.js cannot read to the last word, such as one about
//     an action ("Never commit to `main`") or with an exception;
//   - edits in which the token is there, but not clearly as the forbidden thing.
// `change` is what changeOf() returns; without it the text is taken for a new file.
function judge(rule, filePath, addedText, change = { added: addedText || '', before: '', after: addedText || '', kind: 'create' }) {
  const result = verdict(rule.ban, filePath, change);
  if (result === 'violated') return { relevant: true, violated: true, judged: true };
  if (!isRelevant(rule, filePath, addedText)) return { relevant: false, violated: false };
  return { relevant: true, violated: false, judged: result === 'followed' };
}

// The file before and after an edit. Claude Code sends the earlier content with the
// tool's result. Without it nothing says what the edit added: the new text of an Edit
// may be inside a string, or may only repeat what was there.
function changeOf(data, folder) {
  const input = data.tool_input || {};
  const response = data.tool_response && typeof data.tool_response === 'object' ? data.tool_response : {};
  const original = typeof response.originalFile === 'string' ? response.originalFile : null;
  const change = { added: extractAddedText(input), before: original, after: null, kind: null, folder };
  if (data.tool_name === 'Write') {
    if (response.type === 'create' && original === null) Object.assign(change, { kind: 'create', before: '' });
    else if (original !== null) change.kind = 'overwrite';
    if (change.kind && typeof input.content === 'string') change.after = input.content;
    return change;
  }
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  let text = original;
  for (const e of edits) {
    if (text === null || !e || typeof e.new_string !== 'string' || !e.old_string || !text.includes(e.old_string)) return change;
    text = e.replace_all ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string);
  }
  return Object.assign(change, { kind: 'edit', after: text });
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
function scoreDiff(ledger, rules, filePath, addedText, change) {
  const hits = new Map();
  for (const rule of rules) {
    const verdict = judge(rule, filePath, addedText, change);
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

// Up to 1.0.5 a rule counted as violated when any code named in it was added, its
// replacement too, and two rules could share one entry. Those counts cannot be judged
// again, so they stay in the file as `earlier` and the rules are counted afresh.
function loadLedger(project) {
  const ledger = readLedger(ledgerPath(project));
  if (ledger.judgement === JUDGEMENT) return ledger;
  if (Object.keys(ledger.rules).length) ledger.earlier = ledger.rules;
  return { ...ledger, rules: {}, judgement: JUDGEMENT };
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
// opts.note: a line for the header. opts.notices: why there are no rules, if that is so.
function renderScorecard(ledger, opts = {}) {
  const rows = scorecardRows(ledger, opts.rules).map(r => ({ ...r, text: printable(String(r.text)) }));
  const lines = [];
  lines.push('┌─ CLAUDE.md Dead-Rules Audit ' + '─'.repeat(40));
  if (opts.project) lines.push(`│ project: ${printable(opts.project)}`);
  if (opts.note) lines.push(`│ ${opts.note}`);
  const totalViol = rows.reduce((s, r) => s + r.violated, 0);
  const totalJudged = rows.reduce((s, r) => s + r.judged, 0);
  const overall = totalJudged ? Math.round(((totalJudged - totalViol) / totalJudged) * 100) : null;
  lines.push(`│ ${rows.length} rules tracked · ${ledger.diffs || 0} diffs observed · ${ledger.sessions || 0} sessions`);
  lines.push(`│ overall compliance on judgeable rules: ${overall === null ? 'n/a' : overall + '%'} (heuristic est.)`);
  for (const notice of opts.notices || []) lines.push(`│ ${notice}`);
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
    lines.push(opts.note || (opts.notices && !opts.rules.length) ? (hasHistory(ledger) ? '│ No rules were exercised.' : '│ Nothing recorded.')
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

// What keeps a card short of rules when it is not that nothing has been edited yet: more
// edits do not help then. Old rows must not hide it, so it goes in the header.
function ruleNotices({ cwd, source, rules }) {
  const notices = [];
  if (source === undefined) return notices; // a session whose folder is another project by now
  const skipped = skippedClaudeMd(cwd, source);
  if (skipped) notices.push(`The nearest CLAUDE.md ${skipped}${source ? '. The rules are those of the next one found.' : ', so there are no rules to score.'}`);
  if (rules.length) return notices;
  if (source) {
    notices.push(isReadable(source) ? 'CLAUDE.md has no rules of its own. A rule is a list item such as "- Never use eval".'
      : 'CLAUDE.md cannot be read, so there are no rules to score.');
  } else if (!skipped) notices.push('No CLAUDE.md found for this folder, so there are no rules to score.');
  return notices;
}

// Why the first CLAUDE.md is passed over on the way to `source`, or null.
function skippedClaudeMd(cwd, source) {
  for (const c of claudeMdPaths(cwd)) {
    if (c === source) return null;
    try {
      const st = fs.statSync(c);
      if (st.isFile()) return st.size ? `is larger than ${MAX_CLAUDE_MD_BYTES / 1024} KB and is not read` : 'is empty';
    } catch {}
  }
  return null;
}

function isReadable(file) {
  try { fs.accessSync(file, fs.constants.R_OK); return true; } catch { return false; }
}

// What /dead-rules-audit:scorecard prints. The session start shows the same.
function fullCard(session, ledger = loadLedger(session.project)) {
  return '\n' + renderProjectCard(session, ledger) + '\n' + listOfImports(session);
}

function renderProjectCard(session, ledger) {
  return renderScorecard(ledger, {
    project: session.project.name,
    rules: session.rules,
    notices: ruleNotices(session),
    unattributed: readLedger(unattributedLedgerPath()),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Session state: remember where THIS session started, for the project its end counts.
// Edits never look at it: whose they are depends on the edited file alone.
// ─────────────────────────────────────────────────────────────────────────────

function sessionStatePath(sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return path.join(STATE_DIR(), `session-${safe}.json`);
}

function loadSessionState(sessionId) {
  try {
    const raw = fs.readFileSync(sessionStatePath(sessionId), 'utf-8');
    const parsed = JSON.parse(raw);
    // A file written before 1.0.5 does not say where the session started.
    if (parsed && Array.isArray(parsed.rules) && parsed.project && parsed.cwd) return parsed;
  } catch {}
  return null;
}

function saveSession(sessionId, { cwd, project, rules }) {
  if (!sessionId) return;
  fs.mkdirSync(STATE_DIR(), { recursive: true });
  fs.writeFileSync(sessionStatePath(sessionId), JSON.stringify({ cwd, project, ts: new Date().toISOString(), rules }));
}

// Remove session files abandoned by crashed sessions (SessionEnd never fired),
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
  const { project, root } = placeProject(cwd, source);
  const isSameRoot = root === null ? () => true : pinRoot(root, project.repo);
  let rules = [];
  let text = '';
  try {
    if (source) text = fs.readFileSync(source, 'utf-8');
    rules = parseRules(text, project.path ? project.name : '');
  } catch {}
  return { cwd, project, source, rules, text, root, isSameRoot };
}

// The list of imported rules, as a second card below the first one, or ''. It is made when
// everything about the rules of CLAUDE.md itself is done, and lib/imported.js cannot throw.
function listOfImports({ source, rules, text, root, isSameRoot }) {
  if (!text || !text.includes('@')) return ''; // no text: a session whose folder is another project by now
  return importedCard({ source, text, rules, home, root, isSameRoot, ruleLine, maxRules: MAX_RULES });
}

// The project the session started in, wherever a `cd` has taken it since and
// whatever became of its folder or its CLAUDE.md. The rules are read again, in
// case they changed, but only while the folder is still that same project.
function startedIn(data) {
  const state = data.session_id ? loadSessionState(data.session_id) : null;
  if (!state) return readProject(data.cwd);
  const now = readProject(state.cwd);
  return ledgerPath(now.project) === ledgerPath(state.project) ? now : state;
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whether a person will see a systemMessage from this session start. `claude -p` does
 * not display one, and compact and fork do not start a new session in front of the
 * person. Neither variable is documented: both were read from a running 2.1.358, and
 * the second is for a version that does not set the first.
 */
function isForPerson(data, env = process.env) {
  const headless = env.CLAUDE_CODE_SESSION_ATTENDED
    ? env.CLAUDE_CODE_SESSION_ATTENDED === '0'
    : /^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT || '');
  return !headless && ['startup', 'resume', 'clear'].includes(data.source);
}

// The card for the person's screen, once something is recorded for the project. It only reads.
function cardAtStart(data, session) {
  if (!isForPerson(data)) return {};
  const ledger = loadLedger(session.project);
  return hasHistory(ledger) ? { systemMessage: fullCard(session, ledger) } : {};
}

function handleSessionStart(data) {
  pruneStaleSessionState();
  // A compaction fires this event again, maybe after a `cd`: keep the project.
  const session = data.source === 'compact' ? startedIn(data) : readProject(data.cwd);
  saveSession(data.session_id, session);
  if (!session.rules.length) {
    log({ level: 'SESSION_START', rules: 0, reason: 'no rules found', session_id: data.session_id });
    return cardAtStart(data, session);
  }
  log({
    level: 'SESSION_START', project: projectId(session.project), source: session.source,
    rules: session.rules.length, session_id: data.session_id,
  });
  return cardAtStart(data, session);
}

function handlePostToolUse(data) {
  const tool = data.tool_name;
  if (tool !== 'Edit' && tool !== 'Write' && tool !== 'MultiEdit') return {};
  const named = extractFilePath(data.tool_input);
  const addedText = extractAddedText(data.tool_input);
  if (!addedText && !named) return {};
  // The file alone decides whose edit this is and which rules judge it. A link is
  // its target, for both.
  const cwd = data.cwd || process.cwd();
  const filePath = named && realPath(path.resolve(cwd, named));
  const { project, source, rules } = readProject(filePath ? path.dirname(filePath) : cwd);
  if (!rules.length) return {};
  const ledger = loadLedger(project);
  const touched = scoreDiff(ledger, rules, filePath, addedText, changeOf(data, configFolder(source)));
  saveLedger(project, ledger);
  const violations = touched.filter(t => t.violated);
  if (touched.length) {
    log({
      level: 'SCORED', project: projectId(project), file: filePath, session_id: data.session_id,
      relevant_rules: touched.map(t => t.id), violated_rules: violations.map(t => t.id),
    });
  }
  return {};
}

function handleSessionEnd(data) {
  const session = startedIn(data);
  const ledger = loadLedger(session.project);
  // No file for a folder that has neither rules nor history.
  if (session.rules.length || ledger.updated) {
    ledger.sessions = (ledger.sessions || 0) + 1;
    saveLedger(session.project, ledger);
  }
  const card = renderProjectCard(session, ledger);
  // Claude Code discards the systemMessage returned here, so the log is what keeps this
  // card; the next session start shows a new one. Then clean up this session's file.
  log({
    level: 'SCORECARD', project: projectId(session.project), session_id: data.session_id,
    tracked: Object.keys(ledger.rules).length,
    promote: promotions(scorecardRows(ledger, session.rules)).map(r => r.id), card,
  });
  try { fs.unlinkSync(sessionStatePath(data.session_id)); } catch {}
  return { systemMessage: '\n' + card + '\n' + listOfImports(session) };
}

async function readStdin() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

// On-demand scorecard for manual invocation: `node dead-rules-audit.js --render`
// prints the same worst-first card the SessionStart hook shows, for the project
// of the current folder, straight to stdout (plain text, never a hook JSON
// envelope), without reading stdin. This is the ONLY no-stdin render path and it
// powers the /dead-rules-audit:scorecard skill. It degrades to a friendly message on empty state and NEVER throws.
function renderCli() {
  try {
    let card;
    if (process.argv.includes('--unattributed')) {
      card = '\n' + renderScorecard(readLedger(unattributedLedgerPath()), {
        rules: [], note: 'recorded before 1.0.5: all projects together',
      }) + '\n';
    } else {
      card = fullCard(readProject(process.cwd()));
    }
    process.stdout.write(card);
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
      out = { systemMessage: fullCard(readProject(data.cwd)) };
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
    containsToken, changeOf,
    scoreDiff, ruleKey, extractAddedText, extractFilePath, findClaudeMd,
    realPath, resolveProject, pinRoot, ledgerPath,
    emptyLedger, compliancePct, shouldPromote, rankRules, renderScorecard,
    PROMOTE_MIN_VIOLATIONS, PROMOTE_RATE,
    handleSessionStart, handlePostToolUse, handleSessionEnd,
    renderCli,
  };
}
