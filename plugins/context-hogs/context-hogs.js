#!/usr/bin/env node
/**
 * Context Hogs - PostToolUse + SessionEnd Hook (cost attribution)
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
 *   SessionEnd - aggregates the whole ledger and renders the leaderboard card
 *     (surfaced via systemMessage) + writes suggested-claude-md.txt for the repo.
 *
 * State lives under ~/.claude/context-hogs/<repo-key>/ledger.jsonl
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
 *     }]
 *   }
 * }
 *
 * The PostToolUse entry only appends a ledger row (its stdout is ignored), so
 * "async": true is safe and gives zero added latency per tool call. Keep the
 * SessionEnd entry synchronous: its systemMessage is what renders the card.
 *
 * Install as a plugin: /plugin install context-hogs@claude-code-hooks
 * The plugin also adds /context-hogs:leaderboard to render the board on demand.
 */

const fs = require('fs');
const path = require('path');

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
  return (tokens / 1e6) * usdPerMTok;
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

// The whole id has to match: claude-opus-4-7, claude-opus-4.7, claude-3-5-sonnet-20241022,
// us.anthropic.claude-opus-4-7-v1:0, claude-opus-5-6[1m].
const MODEL_VERSION = '(\\d{1,2})(?:[-.](\\d{1,2}))?';
const MODEL_ID = new RegExp(
  '^(?:(?:[a-z]+\\.)?anthropic\\.)?claude-(?:[a-z]+-' + MODEL_VERSION + '|' + MODEL_VERSION + '-[a-z]+)' +
  '([-@]\\d{8}|-latest)?(?:-v\\d+(?::\\d+)?)?(?:\\[1m\\])?$', 'i');

/**
 * Which IMAGE_LIMITS entry a model id falls under; null when it cannot be told.
 * A bare "claude-opus-4" does not say which 4.x it is, so it is null as well.
 */
function imageTier(model) {
  const m = MODEL_ID.exec(String(model || ''));
  if (!m) return null;
  const major = Number(m[1] || m[3]);
  const minor = m[2] || m[4];
  if (major === 4 && minor === undefined && !m[5]) return null;
  return major > 4 || (major === 4 && Number(minor || 0) >= 7) ? 'high' : 'standard';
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

/**
 * If a value is an image, return the object that holds its data; else null.
 *  - Read: { type:'image', file:{ base64, type:'image/png', dimensions } }
 *  - content block: { type:'image', source:{ data } } or { type:'image', data }
 *  - PDF page: { base64, mediaType:'image/jpeg' }
 *  - notebook output: { image_data, media_type:'image/png' }
 */
function imagePayload(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.type === 'image') return v.file || v.source || v;
  const isImage = [v.mediaType, v.media_type, v.mimeType].some((m) => /^image\//.test(String(m || '')));
  return isImage ? v : null;
}

/** The size of the image that was sent: as reported by Read, else from its header. */
function payloadSize(p) {
  const { displayWidth: width, displayHeight: height } = p.dimensions || {};
  if (width > 0 && height > 0) return { width, height };
  const data = [p.base64, p.data, p.image_data].find((d) => typeof d === 'string');
  return data ? readImageSize(Buffer.from(data, 'base64')) : null;
}

/** A notebook or a set of extracted PDF pages: its text is spread over many fields. */
function isBundle(v) {
  return [v.cells, v.pages, v.file && v.file.cells].some(Array.isArray);
}

/**
 * Split a tool_response into its text bytes and its images. Text comes in several shapes:
 *  - Read: { type:'text', file:{ content, numLines, ... } } or a plain string
 *  - Grep/Glob/Bash: string, or { stdout, stderr }, or { content:[{type,text}] }
 *  - some tools return a bare array of content blocks: [{ type:'text', text }]
 *  - a notebook or PDF pages, alone or inside any of these: serialized without its images
 * Images are collected at any depth, whatever text is beside them: one { width, height }
 * per image, or null where the size is unknown.
 */
function splitResponse(toolResponse) {
  const images = [];
  let bytes = 0;
  const addText = (t) => { if (typeof t === 'string') bytes += Buffer.byteLength(t, 'utf8'); };
  const serialize = (v) => {
    try { addText(JSON.stringify(v, (k, x) => (imagePayload(x) ? undefined : x)).slice(0, 2_000_000)); } catch {}
  };
  const walk = (v, inBundle) => {
    if (!v || typeof v !== 'object') return;
    const p = imagePayload(v);
    if (p) { images.push(payloadSize(p)); return; }
    const bundle = !inBundle && isBundle(v);
    if (bundle) serialize(v);
    for (const child of Object.values(v)) walk(child, inBundle || bundle);
  };

  if (toolResponse == null) return { bytes, images };
  if (typeof toolResponse === 'string') { addText(toolResponse); return { bytes, images }; }
  const tr = toolResponse;
  walk(tr, false);

  let imageOnly = !!imagePayload(tr); // the result itself, or a block of it, is an image
  const addBlocks = (blocks) => {
    for (const c of blocks) {
      if (imagePayload(c)) imageOnly = true;
      else if (c && !isBundle(c)) addText(c.text);
    }
  };
  if (Array.isArray(tr)) {
    addBlocks(tr);
  } else if (!imageOnly && !isBundle(tr)) {
    if (tr.isImage === true) {
      // Bash hands over an image as a data URI on stdout
      const m = /^\s*data:image\/[^,]*;base64,/.exec(String(tr.stdout || ''));
      images.push(m ? payloadSize({ data: tr.stdout.slice(m[0].length) }) : null);
      imageOnly = true;
    } else {
      addText(tr.stdout);
    }
    addText(tr.stderr);
    addText(tr.content);
    if (Array.isArray(tr.content)) addBlocks(tr.content);
    addText(tr.text);
    // Read tool shape: { type:'text', file:{ content: '...' } }
    if (tr.file && typeof tr.file === 'object') addText(tr.file.content);
  }
  if (bytes === 0 && !imageOnly) serialize(tr); // last resort: whatever we got (bounded)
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
 * image of unknown cost: that image adds nothing to tokens or dollars.
 */
function aggregate(rows, opts = {}) {
  const usd = opts.usdPerMTok != null ? opts.usdPerMTok : DOLLARS_PER_MTOK;
  const topN = opts.topN != null ? opts.topN : TOP_N;
  const byPath = new Map();
  let totalTokens = 0;
  let totalBytes = 0;
  let totalReads = 0;
  let totalUnknownReads = 0;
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
    if (unknown) totalUnknownReads += 1;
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
      unknownReads: totalUnknownReads,
      upperBound: anyUpperBound,
    },
  };
}

