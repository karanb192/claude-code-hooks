#!/usr/bin/env node
/**
 * Every exported guard regex must reject a quote-heavy non-match quickly.
 * The grep-env rule used to take exponential time on quotes that never
 * reached ".env", which wedged the PreToolUse process (issue 67).
 *
 * Run: node --test tests/regex-backtracking.test.js
 */

require('./isolate.js');
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { assertInStep } = require('./growth.js');

const ROOT = path.resolve(__dirname, '..');
const scriptOf = (name) => path.join(ROOT, 'plugins', name, `${name}.js`);

const MODULES = [
  'protect-secrets',
  'block-dangerous-commands',
  'git-safety',
  'config-guard',
  'protect-tests',
  'subagent-spawn-cap',
  'case-insensitive-guard',
];

// Each rule with the export and the position that lead to it.
function rulesOf(mod) {
  const rules = [];
  for (const [list, value] of Object.entries(mod)) {
    if (!Array.isArray(value)) continue;
    value.forEach((item, at) => {
      if (item && item.regex instanceof RegExp) rules.push({ id: item.id, list, at });
    });
  }
  return rules;
}

const listOf = (size, item) => Array.from({ length: size }, (_, i) => item(i));

// Same segment as grep, many quotes, no ".env". A `&&` before the quotes
// hides them from grep-env, which is how the first version of this test passed
// on the exponential regex.
// An input with a third value gets that many ms of CPU time instead of the comparison.
const QUOTE_HEAVY = [
  [48, (size) => 'grep -c ' + listOf(size, (i) => `'a${i}' "b${i}"`).join(' ')],
  [48, (size) => 'grep -c ' + listOf(size, (i) => `'a${i}'"b${i}"x`).join('')],
  [208, (size) => 'grep -c "' + 'a '.repeat(size)],
  // Wrapper, option and path runs that never complete a match.
  [64, (size) => 'curl x | ' + 'sudo -n '.repeat(size) + 'harmless'],
  [80, (size) => 'git ' + '-C x '.repeat(size) + 'status'],
  [80, (size) => 'git ' + '-C "a" '.repeat(size) + 'status'],
  [80, (size) => 'git ' + '--git-dir=.git '.repeat(size) + 'status', 50],
  [80, (size) => 'curl x | sudo ' + '-u x '.repeat(size) + 'harmless'],
  [80, (size) => 'curl x | sudo ' + '-ux '.repeat(size) + 'harmless'],
  [80, (size) => 'curl x | env ' + '-uNAME '.repeat(size) + 'harmless'],
  [80, (size) => 'curl x ' + '| sudo env '.repeat(size) + 'harmless'],
  [208, (size) => 'curl x | env ' + '-S '.repeat(size) + 'harmless'],
  [64, (size) => "printf '%s\\n' 'sed -i s/" + '\\'.repeat(size) + " math.test.js'"],
  [208, (size) => 'grep ' + '-a '.repeat(size) + '> out.test.js'],
  [208, (size) => '{ ' + '( '.repeat(size) + 'echo x > a.test.js'],
  [64, (size) => 'curl x | env ' + '-u x A=1 '.repeat(size) + 'harmless'],
  [80, (size) => 'git push ' + '--push-option="a;b" '.repeat(size) + 'origin feat'],
  [64, (size) => 'find tests' + ' -print'.repeat(size) + ' | xargs' + ' -n 1'.repeat(size) + ' echo'],
  [304, (size) => 'rm -rf ' + 'a/'.repeat(size) + 'b'],
  [304, (size) => 'mv ' + 'x '.repeat(size) + 'y'],
].map(([size, input, limitMs]) => ({ id: input(2), size, input, limitMs }));

test('every exported guard regex reads quote-heavy non-targets in time that grows in step with them', () => {
  const rules = Object.fromEntries(MODULES.map((name) => [name, rulesOf(require(scriptOf(name)))]));
  assert.ok(rules['protect-secrets'].some((r) => r.id === 'grep-env'));
  const total = Object.values(rules).flat().length;
  assert.ok(total > 20, `expected the guard rule set, scanned ${total}`);
  for (const [name, found] of Object.entries(rules)) {
    if (!found.length) continue;
    assertInStep(scriptOf(name), (guard, input, { list, at }) => { guard[list][at].regex.test(input); },
      found.flatMap((rule) => QUOTE_HEAVY.map(({ id, ...input }) => ({ id: `${name}:${rule.id} on ${id}`, given: rule, ...input }))));
  }
});

// A grid of command words followed by one token repeated: the shape of the rm
// flag run that took block-dangerous-commands past the hook timeout.
const WORDS = ['', 'rm ', 'rm -rf ', 'git ', 'git push ', 'git rm ', 'cat ', 'grep ', 'curl x | ', 'find . ', 'sed -i ', 'mv ', 'cp ', 'chmod ', 'dd ', 'sudo ', 'env ', 'bash -c ', 'npx jest ', 'tee ', 'xargs '];
const TOKENS = ['-a ', 'a ', ' ', '-', '-- ', '-rf ', '--a ', '-C x ', '- a ', 'a/', '../', '"a" ', "'a' ", '\\ ', '$x ', '.env ', '&& ', '| ', '\t', 'a -'];
const PUMPED = [
  ...WORDS.flatMap((word) => TOKENS.flatMap((token) => ['x', ' ~', ' /'].map((end) => [48, (size) => word + token.repeat(size) + end]))),
  [32, (size) => 'rm ' + '-a '.repeat(size) + 'x && cat .env'],
  [3008, (size) => 'rm' + ' '.repeat(size) + 'x'],
  [3008, (size) => 'rm -' + ' '.repeat(size) + 'x'],
].map(([size, input]) => ({ id: JSON.stringify(input(2)), size, input }));

// Rules that live in private regexes or code (protect-tests' delete checks,
// the pipe-to-shell walker) are reached only through the exported checker.
const CHECKERS = {
  'protect-secrets': (guard, command) => { guard.check('Bash', { command }, 'strict'); },
  'block-dangerous-commands': (guard, command) => { guard.checkCommand(command, 'strict'); },
  'git-safety': (guard, command) => { guard.checkCommand(command, 'feature', 'strict'); },
  'protect-tests': (guard, command) => { guard.checkTool('Bash', { command }, 'strict'); },
  'config-guard': (guard, command, root) => { guard.checkTool('Bash', { command }, 'strict', root); },
  'case-insensitive-guard': (guard, command, root) => { guard.checkCommand(command, `${root}/no-such-dir`); },
};

for (const [name, judge] of Object.entries(CHECKERS)) {
  test(`${name} checks long runs of one token in time that grows in step with them`, () => {
    assertInStep(scriptOf(name), judge, [...QUOTE_HEAVY, ...PUMPED].map((input) => ({ ...input, given: ROOT })));
  });
}
