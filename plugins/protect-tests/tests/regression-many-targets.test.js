#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a command that writes to many files
 *
 * Run: node --test plugins/protect-tests/tests/regression-many-targets.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

const SKIP_JS = `"it.skip('adds', () => {});"`;
const SKIP_PY = '"@pytest.mark.skip"';
// Lists of file operands, about `length` characters long. The last two name a test that exists.
const TARGETS = {
  'one plain name': (length) => 'x '.repeat(length / 2),
  'one existing file': (length) => 'notes.txt '.repeat(length / 10),
  'one .py name': (length) => 'a.py '.repeat(length / 5),
  'numbered .py names': (length) => Array.from({ length: length / 9 }, (_, i) => `a${i}.py `).join(''),
  'numbered names': (length) => Array.from({ length: length / 7 }, (_, i) => `f${i} `).join(''),
  'spellings of one file': (length) => Array.from({ length: Math.floor(Math.sqrt(length)) }, (_, i) => `${'./'.repeat(i)}notes.txt `).join(''),
  'a test file': (length) => 'tests/a.test.js '.repeat(length / 16),
  'a file that defines tests': (length) => 'src/checks.py '.repeat(length / 14),
};
const TESTS = ['a test file', 'a file that defines tests'];
const redirects = (targets) => targets.trim().split(' ').map(file => `> ${file} `).join('');
const onlyIntoTests = (name) => (TESTS.includes(name) ? 'skip-test' : 'allow');
// [command, verdict for the kind of target list]
const FRAMES = [
  [(targets) => `echo hi | tee ${targets}`, () => 'allow'],
  [(targets) => `echo hi | tee -a ${targets}`, () => 'allow'],
  [(targets) => `echo hi ${redirects(targets)}`, () => 'allow'],
  [(targets) => `echo ${SKIP_JS} | tee ${targets}tests/a.test.js`, () => 'skip-test'],
  [(targets) => `echo ${SKIP_JS} | tee tests/a.test.js ${targets}`, () => 'skip-test'],
  [(targets) => `echo ${SKIP_JS} ${redirects(targets)}> tests/a.test.js`, () => 'skip-test'],
  [(targets) => `echo ${SKIP_PY} | tee -a ${targets}tests/test_math.py`, () => 'skip-test'],
  [(targets) => `echo ${SKIP_JS} | tee ${targets}`, onlyIntoTests],
  [(targets) => `echo ${SKIP_PY} | tee ${targets}`, onlyIntoTests],
];

