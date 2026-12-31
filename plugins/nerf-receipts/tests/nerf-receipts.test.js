#!/usr/bin/env node
/**
 * Tests for nerf-receipts.js
 *
 * Run: node --test plugins/nerf-receipts/tests/nerf-receipts.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isToolFailure,
  editTargetPath,
  applyToolEvent,
  foldState,
  totalChurn,
  parseTranscript,
  readTranscriptStats,
  buildSessionRecord,
  extractMeta,
  mean,
  sparkline,
  wrapText,
  detectShifts,
  renderTrendCard,
  MIN_SESSIONS_FOR_TREND,
  COUNTING,
  MAX_TRANSCRIPT_BYTES,
} = require('../nerf-receipts.js');

const SCRIPT_PATH = path.join(__dirname, '../nerf-receipts.js');

// ─────────────────────────────────────────────────────────────────────────────
// Hermetic temp-HOME helpers
// ─────────────────────────────────────────────────────────────────────────────

const tempHomes = [];
function makeTempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nerf-receipts-test-'));
  tempHomes.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempHomes) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

/**
 * Spawn the hook with a fresh temp HOME (fully hermetic: no ambient env, no
 * pollution of the real home dir). Returns { code, output, home }.
 */
function runHook(payload, home = makeTempHome()) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT_PATH], {
      env: { PATH: process.env.PATH, HOME: home },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      try {
        resolve({ code, output: JSON.parse(stdout.trim()), stderr, home });
      } catch (e) {
        reject(new Error(`Failed to parse output: [${stdout}] stderr: ${stderr}`));
      }
    });
    child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    child.stdin.end();
  });
}

