#!/usr/bin/env node
/**
 * cache-tax - the comeback price of a cold prompt cache, shown before you pay it.
 *
 * Claude Code's main conversation rides a 1-hour prompt cache. Come back at
 * minute 59 and the next message costs cents; come back at minute 61 and the
 * whole context is re-written at the cache-write rate, which on Fable 5.1 is
 * 80x a cache read ($20 vs $0.25 per million tokens). The harness knows all of
 * this and shows none of it at the moment you press Enter. This plugin does.
 *
 * Three pieces, one file:
 *   UserPromptSubmit  - the guard. If the cache has lapsed and the context is
 *                       big, warns with the dollar figure (default) or, with
 *                       CACHE_TAX_BLOCK=1, refuses the prompt once so you can
 *                       /clear and hand off instead. Resend to proceed.
 *   SessionStart      - on resume or fork, prints what the first message will
 *                       cost, using the estimate Claude Code already computed.
 *   --statusline      - a one-line segment for your status line, minutes until
 *                       cold, context size, and the cold-comeback price. Reads
 *                       the native prompt_cache object when present (2.1.251+),
 *                       falls back to the transcript otherwise.
 *
 * Plus /cache-tax:status (--render) for the full card on demand.
 *
 * Everything is derived from the session transcript's own usage blocks or from
 * fields Claude Code sends. Prices are list rates read from prices.json next to
 * this script, and can be overridden. No network calls. Nothing leaves the machine.
 *
 * Setup as a plugin: /plugin install cache-tax@claude-code-hooks
 *
 * Status line wiring (plugins cannot ship one), in ~/.claude/settings.json:
 *   "statusLine": { "type": "command",
 *                   "command": "node ~/.claude/plugins/marketplaces/claude-code-hooks/plugins/cache-tax/cache-tax.js --statusline" }
 * or call it from your existing status line script and print its one line.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const LOG_DIR = path.join(HOME, '.claude', 'hooks-logs');
const STATE_DIR = path.join(HOME, '.claude', 'cache-tax');
const PROJECTS_DIR = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects');

const TTL_SEC = { '5m': 300, '1h': 3600 };
const BIG_TOKENS = Number(process.env.CACHE_TAX_BIG) || 50000;
const BLOCK = /^(1|true|yes)$/i.test(String(process.env.CACHE_TAX_BLOCK || ''));
const TAIL_BYTES = 4 * 1024 * 1024;

// List prices live in prices.json next to this script ($ per million tokens,
// with the effective date and source). CACHE_TAX_PRICES_FILE points at another
// copy; CACHE_TAX_PRICES='{"fable-5-1":[0.25,12.5,20]}' overrides single families.
const PRICES_FILE = process.env.CACHE_TAX_PRICES_FILE || path.join(__dirname, 'prices.json');

function num(x) { return typeof x === 'number' && Number.isFinite(x) && x >= 0; }

/**
 * One family entry to a list of tiers, cheapest context first. Accepts the
 * legacy [read, 5m write, 1h write] array, a flat {read, write5m, write1h}
 * object, or {tiers: [{maxContext, read, write5m, write1h}, ...]} for models
 * whose rate steps up past a context size. Returns null when malformed.
 */
function normalizeEntry(e) {
  let tiers;
  if (Array.isArray(e)) tiers = [{ read: e[0], write5m: e[1], write1h: e[2] }];
  else if (e && Array.isArray(e.tiers)) tiers = e.tiers;
  else if (e && typeof e === 'object') tiers = [e];
  else return null;
  const out = [];
  for (const t of tiers) {
    if (!t || !num(t.read) || !num(t.write5m) || !num(t.write1h)) return null;
    const max = t.maxContext == null ? null : t.maxContext;
    if (max != null && (!Number.isSafeInteger(max) || max <= 0)) return null;
    out.push({ maxContext: max, read: t.read, write5m: t.write5m, write1h: t.write1h });
  }
  if (!out.length) return null;
  out.sort((a, b) => (a.maxContext == null ? Infinity : a.maxContext) - (b.maxContext == null ? Infinity : b.maxContext));
  return out;
}

