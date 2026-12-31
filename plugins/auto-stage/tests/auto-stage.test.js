#!/usr/bin/env node
/**
 * Tests for auto-stage.js
 *
 * Run: node --test plugins/auto-stage/tests/auto-stage.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync, execSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { SKIPPED, gitEnv, isLockHeld, repositoryRoot, stageFile } = require('../auto-stage.js');

const SCRIPT_PATH = path.join(__dirname, '../auto-stage.js');

// Run from a git hook, these point every git command below at the caller's
// repository instead of the throwaway ones.
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

// Hermetic HOME: the hook logs to ~/.claude/hooks-logs: keep test noise
// out of the real home directory. realpathSync: /var vs /private/var on macOS.
const TEST_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-test-home-')));

// ─────────────────────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────────────────────

function runHook(toolName, toolInput, cwd = '/tmp') {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT_PATH], { env: { ...process.env, HOME: TEST_HOME } });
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

    child.stdin.write(JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: { success: true },
      session_id: 'test-session',
      cwd,
    }));
    child.stdin.end();
  });
}

let tempDir, testFile;

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - repositoryRoot
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: repositoryRoot()', () => {
  // A repository and a plain folder made here, so the result does not depend on
  // where the source or the temp folder lives. The ceiling stops git from
  // finding a repository above the plain folder.
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-repo-')));
  const inherited = process.env.GIT_CEILING_DIRECTORIES;
  before(() => {
    for (const dir of ['repo', 'plain']) fs.mkdirSync(path.join(parent, dir));
    execSync('git init -q', { cwd: path.join(parent, 'repo'), stdio: 'pipe' });
    process.env.GIT_CEILING_DIRECTORIES = parent;
  });
  after(() => {
    if (inherited === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = inherited;
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('returns the top folder for a file in a git repo', () => {
    assert.strictEqual(repositoryRoot(path.join(parent, 'repo', 'file.txt')), path.join(parent, 'repo'));
  });

  it('returns null for a file outside any git repo', () => {
    assert.strictEqual(repositoryRoot(path.join(parent, 'plain', 'file.txt')), null);
  });

  it('returns null for a nonexistent path', () => {
    assert.strictEqual(repositoryRoot('/nonexistent/path/file.txt'), null);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - stageFile
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: stageFile()', () => {
  // What a tool that wrote a new file reports.
  const wrote = (content) => () => [content];
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-test-'));
    execSync('git init && git config user.email "test@test.com" && git config user.name "Test"', { cwd: tempDir, stdio: 'pipe' });
    testFile = path.join(tempDir, 'test.txt');
    fs.writeFileSync(testFile, 'hello');
  });

  after(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('stages file successfully', () => {
    const result = stageFile(testFile, wrote('hello'));
    assert.strictEqual(result.success, true);
    const status = execSync('git status --porcelain', { cwd: tempDir, encoding: 'utf8' });
    assert.ok(status.includes('A  test.txt') || status.includes('M  test.txt'));
  });

  it('handles nonexistent file', () => {
    const result = stageFile(path.join(tempDir, 'nonexistent.txt'), wrote('x'));
    assert.deepStrictEqual([result.success, result.skipped], [false, SKIPPED.notFile]);
  });

  it('stages a filename containing shell metacharacters without executing them', () => {
    // Regression: stageFile used to interpolate the path into a shell string,
    // so a filename like a"b$(...).txt escaped the quotes and ran the command.
    // Relative sentinel: git runs with cwd = dirname(filePath), so a shell
    // would drop the file right here. A path separator cannot go in a filename.
    const sentinel = path.join(tempDir, 'pwned');
    const nasty = path.join(tempDir, 'a"b$(touch pwned).txt');
    fs.writeFileSync(nasty, 'x');

    const result = stageFile(nasty, wrote('x'));

    assert.strictEqual(fs.existsSync(sentinel), false, 'command substitution must not run');
    assert.strictEqual(result.success, true);
    // -z gives raw NUL-separated names; without it git escapes the quotes.
    const staged = execSync('git diff --cached --name-only -z', { cwd: tempDir, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    assert.ok(
      staged.includes(path.basename(nasty)),
      'the literal filename should be staged'
    );
  });

  it('stages a filename starting with a dash', () => {
    // `--` keeps git from reading the leading dash as an option.
    const dashed = path.join(tempDir, '-dashed.txt');
    fs.writeFileSync(dashed, 'x');
    assert.strictEqual(stageFile(dashed, wrote('x')).success, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration Tests - gitignore behavior
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: gitignore behavior', () => {
  let gitDir, ignoredFile;

  before(() => {
    gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-gitignore-'));
    execSync('git init && git config user.email "test@test.com" && git config user.name "Test"', { cwd: gitDir, stdio: 'pipe' });
    fs.writeFileSync(path.join(gitDir, '.gitignore'), 'ignored.txt\n');
    ignoredFile = path.join(gitDir, 'ignored.txt');
    fs.writeFileSync(ignoredFile, 'SECRET=123');
  });

  after(() => {
    if (gitDir) fs.rmSync(gitDir, { recursive: true, force: true });
  });

  it('leaves an ignored file unstaged and says why', () => {
    const result = stageFile(ignoredFile, () => ['SECRET=123']);
    assert.deepStrictEqual([result.success, result.skipped], [false, SKIPPED.ignored]);
    assert.strictEqual(execSync('git ls-files', { cwd: gitDir, encoding: 'utf8' }), '');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration Tests - stdin/stdout hook flow
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: stdin/stdout hook flow', () => {
  it('returns {} for Edit tool', async () => {
    const { code, output } = await runHook('Edit', { file_path: '/tmp/test.js', old_string: 'a', new_string: 'b' });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for Write tool', async () => {
    const { code, output } = await runHook('Write', { file_path: '/tmp/test.js', content: 'hello' });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for non-Edit/Write tool', async () => {
    const { code, output } = await runHook('Read', { file_path: '/tmp/test.js' });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('handles missing file_path', async () => {
    const { code, output } = await runHook('Edit', { old_string: 'a', new_string: 'b' });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('handles malformed JSON', async () => {
    const child = spawn('node', [SCRIPT_PATH], { env: { ...process.env, HOME: TEST_HOME } });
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
// Regression Tests - glob characters in the written path (#218)
// ─────────────────────────────────────────────────────────────────────────────

describe('Regression: glob characters in the written path (#218)', () => {
  // On git 2.47 the extra staging happens when the written path is new and a
  // file matching it as a pattern is already tracked and modified, so the
  // neighbours are committed first and then edited.
  function stagedAfterWrite(tracked, written) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-glob-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-glob-home-'));
    try {
      const git = (...args) => execSync(`git ${args.join(' ')}`, { cwd: repo, stdio: 'pipe' });
      git('init -q');
      git('config user.email "test@test.com"');
      git('config user.name "Test"');
      const write = (rel, content) => {
        fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
        fs.writeFileSync(path.join(repo, rel), content);
      };
      for (const f of tracked) write(f, 'base\n');
      git('add -A');
      git('commit -qm base');
      for (const f of tracked) write(f, 'neighbour edited\n');
      write(written, 'written by claude\n');

      const input = JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: path.join(repo, written), content: 'written by claude\n' },
        tool_response: { type: 'create', filePath: path.join(repo, written) },
        session_id: 'test-session',
        cwd: repo,
      });
      execSync(`node "${SCRIPT_PATH}"`, {
        cwd: repo,
        input,
        stdio: 'pipe',
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });

      // -z gives raw NUL-separated names; without it git quotes special characters.
      return execSync('git diff --cached --name-only -z', { cwd: repo, encoding: 'utf8' })
        .split('\0')
        .filter(Boolean)
        .sort();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it('stages only app/[id]/page.tsx when tracked neighbours match the brackets', () => {
    assert.deepStrictEqual(
      stagedAfterWrite(['app/i/page.tsx', 'app/d/page.tsx'], 'app/[id]/page.tsx'),
      ['app/[id]/page.tsx']
    );
  });

  it('stages only [ab].txt when tracked a.txt and b.txt match the brackets', () => {
    assert.deepStrictEqual(stagedAfterWrite(['a.txt', 'b.txt'], '[ab].txt'), ['[ab].txt']);
  });

  it('stages only a*b.txt when a tracked neighbour matches the star', () => {
    assert.deepStrictEqual(stagedAfterWrite(['axxb.txt'], 'a*b.txt'), ['a*b.txt']);
  });

  it('stages only a?.txt when a tracked neighbour matches the question mark', () => {
    assert.deepStrictEqual(stagedAfterWrite(['ab.txt'], 'a?.txt'), ['a?.txt']);
  });

  it('still stages only a plain path', () => {
    assert.deepStrictEqual(stagedAfterWrite(['src/b.js'], 'src/a.js'), ['src/a.js']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Regression Tests - another process holds the index lock (#216)
// ─────────────────────────────────────────────────────────────────────────────

describe('Regression: another process holds the index lock (#216)', () => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-stage-lock-')));
  after(() => fs.rmSync(temp, { recursive: true, force: true }));

  // The real git behind a wrapper that records each write of the index. With RELEASE set
  // it removes the test's lock after a failed one, as if the holder had finished,
  // so no test depends on timing. DURING is a command to run just before that, as
  // if it happened during the wait. LATER is run before each other git command
  // that follows a write. With TRANSLATED set the wrapper stands in for a git
  // that prints its messages in the caller's language.
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
PATH=$REAL_PATH
case " $* " in *" update-index "*) echo "$*" | tr '\\n' ' ' >> "$CALLS"; echo >> "$CALLS";;
  *) if [ -s "$CALLS" ] && [ -n "$LATER" ]; then eval "$LATER"; fi
    exec git "$@";;
esac
if [ -n "$TRANSLATED" ] && [ -e "$LOCK" ] && [ "$LC_ALL$LC_MESSAGES" != C ]; then
  echo "fatal: Konnte '$LOCK' nicht erstellen: Die Datei existiert bereits." >&2; rc=128
else
  git "$@"; rc=$?
fi
if [ $rc != 0 ] && [ -n "$RELEASE" ]; then (cd "$REPO" && eval "$DURING") >/dev/null 2>&1; rm -f "$LOCK"; fi
exit $rc
`, { mode: 0o755 });

  // Starts a hook script with a clock kept in a file. Time passes only when the
  // hook pauses or a test writes the file, so a slow machine cannot use up the
  // 2 seconds. The clock is passed in: Node 18 does not let performance.now be replaced.
  const driver = path.join(temp, 'driver.js');
  fs.writeFileSync(driver, `
    const fs = require('fs'), file = process.env.CLOCK;
    const now = () => Number(fs.readFileSync(file, 'utf8'));
    require(process.argv[2]).main({ now, pause: (ms) => fs.writeFileSync(file, String(now() + Math.ceil(ms))) });
  `);

  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

  // As if the caller had these set. A fixture that lets them through fails below.
  const controls = { RELEASE: '', TRANSLATED: '', DURING: '', LATER: '' };
  for (const key of Object.keys(controls)) process.env[key] = '1';
  after(() => { for (const key of Object.keys(controls)) delete process.env[key]; });

  const fixture = (...files) => fixtureIn('repo', ...files);
  function fixtureIn(name, ...files) {
    const dir = fs.mkdtempSync(path.join(temp, 'case-'));
    const repo = path.join(dir, name), home = path.join(dir, 'home'), calls = path.join(dir, 'calls'), clock = path.join(dir, 'clock');
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    fs.writeFileSync(calls, '');
    fs.writeFileSync(clock, '0');
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
    const lock = path.join(repo, '.git', 'index.lock');
    return {
      repo, home, lock, files,
      env: {
        ...process.env, ...controls, REPO: repo, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
        PATH: bin + path.delimiter + process.env.PATH, REAL_PATH: process.env.PATH, CALLS: calls, LOCK: lock, CLOCK: clock,
      },
      adds: () => fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length,
      staged: () => git(repo, 'ls-files', '-z').split('\0').filter(Boolean).sort(),
    };
  }

  const hosts = {
    'Claude Code': {
      script: 'auto-stage.js', stdout: '{}\n', logs: '.claude/hooks-logs',
      event: (f) => ({
        tool_name: 'Write', tool_input: { file_path: path.join(f.repo, f.files[0]), content: 'value\n' },
        tool_response: { type: 'create', filePath: path.join(f.repo, f.files[0]) },
      }),
    },
    'Codex CLI': {
      script: 'codex.js', stdout: '', logs: '.codex/hooks-logs',
      event: (f) => ({
        tool_name: 'apply_patch',
        tool_input: { command: ['*** Begin Patch', ...f.files.flatMap((file) => [`*** Add File: ${file}`, '+value']), '*** End Patch'].join('\n') },
      }),
    },
  };

  // Lets the tool make its edit, runs the hook, checks that it never blocks the
  // call, and returns its log. `edit` makes the files, by default those of the fixture.
  const makeFiles = (f) => { for (const file of f.files) fs.writeFileSync(path.join(f.repo, file), 'value\n'); };
  function run(host, f, extra = {}, start = [driver], edit = () => makeFiles(f)) {
    const hook = (event) => {
      const result = spawnSync(process.execPath, [...start, path.join(__dirname, '..', host.script)], {
        cwd: f.repo, encoding: 'utf8', env: { ...f.env, ...extra },
        input: JSON.stringify({ hook_event_name: event, session_id: 'test-session', tool_use_id: 'call-1', cwd: f.repo, ...host.event(f) }),
      });
      assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, host.stdout, '']);
    };
    if (host.script === 'codex.js') hook('PreToolUse');
    edit();
    hook('PostToolUse');
    const dir = path.join(f.home, host.logs);
    return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
  }

  for (const [name, host] of Object.entries(hosts)) {
    it(`${name}: stages the file once the lock is released, and logs it once`, () => {
      const f = fixture('a.txt');
      fs.writeFileSync(f.lock, '');
      const logs = run(host, f, { RELEASE: '1' });
      assert.deepStrictEqual(f.staged(), ['a.txt']);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['STAGED', 2]]);
    });

    it(`${name}: recognises the lock when git speaks another language`, () => {
      const f = fixture('a.txt');
      fs.writeFileSync(f.lock, '');
      run(host, f, { RELEASE: '1', TRANSLATED: '1', LC_ALL: 'de_DE.UTF-8' });
      assert.deepStrictEqual(f.staged(), ['a.txt']);
    });

    it(`${name}: gives up on a lock that stays, leaves it in place and logs one error`, () => {
      const f = fixture('a.txt');
      fs.writeFileSync(f.lock, 'held');
      const logs = run(host, f);
      assert.strictEqual(fs.readFileSync(f.lock, 'utf8'), 'held');
      assert.deepStrictEqual(f.staged(), []);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['ERROR', f.adds()]]);
      assert.ok(f.adds() > 1);
      assert.match(logs[0].error, /index\.lock': File exists/);
    });

    it(`${name}: gives up in the same way with the real clock`, () => {
      const f = fixture('a.txt');
      fs.writeFileSync(f.lock, 'held');
      const logs = run(host, f, {}, []);
      assert.strictEqual(fs.readFileSync(f.lock, 'utf8'), 'held');
      assert.deepStrictEqual(f.staged(), []);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['ERROR', f.adds()]]);
    });

    it(`${name}: tries once when index.lock cannot be created for another reason`, () => {
      const f = fixture('a.txt');
      const logs = run(host, f, { GIT_INDEX_FILE: path.join(f.repo, 'missing', 'index') });
      assert.match(logs[0].error, /index\.lock': No such file or directory/);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['ERROR', 1]]);
      assert.strictEqual(f.adds(), 1);
    });

    it(`${name}: does not try an ignored file, and leaves it unstaged`, () => {
      const f = fixture('ignored.txt');
      const logs = run(host, f);
      assert.deepStrictEqual(f.staged(), []);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.reason]), [['SKIP', SKIPPED.ignored]]);
      assert.strictEqual(f.adds(), 0);
    });
  }

  for (const [name, slow] of [
    ['Claude Code', '--show-toplevel'], ['Codex CLI', '--show-toplevel'], ['Codex CLI', 'check-attr'], ['Codex CLI', '--get-regexp'],
  ]) {
    it(`${name}: does not try again when a slow check used up the wait (${slow})`, () => {
      const f = fixture('a.txt');
      fs.writeFileSync(f.lock, '');
      const logs = run(hosts[name], f, { RELEASE: '1', LATER: `case "$*" in *${slow}*) echo 9999 > "$CLOCK";; esac` });
      assert.strictEqual(f.adds(), 1);
      assert.deepStrictEqual(f.staged(), []);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['ERROR', 1]]);
      assert.match(logs[0].error, /index\.lock': File exists/);
    });
  }

  for (const [name, host] of Object.entries(hosts)) {
    it(`${name}: recognises the lock when the repository folder has line breaks in its name`, () => {
      const f = fixtureIn('line\nbreak\rhere', 'a.txt');
      fs.writeFileSync(f.lock, '');
      const logs = run(host, f, { RELEASE: '1' });
      assert.deepStrictEqual(f.staged(), ['a.txt']);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['STAGED', 2]]);
    });

    it(`${name}: recognises the lock when the session works through a link`, () => {
      const f = fixture('a.txt');
      const link = path.join(path.dirname(f.repo), 'link');
      fs.symlinkSync(f.repo, link);
      fs.writeFileSync(f.lock, '');
      run(host, { ...f, repo: link }, { RELEASE: '1', PWD: link });
      assert.deepStrictEqual(f.staged(), ['a.txt']);
    });
  }

  it('Codex CLI: also switches off a filter driver configured during the wait', () => {
    const f = fixture('a.txt');
    fs.writeFileSync(f.lock, '');
    run(hosts['Codex CLI'], f, { RELEASE: '1', DURING: 'git config filter.late.clean cat' });
    assert.deepStrictEqual(f.staged(), ['a.txt']);
    assert.match(fs.readFileSync(f.env.CALLS, 'utf8').trim().split('\n').at(-1), /-c filter\.late\.clean= /);
  });

  for (const [whose, lockPath] of [['another repository', () => '/elsewhere/.git/index.lock'], ['this repository', (f) => f.lock]]) {
    it(`Claude Code: runs a failing clean filter once when it reports the lock of ${whose}`, () => {
      const f = fixture('a.txt');
      const text = path.join(f.home, 'text');
      fs.writeFileSync(text, `fatal: Unable to create '${lockPath(f)}': File exists.\n\nAnother git process seems to be running\n`);
      fs.writeFileSync(path.join(f.repo, '.gitattributes'), 'a.txt filter=probe\n');
      git(f.repo, 'config', 'filter.probe.required', 'true');
      git(f.repo, 'config', 'filter.probe.clean', `cat '${text}' >&2; exit 1`);
      const logs = run(hosts['Claude Code'], f);
      assert.match(logs[0].error, /clean filter 'probe' failed/);
      assert.deepStrictEqual(logs.map((l) => [l.level, l.attempts]), [['ERROR', 0]]);
      assert.strictEqual(f.adds(), 0);
    });
  }

  // No try does what a single attempt would not do at that moment. So whatever
  // changes during the wait, the result is that of a hook started afterwards.
  const template = path.join(temp, 'template');
  before(() => {
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(template, file)), { recursive: true });
      fs.writeFileSync(path.join(template, file), `${text}\n`);
    };
    for (const file of ['repo/sub/a.txt', 'repo/elsewhere/a.txt', 'repo/session/keep', 'other/a.txt']) write(file, 'base');
    for (const repo of ['repo', 'other']) {
      git(path.join(template, repo), 'init', '-q');
      git(path.join(template, repo), 'add', '.');
      git(path.join(template, repo), '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
    }
    write('repo/elsewhere/a.txt', 'not by the agent');
    write('other/a.txt', 'not by the agent');
  });

  function outcome(host, during, locked) {
    const f = fixture();
    const top = path.dirname(f.repo), session = path.join(f.repo, 'session');
    fs.rmSync(f.repo, { recursive: true });
    fs.cpSync(template, top, { recursive: true });
    const events = {
      'auto-stage.js': {
        tool_name: 'Write', tool_input: { file_path: path.join(session, '../sub/a.txt'), content: 'edited\n' },
        tool_response: { type: 'update', originalFile: 'base\n' },
      },
      'codex.js': {
        tool_name: 'apply_patch',
        tool_input: { command: ['*** Begin Patch', '*** Update File: ../sub/a.txt', '@@', '-base', '+edited', '*** Add File: ../sub/b.txt', '+new', '*** End Patch'].join('\n') },
      },
    };
    const logs = run({ ...host, event: () => events[host.script] }, { ...f, repo: session }, {
      GIT_CEILING_DIRECTORIES: temp, ...(locked && { RELEASE: '1', DURING: during }),
    }, [driver], () => {
      fs.writeFileSync(path.join(f.repo, 'sub/a.txt'), 'edited\n');
      fs.writeFileSync(path.join(f.repo, 'sub/b.txt'), 'new\n');
      if (locked) fs.writeFileSync(f.lock, '');
      else execFileSync('/bin/sh', ['-c', during], { cwd: f.repo, stdio: 'pipe' });
    });
    const staged = ['repo', 'repo/sub', 'repo/session', 'other'].flatMap((name) => {
      const repo = path.join(top, name);
      if (fs.lstatSync(repo, { throwIfNoEntry: false })?.isDirectory() !== true || !fs.existsSync(path.join(repo, '.git'))) return [];
      return git(repo, 'diff', '--cached', '--name-only', '--no-renames', '-z').split('\0').filter(Boolean).map((file) => {
        const inIndex = git(repo, 'ls-files', '-z').split('\0').includes(file);
        return `${name}: ${file} ${inIndex ? git(repo, 'show', `:${file}`).trimEnd() : 'deleted'}`;
      });
    });
    return { staged, levels: logs.map((l) => l.level) };
  }

  const A = 'repo: sub/a.txt edited', B = 'repo: sub/b.txt new';
  const states = [
    ['nothing changed', ':', { 'Claude Code': [A], 'Codex CLI': [A, B] }],
    ['the file was edited again', 'echo again > sub/a.txt', { 'Claude Code': [], 'Codex CLI': [B] }],
    ['the file was deleted', 'rm sub/a.txt', { 'Claude Code': [], 'Codex CLI': [B] }],
    ['the folder of the file was deleted', 'rm -r sub', { 'Claude Code': [], 'Codex CLI': [] }],
    ['the file became a folder', 'rm sub/a.txt; mkdir sub/a.txt; echo x > sub/a.txt/unrelated.txt', { 'Claude Code': [], 'Codex CLI': [B] }],
    ['the file became a link', 'rm sub/a.txt; ln -s ../elsewhere/a.txt sub/a.txt', { 'Claude Code': [], 'Codex CLI': [B] }],
    ['the files became ignored', "echo '*.txt' > .gitignore", { 'Claude Code': [A], 'Codex CLI': [A] }],
    ['the files gained a filter', "echo '*.txt filter=up' > .gitattributes; git config filter.up.clean 'tr a-z A-Z'", { 'Claude Code': [], 'Codex CLI': [] }],
    ['the folder of the file became a repository', 'git init -q sub', { 'Claude Code': [], 'Codex CLI': [] }],
    ['the session folder became a repository', 'git init -q session', { 'Claude Code': [A], 'Codex CLI': [] }],
    ['the folder of the file became a link inside the repository', 'rm -r sub; ln -s elsewhere sub', { 'Claude Code': [], 'Codex CLI': [] }],
    ['the folder of the file became a link to another repository', 'rm -r sub; ln -s ../other sub', { 'Claude Code': [], 'Codex CLI': [] }],
    ['the repository was created again', 'rm -rf .git; git init -q', { 'Claude Code': [], 'Codex CLI': [B] }],
    ['the repository was removed', 'rm -rf .git', { 'Claude Code': [], 'Codex CLI': [] }],
  ];
  for (const [name, host] of Object.entries(hosts)) {
    for (const [state, during, staged] of states) {
      it(`${name}: a retry does what a new start would do when ${state}`, () => {
        const started = outcome(host, during, false), retried = outcome(host, during, true);
        assert.deepStrictEqual(started.staged, staged[name]);
        assert.deepStrictEqual(retried, started);
      });
    }
  }

  it('Codex CLI: the files of one patch share one wait', () => {
    const f = fixture('a.txt', 'b.txt', 'c.txt');
    fs.writeFileSync(f.lock, '');
    const logs = run(hosts['Codex CLI'], f);
    assert.deepStrictEqual(logs.map((l) => [path.basename(l.file), l.level]), [['a.txt', 'ERROR'], ['b.txt', 'ERROR'], ['c.txt', 'ERROR']]);
    assert.ok(logs[0].attempts > 1);
    assert.deepStrictEqual(logs.slice(1).map((l) => l.attempts), [1, 1]);
  });

  it('stages every file when eight processes meet the lock together', async () => {
    const files = Array.from({ length: 8 }, (_, i) => `f${i}.txt`);
    const f = fixture(...files);
    makeFiles(f);
    fs.writeFileSync(f.lock, '');
    // No wait limit here, so a slow machine cannot fail the test.
    const code = `const r = require(${JSON.stringify(SCRIPT_PATH)}).stageFile(process.argv[1], () => ['value\\n'], { waitMs: Infinity }); if (!r.success) throw new Error(r.error || r.skipped);`;
    let running = files.length;
    const exits = files.map((file) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', code, path.join(f.repo, file)], { env: f.env, stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', (status) => { running--; resolve(status); });
    }));
    while (running && f.adds() < files.length) await new Promise((resolve) => setTimeout(resolve, 5));
    fs.rmSync(f.lock);
    assert.deepStrictEqual(await Promise.all(exits), files.map(() => 0));
    assert.deepStrictEqual(f.staged(), files);
  });

  it('takes only the last line of git itself for a held lock', () => {
    const held = (stderr, status = 128) => isLockHeld({ status, stderr });
    const lock = "fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running\n";
    assert.strictEqual(held(lock), true);
    assert.strictEqual(held('warning: something first\n' + lock), true);
    assert.strictEqual(held(lock, 1), false);
    assert.strictEqual(held(lock + "fatal: a.txt: clean filter 'p' failed\n"), false);
    // A filter's output need not end with a line break.
    assert.strictEqual(held(lock.trimEnd() + "fatal: a.txt: clean filter 'p' failed\n"), false);
    assert.strictEqual(held("fatal: Unable to create '/r/.git/index.lock': Permission denied\n"), false);
    assert.strictEqual(held(''), false);
    assert.strictEqual(isLockHeld(new Error('no output')), false);
  });

  it('changes only the language of messages in the environment git gets', () => {
    assert.deepStrictEqual(gitEnv({ LANG: 'de_DE.UTF-8', LC_CTYPE: 'en_US.UTF-8' }), { LANG: 'de_DE.UTF-8', LC_CTYPE: 'en_US.UTF-8', LC_MESSAGES: 'C' });
    assert.deepStrictEqual(gitEnv({ LC_ALL: 'de_DE.UTF-8', LANG: 'C', LC_CTYPE: 'C' }), { LANG: 'de_DE.UTF-8', LC_MESSAGES: 'C' });
  });
});
