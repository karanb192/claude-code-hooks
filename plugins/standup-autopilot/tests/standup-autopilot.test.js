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
  it('flag redaction stays fast on long input', () => {
    for (const s of ['--token'.repeat(20000), '--password "'.repeat(10000), '-'.repeat(100000), '--token' + ' '.repeat(100000),
      'token=' + '\\'.repeat(100000), 'token=\\"'.repeat(10000), 'authorization: x' + ' '.repeat(100000)]) {
      const t = process.hrtime.bigint();
      redactSecrets(s);
      assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 2000);
    }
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

  it('takes no PR numbers from urls and #refs in text', () => {
    const msgs = [
      assistantText('Opened https://github.com/acme/app/pull/412 and referenced PR #77.'),
    ];
    assert.deepStrictEqual(buildDigest(msgs, { session_id: 's5' }).prs, []);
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
    const d = buildDigest(msgs, { session_id: 's7', ...ON_MAIN });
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

  it('records branch and diffstat from ctx', () => {
    const d = buildDigest([], { session_id: 's14', branch: 'feat/x', diffstat: '2 files changed' });
    assert.strictEqual(d.branch, 'feat/x');
    assert.strictEqual(d.diffstat, '2 files changed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: the state of a test command is its latest conclusive run
// ─────────────────────────────────────────────────────────────────────────────

let callCount = 0;
// One Bash call with its own result, as Claude Code writes it.
function call(command, text, { error = false, cwd = '/work/api', at, branch, input = {} } = {}) {
  const id = `toolu_${++callCount}`;
  return [
    { type: 'assistant', cwd, timestamp: at, gitBranch: branch, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command, ...input } }] } },
    { type: 'user', cwd, timestamp: at, gitBranch: branch, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: text }] } },
  ];
}
function edit() {
  const id = `toolu_${++callCount}`;
  return [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: '/work/api/a.js' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'The file /work/api/a.js has been updated.' }] } },
  ];
}
const FAILED = 'Exit code 1\n\n  9 passing\n  1 failing\n\n  1) adds';
const PASSED = '\n  10 passing (12ms)\n';
// Rows as Claude Code 2.1.358 writes them, with made-up content.
const recorded = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.jsonl`), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
const FAIL_LINE = 'tests failing: npm test (1 failed)';
// /work/api, /work/web and /work/lib are repositories that stay on main.
const ON_MAIN = { rootOf: (dir) => (/^\/work\/\w+/.exec(dir) || [null])[0], checkoutsOf: () => ({ now: 'main', moves: [] }) };
const digestOf = (...calls) => buildDigest(calls.flat(), { session_id: 's', cwd: '/work/api', ...ON_MAIN });
const summaryOf = (...calls) => summarizeDay([digestOf(...calls)])[0];

describe('Unit: a test that failed and then passed', () => {
  it('counts the latest run only, and is no blocker', () => {
    const s = summaryOf(call('npm test', FAILED, { error: true }), edit(), call('npm test', PASSED));
    assert.strictEqual(s.tests, 'tests 10/10');
    assert.deepStrictEqual(s.blockers, []);
  });

  it('a passing run that prints "10 passed, 0 failed" clears the output of the failed run', () => {
    const s = summaryOf(
      call('npx jest', 'Exit code 1\nError: expected 2, got 3\n9 passed, 1 failed', { error: true }),
      call('npx jest', '10 passed, 0 failed')
    );
    assert.strictEqual(s.tests, 'tests 10/10');
    assert.deepStrictEqual(s.blockers, []);
  });

  it('error text printed by a passing run is no blocker', () => {
    assert.deepStrictEqual(summaryOf(call('npm test', 'Error: simulated outage, handled\n10 passed, 0 failed')).blockers, []);
  });

  it('a silent run that exits 0 is a pass', () => {
    assert.deepStrictEqual(summaryOf(call('npm test', FAILED, { error: true }), call('npm test', 'done')).blockers, []);
  });

  for (const rerun of ['npm test 2>&1', 'npm   test', 'cd /work/api && npm test', 'cd "/work/api"\nnpm test', '# do not run "lint" here\nnpm test']) {
    it(`is the same command line: ${JSON.stringify(rerun)}`, () => {
      const s = summaryOf(call('npm test', FAILED, { error: true }), call(rerun, PASSED));
      assert.strictEqual(s.tests, 'tests 10/10');
      assert.deepStrictEqual(s.blockers, []);
    });
  }

  it('is recognised in a recorded session that repeats the failed result in a later row', () => {
    const rows = recorded('fixed-test-repeated-rows');
    const repeated = rows.filter((r) => r.type === 'api-request-blob' && JSON.stringify(r).includes('1 failing'));
    assert.strictEqual(repeated.length, 1);
    const s = summarizeDay([buildDigest(rows, { session_id: 's', cwd: '/work/api' })])[0];
    assert.strictEqual(s.tests, 'tests 10/10');
    assert.deepStrictEqual(s.blockers, []);
  });

  for (const marker of ['#', 'ℹ']) {
    it(`a complete node --test summary behind tail is a pass (${marker})`, () => {
      const summary = (pass, fail) => ['tests 10', 'suites 1', `pass ${pass}`, `fail ${fail}`, 'cancelled 0', 'skipped 0'].map((l) => `${marker} ${l}`).join('\n');
      const s = summaryOf(call('node --test 2>&1 | tail -8', summary(9, 1)), call('node --test 2>&1 | tail -8', summary(10, 0)));
      assert.strictEqual(s.tests, 'tests 10/10');
      assert.deepStrictEqual(s.blockers, []);
    });
  }

  it('any other command that failed and then succeeded is resolved, whatever words it prints', () => {
    const s = summaryOf(call('make check', 'Exit code 2\n9 ok, 1 failed', { error: true }), call('make check', '10 ok, 0 failed'));
    assert.deepStrictEqual(s.blockers, []);
  });
});

describe('Unit: genuine failures are still reported', () => {
  const red = call('npm test', FAILED, { error: true });

  it('a failure that is never rerun', () => {
    const s = summaryOf(red, edit());
    assert.strictEqual(s.tests, 'tests 9/10 (failing)');
    assert.deepStrictEqual(s.blockers, [FAIL_LINE]);
  });

  it('a rerun that fails again, and a pass that was broken later', () => {
    const again = summaryOf(red, edit(), call('npm test', 'Exit code 1\n  7 passing\n  3 failing', { error: true }), edit());
    assert.strictEqual(again.tests, 'tests 7/10 (failing)');
    assert.deepStrictEqual(again.blockers, ['tests failing: npm test (3 failed)']);
    assert.deepStrictEqual(summaryOf(call('npm test', PASSED), red, edit()).blockers, [FAIL_LINE]);
  });

  it('a second test command that still fails', () => {
    const s = summaryOf(red, call('npm run test:e2e', 'Exit code 1\n4 passed, 2 failed', { error: true }), edit(), call('npm test', PASSED));
    assert.strictEqual(s.tests, 'tests 14/16 (failing)');
    assert.ok(s.blockers.includes('tests failing: npm run test:e2e (2 failed)'), s.blockers.join('\n'));
    assert.ok(!s.blockers.includes(FAIL_LINE), s.blockers.join('\n'));
  });

  it('the same command in another directory is another test', () => {
    for (const other of [call('npm test', PASSED, { cwd: '/work/web' }), call('cd ../web && npm test', PASSED)]) {
      assert.deepStrictEqual(summaryOf(red, edit(), other).blockers, [FAIL_LINE]);
    }
  });

  it('long commands that differ only past the stored length are two tests', () => {
    const files = 'a'.repeat(140);
    const s = summaryOf(call(`npx jest ${files} one`, FAILED, { error: true }), edit(), call(`npx jest ${files} two`, PASSED));
    assert.strictEqual(s.tests, 'tests 19/20 (failing)');
    assert.strictEqual(s.blockers.length, 1);
  });

  it('commands that differ only in a redacted value are two tests', () => {
    const s = summaryOf(call('npm test -- --auth one', FAILED, { error: true }), edit(), call('npm test -- --auth two', PASSED));
    assert.strictEqual(s.blockers.length, 1);
  });

  for (const [what, ...rerun] of [
    ['has no result', 'npm test', null],
    ['was refused', 'npm test', "The user doesn't want to proceed with this tool use. The tool use was rejected.", { error: true }],
    ['was interrupted', 'npm test', '[Request interrupted by user for tool use]', { error: true }],
    ['runs in the background', 'npm test', 'Command running in background with ID: b1', { input: { run_in_background: true } }],
    ['ran into its time limit and went on in the background', 'npm test', 'Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output is being written to: /tmp/b1.output'],
    ['did so after some output', 'npm test', '3 passing\nCommand did not complete within its 120s timeout and was moved to the background (ID: b1).'],
    ['shows the counts of two packages', 'npm test | tail -20', '10 passed, 0 failed\n4 passed, 2 failed'],
    ['never started', 'exit && npm test', ''],
    ['hides its exit status and shows no counts', 'npm test | tail -1', 'see the log above'],
    ['prints its exit status', 'npm test; echo $?', '  10 passing\n1'],
    ['ignores its exit status', 'npm test || true', '  10 passing'],
    ['shows a log file', 'npm test > out.log 2>&1; tail out.log', '  10 passing'],
    ['shows an incomplete node summary', 'node --test | tail -3', '# cancelled 0\n# skipped 0\n# todo 0', {}, 'node --test'],
    ['shows one passed test', 'node --test | tail -1', 'ok 3 - subtracts', {}, 'node --test'],
    ['shows a cancelled test', 'node --test | tail -8', '# pass 9\n# fail 0\n# cancelled 1', {}, 'node --test'],
    ['shows an error count', 'pytest | tail -1', '10 passed, 1 error in 0.5s', {}, 'pytest'],
    ['runs on another setting', 'export DB=sqlite && npm test', '  10 passing'],
    ['is only mentioned', 'git commit -m "npm test"', '10 passing'],
    ['hides its exit status and shows a failed test', 'node --test | tail -9', 'not ok 2 - adds\nok 3 - subtracts\n# fail 1', {}, 'node --test'],
    ['shows only the lines about passes', 'npm test | grep passing', '  9 passing'],
  ]) {
    it(`a rerun that ${what} does not clear the failure`, () => {
      const [command, text, opts, first = 'npm test'] = rerun;
      const second = text === null ? call(command, '').slice(0, 1) : call(command, text, opts);
      const s = summaryOf(call(first, FAILED, { error: true }), second, edit());
      assert.ok(s.blockers.some((b) => b.startsWith(`tests failing: ${first}`)), s.blockers.join('\n'));
    });
  }

  for (const [a, b] of [['pytest "a  b.py"', 'pytest "a b.py"'], ["npx jest -t 'adds  two'", "npx jest -t 'adds two'"]]) {
    it(`spaces inside an argument make another test: ${a}`, () => {
      const s = summaryOf(call(a, FAILED, { error: true }), call(b, PASSED));
      assert.strictEqual(s.tests, 'tests 19/20 (failing)');
      assert.ok(s.blockers.includes(`tests failing: ${a} (1 failed)`), s.blockers.join('\n'));
    });
  }

  it('a filter that finds nothing can hide a failed test, so it stays', () => {
    const filtered = [call('npm test', PASSED), call('npm test | grep failing', 'Exit code 1', { error: true }), call('npm test', PASSED)];
    assert.deepStrictEqual(summaryOf(...filtered).blockers, ['tests failing: npm test | grep failing', 'Exit code 1']);
  });

  it('an unrelated error is not cleared by a passing test', () => {
    const deploy = call('node deploy.js', 'Exit code 1\nError: region is locked', { error: true });
    for (const pass of [PASSED, '10 passed, 0 failed']) {
      const s = summaryOf(red, edit(), deploy, call('npm test', pass));
      assert.deepStrictEqual(s.blockers, ['Exit code 1 Error: region is locked']);
      assert.strictEqual(s.tests, 'tests 10/10');
    }
  });
});

describe('Unit: a result belongs to its own command', () => {
  it('an unfinished test does not get the result of the next command', () => {
    const s = summaryOf(call('npm test', '').slice(0, 1), call('cat notes.txt', '8 passing'));
    assert.strictEqual(s.tests, '');
  });
  it('an unfinished test without an id does not get the result of the next command', () => {
    const d = digestOf([toolUse('Bash', { command: 'npm test' }), toolUse('Bash', { command: 'cat notes.txt' }), toolResult('8 passing')]);
    assert.deepStrictEqual(d.tests, []);
  });
  it('a command that holds only a comment does not stop the digest', () => {
    assert.deepStrictEqual(digestOf(call('# nothing', '')).blockers, []);
  });
});

describe('Unit: the same test in two sessions of one day', () => {
  const session = (id, ...calls) => buildDigest(calls.flat(), { session_id: id, cwd: '/work/api', branch: 'whatever is checked out at the end' });
  const AT = ['2026-06-17T10:00:00.000Z', '2026-06-17T11:00:00.000Z', '2026-06-17T12:00:00.000Z'];
  const on = (branch, at) => ({ branch, at, error: true });
  const red = call('npm test', FAILED, on('main', AT[0]));
  const green = call('npm test', PASSED, { branch: 'main', at: AT[1] });
  const boom = call('node deploy.js', 'Exit code 1\nError: region is locked', on('main', AT[0]));

  it('the later run is the state, in whichever order the sessions ended', () => {
    const rows = [session('a', red, boom), session('b', green)];
    for (const day of [rows, [...rows].reverse()]) {
      const [s] = summarizeDay(day);
      assert.strictEqual(s.tests, 'tests 10/10');
      assert.deepStrictEqual(s.blockers, ['Exit code 1 Error: region is locked']);
    }
  });
  it('an earlier pass does not hide a later failure', () => {
    const [s] = summarizeDay([session('a', call('npm test', FAILED, on('main', AT[2]))), session('b', green)]);
    assert.strictEqual(s.tests, 'tests 9/10 (failing)');
    assert.deepStrictEqual(s.blockers, [FAIL_LINE]);
  });
  it('a pass on another or unknown branch, or at an unknown time, proves nothing about this one', () => {
    const feat = call('npm test', FAILED, on('feat/x', AT[0]));
    for (const pass of [green, call('npm test', PASSED, { branch: 'feat/x' }), call('npm test', PASSED, { at: AT[1] }), call('npm test', PASSED, { branch: 'HEAD', at: AT[1] })]) {
      assert.deepStrictEqual(summarizeDay([session('a', feat), session('b', pass)])[0].blockers, [FAIL_LINE]);
    }
  });
  it('one directory is one place, however a session got there', () => {
    const start = buildDigest(call('npm test', FAILED, { ...on('main', AT[0]), cwd: '/work/api/web' }), { session_id: 'a', cwd: '/work/api/web' });
    const cd = session('b', call('cd web/ && npm test', PASSED, { branch: 'main', at: AT[1] }));
    assert.deepStrictEqual(summarizeDay([start, cd]).flatMap((s) => s.blockers), []);
  });
  it('one directory is one place, also through a link', { skip: process.platform === 'win32' }, async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standup-link-')));
    try {
      const [real, link] = [path.join(home, 'api'), path.join(home, 'link')];
      fs.mkdirSync(real);
      fs.symlinkSync(real, link);
      const transcript = path.join(home, 't.jsonl');
      fs.writeFileSync(transcript, [...call('npm test', FAILED, { error: true, cwd: real }), ...call(`cd ${link} && npm test`, PASSED, { cwd: real })].map((m) => JSON.stringify(m)).join('\n'));
      await runHook({ hook_event_name: 'Stop', session_id: 'l', cwd: real, transcript_path: transcript }, [], home);
      const dir = path.join(home, '.claude', 'standup');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf-8')).blockers, []);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  for (const [what, text] of [['with the same text', 'Exit code 1'], ['whose text differs only in a masked secret', 'login --password=ONE refused']]) {
    it(`a replaced test takes only its own line along, not that of a deployment ${what}`, () => {
      const day = [
        session('a', call('npm test', text, on('main', AT[0])), call('node deploy.js', text.replace('ONE', 'TWO'), on('main', AT[0]))),
        session('b', green),
      ];
      const line = text.replace('ONE', '[redacted]');
      assert.deepStrictEqual(summarizeDay(day)[0].blockers, [line]);
      assert.deepStrictEqual(summarizeDay([session('a', call('npm test', text, on('main', AT[0]))), session('b', green)])[0].blockers, []);
    });
  }
});

describe('Unit: branches within a session, and between sessions', () => {
  const AT = ['2026-06-17T10:00:00.000Z', '2026-06-17T11:00:00.000Z', '2026-06-17T12:00:00.000Z'];
  const red = (branch, at = AT[0]) => call('npm test', FAILED, { error: true, branch, at });
  const green = (branch, at = AT[1]) => call('npm test', PASSED, { branch, at });
  const git = (command, text = '') => call(command, text, { branch: 'main', at: AT[0] });
  const dayOf = (...sessions) => summarizeDay(sessions.map((calls, i) => buildDigest(calls.flat(), { session_id: `s${i}`, cwd: '/work/api' })))[0];

  it('a test fixed on a new branch is fixed', () => {
    const s = summarizeDay([buildDigest(recorded('branch-switched'), { session_id: 's', cwd: '/work/api' })])[0];
    assert.strictEqual(s.tests, 'tests 10/10');
    assert.deepStrictEqual(s.blockers, []);
  });
  it('a pass on another branch does not settle a failure, a later failure replaces a pass', () => {
    const to = (name) => git(`git switch ${name}`, `Switched to branch '${name}'`);
    assert.deepStrictEqual(dayOf([red('main'), to('feat/x'), green('main')]).blockers, [FAIL_LINE]);
    assert.deepStrictEqual(dayOf([red('main'), to('feat/x'), green('main'), to('main'), green('main')]).blockers, []);
    const s = dayOf([green('main'), to('feat/x'), red('main')]);
    assert.strictEqual(s.tests, 'tests 9/10 (failing)');
    assert.deepStrictEqual(s.blockers, [FAIL_LINE]);
  });
  it('the same holds for any other command', () => {
    const boom = call('make check', 'Exit code 1', { error: true, branch: 'main' });
    assert.deepStrictEqual(dayOf([boom, git('git switch feat/x', "Switched to branch 'feat/x'"), call('make check', 'done')]).blockers, ['Exit code 1']);
  });
  it('a branch made for the fix settles what failed before it was made, and nothing the other way round', () => {
    const make = git('git switch -c fix', "Switched to a new branch 'fix'");
    const back = git('git switch main', "Switched to branch 'main'");
    const again = git('git switch fix', "Switched to branch 'fix'");
    assert.deepStrictEqual(dayOf([red('main'), make, green('main')]).blockers, []);
    assert.deepStrictEqual(dayOf([red('main'), make, git('git checkout -b fix-2', "Switched to a new branch 'fix-2'"), green('main')]).blockers, []);
    assert.deepStrictEqual(dayOf([make, red('main'), back, green('main')]).blockers, [FAIL_LINE]);
    assert.deepStrictEqual(dayOf([make, back, red('main'), again, green('main')]).blockers, [FAIL_LINE]);
    for (const elsewhere of ['git switch -c fix origin/main', 'git checkout -b fix v1.0']) {
      assert.deepStrictEqual(dayOf([red('main'), git(elsewhere, "Switched to a new branch 'fix'"), green('main')]).blockers, [FAIL_LINE], elsewhere);
    }
  });
  it('a pass in another session counts for the branch that was checked out, also while the rows still name the old one', () => {
    for (const [command, text] of [['git checkout feat/x', "Switched to branch 'feat/x'"], ['git switch -c feat/x', "Switched to a new branch 'feat/x'"]]) {
      const work = [git(command, text), green('main')];
      assert.deepStrictEqual(dayOf([red('main')], work).blockers, [FAIL_LINE], command);
      assert.deepStrictEqual(dayOf([red('feat/x')], work).blockers, [], command);
      // The same line in two sessions, with the checkout in it.
      const line = `${command} && npm test`;
      const failed = call(line, `${text}\n${FAILED}`, { error: true, branch: 'main', at: AT[0] });
      assert.deepStrictEqual(dayOf([failed], [call(line, `${text}\n${PASSED}`, { branch: 'main', at: AT[1] })]).blockers, [], command);
    }
  });
  it('a checkout that does not name the branch leaves it unknown, also when the rows name one later', () => {
    const quiet = git('git checkout -q feat/x');
    for (const branch of ['main', 'feat/x']) assert.deepStrictEqual(dayOf([red(branch)], [quiet, green('main')]).blockers, [FAIL_LINE]);
    const named = call('ls', 'a.js', { branch: 'feat/x', at: AT[2] });
    for (const work of [[quiet, green('main'), named], [quiet, named, green('feat/x')]]) {
      assert.deepStrictEqual(dayOf([red('feat/x')], work).blockers, [FAIL_LINE]);
    }
  });
  it('a checkout in another repository says nothing about this one', () => {
    const lib = (command, text) => call(command, text, { branch: 'main', cwd: '/work/lib', at: AT[0] });
    const elsewhere = [
      [lib('git switch feat/x', "Switched to branch 'feat/x'")],
      [git('cd ../lib && git switch feat/x', "Switched to branch 'feat/x'\nShell cwd was reset to /work/api")],
      [git('git -C ../lib switch feat/x', "Switched to branch 'feat/x'")],
    ];
    for (const work of elsewhere) {
      assert.deepStrictEqual(dayOf([red('main')], [git('ls', 'a.js'), ...work, green('main')]).blockers, []);
      assert.deepStrictEqual(dayOf([red('feat/x')], [git('ls', 'a.js'), ...work, green('main')]).blockers, [FAIL_LINE]);
    }
  });
  it('a checkout in an unknown repository leaves every branch unknown', () => {
    for (const command of ['cd ../lib; git switch feat/x', 'git -C "$LIB" switch feat/x', 'pushd ../lib && git switch feat/x']) {
      const work = [git('ls', 'a.js'), git(command, "Switched to branch 'feat/x'"), green('main')];
      for (const branch of ['main', 'feat/x']) assert.deepStrictEqual(dayOf([red(branch)], work).blockers, [FAIL_LINE], command);
    }
  });
  it('the rows never name the branch of another repository', () => {
    const there = (branch, at) => call('npm test', PASSED, { branch, at, cwd: '/work/lib' });
    const failed = (branch) => call('npm test', FAILED, { error: true, branch, at: AT[0], cwd: '/work/lib' });
    // Right after the cd the row still names the branch of the first repository.
    assert.deepStrictEqual(dayOf([failed('main')], [git('cd ../lib'), there('main', AT[1])]).blockers, [FAIL_LINE]);
    assert.deepStrictEqual(dayOf([failed('dev')], [git('cd ../lib'), there('main', AT[1]), call('ls', '', { branch: 'dev', cwd: '/work/lib' })]).blockers, [FAIL_LINE]);
  });
  it('there and back again is the same branch', () => {
    const back = [git('git switch feat/x', "Switched to branch 'feat/x'"), git('git switch main', "Switched to branch 'main'"), green('main')];
    assert.deepStrictEqual(dayOf([red('main')], back).blockers, []);
  });
  it('restoring a file or a checkout that failed is no switch', () => {
    for (const other of [git('git checkout -- a.js'), git('git checkout a.js', 'Updated 1 path from the index'),
      call('git checkout nope', "Exit code 1\nerror: pathspec 'nope' did not match", { error: true, branch: 'main' })]) {
      assert.ok(!dayOf([red('main')], [other, green('main')]).blockers.includes(FAIL_LINE));
    }
  });
  it('a pass on a branch that the later session left again still counts for that branch', () => {
    assert.deepStrictEqual(dayOf([red('main')], [green('main'), green('feat/x', AT[2])]).blockers, []);
    const s = dayOf([red('main')], [red('main', AT[1]), green('feat/x', AT[2])]);
    assert.deepStrictEqual(s.blockers, [FAIL_LINE]);
  });
});

// One call of a tool that is no shell.
function tool(name, input, text, { error = false, cwd = '/work/api' } = {}) {
  const [use, result] = call('', text, { error, cwd });
  Object.assign(use.message.content[0], { name, input });
  return [use, result];
}

describe('Unit: evidence is the right tool, a command that ran, and the right place', () => {
  const red = (opts) => call('npm test', FAILED, { error: true, ...opts });

  it('only a shell tool runs shell commands', () => {
    const preview = (command, text) => tool('mcp__preview__run', { command }, text);
    const d = digestOf(red(), preview('npm test', PASSED), preview('gh pr create --fill', 'https://github.com/acme/app/pull/9'));
    assert.deepStrictEqual(d.blockers, [FAIL_LINE]);
    assert.deepStrictEqual(d.prs, []);
    assert.deepStrictEqual(digestOf(preview('npm test', FAILED)).tests, []);
    assert.strictEqual(digestOf(tool('PowerShell', { command: 'npm test' }, PASSED)).tests[0].passed, 10);
  });

  for (const command of ['grep -n pytest README.md', 'echo npm test', 'which jest', 'command -v pytest', 'npm install jest', 'yarn add vitest', 'pip install pytest', 'git commit -m npm test', 'ls node_modules/jest', 'node build.js jest', 'sh -c "echo npm test"']) {
    it(`the name of a test runner as an argument is no test: ${command}`, () => {
      assert.deepStrictEqual(digestOf(call(command, '10 passing')).tests, []);
      assert.ok(!summaryOf(call(command, 'Exit code 1', { error: true })).blockers.some((b) => b.startsWith('tests failing')));
    });
  }
  it('a look-up for the name of a test runner that finds nothing is an error, but no failing test', () => {
    const missed = call('grep -n pytest README.md', 'Exit code 1', { error: true });
    assert.deepStrictEqual(summaryOf(missed).blockers, ['Exit code 1']);
    assert.deepStrictEqual(summaryOf(missed, call('ls', 'a.js')).blockers, ['Exit code 1']);
    assert.strictEqual(summaryOf(missed).tests, '');
    assert.deepStrictEqual(summaryOf(call('cat jest.log', '2 failed, 8 passed'), call('ls', 'a.js')).blockers, ['2 failed, 8 passed']);
  });
  for (const command of ['CI=1 npm test', 'npm run test:unit', 'npx --yes jest a.test.js', 'python3 -m pytest -q', 'poetry run pytest', 'timeout 60 go test ./...', './node_modules/.bin/vitest run', 'node node_modules/jest/bin/jest.js',
    'node --test-reporter=spec --test', 'bundle exec rspec', 'docker compose exec app pytest', "bash -lc 'cd app && npm test'", '(cargo test)', 'npm run build && npm test']) {
    it(`a test runner that is run is a test: ${command}`, () => {
      const s = summaryOf(call(command, FAILED, { error: true }));
      assert.strictEqual(s.tests, 'tests 9/10 (failing)');
      assert.deepStrictEqual(s.blockers, [`tests failing: ${command} (1 failed)`]);
    });
  }

  it('the same relative path in two directories is two files', () => {
    for (const [name, key] of [['Edit', 'file_path'], ['NotebookEdit', 'notebook_path']]) {
      const change = (cwd, error, file = 'a.js') => tool(name, { [key]: file }, error ? 'Error: file is locked' : 'updated', { error, cwd });
      assert.deepStrictEqual(summaryOf(change('/work/api', true), change('/work/web', false)).blockers, ['Error: file is locked']);
      assert.deepStrictEqual(summaryOf(change('/work/api', true), change('/work/web', false, '../api/a.js')).blockers, []);
    }
  });

  describe('a cd that failed', () => {
    const inSub = call('cd sub && npm test', FAILED, { error: true });
    for (const message of ['(eval):cd:1: no such file or directory: sub', '/bin/bash: line 1: cd: sub: No such file or directory']) {
      it(`is no failed test and changes nothing: ${message}`, () => {
        const missed = call('cd sub && npm test', `Exit code 1\n${message}`, { error: true });
        const line = `Exit code 1 ${message}`;
        assert.deepStrictEqual(digestOf(missed).tests, []);
        assert.deepStrictEqual(digestOf(missed).blockers, [line]);
        assert.deepStrictEqual(summaryOf(inSub, missed).blockers, ['tests failing: cd sub && npm test (1 failed)', line]);
        // The same line settles it, another line with the same test does not.
        assert.deepStrictEqual(summaryOf(missed, call('cd sub && npm test', PASSED)).blockers, []);
        assert.deepStrictEqual(summaryOf(missed, call('npm test', PASSED)).blockers, [line]);
        assert.deepStrictEqual(summaryOf(inSub, call('cd sub; npm test', `${message}\n${PASSED}`)).blockers, ['tests failing: cd sub && npm test (1 failed)']);
        assert.deepStrictEqual(summaryOf(red(), call('cd sub; npm test', `${message}\n${PASSED}`)).blockers, [FAIL_LINE]);
      });
    }
    it('after ";" only the directory in the row of the result shows that it worked', () => {
      const [use, result] = call('cd sub; npm test', PASSED);
      assert.strictEqual(summaryOf(inSub, [use, result]).blockers.length, 1);
      assert.deepStrictEqual(summaryOf(inSub, [use, { ...result, cwd: '/work/api/sub' }]).blockers, []);
    });
    it('a test that failed after it, unproven, is a failing test in an unknown place, which nothing settles', () => {
      const unproven = call('cd sub; npm test', FAILED, { error: true });
      const line = 'tests failing: cd sub; npm test (1 failed)';
      assert.deepStrictEqual(summaryOf(unproven).blockers, [line]);
      const [use, result] = call('cd sub; npm test', PASSED);
      for (const pass of [[use, { ...result, cwd: '/work/api/sub' }], call('npm test', PASSED), call('cd sub && npm test', PASSED)]) {
        assert.deepStrictEqual(summaryOf(unproven, pass).blockers, [line]);
      }
    });
    it('a cd error that the test itself prints does not hide the failed test', () => {
      const s = summaryOf(call('cd sub && npm test', 'Exit code 1\n> test\nsh: line 0: cd: dist: No such file or directory', { error: true }));
      assert.strictEqual(s.tests, 'tests failed');
    });
    it('counts further on in the call as well', () => {
      for (const command of ['npm ci; cd sub; npm test', 'npm ci && cd sub && npm test']) {
        assert.deepStrictEqual(summaryOf(red(), inSub, call(command, PASSED)).blockers, [FAIL_LINE, 'tests failing: cd sub && npm test (1 failed)'], command);
      }
    });
  });
});

describe('Unit: a pass settles a failure only when the place it ran in is known', () => {
  const AT = ['2026-06-17T10:00:00.000Z', '2026-06-17T11:00:00.000Z'];
  const OK = `Switched to branch 'other'\n${PASSED}`;
  const red = (command = 'npm test') => call(command, FAILED, { error: true, branch: 'main', at: AT[0] });
  const pass = (command, text = OK, shell = 'Bash') => {
    const rows = call(command, text, { branch: 'main', at: AT[1] });
    rows[0].message.content[0].name = shell;
    return rows;
  };
  // Without git's log of checkouts, and with one that shows no change of branch.
  const digest = (id, ctx, calls) => buildDigest(calls.flat(), { session_id: id, cwd: '/work/api', ...ctx });
  const blockersAfter = (first, later, ctx) => {
    const together = summarizeDay([digest('a', ctx, [first, ...later])])[0].blockers;
    assert.deepStrictEqual(summarizeDay([digest('a', ctx, [first]), digest('b', ctx, later)])[0].blockers, together, 'one session and two agree');
    return together;
  };
  const stays = (first, later, ctx, message) => {
    const command = first[0].message.content[0].input.command;
    assert.ok(blockersAfter(first, later, ctx).includes(`tests failing: ${command} (1 failed)`), message);
  };

  const MOVES = ['Set-Location ../lib; npm test', 'set-location ../lib; npm test', 'Set-Location ../lib && npm test', 'sl ../lib; npm test', 'Push-Location ../lib; npm test', 'chdir ../lib; npm test',
    'pushd ../lib && npm test', 'pushd ../lib; npm test', 'popd && npm test', 'builtin cd ../lib && npm test', 'command cd ../lib && npm test', '"cd" ../lib && npm test', 'c\\d ../lib && npm test', '\\cd ../lib && npm test',
    "'cd' ../lib; npm test", 'z lib && npm test', 'cdlib; npm test', '$GO ../lib; npm test', 'cd $LIB && npm test', 'cd "$LIB" && npm test', 'cd ${LIB} && npm test', 'cd ~/lib && npm test', 'cd - && npm test', 'cd +1 && npm test',
    'cd $(cat where) && npm test', 'cd `cat where` && npm test', 'cd ../l* && npm test', 'cd -P ../lib && npm test', 'cd -- ../lib && npm test', 'cd && npm test', 'cd . && cd ../lib && npm test', 'cd ../lib 2>/dev/null; npm test',
    'npm ci && cd ../lib && npm test', 'npm ci; cd ../lib; npm test', '(cd ../lib && npm test)', '{ cd ../lib; npm test; }', 'if cd ../lib; then npm test; fi', 'cd ../lib || true; npm test', 'cd ../lib & npm test', 'true && { cd ../lib && npm test; }',
    'for d in ../lib; do cd $d && npm test; done', 'source env.sh && npm test', '. ./env.sh; npm test', 'eval "cd ../lib" && npm test', 'eval cd ../lib; npm test', 'alias npm="npm --prefix ../lib"; npm test', 'npm() { command npm --prefix ../lib "$@"; }; npm test',
    'export CDPATH=/work && npm test', 'direnv allow; npm test', "$'cd' ../lib; npm test", 'echo "<<EOF"\ncd ../lib || exit\nnpm test', 'npm test; cd ../lib && npm test', 'cat <<EOF && cd ../lib\n EOF\nnpm test\nEOF', "cat <<'my end'\nnpm test\nmy end", 'cat <<EOF\nnpm test', 'echo $(npm test)', 'echo "unclosed; npm test'];
  for (const command of MOVES) {
    it(`not after a change of directory it cannot follow: ${JSON.stringify(command)}`, () => {
      for (const ctx of [{}, ON_MAIN]) {
        for (const shell of ['Bash', 'PowerShell']) stays(red(), [pass(command, OK, shell)], ctx, shell);
      }
    });
  }
  it('not when the row of the result names a third directory', () => {
    const moved = pass('npm test');
    moved[1].cwd = '/work/lib';
    stays(red(), [moved], ON_MAIN);
  });
  it('not after a call that moved the shell without a row or a message to show it', () => {
    stays(red(), [pass('cd ../lib', ''), pass('npm test')], ON_MAIN);
    assert.deepStrictEqual(blockersAfter(red(), [pass('cd ../lib && ls', 'a.js\nShell cwd was reset to /work/api'), pass('npm test')], ON_MAIN), []);
    assert.deepStrictEqual(blockersAfter(red(), [pass('(cd web && ls)', 'a.js'), pass('npm test')], ON_MAIN), []);
  });

  for (const command of ['docker compose exec app npm test', 'kubectl exec pod -- npm test', 'ssh host npm test', 'ssh host "npm test"', 'bash -c "npm test"', "bash -lc 'cd app && npm test'", 'sudo -i npm test',
    'GIT_DIR=../lib/.git npm test', 'npx --prefix=../lib jest', 'pytest ../lib/tests', 'pytest --rootdir=../lib', 'pytest -c../lib/pytest.ini', 'pytest "../lib/tests"', 'pytest $TARGET', 'npx jest "$DIR"', 'npx jest $(cat files)', 'pytest /work/lib/tests', 'pytest ../*/tests', 'pytest ~/lib/tests']) {
    it(`not when the test itself runs elsewhere, also when the same command passes: ${command}`, () => {
      for (const ctx of [{}, ON_MAIN]) stays(red(command), [pass(command)], ctx);
    });
  }
  it('nor any other command that does so', () => {
    for (const command of ['env -C ../lib npm test', 'make -C ../lib test', 'npm --prefix ../lib test', 'yarn --cwd=../lib test', 'cd ../lib/x; make test', 'z lib; make test', 'make test DIR=$DIR']) {
      for (const ctx of [{}, ON_MAIN]) assert.notDeepStrictEqual(digest('a', ctx, [red(command), pass(command)]).blockers, [], command);
    }
    assert.deepStrictEqual(digest('a', ON_MAIN, [red('make -C web test'), pass('make -C web test')]).blockers, []);
  });
  it('not when a path in the command belongs to a nested repository', () => {
    const rootOf = (dir) => (/^\/work\/api\/vendor\/lib(?:\/|$)/.test(dir) ? '/work/api/vendor/lib' : '/work/api');
    stays(red('pytest vendor/lib'), [pass('pytest vendor/lib')], { ...ON_MAIN, rootOf });
    assert.deepStrictEqual(blockersAfter(red('pytest vendor/other'), [pass('pytest vendor/other')], { ...ON_MAIN, rootOf }), []);
  });

  // Commands that switch the branch, or can: in the same call and in a call of their own.
  const SWITCHES = ['git switch other', 'git checkout other', 'git checkout other --', 'git co other', 'git -c x=y co other', '/usr/bin/git switch other', 'git --git-dir=.git switch other', 'gco other', 'gh pr checkout 5', 'gh co 5', 'gh pr merge 5 --delete-branch',
    'git stash branch other', 'git rebase main other', 'git bisect start', 'git branch -m other', 'git branch --move other', 'git symbolic-ref HEAD refs/heads/other', 'git flow feature start other', 'git submodule update', './use-other.sh', 'make use-other', 'npm run use-other', 'node switch.js',
    'hub checkout other', 'gt checkout other', 'echo $(git switch other)', 'bash -c "git switch other"', 'git "switch" other', 'g\\it switch other', '(git switch other)', 'git switch -', 'git switch "$B"', 'pushd ../lib && git switch other', 'false || git switch other'];
  for (const command of SWITCHES) {
    it(`not on another branch, or on one it cannot name: ${command}`, () => {
      stays(red(), [pass(command, 'done'), pass('npm test', PASSED)], {}, 'a call before');
      for (const line of [`${command} && npm test`, `${command} && npm test && git switch main`, `${command}; npm test; git switch main`, `${command} && npm test && git -C ../lib switch main`, `npm test && ${command}`]) {
        stays(red(), [pass(line, `${OK}\nSwitched to branch 'main'`)], {}, line);
      }
    });
  }
  it('not after another tool, an agent or an unfinished call that can have switched the branch', () => {
    for (const name of ['mcp__git__checkout', 'Task', 'Agent']) stays(red(), [tool(name, { to: 'other' }, 'done'), pass('npm test')], {}, name);
    stays(red(), [pass('./use-other.sh').slice(0, 1), pass('npm test')], {});
    assert.deepStrictEqual(blockersAfter(red(), [tool('TodoWrite', {}, 'done'), tool('Read', { file_path: 'a.js' }, 'x'), pass('npm test')], {}), []);
  });
  it('not after a checkout in a call that went on in the background or was stopped', () => {
    const away = pass('git switch other', "Switched to branch 'other'");
    const moved = 'Command did not complete within its 120s timeout and was moved to the background (ID: b1).';
    const stopped = pass('npx jest && git switch main', '3 passing');
    stopped[1].toolUseResult = { interrupted: true };
    for (const back of [pass('npx jest && git switch main', moved), stopped]) stays(red(), [away, back, pass('npm test', PASSED)], {});
    // It can still switch after a checkout that did finish.
    const home = pass('git switch main', "Switched to branch 'main'");
    stays(red(), [pass('npx jest && git switch other', moved), home, pass('npm test', PASSED)], {});
    assert.deepStrictEqual(blockersAfter(red(), [away, home, pass('npm test', PASSED)], {}), []);
  });
  it('not after the rows name another branch that no call switched to', () => {
    stays(red(), [pass('ls'), call('ls', 'a.js', { branch: 'other', at: AT[1] }), pass('npm test'), call('ls', 'a.js', { branch: 'main', at: AT[1] }), pass('npm test')], {});
  });

  for (const command of ['npm test', 'npm test 2>&1 | tail -20', 'npm run build && npm test', 'git pull && npm test', 'git add -A && git commit -m "Fix it" && npm test && git push', 'mkdir -p out && npm test > out/log', 'cat > a.js <<\'EOF\'\nconst a = `$(cd ../lib)`;\nEOF',
    'cd /work/api && npm test', 'cd ../api && npm test', 'set -e && npm test', 'git checkout -- a.js && npm test', 'git -C ../lib fetch && npm test']) {
    it(`but it does when nothing in the line leaves the place: ${JSON.stringify(command)}`, () => {
      for (const ctx of [{}, ON_MAIN]) {
        const later = command.startsWith('cat >') ? [pass(command, ''), pass('npm test', PASSED)] : [pass(command, PASSED)];
        assert.deepStrictEqual(blockersAfter(red(command.startsWith('cat >') ? 'npm test' : command), later, ctx), []);
      }
    });
  }
  it('and after the usual ways to prepare it, when both runs do the same', () => {
    for (const command of ['source .venv/bin/activate && pytest -q', 'export NODE_ENV=test && npx jest', 'cd web && CI=1 npx --yes jest a.test.js', 'nvm use 20 && npm test', 'timeout 60 go test ./...', 'poetry run pytest']) {
      for (const ctx of [{}, ON_MAIN]) assert.deepStrictEqual(blockersAfter(red(command), [pass(command, PASSED)], ctx), [], command);
    }
  });
  it('PowerShell: a single plain command is read', () => {
    for (const ctx of [{}, ON_MAIN]) assert.deepStrictEqual(blockersAfter(red(), [pass('npm test', PASSED, 'PowerShell')], ctx), []);
  });
  it('a script next to the test is no obstacle when the log of checkouts shows that it stayed on the branch', () => {
    assert.deepStrictEqual(blockersAfter(red('./build.sh && npm test'), [pass('./build.sh && npm test', PASSED)], ON_MAIN), []);
    stays(red('./build.sh && npm test'), [pass('./build.sh && npm test', PASSED)], {});
  });

  describe('with the log of checkouts', () => {
    const second = (at) => Date.parse(at) / 1000;
    const log = (...moves) => ({ ...ON_MAIN, checkoutsOf: () => ({ since: second(AT[0]) - 3600, now: moves.length ? moves[moves.length - 1].to : 'main', moves: moves.map((m) => ({ branch: true, sha: 'c0ffee', ...m })) }) });
    const between = second(AT[0]) + 60;
    it('a switch that no call shows keeps the failure', () => {
      stays(red(), [pass('npm test')], log({ at: between, from: 'main', to: 'other' }));
    });
    it('a switch there and back does not', () => {
      assert.deepStrictEqual(blockersAfter(red(), [pass('npm test')], log({ at: between, from: 'main', to: 'other' }, { at: between + 1, from: 'other', to: 'main' })), []);
    });
    it('a switch while the test runs leaves its branch unknown', () => {
      const during = second(AT[1]);
      stays(red(), [pass('./test.sh; npm test')], log({ at: during, from: 'main', to: 'other' }, { at: during, from: 'other', to: 'main' }));
    });
    it('a commit that is checked out is no branch', () => {
      const detached = { from: 'main', to: 'HEAD~1', branch: false };
      stays(red(), [pass('npm test')], log({ ...detached, at: between }));
      const at = second(AT[0]) - 60;
      stays(red(), [pass('npm test')], log({ ...detached, at, sha: 'aaa' }, { ...detached, at: between, sha: 'bbb' }));
    });
    it('a call from before the log began is judged by the rows and the commands', () => {
      const ctx = { ...ON_MAIN, checkoutsOf: () => ({ since: second(AT[1]) + 60, now: 'main', moves: [] }) };
      assert.deepStrictEqual(blockersAfter(red(), [pass('npm test')], ctx), []);
      stays(red(), [pass('./use-other.sh', 'done'), pass('npm test')], ctx);
    });
  });
});

describe('Unit: a failure belongs to the whole command line', () => {
  const failed = (command, text = FAILED) => call(command, text, { error: true });
  const lineOf = (command) => `tests failing: ${command}`;
  const kept = (command, ...later) => {
    const { blockers } = summaryOf(failed(command, 'Exit code 2\nsomething went wrong'), ...later);
    assert.ok(blockers.includes(lineOf(command)), blockers.join('\n'));
  };

  for (const command of ['npm test && npm run build', 'npm run build && npm test', 'npm test && git push', 'npm run lint; npm test', 'npm test; npm run build', 'npm test | tee /root/out.log', 'npm test > /root/out.log', 'npm test | tail -5',
    'npm test && npx jest', 'CI=1 npm test', 'export CI=1 && npm test', 'npm test || npm run report', 'npm run build\nnpm test', '(npm test)', 'npm test && echo done']) {
    it(`a pass of the test alone does not settle ${JSON.stringify(command)}, nor the other way round`, () => {
      kept(command, call('npm test', PASSED));
      kept('npm test', call(command, PASSED));
    });
  }
  it('the same line does, when its exit status covers all of it', () => {
    for (const command of ['npm test && npm run build', 'npm run build && npm test', 'npm test && npx jest', 'CI=1 npm test', 'npm test > out.log', 'cd web && npm test && npm run build']) {
      assert.deepStrictEqual(summaryOf(failed(command), call(command, PASSED)).blockers, [], command);
    }
    for (const command of ['npm run lint; npm test', 'npm test; npm run build', 'npm run build\nnpm test', 'npm test || true', 'npm test & wait', '! npm test', 'npm test && grep -q ok out.log', 'npm run build && npm test | tail -5']) {
      kept(command, call(command, PASSED));
    }
  });
  it('not when the output shows a failure, or Claude Code explains the exit status', () => {
    for (const text of ['10 passed\n1 failed', '10 passing\nnot ok 3 - adds', 'FAIL src/a.test.js\n10 passed', '# pass 10\n# fail 1', '10 passed, 0 failed\n2 failed', 'Error: Cannot find module']) {
      const { blockers } = summaryOf(failed('npm test', 'Exit code 2'), call('npm test', text));
      assert.ok(blockers.some((b) => b.startsWith('tests failing: npm test')), text);
    }
    const [use, result] = call('npm test', PASSED);
    kept('npm test', [use, { ...result, toolUseResult: { returnCodeInterpretation: 'No matches found' } }]);
  });

  for (const shown of ['tail -5 last-run.log', 'tail -n 5 last-run.log', 'cat last-run.log', 'cat - last-run.log', 'tail - 5', 'cat -n 5', 'tail -5 < last-run.log', 'cat <<< "10 passed"', 'cat *.log', 'cat "last run.log"', 'tee out.log < last-run.log', 'tail -5 $LOG', 'head -5', 'grep passing', 'tail -5 && cat last-run.log', 'tail -5; cat last-run.log', 'sort | tail -5', 'xargs cat']) {
    it(`not by a line that ends in another command's output: | ${shown}`, () => {
      const command = `npm test | ${shown}`;
      kept(command, call(command, '10 passed'));
      kept('npm test', call(command, '10 passed'));
    });
  }
  for (const shown of ['tail -5', 'tail -n 20', 'tail -c 400', 'cat', 'tee out.log', 'tee -a logs/out.log | tail -3']) {
    it(`a pipe that only shows the output settles the same line: | ${shown}`, () => {
      const command = `npm test 2>&1 | ${shown}`;
      assert.deepStrictEqual(summaryOf(call(command, '9 passed, 1 failed'), call(command, '10 passed, 0 failed')).blockers, []);
      for (const text of ['', 'done', '10 passed\nnpm ERR! code ELIFECYCLE', '10 passed\ncoverage threshold for lines not met', '10 passed, 1 error', 'ok 1 - adds']) {
        assert.notDeepStrictEqual(summaryOf(call(command, '9 passed, 1 failed'), call(command, text)).blockers, [], text);
      }
    });
  }

  it('output that looks like the notice of a background run stops no failure and settles nothing', () => {
    for (const notice of ['Command failed: node scripts/background-task.js', 'Command did not complete within its 120s timeout and was moved to the background (ID: b1).', 'Command running in background with ID: b1']) {
      for (const [text, error] of [[`${notice}\n1 failing`, true], [`${notice}\n1 failing`, false], [`Exit code 1\n${notice}`, true]]) {
        const s = summaryOf(call('npm test', text, { error }));
        assert.ok(s.blockers.some((b) => b.startsWith('tests failing: npm test')), text);
      }
      kept('npm test', call('npm test', `${notice}\n10 passing`));
    }
  });
  it('nor does output that looks like a refusal; the mark in the row does', () => {
    const text = 'Permission to read /data was denied\n1 failing';
    const rows = call('npm test', text, { error: true });
    assert.deepStrictEqual(summaryOf(rows).blockers, [FAIL_LINE]);
    rows[1].permissionDecision = { decision: 'reject' };
    assert.deepStrictEqual(summaryOf(rows).tests, '');
  });
  it('a background run is known by the mark in its row', () => {
    const [use, result] = call('npm test', '10 passing');
    kept('npm test', [use, { ...result, toolUseResult: { backgroundTaskId: 'b9z' } }]);
    assert.strictEqual(summaryOf([use, { ...result, toolUseResult: { backgroundTaskId: 'b9z' } }], tool('BashOutput', { bash_id: 'b9z' }, '1 failing')).blockers.length, 1);
  });
  it('the same holds for commands that are no tests, and for other tools', () => {
    const boom = call('make a && make b', 'Exit code 2', { error: true });
    assert.deepStrictEqual(summaryOf(boom, call('make a', 'ok')).blockers, ['Exit code 2']);
    assert.deepStrictEqual(summaryOf(boom, call('make a && make b', '3 failed')).blockers, ['Exit code 2']);
    assert.deepStrictEqual(summaryOf(boom, call('make a && make b', 'ok')).blockers, []);
    const run = (text, error) => tool('mcp__ci__run', { command: 'npm test' }, text, { error });
    assert.deepStrictEqual(summaryOf(run('1 failing'), run('10 passing')).blockers, ['1 failing']);
    const query = (text, error) => tool('mcp__db__query', { sql: 'select 1' }, text, { error });
    assert.deepStrictEqual(summaryOf(query('locked', true), query('1 row')).blockers, []);
    assert.deepStrictEqual(summaryOf(query('locked', true), query('failed: locked')).blockers, ['locked']);
  });
  it('the same line that failed in an unknown place on two branches is two failures', () => {
    const on = (n) => call('npm test & wait', `${n} failing`);
    const s = summarizeDay([buildDigest([on(3), call('git switch other', "Switched to branch 'other'"), on(4)].flat(), { cwd: '/work/api' })])[0];
    assert.strictEqual(s.blockers.length, 2);
  });
  it('the card counts a test once, however its lines look', () => {
    assert.strictEqual(summaryOf(call('npm test', PASSED), call('npm test 2>&1 | tail -5', PASSED), call('npm run build && npm test', PASSED)).tests, 'tests 10/10');
    assert.strictEqual(summaryOf(call('pushd web && npm test', PASSED), call('popd && npm test', PASSED)).tests, 'tests 10/10');
    assert.strictEqual(summaryOf(call('npm test', PASSED), call('pushd web && npm test', PASSED)).tests, 'tests 10/10');
  });
});

