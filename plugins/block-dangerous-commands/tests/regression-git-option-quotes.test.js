#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: git global option values with quoted or escaped spaces
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-git-option-quotes.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertInStep } = require('../../../tests/growth.js');

const { checkCommand } = require('../block-dangerous-commands.js');

function shouldBlock(cmd, expectedId, safetyLevel = undefined) {
  const result = checkCommand(cmd, safetyLevel);
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but was ALLOWED: ${cmd}`);
  assert.strictEqual(result.pattern.id, expectedId, `Expected pattern '${expectedId}' but got '${result.pattern.id}'`);
}

function shouldAllow(cmd, safetyLevel = undefined) {
  const result = checkCommand(cmd, safetyLevel);
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but was BLOCKED by '${result.pattern?.id}': ${cmd}`);
}

describe('git global option value with a quoted or escaped space', () => {
  it('blocks reset --hard after -c key="two words"', () =>
    shouldBlock('git -c core.editor="code --wait" reset --hard', 'git-reset-hard'));
  it('blocks reset --hard after -C with an escaped space', () =>
    shouldBlock('git -C my\\ repo reset --hard', 'git-reset-hard'));
  it('blocks a force push to main after such a value', () =>
    shouldBlock('git -c core.editor="code --wait" push --force origin main', 'git-force-main'));
  it('allows safe subcommands after such a value', () => {
    shouldAllow('git -c core.editor="code --wait" commit');
    shouldAllow('git -C my\\ repo status');
  });
  it('reads a long run of quoted option values in time that grows in step with it', () => {
    assertInStep(require.resolve('../block-dangerous-commands.js'), (guard, command) => guard.checkCommand(command).blocked, [
      { id: 'quoted values', size: 5000, input: (size) => 'git ' + '-c a="b c" '.repeat(size) + 'status', verdict: false },
      { id: 'escaped backslashes', size: 10000, input: (size) => 'git -C ' + '\\\\ '.repeat(size) + 'x', verdict: false },
    ]);
  });
});
