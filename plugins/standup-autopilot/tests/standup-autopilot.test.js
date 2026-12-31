#!/usr/bin/env node
/**
 * Tests for standup-autopilot.js
 *
 * Run: node --test plugins/standup-autopilot/tests/standup-autopilot.test.js
 * Or:  npm test
 *
 * Hermetic: unit tests are pure (no HOME touched); integration tests spawn the
 * script with a fresh temp HOME so the real home dir is never polluted.
 */

require('../../../tests/isolate.js');
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

const mod = require('../standup-autopilot.js');
const {
  messageText,
  role,
  extractToolEvents,
  parseTestCounts,
  buildDigest,
  testSummary,
  summarizeDay,
  renderCard,
  renderSlack,
  renderResumeContext,
} = mod;

const SCRIPT_PATH = path.join(__dirname, '../standup-autopilot.js');

// ─────────────────────────────────────────────────────────────────────────────
// Helpers to build fake transcript messages (Claude Code JSONL shape).
// ─────────────────────────────────────────────────────────────────────────────

function userMsg(text) {
  return { type: 'user', message: { role: 'user', content: text } };
}
function assistantText(text) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } };
}
function toolUse(name, input) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } };
}
function toolResult(text, isError = false) {
  return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', is_error: isError, content: text }] } };
}

