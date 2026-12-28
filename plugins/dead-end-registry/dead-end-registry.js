#!/usr/bin/env node
/**
 * Dead-End Registry - Approach-level negative-knowledge memory for Claude Code.
 *
 * Captures approaches that were TRIED and then REVERTED / ruled out (with reason,
 * date, and rough token cost of the detour) and stops you paying for the same
 * dead end twice. Four events, one script:
 *
 *   - Stop / SubagentStop : mine the transcript for abandoned approaches -> ~/.claude/dead-end-registry/<repo>.jsonl
 *   - PreCompact  : same mining, before context is compacted away
 *   - UserPromptSubmit : keyword-match the new prompt against the registry and
 *                        inject a "DEAD END - you already tried this" warning card
 *                        via additionalContext
 *   - PreToolUse (Edit|Write) : return permissionDecision 'ask' when the diff would
 *                        reintroduce a previously-reverted change (hunk similarity)
 *
 * Cost/token caveat (GitHub issue #11008): hooks do NOT receive token/cost numbers.
 * We estimate detour token cost by parsing usage on assistant messages in the
 * transcript JSONL (input.transcript_path). Degrades to a char-based estimate when
 * usage is absent, and omits the dollar figure when nothing can be estimated.
 *
 * The extraction is fully deterministic. A word such as "undo" or "ruled out" only
 * makes a sentence worth reading: the sentence must also SAY that an approach was
 * walked back (see "Reading a statement"). An OPTIONAL model pass can be layered on top by config, but is never
 * required and never contacted in tests.
 *
 * Scope + hygiene:
 *   - Registries are keyed per-project (hash of cwd) and live under
 *     ~/.claude/dead-end-registry/: OUTSIDE the repo, so nothing here can be
 *     accidentally committed. A dead end mined in repo A never warns in repo B.
 *   - Entries expire after MAX_AGE_DAYS and the file is compacted at mine time,
 *     so the registry stays bounded and stale nags die off on their own.
 *   - Mined code snapshots are truncated (MAX_CODE_LINES/MAX_CODE_CHARS): they
 *     are verbatim transcript code and could contain secrets: keep them small,
 *     and never execute or shell out with any transcript content.
 *
 * Install as a plugin (recommended): /plugin install dead-end-registry@claude-code-hooks
 *: auto-wires all four events and adds the /dead-end-registry:dead-ends viewer.
 *
 * Or wire it up the classic way in .claude/settings.json:
 * {
 *   "hooks": {
 *     "Stop": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-end-registry.js", "async": true }]
 *     }],
 *     "SubagentStop": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-end-registry.js", "async": true }]
 *     }],
 *     "PreCompact": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-end-registry.js", "async": true }]
 *     }],
 *     "UserPromptSubmit": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-end-registry.js" }]
 *     }],
 *     "PreToolUse": [{
 *       "matcher": "Edit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/dead-end-registry.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ─────────────────────────────────────────────────────────────────────────────
// Constants / config
// ─────────────────────────────────────────────────────────────────────────────


const HOME = process.env.HOME || require('os').homedir();
const LOG_DIR = path.join(HOME, '.claude', 'hooks-logs');
const REGISTRY_DIR = path.join(HOME, '.claude', 'dead-end-registry');

// Approx blended $/token used only for a rough headline figure. Deliberately
// conservative; it is a "you paid roughly this much" signal, never billing truth.
const USD_PER_TOKEN = 0.000009; // ~$9 / 1M tokens (blended input+output ballpark)

// Latency / cost discipline: never read an unbounded transcript.
const MAX_TRANSCRIPT_BYTES = 6 * 1024 * 1024; // 6MB cap
const MAX_TRANSCRIPT_LINES = 6000;
const MAX_REGISTRY_ENTRIES = 500; // cap what we scan on prompt-submit
const MAX_CARD_ENTRIES = 3; // entries shown in an injected card
// Entries older than this are ignored on read and dropped at compaction time.
// The codebase moves on: a dead end from two months ago usually no longer
// applies (files rewritten, deps upgraded), and stale nags erode trust.
const MAX_AGE_DAYS = 60;
// Persisted code snapshots are truncated: enough lines for hunk matching to
// work, small enough that a mined 2MB Write (which might embed secrets or
// vendored blobs) never bloats the registry or every future prompt-submit read.
const MAX_CODE_LINES = 80;
const MAX_CODE_CHARS = 4000;

// Bumped when the rules for storing a dead end get stricter. Entries stored under
// an older number are judged again before use (see reviewEntry).
const MINING_RULES = 2;

// Nouns that usually name the *thing that was tried*: used to summarise the
// approach and to build the keyword fingerprint for later matching.
const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'but', 'we',
  'it', 'this', 'that', 'was', 'is', 'be', 'been', 'being', 'i', 'you', 'he',
  'she', 'they', 'them', 'as', 'at', 'by', 'with', 'from', 'so', 'if', 'then',
  'not', 'no', 'yes', 'do', 'did', 'does', 'have', 'has', 'had', 'will', 'would',
  'can', 'could', 'should', 'get', 'got', 'my', 'our', 'your', 'its', 'me', 'us',
  'up', 'out', 'now', 'just', 'back', 'try', 'tried', 'trying', 'approach',
  'thing', 'stuff', 'work', 'working', 'worked', 'again', 'because', 'after',
  // Conversational filler that carries no topical signal.
  'lets', 'sure', 'okay', 'onto', 'into', 'when', 'what', 'how', 'why',
  'where', 'which', 'there', 'here', 'some', 'more', 'very', 'much', 'want',
  'wants', 'need', 'needs', 'going', 'writing', 'making', 'really', 'actually',
  'also', 'like', 'well', 'about', 'please',
]);

// Keywords that appear in nearly every coding prompt. A prompt/entry overlap
// consisting ONLY of these ("fix the tests", "error in the build") must never
// fire a warning: that is the nag-until-uninstall failure mode. At least one
// overlapping keyword must be outside this set (a project-specific term like
// "websocket" or "worker_threads") before a card is injected.
const GENERIC_KEYWORDS = new Set([
  'fix', 'fixes', 'fixed', 'fixing', 'bug', 'bugs', 'error', 'errors',
  'issue', 'issues', 'problem', 'problems', 'fail', 'fails', 'failed',
  'failing', 'failure', 'failures', 'test', 'tests', 'testing', 'code',
  'file', 'files', 'folder', 'line', 'lines', 'function', 'functions',
  'method', 'methods', 'class', 'update', 'updates', 'updated', 'change',
  'changes', 'changed', 'changing', 'add', 'adds', 'added', 'adding',
  'remove', 'removes', 'removed', 'removing', 'refactor', 'refactoring',
  'implement', 'implementation', 'implementing', 'run', 'runs', 'running',
  'build', 'builds', 'building', 'check', 'checks', 'checking', 'write',
  'written', 'create', 'creates', 'created', 'creating', 'delete', 'deleted',
  'broken', 'breaking', 'breaks', 'help', 'still', 'make', 'makes',
]);

// ─────────────────────────────────────────────────────────────────────────────
// Logging / paths
// ─────────────────────────────────────────────────────────────────────────────

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'dead-end-registry', ...data }) + '\n');
  } catch {}
}

/** Stable, filesystem-safe registry file name for a repo/cwd. */
function registryFileFor(cwd) {
  const key = cwd && String(cwd).trim() ? String(cwd).trim() : 'global';
  const slug = key.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-40) || 'root';
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
  return path.join(REGISTRY_DIR, `${slug}-${hash}.jsonl`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Text / fingerprint helpers (pure)
// ─────────────────────────────────────────────────────────────────────────────

function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[`'"“”‘’]/g, '')
    .split(/[^a-z0-9_./+#-]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/** Distinct significant keywords, most informative first, capped. */
function keywords(text, max = 12) {
  const seen = new Set();
  const out = [];
  for (const w of tokenize(text)) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= max) break;
  }
  return out;
}

/** Jaccard overlap of two keyword arrays: 0..1. */
function jaccard(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Normalise a code hunk for similarity comparison: strip diff +/- markers,
 * leading whitespace, and blank lines; lowercase. Returns a set of code lines.
 */
function hunkLines(code) {
  if (!code || typeof code !== 'string') return [];
  return code
    .split('\n')
    .map((l) => l.replace(/^[+\- ]/, '').trim())
    .filter((l) => l.length > 0 && l !== '```')
    .map((l) => l.toLowerCase());
}

// Lines that appear in virtually every file and must not count toward hunk
// similarity: lone brackets/punctuation, comment-only lines, and import /
// require boilerplate. Two unrelated edits routinely share ALL of these, and
// counting them is how a hunk matcher starts crying wolf on every file header.
// (Input is already lowercased + trimmed by hunkLines.)
const TRIVIAL_LINE = new RegExp(
  '^(?:' +
    '[{}()\\[\\];,.:`]+' + // pure punctuation: }, });, ], etc.
    '|//.*|/\\*.*|\\*+/?.*' + // comment-only lines (// … , /* … , * …)
    '|#(?:\\s|!).*' + // shell/python comment or shebang ("#header {" is kept)
    '|import\\s.*|from\\s.*' + // JS/Python import boilerplate
    '|export\\s*\\{.*' + // export { … } re-export lines
    '|(?:const|let|var)\\s+\\S+\\s*=\\s*require\\(.*' + // CJS require lines
    '|else\\s*\\{?|\\}?\\s*else\\s*\\{?|try\\s*\\{?|\\}?\\s*catch\\b.*|\\}?\\s*finally\\s*\\{?' +
    '|return;?|break;?|continue;?|end' + // bare control-flow lines
  ')$'
);

/**
 * Only the lines that could plausibly identify a specific change: at least 4
 * chars, contains a letter or digit, and not boilerplate per TRIVIAL_LINE.
 */
function substantiveLines(code) {
  return hunkLines(code).filter(
    (l) => l.length >= 4 && /[a-z0-9]/.test(l) && !TRIVIAL_LINE.test(l)
  );
}

/**
 * Line-level Jaccard similarity between two code blobs: 0..1.
 * Computed over SUBSTANTIVE lines only: shared braces, imports, and comments
 * are exactly the accidental overlap that produces false-positive 'ask's.
 */
function hunkSimilarity(a, b) {
  const la = substantiveLines(a);
  const lb = substantiveLines(b);
  if (la.length === 0 || lb.length === 0) return 0;
  const sa = new Set(la);
  const sb = new Set(lb);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

// ─────────────────────────────────────────────────────────────────────────────
// Transcript parsing (bounded)
// ─────────────────────────────────────────────────────────────────────────────

/** Read transcript JSONL, bounded, returning parsed message objects (best effort). */
function readTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return [];
  let raw;
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) return [];
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const len = Math.min(stat.size, MAX_TRANSCRIPT_BYTES);
      // Read the TAIL of large transcripts (most recent context is most relevant).
      const start = stat.size > MAX_TRANSCRIPT_BYTES ? stat.size - MAX_TRANSCRIPT_BYTES : 0;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      raw = buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const lines = raw.split('\n').filter(Boolean);
  const slice = lines.slice(-MAX_TRANSCRIPT_LINES);
  const out = [];
  for (const line of slice) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* tolerate a torn first line from the tail read */
    }
  }
  return out;
}