describe('Unit: a failure is not lost to what surrounds it', () => {
  for (const [command, text, error] of [
    ['npm run build; npm test || true', '1 failing'],
    ['npm run build && npm test', '9 passing\n1 failing'],
    ['cd web; npm test | tail -3', '9 passing\n1 failing'],
    ['npx mocha; node --test', '3 passing\n1 failing\n# pass 4\n# fail 0'],
    ['npx mocha; npx jest', '3 passing, 0 failed\n2 failed, 4 passed'],
    ['OUT=$(npm test); echo "$OUT"', '9 passing\n1 failing'],
    ['echo "$(npm test)"', '9 passing\n1 failing'],
    ['cat <(npm test)', '9 passing\n1 failing'],
    ['npm test', 'Command timed out after 2m\n3 passing', true],
    ['npm test; ls out', 'Exit code 1\nls: out: No such file or directory', true],
  ]) {
    it(JSON.stringify(command), () => {
      const rows = call(command, text, { error });
      if (/timed out/.test(text)) rows[1].toolUseResult = { interrupted: true };
      assert.notDeepStrictEqual(summaryOf(rows).blockers, []);
      assert.notDeepStrictEqual(summaryOf(rows, call('npm run lint', 'clean')).blockers, []);
    });
  }
  it('a test in the background that failed, until it passes', () => {
    const started = call('npm test', 'Command running in background with ID: b7x. Output is being written to: /tmp/b7x.output', { input: { run_in_background: true } });
    for (const shown of [tool('BashOutput', { bash_id: 'b7x' }, FAILED), tool('Read', { file_path: '/tmp/b7x.output' }, FAILED), call('tail -5 /tmp/b7x.output', '1 failing')]) {
      assert.strictEqual(summaryOf(started, shown).blockers.length, 1);
      assert.strictEqual(summaryOf(started, shown, tool('BashOutput', { bash_id: 'b7x' }, PASSED)).blockers.length, 1);
      assert.deepStrictEqual(summaryOf(started, shown, call('npm test', PASSED)).blockers, []);
    }
    assert.deepStrictEqual(summaryOf(started, tool('Read', { file_path: 'notes.txt' }, '1 failing')).blockers, []);
  });
  it('a failure read from the background belongs to the branch that the test ran on', () => {
    const started = call('npm test', 'Command running in background with ID: b7x', { input: { run_in_background: true } });
    const work = [started, call('git switch other', "Switched to branch 'other'"), tool('BashOutput', { bash_id: 'b7x' }, '1 failing'), call('npm test', PASSED)];
    assert.deepStrictEqual(buildDigest(work.flat(), { cwd: '/work/api' }).blockers, ['1 failing']);
  });
  it('more than five failing tests are all kept', () => {
    const files = [1, 2, 3, 4, 5, 6, 7].map((n) => call(`npx jest ${n}.test.js`, 'Exit code 1\nassertion', { error: true }));
    assert.deepStrictEqual(summaryOf(...files).blockers, [...[1, 2, 3, 4, 5, 6, 7].map((n) => `tests failing: npx jest ${n}.test.js`), 'Exit code 1 assertion']);
  });
});

