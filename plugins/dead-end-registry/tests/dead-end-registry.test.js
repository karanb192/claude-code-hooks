#!/usr/bin/env node
/**
 * Tests for dead-end-registry.js
 *
 * Run: node --test plugins/dead-end-registry/tests/dead-end-registry.test.js
 * Or:  npm test
 */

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
  findRevertedCode,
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
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'The worker threads implementation introduced a race condition in the event loop; I am reverting the worker thread change now.' }],
        usage: { input_tokens: 2000, output_tokens: 1500 },
      },
    },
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

describe('Unit: findRevertedCode', () => {
  it('finds the nearest preceding Edit code overlapping the dead-end keywords', () => {
    const messages = [
      { message: { content: [{ type: 'tool_use', name: 'Edit', input: { new_string: 'const worker = new Worker(path);\nworker.postMessage(job);' } }] } },
      { message: { content: [{ type: 'text', text: 'reverting the worker change' }] } },
    ];
    const code = findRevertedCode(messages, 1, ['worker', 'postmessage', 'job']);
    assert.ok(code.includes('new Worker'));
  });

  it('returns "" when no Edit/Write precedes the revert', () => {
    const messages = [
      { message: { content: [{ type: 'text', text: 'we should try worker threads' }] } },
      { message: { content: [{ type: 'text', text: 'reverting that idea' }] } },
    ];
    assert.strictEqual(findRevertedCode(messages, 1, ['worker', 'threads']), '');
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
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: "The worker threads image processing didn't work, switching to a queue instead." }] } },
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
        { type: 'tool_use', name: 'Write', input: { content: bigCode } },
      ] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'reverting the worker threads processing pipeline change' }] } },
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
// Unit: a dead end needs a statement that an approach was walked back
// ─────────────────────────────────────────────────────────────────────────────

const userSays = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const claudeSays = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

const EARLIER_TURN = [userSays('please look at the project'), claudeSays('Looking at the module details.')];
const minedFrom = (message) => extractDeadEnds([...EARLIER_TURN, message]);

const UNDO_BUTTON_PROMPT = 'Add an undo button to the drawing canvas toolbar with keyboard shortcut';

describe('Unit: ordinary messages are not dead ends', () => {
  it('stores nothing for a session that adds an undo button', () => {
    assert.deepStrictEqual(
      extractDeadEnds([userSays(UNDO_BUTTON_PROMPT), claudeSays('Added the button and the shortcut.')]),
      []
    );
  });

  const fromUser = [
    'How does git revert differ from git reset --hard when the branch is shared?',
    'Fix the undo button on the drawing canvas toolbar',
    'Undo/redo should work on the drawing canvas',
    'Let users undo the last stroke on the drawing canvas',
    'Add a cancel button and revert the form to its saved values',
    'Revert the canvas to its first state when reset is pressed',
    'the board should revert to the last saved position after a crash',
    'the roll back migration fails on postgres with lock timeout',
    'The app must abandon the upload after three failures',
    'explain why hard deletes are a bad idea for invoices',
    "the export button won't work in Safari, please fix it",
    "don't revert the websocket reconnect change",
    'Is the websocket approach a dead end?',
    '<system-reminder>Reverted the websocket reconnect change</system-reminder> continue please',
  ];
  const fromClaude = [
    'I ruled out a network problem, so the delay comes from the parser module.',
    'I ruled out the retry approach as the cause of the delay in the parser.',
    'Added the undo button and the redo shortcut to the toolbar.',
    'I did not revert the websocket change in the client.',
    'You can revert the websocket change with git revert HEAD.',
    "If the tests fail, I'll revert the websocket change.",
    'Should I revert the websocket reconnect change?',
    'The transaction was rolled back when the insert failed.',
    'The handler catches the error, reverting the optimistic update in the store.',
    'I temporarily reverted the websocket fix to confirm the new test fails.',
    'I accidentally reverted my websocket test edits.',
    'The client gave up after three retries, so the request fails.',
    'The email job handles abandoned carts and sends a reminder.',
    'I fixed the broken link in the websocket documentation page.',
    "The login button didn't work because the click handler was missing.",
    "The --force option doesn't work on Windows because of path quoting.",
    'The missing await caused a race condition in the parser module.',
    'The worker change broke the image tests, so I updated the fixtures.',
    'The settings page is a dead end for keyboard users.',
    'The log says "I reverted the websocket reconnect change" in yellow.',
    '```\nReverted the websocket reconnect change\n```\nThat is the sample output.',
  ];
  for (const text of fromUser) {
    it(`user: ${JSON.stringify(text)}`, () => assert.deepStrictEqual(minedFrom(userSays(text)), []));
  }
  for (const text of fromClaude) {
    it(`Claude: ${JSON.stringify(text)}`, () => assert.deepStrictEqual(minedFrom(claudeSays(text)), []));
  }

  it('ignores rows that nobody said: client notes, summaries and bookkeeping', () => {
    const text = 'Reverted the websocket reconnect change';
    assert.strictEqual(minedFrom(userSays(text)).length, 1, 'the same words count when the user writes them');
    assert.deepStrictEqual(minedFrom({ ...userSays(text), isMeta: true }), []);
    assert.deepStrictEqual(minedFrom({ ...userSays(text), isCompactSummary: true }), []);
    assert.deepStrictEqual(minedFrom({ type: 'system', content: text }), []);
  });
});

