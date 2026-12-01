#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: commands too deep to follow
 *
 * Run: node --test plugins/protect-tests/tests/regression-deep-commands.test.js
 */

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
const TOO_DEEP = /deeper than/;

// Each cd lengthened the directory every later command is resolved against,
// and each ( ) level read its text again, so a long chain of either took
// longer than the hook timeout to answer.
describe('Regression: commands too deep to follow', () => {
  // In a child, over stdin: a slow check is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('answers 100,000 characters of cd or of nesting in under 2 seconds', () => {
    const size = 100000;
    const cases = [
      ['cd a; chain', 'cd a;'.repeat(size / 5), 'refused'],
      ['cd a && chain', 'cd a && '.repeat(size / 8) + 'ls', 'refused'],
      ['pushd chain', 'pushd a; '.repeat(size / 9), 'refused'],
      ['cd then a command, repeated', 'cd a; rm x; '.repeat(size / 12), 'refused'],
      ['one cd into a long path', `cd ${'a/'.repeat(size / 2)}; ls`, 'refused'],
      ['nested groups', nested(size / 2, 'x'), 'refused'],
      ['nested groups, spaced', '( '.repeat(size / 4) + 'rm x' + ' )'.repeat(size / 4), 'refused'],
      ['nested groups around a test delete', nested(size / 2, 'rm -rf tests/unit/foo.test.js'), 'delete-test'],
      ['cd up and down', 'cd a; cd ..; '.repeat(size / 13) + 'ls', 'allow'],
      ['groups side by side', '(cd a && ls); '.repeat(size / 14), 'allow'],
      ['cd up and down, then a test delete', 'cd a; cd ..; '.repeat(size / 13) + 'cd tests && rm -r unit', 'delete-test'],
    ].map(([id, command, verdict]) => ({ id, command, verdict }));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { id, command, verdict } of cases) {
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        let got;
        try { const result = checkTool('Bash', { command }, level, '/work/repo'); got = result.blocked ? result.id : 'allow'; }
        catch (e) { got = /deeper than/.test(e.message) ? 'refused' : 'threw ' + e.message; }
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        if (!(ms < 2000)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(cases), timeout: 90000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
  });

  it('follows a directory up to 4,096 characters and refuses a longer one', () => {
    const deep = (length) => 'a/'.repeat((length - '/work/repo/'.length) / 2);
    assert.strictEqual(verdictOf(`cd ${deep(4000)} && ls`), 'allow');
    assert.strictEqual(verdictOf(`cd ${deep(4000)} && rm notes.log`), 'allow');
    assert.strictEqual(verdictOf(`cd tests/${deep(3900)} && rm -r unit`), 'delete-test');
    assert.throws(() => verdictOf(`cd ${deep(4200)} && ls`), TOO_DEEP);
    assert.throws(() => verdictOf(`cd ${deep(4000)} && cd ${'b/'.repeat(100)} && ls`), TOO_DEEP);
    assert.throws(() => verdictOf(`cd /${'a'.repeat(5000)}; ls`), TOO_DEEP);
    // A cd that comes back never gets long.
    assert.strictEqual(verdictOf(`${`cd ${deep(3000)} && cd /work/repo && `.repeat(5)}ls`), 'allow');
    // A directory the check does not follow (a variable) is not measured.
    assert.strictEqual(verdictOf(`cd "$HOME/${'a/'.repeat(3000)}" && ls`), 'allow');
    // A plain name, a dotted one and a path move the directory the same way.
    for (const into of ['cd tests && cd unit', 'cd tests && cd ./unit', 'cd tests/unit', 'cd tests && cd unit && cd .. && cd unit', 'cd tests && cd x && cd ../unit']) {
      assert.strictEqual(verdictOf(`${into} && rm -r fixtures`), 'delete-test');
    }
    for (const out of ['cd src && cd lib', 'cd tests && cd ..', 'cd tests && cd .. && cd src']) assert.strictEqual(verdictOf(`${out} && rm -r fixtures`), 'allow');
  });

  it('follows 32 levels of ( ) and refuses more', () => {
    assert.strictEqual(verdictOf(nested(32, 'echo hi')), 'allow');
    assert.strictEqual(verdictOf(nested(32, 'cd tests && rm -r unit')), 'delete-test');
    assert.strictEqual(verdictOf(nested(3, 'cd tests && rm -r unit')), 'delete-test');
    assert.throws(() => verdictOf(nested(33, 'echo hi')), TOO_DEEP);
    assert.throws(() => verdictOf(`echo start; ${nested(40, 'cd tests && ls')}`), TOO_DEEP);
    // A whole command wrapped in ( ) counts whether the shell reads it as subshells or as arithmetic.
    assert.strictEqual(verdictOf(nested(2, '1 + 1')), 'allow');
    assert.throws(() => verdictOf(nested(35, '1')), TOO_DEEP);
    // Parentheses inside a command's words are not groups.
    assert.strictEqual(verdictOf(`echo ${'$('.repeat(40)}date${')'.repeat(40)}`), 'allow');
    // Groups side by side are not nested.
    assert.strictEqual(verdictOf('(cd a && ls); '.repeat(200)), 'allow');
  });

  it('still refuses under its own name what it finds without following the command', () => {
    const SKIP = "'s/it(/it.skip(/' tests/unit/foo.test.js";
    for (const deep of ['cd a;'.repeat(3000), `${nested(40, 'echo hi')}; `]) {
      assert.strictEqual(verdictOf(`${deep} mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`), 'rename-test');
      assert.strictEqual(verdictOf(`${deep} mv tests/unit/foo.test.js /tmp/gone.js`), 'delete-test');
      assert.strictEqual(verdictOf(`${deep} rm tests/unit/foo.test.js`), 'delete-test');
      assert.strictEqual(verdictOf(`${deep} sed -i ${SKIP}`), 'skip-test');
      assert.strictEqual(verdictOf(`${deep} sed 's/it(/it.skip(/' x.js > tests/unit/foo.test.js`), 'skip-test');
      assert.throws(() => verdictOf(`${deep} ls`), TOO_DEEP);
    }
    assert.strictEqual(verdictOf(nested(40, `sed -i ${SKIP}`)), 'skip-test');
    // Below the level that refuses a rename or a skip, the command is still too deep to allow.
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js tests/unit/foo.test.js.bak', 'critical'), 'allow');
    assert.throws(() => verdictOf(`${'cd a;'.repeat(3000)} mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`, 'critical'), TOO_DEEP);
    assert.throws(() => verdictOf(`${'cd a;'.repeat(3000)} sed -i ${SKIP}`, 'critical'), TOO_DEEP);
    assert.strictEqual(verdictOf(`${'cd a;'.repeat(3000)} rm tests/unit/foo.test.js`, 'critical'), 'delete-test');
  });

  it('looks nothing up in a directory it did not follow', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-deep-'));
    const inDir = (command) => {
      const result = checkTool('Bash', { command }, 'high', cwd);
      return result.blocked ? result.id : 'allow';
    };
    try {
      fs.mkdirSync(path.join(cwd, 'docs'));
      fs.mkdirSync(path.join(cwd, 'tests'));
      // The same name in two folders: only the one at the top defines a test.
      fs.writeFileSync(path.join(cwd, 'notes.py'), 'def test_notes():\n    pass\n');
      fs.writeFileSync(path.join(cwd, 'docs', 'notes.py'), 'title = 1\n');
      fs.writeFileSync(path.join(cwd, 'tests', 'a.test.js'), "it('adds', () => {});\n");
      const mark = 'echo "@pytest.mark.skip" >> notes.py';
      const skip = `echo "it.skip('adds', () => {});"`;
      assert.strictEqual(inDir(mark), 'skip-test');
      assert.strictEqual(inDir(`cd docs; ${mark}`), 'allow');
      // After cd docs the append goes to docs/notes.py, whatever too-deep thing sits beside it.
      assert.throws(() => inDir(`cd docs; ${nested(40, 'echo hi')}; ${mark}`), TOO_DEEP);
      assert.throws(() => inDir(`cd docs; cd ${'a/'.repeat(2100)}; ${mark}`), TOO_DEEP);
      assert.throws(() => inDir(`${'cd a;'.repeat(3000)} ${skip} > tests/a.test.js`), TOO_DEEP);
      // What was followed before the limit is judged where it runs, and a target given in full needs no directory.
      assert.strictEqual(inDir(`cd tests && ${skip} > a.test.js; ${'cd a;'.repeat(3000)}`), 'skip-test');
      assert.strictEqual(inDir(`${'cd a;'.repeat(3000)} ${skip} > ${path.join(cwd, 'tests', 'a.test.js')}`), 'skip-test');
      assert.strictEqual(inDir(`cd tests; rm -r unit; cd ..; ${'cd a;'.repeat(3000)}`), 'delete-test');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('turns a command too deep to follow into a denial, unless HOOK_FAIL_OPEN is set', () => {
    // A fresh home for the hook's log, and none of the settings it reads from the caller.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-deep-'));
    const { HOOK_SAFETY_LEVEL, HOOK_FAIL_OPEN, ...inherited } = process.env;
    const run = (command, env = {}) => {
      const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/work/repo' });
      const child = spawnSync(process.execPath, [SCRIPT], { input: payload, encoding: 'utf8', timeout: 20000, env: { ...inherited, HOME: home, USERPROFILE: home, ...env } });
      if (child.error) assert.fail(`the hook did not run: ${child.error.code}`);
      assert.strictEqual(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    try {
      for (const command of ['cd a;'.repeat(3000), nested(40, 'echo hi')]) {
        const denied = run(command).hookSpecificOutput;
        assert.strictEqual(denied.permissionDecision, 'deny');
        assert.match(denied.permissionDecisionReason, /\[guard-error\].*deeper than/);
        assert.deepStrictEqual(run(command, { HOOK_FAIL_OPEN: 'true' }), {});
        // Letting failures through does not let through what another check refuses.
        const renamed = run(`${command}; mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`, { HOOK_FAIL_OPEN: 'true' }).hookSpecificOutput;
        assert.strictEqual(renamed.permissionDecision, 'deny');
        assert.match(renamed.permissionDecisionReason, /\[rename-test\]/);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