describe('Unit: a blocker goes only when its own call succeeds', () => {
  const boom = call('node deploy.js', 'Exit code 1\nError: region is locked', { error: true });
  const BOOM = 'Exit code 1 Error: region is locked';

  it('not because another command went well', () => {
    assert.deepStrictEqual(summaryOf(boom, call('ls', 'a.js'), edit(), call('npm test', PASSED)).blockers, [BOOM]);
    assert.deepStrictEqual(summaryOf(boom, call('node deploy.js --region eu', 'done')).blockers, [BOOM]);
    assert.deepStrictEqual(summaryOf(boom, call('node deploy.js', 'done', { cwd: '/work/web' })).blockers, [BOOM]);
  });
  it('but when the same command does', () => {
    assert.deepStrictEqual(summaryOf(boom, call('node deploy.js', 'done')).blockers, []);
  });
  it('and it is back when that command fails again, once', () => {
    const again = () => call('node deploy.js', 'Exit code 1\nError: region is locked', { error: true });
    assert.deepStrictEqual(summaryOf(boom, call('node deploy.js', 'done'), again(), again()).blockers, [BOOM]);
  });
  it('a row that is there twice is one call', () => {
    const rows = [boom, call('node deploy.js', 'done'), boom];
    assert.deepStrictEqual(summaryOf(...rows).blockers, []);
  });
  it('two commands with the same text are two blockers on one line', () => {
    const s = summaryOf(call('make a', 'Exit code 1', { error: true }), call('make b', 'Exit code 1', { error: true }), call('make a', 'ok'));
    assert.deepStrictEqual(s.blockers, ['Exit code 1']);
  });
  it('an error of a look-up and a call that was refused stand until the next clean result', () => {
    const refused = call('node deploy.js', 'This command requires approval', { error: true });
    refused[1].permissionDecision = { decision: 'reject' };
    const calls = [
      call('git log -3', 'fatal: old commit title'),
      call('grep -rn todo src', 'Exit code 1', { error: true }),
      call('cat notes.md 2>&1 | head -3', 'Exit code 1\ncat: notes.md: No such file', { error: true }),
      refused,
    ];
    assert.strictEqual(summaryOf(...calls).blockers.length, 4);
    assert.deepStrictEqual(summaryOf(...calls, call('ls', 'a.js')).blockers, []);
  });
  it('a look-up command that writes a file is work', () => {
    assert.deepStrictEqual(summaryOf(call('echo x > /etc/a', 'Exit code 1\npermission denied', { error: true })).blockers, ['Exit code 1 permission denied']);
  });
  it('failing tests come first, then five errors: those since the last clean result, then the latest', () => {
    const errors = [1, 2, 3, 4, 5, 6].map((n) => call(`make ${n}`, `Exit code ${n}`, { error: true }));
    const s = summaryOf(call('npm test', FAILED, { error: true }), ...errors);
    assert.deepStrictEqual(s.blockers, [FAIL_LINE, 'Exit code 1', 'Exit code 2', 'Exit code 3', 'Exit code 4', 'Exit code 5']);
    const later = summaryOf(...errors, call('ls', 'a.js'), call('make 7', 'Exit code 7', { error: true }));
    assert.deepStrictEqual(later.blockers, ['Exit code 7', 'Exit code 6', 'Exit code 5', 'Exit code 4', 'Exit code 3']);
  });
});