function fmtInt(n) {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** toFixed(), but upward when the figure is a bound: rounded down it would not be one. */
function fixed(n, decimals, up) {
  if (!up) return n.toFixed(decimals);
  const scale = 10 ** decimals;
  // the small allowance keeps float noise (0.07 * 100) from adding a unit
  return (Math.ceil(n * scale - 1e-6) / scale).toFixed(decimals);
}

function fmtTokens(t, up = false) {
  if (t >= 1e6) return fixed(t / 1e6, 1, up) + 'M';
  if (t >= 1e3) return fixed(t / 1e3, 1, up) + 'K';
  return String(Math.round(t));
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

function fmtUnknown(e) {
  return `image cost unknown in ${fmtInt(e.unknownReads)} ${e.unknownReads === 1 ? 'read' : 'reads'}`;
}

/** The cost part of a card line: a file's row or the totals. */
function fmtCost(e, unit, suffix = '') {
  const upTo = e.upperBound ? 'up to ' : '';
  const known = `${upTo}~${fmtTokens(e.tokens, e.upperBound)} ${unit} · ${upTo}~${fmtDollars(e.dollars, e.upperBound)}${suffix}`;
  if (!e.unknownReads) return known;
  const unknown = fmtUnknown(e);
  return e.tokens > 0 ? `${known} · ${unknown}` : unknown;
}

/** Render the shareable leaderboard card as plain text. */
function renderCard(agg, meta = {}) {
  const lines = [];
  lines.push('🐷 Context Hogs: most expensive files' + (meta.repo ? ` · ${meta.repo}` : ''));
  const t = agg.totals;
  lines.push(`   ${fmtInt(t.files)} files · ${fmtInt(t.reads)} reads · ${fmtCost(t, 'tokens', ' est')}`);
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

function readLedger(cwd) {
  const file = path.join(stateDir(cwd), 'ledger.jsonl');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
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
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handlePostToolUse(data) {
  const { tool_name, tool_input, tool_response, cwd, session_id, model } = data;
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
      session_id: session_id || null,
    });
  });
  log({ level: 'ATTRIBUTED', tool: tool_name, paths, bytes, tokens, images, ...(unknownImages ? { unknown_images: unknownImages } : {}), ...flags, session_id });
  return {};
}

function handleSessionEnd(data) {
  const { cwd, session_id } = data;
  const rows = readLedger(cwd);
  if (rows.length === 0) return {};
  if (rows.overCap) compactLedger(cwd, rows); // bound on-disk growth

  const agg = aggregate(rows);
  const meta = { repo: path.basename(cwd || '') || undefined };
  const card = renderCard(agg, meta);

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

  // NOTE: at SessionEnd, additionalContext is NOT honored by Claude Code
  // (it only surfaces for SessionStart/UserPromptSubmit), and SessionEnd has
  // no decision control at all: so `systemMessage` is the only output field
  // that does anything here. Emit just that; no no-op hookSpecificOutput.
  return { systemMessage: card };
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
// command (`node context-hogs.js --render`). Prints the same card the SessionEnd
// hook renders, straight to stdout, so you never have to wait for session end.
function renderCli() {
  try {
    const cwd = process.cwd();
    const rows = readLedger(cwd);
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
    renderCli,
    stateDir,
    readLedger,
    compactLedger,
  };
}
