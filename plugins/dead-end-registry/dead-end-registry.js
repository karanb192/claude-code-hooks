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
 * The extraction is fully deterministic. A sentence counts when all of it fits one of a
 * few fixed forms that report an approach being walked back. The rule for everything else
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
// an older number, or none, are listed but no longer warn (see usableEntries).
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

// Stands in for text that is not read. No form below accepts it.
const UNREAD = '\u241F';

// From here on the words may be somebody else's, or not sentences at all: a double
// quote, an opening single quote, a backtick without a partner on its line, a tag, or
// a line that starts a list, heading, table, block quote, rule or code block.
const STOP_READING = /["“”`]|(?:^|[\s([{])['‘](?=\S)|<[a-z!/]|^(?: {4}|\t|[^\S\n]*(?:[-*+#>|~=]|\d+[.)]\s))/im;

// Longer than any sentence the forms below accept, and slow to search.
const MAX_SENTENCE_CHARS = 300;

/**
 * The sentences that open a message in the speaker's own voice. Reading ends at the
 * first thing that could be a quote or a list, and after a paragraph that does not
 * end like a sentence ("Suggested reply:", "What I did not do"), because what follows
 * may belong to it. Wrapped lines are joined first, so "I never said that" on one
 * line still governs the next.
 */
function statements(text) {
  let prose = String(text || '')
    .replace(/\*\*|(?<=\S)\*|\*(?=\S)/g, '')
    .replace(/’/g, "'")
    .replace(/`([^`\s]+)`/g, '$1') // one word of code is a name
    .replace(/`[^`\n]+`/g, UNREAD);
  const stop = STOP_READING.exec(prose);
  if (stop) prose = prose.slice(0, stop.index) + UNREAD;

  const out = [];
  for (const paragraph of prose.split(/\n[^\S\n]*\n/)) {
    const joined = paragraph.replace(/\s+/g, ' ').trim();
    if (!joined) continue;
    // A word of three letters before the stop, so "e.g. I reverted" is not split.
    out.push(...joined.split(/(?<=\w{3}[.!?;])\s/));
    if (!/\w[.!?]$/.test(joined)) break;
  }
  return out;
}

// The words that can start, join, negate or qualify a phrase. A subject holds none of
// them, so it is one plain phrase: "the worker threads change", but not "the cache
// change, not the worker threads" or "the worker threads change, even partially".
const FUNCTION_WORDS = [
  'the|a|an|this|that|these|those|my|our|your|his|her|its|their|i|we|you|he|she|it|they|them|me|us',
  'not|no|never|nothing|none|neither|nor|only|even|just|almost|nearly|half|some|any|most|now|then|again|later|\\w+ly',
  'and|or|but|so|yet|except|without|instead|than|rather|while|though|although|because|since|as|if|unless|until|when|where|which|who|what|whether',
  'in|on|at|of|for|from|to|into|onto|with|by|about|after|before|over|under|between|against|during|via|per',
  'is|are|was|were|be|been|am|has|have|had|do|does|did|will|would|can|could|may|might|must|should|shall',
  'keep|keeps|keeping|kept|leave|leaves|leaving|left',
].join('|');
const WORD = `(?!(?:${FUNCTION_WORDS})(?![\\w./-]))\\w[\\w./-]*`;
const THE = '(?:the|this|that|these|those|my|our|your)\\s';
const WAY = '(?:approach|idea|design|plan|route|option)';

const PHRASE = `(?:${WORD}\\s){0,7}${WORD}`;
// The reason may say anything but a second thing that was done or chosen.
const BECAUSE = '(?:\\s(?:because|since)(?:\\s(?!(?:and|or|but|then|so|if|unless|until|though|although|while|except|instead|rather|favou?r|keep\\w*|kept)\\b)[\\w\'./-]+){1,30})?';
const END = '(?:\\snow)?' + BECAUSE + '[.!;]?$';
const START = "^(?:(?:ok|okay|so|then|also|finally|unfortunately)\\b,?\\s)?";
const I = '(?:i|we)';
const I_HAVE = `${I}(?:'ve|\\shave)?\\s(?:(?:now|just|already)\\s)?`;
const I_AM = `${I}(?:'m|'re|\\sam|\\sare)\\s(?:now\\s)?`;

