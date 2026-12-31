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
 *   SessionEnd - aggregates the whole ledger and renders the leaderboard card
 *     (surfaced via systemMessage) + writes suggested-claude-md.txt for the repo.
 *   SessionStart (startup, resume, clear) - shows the card and writes nothing.
 *     Claude Code discards the SessionEnd one.
 *
 * State lives under ~/.claude/context-hogs/<repo-key>/ledger.jsonl, one folder for each
 * repo wherever in it Claude is working, with the repo's own folder in folder.txt.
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
 * SessionStart entry synchronous: its systemMessage is what shows the card, and that
 * of an async hook goes to the model instead of the screen.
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
// Which repo a folder is in. This block is the same in context-hogs, dead-end-registry
// and standup-autopilot, so that each script still works as one copied file.
//
// It reads git's own files and never runs git: a repository's settings can make git
// start a program, and a hook has a time limit.
// ─────────────────────────────────────────────────────────────────────────────

// .git, commondir and gitdir files hold one path, and a config is small.
const MAX_GIT_FILE_BYTES = 64 * 1024;

/** The one spelling of a path, also when its last parts do not exist any more. */
function realPath(p) {
  const full = path.resolve(p);
  let tail = '';
  for (let dir = full; ; dir = path.dirname(dir)) {
    try { return path.join(fs.realpathSync.native(dir), tail); } catch {}
    if (path.dirname(dir) === dir) return full;
    tail = path.join(path.basename(dir), tail);
  }
}

/** Only an ordinary file is read: opening a named pipe would wait forever. */
function readGitFile(file) {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > MAX_GIT_FILE_BYTES) throw new Error('not a git file');
  return fs.readFileSync(file, 'utf8').trim();
}

/**
 * The git directory a .git entry leads to, or null. All worktrees of a repo share it.
 * linked: the entry is that of a linked worktree.
 */
function gitDirOf(dotGit) {
  try {
    let git = dotGit;
    let linked = false;
    if (!fs.statSync(dotGit).isDirectory()) {
      git = path.resolve(path.dirname(dotGit), /^gitdir:\s*(.+)$/m.exec(readGitFile(dotGit))[1]);
      linked = fs.existsSync(path.join(git, 'commondir'));
      if (linked) git = path.resolve(git, readGitFile(path.join(git, 'commondir')));
    }
    fs.lstatSync(path.join(git, 'HEAD')); // git does not accept one without it either
    return { git: realPath(git), linked };
  } catch {
    return null;
  }
}

/** The main checkout of a git directory: the folder around it, or for a submodule the one its config names. */
function mainCheckout(git) {
  const uses = (folder) => (gitDirOf(path.join(folder, '.git')) || {}).git === git;
  if (uses(path.dirname(git))) return path.dirname(git);
  try {
    const folder = realPath(path.resolve(git, /^\s*worktree\s*=\s*"?([^"\n]+)/m.exec(readGitFile(path.join(git, 'config')))[1].trim()));
    if (uses(folder)) return folder;
  } catch {}
  return null;
}

const userHome = () => realPath(process.env.HOME || process.env.USERPROFILE || require('os').homedir());

/**
 * The repo a folder is in, or null. A home folder kept in git is a repo for itself only:
 * the folders in it are projects of their own.
 *   git:  its git directory
 *   root: the folder that stands for the repo, the same from all its folders and worktrees
 *   top:  the checkout this folder is in
 */
function repoAt(folder) {
  const real = realPath(folder);
  for (let top = real; ; top = path.dirname(top)) {
    const found = gitDirOf(path.join(top, '.git'));
    if (found) {
      if (top !== real && top === userHome()) return null;
      const root = mainCheckout(found.git) || (found.linked ? found.git : top);
      return { git: found.git, root, top, folder, name: nameOf(root) };
    }
    if (path.dirname(top) === top) return null;
  }
}

