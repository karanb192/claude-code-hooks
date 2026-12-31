#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: rm of build and cache output named
 * through its test folder gets the verdict of the same rm after a cd
 *
 * Run: node --test plugins/protect-tests/tests/regression-cache-deletes.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

const { checkTool } = require('../protect-tests.js');

// No such folder, so nothing here depends on the disk.
const REPO = path.join(os.tmpdir(), 'protect-tests-no-such-folder').replace(/\\/g, '/');
function each(commands, expected, cwd = REPO) {
  for (const level of ['critical', 'high', 'strict']) for (const command of commands) {
    const result = checkTool('Bash', { command }, level, cwd);
    assert.strictEqual(result.blocked ? result.id : 'allow', expected, `${level}: ${command}`);
  }
}

describe('Regression: build and cache output inside a test folder', () => {
  it('allows the direct form of what passes after a cd', () => {
    each(['rm -rf tests/__pycache__', 'rm -rf tests/node_modules', 'rm -f tests/a.log', 'cd tests && rm -rf __pycache__', 'cd tests && rm -rf node_modules', 'cd tests && rm -f a.log'], 'allow');
  });

  it('allows several names in one folder, any test folder, quotes and a quiet redirect', () => {
    each(['rm -r -f tests/__pycache__ tests/.pytest_cache tests/coverage', 'rm tests/a.log', 'rm -rf ./tests/__pycache__', 'rm -rf packages/app/__tests__/node_modules',
      'rm -rf MyApp.Tests/build', `rm -rf ${REPO}/tests/__pycache__`, 'rm -rf "tests/__pycache__"', 'rm -rf tests/__pycache__ 2>/dev/null'], 'allow');
  });

  it('denies a test, a test folder, or anything else in the folder', () => {
    each(['rm -rf tests', 'rm -rf tests/', 'rm tests/test_login.py', 'cd tests && rm -r unit', 'rm -rf tests/__pycache__ tests/unit', 'rm -rf tests/unit tests/__pycache__',
      'rm -rf tests/unit', 'rm tests/conftest.py', 'rm -rf tests/__pycache__ tests', 'rm tests/build.js', 'rm tests/a.test.js', 'rm tests/a.log.js'], 'delete-test');
  });

  it('denies a backup of a test, a scratch path named like a test, and a document in specs', () => {
    each(['rm tests/a.test.js.bak', 'rm -rf /tmp/test', 'rm /tmp/test_repro.py', 'rm docs/specs/plan.md'], 'delete-test');
  });

  it('denies names in different folders, below a second folder, or with a trailing slash', () => {
    each(['rm -rf tests/__pycache__ spec/coverage', 'rm -rf tests/__pycache__ coverage', 'rm -rf tests/unit/__pycache__', 'rm -rf tests/__pycache__/', 'rm -rf tests//__pycache__',
      'rm -rf tests/__pycache__ ./tests/coverage'], 'delete-test');
  });

  it('denies a name that rm would read as an option after the cd', () => {
    each(['rm tests/-rf', 'rm -rf tests/-unit', 'rm tests/-f tests/build'], 'delete-test');
  });

  it('denies a path with .. or . as a name', () => {
    each(['rm -rf tests/..', 'rm -rf tests/.', 'rm -rf tests/../tests/__pycache__', 'rm -rf tests/../src', 'rm -rf tests/build/..', 'rm -rf src/../tests/coverage'], 'delete-test');
  });

  it('denies a delete in the working folder when that is the test folder', () => {
    each([`rm -rf ${REPO}/tests/unit`, `rm -rf ${REPO}/tests/__pycache__`], 'delete-test', `${REPO}/tests`);
    each([`rm -rf ${REPO}/tests/unit`], 'delete-test', `${REPO}/src`);
  });

  it('denies every line that is not one plain rm', () => {
    each(['rm -rf tests/*.log', 'rm -rf tests/$X', 'rm -rf "tests/$X"', 'rm -rf tests/{build,unit}', 'rm -rf tests/$(cat x)', 'rm -rf ~/tests/build', "rm -rf '~/tests/build'", "rm 'tests/a b.log'",
      'sudo rm -rf tests/build', 'X=1 rm -rf tests/build', '/bin/rm -rf tests/build', '\\rm -rf tests/build', 'git rm -r tests/build', 'trash tests/build', 'unlink tests/a.log', 'xargs rm tests/a.log',
      'rm -rf tests/build > out.log', 'rm -rf tests/build | cat', 'rm -rf tests/build & ls', 'rm -rf tests/build && npm test', '(rm -rf tests/build)', 'rm -rf tests/build # x',
      'rm -rf -- tests/build', 'rm --recursive tests/build', 'rm tests/build -rf', 'rm -rf tests/build\nls'], 'delete-test');
  });
});