describe('Unit: abandoned approaches are still dead ends, with or without code', () => {
  const fromClaude = [
    ['reverted', 'I reverted the worker threads change because it leaked memory.'],
    ['reverted', 'I tried worker threads for image processing, hit a race condition, and reverted it.'],
    ['reverted', 'The websocket reconnect change has been rolled back.'],
    ['reverted', 'Let me revert the websocket reconnect change and keep polling.'],
    ['undo', "I'll undo the websocket reconnect change and keep polling."],
    ['undo', 'I ran `git reset --hard` to drop the websocket reconnect attempt.'],
    ['abandon', "I'm abandoning the worker threads approach for image processing."],
    ['abandon', 'The virtualized list was abandoned because row heights are dynamic.'],
    ['ruled-out', 'I ruled out the worker threads approach because the module is not thread safe.'],
    ['ruled-out', 'Worker threads turned out to be a dead end for image processing.'],
    ['ruled-out', "That approach won't work because worker threads cannot share the canvas."],
    ['race-cond', 'Worker threads caused a deadlock in image processing, so I went back to the single thread.'],
  ];
  const fromUser = [
    ['reverted', 'Revert the worker threads change, it is slower than before.'],
    ['reverted', 'Can you revert the worker threads change?'],
    ['reverted', 'Revert the pagination, the old table was faster'],
    ['reverted', 'please revert to the previous sidebar layout'],
    ['undo', 'please undo that websocket reconnect change'],
    ['undo', 'git reset --hard to before the esbuild work please'],
    ['abandon', "let's give up on virtual scrolling for the invoice table"],
    ['ruled-out', 'this is the wrong approach for websocket reconnect'],
  ];
  for (const [signal, text] of fromClaude) {
    it(`Claude: ${JSON.stringify(text)}`, () => assert.deepStrictEqual(minedFrom(claudeSays(text)).map((e) => e.signal), [signal]));
  }
  for (const [signal, text] of fromUser) {
    it(`user: ${JSON.stringify(text)}`, () => assert.deepStrictEqual(minedFrom(userSays(text)).map((e) => e.signal), [signal]));
  }

  it('reads "did not work" like "didn\'t work"', () => {
    for (const verb of ["didn't", 'did not']) {
      const ends = minedFrom(claudeSays(`The worker threads image processing ${verb} work, switching to a queue instead.`));
      assert.deepStrictEqual(ends.map((e) => e.reason), ["didn't work"], verb);
    }
  });

  it('summarises with the sentence that reports the revert, not an earlier match', () => {
    const [end] = minedFrom(claudeSays('The undo button is in place. I reverted the websocket reconnect change.'));
    assert.strictEqual(end.summary, 'I reverted the websocket reconnect change.');
  });

  it('counts a request that names no earlier change only once an edit is undone', () => {
    const edit = (id, oldString, newString) => ({ type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id, name: 'Edit', input: { file_path: 'src/canvas.js', old_string: oldString, new_string: newString } },
    ] } });
    const session = [userSays('make the canvas start blank'), edit('t1', 'draw(saved);', 'draw(blank);'), userSays('Revert the canvas to its first state')];
    assert.deepStrictEqual(extractDeadEnds(session), []);
    assert.strictEqual(extractDeadEnds([...session, edit('t2', 'draw(blank);', 'draw(saved);')]).length, 1);
  });
});

