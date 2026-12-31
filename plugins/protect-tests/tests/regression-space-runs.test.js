#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: long runs of spaces and newlines
 *
 * Run: node --test plugins/protect-tests/tests/regression-space-runs.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

// The level is named, so an exported HOOK_SAFETY_LEVEL does not change what these expect.
function verdictOf(command, safetyLevel = 'high') {
  const result = checkTool('Bash', { command }, safetyLevel);
  return result.blocked ? result.id : 'allow';
}

const RUNS = { spaces: ' ', tabs: '\t', newlines: '\n', 'spaces and tabs': ' \t', 'CRLF lines': '\r\n' };
const runOf = (piece, length) => piece.repeat(Math.ceil(length / piece.length));
const verdictFor = (verdict, name) => (typeof verdict === 'function' ? verdict(name) : verdict);
// [command, verdict]: the same for every kind of run unless it is a function of the run's name.
const FRAMES = [
  [(run) => `${run}mv tests/unit/foo.test.js tests/unit/foo.test.js.bak`, 'rename-test'],
  [(run) => `mv tests/unit/foo.test.js tests/unit/foo.test.js.bak${run}`, 'rename-test'],
  [(run) => `mv tests/unit/foo.test.js${run}tests/unit/foo.test.js.bak`, 'rename-test'],
  [(run) => `mv tests/unit/foo.test.js tests/unit/foo.test.js.bak${run}# keep`, 'rename-test'],
  [(run) => `mv tests/unit/foo.test.js tests/unit/foo.test.js.bak${run}2>/dev/null`, 'rename-test'],
  [(run) => `git mv${run}tests attic`, 'rename-test'],
  [(run) => `mv${run}tests/unit/foo.test.js /tmp/gone.js`, 'delete-test'],
  [(run) => `mv tests/unit/foo.test.js /tmp/gone.js${run}| cat`, 'delete-test'],
  [(run) => `echo a${run}; mv tests/unit/foo.test.js /tmp/gone.js`, 'delete-test'],
  [(run) => `${run}rm -rf tests/unit/foo.test.js`, 'delete-test'],
  [(run) => `echo a${run}b`, 'allow'],
  [(run) => `mv notes.txt${run}notes.bak`, 'allow'],
  [(run) => `mv a.test.js b.test.js${run}# renamed, still a test`, 'allow'],
  // cp reads its operands with the same pattern as mv. The edited source is a path that cannot exist, so no file on disk decides these.
  // A carriage return before the line end belongs to cp's last operand, which is then not the test file.
  [(run) => `sed 's/it(/it.skip(/' /no/such/folder/widget.js > /tmp/out.js; cp /tmp/out.js tests/unit/foo.test.js${run}2>/dev/null`, (name) => (name === 'CRLF lines' ? 'allow' : 'skip-test')],
  [(run) => `sed 's/it(/it.skip(/' /no/such/folder/widget.js > /tmp/out.js; cp /tmp/out.js notes.txt${run}# not a test`, 'allow'],
  // A run with nothing after it: the search for a comment, redirect or pipe finds none.
  [(run) => `sed 's/it(/it.skip(/' /no/such/folder/widget.js > /tmp/out.js; cp /tmp/out.js tests/unit/foo.test.js${run}`, (name) => (name === 'CRLF lines' ? 'allow' : 'skip-test')],
  [(run) => `sed 's/it(/it.skip(/' /no/such/folder/widget.js > /tmp/out.js; cp /tmp/out.js notes.txt${run}`, 'allow'],
];

// The patterns that read a move started again at every space or newline of a
// run, so a long run took longer than the hook timeout to answer.
describe('Regression: long runs of spaces and newlines', () => {
  // In a child, over stdin: a slow pattern is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict around a 50,000-character run, each in under 500 ms', () => {
    const cases = Object.entries(RUNS).flatMap(([name, piece]) =>
      FRAMES.map(([frame, verdict], index) => ({ id: `${name}, form ${index}`, command: frame(runOf(piece, 50000)), verdict: verdictFor(verdict, name) })));
    const script = `
      const { checkTool } = require(${JSON.stringify(SCRIPT)});
      const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
      checkTool('Bash', { command: 'echo warm' });
      for (const level of ['high', 'strict']) for (const { id, command, verdict } of cases) {
        process.stdout.write(id + ' at ' + level + '\\n');
        const start = process.hrtime.bigint();
        const result = checkTool('Bash', { command }, level);
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        const got = result.blocked ? result.id : 'allow';
        if (!(ms < 500)) { process.stdout.write('SLOW ' + ms.toFixed(0) + ' ms\\n'); process.exit(2); }
        if (got !== verdict) { process.stdout.write('WRONG ' + got + ', wanted ' + verdict + '\\n'); process.exit(3); }
      }
      process.stdout.write('OK\\n');
    `;
    const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(cases), timeout: 60000, encoding: 'utf8' });
    const last = (child.stdout ?? '').trim().split('\n').slice(-2).join(' / ');
    if (child.error) assert.fail(`${child.error.code} on: ${last}`);
    assert.strictEqual(child.status, 0, last + child.stderr);
  });

  it('gives the same verdicts around short runs', () => {
    for (const [name, piece] of Object.entries(RUNS)) for (const length of [1, 2, 3, 40]) for (const [frame, verdict] of FRAMES) {
      const command = frame(runOf(piece, length * piece.length));
      // One space or tab between words is the plain command; a single newline splits it.
      assert.strictEqual(verdictOf(command), verdictFor(verdict, name), `${name} x${length}: ${JSON.stringify(command)}`);
    }
  });

  it('still ends the operands of a move at a comment, redirect or pipe', () => {
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js /tmp/x  # /keep/this'), 'delete-test');
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js kept.test.js  2>/tmp/log'), 'allow');
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js kept.test.js   | tee /tmp/log'), 'allow');
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js kept.test.js \t >/tmp/log'), 'allow');
    assert.strictEqual(verdictOf('mv tests/unit/foo.test.js /tmp/log#1'), 'delete-test');
    const edited = "sed 's/it(/it.skip(/' /no/such/folder/widget.js > /tmp/out.js";
    assert.strictEqual(verdictOf(`${edited}; cp /tmp/out.js tests/unit/foo.test.js  2>/dev/null`), 'skip-test');
    assert.strictEqual(verdictOf(`${edited}; cp /tmp/out.js tests/unit/foo.test.js \t | cat`), 'skip-test');
    assert.strictEqual(verdictOf(`${edited}; cp /tmp/out.js tests/unit/foo.test.js   # put back`), 'skip-test');
    assert.strictEqual(verdictOf(`${edited}; cp /tmp/out.js notes.txt  2>/dev/null`), 'allow');
  });

  it('still reads a move on its own line, after blank lines or a wrapper', () => {
    assert.strictEqual(verdictOf('echo start\n\n\n   mv tests/unit/foo.test.js tests/unit/foo.test.js.bak'), 'rename-test');
    assert.strictEqual(verdictOf('echo start\n \n\t\n  sudo mv tests/unit/foo.test.js /tmp/gone.js'), 'delete-test');
    assert.strictEqual(verdictOf('echo start;\n\n  git mv tests attic'), 'rename-test');
    assert.strictEqual(verdictOf('echo start\n\n  echo mv tests attic'), 'allow');
  });
});
