#!/usr/bin/env node
/**
 * Context Hogs - PostToolUse + SessionEnd + SessionStart Hook (cost attribution)
 *
 * Attributes every tool result's byte/token weight to the file path(s) it pulled
 * into the context window, and aggregates a cross-session, repo-level leaderboard
 * of "your most expensive files": read count, cumulative tokens, estimated dollars,
 * plus repeat-offender flags (lockfiles, generated code, giant utils) and an
 * auto-generated CLAUDE.md ignore/summarize block for the top offenders.
 *
 * Events:
 *   PostToolUse (matcher: Read|Grep|Glob|Bash) - measures the tool_response (text
 *     in bytes, images by width and height), resolves the file path(s) the result
 *     belongs to, appends a ledger row.
 *   SessionEnd - aggregates the whole ledger, writes suggested-claude-md.txt for
 *     the repo + leaves a waiting card if the session read something.
 *   SessionStart (startup, resume, clear) - shows the leaderboard once for the
 *     waiting cards, via systemMessage: the person sees it, the model does not.
 *
 * State lives under ~/.claude/context-hogs/<repo-key>/ledger.jsonl; waiting cards
 * and what running sessions read under ~/.claude/context-hogs/projects/
 * Meaningful events also log to ~/.claude/hooks-logs/<date>.jsonl
 *
 * COST DATA CAVEAT (verified, GitHub issue #11008): hooks do NOT receive
 * token/cost numbers in their input. We estimate text tokens from response bytes
 * (~4 bytes/token), image tokens from the image's width and height, and dollars
 * from a configurable input-token rate. No fake numbers are ever fabricated: an
 * image whose size is not known is reported as unknown, not guessed.
 *
 * Setup in .claude/settings.json:
 * {
 *   "hooks": {
 *     "PostToolUse": [{
 *       "matcher": "Read|Grep|Glob|Bash",
 *       "hooks": [{ "type": "command", "command": "node /path/to/context-hogs.js", "async": true }]
 *     }],
 *     "SessionEnd": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/context-hogs.js" }]
 *     }],
 *     "SessionStart": [{
 *       "matcher": "startup|resume|clear",
 *       "hooks": [{ "type": "command", "command": "node /path/to/context-hogs.js" }]
 *     }]
 *   }
 * }
 *
 * The PostToolUse entry only appends a ledger row (its stdout is ignored), so
 * "async": true is safe and gives zero added latency per tool call. Keep the
 * SessionStart entry synchronous: Claude Code gives the systemMessage of an async
 * hook to the model and does not show it.
 *
 * Install as a plugin: /plugin install context-hogs@claude-code-hooks
 * The plugin also adds /context-hogs:leaderboard to render the board on demand.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
const LOG_DIR = path.join(HOME, '.claude', 'hooks-logs');
const STATE_ROOT = path.join(HOME, '.claude', 'context-hogs');

// Estimation constants. All are overridable via env for accuracy tuning.
const BYTES_PER_TOKEN = Number(process.env.CONTEXT_HOGS_BYTES_PER_TOKEN) || 4; // rough English/code average
const DOLLARS_PER_MTOK = Number(process.env.CONTEXT_HOGS_USD_PER_MTOK) || 3.0; // input $/1M tok: an ESTIMATE; update to your model's current input rate
const TOP_N = Number(process.env.CONTEXT_HOGS_TOP_N) || 10;
// Hard cap on ledger rows kept/read. At SessionEnd the ledger file is compacted
// down to the most recent LEDGER_CAP rows, so disk usage stays bounded too.
const LEDGER_CAP = Number(process.env.CONTEXT_HOGS_LEDGER_CAP) || 50000;

// How Claude counts an image: one token per 28x28 patch, after shrinking it to fit
// the model's limits. https://platform.claude.com/docs/en/build-with-claude/vision
const IMAGE_PATCH_PX = 28;
const IMAGE_LIMITS = {
  high: { edge: 2576, tokens: 4784 },     // Claude 4.7 and later
  standard: { edge: 1568, tokens: 1568 }, // all other models
};

// Repeat-offender heuristics: filename/path patterns that are chronic context hogs.
const OFFENDER_PATTERNS = [
  { id: 'lockfile', label: 'lockfile', regex: /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/i },
  { id: 'generated', label: 'generated code', regex: /(\.generated\.|\.gen\.|_pb2\.py$|\.pb\.go$|(^|\/)generated\/|\.min\.(js|css)$)/i },
  { id: 'buildartifact', label: 'build artifact', regex: /(^|\/)(dist|build|out|coverage|\.next|node_modules)\//i },
  { id: 'snapshot', label: 'test snapshot', regex: /(\.snap$|__snapshots__\/)/i },
  { id: 'map', label: 'source map', regex: /\.map$/i },
  { id: 'data', label: 'data dump', regex: /\.(csv|tsv|ndjson|sqlite|db|log)$/i },
];

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'context-hogs', ...data }) + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for tests)
// ─────────────────────────────────────────────────────────────────────────────

function estimateTokens(bytes) {
  if (!bytes || bytes < 0) return 0;
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function estimateDollars(tokens, usdPerMTok = DOLLARS_PER_MTOK) {
  if (!tokens || tokens < 0) return 0;
  return (tokens * usdPerMTok) / 1e6; // one rounding, so whole cents stay whole
}

/** A stable, filesystem-safe key for a repo/cwd so ledgers are per-project. */
function repoKey(cwd) {
  const base = (cwd && String(cwd)) || 'unknown';
  const name = path.basename(base) || 'root';
  // short hash of full path to avoid collisions between same-named dirs
  let h = 0;
  for (let i = 0; i < base.length; i++) { h = (h * 31 + base.charCodeAt(i)) >>> 0; }
  return `${name.replace(/[^a-zA-Z0-9._-]/g, '_')}-${h.toString(16)}`;
}

