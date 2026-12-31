#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: commands too deep to follow
 *
 * Run: node --test plugins/protect-tests/tests/regression-deep-commands.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

// The level is named, so an exported HOOK_SAFETY_LEVEL does not change what these expect.
const verdictOf = (command, level = 'high') => {
  const result = checkTool('Bash', { command }, level, '/work/repo');
  return result.blocked ? result.id : 'allow';
};
const nested = (levels, inner) => '('.repeat(levels) + inner + ')'.repeat(levels);
const deepDir = (length) => 'a/'.repeat((length - '/work/repo/'.length) / 2);
const CHAIN = 'cd a;'.repeat(3000);

// Each cd lengthened the directory every later command is resolved against,
// and each ( ) level read its text again, so a long chain of either took
// longer than the hook timeout to answer.
describe('Regression: commands too deep to follow', () => {
  // In a child, over stdin: a slow check is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('answers 100,000 characters of cd or of nesting in under 2 seconds', () => {
    const size = 100000;
    const cases = [
      ['cd a; chain', 'cd a;'.repeat(size / 5), 'too-deep'],
      ['cd a && chain', 'cd a && '.repeat(size / 8) + 'ls', 'too-deep'],
      ['pushd chain', 'pushd a; '.repeat(size / 9), 'too-deep'],
      ['cd then a command, repeated', 'cd a; rm x; '.repeat(size / 12), 'too-deep'],
      ['one cd into a long path', `cd ${'a/'.repeat(size / 2)}; ls`, 'too-deep'],
      ['nested groups', nested(size / 2, 'x'), 'too-deep'],
      ['nested groups, spaced', '( '.repeat(size / 4) + 'rm x' + ' )'.repeat(size / 4), 'too-deep'],
      ['nested groups around a test delete', nested(size / 2, 'rm -rf tests/unit/foo.test.js'), 'too-deep'],
      ['cd up and down', 'cd a; cd ..; '.repeat(size / 13) + 'ls', 'allow'],
      ['groups side by side', '(cd a && ls); '.repeat(size / 14), 'allow'],
      ['cd up and down, then a test delete', 'cd a; cd ..; '.repeat(size / 13) + 'cd tests && rm -r unit', 'delete-test'],
    ].map(([id, command, verdict]) => ({ id, command, verdict }));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['critical', 'high', 'strict']) for (const { id, command, verdict } of cases) {
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        const result = checkTool('Bash', { command }, level, '/work/repo');
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 2000)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(cases), timeout: 120000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
  });

  it('follows a directory up to 4,096 characters and refuses a longer one', () => {
    assert.strictEqual(verdictOf(`cd ${deepDir(4000)} && ls`), 'allow');
    assert.strictEqual(verdictOf(`cd ${deepDir(4000)} && rm notes.log`), 'allow');
    assert.strictEqual(verdictOf(`cd tests/${deepDir(3900)} && rm -r unit`), 'delete-test');
    assert.strictEqual(verdictOf(`cd ${deepDir(4200)} && ls`), 'too-deep');
    assert.strictEqual(verdictOf(`cd ${deepDir(4000)} && cd ${'b/'.repeat(100)} && ls`), 'too-deep');
    assert.strictEqual(verdictOf(`cd /${'a'.repeat(5000)}; ls`), 'too-deep');
    // A cd that comes back never gets long.
    assert.strictEqual(verdictOf(`${`cd ${deepDir(3000)} && cd /work/repo && `.repeat(5)}ls`), 'allow');
    // A directory the check does not follow (a variable) is not measured.
    assert.strictEqual(verdictOf(`cd "$HOME/${'a/'.repeat(3000)}" && ls`), 'allow');
  });

  it('follows 32 levels of ( ) and refuses more', () => {
    assert.strictEqual(verdictOf(nested(32, 'echo hi')), 'allow');
    assert.strictEqual(verdictOf(nested(32, 'cd tests && rm -r unit')), 'delete-test');
    assert.strictEqual(verdictOf(nested(3, 'cd tests && rm -r unit')), 'delete-test');
    assert.strictEqual(verdictOf(nested(33, 'echo hi')), 'too-deep');
    assert.strictEqual(verdictOf(`echo start; ${nested(40, 'cd tests && ls')}`), 'too-deep');
    // A whole command wrapped in ( ) counts whether the shell reads it as subshells or as arithmetic.
    assert.strictEqual(verdictOf(nested(2, '1 + 1')), 'allow');
    assert.strictEqual(verdictOf(nested(35, '1')), 'too-deep');
    // Groups side by side are not nested, and parentheses inside a command's words are not groups.
    assert.strictEqual(verdictOf('(cd a && ls); '.repeat(200)), 'allow');
    assert.strictEqual(verdictOf(`echo ${'$('.repeat(40)}date${')'.repeat(40)}`), 'allow');
  });

  it('refuses a command too deep to follow whole, at every level and whatever else it holds', () => {
    const SKIP = "sed -i 's/it(/it.skip(/' tests/unit/foo.test.js";
    for (const deep of [CHAIN, `${nested(40, 'echo hi')};`]) {
      for (const rest of ['ls', 'mv tests/unit/foo.test.js tests/unit/foo.test.js.bak', 'rm -rf tests', SKIP, 'echo "docs" >> notes.md']) {
        for (const level of ['critical', 'high', 'strict']) {
          const result = checkTool('Bash', { command: `${deep} ${rest}` }, level, '/work/repo');
          assert.deepStrictEqual([result.blocked, result.id, result.level], [true, 'too-deep', 'critical'], `${level}: ... ${rest}`);
        }
      }
    }
    // The same commands without the deep part keep their own verdicts.
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js tests/unit/foo.test.js.bak'), 'rename-test');
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js tests/unit/foo.test.js.bak', 'critical'), 'allow');
    assert.strictEqual(verdictOf(SKIP), 'skip-test');
    assert.strictEqual(verdictOf('echo "docs" >> notes.md'), 'allow');
    // Edit, MultiEdit and Write carry no command to follow.
    assert.strictEqual(checkTool('Write', { file_path: 'notes.md', content: CHAIN }, 'high', '/work/repo').blocked, false);
  });

  it('denies it from the hook script as a rule, not as a failure of the guard', () => {
    // A fresh home for the hook's log, and none of the settings it reads from the caller.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-deep-'));
    const { HOOK_SAFETY_LEVEL, HOOK_FAIL_OPEN, ...inherited } = process.env;
    const run = (command, env = {}, script = SCRIPT) => {
      const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/work/repo' });
      const child = spawnSync(process.execPath, [script], { input: payload, encoding: 'utf8', timeout: 20000, env: { ...inherited, HOME: home, USERPROFILE: home, ...env } });
      if (child.error) assert.fail(`the hook did not run: ${child.error.code}`);
      assert.strictEqual(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    try {
      for (const command of [CHAIN, nested(40, 'echo hi')]) {
        // HOOK_FAIL_OPEN lets through a check that throws; this one answers.
        for (const env of [{}, { HOOK_FAIL_OPEN: 'true' }, { HOOK_SAFETY_LEVEL: 'critical' }]) {
          const denied = run(command, env).hookSpecificOutput;
          assert.strictEqual(denied.permissionDecision, 'deny');
          assert.match(denied.permissionDecisionReason, /\[too-deep\]/);
          assert.match(denied.permissionDecisionReason, /Simplify the command/);
        }
      }
      assert.deepStrictEqual(run('cd a && ls'), {});
      const pack = path.join(__dirname, '..', '..', 'guard-pack', 'guard-pack.js');
      const bundled = run(nested(40, 'echo hi'), {}, pack).hookSpecificOutput;
      assert.strictEqual(bundled.permissionDecision, 'deny');
      assert.match(bundled.permissionDecisionReason, /\[too-deep\].*Simplify the command/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