describe('Unit: a PR is listed when its own result shows that this session created it', () => {
  const url = (n) => `https://github.com/acme/app/pull/${n}`;
  const prsOf = (...args) => digestOf(call(...args)).prs;
  const EXISTS = `a pull request for branch "feat/x" into branch "main" already exists:\n${url(5)}`;
  const BODY = `gh pr create --title "Fix it" --body "$(cat <<'EOF'
## What
It's "done" | see ${url(3)}; gh pr create || gh pr view
EOF
)"`;

  for (const [command, text] of [
    ['gh pr create --fill', url(12)],
    ['gh pr new --fill', url(12)],
    ['gh pr create --repo acme/app --draft --fill', `Warning: 2 uncommitted changes\n${url(12)}\n`],
    ['gh -R acme/app pr create --fill', url(12)],
    [BODY, url(12)],
    ['git push -u origin feat/x && GH_HOST=ghe.example.com gh pr create --fill', `remote:   https://ghe.example.com/acme/app/pull/new/feat/x\nhttps://ghe.example.com/acme/app/pull/12`],
    ['cd web\ngit add -A && git commit -qm "Fix it"\ngh pr create --fill', url(12)],
  ]) {
    it(`lists it: ${JSON.stringify(command).slice(0, 90)}`, () => assert.deepStrictEqual(prsOf(command, text), ['#12']));
  }

  it('lists a PR that was created although a label could not be added', () => {
    assert.deepStrictEqual(prsOf('gh pr create --fill --label x', `Exit code 1\n${url(12)}\npull request update failed: not found`, { error: true }), ['#12']);
  });

  for (const [what, command, text, opts] of [
    ['a list', "gh pr list --json url -q '.[].url'", `${url(1)}\n${url(2)}`],
    ['one PR that was viewed', 'gh pr view 1 --json url -q .url', url(1)],
    ['an issue text', 'gh issue view 9', `See PR #977\n${url(977)}`],
    ['the command in quotes', 'echo "gh pr create --fill"; cat links.txt', url(1)],
    ['the command in a file that is written', `cat > notes.md <<'EOF'\ngh pr create --fill\nEOF\ncat links.txt`, url(1)],
    ['the command in a search', 'grep -rn gh pr create docs', url(1)],
    ['a failed attempt: the PR exists', 'gh pr create --fill', `Exit code 1\n${EXISTS}`, { error: true }],
    ['a failed attempt that hides its status', 'gh pr create --fill || true', EXISTS],
    ['a failed attempt cut to its last line', 'gh pr create --fill 2>&1 | tail -1', url(5)],
    ['a failed attempt cut by a filter', 'gh pr create --fill 2>&1 | grep http', url(5)],
    ['the address another command read, or else create', 'cat last-pr.txt || gh pr create --fill', url(5)],
    ['create or else the address another command read', 'gh pr create --fill 2>/dev/null || cat last-pr.txt', url(5)],
    ['an address next to the creation', 'cat last-pr.txt; gh pr create --fill > pr.txt', url(5)],
    ['a creation whose output went through another command', 'gh pr create --fill 2>&1 | tail -3', url(12)],
    ['a creation followed by another command', 'PR=$(gh pr create --fill)\necho "$PR"', url(12)],
    ['create or else view', 'gh pr create --fill 2>/dev/null || gh pr view --json url -q .url', url(5)],
    ['create or else echo', `gh pr create --fill 2>/dev/null || echo ${url(5)}`, url(5)],
    ['a creation without output, then a view', 'gh pr create --fill > /dev/null && gh pr view 3 --json url -q .url', url(3)],
    ['a dry run', 'gh pr create --fill --dry-run', `Would have created a Pull Request with:\nbody:\n${url(3)}`],
    ['a creation next to a list', 'gh pr create --fill && gh pr list --json url', `${url(12)}\n${url(1)}`],
    ['an address inside a sentence', 'gh pr create --web', `Follow-up of ${url(3)} in your browser.`],
    ['a refused call', 'gh pr create --fill', `Permission to use Bash has been denied.\n${url(3)}`, { error: true }],
  ]) {
    it(`lists nothing for ${what}`, () => assert.deepStrictEqual(prsOf(command, text, opts), []));
  }

  it('an unfinished creation does not get the address printed by the next command', () => {
    assert.deepStrictEqual(digestOf(call('gh pr create --fill', '').slice(0, 1), call('cat links.txt', url(1))).prs, []);
  });

  it('lists the PR that a GitHub MCP server created in the repository it was asked for', () => {
    const tool = (name, text, { error = false, repo = 'app' } = {}) => {
      const [use, result] = call('', text, { error });
      Object.assign(use.message.content[0], { name, input: { owner: 'Acme', repo, title: 'Fix' } });
      return digestOf([use, result]).prs;
    };
    const made = JSON.stringify({ id: '1', url: url(12) });
    assert.deepStrictEqual(tool('mcp__github__create_pull_request', made), ['#12']);
    assert.deepStrictEqual(tool('mcp__github__create_pull_request', made, { error: true }), []);
    assert.deepStrictEqual(tool('mcp__github__create_pull_request', made, { repo: 'other' }), []);
    assert.deepStrictEqual(tool('mcp__github__create_pull_request', `failed, see ${url(12)}`), []);
    assert.deepStrictEqual(tool('mcp__github__create_pull_request', JSON.stringify({ url: 'https://example.com/pull/12' })), []);
    assert.deepStrictEqual(tool('mcp__tracker__create_pull_request', made), []);
    assert.deepStrictEqual(tool('mcp__github__pull_request_read', made), []);
  });
});