/** Normalize a path relative to cwd for readable, groupable leaderboard rows. */
function normalizePath(p, cwd) {
  if (!p) return null;
  let s = String(p).trim();
  if (!s) return null;
  // strip surrounding quotes
  s = s.replace(/^['"]|['"]$/g, '');
  // strip control chars (incl. newlines): paths are rendered into the
  // systemMessage card and the suggested CLAUDE.md block, so a hostile
  // filename must not be able to inject extra lines/directives there.
  s = s.replace(/[\x00-\x1f\x7f]/g, '');
  if (!s) return null;
  if (cwd && path.isAbsolute(s)) {
    const rel = path.relative(cwd, s);
    // only relativize if it stays inside the repo (no leading ..)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
  }
  return s;
}

// The model ids from Claude 3 to 4.6. Only these get the lower image limits: an id
// that is not listed could be a newer model, and a bound has to hold for that too.
const STANDARD_MODELS = new Set([
  'claude-3-haiku-20240307', 'claude-3-sonnet-20240229', 'claude-3-opus-20240229',
  'claude-3-5-sonnet-20240620', 'claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022',
  'claude-3-7-sonnet-20250219',
  'claude-sonnet-4-0', 'claude-sonnet-4-20250514', 'claude-opus-4-0', 'claude-opus-4-20250514',
  'claude-opus-4-1', 'claude-opus-4-1-20250805', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929',
  'claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-5', 'claude-opus-4-5-20251101',
  'claude-opus-4-6', 'claude-sonnet-4-6',
]);

/** Which IMAGE_LIMITS entry a model id falls under; null when it cannot be told. */
function imageTier(model) {
  // cloud platforms wrap the id: us.anthropic.<id>-v1:0, <id>@<date>; [1m] is a context size
  const id = String(model || '').toLowerCase()
    .replace(/^(?:[a-z]+\.)?anthropic\./, '').replace(/\[1m\]$/, '').replace(/-v\d+(?::\d+)?$/, '').replace('@', '-');
  if (STANDARD_MODELS.has(id)) return 'standard';
  const m = /^claude-(?:opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2}))?$/.exec(id);
  if (!m) return null;
  return Number(m[1]) > 4 || (Number(m[1]) === 4 && Number(m[2] || 0) >= 7) ? 'high' : null;
}

/**
 * Tokens for one image. Within the model's limits the count is exact. A larger
 * image is shrunk first by a rule we do not reproduce, and an unknown model could
 * be on either tier, so both give the most it can cost (upperBound).
 */
function imageTokens({ width, height }, model) {
  const patches = Math.ceil(width / IMAGE_PATCH_PX) * Math.ceil(height / IMAGE_PATCH_PX);
  const tier = imageTier(model);
  const fits = IMAGE_LIMITS[tier || 'standard'];
  if (Math.max(width, height) <= fits.edge && patches <= fits.tokens) return { tokens: patches, upperBound: false };
  return { tokens: Math.min(patches, IMAGE_LIMITS[tier || 'high'].tokens), upperBound: true };
}

