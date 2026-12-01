#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: long words in a command
 *
 * Run: node --test plugins/protect-tests/tests/regression-long-words.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

function shouldBlock(command, expectedId, safetyLevel = undefined) {
  const result = checkTool('Bash', { command }, safetyLevel);
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but was ALLOWED: ${command.slice(0, 120)}`);
  assert.strictEqual(result.id, expectedId, `Expected id '${expectedId}' but got '${result.id}': ${command.slice(0, 120)}`);
}

function shouldAllow(command, safetyLevel = undefined) {
  const result = checkTool('Bash', { command }, safetyLevel);
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but was BLOCKED by '${result.id}': ${command.slice(0, 120)}`);
}

// Every character a test name can hold and every piece a name pattern looks for.
const PIECES = ['a', '_', '.', '-', '*', '?', '[', ']', '=', 'test_', '_test', '_test.', '.test.', '.spec.', '_spec.', 'a.b', 'Test', 'Tests.', '.Tests', '*Test'];
const wordOf = (piece, length) => piece.repeat(Math.ceil(length / piece.length));
// [command, verdict that holds whatever the word is]
const FRAMES = [
  [(word) => `${word} tests/`, 'allow'],
  [(word) => `echo ${word}`, 'allow'],
  [(word) => `echo ${word}; sed -i 's/it(/it.skip(/' tests/unit/foo.test.js`, 'skip-test'],
  [(word) => `echo ${word}; mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`, 'rename-test'],
  [(word) => `rm -rf tests/unit/foo.test.js ${word}`, 'delete-test'],
  [(word) => `echo ${word} && git rm src/math_test.go`, 'delete-test'],
  [(word) => `rm ${word}`, null],
  [(word) => `mv tests/unit/foo.test.js ${word}`, null],
  [(word) => `ls ${word} && rm notes.log`, null],
];

// A name pattern that rescanned such a word from every position took longer
// than the hook timeout to answer, and a hook that times out gives no verdict.
describe('Regression: long words in a command', () => {
  // In a child, over stdin: a slow pattern is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict on 50,000-character words, each in under 250 ms', () => {
    const cases = PIECES.flatMap(piece => FRAMES.map(([frame, verdict]) => ({ command: frame(wordOf(piece, 50000)), verdict })));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      const show = (command) => JSON.stringify(command.slice(0, 30)) + ' ... ' + JSON.stringify(command.slice(-60));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { command, verdict } of cases) {
        const start = process.hrtime.bigint();
        const result = checkTool('Bash', { command }, level);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 250)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms at ' + level + ' on ' + show(command) + '\\n'); process.exit(2); }
        if (verdict && got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + ' at ' + level + ' on ' + show(command) + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(cases), timeout: 60000, encoding: 'utf8' });
    if (child.error) assert.fail(`${child.error.code}. Last output:\n${child.stdout}`);
    assert.strictEqual(child.status, 0, child.stdout + child.stderr);
  });

  it('still reads a test name that is itself a long word', () => {
    const long = 'a'.repeat(4000);
    shouldBlock(`rm ${long}_test.go`, 'delete-test');
    shouldBlock(`rm test_${long}.py`, 'delete-test');
    shouldBlock(`rm ${long}.test.js`, 'delete-test');
    shouldBlock(`rm ${long}_spec.rb`, 'delete-test');
    shouldBlock(`rm ${long}Test.java`, 'delete-test');
    shouldBlock(`rm Test${'a*'.repeat(2000)}.java`, 'delete-test');
    shouldBlock(`rm ${'*a'.repeat(2000)}Tests.cs`, 'delete-test');
    shouldBlock(`rm ${long}.Tests`, 'delete-test');
    // _test._test. spells a test file name, which a delete anywhere in the command pairs with.
    shouldBlock(`ls ${wordOf('_test.', 4000)} && rm notes.log`, 'delete-test');
    shouldAllow(`rm ${long}_test`);
    shouldAllow(`rm test_${long}`);
    shouldAllow(`rm ${long}.test.`);
    shouldAllow(`rm ${long}Test.javax`);
    shouldAllow(`rm Test${'a*'.repeat(2000)}.javax`);
    for (const piece of PIECES.filter(p => p !== '_test.')) shouldAllow(`ls ${wordOf(piece, 4000)} && rm notes.log`);
  });

  it('reads the same names as tests as before', () => {
    for (const name of ['test_math.py', 'mytest_math.py', 'a.b.test_x.py', 'test_test_a.py', 'test_.x.py', 'test_a..b', 'x_test._test.y', 'math_test.go',
      'a.test.js', 'a.spec.ts', 'user_spec.rb', '*.test.js', 'test_*.py', '*_test.go', 'TEST_A.PY', 'a.SPEC.ts', 'x/Tests/y.log',
      'FooTest.java', 'FooTests.cs', 'TestFoo.kt', '*Test.java', '*Test*.java', 'Foo*Tests.java', 'src/*Foo*Test.java', 'Test*Test*.java', '*Test*Test.kt',
      '-n=*Tests.cs', 'a/Test-x.cs', '?Test.kt', 'a*?Tests.java', 'MyApp.Tests']) {
      shouldBlock(`rm ${name}`, 'delete-test');
    }
    for (const name of ['Latest.java', 'contests.cs', 'attest.json', 'test_notes', 'test_a', 'test_.', 'test_.x', 'test_test_', 'a_test', 'a_test.', '_test.x',
      'a.test', '.test.x', 'x.test.', 'Testing.md', 'FooTest.javax', 'Test.javas', 'Foo.Testsx', 'FooTest.java.orig', 'aTest*.py', 'x.tests', 'atests/x.log', 'contest/x.log']) {
      shouldAllow(`rm ${name}`);
    }
    // A glob or class name counts only in the command that holds the verb.
    for (const name of ['*.test.js', 'test_*.py', '*Test.java', 'Foo*Tests.java', 'Test*Test*.java']) shouldAllow(`ls ${name} && rm notes.log`);
    for (const name of ['a.test.js', 'test_math.py', 'math_test.go', 'user_spec.rb']) shouldBlock(`ls ${name} && rm notes.log`, 'delete-test');
  });
});
