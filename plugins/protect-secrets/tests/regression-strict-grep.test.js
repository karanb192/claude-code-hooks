#!/usr/bin/env node
/**
 * Regression: strict level: a recursive grep for secrets with the flag after the pattern, and base64 of any secret file
 * Each recorded input below was allowed before this fix. Both the standalone
 * hook and guard-pack's bundled copy must refuse it at its recorded level.
 *
 * Run: node --test plugins/protect-secrets/tests/regression-strict-grep.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const standalone = require('../protect-secrets.js');
const bundled = require('../../guard-pack/lib/protect-secrets.js');

const REFUSED = [
  ["grep password -r .", 'strict'],
  ["grep -i password . -r", 'strict'],
  ["base64 ~/.ssh/id_ed25519", 'strict'],
  ["base64 ~/.kube/config", 'strict'],
  // The flag still counts behind a redirection, inside a quoted pattern, or before a --.
  ["grep token . 2>&1 -r", 'strict'],
  ['grep -r "foo&token" .', 'strict'],
  ["grep -r -- password .", 'strict'],
  // A backup copy of a secret file is still the secret.
  ["base64 .npmrc.bak", 'strict'],
  ["base64 .npmrc.backup", 'strict'],
  // A name the file tools refuse counts on its whole name, with or without a backup suffix.
  ["base64 .azure/accessTokens.json", 'strict'],
  ["base64 .azure/accessTokens.json.bak", 'strict'],
  ["base64 < .azure/accessTokens.json", 'strict'],
];

const ALLOWED = [
  ['grep password config.yml', 'strict'],
  ['grep -i --color=auto token file.txt', 'strict'],
  ['grep token README.md -n', 'strict'],
  ['grep -r foo .', 'strict'],
  ['base64 image.png', 'strict'],
  ['grep password -r .', 'high'],
  // A -r that belongs to another command, or a file named -r after --, is not grep's flag.
  ['grep token README.md && ls -r', 'strict'],
  ['grep token README.md\nls -r', 'strict'],
  ['grep token -- -r', 'strict'],
  // The whole operand is classified: .npmrc.md is a different file from .npmrc.
  ['base64 .npmrc.md', 'strict'],
  ['base64 docs/.npmrc.md', 'strict'],
];

const LONG_GREPS = [
  ['many terms and no recursive flag', 'token ', 10000],
  ['many recursive flags and no term', '-r ', 20000],
];

// CPU time, not the clock: a busy CI runner stretches the clock and fails a fixed limit at random.
function cpuMs(fn) {
  const start = process.cpuUsage();
  fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

// The speed check below runs one command sixteen times and a command sixteen times as long once.
// The two cost about the same when time grows in step with length. When time grows with the square
// of the length, which is what the grep rule once did, the long one costs about ten times as much.
// The limit is five: on Node 18 a healthy rule already measures up to about twice.
const PARTS = 16;
const ROUNDS = 5;
const LIMIT = 5;
for (const [name, mod] of [['protect-secrets', standalone], ['guard-pack copy', bundled]]) {
  describe(`${name}: recorded inputs are refused`, () => {
    for (const [command, level] of REFUSED) {
      it(`${level}: ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, level);
        assert.strictEqual(r.blocked, true, `allowed: ${command}`);
      });
    }
  });

  for (const [label, word, size] of LONG_GREPS) {
    it(`${name}: a long grep with ${label} takes time in step with its length`, () => {
      const short = 'grep ' + word.repeat(size / PARTS);
      const long = 'grep ' + word.repeat(size);
      const run = (command) => mod.check('Bash', { command }, 'strict');
      assert.strictEqual(run(short).blocked, false);
      assert.strictEqual(run(long).blocked, false);
      let parts = Infinity;
      let whole = Infinity;
      for (let i = 0; i < ROUNDS; i++) {
        parts = Math.min(parts, cpuMs(() => { for (let j = 0; j < PARTS; j++) run(short); }));
        whole = Math.min(whole, cpuMs(() => run(long)));
      }
      const said = `${size} words took ${whole.toFixed(0)} ms of CPU, ${PARTS} runs of ${size / PARTS} took ${parts.toFixed(0)} ms`;
      assert.ok(whole < LIMIT * parts, said);
      assert.ok(whole < 5000, said);
    });
  }

  describe(`${name}: neighbouring commands stay allowed`, () => {
    for (const [command, level] of ALLOWED) {
      it(`${level}: ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, level);
        assert.strictEqual(r.blocked, false, `refused as ${r.pattern && r.pattern.id}: ${command}`);
      });
    }
  });
}