/**
 * "I reverted X", "I am reverting X", "I had to revert X", "I tried X and reverted
 * it", "Reverted the X", "Reverting the X change". Each form has to fit the sentence
 * from its first word to its last, and `subject` is what was walked back.
 */
function walkedBack(past, ing, base) {
  return new RegExp(
    `${START}(?:(?:${I_HAVE}(?:${past})|${I_AM}(?:${ing})|${I}\\shad\\sto\\s(?:${base}))\\s(?<subject>(?:${THE})?${PHRASE})` +
      `|${I}\\stried\\s(?<tried>(?:${THE})?${PHRASE}),?\\s(?:and|but|so)\\s(?:${I}\\s)?(?:${past})\\sit` +
      `|(?:${past})\\s(?<bare>${THE}${PHRASE})` +
      `|(?:${ing})\\s(?<ongoing>${THE}(?:(?!change\\b)${WORD}\\s){1,7}change))${END}`,
    'i'
  );
}

const DEFECT = '(?:race\\scondition|deadlock|infinite\\sloop|memory\\sleak|regression)';

// Each `regex` is a whole sentence, not a keyword.
const REVERT_PATTERNS = [
  { id: 'reverted', reason: 'reverted', regex: walkedBack('reverted|rolled\\sback|backed\\sout', 'reverting', 'revert|roll\\sback|back\\sout') },
  { id: 'undo', reason: 'undone', regex: walkedBack('undid', 'undoing', 'undo') },
  { id: 'abandon', reason: 'abandoned', regex: walkedBack('abandoned|gave\\sup\\son|scrapped', 'abandoning|giving\\sup\\son|scrapping', 'abandon|give\\sup\\son|scrap') },
  // These name a way of working. "I ruled out a network problem" is a diagnosis, and
  // "I tried the login button, but it didn't work" is a test.
  { id: 'ruled-out', reason: 'ruled out', regex: new RegExp(`${START}${I_HAVE}ruled\\sout\\s(?<subject>${THE}${PHRASE}\\s${WAY})${END}`, 'i') },
  { id: 'didnt-work', reason: "didn't work", regex: new RegExp(`${START}${I}\\stried\\s(?<subject>${THE}${PHRASE}\\s${WAY}),?\\sbut\\sit\\sdid(?:n't|\\snot)\\swork${END}`, 'i') },
  { id: 'race-cond', reason: 'caused a defect', regex: new RegExp(`${START}(?<subject>(?:that|this)\\s${PHRASE}\\s${WAY})\\s(?:caused|introduced|hit)\\sa\\s${DEFECT},\\sreverting(?:\\sit)?${END}`, 'i') },
];

// Taking a fix out to watch a test fail and putting it back abandons nothing.
const PUT_BACK = /\b(?:restor|re-?appl|re-?instat|put(?:ting)?\s\w+\sback)/i;

