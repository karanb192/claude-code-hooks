#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a line that names a test and only mentions rm or mv
 *
 * Run: node --test plugins/protect-tests/tests/regression-verb-operand.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');

const { checkTool } = require('../protect-tests.js');

const T = 'tests/a.test.js';
const RUN = `npx vitest run ${T}`;
// The working folder is named: the check asks whether it is itself a test folder.
const verdict = (command, level, cwd = '/repo') => {
  const result = checkTool('Bash', { command }, level, cwd);
  return result.blocked ? result.id : 'allow';
};
function each(commands, expected, levels = ['critical', 'high', 'strict'], cwd = undefined) {
  for (const level of levels) for (const command of commands) {
    assert.strictEqual(verdict(command, level, cwd), expected, `${level}: ${command}`);
  }
}

describe('Regression: the verb is the program and the test is its operand', () => {
  it('allows a test run or a read next to a delete of output', () => {
    each([`${RUN} && rm -rf coverage`, `${RUN}; rm -f /tmp/out.txt`, `rm -rf coverage && ${RUN}`, `${RUN} 2>&1 | tail -20; rm -rf ./packages/app/coverage/`,
      `npx jest --coverage ${T} && rm -rf coverage dist`, 'pytest -q tests/test_a.py && rm -rf .pytest_cache', 'python3 -m pytest tests/ || rm -f junit.xml',
      'go test ./tests/... && rm cover.out', `node --test ${T}\nrm -f notes.log`, `ls ${T} >/dev/null && rm notes.log`, `cat "${T}" & rm notes.log`], 'allow');
  });

  it('allows tests run with docker run --rm', () => {
    each([`docker run --rm node:22 ${RUN}`, 'docker run --rm node:22 npm test', 'docker run --rm -it node:22 npm test && rm -rf coverage'], 'allow');
  });

  it('allows rm or mv in a commit message or a grep pattern', () => {
    each([`git add ${T} && git commit -m "rm unused helper"`, `git add ${T} && git commit -m 'mv a.bak away' && git push`, `git add ${T} && git commit -am "one\n\nrm the old helper"`,
      `cat ${T} | grep rm`, 'grep -rn "rm " tests/', `grep -n 'rm\\|mv x.bak' ${T} | head -5`], 'allow');
  });

  it('allows an output file renamed next to a test run', () => {
    each([`mv notes.md notes.md.bak && npx jest ${T}`, `npx jest ${T}; mv notes.log notes.log.old`], 'allow');
  });
});

describe('Regression: a line that is not understood whole is judged as text', () => {
  it('denies a delete whose operand is a test', () => {
    each([`npx vitest run && rm ${T}`, `${RUN} && rm -rf tests`, `${RUN} && rm -rf coverage tests`, `${RUN} && rm -rf coverage; rm ${T}`, `git add ${T} && git rm ${T}`,
      'docker run --rm node:22 rm -rf tests', 'docker run --rm node:22 npm test && rm -rf tests', `ls ${T}\nrm ${T}`, `rm -rf coverage >/dev/null ${T}`, `rm -rf coverage &>/dev/null cat ${T}`], 'delete-test');
  });

  it('denies a test name that can reach a delete from another command', () => {
    each(['for f in tests/a.test.js tests/b.test.js; do rm "$f"; done', `ls ${T} | xargs rm`, `f=${T}; rm $f`, `rm $(ls ${T})`, `cp ${T} x.log && rm x.log`,
      'ln -s tests/unit coverage && rm -rf coverage/', `alias cat=rm; cat ${T}`, `git commit -m "$(rm ${T})"`, `sh -c "rm ${T}"`], 'delete-test');
  });

  it('denies a delete that could take tests along', () => {
    each([`${RUN} && rm -rf .`, `${RUN} && rm -rf src`, `${RUN} && rm -rf /tmp`, `${RUN} && rm -rf coverage/../tests`, `${RUN} && rm src/lib.rs`, `${RUN} && rm *.log`,
      'npx jest build/a.test.js && rm -rf build', 'npx jest ./Build/a.test.js && rm -rf build/', `${RUN} && rm -rf tests/coverage`], 'delete-test');
    each(['cat a.test.js && rm -f helper.txt', 'cat a.test.js && rm -rf coverage'], 'delete-test', undefined, '/repo/tests');
  });

  it('denies options and programs that can run or reach something else', () => {
    each([`npx rimraf ${T} && rm -rf coverage`, `npx jest --globalTeardown=./rm.js ${T}`, `docker run --rm -v .:/app node:22 ${RUN}`, `docker run --rm --entrypoint rm node:22 ${RUN}`,
      `docker exec web rm ${T}`, 'rg --pre rm x tests/', `${RUN} && sudo rm -rf coverage`, `${RUN} && unlink notes.log`], 'delete-test');
  });

  it('denies a rename of a test, or of a folder that holds a named test', () => {
    each([`mv ${T} ${T}.bak && npx jest`, `npx jest ${T} && mv ${T} ${T}.bak`, 'mv app app.bak && npx jest app/a.test.js', 'mv build.out build.out.bak && npx jest build.out/a.test.js'], 'rename-test', ['high', 'strict']);
  });

  it('reads a line of up to 4,096 characters', () => {
    const line = (length) => { const rest = ` ${T} && rm notes.log`; return 'ls ' + 'a'.repeat(length - 3 - rest.length) + rest; };
    each([line(4096)], 'allow');
    each([line(4097)], 'delete-test');
  });
});