/** A folder name for display. It is shown to the model too, so it cannot add lines. */
function nameOf(root) {
  return path.basename(root).replace(/(?<=.)\.git$/, '').replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * What a session's records belong to: the repo of the folder Claude is in. A folder in no
 * repo counts for the folder the session started in, and without that for itself.
 */
function projectOf(cwd, start) {
  const own = (folder) => ({ git: null, root: folder, top: realPath(folder), folder, name: nameOf(folder) });
  if (!cwd || typeof cwd !== 'string') return { git: null, root: cwd, top: cwd, folder: cwd, name: '' };
  return repoAt(cwd) || (start ? repoAt(start) || own(start) : own(cwd));
}

/**
 * The folder this session started in, for a slash command: it gets no CLAUDE_PROJECT_DIR,
 * but the session's transcript begins with that folder. '' when it cannot be told.
 */
function startFolder(env = process.env) {
  const id = env.CLAUDE_CODE_SESSION_ID || '';
  if (env.CLAUDE_PROJECT_DIR || !/^[\w-]+$/.test(id)) return env.CLAUDE_PROJECT_DIR || '';
  try {
    const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects');
    const file = fs.readdirSync(projects).map((dir) => path.join(projects, dir, id + '.jsonl')).find((f) => fs.existsSync(f));
    const buf = Buffer.alloc(256 * 1024);
    const fd = fs.openSync(file, 'r');
    let size;
    try { size = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    for (const line of buf.toString('utf8', 0, size).split('\n')) {
      try {
        const { cwd } = JSON.parse(line);
        if (cwd && typeof cwd === 'string') return cwd;
      } catch {} // the last line is cut
    }
  } catch {}
  return '';
}

// Limits of the search below. It runs while a session waits.
const MAX_SEARCHED_FOLDERS = 5000;
const MAX_SEARCH_MS = 200;

/**
 * The records that earlier versions kept under other folders of this repo: they took
 * every folder Claude was in for a project of its own. Those names hold a hash of the
 * folder's path and not the path, so the repo's folders are tried one by one.
 *
 * names:   record name to the folder it is for, '' where that is not known
 * keyOf:   the name a folder's records have
 * spelled: the project's folders as Claude Code wrote them, links unresolved
 *
 * Returns found, record name to { folder, top }, and cut, true when the search stopped
 * early with names left. Outside git nothing says that two folders belong together.
 */
function olderRecords(project, names, keyOf, spelled, limit = MAX_SEARCHED_FOLDERS) {
  const found = new Map();
  const left = new Map(names);
  left.delete(keyOf(project.root));
  if (!project.git || !left.size) return { found, cut: false };
  const claim = (folder, top) => {
    const key = keyOf(folder);
    if (left.delete(key)) found.set(key, { folder, top });
  };

  for (const [key, folder] of names) {
    if (!folder || !left.delete(key)) continue;
    const repo = repoAt(folder);
    if (repo && repo.root === project.root) found.set(key, { folder, top: repo.top });
  }
  for (const start of spelled.filter(Boolean)) {
    for (let folder = start; ; folder = path.dirname(folder)) {
      const repo = repoAt(folder);
      if (!repo || repo.root !== project.root) break;
      claim(folder, repo.top);
      if (path.dirname(folder) === folder) break;
    }
  }

  const queue = [project.root, project.top].map((folder) => ({ folder, top: folder }));
  try {
    const worktrees = path.join(project.git, 'worktrees');
    for (const name of fs.readdirSync(worktrees)) {
      try {
        const folder = realPath(path.dirname(path.resolve(worktrees, name, readGitFile(path.join(worktrees, name, 'gitdir')))));
        queue.push({ folder, top: folder });
      } catch {}
    }
  } catch {} // no linked worktrees

  const seen = new Set([project.git]); // its folders are git's own
  const home = userHome();
  const until = Date.now() + MAX_SEARCH_MS;
  for (let i = 0; i < queue.length && left.size; i++) {
    if (seen.size > limit || (i % 50 === 49 && Date.now() > until)) return { found, cut: true };
    const { folder } = queue[i];
    let { top } = queue[i];
    if (seen.has(folder)) continue;
    seen.add(folder);
    let entries = [];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch {}
    if (entries.some((e) => e.name === '.git')) {
      const inner = gitDirOf(path.join(folder, '.git'));
      if (inner && inner.git !== project.git) continue; // another repo inside this one
      if (inner) top = folder;
    }
    claim(folder, top);
    // The home folder is not searched: it holds everything else too.
    const toHome = path.relative(folder, home);
    if (toHome.split(path.sep)[0] !== '..' && !path.isAbsolute(toHome)) continue;
    for (const e of entries) {
      if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') queue.push({ folder: path.join(folder, e.name), top });
    }
  }
  return { found, cut: false };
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

/** A stable, filesystem-safe name for the records of a folder. */
function repoKey(cwd) {
  const base = (cwd && String(cwd)) || 'unknown';
  const name = path.basename(base) || 'root';
  // short hash of full path to avoid collisions between same-named dirs
  let h = 0;
  for (let i = 0; i < base.length; i++) { h = (h * 31 + base.charCodeAt(i)) >>> 0; }
  return `${name.replace(/[^a-zA-Z0-9._-]/g, '_')}-${h.toString(16)}`;
}

/**
 * A relative path that Claude used, from the folder it was in. A hook only learns the
 * folder a command ended in, so for `cat a.js && cd src` that is one too deep: take the
 * nearest folder up to top that has the file.
 */
function fromFolder(p, cwd, top) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, p))) return path.join(dir, p);
    if (dir === top || path.dirname(dir) === dir) return path.join(cwd, p);
  }
}