// One tool call as Claude Code records it: ids, the folder on both rows, an exit status.
function call(id, command, text, { error = false, cwd = '/work/api', cwdAfter = cwd, name = 'Bash', input = { command }, details } = {}) {
  return [
    { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    {
      type: 'user',
      cwd: cwdAfter,
      toolUseResult: details,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: error }] },
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit: text / role extraction
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: messageText / role', () => {
  it('reads plain string content', () => {
    assert.strictEqual(messageText(userMsg('hello world')), 'hello world');
  });
  it('reads array text blocks', () => {
    assert.strictEqual(messageText(assistantText('did a thing')), 'did a thing');
  });
  it('returns empty for garbage', () => {
    assert.strictEqual(messageText(null), '');
    assert.strictEqual(messageText(42), '');
    assert.strictEqual(messageText({}), '');
  });
  it('reads role from nested message', () => {
    assert.strictEqual(role(userMsg('x')), 'user');
    assert.strictEqual(role(assistantText('x')), 'assistant');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: extractToolEvents
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: extractToolEvents', () => {
  it('extracts tool_use and tool_result in order', () => {
    const msgs = [
      toolUse('Bash', { command: 'npm test' }),
      toolResult('12 passing'),
    ];
    const ev = extractToolEvents(msgs);
    assert.strictEqual(ev.length, 2);
    assert.strictEqual(ev[0].kind, 'use');
    assert.strictEqual(ev[0].name, 'Bash');
    assert.strictEqual(ev[0].input.command, 'npm test');
    assert.strictEqual(ev[1].kind, 'result');
    assert.strictEqual(ev[1].text, '12 passing');
  });
  it('flags error results', () => {
    const ev = extractToolEvents([toolResult('boom', true)]);
    assert.strictEqual(ev[0].is_error, true);
  });
  it('ignores non-array content', () => {
    assert.deepStrictEqual(extractToolEvents([userMsg('plain string')]), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: parseTestCounts
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: parseTestCounts', () => {
  it('parses passing count', () => {
    assert.deepStrictEqual(parseTestCounts('14 passing'), { passed: 14, failed: 0 });
  });
  it('parses passing + failing', () => {
    assert.deepStrictEqual(parseTestCounts('10 passing\n2 failing'), { passed: 10, failed: 2 });
  });
  it('parses jest style passed', () => {
    assert.deepStrictEqual(parseTestCounts('Tests: 5 passed'), { passed: 5, failed: 0 });
  });
  it('parses pytest summary passed + failed', () => {
    assert.deepStrictEqual(parseTestCounts('3 passed, 1 failed in 0.42s'), { passed: 3, failed: 1 });
  });
  it('records a go-test FAIL verdict when no numeric counts', () => {
    const r = parseTestCounts('--- FAIL: TestFoo (0.00s)\nFAIL\texample.com/pkg\t0.012s');
    assert.strictEqual(r.failed, 1);
    assert.strictEqual(r.passed, 0);
    assert.strictEqual(r.verdict, 'fail');
  });
  it('records a go-test ok verdict when no numeric counts', () => {
    const r = parseTestCounts('ok  \texample.com/pkg\t0.008s');
    assert.strictEqual(r.passed, 1);
    assert.strictEqual(r.failed, 0);
    assert.strictEqual(r.verdict, 'pass');
  });
  it('returns null when no counts', () => {
    assert.strictEqual(parseTestCounts('nothing here'), null);
    assert.strictEqual(parseTestCounts(''), null);
    assert.strictEqual(parseTestCounts(null), null);
  });
  it('does not count compile-error prose as failing tests', () => {
    assert.strictEqual(parseTestCounts('2 modules failed to compile'), null);
    assert.strictEqual(parseTestCounts('Compilation failed with errors'), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: redactSecrets: transcript text must not leak credentials into ledgers
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: redactSecrets', () => {
  const { redactSecrets } = mod;

  it('redacts GitHub tokens', () => {
    const out = redactSecrets('export GITHUB_TOKEN=ghp_abcdefghij1234567890KLMNOP && npm test');
    assert.ok(!out.includes('ghp_abcdefghij'), out);
    assert.ok(out.includes('[redacted]'), out);
    assert.ok(out.includes('npm test'), out);
  });
  it('redacts sk- style API keys', () => {
    const out = redactSecrets('using key sk-ant-abcdefghijklmnop1234');
    assert.ok(!out.includes('sk-ant-abcdefghijklmnop1234'), out);
  });
  it('redacts key=value secrets', () => {
    const out = redactSecrets('login with token=supersecret123 now');
    assert.ok(!out.includes('supersecret123'), out);
    assert.ok(out.includes('token=[redacted]'), out);
  });
  it('redacts the credential after an auth scheme, not only the scheme', () => {
    const cases = [
      'Authorization: Bearer DEMO_PRIVATE_VALUE',
      'authorization: Basic DEMO_PRIVATE_VALUE',
      'Proxy-Authorization: Custom DEMO_PRIVATE_VALUE',
      'Authorization: DEMO_PRIVATE_VALUE',
      'curl -H "Authorization: Bearer DEMO_PRIVATE_VALUE" https://example.com',
      '{"Authorization": "Bearer DEMO_PRIVATE_VALUE"}',
      '{\\"Authorization\\": \\"Basic DEMO_PRIVATE_VALUE\\"}',
      'sent Bearer DEMO_PRIVATE_VALUE and got 401',
      'Authorization: [REDACTED] DEMO_PRIVATE_VALUE', // left by earlier versions
    ];
    for (const c of cases) {
      const out = redactSecrets(c);
      assert.ok(!out.includes('DEMO_PRIVATE_VALUE'), out);
      assert.ok(out.includes('[redacted]'), out);
    }
    assert.ok(redactSecrets(cases[4]).endsWith('https://example.com'));
  });
  it('redacts secrets given as flag values', () => {
    for (const [cmd, want] of [
      ['run --password foo', 'run --password [redacted]'],
      ['run --password=foo', 'run --password=[redacted]'],
      ['run --token foo && npm test', 'run --token [redacted] && npm test'],
      ['run --token=foo -v', 'run --token=[redacted] -v'],
      ['run --secret foo --api-key bar --api_key=baz', 'run --secret [redacted] --api-key [redacted] --api_key=[redacted]'],
      ['run --passwd foo --pwd bar --auth baz', 'run --passwd [redacted] --pwd [redacted] --auth [redacted]'],
      ['run -token foo -password=bar', 'run -token [redacted] -password=[redacted]'],
      ['run --db-password foo --client-secret=bar', 'run --db-password [redacted] --client-secret=[redacted]'],
      ['run --password "foo bar" -v', 'run --password [redacted] -v'],
      ["run --password='foo bar' -v", 'run --password=[redacted] -v'],
      ['run --password "foo ba', 'run --password [redacted]'], // cut off by the length limit
      ['login --password-stdin --token foo', 'login --password-stdin --token [redacted]'],
    ]) {
      assert.strictEqual(redactSecrets(cmd), want);
      assert.strictEqual(redactSecrets(want), want);
    }
  });
  it('drops what follows the marker of an earlier version, which may be the rest of the secret', () => {
    for (const [old, want] of [
      ['run --password=[REDACTED] DEMO_SECRET"', 'run --password=[redacted]'],
      ['run --password=[REDACTED] DEMO_SECRET" -v', 'run --password=[redacted]'],
      ['run --password=[REDACTED] DEMO_SECRET cut off here', 'run --password=[redacted]'],
      ['run --password [REDACTED] DEMO_SECRET\\"', 'run --password [redacted]'],
      ['PASSWORD=[REDACTED] DEMO_SECRET" npm test', 'PASSWORD=[redacted]'],
      ['{"token": [REDACTED] DEMO_SECRET"}', '{"token": [redacted]'],
    ]) assert.strictEqual(redactSecrets(old), want);
  });
  it('redacts a value to the end of the shell argument', () => {
    for (const name of ['--password ', '--password=', 'PASSWORD=']) {
      for (const value of [
        'first\\ DEMO_SECRET', 'first\\ second\\ DEMO_SECRET', '"first"DEMO_SECRET', 'first" DEMO_SECRET"',
        '"first "\'DEMO_SECRET last\'', '"first \\" DEMO_SECRET"', '\\"first DEMO_SECRET\\"', "'first DEMO_SECRET'",
      ]) {
        assert.strictEqual(redactSecrets(`run ${name}${value} -v`), `run ${name}[redacted] -v`);
      }
    }
  });
  it('redacts --authorization and other names that begin like --author', () => {
    for (const flag of ['--authorization', '--authority', '--author-token']) {
      assert.strictEqual(redactSecrets(`run ${flag} DEMO_SECRET -v`), `run ${flag} [redacted] -v`);
    }
  });
  it('redacts a bearer credential that begins like an ordinary word', () => {
    for (const value of ['auth_DEMO_SECRET', 'auth-DEMO_SECRET', 'auth.DEMO_SECRET', 'token_DEMO_SECRET', 'tokens/DEMO_SECRET', 'authDEMO_SECRET']) {
      assert.strictEqual(redactSecrets(`sent Bearer ${value} twice`), 'sent Bearer [redacted] twice');
    }
  });
  it('a second pass changes nothing, for every rule', () => {
    for (const [text, want] of [
      ['run --password=[REDACTED] DEMO"', 'run --password=[redacted]'],
      [`saw ghp_${'a'.repeat(20)} on staging`, 'saw [redacted] on staging'],
      [`saw github_pat_${'a'.repeat(20)} on staging`, 'saw [redacted] on staging'],
      [`saw sk-${'a'.repeat(20)} on staging`, 'saw [redacted] on staging'],
      [`saw xoxb-${'1'.repeat(12)} on staging`, 'saw [redacted] on staging'],
      ['saw AKIAIOSFODNN7EXAMPLE on staging', 'saw [redacted] on staging'],
      [`saw eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)} on staging`, 'saw [redacted] on staging'],
      ['Authorization: Bearer DEMO expired on staging', 'Authorization: [redacted] expired on staging'],
      ['Authorization: Basic DEMO expired on staging', 'Authorization: [redacted] expired on staging'],
      ['curl -H "Authorization: DEMO" expired on staging', 'curl -H "Authorization: [redacted]" expired on staging'],
      ['{\\"Authorization\\": \\"Basic DEMO\\"} expired on staging', '{\\"Authorization\\": \\"[redacted] expired on staging'],
      ['sent Bearer DEMO expired on staging', 'sent Bearer [redacted] expired on staging'],
      ['run --token DEMO expired on staging', 'run --token [redacted] expired on staging'],
      ['run --token=DEMO expired on staging', 'run --token=[redacted] expired on staging'],
      ['PASSWORD=DEMO expired on staging', 'PASSWORD=[redacted] expired on staging'],
      ['"token": "DEMO" expired on staging', '"token": [redacted] expired on staging'],
      ['Authorization: DEMO Bearer DEMO --token DEMO', 'Authorization: [redacted] [redacted] --token [redacted]'],
    ]) {
      const once = redactSecrets(text);
      assert.strictEqual(once, want);
      assert.strictEqual(redactSecrets(once), once);
    }
  });
  it('leaves flags that carry no secret alone', () => {
    for (const s of ['git log --author foo', 'git log --author=foo -v', 'npm test -- --grep foo --bail', 'the pre-auth check failed']) {
      assert.strictEqual(redactSecrets(s), s);
    }
  });
  it('redacts flags in long input in time that grows in step with it', () => {
    assertInStep(SCRIPT_PATH, (plugin, text) => { plugin.redactSecrets(text); }, [
      { id: 'flags', size: 20000, input: (size) => '--token'.repeat(size) },
      { id: 'open quotes', size: 10000, input: (size) => '--password "'.repeat(size) },
      { id: 'dashes', size: 100000, input: (size) => '-'.repeat(size) },
      { id: 'spaces after a flag', size: 100000, input: (size) => '--token' + ' '.repeat(size) },
      { id: 'backslashes', size: 100000, input: (size) => 'token=' + '\\'.repeat(size) },
      { id: 'escaped quotes', size: 10000, input: (size) => 'token=\\"'.repeat(size) },
      { id: 'spaces after a header', size: 100000, input: (size) => 'authorization: x' + ' '.repeat(size) },
    ]);
  });
  it('leaves prose about bearer tokens alone', () => {
    for (const s of ['Error: missing bearer token', 'bearer tokens, expired', 'use bearer authentication here', 'no bearer auth.']) {
      assert.strictEqual(redactSecrets(s), s);
    }
  });
  it('redacts JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N';
    assert.ok(!redactSecrets(`saw ${jwt} in logs`).includes(jwt));
  });
  it('redacts AWS access key ids', () => {
    assert.ok(!redactSecrets('creds AKIAIOSFODNN7EXAMPLE found').includes('AKIAIOSFODNN7EXAMPLE'));
  });
  it('leaves benign text untouched', () => {
    const s = 'ran npm test, 14 passing, refactored the auth module';
    assert.strictEqual(redactSecrets(s), s);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: redaction never shows what the first released rules hid. The rules below
// are a frozen copy of those: do not update them along with the plugin.
// ─────────────────────────────────────────────────────────────────────────────

const BASELINE_RES = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, // GitHub tokens
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic-style keys
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, // JWTs
  /((?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|authorization|bearer)["']?\s*[=:]\s*)["']?[^\s"']{6,}/gi,
];

function baselineRedact(text) {
  if (!text) return text;
  let out = text;
  for (const re of BASELINE_RES) {
    out = out.replace(re, (match, g1) => (typeof g1 === 'string' ? g1 + '[REDACTED]' : '[REDACTED]'));
  }
  return out;
}

// Seeded, so a failure can be repeated. Every secret value in a line is unique.
function lineGenerator(seed) {
  const rnd = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = (list) => list[rnd(list.length)];
  let count = 0;
  let secrets;
  const secret = () => {
    const v = pick(['Q', 'QxQ', 'Qlonger', 'Q_much-longer.value/x+']) + (count++).toString(36) + 'Z' + pick(['', '', '==']);
    secrets.push(v);
    return v;
  };
  const known = () => {
    const v = pick(['ghp_', 'sk-', 'xoxb-', 'github_pat_']) + 'A1b2C3d4E5f6G7h8' + (count++).toString(36);
    secrets.push(v);
    return v;
  };
  const names = ['token', 'password', 'secret', 'api_key', 'access_key', 'passwd', 'apikey', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'private_key', 'pwd', 'authorization', 'bearer'];
  const value = () => pick([
    secret, secret, known, () => `"${secret()}"`, () => `'${secret()}'`, () => `"${secret()} ${secret()}"`,
    () => `${secret()}\\ ${secret()}`, () => `"${secret()}"'${secret()} x'`, () => `\\"${secret()}\\"`,
  ])();
  const json = () => {
    const [q, colon, comma] = [pick(['"', '"', '\\"']), pick([':', ': ']), pick([',', ', '])];
    const fields = Array.from({ length: 2 + rnd(3) }, () => `${q}${pick([...names, 'user'])}${q}${colon}${q}${pick([secret, known])()}${q}`);
    return `{${fields.join(comma)}}`;
  };
  const part = () => pick([
    json, json, known,
    () => `--${pick(names)}${pick([' ', '='])}${value()}`,
    () => `-${pick(names)} ${value()}`,
    () => `${pick(names)}${pick(['=', ': ', ' = ', ':'])}${value()}`,
    () => `Authorization: ${pick(['Bearer ', 'Basic ', 'Custom ', ''])}${secret()}`,
    () => `-H "Authorization: ${pick(['Bearer ', 'Basic ', ''])}${secret()}"`,
    () => `-H '${pick(names)}: ${secret()}'`,
    () => `Bearer ${value()}`,
    () => `https://example.com/?token=${secret()}&secret=${secret()}`,
  ])();
  return () => {
    secrets = [];
    let text = pick(['', 'run ', 'Error: ', 'tests failing: npm test -- ']);
    for (let i = 1 + rnd(4); i > 0; i--) text += part() + pick([' ', ' ', ' ', '', ',', ' && npm test ', ' expired on staging ']);
    if (rnd(4) === 0) text = text.slice(0, 1 + rnd(text.length));
    return { text, secrets };
  };
}

describe('Unit: redaction against the first released rules', () => {
  const { redactSecrets } = mod;

  for (const name of ['password', 'secret', 'api_key', 'access_key', 'token']) {
    it(`masks ${name} as the field right after another secret`, () => {
      const out = redactSecrets(`{"token": "abc123","${name}": "DEMO_PASSWORD"}`);
      assert.ok(!out.includes('DEMO_PASSWORD'), out);
      assert.ok(!out.includes('abc123'), out);
      assert.strictEqual(redactSecrets(out), out);
    });
  }

  it('hides everything they hid, on the first and the second pass', () => {
    const next = lineGenerator(20261228);
    let compared = 0;
    for (let i = 0; i < 20000; i++) {
      const { text, secrets } = next();
      const before = baselineRedact(text);
      const once = redactSecrets(text);
      const twice = redactSecrets(once);
      for (const s of secrets) {
        if (!text.includes(s) || before.includes(s)) continue;
        compared++;
        assert.ok(!once.includes(s) && !twice.includes(s), JSON.stringify({ text, before, once, twice }));
      }
      // Stronger: every piece left visible was visible before, secret or not.
      for (const piece of once.split('[redacted]')) {
        assert.ok(before.includes(piece), JSON.stringify({ text, before, once, piece }));
      }
      assert.strictEqual(twice, once, text);
    }
    assert.ok(compared > 20000, `only ${compared} values compared`);
  });

  it('a new mask is not taken for the marker of an earlier version', () => {
    assert.strictEqual(
      redactSecrets('PASSWORD=DEMO_SECRET npm test -- --grep login'),
      'PASSWORD=[redacted] npm test -- --grep login'
    );
    assert.strictEqual(
      redactSecrets('PASSWORD=[REDACTED] DEMO_SECRET" npm test -- --grep login'),
      'PASSWORD=[redacted]'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: buildDigest: the core
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: buildDigest', () => {
  it('captures task summary from last assistant message', () => {
    const msgs = [
      userMsg('please refactor auth'),
      assistantText('Refactored the auth module and wired up sessions.'),
    ];
    const d = buildDigest(msgs, { session_id: 's1', cwd: '/home/me/myrepo' });
    assert.ok(d.task.includes('Refactored the auth module'));
    assert.strictEqual(d.repo, 'myrepo');
    assert.strictEqual(d.session_id, 's1');
  });

  it('falls back to first user prompt when no assistant text', () => {
    const d = buildDigest([userMsg('add a login page')], { session_id: 's2' });
    assert.ok(d.task.includes('add a login page'));
  });

  it('detects tests run with passing counts', () => {
    const msgs = [
      toolUse('Bash', { command: 'npm test' }),
      toolResult('14 passing\n0 failing'),
      assistantText('All green.'),
    ];
    const d = buildDigest(msgs, { session_id: 's3' });
    assert.strictEqual(d.tests.length, 1);
    assert.strictEqual(d.tests[0].passed, 14);
    assert.strictEqual(d.tests[0].failed, 0);
  });

  it('surfaces failing tests as blockers', () => {
    const msgs = [
      toolUse('Bash', { command: 'npm test' }),
      toolResult('3 passing\n2 failing', true),
    ];
    const d = buildDigest(msgs, { session_id: 's4' });
    assert.ok(d.blockers.some((b) => /tests failing/.test(b)), `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('surfaces a go-test FAIL (no numeric counts) as a failing-tests blocker', () => {
    const msgs = [
      toolUse('Bash', { command: 'go test ./...' }),
      toolResult('--- FAIL: TestThing (0.00s)\nFAIL\texample.com/pkg\t0.01s', true),
    ];
    const d = buildDigest(msgs, { session_id: 'sgo' });
    assert.strictEqual(d.tests.length, 1);
    assert.strictEqual(d.tests[0].failed, 1);
    assert.ok(d.blockers.some((b) => /tests failing/.test(b)), `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('extracts the PR number a create printed', () => {
    const d = buildDigest(call('c1', 'gh pr create --fill', 'https://github.com/acme/app/pull/412'), { session_id: 's5' });
    assert.deepStrictEqual(d.prs, ['#412']);
  });

  it('captures an unresolved error as a blocker', () => {
    const msgs = [
      toolUse('Bash', { command: 'node build.js' }),
      toolResult('Error: ENOENT missing config file', true),
    ];
    const d = buildDigest(msgs, { session_id: 's6' });
    assert.ok(d.blockers.some((b) => /ENOENT/.test(b)), `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('does NOT flag an error that was later resolved', () => {
    const msgs = [
      toolUse('Bash', { command: 'node build.js' }),
      toolResult('Error: build failed', true),
      toolUse('Bash', { command: 'node build.js' }),
      toolResult('build ok, output written'),
    ];
    const d = buildDigest(msgs, { session_id: 's7' });
    assert.strictEqual(d.blockers.length, 0, `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('handles empty transcript gracefully', () => {
    const d = buildDigest([], { session_id: 's8', cwd: '/x/y' });
    assert.strictEqual(d.task, '');
    assert.deepStrictEqual(d.tests, []);
    assert.deepStrictEqual(d.prs, []);
    assert.deepStrictEqual(d.blockers, []);
    assert.strictEqual(d.repo, 'y');
  });

  it('caps blockers at 5', () => {
    const msgs = [];
    for (let i = 0; i < 10; i++) {
      msgs.push(toolUse('Bash', { command: `cmd${i}` }));
      msgs.push(toolResult(`Error number ${i} occurred`, true));
    }
    const d = buildDigest(msgs, { session_id: 's9' });
    assert.ok(d.blockers.length <= 5, `got ${d.blockers.length}`);
  });

  it('pairs test results by tool_use_id when tool calls run in parallel', () => {
    const msgs = [
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tu_ls', name: 'Bash', input: { command: 'ls -la' } },
        { type: 'tool_use', id: 'tu_test', name: 'Bash', input: { command: 'npm test' } },
      ] } },
      // Results arrive out of order: ls result lands first.
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ls', content: 'total 0' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_test', content: '7 passing\n1 failing' }] } },
    ];
    const d = buildDigest(msgs, { session_id: 's10' });
    assert.strictEqual(d.tests.length, 1);
    assert.strictEqual(d.tests[0].passed, 7);
    assert.strictEqual(d.tests[0].failed, 1);
  });

  it('does NOT flag incidental "failed" prose in a clean tool result', () => {
    const msgs = [
      toolUse('Read', { file_path: '/docs/postmortem.md' }),
      toolResult('the deploy failed last week and we could not find the cause'),
    ];
    const d = buildDigest(msgs, { session_id: 's11' });
    assert.strictEqual(d.blockers.length, 0, `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('still flags a strong error signature even when is_error is false', () => {
    const msgs = [
      toolUse('Bash', { command: 'node run.js' }),
      toolResult("TypeError: cannot read properties of undefined (reading 'foo')"),
    ];
    const d = buildDigest(msgs, { session_id: 's12' });
    assert.strictEqual(d.blockers.length, 1, `blockers: ${JSON.stringify(d.blockers)}`);
  });

  it('redacts secrets from test commands and blocker snippets', () => {
    const token = 'ghp_' + 'a'.repeat(30);
    const msgs = [
      toolUse('Bash', { command: `GITHUB_TOKEN=${token} npm test` }),
      toolResult('1 failing', true),
      toolUse('Bash', { command: 'node deploy.js' }),
      toolResult('Error: auth rejected for token=abc123secretvalue', true),
    ];
    const d = buildDigest(msgs, { session_id: 's13' });
    const persisted = JSON.stringify(d);
    assert.ok(!persisted.includes(token), persisted);
    assert.ok(!persisted.includes('abc123secretvalue'), persisted);
    assert.ok(d.tests[0].command.includes('npm test'), d.tests[0].command);
  });

  it('redacts flag secrets from the task, test commands and blockers before they are stored', () => {
    const d = buildDigest([
      toolUse('Bash', { command: 'npm test -- --token DEMO_A --password=DEMO_B' }),
      toolResult('Error: login --password "DEMO_C DEMO_D" refused', true),
      assistantText('Ran the deploy with --api-key DEMO_E'),
    ], { session_id: 's15' });
    assert.strictEqual(d.tests[0].command, 'npm test -- --token [redacted] --password=[redacted]');
    assert.strictEqual(d.blockers.length, 2);
    assert.ok(!JSON.stringify(d).includes('DEMO_'), JSON.stringify(d));
  });

  // What a later run of a failed test does to the report: nothing, whatever it printed.
  it('keeps a failed test as a blocker, and in the totals, after a later pass', () => {
    const FAIL = 'Exit code 1\n\n  9 passing (12ms)\n  1 failing';
    const reports = {
      '  10 passing (12ms)': 'tests 19/20 (failing)',
      '9 passed, 1 error': 'tests 18/19 (failing)',
      '3 passed\n--- FAIL: TestLogin (0.00s)': 'tests 12/13 (failing)',
      'KeyboardInterrupt\n3 passed': 'tests 12/13 (failing)',
    };
    for (const [text, totals] of Object.entries(reports)) {
      const d = buildDigest([...call('f', 'npm test', FAIL, { error: true }), ...call('p', 'npm test', text)], { session_id: 'pin' });
      assert.ok(d.blockers.includes('tests failing: npm test (1 failed)'), text);
      assert.strictEqual(testSummary(d.tests), totals, text);
    }
    const six = ['a', 'b', 'c', 'd', 'e', 'f'];
    const d = buildDigest([
      ...six.flatMap((n) => call(`f${n}`, `jest ${n}`, FAIL, { error: true })),
      ...six.flatMap((n) => call(`p${n}`, `jest ${n}`, '  10 passing (12ms)')),
    ], { session_id: 'pin' });
    assert.deepStrictEqual(d.blockers, six.slice(0, 5).map((n) => `tests failing: jest ${n} (1 failed)`));
    assert.strictEqual(testSummary(d.tests), 'tests 114/120 (failing)');
  });

  it('makes no blocker of a stored log that was only read', () => {
    const d = buildDigest([
      ...call('c', 'cat fixtures/jest.log', 'not ok 1 - auth'), ...call('p', 'npm test', '  10 passing (12ms)'),
    ], { session_id: 'pin' });
    assert.deepStrictEqual(d.blockers, []);
  });

  it('records branch and diffstat from ctx', () => {
    const d = buildDigest([], { session_id: 's14', branch: 'feat/x', diffstat: '2 files changed' });
    assert.strictEqual(d.branch, 'feat/x');
    assert.strictEqual(d.diffstat, '2 files changed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: only pull requests this session created
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: PRs are listed only when a call created them', () => {
  const url = (n) => `https://github.com/acme/app/pull/${n}`;
  const prs = (...rows) => buildDigest(rows.flat(), { session_id: 'pr' }).prs;

  it('leaves out PRs that were listed, viewed or mentioned', () => {
    assert.deepStrictEqual(prs(
      call('l', 'gh pr list', `${url(1)}\n${url(2)}`),
      call('i', 'gh issue view 5', 'Follow-up to PR #977'),
      call('v', 'gh pr view 3', url(3)),
      userMsg(`look at ${url(4)}`),
      assistantText('Two pull requests are waiting for review, see PR #6.')
    ), []);
  });

  it('keeps what a create printed, in the order they are found', () => {
    assert.deepStrictEqual(prs(
      call('l', 'gh pr list', url(1)),
      call('a', 'gh pr create --title "x" --body "after PR #8"', `Creating pull request for x into main in acme/app\n\n${url(12)}`),
      call('b', '  gh pr new --fill', url(13)),
      assistantText('Opened both.')
    ), ['#12', '#13']);
  });

  it('accepts spaces and tabs between the words of the command', () => {
    for (const command of ['gh  pr create --fill', 'gh\tpr\tcreate', 'gh pr   new --fill', ' \tgh pr \t create']) {
      assert.deepStrictEqual(prs(call('x', command, url(31))), ['#31'], JSON.stringify(command));
    }
    assert.deepStrictEqual(prs(call('x', 'gh\npr create', url(31))), []);
  });

  it('without a record, trusts only one plain command', () => {
    const viewed = `${url(31)}\n{"url":"${url(12)}"}`;
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill && gh pr view 12 --json url', viewed)), []);
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill || gh pr view', url(12))), []);
    for (const rest of ['; ls', ' && ls', ' || true', ' | tee x', ' & ls', '\nls', ' > x', ' 2>&1', ' < x', ' --body "$(cat x)"', ' --body "`cat x`"', ' --body "a & b"']) {
      assert.deepStrictEqual(prs(call('x', 'gh pr create --fill' + rest, url(31))), [], rest);
    }
  });

  it('without a record, wants exactly one address in the output', () => {
    const other = 'https://github.com/acme/other/pull/31';
    for (const text of [`${url(31)}\n${url(32)}`, `${url(31)}\n${other}`, `${url(31)}\n${url(32)}/files`, `${url(31)}\nhttps://git.example.com/a/b/pull/4`, `${url(31)}a`, 'fix/pull/31', 'PR #31', '']) {
      assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', text), userMsg(url(31))), [], text);
    }
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', url(31), { details: { stdout: url(31), stderr: `already exists: ${url(31)}` } })), []);
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', url(31), { details: { stdout: url(31), stderr: url(32) } })), []);
  });

  it('takes no branch or path for an address, and one address printed twice for one', () => {
    for (const text of [`Creating pull request for fix/pull/12 into main in acme/app\n\n${url(31)}`, `/pull/12 pull/13 ${url(31)}`, `${url(31)}\n${url(31)}`]) {
      assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', text)), ['#31'], text);
    }
  });

  it('does not take a PR on another host for the GitHub PR with that number', () => {
    const elsewhere = 'https://git.example.com/a/b/pull/31';
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', elsewhere), userMsg(url(31))), []);
    assert.deepStrictEqual(prs(call('m', '', elsewhere, { name: 'mcp__github__create_pull_request', input: {} }), userMsg(url(31))), []);
  });

  it('keeps the rest of the digest when a create printed 150,000 fragments', () => {
    const rows = [
      ...call('f', 'npm test', '9 passing\n1 failing', { error: true }),
      ...call('x', 'gh pr create --fill', url(31), { details: { stdout: url(31), stderr: '/pull/1 '.repeat(150000) } }),
    ];
    const d = buildDigest(rows, { session_id: 'big' });
    assert.deepStrictEqual(d.blockers, ['tests failing: npm test (1 failed)']);
    assert.strictEqual(testSummary(d.tests), 'tests 9/10 (failing)');
    assert.deepStrictEqual(d.prs, []); // longer than what is read
  });

  it('reads long output in time that grows in step with it, without an error', () => {
    const long = {
      addresses: (size) => `${url(31)} `.repeat(size / 20),
      'starts of addresses': (size) => url(31) + ' https://'.repeat(size / 10),
      'a long host': (size) => 'https://' + 'a'.repeat(size),
      'joined addresses': (size) => 'https://a/'.repeat(size / 10),
      'a long number': (size) => 'https://github.com/a/b/pull/' + '1'.repeat(size),
      spaces: (size) => ' '.repeat(size),
    };
    const judge = (plugin, messages) => {
      const errors = [];
      plugin.buildDigest(messages, { onError: (e) => errors.push(String(e)) });
      return errors.join();
    };
    const routes = {
      'printed by gh': (text) => call('x', 'gh pr create --fill', url(31), { details: { stdout: url(31), stderr: text } }),
      'recorded by Claude Code': (text) => call('m', '', url(31), { name: 'mcp__github__create_pull_request', input: {}, details: { gitOperation: { pr: { action: 'created', url: text } } } }),
    };
    assertInStep(SCRIPT_PATH, judge, Object.entries(long).flatMap(([name, text]) => Object.entries(routes).map(([route, messages]) =>
      ({ id: `${name} ${route}`, size: 120000, input: (size) => messages(text(size)), verdict: '' }))));
  });

  describe('an error while the list is built', () => {
    const rows = () => [
      ...call('f', 'npm test', '9 passing\n1 failing', { error: true }),
      ...call('x', 'gh pr create --fill', url(31)),
      assistantText('Opened the pull request.'),
    ];
    // Only the list step reads this field, so only that step fails.
    const breakList = (row) => Object.defineProperty(row, 'toolUseResult', { get() { throw new RangeError('secret text'); } });

    it('leaves the list empty and everything else as it was', () => {
      const good = buildDigest(rows(), { session_id: 'e', cwd: '/work/api' });
      const broken = rows();
      broken.forEach(breakList);
      const errors = [];
      const d = buildDigest(broken, { session_id: 'e', cwd: '/work/api', onError: (e) => errors.push(e) });
      assert.deepStrictEqual(good.prs, ['#31']);
      assert.deepStrictEqual({ ...d, updated_at: 0 }, { ...good, prs: [], updated_at: 0 });
      assert.strictEqual(renderResumeContext([d]), renderResumeContext([good]));
      assert.deepStrictEqual(errors, ['PR list not built']);
      assert.deepStrictEqual(buildDigest(broken, {}).prs, []);
    });

    it('still saves the session, with one fixed line in the log', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-prlist-'));
      const saved = { HOME: process.env.HOME, parse: JSON.parse };
      try {
        const tp = path.join(home, 'transcript.jsonl');
        fs.writeFileSync(tp, rows().map((m) => JSON.stringify(m)).join('\n') + '\n');
        process.env.HOME = home;
        JSON.parse = (text) => {
          const row = saved.parse(text);
          return row && row.message ? breakList(row) : row;
        };
        mod.handleStopOrEnd({ hook_event_name: 'Stop', session_id: 'e', cwd: home, transcript_path: tp });
        JSON.parse = saved.parse;
        const [row] = mod.readLedger();
        assert.deepStrictEqual(row.blockers, ['tests failing: npm test (1 failed)']);
        assert.deepStrictEqual(row.prs, []);
        const logs = path.join(home, '.claude', 'hooks-logs');
        const lines = fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), 'utf-8').trim().split('\n')).map((l) => JSON.parse(l));
        assert.deepStrictEqual(lines.filter((l) => l.level === 'ERROR').map((l) => l.error), ['PR list not built']);
        assert.ok(!JSON.stringify(lines).includes('secret text'));
      } finally {
        JSON.parse = saved.parse;
        process.env.HOME = saved.HOME;
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  it('gives the same answer whatever the order of repeated rows', () => {
    const [use, result] = call('x', 'gh pr create --fill', url(31));
    const copy = { type: 'api-request-blob', message: result.message };
    assert.deepStrictEqual(prs([use, result, copy]), ['#31']);
    assert.deepStrictEqual(prs([use, copy, result]), ['#31']);
    const others = [
      { ...result, toolUseResult: { stdout: url(31), stderr: 'already exists' } },
      { ...result, toolUseResult: { interrupted: true } },
      { ...result, toolUseResult: { gitOperation: { pr: { action: 'edited', number: 31 } } } },
      call('x', '', url(32))[1],
      call('x', '', url(31), { error: true })[1],
    ];
    for (const other of others) {
      assert.deepStrictEqual(prs([use, result, other]), [], JSON.stringify(other));
      assert.deepStrictEqual(prs([use, other, result]), [], JSON.stringify(other));
    }
  });

  it('gives no credit for a create that did not succeed', () => {
    const exists = `a pull request for branch "x" into branch "main" already exists:\n${url(31)}`;
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', `Exit code 1\n${exists}`, { error: true })), []);
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', exists)), []);
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', url(31), { error: null })), []);
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', url(31), { details: { interrupted: true } })), []);
  });

  it('takes the PR from the fields an MCP create returned, not from its text', () => {
    const name = 'mcp__github__create_pull_request';
    const mcp = (text, opts = {}) => prs(call('m', '', text, { name, input: { title: 'x' }, ...opts }));
    const body = `Follow-up to ${url(7)} and PR #8`;
    assert.deepStrictEqual(mcp(JSON.stringify({ number: 21, html_url: url(21), body })), ['#21']);
    assert.deepStrictEqual(mcp(JSON.stringify({ id: '9', url: url(21), body })), ['#21']);
    assert.deepStrictEqual(mcp([{ type: 'text', text: 'Created.' }, { type: 'text', text: JSON.stringify({ url: url(21), body }) }]), ['#21']);
    assert.deepStrictEqual(mcp(url(21)), ['#21']);
    assert.deepStrictEqual(mcp([{ type: 'text', text: `${url(21)}\n` }]), ['#21']);
    for (const text of [`Created ${url(21)}`, `${url(21)} ${url(22)}`, `${url(21)}/files`, 'PR #21', JSON.stringify({ number: 22, html_url: url(21) })]) {
      assert.deepStrictEqual(mcp(text), [], text);
    }
    assert.deepStrictEqual(mcp(body), []);
    assert.deepStrictEqual(mcp(JSON.stringify({ body })), []);
    assert.deepStrictEqual(mcp(JSON.stringify([url(21)])), []);
    assert.deepStrictEqual(mcp(JSON.stringify({ number: 21, html_url: url(21) }), { error: true }), []);
    const [use, result] = call('m', '', `Created. ${url(21)}. ${body}`, { name, input: { title: 'x' } });
    assert.deepStrictEqual(prs([use, { ...result, mcpMeta: { structuredContent: { number: 21, html_url: url(21), body } } }]), ['#21']);
  });

  it('keeps what a GitHub MCP create tool returned', () => {
    for (const name of ['mcp__github__create_pull_request', 'mcp__plugin_github_github__create_pull_request', 'mcp__my-github__create_pull_request']) {
      assert.deepStrictEqual(prs(call('m', '', `{"url":"${url(21)}"}`, { name, input: { title: 'x' } })), ['#21'], name);
    }
    for (const name of ['mcp__github__list_pull_requests', 'mcp__github__pull_request_read', 'mcp__preview__create_pull_request']) {
      assert.deepStrictEqual(prs(call('m', '', url(21), { name, input: {} })), [], name);
    }
  });

  describe('the record Claude Code keeps of a created PR', () => {
    const CHAINED = 'cd app && gh pr create --fill';
    const recorded = (gitOperation, { command = CHAINED, text = url(31) } = {}) =>
      prs(call('x', command, text, { details: { stdout: text, gitOperation } }));

    it('keeps the PR of a create anywhere in the command line, and only that one', () => {
      const both = { text: `${url(31)}\n${url(32)}` };
      assert.deepStrictEqual(recorded({ pr: { action: 'created', number: 31, url: url(31) } }, both), ['#31']);
      assert.deepStrictEqual(recorded({ pr: { action: 'created', number: 31 } }, both), ['#31']);
      assert.deepStrictEqual(recorded({ pr: { action: 'created', url: url(31) } }, both), ['#31']);
      assert.deepStrictEqual(recorded({ push: { branch: 'x' }, pr: { action: 'created', number: 31 } }, both), ['#31']);
    });

    it('adds no PR that appears nowhere else in the session', () => {
      assert.deepStrictEqual(recorded({ pr: { action: 'created', number: 99, url: url(99) } }), []);
    });

    it('drops the PR when the record is absent', () => {
      assert.deepStrictEqual(prs(call('x', CHAINED, url(31))), []);
      assert.deepStrictEqual(recorded(undefined), []);
      assert.deepStrictEqual(recorded({ push: { branch: 'x' } }), []);
    });

    it('drops the PR when the action is not exactly "created"', () => {
      for (const action of ['edited', 'merged', 'closed', 'commented', 'ready', 'Created', 'created ', '', null, true, ['created'], undefined]) {
        assert.deepStrictEqual(recorded({ pr: { action, number: 31, url: url(31) } }), [], String(action));
      }
    });

    it('reads a malformed record as no record', () => {
      const broken = [null, 1, 'created', true, [], {}, { pr: null }, { pr: 'created' }, { pr: 31 }, { pr: [] }, { pr: {} },
        { pr: { action: 'created' } },
        ...['31', 31.5, null, {}, [31], true].map((number) => ({ pr: { action: 'created', number } })),
        ...[31, null, {}, [url(31)], '', 'pull/31', 'https://example.com/pull/31'].map((u) => ({ pr: { action: 'created', url: u } }))];
      for (const gitOperation of broken) assert.deepStrictEqual(recorded(gitOperation), [], JSON.stringify(gitOperation));
      for (const details of [null, 1, 'gitOperation', [], { gitOperation: 0 }]) {
        assert.deepStrictEqual(prs(call('x', CHAINED, url(31), { details })), [], JSON.stringify(details));
      }
    });

    it('still lists a plain gh pr create without a usable record', () => {
      for (const gitOperation of [undefined, null, { pr: 'x' }, { pr: { action: 'created' } }, { push: { branch: 'x' } }]) {
        assert.deepStrictEqual(recorded(gitOperation, { command: 'gh pr create --fill' }), ['#31'], JSON.stringify(gitOperation));
      }
    });

    it('lets the record alone decide when there is one', () => {
      const both = { command: 'gh pr create --fill', text: url(31) };
      assert.deepStrictEqual(recorded({ pr: { action: 'created', number: 31, url: url(31) } }, both), ['#31']);
      assert.deepStrictEqual(recorded({ pr: { action: 'edited', number: 31, url: url(31) } }, both), []);
    });
  });

  it('takes no command apart', () => {
    for (const command of ['git push && gh pr create --fill', 'cd app; gh pr create', 'echo gh pr create', 'gh pr create-later', '# gh pr create\ngh pr list']) {
      assert.deepStrictEqual(prs(call('x', command, url(31))), [], command);
    }
    assert.deepStrictEqual(prs(call('x', 'gh pr create --fill', url(31), { name: 'mcp__preview__run' })), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: dates: local calendar days, timezone-safe arithmetic
// ─────────────────────────────────────────────────────────────────────────────

function nodeEval(expr, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', expr], { env: { ...process.env, ...env } });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('close', () => resolve(stdout.trim()));
    child.on('error', reject);
  });
}

describe('Unit: today() / shiftDate: local time, not UTC', () => {
  const expr = (iso) =>
    `const m=require(${JSON.stringify(SCRIPT_PATH)});process.stdout.write(m.today(new Date('${iso}')))`;

  it('files an evening session under the LOCAL date east of UTC', async () => {
    // 20:00 UTC on Jun 18 is already Jun 19 at UTC+14.
    const out = await nodeEval(expr('2026-06-18T20:00:00Z'), { TZ: 'Etc/GMT-14' });
    assert.strictEqual(out, '2026-06-19');
  });

  it('files an early-UTC session under the LOCAL date west of UTC', async () => {
    // 05:00 UTC on Jun 19 is still Jun 18 at UTC-10.
    const out = await nodeEval(expr('2026-06-19T05:00:00Z'), { TZ: 'Etc/GMT+10' });
    assert.strictEqual(out, '2026-06-18');
  });

  it('shiftDate crosses month and year boundaries', () => {
    assert.strictEqual(mod.shiftDate('2026-03-01', -1), '2026-02-28');
    assert.strictEqual(mod.shiftDate('2026-01-01', -1), '2025-12-31');
    assert.strictEqual(mod.shiftDate('2026-06-15', -3), '2026-06-12');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: rendering
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: testSummary', () => {
  it('summarizes pass counts', () => {
    assert.strictEqual(testSummary([{ passed: 14, failed: 0, exitError: false }]), 'tests 14/14');
  });
  it('marks failing', () => {
    assert.ok(/failing/.test(testSummary([{ passed: 3, failed: 2, exitError: false }])));
  });
  it('empty for no tests', () => {
    assert.strictEqual(testSummary([]), '');
  });
});

describe('Unit: summarizeDay / renderCard / renderSlack', () => {
  const rows = [
    { repo: 'app', task: 'shipped auth refactor', prs: ['#412'], blockers: [], tests: [{ passed: 14, failed: 0 }] },
    { repo: 'payments', task: 'debugged CI', prs: [], blockers: ['flaky CI in payments'], tests: [] },
  ];

  it('groups by repo', () => {
    const s = summarizeDay(rows);
    assert.strictEqual(s.length, 2);
    const payments = s.find((x) => x.repo === 'payments');
    assert.ok(payments.blockers.includes('flaky CI in payments'));
  });

  it('renderCard includes repos, PR and blocker', () => {
    const card = renderCard(rows, '2026-06-18');
    assert.ok(card.includes('2026-06-18'));
    assert.ok(card.includes('app'));
    assert.ok(card.includes('#412'));
    assert.ok(card.includes('flaky CI in payments'));
    assert.ok(card.includes('STANDUP'));
  });

  it('renderCard handles empty day', () => {
    const card = renderCard([], '2026-06-18');
    assert.ok(card.includes('no sessions'));
  });

  it('renderSlack produces mrkdwn with blockers section', () => {
    const s = renderSlack(rows, '2026-06-18');
    assert.ok(s.includes('*Standup'));
    assert.ok(s.includes('*Blocked:*'));
    assert.ok(s.includes('flaky CI'));
  });

  it('renderResumeContext lists blockers', () => {
    const ctx = renderResumeContext(rows);
    assert.ok(ctx.includes('flaky CI in payments'));
    assert.ok(/Unresolved blockers/.test(ctx));
  });

  it('renderResumeContext empty when no blockers', () => {
    const ctx = renderResumeContext([{ repo: 'app', task: 't', prs: [], blockers: [], tests: [] }]);
    assert.strictEqual(ctx, '');
  });

  it('renderResumeContext caps injection at 8 blockers with a "more" marker', () => {
    const blockers = Array.from({ length: 20 }, (_, i) => `blocker number ${i}`);
    const ctx = renderResumeContext([{ repo: 'app', task: 't', prs: [], blockers, tests: [] }]);
    const bullets = ctx.split('\n').filter((l) => l.startsWith('- ')).length;
    assert.ok(bullets <= 9, ctx); // 8 blockers + 1 "more" line
    assert.ok(/and 12 more/.test(ctx), ctx);
    assert.ok(!ctx.includes('blocker number 19'), ctx);
  });

  it('renderCard surfaces diffstat', () => {
    const card = renderCard(
      [{ repo: 'app', task: 'work', prs: [], blockers: [], tests: [], diffstat: '3 files changed, 42 insertions(+)' }],
      '2026-06-18'
    );
    assert.ok(card.includes('3 files changed'), card);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Ledger tests with a temp HOME (hermetic)
// ─────────────────────────────────────────────────────────────────────────────

describe('Ledger: upsert/read with temp HOME', () => {
  let tmpHome;
  let origHome;

  before(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-ledger-'));
    origHome = process.env.HOME;
    process.env.HOME = tmpHome;
  });
  after(() => {
    process.env.HOME = origHome;
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  });

  it('upserts by session_id (latest wins)', () => {
    const date = '2026-06-18';
    mod.upsertLedger({ session_id: 'A', repo: 'app', task: 'v1', prs: [], blockers: [], tests: [] }, date);
    mod.upsertLedger({ session_id: 'B', repo: 'pay', task: 'x', prs: [], blockers: [], tests: [] }, date);
    mod.upsertLedger({ session_id: 'A', repo: 'app', task: 'v2', prs: [], blockers: [], tests: [] }, date);
    const rows = mod.readLedger(date);
    assert.strictEqual(rows.length, 2);
    const a = rows.find((r) => r.session_id === 'A');
    assert.strictEqual(a.task, 'v2');
  });

  it('readLedger returns [] for missing date', () => {
    assert.deepStrictEqual(mod.readLedger('1999-01-01'), []);
  });

  it('findPreviousLedgerDate finds the written day', () => {
    const prev = mod.findPreviousLedgerDate('2026-06-19', 7);
    assert.strictEqual(prev, '2026-06-18');
  });

  it('is append-only on disk: upserts never rewrite (no lost-update window)', () => {
    const date = '2026-06-20';
    mod.upsertLedger({ session_id: 'A', task: 'v1' }, date);
    mod.upsertLedger({ session_id: 'B', task: 'x' }, date);
    mod.upsertLedger({ session_id: 'A', task: 'v2' }, date);
    const rawLines = fs.readFileSync(mod.ledgerPath(date), 'utf-8').trim().split('\n');
    assert.strictEqual(rawLines.length, 3, 'every upsert must append a snapshot line');
    const rows = mod.readLedger(date);
    assert.strictEqual(rows.length, 2, 'read dedupes by session_id');
    assert.strictEqual(rows.find((r) => r.session_id === 'A').task, 'v2', 'last write wins');
  });

  it('tolerates a torn/partial trailing line (concurrent write in flight)', () => {
    const date = '2026-06-21';
    mod.upsertLedger({ session_id: 'A', task: 'ok' }, date);
    fs.appendFileSync(mod.ledgerPath(date), '{"session_id":"B","task":"tru'); // torn write
    const rows = mod.readLedger(date);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].session_id, 'A');
  });

  it('Monday pulls Friday across the weekend gap', () => {
    // 2026-06-12 is a Friday; 2026-06-15 the following Monday.
    mod.upsertLedger({ session_id: 'fri', task: 'friday work' }, '2026-06-12');
    assert.strictEqual(mod.findPreviousLedgerDate('2026-06-15', 7), '2026-06-12');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: spawn the script with temp HOME
// ─────────────────────────────────────────────────────────────────────────────

function hasGit() {
  try {
    require('node:child_process').execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runHook(payload, extraArgs = [], home, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [...nodeArgs, SCRIPT_PATH, ...extraArgs], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', reject);
    if (payload !== null) child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    child.stdin.end();
  });
}

// Code that fixes the time of a hook at 09:00 on the given day.
const clockAt = (day) => `const D = Date; globalThis.Date = class extends D {
  constructor(...a) { if (a.length) super(...a); else super('${day}T09:00:00'); } };`;

describe('Integration: spawn with temp HOME', () => {
  let tmpHome;
  before(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-int-')); });
  after(() => { try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

  it('Stop event persists a digest and prints {}', async () => {
    // Write a fake transcript.
    const tp = path.join(tmpHome, 'transcript.jsonl');
    const lines = [
      userMsg('refactor the login flow'),
      toolUse('Bash', { command: 'npm test' }),
      toolResult('14 passing\n0 failing'),
      ...call('c1', 'gh pr create --fill', 'https://github.com/acme/app/pull/412'),
      assistantText('Login flow refactored, opened https://github.com/acme/app/pull/412'),
    ].map((m) => JSON.stringify(m));
    fs.writeFileSync(tp, lines.join('\n') + '\n');

    const { code, stdout } = await runHook({
      hook_event_name: 'Stop',
      session_id: 'sess-int-1',
      cwd: '/work/acme-app',
      transcript_path: tp,
    }, [], tmpHome);

    assert.strictEqual(code, 0);
    assert.deepStrictEqual(JSON.parse(stdout.trim()), {});

    // Ledger file should now exist and contain our session.
    const dir = path.join(tmpHome, '.claude', 'standup');
    const files = fs.readdirSync(dir);
    assert.ok(files.length >= 1);
    const content = fs.readFileSync(path.join(dir, files[0]), 'utf-8');
    const row = JSON.parse(content.trim().split('\n')[0]);
    assert.strictEqual(row.session_id, 'sess-int-1');
    assert.strictEqual(row.repo, 'acme-app');
    assert.ok(row.prs.includes('#412'));
    assert.strictEqual(row.tests[0].passed, 14);
  });

  // The two examples of issue 190, from the transcript to the next day's session.
  // The fixed test is still a blocker, on purpose: see the README.
  const issue190 = {
    'a test that failed and was fixed stays a blocker': {
      rows: [
        ...call('t1', 'npm test', 'Exit code 1\n\n  9 passing (12ms)\n  1 failing', { error: true }),
        ...call('t2', "echo '// fixed' > a.js", ''),
        ...call('t3', 'npm test', '  10 passing (12ms)'),
        assistantText('Fixed the bug, all 10 tests pass now.'),
      ],
      line: '  • [api] Fixed the bug, all 10 tests pass now.: tests 19/20 (failing)',
      blocker: 'tests failing: npm test (1 failed)',
    },
    'PRs that were only read': {
      rows: [
        ...call('g1', 'gh pr list', 'https://github.com/acme/api/pull/1\nhttps://github.com/acme/api/pull/2'),
        ...call('g2', 'gh issue view 5', 'See PR #977'),
        assistantText('Two pull requests are waiting for review.'),
      ],
      line: '  • [api] Two pull requests are waiting for review.',
    },
  };
  for (const [name, { rows, line, blocker }] of Object.entries(issue190)) {
    it(`card and next-day context: ${name}`, async () => {
      const home = fs.mkdtempSync(path.join(tmpHome, 'issue-'));
      const tp = path.join(home, 'transcript.jsonl');
      fs.writeFileSync(tp, rows.map((m) => JSON.stringify(m)).join('\n') + '\n');
      await runHook({ hook_event_name: 'SessionEnd', session_id: 'i190', cwd: '/work/api', transcript_path: tp }, [], home);

      // Files the row under the day before, as if the session had been yesterday.
      const dir = path.join(home, '.claude', 'standup');
      const [file] = fs.readdirSync(dir);
      fs.renameSync(path.join(dir, file), path.join(dir, `${mod.shiftDate(mod.today(), -1)}.jsonl`));
      const { stdout } = await runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'next' }, [], home);
      const out = JSON.parse(stdout);
      const card = out.systemMessage.split('\n');
      assert.ok(card.includes(line), out.systemMessage);
      if (blocker) {
        assert.ok(card.includes(`  ⚠ [api] ${blocker}`), out.systemMessage);
        assert.ok(out.hookSpecificOutput.additionalContext.includes(`- [api] ${blocker}`), stdout);
      } else {
        assert.ok(card.includes('Blocked on: nothing 🎉'), out.systemMessage);
        assert.strictEqual(out.hookSpecificOutput, undefined);
      }
    });
  }

  it('SessionStart injects yesterday blockers via additionalContext', async () => {
    // Seed a prior-day ledger with a blocker.
    const dir = path.join(tmpHome, '.claude', 'standup');
    fs.mkdirSync(dir, { recursive: true });
    const y = mod.today(new Date(Date.now() - 86400000));
    fs.writeFileSync(
      path.join(dir, `${y}.jsonl`),
      JSON.stringify({ session_id: 'z', repo: 'payments', task: 'debug CI', prs: [], blockers: ['flaky CI in payments'], tests: [] }) + '\n'
    );

    const { code, stdout } = await runHook({
      hook_event_name: 'SessionStart',
      session_id: 'start-1',
      source: 'startup',
    }, [], tmpHome);

    assert.strictEqual(code, 0);
    const out = JSON.parse(stdout.trim());
    assert.strictEqual(out.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(out.hookSpecificOutput?.additionalContext.includes('flaky CI in payments'));
  });

  it('SessionStart with no prior ledger is a no-op', async () => {
    const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-fresh-'));
    try {
      const { code, stdout } = await runHook({
        hook_event_name: 'SessionStart',
        session_id: 'start-2',
      }, [], freshHome);
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(JSON.parse(stdout.trim()), {});
    } finally {
      fs.rmSync(freshHome, { recursive: true, force: true });
    }
  });

  describe('SessionStart output, pinned', () => {
    const START = { hook_event_name: 'SessionStart', session_id: 'start-pin', source: 'startup' };
    const day = '2026-06-18';
    const prev = '2026-06-17';
    const RealDate = Date;
    // Every spawned hook sees 09:00 on `day`, so a run over midnight changes nothing.
    const CLOCK = clockAt(day);
    const CARD_TOP = [
      '',
      '┌─────────────────────────────────────────────────────────┐',
      `│  📋 STANDUP · ${prev}${' '.repeat(32)}│`,
      '└─────────────────────────────────────────────────────────┘',
      'Yesterday:',
      '  • [payments] debug CI: PR #7: tests 3/3',
    ];
    const CLEAN_CARD = [...CARD_TOP, 'Blocked on: nothing 🎉'].join('\n');
    const BLOCKED_CARD = [...CARD_TOP, 'Blocked on:', '  ⚠ [payments] flaky CI'].join('\n');
    const INJECTED = {
      hookEventName: 'SessionStart',
      additionalContext: [
        'Unresolved blockers / open threads from your last standup session(s):',
        '- [payments] flaky CI',
        'If any of these are still relevant to the current work, consider resuming them.',
      ].join('\n'),
    };

    let home;
    let clock;
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-start-'));
      clock = path.join(home, 'clock.js');
      fs.writeFileSync(clock, CLOCK);
      process.env.HOME = process.env.USERPROFILE = home; // for the in-process cases
    });
    afterEach(() => {
      globalThis.Date = RealDate;
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      fs.rmSync(home, { recursive: true, force: true });
    });

    const inStandup = (name) => path.join(home, '.claude', 'standup', name);
    function seedRaw(date, text) {
      fs.mkdirSync(path.dirname(inStandup('x')), { recursive: true });
      fs.writeFileSync(inStandup(`${date}.jsonl`), text);
    }
    function seed(date, blockers, task = 'debug CI') {
      const row = { session_id: 'p', repo: 'payments', task, prs: ['#7'], blockers, tests: [{ passed: 3, failed: 0 }] };
      seedRaw(date, JSON.stringify(row) + '\n');
    }
    async function start() {
      const { code, stdout, stderr } = await runHook(START, [], home, ['--require', clock]);
      assert.strictEqual(code, 0);
      assert.strictEqual(stderr, '');
      return JSON.parse(stdout);
    }

    it('first session of the day with blockers: card for the user, blockers for the model', async () => {
      seed(prev, ['flaky CI']);
      assert.deepStrictEqual(await start(), { systemMessage: BLOCKED_CARD, hookSpecificOutput: INJECTED });
    });

    it('first session of the day without blockers: the card alone', async () => {
      seed(prev, []);
      assert.deepStrictEqual(await start(), { systemMessage: CLEAN_CARD });
    });

    it('later session the same day with blockers: blockers only, even if no session finished a turn', async () => {
      seed(prev, ['flaky CI']);
      await start();
      assert.deepStrictEqual(await start(), { hookSpecificOutput: INJECTED });
    });

    it('later session the same day without blockers: {}', async () => {
      seed(prev, []);
      await start();
      assert.deepStrictEqual(await start(), {});
    });

    it('no ledger: {} and nothing is claimed', async () => {
      assert.deepStrictEqual(await start(), {});
      assert.ok(!fs.existsSync(path.join(home, '.claude', 'standup')));
    });

    it('work past midnight does not use up the morning card', async () => {
      seed(prev, []);
      seed(day, []);
      assert.deepStrictEqual(await start(), { systemMessage: CLEAN_CARD });
    });

    it('sessions starting together show one card', async () => {
      seed(prev, []);
      const outs = await Promise.all(Array.from({ length: 6 }, start));
      assert.strictEqual(outs.filter((o) => o.systemMessage).length, 1);
    });

    it('credentials in an existing ledger are not shown or injected', async () => {
      seed(prev, [
        'Error: Authorization: Bearer DEMO_PRIVATE_VALUE',
        'Error: Authorization: [REDACTED] DEMO_PRIVATE_VALUE',
        'tests failing: curl -H "Authorization: Bearer DEMO_PRIVATE_VALUE" && npm test',
      ], 'sent Bearer DEMO_PRIVATE_VALUE to staging');
      const out = await start();
      assert.ok(out.systemMessage.includes('sent Bearer [redacted] to staging'), out.systemMessage);
      assert.ok(out.systemMessage.includes('tests failing: curl'), out.systemMessage);
      assert.ok(!JSON.stringify(out).includes('DEMO_PRIVATE_VALUE'), JSON.stringify(out));
    });

    it('the rest of a half redacted secret in an existing ledger is not shown or injected', async () => {
      seed(prev, ['Error: login --password=[REDACTED] DEMO_SECRET" refused'], 'Ran login --password=[REDACTED] DEMO_SECRET"');
      const out = await start();
      assert.ok(out.systemMessage.includes('• [payments] Ran login --password=[redacted]: PR #7'), out.systemMessage);
      assert.ok(out.hookSpecificOutput.additionalContext.includes('- [payments] Error: login --password=[redacted]\n'));
      assert.ok(!JSON.stringify(out).includes('DEMO_SECRET'), JSON.stringify(out));
    });

    it('flag secrets in an existing ledger are not shown or injected', async () => {
      seed(prev, [
        'tests failing: npm test -- --token DEMO_A (2 failed)',
        'Error: login --password=DEMO_B refused',
      ], 'Ran the deploy with --api-key DEMO_C');
      const out = await start();
      assert.ok(out.systemMessage.includes('Ran the deploy with --api-key [redacted]'), out.systemMessage);
      for (const text of [out.systemMessage, out.hookSpecificOutput.additionalContext]) {
        assert.ok(text.includes('npm test -- --token [redacted] (2 failed)'), text);
        assert.ok(text.includes('login --password=[redacted] refused'), text);
        assert.ok(!text.includes('DEMO_'), text);
      }
    });

    for (const [what, text] of [['truncated', '{"session_id":"p","repo":"pay'], ['malformed', 'not json\n[]\n{}\n7\n'], ['empty', '']]) {
      it(`no usable rows (${what} ledger): no card, day unclaimed`, async () => {
        seedRaw(prev, text);
        assert.deepStrictEqual(await start(), {});
        seed(prev, []);
        assert.deepStrictEqual(await start(), { systemMessage: CLEAN_CARD });
      });
    }

    it('a failed ledger read leaves the day unclaimed', async () => {
      fs.mkdirSync(inStandup(`${prev}.jsonl`), { recursive: true }); // reading a directory throws
      assert.deepStrictEqual(await start(), {});
      fs.rmdirSync(inStandup(`${prev}.jsonl`));
      seed(prev, []);
      assert.deepStrictEqual(await start(), { systemMessage: CLEAN_CARD });
    });

    it('a start that crosses midnight claims the day it began on', () => {
      seed(prev, []);
      let reads = 0;
      globalThis.Date = class extends RealDate {
        constructor(...a) {
          if (a.length) super(...a);
          else super(reads++ ? '2026-06-19T00:00:00' : `${day}T23:59:59`);
        }
      };
      assert.deepStrictEqual(JSON.parse(mod.handleSessionStart(START)), { systemMessage: CLEAN_CARD });
      assert.ok(fs.existsSync(inStandup(`${day}.card`)));
      assert.ok(!fs.existsSync(inStandup('2026-06-19.card')));
    });

    it('a marker that cannot be created: card on every start, failure logged', (t) => {
      seed(mod.shiftDate(mod.today(), -1), []);
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
        if (String(file).endsWith('.card')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return write(file, ...rest);
      });
      for (let i = 0; i < 2; i++) assert.ok(JSON.parse(mod.handleSessionStart(START)).systemMessage);
      const logs = path.join(home, '.claude', 'hooks-logs');
      const lines = fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), 'utf-8').trim().split('\n'));
      const failures = lines.map((l) => JSON.parse(l)).filter((l) => l.level === 'ERROR');
      assert.strictEqual(failures.length, 2);
      assert.match(failures[0].error, /card marker not created: EACCES/);
    });

    it('a card marker is not read as a ledger day', async () => {
      seed('2026-06-15', []);
      fs.writeFileSync(inStandup(`${prev}.card`), '');
      const out = await start();
      assert.ok(out.systemMessage.includes('2026-06-15'), out.systemMessage);
    });
  });

  it('--card CLI renders a standup card from the ledger', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-card-'));
    try {
      const dir = path.join(home, '.claude', 'standup');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '2026-06-18.jsonl'),
        JSON.stringify({ session_id: 'q', repo: 'app', task: 'shipped auth', prs: ['#412'], blockers: [], tests: [{ passed: 14, failed: 0 }] }) + '\n'
      );
      const { code, stdout } = await runHook(null, ['--card', '2026-06-18'], home);
      assert.strictEqual(code, 0);
      assert.ok(stdout.includes('STANDUP'));
      assert.ok(stdout.includes('#412'));
      assert.ok(stdout.includes('app'));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('returns {} for malformed JSON input', async () => {
    const { code, stdout } = await runHook('not json at all', [], tmpHome);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(JSON.parse(stdout.trim()), {});
  });

  it('returns {} for empty input', async () => {
    const { code, stdout } = await runHook('', [], tmpHome);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(JSON.parse(stdout.trim()), {});
  });

  it('returns {} for unregistered event', async () => {
    const { code, stdout } = await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }, [], tmpHome);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(JSON.parse(stdout.trim()), {});
  });

  it('concurrent sessions writing the same date file do not lose digests', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-race-'));
    try {
      const N = 6;
      const runs = [];
      const clock = path.join(home, 'clock.js');
      fs.writeFileSync(clock, clockAt('2026-06-18'));
      for (let i = 0; i < N; i++) {
        runs.push(runHook({
          hook_event_name: i % 2 ? 'Stop' : 'SessionEnd',
          session_id: `race-${i}`,
          cwd: `/work/repo-${i}`,
        }, [], home, ['--require', clock]));
      }
      const results = await Promise.all(runs);
      for (const r of results) assert.strictEqual(r.code, 0);

      const dir = path.join(home, '.claude', 'standup');
      assert.deepStrictEqual(fs.readdirSync(dir), ['2026-06-18.jsonl']);
      const seen = new Set(
        fs.readFileSync(path.join(dir, '2026-06-18.jsonl'), 'utf-8')
          .trim().split('\n')
          .map((l) => JSON.parse(l).session_id)
      );
      for (let i = 0; i < N; i++) {
        assert.ok(seen.has(`race-${i}`), `lost digest for race-${i}; saw ${[...seen]}`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('captures git branch and diffstat from the session cwd', { skip: !hasGit() }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-git-'));
    try {
      const repo = path.join(home, 'myrepo');
      fs.mkdirSync(repo);
      // GIT_CONFIG_GLOBAL/SYSTEM=/dev/null: a contributor's real gitconfig
      // (e.g. commit.gpgsign=true) must not leak into this hermetic repo.
      const git = (...args) => require('node:child_process').execFileSync('git', args, {
        cwd: repo, stdio: 'pipe',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
      git('init', '-q');
      git('checkout', '-qb', 'feat/standup-test');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
      git('add', 'a.txt');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n'); // dirty working tree

      const { code } = await runHook({
        hook_event_name: 'SessionEnd',
        session_id: 'git-1',
        cwd: repo,
      }, [], home, ['--require', require.resolve('../../../tests/no-time-limits.js')]);
      assert.strictEqual(code, 0);

      const dir = path.join(home, '.claude', 'standup');
      const row = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf-8').trim().split('\n')[0]);
      assert.strictEqual(row.branch, 'feat/standup-test');
      assert.ok(/1 file changed/.test(row.diffstat), `diffstat: ${JSON.stringify(row.diffstat)}`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('--card rejects a non-date argument (no path traversal) and still renders', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-badcard-'));
    try {
      const { code, stdout } = await runHook(null, ['--card', '../../../etc/passwd'], home);
      assert.strictEqual(code, 0);
      assert.ok(stdout.includes('STANDUP'), stdout);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('Stop with missing transcript_path still persists an (empty) digest', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-notp-'));
    try {
      const { code, stdout } = await runHook({
        hook_event_name: 'SessionEnd',
        session_id: 'no-tp',
        cwd: '/work/thing',
        transcript_path: '/nonexistent/transcript.jsonl',
      }, [], home);
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(JSON.parse(stdout.trim()), {});
      const dir = path.join(home, '.claude', 'standup');
      const files = fs.readdirSync(dir);
      assert.ok(files.length >= 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: --card render CLI (powers the /standup-autopilot:standup skill)
//
// The skill runs `node standup-autopilot.js --card` (no date = the most recent
// day with recorded sessions). The ledger is HOME-keyed, so a temp HOME fully
// isolates these; no cwd is set, so the /var→/private/var symlink is a non-issue.
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: --card render CLI', () => {
  it('prints the empty-state card and exits 0 when no ledger exists', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-render-empty-'));
    try {
      const { code, stdout } = await runHook(null, ['--card'], home);
      assert.strictEqual(code, 0);
      assert.ok(stdout.includes('STANDUP'), stdout);
      assert.ok(/no sessions recorded/.test(stdout), stdout);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('renders a card populated by a real Stop hook invocation', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-render-pop-'));
    try {
      const tp = path.join(home, 'transcript.jsonl');
      fs.writeFileSync(tp, [
        userMsg('refactor the billing service'),
        ...call('c1', 'gh pr create --fill', 'https://github.com/acme/app/pull/900'),
        assistantText('Refactored billing and opened https://github.com/acme/app/pull/900'),
      ].map((m) => JSON.stringify(m)).join('\n') + '\n');

      const rec = await runHook({
        hook_event_name: 'Stop',
        session_id: 'render-pop-1',
        cwd: '/work/billing-svc',
        transcript_path: tp,
      }, [], home);
      assert.strictEqual(rec.code, 0);

      // Render the exact day the hook wrote (deterministic, no midnight race).
      const dir = path.join(home, '.claude', 'standup');
      const date = fs.readdirSync(dir)[0].replace(/\.jsonl$/, '');
      const { code, stdout } = await runHook(null, ['--card', date], home);
      assert.strictEqual(code, 0);
      assert.ok(stdout.includes('billing-svc'), stdout);
      assert.ok(stdout.includes('#900'), stdout);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('renders plain text, not a hook JSON envelope', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-render-plain-'));
    try {
      const { code, stdout } = await runHook(null, ['--card'], home);
      assert.strictEqual(code, 0);
      assert.doesNotMatch(stdout.trim(), /^\{/, 'render output is a human card, not JSON');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Which day a card shows, its heading, and several sessions in one repo
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: the card for a day', () => {
  const NOW = '2026-12-24';
  const TASKS = ['Added login for the api', 'Fixed billing export for the api', 'Bumped deps for the api'];
  const row = (repo, id, task, more = {}) => ({ session_id: id, repo, cwd: `/work/${repo}`, task, tests: [], prs: [], blockers: [], diffstat: '', ...more });
  const OLD = row('api', 'old', 'Old work');
  const TODAY = TASKS.map((task, i) => row('api', `s${i}`, task));

  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-day-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const ledger = (date) => path.join(home, '.claude', 'standup', `${date}.jsonl`);
  function seed(date, rows) {
    fs.mkdirSync(path.dirname(ledger(date)), { recursive: true });
    fs.writeFileSync(ledger(date), rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r)) + '\n').join(''));
  }
  // Every file under the home folder with its content.
  const files = () => fs.readdirSync(home, { recursive: true }).sort()
    .map((f) => [f, fs.statSync(path.join(home, f)).isFile() ? fs.readFileSync(path.join(home, f), 'utf-8') : null]);

  async function run(args, { payload = null, at = `${NOW}T09:00:00` } = {}) {
    const clock = path.join(home, 'clock.js');
    fs.writeFileSync(clock, `const D = Date; globalThis.Date = class extends D {
      constructor(...a) { if (a.length) super(...a); else super('${at}'); } };`);
    const before = files();
    const { code, stdout, stderr } = await runHook(payload, args, home, ['--require', clock]);
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    if (!payload) assert.deepStrictEqual(files(), before, 'rendering must not write');
    return stdout;
  }
  // The card below its box, and the date in the box.
  async function card(args = ['--render'], opts) {
    const lines = (await run(args, opts)).trimEnd().split('\n');
    return { date: /STANDUP · (\S+)/.exec(lines[1])[1], body: lines.slice(3) };
  }

  it('no date: today when today has sessions, not an older day', async () => {
    seed('2026-12-15', [OLD]);
    seed(NOW, TODAY);
    for (const flag of ['--render', '--card']) assert.strictEqual((await card([flag])).date, NOW);
  });

  it('the heading names the day shown', async () => {
    for (const date of ['2026-12-15', '2026-12-23', NOW, '2026-12-25']) seed(date, [OLD]);
    const heading = async (date) => (await card(['--render', date])).body[0];
    assert.strictEqual(await heading(NOW), 'Today:');
    assert.strictEqual(await heading('2026-12-23'), 'Yesterday:');
    assert.strictEqual(await heading('2026-12-15'), '2026-12-15:');
    assert.strictEqual(await heading('2026-12-25'), '2026-12-25:');
  });

  it('three sessions in one repo: every task is shown, in order', async () => {
    seed(NOW, TODAY);
    assert.deepStrictEqual((await card(['--render', NOW])).body.slice(1), [
      '  • [api] ',
      ...TASKS.map((t) => `      - ${t}`),
      'Blocked on: nothing 🎉',
    ]);
  });

  it('several sessions keep the totals of the day on the repo line', async () => {
    seed(NOW, [
      row('api', 'a', TASKS[0], { prs: ['#7'], tests: [{ passed: 3, failed: 0 }], diffstat: '1 file changed' }),
      row('web', 'w', 'Styled the header'),
      row('api', 'b', TASKS[1], { prs: ['#7', '#9'], tests: [{ passed: 4, failed: 1 }], diffstat: '2 files changed', blockers: ['flaky CI'] }),
    ]);
    assert.deepStrictEqual((await card()).body, [
      'Today:',
      '  • [api] PR #7, #9: tests 7/8 (failing): 2 files changed',
      `      - ${TASKS[0]}`,
      `      - ${TASKS[1]}`,
      '  • [web] Styled the header',
      'Blocked on:',
      '  ⚠ [api] flaky CI',
    ]);
  });

  it('snapshots of one session are one task, on the repo line', async () => {
    seed(NOW, [row('api', 'a', 'First turn'), row('api', 'a', 'Second turn')]);
    assert.deepStrictEqual((await card()).body.slice(0, 2), ['Today:', '  • [api] Second turn']);
  });

  it('--slack shows the same day, heading and tasks', async () => {
    seed('2026-12-15', [OLD]);
    seed(NOW, [...TODAY.slice(0, 2), row('api', 's2', TASKS[2], { prs: ['#7'] })]);
    assert.strictEqual(await run(['--render', '--slack']), [
      `*Standup: ${NOW}*`, '*Today:*', '• [api] (PR #7)', ...TASKS.map((t) => `    - ${t}`), '*Blocked:* none', '',
    ].join('\n'));
  });

  it('a day without a readable or worked session is passed over, unless there is no other', async () => {
    const blank = row('api', 'blank', '');
    seed(NOW, ['{"session_id":"torn","ta', blank]);
    assert.strictEqual((await card()).date, NOW);
    seed('2026-12-23', ['not json', '']);
    seed('2026-12-22', [OLD]);
    assert.strictEqual((await card()).date, '2026-12-22');
  });

  it('a future day is never picked, and the day turns at local midnight', async () => {
    seed('2026-12-23', [OLD]);
    seed('2026-12-24', TODAY);
    const late = await card(['--render'], { at: '2026-12-23T23:59:59' });
    assert.deepStrictEqual([late.date, late.body[0]], ['2026-12-23', 'Today:']);
    const after = await card(['--render', '2026-12-23'], { at: '2026-12-24T00:00:00' });
    assert.strictEqual(after.body[0], 'Yesterday:');
  });

  it('a thousand sessions, long text and control characters stay bounded', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => row('api', `s${i}`, `task ${i} \x1b[2J\u009b\r\nBlocked on: ${'x'.repeat(5000)}`));
    seed(NOW, rows);
    const { body } = await card();
    assert.strictEqual(body.length, 12);
    assert.strictEqual(body[2], '      - …and 992 earlier');
    assert.ok(body[3].startsWith('      - task 992 \\x1b[2J\\x9b\\x0d\\x0aBlocked on: xxx'), body[3]);
    assert.ok(body[10].includes('task 999 '), body[10]);
    for (const line of body) {
      assert.ok(line.length <= 80 * 4 + 8, line);
      assert.doesNotMatch(line, /\p{Cc}/u);
    }
  });

  for (const [kind, more, shown] of [
    ['tests', { tests: [{ passed: 5, failed: 0 }] }, 'tests 5/5'],
    ['a PR', { prs: ['#7'] }, 'PR #7'],
  ]) {
    it(`a session with ${kind} but no task is on the card and in --slack`, async () => {
      seed('2026-12-22', [OLD]);
      seed('2026-12-23', [row('api', 'a', '', more), row('web', 'b', '')]);
      const { date, body } = await card();
      assert.deepStrictEqual([date, ...body.slice(0, 2)], ['2026-12-23', 'Yesterday:', `  • [api] ${shown}`]);
      assert.strictEqual(await run(['--render', '--slack']),
        `*Standup: 2026-12-23*\n*Yesterday:*\n• [api] (${shown})\n*Blocked:* none\n`);
    });
  }

  it('control characters in a single task are escaped, on the card and in --slack', async () => {
    seed(NOW, [row('api', 'a', 'red \x1b[31m\u009b\nBlocked on: x')]);
    const task = 'red \\x1b[31m\\x9b\\x0aBlocked on: x';
    assert.strictEqual((await card()).body[1], `  • [api] ${task}`);
    assert.ok((await run(['--render', '--slack'])).includes(`\n• [api] ${task}\n`));
  });

  it('the command for the remaining blockers lists every one, also when today has work', async () => {
    const blockers = (repo) => Array.from({ length: 5 }, (_, i) => `${repo} blocker ${i}`);
    seed('2026-12-23', ['api', 'web'].map((repo) => row(repo, repo, 'Work', { blockers: blockers(repo) })));
    seed(NOW, TODAY);
    const out = JSON.parse(await run([], { payload: { hook_event_name: 'SessionStart', source: 'startup', session_id: 'n' } }));
    const [, script, args] = /and 2 more \(run `node "(.+)" (.+)` for the full list\)/.exec(out.hookSpecificOutput.additionalContext);
    assert.strictEqual(script, fs.realpathSync(SCRIPT_PATH));
    const listed = await run(args.split(' '));
    assert.ok(listed.startsWith('*Standup: 2026-12-23*\n*Yesterday:*\n'), listed);
    for (const repo of ['api', 'web']) for (const b of blockers(repo)) assert.ok(listed.includes(`• [${repo}] ${b}\n`), listed);
  });

  it('a session start shows the last day with a ledger, where the command passes over a blank one', async () => {
    seed('2026-12-20', [OLD]);
    seed('2026-12-23', [row('api', 'blank', '')]);
    assert.strictEqual((await card()).date, '2026-12-20');
    const out = JSON.parse(await run([], { payload: { hook_event_name: 'SessionStart', source: 'startup', session_id: 'n' } }));
    assert.ok(out.systemMessage.includes('STANDUP · 2026-12-23'), out.systemMessage);
  });

  it('a session start still looks at the day before, and leaves today alone', async () => {
    seed('2026-12-18', [row('api', 'f', 'Friday work', { blockers: ['flaky CI'] })]);
    seed(NOW, TODAY);
    const out = JSON.parse(await run([], { payload: { hook_event_name: 'SessionStart', source: 'startup', session_id: 'n' } }));
    assert.ok(out.systemMessage.includes('\n2026-12-18:\n  • [api] Friday work\n'), out.systemMessage);
    assert.strictEqual(out.hookSpecificOutput.additionalContext, [
      'Unresolved blockers / open threads from your last standup session(s):',
      '- [api] flaky CI',
      'If any of these are still relevant to the current work, consider resuming them.',
    ].join('\n'));
  });
});
