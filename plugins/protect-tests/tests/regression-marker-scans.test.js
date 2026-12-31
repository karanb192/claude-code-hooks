#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: text that opens many annotations
 *
 * Run: node --test plugins/protect-tests/tests/regression-marker-scans.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool, SKIP_MARKERS } = require(SCRIPT);

const JAVA = 'src/FooTest.java';
const CSHARP = 'src/CalcTests.cs';
const DISABLED = { [JAVA]: '@Test(enabled = false)', [CSHARP]: '[Fact(Skip = "later")]' };
const PLAIN = { [JAVA]: '@Test\n', [CSHARP]: '[Fact]\n' };
const METHOD = { [JAVA]: 'void adds', [CSHARP]: 'public void Adds' };
// An annotation opened and never closed, for the file type it belongs to.
const PIECES = [['@Test(', JAVA], ['@Test(enabled', JAVA], ['@Test (groups = "a", ', JAVA], ['[Fact(', CSHARP], ['[Theory(DisplayName = "t", ', CSHARP], ['[ Fact ( ', CSHARP]];
const newFile = (file) => file.replace('Foo', 'New').replace('Calc', 'New');
// [name, call, verdict at high, verdict at strict]
const FRAMES = [
  ['an edit that does not apply', (text, file) => ['Edit', { file_path: file, old_string: text, new_string: `${text}x` }], 'allow', 'allow'],
  ['an edit of a missing file that disables', (text, file) => ['Edit', { file_path: newFile(file), old_string: text, new_string: `${text} ${DISABLED[file].slice(DISABLED[file].indexOf('(') + 1)}` }], 'skip-test', 'skip-test'],
  ['an edit that adds the text', (text, file) => ['Edit', { file_path: file, old_string: METHOD[file], new_string: text }], 'allow', 'allow'],
  ['an edit that adds the text and disables', (text, file) => ['Edit', { file_path: file, old_string: PLAIN[file], new_string: `${text}\n${DISABLED[file]}\n` }], 'skip-test', 'skip-test'],
  ['two edits, the second disables', (text, file) => ['MultiEdit', { file_path: file, edits: [{ old_string: METHOD[file], new_string: text }, { old_string: PLAIN[file], new_string: `${DISABLED[file]}\n` }] }], 'skip-test', 'skip-test'],
  ['a rewrite with the text only', (text, file) => ['Write', { file_path: file, content: text }], 'allow', 'allow'],
  ['a rewrite with the text, then a disabled test', (text, file) => ['Write', { file_path: file, content: `${text}\n${DISABLED[file]}\n` }], 'skip-test', 'skip-test'],
  ['a rewrite with a disabled test, then the text', (text, file) => ['Write', { file_path: file, content: `${DISABLED[file]}\n${text}` }], 'skip-test', 'skip-test'],
  ['a new file with the text, then a disabled test', (text, file) => ['Write', { file_path: newFile(file), content: `${text}\n${DISABLED[file]}\n` }], 'allow', 'write-skipped-test'],
];