let tableCache = null;
// Strip known provider wrappers and Claude Code's context option, never model
// versions, snapshot dates, or arbitrary bracketed model modifiers.
function modelId(model) {
  let id = String(model || '').toLowerCase().replace(/\[1m\]$/, '');
  const bedrock = /^(?:(?:us|eu|apac|global)\.)?anthropic\.(?=claude-)/;
  if (bedrock.test(id)) id = id.replace(bedrock, '').replace(/-v1(?::0)?$/, '');
  return id.replace(/^claude-/, '');
}
function modelIds(key, entry) {
  const ids = entry && Object.hasOwn(entry, 'models') ? entry.models : [key];
  return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id).map(modelId) : [];
}
/** Price tiers and exact model-to-family mappings, with source metadata. */
function loadPriceTable() {
  if (tableCache) return tableCache;
  const t = { file: PRICES_FILE, effective: null, source: null, families: Object.create(null), models: Object.create(null), error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(PRICES_FILE, 'utf8'));
    t.effective = typeof raw.effective === 'string' ? raw.effective : null;
    t.source = typeof raw.source === 'string' ? raw.source : null;
    for (const [k, v] of Object.entries((raw && raw.families) || {})) {
      const tiers = normalizeEntry(v);
      if (tiers) {
        const key = k.toLowerCase();
        t.families[key] = tiers;
        for (const id of modelIds(key, v)) t.models[id] = key;
      }
    }
  } catch (e) { t.error = e.code || e.message; }
  tableCache = t;
  return t;
}

function pricing() {
  const table = loadPriceTable();
  const families = Object.assign(Object.create(null), table.families);
  const models = Object.assign(Object.create(null), table.models);
  let extra = {};
  try { extra = JSON.parse(process.env.CACHE_TAX_PRICES || '{}'); } catch (_) { extra = {}; }
  for (const [k, v] of Object.entries(extra || {})) {
    const tiers = normalizeEntry(v);
    if (tiers) {
      const key = k.toLowerCase();
      families[key] = tiers;
      // Family overrides keep the table's aliases. New keys match exactly;
      // an optional models list can add explicit aliases without wildcards.
      if (!Object.hasOwn(table.families, key) || Object.hasOwn(v, 'models')) {
        for (const id of modelIds(key, v)) models[id] = key;
      }
    }
  }
  return { families, models };
}
function prices() { return pricing().families; }

function family(model) {
  return pricing().models[modelId(model)] || null;
}
/** Rates for a model at a context size (tokens sent, cached or not). */
function priceFor(model, ctx) {
  const p = pricing();
  const f = p.models[modelId(model)];
  if (!f) return null;
  const tiers = p.families[f];
  const n = Number(ctx) || 0;
  const t = tiers.find(x => x.maxContext == null || n <= x.maxContext) || tiers[tiers.length - 1];
  return { family: f, read: t.read, write5m: t.write5m, write1h: t.write1h };
}

// ---------- transcript ----------

function parseUsageLine(line) {
  if (!line.includes('"assistant"') || !line.includes('"usage"')) return null;
  let o;
  try { o = JSON.parse(line); } catch (_) { return null; }
  if (!o || o.type !== 'assistant') return null;
  const msg = o.message || {};
  const u = msg.usage;
  if (!u) return null;
  const ts = Date.parse(o.timestamp || '');
  if (!Number.isFinite(ts)) return null;
  // Claude Code also writes local, synthetic assistant entries (orphaned-task
  // notices, aborted turns) with model "<synthetic>" and all-zero usage. They
  // carry a fresh timestamp and no context, so they must not count as a turn.
  if (String(msg.model || '').startsWith('<')) return null;
  const cc = u.cache_creation || {};
  const write = Number(u.cache_creation_input_tokens) || 0;
  const w5 = Number(cc.ephemeral_5m_input_tokens) || 0;
  const w1 = Number(cc.ephemeral_1h_input_tokens) || 0;
  const read = Number(u.cache_read_input_tokens) || 0;
  const input = Number(u.input_tokens) || 0;
  if (write + read + input === 0) return null;
  return {
    ts, model: msg.model || null, requestId: o.requestId || msg.id || null,
    write, w5, w1,
    read, input, ctx: write + read + input,
  };
}

// /compact and auto-compaction write a system row, never a usage row, so the
// newest usage block after one describes a context that no longer exists.
function parseBoundaryLine(line) {
  if (!line.includes('"compact_boundary"')) return null;
  let o;
  try { o = JSON.parse(line); } catch (_) { return null; }
  if (!o || o.type !== 'system' || o.subtype !== 'compact_boundary') return null;
  const ts = Date.parse(o.timestamp || '');
  if (!Number.isFinite(ts)) return null;
  const cm = o.compactMetadata || {};
  return { ts, trigger: cm.trigger === 'auto' ? 'auto' : 'manual', preTokens: Number(cm.preTokens) || 0, postTokens: Number(cm.postTokens) || 0 };
}

