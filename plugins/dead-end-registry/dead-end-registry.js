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
 * The extraction is fully deterministic. A sentence counts when it reports, in one of
 * a few fixed forms, that an approach was walked back. The rule for everything else
 * is: when the evidence is not there, do the harmless thing. No statement, no entry;
 * no proof that an edit was reverted, no code snapshot. An OPTIONAL model pass can be layered on top by config, but is never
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
// an older number are read with more care (see readEntry).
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
    .map((w) => w.replace(/[./-]+$/, '')) // "threads." at the end of a sentence is "threads"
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
// Reading a message: which sentences report an abandoned approach? (pure)
// ─────────────────────────────────────────────────────────────────────────────

// Stands in for each character of quoted text and code. Same length, so an offset
// in the masked text is the same offset in the original.
const MASK = '\u241F';
const blank = (text) => text.replace(/[^\n]/g, MASK);

/** Mask `<tag>...</tag>` blocks, client notes included. One forward pass. */
function maskTags(text) {
  const unclosed = new Set();
  let out = '';
  let pos = 0;
  for (const m of text.matchAll(/<([a-z][\w-]{0,40})\b[^<>]{0,200}>/gi)) {
    if (m.index < pos || unclosed.has(m[1])) continue;
    const close = `</${m[1]}>`;
    const end = text.indexOf(close, m.index);
    if (end === -1) {
      unclosed.add(m[1]);
      continue;
    }
    out += text.slice(pos, m.index) + blank(text.slice(m.index, end + close.length));
    pos = end + close.length;
  }
  return out + text.slice(pos);
}

/** Mask fenced code, indented code and block quotes, line by line. */
function maskBlocks(text) {
  let fence = '';
  let quoted = false;
  let afterBlank = true;
  return text.split('\n').map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence)) fence = '';
      return blank(line);
    }
    if (mark) {
      fence = mark[1];
      return blank(line);
    }
    // A block quote runs on until the next empty line.
    quoted = /^\s*>/.test(line) || (quoted && line.trim() !== '');
    const indented = afterBlank && /^(?: {4}|\t)/.test(line);
    afterBlank = line.trim() === '' || indented;
    return quoted || indented ? blank(line) : line;
  }).join('\n');
}

/**
 * Mask inline code and quoted text, paragraph by paragraph. When the marks do not
 * pair up there is no telling what is quoted, so everything after the first goes.
 */