function ledgerPath(home) {
  return path.join(home, '.claude', 'nerf-receipts', 'sessions.jsonl');
}
function readLedgerFile(home) {
  const p = ledgerPath(home);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit: isToolFailure
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: isToolFailure()', () => {
  it('returns false for null/undefined', () => {
    assert.strictEqual(isToolFailure(null), false);
    assert.strictEqual(isToolFailure(undefined), false);
  });
  it('never reads the text of a string result', () => {
    for (const text of [
      '{"checks":12,"summary":"All checks passed, no error found"}',
      'Error: file not found',
      'Traceback (most recent call last)',
      'all tests passed',
    ]) {
      assert.strictEqual(isToolFailure(text, 'mcp__checks__run'), false, text);
      assert.strictEqual(isToolFailure(text, 'Bash'), false, text);
    }
  });
  it('never reads the text of stdout or stderr', () => {
    assert.strictEqual(isToolFailure({ exit_code: 0, stdout: '', stderr: 'no error found' }, 'Bash'), false);
    assert.strictEqual(isToolFailure({ stdout: '', stderr: 'bash: foo: command not found' }, 'Bash'), false);
    assert.strictEqual(isToolFailure({ stdout: 'done', stderr: 'note' }, 'Bash'), false);
  });
  it('treats a numeric status as data, not as an exit code', () => {
    assert.strictEqual(isToolFailure({ success: true, status: 200 }, 'Bash'), false);
    assert.strictEqual(isToolFailure({ status: 200, json: '{}' }, 'RemoteTrigger'), false);
    assert.strictEqual(isToolFailure({ code: 404, codeText: 'Not Found', result: '' }, 'WebFetch'), false);
  });
  it('leaves an MCP tool\'s own fields alone', () => {
    const data = { success: false, error: 'last deploy failed', status: 500, exit_code: 2 };
    assert.strictEqual(isToolFailure(data, 'mcp__deploys__last'), false);
    assert.strictEqual(isToolFailure({ is_error: true }, 'mcp__deploys__last'), false);
    assert.strictEqual(isToolFailure({ isError: true }, 'mcp__deploys__last'), false);
    assert.strictEqual(isToolFailure([{ type: 'text', text: '0 failed, permission denied: none' }], 'mcp__deploys__last'), false);
  });
  it('detects success:false from a built-in tool', () => {
    // SendMessage result captured from Claude Code 2.1.358, delivered as PostToolUse.
    assert.strictEqual(isToolFailure({
      success: false,
      message: "No agent named 'nobody' is reachable.",
      display: "Not sent: no agent named 'nobody' is reachable.",
    }, 'SendMessage'), true);
    assert.strictEqual(isToolFailure({ success: false, taskId: '9', updatedFields: [], error: 'Task not found' }, 'TaskUpdate'), true);
  });
  it('detects an error string from a built-in tool', () => {
    assert.strictEqual(isToolFailure({ status: 'async_launched', taskId: 't', error: 'SyntaxError' }, 'Workflow'), true);
    assert.strictEqual(isToolFailure({ cell_id: 'a', error: 'Cell not found' }, 'NotebookEdit'), true);
  });
  it('an empty or null error field is not a failure', () => {
    assert.strictEqual(isToolFailure({ error: '' }, 'NotebookEdit'), false);
    assert.strictEqual(isToolFailure({ error: null }, 'NotebookEdit'), false);
  });
  it('detects is_error / isError from a built-in tool', () => {
    assert.strictEqual(isToolFailure({ is_error: true }, 'Bash'), true);
    assert.strictEqual(isToolFailure({ isError: true }, 'Bash'), true);
  });
  it('detects a non-zero exit_code from a shell tool only', () => {
    assert.strictEqual(isToolFailure({ exit_code: 1 }, 'Bash'), true);
    assert.strictEqual(isToolFailure({ exit_code: 0, stdout: 'ok' }, 'Bash'), false);
    assert.strictEqual(isToolFailure({ exit_code: 1 }, 'Read'), false);
  });
  it('a search that matched nothing is a success', () => {
    // grep with no match, captured from Claude Code 2.1.358.
    assert.strictEqual(isToolFailure({
      stdout: '', stderr: '', interrupted: false, isImage: false,
      returnCodeInterpretation: 'No matches found', exitMeaning: 'no_match', noOutputExpected: false,
    }, 'Bash'), false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: editTargetPath
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: editTargetPath()', () => {
  it('resolves Edit file_path', () => assert.strictEqual(editTargetPath('Edit', { file_path: '/a/b.js' }), '/a/b.js'));
  it('resolves Write file_path', () => assert.strictEqual(editTargetPath('Write', { file_path: '/a/c.ts' }), '/a/c.ts'));
  it('resolves MultiEdit file_path', () => assert.strictEqual(editTargetPath('MultiEdit', { file_path: '/a/d' }), '/a/d'));
  it('resolves NotebookEdit notebook_path', () => assert.strictEqual(editTargetPath('NotebookEdit', { notebook_path: '/n.ipynb' }), '/n.ipynb'));
  it('returns null for non-edit tools', () => assert.strictEqual(editTargetPath('Bash', { command: 'ls' }), null));
  it('returns null for Read', () => assert.strictEqual(editTargetPath('Read', { file_path: '/a' }), null));
  it('returns null for missing input', () => assert.strictEqual(editTargetPath('Edit', null), null));
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: applyToolEvent + totalChurn
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: applyToolEvent() and churn', () => {
  it('counts tool calls and failures', () => {
    const s = {};
    applyToolEvent(s, 'Bash', { command: 'ls' }, { exit_code: 0 });
    applyToolEvent(s, 'Bash', { command: 'nope' }, { exit_code: 1 });
    assert.strictEqual(s.toolCalls, 2);
    assert.strictEqual(s.toolFailures, 1);
  });

  it('detects edit -> fail -> re-edit churn on the same file', () => {
    const s = {};
    // edit ok
    applyToolEvent(s, 'Edit', { file_path: '/x.js' }, { success: true });
    // edit fails
    applyToolEvent(s, 'Edit', { file_path: '/x.js' }, { error: 'no match' });
    // re-edit after failure => +1 churn
    applyToolEvent(s, 'Edit', { file_path: '/x.js' }, { success: true });
    assert.strictEqual(totalChurn(s), 1);
    assert.strictEqual(s.fileEdits['/x.js'].edits, 3);
    assert.strictEqual(s.fileEdits['/x.js'].fails, 1);
  });

  it('does not count churn across different files', () => {
    const s = {};
    applyToolEvent(s, 'Edit', { file_path: '/a.js' }, { error: 'x' });
    applyToolEvent(s, 'Edit', { file_path: '/b.js' }, { success: true });
    assert.strictEqual(totalChurn(s), 0);
  });

  it('text in a successful edit result does not start a churn loop', () => {
    const s = {};
    applyToolEvent(s, 'Edit', { file_path: '/a.js' }, 'updated: throw new Error("failed")');
    applyToolEvent(s, 'Edit', { file_path: '/a.js' }, { newString: 'error', stderr: 'failed' });
    assert.strictEqual(s.toolFailures || 0, 0);
    assert.strictEqual(totalChurn(s), 0);
  });

  it('accumulates multiple churn loops', () => {
    const s = {};
    applyToolEvent(s, 'Edit', { file_path: '/a' }, { error: 'x' });
    applyToolEvent(s, 'Edit', { file_path: '/a' }, { error: 'y' }); // re-edit after fail (+1)
    applyToolEvent(s, 'Edit', { file_path: '/a' }, { success: true }); // re-edit after fail (+1)
    assert.strictEqual(totalChurn(s), 2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: foldState (append-only event log -> session state)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: foldState()', () => {
  it('folds tool/stop/meta events preserving churn order', () => {
    const state = foldState([
      { t: 'tool', counting: COUNTING, failed: true, target: '/a' },
      { t: 'tool', counting: COUNTING, failed: false, target: '/a' }, // re-edit after fail => +1 churn
      { t: 'tool', counting: COUNTING, failed: false, target: null },
      { t: 'stop' },
      { t: 'meta', model: 'claude-m', cc_version: '2.0.1' },
    ]);
    assert.strictEqual(state.toolCalls, 3);
    assert.strictEqual(state.toolFailures, 1);
    assert.strictEqual(totalChurn(state), 1);
    assert.strictEqual(state.stopEvents, 1);
    assert.strictEqual(state.model, 'claude-m');
    assert.strictEqual(state.cc_version, '2.0.1');
  });

  it('skips junk events without throwing', () => {
    const state = foldState([null, 42, { t: 'wat' }, { t: 'tool', counting: COUNTING, failed: false, target: 7 }]);
    assert.strictEqual(state.toolCalls, 1);
    assert.strictEqual(totalChurn(state), 0);
  });

  it('counts one call when both events arrive for the same tool_use_id', () => {
    for (const order of [[true, false], [false, true]]) {
      const state = foldState([
        ...order.map((failed) => ({ t: 'tool', counting: COUNTING, id: 'toolu_1', failed, target: '/a' })),
        { t: 'tool', counting: COUNTING, id: 'toolu_2', failed: false, target: '/a' },
      ]);
      assert.strictEqual(state.toolCalls, 2);
      assert.strictEqual(state.toolFailures, 1);
      assert.strictEqual(totalChurn(state), 1);
    }
  });

  it('merges the targets of both events for one call, in either order', () => {
    const next = { t: 'tool', counting: COUNTING, id: 'toolu_2', failed: false, target: '/a' };
    const pairs = [
      [{ failed: true, target: '/a' }, { failed: false, target: null }],
      [{ failed: true, target: null }, { failed: false, target: '/a' }],
      [{ failed: true, target: '/a' }, { failed: false, target: '/b' }],
    ];
    for (const pair of pairs) {
      for (const order of [pair, [...pair].reverse()]) {
        const state = foldState([...order.map((e) => ({ t: 'tool', counting: COUNTING, id: 'toolu_1', ...e })), next]);
        assert.strictEqual(state.toolCalls, 2, JSON.stringify(order));
        assert.strictEqual(state.toolFailures, 1, JSON.stringify(order));
        assert.strictEqual(totalChurn(state), 1, JSON.stringify(order));
      }
    }
  });

  it('gives the same churn for one call in any order, whatever its events say', () => {
    const variants = [];
    for (const failed of [true, false]) for (const target of [null, '/a', '/b']) variants.push({ failed, target });
    const run = (events, retry) => {
      const state = foldState([
        ...events.map((e) => ({ t: 'tool', counting: COUNTING, id: 'toolu_1', ...e })),
        { t: 'tool', counting: COUNTING, id: 'toolu_2', failed: false, target: retry },
      ]);
      return [state.toolCalls, state.toolFailures, totalChurn(state)];
    };
    for (const retry of ['/a', '/b']) {
      for (const a of variants) for (const b of variants) {
        assert.deepStrictEqual(run([a, b], retry), run([b, a], retry), JSON.stringify([a, b, retry]));
        for (const c of variants) {
          const expected = run([a, b, c], retry);
          for (const order of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
            assert.deepStrictEqual(run(order, retry), expected, JSON.stringify([order, retry]));
          }
        }
      }
    }
  });

  it('leaves out tool events an older version classified', () => {
    const state = foldState([
      { t: 'tool', failed: true, target: '/a' },
      { t: 'tool', counting: COUNTING, id: 'toolu_2', failed: false, target: '/a' },
      { t: 'stop' },
    ]);
    assert.strictEqual(state.oldCounting, true);
    assert.strictEqual(state.toolFailures, 0);
    assert.strictEqual(totalChurn(state), 0);
    assert.strictEqual(state.stopEvents, 1);
  });

  it('keeps counting events that carry no id', () => {
    const state = foldState([{ t: 'tool', counting: COUNTING, failed: true }, { t: 'tool', counting: COUNTING, failed: true }]);
    assert.strictEqual(state.toolCalls, 2);
    assert.strictEqual(state.toolFailures, 2);
  });

  it('handles empty/undefined event lists', () => {
    assert.strictEqual(foldState([]).toolCalls, 0);
    assert.strictEqual(foldState(undefined).stopEvents, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: parseTranscript (transcript JSONL: issue #11008 caveat)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: parseTranscript()', () => {
  it('returns nulls for empty / non-string input', () => {
    assert.strictEqual(parseTranscript('').totalTokens, null);
    assert.strictEqual(parseTranscript(null).totalTokens, null);
    assert.strictEqual(parseTranscript(42).totalTokens, null);
  });

  it('sums usage across assistant messages', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 100, output_tokens: 50 } } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 200, output_tokens: 25 } } }),
    ].join('\n');
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.inputTokens, 300);
    assert.strictEqual(r.outputTokens, 75);
    assert.strictEqual(r.totalTokens, 375);
    assert.strictEqual(r.userPrompts, 1);
  });

  it('includes cache tokens in input total', () => {
    const jsonl = JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 0 } },
    });
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.inputTokens, 105);
  });

  it('does not count tool_result-only user turns as prompts', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'real prompt' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join('\n');
    assert.strictEqual(parseTranscript(jsonl).userPrompts, 1);
  });

  it('degrades to null tokens when no usage present', () => {
    const jsonl = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } });
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.totalTokens, null);
    assert.strictEqual(r.userPrompts, 1);
  });

  it('skips malformed lines without throwing', () => {
    const jsonl = ['not json', '{bad', JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 5, output_tokens: 5 } } })].join('\n');
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.totalTokens, 10);
  });

  it('dedupes usage repeated across content-block lines of one message', () => {
    // Real transcripts split one assistant message over several JSONL lines
    // (one per content block), each repeating the same message.usage.
    const usage = { input_tokens: 100, output_tokens: 50 };
    const jsonl = [
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_1', usage } }),
      JSON.stringify({ type: 'assistant', message: { id: 'msg_2', usage: { input_tokens: 10, output_tokens: 5 } } }),
    ].join('\n');
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.inputTokens, 110);
    assert.strictEqual(r.outputTokens, 55);
    assert.strictEqual(r.totalTokens, 165);
  });

  it('extracts the dominant assistant model, skipping synthetic entries', () => {
    const jsonl = [
      JSON.stringify({ type: 'assistant', message: { id: 'a', model: 'claude-minor', usage: { input_tokens: 1, output_tokens: 1 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'b', model: 'claude-main', usage: { input_tokens: 1, output_tokens: 1 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'c', model: 'claude-main', usage: { input_tokens: 1, output_tokens: 1 } } }),
      JSON.stringify({ type: 'assistant', message: { id: 'd', model: '<synthetic>' } }),
      JSON.stringify({ type: 'assistant', message: { id: 'e', model: '<synthetic>' } }),
      JSON.stringify({ type: 'assistant', message: { id: 'f', model: '<synthetic>' } }),
    ].join('\n');
    assert.strictEqual(parseTranscript(jsonl).model, 'claude-main');
  });

  it('extracts the Claude Code version from transcript lines', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', version: '2.1.100', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'assistant', version: '2.1.207', message: { id: 'a', usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join('\n');
    assert.strictEqual(parseTranscript(jsonl).ccVersion, '2.1.207');
  });

  it('does not count sidechain (subagent) or isMeta user lines as prompts', () => {
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'real prompt' } }),
      JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent task prompt' } }),
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'meta line' } }),
    ].join('\n');
    assert.strictEqual(parseTranscript(jsonl).userPrompts, 1);
  });

  it('counts only rows whose own type is user', () => {
    // Row shapes captured from Claude Code 2.1.358.
    const jsonl = [
      { type: 'queue-operation', operation: 'enqueue', content: 'check it' },
      { type: 'user', isSidechain: false, promptSource: 'sdk', message: { role: 'user', content: 'check it' } },
      { type: 'api-request-blob', hash: 'h', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>context</system-reminder>' }] } },
      { type: 'assistant', message: { id: 'a', role: 'assistant', model: 'claude-x', usage: { input_tokens: 63000, output_tokens: 180 } } },
      { type: 'last-prompt', lastPrompt: 'check it' },
    ].map((r) => JSON.stringify(r)).join('\n');
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.userPrompts, 1);
    assert.strictEqual(r.totalTokens, 63180);
  });

  it('counts what a person sent and nothing Claude Code wrote itself', () => {
    const human = { origin: { kind: 'human' } };
    const rows = (list) => list.map(([extra, content]) =>
      JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content } })).join('\n');
    const prompts = [
      [human, 'typed'],
      [{}, 'from claude -p'],
      [{ origin: { kind: 'channel', server: 'chat' } }, 'from a channel'],
      [human, '<command-message>hey</command-message>\n<command-name>/hey</command-name>'],
      [human, [{ type: 'image', source: {} }]],
      [human, [{ type: 'text', text: '<ide_opened_file>a.js</ide_opened_file>' }, { type: 'text', text: 'fix this' }]],
    ];
    const notPrompts = [
      [{ origin: { kind: 'task-notification' } }, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'],
      [{}, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'],
      [{ origin: { kind: 'peer', from: 'x' } }, 'from another agent'],
      [{ isCompactSummary: true, isVisibleInTranscriptOnly: true }, 'This session is being continued'],
      [{}, '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>'],
      [{}, '<local-command-stdout>Compacted</local-command-stdout>'],
      [{}, '<bash-input>echo shell</bash-input>'],
      [{}, '<bash-stdout>shell</bash-stdout><bash-stderr></bash-stderr>'],
      [{ interruptedMessageId: 'msg_3' }, [{ type: 'text', text: '[Request interrupted by user for tool use]' }]],
      [{}, '[Request interrupted by user]'],
      [{}, ''],
      [{}, '  \n'],
      [{}, []],
      [{}, [{ type: 'text', text: '' }]],
      [{}, undefined],
    ];
    prompts.push(
      [{}, '[Request interrupted by user] sorry, use the other file'],
      [{}, '[Request interrupted by user for tool use]\nwhy did that happen?'],
      [{}, '<task-notification> is showing up in my logs, why?'],
      [{}, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>\nwhat does this mean?'],
      [{}, '<bash-stdout>shell</bash-stdout> is what I got'],
      [human, '[Request interrupted by user]'],
      [human, '<task-notification>\n<task-id>b1</task-id>\n</task-notification>'],
    );
    for (const p of prompts) assert.strictEqual(parseTranscript(rows([p])).userPrompts, 1, JSON.stringify(p));
    for (const p of notPrompts) assert.strictEqual(parseTranscript(rows([p])).userPrompts, 0, JSON.stringify(p));
    assert.strictEqual(parseTranscript(rows([...prompts, ...notPrompts])).userPrompts, prompts.length);
  });

  describe('a text without an origin is left out only when nothing but generated blocks is in it', () => {
    const TAGS = ['bash-input', 'bash-stdout', 'bash-stderr', 'local-command-stdout', 'local-command-stderr',
      'local-command-caveat', 'command-name', 'task-notification'];
    const BLOCKS = [
      ...TAGS.map((t) => `<${t}>body of ${t}\nline 2</${t}>`),
      '<command-name>/compact</command-name>\n   <command-message>compact</command-message>\n   <command-args></command-args>',
      '<bash-stdout></bash-stdout>',
      '[Request interrupted by user]',
      '[Request interrupted by user for tool use]',
    ];
    const PROSE = 'Explain the change';
    const count = (text, extra = {}) =>
      parseTranscript(JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content: text } })).userPrompts;
    const expectCount = (text, expected) => {
      if (count(text) !== expected) assert.fail(`expected ${expected} prompt(s) for ${JSON.stringify(text)}`);
    };

    // Every sequence of up to three blocks.
    const sequences = [[]];
    for (let from = 0, n = 1; n <= 3; n++) {
      const to = sequences.length;
      for (; from < to; from++) for (const b of BLOCKS) sequences.push([...sequences[from], b]);
    }
    const join = (blocks, gaps) => gaps[0] + blocks.map((b, i) => b + gaps[i + 1]).join('');

    it('whitespace around the blocks changes nothing', () => {
      assert.strictEqual(sequences.length, 1 + 12 + 144 + 1728);
      for (const blocks of sequences) {
        for (const gap of ['', ' ', '\n\n']) expectCount(join(blocks, Array(blocks.length + 1).fill(gap)), 0);
      }
    });

    it('words before, between or after the blocks make it a prompt', () => {
      for (const blocks of sequences) {
        for (let at = 0; at <= blocks.length; at++) {
          for (const gap of ['', '\n']) {
            const gaps = Array(blocks.length + 1).fill(gap);
            gaps[at] = `${gap}${PROSE}${gap}`;
            expectCount(join(blocks, gaps), 1);
          }
        }
      }
    });

    it('a block that does not end at its own closing tag is not a generated block', () => {
      for (const open of TAGS) {
        const whole = `<${open}>x</${open}>`;
        const broken = [`<${open}>x`, `x</${open}>`, `<${open}>`, `</${open}>`];
        for (const close of TAGS) {
          if (close === open) continue;
          broken.push(`<${open}>x</${close}>`, `<${open}>x</${close}> ${PROSE} ${whole}`);
        }
        for (const text of broken) {
          expectCount(text, 1);
          for (const b of BLOCKS) {
            expectCount(`${b}\n${text}`, 1);
            // A later block of the same kind would supply the missing closing tag.
            expectCount(`${text}\n${b}`, 1);
          }
        }
      }
    });

    it('a custom command is a prompt, also behind other blocks', () => {
      const custom = '<command-message>hey</command-message>\n<command-name>/hey</command-name>\n<command-args>bob</command-args>';
      expectCount(custom, 1);
      for (const b of BLOCKS.filter((x) => !x.startsWith('<command-name>'))) expectCount(`${b}\n${custom}`, 1);
    });

    it('a person\'s own row counts whatever it holds', () => {
      for (const blocks of sequences.filter((q) => q.length && q.length < 3)) {
        assert.strictEqual(count(join(blocks, Array(blocks.length + 1).fill('\n')), { origin: { kind: 'human' } }), 1);
      }
    });

    it('reads a long run of unclosed tags without slowing down', () => {
      const started = Date.now();
      expectCount('<bash-stdout>'.repeat(200000), 1);
      expectCount('<bash-stdout>x</bash-stdout>'.repeat(100000), 0);
      assert.ok(Date.now() - started < 5000);
    });
  });

  it('counts a prompt queued while Claude was working once', () => {
    const queued = (commandMode, kind) => JSON.stringify({
      type: 'attachment', isSidechain: false,
      attachment: { type: 'queued_command', prompt: 'and the tests', commandMode, origin: { kind } },
    });
    const jsonl = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'first' } }),
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'and the tests' }),
      queued('prompt', 'human'),
      JSON.stringify({ type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'The user sent a new message: and the tests' }] } }),
      queued('task-notification', 'task-notification'),
    ].join('\n');
    assert.strictEqual(parseTranscript(jsonl).userPrompts, 2);
  });

  it('takes model and usage from assistant rows only', () => {
    const jsonl = [
      JSON.stringify({ type: 'assistant', message: { id: 'a', role: 'assistant', model: 'claude-main', usage: { input_tokens: 10, output_tokens: 5 } } }),
      JSON.stringify({ type: 'api-request-blob', message: { role: 'assistant', model: 'claude-other', usage: { input_tokens: 900, output_tokens: 1 } } }),
      JSON.stringify({ type: 'api-request-blob', message: { role: 'assistant', model: 'claude-other' } }),
      JSON.stringify({ type: 'progress', usage: { input_tokens: 900, output_tokens: 1 } }),
    ].join('\n');
    const r = parseTranscript(jsonl);
    assert.strictEqual(r.model, 'claude-main');
    assert.strictEqual(r.totalTokens, 15);
  });

  it('returns null model/version when transcript lacks them', () => {
    const r = parseTranscript(JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }));
    assert.strictEqual(r.model, null);
    assert.strictEqual(r.ccVersion, null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: readTranscriptStats (disk-level: missing + huge files)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: readTranscriptStats()', () => {
  it('degrades to nulls for missing/invalid paths', () => {
    assert.strictEqual(readTranscriptStats(null).totalTokens, null);
    assert.strictEqual(readTranscriptStats('/nope/definitely/missing.jsonl').totalTokens, null);
  });

  it('caps huge transcripts to a bounded tail read without blowing up', () => {
    const home = makeTempHome();
    const p = path.join(home, 'huge.jsonl');
    const filler = JSON.stringify({ type: 'system', pad: 'x'.repeat(1024) }) + '\n';
    const chunk = filler.repeat(4096); // ~4MB
    const fd = fs.openSync(p, 'w');
    const chunks = Math.ceil((MAX_TRANSCRIPT_BYTES + 4 * 1024 * 1024) / chunk.length);
    for (let i = 0; i < chunks; i++) fs.writeSync(fd, chunk);
    fs.writeSync(fd, JSON.stringify({
      type: 'assistant',
      version: '9.9.9',
      message: { id: 'tail', model: 'claude-tail', usage: { input_tokens: 7, output_tokens: 3 } },
    }) + '\n');
    fs.closeSync(fd);
    assert.ok(fs.statSync(p).size > MAX_TRANSCRIPT_BYTES, 'test file must exceed the cap');

    const r = readTranscriptStats(p);
    assert.strictEqual(r.totalTokens, 10);
    assert.strictEqual(r.model, 'claude-tail');
    assert.strictEqual(r.ccVersion, '9.9.9');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: buildSessionRecord
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: buildSessionRecord()', () => {
  it('computes failure_rate and tokens_per_task', () => {
    const state = { toolCalls: 10, toolFailures: 3, fileEdits: {}, stopEvents: 1 };
    const rec = buildSessionRecord(state, { totalTokens: 6000, userPrompts: 3 }, { model: 'claude-x', cc_version: '2.1.0', session_id: 's1' });
    assert.strictEqual(rec.failure_rate, 0.3);
    assert.strictEqual(rec.tokens_per_task, 2000);
    assert.strictEqual(rec.model, 'claude-x');
    assert.strictEqual(rec.stop_events, 1);
  });

  it('sets tokens_per_task null when tokens unknown', () => {
    const rec = buildSessionRecord({ toolCalls: 1 }, { totalTokens: null, userPrompts: 0 }, {});
    assert.strictEqual(rec.tokens_per_task, null);
    assert.strictEqual(rec.total_tokens, null);
  });

  it('handles zero tool calls without dividing by zero', () => {
    const rec = buildSessionRecord({ toolCalls: 0 }, { totalTokens: 100, userPrompts: 0 }, {});
    assert.strictEqual(rec.failure_rate, 0);
    assert.strictEqual(rec.tokens_per_task, null);
  });

  it('falls back to unknown model/version', () => {
    const rec = buildSessionRecord({ toolCalls: 1 }, { totalTokens: null }, {});
    assert.strictEqual(rec.model, 'unknown');
    assert.strictEqual(rec.cc_version, 'unknown');
  });

  it('prefers transcript model/version over hook-input meta', () => {
    const rec = buildSessionRecord(
      { toolCalls: 1 },
      { totalTokens: 10, userPrompts: 1, model: 'claude-from-transcript', ccVersion: '2.1.207' },
      { model: 'claude-from-input', cc_version: '1.0.0' }
    );
    assert.strictEqual(rec.model, 'claude-from-transcript');
    assert.strictEqual(rec.cc_version, '2.1.207');
  });

  it('uses meta model when the transcript has none', () => {
    const rec = buildSessionRecord(
      { toolCalls: 1 },
      { totalTokens: null, userPrompts: 0, model: null, ccVersion: null },
      { model: 'claude-from-session-start' }
    );
    assert.strictEqual(rec.model, 'claude-from-session-start');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: extractMeta
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: extractMeta()', () => {
  it('reads model + version from payload', () => {
    const m = extractMeta({ model: 'claude-x-2', cc_version: '2.2.0', session_id: 's', cwd: '/tmp' });
    assert.strictEqual(m.model, 'claude-x-2');
    assert.strictEqual(m.cc_version, '2.2.0');
    assert.strictEqual(m.session_id, 's');
  });
  it('defaults to unknown', () => {
    const m = extractMeta({});
    assert.strictEqual(m.model, 'unknown');
    assert.strictEqual(m.cc_version, 'unknown');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: mean / sparkline
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: mean() and sparkline()', () => {
  it('mean ignores non-numbers', () => assert.strictEqual(mean([1, 2, 3, NaN, null, undefined]), 2));
  it('mean returns null for empty', () => assert.strictEqual(mean([NaN, null]), null));
  it('sparkline renders one char per point', () => {
    const s = sparkline([1, 2, 3, 4]);
    assert.strictEqual([...s].length, 4);
  });
  it('sparkline uses low char for min and high for max', () => {
    const s = sparkline([0, 10]);
    assert.strictEqual([...s][0], '▁');
    assert.strictEqual([...s][1], '█');
  });
  it('sparkline handles empty series', () => assert.strictEqual(sparkline([]), ''));
  it('sparkline handles all-equal series', () => {
    const s = sparkline([5, 5, 5]);
    assert.strictEqual([...s].length, 3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: detectShifts (the statistical shift detector)
// ─────────────────────────────────────────────────────────────────────────────

function sess(model, failure_rate, tokens_per_task) {
  return { counting: COUNTING, model, failure_rate, tokens_per_task, edit_churn: 0 };
}

describe('Unit: detectShifts()', () => {
  it('returns [] with a single model group', () => {
    const recs = [sess('a', 0.1, 1000), sess('a', 0.1, 1000), sess('a', 0.1, 1000)];
    assert.deepStrictEqual(detectShifts(recs), []);
  });

  it('returns [] when groups are too small', () => {
    const recs = [sess('a', 0.1, 1000), sess('b', 0.5, 3000)];
    assert.deepStrictEqual(detectShifts(recs, { minPerGroup: 3 }), []);
  });

  it('flags a failure-rate spike across a model rollout', () => {
    const recs = [
      sess('claude-x-1', 0.10, 1000), sess('claude-x-1', 0.11, 1000), sess('claude-x-1', 0.09, 1000),
      sess('claude-x-2', 0.20, 1000), sess('claude-x-2', 0.19, 1000), sess('claude-x-2', 0.21, 1000),
    ];
    const shifts = detectShifts(recs);
    const fail = shifts.find((s) => s.metric === 'failure_rate');
    assert.ok(fail, 'expected a failure_rate shift');
    assert.strictEqual(fail.direction, 'up');
    assert.strictEqual(fail.toModel, 'claude-x-2');
    assert.strictEqual(fail.fromModel, 'claude-x-1');
    assert.ok(fail.relChange > 0.5);
  });

  it('flags a tokens-per-task shift', () => {
    const recs = [
      sess('m1', 0.1, 1000), sess('m1', 0.1, 1000), sess('m1', 0.1, 1000),
      sess('m2', 0.1, 2000), sess('m2', 0.1, 2000), sess('m2', 0.1, 2000),
    ];
    const shifts = detectShifts(recs);
    const tok = shifts.find((s) => s.metric === 'tokens_per_task');
    assert.ok(tok);
    assert.ok(Math.abs(tok.relChange - 1.0) < 1e-9);
  });

  it('does not flag sub-threshold noise', () => {
    const recs = [
      sess('m1', 0.10, 1000), sess('m1', 0.10, 1000), sess('m1', 0.10, 1000),
      sess('m2', 0.11, 1050), sess('m2', 0.11, 1050), sess('m2', 0.11, 1050),
    ];
    assert.deepStrictEqual(detectShifts(recs), []);
  });

  it('compares only the two newest model groups', () => {
    const recs = [
      sess('old', 0.9, 9000), sess('old', 0.9, 9000), sess('old', 0.9, 9000),
      sess('m1', 0.10, 1000), sess('m1', 0.10, 1000), sess('m1', 0.10, 1000),
      sess('m2', 0.10, 1000), sess('m2', 0.10, 1000), sess('m2', 0.10, 1000),
    ];
    // m1 -> m2 is flat, so no shift despite huge 'old' values.
    assert.deepStrictEqual(detectShifts(recs), []);
  });

  it('handles interleaved models via contiguous runs (A,B,A never blames B for A)', () => {
    const recs = [
      sess('A', 0.10, 1000), sess('A', 0.10, 1000), sess('A', 0.10, 1000),
      sess('B', 0.10, 1000), sess('B', 0.10, 1000), sess('B', 0.10, 1000),
      sess('A', 0.40, 1000), sess('A', 0.40, 1000), sess('A', 0.40, 1000),
    ];
    const shifts = detectShifts(recs);
    const fail = shifts.find((s) => s.metric === 'failure_rate');
    assert.ok(fail, 'expected a failure_rate shift');
    // The current era is A's return, compared against B's era: not a stale
    // global "A group" polluted with A's old sessions.
    assert.strictEqual(fail.toModel, 'A');
    assert.strictEqual(fail.fromModel, 'B');
    assert.strictEqual(fail.n, 6);
  });

  it('never claims a shift to/from unknown-model sessions', () => {
    const known = Array.from({ length: 4 }, () => sess('claude-x', 0.10, 1000));
    const unknown = Array.from({ length: 4 }, () => sess('unknown', 0.50, 5000));
    assert.deepStrictEqual(detectShifts([...known, ...unknown]), []);
    assert.deepStrictEqual(detectShifts([...unknown, ...known]), []);
  });

  it('needs enough measured sessions per metric, not enough sessions', () => {
    const recs = [
      sess('m1', 0.10, 1000), sess('m1', 0.10, null), sess('m1', 0.10, null),
      sess('m2', 0.20, 9000), sess('m2', 0.20, null), sess('m2', 0.20, null),
    ];
    const shifts = detectShifts(recs);
    assert.deepStrictEqual(shifts.map((s) => [s.metric, s.n]), [['failure_rate', 6]]);
  });

  it('reports n as the sessions that measured the metric', () => {
    const recs = [
      ...Array.from({ length: 3 }, () => sess('m1', 0.10, 1000)), sess('m1', 0.10, null),
      ...Array.from({ length: 4 }, () => sess('m2', 0.20, 2000)), sess('m2', 0.20, null),
    ];
    assert.deepStrictEqual(detectShifts(recs).map((s) => [s.metric, s.n]), [['failure_rate', 9], ['tokens_per_task', 7]]);
  });

  it('a session without tool calls is not a failure-rate sample', () => {
    const idle = (model) => ({ ...sess(model, 0, 1000), tool_calls: 0 });
    const recs = [
      sess('m1', 0.10, 1000), sess('m1', 0.10, 1000), sess('m1', 0.10, 1000),
      sess('m2', 0.10, 1000), idle('m2'), idle('m2'),
    ];
    assert.deepStrictEqual(detectShifts(recs), []);
  });

  it('honors explicit zero-ish option overrides', () => {
    const recs = [
      sess('m1', 0.10, 1000), sess('m1', 0.10, 1000), sess('m1', 0.10, 1000),
      sess('m2', 0.11, 1000), sess('m2', 0.11, 1000), sess('m2', 0.11, 1000),
    ];
    // threshold: 0 must not silently fall back to the 25% default.
    const shifts = detectShifts(recs, { threshold: 0 });
    assert.ok(shifts.find((s) => s.metric === 'failure_rate'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: renderTrendCard
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: renderTrendCard()', () => {
  it('returns null below the minimum session count', () => {
    const recs = Array.from({ length: MIN_SESSIONS_FOR_TREND - 1 }, () => sess('m', 0.1, 1000));
    assert.strictEqual(renderTrendCard(recs), null);
  });

  it('renders a card once enough sessions exist', () => {
    const recs = Array.from({ length: MIN_SESSIONS_FOR_TREND }, () => sess('m', 0.1, 1000));
    const card = renderTrendCard(recs);
    assert.ok(card);
    assert.ok(card.includes('NERF RECEIPTS'));
    assert.ok(card.includes('failure rate'));
    assert.ok(card.includes('tokens/task'));
  });

  it('surfaces the shift warning line in the card', () => {
    const recs = [
      ...Array.from({ length: 4 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: 4 }, () => sess('claude-x-2', 0.30, 1000)),
    ];
    const card = renderTrendCard(recs);
    assert.ok(card.includes('⚠'));
    assert.ok(card.includes('claude-x-2'));
    assert.ok(card.toLowerCase().includes("not in your head"));
  });

  // The warning rows of a card, without the frame, joined back into one line each.
  function warnings(card) {
    const text = card.split('\n').map((l) => l.slice(2, -2).trimEnd()).join('\n');
    return text.split('\n⚠ ').slice(1).map((w) => w.split(/\n(?!  \S)|\n  it's not/)[0].replace(/\n  /g, ' '));
  }

  it('names both models in full and the sample count in every warning', () => {
    const recs = [
      ...Array.from({ length: 3 }, () => sess('claude-opus-5-5', 0.05, 100000)),
      ...Array.from({ length: 3 }, () => sess('claude-opus-5-6', 0.09, 180000)),
    ];
    assert.deepStrictEqual(warnings(renderTrendCard(recs)), [
      'retry/failure rate +80% (5.0% → 9.0%) vs claude-opus-5-5 since claude-opus-5-6, n=6',
      'tokens per task +80% (100000 → 180000) vs claude-opus-5-5 since claude-opus-5-6, n=6',
    ]);
  });

  it('is honest about unknown-model sessions instead of claiming shifts', () => {
    const recs = [
      ...Array.from({ length: 4 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: 4 }, () => sess('unknown', 0.40, 9000)),
    ];
    const card = renderTrendCard(recs);
    assert.ok(!card.includes('⚠'), 'must not claim a shift driven by unknown sessions');
    assert.ok(card.includes('missing a model id'));
    assert.ok(card.includes('4/8'));
  });

  it('leaves sessions counted by older versions out of the card and says so', () => {
    const old = Array.from({ length: 6 }, () => ({ ...sess('claude-x-1', 0.50, 500), counting: undefined }));
    const recent = Array.from({ length: 6 }, () => sess('claude-x-2', 0.10, 1000));
    assert.strictEqual(renderTrendCard(old), null);
    const card = renderTrendCard([...old, ...recent]);
    assert.ok(!card.includes('⚠'), 'a change in counting is not a model shift');
    assert.ok(card.includes('avg 10.0%'));
    assert.ok(card.includes('sessions left out, recorded before 1.0.5: 6'));
    assert.ok(!renderTrendCard(recent).includes('left out'));
  });

  // Sessions that measured nothing: tool figures blank, or no tool calls at all.
  const blank = (model) => ({ ...sess(model, null, null), tool_calls: null, edit_churn: null });
  const idle = (model) => ({ ...sess(model, 0, null), tool_calls: 0 });

  it('draws no card from sessions that measured nothing', () => {
    for (const empty of [blank, idle]) {
      assert.strictEqual(renderTrendCard(Array.from({ length: 12 }, () => empty('m'))), null);
      const five = Array.from({ length: MIN_SESSIONS_FOR_TREND - 1 }, () => sess('m', 0.1, 1000));
      assert.strictEqual(renderTrendCard([...five, empty('m')]), null);
    }
  });

  it('gives sessions that measured nothing no place in the window or between two runs', () => {
    const recs = [
      ...Array.from({ length: 3 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: 3 }, () => sess('claude-x-2', 0.20, 1000)),
    ];
    const card = renderTrendCard([...recs, ...Array.from({ length: 250 }, (_, i) => (i % 2 ? blank : idle)('claude-x-3'))]);
    assert.deepStrictEqual(warnings(card), ['retry/failure rate +100% (10.0% → 20.0%) vs claude-x-1 since claude-x-2, n=6']);
    assert.match(card, /sessions recorded: 6 +window: last 6 /);
    assert.ok(card.includes('sessions left out, nothing measured: 250'));
  });

  it('needs enough measured sessions for each average, not enough sessions', () => {
    const recs = [
      ...Array.from({ length: 6 }, () => sess('m', 0.10, null)),
      ...Array.from({ length: 5 }, () => ({ ...sess('m', 0, 1000), tool_calls: 0 })),
    ];
    const card = renderTrendCard(recs);
    assert.match(card, /failure rate .*avg 10\.0%/);
    assert.match(card, /tokens\/task +not enough data: 5 of 6 sessions/);
    assert.ok(!card.includes('n/a'));
    // Six usable sessions, but no signal that six of them measured.
    assert.strictEqual(renderTrendCard(recs.slice(3, 9)), null);
  });

  it('does not report "no shift" for metrics it could not compare', () => {
    const before = Array.from({ length: 6 }, () => sess('claude-x-1', 0.10, 1000));
    const none = /no meaningful model\/version shift/;

    const early = renderTrendCard([...before, sess('claude-x-2', 0.10, 1000)]);
    assert.doesNotMatch(early, none);
    assert.match(early, /not enough data to compare models: failure rate, tokens\/task /);

    const partly = renderTrendCard([...before, ...Array.from({ length: 3 }, () => sess('claude-x-2', 0.10, null))]);
    assert.match(partly, none);
    assert.match(partly, /not enough data to compare models: tokens\/task /);

    const full = renderTrendCard([...before, ...Array.from({ length: 3 }, () => sess('claude-x-2', 0.10, 1000))]);
    assert.match(full, none);
    assert.doesNotMatch(full, /not enough data/);
    assert.match(renderTrendCard(before), none);
  });

  it('averages the failure rate over sessions that made tool calls', () => {
    const recs = [
      ...Array.from({ length: 6 }, () => ({ ...sess('m', 0.10, 1000), tool_calls: 10 })),
      ...Array.from({ length: 3 }, () => ({ ...sess('m', 0, 1000), tool_calls: 0 })),
    ];
    assert.ok(renderTrendCard(recs).includes('avg 10.0%'));
  });

  it('keeps every card row the same width even with long values', () => {
    const recs = [
      ...Array.from({ length: 4 }, () => sess('claude-extremely-long-model-name-4-6-20260601-preview', 0.1, 98765432)),
      ...Array.from({ length: 4 }, () => sess('claude-another-very-long-model-name-5-0-20260901-rc', 0.9, 12345678)),
    ];
    const card = renderTrendCard(recs);
    const widths = new Set(card.split('\n').map((l) => [...l].length));
    assert.strictEqual(widths.size, 1, `expected uniform row width, got ${[...widths]}`);
    for (const w of warnings(card)) {
      assert.ok(w.includes('claude-extremely-long-model-name-4-6-20260601-preview'), w);
      assert.ok(w.includes('claude-another-very-long-model-name-5-0-20260901-rc'), w);
      assert.ok(w.endsWith('n=8'), w);
    }
    assert.strictEqual(warnings(card).length, 2);
  });

  it('continues a model id longer than a row instead of cutting it', () => {
    const arn = (n) => `arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/${'abcdefghij'.repeat(n)}`;
    const recs = [
      ...Array.from({ length: 3 }, () => sess(arn(1), 0.05, 1000)),
      ...Array.from({ length: 3 }, () => sess(arn(6), 0.09, 1000)),
    ];
    const card = renderTrendCard(recs);
    assert.strictEqual(new Set(card.split('\n').map((l) => [...l].length)).size, 1);
    const joined = card.split('\n').map((l) => l.slice(2, -2).trim()).join('');
    assert.ok(joined.includes(arn(1)));
    assert.ok(joined.includes(arn(6)));
    assert.ok(joined.includes('n=6'));
  });

  it('wrapText fills rows, indents the rest and loses nothing', () => {
    assert.deepStrictEqual(wrapText('aa bb cc', 5), ['aa bb', '  cc']);
    assert.deepStrictEqual(wrapText('aa bb', 60), ['aa bb']);
    assert.deepStrictEqual(wrapText('a bcdefghij k', 6), ['a', '  bcde', '  fghi', '  j k']);
    assert.deepStrictEqual(wrapText('', 5), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: stdin/stdout hook flow (hermetic temp HOME)
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: event routing', () => {
  it('PostToolUse persists in-flight state without emitting decisions', async () => {
    const home = makeTempHome();
    const { code, output } = await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'int1',
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      tool_response: { exit_code: 1 },
    }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const statePath = path.join(home, '.claude', 'nerf-receipts', 'sessions', 'int1.jsonl');
    assert.ok(fs.existsSync(statePath), 'expected per-session event log');
    const events = fs.readFileSync(statePath, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].t, 'tool');
    assert.strictEqual(events[0].failed, true);
  });

  it('accumulates across multiple PostToolUse events then finalizes on SessionEnd', async () => {
    const home = makeTempHome();
    const sid = 'int2';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'a' }, tool_response: { exit_code: 0 } }, home);
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'b' }, tool_response: { exit_code: 1 } }, home);
    await runHook({ hook_event_name: 'Stop', session_id: sid }, home);

    const { output } = await runHook({ hook_event_name: 'SessionEnd', session_id: sid, model: 'claude-x', cc_version: '2.1.0' }, home);
    assert.deepStrictEqual(output, {});

    const ledger = readLedgerFile(home);
    assert.strictEqual(ledger.length, 1);
    const rec = ledger[0];
    assert.strictEqual(rec.tool_calls, 2);
    assert.strictEqual(rec.tool_failures, 1);
    assert.strictEqual(rec.failure_rate, 0.5);
    assert.strictEqual(rec.stop_events, 1);
    assert.strictEqual(rec.model, 'claude-x');

    // in-flight state cleared after finalization
    const statePath = path.join(home, '.claude', 'nerf-receipts', 'sessions', `${sid}.jsonl`);
    assert.ok(!fs.existsSync(statePath));
  });

  it('routes SubagentStop to the stop counter', async () => {
    const home = makeTempHome();
    const sid = 'int-sub';
    await runHook({ hook_event_name: 'SubagentStop', session_id: sid }, home);
    await runHook({ hook_event_name: 'Stop', session_id: sid }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.stop_events, 2);
  });

  it('counts PostToolUseFailure as a failed tool call', async () => {
    const home = makeTempHome();
    const sid = 'int-ptuf';
    await runHook({
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      tool_name: 'Edit',
      tool_input: { file_path: '/x.js' },
      error: 'String to replace not found',
    }, home);
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Edit', tool_input: { file_path: '/x.js' }, tool_response: { success: true } }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.tool_calls, 2);
    assert.strictEqual(rec.tool_failures, 1);
    assert.strictEqual(rec.edit_churn, 1); // fail -> re-edit loop on /x.js
  });

  it('records no failure for successful calls whose results mention errors', async () => {
    const home = makeTempHome();
    const sid = 'int-words';
    await runHook({
      hook_event_name: 'PostToolUse', session_id: sid, tool_use_id: 'toolu_1',
      tool_name: 'mcp__checks__run', tool_input: {},
      tool_response: '{"checks":12,"summary":"All checks passed, no error found"}',
    }, home);
    await runHook({
      hook_event_name: 'PostToolUse', session_id: sid, tool_use_id: 'toolu_2',
      tool_name: 'Bash', tool_input: { command: 'npm test' },
      tool_response: { stdout: '0 failed, no error', stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
    }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.tool_calls, 2);
    assert.strictEqual(rec.tool_failures, 0);
    assert.strictEqual(rec.failure_rate, 0);
  });

  it('counts a call once when PostToolUse and PostToolUseFailure both report it', async () => {
    const home = makeTempHome();
    const call = { session_id: 'int-both', tool_use_id: 'toolu_1', tool_name: 'Bash', tool_input: { command: 'exit 3' } };
    await runHook({ ...call, hook_event_name: 'PostToolUse', tool_response: 'Exit code 3' }, home);
    await runHook({ ...call, hook_event_name: 'PostToolUseFailure', error: 'Exit code 3', is_interrupt: false }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: 'int-both' }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.tool_calls, 1);
    assert.strictEqual(rec.tool_failures, 1);
  });

  it('leaves the tool figures blank when an older version counted part of the session', async () => {
    const home = makeTempHome();
    const sid = 'int-upgrade';
    const transcript = path.join(home, 'transcript.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }),
      JSON.stringify({ type: 'assistant', message: { id: 'a', model: 'claude-x', usage: { input_tokens: 900, output_tokens: 100 } } }),
    ].join('\n'));
    const stateFile = path.join(home, '.claude', 'nerf-receipts', 'sessions', `${sid}.jsonl`);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ t: 'tool', failed: true, target: null }) + '\n');
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_use_id: 'toolu_2', tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { stdout: 'ok' } }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid, transcript_path: transcript }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.counting, COUNTING);
    assert.deepStrictEqual([rec.tool_calls, rec.tool_failures, rec.failure_rate, rec.edit_churn], [null, null, null, null]);
    assert.strictEqual(rec.tokens_per_task, 1000);

    const clean = Array.from({ length: MIN_SESSIONS_FOR_TREND }, () => sess('claude-x', 0.10, 1000));
    assert.ok(renderTrendCard([...clean, rec]).includes('avg 10.0%'), 'the session is not a failure-rate sample');
  });

  it('gives no card for sessions that hold only older tool events and no transcript', async () => {
    const home = makeTempHome();
    const stateDir = path.join(home, '.claude', 'nerf-receipts', 'sessions');
    fs.mkdirSync(stateDir, { recursive: true });
    let last;
    for (let i = 0; i < MIN_SESSIONS_FOR_TREND; i++) {
      fs.writeFileSync(path.join(stateDir, `old-${i}.jsonl`), JSON.stringify({ t: 'tool', failed: true, target: '/a' }) + '\n');
      last = await runHook({ hook_event_name: 'SessionEnd', session_id: `old-${i}` }, home);
    }
    assert.deepStrictEqual(last.output, {});
    const start = await runHook({ hook_event_name: 'SessionStart', session_id: 'next' }, home);
    assert.deepStrictEqual(start.output, {});
    const { stdout } = await runRender(home);
    assert.match(stdout, /Measured sessions so far: 0\./);
    assert.match(stdout, /Left out: 6 that measured nothing/);
  });

  it('does not lose events when PostToolUse hooks fire concurrently', async () => {
    const home = makeTempHome();
    const sid = 'int-race';
    // Parallel tool calls fire hooks concurrently; a read-modify-write state
    // blob would drop increments here. Append-only event logs must not.
    await Promise.all(Array.from({ length: 8 }, (_, i) => runHook({
      hook_event_name: 'PostToolUse',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: `step-${i}` },
      tool_response: { exit_code: i % 2 },
    }, home)));
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.tool_calls, 8);
    assert.strictEqual(rec.tool_failures, 4);
  });

  it('skips malformed in-flight state lines instead of crashing', async () => {
    const home = makeTempHome();
    const sid = 'int-badstate';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { exit_code: 1 } }, home);
    fs.appendFileSync(path.join(home, '.claude', 'nerf-receipts', 'sessions', `${sid}.jsonl`), 'not json{{\n');
    await runHook({ hook_event_name: 'Stop', session_id: sid }, home);
    const { code, output } = await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.tool_calls, 1);
    assert.strictEqual(rec.stop_events, 1);
  });

  it('never persists tool commands into state or ledger', async () => {
    const home = makeTempHome();
    const sid = 'int-secret';
    const secret = 'export TOKEN=sk-super-secret-value';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: secret }, tool_response: { exit_code: 1, stderr: secret } }, home);
    const stateRaw = fs.readFileSync(path.join(home, '.claude', 'nerf-receipts', 'sessions', `${sid}.jsonl`), 'utf-8');
    assert.ok(!stateRaw.includes('sk-super-secret-value'));
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const ledgerRaw = fs.readFileSync(ledgerPath(home), 'utf-8');
    assert.ok(!ledgerRaw.includes('sk-super-secret-value'));
  });

  it('SessionEnd on an empty session does not pollute the ledger', async () => {
    const home = makeTempHome();
    const { output } = await runHook({ hook_event_name: 'SessionEnd', session_id: 'empty' }, home);
    assert.deepStrictEqual(output, {});
    assert.strictEqual(readLedgerFile(home).length, 0);
  });

  it('SessionEnd parses tokens from a real transcript file', async () => {
    const home = makeTempHome();
    const sid = 'int-tok';
    const transcript = path.join(home, 'transcript.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'do a thing' } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'and another' } }),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 3000, output_tokens: 1000 } } }),
    ].join('\n'));

    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Read', tool_input: { file_path: '/x' }, tool_response: { stdout: 'ok' } }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid, transcript_path: transcript, model: 'claude-x' }, home);

    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.total_tokens, 4000);
    assert.strictEqual(rec.prompts, 2);
    assert.strictEqual(rec.tokens_per_task, 2000);
  });

  it('recovers model + Claude Code version from the transcript (hooks input has neither)', async () => {
    const home = makeTempHome();
    const sid = 'int-model';
    const transcript = path.join(home, 'transcript.jsonl');
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: 'user', version: '2.1.207', message: { role: 'user', content: 'go' } }),
      JSON.stringify({ type: 'assistant', version: '2.1.207', message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 100, output_tokens: 10 } } }),
    ].join('\n'));
    await runHook({ hook_event_name: 'Stop', session_id: sid }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid, transcript_path: transcript }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.model, 'claude-sonnet-5');
    assert.strictEqual(rec.cc_version, '2.1.207');
  });

  it('falls back to the SessionStart-provided model when there is no transcript', async () => {
    const home = makeTempHome();
    const sid = 'int-ssmodel';
    await runHook({ hook_event_name: 'SessionStart', session_id: sid, source: 'startup', model: 'claude-from-start' }, home);
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { exit_code: 0 } }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    const rec = readLedgerFile(home)[0];
    assert.strictEqual(rec.model, 'claude-from-start');
  });

  it('SessionStart returns {} with too few sessions, then a card once enough exist', async () => {
    const home = makeTempHome();
    // Seed a ledger directly with enough sessions across two models.
    const ledgerFile = ledgerPath(home);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const rows = [
      ...Array.from({ length: 4 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: 4 }, () => sess('claude-x-2', 0.40, 1000)),
    ].map((r) => JSON.stringify(r));
    fs.writeFileSync(ledgerFile, rows.join('\n') + '\n');

    const { code, output } = await runHook({ hook_event_name: 'SessionStart', session_id: 'ss1' }, home);
    assert.strictEqual(code, 0);
    assert.strictEqual(output.hookSpecificOutput?.hookEventName, 'SessionStart');
    const ctx = output.hookSpecificOutput?.additionalContext;
    assert.ok(typeof ctx === 'string' && ctx.includes('NERF RECEIPTS'));
    assert.ok(ctx.includes('⚠'));
  });

  it('SessionStart returns {} when the ledger is empty', async () => {
    const home = makeTempHome();
    const { output } = await runHook({ hook_event_name: 'SessionStart', session_id: 'ss-empty' }, home);
    assert.deepStrictEqual(output, {});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: defensive / malformed input
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: defensive handling', () => {
  it('returns {} for invalid JSON', async () => {
    const { code, output } = await runHook('not json at all');
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for empty stdin', async () => {
    const { code, output } = await runHook('');
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for an unrecognized event', async () => {
    const { output } = await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for a JSON payload with no event name', async () => {
    const { output } = await runHook({ foo: 'bar' });
    assert.deepStrictEqual(output, {});
  });

  it('does not throw on a PostToolUse with missing tool fields', async () => {
    const { code, output } = await runHook({ hook_event_name: 'PostToolUse', session_id: 'defensive' });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: SessionEnd renders the trend card via systemMessage
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: SessionEnd systemMessage', () => {
  it('emits the trend card via systemMessage once enough sessions exist', async () => {
    const home = makeTempHome();
    // Seed the ledger just below the trend threshold with a shift-worthy history,
    // then let a real SessionEnd append the crossing session and render the card.
    const ledgerFile = ledgerPath(home);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const seeded = [
      ...Array.from({ length: 3 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: MIN_SESSIONS_FOR_TREND - 4 }, () => sess('claude-x-2', 0.40, 1000)),
    ].map((r) => JSON.stringify(r));
    fs.writeFileSync(ledgerFile, seeded.join('\n') + '\n');

    const sid = 'se-card';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { exit_code: 0 } }, home);
    const { code, output } = await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    assert.strictEqual(code, 0);
    assert.ok(typeof output.systemMessage === 'string', 'expected a systemMessage card');
    assert.ok(output.systemMessage.includes('NERF RECEIPTS'));
    // and the crossing session really landed in the ledger
    assert.strictEqual(readLedgerFile(home).length, MIN_SESSIONS_FOR_TREND);
  });

  it('stays quiet ({}) at SessionEnd when there are too few sessions', async () => {
    const home = makeTempHome();
    const sid = 'se-quiet';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { exit_code: 0 } }, home);
    const { output } = await runHook({ hook_event_name: 'SessionEnd', session_id: sid }, home);
    assert.deepStrictEqual(output, {});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: --render CLI (powers the /nerf-receipts:receipts plugin skill)
// ─────────────────────────────────────────────────────────────────────────────

// Spawn the script with --render and a temp HOME. The ledger is keyed by HOME
// (~/.claude/nerf-receipts/sessions.jsonl), not by cwd, so no cwd/realpath
// juggling is needed. Returns raw stdout: a plain-text card, never a JSON
// envelope.
function runRender(home) {
  return new Promise((resolve) => {
    const child = spawn('node', [SCRIPT_PATH, '--render'], {
      env: { PATH: process.env.PATH, HOME: home },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('Integration: --render CLI', () => {
  it('prints a friendly no-data message and exits 0 when the ledger is empty', async () => {
    const home = makeTempHome();
    const { code, stdout } = await runRender(home);
    assert.strictEqual(code, 0);
    assert.match(stdout, /No nerf-receipts data recorded yet/i);
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is human text, not a hook JSON envelope');
  });

  it('reflects a ledger built by a real hook invocation (below the trend threshold)', async () => {
    const home = makeTempHome();
    // Record one genuine session end-to-end (PostToolUse + SessionEnd).
    const sid = 'render-real';
    await runHook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { exit_code: 1 } }, home);
    await runHook({ hook_event_name: 'SessionEnd', session_id: sid, model: 'claude-x' }, home);
    assert.strictEqual(readLedgerFile(home).length, 1, 'precondition: a real ledger row exists');

    const { code, stdout } = await runRender(home);
    assert.strictEqual(code, 0);
    assert.doesNotMatch(stdout, /No nerf-receipts data recorded yet/i, 'should see the recorded session');
    assert.match(stdout, new RegExp(`at least ${MIN_SESSIONS_FOR_TREND}`));
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is plain text, not JSON');
  });

  it('says when the recorded sessions predate the current counting', async () => {
    const home = makeTempHome();
    const ledgerFile = ledgerPath(home);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const rows = Array.from({ length: 8 }, () => JSON.stringify({ ...sess('claude-x-1', 0.5, 500), counting: undefined }));
    fs.writeFileSync(ledgerFile, rows.join('\n') + '\n');

    const { stdout } = await runRender(home);
    assert.match(stdout, /Measured sessions so far: 0\./);
    assert.match(stdout, /Left out: 8 recorded before 1\.0\.5/);
    assert.strictEqual(readLedgerFile(home).length, 8, 'the old records stay in the ledger');
  });

  it('renders the full trend card once enough sessions are recorded', async () => {
    const home = makeTempHome();
    const ledgerFile = ledgerPath(home);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const rows = [
      ...Array.from({ length: 4 }, () => sess('claude-x-1', 0.10, 1000)),
      ...Array.from({ length: 4 }, () => sess('claude-x-2', 0.40, 1000)),
    ].map((r) => JSON.stringify(r));
    fs.writeFileSync(ledgerFile, rows.join('\n') + '\n');

    const { code, stdout } = await runRender(home);
    assert.strictEqual(code, 0);
    assert.match(stdout, /NERF RECEIPTS/);
    assert.match(stdout, /failure rate/);
    assert.match(stdout, /⚠/, 'the seeded model shift should surface');
    assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is a human card, not JSON');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: the card is shown at the next session start
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: the card at the next session start', () => {
  const LEAD = 'nerf-receipts: updated with the sessions since the last card\n';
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
  const tree = (at = path.join(home, '.claude', 'nerf-receipts')) => Object.fromEntries(fs.readdirSync(at, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(at, e.name);
    if (e.isSymbolicLink()) return [[full, `link to ${fs.readlinkSync(full)}`]];
    return e.isDirectory() ? [[full, 'folder'], ...Object.entries(tree(full))] : [[full, fs.readFileSync(full, 'utf8')]];
  }));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-next-start-')));
    home = path.join(dir, 'home');
    ledger = ledgerPath(home);
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    const rows = Array.from({ length: MIN_SESSIONS_FOR_TREND }, (_, i) => sess(i < 3 ? 'claude-x-1' : 'claude-x-2', i < 3 ? 0.1 : 0.4, 1000));
    fs.writeFileSync(ledger, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('shows what the slash command prints, once', () => {
    session('one');
    const out = start();
    assert.strictEqual(shown(out), LEAD + render().trimEnd());
    const forModel = { hookEventName: 'SessionStart', additionalContext: render().trimEnd() };
    assert.deepStrictEqual(JSON.parse(out).hookSpecificOutput, forModel, 'the model gets what it got before');
    assert.deepStrictEqual(JSON.parse(start()), { hookSpecificOutput: forModel }, 'also when the person has seen the card');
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
    assert.match(added, /^# card shown \S+\n$/);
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

  it('shows nothing and marks nothing below the number of sessions a card needs', () => {
    fs.writeFileSync(ledger, JSON.stringify(sess('claude-x', 0.1, 1000)) + '\n');
    const before = tree();
    assert.strictEqual(start(), '{}\n');
    assert.deepStrictEqual(tree(), before);
  });
});