/** Extract plain text from a transcript message (handles string + block array). */
function messageText(msg) {
  const m = msg && msg.message ? msg.message : msg;
  if (!m) return '';
  const content = m.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && typeof b.text === 'string') return b.text;
        return '';
      })
      .join('\n');
  }
  return '';
}

function messageRole(msg) {
  const m = msg && msg.message ? msg.message : msg;
  return (m && m.role) || msg.type || '';
}

/**
 * Pull every Edit/Write tool_use code payload out of a transcript message.
 * Real Claude Code JSONL puts these in assistant content blocks:
 *   { type: 'tool_use', name: 'Edit'|'Write', input: { new_string | content } }
 * Returns [{ tool, code }] for the ones that carry a non-trivial code payload.
 * This is the snapshot source used to detect a later reintroduced hunk.
 */
function toolUseCode(msg) {
  const m = msg && msg.message ? msg.message : msg;
  if (!m) return [];
  const content = m.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || b.type !== 'tool_use') continue;
    const name = b.name;
    if (name !== 'Edit' && name !== 'Write') continue;
    const input = b.input || {};
    const code = name === 'Write'
      ? String(input.content || '')
      : String(input.new_string || '');
    if (code && code.trim()) out.push({ tool: name, code });
  }
  return out;
}

/** Sum output+input tokens across all assistant messages (best effort). */
function estimateTokens(messages) {
  let tokens = 0;
  let chars = 0;
  for (const msg of messages) {
    const m = msg && msg.message ? msg.message : msg;
    const usage = m && m.usage;
    if (usage && typeof usage === 'object') {
      const it = Number(usage.input_tokens) || 0;
      const ot = Number(usage.output_tokens) || 0;
      const cr = Number(usage.cache_read_input_tokens) || 0;
      const cc = Number(usage.cache_creation_input_tokens) || 0;
      tokens += it + ot + cr + cc;
    }
    chars += messageText(msg).length;
  }
  // Fallback estimate (~4 chars/token) if no usage was present at all.
  if (tokens === 0 && chars > 0) tokens = Math.round(chars / 4);
  return tokens;
}