/** The first sentence that reports an abandoned approach, with its subject, or null. */
function findAbandonment(text) {
  if (PUT_BACK.test(text)) return null;
  for (const sentence of statements(text)) {
    if (sentence.length > MAX_SENTENCE_CHARS) continue;
    for (const { id, reason, regex } of REVERT_PATTERNS) {
      const m = regex.exec(sentence);
      if (m) return { id, reason, sentence, subject: m.groups.subject || m.groups.tried || m.groups.bare || m.groups.ongoing };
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
// One shared word is common between unrelated edits in a project.
const MIN_NAMED_WORDS = 2;

/** Words that can name a change, with identifiers and paths split into parts. */
function namingWords(text) {
  const parts = String(text || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_./#+-]+/g, ' ');
  return new Set(tokenize(parts).filter((w) => !GENERIC_KEYWORDS.has(w)).map((w) => w.replace(/s$/, '')));
}

/**
 * Files a git command certainly put back in the working tree: one plain
 * `git restore <path>` or `git checkout [HEAD] -- <path>`. Without the dashes a
 * checkout can name a branch. Any other option, ref, pipe, quote or `cd` proves
 * nothing and returns [].
 */
function restoredFiles(command, cwd) {
  const m = /^git (?:restore(?: --worktree| -W)?(?: --)?|checkout(?: HEAD)? --)((?: +(?!-)[\w./-]+)+)$/.exec(String(command || '').trim());
  if (!m) return [];
  return m[1].trim().split(/ +/).filter((p) => /[./]/.test(p)).map((p) => path.resolve(cwd || '/', p));
}

// Git commands that only look. After any other one, restoring a file may no longer
// return it to its state before the edit.
const ONLY_LOOKS = /^git (?:status|diff|log|show)(?: [\w./= -]*)?$/;

/**
 * Every edit the transcript shows going through, with the row of its result
 * (`doneAt`) and, when it was reversed, the rows where that started and finished.
 * A reversal proves something only when every edit of that file had finished before
 * it started. A call without a result may have changed the file at any time, so it
 * rules out later proof for that file.
 */
function indexEdits(messages) {
  const results = new Map();
  messages.forEach((msg, row) => {
    const content = msg && msg.message && msg.message.content;
    for (const b of Array.isArray(content) ? content : []) {
      if (b && b.type === 'tool_result' && b.tool_use_id) results.set(b.tool_use_id, { row, failed: !!b.is_error });
    }
  });

  const edits = [];
  const files = new Map();
  let indexChangedAt = -1;
  messages.forEach((msg, row) => {
    const m = msg && msg.message;
    if (!m || !Array.isArray(m.content)) return;
    // Claude Code writes each block of a message as its own row, so the
    // sentence that introduces an edit can sit in the row before it.
    const prev = row > 0 && messages[row - 1].message;
    const intro = messageText(msg) || (prev && m.id && prev.id === m.id ? messageText(messages[row - 1]) : '');

    for (const call of m.content) {
      if (!call || call.type !== 'tool_use') continue;
      const input = call.input || {};
      const result = results.get(call.id);
      const doneAt = result && !input.run_in_background ? result.row : Infinity;
      const reverse = (e) => {
        if (!e.undone) e.undone = { from: row, to: doneAt };
      };

      if (call.name === 'Bash') {
        const command = String(input.command || '').trim();
        const restored = restoredFiles(command, msg.cwd);
        if (doneAt < Infinity && !result.failed) {
          for (const name of restored) {
            const file = files.get(name);
            if (file && file.doneAt < row) file.edits.filter((e) => e.row > indexChangedAt).forEach(reverse);
          }
        }
        if (/\bgit\b/.test(command) && !restored.length && !ONLY_LOOKS.test(command)) indexChangedAt = Math.max(indexChangedAt, doneAt);
      }

      for (const { tool, code } of toolUseCode({ content: [call] })) {
        if (result && result.failed) continue;
        const name = path.resolve(msg.cwd || '/', String(input.file_path || ''));
        const file = files.get(name) || { edits: [], doneAt: -1 };
        const before = String(input.old_string || '');
        let restores = false;
        for (const e of file.edits) {
          if (code.includes(e.code)) {
            e.undone = null; // applied again, so it is in place after all
          } else if (doneAt < Infinity && file.doneAt < row && tool === 'Edit' && e.tool === 'Edit'
            && before.includes(e.code) && before.replace(e.code, () => e.before) === code) {
            reverse(e);
            restores = true;
          }
        }
        file.doneAt = Math.max(file.doneAt, doneAt);
        files.set(name, file);
        if (doneAt < Infinity) {
          const edit = { row, doneAt, name, code, intro, tool, before, undone: null, restores };
          file.edits = [...file.edits.slice(1 - EDITS_PER_FILE), edit];
          edits.push(edit);
        }
      }
    }
  });
  return edits;
}

/**
 * Which of the `near` edits is the abandoned `subject`, or null: one that the
 * transcript shows being reversed, and that the subject names. An edit that is still
 * in place is never picked, whatever the statement says about it.
 */
function findRevertedEdit(near, row, subject) {
  const named = namingWords(subject);
  return near.findLast((edit) => {
    // An edit that puts old code back holds the code being kept.
    if (!edit.undone || edit.undone.to > row + CODE_LOOKBACK || edit.restores) return false;
    const about = namingWords(`${edit.name} ${edit.intro}`);
    return [...named].filter((w) => about.has(w)).length >= MIN_NAMED_WORDS;
  }) || null;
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

// The whole message, and nothing in it but a pointer to the work just done. "Undo the
// last canvas edit with Ctrl Z" has a subject of its own, so it may ask for a feature.
const POINTS_BACK = /^(?:(?:no|ok|okay),?\s)?(?:please\s)?(?:undo|revert|roll\sback)\s(?:it|that|this|(?:the|that|your)\s(?:last\s)?(?:change|edit))(?:,?\splease)?[.!]?$/i;

/**
 * A user asking to walk back the edit just made. It counts when the last edit
 * finished before the request is the one reversed after it.
 */
function findCarriedOutRequest(text, row, near) {
  const request = text.trim();
  const edit = near[near.length - 1];
  if (!edit || !edit.undone || edit.undone.from < row || edit.undone.to > row + CODE_LOOKBACK) return null;
  if (!POINTS_BACK.test(request) || !plainIntro(edit)) return null;
  return { id: 'request', reason: 'undone', sentence: `${plainIntro(edit)} Then: ${request}`, subject: '', edit };
}

/** The sentence that introduced an edit, when it is one plain clause about one thing. */
function plainIntro(edit) {
  const intro = edit.intro.trim();
  return /^[^,;:.!?"`\n]+[.:]?$/.test(intro) && !/\b(?:not|no|without|except|instead|but|and|while|keep\w*|kept|leav\w+)\b/i.test(intro) ? intro : '';
}

/**
 * Keywords for later matching: the words of the abandoned subject. When it has fewer
 * than three telling ones and its edit is known, the words that introduced that edit
 * say what was tried.
 */
function deadEndKeywords(subject, edit) {
  const words = keywords(subject, 12);
  if (edit && namingWords(subject).size < 3) words.push(...keywords(`${plainIntro(edit)} ${path.basename(edit.name)}`, 12));
  return [...new Set(words)].slice(0, 12);
}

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
  // edits[from..to) are the ones started in the CODE_LOOKBACK messages before i.
  let from = 0;
  let to = 0;

  for (let i = 0; i < messages.length; i++) {
    const text = spokenText(messages[i]);
    if (!text || text.length < 8) continue;
    const role = messageRole(messages[i]);

    while (to < edits.length && edits[to].row < i) to++;
    while (from < to && edits[from].row < i - CODE_LOOKBACK) from++;
    const near = edits.slice(from, to).filter((e) => e.doneAt < i);
    const found = findAbandonment(text) || (/user/i.test(role) && findCarriedOutRequest(text, i, near));
    if (!found) continue;
    const edit = found.edit || findRevertedEdit(near, i, found.subject);

    // Require 3 distinct topical keywords: with fewer, later prompt matching
    // cannot clear its own minimum-overlap bar, so the entry is pure noise.
    const kws = deadEndKeywords(found.subject, edit);
    if (kws.length < 3) continue; // too vague to be actionable

    const fp = kws.slice(0, 6).sort().join('|');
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
 * Entries as they may be used, given every line of the file in order. A later line
 * with the same id replaces the earlier one. An entry stored under older rules is
 * `silent`: listed, but it never warns or asks. Those rules kept any message holding
 * a word like "undo", and nothing in the entry shows who said it or what was undone.
 * Entries this hook did not mine (no `signal`) are used as they are.
 */
function usableEntries(parsed) {
  const newest = new Map();
  parsed.forEach((e, i) => {
    if (e) newest.set(e.id || i, e);
  });
  // Staleness gate: never warn from entries older than MAX_AGE_DAYS -
  // the code they describe has usually been rewritten since.
  return [...newest.values()].filter((e) => isFresh(e)).slice(-MAX_REGISTRY_ENTRIES)
    .map((e) => (e.signal && !(e.rules >= MINING_RULES) ? { ...e, silent: true } : e));
}

function parseLines(raw) {
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

function readRegistry(file) {
  try {
    if (!fs.existsSync(file)) return [];
    return usableEntries(parseLines(fs.readFileSync(file, 'utf-8')));
  } catch {
    return [];
  }
}

// How long a writer waits for another session's write to finish.
const LOCK_WAIT_MS = 2000;

/** Create `file` with `content`, all at once, or return false when it exists. */
function createWhole(file, content) {
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, content);
  try {
    fs.linkSync(draft, file);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/**
 * Remove a lock whose owner is dead, which happens when a session closes while its
 * hook is writing. Only a process of this machine that no longer exists counts. One
 * remover at a time, and it looks again, so a new owner's lock is never removed.
 */
function removeDeadLock(lock, me) {
  const ownerIsDead = () => {
    const [host, pid] = fs.readFileSync(lock, 'utf-8').split(' ');
    if (host !== me.split(' ')[0]) return false;
    try {
      process.kill(Number(pid), 0);
      return false;
    } catch (e) {
      return e.code === 'ESRCH';
    }
  };
  if (!ownerIsDead() || !createWhole(`${lock}.removing`, me)) return;
  try {
    if (ownerIsDead()) fs.rmSync(lock);
  } finally {
    fs.rmSync(`${lock}.removing`, { force: true });
  }
}

/**
 * Run `fn` as the only writer of a registry file and return its result, or null when
 * the lock cannot be had. Nothing is written without it: an entry appended while
 * another session rewrites the file would be lost.
 */
function withRegistryLock(file, waitMs, fn) {
  const lock = `${file}.lock`;
  const me = `${require('os').hostname().replace(/\s/g, '')} ${process.pid}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (createWhole(lock, me)) break;
      removeDeadLock(lock, me);
    } catch (e) {
      // ENOENT: the lock went away while we looked at it.
      if (e.code !== 'ENOENT') return null;
    }
    if (Date.now() >= deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Bound registry file growth. The append path is O(1); when the file exceeds
 * the scan cap we rewrite it with only the fresh, most recent entries. Called
 * from the mining path only (Stop/PreCompact) so prompt-submit stays read-only
 * and fast. Skipped while another session writes; the next one compacts.
 */
function compactRegistry(file) {
  try {
    if (!fs.existsSync(file)) return;
    withRegistryLock(file, 0, () => {
      const raw = fs.readFileSync(file, 'utf-8');
      if (raw.split('\n').filter((l) => l.trim()).length <= MAX_REGISTRY_ENTRIES) return;
      const keep = usableEntries(parseLines(raw));
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, keep.map((e) => JSON.stringify({ ...e, silent: undefined })).join('\n') + (keep.length ? '\n' : ''));
      fs.renameSync(tmp, file);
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
 * already exist. Returns the entries actually added, or null when another session
 * kept the file locked: nothing is stored then, and the next Stop mines it again.
 */
function persistDeadEnds(file, candidates, meta) {
  return withRegistryLock(file, LOCK_WAIT_MS, () => addNewDeadEnds(file, candidates, meta));
}

function addNewDeadEnds(file, candidates, meta) {
  const known = new Map(readRegistry(file).filter((e) => !e.silent).map((e) => [e.fingerprint, e]));
  const added = [];
  const totalTokens = meta.tokens || 0;
  // Fallback share when a candidate carries no windowed estimate (rough, honest).
  const perTokens = candidates.length > 0 ? Math.round(totalTokens / candidates.length) : 0;

  for (const c of candidates) {
    const stored = known.get(c.fingerprint);
    if (stored) {
      // The same session can show later that the code was reversed, or put back.
      const sameSession = stored.id && meta.session_id && stored.session_id === meta.session_id;
      if (sameSession && stored.code !== c.code) appendRegistry(file, { ...stored, code: c.code });
      continue;
    }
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
      known.set(c.fingerprint, entry);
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
  if (!added) {
    log({ level: 'MINE_LOCKED', event: data.hook_event_name, found: candidates.length, session_id: data.session_id });
    return {};
  }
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
    if (e.silent) bits.push('no longer warns: stored by an earlier version');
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