/** Width and height from the header of a PNG, GIF, WebP or JPEG; null otherwise. */
function readImageSize(buf) {
  const size = (width, height) => (width > 0 && height > 0 ? { width, height } : null);
  const ascii = (from, to) => buf.toString('latin1', from, to);
  try {
    if (ascii(1, 4) === 'PNG' && ascii(12, 16) === 'IHDR') return size(buf.readUInt32BE(16), buf.readUInt32BE(20));
    if (ascii(0, 4) === 'GIF8') return size(buf.readUInt16LE(6), buf.readUInt16LE(8));
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
      const kind = ascii(12, 16);
      if (kind === 'VP8 ') return size(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
      if (kind === 'VP8X') return size(buf.readUIntLE(24, 3) + 1, buf.readUIntLE(27, 3) + 1);
      if (kind === 'VP8L') {
        const bits = buf.readUInt32LE(21);
        return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
      return null;
    }
    if (buf.readUInt16BE(0) === 0xffd8) {
      let i = 2;
      while (buf[i] === 0xff) {
        const marker = buf[i + 1];
        if (marker === 0xff) { i += 1; continue; } // fill byte
        // SOF0-SOF15 hold the size; C4, C8 and CC share the range but are other segments
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return size(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5));
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch {} // truncated header
  return null;
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const IMAGE_MIME = /^image\/(?!svg)/; // an SVG is sent as text
const IMAGE_DATA_KEYS = ['base64', 'data', 'image_data', 'blob', 'url'];
// Strings that name or locate a result and are not part of what it says.
const LABEL_KEY = /(?:^|_)(?:type|id|mode|language|path|dir|uri|url)$|(?:Type|Id|Mode|Language|Path|Dir|Uri|Url)$/;

const mimeOf = (v) => [v.mediaType, v.media_type, v.mimeType, v.type].find((m) => /^\w+\//.test(String(m || ''))) || '';

/**
 * If an object is an image, list the objects that may hold its data; else null.
 *  - Read: { type:'image', file:{ base64, type:'image/png', dimensions } }
 *  - content block: { type:'image', source:{ data } } or { type:'image', data }
 *  - PDF page: { base64, mediaType:'image/jpeg' }
 *  - notebook output: { image_data, media_type:'image/png' }
 *  - embedded resource: { blob, mimeType:'image/png' }
 *  - Bash: { stdout:'data:image/png;base64,...', isImage:true }
 */
function imageHolders(v) {
  const printed = v.isImage === true && typeof v.stdout === 'string' ? [{ data: v.stdout }] : [];
  if (v.type === 'image') return [v.file, v.source, v, ...printed].filter(isObject);
  if (IMAGE_MIME.test(mimeOf(v))) return [v, ...printed];
  return printed.length ? printed : null;
}

/** The size of the image that was sent: as reported by Read, else from its header. */
function holderSize(h) {
  const { displayWidth: width, displayHeight: height } = h.dimensions || {};
  if (width > 0 && height > 0) return { width, height };
  const data = IMAGE_DATA_KEYS.map((k) => h[k]).find((d) => typeof d === 'string');
  return data ? readImageSize(Buffer.from(data.replace(/^\s*data:[^,]*,/, ''), 'base64')) : null;
}

/** Is this field encoded bytes (an image, a PDF) and not text? */
function isEncoded(v, key, inImage) {
  if (key === 'base64' || key === 'image_data') return true;
  if (inImage) return IMAGE_DATA_KEYS.includes(key) || (key === 'stdout' && v.isImage === true);
  return (key === 'data' || key === 'blob') && /^(?:image|audio|video)\/|^application\/(?:pdf|octet-stream)/.test(mimeOf(v));
}

/**
 * Split a tool_response into its text bytes and its images: one { width, height } per
 * image, or null where the size is unknown. Responses come in many shapes (a string,
 * { stdout, stderr }, { file:{ content } }, content blocks, notebook cells, PDF pages) and
 * nest, so one walk visits every value once and the wrapper around it makes no difference:
 * an object that is an image counts as an image, and any other string is text unless it
 * is encoded data or a label.
 */
function splitResponse(toolResponse) {
  const images = [];
  let bytes = 0;
  // holdsImage: v is the data of an image its parent already counted
  const visit = (v, holdsImage) => {
    if (typeof v === 'string') { bytes += Buffer.byteLength(v, 'utf8'); return; }
    if (Array.isArray(v)) { for (const item of v) visit(item, false); return; }
    if (!isObject(v)) return;
    const holders = holdsImage ? null : imageHolders(v);
    if (holders) images.push(holders.map(holderSize).find(Boolean) || null);
    for (const [key, child] of Object.entries(v)) {
      if (IMAGE_MIME.test(key)) { // a notebook's own format: { 'image/png': '<base64>' }
        images.push(holderSize({ data: [].concat(child).join('') }));
      } else if (typeof child !== 'string' || !(LABEL_KEY.test(key) || isEncoded(v, key, holdsImage || !!holders))) {
        visit(child, !!holders && holders.includes(child));
      }
    }
  };
  visit(toolResponse, false);
  if (bytes === 0 && images.length === 0 && toolResponse != null && typeof toolResponse !== 'string') {
    // last resort: nothing to read in it, so measure the result as it came (bounded)
    try { bytes = Buffer.byteLength(JSON.stringify(toolResponse).slice(0, 2_000_000), 'utf8'); } catch {}
  }
  return { bytes, images };
}

/** Text bytes of a tool_response. Images are not included: see measureResponse(). */
function responseBytes(toolResponse) {
  return splitResponse(toolResponse).bytes;
}

/** Estimate a tool_response: text from its bytes, each image from its size. */
function measureResponse(toolResponse, model) {
  const { bytes, images } = splitResponse(toolResponse);
  const m = { bytes, tokens: estimateTokens(bytes), images: images.length, unknownImages: 0, upperBound: false };
  for (const size of images) {
    if (!size) { m.unknownImages += 1; continue; }
    const t = imageTokens(size, model);
    m.tokens += t.tokens;
    m.upperBound = m.upperBound || t.upperBound;
  }
  return m;
}

/**
 * Resolve which file path(s) a tool result should be attributed to.
 * Returns an array of normalized paths (usually length 1; [] if not attributable).
 *
 * ATTRIBUTION IS HEURISTIC / BEST-EFFORT for Grep and Bash:
 *   - Read: exact: the file_path is authoritative.
 *   - Grep: attributes to the search target (path/glob); a Grep with no path
 *     attribute (repo-wide search) attributes nothing.
 *   - Glob: attributes to the scanned directory (defaults to '.').
 *   - Bash: scans read-ish commands (cat/head/tail/grep/rg/jq/...) for
 *     file-shaped tokens, so e.g. `grep foo file.txt` attributes to file.txt.
 *     Complex pipelines, redirects, or unusual commands may under- or
 *     mis-attribute. This is intentional: better a mostly-right leaderboard
 *     than none, and Read (the dominant context source) is always exact.
 *
 * When one event attributes to multiple paths (e.g. `cat a.txt b.txt`), the
 * caller SPLITS the response bytes evenly across them: bytes are never
 * double-counted by attributing the full total to every path.
 */
function attributePaths(toolName, toolInput, cwd) {
  const ti = toolInput || {};
  const out = [];
  const push = (p) => { const n = normalizePath(p, cwd); if (n) out.push(n); };

  switch (toolName) {
    case 'Read':
      push(ti.file_path || ti.filePath || ti.path);
      break;
    case 'Grep':
      // Grep pulls matching lines from a path/glob; attribute to that target.
      push(ti.path || ti.glob || ti.pattern_path);
      break;
    case 'Glob':
      // Glob itself lists names; attribute the directory it scanned.
      push(ti.path || '.');
      break;
    case 'Bash': {
      // Best-effort: pull file-ish args out of common read commands.
      const cmd = String(ti.command || '');
      const m = cmd.match(/\b(?:cat|head|tail|less|bat|wc|grep|rg|jq|xxd|hexdump)\b[^|;&<>]*/g);
      if (m) {
        for (const seg of m) {
          const toks = seg.split(/\s+/).slice(1);
          for (const t of toks) {
            if (t.startsWith('-')) continue;
            if (/[*?]/.test(t)) continue; // skip globs/patterns
            if (/^[A-Za-z0-9_./~-]+$/.test(t) && /[./]/.test(t)) push(t);
          }
        }
      }
      break;
    }
    default:
      break;
  }
  // de-dup within a single event
  return [...new Set(out)];
}

/** Classify a path against the repeat-offender heuristics. Returns label|null. */
function offenderLabel(p) {
  for (const o of OFFENDER_PATTERNS) {
    if (o.regex.test(p)) return o.label;
  }
  return null;
}

/** Split a whole number into n whole parts that add up to it. */
function splitEvenly(total, n) {
  return Array.from({ length: n }, (_, i) => Math.floor(total / n) + (i < total % n ? 1 : 0));
}

/**
 * A Read of an image recorded before rows carried an `images` count. Its tokens
 * were estimated from the encoded file and its width and height were not kept.
 */
function isOldImageRow(r) {
  return r.images === undefined && r.tool === 'Read' && /\.(png|jpe?g|gif|webp)$/i.test(r.path);
}

/**
 * Aggregate ledger rows into a sorted leaderboard.
 * rows: [{ path, bytes, tokens, tool, images, unknown_images?, unknown_cost?, upper_bound? }]
 * Returns { rows: [...sorted], totals }. unknownReads counts the reads holding an
 * image of unknown cost: that image adds nothing to tokens or dollars. In the totals
 * a result shared by several files (same result_id) counts once.
 */
function aggregate(rows, opts = {}) {
  const usd = opts.usdPerMTok != null ? opts.usdPerMTok : DOLLARS_PER_MTOK;
  const topN = opts.topN != null ? opts.topN : TOP_N;
  const byPath = new Map();
  let totalTokens = 0;
  let totalBytes = 0;
  let totalReads = 0;
  const unknownResults = new Set();
  let anyUpperBound = false;
  for (const r of rows) {
    if (!r || !r.path) continue;
    totalReads += 1;
    const old = isOldImageRow(r);
    const unknown = old || r.unknown_cost === true;
    const bytes = old ? 0 : Number(r.bytes) || 0;
    // a recorded 0 stands (an image of unknown cost); only a missing count is derived
    const tokens = r.tokens != null && !old ? Number(r.tokens) || 0 : estimateTokens(bytes);
    totalTokens += tokens;
    totalBytes += bytes;
    if (unknown) unknownResults.add(r.result_id ? `${r.session_id}:${r.result_id}` : totalReads);
    if (r.upper_bound) anyUpperBound = true;
    let e = byPath.get(r.path);
    if (!e) { e = { path: r.path, reads: 0, bytes: 0, tokens: 0, unknownReads: 0, upperBound: false, tools: {} }; byPath.set(r.path, e); }
    e.reads += 1;
    e.bytes += bytes;
    e.tokens += tokens;
    if (unknown) e.unknownReads += 1;
    if (r.upper_bound) e.upperBound = true;
    if (r.tool) e.tools[r.tool] = (e.tools[r.tool] || 0) + 1;
  }
  const list = [...byPath.values()].map((e) => ({
    ...e,
    dollars: estimateDollars(e.tokens, usd),
    offender: offenderLabel(e.path),
  }));
  list.sort((a, b) => b.tokens - a.tokens || b.reads - a.reads);
  return {
    rows: list.slice(0, topN),
    allRows: list,
    totals: {
      files: byPath.size,
      reads: totalReads,
      tokens: totalTokens,
      bytes: totalBytes,
      dollars: estimateDollars(totalTokens, usd),
      unknownReads: unknownResults.size,
      upperBound: anyUpperBound,
    },
  };
}

function fmtInt(n) {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** toFixed(), but never below the figure when it is a bound. */
function fixed(n, decimals, up) {
  const text = n.toFixed(decimals);
  return up && Number(text) < n ? (Number(text) + 10 ** -decimals).toFixed(decimals) : text;
}

function fmtTokens(t, up = false) {
  if (t >= 1e6) return fixed(t / 1e6, 1, up) + 'M';
  if (t >= 1e3) return fixed(t / 1e3, 1, up) + 'K';
  return fixed(t, 0, up);
}

function fmtDollars(d, up = false) {
  // These are estimates: round honestly instead of printing fabricated
  // cent-level precision on large numbers.
  if (d >= 10) return '$' + fixed(d, 0, up);
  return '$' + fixed(d, d >= 0.01 ? 2 : 4, up);
}

function truncatePath(p, max = 42) {
  if (p.length <= max) return p;
  return '…' + p.slice(-(max - 1));
}

function fmtUnknown(e, noun = 'read') {
  return `image cost unknown in ${fmtInt(e.unknownReads)} ${noun}${e.unknownReads === 1 ? '' : 's'}`;
}

/** The cost part of a card line: a file's row or the totals. */
function fmtCost(e, unit, suffix = '', noun = 'read') {
  const upTo = e.upperBound ? 'up to ' : '';
  const known = `${upTo}~${fmtTokens(e.tokens, e.upperBound)} ${unit} · ${upTo}~${fmtDollars(e.dollars, e.upperBound)}${suffix}`;
  if (!e.unknownReads) return known;
  const unknown = fmtUnknown(e, noun);
  return e.tokens > 0 ? `${known} · ${unknown}` : unknown;
}

/** Render the shareable leaderboard card as plain text. */
function renderCard(agg, meta = {}) {
  const lines = [];
  lines.push('🐷 Context Hogs: most expensive files' + (meta.repo ? ` · ${meta.repo}` : ''));
  const t = agg.totals;
  lines.push(`   ${fmtInt(t.files)} files · ${fmtInt(t.reads)} reads · ${fmtCost(t, 'tokens', ' est', 'result')}`);
  lines.push('');
  if (agg.rows.length === 0) {
    lines.push('   (no attributable reads recorded yet)');
    return lines.join('\n');
  }
  const rank = (i) => String(i + 1).padStart(2, ' ');
  agg.rows.forEach((r, i) => {
    const flag = r.offender ? `  ⚑ ${r.offender}` : '';
    lines.push(`   ${rank(i)}. ${truncatePath(r.path)}`);
    lines.push(`       read ${fmtInt(r.reads)}× · ${fmtCost(r, 'tok')}${flag}`);
  });
  if (t.unknownReads) {
    lines.push('');
    lines.push('   Image cost unknown: width and height were not recorded, so those images are not in the totals.');
  }
  return lines.join('\n');
}

/** Build a suggested CLAUDE.md ignore/summarize block for the worst offenders. */
function suggestClaudeMdBlock(agg) {
  const flagged = agg.allRows.filter((r) => r.offender);
  const bulk = agg.rows.filter((r) => !r.offender && r.tokens > 0).slice(0, 3); // no known cost, no advice
  const picks = [...flagged, ...bulk];
  if (picks.length === 0) return '';
  const seen = new Set();
  const lines = [];
  lines.push('<!-- context-hogs: paste into CLAUDE.md to stop burning tokens on these -->');
  lines.push('## Context budget');
  lines.push('Do NOT read these files in full unless explicitly required: they are large and rarely relevant:');
  const listed = [];
  for (const r of picks) {
    if (seen.has(r.path)) continue;
    seen.add(r.path);
    listed.push(r.path);
    const est = `${r.upperBound ? 'up to ' : ''}${fmtDollars(r.dollars, r.upperBound)} est`;
    const cost = r.unknownReads
      ? `${est} for the measured part of ${fmtInt(r.reads)} reads; ${fmtUnknown(r)}`
      : `${est} over ${fmtInt(r.reads)} reads`;
    lines.push(`- \`${r.path}\` (${r.offender || cost})`);
  }
  lines.push('');
  lines.push('To hard-block instead of just discouraging, add permission deny rules to .claude/settings.json:');
  lines.push('```json');
  lines.push(JSON.stringify({ permissions: { deny: listed.slice(0, 5).map((p) => `Read(${p})`) } }, null, 2));
  lines.push('```');
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger IO
// ─────────────────────────────────────────────────────────────────────────────

function stateDir(cwd) {
  return path.join(STATE_ROOT, repoKey(cwd));
}

function appendLedger(cwd, row) {
  const dir = stateDir(cwd);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(row) + '\n');
}

/** With `strict` an unreadable ledger throws; one that is not there is always empty. */
function readLedger(cwd, strict = false) {
  const file = path.join(stateDir(cwd), 'ledger.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (strict && e.code !== 'ENOENT') throw e;
    return [];
  }
  const rows = [];
  const lines = raw.split('\n').filter(Boolean);
  // read only the most recent LEDGER_CAP rows to bound latency
  const start = Math.max(0, lines.length - LEDGER_CAP);
  for (let i = start; i < lines.length; i++) {
    try { rows.push(JSON.parse(lines[i])); } catch {}
  }
  rows.overCap = lines.length > LEDGER_CAP; // hint for compaction
  return rows;
}

/**
 * Rewrite the ledger down to its most recent LEDGER_CAP rows so the file
 * doesn't grow unbounded across months of sessions. Called at SessionEnd
 * (never on the hot PostToolUse path). Best-effort: a row appended by a
 * concurrent session during the rewrite may be lost, which is acceptable
 * for an estimates ledger.
 */
function compactLedger(cwd, rows) {
  try {
    const file = path.join(stateDir(cwd), 'ledger.jsonl');
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.renameSync(tmp, file); // a session that starts now must not read half a ledger
  } catch {}
}

const folderId = (cwd) => sha256(realFolder(String(cwd || '')));

/**
 * The rows of this folder. Two folders can have the same repoKey and so share a
 * ledger file. Rows from before 1.0.7 do not say which folder they are from: the
 * leaderboard someone asks for has them, a card that appears by itself does not.
 */
const ownRows = (cwd, rows) => rows.filter((r) => r && r.folder_id === folderId(cwd));
const rowsOf = (cwd, rows) => rows.filter((r) => r && (r.folder_id === undefined || r.folder_id === folderId(cwd)));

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

const PLUGIN = 'context-hogs';
const projectDir = (data) => path.join(STATE_ROOT, 'projects', sha256(projectOf(data)));
const waitingDir = (data) => path.join(projectDir(data), 'waiting-cards');

/**
 * Which folders the session read in since it started or last ended. A session can
 * move between folders, and each has a ledger of its own. Removed at SessionEnd, so
 * a resumed session that reads nothing leaves no second card.
 */
const activityFile = (data) => path.join(projectDir(data), 'active', `${sha256(String(data.session_id || ''))}.jsonl`);

function readActivity(data) {
  try {
    const file = activityFile(data);
    if (!fs.lstatSync(file).isFile()) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((l) => l && l.active === 1 && typeof l.cwd === 'string').map(({ cwd, key }) => ({ cwd, key }));
  } catch { return []; }
}

function noteActivity(data) {
  if (!isAttended()) return;
  try {
    const cwd = String(data.cwd || '');
    const key = folderKey(cwd);
    if (readActivity(data).some((f) => f.cwd === cwd && f.key === key)) return;
    const file = activityFile(data);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW = 0 } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o644);
    try { fs.writeSync(fd, JSON.stringify({ active: 1, cwd, key }) + '\n'); } finally { fs.closeSync(fd); }
  } catch {}
}

/** Those of the folders that are still the ones read in, and lie in the project. */
function foldersOf(data, folders) {
  const project = projectOf(data);
  return folders.filter(({ cwd, key }) => {
    try {
      const rel = path.relative(project, realFolder(cwd));
      return folderKey(cwd) === key && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    } catch { return false; }
  });
}

/** Leave a waiting card if the session read something in its project. */
function saveActivity(data) {
  const folders = foldersOf(data, readActivity(data));
  if (!folders.length || !saveCard(waitingDir(data), PLUGIN, data, { folders })) return;
  try { fs.unlinkSync(activityFile(data)); } catch {}
}

const MAX_BOARDS = 3;

/** The current leaderboard of each folder the waiting sessions read in, the most expensive first. */
function buildCard(data, cards) {
  const project = projectOf(data);
  let older = false;
  const boards = [...new Set(cards.flatMap((c) => c.data.folders.map((f) => f.cwd)))].map((cwd) => {
    const rows = readLedger(cwd, true);
    older = older || rows.some((r) => r && r.folder_id === undefined);
    return { agg: aggregate(ownRows(cwd, rows)), name: path.join(path.basename(project), path.relative(project, realFolder(cwd))) };
  }).filter((b) => b.agg.totals.reads).sort((a, b) => b.agg.totals.tokens - a.agg.totals.tokens);
  if (!boards.length) return null;
  const rest = boards.slice(MAX_BOARDS).map((b) => b.name);
  return printable([
    cardsHeading(PLUGIN, cards),
    'Totals as of now:',
    boards.slice(0, MAX_BOARDS).map((b) => renderCard(b.agg, { repo: b.name })).join('\n\n'),
    ...(rest.length ? [`Also read in, run /context-hogs:leaderboard there: ${rest.join(', ')}`] : []),
    ...(older ? ['Not counted here: reads recorded before 1.0.7. /context-hogs:leaderboard has them.'] : []),
  ].join('\n'));
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handlePostToolUse(data) {
  const { tool_name, tool_input, tool_response, tool_use_id, cwd, session_id, model } = data;
  const paths = attributePaths(tool_name, tool_input, cwd);
  if (paths.length === 0) return {}; // nothing attributable → no-op

  const { bytes, tokens, images, unknownImages, upperBound } = measureResponse(tool_response, model);
  if (bytes <= 0 && images === 0) return {}; // empty result → don't pollute the ledger

  // Counts are divided across the paths the result touched, so they still add up.
  // The two flags say how sure a row's own numbers are, so every row carries them.
  const flags = {
    ...(unknownImages ? { unknown_cost: true } : {}),
    ...(upperBound ? { upper_bound: true } : {}),
  };
  const shared = paths.length > 1 ? { result_id: tool_use_id || `${Date.now()}-${process.pid}` } : {};
  const share = (total) => splitEvenly(total, paths.length);
  const [perBytes, perTokens, perImages, perUnknown] = [bytes, tokens, images, unknownImages].map(share);
  paths.forEach((p, i) => {
    appendLedger(cwd, {
      ts: new Date().toISOString(),
      path: p,
      tool: tool_name,
      bytes: perBytes[i],
      tokens: perTokens[i],
      images: perImages[i],
      ...(unknownImages ? { unknown_images: perUnknown[i] } : {}),
      ...flags,
      ...shared,
      session_id: session_id || null,
      folder_id: folderId(cwd),
    });
  });
  noteActivity(data); // after the rows, so a waiting card never points at a ledger without them
  log({ level: 'ATTRIBUTED', tool: tool_name, paths, bytes, tokens, images, ...(unknownImages ? { unknown_images: unknownImages } : {}), ...flags, session_id });
  return {};
}

function handleSessionEnd(data) {
  const { cwd, session_id } = data;
  saveActivity(data);
  const all = readLedger(cwd);
  if (all.overCap) compactLedger(cwd, all); // bound on-disk growth
  const rows = rowsOf(cwd, all);
  if (rows.length === 0) return {};

  const agg = aggregate(rows);

  // Persist the suggested CLAUDE.md block for this repo.
  try {
    const block = suggestClaudeMdBlock(agg);
    const file = path.join(stateDir(cwd), 'suggested-claude-md.txt');
    if (block) fs.writeFileSync(file, block + '\n');
    else fs.rmSync(file, { force: true }); // an earlier suggestion that no longer holds
  } catch {}

  // dollars and tokens leave out images of unknown cost, so say when there were any
  const certainty = (e) => ({
    ...(e.unknownReads ? { unknown_cost: true, unknown_reads: e.unknownReads } : {}),
    ...(e.upperBound ? { upper_bound: true } : {}),
  });
  log({
    level: 'LEADERBOARD',
    session_id,
    files: agg.totals.files,
    tokens: agg.totals.tokens,
    dollars: Number(fixed(agg.totals.dollars, 4, agg.totals.upperBound)),
    ...certainty(agg.totals),
    top: agg.rows.slice(0, 3).map((r) => ({ path: r.path, reads: r.reads, tokens: r.tokens, ...certainty(r) })),
  });

  return {};
}

/**
 * Returns the hook's answer, and the call that says whether it reached Claude Code.
 * Without a text to show, the cards stay where they are.
 */
function handleSessionStart(data) {
  const { cards, settle } = takeCards(waitingDir(data), PLUGIN, data, (c) => foldersOf(data, c.data.folders).length === c.data.folders.length);
  let card = null;
  try {
    if (cards.length) card = buildCard(data, cards);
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
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // don't split multibyte chars across chunks
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    return console.log('{}');
  }

  try {
    const event = data.hook_event_name;
    let out = {};
    if (event === 'SessionEnd') {
      out = handleSessionEnd(data);
    } else if (event === 'SessionStart') {
      const { output, settle } = handleSessionStart(data);
      return await printAndSettle(output, settle);
    } else if (event === 'PostToolUse' || (!event && data.tool_response !== undefined)) {
      // branch on tool for PostToolUse; ignore tools we don't attribute
      if (['Read', 'Grep', 'Glob', 'Bash'].includes(data.tool_name)) {
        out = handlePostToolUse(data);
      }
    }
    console.log(JSON.stringify(out || {}));
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

// On-demand leaderboard for the CURRENT repo: invoked by the /context-hogs
// command (`node context-hogs.js --render`). Prints the same card the hooks show at
// the next session start, straight to stdout, so you never have to wait for it.
function renderCli() {
  try {
    const cwd = process.cwd();
    const rows = rowsOf(cwd, readLedger(cwd));
    if (!rows.length) {
      process.stdout.write(
        'No context-cost data recorded yet for this repo.\n' +
        'Keep using Claude Code here (the PostToolUse hook records as you go), then run /context-hogs:leaderboard again.\n'
      );
      return;
    }
    const agg = aggregate(rows);
    const meta = { repo: path.basename(cwd || '') || undefined };
    process.stdout.write(renderCard(agg, meta) + '\n');
  } catch (e) {
    process.stdout.write('context-hogs: could not render leaderboard (' + e.message + ')\n');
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
    estimateTokens,
    estimateDollars,
    repoKey,
    normalizePath,
    responseBytes,
    measureResponse,
    imageTokens,
    imageTier,
    readImageSize,
    attributePaths,
    offenderLabel,
    aggregate,
    renderCard,
    suggestClaudeMdBlock,
    fmtTokens,
    fmtDollars,
    OFFENDER_PATTERNS,
    handlePostToolUse,
    handleSessionEnd,
    handleSessionStart,
    saveCard,
    takeCards,
    cardsHeading,
    renderCli,
    stateDir,
    readLedger,
    compactLedger,
  };
}