function maskQuotes(text) {
  let open = false;
  return text.split(/(\n[^\S\n]*\n)/).map((par) => {
    let out = par.replace(/(`+)[^`]*\1(?!`)/g, blank).replace(/`[\s\S]*$/, blank);
    const odd = (out.match(/"/g) || []).length % 2 === 1;
    if (open) {
      open = !odd;
      return blank(par);
    }
    open = odd;
    out = odd ? out.replace(/"[\s\S]*$/, blank) : out.replace(/"[^"]*"/g, blank);
    // An apostrophe cannot open a quote after a letter, so "didn't" is safe.
    const single = /(?:^|[\s([{:,])'(?=\S)/.exec(out);
    if (!single) return out;
    const close = Math.max(...[...out.matchAll(/\S'(?!\w)/g)].map((m) => m.index + 2), -1);
    const end = close > single.index + 2 ? close : out.length;
    return out.slice(0, single.index) + blank(out.slice(single.index, end)) + out.slice(end);
  }).join('');
}

// Longer than any sentence someone writes: pasted data, and slow to search.
const MAX_SENTENCE_CHARS = 1000;

/**
 * The sentences of a message in the speaker's own voice, as { raw, clean }. `clean`
 * has quotes and code masked; both are masked before the text is split, because a
 * full stop inside a quote would otherwise cut the quoted part loose. Lines that
 * "Suggested reply:" or "The log says:" introduces are somebody else's words, so
 * the block after a line ending in a colon is left out.
 */
function statements(text) {
  const plain = String(text || '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\*\*|(?<=\S)\*|\*(?=\S)/g, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  const masked = maskQuotes(maskBlocks(maskTags(plain)));
  const out = [];
  let offset = 0;
  let introduced = false;
  let blockSeen = false;
  let afterBlank = false;
  for (const line of masked.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (!line.trim()) {
      afterBlank = true;
      continue;
    }
    const bullet = /^\s*(?:[-*+#]+|\d+[.)])\s+/.exec(line);
    if (blockSeen && afterBlank && !bullet) introduced = false;
    afterBlank = false;
    if (introduced) {
      blockSeen = true;
    } else {
      let from = bullet ? bullet[0].length : 0;
      for (const part of line.slice(from).split(/(?<=[.!?;])(?<!\b(?:e\.g|i\.e|vs)\.)(?=\s)/i)) {
        const clean = part.replace(/\s+/g, ' ').trim();
        if (clean && part.length <= MAX_SENTENCE_CHARS) {
          out.push({ clean, raw: plain.slice(start + from, start + from + part.length).replace(/\s+/g, ' ').trim() });
        }
        from += part.length;
      }
    }
    if (/:\s*$/.test(line)) {
      introduced = true;
      blockSeen = false;
    }
  }
  return out;
}

// A sentence with one of these anywhere is not a plain report: somebody else's
// claim, a condition, a question, or a change taken out for a moment to test it.
const FRAMED = new RegExp(
  '\\?\\W*$' +
    '|\\b(?:sa(?:y|ys|id|ying)|claim\\w*|stat(?:es|ed)|report(?:s|ed)|reads?|writes?|wrote|mention\\w*|according|told|tells?' +
    '|think\\w*|thought|believ\\w+|assum\\w+|suppos\\w+|imagin\\w+|pretend\\w*|hop(?:es?|ing)|den(?:y|ies|ied)|true|false|untrue|asks?|asked)\\b' +
    '|\\w\\s+that\\s+(?:i|we|he|she|they|it|this|the|a|an)\\b' +
    '|\\b(?:if|unless|whether|until|temporarily|briefly)\\b' +
    '|\\bto\\s+(?:confirm|verify|check|prove|reproduce|see)\\b' +
    '|\\b(?:then|and)\\s+(?:restored|re-?applied)\\b',
  'i'
);

// The accepted forms start at the start of the sentence. Whatever is put in front
// ("I never said", "She wrote", "Should") therefore stops them from matching.
const OPENER = '^(?:(?:ok|okay|so|then|also|finally|instead|unfortunately|and|but)\\b,?\\s+)?';
const NOW = '(?:(?:now|just|also|already|then|fully)\\s+)?';
const THE = '(?:the|this|that|these|those|my|our|your|it|all|both|everything|to)\\b';
const SOME = '(?!\\s+(?:nothing|none|no|neither)\\b)';
// "The login page": an optional determiner, then up to seven words with no second
// subject among them.
const SUBJECT = `(?:(?:the|this|that|my|our)\\s+)?(?:(?!(?:the|a|an|this|that|my|our|i|we|he|she|they|it|when)\\b)[\\w./${MASK}-]+\\s+){0,7}`;

const WAY = '(?:approach|attempt|idea|design|plan|route|option)';

/** "I reverted X", "I tried X and reverted it", "It got slower, so I reverted X". */
function walkedBack(past, ing, base, object = SOME) {
  const own = `(?:i|we)(?:'ve|\\s+have)?\\s+${NOW}(?:${past})\\b${object}` +
    `|(?:i|we)\\s+(?:had|decided)\\s+to\\s+(?:${base})\\b${object}` +
    `|(?:i|we)(?:'m|'re|\\s+am|\\s+are)\\s+${NOW}(?<ongoing>${ing})\\b${object}`;
  return new RegExp(
    `${OPENER}(?:(?:[^,:${MASK}]{3,160},\\s+(?:so|and|but)\\s+)?(?:${own})` +
      `|(?:i|we)\\s+tried\\s+.{3,200}?\\b(?:and|but|so)\\s+(?:(?:i|we)\\s+)?${NOW}(?:${past})\\b${object}` +
      `|${NOW}(?:${past})(?=\\s+${THE})${object}` +
      // "Reverting the worker change." reports; "Reverting the fix breaks the test" does not.
      `|${NOW}(?<opening>${ing})\\s+(?:it|that|this|${SUBJECT}(?:${WAY}|change|edit|commit|fix|refactor|migration|upgrade|work))(?=\\s*(?:$|[.,;:!(])|\\s+(?:because|since|now|again)\\b)${object}` +
      // "That approach caused a race condition, reverting": bare and about an approach,
      // or it describes what a program does.
      `|(?:[^,:${MASK}]{0,160}\\b(?:${WAY}|change)\\b[^,:${MASK}]{0,160},\\s+)?${NOW}(?<bare>${ing})\\s*[.;!]?$)`,
    'i'
  );
}

const WENT_BACK = ',\\s+(?:so|and)\\s+(?:i|we)\\s+(?:went|switched|moved|fell)\\s+back\\s+to\\b';
const SWITCHED = `,\\s+(?:so\\s+)?(?:(?:i|we)(?:'m|'re|'ve|\\s+am|\\s+are|\\s+have)?\\s+)?${NOW}(?:(?:switch|mov)(?:ed|ing)\\s+(?:back\\s+)?to|(?:went|going|fell|falling)\\s+back\\s+to)\\b`;

// Each `regex` is a whole form, not a keyword. `weak: true` forms report a symptom
// and a change of course; only Claude's messages are trusted for those, because a
// USER describing a fault is reporting a bug.
const REVERT_PATTERNS = [
  { id: 'reverted', reason: 'reverted', regex: walkedBack('reverted|rolled\\s+back|backed\\s+out', 'reverting', 'revert|roll\\s+back|back\\s+out') },
  { id: 'undo', reason: 'undone', regex: walkedBack('undid', 'undoing', 'undo') },
  { id: 'abandon', reason: 'abandoned', regex: walkedBack('abandoned|gave\\s+up\\s+on|scrapped', 'abandoning|giving\\s+up\\s+on|scrapping', 'abandon|give\\s+up\\s+on|scrap') },
  // "I ruled out a network problem" is a diagnosis; the object must be a way of working.
  { id: 'ruled-out', reason: 'ruled out', regex: walkedBack('ruled\\s+out', 'ruling\\s+out', 'rule\\s+out', `(?=[^,;:]*\\b${WAY}\\b)(?![^,;:]*\\bas\\s+(?:the|a)\\b)`) },
  // Only "that approach": with a free subject, "The log shows X failed" would fit too.
  { id: 'failed-approach', reason: 'ruled out', regex: new RegExp(`${OPENER}(?:that|this)\\s+(?:approach|idea)\\s+(?:failed|did(?:n't|\\s+not)\\s+work|won't\\s+work|(?:is|was)\\s+(?:wrong|a\\s+dead\\s+end))\\b`, 'i') },
  { id: 'didnt-work', reason: "didn't work", weak: true, regex: new RegExp(`${OPENER}${SUBJECT}(?:did|does)(?:n't|\\s+not)\\s+work\\b[^,;]*${SWITCHED}`, 'i') },
  { id: 'race-cond', reason: 'caused a defect', weak: true, regex: new RegExp(`${OPENER}${SUBJECT}(?:caused|introduced|hit|led\\s+to)\\s[^,;]*\\b(?:race\\s+condition|deadlock|infinite\\s+loop|memory\\s+leak|regression)\\b[^,;]*${WENT_BACK}`, 'i') },
];

// The words of the act itself. As keywords they would match "add an undo button".
const ACT_WORDS = new Set([
  'revert', 'reverted', 'reverting', 'undo', 'undid', 'undoing', 'roll', 'rolled', 'backed', 'abandon', 'abandoned',
  'abandoning', 'gave', 'give', 'giving', 'scrap', 'scrapped', 'scrapping', 'ruled', 'ruling', 'rule', 'turned', 'dead',
  'end', 'wrong', 'didnt', 'doesnt', 'wont', 'instead', 'switched', 'switching', 'moved', 'moving', 'went', 'fell',
  'falling', 'decided', 'ill', 'ive', 'were', 'are',
]);

/** The words that say what a sentence is about. */
function topicWords(text) {
  return keywords(text, Infinity).filter((w) => !ACT_WORDS.has(w));
}

/**
 * The first sentence that reports an abandoned approach, or null. A sentence that
 * stops at "X didn't work." is read together with the next one ("I switched to Y.").
 */
function findAbandonment(text, user) {
  const said = statements(text);
  for (let i = 0; i < said.length; i++) {
    const next = said[i + 1];
    const joined = next && { clean: `${said[i].clean.replace(/[.;!]$/, '')}, ${next.clean}`, raw: `${said[i].raw} ${next.raw}` };
    // Put back right after: "I reverted the fix. Then restored it."
    if (joined && /^(?:then\s+|and\s+|i\s+)*(?:restored|re-?applied)\b/i.test(next.clean)) continue;
    for (const pat of REVERT_PATTERNS) {
      if (pat.weak && user) continue;
      for (const s of pat.weak && joined ? [said[i], joined] : [said[i]]) {
        const m = !FRAMED.test(s.clean) && pat.regex.exec(s.clean);
        if (!m) continue;
        const ongoing = !!(m.groups && (m.groups.ongoing || m.groups.opening || m.groups.bare));
        return { id: pat.id, reason: pat.reason, sentence: s.raw, before: i > 0 ? said[i - 1].raw : '', ongoing };
      }
    }
  }
  return null;
}

/** Text someone wrote; '' for text the client put in their turn. */
function spokenText(msg) {
  return !msg || msg.isMeta || msg.isCompactSummary ? '' : messageText(msg);
}

// ─────────────────────────────────────────────────────────────────────────────
// Extraction: mine abandoned approaches from a transcript (pure)
// ─────────────────────────────────────────────────────────────────────────────

// How many messages from a statement we look for the code that was tried.
const CODE_LOOKBACK = 10;
// How many earlier edits of the same file a later edit can be the reverse of.
const EDITS_PER_FILE = 20;

// When does a statement name an edit? One shared word is common between unrelated
// edits in a project, and a long file shares a few words with any sentence. So it
// takes two words and a third of the statement, and only the start of the code counts.
const MIN_NAMED_WORDS = 2;
const MIN_NAMED_SHARE = 1 / 3;
const NAMING_CODE_WORDS = 40;

const CODE_WORDS = new Set([
  'const', 'return', 'function', 'async', 'await', 'export', 'default', 'null', 'true', 'false', 'undefined', 'src',
  'index', 'implementation', 'one', 'own', 'first', 'was',
]);

/** Words that can name a change, with identifiers and paths split into parts. */
function namingWords(text) {
  const parts = String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_./#+-]+/g, ' ');
  return new Set(
    [...topicWords(text), ...topicWords(parts)]
      .filter((w) => !GENERIC_KEYWORDS.has(w) && !CODE_WORDS.has(w))
      .map((w) => w.replace(/s$/, ''))
  );
}

/**
 * Files a git command certainly put back in the working tree. Only one plain
 * command counts, with every path written out: no other ref, no --staged, no
 * pipes, quotes or `cd`. Anything else proves nothing and returns [].
 */
function restoredFiles(command, cwd) {
  const text = String(command || '').trim();
  if (!/^git (?:checkout|restore) [\w./@= -]+$/.test(text)) return [];
  const [, verb, ...args] = text.split(/ +/);
  const dashes = args.indexOf('--');
  const options = dashes === -1 ? args.filter((a) => a.startsWith('-')) : args.slice(0, dashes);
  const paths = dashes === -1 ? args.filter((a) => !a.startsWith('-')) : args.slice(dashes + 1);
  const harmless = verb === 'checkout' ? ['HEAD'] : ['--worktree', '-W', '--source=HEAD'];
  if (!options.every((o) => harmless.includes(o))) return [];
  // Without "--", the first word of a checkout can be a branch.
  if (verb === 'checkout' && dashes === -1 && paths.length !== 1) return [];
  return paths.map((p) => path.resolve(cwd || '/', p));
}

/**
 * Every edit the transcript shows going through, in order, with the row where it
 * was reversed (`undoneAt`, or -1). A call counts only when its result is there and
 * is not an error: a missing result is no proof that a file changed.
 */
function indexEdits(messages) {
  const wentThrough = new Set();
  for (const msg of messages) {
    const content = msg && msg.message && msg.message.content;
    for (const b of Array.isArray(content) ? content : []) {
      if (b && b.type === 'tool_result' && b.tool_use_id && !b.is_error) wentThrough.add(b.tool_use_id);
    }
  }

  const edits = [];
  const byFile = new Map();
  let savedAt = -1;
  messages.forEach((msg, row) => {
    const m = msg && msg.message;
    if (!m || !Array.isArray(m.content)) return;
    const calls = m.content.filter((b) => b && b.type === 'tool_use' && wentThrough.has(b.id));
    // Claude Code writes each block of a message as its own row, so the
    // sentence that introduces an edit can sit in the row before it.
    const prev = row > 0 && messages[row - 1].message;
    const intro = messageText(msg) || (prev && m.id && prev.id === m.id ? messageText(messages[row - 1]) : '');

    for (const call of calls) {
      const input = call.input || {};
      if (call.name === 'Bash' && !input.run_in_background) {
        for (const file of restoredFiles(input.command, msg.cwd)) {
          for (const e of byFile.get(file) || []) if (e.undoneAt < 0 && e.row > savedAt) e.undoneAt = row;
        }
        // After these, restoring a file no longer returns it to its state before the edit.
        if (/\bgit\b.*\b(?:add|stage|commit|stash)\b/.test(input.command || '')) savedAt = row;
      }
      for (const { tool, code } of toolUseCode({ content: [call] })) {
        const file = path.resolve(msg.cwd || '/', String(input.file_path || ''));
        const edit = { row, file, code, intro, tool, before: String(input.old_string || ''), undoneAt: -1, restores: false };
        const earlier = byFile.get(file) || [];
        for (const e of earlier.slice(-EDITS_PER_FILE)) {
          if (e.code === code) {
            e.undoneAt = -1; // applied again, so it is in place after all
          } else if (tool === 'Edit' && e.tool === 'Edit' && edit.before.includes(e.code) && edit.before.replace(e.code, () => e.before) === code) {
            e.undoneAt = row;
            edit.restores = true;
          }
        }
        byFile.set(file, [...earlier.slice(-EDITS_PER_FILE), edit]);
        edits.push(edit);
      }
    }
  });
  return edits;
}

/**
 * Which of the `near` edits a statement at `row` abandoned, or null. Either the transcript shows
 * the edit being reversed, or the statement names it and says the revert is under
 * way. "I reverted X" with no reversal in sight proves nothing about an edit that
 * is still in place, and a wrong pick would raise an `ask` on code nobody reverted.
 */
function findRevertedEdit(near, row, words, ongoing) {
  const named = namingWords(words.join(' '));
  let best = null;
  for (const edit of near) {
    // The edit that carries out a revert holds the code being kept.
    if (edit.restores || /\b(?:revert|undo|undid|roll|restor)/i.test(edit.intro)) continue;
    const about = namingWords(`${edit.file} ${edit.intro}`);
    for (const w of [...namingWords(edit.code)].slice(0, NAMING_CODE_WORDS)) about.add(w);
    const shared = [...about].filter((w) => named.has(w)).length;
    const undone = edit.undoneAt >= 0 && edit.undoneAt <= row + CODE_LOOKBACK;
    const isNamed = shared >= Math.max(MIN_NAMED_WORDS, named.size * MIN_NAMED_SHARE);
    if (undone ? named.size > 0 && shared === 0 : !(ongoing && isNamed)) continue;
    const score = (undone ? 1000 : 0) + shared;
    if (!best || score >= best.score) best = { edit, score };
  }
  return best && best.edit;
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

/**
 * A user asking to walk work back ("revert that") reads just like a feature request
 * ("undo the last stroke with Ctrl Z"). The wording settles nothing, so a request
 * counts only when an edit made before it is reversed after it.
 */
function findCarriedOutRequest(text, row, near) {
  const request = statements(text).find((s) => !FRAMED.test(s.clean)
    && new RegExp(`${OPENER}(?:please\\s+)?(?:revert|undo|roll\\s+back)\\b`, 'i').test(s.clean));
  const edit = request && near.findLast((e) => e.undoneAt > row && e.undoneAt <= row + CODE_LOOKBACK);
  return edit ? { id: 'request', reason: 'reverted', sentence: request.raw, before: '', edit } : null;
}

/**
 * Keywords for later matching: the statement's own words. Neighbouring messages are
 * about other things as often as not, so they are never used. A statement with
 * fewer than three telling words borrows from the edit it abandoned, or from the
 * sentence before it when that sentence is on the same subject ("The worker pool
 * leaks memory. Reverting the worker pool.") or the statement names none.
 */
function deadEndKeywords({ sentence, before }, edit) {
  const own = topicWords(sentence);
  const telling = namingWords(sentence);
  const words = [...own];
  if (telling.size < 3) {
    if (edit) words.push(...topicWords(`${edit.intro} ${path.basename(edit.file)}`));
    else if (telling.size === 0 || [...namingWords(before)].some((w) => telling.has(w))) words.push(...topicWords(before));
  }
  return [...new Set(words)].slice(0, 12);
}

const fingerprintOf = (kws) => kws.slice(0, 6).sort().join('|');

/**
 * Scan messages for statements that an approach was abandoned and return them as
 * dead-end candidates, deduped by fingerprint.
 */
function extractDeadEnds(allMessages) {
  if (!Array.isArray(allMessages)) return [];
  // Transcripts also hold bookkeeping rows. Only what the user and Claude said
  // or did is evidence, and only those rows count towards the lookback.
  const messages = allMessages.filter((m) => m && /^(?:user|assistant|)$/i.test(m.type || messageRole(m)));
  const edits = indexEdits(messages);
  const candidates = [];
  const seen = new Set();
  // edits[from..to) are the ones made in the CODE_LOOKBACK messages before i.
  let from = 0;
  let to = 0;

  for (let i = 0; i < messages.length; i++) {
    const text = spokenText(messages[i]);
    if (!text || text.length < 8) continue;
    const role = messageRole(messages[i]);
    const user = !/assistant/i.test(role);

    while (to < edits.length && edits[to].row < i) to++;
    while (from < to && edits[from].row < i - CODE_LOOKBACK) from++;
    const near = edits.slice(from, to);
    const found = findAbandonment(text, user) || (user && findCarriedOutRequest(text, i, near));
    if (!found) continue;
    const edit = found.edit || findRevertedEdit(near, i, topicWords(found.sentence), found.ongoing);

    // Require 3 distinct topical keywords: with fewer, later prompt matching
    // cannot clear its own minimum-overlap bar, so the entry is pure noise.
    const kws = deadEndKeywords(found, edit);
    if (kws.length < 3) continue; // too vague to be actionable

    const fp = fingerprintOf(kws);
    if (seen.has(fp)) continue;
    seen.add(fp);

    // Token estimate for the DETOUR only (the lookback window around the
    // revert), not the whole session: attributing an entire session's spend
    // to one dead end would overstate the cost and erode the card's credibility.
    const detourTokens = estimateTokens(messages.slice(Math.max(0, i - CODE_LOOKBACK), i + 1));

    candidates.push({
      summary: summarise(found.sentence),
      reason: found.reason,
      signal: found.id,
      keywords: kws,
      fingerprint: fp,
      // The code that was tried and reverted, so the PreToolUse enforcement leg
      // has a real hunk to match a future reintroduction against.
      code: (edit && truncateCode(edit.code)) || undefined,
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
 * How an entry stored under older rules is used today. Those rules kept any message
 * holding a word like "undo", with keywords from the messages around it and the
 * nearest edit as its code. Only the summary is evidence now: when it reports a
 * walk-back the entry warns on the summary's own words, without the code. When it
 * does not, the entry is `silent`: it is listed but never warns. The summary may be
 * all that is left of a real dead end, so the file itself is not touched.
 * Entries this hook did not mine (no `signal`) are used as they are.
 */
function readEntry(entry) {
  if (!entry.signal || entry.rules >= MINING_RULES) return entry;
  const found = findAbandonment(entry.summary, false);
  const kws = found ? deadEndKeywords(found, null) : [];
  if (kws.length < 3) return { ...entry, code: undefined, silent: true };
  return { ...entry, code: undefined, keywords: kws, fingerprint: fingerprintOf(kws) };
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
    // Staleness gate: never warn from entries older than MAX_AGE_DAYS -
    // the code they describe has usually been rewritten since.
    return out.filter((e) => e && isFresh(e)).slice(-MAX_REGISTRY_ENTRIES).map(readEntry);
  } catch {
    return [];
  }
}

// How long a writer waits for another session's write to finish.
const LOCK_WAIT_MS = 2000;

/**
 * Run `fn` while holding the registry's lock file, and tell it whether the lock was
 * obtained. A lock left by a killed process is never broken: guessing that it is
 * stale could let two writers in. It costs little, because appending is safe as
 * long as nobody compacts, and compacting is skipped without the lock.
 */
function withRegistryLock(file, waitMs, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  let held = false;
  for (;;) {
    try {
      fs.mkdirSync(REGISTRY_DIR, { recursive: true });
      fs.closeSync(fs.openSync(lock, 'wx'));
      held = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn(held);
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}

/**
 * Bound registry file growth. The append path is O(1); when the file exceeds
 * the scan cap we rewrite it with only the fresh, most recent entries. Called
 * from the mining path only (Stop/PreCompact) so prompt-submit stays read-only
 * and fast. The rewrite needs the lock: an entry appended between the read and
 * the rename would be lost. Without it, the next session compacts.
 */
function compactRegistry(file) {
  try {
    if (!fs.existsSync(file)) return;
    withRegistryLock(file, 0, (held) => {
      if (!held) return;
      const raw = fs.readFileSync(file, 'utf-8');
      const rawLines = raw.split('\n').filter((l) => l.trim());
      if (rawLines.length <= MAX_REGISTRY_ENTRIES) return;
      const parsed = [];
      for (const line of rawLines) {
        try {
          parsed.push(JSON.parse(line));
        } catch {}
      }
      const keep = parsed.filter((e) => isFresh(e)).slice(-MAX_REGISTRY_ENTRIES);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, keep.map((e) => JSON.stringify(e)).join('\n') + (keep.length ? '\n' : ''));
      // A writer that gave up waiting for the lock may have appended meanwhile.
      if (fs.statSync(file).size === Buffer.byteLength(raw)) fs.renameSync(tmp, file);
      else fs.rmSync(tmp, { force: true });
    });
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
  return withRegistryLock(file, LOCK_WAIT_MS, () => addNewDeadEnds(file, candidates, meta));
}

function addNewDeadEnds(file, candidates, meta) {
  const known = new Set(readRegistry(file).filter((e) => !e.silent).map((e) => e.fingerprint));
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
  const registry = readRegistry(file).filter((e) => !e.silent);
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
  const registry = readRegistry(file).filter((e) => !e.silent);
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
    if (e.silent) bits.push('no longer warns: stored by an earlier version, and the text does not say it was walked back');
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
    indexEdits,
    restoredFiles,
    findRevertedEdit,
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
    withRegistryLock,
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
