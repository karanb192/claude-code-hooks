#!/usr/bin/env node
/**
 * Tests for dead-end-registry.js
 *
 * Run: node --test plugins/dead-end-registry/tests/dead-end-registry.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const crypto = require('node:crypto');

const mod = require('../dead-end-registry.js');
const {
  tokenize,
  keywords,
  jaccard,
  hunkLines,
  substantiveLines,
  hunkSimilarity,
  toolUseCode,
  findRevertedEdit,
  indexEdits,
  statements,
  withRegistryLock,
  extractDeadEnds,
  matchPrompt,
  matchEdit,
  editCode,
  estimateTokens,
  usdFor,
  messageText,
  renderPromptCard,
  renderEditReason,
  renderRegistry,
  persistDeadEnds,
  readRegistry,
  registryFileFor,
  compactRegistry,
  isFresh,
  truncateCode,
  route,
  REVERT_PATTERNS,
  PROMPT_MATCH_THRESHOLD,
  MIN_PROMPT_OVERLAP,
  HUNK_MATCH_THRESHOLD,
  MIN_HUNK_LINES,
  MAX_AGE_DAYS,
  MAX_REGISTRY_ENTRIES,
  MAX_CODE_LINES,
  MAX_CODE_CHARS,
} = mod;

const SCRIPT_PATH = path.join(__dirname, '../dead-end-registry.js');

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

// A transcript modelled on real Claude Code JSONL: assistant/user messages with
// content blocks and usage on assistant turns.
// The actual code that gets written (as an Edit tool_use) and later reverted.
// Kept in a constant so tests can prove the mined registry code === this hunk.
const REVERTED_WORKER_CODE =
  'const worker = new Worker("./image-worker.js");\nworker.on("message", handleImageResult);\nworker.postMessage(imageJob);\nreturn worker;';

function makeTranscript() {
  return [
    { type: 'user', message: { role: 'user', content: 'Can you move the image processing to worker threads for speed?' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Sure, I will move image processing onto worker threads using the worker_threads module.' }],
        usage: { input_tokens: 1200, output_tokens: 800 },
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Writing the worker threads image processing implementation now.' },
          {
            type: 'tool_use',
            id: 'toolu_worker',
            name: 'Edit',
            input: {
              file_path: 'src/image.js',
              old_string: '// process inline',
              new_string: REVERTED_WORKER_CODE,
            },
          },
        ],
        usage: { input_tokens: 1500, output_tokens: 1000 },
      },
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_worker', content: 'The file src/image.js has been updated.' }] } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'The worker threads implementation introduced a race condition in the event loop; I am reverting the worker thread change now.' }],
        usage: { input_tokens: 2000, output_tokens: 1500 },
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_revert',
            name: 'Edit',
            input: { file_path: 'src/image.js', old_string: REVERTED_WORKER_CODE, new_string: '// process inline' },
          },
        ],
      },
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_revert', content: 'The file src/image.js has been updated.' }] } },
    { type: 'user', message: { role: 'user', content: 'ok thanks, leave it single threaded then' } },
  ];
}

// Replicate the script's registry-file naming for a GIVEN home dir, since the
// module's registryFileFor() closes over the test process's own HOME.
function registryFileForHome(homeDir, cwd) {
  const key = cwd && String(cwd).trim() ? String(cwd).trim() : 'global';
  const slug = key.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-40) || 'root';
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
  return path.join(homeDir, '.claude', 'dead-end-registry', `${slug}-${hash}.jsonl`);
}

function withTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-tx-'));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { dir, file };
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit: text helpers
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: tokenize / keywords', () => {
  it('drops stopwords and short tokens', () => {
    const t = tokenize('We should move the image to worker threads');
    assert.ok(!t.includes('we'));
    assert.ok(!t.includes('the'));
    assert.ok(t.includes('image'));
    assert.ok(t.includes('worker'));
    assert.ok(t.includes('threads'));
  });

  it('returns [] for non-string / empty input', () => {
    assert.deepStrictEqual(tokenize(null), []);
    assert.deepStrictEqual(tokenize(''), []);
    assert.deepStrictEqual(tokenize(42), []);
  });

  it('keywords are unique and capped', () => {
    const k = keywords('worker worker worker threads threads image image processing pipeline', 3);
    assert.strictEqual(k.length, 3);
    assert.strictEqual(new Set(k).size, 3);
  });

  it('keeps dotted/pathish identifiers', () => {
    const k = keywords('use worker_threads module and src/index.js');
    assert.ok(k.includes('worker_threads'));
    assert.ok(k.some((w) => w.includes('index.js') || w.includes('src/index.js')));
  });

  it('reads the last word of a sentence like any other', () => {
    assert.deepStrictEqual(keywords('Move it to worker threads.'), keywords('Move it to worker threads'));
  });
});

describe('Unit: jaccard', () => {
  it('is 1 for identical sets', () => assert.strictEqual(jaccard(['a', 'b'], ['b', 'a']), 1));
  it('is 0 for disjoint sets', () => assert.strictEqual(jaccard(['a'], ['b']), 0));
  it('is 0 when either side empty', () => {
    assert.strictEqual(jaccard([], ['a']), 0);
    assert.strictEqual(jaccard(['a'], []), 0);
  });
  it('computes partial overlap correctly', () => {
    // {a,b,c} vs {b,c,d}: inter=2 union=4 => 0.5
    assert.strictEqual(jaccard(['a', 'b', 'c'], ['b', 'c', 'd']), 0.5);
  });
});

describe('Unit: hunk similarity', () => {
  it('strips +/- diff markers and whitespace', () => {
    const lines = hunkLines('+  const x = 1;\n-  const y = 2;\n   \n```');
    assert.ok(lines.includes('const x = 1;'));
    assert.ok(lines.includes('const y = 2;'));
    assert.ok(!lines.includes('```'));
    assert.ok(!lines.includes(''));
  });

  it('is 1.0 for identical code (ignoring markers)', () => {
    const a = 'const worker = new Worker(file);\nworker.postMessage(data);';
    const b = '+const worker = new Worker(file);\n+worker.postMessage(data);';
    assert.strictEqual(hunkSimilarity(a, b), 1);
  });

  it('is low for unrelated code', () => {
    const a = 'const worker = new Worker(file);';
    const b = 'export default function App() { return null; }';
    assert.ok(hunkSimilarity(a, b) < 0.2);
  });

  it('is 0 for empty input', () => {
    assert.strictEqual(hunkSimilarity('', 'x'), 0);
    assert.strictEqual(hunkSimilarity('x', ''), 0);
  });

  it('detects a mostly-reintroduced hunk above threshold', () => {
    const original = 'const w = new Worker(path);\nw.on("message", handle);\nw.postMessage(job);\nreturn w;';
    const reintroduced = 'const w = new Worker(path);\nw.on("message", handle);\nw.postMessage(job);\nreturn w; // retry';
    assert.ok(hunkSimilarity(original, reintroduced) >= HUNK_MATCH_THRESHOLD);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: code-snapshot capture (the enforcement-leg fix)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: toolUseCode', () => {
  it('extracts new_string from an Edit tool_use block', () => {
    const msg = { message: { role: 'assistant', content: [
      { type: 'text', text: 'editing' },
      { type: 'tool_use', name: 'Edit', input: { new_string: 'const x = 1;\nconst y = 2;' } },
    ] } };
    const uses = toolUseCode(msg);
    assert.strictEqual(uses.length, 1);
    assert.strictEqual(uses[0].tool, 'Edit');
    assert.strictEqual(uses[0].code, 'const x = 1;\nconst y = 2;');
  });

  it('extracts content from a Write tool_use block', () => {
    const msg = { message: { content: [
      { type: 'tool_use', name: 'Write', input: { content: 'file body' } },
    ] } };
    assert.strictEqual(toolUseCode(msg)[0].code, 'file body');
  });

  it('ignores non-Edit/Write tool_use and text-only messages', () => {
    assert.deepStrictEqual(
      toolUseCode({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }),
      []
    );
    assert.deepStrictEqual(toolUseCode({ message: { content: 'plain text' } }), []);
    assert.deepStrictEqual(toolUseCode(null), []);
  });

  it('skips empty code payloads', () => {
    assert.deepStrictEqual(
      toolUseCode({ message: { content: [{ type: 'tool_use', name: 'Edit', input: { new_string: '   ' } }] } }),
      []
    );
  });
});

describe('Unit: findRevertedEdit', () => {
  it('finds the preceding Edit that was reversed and that the subject names', () => {
    const edit = (id, from, to) => [
      { message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: 'src/worker-job.js', old_string: from, new_string: to } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'updated' }] } },
    ];
    const code = 'const worker = new Worker(path);\nworker.postMessage(job);';
    const messages = [...edit('t1', 'run(job);', code), ...edit('t2', code, 'run(job);')];
    assert.ok(findRevertedEdit(indexEdits(messages), 4, 'the worker job change').code.includes('new Worker'));
  });

  it('returns null when no Edit/Write precedes the revert', () => {
    const messages = [
      { message: { content: [{ type: 'text', text: 'we should try worker threads' }] } },
      { message: { content: [{ type: 'text', text: 'reverting that idea' }] } },
    ];
    assert.strictEqual(findRevertedEdit(indexEdits(messages), 1, 'worker threads'), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: transcript parsing
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: messageText', () => {
  it('reads string content', () => {
    assert.strictEqual(messageText({ message: { content: 'hello' } }), 'hello');
  });
  it('reads block-array content', () => {
    const t = messageText({ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } });
    assert.strictEqual(t, 'a\nb');
  });
  it('returns "" for missing content', () => {
    assert.strictEqual(messageText({}), '');
    assert.strictEqual(messageText(null), '');
  });
});

describe('Unit: estimateTokens / usdFor', () => {
  it('sums usage across assistant messages', () => {
    const tokens = estimateTokens(makeTranscript());
    // 1200+800 + 1500+1000 + 2000+1500 = 8000
    assert.strictEqual(tokens, 8000);
  });
  it('falls back to char estimate when no usage present', () => {
    const msgs = [{ message: { role: 'assistant', content: 'x'.repeat(400) } }];
    assert.strictEqual(estimateTokens(msgs), 100); // 400/4
  });
  it('usdFor returns null for zero/negative tokens', () => {
    assert.strictEqual(usdFor(0), null);
    assert.strictEqual(usdFor(-5), null);
  });
  it('usdFor returns a positive rounded number', () => {
    const usd = usdFor(1_000_000);
    assert.ok(typeof usd === 'number' && usd > 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: extraction
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: extractDeadEnds', () => {
  it('extracts a reverted approach with reason + keywords', () => {
    const ends = extractDeadEnds(makeTranscript());
    assert.ok(ends.length >= 1, 'expected at least one dead end');
    const e = ends[0];
    assert.ok(['reverted', 'caused a defect'].includes(e.reason));
    assert.ok(e.keywords.includes('worker') || e.keywords.includes('threads'));
    assert.ok(typeof e.summary === 'string' && e.summary.length > 0);
    assert.ok(typeof e.fingerprint === 'string' && e.fingerprint.length > 0);
  });

  it('captures the reverted code snapshot from a nearby Edit tool_use', () => {
    const ends = extractDeadEnds(makeTranscript());
    const withCode = ends.find((e) => e.code);
    assert.ok(withCode, 'expected a dead end carrying a code snapshot');
    // The captured code must be the actual new_string that was written & reverted.
    assert.ok(withCode.code.includes('new Worker'));
    assert.ok(withCode.code.includes('postMessage'));
    assert.strictEqual(withCode.code, REVERTED_WORKER_CODE);
  });

  it('leaves code undefined when there is no Edit/Write tool_use to snapshot', () => {
    const proseOnly = [
      { message: { role: 'user', content: 'move image processing to worker threads' } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'that worker threads image processing approach caused a race condition, reverting' }] } },
    ];
    const ends = extractDeadEnds(proseOnly);
    assert.ok(ends.length >= 1);
    assert.strictEqual(ends[0].code, undefined);
  });

  it('returns [] when there is no revert signal', () => {
    const clean = [
      { message: { role: 'user', content: 'add a hello world function' } },
      { message: { role: 'assistant', content: [{ type: 'text', text: 'Added a hello world function, all tests pass.' }] } },
    ];
    assert.deepStrictEqual(extractDeadEnds(clean), []);
  });

  it('returns [] for empty / non-array input', () => {
    assert.deepStrictEqual(extractDeadEnds([]), []);
    assert.deepStrictEqual(extractDeadEnds(null), []);
  });

  it('dedupes identical fingerprints', () => {
    const repeated = [
      { message: { content: 'move image processing to worker threads' } },
      { message: { content: 'reverting the worker threads image processing change' } },
      { message: { content: 'move image processing to worker threads' } },
      { message: { content: 'reverting the worker threads image processing change again' } },
    ];
    const ends = extractDeadEnds(repeated);
    const fps = ends.map((e) => e.fingerprint);
    assert.strictEqual(fps.length, new Set(fps).size);
  });

  it('skips too-vague reverts (insufficient keywords)', () => {
    const vague = [{ message: { content: 'revert it' } }];
    assert.deepStrictEqual(extractDeadEnds(vague), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: false-positive guards (the review's near-miss corpus)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: matchPrompt false-positive guards', () => {
  it('generic prompt "fix the tests" never matches', () => {
    const registry = [
      { fingerprint: 'g', keywords: ['fix', 'tests', 'auth', 'login', 'timeout'] },
    ];
    assert.deepStrictEqual(matchPrompt('fix the tests', registry), []);
  });

  it('does not match on generic-only overlap even when jaccard is high', () => {
    // Overlap = fix, tests, error (3 shared): all generic dev words.
    const registry = [{ fingerprint: 'y', keywords: ['fix', 'tests', 'error', 'websocket'] }];
    assert.deepStrictEqual(matchPrompt('fix the tests error', registry), []);
  });

  it('requires at least MIN_PROMPT_OVERLAP shared keywords', () => {
    assert.ok(MIN_PROMPT_OVERLAP >= 3);
    // Only 2 shared keywords, even though jaccard would be well above threshold.
    const registry = [{ fingerprint: 'x', keywords: ['worker', 'threads'] }];
    assert.deepStrictEqual(matchPrompt('worker threads refactor cleanup', registry), []);
  });

  it('still matches a specific prompt with distinctive overlap', () => {
    const registry = [
      { fingerprint: 'z', keywords: ['websocket', 'reconnect', 'backoff', 'jitter'] },
    ];
    const m = matchPrompt('add websocket reconnect with backoff', registry);
    assert.strictEqual(m.length, 1);
    assert.strictEqual(m[0].entry.fingerprint, 'z');
  });
});

describe('Unit: substantiveLines / matchEdit near-miss corpus', () => {
  it('substantiveLines drops brackets, comments, and import boilerplate', () => {
    const lines = substantiveLines(
      "import fs from 'fs';\nconst path = require('path');\n// setup\n}\n});\nreturn;\nconst pool = createPool(4);"
    );
    assert.deepStrictEqual(lines, ['const pool = createpool(4);']);
  });

  it('does not fire on shared import boilerplate', () => {
    const registry = [{
      fingerprint: 'a',
      code: "import fs from 'fs';\nimport path from 'path';\nimport os from 'os';\nconst cache = buildLruCache(500);",
    }];
    const edit = "import fs from 'fs';\nimport path from 'path';\nimport os from 'os';\nconst pool = createWorkerPool(4);";
    assert.strictEqual(matchEdit(edit, registry), null);
  });

  it('does not fire on brackets/whitespace-only similarity', () => {
    const registry = [{ fingerprint: 'b', code: '}\n});\n]\nconst realWork = computeThing(alpha, beta);' }];
    const edit = '  }\n  });\n]\n\nconst differentWork = renderChart(data);';
    assert.strictEqual(matchEdit(edit, registry), null);
  });

  it('does not fire on comment-only overlap', () => {
    const registry = [{ fingerprint: 'd', code: '// worker pool\n// retries the job\n// with backoff\nconst a = fetchQueue();' }];
    const edit = '// worker pool\n// retries the job\n// with backoff\nconst b = drainQueue();';
    assert.strictEqual(matchEdit(edit, registry), null);
  });

  it('does not fire on similar-but-refactored code sharing only one real line', () => {
    const registry = [{
      fingerprint: 'c',
      code: 'const worker = new Worker(workerPath);\nworker.on("message", onResult);\nworker.postMessage(job);\nreturn worker;',
    }];
    const edit = 'const pool = new WorkerPool(workerPath, 4);\npool.schedule(job, onResult);\nworker.postMessage(job);\nreturn pool.stats();';
    assert.strictEqual(matchEdit(edit, registry), null);
  });

  it('still fires when a real multi-line hunk is reintroduced verbatim', () => {
    const code = 'const w = new Worker(p);\nw.on("message", h);\nw.postMessage(j);\nconst result = awaitResult(w);';
    const registry = [{ fingerprint: 'e', code, date: '2026-07-01', reason: 'reverted', summary: 'worker threads' }];
    const m = matchEdit(code, registry);
    assert.ok(m, 'verbatim reintroduction must fire');
    assert.strictEqual(m.score, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: mining precision (churn / bug reports / defect mentions ≠ dead ends)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: extractDeadEnds mining precision', () => {
  it('does not mine a USER bug report ("X is broken") as a dead end', () => {
    const msgs = [
      { type: 'user', message: { role: 'user', content: 'the login page is broken and the checkout tests are not working' } },
    ];
    assert.deepStrictEqual(extractDeadEnds(msgs), []);
  });

  it('does not mine a mere mention of a defect noun ("avoids a race condition")', () => {
    const msgs = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Using a mutex here avoids any race condition in the job queue handler.' }] } },
    ];
    assert.deepStrictEqual(extractDeadEnds(msgs), []);
  });

  it('still mines an assistant "didn\'t work, changing course" message', () => {
    const msgs = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: "I tried the worker threads image processing approach, but it didn't work." }] } },
    ];
    const ends = extractDeadEnds(msgs);
    assert.strictEqual(ends.length, 1);
    assert.strictEqual(ends[0].reason, "didn't work");
  });

  it('mined summary is real transcript text, not a placeholder', () => {
    const ends = extractDeadEnds(makeTranscript());
    assert.ok(ends[0].summary.toLowerCase().includes('revert') || ends[0].summary.toLowerCase().includes('race'));
  });

  it('truncates oversized mined code snapshots (secret/size bound)', () => {
    const bigCode = Array.from({ length: 300 }, (_, i) => `const line${i} = compute(${i});`).join('\n');
    const msgs = [
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'text', text: 'adding the worker threads processing pipeline module' },
        { type: 'tool_use', id: 'w1', name: 'Edit', input: { file_path: 'src/pipeline.js', old_string: 'run();', new_string: bigCode } },
      ] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'updated' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reverting the worker threads processing pipeline change' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'w2', name: 'Edit', input: { file_path: 'src/pipeline.js', old_string: bigCode, new_string: 'run();' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w2', content: 'updated' }] } },
    ];
    const withCode = extractDeadEnds(msgs).find((e) => e.code);
    assert.ok(withCode, 'expected a code-carrying dead end');
    assert.ok(withCode.code.length <= MAX_CODE_CHARS);
    assert.ok(withCode.code.split('\n').length <= MAX_CODE_LINES);
  });

  it('windows the token estimate to the detour, not the whole session', () => {
    const msgs = [];
    for (let i = 0; i < 20; i++) {
      msgs.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Implemented the CSS grid layout for the dashboard panels.' }], usage: { input_tokens: 100, output_tokens: 0 } } });
    }
    msgs.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reverting the worker threads image processing change' }], usage: { input_tokens: 100, output_tokens: 0 } } });
    const ends = extractDeadEnds(msgs);
    assert.strictEqual(ends.length, 1);
    // Lookback window is 10 messages + the revert message: 11 × 100 tokens,
    // NOT the whole session's 2100.
    assert.strictEqual(ends[0].tokens, 1100);
  });

  it('truncateCode is a no-op for small snippets', () => {
    assert.strictEqual(truncateCode('const a = 1;\nconst b = 2;'), 'const a = 1;\nconst b = 2;');
    assert.strictEqual(truncateCode(''), '');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: what counts as a dead end, generated from statements and frames
// ─────────────────────────────────────────────────────────────────────────────

const userSays = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const claudeSays = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolCall = (id, name, input) => ({ type: 'assistant', cwd: '/repo', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id, isError) => ({ type: 'user', cwd: '/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'result' }] } });

const UNDO_BUTTON_PROMPT = 'Add an undo button to the drawing canvas toolbar with keyboard shortcut';
const UNDO_BUTTON_AGAIN = 'Fix the undo button on the drawing canvas toolbar';
const UNDO_BUTTON_SESSION = [userSays(UNDO_BUTTON_PROMPT), claudeSays('Added the button and the shortcut.')];

// [statement, a later prompt on the same subject]
const WALKED_BACK = [
  ['I reverted the worker threads image pipeline because it leaked memory.', 'Move the image pipeline to worker threads'],
  ["I've rolled back the postgres schema split because it caused lock contention.", 'Split the postgres schema again'],
  ['I am reverting the websocket reconnect backoff.', 'Add websocket reconnect with backoff'],
  ['Reverted the websocket reconnect backoff.', 'Add websocket reconnect with backoff'],
  ['Reverting the websocket reconnect backoff change.', 'Add websocket reconnect with backoff'],
  ['I tried the worker threads image pipeline, but reverted it.', 'Move the image pipeline to worker threads'],
  ['I undid the websocket reconnect backoff.', 'Add websocket reconnect with backoff'],
  ['I had to undo the websocket reconnect backoff.', 'Add websocket reconnect with backoff'],
  ['I gave up on websocket reconnect backoff.', 'Add websocket reconnect with backoff'],
  ['We abandoned the postgres schema split.', 'Split the postgres schema again'],
  ['I ruled out the worker threads image pipeline approach.', 'Move the image pipeline to worker threads'],
  ["I tried the worker threads image pipeline approach, but it didn't work.", 'Move the image pipeline to worker threads'],
  ['I tried the worker threads image pipeline approach, but it did not work.', 'Move the image pipeline to worker threads'],
  ['That worker threads image pipeline approach caused a deadlock, reverting.', 'Move the image pipeline to worker threads'],
];

const ORDINARY = [
  UNDO_BUTTON_PROMPT,
  UNDO_BUTTON_AGAIN,
  'Undo the last drawing canvas edit with Ctrl Z.',
  'Revert the canvas to its first state when reset is pressed.',
  'Add a cancel button and revert the form to its saved values.',
  'Let users undo the last stroke on the drawing canvas.',
  'How does git revert differ from git reset --hard when the branch is shared?',
  'I ruled out a network problem, so the delay comes from the parser module.',
  'I ruled out the retry approach as the cause of the delay in the parser.',
  'Added the undo button and the redo shortcut to the toolbar.',
  'You can revert the websocket change with git revert HEAD.',
  'The transaction was rolled back when the insert failed.',
  'Reverted commits stay visible in the branch history.',
  'Reverting the websocket client change would lose the backoff.',
  'Reverting the websocket client change, even partially, would break the build.',
  'Reverting the websocket client change fails the new regression test.',
  'Abandoned carts are cleaned by the nightly email job.',
  'The handler catches the error, reverting the optimistic update in the store.',
  'The form handler catches the error, reverting.',
  'The client gave up after three retries, so the request fails.',
  'I fixed the broken link in the websocket documentation page.',
  "The login button didn't work because the click handler was missing.",
  "I tried the login page button, but it didn't work.",
  "The --force option doesn't work on Windows because of path quoting.",
  'The missing await caused a race condition in the parser module.',
  'The settings page is a dead end for keyboard users.',
  'I temporarily reverted the websocket client fix to confirm the new test fails.',
  'I reverted the websocket client fix, watched the test fail, then restored it.',
  'I reverted the websocket client fix. Then restored it.',
  'I accidentally reverted my websocket client edits.',
  'I reverted nothing in the websocket client module.',
  'We should abandon the websocket client module soon.',
];

const lower = (s) => (/^I\b/.test(s) ? s : s[0].toLowerCase() + s.slice(1));
const noStop = (s) => s.replace(/[.?]$/, '');
// Each frame makes a statement something the speaker does not assert, or adds a
// second subject to it.
const FRAMES = {
  'double quotes': (s) => `The log has "${s}" in yellow.`,
  'double quotes after another sentence': (s) => `The log says "Hello. ${s}"`,
  'double quotes over two paragraphs': (s) => `The log has "Hello.\n\n${s}" in yellow.`,
  'curly quotes': (s) => `The log has “Hello. ${s}” in yellow.`,
  'single quotes': (s) => `The log has 'Hello. ${s}' in yellow.`,
  'single quotes over two paragraphs': (s) => `The log has 'Hello.\n\n${s}' in yellow.`,
  'curly single quotes': (s) => `The log has ‘Hello. ${s}’ in yellow.`,
  'a quote that never closes': (s) => `The log has "Hello. ${s}`,
  'an inch mark before a quote': (s) => `The 5" log has "Hello. ${s}" in yellow.`,
  'inline code': (s) => `The log has \`Hello. ${s}\` in yellow.`,
  'inline code over two lines': (s) => `The log has \`Hello.\n${s}\` in yellow.`,
  'double backticks': (s) => `The log has \`\`Hello. ${s}\`\` in yellow.`,
  'a code block': (s) => `The output:\n\`\`\`\nHello.\n${s}\n\`\`\`\nThat is all.`,
  'a tilde code block': (s) => `The output.\n~~~text\n${s}\n~~~\nThat is all.`,
  'an indented code block': (s) => `The output.\n\n    ${s}\n\nThat is all.`,
  'a block quote': (s) => `The log has this.\n> Hello.\n${s}`,
  'a table': (s) => `The log has this.\n\n| Hello | ${s} |\n|---|---|`,
  'a comment': (s) => `<!--\n${s}\n-->\nThat is all.`,
  'a tagged block': (s) => `<system-reminder>Hello.\n${s}</system-reminder>\nThat is all.`,
  'an introduced line': (s) => `Suggested commit message:\n\n${s}`,
  'an introduced letter': (s) => `Suggested reply:\n\nHello Bob.\n\n${s}`,
  'a heading': (s) => `## What I did not do\n\n${s}`,
  'an introduced list': (s) => `The changelog says:\n- Hello.\n- ${s}`,
  'a denial': (s) => `I never said ${lower(s)}`,
  'a flat denial': (s) => `It is not true that ${lower(s)}`,
  'a denial over two lines': (s) => `I never said that\n${s}`,
  'a denial over two paragraphs': (s) => `I never said that\n\n${s}`,
  'a denial that trails off': (s) => `I never said... ${s}`,
  'someone else': (s) => `The reviewer said ${lower(s)}`,
  'someone else over two lines': (s) => `According to the reviewer\n${s}`,
  'someone else, without "said"': (s) => `The log shows ${lower(s)}`,
  'someone else, afterwards': (s) => `${noStop(s)}, according to the log.`,
  'a note from someone else': (s) => `Her note: ${lower(s)}`,
  'an example': (s) => `A message can be short, e.g. ${s}`,
  'a condition': (s) => `If the tests fail, ${lower(s)}`,
  'a condition, afterwards': (s) => `${noStop(s)} if the tests fail.`,
  'a question': (s) => `${noStop(s)}?`,
  'a question about it': (s) => `Should the notes say ${noStop(lower(s))}?`,
  'a second subject, denied': (s) => `${noStop(s)}, not the undo button on the drawing canvas toolbar.`,
  'a second subject, kept': (s) => `${noStop(s)}, keeping the undo button on the drawing canvas toolbar.`,
  'a second subject, kept, without a comma': (s) => `${noStop(s)} but kept the undo button on the drawing canvas toolbar.`,
  'a second subject, instead': (s) => `${noStop(s)} instead of the undo button on the drawing canvas toolbar.`,
  'a second subject, preferred': (s) => `${noStop(s)} in favor of the undo button on the drawing canvas toolbar.`,
};

describe('Generated: a statement counts, a framed one does not', () => {
  for (const [who, says] of [['Claude', claudeSays], ['the user', userSays]]) {
    const stores = (text) => extractDeadEnds([...UNDO_BUTTON_SESSION, says(text)]).length > 0;
    for (const [statement, laterPrompt] of WALKED_BACK) {
      it(`${who}: ${statement}`, () => {
        const ends = extractDeadEnds([...UNDO_BUTTON_SESSION, says(statement)]);
        assert.strictEqual(ends.length, 1, 'a plain statement stores one entry');
        const extra = ends[0].keywords.filter((k) => !keywords(statement, Infinity).includes(k));
        assert.deepStrictEqual(extra, [], 'its keywords come from the statement');
        assert.strictEqual(matchPrompt(laterPrompt, ends).length, 1, 'it warns on its own subject');
        assert.deepStrictEqual(matchPrompt(UNDO_BUTTON_AGAIN, ends), [], 'and not on the other one');
        assert.deepStrictEqual(Object.keys(FRAMES).filter((f) => stores(FRAMES[f](statement))), [], 'a framed statement stores nothing');
      });
    }
    for (const text of ORDINARY) {
      it(`${who}, ordinary: ${text}`, () => {
        assert.strictEqual(stores(text), false, 'plain');
        assert.deepStrictEqual(Object.keys(FRAMES).filter((f) => stores(FRAMES[f](text))), []);
      });
    }
  }

  it('stores nothing for a session that adds an undo button', () => {
    assert.deepStrictEqual(extractDeadEnds(UNDO_BUTTON_SESSION), []);
  });

  it('takes keywords from the subject, not from the reason', () => {
    const [end] = extractDeadEnds([claudeSays('I reverted the cache layer change because worker threads need the image pipeline.')]);
    assert.deepStrictEqual(end.keywords, ['cache', 'layer', 'change']);
  });

  it('reads a statement wrapped over two lines, and one with a name in backticks', () => {
    const [wrapped] = extractDeadEnds([claudeSays('I reverted the worker threads\nimage pipeline.')]);
    assert.deepStrictEqual(wrapped.keywords, ['worker', 'threads', 'image', 'pipeline']);
    const [code] = extractDeadEnds([claudeSays('I reverted the `worker_threads` image pipeline.')]);
    assert.deepStrictEqual(code.keywords, ['worker_threads', 'image', 'pipeline']);
  });

  it('ignores rows that nobody said: client notes, summaries and bookkeeping', () => {
    const [text] = WALKED_BACK[0];
    assert.deepStrictEqual(extractDeadEnds([{ ...userSays(text), isMeta: true }]), []);
    assert.deepStrictEqual(extractDeadEnds([{ ...userSays(text), isCompactSummary: true }]), []);
    assert.deepStrictEqual(extractDeadEnds([{ type: 'system', content: text }]), []);
  });
});

describe('Unit: evidence that an edit was reverted', () => {
  const WORKER = 'const worker = new Worker("./image-worker.js");\nworker.on("message", handleImage);\nworker.postMessage(imageJob);';
  const INLINE = 'const image = resizeInline(imageJob);\nhandleImage(image);\nreturn image;';
  const CACHE = 'const cache = new Map();\ncache.set(key, value);\nreturn cache.get(key);';
  const FILE = '/repo/src/image-worker.js';
  const ok = (id, name, input) => [toolCall(id, name, input), toolResult(id, false)];
  const editCall = (id, file, from, to) => toolCall(id, 'Edit', { file_path: file, old_string: from, new_string: to });
  const edit = (id, file, from, to) => [editCall(id, file, from, to), toolResult(id, false)];
  const bash = (id, command) => ok(id, 'Bash', { command });
  const TRY = edit('t1', FILE, INLINE, WORKER);
  const REVERSE = edit('t2', FILE, WORKER, INLINE);
  const DONE = claudeSays('I reverted the image worker change because it leaked memory.');
  const snapshots = (...messages) => extractDeadEnds(messages.flat()).map((e) => e.code);

  it('takes an edit that a later edit reverses, before or after the statement', () => {
    assert.deepStrictEqual(snapshots(TRY, REVERSE, DONE), [WORKER]);
    assert.deepStrictEqual(snapshots(TRY, claudeSays('I am reverting the image worker change.'), REVERSE), [WORKER]);
  });

  it('takes an edit whose file git put back', () => {
    for (const command of ['git checkout -- src/image-worker.js', 'git checkout HEAD -- src/image-worker.js', 'git restore src/image-worker.js', 'git restore -- src/image-worker.js', 'git restore --worktree src/image-worker.js']) {
      assert.deepStrictEqual(snapshots(TRY, bash('t2', command), DONE), [WORKER], command);
    }
  });

  it('takes no snapshot from a command that does not prove the file was put back', () => {
    const f = 'src/image-worker.js';
    for (const command of [
      `git checkout ${f}`, `git checkout HEAD ${f}`, `git restore --staged ${f}`, 'git restore tests/image-worker.js', `git restore other/${f}`, 'git restore .',
      `echo git restore ${f}`, `echo "git checkout -- ${f}"`, `git checkout feature -- ${f}`, `git checkout feature ${f}`, `git checkout -b ${f}`,
      `git restore --source=HEAD~3 ${f}`, `git -C sub restore ${f}`, `cd sub && git restore ${f}`, `git restore ${f} || true`, `git restore ${f} # later`, `grep "git restore ${f}" notes.txt`,
    ]) {
      assert.deepStrictEqual(snapshots(TRY, bash('t2', command), DONE), [undefined], command);
    }
  });

  it('does not take a branch name for a file name', () => {
    const cacheEdit = edit('t1', '/repo/cache', 'x', CACHE);
    cacheEdit[0].message.content.unshift({ type: 'text', text: 'Adding the cache layer.' });
    const said = claudeSays('I reverted the cache layer change.');
    assert.deepStrictEqual(snapshots(cacheEdit, bash('t2', 'git checkout cache'), said), [undefined]);
    assert.deepStrictEqual(snapshots(cacheEdit, bash('t2', 'git restore cache'), said), [undefined]);
  });

  it('takes no snapshot when the restore failed, has no result, or follows a git command that can change the index', () => {
    const restore = toolCall('t2', 'Bash', { command: 'git restore src/image-worker.js' });
    assert.deepStrictEqual(snapshots(TRY, restore, toolResult('t2', true), DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY, restore, DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY, bash('t3', 'git add -A'), restore, toolResult('t2', false), DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY, bash('t3', 'git diff src'), restore, toolResult('t2', false), DONE), [WORKER]);
  });

  it('takes no snapshot when the edit failed, has no result, or is still in place', () => {
    assert.deepStrictEqual(snapshots(TRY[0], toolResult('t1', true), REVERSE, DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY[0], REVERSE, DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY, DONE), [undefined]);
    assert.deepStrictEqual(snapshots(TRY, claudeSays('I am reverting the image worker change.')), [undefined]);
  });

  it('goes by the order in which calls finished', () => {
    const restore = toolCall('t2', 'Bash', { command: 'git restore src/image-worker.js' });
    const inverse = editCall('t2', FILE, WORKER, INLINE);
    for (const second of [restore, inverse]) {
      assert.deepStrictEqual(snapshots(TRY[0], second, toolResult('t2', false), toolResult('t1', false), DONE), [undefined], 'the reversal finished first');
      assert.deepStrictEqual(snapshots(TRY[0], second, toolResult('t1', false), toolResult('t2', false), DONE), [undefined], 'it started before the edit had finished');
    }
    const again = editCall('t3', FILE, INLINE, WORKER);
    assert.deepStrictEqual(snapshots(TRY, again, restore, toolResult('t2', false), toolResult('t3', false), DONE), [undefined], 'another edit of the file was still running');
  });

  it('takes no snapshot when the edit was applied again', () => {
    assert.deepStrictEqual(snapshots(TRY, REVERSE, edit('t3', FILE, INLINE, WORKER), DONE), [undefined]);
  });

  it('takes no snapshot from a reversed edit that the statement does not name', () => {
    assert.deepStrictEqual(snapshots(edit('t1', '/repo/src/cache.js', 'x', CACHE), edit('t2', '/repo/src/cache.js', CACHE, 'x'), DONE), [undefined]);
  });

  it('reads a long transcript once, however many statements it holds', () => {
    const rows = (n) => Array.from({ length: n / 3 }, (_, i) => [
      ...edit(`e${i}`, `/repo/src/part${i % 7}.js`, `old${i}`, `const part${i} = build(${i});`),
      claudeSays(`I reverted the part${i} builder change because area${i} leaked.`),
    ]).flat();
    const time = (messages) => {
      const t0 = process.hrtime.bigint();
      assert.ok(extractDeadEnds(messages).length > 100);
      return Number(process.hrtime.bigint() - t0) / 1e6;
    };
    const small = rows(1500);
    const large = rows(6000);
    time(small);
    const ratio = Math.min(...[1, 2, 3].map(() => time(large))) / Math.min(...[1, 2, 3].map(() => time(small)));
    assert.ok(ratio < 10, `four times the rows took ${ratio.toFixed(1)} times as long`);
  });

  describe('a request from the user', () => {
    const resize = [editCall('t1', FILE, INLINE, WORKER), toolResult('t1', false)];
    resize[0].message.content.unshift({ type: 'text', text: 'Moving image resizing onto worker threads.' });
    const cache = edit('c1', '/repo/src/cache.js', 'x', CACHE);
    const cacheBack = edit('c2', '/repo/src/cache.js', CACHE, 'x');

    it('counts when it only points back and the edit just made is reversed after it', () => {
      for (const request of ['Undo that, please.', 'revert it', 'Please revert the last change.', 'no, undo that change']) {
        assert.deepStrictEqual(extractDeadEnds([...resize, userSays(request)]), [], `${request} (not done)`);
        const [end] = extractDeadEnds([...resize, userSays(request), ...REVERSE]);
        assert.strictEqual(end.code, WORKER, request);
        assert.strictEqual(matchPrompt('Move image resizing onto worker threads again', [end]).length, 1, request);
      }
    });

    it('never counts when it has a subject of its own, whatever is reversed', () => {
      for (const request of ['Undo the last drawing canvas edit with Ctrl Z.', 'Revert the image worker change.', 'Undo that when the user presses Ctrl Z.', 'Add a toast. Undo that.', 'Can you undo that?']) {
        assert.deepStrictEqual(extractDeadEnds([...resize, userSays(request), ...REVERSE]), [], request);
        assert.deepStrictEqual(extractDeadEnds([...cache, userSays(request), ...cacheBack]), [], request);
      }
    });

    it('does not count when something other than the last edit is reversed', () => {
      assert.deepStrictEqual(extractDeadEnds([...cache, ...resize, userSays('Undo that.'), ...cacheBack]), []);
      assert.deepStrictEqual(extractDeadEnds([...resize, ...REVERSE, userSays('Undo that.')]), [], 'reversed before the request');
    });
  });
});

describe('Unit: entries stored by earlier versions', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-old-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const stored = (id, signal, summary) => ({
    id, date: '2026-01-01', ts: new Date().toISOString(), summary, reason: 'x', signal, keywords: keywords(UNDO_BUTTON_PROMPT), fingerprint: id, source_event: 'Stop',
  });

  it('are listed as no longer warning, whatever they say, and stay in the file', () => {
    const file = path.join(tmp, 'old.jsonl');
    const lines = [
      stored('button', 'undo', UNDO_BUTTON_PROMPT),
      stored('report', 'didnt-work', "I tried the undo button approach, but it didn't work."),
      stored('worker', 'reverted', 'I reverted the worker threads image pipeline.'),
    ].map((e) => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(file, lines);
    const entries = readRegistry(file);
    assert.deepStrictEqual(entries.map((e) => e.silent), [true, true, true]);
    assert.strictEqual((renderRegistry(entries).match(/no longer warns/g) || []).length, 3);
    compactRegistry(file);
    persistDeadEnds(file, [], {});
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), lines);
  });

  it('do not keep the same dead end from being stored again with evidence', () => {
    const file = path.join(tmp, 'again.jsonl');
    fs.writeFileSync(file, JSON.stringify(stored('same', 'reverted', 'I reverted it.')) + '\n');
    persistDeadEnds(file, [{ summary: 's', reason: 'r', signal: 'reverted', keywords: ['a', 'b', 'c'], fingerprint: 'same' }], {});
    assert.deepStrictEqual(readRegistry(file).map((e) => !!e.silent), [true, false]);
  });

  it('leaves hand-written entries alone', () => {
    const file = path.join(tmp, 'hand.jsonl');
    fs.writeFileSync(file, JSON.stringify({ fingerprint: 'mine', keywords: ['a', 'b', 'c'], summary: 'Undo button', code: 'x' }) + '\n');
    const [entry] = readRegistry(file);
    assert.deepStrictEqual([entry.code, entry.silent], ['x', undefined]);
  });
});

describe('Unit: writing the registry', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-lock-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
  const full = (name) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, Array.from({ length: MAX_REGISTRY_ENTRIES + 50 }, (_, i) => JSON.stringify({ fingerprint: `fp${i}`, ts: new Date().toISOString() })).join('\n') + '\n');
    return file;
  };
  const candidate = (fingerprint, code) => ({ summary: 's', reason: 'r', signal: 'reverted', keywords: ['a', 'b', 'c'], fingerprint, code });
  const child = (code, ...args) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', code, ...args], { env: { ...process.env, HOME: tmp }, stdio: ['ignore', 'ignore', 'inherit'] });
    c.on('close', (status) => (status === 0 ? resolve(c.pid) : reject(new Error(`exited with ${status}`))));
  });

  it('writes nothing while another session holds the lock', () => {
    const file = full('held.jsonl');
    const before = fs.readFileSync(file, 'utf-8');
    withRegistryLock(file, 0, () => {
      assert.strictEqual(persistDeadEnds(file, [candidate('late')], {}), null, 'the caller learns that nothing was stored');
      compactRegistry(file);
    });
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), before);
    assert.strictEqual(persistDeadEnds(file, [candidate('late')], {}).length, 1, 'the next Stop stores it');
    compactRegistry(file);
    assert.strictEqual(readRegistry(file).length, MAX_REGISTRY_ENTRIES);
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.startsWith('held.jsonl.')), []);
  });

  it('takes over a lock only when its owner is a process of this machine that is gone', async () => {
    const file = path.join(tmp, 'dead.jsonl');
    const gone = await child('');
    const host = os.hostname().replace(/\s/g, '');
    for (const [owner, takenOver] of [[`${host} ${gone}`, true], [`${host} ${process.pid}`, false], [`elsewhere ${gone}`, false], ['', false]]) {
      fs.writeFileSync(`${file}.lock`, owner);
      assert.strictEqual(withRegistryLock(file, 100, () => 'ran'), takenOver ? 'ran' : null, owner);
      fs.rmSync(`${file}.lock`, { force: true });
    }
  });

  it('keeps every entry it reports as stored when sessions write and compact at once', async () => {
    const file = full('race.jsonl');
    const writer = `
      const m = require(${JSON.stringify(SCRIPT_PATH)});
      const [file, who] = process.argv.slice(1);
      for (let i = 0; i < 25; i++) {
        const entry = { summary: 's', reason: 'r', signal: 'reverted', keywords: ['a', 'b', 'c'], fingerprint: who + '-' + i };
        if (m.persistDeadEnds(file, [entry], {})) require('fs').appendFileSync(file + '.stored', entry.fingerprint + '\\n');
        m.compactRegistry(file);
      }`;
    await Promise.all(['w1', 'w2', 'w3', 'w4'].map((who) => child(writer, file, who)));
    const reported = fs.readFileSync(`${file}.stored`, 'utf-8').trim().split('\n').sort();
    const kept = readRegistry(file).map((e) => e.fingerprint).filter((f) => /^w\d-/.test(f)).sort();
    assert.ok(reported.length > 0);
    assert.deepStrictEqual(kept, reported);
  });

  it('follows later evidence in the same session: the snapshot comes and goes', () => {
    const file = path.join(tmp, 'evidence.jsonl');
    const code = 'a();\nb();\nc();';
    const now = () => readRegistry(file).map((e) => e.code);
    persistDeadEnds(file, [candidate('fp')], { session_id: 's1' });
    persistDeadEnds(file, [candidate('fp', code)], { session_id: 's1' });
    assert.deepStrictEqual(now(), [code]);
    persistDeadEnds(file, [candidate('fp')], { session_id: 's2' });
    assert.deepStrictEqual(now(), [code], 'another session has no say');
    persistDeadEnds(file, [candidate('fp')], { session_id: 's1' });
    assert.deepStrictEqual(now(), [undefined]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: staleness + registry growth bounds
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: staleness / compaction', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-stale-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const dayMs = 24 * 60 * 60 * 1000;

  it('isFresh accepts recent, rejects ancient, keeps undated entries', () => {
    assert.strictEqual(isFresh({ ts: new Date().toISOString() }), true);
    assert.strictEqual(isFresh({ ts: new Date(Date.now() - (MAX_AGE_DAYS + 10) * dayMs).toISOString() }), false);
    assert.strictEqual(isFresh({}), true);
    assert.strictEqual(isFresh({ ts: 'garbage' }), true);
  });

  it('readRegistry drops entries older than MAX_AGE_DAYS', () => {
    const file = path.join(tmp, 'stale.jsonl');
    const old = { fingerprint: 'old', ts: new Date(Date.now() - (MAX_AGE_DAYS + 30) * dayMs).toISOString() };
    const fresh = { fingerprint: 'fresh', ts: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(old) + '\n' + JSON.stringify(fresh) + '\n');
    assert.deepStrictEqual(readRegistry(file).map((e) => e.fingerprint), ['fresh']);
  });

  it('compactRegistry rewrites an oversized file down to the cap, keeping the newest', () => {
    const file = path.join(tmp, 'big.jsonl');
    const lines = [];
    for (let i = 0; i < MAX_REGISTRY_ENTRIES * 2 + 200; i++) {
      lines.push(JSON.stringify({ fingerprint: `fp${i}`, ts: new Date().toISOString() }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    compactRegistry(file);
    const kept = fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean);
    assert.strictEqual(kept.length, MAX_REGISTRY_ENTRIES);
    assert.ok(kept[kept.length - 1].includes(`fp${MAX_REGISTRY_ENTRIES * 2 + 199}`), 'newest entry survives');
  });

  it('compactRegistry leaves small files untouched', () => {
    const file = path.join(tmp, 'small.jsonl');
    fs.writeFileSync(file, JSON.stringify({ fingerprint: 'one' }) + '\n');
    compactRegistry(file);
    assert.strictEqual(fs.readFileSync(file, 'utf-8').trim(), JSON.stringify({ fingerprint: 'one' }));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: prompt / edit matching
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: matchPrompt', () => {
  const registry = [
    { fingerprint: 'a', keywords: ['worker', 'threads', 'image', 'processing', 'race'], date: '2026-06-12', reason: 'reverted', summary: 's', usd: 9 },
    { fingerprint: 'b', keywords: ['postgres', 'migration', 'schema'], date: '2026-05-01', reason: 'reverted', summary: 's2', usd: 3 },
  ];

  it('matches a semantically-overlapping prompt', () => {
    const m = matchPrompt('can we move image processing to worker threads again?', registry);
    assert.ok(m.length >= 1);
    assert.strictEqual(m[0].entry.fingerprint, 'a');
    assert.ok(m[0].score >= PROMPT_MATCH_THRESHOLD);
  });

  it('does not match an unrelated prompt', () => {
    const m = matchPrompt('please write a css gradient for the header', registry);
    assert.strictEqual(m.length, 0);
  });

  it('returns [] for empty prompt or empty registry', () => {
    assert.deepStrictEqual(matchPrompt('', registry), []);
    assert.deepStrictEqual(matchPrompt('worker threads', []), []);
  });

  it('sorts matches by descending score', () => {
    const reg = [
      { fingerprint: 'x', keywords: ['worker', 'threads'] },
      { fingerprint: 'y', keywords: ['worker', 'threads', 'image', 'processing'] },
    ];
    const m = matchPrompt('worker threads image processing pipeline', reg, 0.1);
    if (m.length === 2) assert.ok(m[0].score >= m[1].score);
  });
});

describe('Unit: editCode / matchEdit', () => {
  it('extracts content for Write and new_string for Edit', () => {
    assert.strictEqual(editCode('Write', { content: 'abc' }), 'abc');
    assert.strictEqual(editCode('Edit', { new_string: 'xyz' }), 'xyz');
    assert.strictEqual(editCode('Edit', null), '');
  });

  it('flags an edit that reintroduces a reverted hunk', () => {
    const registry = [
      {
        fingerprint: 'a',
        date: '2026-06-12',
        reason: 'reverted',
        summary: 'worker threads',
        usd: 9,
        code: 'const w = new Worker(path);\nw.on("message", handle);\nw.postMessage(job);',
      },
    ];
    const edit = 'const w = new Worker(path);\nw.on("message", handle);\nw.postMessage(job);\n// again';
    const m = matchEdit(edit, registry);
    assert.ok(m, 'expected a match');
    assert.ok(m.score >= HUNK_MATCH_THRESHOLD);
    assert.strictEqual(m.entry.fingerprint, 'a');
  });

  it('returns null when no registry entry carries code', () => {
    // Multi-line edit so the min-hunk guard is not what returns null here.
    const edit = 'const x = 1;\nconst y = 2;\nconst z = 3;';
    assert.strictEqual(matchEdit(edit, [{ fingerprint: 'a', keywords: ['x'] }]), null);
  });

  it('returns null for unrelated edit', () => {
    const registry = [{ code: 'const w = new Worker(path);\nw.on("m", h);\nw.post(j);', fingerprint: 'a' }];
    assert.strictEqual(matchEdit('body { color: red; }\nh1 { size: 2rem; }\np { margin: 0; }', registry), null);
  });

  it('does NOT fire on a tiny (< MIN_HUNK_LINES) edit even if identical', () => {
    assert.ok(MIN_HUNK_LINES >= 2);
    const tiny = 'return null;'; // 1 line: too generic to interrupt on
    const registry = [{ code: 'return null;', fingerprint: 'a', date: '2026-01-01', reason: 'reverted' }];
    assert.strictEqual(matchEdit(tiny, registry), null);
  });

  it('does NOT fire when the registry snapshot is a tiny hunk', () => {
    const edit = 'const a = 1;\nconst b = 2;\nconst c = 3;';
    const registry = [{ code: 'x', fingerprint: 'a' }]; // 1-line snapshot
    assert.strictEqual(matchEdit(edit, registry), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: rendering
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: rendering cards', () => {
  const entry = { date: '2026-06-12', reason: 'race condition in the event loop', summary: 'moved image processing to worker threads', usd: 9 };

  it('prompt card mentions DEAD END, date, and dollar cost', () => {
    const card = renderPromptCard([{ entry, score: 0.8 }]);
    assert.ok(card.includes('DEAD END') || card.includes('DEAD-END'));
    assert.ok(card.includes('2026-06-12'));
    assert.ok(card.includes('$9') || card.includes('$9.00'));
  });

  it('prompt card omits dollar line when no usd', () => {
    const noCost = { date: '2026-06-12', reason: 'reverted', summary: 'x', usd: null };
    const card = renderPromptCard([{ entry: noCost, score: 0.5 }]);
    assert.ok(!/\$\d/.test(card));
  });

  it('edit reason mentions "twice" and the score', () => {
    const r = renderEditReason(entry, 0.72);
    assert.ok(r.includes('DEAD END'));
    assert.ok(r.includes('twice'));
    assert.ok(r.includes('72%'));
  });

  it('edit reason carries dismissal context: what was tried, when, and why walked back', () => {
    const r = renderEditReason(entry, 0.9);
    assert.ok(r.includes('moved image processing to worker threads'), 'summary of what was tried');
    assert.ok(r.includes('2026-06-12'), 'when');
    assert.ok(r.includes('race condition in the event loop'), 'why it was walked back');
  });

  it('token costs are always labeled as estimates', () => {
    const card = renderPromptCard([{ entry, score: 0.8 }]);
    assert.ok(/est/i.test(card), 'card labels cost as estimate');
    const r = renderEditReason(entry, 0.9);
    assert.ok(/estimated/i.test(r), 'edit reason labels cost as estimate');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: registry persistence (hermetic: temp dir, no real HOME writes here)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: persistDeadEnds / readRegistry', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-reg-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  it('writes new entries and skips duplicate fingerprints', () => {
    const file = path.join(tmp, 'reg.jsonl');
    const cands = [
      { summary: 's1', reason: 'reverted', signal: 'reverted', keywords: ['worker', 'threads'], fingerprint: 'fp1' },
      { summary: 's2', reason: 'reverted', signal: 'reverted', keywords: ['postgres', 'migration'], fingerprint: 'fp2' },
    ];
    const added1 = persistDeadEnds(file, cands, { tokens: 4000, session_id: 's', event: 'Stop' });
    assert.strictEqual(added1.length, 2);
    // Each gets a share of the token cost and a usd figure.
    assert.strictEqual(added1[0].tokens, 2000);
    assert.ok(added1[0].usd > 0);

    // Re-persisting the same fingerprints adds nothing.
    const added2 = persistDeadEnds(file, cands, { tokens: 1000, session_id: 's', event: 'Stop' });
    assert.strictEqual(added2.length, 0);

    const reg = readRegistry(file);
    assert.strictEqual(reg.length, 2);
    assert.ok(reg[0].id && reg[0].date && reg[0].fingerprint);
  });

  it('readRegistry tolerates corrupt lines and missing files', () => {
    const file = path.join(tmp, 'corrupt.jsonl');
    fs.writeFileSync(file, '{"fingerprint":"ok"}\nNOT JSON\n{"fingerprint":"ok2"}\n');
    const reg = readRegistry(file);
    assert.strictEqual(reg.length, 2);
    assert.deepStrictEqual(readRegistry(path.join(tmp, 'nope.jsonl')), []);
  });
});

describe('Unit: registryFileFor', () => {
  it('is stable for the same cwd and varies by cwd', () => {
    const a = registryFileFor('/repo/one');
    const b = registryFileFor('/repo/one');
    const c = registryFileFor('/repo/two');
    assert.strictEqual(a, b);
    assert.notStrictEqual(a, c);
    assert.ok(a.endsWith('.jsonl'));
  });
  it('handles empty cwd', () => {
    assert.ok(registryFileFor('').endsWith('.jsonl'));
    assert.ok(registryFileFor(undefined).endsWith('.jsonl'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: spawn the script with a fresh temp HOME
// ─────────────────────────────────────────────────────────────────────────────

function runHook(payload, homeDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: homeDir };
    delete env.CCH_SLA_WEBHOOK;
    const child = spawn('node', [SCRIPT_PATH], { env });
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

describe('Integration: stdin/stdout hook flow', () => {
  let home;
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-home-')); });
  after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

  it('returns {} for empty stdin', async () => {
    const { code, output } = await runHook('', home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for invalid JSON', async () => {
    const { code, output } = await runHook('not json at all', home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for an unknown event', async () => {
    const { output } = await runHook({ hook_event_name: 'SessionStart', cwd: '/tmp/repo-x' }, home);
    assert.deepStrictEqual(output, {});
  });

  it('Stop mines a transcript into the registry, then UserPromptSubmit warns', async () => {
    const cwd = path.join(home, 'proj-alpha');
    const { file } = withTranscript(makeTranscript());

    // 1) Stop event mines the transcript.
    const mine = await runHook(
      { hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-1' },
      home
    );
    assert.deepStrictEqual(mine.output, {}, 'mine handler is a silent no-op on stdout');

    // Registry file should now exist under the child's temp HOME.
    const regDir = path.join(home, '.claude', 'dead-end-registry');
    assert.ok(fs.existsSync(regDir), 'registry dir created under temp HOME');
    const files = fs.readdirSync(regDir).filter((f) => f.endsWith('.jsonl'));
    assert.ok(files.length >= 1, 'a registry file was written');
    const entries = fs
      .readFileSync(path.join(regDir, files[0]), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(entries.length >= 1, 'at least one dead end recorded');
    assert.ok(entries[0].keywords.some((k) => ['worker', 'threads', 'image'].includes(k)));

    // 2) A matching prompt should get an additionalContext warning.
    const prompt = await runHook(
      {
        hook_event_name: 'UserPromptSubmit',
        cwd,
        prompt: 'lets move image processing to worker threads for performance',
        session_id: 'sess-2',
      },
      home
    );
    assert.strictEqual(prompt.output.hookSpecificOutput?.hookEventName, 'UserPromptSubmit');
    const ctx = prompt.output.hookSpecificOutput?.additionalContext || '';
    assert.ok(ctx.includes('DEAD END') || ctx.includes('DEAD-END'), 'warning card injected');
  });

  it('UserPromptSubmit is a no-op when registry is empty', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-empty-'));
    try {
      const { output } = await runHook(
        { hook_event_name: 'UserPromptSubmit', cwd: path.join(emptyHome, 'x'), prompt: 'anything at all here' },
        emptyHome
      );
      assert.deepStrictEqual(output, {});
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('a dead end mined in one project does not warn in another (per-cwd scoping)', async () => {
    // proj-alpha already has the worker-threads dead end; the SAME prompt in a
    // different cwd must stay silent.
    const { output } = await runHook(
      {
        hook_event_name: 'UserPromptSubmit',
        cwd: path.join(home, 'proj-other'),
        prompt: 'lets move image processing to worker threads for performance',
      },
      home
    );
    assert.deepStrictEqual(output, {});
  });

  it('UserPromptSubmit is a no-op for a non-matching prompt', async () => {
    const cwd = path.join(home, 'proj-alpha'); // already has worker-threads dead end
    const { output } = await runHook(
      { hook_event_name: 'UserPromptSubmit', cwd, prompt: 'write me a haiku about the ocean' },
      home
    );
    assert.deepStrictEqual(output, {});
  });

  it('end-to-end: Stop mines a code snapshot, then PreToolUse asks when it is reintroduced', async () => {
    // This proves the enforcement leg works from REAL mined data: no hand-seeded
    // `code` fixture. The registry entry's code must originate from the Stop mine.
    const cwd = path.join(home, 'proj-e2e');
    const { file } = withTranscript(makeTranscript());

    // 1) Stop mines the transcript, capturing the reverted Edit's new_string.
    const mine = await runHook(
      { hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-e2e' },
      home
    );
    assert.deepStrictEqual(mine.output, {});

    // Verify the persisted registry entry actually carries a mined code snapshot.
    const regFile = registryFileForHome(home, cwd);
    const entries = fs
      .readFileSync(regFile, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const coded = entries.find((e) => e.code);
    assert.ok(coded, 'mine path must persist a code snapshot on the entry');
    assert.ok(coded.code.includes('new Worker'), 'mined code is the reverted hunk');
    assert.ok(coded.code.includes('postMessage'));

    // 2) An Edit that reintroduces that exact mined hunk must trigger an ask.
    const { output } = await runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: {
          new_string:
            'const worker = new Worker("./image-worker.js");\nworker.on("message", handleImageResult);\nworker.postMessage(imageJob);\nreturn worker; // second attempt',
        },
        cwd,
        session_id: 'sess-e2e-2',
      },
      home
    );
    assert.strictEqual(output.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.strictEqual(output.hookSpecificOutput?.permissionDecision, 'ask');
    assert.ok(output.hookSpecificOutput?.permissionDecisionReason.includes('DEAD END'));
    // The date is the mine date (today), not a fixture value: assert format only.
    assert.ok(/\d{4}-\d{2}-\d{2}/.test(output.hookSpecificOutput?.permissionDecisionReason));
  });

  it('an undo-button session stores nothing, and a later undo-button prompt gets no warning', async () => {
    const cwd = path.join(home, 'proj-undo-button');
    const { file } = withTranscript([userSays(UNDO_BUTTON_PROMPT), claudeSays('Added the button and the shortcut.')]);
    await runHook({ hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-undo' }, home);
    assert.strictEqual(fs.existsSync(registryFileForHome(home, cwd)), false, 'nothing was stored');
    const { output } = await runHook({ hook_event_name: 'UserPromptSubmit', cwd, prompt: 'Fix the undo button on the drawing canvas toolbar' }, home);
    assert.deepStrictEqual(output, {});
  });

  it('in a session with both, only the reverted approach warns later', async () => {
    const cwd = path.join(home, 'proj-mixed');
    const { file } = withTranscript([...UNDO_BUTTON_SESSION, claudeSays('I reverted the worker threads image pipeline because it leaked memory.')]);
    await runHook({ hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-mixed' }, home);
    const ask = async (prompt) => (await runHook({ hook_event_name: 'UserPromptSubmit', cwd, prompt }, home)).output;
    assert.deepStrictEqual(await ask('Fix the undo button on the drawing canvas toolbar'), {});
    assert.match((await ask('Move the image pipeline to worker threads')).hookSpecificOutput.additionalContext, /DEAD END/);
  });

  it('an entry of an earlier version neither warns nor asks, and stays in the file', async () => {
    const cwd = path.join(home, 'proj-old-entry');
    const regFile = registryFileForHome(home, cwd);
    fs.mkdirSync(path.dirname(regFile), { recursive: true });
    const line = JSON.stringify({
      id: 'old', date: new Date().toISOString().slice(0, 10), ts: new Date().toISOString(),
      summary: UNDO_BUTTON_PROMPT, reason: 'undone', signal: 'undo', keywords: keywords(UNDO_BUTTON_PROMPT), fingerprint: 'old',
      code: REVERTED_WORKER_CODE,
    }) + '\n';
    fs.writeFileSync(regFile, line);
    const prompt = await runHook({ hook_event_name: 'UserPromptSubmit', cwd, prompt: 'Fix the undo button on the drawing canvas toolbar' }, home);
    assert.deepStrictEqual(prompt.output, {});
    const edit = await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { new_string: REVERTED_WORKER_CODE }, cwd }, home);
    assert.deepStrictEqual(edit.output, {});

    const { file } = withTranscript([userSays('add a hello world function'), claudeSays('Added it.')]);
    await runHook({ hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-old' }, home);
    assert.strictEqual(fs.readFileSync(regFile, 'utf-8'), line);
  });

  it('PreToolUse is a no-op for a non-Edit/Write tool', async () => {
    const cwd = path.join(home, 'proj-beta');
    const { output } = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd },
      home
    );
    assert.deepStrictEqual(output, {});
  });

  it('PreToolUse is a no-op for an unrelated Edit', async () => {
    const cwd = path.join(home, 'proj-beta');
    const { output } = await runHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { content: 'body { color: red; }\nh1 { font-size: 2rem; }' },
        cwd,
      },
      home
    );
    assert.deepStrictEqual(output, {});
  });

  it('does not pollute the real home directory', () => {
    // Sanity: our temp HOME is where the registry landed, not the developer HOME.
    assert.ok(home.startsWith(os.tmpdir()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Config sanity
// ─────────────────────────────────────────────────────────────────────────────

describe('Config: constants', () => {
  it('REVERT_PATTERNS all have regex + reason + id', () => {
    for (const p of REVERT_PATTERNS) {
      assert.ok(p.regex instanceof RegExp, `pattern ${p.id} missing regex`);
      assert.ok(typeof p.reason === 'string' && p.reason.length > 0);
      assert.ok(typeof p.id === 'string' && p.id.length > 0);
    }
  });
  it('REVERT_PATTERNS ids are unique', () => {
    const ids = REVERT_PATTERNS.map((p) => p.id);
    assert.strictEqual(ids.length, new Set(ids).size);
  });
  it('thresholds are sane fractions', () => {
    assert.ok(PROMPT_MATCH_THRESHOLD > 0 && PROMPT_MATCH_THRESHOLD < 1);
    assert.ok(HUNK_MATCH_THRESHOLD > 0 && HUNK_MATCH_THRESHOLD < 1);
  });
  it('route is a function and defaults unknown events to {}', () => {
    assert.strictEqual(typeof route, 'function');
    assert.deepStrictEqual(route({ hook_event_name: 'Nope', cwd: '/x' }), {});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: renderRegistry (pure)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: renderRegistry', () => {
  it('friendly empty-state for no entries', () => {
    const out = renderRegistry([]);
    assert.match(out, /No dead ends recorded yet/i);
    assert.doesNotMatch(out.trim(), /^\{/); // never a JSON envelope
  });

  it('lists entries newest first with date, reason, and est. cost', () => {
    const entries = [
      { summary: 'older worker-threads attempt', date: '2026-06-01', ts: '2026-06-01T00:00:00Z', reason: 'reverted', usd: 3 },
      { summary: 'newer postgres migration attempt', date: '2026-07-10', ts: '2026-07-10T00:00:00Z', reason: 'abandoned', usd: 5 },
    ];
    const out = renderRegistry(entries);
    // Newest (postgres, 2026-07-10) must appear before the older worker-threads one.
    assert.ok(out.indexOf('postgres') < out.indexOf('worker-threads'), 'newest first');
    assert.match(out, /2026-07-10/);
    assert.match(out, /abandoned/);
    assert.match(out, /\$5/); // est. cost rendered
    assert.match(out, /est\./i); // labeled as estimate
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: --render CLI (powers the /dead-end-registry:dead-ends command)
// ─────────────────────────────────────────────────────────────────────────────

// Spawn the script with --render and a real process.cwd() (the registry is keyed
// by the current working directory, not a stdin cwd). Returns raw stdout: a
// plain-text card, never a hook JSON envelope.
function runRender(homeDir, cwd) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: homeDir };
    delete env.CCH_SLA_WEBHOOK;
    const child = spawn('node', [SCRIPT_PATH, '--render'], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Integration: --render CLI', () => {
  let home;
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-render-')); });
  after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

  it('prints a friendly empty-state and exits 0 when the registry is empty', async () => {
    // realpathSync: macOS mktemp lives under /var → /private/var symlink, and the
    // spawned --render sees the resolved process.cwd(); canonicalize so the render
    // key matches the seeded registry key.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-rrepo-')));
    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.match(stdout, /No dead ends recorded yet/i);
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is a human card, not JSON');
  });

  it('renders the registry after a real Stop mine records a dead end', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-rrepo-')));
    const { file } = withTranscript(makeTranscript());
    // Mine via a REAL Stop hook keyed to this repo cwd (no hand-seeded registry).
    const mine = await runHook(
      { hook_event_name: 'Stop', cwd: repo, transcript_path: file, session_id: 'sess-render' },
      home
    );
    assert.deepStrictEqual(mine.output, {});

    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.match(stdout, /DEAD[- ]END/i, 'render shows the registry card');
    assert.ok(/worker|revert|race/i.test(stdout), 'render shows the mined dead end');
    assert.doesNotMatch(stdout, /No dead ends recorded yet/i);
  });

  it('never throws on --render: output is plain text, not a hook JSON envelope', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-rrepo-')));
    const { code, stdout } = await runRender(home, repo);
    assert.strictEqual(code, 0);
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is a human card, not JSON');
  });
});