/**
 * Newest assistant usage block in a transcript. Reads only the tail. When a
 * compaction is newer than that block, the result carries it as `compacted`
 * and the block only supplies the model for pricing.
 */
function readLastUsage(transcriptPath) {
  if (!transcriptPath) return null;
  const p = transcriptPath.replace(/^~(?=$|\/)/, HOME);
  let fd; let size;
  try { size = fs.statSync(p).size; fd = fs.openSync(p, 'r'); } catch (_) { return null; }
  let boundary = null;
  try {
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const u = parseUsageLine(lines[i]);
      if (u) return boundary ? Object.assign(u, { compacted: boundary }) : u;
      if (!boundary) boundary = parseBoundaryLine(lines[i]);
    }
  } finally { fs.closeSync(fd); }
  return boundary ? { ts: boundary.ts, model: null, requestId: null, write: 0, w5: 0, w1: 0, read: 0, input: 0, ctx: 0, compacted: boundary } : null;
}

/** Whole-transcript totals for the card: writes, reads, dollars, full misses. */
function scanTranscript(transcriptPath) {
  const p = (transcriptPath || '').replace(/^~(?=$|\/)/, HOME);
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch (_) { return null; }
  const seen = new Set();
  const t = { requests: 0, write: 0, read: 0, writeUsd: 0, readUsd: 0, fullMisses: 0, fullMissUsd: 0, model: null };
  let prevCtx = 0;
  for (const line of text.split('\n')) {
    const u = parseUsageLine(line);
    if (!u) continue;
    if (u.requestId && seen.has(u.requestId)) continue;
    if (u.requestId) seen.add(u.requestId);
    const pr = priceFor(u.model, u.ctx);
    t.requests++; t.write += u.write; t.read += u.read; t.model = u.model || t.model;
    const wUsd = pr ? (u.w5 * pr.write5m + (u.write - u.w5) * pr.write1h) / 1e6 : null;
    // An unpriced contribution makes that total unknown, not free. Keep null
    // sticky so a later priced request cannot turn a partial sum into a total.
    if (u.write) t.writeUsd = pr && t.writeUsd != null ? t.writeUsd + wUsd : null;
    if (u.read) t.readUsd = pr && t.readUsd != null ? t.readUsd + u.read * pr.read / 1e6 : null;
    const full = prevCtx > 20000 && u.read < 0.5 * prevCtx && u.write > 0.5 * prevCtx;
    if (full) {
      t.fullMisses++;
      t.fullMissUsd = t.fullMissUsd != null && wUsd != null ? t.fullMissUsd + wUsd : null;
    }
    prevCtx = u.ctx;
  }
  return t;
}

/** Transcript for the current session when no payload names it (the skill path). */
function guessTranscript(cwd) {
  const slug = String(cwd || process.cwd()).replace(/[^a-zA-Z0-9]/g, '-');
  const dir = path.join(PROJECTS_DIR, slug);
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (sid) {
    // The skill's shell can cd while the transcript stays in the original project.
    // Probe just this filename. Never substitute a newer conversation for it.
    if (!/^[\w-]+$/.test(sid)) return null;
    const find = project => {
      const fp = path.join(project, sid + '.jsonl');
      // Links are followed: a projects folder or a transcript can live on another disk.
      try { return fs.statSync(fp, { throwIfNoEntry: false })?.isFile() ? fp : null; }
      catch (_) { return null; }
    };
    // Not here: a long project name may have been shortened and hashed.
    const here = find(dir);
    if (here) return here;
    try {
      for (const d of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
        if (d.name === slug || !(d.isDirectory() || d.isSymbolicLink())) continue;
        const fp = find(path.join(PROJECTS_DIR, d.name));
        if (fp) return fp;
      }
    } catch (_) { return null; }
    return null;
  }
  // Standalone --render has no session id.
  let best = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(dir, f);
      const m = fs.statSync(fp).mtimeMs;
      if (!best || m > best.m) best = { fp, m };
    }
  } catch (_) { return null; }
  return best ? best.fp : null;
}

// ---------- state and money ----------

function tierOf(u) {
  if (!u) return null;
  if (u.w1 > 0) return '1h';
  if (u.w5 > 0) return '5m';
  return null;
}