function usdFor(tokens) {
  if (!tokens || tokens <= 0) return null;
  const usd = tokens * USD_PER_TOKEN;
  return Math.round(usd * 100) / 100;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading a statement: does this sentence report an abandoned approach? (pure)
// ─────────────────────────────────────────────────────────────────────────────

// Nouns for something tried, for a way of doing things, and for work carried out.
// "That approach failed" closes the matter. "The change broke the build" usually
// precedes a repair and "the --force option doesn't work" is a bug, so those need
// a change of course beside them.
const ATTEMPT = '(?:approach|attempt|idea|experiment|strategy|workaround|trick)(?:es|s)?';
const WAY = `(?:${ATTEMPT}|(?:plan|design|solution|option|route|alternative)s?)`;
const WORK = '(?:change|edit|fix|implementation|version|refactor|refactoring|rewrite|patch|commit|migration|upgrade|prototype|spike|tweak)(?:es|s)?';
const THING = `(?:${WAY}|${WORK}|code|pr|work)`;
const POINTS_BACK = '(?:it|that|this|these|those|them|everything|both|all|your|my|our)';

const LEAD_IN = "(?:(?:ok|okay|right|no|nope|hmm|yes|done|so|and|but|then|also|finally|first|instead|actually|sorry|well)\\b[,:.]?\\s+)*";
const ADVERBS = '(?:(?:now|just|already|also|since|then|instead|\\w+ly)\\s+)*';
const POLITE = "(?:(?:please|just|now|go\\s+ahead\\s+and|(?:can|could|would|will)\\s+you|i\\s+want\\s+you\\s+to|i'd\\s+like\\s+you\\s+to|let'?s)\\s+)*";

const CONDITIONAL = /\b(?:if|unless|in\s+case|whether|when|whenever|once|until)\b/i;
// "Should I revert", "before we roll back", "how I reverted": not a report.
const NOT_ASSERTED = /\b(?:if|unless|whether|when|whenever|once|before|until|should|shall|could|can|may|might|would|did|do|how|what|why)\s+$/i;
// Taking a fix out to watch a test fail, then putting it back, abandons nothing;
// neither does a slip.
const NO_DECISION = /\b(?:accident\w*|by\s+mistake|temporar\w*|briefly|momentarily|mutation\s+(?:check|test)\w*|to\s+(?:confirm|verify|check|prove|reproduce|see\s+(?:if|whether|that))|then\s+restored|(?:then|and)\s+(?:restored\s+(?:it|them|the\s+fix)|re-?applied))\b/i;
const NEW_COURSE = /\b(?:switch(?:ing|ed)?\s+(?:back\s+)?to|mov(?:ing|ed)\s+(?:back\s+)?to|(?:going|went)\s+(?:back\s+to|with)|(?:falling|fell)\s+back|(?:another|different|alternative)\s+(?:approach|way|route|strategy|design)|instead(?!\s+of))\b/i;
const BACK_TO = /\b(?:switch(?:ing|ed)?|mov(?:ing|ed)|going|went|falling|fell)\s+back\b/i;
const FINITE_VERB = /\b(?:is|are|was|were|will|would|should|could|can|may|might|must|does|do|has|have|gets?|needs?|means|fails?|makes?|breaks?|brings?|causes?|creates?|requires?|takes?)\b/i;
const TURNED_OUT = /\b(?:slower|faster|worse|better|broke|broken|wrong|didn't)\b/i;
const TRIED = /\b(?:tried|trying|attempted)\b/i;

// Longer than any sentence someone writes: pasted data, and slow to search.
const MAX_SENTENCE_CHARS = 1000;

/**
 * Split a message into sentences a person or Claude wrote. Code blocks, block
 * quotes and quoted strings are dropped from `clean`: they show words, they do
 * not state them. `raw` keeps the sentence as written, for the summary.
 */
function statements(text) {
  const out = [];
  const prose = String(text || '').replace(/```[\s\S]*?(?:```|$)/g, '\n');
  for (const line of prose.split('\n')) {
    if (/^\s*>/.test(line)) continue;
    const body = line.replace(/^\s*(?:[-*+#]+|\d+[.)])\s+/, '').trim();
    for (const raw of body.split(/(?<=[.!?;])\s+/)) {
      if (raw.length > MAX_SENTENCE_CHARS) continue;
      const clean = raw
        .replace(/[‘’]/g, "'")
        .replace(/["“][^"“”]*["”]/g, '""')
        .replace(/[*`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (clean) out.push({ raw: raw.trim(), clean });
    }
  }
  return out;
}

/** The part of the sentence before `index`, back to the start of its clause. */
function clauseBefore(sentence, index) {
  return sentence.slice(0, index).split(/[,;:]\s|[()]|\s(?:and|but|so)\s/i).pop();
}

/**
 * Build a check for verbs that walk an approach back. It accepts a report ("I
 * reverted X", "Reverted X", "the change was reverted"), Claude announcing it
 * ("let me revert X"), and a user asking for it once Claude has been at work.
 * It rejects the verb as a feature, a question, a condition or a denial.
 */
function walkedBack({ past, ing, base }) {
  const re = (src) => new RegExp(src, 'i');
  const reported = [
    re(`\\b(?:i|we)(?:'ve|'d|\\s+have|\\s+had)?\\s+${ADVERBS}(?:${past})\\b`),
    re(`\\b(?:i|we)(?:'m|'re|\\s+am|\\s+are|\\s+was|\\s+were|\\s+ended\\s+up)\\s+${ADVERBS}(?:${ing})\\b`),
    re(`\\b(?:i|we)(?:(?:'ve|\\s+have)?\\s+(?:had|decided|chose)\\s+to|\\s+did)\\s+${ADVERBS}(?:${base})\\b`),
  ];
  const announced = re(`\\b(?:(?:i|we)(?:'ll|\\s+will|(?:'m|'re|\\s+am|\\s+are)\\s+going\\s+to|\\s+(?:have|need)\\s+to)|let\\s+me|let's)\\s+${ADVERBS}(?:${base})\\b`);
  const opens = re(`^${LEAD_IN}${ADVERBS}(?:(?:${past})\\b|(?:${ing})(?=\\s*(?:$|[.,;:!(]|(?:the|to|back|now|on|commit|${POINTS_BACK})\\b)))`);
  const joins = re(`(?:[,;:(]|\\s-|\\b(?:and|then|so|but))\\s+${ADVERBS}(?:${past})\\b`);
  const trails = re(`[,;:(]\\s+(?:so\\s+|now\\s+)?(?:${ing})(?:\\s+now|\\s+it|\\s+that)?\\s*(?:$|[.,;:!)])|[,;:(]\\s+(?:so\\s+|now\\s+)?(?:${ing})\\s+(?:the|${POINTS_BACK})\\s+[^,;:]*\\b${THING}\\s*(?:$|[.,;:!)]|\\b(?:now|because|since|as|and|for|in|on|from|to|after)\\b)`);
  const passive = re(`\\b(?:was|were|has\\s+been|have\\s+been|is\\s+now|are\\s+now)\\s+${ADVERBS}(?:${past})\\b`);
  const asked = re(`(?:^|[,;:]\\s*|\\b(?:and|so|then|but)\\s+)${LEAD_IN}${POLITE}(?:${base})(?=[\\s.,;:!?]|$)(\\s+[^,;:]*|)`);

  return function says(sentence, { user, workedBefore, undoneAfter }) {
    if (NO_DECISION.test(sentence)) return false;
    const question = /\?\W*$/.test(sentence);

    if (!question) {
      for (const form of reported) {
        const m = form.exec(sentence);
        if (m && !NOT_ASSERTED.test(sentence.slice(0, m.index))) return true;
      }
      // "Reverted the change" reports; "Reverted commits are hidden" describes.
      const opening = opens.exec(sentence);
      if (opening && !FINITE_VERB.test(sentence.slice(opening[0].length).split(/[,;:]|\b(?:because|since|as|that|which|and|so|but)\b/i)[0])) return true;
      if (joins.test(sentence) && /\b(?:i|we)\b|^\W*tried\b/i.test(sentence)) return true;
      if (trails.test(sentence)) return true;
      const m = passive.exec(sentence);
      if (m) {
        // "The change was slow and was reverted": the subject is further back.
        const subject = clauseBefore(sentence, m.index).trim() || sentence.slice(0, m.index);
        // A stated reason makes any subject an approach, except things programs undo.
        const reasoned = /^\s+(?:because|in\s+favou?r\s+of)\b/i.test(sentence.slice(m.index + m[0].length))
          && !/\b(?:transaction|request|query|session|cart|upload|deploy\w*)\b/i.test(subject);
        if ((reasoned || new RegExp(`\\b${THING}\\b|\\b(?:it|that|this|everything|both)\\s*$`, 'i').test(subject))
          && !/\b(?:no|none|not|neither|if|whether|when|whenever|until)\b/i.test(subject)) return true;
      }
      if (!user && !CONDITIONAL.test(sentence) && announced.test(sentence)) return true;
    }

    // A request to walk work back names that work ("revert that change", "back to
    // the old layout") or says how it turned out. Without either ("revert the
    // canvas to its first state") it may describe a feature, so it counts only as
    // a joint decision, a git command, or when an edit really was undone after it.
    if (user && workedBefore && !CONDITIONAL.test(sentence)) {
      const m = asked.exec(sentence);
      if (!m) return false;
      if (question && !/\b(?:can|could|would|will)\s+you\b|\bplease\b/i.test(m[0])) return false;
      const object = m[1].trim();
      return undoneAfter || !object || TURNED_OUT.test(sentence) || /\blet'?s\b|\bgit\b/i.test(m[0])
        || new RegExp(`^(?:on\\s+|only\\s+)?(?:${POINTS_BACK}\\b|(?:the|using)\\b.*\\b${THING}\\b)|^to\\s+the\\s+(?:old|previous|earlier|original)\\b`, 'i').test(object);
    }
    return false;
  };
}

/** A symptom ("didn't work", "caused a deadlock") that ended an attempt. */
function saysItFailed(sentence, { cue, next }) {
  if (/\?\W*$/.test(sentence)) return false;
  const before = clauseBefore(sentence, cue.index);
  const after = sentence.slice(cue.index + cue[0].length);
  if (CONDITIONAL.test(before) || /\buntil\b|\bat\s+first\b|\binitially\b/i.test(sentence)) return false;
  // "The broken link" names a thing; only "X is broken" says something failed.
  if (/^broken/i.test(cue[0]) && !/(?:\b(?:is|are|was|were)|'s)\s+(?:still\s+)?$/i.test(before)) return false;

  const attempt = new RegExp(`\\b${ATTEMPT}\\b`, 'i').test(before);
  const work = new RegExp(`\\b(?:${WAY}|${WORK})\\b`, 'i').test(before);
  const newCourse = NEW_COURSE.test(after) || NEW_COURSE.test(next);
  if (attempt || BACK_TO.test(after) || BACK_TO.test(next)) return true;
  // "Remapping the keys didn't work": an activity as the subject was tried.
  if (/^did/i.test(cue[0])) return work || newCourse || /^\W*\w+ing\b/i.test(before) || TRIED.test(sentence.slice(0, cue.index));
  if (/^(?:does|won)/i.test(cue[0])) return newCourse;
  return newCourse && (work || /^\W*using\b/i.test(before));
}

/** "Ruled out", "dead end", "wrong approach": about a way of working, not a cause. */
function saysRuledOut(sentence, about) {
  if (/\?\W*$/.test(sentence)) return false;
  const ruled = /\bruled?\s+out\b/i.exec(sentence);
  if (ruled) {
    const before = clauseBefore(sentence, ruled.index);
    if (/\b(?:not|never|cannot|to)\s+(?:\w+\s+)?$|n't\s+(?:\w+\s+)?$/i.test(before) || CONDITIONAL.test(before)) return false;
    const passive = /\b(?:is|are|was|were|been)\s+(?:\w+\s+)?$/i.test(before);
    const object = passive ? before : sentence.slice(ruled.index + ruled[0].length).split(/[,;:]|\b(?:because|since|so)\b/i)[0];
    if (/\b(?:cause|culprit|source|reason|suspect|explanation|bug|problem|issue)\b/i.test(object)) return false;
    return new RegExp(`\\b${WAY}\\b|^\\s*(?:using|switching|moving|adopting|adding|running|replacing)\\b`, 'i').test(object)
      || TRIED.test(before);
  }

  const verdict = /\b(?:dead\s+end|that\s+approach\s+(?:failed|is\s+wrong)|wrong\s+approach|bad\s+idea)\b/i.exec(sentence);
  if (!verdict) return saysItFailed(sentence, about.user ? { ...about, next: '' } : about);
  const before = sentence.slice(0, verdict.index);
  if (CONDITIONAL.test(clauseBefore(sentence, verdict.index)) || /\b(?:not|never|isn't|wasn't|avoid)\b/i.test(before)) return false;
  if (/^that/i.test(verdict[0])) return true;
  if (/^bad/i.test(verdict[0])) {
    return !/^\s+to\b/i.test(sentence.slice(verdict.index + verdict[0].length))
      && /\b(?:was|turned\s+out\s+to\s+be)\s+(?:a\s+)?(?:\w+\s+)?$/i.test(before);
  }
  // The verdict as a label: "Server-side sampling: dead end." or "Dead end: the ...".
  if (/^dead/i.test(verdict[0]) && (/^\W*$/.test(before) ? /^:/.test(sentence.slice(verdict.index + verdict[0].length)) : /:\s*(?:a\s+)?$/.test(before))) return true;
  const judged = /(?:\b(?:is|are|was|were|be|became|hit|reached|turned\s+into|turned\s+out|proved)|'s)\s+(?:(?:a|an|the|another)\s+)?(?:\w+\s+)?$/i.exec(before);
  if (!judged) return false;
  const subject = before.slice(0, judged.index);
  if (about.user) return new RegExp(`\\b(?:${WAY}|it|that|this)\\s*$`, 'i').test(subject);
  // A page can be a dead end for its users, and a quoted message for its reader.
  return !/\b(?:page|screen|menu|link|button|dialog|street|road)\b|""/i.test(subject);
}

const GIT_UNDO = 'git\\s+(?:revert|reset\\s+--hard)';

// Words that make a sentence worth reading. A match alone stores nothing: `says`
// decides whether the sentence reports an abandoned approach.
// `weak: true` patterns describe a *symptom* rather than an explicit
// abandonment action. They are only trusted on assistant messages: a USER
// saying "the login page is broken" is a bug report, not a dead end, and
// mining it would poison the registry with false positives.
const REVERT_PATTERNS = [
  { id: 'reverted', regex: /\b(revert(?:ed|ing)?|rolled?\s+back|roll\s+back|backed\s+out)\b/i, reason: 'reverted', says: walkedBack({ past: 'reverted|rolled\\s+back|backed\\s+out', ing: 'reverting', base: 'revert|roll\\s+back' }) },
  { id: 'undo', regex: /\b(undo|undid|git\s+revert|git\s+reset\s+--hard|restore\s+the\s+old)\b/i, reason: 'undone', says: walkedBack({ past: `undid|(?:ran|used|did)\\s+(?:a\\s+)?${GIT_UNDO}`, ing: `running\\s+${GIT_UNDO}`, base: `undo|(?:(?:run|use|do)\\s+(?:a\\s+)?)?${GIT_UNDO}|restore(?=\\s+the\\s+old)` }) },
  { id: 'didnt-work', regex: /\b(did(?:n['’]?t|\s+not)\s+work|does\s+not\s+work|doesn['’]?t\s+work|not\s+working|broke\s+(?:the|everything)|broken)\b/i, reason: "didn't work", weak: true, says: saysItFailed },
  { id: 'abandon', regex: /\b(abandon(?:ed|ing)?|give\s+up|giving\s+up|gave\s+up|scrap(?:ped)?\s+that|drop\s+(?:this|that)\s+approach)\b/i, reason: 'abandoned', says: walkedBack({ past: 'abandoned|gave\\s+up|scrapped(?=\\s+that)', ing: 'abandoning|giving\\s+up', base: 'abandon|give\\s+up|scrap(?=\\s+that)|drop(?=\\s+(?:this|that)\\s+approach)' }) },
  { id: 'ruled-out', regex: /\b(ruled?\s+out|dead\s+end|won['’]?t\s+work|that\s+approach\s+(?:failed|is\s+wrong)|wrong\s+approach|bad\s+idea)\b/i, reason: 'ruled out', says: saysRuledOut },
  // Defect nouns alone are NOT a signal ("this mutex avoids a race condition"
  // must not be mined). Require a causal verb: the change *caused* the defect.
  { id: 'race-cond', regex: /\b(?:caused|causing|introduced|introducing|created|hit|ran\s+into|led\s+to|resulted?\s+in|triggered)\b[^.!?\n]{0,120}?\b(?:race\s+condition|deadlock|infinite\s+loop|memory\s+leak|regression)\b/i, reason: 'caused a defect', weak: true, says: saysItFailed },
];

// Blocks the client adds to a user turn: reminders, command output, agent reports.
const CLIENT_BLOCK = /<(system-reminder|task-notification|teammate-message|command-[a-z]+|local-command-[a-z]+|bash-[a-z]+)\b[^>]{0,200}>/g;

/** Remove client blocks. One forward pass, so unclosed tags cannot slow it down. */
function withoutClientBlocks(text) {
  const unclosed = new Set();
  let out = '';
  let pos = 0;
  for (const m of text.matchAll(CLIENT_BLOCK)) {
    if (m.index < pos || unclosed.has(m[1])) continue;
    const end = text.indexOf(`</${m[1]}>`, m.index);
    if (end === -1) {
      unclosed.add(m[1]);
      continue;
    }
    out += text.slice(pos, m.index) + '\n';
    pos = end + m[1].length + 3;
  }
  return out + text.slice(pos);
}

/** Text a person or Claude wrote; '' for text the client put in their turn. */
function spokenText(msg) {
  if (!msg || msg.isMeta || msg.isCompactSummary) return '';
  const text = messageText(msg);
  return /assistant/i.test(messageRole(msg)) ? text : withoutClientBlocks(text);
}

/** The first pattern with a sentence that reports an abandoned approach. */
function findAbandonment(text, about) {
  const said = statements(text);
  for (const pat of REVERT_PATTERNS) {
    if (pat.weak && about.user) continue;
    for (let i = 0; i < said.length; i++) {
      const cue = pat.regex.exec(said[i].clean);
      if (!cue) continue;
      const next = said[i + 1] ? said[i + 1].clean : '';
      if (pat.says(said[i].clean, { ...about, cue, next })) {
        return { pat, sentence: said[i].raw, before: said[i - 1] ? said[i - 1].raw : '' };
      }
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extraction: mine abandoned approaches from a transcript (pure)
// ─────────────────────────────────────────────────────────────────────────────

// How far from a revert signal we look for the code that was tried.
const CODE_LOOKBACK = 10;

// When does a statement name an edit? One shared word is common between unrelated
// edits in a project, and a long file shares a few words with any sentence. So it
// takes two words and a third of the statement, and only the start of the code counts.
const MIN_NAMED_WORDS = 2;
const MIN_NAMED_SHARE = 1 / 3;
const NAMING_CODE_WORDS = 40;

const UNNAMING_WORDS = new Set([
  'revert', 'reverted', 'reverting', 'undo', 'undid', 'rolled', 'roll', 'abandon', 'abandoned',
  'abandoning', 'const', 'return', 'function', 'async', 'await', 'export', 'default', 'null', 'true',
  'false', 'undefined', 'src', 'index', 'didnt', 'doesnt', 'wont', 'instead', 'switching', 'implementation',
  'one', 'own', 'first', 'was', 'were', 'are',
]);

/** Words that can name a change, with identifiers and paths split into parts. */
function namingWords(text) {
  const parts = String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_./#+-]+/g, ' ');
  return new Set(
    [...tokenize(text), ...tokenize(parts)]
      .filter((w) => !GENERIC_KEYWORDS.has(w) && !UNNAMING_WORDS.has(w))
      .map((w) => w.replace(/s$/, ''))
  );
}

/** Ids of tool calls that failed or that the user refused: they changed nothing. */
function failedToolIds(messages) {
  const failed = new Set();
  for (const msg of messages) {
    const content = msg && msg.message && msg.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b && b.type === 'tool_result' && b.is_error) failed.add(b.tool_use_id);
    }
  }
  return failed;
}

/** Tool calls in messages[from..to) that went through, in order. */
function toolCalls(messages, from, to, failed) {
  const out = [];
  for (let j = Math.max(0, from); j < Math.min(messages.length, to); j++) {
    const m = messages[j] && messages[j].message;
    if (!m || !Array.isArray(m.content)) continue;
    // Claude Code writes each block of a message as its own row, so the
    // sentence that introduces an edit can sit in the row before it.
    const prev = j > 0 && messages[j - 1].message;
    const said = messageText(messages[j]) || (prev && m.id && prev.id === m.id ? messageText(messages[j - 1]) : '');
    for (const b of m.content) {
      if (b && b.type === 'tool_use' && !(b.id && failed.has(b.id))) {
        out.push({ index: j, name: b.name, input: b.input || {}, said });
      }
    }
  }
  return out;
}

/** Did a later call put the file back the way it was before this edit? */
function wasUndone(edit, later) {
  const file = edit.input.file_path;
  const before = String(edit.input.old_string || '').trim();
  const after = editCode(edit.name, edit.input).trim();
  if (!after) return false;
  return later.some((call) => {
    if (call.name === 'Bash') {
      return !!file && /\bgit\s+(?:checkout|restore)\b/.test(call.input.command || '')
        && String(call.input.command).includes(path.basename(file));
    }
    if (call.name !== 'Edit' || edit.name !== 'Edit' || call.input.file_path !== file) return false;
    const removed = String(call.input.old_string || '');
    const restored = String(call.input.new_string || '');
    return removed.includes(after) && !restored.includes(after)
      && (before ? restored.includes(before) : !restored.trim());
  });
}

/**
 * Find the code snapshot for a dead end: an Edit/Write BEFORE the revert signal
 * that is tied to the abandoned approach. Either the transcript shows the edit
 * being undone, or the words of the statement name it. An edit that merely sits
 * nearby is not enough: storing it would raise an `ask` on code nobody reverted.
 * Returns '' if none qualifies.
 */
function findRevertedCode(messages, revertIdx, words, failed = failedToolIds(messages)) {
  const named = namingWords(words.join(' '));
  const calls = toolCalls(messages, 0, revertIdx + CODE_LOOKBACK + 1, failed);
  let best = null;
  calls.forEach((edit, i) => {
    if (edit.index >= revertIdx || edit.index < revertIdx - CODE_LOOKBACK) return;
    if (edit.name !== 'Edit' && edit.name !== 'Write') return;
    const code = editCode(edit.name, edit.input);
    if (!code.trim()) return;
    // The edit that carries out the revert holds the code being kept.
    if (/\b(?:revert|undo|undid|roll|restor)/i.test(edit.said) || calls.slice(0, i).some((e) => wasUndone(e, [edit]))) return;
    const about = namingWords(`${edit.input.file_path || ''} ${edit.said}`);
    for (const w of [...namingWords(code)].slice(0, NAMING_CODE_WORDS)) about.add(w);
    let shared = 0;
    for (const w of about) if (named.has(w)) shared++;
    const undone = wasUndone(edit, calls.slice(i + 1));
    const isNamed = shared >= Math.max(MIN_NAMED_WORDS, named.size * MIN_NAMED_SHARE);
    if (undone ? named.size > 0 && shared === 0 : !isNamed) return;
    // An edit seen being undone beats any other; then the best named; then the nearest.
    const score = (undone ? 1000 : 0) + shared;
    if (!best || score >= best.score) best = { code, score };
  });
  return best ? best.code : '';
}

/** Truncate a mined code snapshot (registry-size + secret-exposure bound). */
function truncateCode(code) {
  if (!code) return '';
  let lines = code.split('\n');
  if (lines.length > MAX_CODE_LINES) lines = lines.slice(0, MAX_CODE_LINES);
  let out = lines.join('\n');
  if (out.length > MAX_CODE_CHARS) out = out.slice(0, MAX_CODE_CHARS);
  return out;
}

/** Was any edit made before `idx` undone in the messages that follow it? */
function undoneAfter(messages, idx, failed) {
  const calls = toolCalls(messages, idx - CODE_LOOKBACK, idx + CODE_LOOKBACK + 1, failed);
  return calls.some((edit, i) => edit.index < idx && (edit.name === 'Edit' || edit.name === 'Write')
    && wasUndone(edit, calls.slice(i + 1).filter((c) => c.index > idx)));
}

/**
 * Scan messages for statements that an approach was abandoned. For each hit,
 * summarise the approach from nearby context and build a keyword fingerprint.
 * Returns an array of dead-end candidates (deduped by fingerprint).
 */
function extractDeadEnds(allMessages) {
  if (!Array.isArray(allMessages)) return [];
  // Transcripts also hold bookkeeping rows. Only what the user and Claude said
  // or did is evidence, and only those rows count towards the lookback.
  const messages = allMessages.filter((m) => m && /^(?:user|assistant|)$/i.test(m.type || messageRole(m)));
  const failed = failedToolIds(messages);
  const candidates = [];
  const seen = new Set();
  let workedBefore = false;

  for (let i = 0; i < messages.length; i++) {
    const text = spokenText(messages[i]);
    const role = messageRole(messages[i]);
    const user = !/assistant/i.test(role);
    const about = { user, workedBefore };
    if (!user) workedBefore = true;
    if (!text || text.length < 8 || !REVERT_PATTERNS.some((p) => p.regex.test(text))) continue;
    if (user) about.undoneAfter = undoneAfter(messages, i, failed);

    const found = findAbandonment(text, about);
    if (!found) continue;

    // Context window: this message + the two before it usually name the approach.
    const context = messages.slice(Math.max(0, i - 2), i + 1).map(spokenText).join(' ').replace(/\s+/g, ' ').trim();

    // Require 3 distinct topical keywords: with fewer, later prompt matching
    // cannot clear its own minimum-overlap bar, so the entry is pure noise.
    const kws = keywords(context, 12);
    if (kws.length < 3) continue; // too vague to be actionable

    const fp = kws.slice(0, 6).sort().join('|');
    if (seen.has(fp)) continue;
    seen.add(fp);

    // Capture the code that was tried and reverted, so the PreToolUse
    // enforcement leg has a real hunk to match a future reintroduction against.
    // A bare "Reverting." leaves the naming to the sentence before it.
    const own = [...namingWords(found.sentence)];
    const words = own.length >= MIN_NAMED_WORDS ? own : [...own, ...namingWords(found.before)];
    const code = truncateCode(findRevertedCode(messages, i, words, failed));

    // Token estimate for the DETOUR only (the lookback window around the
    // revert), not the whole session: attributing an entire session's spend
    // to one dead end would overstate the cost and erode the card's credibility.
    const detourTokens = estimateTokens(messages.slice(Math.max(0, i - CODE_LOOKBACK), i + 1));

    candidates.push({
      summary: summarise(found.sentence),
      reason: found.pat.reason,
      signal: found.pat.id,
      keywords: kws,
      fingerprint: fp,
      code: code || undefined,
      tokens: detourTokens,
      role,
    });
  }
  return candidates;
}

/** Short human summary of what was tried: the sentence that says it was walked back. */
function summarise(sentence) {
  const text = String(sentence || '').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? text.slice(0, 157).trimEnd() + '…' : text;
}

// ─────────────────────────────────────────────────────────────────────────────
// Registry I/O
// ─────────────────────────────────────────────────────────────────────────────

/** Entry age gate: undated (legacy/hand-written) entries are kept. */
function isFresh(entry, now = Date.now()) {
  const stamp = entry && (entry.ts || entry.date);
  if (!stamp) return true;
  const ms = Date.parse(stamp);
  if (Number.isNaN(ms)) return true;
  return now - ms <= MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Judge an entry stored under older rules by today's. Those rules kept any
 * message holding a word like "undo", so its summary must now say an approach was
 * walked back, or the entry is dropped (null). Its code snapshot goes either way:
 * it was the nearest edit, and nothing in the entry shows that edit was reverted.
 * Entries this hook did not mine (no `signal`) are left alone.
 */
function reviewEntry(entry) {
  if (!entry || !entry.signal || entry.rules >= MINING_RULES) return entry;
  const said = String(entry.summary || '');
  // The speaker was not stored. Weak signals only ever came from Claude.
  const asClaude = findAbandonment(said, { user: false });
  if (!asClaude && !findAbandonment(said, { user: true, workedBefore: true })) return null;
  return { ...entry, code: undefined, rules: MINING_RULES };
}

/** Entries that may still warn: fresh, and sound under the current rules. */
function usableEntries(entries) {
  return entries
    // Staleness gate: never warn from entries older than MAX_AGE_DAYS -
    // the code they describe has usually been rewritten since.
    .filter((e) => e && isFresh(e))
    .map(reviewEntry)
    .filter(Boolean);
}

function readRegistry(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file, 'utf-8');
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return usableEntries(out).slice(-MAX_REGISTRY_ENTRIES);
  } catch {
    return [];
  }
}

/**
 * Bound registry file growth. The append path is O(1); when the file exceeds
 * the scan cap, or still holds entries stored under older rules, we rewrite it
 * with only the usable, most recent entries. Called from the mining path only
 * (Stop/PreCompact) so prompt-submit stays read-only and fast.
 */
function compactRegistry(file) {
  try {
    if (!fs.existsSync(file)) return;
    const rawLines = fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim());
    const parsed = [];
    for (const line of rawLines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {}
    }
    const outdated = parsed.some((e) => e && e.signal && !(e.rules >= MINING_RULES));
    if (rawLines.length <= MAX_REGISTRY_ENTRIES && !outdated) return;
    const keep = usableEntries(parsed).slice(-MAX_REGISTRY_ENTRIES);
    // Two sessions can finish at once: a shared temp name would mix their writes.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, keep.map((e) => JSON.stringify(e)).join('\n') + (keep.length ? '\n' : ''));
    fs.renameSync(tmp, file);
  } catch {}
}

function appendRegistry(file, entry) {
  try {
    if (!fs.existsSync(REGISTRY_DIR)) fs.mkdirSync(REGISTRY_DIR, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge newly-mined dead ends into the registry file, skipping fingerprints that
 * already exist. Returns the entries actually added.
 */
function persistDeadEnds(file, candidates, meta) {
  const existing = readRegistry(file);
  const known = new Set(existing.map((e) => e.fingerprint));
  const added = [];
  const totalTokens = meta.tokens || 0;
  // Fallback share when a candidate carries no windowed estimate (rough, honest).
  const perTokens = candidates.length > 0 ? Math.round(totalTokens / candidates.length) : 0;

  for (const c of candidates) {
    if (known.has(c.fingerprint)) continue;
    // Prefer the per-detour windowed estimate mined with the candidate.
    const entryTokens = Number.isFinite(c.tokens) && c.tokens > 0 ? c.tokens : perTokens;
    const entry = {
      id: crypto.randomBytes(6).toString('hex'),
      date: new Date().toISOString().slice(0, 10),
      ts: new Date().toISOString(),
      summary: c.summary,
      reason: c.reason,
      signal: c.signal,
      rules: MINING_RULES,
      keywords: c.keywords,
      fingerprint: c.fingerprint,
      // Code snapshot of the reverted change (when one was captured at mine
      // time). Enables the PreToolUse hunk-similarity enforcement leg.
      code: c.code || undefined,
      // Always an ESTIMATE (hooks receive no billing data: see header note).
      tokens: entryTokens,
      usd: usdFor(entryTokens),
      session_id: meta.session_id || null,
      source_event: meta.event || null,
    };
    if (appendRegistry(file, entry)) {
      added.push(entry);
      known.add(c.fingerprint);
    }
  }
  return added;
}

// ─────────────────────────────────────────────────────────────────────────────
// Matching new prompts against the registry (pure)
// ─────────────────────────────────────────────────────────────────────────────

// Jaccard alone is jumpy on small keyword sets (a 2-keyword prompt against a
// 3-keyword entry scores 0.67 on two shared words). Three stacked gates keep
// the card out of everyday prompts:
//   1. jaccard >= PROMPT_MATCH_THRESHOLD  (overall topical overlap)
//   2. >= MIN_PROMPT_OVERLAP shared keywords  (small-set jitter guard)
//   3. >= 1 shared NON-generic keyword  ("fix the tests" can never match)
const PROMPT_MATCH_THRESHOLD = 0.34;
const MIN_PROMPT_OVERLAP = 3;

/** Return registry entries whose keyword fingerprint overlaps the prompt. */
function matchPrompt(promptText, registry, threshold = PROMPT_MATCH_THRESHOLD) {
  const pk = keywords(promptText, 16);
  if (pk.length === 0) return [];
  const pset = new Set(pk);
  const scored = [];
  for (const entry of registry) {
    const ek = Array.isArray(entry.keywords) ? entry.keywords : [];
    const eset = new Set(ek);
    if (eset.size === 0) continue;
    let inter = 0;
    let distinctive = false;
    for (const w of eset) {
      if (!pset.has(w)) continue;
      inter++;
      if (!GENERIC_KEYWORDS.has(w)) distinctive = true;
    }
    if (inter < MIN_PROMPT_OVERLAP || !distinctive) continue;
    const union = pset.size + eset.size - inter;
    const score = union === 0 ? 0 : inter / union;
    if (score >= threshold) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

// ─────────────────────────────────────────────────────────────────────────────
// Matching a diff/edit against the registry (pure)
// ─────────────────────────────────────────────────────────────────────────────

const HUNK_MATCH_THRESHOLD = 0.6;
// Minimum SUBSTANTIVE code lines (see substantiveLines: no braces / imports /
// comments) on BOTH sides: and shared between them: before a hunk match can
// fire. A 1-2 line reverted snippet is too generic and would produce
// false-positive "ask" prompts: the exact failure mode the spec flags
// ("false positives would kill it"). Require a substantive hunk before we
// interrupt the user.
const MIN_HUNK_LINES = 3;

/** Pull the code payload out of an Edit/Write tool_input. */
function editCode(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  if (toolName === 'Write') return String(toolInput.content || '');
  if (toolName === 'Edit') return String(toolInput.new_string || '');
  return String(toolInput.content || toolInput.new_string || '');
}

/**
 * Does this edit reintroduce a previously-reverted code hunk?
 * Registry entries only carry a code snapshot when one was captured at mine time.
 */
function matchEdit(code, registry, threshold = HUNK_MATCH_THRESHOLD) {
  if (!code) return null;
  const editLines = substantiveLines(code);
  // Tiny edits are too generic to match confidently: skip to avoid false positives.
  if (editLines.length < MIN_HUNK_LINES) return null;
  const editSet = new Set(editLines);
  let best = null;
  for (const entry of registry) {
    if (!entry.code) continue;
    // Both sides must carry a substantive hunk.
    const entryLines = substantiveLines(entry.code);
    if (entryLines.length < MIN_HUNK_LINES) continue;
    const entrySet = new Set(entryLines);
    let inter = 0;
    for (const l of entrySet) if (editSet.has(l)) inter++;
    // Ratio alone is not enough: also require MIN_HUNK_LINES literally shared
    // substantive lines, so a couple of coincidental matches can never fire.
    if (inter < MIN_HUNK_LINES) continue;
    const union = editSet.size + entrySet.size - inter;
    const sim = union === 0 ? 0 : inter / union;
    if (sim >= threshold && (!best || sim > best.score)) best = { entry, score: sim };
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering (the screenshot-able card)
// ─────────────────────────────────────────────────────────────────────────────

function money(entry) {
  return entry && entry.usd != null ? `~$${entry.usd.toFixed(2)}` : null;
}

/** A single "DEAD END" warning line for a matched entry. */
function deadEndLine(entry, score) {
  const cost = money(entry);
  // entry.reason is the mined outcome label ('reverted', 'abandoned', …) -
  // don't hard-code "reverted" for approaches that were merely abandoned.
  const bits = [`tried on ${entry.date}`, `outcome: ${entry.reason}`];
  if (cost) bits.push(`paid ${cost} in tokens (est.)`);
  const pct = score != null ? ` [${Math.round(score * 100)}% match]` : '';
  return `⚠️  DEAD END${pct}: ${entry.summary}\n    → ${bits.join(' · ')}`;
}

/** additionalContext card injected on UserPromptSubmit. */
function renderPromptCard(matches) {
  const top = matches.slice(0, MAX_CARD_ENTRIES);
  const totalUsd = top.reduce((s, m) => s + (m.entry.usd || 0), 0);
  const lines = [
    '╔══════════════════════════════════════════════════════════════╗',
    '║  🪦  DEAD-END REGISTRY: you have been here before             ║',
    '╚══════════════════════════════════════════════════════════════╝',
  ];
  for (const m of top) lines.push(deadEndLine(m.entry, m.score));
  if (totalUsd > 0) {
    lines.push('');
    lines.push(`💸  These dead ends already cost an estimated ~$${totalUsd.toFixed(2)} in tokens the first time. Do NOT silently retry the same approach: confirm with the user, or explain why it will be different this time.`);
  } else {
    lines.push('');
    lines.push('Do NOT silently retry the same approach: confirm with the user, or explain why it will be different this time.');
  }
  return lines.join('\n');
}

/**
 * permissionDecisionReason for a blocked Edit/Write. Must carry enough context
 * (what was tried, when, why it was walked back, what it cost) for the user to
 * confidently dismiss OR confirm without digging through old transcripts.
 */
function renderEditReason(entry, score) {
  const cost = money(entry);
  const paid = cost ? ` You have now paid for this dead end twice (an estimated ${cost} in tokens the first time).` : '';
  const what = entry.summary ? ` What was tried: "${entry.summary}".` : '';
  return `🪦 DEAD END: this change closely matches (${Math.round(score * 100)}%) code you already tried on ${entry.date} and walked back (${entry.reason}).${what}${paid} Reintroduce it only if you know why it will be different this time.`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handleMine(data) {
  const file = registryFileFor(data.cwd);
  // First, so entries stored under older rules go even when nothing new is found.
  compactRegistry(file);
  const messages = readTranscript(data.transcript_path);
  if (messages.length === 0) {
    log({ level: 'MINE_SKIP', reason: 'empty transcript', event: data.hook_event_name, session_id: data.session_id });
    return {};
  }
  const candidates = extractDeadEnds(messages);
  if (candidates.length === 0) {
    log({ level: 'MINE_NONE', event: data.hook_event_name, session_id: data.session_id });
    return {};
  }
  const tokens = estimateTokens(messages);
  const added = persistDeadEnds(file, candidates, {
    tokens,
    session_id: data.session_id,
    event: data.hook_event_name,
  });
  // Bound file growth here (mining path), keeping prompt-submit read-only.
  compactRegistry(file);
  log({
    level: 'MINED',
    event: data.hook_event_name,
    found: candidates.length,
    added: added.length,
    tokens,
    session_id: data.session_id,
  });
  return {};
}

function handlePrompt(data) {
  const file = registryFileFor(data.cwd);
  const registry = readRegistry(file);
  if (registry.length === 0) return {};
  const prompt = typeof data.prompt === 'string' ? data.prompt : '';
  if (!prompt.trim()) return {};

  const matches = matchPrompt(prompt, registry);
  if (matches.length === 0) return {};

  log({
    level: 'PROMPT_MATCH',
    matches: matches.length,
    top: matches[0].entry.fingerprint,
    score: Math.round(matches[0].score * 100) / 100,
    session_id: data.session_id,
  });

  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: renderPromptCard(matches),
    },
  };
}

function handleEdit(data) {
  const toolName = data.tool_name;
  if (toolName !== 'Edit' && toolName !== 'Write') return {};
  const file = registryFileFor(data.cwd);
  const registry = readRegistry(file);
  if (registry.length === 0) return {};

  const code = editCode(toolName, data.tool_input);
  const match = matchEdit(code, registry);
  if (!match) return {};

  log({
    level: 'EDIT_ASK',
    tool: toolName,
    score: Math.round(match.score * 100) / 100,
    fingerprint: match.entry.fingerprint,
    session_id: data.session_id,
  });

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: renderEditReason(match.entry, match.score),
    },
  };
}

function route(data) {
  const event = data.hook_event_name;
  if (event === 'Stop' || event === 'PreCompact' || event === 'SubagentStop') return handleMine(data);
  if (event === 'UserPromptSubmit') return handlePrompt(data);
  if (event === 'PreToolUse') return handleEdit(data);
  // Unknown event: no-op.
  return {};
}

// ─────────────────────────────────────────────────────────────────────────────
// On-demand render (the /dead-end-registry:dead-ends plugin command)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Render this repo's recorded dead ends as a human-readable card, newest first.
 * Pure: takes already-read registry entries, returns a string (never throws).
 * Reuses the same money()/date/reason fields the injected cards use.
 */
function renderRegistry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return (
      'No dead ends recorded yet for this repo.\n' +
      'Keep using Claude Code here: the Stop/PreCompact hooks mine tried-and-reverted ' +
      'approaches as you go: then run /dead-end-registry:dead-ends again.'
    );
  }
  // Newest first. Undated/legacy entries sort last (timestamp 0).
  const sorted = entries.slice().sort((a, b) => {
    const ta = Date.parse((a && (a.ts || a.date)) || '') || 0;
    const tb = Date.parse((b && (b.ts || b.date)) || '') || 0;
    return tb - ta;
  });
  const lines = [
    '╔══════════════════════════════════════════════════════════════╗',
    '║  🪦  DEAD-END REGISTRY: approaches already tried & walked back ║',
    '╚══════════════════════════════════════════════════════════════╝',
    `${sorted.length} recorded dead end${sorted.length === 1 ? '' : 's'} for this repo (newest first):`,
    '',
  ];
  let totalUsd = 0;
  sorted.forEach((e, i) => {
    const cost = money(e);
    const bits = [`tried ${e.date || 'unknown date'}`, `walked back: ${e.reason || 'ruled out'}`];
    if (cost) {
      bits.push(`paid ${cost} in tokens (est.)`);
      totalUsd += e.usd || 0;
    }
    lines.push(`${i + 1}. ${e.summary || '(no summary recorded)'}`);
    lines.push(`    → ${bits.join(' · ')}`);
  });
  if (totalUsd > 0) {
    lines.push('');
    lines.push(`💸  Estimated total already paid for these dead ends the first time: ~$${totalUsd.toFixed(2)} in tokens.`);
  }
  return lines.join('\n');
}

/**
 * CLI entry for `node dead-end-registry.js --render`. Prints the current repo's
 * registry straight to stdout (plain text, NOT a hook JSON envelope). Honors the
 * per-cwd registry file and degrades to a friendly empty-state; never throws.
 */
function renderCli() {
  try {
    const cwd = process.cwd();
    const file = registryFileFor(cwd);
    const entries = readRegistry(file);
    process.stdout.write(renderRegistry(entries) + '\n');
  } catch (e) {
    process.stdout.write('dead-end-registry: could not render registry (' + (e && e.message) + ')\n');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  let input = '';
  try {
    for await (const chunk of process.stdin) input += chunk;
  } catch {
    return console.log('{}');
  }

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    log({ level: 'ERROR', error: 'bad json' });
    return console.log('{}');
  }

  try {
    const out = route(data) || {};
    console.log(JSON.stringify(out));
  } catch (e) {
    log({ level: 'ERROR', error: e && e.message });
    console.log('{}');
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
    // pure functions for unit testing
    tokenize,
    keywords,
    jaccard,
    hunkLines,
    substantiveLines,
    hunkSimilarity,
    toolUseCode,
    findRevertedCode,
    statements,
    findAbandonment,
    extractDeadEnds,
    summarise,
    matchPrompt,
    matchEdit,
    editCode,
    estimateTokens,
    usdFor,
    messageText,
    messageRole,
    renderPromptCard,
    renderEditReason,
    deadEndLine,
    renderRegistry,
    renderCli,
    registryFileFor,
    readRegistry,
    appendRegistry,
    persistDeadEnds,
    reviewEntry,
    compactRegistry,
    isFresh,
    truncateCode,
    route,
    REVERT_PATTERNS,
    MINING_RULES,
    PROMPT_MATCH_THRESHOLD,
    MIN_PROMPT_OVERLAP,
    HUNK_MATCH_THRESHOLD,
    MIN_HUNK_LINES,
    MAX_AGE_DAYS,
    MAX_REGISTRY_ENTRIES,
    MAX_CODE_LINES,
    MAX_CODE_CHARS,
    USD_PER_TOKEN,
  };
}
