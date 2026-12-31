#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: long words in a command
 *
 * Run: node --test plugins/protect-tests/tests/regression-long-words.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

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
  // A line this long is judged as text, where only a literal test file name is paired with a delete in another command.
  [(word) => `ls ${word} && rm notes.log`, (piece) => (piece === '_test.' ? 'delete-test' : 'allow')],
];

// A name pattern that rescanned such a word from every position took longer
// than the hook timeout to answer, and a hook that times out gives no verdict.
describe('Regression: long words in a command', () => {
  it('gives the right verdict on 50,000-character words, in time that grows in step with them', () => {
    const cases = ['high', 'strict'].flatMap(level => PIECES.flatMap(piece => FRAMES.map(([frame, verdict], index) =>
      ({ id: `${JSON.stringify(piece)}, form ${index} at ${level}`, given: level, size: 50000, input: size => frame(wordOf(piece, size)), verdict: verdict(piece) }))));
    const judge = (guard, command, level) => {
      const result = guard.checkTool('Bash', { command }, level);
      return result.blocked ? result.id : 'allow';
    };
    assertInStep(SCRIPT, judge, cases);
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
    shouldAllow(`rm ${long}_test`);
    shouldAllow(`rm test_${long}`);
    shouldAllow(`rm ${long}.test.`);
    shouldAllow(`rm ${long}Test.javax`);
    shouldAllow(`rm Test${'a*'.repeat(2000)}.javax`);
    for (const piece of PIECES) shouldAllow(`ls ${wordOf(piece, 4000)} && rm notes.log`);
  });

  it('reads the same names as tests as before', () => {
    for (const name of ['test_math.py', 'mytest_math.py', 'a.b.test_x.py', 'test_test_a.py', 'test_.x.py', 'test_a..b', 'x_test._test.y', 'math_test.go',
      'a.test.js', 'a.spec.ts', 'user_spec.rb', '*.test.js', 'test_*.py', '*_test.go', 'TEST_A.PY', 'a.SPEC.ts', 'x/Tests/y.txt',
      'FooTest.java', 'FooTests.cs', 'TestFoo.kt', '*Test.java', '*Test*.java', 'Foo*Tests.java', 'src/*Foo*Test.java', 'Test*Test*.java', '*Test*Test.kt',
      '-n=*Tests.cs', 'a/Test-x.cs', '?Test.kt', 'a*?Tests.java', 'MyApp.Tests']) {
      shouldBlock(`rm ${name}`, 'delete-test');
    }
    for (const name of ['Latest.java', 'contests.cs', 'attest.json', 'test_notes', 'test_a', 'test_.', 'test_.x', 'test_test_', 'a_test', 'a_test.', '_test.x',
      'a.test', '.test.x', 'x.test.', 'Testing.md', 'FooTest.javax', 'Test.javas', 'Foo.Testsx', 'FooTest.java.orig', 'aTest*.py', 'x.tests', 'atests/x.log', 'contest/x.log', 'x/Tests/y.log']) {
      shouldAllow(`rm ${name}`);
    }
    // A listed test is not the operand of a delete in another command, unless something can hand it over.
    for (const name of ['*.test.js', 'test_*.py', '*Test.java', 'Foo*Tests.java', 'Test*Test*.java']) shouldAllow(`ls ${name} && rm notes.log`);
    for (const name of ['a.test.js', 'test_math.py', 'math_test.go', 'user_spec.rb']) {
      shouldAllow(`ls ${name} && rm notes.log`);
      shouldBlock(`ls ${name} | xargs rm`, 'delete-test');
    }
  });
});