/** The cache-write rate of a price at a lifetime, or null with no price. */
function writeRateOf(pr, ttl) {
  return pr ? (ttl === '5m' ? pr.write5m : pr.write1h) : null;
}

/** Cache state now, from the newest usage block. */
function stateFrom(u, nowMs) {
  if (!u) return null;
  const ttl = tierOf(u) || (process.env.CACHE_TAX_TTL === '5m' ? '5m' : '1h');
  if (u.compacted) {
    // The summary has never been cached, so the first message writes it whatever
    // the clock says; the system prompt and tools in front of it are not in the
    // transcript, which makes the figure a floor. Nothing here is avoidable, so
    // the guard has nothing to say.
    const c = u.compacted;
    const pr = priceFor(u.model, c.postTokens);
    const writeRate = writeRateOf(pr, ttl);
    return {
      compacted: c, ttl, ageSec: Math.max(0, (nowMs - c.ts) / 1000), leftSec: 0, lapsedSec: 0, lapsed: false,
      ctx: c.postTokens, model: u.model, family: pr ? pr.family : null,
      rewriteUsd: writeRate != null && c.postTokens ? c.postTokens * writeRate / 1e6 : null,
      warmUsd: null, writeRate,
    };
  }
  const ageSec = Math.max(0, (nowMs - u.ts) / 1000);
  const leftSec = TTL_SEC[ttl] - ageSec;
  const pr = priceFor(u.model, u.ctx);
  const writeRate = writeRateOf(pr, ttl);
  return {
    ttl, ageSec, leftSec, lapsedSec: Math.max(0, -leftSec), lapsed: leftSec <= 0, ctx: u.ctx, model: u.model, family: pr ? pr.family : null,
    rewriteUsd: writeRate == null ? null : u.ctx * writeRate / 1e6,
    warmUsd: pr ? u.ctx * pr.read / 1e6 : null,
    writeRate,
  };
}

function fmtUsd(x) { return x == null ? 'n/a' : '$' + (x >= 100 ? x.toFixed(0) : x.toFixed(2)); }
function fmtTok(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n); }
function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h >= 24) return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  return h > 0 ? h + 'h' + String(m).padStart(2, '0') + 'm' : m + 'm';
}

// ---------- the three pieces ----------

/** One line for a status line. Native prompt_cache first, transcript second. */
function statusLine(payload, nowMs) {
  const pc = payload && payload.prompt_cache;
  const modelId = payload && payload.model && (payload.model.id || payload.model.display_name);
  if (pc && typeof pc === 'object' && pc.expires_at != null && pc.recache_tokens_if_cold != null) {
    const ttl = pc.ttl || '1h';
    const tokens = Number(pc.recache_tokens_if_cold) || 0;
    const pr = priceFor(modelId, tokens);
    const rate = writeRateOf(pr, ttl);
    const cold = rate == null ? null : tokens * rate / 1e6;
    const leftSec = Number(pc.expires_at) - nowMs / 1000;
    const warm = pc.warm !== false && leftSec > 0;
    const cause = pc.last_miss_cause && Array.isArray(pc.last_miss_cause.causes) && pc.last_miss_cause.causes.length
      ? ' · last miss ' + pc.last_miss_cause.causes[0] : '';
    if (warm) return `cache ${fmtDur(leftSec)} left · ${fmtTok(tokens)} · cold costs ${fmtUsd(cold)}${cause}`;
    return `cache COLD · next msg re-writes ${fmtTok(tokens)} = ${fmtUsd(cold)}${cause}`;
  }
  const u = readLastUsage(payload && payload.transcript_path);
  const st = stateFrom(u, nowMs);
  if (!st) return 'cache ?';
  if (st.compacted) return `cache reset by ${compactName(st.compacted)}` + (st.ctx ? ` · ${fmtTok(st.ctx)} carried · next msg writes ${st.rewriteUsd == null ? 'them fresh, price n/a' : `≥ ${fmtUsd(st.rewriteUsd)}`}` : ' · next msg writes the summary fresh');
  if (!st.lapsed) return `cache ${fmtDur(st.leftSec)} left · ${fmtTok(st.ctx)} · cold costs ${fmtUsd(st.rewriteUsd)}`;
  return `cache LAPSED ${fmtDur(st.lapsedSec)} ago · next msg re-writes ${fmtTok(st.ctx)} = ${fmtUsd(st.rewriteUsd)}`;
}