/**
 * Normalize a path relative to the checkout's top for readable, groupable leaderboard
 * rows. cwd is the folder Claude was in, and the top itself when there is no other.
 */
function normalizePath(p, cwd, top = cwd) {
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
  if (!cwd) return s;
  // only relativize if it stays inside the repo (no leading ..)
  const inside = (full) => {
    const rel = path.relative(top, full);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  if (path.isAbsolute(s)) {
    // the second try is for a folder spelled another way, such as /tmp and /private/tmp
    return inside(s) || (top !== cwd && inside(path.join(realPath(path.dirname(s)), path.basename(s)))) || s;
  }
  const folder = top === cwd ? top : realPath(cwd);
  if (folder === top || s.startsWith('~')) return s;
  const full = fromFolder(s, folder, inside(folder) ? top : folder);
  return inside(full) || full;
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
function attributePaths(toolName, toolInput, cwd, top = cwd) {
  const ti = toolInput || {};
  const out = [];
  const push = (p) => { const n = normalizePath(p, cwd, top); if (n) out.push(n); };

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
const CUT_NOTE = '   Older records of some subfolders may be missing: the search for them was cut short.';

function renderCard(agg, meta = {}) {
  const lines = [];
  lines.push('🐷 Context Hogs: most expensive files' + (meta.repo ? ` · ${meta.repo}` : ''));
  const t = agg.totals;
  lines.push(`   ${fmtInt(t.files)} files · ${fmtInt(t.reads)} reads · ${fmtCost(t, 'tokens', ' est', 'result')}`);
  lines.push('');
  if (agg.rows.length === 0) {
    lines.push('   (no attributable reads recorded yet)');
    if (meta.cut) lines.push(CUT_NOTE);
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
  if (meta.cut) lines.push('', CUT_NOTE);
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

function stateDir(folder) {
  return path.join(STATE_ROOT, repoKey(folder));
}

function appendLedger(folder, row) {
  const dir = stateDir(folder);
  // The folder's path, which the name of dir does not hold. See olderRecords().
  if (!fs.existsSync(path.join(dir, 'folder.txt'))) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'folder.txt'), `${folder || ''}\n`);
  }
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify(row) + '\n');
}

function readLedger(folder) {
  const file = path.join(stateDir(folder), 'ledger.jsonl');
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
 * All rows of a project: its own ledger and the ones earlier versions kept for other
 * folders of the repo. Those stay where they are and are only read, so a row is in one
 * file and counts once. Their paths are from their own folder and are turned here.
 */
function readProject(project, spelled = []) {
  const own = readLedger(project.root);
  const names = new Map();
  try {
    for (const name of fs.readdirSync(STATE_ROOT)) {
      let folder = '';
      try { folder = fs.readFileSync(path.join(STATE_ROOT, name, 'folder.txt'), 'utf8').replace(/\n$/, ''); } catch {}
      names.set(name, folder);
    }
  } catch {} // nothing recorded yet
  const { found, cut } = olderRecords(project, names, repoKey, spelled);
  let rows = own;
  if (found.size) {
    rows = [...own];
    for (const { folder, top } of found.values()) {
      const turned = new Map();
      for (const r of readLedger(folder)) {
        if (!r || !r.path) continue;
        if (!turned.has(r.path)) turned.set(r.path, normalizePath(r.path, folder, top));
        rows.push({ ...r, path: turned.get(r.path) || r.path });
      }
    }
    const at = (r) => String((r && r.ts) || '');
    rows = rows.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0)).slice(-LEDGER_CAP);
  }
  return { own, rows, cut };
}

