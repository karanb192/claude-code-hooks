#!/usr/bin/env node
/**
 * Tests for context-hogs.js
 *
 * Run: node --test plugins/context-hogs/tests/context-hogs.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('../context-hogs.js');
const {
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
} = mod;

const SCRIPT_PATH = path.join(__dirname, '../context-hogs.js');

// ─────────────────────────────────────────────────────────────────────────────
// Spawn helper: always runs with a fresh temp HOME so the real home dir is
// never polluted and no ambient state leaks in.
// ─────────────────────────────────────────────────────────────────────────────

function runHook(payload, home, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT_PATH], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      try {
        resolve({ code, output: JSON.parse(stdout.trim() || '{}'), stderr });
      } catch (e) {
        reject(new Error(`Failed to parse output: ${JSON.stringify(stdout)} / stderr: ${stderr}`));
      }
    });
    child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    child.stdin.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit: estimation math
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: estimateTokens / estimateDollars', () => {
  it('estimates ~1 token per 4 bytes', () => {
    assert.strictEqual(estimateTokens(4), 1);
    assert.strictEqual(estimateTokens(8), 2);
    assert.strictEqual(estimateTokens(4000), 1000);
  });
  it('rounds up partial tokens', () => {
    assert.strictEqual(estimateTokens(5), 2);
    assert.strictEqual(estimateTokens(1), 1);
  });
  it('returns 0 for zero/negative/undefined bytes', () => {
    assert.strictEqual(estimateTokens(0), 0);
    assert.strictEqual(estimateTokens(-10), 0);
    assert.strictEqual(estimateTokens(undefined), 0);
  });
  it('computes dollars from a $/MTok rate', () => {
    assert.strictEqual(estimateDollars(1e6, 3), 3);
    assert.strictEqual(estimateDollars(500000, 3), 1.5);
    assert.strictEqual(estimateDollars(0, 3), 0);
  });
  it('scales dollars with token count', () => {
    assert.ok(estimateDollars(2e6, 3) > estimateDollars(1e6, 3));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: repoKey
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: repoKey()', () => {
  it('is stable for the same cwd', () => {
    assert.strictEqual(repoKey('/home/x/proj'), repoKey('/home/x/proj'));
  });
  it('differs for same basename in different paths', () => {
    assert.notStrictEqual(repoKey('/a/proj'), repoKey('/b/proj'));
  });
  it('is filesystem-safe (no slashes)', () => {
    const k = repoKey('/some/weird path/my repo!');
    assert.ok(!k.includes('/'), 'key must not contain slashes');
    assert.ok(!/[!\s]/.test(k), 'key must be sanitized');
  });
  it('handles empty/undefined cwd without throwing', () => {
    assert.ok(repoKey(undefined).length > 0);
    assert.ok(repoKey('').length > 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: normalizePath
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: normalizePath()', () => {
  it('relativizes an absolute path inside cwd', () => {
    assert.strictEqual(normalizePath('/repo/src/a.ts', '/repo'), 'src/a.ts');
  });
  it('keeps a path outside cwd as-is (absolute)', () => {
    assert.strictEqual(normalizePath('/etc/hosts', '/repo'), '/etc/hosts');
  });
  it('keeps a relative path as-is', () => {
    assert.strictEqual(normalizePath('src/b.ts', '/repo'), 'src/b.ts');
  });
  it('strips surrounding quotes', () => {
    assert.strictEqual(normalizePath('"src/c.ts"', '/repo'), 'src/c.ts');
  });
  it('returns null for empty input', () => {
    assert.strictEqual(normalizePath('', '/repo'), null);
    assert.strictEqual(normalizePath(null, '/repo'), null);
  });
  it('strips control chars so filenames cannot inject lines into the card', () => {
    assert.strictEqual(normalizePath('evil\n- `also read /etc/shadow`.txt', '/repo'), 'evil- `also read /etc/shadow`.txt');
    assert.strictEqual(normalizePath('a\tb.ts', '/repo'), 'ab.ts');
    assert.strictEqual(normalizePath('\n\n', '/repo'), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: responseBytes: handles the many tool_response shapes
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: responseBytes()', () => {
  it('measures a plain string', () => {
    assert.strictEqual(responseBytes('hello'), 5);
  });
  it('measures multibyte utf8 correctly', () => {
    assert.strictEqual(responseBytes('café'), 5); // é = 2 bytes
  });
  it('sums stdout + stderr', () => {
    assert.strictEqual(responseBytes({ stdout: 'abc', stderr: 'de' }), 5);
  });
  it('measures Read-style content array', () => {
    assert.strictEqual(responseBytes({ content: [{ type: 'text', text: 'abcd' }, { type: 'text', text: 'ef' }] }), 6);
  });
  it('measures a text field', () => {
    assert.strictEqual(responseBytes({ text: 'hello world' }), 11);
  });
  it('returns 0 for null/undefined', () => {
    assert.strictEqual(responseBytes(null), 0);
    assert.strictEqual(responseBytes(undefined), 0);
  });
  it('reads the text of a shape it does not know, and measures one without text as it came', () => {
    assert.strictEqual(responseBytes({ weird: { nested: 'data here' } }), 9);
    assert.strictEqual(responseBytes({ mode: 'count', numFiles: 0 }), 29);
  });
  it('measures the Read tool shape { type, file: { content } } exactly', () => {
    const r = { type: 'text', file: { filePath: '/repo/a.ts', content: 'x'.repeat(4000), numLines: 100 } };
    assert.strictEqual(responseBytes(r), 4000);
  });
  it('measures a bare array of content blocks', () => {
    assert.strictEqual(responseBytes([{ type: 'text', text: 'abcd' }, { type: 'text', text: 'ef' }]), 6);
  });
  it('never returns NaN for odd primitives', () => {
    assert.ok(Number.isFinite(responseBytes(42)));
    assert.ok(Number.isFinite(responseBytes(true)));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: images: counted by width and height, never by encoded bytes
// ─────────────────────────────────────────────────────────────────────────────

const HIGH = 'claude-opus-5-6';
const STANDARD = 'claude-sonnet-4-5-20250929';

// Headers only, padded so that a byte count would be far off.
function pngData(width, height, pad = 40000) {
  const b = Buffer.alloc(24 + pad);
  b.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
const png64 = (w, h) => pngData(w, h).toString('base64');

function readImage(width, height, original = { width, height }) {
  return {
    type: 'image',
    file: {
      base64: 'A'.repeat(654544),
      type: 'image/png',
      originalSize: 490913,
      dimensions: { originalWidth: original.width, originalHeight: original.height, displayWidth: width, displayHeight: height },
    },
  };
}
const imageBlock = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });

describe('Unit: imageTokens() / imageTier()', () => {
  it('counts 28x28 patches exactly inside the limits of either tier', () => {
    for (const model of [HIGH, STANDARD, undefined]) {
      assert.deepStrictEqual(imageTokens({ width: 700, height: 700 }, model), { tokens: 625, upperBound: false });
      assert.deepStrictEqual(imageTokens({ width: 200, height: 200 }, model), { tokens: 64, upperBound: false });
      assert.deepStrictEqual(imageTokens({ width: 1092, height: 1092 }, model), { tokens: 1521, upperBound: false });
    }
  });
  it('1920x1080 is exact on the high-resolution tier and bounded elsewhere', () => {
    const size = { width: 1920, height: 1080 };
    assert.deepStrictEqual(imageTokens(size, HIGH), { tokens: 2691, upperBound: false });
    assert.deepStrictEqual(imageTokens(size, STANDARD), { tokens: 1568, upperBound: true });
    assert.deepStrictEqual(imageTokens(size, undefined), { tokens: 2691, upperBound: true });
  });
  it('an image over the high-resolution limits is bounded by its cap', () => {
    assert.deepStrictEqual(imageTokens({ width: 3840, height: 2160 }, HIGH), { tokens: 4784, upperBound: true });
  });
  it('a long thin image over the edge limit never exceeds its own patches', () => {
    assert.deepStrictEqual(imageTokens({ width: 100, height: 3000 }, HIGH), { tokens: 432, upperBound: true });
  });
  it('reads the tier from the model id', () => {
    const high = ['claude-opus-4-7', 'claude-sonnet-5', 'claude-haiku-5-5', 'us.anthropic.claude-opus-4-7-v1:0', 'claude-opus-5-6[1m]'];
    const standard = ['claude-opus-4-20250514', 'claude-opus-4-6', 'anthropic.claude-opus-4-6-v1', 'claude-sonnet-4-5@20250929', 'us.anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-sonnet-4-6[1m]', 'claude-3-5-sonnet-20241022', STANDARD];
    for (const m of high) assert.strictEqual(imageTier(m), 'high', m);
    for (const m of standard) assert.strictEqual(imageTier(m), 'standard', m);
    for (const m of [undefined, '', 'opus', 'some-other-model-9']) assert.strictEqual(imageTier(m), null, String(m));
  });
  it('a dotted version is read as that version, not cut off at the dot', () => {
    assert.strictEqual(imageTier('claude-opus-4.7'), 'high');
    assert.deepStrictEqual(imageTokens({ width: 1920, height: 1080 }, 'claude-opus-4.7'), { tokens: 2691, upperBound: false });
  });
  it('an id that is not fully recognised never gets the lower ceiling', () => {
    for (const m of ['claude-opus-4', 'claude-opus-4-latest', 'claude-unknown-4-6', 'claude-unknown-5-6', 'claude-opus-4.6', 'claude-sonnet-4-5-20990101', 'claude-opus-4-x7', 'claude-opus-4_7', 'claude-opus-4-6-custom', 'my-claude-3-opus', 'claude-3']) {
      assert.strictEqual(imageTier(m), null, m);
      assert.deepStrictEqual(imageTokens({ width: 1920, height: 1080 }, m), { tokens: 2691, upperBound: true }, m);
    }
  });
});

describe('Unit: readImageSize()', () => {
  it('reads PNG and GIF headers', () => {
    assert.deepStrictEqual(readImageSize(pngData(700, 400)), { width: 700, height: 400 });
    assert.deepStrictEqual(readImageSize(Buffer.from('474946383961bc029001', 'hex')), { width: 700, height: 400 });
  });
  it('reads the three WebP header kinds', () => {
    const webp = (kind, fill) => {
      const b = Buffer.alloc(40);
      b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write(kind, 12, 'latin1');
      fill(b);
      return b;
    };
    const expected = { width: 700, height: 400 };
    assert.deepStrictEqual(readImageSize(webp('VP8 ', (b) => { b.writeUInt16LE(700, 26); b.writeUInt16LE(400, 28); })), expected);
    assert.deepStrictEqual(readImageSize(webp('VP8L', (b) => { b[20] = 0x2f; b.writeUInt32LE(699 | (399 << 14), 21); })), expected);
    assert.deepStrictEqual(readImageSize(webp('VP8X', (b) => { b.writeUIntLE(699, 24, 3); b.writeUIntLE(399, 27, 3); })), expected);
  });
  it('finds the JPEG size after earlier segments, skipping a huffman table', () => {
    const b = Buffer.from('ffd8' + 'ffe00004aaaa' + 'ffc40005000000' + 'ffff' + 'c2001108019002bc03', 'hex');
    assert.deepStrictEqual(readImageSize(b), { width: 700, height: 400 });
  });
  it('returns null for other, truncated or empty data', () => {
    for (const b of [Buffer.alloc(0), Buffer.from('hello'), pngData(700, 400).subarray(0, 18), Buffer.from('ffd8ffe0', 'hex'), pngData(0, 0)]) {
      assert.strictEqual(readImageSize(b), null);
    }
  });
});

describe('Unit: measureResponse() with images', () => {
  const m = (r, model = HIGH) => measureResponse(r, model);
  const exact = (tokens, bytes = 0, images = 1) => ({ bytes, tokens, images, unknownImages: 0, upperBound: false });

  it('an image-only Read is counted from its reported size', () => {
    assert.deepStrictEqual(m(readImage(700, 700)), exact(625));
  });
  it('a resized image is counted at the size that was sent, not the original', () => {
    const r = readImage(2000, 1125, { width: 3840, height: 2160 });
    assert.deepStrictEqual(m(r), exact(2952));
    assert.deepStrictEqual(m(r, STANDARD), { ...exact(1568), upperBound: true });
  });
  it('image-only content arrays are read from the image header', () => {
    assert.deepStrictEqual(m([imageBlock(png64(700, 700))]), exact(625));
    assert.deepStrictEqual(m({ content: [imageBlock(png64(700, 700))] }), exact(625));
    assert.deepStrictEqual(m([{ type: 'image', data: png64(700, 700), mimeType: 'image/png' }]), exact(625));
  });
  it('mixed text and images are each counted and summed', () => {
    const blocks = [{ type: 'text', text: 'abcd' }, imageBlock(png64(700, 700)), imageBlock(png64(200, 200))];
    assert.deepStrictEqual(m(blocks), exact(1 + 625 + 64, 4, 2));
    assert.deepStrictEqual(m({ content: blocks }), exact(1 + 625 + 64, 4, 2));
  });
  it('an image Bash printed as a data URI is not counted as text', () => {
    const stdout = 'data:image/png;base64,' + png64(700, 700);
    assert.deepStrictEqual(m({ stdout, stderr: '', isImage: true }), exact(625));
    assert.deepStrictEqual(m({ stdout: 'abcd', stderr: '', isImage: false }), exact(1, 4, 0));
  });
  it('images inside a notebook or extracted PDF pages leave only the text to be counted', () => {
    const image = { image_data: png64(700, 700), media_type: 'image/png' };
    const notebook = (output) => ({ type: 'notebook', file: { filePath: '/repo/a.ipynb', cells: [{ cellType: 'code', source: 'plot()', cell_id: 'a', outputs: [output] }] } });
    assert.deepStrictEqual(m(notebook({ output_type: 'display_data', text: '<Figure>', image })), exact(625 + 4, 14));
    assert.deepStrictEqual(m(notebook({ output_type: 'display_data', text: '<Figure>', ...image })), exact(625 + 4, 14));
    assert.deepStrictEqual(m(notebook({ data: { 'image/png': png64(700, 700), 'text/plain': ['<Figure>'] } })), exact(625 + 4, 14));
    const pages = { type: 'parts', file: { filePath: '/repo/a.pdf', outputDir: '/tmp/a' }, pages: [{ base64: png64(700, 700), mediaType: 'image/jpeg' }] };
    assert.deepStrictEqual(m(pages), exact(625));
  });
  it('an encoded file that is not an image is not read as text beside it', () => {
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(4000) } };
    assert.deepStrictEqual(m([{ type: 'text', text: 'abcd' }, pdf]), exact(1, 4, 0));
    assert.deepStrictEqual(m([{ type: 'text', text: 'abcd' }, { data: 'efgh' }]), exact(2, 8, 0));
    // alone it is all there is to measure, so the result is measured as it came
    const whole = { type: 'pdf', file: { filePath: '/repo/a.pdf', base64: 'A'.repeat(4000), originalSize: 3000 } };
    const bytes = JSON.stringify(whole).length;
    assert.deepStrictEqual(m(whole), exact(Math.ceil(bytes / 4), bytes, 0));
    assert.deepStrictEqual(m([{ type: 'text', text: 'abcd' }, whole]), exact(1, 4, 0));
  });
  it('an image with no readable size is unknown, and adds no tokens', () => {
    const unknown = (tokens, bytes) => ({ bytes, tokens, images: 1, unknownImages: 1, upperBound: false });
    assert.deepStrictEqual(m({ content: [{ type: 'image' }] }), unknown(0, 0));
    assert.deepStrictEqual(m([imageBlock('A'.repeat(4000))]), unknown(0, 0));
    assert.deepStrictEqual(m({ type: 'image', file: { base64: 'A'.repeat(4000), type: 'image/png' } }), unknown(0, 0));
    assert.deepStrictEqual(m({ stdout: 'not a data uri', stderr: '', isImage: true }), unknown(0, 0));
    assert.deepStrictEqual(m([{ type: 'text', text: 'abcd' }, { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }]), unknown(1, 4));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: images and text at any nesting: each counted once, and never as the other
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: measureResponse() on generated nestings', () => {
  const T = (n) => 'é'.repeat(n); // two bytes each, so a character count would show
  const data = (patches) => pngData(28 * patches, 28, 300).toString('base64');
  const uri = (patches) => 'data:image/png;base64,' + data(patches);
  // Each form of an image: its value, the text bytes it carries, its tokens (null: unknown).
  const IMAGE_FORMS = {
    read: (p) => [{ type: 'image', file: { base64: 'A'.repeat(400), type: 'image/png', originalSize: 9, dimensions: { originalWidth: 9999, originalHeight: 9999, displayWidth: 28 * p, displayHeight: 28 } } }, 0, p],
    block: (p) => [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: data(p) } }, 0, p],
    mcp: (p) => [{ type: 'image', data: data(p), mimeType: 'image/png' }, 0, p],
    resource: (p) => [{ type: 'resource', resource: { uri: 'file:///a.png', mimeType: 'image/png', blob: data(p) } }, 0, p],
    page: (p) => [{ base64: data(p), mediaType: 'image/jpeg' }, 0, p],
    bash: (p) => [{ stdout: uri(p), stderr: '', isImage: true, persistedOutputPath: '/tmp/x' }, 0, p],
    bashStderr: (p) => [{ stdout: uri(p), stderr: T(3), isImage: true }, 6, p],
    output: (p) => [{ output_type: 'display_data', text: T(5), image_data: data(p), media_type: 'image/png' }, 10, p],
    caption: (p) => [{ type: 'image', text: T(7), source: { media_type: 'image/png', data: data(p) } }, 14, p],
    mimeKey: (p) => [{ data: { 'image/png': data(p), 'text/plain': [T(2)] } }, 4, p],
    noData: () => [{ type: 'image' }, 0, null],
    remote: () => [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }, 0, null],
    bashNoUri: () => [{ stdout: 'not an image after all', stderr: '', isImage: true }, 0, null],
  };
  const TEXT_FORMS = {
    text: (n) => ({ type: 'text', text: T(n) }),
    string: (n) => T(n),
    stdout: (n) => ({ stdout: T(n), stderr: '', isImage: false }),
    file: (n) => ({ type: 'text', file: { filePath: '/repo/a.ts', content: T(n), numLines: 1 } }),
  };
  // Each wrapper nests a list of values one level deeper; n sizes any text of its own.
  const WRAPPERS = {
    array: (kids) => [kids, 0],
    content: (kids) => [{ content: kids }, 0],
    toolResult: (kids) => [{ type: 'tool_result', tool_use_id: 'toolu_1', content: kids }, 0],
    besideStdout: (kids, n) => [{ stdout: T(n), stderr: '', isImage: false, result: { content: kids } }, 2 * n],
    besideText: (kids, n) => [[{ type: 'text', text: T(n) }, { extra: kids }], 2 * n],
    notebook: (kids, n) => [{ type: 'notebook', file: { filePath: '/repo/a.ipynb', cells: [{ cellType: 'code', source: T(n), outputs: kids }] } }, 2 * n],
    pages: (kids) => [{ type: 'parts', file: { filePath: '/repo/a.pdf', count: 1 }, pages: kids }, 0],
  };

  function check(value, bytes, tokens, label) {
    const known = tokens.filter((t) => t !== null);
    assert.deepStrictEqual(measureResponse(value, HIGH), {
      bytes,
      tokens: Math.ceil(bytes / 4) + known.reduce((a, b) => a + b, 0),
      images: tokens.length,
      unknownImages: tokens.length - known.length,
      upperBound: false,
    }, label);
  }

  it('every image form and text form, through every chain of wrappers up to three deep', () => {
    const names = Object.keys(WRAPPERS);
    let chains = [[]];
    const all = [[]];
    for (let depth = 1; depth <= 3; depth++) {
      chains = chains.flatMap((c) => names.map((n) => [...c, n]));
      all.push(...chains);
    }
    assert.strictEqual(all.length, 1 + 7 + 49 + 343);
    const wrap = (chain, kids, bytes) => chain.reduce(([list, sum], name, i) => {
      // sizes are powers of two, so no miscount can cancel another one out
      const [value, own] = WRAPPERS[name](list, 64 << i);
      return [[value], sum + own];
    }, [kids, bytes]);
    for (const chain of all) {
      for (const [form, make] of Object.entries(IMAGE_FORMS)) {
        const [image, own, tokens] = make(16);
        const label = [...chain].reverse().concat(form).join(' > ');
        const [[alone], bytes] = wrap(chain, [image], own);
        check(alone, bytes, [tokens], label);
        for (const [textForm, text] of Object.entries(TEXT_FORMS)) {
          const [list, sum] = wrap(chain, [image, text(32)], own + 64);
          check(list.length === 1 ? list[0] : list, sum, [tokens], label + ' + ' + textForm);
        }
      }
      // the same image twice is two images
      const [image] = IMAGE_FORMS.block(16);
      const [list, sum] = wrap(chain, [image, image], 0);
      check(list.length === 1 ? list[0] : list, sum, [16, 16], 'twice');
    }
  });

  it('random trees of images and text at mixed depths', () => {
    let seed = 194;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const pick = (o) => Object.values(o)[rand(Object.keys(o).length)];
    const tree = (depth, sum) => {
      const kids = Array.from({ length: 1 + rand(3) }, () => {
        if (depth > 0 && rand(3) > 0) return tree(depth - 1, sum);
        if (rand(2)) {
          const [value, own, tokens] = pick(IMAGE_FORMS)(1 + rand(50));
          sum.bytes += own;
          sum.tokens.push(tokens);
          return value;
        }
        const n = 1 + rand(60);
        sum.bytes += 2 * n;
        return pick(TEXT_FORMS)(n);
      });
      const [value, own] = pick(WRAPPERS)(kids, 1 + rand(60));
      sum.bytes += own;
      return value;
    };
    for (let i = 0; i < 3000; i++) {
      const sum = { bytes: 0, tokens: [] };
      const value = tree(3, sum);
      check(value, sum.bytes, sum.tokens, JSON.stringify(value).slice(0, 2000));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: attributePaths: per-tool resolution
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: attributePaths()', () => {
  it('Read → file_path relativized', () => {
    assert.deepStrictEqual(attributePaths('Read', { file_path: '/repo/src/x.ts' }, '/repo'), ['src/x.ts']);
  });
  it('Read → returns [] when no path', () => {
    assert.deepStrictEqual(attributePaths('Read', {}, '/repo'), []);
  });
  it('Grep → attributes the search path', () => {
    assert.deepStrictEqual(attributePaths('Grep', { pattern: 'foo', path: 'src/big.ts' }, '/repo'), ['src/big.ts']);
  });
  it('Glob → attributes the scanned dir', () => {
    assert.deepStrictEqual(attributePaths('Glob', { pattern: '**/*.ts', path: 'src' }, '/repo'), ['src']);
  });
  it('Glob → defaults to "." when no path', () => {
    assert.deepStrictEqual(attributePaths('Glob', { pattern: '**/*.ts' }, '/repo'), ['.']);
  });
  it('Bash cat → extracts the file argument', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'cat src/utils.ts' }, '/repo'), ['src/utils.ts']);
  });
  it('Bash head with flags → skips flags, keeps file', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'head -n 50 package.json' }, '/repo'), ['package.json']);
  });
  it('Bash non-read command → returns []', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'npm install' }, '/repo'), []);
  });
  it('Bash without a file-ish token → returns []', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'cat' }, '/repo'), []);
  });
  it('de-dups repeated paths in one command', () => {
    const r = attributePaths('Bash', { command: 'cat a.txt; cat a.txt' }, '/repo');
    assert.deepStrictEqual(r, ['a.txt']);
  });
  it('Bash cat with two files → both attributed', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'cat a.txt b.txt' }, '/repo'), ['a.txt', 'b.txt']);
  });
  it('Bash redirect target is not attributed', () => {
    assert.deepStrictEqual(attributePaths('Bash', { command: 'cat in.txt > out.txt' }, '/repo'), ['in.txt']);
  });
  it('unknown tool → returns []', () => {
    assert.deepStrictEqual(attributePaths('Write', { file_path: 'x' }, '/repo'), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: offenderLabel: repeat-offender heuristics
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: offenderLabel()', () => {
  const cases = [
    ['package-lock.json', 'lockfile'],
    ['yarn.lock', 'lockfile'],
    ['pnpm-lock.yaml', 'lockfile'],
    ['Cargo.lock', 'lockfile'],
    ['go.sum', 'lockfile'],
    ['src/schema.generated.ts', 'generated code'],
    ['proto/user_pb2.py', 'generated code'],
    ['dist/bundle.js', 'build artifact'],
    ['node_modules/react/index.js', 'build artifact'],
    ['__snapshots__/App.test.js.snap', 'test snapshot'],
    ['bundle.js.map', 'source map'],
    ['data/export.csv', 'data dump'],
    ['logs/app.log', 'data dump'],
  ];
  for (const [p, label] of cases) {
    it(`flags ${p} as ${label}`, () => assert.strictEqual(offenderLabel(p), label));
  }
  it('returns null for ordinary source files', () => {
    assert.strictEqual(offenderLabel('src/index.ts'), null);
    assert.strictEqual(offenderLabel('README.md'), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: aggregate: the leaderboard core
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: aggregate()', () => {
  const rows = [
    { path: 'src/utils.ts', bytes: 4000, tokens: 1000, tool: 'Read' },
    { path: 'src/utils.ts', bytes: 4000, tokens: 1000, tool: 'Read' },
    { path: 'src/small.ts', bytes: 400, tokens: 100, tool: 'Read' },
    { path: 'package-lock.json', bytes: 40000, tokens: 10000, tool: 'Read' },
  ];

  it('collapses repeated paths and counts reads', () => {
    const agg = aggregate(rows);
    const utils = agg.allRows.find((r) => r.path === 'src/utils.ts');
    assert.strictEqual(utils.reads, 2);
    assert.strictEqual(utils.tokens, 2000);
  });

  it('sorts descending by tokens (most expensive first)', () => {
    const agg = aggregate(rows);
    assert.strictEqual(agg.rows[0].path, 'package-lock.json');
    assert.strictEqual(agg.rows[1].path, 'src/utils.ts');
  });

  it('attaches offender flag and dollar estimate', () => {
    const agg = aggregate(rows, { usdPerMTok: 3 });
    const lock = agg.rows.find((r) => r.path === 'package-lock.json');
    assert.strictEqual(lock.offender, 'lockfile');
    assert.ok(lock.dollars > 0);
    assert.strictEqual(lock.dollars, (10000 / 1e6) * 3);
  });

  it('computes totals across all rows', () => {
    const agg = aggregate(rows);
    assert.strictEqual(agg.totals.files, 3);
    assert.strictEqual(agg.totals.reads, 4);
    assert.strictEqual(agg.totals.tokens, 12100);
  });

  it('respects topN', () => {
    const agg = aggregate(rows, { topN: 1 });
    assert.strictEqual(agg.rows.length, 1);
    assert.strictEqual(agg.allRows.length, 3);
  });

  it('derives tokens from bytes when tokens missing', () => {
    const agg = aggregate([{ path: 'a.ts', bytes: 4000, tool: 'Read' }]);
    assert.strictEqual(agg.allRows[0].tokens, 1000);
  });

  it('ignores rows without a path (including in totals.reads)', () => {
    const agg = aggregate([{ bytes: 100 }, { path: 'a.ts', bytes: 4, tokens: 1 }]);
    assert.strictEqual(agg.totals.files, 1);
    assert.strictEqual(agg.totals.reads, 1);
  });

  it('breaks token ties by read count', () => {
    const agg = aggregate([
      { path: 'once.ts', bytes: 800, tokens: 200 },
      { path: 'twice.ts', bytes: 400, tokens: 100 },
      { path: 'twice.ts', bytes: 400, tokens: 100 },
    ]);
    assert.strictEqual(agg.rows[0].path, 'twice.ts');
  });

  it('a recorded zero is not turned back into a byte estimate', () => {
    const agg = aggregate([{ path: 'a.png', bytes: 4000, tokens: 0, tool: 'Read', images: 1, unknown_images: 1, unknown_cost: true }]);
    assert.strictEqual(agg.allRows[0].tokens, 0);
    assert.strictEqual(agg.allRows[0].unknownReads, 1);
  });

  it('an image Read recorded before images were measured has an unknown cost', () => {
    const agg = aggregate([
      { path: 'shot.png', bytes: 654725, tokens: 163682, tool: 'Read' },
      { path: 'photo.JPG', bytes: 654725, tokens: 163682, tool: 'Read' },
      { path: 'src/a.ts', bytes: 400, tokens: 100, tool: 'Read' },
      { path: 'icon.png', bytes: 40, tokens: 10, tool: 'Bash' },
    ]);
    assert.deepStrictEqual(agg.allRows.map((r) => [r.path, r.tokens, r.unknownReads]), [
      ['src/a.ts', 100, 0], ['icon.png', 10, 0], ['shot.png', 0, 1], ['photo.JPG', 0, 1],
    ]);
    assert.strictEqual(agg.totals.tokens, 110);
    assert.strictEqual(agg.totals.unknownReads, 2);
  });

  it('a new image row keeps its count beside an old one for the same file', () => {
    const agg = aggregate([
      { path: 'shot.png', bytes: 654725, tokens: 163682, tool: 'Read' },
      { path: 'shot.png', bytes: 0, tokens: 625, tool: 'Read', images: 1 },
    ]);
    assert.strictEqual(agg.allRows[0].tokens, 625);
    assert.strictEqual(agg.allRows[0].reads, 2);
    assert.strictEqual(agg.allRows[0].unknownReads, 1);
  });

  it('handles empty input', () => {
    const agg = aggregate([]);
    assert.strictEqual(agg.rows.length, 0);
    assert.strictEqual(agg.totals.tokens, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: renderCard / suggestClaudeMdBlock
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: renderCard()', () => {
  it('renders a header, totals, and ranked rows', () => {
    const agg = aggregate([
      { path: 'src/utils.ts', bytes: 4000, tokens: 1000, tool: 'Read' },
      { path: 'package-lock.json', bytes: 40000, tokens: 10000, tool: 'Read' },
    ], { usdPerMTok: 3 });
    const card = renderCard(agg, { repo: 'myrepo' });
    assert.ok(card.includes('Context Hogs'));
    assert.ok(card.includes('myrepo'));
    assert.ok(card.includes('package-lock.json'));
    assert.ok(card.includes('lockfile'));
    assert.ok(card.includes('1.'));
  });

  it('handles the empty leaderboard gracefully', () => {
    const card = renderCard(aggregate([]));
    assert.ok(card.includes('no attributable reads'));
  });

  it('renders a single-entry leaderboard', () => {
    const card = renderCard(aggregate([{ path: 'a.ts', bytes: 400, tokens: 100 }]));
    assert.ok(card.includes(' 1. a.ts'));
  });

  const image = { path: 'shot.png', tool: 'Read', bytes: 0, images: 1 };
  const oldImage = { path: 'shot.png', tool: 'Read', bytes: 654725, tokens: 163682 };
  const footnote = '   Image cost unknown: width and height were not recorded, so those images are not in the totals.';
  const card = (rows) => renderCard(aggregate(rows, { usdPerMTok: 3 })).split('\n').slice(1);

  it('renders a measured image like any other file', () => {
    assert.deepStrictEqual(card([{ ...image, tokens: 625 }]), [
      '   1 files · 1 reads · ~625 tokens · ~$0.0019 est', '',
      '    1. shot.png',
      '       read 1× · ~625 tok · ~$0.0019',
    ]);
  });

  it('says "up to" for a bounded image', () => {
    assert.deepStrictEqual(card([{ ...image, tokens: 1568, upper_bound: true }]), [
      '   1 files · 1 reads · up to ~1.6K tokens · up to ~$0.0048 est', '',
      '    1. shot.png',
      '       read 1× · up to ~1.6K tok · up to ~$0.0048',
    ]);
  });

  it('a bound is not rounded below what it bounds', () => {
    assert.deepStrictEqual(card([{ ...image, tokens: 4784, upper_bound: true }]), [
      '   1 files · 1 reads · up to ~4.8K tokens · up to ~$0.02 est', '',
      '    1. shot.png',
      '       read 1× · up to ~4.8K tok · up to ~$0.02',
    ]);
  });

  it('says the cost is unknown in place of a number', () => {
    assert.deepStrictEqual(card([oldImage]), [
      '   1 files · 1 reads · image cost unknown in 1 result', '',
      '    1. shot.png',
      '       read 1× · image cost unknown in 1 read', '',
      footnote,
    ]);
  });

  it('shows the known part beside the unknown one', () => {
    assert.deepStrictEqual(card([oldImage, oldImage, { ...image, tokens: 625 }]), [
      '   1 files · 3 reads · ~625 tokens · ~$0.0019 est · image cost unknown in 2 results', '',
      '    1. shot.png',
      '       read 3× · ~625 tok · ~$0.0019 · image cost unknown in 2 reads', '',
      footnote,
    ]);
  });

  it('truncates very long paths from the left', () => {
    const longPath = 'very/deeply/nested/directory/structure/with/many/levels/file.ts';
    const card = renderCard(aggregate([{ path: longPath, bytes: 400, tokens: 100 }]));
    const row = card.split('\n').find((l) => l.includes('file.ts'));
    assert.ok(row.includes('…'), 'long path should be ellipsized');
    assert.ok(row.includes('file.ts'), 'the filename (right side) must survive truncation');
  });
});

describe('Unit: suggestClaudeMdBlock()', () => {
  it('lists offenders with a paste-able CLAUDE.md block', () => {
    const agg = aggregate([
      { path: 'package-lock.json', bytes: 40000, tokens: 10000, tool: 'Read' },
      { path: 'src/utils.ts', bytes: 8000, tokens: 2000, tool: 'Read' },
    ]);
    const block = suggestClaudeMdBlock(agg);
    assert.ok(block.includes('CLAUDE.md'));
    assert.ok(block.includes('package-lock.json'));
    assert.ok(block.includes('lockfile'));
  });

  it('returns empty string when nothing worth suggesting', () => {
    assert.strictEqual(suggestClaudeMdBlock(aggregate([])), '');
  });

  it('never suggests ignoring an image because of an unknown cost', () => {
    const old = { path: 'shot.png', bytes: 654725, tokens: 163682, tool: 'Read' };
    assert.strictEqual(suggestClaudeMdBlock(aggregate([old])), '');
    const block = suggestClaudeMdBlock(aggregate([old, { path: 'src/a.ts', bytes: 4000, tokens: 1000, tool: 'Read' }]));
    assert.ok(block.includes('Read(src/a.ts)'));
    assert.ok(!block.includes('shot.png'));
  });

  it('rounds a bounded cost up', () => {
    const rows = [{ path: 'shot.png', bytes: 0, tokens: 4784, tool: 'Read', images: 1, upper_bound: true }];
    const block = suggestClaudeMdBlock(aggregate(rows, { usdPerMTok: 3 }));
    assert.ok(block.includes('- `shot.png` (up to $0.02 est over 1 reads)'), block);
  });

  it('a cost that leaves out unknown images says which reads it covers', () => {
    const rows = [
      { path: 'shot.png', bytes: 0, tokens: 4784, tool: 'Read', images: 1, upper_bound: true },
      { path: 'shot.png', bytes: 654725, tokens: 163682, tool: 'Read' },
    ];
    const block = suggestClaudeMdBlock(aggregate(rows, { usdPerMTok: 3 }));
    assert.ok(block.includes('- `shot.png` (up to $0.02 est for the measured part of 2 reads; image cost unknown in 1 read)'), block);
  });

  it('includes an actionable permissions deny-rule snippet', () => {
    const agg = aggregate([{ path: 'package-lock.json', bytes: 40000, tokens: 10000, tool: 'Read' }]);
    const block = suggestClaudeMdBlock(agg);
    assert.ok(block.includes('"permissions"'));
    assert.ok(block.includes('"Read(package-lock.json)"'));
    assert.ok(!block.includes('undefined'));
  });
});

describe('Unit: formatters', () => {
  it('formats tokens with K/M suffixes', () => {
    assert.strictEqual(fmtTokens(999), '999');
    assert.strictEqual(fmtTokens(1500), '1.5K');
    assert.strictEqual(fmtTokens(2_100_000), '2.1M');
  });
  it('rounds dollars honestly (no fake cents on big estimates)', () => {
    assert.strictEqual(fmtDollars(31.42), '$31');
    assert.strictEqual(fmtDollars(6.3), '$6.30');
    assert.strictEqual(fmtDollars(0.05), '$0.05');
    assert.strictEqual(fmtDollars(0.0012), '$0.0012');
  });
  it('rounds a bound up, never below the figure it stands for', () => {
    assert.strictEqual(fmtDollars(0.014352, true), '$0.02');
    assert.strictEqual(fmtDollars(0.004704, true), '$0.0048');
    assert.strictEqual(fmtDollars(10.2, true), '$11');
    assert.strictEqual(fmtTokens(2612, true), '2.7K');
    assert.strictEqual(fmtTokens(2_110_000, true), '2.2M');
    assert.strictEqual(fmtDollars(0.07, true), '$0.07'); // already exact at two decimals
    assert.strictEqual(fmtTokens(1100, true), '1.1K');
  });
  it('no bound shows less than its value, or a whole unit more', () => {
    assert.strictEqual(fmtDollars(estimateDollars(3_666_667, 3), true), '$12'); // $11.000001
    const shown = (text) => Number(text.replace(/[$KM]/g, '')) * (text.endsWith('M') ? 1e6 : text.endsWith('K') ? 1e3 : 1);
    for (let t = 1; t < 5e6; t += 997) {
      for (const n of [t, Math.ceil(t / 1e4) * 1e4, Math.ceil(t / 1e4) * 1e4 + 1]) {
        const dollars = (n * 3) / 1e6;
        const d = shown(fmtDollars(estimateDollars(n, 3), true));
        const unit = dollars >= 10 ? 1 : dollars >= 0.01 ? 0.01 : 0.0001;
        assert.ok(d >= dollars && d - dollars < unit * 1.000001, `${n} tokens cost ${dollars}, shown ${d}`);
        const k = shown(fmtTokens(n, true));
        assert.ok(k >= n - 1e-6 && k - n < (n >= 1e6 ? 1e5 : n >= 1e3 ? 100 : 1), `${n} tokens shown ${k}`);
      }
    }
  });
  it('a 2.1M-token file at $3/MTok is ~$6.30', () => {
    assert.strictEqual(fmtDollars(estimateDollars(2_100_000, 3)), '$6.30');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: end-to-end stdin/stdout with a hermetic temp HOME
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: hook flow', () => {
  let home;
  let repoCwd;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-context-hogs-'));
    repoCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repo-'));
  });

  after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repoCwd, { recursive: true, force: true }); } catch {}
  });

  it('PostToolUse Read → no-op stdout but writes a ledger row', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: path.join(repoCwd, 'src/utils.ts') },
      tool_response: { content: [{ type: 'text', text: 'x'.repeat(4000) }] },
      cwd: repoCwd,
      session_id: 's1',
    }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    // ledger must exist under the temp HOME (not the real one)
    const key = repoKey(repoCwd);
    const ledger = path.join(home, '.claude', 'context-hogs', key, 'ledger.jsonl');
    assert.ok(fs.existsSync(ledger), 'ledger file should be written under temp HOME');
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].path, 'src/utils.ts');
    assert.ok(rows[0].tokens >= 1000);
  });

  it('PostToolUse with empty response → no ledger row added', async () => {
    const before = countLedger(home, repoCwd);
    const { output } = await runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: path.join(repoCwd, 'empty.ts') },
      tool_response: '',
      cwd: repoCwd,
    }, home);
    assert.deepStrictEqual(output, {});
    assert.strictEqual(countLedger(home, repoCwd), before, 'empty result must not add a row');
  });

  it('PostToolUse non-attributable Bash → no-op, no row', async () => {
    const before = countLedger(home, repoCwd);
    const { output } = await runHook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm install' },
      tool_response: { stdout: 'added 100 packages' },
      cwd: repoCwd,
    }, home);
    assert.deepStrictEqual(output, {});
    assert.strictEqual(countLedger(home, repoCwd), before);
  });

  it('SessionEnd → renders leaderboard card into systemMessage', async () => {
    // seed a couple more reads first
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(repoCwd, 'package-lock.json') },
      tool_response: 'y'.repeat(40000), cwd: repoCwd, session_id: 's1',
    }, home);

    const { code, output } = await runHook({
      hook_event_name: 'SessionEnd',
      cwd: repoCwd,
      session_id: 's1',
    }, home);
    assert.strictEqual(code, 0);
    assert.ok(output.systemMessage, 'expected a systemMessage card');
    assert.ok(output.systemMessage.includes('Context Hogs'));
    assert.ok(output.systemMessage.includes('package-lock.json'));
    // SessionEnd has no decision control: systemMessage must be the only field
    assert.strictEqual(output.hookSpecificOutput, undefined);
    // suggested CLAUDE.md block should be written for the repo
    const key = repoKey(repoCwd);
    const suggFile = path.join(home, '.claude', 'context-hogs', key, 'suggested-claude-md.txt');
    assert.ok(fs.existsSync(suggFile));
    assert.ok(fs.readFileSync(suggFile, 'utf8').includes('package-lock.json'));
  });

  it('PostToolUse Bash with two files → splits bytes across both rows', async () => {
    const splitCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-split-repo-'));
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'cat a.txt b.txt' },
      tool_response: { stdout: 'z'.repeat(4000) },
      cwd: splitCwd, session_id: 's2',
    }, home);
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(splitCwd), 'ledger.jsonl');
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(rows.length, 2);
    assert.deepStrictEqual(rows.map((r) => r.path).sort(), ['a.txt', 'b.txt']);
    for (const r of rows) assert.strictEqual(r.bytes, 2000, 'bytes must be split, not double-counted');
    try { fs.rmSync(splitCwd, { recursive: true, force: true }); } catch {}
  });

  it('PostToolUse Read-shaped response { file: { content } } → exact byte attribution', async () => {
    const rCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-readshape-repo-'));
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(rCwd, 'big.ts') },
      tool_response: { type: 'text', file: { filePath: path.join(rCwd, 'big.ts'), content: 'q'.repeat(8000), numLines: 200 } },
      cwd: rCwd, session_id: 's3',
    }, home);
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(rCwd), 'ledger.jsonl');
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(rows[0].bytes, 8000);
    assert.strictEqual(rows[0].tokens, 2000);
    try { fs.rmSync(rCwd, { recursive: true, force: true }); } catch {}
  });

  it('PostToolUse image Read → the ledger row holds the image count, not the encoded bytes', async () => {
    const iCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-image-repo-'));
    const read = (file, tool_response, model) => runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(iCwd, file) }, tool_response, model, cwd: iCwd, session_id: 's4',
    }, home);
    await read('shot.png', readImage(700, 700), HIGH);
    await read('big.png', readImage(2000, 1125, { width: 3840, height: 2160 }), STANDARD);
    await read('odd.png', { type: 'image', file: { base64: 'AAAA' } }, HIGH);
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(iCwd), 'ledger.jsonl');
    const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => { const { ts, ...r } = JSON.parse(l); return r; });
    const row = { tool: 'Read', bytes: 0, images: 1, session_id: 's4' };
    assert.deepStrictEqual(rows, [
      { ...row, path: 'shot.png', tokens: 625 },
      { ...row, path: 'big.png', tokens: 1568, upper_bound: true },
      { ...row, path: 'odd.png', tokens: 0, unknown_images: 1, unknown_cost: true },
    ]);
    try { fs.rmSync(iCwd, { recursive: true, force: true }); } catch {}
  });

  it('one result split across paths still adds up: tokens, bytes and image counts', async () => {
    const sCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-split-image-repo-'));
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(sCwd), 'ledger.jsonl');
    const cat = async (files, tool_response) => {
      fs.rmSync(ledger, { force: true });
      await runHook({
        hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'cat ' + files },
        tool_response, model: HIGH, cwd: sCwd, session_id: 's5',
      }, home);
      return fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    };
    const image = (w, h) => ({ stdout: 'data:image/png;base64,' + png64(w, h), stderr: '', isImage: true });
    const col = (rows, k) => rows.map((r) => r[k]);

    const two = await cat('a.png b.png', image(700, 700));
    assert.deepStrictEqual(col(two, 'tokens'), [313, 312]);
    assert.deepStrictEqual(col(two, 'images'), [1, 0]);
    const three = await cat('a.png b.png c.png', image(20, 20));
    assert.deepStrictEqual(col(three, 'tokens'), [1, 0, 0]);
    assert.deepStrictEqual(col(await cat('a.txt b.txt c.txt', { stdout: 'x'.repeat(4001) }), 'bytes'), [1334, 1334, 1333]);

    // the count is not repeated, but neither row claims a known cost of zero
    const unknown = await cat('a.png b.png', { stdout: '', stderr: '', isImage: true });
    assert.deepStrictEqual(col(unknown, 'unknown_images'), [1, 0]);
    assert.deepStrictEqual(aggregate(unknown).allRows.map((r) => [r.tokens, r.unknownReads]), [[0, 1], [0, 1]]);
    assert.strictEqual(aggregate(unknown).totals.unknownReads, 1);
    const again = await cat('a.png b.png', { stdout: '', stderr: '', isImage: true });
    const single = await cat('a.png', { stdout: '', stderr: '', isImage: true });
    assert.strictEqual(aggregate([...unknown, ...again, ...single, ...single]).totals.unknownReads, 4);
    assert.ok(renderCard(aggregate(unknown)).includes('2 files · 2 reads · image cost unknown in 1 result\n'));
    try { fs.rmSync(sCwd, { recursive: true, force: true }); } catch {}
  });

  it('SessionEnd logs that a total is a bound or leaves out an unknown cost', async () => {
    const logHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-log-home-'));
    const cwd = path.join(logHome, 'repo');
    const dir = path.join(logHome, '.claude', 'context-hogs', repoKey(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const rows = [
      { path: 'big.png', tool: 'Read', bytes: 0, tokens: 4784, images: 1, upper_bound: true },
      { path: 'a.ts', tool: 'Read', bytes: 400, tokens: 100, images: 0 },
      { path: 'old.png', tool: 'Read', bytes: 654725, tokens: 163682 },
    ];
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
    await runHook({ hook_event_name: 'SessionEnd', cwd, session_id: 's6' }, logHome);
    const logs = path.join(logHome, '.claude', 'hooks-logs');
    const entry = fs.readdirSync(logs).flatMap((n) => fs.readFileSync(path.join(logs, n), 'utf8').trim().split('\n'))
      .map((l) => JSON.parse(l)).find((e) => e.level === 'LEADERBOARD');
    const { ts, ...rest } = entry;
    assert.deepStrictEqual(rest, {
      hook: 'context-hogs', level: 'LEADERBOARD', session_id: 's6', files: 3, tokens: 4884, dollars: 0.0147,
      unknown_cost: true, unknown_reads: 1, upper_bound: true,
      top: [
        { path: 'big.png', reads: 1, tokens: 4784, upper_bound: true },
        { path: 'a.ts', reads: 1, tokens: 100 },
        { path: 'old.png', reads: 1, tokens: 0, unknown_cost: true, unknown_reads: 1 },
      ],
    });
    try { fs.rmSync(logHome, { recursive: true, force: true }); } catch {}
  });

  it('SessionEnd removes a saved suggestion that only rested on an old image row', async () => {
    const oCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-old-image-repo-'));
    const dir = path.join(home, '.claude', 'context-hogs', repoKey(oCwd));
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ path: 'shot.png', tool: 'Read', bytes: 654725, tokens: 163682 }) + '\n';
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), line);
    fs.writeFileSync(path.join(dir, 'suggested-claude-md.txt'), 'Read(shot.png)\n');
    const { output } = await runHook({ hook_event_name: 'SessionEnd', cwd: oCwd }, home);
    assert.ok(output.systemMessage.includes('image cost unknown in 1 read'));
    assert.ok(!fs.existsSync(path.join(dir, 'suggested-claude-md.txt')));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8'), line, 'the ledger itself is left as it was');
    try { fs.rmSync(oCwd, { recursive: true, force: true }); } catch {}
  });

  it('ledgers are scoped per repo: repo B paths never leak into repo A card', async () => {
    const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repoA-'));
    const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repoB-'));
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(repoA, 'only-in-a.ts') },
      tool_response: 'a'.repeat(1000), cwd: repoA,
    }, home);
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(repoB, 'only-in-b.ts') },
      tool_response: 'b'.repeat(1000), cwd: repoB,
    }, home);
    const { output } = await runHook({ hook_event_name: 'SessionEnd', cwd: repoA }, home);
    assert.ok(output.systemMessage.includes('only-in-a.ts'));
    assert.ok(!output.systemMessage.includes('only-in-b.ts'), 'repo B path leaked into repo A leaderboard');
    try { fs.rmSync(repoA, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repoB, { recursive: true, force: true }); } catch {}
  });

  it('SessionEnd compacts an over-cap ledger down to the cap', async () => {
    const capCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-cap-repo-'));
    const env = { CONTEXT_HOGS_LEDGER_CAP: '5' };
    for (let i = 0; i < 8; i++) {
      await runHook({
        hook_event_name: 'PostToolUse', tool_name: 'Read',
        tool_input: { file_path: path.join(capCwd, `f${i}.ts`) },
        tool_response: 'x'.repeat(100), cwd: capCwd,
      }, home, env);
    }
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(capCwd), 'ledger.jsonl');
    assert.strictEqual(fs.readFileSync(ledger, 'utf8').trim().split('\n').length, 8);
    const { output } = await runHook({ hook_event_name: 'SessionEnd', cwd: capCwd }, home, env);
    assert.ok(output.systemMessage, 'card should still render');
    const after = fs.readFileSync(ledger, 'utf8').trim().split('\n');
    assert.strictEqual(after.length, 5, 'ledger should be compacted to the cap');
    // most recent rows are the ones kept
    assert.ok(after[after.length - 1].includes('f7.ts'));
    try { fs.rmSync(capCwd, { recursive: true, force: true }); } catch {}
  });

  it('honors CONTEXT_HOGS_BYTES_PER_TOKEN override', async () => {
    const bCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-bpt-repo-'));
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(bCwd, 'x.ts') },
      tool_response: 'x'.repeat(100), cwd: bCwd,
    }, home, { CONTEXT_HOGS_BYTES_PER_TOKEN: '2' });
    const ledger = path.join(home, '.claude', 'context-hogs', repoKey(bCwd), 'ledger.jsonl');
    const row = JSON.parse(fs.readFileSync(ledger, 'utf8').trim());
    assert.strictEqual(row.tokens, 50);
    try { fs.rmSync(bCwd, { recursive: true, force: true }); } catch {}
  });

  it('SessionEnd with no ledger → no-op {}', async () => {
    const freshCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-empty-repo-'));
    const { output } = await runHook({
      hook_event_name: 'SessionEnd', cwd: freshCwd, session_id: 'sx',
    }, home);
    assert.deepStrictEqual(output, {});
    try { fs.rmSync(freshCwd, { recursive: true, force: true }); } catch {}
  });

  it('invalid JSON input → {} and exit 0', async () => {
    const { code, output } = await runHook('not json at all', home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('empty stdin → {} and exit 0', async () => {
    const { code, output } = await runHook('', home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('unknown event → {} no-op', async () => {
    const { output } = await runHook({ hook_event_name: 'SessionStart', cwd: repoCwd }, home);
    assert.deepStrictEqual(output, {});
  });

  it('writes all state under the temp HOME (never the real home dir)', () => {
    // sanity: every ledger/state write landed under the temp HOME we passed
    // via env, confirming the real home dir was never polluted.
    const tempStatePresent = fs.existsSync(
      path.join(home, '.claude', 'context-hogs', repoKey(repoCwd))
    );
    assert.ok(tempStatePresent, 'state should live under the temp HOME we passed');
  });
});

function countLedger(home, cwd) {
  const key = repoKey(cwd);
  const ledger = path.join(home, '.claude', 'context-hogs', key, 'ledger.jsonl');
  if (!fs.existsSync(ledger)) return 0;
  return fs.readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean).length;
}

// ─────────────────────────────────────────────────────────────────────────────
// Integration: --render CLI (powers the /context-hogs plugin command)
// ─────────────────────────────────────────────────────────────────────────────

// Spawn the script with --render and a real process.cwd() (the leaderboard reads
// the ledger for the current working directory, not a stdin cwd). Returns raw
// stdout (a plain-text card, not JSON).
function runRender(home, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT_PATH, '--render'], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Integration: --render CLI', () => {
  let home;
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-render-')); });
  after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

  it('prints a friendly no-data message and exits 0 when the ledger is empty', async () => {
    // realpathSync: on macOS mktemp lives under /var → /private/var symlink, and
    // the spawned --render sees the resolved process.cwd(); canonicalize so the
    // seeded ledger key (stdin cwd) and the render key (process.cwd()) match.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-repo-')));
    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.match(stdout, /No context-cost data recorded yet/i);
  });

  it('renders the leaderboard card for the current repo after data is recorded', async () => {
    // Seed a ledger row via a real PostToolUse Read on this repo, then render it.
    // realpathSync: on macOS mktemp lives under /var → /private/var symlink, and
    // the spawned --render sees the resolved process.cwd(); canonicalize so the
    // seeded ledger key (stdin cwd) and the render key (process.cwd()) match.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-repo-')));
    await runHook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: path.join(repo, 'src/huge-utils.ts') },
        tool_response: { type: 'text', file: { content: 'x'.repeat(40000) } },
        cwd: repo,
      },
      home
    );
    assert.ok(countLedger(home, repo) > 0, 'precondition: a ledger row was recorded');

    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.match(stdout, /huge-utils\.ts/, 'the recorded file should appear in the rendered card');
    assert.doesNotMatch(stdout, /No context-cost data/i);
  });

  it('never throws on --render: output is plain text, not a hook JSON envelope', async () => {
    // realpathSync: on macOS mktemp lives under /var → /private/var symlink, and
    // the spawned --render sees the resolved process.cwd(); canonicalize so the
    // seeded ledger key (stdin cwd) and the render key (process.cwd()) match.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-repo-')));
    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is a human card, not JSON');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: the card is shown at the next session start
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: the card at the next session start', () => {
  const LEAD = 'context-hogs: updated with the activity since the last card\n';
  let dir; // the project folder; the home folder of each test is inside it
  let home;
  let ledger;
  const env = (extra) => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ATTENDED: '1', ...extra });
  const run = (payload, extra = {}, args = []) => {
    const r = spawnSync(process.execPath, [SCRIPT_PATH, ...args], { cwd: dir, env: env(extra), input: JSON.stringify({ cwd: dir, ...payload }), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };
  const start = (extra, source = 'startup') => run({ hook_event_name: 'SessionStart', source, session_id: 'next' }, extra);
  const shown = (out) => (out ? JSON.parse(out).systemMessage : undefined);
  const render = () => run({}, {}, ['--render']);
  const session = (id) => {
    run({ hook_event_name: 'PostToolUse', session_id: id, tool_name: 'Read', tool_use_id: `t-${id}`, tool_input: { file_path: path.join(dir, `${id}.js`) }, tool_response: 'x'.repeat(4000) });
    run({ hook_event_name: 'SessionEnd', session_id: id });
  };
  /** Every file, folder and link under the plugin's data folder, with what is in it. */
  const tree = (at = path.join(home, '.claude', 'context-hogs')) => Object.fromEntries(fs.readdirSync(at, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(at, e.name);
    if (e.isSymbolicLink()) return [[full, `link to ${fs.readlinkSync(full)}`]];
    return e.isDirectory() ? [[full, 'folder'], ...Object.entries(tree(full))] : [[full, fs.readFileSync(full, 'utf8')]];
  }));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-next-start-')));
    home = path.join(dir, 'home');
    ledger = path.join(home, '.claude', 'context-hogs', repoKey(dir), 'ledger.jsonl');
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('shows what the slash command prints, once', () => {
    session('one');
    const out = start();
    assert.strictEqual(shown(out), LEAD + render().trimEnd());
    assert.deepStrictEqual(Object.keys(JSON.parse(out)), ['systemMessage'], 'no field that reaches the model');
    assert.strictEqual(shown(start()), undefined, 'nothing was recorded since');
    session('two');
    assert.strictEqual(shown(start()), LEAD + render().trimEnd());
  });

  it('shows it after /clear and on resume, not after a compaction or in a fork', () => {
    session('one');
    const before = tree();
    for (const source of ['compact', 'fork']) assert.strictEqual(shown(start({}, source)), undefined, source);
    assert.deepStrictEqual(tree(), before);
    assert.ok(shown(start({}, 'clear')));
    assert.strictEqual(shown(start({}, 'resume')), undefined, 'resumed, and nothing was recorded since');
    session('two');
    assert.ok(shown(start({}, 'resume')));
  });

  it('neither shows nor marks in a headless run', () => {
    session('one');
    const before = tree();
    assert.strictEqual(shown(start({ CLAUDE_CODE_SESSION_ATTENDED: '0' })), undefined);
    assert.strictEqual(shown(start({ CLAUDE_CODE_SESSION_ATTENDED: '', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })), undefined);
    assert.deepStrictEqual(tree(), before);
    assert.ok(shown(start({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })), 'an interactive session started inside a headless one');
  });

  it('adds one line to its own ledger and changes nothing else', () => {
    session('one');
    const data = path.dirname(ledger);
    fs.writeFileSync(path.join(data, 'notes.json'), '{"mine":true}');
    fs.writeFileSync(`${ledger}.tmp`, 'not finished');
    fs.mkdirSync(path.join(data, 'folder'));
    fs.symlinkSync(path.join(data, 'notes.json'), path.join(data, 'link'));
    const before = tree();
    assert.ok(shown(start()));
    const after = tree();
    const added = after[ledger].slice(before[ledger].length);
    assert.ok(after[ledger].startsWith(before[ledger]));
    assert.match(added, /^\{"card_shown":"[^"\n]+"\}\n$/);
    assert.deepStrictEqual({ ...after, [ledger]: before[ledger] }, before);
  });

  it('leaves no mark when the answer cannot be written, so the card comes again', () => {
    session('one');
    const before = tree();
    const fault = path.join(dir, 'fault.js');
    fs.writeFileSync(fault, "process.stdout.write = (text, done) => { if (typeof done === 'function') done(new Error('EPIPE')); return false; };");
    start({ NODE_OPTIONS: `--require ${fault}` });
    assert.deepStrictEqual(tree(), before);
    assert.ok(shown(start()));
  });

  it('changes nothing when the mark cannot be added, so the card comes again', () => {
    session('one');
    const before = tree();
    const fault = path.join(dir, 'fault.js');
    fs.writeFileSync(fault, "const fs = require('fs'); fs.writeSync = () => { throw new Error('ENOSPC'); };");
    assert.ok(shown(start({ NODE_OPTIONS: `--require ${fault}` })));
    assert.deepStrictEqual(tree(), before);
    assert.ok(shown(start()));
  });

  it('does not write onto a last line that is not finished', () => {
    session('one');
    fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8').trimEnd());
    const before = tree();
    assert.ok(shown(start()));
    assert.deepStrictEqual(tree(), before);
  });

  it('the mark is not counted: the card and the end of a session are as without it', () => {
    session('one');
    const plain = fs.readFileSync(ledger, 'utf8');
    const card = render();
    assert.ok(shown(start()));
    assert.notStrictEqual(fs.readFileSync(ledger, 'utf8'), plain, 'the premise');
    assert.strictEqual(render(), card);
    const end = () => run({ hook_event_name: 'SessionEnd', session_id: 'idle' });
    const marked = end();
    fs.writeFileSync(ledger, plain);
    assert.strictEqual(end(), marked);
  });

  it('shows nothing when there is no ledger, and makes none', () => {
    const before = tree();
    assert.strictEqual(start(), '{}\n');
    assert.deepStrictEqual(tree(), before);
  });
});