function compactName(c) { return c.trigger === 'auto' ? 'auto-compact' : '/compact'; }

function guardMessage(st) {
  const rate = st.writeRate == null ? 'the cache-write rate' : '$' + st.writeRate + '/MTok';
  const warm = st.warmUsd == null ? '' : ` (a warm turn would have cost ${fmtUsd(st.warmUsd)})`;
  return `cache-tax: the ${st.ttl} prompt cache lapsed ${fmtDur(st.lapsedSec)} ago. This message re-writes ` +
    `${st.ctx.toLocaleString('en-US')} tokens at ${rate} = ${fmtUsd(st.rewriteUsd)}${warm}. ` +
    `If most of that context is stale, /clear and start from a handoff note instead.`;
}

/** UserPromptSubmit. Returns {exit, stdout, stderr}. */
function guard(payload, nowMs) {
  // Slash commands (/clear, /compact, /cache-tax:status) are not the message that pays.
  if (payload && typeof payload.prompt === 'string' && payload.prompt.trimStart().startsWith('/')) return { exit: 0 };
  const u = readLastUsage(payload && payload.transcript_path);
  const st = stateFrom(u, nowMs);
  if (!st || st.compacted || !st.lapsed || st.ctx < BIG_TOKENS) return { exit: 0 };
  const msg = guardMessage(st);
  const sid = (payload && payload.session_id) || 'unknown';
  if (BLOCK) {
    const ackPath = path.join(STATE_DIR, sid + '.json');
    let ack = null;
    try { ack = JSON.parse(fs.readFileSync(ackPath, 'utf8')); } catch (_) { ack = null; }
    if (ack && ack.ts === u.ts) {
      // Already refused once for this exact state; the resend goes through.
      return { exit: 0, event: 'cache-tax.guard.ack', st };
    }
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(ackPath, JSON.stringify({ ts: u.ts })); } catch (_) { /* best effort */ }
    return { exit: 2, stderr: msg + ' Resend the same message to proceed.', event: 'cache-tax.guard.block', st };
  }
  return { exit: 0, stdout: JSON.stringify({ systemMessage: msg }), event: 'cache-tax.guard.warn', st };
}

/** SessionStart on resume or fork. */
function resume(payload, nowMs) {
  const src = payload && payload.source;
  if (src !== 'resume' && src !== 'fork') return { exit: 0 };
  if (payload.prompt_cache_likely_expired === true) {
    const usd = payload.estimated_cache_write_usd;
    const tok = Number(payload.context_tokens) || 0;
    const gap = Number(payload.seconds_since_last_response) || 0;
    const msg = `cache-tax: resuming after ${fmtDur(gap)}, the prompt cache is cold. The first message re-writes ` +
      `${tok.toLocaleString('en-US')} tokens${usd != null ? ', about ' + fmtUsd(Number(usd)) : ''}. ` +
      `If you only need the conclusions, /clear and paste a summary instead.`;
    return { exit: 0, stdout: JSON.stringify({ systemMessage: msg }), event: 'cache-tax.resume.cold' };
  }
  if (payload.prompt_cache_likely_expired === false) return { exit: 0 };
  // Older Claude Code without the resume fields: derive from the transcript.
  const st = stateFrom(readLastUsage(payload.transcript_path), nowMs);
  if (!st || st.compacted || !st.lapsed || st.ctx < BIG_TOKENS) return { exit: 0 };
  return { exit: 0, stdout: JSON.stringify({ systemMessage: guardMessage(st).replace('This message', 'The first message') }), event: 'cache-tax.resume.cold' };
}

