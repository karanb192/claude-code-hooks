#!/usr/bin/env node
/**
 * Tests for session-logger.js
 *
 * Run: node --test plugins/session-logger/tests/session-logger.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Isolate session notes into a temp dir for every test run.
const TMP_SESSIONS = fs.mkdtempSync(path.join(os.tmpdir(), 'session-logger-test-'));
process.env.CC_SESSION_LOG_DIR = TMP_SESSIONS;
// Keep ambient overrides out so the default-truncation tests see a clean env.
delete process.env.CC_SESSION_BASH_TRUNCATE;

const SCRIPT_PATH = path.join(__dirname, '../session-logger.js');
const {
  gitInfo,
  sessionFilePath,
  findExistingFile,
  appendUnderSection,
  redactSecrets,
  handleSessionStart,
  handlePostToolUse,
  handleSessionEnd,
} = require('../session-logger.js');

// ─────────────────────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────────────────────

function runHook(payload, extraEnv = {}, nodeArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [...nodeArgs, SCRIPT_PATH], {
      env: { ...process.env, CC_SESSION_LOG_DIR: TMP_SESSIONS, ...extraEnv },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    child.on('close', code => {
      try {
        resolve({ code, output: JSON.parse(stdout.trim() || '{}'), stderr });
      } catch (e) {
        reject(new Error(`Failed to parse: ${stdout}`));
      }
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function cleanSessionsDir() {
  for (const f of fs.readdirSync(TMP_SESSIONS)) {
    fs.unlinkSync(path.join(TMP_SESSIONS, f));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit: sessionFilePath
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: sessionFilePath()', () => {
  it('builds deterministic path from session_id + timestamp', () => {
    const p = sessionFilePath('abcd1234efgh', '2026-04-18T14:32:00Z', '/tmp/foo');
    assert.match(p, /2026-04-18_1432_abcd1234\.md$/);
  });

  it('pads single-digit hours/minutes', () => {
    const p = sessionFilePath('xx', '2026-01-02T03:04:00Z', '/tmp');
    assert.match(p, /2026-01-02_0304_xx\.md$/);
  });

  it('handles missing session_id', () => {
    const p = sessionFilePath(undefined, '2026-04-18T14:32:00Z', '/tmp');
    assert.match(p, /_unknown\.md$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: findExistingFile
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: findExistingFile()', () => {
  beforeEach(cleanSessionsDir);

  it('returns null when no file matches', () => {
    assert.strictEqual(findExistingFile('nomatch'), null);
  });

  it('finds a file by short session id suffix', () => {
    const target = path.join(TMP_SESSIONS, '2026-04-18_1432_abcd1234.md');
    fs.writeFileSync(target, '# test');
    assert.strictEqual(findExistingFile('abcd1234efgh'), target);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: appendUnderSection
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: appendUnderSection()', () => {
  let tmpFile;
  beforeEach(() => {
    tmpFile = path.join(TMP_SESSIONS, 'section-test.md');
    fs.writeFileSync(tmpFile, '## Files Touched\n\n## Commands Run\n\n');
  });

  it('inserts entry under the right section', () => {
    appendUnderSection(tmpFile, '## Files Touched', '- wrote foo');
    const body = fs.readFileSync(tmpFile, 'utf8');
    assert.ok(body.includes('## Files Touched\n- wrote foo'));
    assert.ok(body.indexOf('- wrote foo') < body.indexOf('## Commands Run'));
  });

  it('creates the section if missing', () => {
    fs.writeFileSync(tmpFile, '# Start\n');
    appendUnderSection(tmpFile, '## Files Touched', '- wrote foo');
    const body = fs.readFileSync(tmpFile, 'utf8');
    assert.ok(body.includes('## Files Touched'));
    assert.ok(body.includes('- wrote foo'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: gitInfo
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: gitInfo()', () => {
  it('returns branch for a real git repo', () => {
    const info = gitInfo(path.dirname(__filename));
    assert.ok(info.branch === null || typeof info.branch === 'string');
  });

  it('returns nulls for a non-git path', () => {
    const info = gitInfo('/tmp');
    assert.strictEqual(info.branch, null);
    assert.strictEqual(info.repo, null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: SessionStart event
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: SessionStart', () => {
  beforeEach(cleanSessionsDir);

  it('creates a new session note with frontmatter', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'SessionStart',
      session_id: 'sess-aaaa1111',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});

    const files = fs.readdirSync(TMP_SESSIONS).filter(f => f.endsWith('.md'));
    assert.strictEqual(files.length, 1);
    const body = fs.readFileSync(path.join(TMP_SESSIONS, files[0]), 'utf8');
    assert.ok(body.startsWith('---\n'));
    assert.ok(body.includes('session_id: sess-aaaa1111'));
    assert.ok(body.includes('## Files Touched'));
    assert.ok(body.includes('## Commands Run'));
  });

  it('appends resume marker instead of overwriting on duplicate SessionStart', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-bbbb2222', cwd: '/tmp' });
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-bbbb2222', cwd: '/tmp' });
    const files = fs.readdirSync(TMP_SESSIONS).filter(f => f.endsWith('.md'));
    assert.strictEqual(files.length, 1, 'should not duplicate');
    const body = fs.readFileSync(path.join(TMP_SESSIONS, files[0]), 'utf8');
    assert.ok(body.includes('Resumed at'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: PostToolUse event
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: PostToolUse', () => {
  beforeEach(cleanSessionsDir);

  it('appends file path under "Files Touched" for Edit', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-cccc3333', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sess-cccc3333',
      tool_name: 'Edit',
      tool_input: { file_path: '/tmp/foo.js', old_string: 'a', new_string: 'b' },
    });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('edited'));
    assert.ok(body.includes('/tmp/foo.js'));
  });

  it('appends command under "Commands Run" for Bash, truncated to first line', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-dddd4444', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sess-dddd4444',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la\necho multi-line-should-not-appear' },
    });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('ls -la'));
    assert.ok(!body.includes('multi-line-should-not-appear'));
  });

  it('ignores unsupported tools (e.g. Grep)', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-eeee5555', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sess-eeee5555',
      tool_name: 'Grep',
      tool_input: { pattern: 'foo' },
    });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(!body.includes('foo'), 'Grep should not produce an entry');
  });

  it('no-ops (no crash) when session file does not exist', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sess-orphaned',
      tool_name: 'Edit',
      tool_input: { file_path: '/tmp/x.js' },
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: SessionEnd event
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: SessionEnd', () => {
  beforeEach(cleanSessionsDir);

  it('writes end timestamp into frontmatter and a Session End section', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-ffff6666', cwd: '/tmp' });
    await runHook({ hook_event_name: 'SessionEnd', session_id: 'sess-ffff6666', cwd: '/tmp' });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(/^ended: \d{4}-/m.test(body));
    assert.ok(body.includes('## Session End'));
  });

  it('no-ops when session file does not exist', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'SessionEnd',
      session_id: 'sess-nofile',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('is idempotent: duplicate SessionEnd does not double-append', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-gggg7777', cwd: '/tmp' });
    await runHook({ hook_event_name: 'SessionEnd', session_id: 'sess-gggg7777', cwd: '/tmp' });
    await runHook({ hook_event_name: 'SessionEnd', session_id: 'sess-gggg7777', cwd: '/tmp' });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    const matches = body.match(/## Session End/g) || [];
    assert.strictEqual(matches.length, 1, 'Session End section should appear exactly once');
  });

  it('records a new end time and git status when a resumed session ends', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'session-logger-repo-'));
    try {
      execSync('git init -q', { cwd: repo, stdio: 'pipe' });
      const sid = 'sess-iiii9999';
      const send = (hook_event_name, extra) => runHook({ hook_event_name, session_id: sid, cwd: repo, ...extra });
      const note = () => fs.readFileSync(findExistingFile(sid), 'utf8');
      const endedLine = () => note().match(/^ended:.*$/m)[0];

      await send('SessionStart', { source: 'startup' });
      fs.writeFileSync(path.join(repo, 'first.txt'), '');
      await send('SessionEnd');
      const firstEnd = endedLine();
      assert.match(firstEnd, /^ended: \d{4}-/);

      await send('SessionStart', { source: 'resume' });
      assert.strictEqual(endedLine(), 'ended:', 'a resumed session has not ended yet');

      fs.writeFileSync(path.join(repo, 'second.txt'), '');
      await send('SessionEnd');
      await send('SessionEnd'); // a duplicate is still a no-op

      assert.match(endedLine(), /^ended: \d{4}-/);
      assert.notStrictEqual(endedLine(), firstEnd);
      const [, first, second, ...rest] = note().split('## Session End');
      assert.strictEqual(rest.length, 0, 'one Session End section per real ending');
      assert.ok(first.includes('?? first.txt') && !first.includes('second.txt'));
      assert.ok(second.includes('?? first.txt') && second.includes('?? second.txt'));
      assert.ok(second.includes(`**Ended:** ${endedLine().slice('ended: '.length)}`));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps the leading space of the first git status line', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'session-logger-repo-'));
    try {
      const git = args => execSync(`git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false ${args}`, { cwd: repo, stdio: 'pipe' });
      git('init -q');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
      git('add a.txt');
      git('commit -q -m init');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');

      await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-jjjj0000', cwd: repo });
      await runHook({ hook_event_name: 'SessionEnd', session_id: 'sess-jjjj0000', cwd: repo });
      const body = fs.readFileSync(findExistingFile('sess-jjjj0000'), 'utf8');
      assert.ok(body.includes('```\n M a.txt\n```'), 'an unstaged change must not read as staged');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('ignores Stop events (fires per-turn, not per-session)', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-hhhh8888', cwd: '/tmp' });
    await runHook({ hook_event_name: 'Stop', session_id: 'sess-hhhh8888', cwd: '/tmp' });
    const f = fs.readdirSync(TMP_SESSIONS)[0];
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(!body.includes('## Session End'), 'Stop should not finalize the note');
    assert.ok(!/^ended: \d{4}-/m.test(body), 'Stop should not fill ended timestamp');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: malformed input
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: error handling', () => {
  it('returns {} on malformed JSON', async () => {
    const child = spawn('node', [SCRIPT_PATH], {
      env: { ...process.env, CC_SESSION_LOG_DIR: TMP_SESSIONS },
    });
    let stdout = '';
    const result = await new Promise(resolve => {
      child.stdout.on('data', d => stdout += d);
      child.on('close', code => resolve({ code, output: stdout.trim() }));
      child.stdin.write('not json');
      child.stdin.end();
    });
    assert.strictEqual(result.output, '{}');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: redactSecrets
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: redactSecrets()', () => {
  beforeEach(cleanSessionsDir);

  it('masks sensitive env-style assignments', () => {
    const out = redactSecrets('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIabc123 aws s3 ls');
    assert.ok(out.includes('AWS_SECRET_ACCESS_KEY=***'));
    assert.ok(!out.includes('wJalrXUtnFEMIabc123'));
  });

  it('masks --password / --token flag values', () => {
    assert.ok(redactSecrets('mysql --password=Hunter2secret -e x').includes('--password=***'));
    assert.ok(redactSecrets('deploy --token abcdef123456').includes('--token ***'));
  });

  it('masks Bearer tokens and well-known key prefixes', () => {
    assert.ok(!redactSecrets('curl -H "Authorization: Bearer ghp_abcd1234efgh"').includes('ghp_abcd1234efgh'));
    assert.ok(redactSecrets('echo sk-proj-ABCDEF123456').includes('sk-***'));
  });

  it('leaves ordinary commands untouched (no false positives)', () => {
    const cmd = 'git clone https://github.com/foo/bar && cp -pr a b';
    assert.strictEqual(redactSecrets(cmd), cmd);
  });

  it('redacts inline secrets end-to-end via PostToolUse', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'sess-redact01', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'sess-redact01',
      tool_name: 'Bash',
      tool_input: { command: 'GITHUB_TOKEN=ghp_supersecretvalue123 gh pr view' },
    });
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(!body.includes('ghp_supersecretvalue123'), 'raw secret must not be logged');
    assert.ok(body.includes('GITHUB_TOKEN=***'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Env override: CC_SESSION_BASH_TRUNCATE
// ─────────────────────────────────────────────────────────────────────────────

describe('Env override: CC_SESSION_BASH_TRUNCATE', () => {
  beforeEach(cleanSessionsDir);

  it('defaults to 200 when env is unset', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'trunc-def', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'trunc-def',
      tool_name: 'Bash',
      tool_input: { command: 'a'.repeat(250) },
    });
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('a'.repeat(200) + '…'), 'should truncate at 200 chars');
    assert.ok(!body.includes('a'.repeat(201)), 'should not log past 200 chars');
  });

  it('never ends the shortened command in half a character', async () => {
    const rocket = '\u{1F680}';
    await runHook({ hook_event_name: 'SessionStart', session_id: 'trunc-emoji', cwd: '/tmp' });
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'trunc-emoji',
      tool_name: 'Bash',
      tool_input: { command: 'a'.repeat(199) + rocket + 'b'.repeat(20) },
    });
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('`' + 'a'.repeat(199) + rocket + '…`'), 'the 200th character is logged whole');
    assert.ok(!body.includes('\uFFFD'), 'no replacement character');
  });

  it('counts the limit in characters, not in UTF-16 units', async () => {
    const rocket = '\u{1F680}';
    const env = { CC_SESSION_BASH_TRUNCATE: '5' };
    await runHook({ hook_event_name: 'SessionStart', session_id: 'trunc-count', cwd: '/tmp' }, env);
    await runHook({ hook_event_name: 'PostToolUse', session_id: 'trunc-count', tool_name: 'Bash', tool_input: { command: rocket.repeat(5) } }, env);
    await runHook({ hook_event_name: 'PostToolUse', session_id: 'trunc-count', tool_name: 'Bash', tool_input: { command: 'x' + rocket.repeat(5) } }, env);
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('`' + rocket.repeat(5) + '`'), 'five characters fit the limit of five');
    assert.ok(body.includes('`x' + rocket.repeat(4) + '…`'), 'six characters are cut to five');
  });

  it('respects a valid positive-integer override', async () => {
    const env = { CC_SESSION_BASH_TRUNCATE: '50' };
    await runHook({ hook_event_name: 'SessionStart', session_id: 'trunc-ovr', cwd: '/tmp' }, env);
    await runHook({
      hook_event_name: 'PostToolUse',
      session_id: 'trunc-ovr',
      tool_name: 'Bash',
      tool_input: { command: 'b'.repeat(120) },
    }, env);
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    assert.ok(body.includes('b'.repeat(50) + '…'), 'should truncate at 50 chars');
    assert.ok(!body.includes('b'.repeat(51)), 'should not log past 50 chars');
  });

  it('falls back to 200 on invalid values', async () => {
    const badValues = ['not-a-number', '0', '-5', '3.5'];
    for (let i = 0; i < badValues.length; i++) {
      const env = { CC_SESSION_BASH_TRUNCATE: badValues[i] };
      const sid = `bad${i}-trunc`;
      await runHook({ hook_event_name: 'SessionStart', session_id: sid, cwd: '/tmp' }, env);
      await runHook({
        hook_event_name: 'PostToolUse',
        session_id: sid,
        tool_name: 'Bash',
        tool_input: { command: 'c'.repeat(250) },
      }, env);
      const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith(`_bad${i}-tru.md`));
      const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
      assert.ok(body.includes('c'.repeat(200) + '…'), `"${badValues[i]}" should fall back to 200`);
      assert.ok(!body.includes('c'.repeat(201)), `"${badValues[i]}" should not log past 200 chars`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Concurrency: parallel async PostToolUse must not lose entries
// ─────────────────────────────────────────────────────────────────────────────

describe('Concurrency: parallel PostToolUse writes', () => {
  beforeEach(cleanSessionsDir);

  it('preserves every entry under concurrent appends (no lost updates)', async () => {
    const sid = 'sess-concur99';
    await runHook({ hook_event_name: 'SessionStart', session_id: sid, cwd: '/tmp' });
    const N = 15;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        runHook({
          hook_event_name: 'PostToolUse',
          session_id: sid,
          tool_name: 'Bash',
          tool_input: { command: `concurrent-cmd-${i}` },
        }, {}, ['--require', path.join(__dirname, 'fixtures', 'lock-without-deadline.js')])
      )
    );
    const f = fs.readdirSync(TMP_SESSIONS).find(x => x.endsWith('.md'));
    const body = fs.readFileSync(path.join(TMP_SESSIONS, f), 'utf8');
    for (let i = 0; i < N; i++) {
      assert.ok(body.includes(`concurrent-cmd-${i}`), `entry ${i} should be preserved`);
    }
    // No lockfiles should be left behind.
    const locks = fs.readdirSync(TMP_SESSIONS).filter(x => x.endsWith('.lock'));
    assert.strictEqual(locks.length, 0, 'no leftover .lock files');
  });
});

// Cleanup the temp sessions directory after the suite.
after(() => {
  try { fs.rmSync(TMP_SESSIONS, { recursive: true, force: true }); } catch {}
});