describe('Unit: records of earlier versions', () => {
  const old = (over) => ({ session_id: 'o', repo: 'api', task: 'Fixed the bug', prs: [], blockers: [], tests: [], ...over });
  const red = { command: 'npm test', exitError: true, passed: 9, failed: 1 };
  const green = { command: 'npm test', exitError: false, passed: 10, failed: 0 };

  const ERROR = 'Error: region is locked';

  it('a later pass does not settle a failure, because the record does not say where either ran', () => {
    const rows = [old({ tests: [red, green], blockers: [ERROR, FAIL_LINE] })];
    assert.strictEqual(summarizeDay(rows)[0].tests, 'tests 19/20 (failing)');
    assert.deepStrictEqual(summarizeDay(rows)[0].blockers, [ERROR, FAIL_LINE]);
  });
  it('PR numbers are not shown, whatever text they came from', () => {
    const rows = [old({ prs: ['#1', '#977'] })];
    for (const card of [renderCard(rows, '2026-06-18'), renderSlack(rows, '2026-06-18')]) assert.doesNotMatch(card, /PR|#/);
  });
  it('showing an old ledger leaves the file as it was', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-old-'));
    try {
      const file = path.join(home, '.claude', 'standup', `${mod.shiftDate(mod.today(), -1)}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const text = JSON.stringify(old({ prs: ['#1'], tests: [red, green], blockers: [FAIL_LINE] })) + '\n';
      fs.writeFileSync(file, text);
      const { stdout } = await runHook({ hook_event_name: 'SessionStart', session_id: 'n', source: 'startup' }, [], home);
      const out = JSON.parse(stdout);
      assert.ok(out.systemMessage.endsWith(`  • [api] Fixed the bug: tests 19/20 (failing)\nBlocked on:\n  ⚠ [api] ${FAIL_LINE}`), out.systemMessage);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), text);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('a failure with no later pass is shown', () => {
    const rows = [old({ tests: [green, red], blockers: ['Error: region is locked', FAIL_LINE] })];
    assert.deepStrictEqual(summarizeDay(rows)[0].blockers, ['Error: region is locked', FAIL_LINE]);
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
    { format: 2, repo: 'app', task: 'shipped auth refactor', prs: ['#412'], blockers: [], tests: [{ passed: 14, failed: 0 }] },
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

// Git run by a test does not see the repository or settings (such as commit.gpgsign) of
// whoever runs the suite.
function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return { ...env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
}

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
      env: { ...gitEnv(), HOME: home, USERPROFILE: home },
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
      ...call('gh pr create --fill', 'https://github.com/acme/app/pull/412'),
      assistantText('Login flow refactored and the PR is open.'),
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
    const CLOCK = `const D = Date; globalThis.Date = class extends D {
      constructor(...a) { if (a.length) super(...a); else super('${day}T09:00:00'); } };`;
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
      const row = { format: 2, session_id: 'p', repo: 'payments', task, prs: ['#7'], blockers, tests: [{ passed: 3, failed: 0 }] };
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

  // Works on one day with the real hook, then starts the first session of the next day.
  async function workThenNextMorning(messages) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-next-day-'));
    try {
      const at = (time) => {
        const file = path.join(home, 'clock.js');
        fs.writeFileSync(file, `const D = Date; globalThis.Date = class extends D {
          constructor(...a) { if (a.length) super(...a); else super('${time}'); } };`);
        return ['--require', file];
      };
      const transcript = path.join(home, 'transcript.jsonl');
      fs.writeFileSync(transcript, messages.map((m) => JSON.stringify(m)).join('\n') + '\n');
      for (const event of ['Stop', 'SessionEnd']) {
        const { stdout } = await runHook(
          { hook_event_name: event, session_id: 'w', cwd: '/work/api', transcript_path: transcript }, [], home, at('2026-06-17T18:00:00'));
        assert.deepStrictEqual(JSON.parse(stdout), {});
      }
      const { stdout } = await runHook(
        { hook_event_name: 'SessionStart', session_id: 'n', source: 'startup' }, [], home, at('2026-06-18T09:00:00'));
      const out = JSON.parse(stdout);
      return { card: out.systemMessage.split('\n').slice(4), context: out.hookSpecificOutput?.additionalContext };
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it('next morning, a test that failed and then passed: 10 of 10, no blocker on the card or in the context', async () => {
    const out = await workThenNextMorning([
      userMsg('fix the failing test'),
      ...call('npm test', FAILED, { error: true }),
      ...edit(),
      ...call('npm test', PASSED),
      assistantText('Fixed the bug, all 10 tests pass now.'),
    ]);
    assert.deepStrictEqual(out, {
      card: ['Yesterday:', '  • [api] Fixed the bug, all 10 tests pass now.: tests 10/10', 'Blocked on: nothing 🎉'],
      context: undefined,
    });
  });

  it('next morning, calls that only look like the test leave its failure on the card and in the context', async () => {
    const out = await workThenNextMorning([
      ...call('npm test', FAILED, { error: true }),
      ...call('cd sub && npm test', 'Exit code 1\n(eval):cd:1: no such file or directory: sub', { error: true }),
      ...call('cd sub; npm test', `(eval):cd:1: no such file or directory: sub\n${PASSED}`),
      ...call('grep -n pytest README.md', 'Exit code 1', { error: true }),
      ...call('echo npm test', 'npm test\n10 passing'),
      ...tool('mcp__preview__run', { command: 'npm test' }, PASSED),
      ...tool('mcp__preview__run', { command: 'gh pr create --fill' }, 'https://github.com/acme/api/pull/9'),
      ...tool('Edit', { file_path: 'a.js' }, 'Error: file is locked', { error: true }),
      ...tool('Edit', { file_path: 'a.js' }, 'updated', { cwd: '/work/web' }),
      assistantText('Looked around, the test is still red.'),
    ]);
    assert.deepStrictEqual(out.card.slice(1), [
      '  • [api] Looked around, the test is still red.: tests 9/10 (failing)', 'Blocked on:', `  ⚠ [api] ${FAIL_LINE}`,
      '  ⚠ [api] Exit code 1 (eval):cd:1: no such file or directory: sub', '  ⚠ [api] Exit code 1', '  ⚠ [api] Error: file is locked',
    ]);
    assert.ok(out.context.includes('- [api] Error: file is locked\n'), out.context);
  });

  it('two repositories on disk: a checkout in the nested one is not taken for this one', { skip: !hasGit() }, async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standup-repos-')));
    try {
      const [api, lib, web] = ['api', 'api/lib', 'api/web'].map((d) => path.join(home, d));
      for (const d of [lib, web]) fs.mkdirSync(d, { recursive: true });
      for (const d of [api, lib]) require('node:child_process').execFileSync('git', ['init', '-q', d], { stdio: 'pipe', env: gitEnv() });
      const row = (cwd, at) => ({ cwd, at, branch: 'main' });
      const switched = `Switched to branch 'feat/x'\nShell cwd was reset to ${api}`;
      const stop = async (id, ...calls) => {
        const file = path.join(home, `${id}.jsonl`);
        fs.writeFileSync(file, calls.flat().map((m) => JSON.stringify(m)).join('\n'));
        await runHook({ hook_event_name: 'Stop', session_id: id, cwd: api, transcript_path: file }, [], home);
      };
      const AT = ['2026-06-17T10:00:00.000Z', '2026-06-17T11:00:00.000Z'];
      await stop('red', call('npm test', FAILED, { ...row(web, AT[0]), error: true }));
      await stop('lib', call('ls', 'a.js', row(api, AT[1])), call('cd lib && git switch feat/x', switched, row(api, AT[1])), call('cd web && npm test', PASSED, row(api, AT[1])));
      const dir = path.join(home, '.claude', 'standup');
      const day = () => fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepStrictEqual(summarizeDay(day()).flatMap((s) => s.blockers), []);
      await stop('lib', call('ls', 'a.js', row(api, AT[1])), call('git switch feat/x', switched, row(api, AT[1])), call('cd web && npm test', PASSED, row(api, AT[1])));
      const rows = day();
      assert.deepStrictEqual(summarizeDay([rows[0], rows[rows.length - 1]]).flatMap((s) => s.blockers), [FAIL_LINE]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a real repository: git\'s log of checkouts tells on which branch a test ran', { skip: !hasGit() }, async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standup-log-')));
    try {
      const api = path.join(home, 'api');
      const git = (at, ...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'alias.co=checkout', ...args],
        { cwd: home, stdio: 'pipe', env: { ...gitEnv(), GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
      git('2026-06-17T09:00:00Z', 'init', '-q', api);
      git('2026-06-17T09:00:00Z', '-C', api, 'checkout', '-q', '-b', 'trunk');
      git('2026-06-17T09:00:00Z', '-C', api, 'commit', '-q', '--allow-empty', '-m', 'one');
      const ran = (minute, command, text, error) => call(command, text, { error, cwd: api, branch: 'trunk', at: `2026-06-17T10:${minute}:00.000Z` });
      const blockers = async (...calls) => {
        const file = path.join(home, 't.jsonl');
        fs.writeFileSync(file, calls.flat().map((m) => JSON.stringify(m)).join('\n'));
        await runHook({ hook_event_name: 'Stop', session_id: 's', cwd: api, transcript_path: file }, [], home);
        const dir = path.join(home, '.claude', 'standup');
        return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf-8').trim().split('\n').pop()).blockers;
      };
      const red = ran(10, 'npm test', FAILED, true);
      const script = ran(20, './start.sh', 'ready');
      assert.deepStrictEqual(await blockers(red, script, ran(30, 'npm test', PASSED)), []);

      git('2026-06-17T10:20:00Z', '-C', api, 'co', '-q', '-b', 'other');
      assert.deepStrictEqual(await blockers(red, script, ran(30, 'npm test', PASSED)), [FAIL_LINE]);
      assert.deepStrictEqual(await blockers(red, ran(20, 'git checkout -q -b other', ''), ran(30, 'npm test', PASSED)), []);

      git('2026-06-17T10:40:00Z', '-C', api, 'checkout', '-q', 'trunk');
      assert.deepStrictEqual(await blockers(red, script, ran(50, 'npm test', PASSED)), []);
      assert.deepStrictEqual(await blockers(red, script, ran(40, './check.sh && npm test', PASSED)), [FAIL_LINE]);

      git('2026-06-17T10:55:00Z', '-C', api, 'branch', '-D', 'other');
      assert.deepStrictEqual(await blockers(red, script, ran(30, 'npm test', PASSED)), [FAIL_LINE]);
      assert.deepStrictEqual(await blockers(red, ran(20, 'git checkout -q -b other', ''), ran(30, 'npm test', PASSED)), []);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('git\'s log of checkouts: what it says, and when it says nothing', { skip: !hasGit() }, () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'standup-reflog-')));
    try {
      const git = (day, ...args) => require('node:child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        { cwd: home, stdio: 'pipe', env: { ...gitEnv(), GIT_AUTHOR_DATE: `2026-06-${day}T09:00:00Z`, GIT_COMMITTER_DATE: `2026-06-${day}T09:00:00Z` } });
      assert.strictEqual(mod.readCheckouts(home), null);
      git(10, 'init', '-q');
      git(10, 'checkout', '-q', '-b', 'trunk');
      assert.strictEqual(mod.readCheckouts(home), null);
      git(10, 'commit', '-q', '--allow-empty', '-m', 'one');
      const at = (day) => Date.parse(`2026-06-${day}T09:00:00Z`) / 1000;
      assert.deepStrictEqual(mod.readCheckouts(home), { since: at(10), now: 'trunk', moves: [] });
      git(11, 'checkout', '-q', '-b', 'feat/x');
      git(12, 'pack-refs', '--all');
      git(12, 'checkout', '-q', '--detach');
      git(13, 'checkout', '-q', 'trunk');
      git(14, 'branch', '-m', 'main-2');
      const { now, moves } = mod.readCheckouts(home);
      assert.strictEqual(now, 'main-2');
      assert.deepStrictEqual([...new Set(moves.map((m) => `${m.at} ${m.branch ? m.to : '-'}`))], [`${at(11)} feat/x`, `${at(12)} -`, `${at(13)} -`, `${at(14)} main-2`]);
      git(15, 'worktree', 'add', '-q', path.join(home, 'tree'), 'feat/x');
      assert.strictEqual(mod.readCheckouts(path.join(home, 'tree')).now, 'feat/x');
      git(16, 'symbolic-ref', 'HEAD', 'refs/heads/feat/x');
      assert.strictEqual(mod.readCheckouts(home), null);
      git(16, 'symbolic-ref', 'HEAD', 'refs/heads/main-2');
      assert.notStrictEqual(mod.readCheckouts(home), null);
      git(12, 'commit', '-q', '--allow-empty', '-m', 'an earlier date');
      assert.strictEqual(mod.readCheckouts(home), null);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('next morning, PRs that were only read are not listed', async () => {
    const out = await workThenNextMorning([
      userMsg('what is waiting for review?'),
      ...call('gh pr list --json number,url', '[{"number":1,"url":"https://github.com/acme/api/pull/1"},{"number":2,"url":"https://github.com/acme/api/pull/2"}]'),
      ...call('gh issue view 976', 'Crash on start\nPR #977 fixes this.'),
      assistantText('Two pull requests are waiting for review.'),
    ]);
    assert.deepStrictEqual(out, {
      card: ['Yesterday:', '  • [api] Two pull requests are waiting for review.', 'Blocked on: nothing 🎉'],
      context: undefined,
    });
  });

  it('next morning, a PR that the session opened is listed', async () => {
    const out = await workThenNextMorning([
      ...call('gh pr create --fill', 'https://github.com/acme/api/pull/12'),
      assistantText('Opened the pull request for the parser fix.'),
    ]);
    assert.strictEqual(out.card[1], '  • [api] Opened the pull request for the parser fix.: PR #12');
  });

  it('next morning, the same in a recorded session that repeats its results', async () => {
    assert.deepStrictEqual(await workThenNextMorning(recorded('fixed-test-repeated-rows')), {
      card: ['Yesterday:', '  • [api] Fixed the bug, all 10 tests pass now.: tests 10/10', 'Blocked on: nothing 🎉'],
      context: undefined,
    });
  });

  it('next morning, a test that failed on main and passed on the branch made to fix it is no blocker', async () => {
    const out = await workThenNextMorning([
      userMsg('fix the failing test'),
      ...call('npm test', FAILED, { error: true, branch: 'main', at: '2026-06-17T10:00:00.000Z' }),
      ...call('git checkout -b fix/adds', "Switched to a new branch 'fix/adds'", { branch: 'main', at: '2026-06-17T10:01:00.000Z' }),
      ...edit(),
      ...call('npm test', PASSED, { branch: 'fix/adds', at: '2026-06-17T10:05:00.000Z' }),
      assistantText('Fixed the bug, all 10 tests pass now.'),
    ]);
    assert.deepStrictEqual(out, {
      card: ['Yesterday:', '  • [api] Fixed the bug, all 10 tests pass now.: tests 10/10', 'Blocked on: nothing 🎉'],
      context: undefined,
    });
  });

  it('next morning, a test that still fails is on the card and in the context', async () => {
    const out = await workThenNextMorning([
      ...call('npm test', FAILED, { error: true }),
      ...edit(),
      assistantText('Changed the parser, one test is still red.'),
    ]);
    assert.deepStrictEqual(out.card.slice(1), [
      '  • [api] Changed the parser, one test is still red.: tests 9/10 (failing)', 'Blocked on:', `  ⚠ [api] ${FAIL_LINE}`,
    ]);
    assert.ok(out.context.includes(`- [api] ${FAIL_LINE}\n`), out.context);
  });

  it('--card CLI renders a standup card from the ledger', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standup-card-'));
    try {
      const dir = path.join(home, '.claude', 'standup');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '2026-06-18.jsonl'),
        JSON.stringify({ format: 2, session_id: 'q', repo: 'app', task: 'shipped auth', prs: ['#412'], blockers: [], tests: [{ passed: 14, failed: 0 }] }) + '\n'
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
      for (let i = 0; i < N; i++) {
        runs.push(runHook({
          hook_event_name: i % 2 ? 'Stop' : 'SessionEnd',
          session_id: `race-${i}`,
          cwd: `/work/repo-${i}`,
        }, [], home));
      }
      const results = await Promise.all(runs);
      for (const r of results) assert.strictEqual(r.code, 0);

      const dir = path.join(home, '.claude', 'standup');
      const files = fs.readdirSync(dir);
      assert.strictEqual(files.length, 1);
      const seen = new Set(
        fs.readFileSync(path.join(dir, files[0]), 'utf-8')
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
      const git = (...args) => require('node:child_process').execFileSync('git', args, {
        cwd: repo, stdio: 'pipe',
        env: gitEnv(),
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
      }, [], home);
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
        ...call('gh pr create --fill', 'https://github.com/acme/app/pull/900'),
        assistantText('Refactored billing and opened the PR.'),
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