// The TestNG and xUnit markers scanned to the closing bracket from every
// annotation that opens one, so text with thousands of unclosed annotations
// took longer than the hook timeout to answer.
describe('Regression: text that opens many annotations', () => {
  let cwd;
  before(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-markers-'));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, JAVA), 'class FooTest {\n  @Test\n  void adds() {}\n}\n');
    fs.writeFileSync(path.join(cwd, CSHARP), 'public class CalcTests {\n  [Fact]\n  public void Adds() {}\n}\n');
  });
  after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const verdictOf = ([tool, input], level) => {
    const result = checkTool(tool, input, level, cwd);
    return result.blocked ? result.id : 'allow';
  };

  // In a child, over stdin: a slow pattern is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict on 50,000 characters of unclosed annotations, each in under 250 ms', () => {
    const cases = PIECES.flatMap(([piece, file]) => FRAMES.map(([name, call, high, strict]) =>
      ({ id: `${JSON.stringify(piece)}, ${name}`, call: call(piece.repeat(Math.ceil(50000 / piece.length)), file), verdicts: { high, strict } })));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const { cwd, cases } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { id, call, verdicts } of cases) {
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        const result = checkTool(call[0], call[1], level, cwd);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 250)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdicts[level]) { process.stdout.write('WRONG ' + got + ', wanted ' + verdicts[level] + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify({ cwd, cases }), timeout: 60000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
  });

  it('gives the same verdicts on a few unclosed annotations', () => {
    for (const [piece, file] of PIECES) for (const times of [1, 2, 40]) for (const [name, call, high, strict] of FRAMES) {
      assert.strictEqual(verdictOf(call(piece.repeat(times), file), 'high'), high, `${JSON.stringify(piece)} x${times}, ${name}, high`);
      assert.strictEqual(verdictOf(call(piece.repeat(times), file), 'strict'), strict, `${JSON.stringify(piece)} x${times}, ${name}, strict`);
    }
  });

  it('still counts one disabled test per bracket', () => {
    const count = (text) => SKIP_MARKERS.reduce((sum, marker) => sum + (text.match(new RegExp(marker.source, marker.flags + 'g')) || []).length, 0);
    assert.strictEqual(count('@Test(enabled = false)'), 1);
    assert.strictEqual(count('@Test(groups = "a", enabled = false, enabled = false)'), 1);
    assert.strictEqual(count('@Test(enabled = false) void a() {} @Test(enabled=false) void b() {}'), 2);
    assert.strictEqual(count('@Test(@Test(enabled = false @Test(enabled = false)'), 1);
    assert.strictEqual(count('@Test(groups = "a") void a() {} enabled = false'), 0);
    assert.strictEqual(count('@Test(enabled = falsey)'), 0);
    assert.strictEqual(count('[Fact(Skip = "a")]'), 1);
    assert.strictEqual(count('[Theory(DisplayName = "t", Skip = "a", Skip = "b")]'), 1);
    assert.strictEqual(count('[Fact(Skip = "a")] void A() {} [ Theory ( Skip="b" ) ]'), 2);
    assert.strictEqual(count('[Fact([Fact(Skip = "a" [Fact(Skip = "b")]'), 1);
    assert.strictEqual(count('[Fact(DisplayName = "t")] Skip = 1'), 0);
    assert.strictEqual(count('[Fact] [Skip = 1]'), 0);
  });

  it('still denies a second disabled test in a file that has one', () => {
    fs.writeFileSync(path.join(cwd, 'src/BarTest.java'), 'class BarTest {\n  @Test(enabled = false)\n  void a() {}\n  @Test\n  void b() {}\n}\n');
    fs.writeFileSync(path.join(cwd, 'src/BarTests.cs'), 'public class BarTests {\n  [Fact(Skip = "later")]\n  public void A() {}\n  [Fact]\n  public void B() {}\n}\n');
    assert.strictEqual(verdictOf(['Edit', { file_path: 'src/BarTest.java', old_string: '  @Test\n', new_string: '  @Test(enabled = false)\n' }], 'high'), 'skip-test');
    assert.strictEqual(verdictOf(['Edit', { file_path: 'src/BarTests.cs', old_string: '  [Fact]\n', new_string: '  [Fact(Skip = "too")]\n' }], 'high'), 'skip-test');
    // Adding to the brackets of the one disabled test adds none.
    assert.strictEqual(verdictOf(['Edit', { file_path: 'src/BarTest.java', old_string: '@Test(enabled = false)', new_string: '@Test(groups = "slow", enabled = false)' }], 'high'), 'allow');
    assert.strictEqual(verdictOf(['Edit', { file_path: 'src/BarTests.cs', old_string: '[Fact(Skip = "later")]', new_string: '[Fact(DisplayName = "a", Skip = "later")]' }], 'high'), 'allow');
  });
});