// What a command writes was rebuilt, and searched for markers and test
// definitions, once for every file it writes to, so a command with thousands
// of targets took seconds to answer.
describe('Regression: a command that writes to many files', () => {
  let cwd;
  before(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-targets-'));
    fs.mkdirSync(path.join(cwd, 'tests'));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, 'tests/a.test.js'), "it('adds', () => {});\n");
    fs.writeFileSync(path.join(cwd, 'tests/test_math.py'), 'def test_adds():\n    pass\n');
    fs.writeFileSync(path.join(cwd, 'src/checks.py'), 'def test_inline():\n    pass\n');
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'notes\n');
    fs.writeFileSync(path.join(cwd, 'tests/skipped.test.js'), "it.skip('later', () => {});\n");
    fs.writeFileSync(path.join(cwd, 'src/Plain.java'), 'class Plain {}\n');
    fs.writeFileSync(path.join(cwd, 'src/Plain.cs'), 'class Plain {}\n');
  });
  after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const verdictOf = (command, level = 'high') => {
    const result = checkTool('Bash', { command }, level, cwd);
    return result.blocked ? result.id : 'allow';
  };

  // In a child, over stdin: a slow check is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict on 100,000 characters of targets, each in under 500 ms', () => {
    // Each numbered name is a different file to look up on disk, which is slow on a CI disk, so those lists are shorter.
    const lengthOf = (name) => (name.startsWith('numbered') ? 20000 : 100000);
    const cases = Object.entries(TARGETS).flatMap(([name, make]) => FRAMES.map(([frame, verdict], index) =>
      ({ id: `${name}, form ${index}`, command: frame(make(lengthOf(name))), verdict: verdict(name) })));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const { cwd, cases } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { id, command, verdict } of cases) {
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        const result = checkTool('Bash', { command }, level, cwd);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 500)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify({ cwd, cases }), timeout: 60000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
  });

  it('gives the same verdicts on a few targets', () => {
    for (const [name, make] of Object.entries(TARGETS)) for (const length of [20, 60, 400]) for (const [frame, verdict] of FRAMES) {
      const command = frame(make(length));
      assert.strictEqual(verdictOf(command), verdict(name), JSON.stringify(command));
    }
  });

  it('judges a target named twice once, and each spelling on its own', () => {
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} > tests/a.test.js > tests/a.test.js`), 'skip-test');
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} | tee notes.txt notes.txt tests/a.test.js tests/a.test.js`), 'skip-test');
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} | tee notes.txt ./tests/a.test.js`), 'skip-test');
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} | tee notes.txt notes.txt`), 'allow');
    // Appending and overwriting the same file are two questions: an append is judged without the file's text.
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} >> tests/a.test.js > /dev/null`), 'skip-test');
    assert.strictEqual(verdictOf("echo \"it('adds', () => {});\" > tests/a.test.js >> tests/a.test.js"), 'allow');
    // One skip over a file that has one adds none; the same skip appended adds one. Only the mode differs.
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} > tests/skipped.test.js`), 'allow');
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} > tests/skipped.test.js >> tests/skipped.test.js`), 'skip-test');
    assert.strictEqual(verdictOf(`echo ${SKIP_JS} >> tests/skipped.test.js > tests/skipped.test.js`), 'skip-test');
  });

  it('asks each language its own question about the same text', () => {
    // The text defines a Java test and no C# one, so only the .java target becomes a test file.
    const java = 'echo "@Test @Disabled void adds() {}"';
    assert.strictEqual(verdictOf(`${java} | tee src/Plain.cs`), 'allow');
    assert.strictEqual(verdictOf(`${java} | tee src/Plain.java`), 'skip-test');
    assert.strictEqual(verdictOf(`${java} | tee src/Plain.cs src/Plain.java`), 'skip-test');
    assert.strictEqual(verdictOf(`${java} | tee src/Plain.java src/Plain.cs`), 'skip-test');
    const csharp = 'echo "[Fact] [Ignore] public void Adds() {}"';
    assert.strictEqual(verdictOf(`${csharp} | tee src/Plain.java`), 'allow');
    assert.strictEqual(verdictOf(`${csharp} | tee src/Plain.java src/Plain.cs`), 'skip-test');
    assert.strictEqual(verdictOf(`${csharp} | tee src/Plain.cs src/Plain.java`), 'skip-test');
  });

  it('does not carry an answer from one command to the next', () => {
    const skip = `echo ${SKIP_JS} | tee tests/a.test.js`;
    const plain = "echo \"it('adds', () => {});\" | tee tests/a.test.js";
    for (let round = 0; round < 3; round++) {
      assert.strictEqual(verdictOf(skip), 'skip-test');
      assert.strictEqual(verdictOf(plain), 'allow');
      assert.strictEqual(verdictOf(`echo ${SKIP_PY} | tee src/checks.py`), 'skip-test');
      assert.strictEqual(verdictOf('echo "def helper(): pass" | tee src/checks.py'), 'allow');
      // Two commands in one call write different text to the same file.
      assert.strictEqual(verdictOf(`${plain}; ${skip}`), 'skip-test');
      assert.strictEqual(verdictOf(`${skip}; ${plain}`), 'skip-test');
    }
    const result = checkTool('Edit', { file_path: 'tests/a.test.js', old_string: "it('adds'", new_string: "it.skip('adds'" }, 'high', cwd);
    assert.strictEqual(result.id, 'skip-test');
    assert.strictEqual(checkTool('Edit', { file_path: 'tests/a.test.js', old_string: "'adds'", new_string: "'sums'" }, 'high', cwd).blocked, false);
  });
});