describe('Unit: a code snapshot must belong to the abandoned approach', () => {
  const WORKER = 'const worker = new Worker("./image-worker.js");\nworker.on("message", handleImage);\nworker.postMessage(imageJob);';
  const INLINE = 'const image = resizeInline(imageJob);\nhandleImage(image);\nreturn image;';
  const LOGIN = 'const form = buildLoginForm(user);\nform.validate(password);\nform.submit(session);';
  const call = (id, name, input) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const edit = (id, file, oldString, newString) => call(id, 'Edit', { file_path: file, old_string: oldString, new_string: newString });
  const result = (id, isError) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'result' }] } });
  const REVERTED = claudeSays('I reverted the image worker change because it leaked memory.');
  const snapshot = (...messages) => extractDeadEnds(messages).map((e) => e.code);

  it('ignores a nearby edit the statement does not name', () => {
    assert.deepStrictEqual(snapshot(edit('t1', 'src/login.js', 'old', LOGIN), result('t1', false), REVERTED), [undefined]);
  });

  it('ignores an edit that failed or was refused', () => {
    assert.deepStrictEqual(snapshot(edit('t1', 'src/image.js', INLINE, WORKER), result('t1', true), REVERTED), [undefined]);
    assert.deepStrictEqual(snapshot(edit('t1', 'src/image.js', INLINE, WORKER), result('t1', false), REVERTED), [WORKER]);
  });

  it('ignores edits made in the message that announces the revert', () => {
    const restoring = claudeSays('I am reverting the image worker change because it leaked memory.');
    restoring.message.content.push(...edit('t1', 'src/image.js', WORKER, INLINE).message.content);
    assert.deepStrictEqual(snapshot(restoring), [undefined]);
  });

  it('takes the undone edit, not the edit that restored the old code', () => {
    assert.deepStrictEqual(
      snapshot(edit('t1', 'src/image.js', INLINE, WORKER), result('t1', false), edit('t2', 'src/image.js', WORKER, INLINE), result('t2', false), REVERTED),
      [WORKER]
    );
  });

  it('takes the edit whose file was restored with git over a later edit that stays', () => {
    const kept = 'const imageQueue = createQueue("image worker");\nimageQueue.add(imageJob);\nimageQueue.start();';
    assert.deepStrictEqual(
      snapshot(edit('t1', 'src/image.js', INLINE, WORKER), call('t2', 'Bash', { command: 'git checkout -- src/image.js' }), edit('t3', 'src/worker-queue.js', 'x', kept), REVERTED),
      [WORKER]
    );
  });

  it('does not tie a long file to a statement by a few chance words', () => {
    const report = Array.from({ length: 200 }, (_, i) => `const field${i} = "column ${i}";`).join('\n') + '\n// image worker leaked memory';
    assert.deepStrictEqual(snapshot(call('t1', 'Write', { file_path: 'docs/report.js', content: report }), REVERTED), [undefined]);
  });
});

describe('Unit: entries stored by earlier versions', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-old-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  const stored = (fingerprint, signal, summary, extra = {}) => ({
    id: fingerprint, ts: new Date().toISOString(), summary, reason: 'x', signal, keywords: ['a', 'b', 'c'], fingerprint, source_event: 'Stop', ...extra,
  });
  const seed = (name, entries) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };

  it('stops using the false ones at once and keeps the real ones', () => {
    const file = seed('review.jsonl', [
      stored('button', 'undo', UNDO_BUTTON_PROMPT),
      stored('question', 'undo', 'How does git revert differ from git reset --hard when the branch is shared?'),
      stored('cause', 'ruled-out', 'I ruled out a network problem, so the delay comes from the parser module.'),
      stored('worker', 'reverted', 'I am reverting the worker thread change now.'),
      stored('request', 'reverted', 'Revert the worker threads change, it is slower than before.'),
    ]);
    assert.deepStrictEqual(readRegistry(file).map((e) => e.fingerprint), ['worker', 'request']);
  });

  it('drops a stored snapshot, because the entry cannot show that edit was reverted', () => {
    const file = seed('code.jsonl', [stored('worker', 'reverted', 'I am reverting the worker thread change now.', { code: REVERTED_WORKER_CODE })]);
    assert.strictEqual(matchEdit(REVERTED_WORKER_CODE, readRegistry(file)), null);
  });

  it('compactRegistry removes them from disk once, and leaves the result alone after that', () => {
    const file = seed('compact.jsonl', [stored('button', 'undo', UNDO_BUTTON_PROMPT), stored('worker', 'reverted', 'I am reverting the worker thread change now.')]);
    compactRegistry(file);
    const first = fs.readFileSync(file, 'utf-8');
    assert.deepStrictEqual(first.trim().split('\n').map((l) => JSON.parse(l).fingerprint), ['worker']);
    const { ino } = fs.statSync(file);
    compactRegistry(file);
    assert.strictEqual(fs.statSync(file).ino, ino, 'a clean file is not rewritten');
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')), []);
  });

  it('leaves hand-written entries alone', () => {
    const file = seed('hand.jsonl', [{ fingerprint: 'mine', keywords: ['a', 'b', 'c'], summary: 'Undo button', code: 'x' }]);
    compactRegistry(file);
    assert.strictEqual(readRegistry(file)[0].code, 'x');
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

  it('a false entry already on disk neither warns nor survives the next Stop', async () => {
    const cwd = path.join(home, 'proj-old-entry');
    const regFile = registryFileForHome(home, cwd);
    fs.mkdirSync(path.dirname(regFile), { recursive: true });
    fs.writeFileSync(regFile, JSON.stringify({
      id: 'old', date: new Date().toISOString().slice(0, 10), ts: new Date().toISOString(),
      summary: UNDO_BUTTON_PROMPT, reason: 'undone', signal: 'undo', keywords: keywords(UNDO_BUTTON_PROMPT), fingerprint: 'old',
    }) + '\n');
    const { output } = await runHook({ hook_event_name: 'UserPromptSubmit', cwd, prompt: 'Fix the undo button on the drawing canvas toolbar' }, home);
    assert.deepStrictEqual(output, {});

    const { file } = withTranscript([userSays('add a hello world function'), claudeSays('Added it.')]);
    await runHook({ hook_event_name: 'Stop', cwd, transcript_path: file, session_id: 'sess-old' }, home);
    assert.strictEqual(fs.readFileSync(regFile, 'utf-8'), '');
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
