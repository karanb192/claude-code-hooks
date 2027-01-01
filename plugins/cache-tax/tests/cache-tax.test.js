#!/usr/bin/env node
/**
 * Tests for cache-tax.js
 *
 * Run: node --test plugins/cache-tax/tests/cache-tax.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate imported functions too: their paths and settings are captured at load.
// Resolved: Node takes a relative path after -r for a package name.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cache-tax-')));
for (const k of Object.keys(process.env)) if (k.startsWith('CACHE_TAX_')) delete process.env[k];
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_SESSION_ID;
delete process.env.CLAUDE_TRANSCRIPT_PATH;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const SCRIPT = path.join(__dirname, '..', 'cache-tax.js');
const mod = require(SCRIPT);
const { family, priceFor, normalizeEntry, loadPriceTable, PRICES_FILE, parseUsageLine, readLastUsage, scanTranscript, tierOf, stateFrom, statusLine, guard, resume, renderCard, fmtDur } = mod;

const HOUR = 3600 * 1000;

function usageLine({ ts, model = 'claude-fable-5-1', write = 0, read = 0, input = 2, tier = '1h', id }) {
  const cc = tier === '5m' ? { ephemeral_5m_input_tokens: write, ephemeral_1h_input_tokens: 0 }
    : { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write };
  return JSON.stringify({
    type: 'assistant', timestamp: new Date(ts).toISOString(), requestId: id || 'req_' + ts,
    message: { model, id: 'msg_' + ts, usage: { input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 10, cache_creation: cc } },
  });
}

function compactLine({ ts, pre = 562631, post = 16996, trigger = 'manual' }) {
  return JSON.stringify({
    type: 'system', subtype: 'compact_boundary', timestamp: new Date(ts).toISOString(), content: 'Conversation compacted', level: 'info',
    compactMetadata: { trigger, preTokens: pre, postTokens: post, durationMs: 137149 },
  });
}

function writeTranscript(dir, lines) {
  const p = path.join(dir, 'session.jsonl');
  fs.writeFileSync(p, lines.map(l => (typeof l === 'string' ? l : usageLine(l))).join('\n') + '\n');
  return p;
}

function run(payload, env = {}, args = []) {
  // Strip ambient CACHE_TAX_* so a developer's shell never changes the result.
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CACHE_TAX_')));
  const r = spawnSync('node', [SCRIPT, ...args], { input: JSON.stringify(payload), env: Object.assign(base, { HOME: tmp, USERPROFILE: tmp }, env), encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe('pricing', () => {
  it('maps explicit model ids to their price families', () => {
    assert.strictEqual(family('claude-fable-5-2'), 'fable-5-2');
    assert.strictEqual(family('claude-fable-5-1'), 'fable-5-1');
    assert.strictEqual(family('claude-fable-5'), 'fable-5');
    assert.strictEqual(family('claude-opus-5'), 'opus-5');
    assert.strictEqual(family('claude-opus-4-8'), 'opus-4');
    assert.strictEqual(family('claude-sonnet-5'), 'sonnet-5');
    assert.strictEqual(family('claude-sonnet-4-6'), 'sonnet');
    assert.strictEqual(family('something-else'), null);
  });
  it('prices every active canonical model and the deprecated Preview model', () => {
    const rows = [
      ['fable-5-2', 0.2, 10, 16], ['mythos-5-2', 0.2, 10, 16],
      ['fable-5-1', 0.25, 12.5, 20], ['mythos-5-1', 0.25, 12.5, 20],
      ['fable-5', 1, 12.5, 20], ['mythos-5', 1, 12.5, 20],
      ['opus-5-6', 0.2, 5, 8], ['sonnet-5-6', 0.1, 2.5, 4],
      ['opus-5-5', 0.2, 5, 8], ['opus-5', 0.5, 6.25, 10],
      ['opus-4-8', 0.5, 6.25, 10], ['opus-4-7', 0.5, 6.25, 10],
      ['opus-4-6', 0.5, 6.25, 10], ['opus-4-5-20251101', 0.5, 6.25, 10],
      ['sonnet-5-5', 0.1, 2.5, 4], ['sonnet-5', 0.2, 2.5, 4],
      ['sonnet-4-6', 0.3, 3.75, 6], ['haiku-5-5', 0.01, 0.125, 0.2],
      ['haiku-4-5-20251001', 0.1, 1.25, 2], ['mythos-preview', 2.5, 31.25, 50],
    ];
    for (const [id, ...rates] of rows) {
      const p = priceFor(`claude-${id}`, 100000);
      assert.ok(p, id);
      assert.deepStrictEqual([p.read, p.write5m, p.write1h], rates, id);
    }
    assert.strictEqual(priceFor('claude-mythos-preview', 1000000).write1h, 50);
  });
  it('accepts known provider wrappers and exact dated aliases without changing rates', () => {
    for (const prefix of ['anthropic.', 'us.anthropic.', 'eu.anthropic.', 'apac.anthropic.', 'global.anthropic.']) {
      for (const suffix of ['', '-v1', '-v1:0']) {
        assert.deepStrictEqual(priceFor(`${prefix}claude-opus-4-5-20251101${suffix}`), priceFor('claude-opus-4-5'));
      }
      assert.deepStrictEqual(priceFor(`${prefix}claude-opus-5-5`), priceFor('claude-opus-5-5'));
    }
    assert.deepStrictEqual(priceFor('CLAUDE-OPUS-5-5'), priceFor('claude-opus-5-5'));
    for (const [id, canonical] of [
      ['claude-opus-4-5@20251101', 'claude-opus-4-5'],
      ['claude-sonnet-4-5@20250929', 'claude-sonnet-4-5'],
      ['claude-haiku-4-5@20251001', 'claude-haiku-4-5'],
      ['claude-3-5-haiku@20241022', 'claude-3-5-haiku-20241022'],
      ['claude-3-5-haiku-latest', 'claude-3-5-haiku-20241022'],
    ]) assert.deepStrictEqual(priceFor(id), priceFor(canonical), id);
  });
  it('does not guess prices for unknown versions, snapshots, providers or retired models', () => {
    for (const id of [
      'claude-sonnet-99', 'claude-haiku-99', 'claude-opus-4-999', 'claude-opus-5-foo',
      'claude-fable-5-3', 'claude-mythos-preview-2', 'claude-mythos-preview-20260601',
      'claude-3-haiku-20240307', 'claude-3-opus-20240229', 'claude-sonnet-4-7',
      'claude-opus-4-5-20990101', 'claude-opus-4-5@20990101', 'claude-opus-4-5-latest',
      'claude-opus-5-7', 'claude-sonnet-5-7', 'claude-opus-5-5-v1', 'anthropic.claude-opus-5-5-v99:0',
      'vendor.claude-sonnet-4-6', 'foo-anthropic.claude-opus-5-5', 'anthropic.opus-5-5',
      'not-claude-opus-5-5', 'claude-opus-5-5-extra', 'sonnet', 'haiku', 'opus-4',
      '__proto__', 'constructor', 'toString', '', null,
    ]) {
      assert.strictEqual(family(id), null, String(id));
      assert.strictEqual(priceFor(id, 100000), null, String(id));
    }
  });
  it('normalizes the documented trailing 1M context option before provider wrappers', () => {
    for (const id of [
      'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-5-5', 'claude-fable-5-1',
      'anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-opus-4-6-v1:0',
      'global.anthropic.claude-opus-5-5',
    ]) {
      assert.deepStrictEqual(priceFor(`${id}[1m]`, 400000), priceFor(id, 400000), id);
      assert.strictEqual(family(`${id}[1m]`), family(id), id);
    }
    assert.deepStrictEqual(priceFor('CLAUDE-OPUS-4-6[1M]'), priceFor('claude-opus-4-6'));
    for (const id of [
      'claude-opus-99[1m]', 'claude-opus-4-999[1m]', 'claude-opus-5-5[2m]',
      'claude-opus-5-5[fast]', 'claude-opus-5-5[]', 'claude-opus-5-5[1m][1m]',
      'claude-opus-5-5[1m]-extra', 'claude-opus-5-5[1m', 'claude-opus-[1m]5-5',
    ]) assert.strictEqual(priceFor(id, 400000), null, id);
  });
  it('uses actual tokens for price tiers, not the 1M context option', () => {
    for (const ctx of [99999, 100000, 100001, 1000000]) {
      assert.deepStrictEqual(priceFor('claude-haiku-5-5[1m]', ctx), priceFor('claude-haiku-5-5', ctx));
    }
    assert.strictEqual(priceFor('claude-haiku-5-5[1m]', 100000).write1h, 0.2);
    assert.strictEqual(priceFor('claude-haiku-5-5[1m]', 100001).write1h, 1);
  });
  it('prices Sonnet 5 below Sonnet 4.x', () => {
    assert.deepStrictEqual([priceFor('claude-sonnet-5').read, priceFor('claude-sonnet-5').write5m, priceFor('claude-sonnet-5').write1h], [0.2, 2.5, 4]);
    assert.deepStrictEqual([priceFor('claude-sonnet-4-6').read, priceFor('claude-sonnet-4-6').write5m, priceFor('claude-sonnet-4-6').write1h], [0.3, 3.75, 6]);
  });
  it('prices every listed model from its own row', () => {
    const rate = (m, tokens) => { const p = priceFor(m, tokens); return [p.read, p.write5m, p.write1h]; };
    const old = [1.5, 18.75, 30], current = [0.5, 6.25, 10];
    assert.deepStrictEqual(rate('claude-opus-5-5'), [0.2, 5, 8]);
    assert.deepStrictEqual(rate('claude-sonnet-5-5'), [0.1, 2.5, 4]);
    assert.deepStrictEqual(rate('claude-mythos-5-1'), [0.25, 12.5, 20]);
    assert.deepStrictEqual(rate('claude-mythos-5'), [1, 12.5, 20]);
    assert.deepStrictEqual(rate('claude-3-5-haiku-20241022'), [0.08, 1, 1.6]);
    for (const m of ['claude-opus-4-1-20250805', 'claude-opus-4-20250514', 'claude-opus-4@20250514', 'claude-opus-4-1@20250805',
      'anthropic.claude-opus-4-1-20250805-v1:0', 'anthropic.claude-opus-4-20250514-v1:0', 'claude-opus-4-1', 'claude-opus-4-0']) {
      assert.deepStrictEqual(rate(m), old, m);
    }
    for (const m of ['claude-opus-4-5-20251101', 'claude-opus-4-5@20251101', 'anthropic.claude-opus-4-5-20251101-v1:0', 'claude-opus-4-6', 'claude-opus-4-8', 'claude-opus-5']) {
      assert.deepStrictEqual(rate(m), current, m);
    }
  });
  it('prices Haiku 5.5 by prompt length, and an override wins over the long row', () => {
    assert.deepStrictEqual([priceFor('claude-haiku-5-5', 100000).read, priceFor('claude-haiku-5-5', 100000).write1h], [0.01, 0.2]);
    assert.deepStrictEqual([priceFor('claude-haiku-5-5', 100001).read, priceFor('claude-haiku-5-5', 100001).write1h], [0.05, 1]);
    process.env.CACHE_TAX_PRICES = '{"haiku-5-5":[0.02,0.2,0.4]}';
    try { assert.strictEqual(priceFor('claude-haiku-5-5', 200000).write1h, 0.4); } finally { delete process.env.CACHE_TAX_PRICES; }
  });
  it('prices the 1h write at 80x the read on Fable 5.1', () => {
    const p = priceFor('claude-fable-5-1');
    assert.strictEqual(p.write1h / p.read, 80);
    assert.strictEqual(p.write5m, 12.5);
  });
  it('maps the 5.5 models ahead of their 5 and 4.x namesakes', () => {
    assert.strictEqual(family('claude-opus-5-5'), 'opus-5-5');
    assert.strictEqual(family('claude-sonnet-5-5'), 'sonnet-5-5');
    assert.strictEqual(family('claude-haiku-5-5'), 'haiku-5-5');
    assert.strictEqual(family('claude-haiku-4-5'), 'haiku');
  });
  it('prices Opus 4 and 4.1 at their own rates, not the Opus 4.5 - 4.8 rates', () => {
    for (const id of ['claude-opus-4-1-20250805', 'claude-opus-4-1', 'claude-opus-4-20250514', 'claude-opus-4-0', 'anthropic.claude-opus-4-20250514-v1:0']) {
      const p = priceFor(id, 100000);
      assert.deepStrictEqual([p.read, p.write5m, p.write1h], [1.5, 18.75, 30], id);
    }
    for (const id of ['claude-opus-4-5-20251101', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8']) {
      const p = priceFor(id, 100000);
      assert.deepStrictEqual([p.family, p.read, p.write5m, p.write1h], ['opus-4', 0.5, 6.25, 10], id);
    }
  });
  it('prices Opus 5.5 and Sonnet 5.5 at the 2026-10-07 list rates', () => {
    const o = priceFor('claude-opus-5-5', 300000);
    assert.deepStrictEqual([o.read, o.write5m, o.write1h], [0.2, 5, 8]);
    const s = priceFor('claude-sonnet-5-5', 300000);
    assert.deepStrictEqual([s.read, s.write5m, s.write1h], [0.1, 2.5, 4]);
  });
  it('steps Haiku 5.5 up a tier past 100k tokens of context', () => {
    const lo = priceFor('claude-haiku-5-5', 100000);
    assert.deepStrictEqual([lo.read, lo.write5m, lo.write1h], [0.01, 0.125, 0.2]);
    const hi = priceFor('claude-haiku-5-5', 100001);
    assert.deepStrictEqual([hi.read, hi.write5m, hi.write1h], [0.05, 0.625, 1]);
  });
  it('prices a cold Haiku 5.5 comeback at the tier its context lands in', () => {
    const now = Date.now();
    const st = stateFrom(parseUsageLine(usageLine({ model: 'claude-haiku-5-5', ts: now - 2 * HOUR, write: 1000, read: 199000 })), now);
    assert.ok(Math.abs(st.rewriteUsd - 200002 * 1 / 1e6) < 1e-9);
    assert.ok(Math.abs(st.warmUsd - 200002 * 0.05 / 1e6) < 1e-9);
  });
});

describe('prices.json', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'prices.json'), 'utf8'));
  it('is the file the script loads, and it loads cleanly', () => {
    assert.strictEqual(PRICES_FILE, path.join(__dirname, '..', 'prices.json'));
    const t = loadPriceTable();
    assert.strictEqual(t.error, null);
    assert.deepStrictEqual(Object.keys(t.families).sort(), Object.keys(raw.families).sort(), 'every family parses; none silently dropped');
  });
  it('records an ISO effective date and an https source', () => {
    assert.match(raw.effective, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isFinite(Date.parse(raw.effective)));
    assert.match(raw.source, /^https:\/\//);
  });
  it('records the Preview input source and cache-rate derivation', () => {
    const p = raw.families['mythos-preview'];
    assert.strictEqual(p.source, 'https://www.anthropic.com/glasswing');
    assert.match(p.cacheSource, /claude\.com\/docs\/en\/build-with-claude\/prompt-caching#pricing$/);
    assert.match(p.basis, /Derived from \$25\/MTok input/);
    assert.deepStrictEqual([p.read, p.write5m, p.write1h], [25 * 0.1, 25 * 1.25, 25 * 2]);
  });
  it('lists unique exact model aliases and routes each one to its own family', () => {
    const seen = new Set();
    for (const [key, entry] of Object.entries(raw.families)) {
      const ids = entry.models || [key];
      assert.ok(Array.isArray(ids) && ids.length, key);
      for (const id of ids) {
        assert.match(id, /^[a-z0-9-]+(?:@\d{8})?$/);
        assert.ok(!seen.has(id), `duplicate model ${id}`);
        seen.add(id);
        assert.strictEqual(family(`claude-${id}`), key, id);
      }
    }
  });
  it('has sane rates: lowercase keys, read <= 5m write <= 1h write, ascending tiers ending unbounded', () => {
    for (const [k, v] of Object.entries(raw.families)) {
      assert.strictEqual(k, k.toLowerCase(), k);
      assert.ok(typeof v.name === 'string' && v.name, `${k} has a display name`);
      const tiers = normalizeEntry(v);
      assert.ok(tiers, `${k} parses`);
      for (const t of tiers) assert.ok(t.read <= t.write5m && t.write5m <= t.write1h, `${k} rate order`);
      assert.strictEqual(tiers[tiers.length - 1].maxContext, null, `${k} last tier is unbounded`);
      for (let i = 1; i < tiers.length; i++) assert.ok(tiers[i - 1].maxContext < (tiers[i].maxContext == null ? Infinity : tiers[i].maxContext), `${k} tiers ascend`);
    }
  });
});

describe('price overrides and a missing table', () => {
  const now = Date.now();
  const pc = { warm: true, ttl: '1h', expires_at: now / 1000 + 1800, recache_tokens_if_cold: 400000 };
  it('accepts the legacy array form in CACHE_TAX_PRICES', () => {
    const r = run({ model: { id: 'claude-fable-5-1' }, prompt_cache: pc }, { CACHE_TAX_PRICES: '{"fable-5-1":[0.5,25,40]}' }, ['--statusline']);
    assert.match(r.out, /cold costs \$16\.00$/);
  });
  it('accepts a tiered object in CACHE_TAX_PRICES', () => {
    const r = run({ model: { id: 'claude-opus-5-5' }, prompt_cache: pc }, { CACHE_TAX_PRICES: '{"opus-5-5":{"tiers":[{"maxContext":200000,"read":0.2,"write5m":5,"write1h":8},{"read":0.4,"write5m":10,"write1h":16}]}}' }, ['--statusline']);
    assert.match(r.out, /cold costs \$6\.40$/);
  });
  it('keeps known family aliases and supports exact new model overrides', () => {
    process.env.CACHE_TAX_PRICES = JSON.stringify({
      sonnet: [1, 2, 3], 'claude-sonnet-99': [4, 5, 6],
      custom: { read: 7, write5m: 8, write1h: 9, models: ['claude-new-model', 'new-model@20261109'] },
    });
    try {
      assert.strictEqual(priceFor('claude-sonnet-4-6').write1h, 3);
      assert.strictEqual(priceFor('claude-sonnet-99').write1h, 6);
      assert.strictEqual(priceFor('claude-new-model').write1h, 9);
      assert.strictEqual(priceFor('claude-new-model@20261109').write1h, 9);
      assert.strictEqual(priceFor('claude-sonnet-99-extra'), null);
      assert.strictEqual(priceFor('claude-new-model-2'), null);
    } finally { delete process.env.CACHE_TAX_PRICES; }
  });
  it('lets exact model overrides take priority over a shared family', () => {
    for (const extra of [
      { sonnet: [1, 2, 3], 'sonnet-4-6': [4, 5, 6] },
      { 'sonnet-4-6': [4, 5, 6], sonnet: [1, 2, 3] },
    ]) {
      process.env.CACHE_TAX_PRICES = JSON.stringify(extra);
      try {
        assert.strictEqual(priceFor('claude-sonnet-4-6').write1h, 6);
        assert.strictEqual(priceFor('claude-sonnet-4-5').write1h, 3);
      } finally { delete process.env.CACHE_TAX_PRICES; }
    }
  });
  it('applies family and exact model overrides with the 1M context option', () => {
    process.env.CACHE_TAX_PRICES = JSON.stringify({
      'opus-4': [1, 2, 3], 'claude-opus-5-5[1m]': [4, 5, 6],
      custom: { read: 7, write5m: 8, write1h: 9, models: ['my-gateway-model[1m]'] },
    });
    try {
      assert.strictEqual(priceFor('claude-opus-4-6[1m]').write1h, 3);
      assert.strictEqual(priceFor('claude-opus-5-5[1m]').write1h, 6);
      assert.strictEqual(priceFor('claude-opus-5-5').write1h, 6);
      assert.strictEqual(priceFor('my-gateway-model[1m]').write1h, 9);
      assert.strictEqual(priceFor('my-gateway-model').write1h, 9);
    } finally { delete process.env.CACHE_TAX_PRICES; }
    const r = run({ model: { id: 'claude-opus-4-6[1m]' }, prompt_cache: { ...pc, warm: false, expires_at: 0 } }, {
      CACHE_TAX_PRICES_FILE: path.join(tmp, 'missing-1m-prices.json'),
      CACHE_TAX_PRICES: '{"opus-4-6":[1,2,3]}',
    }, ['--statusline']);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /400k = \$1\.20$/);
  });
  it('rejects malformed context thresholds without coercion or exceptions', () => {
    for (const maxContext of [{ toString: 'oops' }, {}, [], [100000], true, false, '100000', 'Infinity', 0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.strictEqual(normalizeEntry({ tiers: [{ maxContext, read: 1, write5m: 2, write1h: 3 }] }), null, JSON.stringify(maxContext));
    }
    assert.ok(normalizeEntry({ tiers: [{ maxContext: 100000, read: 0, write5m: 0, write1h: 0 }, { read: 1, write5m: 2, write1h: 3 }] }));
  });
  it('ignores a malformed tier override and still uses the built-in rates (integration)', () => {
    const r = run({ model: { id: 'claude-opus-5-5' }, prompt_cache: { ...pc, warm: false, expires_at: 0 } }, {
      CACHE_TAX_PRICES: JSON.stringify({ 'opus-5-5': { tiers: [{ maxContext: { toString: 'oops' }, read: 1, write5m: 2, write1h: 3 }] } }),
    }, ['--statusline']);
    assert.strictEqual(r.code, 0);
    assert.doesNotMatch(r.err, /TypeError|Cannot convert object to primitive value/);
    assert.match(r.out, /400k = \$3\.20$/);
  });
  it('skips malformed file entries while retaining valid ones and environment overrides', () => {
    const f = path.join(tmp, 'invalid-tier-prices.json');
    fs.writeFileSync(f, JSON.stringify({ families: {
      'opus-5-5': { tiers: [{ maxContext: { toString: 'oops' }, read: 1, write5m: 2, write1h: 3 }] },
      'sonnet-5-5': { read: 1, write5m: 2, write1h: 3 },
    } }));
    const cold = { ...pc, warm: false, expires_at: 0 };
    for (const [id, extra, expected] of [
      ['opus-5-5', {}, 'n/a'], ['sonnet-5-5', {}, '$1.20'],
      ['opus-5-5', { CACHE_TAX_PRICES: '{"opus-5-5":[1,2,4]}' }, '$1.60'],
    ]) {
      const r = run({ model: { id: `claude-${id}` }, prompt_cache: cold }, { CACHE_TAX_PRICES_FILE: f, ...extra }, ['--statusline']);
      assert.strictEqual(r.code, 0);
      assert.doesNotMatch(r.err, /TypeError|Cannot convert object to primitive value/);
      assert.ok(r.out.endsWith(`400k = ${expected}`), r.out);
    }
  });
  it('reads CACHE_TAX_PRICES_FILE instead of the bundled table', () => {
    const f = path.join(tmp, 'my-prices.json');
    fs.writeFileSync(f, JSON.stringify({ effective: '2027-01-01', source: 'https://example.com', families: { 'opus-5-5': { name: 'x', read: 1, write5m: 2, write1h: 3 } } }));
    const r = run({ model: { id: 'claude-opus-5-5' }, prompt_cache: pc }, { CACHE_TAX_PRICES_FILE: f }, ['--statusline']);
    assert.match(r.out, /cold costs \$1\.20$/);
  });
  it('degrades to token counts and n/a when the table is missing or broken, never crashing', () => {
    const missing = path.join(tmp, 'nope.json');
    // A fixed expired cache tests the fallback without racing a minute boundary.
    const cold = { ...pc, warm: false, expires_at: 0 };
    const r = run({ model: { id: 'claude-opus-5-5' }, prompt_cache: cold }, { CACHE_TAX_PRICES_FILE: missing }, ['--statusline']);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /^cache COLD · next msg re-writes 400k = n\/a$/);
    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, '{ not json');
    const broken = run({ model: { id: 'claude-opus-5-5' }, prompt_cache: cold }, { CACHE_TAX_PRICES_FILE: bad }, ['--statusline']);
    assert.strictEqual(broken.code, 0);
    assert.strictEqual(broken.out, r.out);
  });
  it('says on the card where its prices came from, or why there are none', () => {
    const p = writeTranscript(tmp, [{ ts: now - 3 * HOUR, write: 1000, read: 299000 }]);
    assert.match(run({}, {}, ['--render', '--transcript', p]).out, /prices      list rates effective \d{4}-\d{2}-\d{2}, from prices\.json/);
    const r = run({}, { CACHE_TAX_PRICES_FILE: path.join(tmp, 'nope.json') }, ['--render', '--transcript', p]);
    assert.match(r.out, /prices      none loaded \(.*nope\.json: ENOENT\)/);
    assert.match(r.out, /cold cost   n\/a/);
  });
  it('renders unavailable session spending as n/a with a missing or broken file', () => {
    const p = writeTranscript(tmp, [
      { ts: now - 4 * HOUR, write: 100000, id: 'a' },
      { ts: now - 3 * HOUR, write: 500, read: 100000, id: 'b' },
      { ts: now - 2 * HOUR, write: 100500, id: 'c' },
    ]);
    const bad = path.join(tmp, 'bad-totals.json');
    fs.writeFileSync(bad, '{ not json');
    for (const file of [path.join(tmp, 'nope.json'), bad]) {
      const r = run({}, { CACHE_TAX_PRICES_FILE: file }, ['--render', '--transcript', p]);
      assert.strictEqual(r.code, 0);
      assert.match(r.out, /session     3 requests · writes 201k tok n\/a · reads 100k tok n\/a/);
      assert.match(r.out, /full misses 1 \(n\/a\)/);
      assert.doesNotMatch(r.out, /\$0\.00/);
    }
  });
  it('uses and identifies valid overrides when the file is unavailable', () => {
    const p = writeTranscript(tmp, [{ ts: now - 3 * HOUR, write: 100000, read: 200000 }]);
    const bad = path.join(tmp, 'bad-overrides.json');
    fs.writeFileSync(bad, '{ not json');
    for (const file of [path.join(tmp, 'nope.json'), bad]) {
      const r = run({}, { CACHE_TAX_PRICES_FILE: file, CACHE_TAX_PRICES: '{"fable-5-1":[0.5,25,40]}' }, ['--render', '--transcript', p]);
      assert.strictEqual(r.code, 0);
      assert.match(r.out, /cold cost   \$12\.00/);
      assert.match(r.out, /session     1 requests · writes 100k tok \$4\.00 · reads 200k tok \$0\.10/);
      assert.match(r.out, /prices      file unavailable .*; using CACHE_TAX_PRICES where matched/);
      assert.doesNotMatch(r.out, /none loaded/);
    }
  });
});

describe('transcript parsing', () => {
  it('parses an assistant usage line and computes context', () => {
    const u = parseUsageLine(usageLine({ ts: 1000, write: 100, read: 900, input: 5 }));
    assert.strictEqual(u.ctx, 1005);
    assert.strictEqual(u.w1, 100);
    assert.strictEqual(tierOf(u), '1h');
  });
  it('ignores non-assistant lines and junk', () => {
    assert.strictEqual(parseUsageLine('{"type":"user","message":{"usage":{}}}'), null);
    assert.strictEqual(parseUsageLine('not json "assistant" "usage"'), null);
  });
  it('skips synthetic and zero-usage assistant entries', () => {
    const synthetic = JSON.stringify({ type: 'assistant', timestamp: new Date(3000).toISOString(), message: { model: '<synthetic>', id: 'syn', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } });
    assert.strictEqual(parseUsageLine(synthetic), null);
    const p = writeTranscript(tmp, [{ ts: 1000, write: 10, read: 90000 }, synthetic]);
    const u = readLastUsage(p);
    assert.strictEqual(u.ts, 1000, 'the real turn, not the synthetic one after it');
    assert.strictEqual(u.ctx, 90012);
  });
  it('readLastUsage returns the newest block', () => {
    const p = writeTranscript(tmp, [{ ts: 1000, write: 10, read: 0 }, { ts: 2000, write: 5, read: 50 }]);
    const u = readLastUsage(p);
    assert.strictEqual(u.ts, 2000);
    assert.strictEqual(u.ctx, 57);
  });
  it('scanTranscript counts full misses and dedupes streamed chunks', () => {
    const p = writeTranscript(tmp, [
      { ts: 1000, write: 100000, read: 0, id: 'a' },
      { ts: 2000, write: 500, read: 100000, id: 'b' },
      { ts: 2000, write: 500, read: 100000, id: 'b' },           // duplicate chunk
      { ts: 3000 + 2 * HOUR, write: 100500, read: 0, id: 'c' }, // full re-write
    ]);
    const t = scanTranscript(p);
    assert.strictEqual(t.requests, 3);
    assert.strictEqual(t.fullMisses, 1);
    assert.ok(t.fullMissUsd > 2, 'full miss priced at the 1h write rate');
  });
  it('keeps mixed-model totals unknown after an unpriced contribution', () => {
    const p = writeTranscript(tmp, [
      { ts: 1000, write: 100000, read: 1000, id: 'a' },
      { ts: 2000, model: 'unpriced-model', write: 100000, read: 1000, id: 'b' },
      { ts: 3000, write: 100000, read: 1000, id: 'c' },
    ]);
    const t = scanTranscript(p);
    assert.strictEqual(t.requests, 3);
    assert.strictEqual(t.write, 300000);
    assert.strictEqual(t.read, 3000);
    assert.strictEqual(t.fullMisses, 2);
    assert.strictEqual(t.writeUsd, null);
    assert.strictEqual(t.readUsd, null);
    assert.strictEqual(t.fullMissUsd, null);
  });
  it('keeps unsupported versions unavailable in status lines and session totals', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [
      { ts: now - 4 * HOUR, model: 'claude-haiku-4-5', write: 100000, read: 1000, id: 'a' },
      { ts: now - 3 * HOUR, model: 'claude-haiku-99', write: 100000, read: 1000, id: 'b' },
    ]);
    assert.strictEqual(scanTranscript(p).writeUsd, null);
    const r = run({}, {}, ['--render', '--transcript', p]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /cold cost   n\/a/);
    assert.match(r.out, /writes 200k tok n\/a · reads 2k tok n\/a/);
    const line = run({ model: { id: 'claude-sonnet-99' }, prompt_cache: { warm: false, ttl: '1h', expires_at: 0, recache_tokens_if_cold: 100000 } }, {}, ['--statusline']);
    assert.strictEqual(line.code, 0);
    assert.strictEqual(line.out, 'cache COLD · next msg re-writes 100k = n/a');
  });
  it('prices 1M-suffixed transcript usage and mixed session totals', () => {
    const p = writeTranscript(tmp, [
      { ts: 1000, model: 'claude-opus-5-5', write: 100000, read: 1000, input: 0, id: 'a' },
      { ts: 2000, model: 'claude-opus-5-5[1m]', write: 100000, read: 1000, input: 0, id: 'b' },
    ]);
    const t = scanTranscript(p);
    assert.strictEqual(t.writeUsd, 1.6);
    assert.strictEqual(t.readUsd, 0.0004);
    const r = run({}, {}, ['--render', '--transcript', p]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /writes 200k tok \$1\.60/);
    assert.doesNotMatch(r.out, /n\/a/);
  });
  it('does not mark absent cache usage as unpriced spending', () => {
    const p = writeTranscript(tmp, [
      { ts: 1000, model: 'unpriced-model', input: 1000, id: 'a' },
      { ts: 2000, write: 100000, read: 1000, id: 'b' },
    ]);
    const t = scanTranscript(p);
    assert.strictEqual(t.writeUsd, 2);
    assert.strictEqual(t.readUsd, 0.00025);
    assert.strictEqual(t.fullMissUsd, 0);
  });
  it('keeps explicit zero-dollar overrides distinct from unavailable rates', () => {
    const p = writeTranscript(tmp, [{ ts: Date.now(), write: 100000, read: 100000 }]);
    const r = run({}, { CACHE_TAX_PRICES: '{"fable-5-1":[0,0,0]}' }, ['--render', '--transcript', p]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /writes 100k tok \$0\.00 · reads 100k tok \$0\.00/);
    assert.doesNotMatch(r.out, /n\/a/);
  });
});

describe('state', () => {
  it('is warm inside the TTL and lapsed after it', () => {
    const now = Date.now();
    const warm = stateFrom(parseUsageLine(usageLine({ ts: now - 10 * 60000, write: 1000, read: 200000 })), now);
    assert.strictEqual(warm.lapsed, false);
    assert.ok(warm.leftSec > 49 * 60 && warm.leftSec <= 50 * 60);
    const cold = stateFrom(parseUsageLine(usageLine({ ts: now - 2 * HOUR, write: 1000, read: 200000 })), now);
    assert.strictEqual(cold.lapsed, true);
    assert.ok(cold.lapsedSec > 3599 && cold.lapsedSec <= 3600, 'lapsed counts from expiry, not from the last turn');
    assert.ok(Math.abs(cold.rewriteUsd - 201002 * 20 / 1e6) < 1e-6);
  });
  it('uses the 5m TTL when the last write was on the 5m tier', () => {
    const now = Date.now();
    const st = stateFrom(parseUsageLine(usageLine({ ts: now - 6 * 60000, write: 1000, read: 90000, tier: '5m' })), now);
    assert.strictEqual(st.ttl, '5m');
    assert.strictEqual(st.lapsed, true);
    assert.ok(Math.abs(st.rewriteUsd - 91002 * 12.5 / 1e6) < 1e-6);
  });
  it('formats durations', () => {
    assert.strictEqual(fmtDur(59 * 60), '59m');
    assert.strictEqual(fmtDur(29 * 3600), '1d 5h');
    assert.strictEqual(fmtDur(3600 + 60), '1h01m');
  });
});

describe('status line', () => {
  it('prefers the native prompt_cache object', () => {
    const now = Date.now();
    const line = statusLine({ model: { id: 'claude-fable-5-1' }, prompt_cache: { warm: true, ttl: '1h', expires_at: now / 1000 + 1800, recache_tokens_if_cold: 400000, last_miss_cause: { causes: ['ttl_expired_1h'] } } }, now);
    assert.match(line, /^cache 30m left · 400k · cold costs \$8\.00 · last miss ttl_expired_1h$/);
  });
  it('reports a cold cache from the native object', () => {
    const now = Date.now();
    const line = statusLine({ model: { id: 'claude-opus-5' }, prompt_cache: { warm: false, ttl: '1h', expires_at: now / 1000 - 5, recache_tokens_if_cold: 100000 } }, now);
    assert.match(line, /^cache COLD · next msg re-writes 100k = \$1\.00$/);
  });
  it('prices cold native 1M-context status lines (integration)', () => {
    for (const [id, cost] of [['claude-opus-5-5[1m]', '$3.20'], ['claude-opus-4-6[1m]', '$4.00']]) {
      const r = run({ model: { id }, prompt_cache: { warm: false, ttl: '1h', expires_at: 0, recache_tokens_if_cold: 400000 } }, {}, ['--statusline']);
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.out, `cache COLD · next msg re-writes 400k = ${cost}`);
    }
  });
  it('falls back to the transcript', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 2 * HOUR, write: 1000, read: 299000 }]);
    const line = statusLine({ transcript_path: p }, now);
    assert.match(line, /^cache LAPSED 1h00m ago · next msg re-writes 300k = \$6\.00$/);
  });
  it('falls back to the transcript when the native object is incomplete (right after compaction)', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 60000, write: 1000, read: 99000 }]);
    const line = statusLine({ transcript_path: p, model: { id: 'claude-fable-5-1' }, prompt_cache: { warm: true, ttl: '1h', expires_at: now / 1000 + 3540, recache_tokens_if_cold: null } }, now);
    assert.match(line, /^cache 59m left · 100k · cold costs \$2\.00$/);
  });
  it('prints a placeholder when nothing is known', () => {
    assert.strictEqual(statusLine({ transcript_path: path.join(tmp, 'missing.jsonl') }, Date.now()), 'cache ?');
  });
});

describe('guard (UserPromptSubmit)', () => {
  it('stays silent while warm', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 60000, write: 1000, read: 299000 }]);
    assert.deepStrictEqual(guard({ transcript_path: p, session_id: 's1' }, now), { exit: 0 });
  });
  it('ignores slash commands even when cold', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 3 * HOUR, write: 1000, read: 299000 }]);
    assert.deepStrictEqual(guard({ transcript_path: p, session_id: 's1', prompt: '/clear' }, now), { exit: 0 });
    assert.notStrictEqual(guard({ transcript_path: p, session_id: 's1', prompt: 'hi' }, now).exit, undefined);
  });
  it('stays silent when the context is small', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 3 * HOUR, write: 1000, read: 2000 }]);
    assert.deepStrictEqual(guard({ transcript_path: p, session_id: 's1' }, now), { exit: 0 });
  });
  it('warns with the dollar figure when lapsed (integration, exit 0)', () => {
    const p = writeTranscript(tmp, [{ ts: Date.now() - 3 * HOUR, write: 1000, read: 299000 }]);
    const r = run({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-warn' }, { CACHE_TAX_BLOCK: '' });
    assert.strictEqual(r.code, 0);
    const o = JSON.parse(r.out);
    assert.match(o.systemMessage, /the 1h prompt cache lapsed 2h00m ago/);
    assert.match(o.systemMessage, /300,002 tokens at \$20\/MTok = \$6\.00/);
  });
  it('blocks once, then lets the resend through (integration, exit 2 then 0)', () => {
    const p = writeTranscript(tmp, [{ ts: Date.now() - 3 * HOUR, write: 1000, read: 299000 }]);
    const home = fs.mkdtempSync(path.join(tmp, 'home-'));
    const env = { CACHE_TAX_BLOCK: '1', HOME: home };
    const first = run({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-block' }, env);
    assert.strictEqual(first.code, 2);
    assert.match(first.err, /Resend the same message to proceed/);
    const second = run({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-block' }, env);
    assert.strictEqual(second.code, 0);
    assert.strictEqual(second.out, '');
  });
});

describe('resume (SessionStart)', () => {
  it('uses the native estimate on a cold resume', () => {
    const r = resume({ source: 'resume', prompt_cache_likely_expired: true, seconds_since_last_response: 5400, context_tokens: 182340, estimated_cache_write_usd: 1.1396 }, Date.now());
    assert.strictEqual(r.exit, 0);
    const o = JSON.parse(r.stdout);
    assert.match(o.systemMessage, /resuming after 1h30m/);
    assert.match(o.systemMessage, /182,340 tokens, about \$1\.14/);
  });
  it('is silent on startup and on a warm resume', () => {
    assert.deepStrictEqual(resume({ source: 'startup' }, Date.now()), { exit: 0 });
    assert.deepStrictEqual(resume({ source: 'resume', prompt_cache_likely_expired: false }, Date.now()), { exit: 0 });
  });
  it('falls back to the transcript on older Claude Code', () => {
    const p = writeTranscript(tmp, [{ ts: Date.now() - 3 * HOUR, write: 1000, read: 299000 }]);
    const r = resume({ source: 'resume', transcript_path: p }, Date.now());
    assert.match(JSON.parse(r.stdout).systemMessage, /The first message re-writes 300,002 tokens/);
  });
});

describe('card (--render)', () => {
  it('looks up the session in the configured projects folder even after cd', () => {
    const config = path.join(tmp, 'custom');
    const dir = path.join(config, 'projects', '-original-project');
    fs.mkdirSync(dir, { recursive: true });
    writeTranscript(dir, [{ ts: Date.now(), write: 1000 }]);
    const env = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'session' };
    const r = run({}, env, ['--render']);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /cache-tax · claude-fable-5-1/);
  });
  it('uses the exact session even when another transcript is newer', () => {
    const config = path.join(tmp, 'same-project');
    const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
    const dir = path.join(config, 'projects', slug);
    fs.mkdirSync(dir, { recursive: true });
    const p = writeTranscript(dir, [{ ts: Date.now(), write: 1000 }]);
    fs.utimesSync(p, 1, 1);
    fs.writeFileSync(path.join(dir, 'newer.jsonl'), usageLine({ ts: Date.now(), model: 'claude-opus-5' }));
    const env = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'session' };
    assert.match(run({}, env, ['--render']).out, /cache-tax · claude-fable-5-1/);
  });
  it('never shows a different session when the requested transcript is missing', () => {
    const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
    const dir = path.join(tmp, '.claude', 'projects', slug);
    fs.mkdirSync(dir, { recursive: true });
    const p = writeTranscript(dir, [{ ts: Date.now(), write: 1000 }]);
    const env = { CLAUDE_CODE_SESSION_ID: 'missing' };
    assert.match(run({}, env, ['--render']).out, /no assistant usage/);
    assert.match(run({}, env, ['--render', '--transcript', p]).out, /cache-tax ·/);
    assert.match(run({}, { ...env, CLAUDE_TRANSCRIPT_PATH: p }, ['--render']).out, /cache-tax ·/);
  });
  it('follows a linked project folder and a linked transcript to the session', (t) => {
    const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-');
    const real = path.join(tmp, 'other-disk');
    fs.mkdirSync(real, { recursive: true });
    const p = writeTranscript(real, [{ ts: Date.now(), write: 1000 }]);
    // The folder of this project, a folder of another project, and one transcript file.
    const configs = ['linked-here', 'linked-elsewhere', 'linked-file'].map(name => path.join(tmp, name));
    for (const config of configs) fs.mkdirSync(path.join(config, 'projects', '-plain'), { recursive: true });
    try {
      fs.symlinkSync(real, path.join(configs[0], 'projects', slug), 'dir');
      fs.symlinkSync(real, path.join(configs[1], 'projects', '-original-project'), 'dir');
      fs.symlinkSync(p, path.join(configs[2], 'projects', '-plain', 'session.jsonl'));
    } catch (_) { return t.skip('links cannot be made here'); }
    for (const config of configs) {
      const env = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: 'session' };
      assert.match(run({}, env, ['--render']).out, /cache-tax · claude-fable-5-1/, config);
    }
  });
  it('uses the newest transcript in the sanitized project folder without a session id', () => {
    const dir = path.join(tmp, '.claude', 'projects', '-work-my-app');
    fs.mkdirSync(dir, { recursive: true });
    const p = writeTranscript(dir, [{ ts: Date.now(), write: 1000 }]);
    const older = path.join(dir, 'older.jsonl');
    fs.writeFileSync(older, '');
    fs.utimesSync(older, 1, 1);
    for (const cwd of ['/work/my_app', '/work/my app', '/work/my+app']) {
      assert.strictEqual(mod.guessTranscript(cwd), p);
    }
  });
  it('renders state, cost and session totals', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 4 * HOUR, write: 100000, read: 0, id: 'a' }, { ts: now - 3 * HOUR, write: 500, read: 100000, id: 'b' }]);
    const card = renderCard(p, now);
    assert.match(card, /cache-tax · claude-fable-5-1 · 1h tier/);
    assert.match(card, /COLD, lapsed 2h00m ago/);
    assert.match(card, /cold cost   \$2\.01/);
    assert.match(card, /session     2 requests/);
    const r = run({}, {}, ['--render', '--transcript', p]);
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /cache-tax ·/);
  });
});

describe('compaction', () => {
  it('reads the boundary and keeps the older block for pricing', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000 }, compactLine({ ts: now - 60000 })]);
    const u = readLastUsage(p);
    assert.strictEqual(u.model, 'claude-fable-5-1');
    assert.deepStrictEqual(u.compacted, { ts: u.compacted.ts, trigger: 'manual', preTokens: 562631, postTokens: 16996 });
    const st = stateFrom(u, now);
    assert.strictEqual(st.lapsed, false);
    assert.strictEqual(st.ctx, 16996);
    assert.ok(Math.abs(st.rewriteUsd - 0.33992) < 1e-6);
  });
  it('a newer turn after the boundary wins, so the state heals itself', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000 }, compactLine({ ts: now - 120000 }), { ts: now - 60000, write: 39967, read: 30516 }]);
    const u = readLastUsage(p);
    assert.strictEqual(u.compacted, undefined);
    assert.strictEqual(u.ctx, 70485);
  });
  it('status line shows the carried size and a floor, never the old context', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000 }, compactLine({ ts: now - 60000 })]);
    assert.strictEqual(statusLine({ transcript_path: p }, now), 'cache reset by /compact · 17k carried · next msg writes ≥ $0.34');
    const q = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000 }, compactLine({ ts: now - 60000, trigger: 'auto' })]);
    assert.match(statusLine({ transcript_path: q }, now), /^cache reset by auto-compact · 17k carried/);
  });
  it('guard and resume stay silent after a compaction even when the old context was big and cold', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000 }, compactLine({ ts: now - 60000 })]);
    assert.deepStrictEqual(guard({ transcript_path: p, session_id: 's-compact', prompt: 'hi' }, now), { exit: 0 });
    const r = run({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-compact-block', prompt: 'hi' }, { CACHE_TAX_BLOCK: '1' });
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.out, '');
    assert.deepStrictEqual(resume({ source: 'resume', transcript_path: p }, now), { exit: 0 });
  });
  it('card explains the reset', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 6 * HOUR, write: 1000, read: 561000, id: 'a' }, compactLine({ ts: now - 60000 })]);
    const card = renderCard(p, now);
    assert.match(card, /state       reset by \/compact 1m ago; the 563k-token context it replaced no longer applies/);
    assert.match(card, /context     16,996 tokens carried/);
    assert.match(card, /cold cost   at least \$0\.34/);
    assert.doesNotMatch(card, /COLD, lapsed/);
  });
  it('prices the carried tokens at the five-minute rate on a five-minute cache', () => {
    const now = Date.now();
    for (const [trigger, name] of [['manual', '/compact'], ['auto', 'auto-compact']]) {
      const p = writeTranscript(tmp, [{ ts: now - 180000, model: 'claude-opus-5-6', write: 2000, read: 97998, tier: '5m' }, compactLine({ ts: now - 60000, post: 100000, trigger })]);
      assert.strictEqual(statusLine({ transcript_path: p }, now), `cache reset by ${name} · 100k carried · next msg writes ≥ $0.50`);
      assert.match(renderCard(p, now), /cold cost   at least \$0\.50/);
      assert.strictEqual(stateFrom(readLastUsage(p), now).writeRate, 5);
    }
  });
  it('takes the lifetime from CACHE_TAX_TTL when the last request before the compaction wrote nothing', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 180000, model: 'claude-opus-5-6', read: 99998 }, compactLine({ ts: now - 60000, post: 100000 })]);
    assert.match(run({ transcript_path: p }, { CACHE_TAX_TTL: '5m' }, ['--statusline']).out, /next msg writes ≥ \$0\.50$/);
    assert.match(run({ transcript_path: p }, {}, ['--statusline']).out, /next msg writes ≥ \$0\.80$/);
  });
  it('picks the price tier by the carried tokens, not the context they replaced', () => {
    const now = Date.now();
    for (const [post, rate] of [[100000, 0.125], [100001, 0.625]]) {
      const p = writeTranscript(tmp, [{ ts: now - 180000, model: 'claude-haiku-5-5', write: 1000, read: 399000, tier: '5m' }, compactLine({ ts: now - 60000, post })]);
      assert.strictEqual(stateFrom(readLastUsage(p), now).writeRate, rate, String(post));
    }
  });
  it('gives no floor for a model with no price', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [{ ts: now - 180000, model: 'claude-opus-99', write: 2000, read: 97998 }, compactLine({ ts: now - 60000, post: 100000 })]);
    assert.strictEqual(statusLine({ transcript_path: p }, now), 'cache reset by /compact · 100k carried · next msg writes them fresh, price n/a');
  });
  it('a boundary with no usage before it still renders', () => {
    const now = Date.now();
    const p = writeTranscript(tmp, [compactLine({ ts: now - 60000, post: 0 })]);
    assert.strictEqual(statusLine({ transcript_path: p }, now), 'cache reset by /compact · next msg writes the summary fresh');
  });
});

// Loaded with node -r: reports each part the script reads. setImmediate runs
// after the script has taken that part, so the next one cannot be joined to it.
const reportReads = path.join(tmp, 'report-reads.js');
fs.writeFileSync(reportReads, `
const { push } = process.stdin;
process.stdin.push = function (part, ...rest) {
  const more = push.call(this, part, ...rest);
  if (part) setImmediate(() => process.send('read'));
  return more;
};
`);

// Writes each part only after the script has read the one before it.
function runInParts(parts, env = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CACHE_TAX_')));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', reportReads, SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'], env: Object.assign(base, { HOME: tmp, USERPROFILE: tmp }, env),
    });
    const left = [...parts];
    const next = () => (left.length ? child.stdin.write(left.shift()) : child.stdin.end());
    let reads = 0;
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.stdin.on('error', () => {}); // a script that stops reading early closes the pipe
    child.on('message', () => { reads++; next(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, reads, out: out.trim(), err: err.trim() }));
    next();
  });
}

describe('reading the input', () => {
  const lapsed = () => writeTranscript(tmp, [{ ts: Date.now() - 3 * HOUR, write: 1000, read: 299000 }]);
  it('warns when the prompt is larger than a pipe holds at once', () => {
    const r = run({ hook_event_name: 'UserPromptSubmit', transcript_path: lapsed(), session_id: 's-large', prompt: 'x'.repeat(1024 * 1024) }, { CACHE_TAX_BLOCK: '' });
    assert.strictEqual(r.code, 0);
    assert.match(JSON.parse(r.out).systemMessage, /the 1h prompt cache lapsed 2h00m ago/);
  });
  it('warns when the input arrives in parts, each after the one before was read', async () => {
    const text = JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: lapsed(), session_id: 's-parts', prompt: 'hi' });
    const r = await runInParts([text.slice(0, 20), text.slice(20, 60), text.slice(60)], { CACHE_TAX_BLOCK: '' });
    assert.strictEqual(r.reads, 3);
    assert.strictEqual(r.code, 0);
    assert.match(JSON.parse(r.out).systemMessage, /the 1h prompt cache lapsed 2h00m ago/);
  });
  it('judges by the clock at the end of the input, not at the start', () => {
    // Loaded with node -r: ten minutes pass at the moment the first input is read.
    const timePasses = path.join(tmp, 'time-passes.js');
    fs.writeFileSync(timePasses, `
const { now } = Date;
let passed = 0;
Date.now = () => now() + passed;
const { push } = process.stdin;
process.stdin.push = function (part, ...rest) {
  if (part) passed = 10 * 60 * 1000;
  return push.call(this, part, ...rest);
};
`);
    // A 5m cache written a minute ago: warm when the script starts, lapsed once the input is in.
    const p = writeTranscript(tmp, [{ ts: Date.now() - 60000, write: 1000, read: 299000, tier: '5m' }]);
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CACHE_TAX_')));
    const r = spawnSync(process.execPath, ['-r', timePasses, SCRIPT], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-clock', prompt: 'hi' }),
      env: Object.assign(base, { HOME: tmp, USERPROFILE: tmp, CACHE_TAX_BLOCK: '' }), encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0);
    assert.match(JSON.parse(r.stdout).systemMessage, /the 5m prompt cache lapsed/);
    // The same cache is warm for a script whose clock does not move.
    assert.strictEqual(run({ hook_event_name: 'UserPromptSubmit', transcript_path: p, session_id: 's-clock', prompt: 'hi' }, { CACHE_TAX_BLOCK: '' }).out, '');
  });
  it('keeps a character whole when its bytes arrive in two parts', async () => {
    const home = fs.mkdtempSync(path.join(tmp, 'home-'));
    const id = 's-\u{1F680}-cut';
    const bytes = Buffer.from(JSON.stringify({ hook_event_name: 'UserPromptSubmit', transcript_path: lapsed(), session_id: id, prompt: 'hi' }), 'utf8');
    const cut = bytes.indexOf(0xf0) + 2; // inside the four bytes of the emoji
    const r = await runInParts([bytes.subarray(0, cut), bytes.subarray(cut)], { CACHE_TAX_BLOCK: '', HOME: home, USERPROFILE: home });
    assert.strictEqual(r.reads, 2);
    assert.strictEqual(r.code, 0);
    const logDir = path.join(home, '.claude', 'hooks-logs');
    const lines = fs.readdirSync(logDir).flatMap((f) => fs.readFileSync(path.join(logDir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
    assert.deepStrictEqual(lines.map((l) => l.session_id), [id]);
  });
  it('blocks a large prompt once when blocking is on', () => {
    const home = fs.mkdtempSync(path.join(tmp, 'home-'));
    const r = run({ hook_event_name: 'UserPromptSubmit', transcript_path: lapsed(), session_id: 's-large-block', prompt: 'x'.repeat(1024 * 1024) }, { CACHE_TAX_BLOCK: '1', HOME: home });
    assert.strictEqual(r.code, 2);
    assert.match(r.err, /Resend the same message to proceed/);
  });
});

describe('dispatch', () => {
  it('ignores unrelated hook events and empty input', () => {
    assert.strictEqual(run({ hook_event_name: 'PreToolUse' }).code, 0);
    const r = spawnSync('node', [SCRIPT], { input: '', encoding: 'utf8' });
    assert.strictEqual(r.status, 0);
  });
  it('treats a status line payload without a flag as a status line', () => {
    const now = Date.now();
    const payload = { model: { id: 'claude-fable-5-1' }, context_window: {}, prompt_cache: { warm: true, ttl: '1h', expires_at: now / 1000 + 600, recache_tokens_if_cold: 50000 } };
    assert.strictEqual(statusLine(payload, now), 'cache 10m left · 50k · cold costs $1.00');
    // The process reads its own clock when it starts, so its minutes are not exact.
    assert.match(run(payload).out, /^cache \d+m left · 50k · cold costs \$1\.00$/);
  });
});