/**
 * Rewrite the ledger down to its most recent LEDGER_CAP rows so the file
 * doesn't grow unbounded across months of sessions. Called at SessionEnd
 * (never on the hot PostToolUse path). Best-effort: a row appended by a
 * concurrent session during the rewrite may be lost, which is acceptable
 * for an estimates ledger.
 */
function compactLedger(folder, rows) {
  try {
    const file = path.join(stateDir(folder), 'ledger.jsonl');
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handlers
// ─────────────────────────────────────────────────────────────────────────────

function handlePostToolUse(data) {
  const { tool_name, tool_input, tool_response, tool_use_id, cwd, session_id, model } = data;
  const project = projectOf(cwd, process.env.CLAUDE_PROJECT_DIR);
  const paths = attributePaths(tool_name, tool_input, cwd, project.top);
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
    appendLedger(project.root, {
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
    });
  });
  log({ level: 'ATTRIBUTED', tool: tool_name, paths, bytes, tokens, images, ...(unknownImages ? { unknown_images: unknownImages } : {}), ...flags, session_id });
  return {};
}

function handleSessionEnd(data) {
  const { cwd, session_id } = data;
  const start = process.env.CLAUDE_PROJECT_DIR;
  const project = projectOf(cwd, start);
  const { own, rows, cut } = readProject(project, [cwd, start]);
  if (rows.length === 0) return {};
  if (own.overCap) compactLedger(project.root, own); // bound on-disk growth

  const agg = aggregate(rows);
  const card = renderCard(agg, { repo: project.name, cut });

  // Persist the suggested CLAUDE.md block for this repo.
  try {
    const block = suggestClaudeMdBlock(agg);
    const file = path.join(stateDir(project.root), 'suggested-claude-md.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true }); // all rows can be older ones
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

/** Shows the card /context-hogs:leaderboard prints for this repo. */
function handleSessionStart(data) {
  if (!isForPerson(data)) return {};
  const start = process.env.CLAUDE_PROJECT_DIR;
  const project = projectOf(data.cwd, start);
  const { rows, cut } = readProject(project, [data.cwd, start]);
  if (!rows.length) return {};
  return { systemMessage: renderCard(aggregate(rows), { repo: project.name, cut }) };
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
      out = handleSessionStart(data);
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
    const start = startFolder();
    const project = projectOf(cwd, start);
    const { rows, cut } = readProject(project, [cwd, start]);
    if (!rows.length) {
      process.stdout.write(
        'No context-cost data recorded yet for this repo.\n' +
        'Keep using Claude Code here (the PostToolUse hook records as you go), then run /context-hogs:leaderboard again.\n' +
        (cut ? CUT_NOTE + '\n' : '')
      );
      return;
    }
    const agg = aggregate(rows);
    process.stdout.write(renderCard(agg, { repo: project.name, cut }) + '\n');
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
    repoAt,
    projectOf,
    startFolder,
    olderRecords,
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
    renderCli,
    stateDir,
    readLedger,
    readProject,
    compactLedger,
  };
}
