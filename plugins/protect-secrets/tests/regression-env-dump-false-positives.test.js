#!/usr/bin/env node
/**
 * Regression: env-dump only matches an actual environment dump, not text that
 * looks like one inside a quoted argument or command operand.
 *
 * Run: node --test plugins/protect-secrets/tests/regression-env-dump-false-positives.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const standalone = require('../protect-secrets.js');
const bundled = require('../../guard-pack/lib/protect-secrets.js');

const ALLOWED = [
  ["grep -i -E 'notion|export|email-notes' file.txt", 'high'],
  ['grep -i printenv notes.md', 'high'],
  ["python3 -c 'from collections import defaultdict; d=defaultdict(set)'", 'high'],
  ["grep -i -E 'env|set|export|declare' notes.md", 'high'],
  ["bash -c 'grep -i printenv notes.md'", 'high'],
];

const REFUSED = [
  ['printenv', 'high'],
  ['env', 'high'],
  ['export -p', 'high'],
  ['set', 'high'],
  ["'env'", 'high'],
  ['env -i printenv', 'high'],
  ['command -v printenv', 'high'],
  ['echo "$(printenv)"', 'high'],
  ['bash -c \'env\'', 'high'],
];

for (const [name, mod] of [['protect-secrets', standalone], ['guard-pack copy', bundled]]) {
  describe(`${name}: harmless commands with env-dump words stay allowed`, () => {
    for (const [command, level] of ALLOWED) {
      it(`${level}: ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, level);
        assert.strictEqual(r.blocked, false, `blocked as ${r.pattern && r.pattern.id}: ${command}`);
      });
    }
  });

  describe(`${name}: actual environment dumps stay refused`, () => {
    for (const [command, level] of REFUSED) {
      it(`${level}: ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, level);
        assert.strictEqual(r.blocked, true, `allowed: ${command}`);
        assert.strictEqual(r.pattern.id, 'env-dump', `wrong pattern for ${command}`);
      });
    }
  });
}
