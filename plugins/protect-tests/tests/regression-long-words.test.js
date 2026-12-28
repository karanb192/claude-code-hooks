#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: long words in a command
 *
 * Run: node --test plugins/protect-tests/tests/regression-long-words.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

// The level is named, so an exported HOOK_SAFETY_LEVEL does not change what these expect.
function shouldBlock(command, expectedId, safetyLevel = 'high') {
  const result = checkTool('Bash', { command }, safetyLevel);
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but was ALLOWED: ${command.slice(0, 120)}`);
  assert.strictEqual(result.id, expectedId, `Expected id '${expectedId}' but got '${result.id}': ${command.slice(0, 120)}`);
}

function shouldAllow(command, safetyLevel = 'high') {
  const result = checkTool('Bash', { command }, safetyLevel);
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but was BLOCKED by '${result.id}': ${command.slice(0, 120)}`);
}

// Every character a test name can hold and every piece a name pattern looks for.
const PIECES = ['a', '_', '.', '-', '*', '?', '[', ']', '=', 'test_', '_test', '_test.', '.test.', '.spec.', '_spec.', 'a.b', 'Test', 'Tests.', '.Tests', '*Test'];
const wordOf = (piece, length) => piece.repeat(Math.ceil(length / piece.length));
// [command, verdict for the piece the word is made of]
const FRAMES = [
  [(word) => `${word} tests/`, () => 'allow'],
  [(word) => `echo ${word}`, () => 'allow'],
  [(word) => `echo ${word}; sed -i 's/it(/it.skip(/' tests/unit/foo.test.js`, () => 'skip-test'],
  [(word) => `echo ${word}; mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`, () => 'rename-test'],
  [(word) => `rm -rf tests/unit/foo.test.js ${word}`, () => 'delete-test'],
  [(word) => `echo ${word} && git rm src/math_test.go`, () => 'delete-test'],
  // _test._test. spells a test file, .Tests.Tests a .NET test project, and *Test*Test a glob over a test folder.
  [(word) => `rm ${word}`, (piece) => (['_test.', '.Tests', '*Test'].includes(piece) ? 'delete-test' : 'allow')],
  // A word of dashes is an option, which leaves the move without a destination.
  [(word) => `mv tests/unit/foo.test.js ${word}`, (piece) => (piece === '-' ? 'allow' : 'rename-test')],
  // Only a literal test file name is paired with a delete in another command.
  [(word) => `ls ${word} && rm notes.log`, (piece) => (piece === '_test.' ? 'delete-test' : 'allow')],
];

// A name pattern that rescanned such a word from every position took longer
// than the hook timeout to answer, and a hook that times out gives no verdict.
describe('Regression: long words in a command', () => {
  // In a child, over stdin: a slow pattern is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict on 50,000-character words, each in under 250 ms', () => {
    const cases = PIECES.flatMap(piece => FRAMES.map(([frame, verdict], index) =>
      ({ id: `${JSON.stringify(piece)}, form ${index}`, command: frame(wordOf(piece, 50000)), verdict: verdict(piece) })));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { id, command, verdict } of cases) {
        // Named before it runs, so a check that never returns still says which one it was.
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        const result = checkTool('Bash', { command }, level);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 250)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(cases), timeout: 60000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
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