/** /cache-tax:status card. */
function renderCard(transcriptPath, nowMs) {
  const u = readLastUsage(transcriptPath);
  const st = stateFrom(u, nowMs);
  if (!st) return 'cache-tax: no assistant usage found in the transcript yet.';
  const t = scanTranscript(transcriptPath) || {};
  const lines = [];
  lines.push(`cache-tax · ${st.model || 'unknown model'} · ${st.ttl} tier`);
  if (st.compacted) {
    const c = st.compacted;
    lines.push(`state       reset by ${compactName(c)} ${fmtDur(st.ageSec)} ago; the ${c.preTokens ? fmtTok(c.preTokens) + '-token ' : ''}context it replaced no longer applies`);
    lines.push(`context     ${st.ctx ? st.ctx.toLocaleString('en-US') + ' tokens carried' : 'size unknown'} (summary and kept turns; system prompt and tools are not in the transcript)`);
    lines.push(`cold cost   ${st.rewriteUsd == null ? 'n/a' : 'at least ' + fmtUsd(st.rewriteUsd)}, the first message writes the carried tokens fresh`);
  } else lines.push(st.lapsed
    ? `state       COLD, lapsed ${fmtDur(st.lapsedSec)} ago`
    : `state       warm, ${fmtDur(st.leftSec)} left`);
  if (!st.compacted) {
    lines.push(`context     ${st.ctx.toLocaleString('en-US')} tokens`);
    lines.push(`cold cost   ${fmtUsd(st.rewriteUsd)} to re-write it (warm turn ${fmtUsd(st.warmUsd)})`);
  }
  if (t.requests) {
    lines.push(`session     ${t.requests} requests · writes ${fmtTok(t.write)} tok ${fmtUsd(t.writeUsd)} · reads ${fmtTok(t.read)} tok ${fmtUsd(t.readUsd)}`);
    lines.push(`full misses ${t.fullMisses} (${fmtUsd(t.fullMissUsd)}), each one a re-write of the whole prefix`);
  }
  const pt = loadPriceTable();
  lines.push(pt.error
    ? Object.keys(prices()).length
      ? `prices      file unavailable (${pt.file}: ${pt.error}); using CACHE_TAX_PRICES where matched`
      : `prices      none loaded (${pt.file}: ${pt.error}), so unpriced dollar figures show n/a`
    : `prices      list rates effective ${pt.effective || 'unknown'}, from ${path.basename(pt.file)}${process.env.CACHE_TAX_PRICES ? ' + CACHE_TAX_PRICES' : ''}`);
  lines.push(st.compacted
    ? 'advice      nothing to avoid here. The compaction request already sent the old context once more; from now on only the summary is in play.'
    : st.lapsed
      ? 'advice      the next message pays the cold cost. /clear plus a handoff note is cheaper if most context is stale.'
      : 'advice      a message before the timer runs out refreshes the cache at the read rate.');
  return lines.join('\n');
}

// ---------- io ----------

function log(event, extra) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(path.join(LOG_DIR, day + '.jsonl'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), event }, extra || {})) + '\n');
  } catch (_) { /* logging is best effort */ }
}

// Waits for the end of the input. A synchronous read of a pipe gives up when the
// writer is slower than the reader, which a prompt larger than the pipe's buffer always is.
async function readStdin() {
  try {
    if (process.stdin.isTTY) return {};
    let raw = '';
    process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
    for await (const chunk of process.stdin) raw += chunk;
    return raw.trim() ? JSON.parse(raw) : {};
  } catch (_) { return {}; }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--render')) {
    // Never reads stdin: the skill runs it with no payload and an inherited stdin could block.
    const i = argv.indexOf('--transcript');
    const tp = (i >= 0 && argv[i + 1]) || process.env.CLAUDE_TRANSCRIPT_PATH || guessTranscript(process.cwd());
    process.stdout.write(renderCard(tp, Date.now()) + '\n');
    return 0;
  }
  const payload = await readStdin();
  const nowMs = Date.now(); // read after the input: the cache can lapse while a slow prompt arrives
  if (argv.includes('--statusline') || (!payload.hook_event_name && (payload.prompt_cache || payload.context_window))) {
    process.stdout.write(statusLine(payload, nowMs) + '\n');
    return 0;
  }
  let r = { exit: 0 };
  if (payload.hook_event_name === 'UserPromptSubmit') r = guard(payload, nowMs);
  else if (payload.hook_event_name === 'SessionStart') r = resume(payload, nowMs);
  if (r.event) log(r.event, { session_id: payload.session_id, ctx: r.st && r.st.ctx, usd: r.st && r.st.rewriteUsd });
  if (r.stdout) process.stdout.write(r.stdout + '\n');
  if (r.stderr) process.stderr.write(r.stderr + '\n');
  return r.exit;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
} else {
  module.exports = {
    family, priceFor, prices, normalizeEntry, loadPriceTable, PRICES_FILE,
    parseUsageLine, parseBoundaryLine, readLastUsage, scanTranscript, guessTranscript,
    tierOf, stateFrom, statusLine, guard, guardMessage, resume, renderCard,
    fmtUsd, fmtTok, fmtDur, BIG_TOKENS, TTL_SEC,
  };
}
