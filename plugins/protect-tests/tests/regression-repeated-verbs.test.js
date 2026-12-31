#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a command that repeats one verb
 *
 * Run: node --test plugins/protect-tests/tests/regression-repeated-verbs.test.js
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

const DELETES = ['rm ', 'git rm ', 'unlink ', 'shred ', 'trash '];
const EDITORS = ['sed ', 'perl ', 'ruby '];
const VERBS = [...DELETES, 'find ', ...EDITORS, 'awk ', 'gawk '];
const repeated = (verb, length) => verb.repeat(Math.ceil(length / verb.length));
const SKIP = "'s/it(/it.skip(/' tests/unit/foo.test.js";
// [command, verdict for the verb that is repeated]
const FRAMES = [
  [(run) => `${run}x`, () => 'allow'],
  [(run) => `${run}-rf tests`, (verb) => (DELETES.includes(verb) ? 'delete-test' : 'allow')],
  [(run) => `${run}. -name '*.test.js' -delete`, (verb) => (DELETES.includes(verb) || verb === 'find ' ? 'delete-test' : 'allow')],
  [(run) => `${run}-i ${SKIP}`, (verb) => (DELETES.includes(verb) ? 'delete-test' : EDITORS.includes(verb) ? 'skip-test' : 'allow')],
  [(run) => `echo ${run}; rm -rf tests`, () => 'delete-test'],
  [(run) => `${run}x | rm -rf tests`, () => 'delete-test'],
  [(run) => `find . ${run}| xargs rm`, () => 'allow'],
  [(run) => `${run}x; find . -name '*_test.go' -exec rm {} +`, () => 'delete-test'],
  [(run) => `${run}x && sed -i ${SKIP}`, (verb) => (DELETES.includes(verb) ? 'delete-test' : 'skip-test')],
  [(run) => `${run}x && perl -pi -e 's/it\\(/it.skip(/' tests/unit/foo.test.js`, (verb) => (DELETES.includes(verb) ? 'delete-test' : 'skip-test')],
  [(run) => `${run}x && gawk -i inplace '{ sub(/it\\(/, "it.skip(") } 1' tests/unit/foo.test.js`, (verb) => (DELETES.includes(verb) ? 'delete-test' : 'skip-test')],
];

// The patterns that pair a verb with a later target (rm with a test folder,
// find with -delete, sed with -i) scanned the rest of the command from every
// repeat of the verb, so a command made of one verb took seconds to answer.
describe('Regression: a command that repeats one verb', () => {
  // In a child, over stdin: a slow pattern is killed instead of hanging the
  // suite, and the inputs are larger than one argument may be.
  it('gives the right verdict on 100,000 characters of one verb, each in under 250 ms', () => {
    const cases = VERBS.flatMap(verb => FRAMES.map(([frame, verdict], index) =>
      ({ id: `${verb.trim()}, form ${index}`, command: frame(repeated(verb, 100000)), verdict: verdict(verb) })));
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

  it('gives the same verdicts when the verb is repeated a few times', () => {
    for (const verb of VERBS) for (const times of [1, 2, 3, 30]) for (const [frame, verdict] of FRAMES) {
      const command = frame(verb.repeat(times));
      assert.strictEqual(verdictOf(command), verdict(verb), JSON.stringify(command));
    }
  });

  it('still pairs a verb with a target that follows a second verb', () => {
    assert.strictEqual(verdictOf('rm notes.log rm -rf tests'), 'delete-test');
    assert.strictEqual(verdictOf('git rm a.log git  rm -r specs'), 'delete-test');
    assert.strictEqual(verdictOf("find . -name x find . -name '*.test.js' -delete"), 'delete-test');
    assert.strictEqual(verdictOf("find . find . -name '*.spec.ts' -exec /bin/rm {} +"), 'delete-test');
    assert.strictEqual(verdictOf(`sed -n p sed -i ${SKIP}`), 'skip-test');
    assert.strictEqual(verdictOf("perl -e 1 ruby -pi -e 's/it\\(/it.skip(/' tests/unit/foo.test.js"), 'skip-test');
  });

  it('still stops at a pipe, and still needs the flag or the target', () => {
    assert.strictEqual(verdictOf('rm notes.log | ls tests'), 'allow');
    assert.strictEqual(verdictOf('rm notes.log rm other.log'), 'allow');
    assert.strictEqual(verdictOf("find . -name '*.test.js' find . -print"), 'allow');
    assert.strictEqual(verdictOf(`sed -n sed -e ${SKIP}`), 'allow');
  });
});
