/**
 * xargs or find -exec with cat on the same line: allowed when the whole line shows that no listed
 * file reaches cat, refused otherwise with a reason that says what the guard cannot see.
 */
require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '../protect-secrets.js');
const GUARDS = { 'protect-secrets': require(SCRIPT), 'guard-pack': require('../../guard-pack/lib/protect-secrets.js') };
const S = String.raw;

// [line, the rule that refuses it]
const XARGS = 'xargs-cat-env';
const FIND = 'find-exec-cat-env';

const ALLOWED = [
  // cat is part of another word
  'git ls-files | xargs grep -l category',
  "git ls-files '*.ts' | xargs -0 -n 1 grep -ln \"product category\"",
  'git ls-files | xargs grep -n category 2>/dev/null | head -20',
  'ls src/*.ts | xargs -I{} grep -c category {}',
  "find . -name '*.py' -exec grep -l 'category' {} +",
  S`find . \( -name '*.ts' -o -name '*.js' \) -not -path '*/node_modules/*' -exec grep -n useless {} \;`,
  "find src -name '*.ts' -print0 | xargs -0 grep -l category",
  'git ls-files | xargs wc -l | grep category',
  // cat is a later command and reads a file the line names
  'git diff --name-only | xargs wc -l && cat README.md',
  'cd app && git diff --name-only HEAD~1 | xargs ls -l; cat -n docs/notes.md | head -5',
  S`find . -name '*.log' -mtime +7 -exec rm {} \; && cat summary.txt`,
];

const UNSEEN = [
  // the listed files do reach cat
  ['ls *.md | xargs cat', XARGS],
  ['git ls-files | xargs cat', XARGS],
  ['git ls-files | xargs -n 1 /bin/cat', XARGS],
  ["git ls-files | xargs c''at", XARGS],
  ["git ls-files | xargs sh -c 'cat \"$@\"' _", XARGS],
  ['git ls-files | xargs env cat', XARGS],
  ['git ls-files | xargs zcat', XARGS],
  ['git ls-files | xargs grep -l category | xargs cat', XARGS],
  ["find src -name '*.ts' -exec cat {} +", FIND],
  [S`find src -name '*.ts' -exec sh -c 'cat "$1"' _ {} \;`, FIND],
  [S`find . -name '*.ts' -exec grep -l category {} \; -exec cat {} \;`, FIND],
  // the program shows the text of the listed files
  ['git ls-files | xargs grep -v category', XARGS],
  ['git ls-files | xargs grep -A 9 category', XARGS],
  ['git ls-files | xargs grep -n . && cat README.md', XARGS],
  ['git ls-files | xargs head && cat README.md', XARGS],
  ["find . -name '*.ts' -exec head {} + && cat README.md", FIND],
  // the line is not understood whole
  ['git ls-files | xargs -I grep grep -l category', XARGS],
  ['git ls-files | xargs -a list.txt grep -l category', XARGS],
  ['git ls-files | xargs grep -l "$category"', XARGS],
  ['git diff | xargs ls && cat README.md', XARGS],
  ['echo a.txt | xargs grep -l category', XARGS],
  ['git ls-files | xargs wc -l && cat *.json', XARGS],
  ['git ls-files | xargs wc -l && cat $FILE', XARGS],
  ['git ls-files | xargs wc -l && cat README.md > out.txt', XARGS],
  ['git ls-files | xargs wc -l && (cat README.md)', XARGS],
  ['git ls-files | xargs wc -l | cat', XARGS],
  ['ls() { cat; }; git ls-files | xargs ls && cat README.md', XARGS],
  // a name that may be a secret, or a cat of its own, anywhere on the line
  ['ls id_rsa | xargs grep -l category', XARGS],
  ['ls ~/.ssh | xargs grep -l category', XARGS],
  ["find . -name 'id_*' -exec grep -l category {} +", FIND],
  ['cd .ssh && git ls-files | xargs wc -l && cat config', XARGS],
  ['git ls-files | xargs grep -l cat', XARGS],
];

const NAMED = [
  ['echo .env | xargs cat', XARGS],
  ['ls .env | xargs cat', XARGS],
  ['ls .env | xargs grep -l category', XARGS],
  [S`find . -name .env -exec cat {} \;`, FIND],
  ["find . -name '.env*' -exec cat {} +", FIND],
];

for (const [name, { checkBashCommand }] of Object.entries(GUARDS)) {
  describe(`${name}: xargs or find -exec with cat on the line`, () => {
    for (const cmd of ALLOWED) it(`allows ${cmd}`, () => {
      for (const level of ['critical', 'high', 'strict']) assert.strictEqual(checkBashCommand(cmd, level).blocked, false, level);
    });
    for (const [cmd, id] of UNSEEN) it(`refuses ${cmd}`, () => {
      for (const level of ['high', 'strict']) {
        const { blocked, pattern } = checkBashCommand(cmd, level);
        assert.ok(blocked, level);
        assert.strictEqual(pattern.id, id);
        assert.match(pattern.reason, /cannot see which files/);
        assert.doesNotMatch(pattern.reason, /\.env/);
      }
    });
    for (const [cmd, id] of NAMED) it(`refuses ${cmd} and names .env`, () => {
      const { blocked, pattern } = checkBashCommand(cmd, 'high');
      assert.ok(blocked);
      assert.strictEqual(pattern.id, id);
      assert.match(pattern.reason, /\.env/);
    });
    it('still refuses a secret file read by the later cat', () => {
      for (const file of ['.env', 'id_rsa', 'credentials.json', '.netrc', 'server.pem']) {
        assert.ok(checkBashCommand(`git ls-files | xargs wc -l && cat ${file}`, 'high').blocked, file);
      }
    });
    it('keeps the high verdict when a strict rule also matches', () => {
      const { pattern } = checkBashCommand('git ls-files | xargs grep -l category && cat README.md | llm', 'strict');
      assert.strictEqual(pattern.id, XARGS);
      assert.strictEqual(pattern.level, 'high');
    });
  });
}

describe('end to end', () => {
  const run = (command) => JSON.parse(spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' }).stdout);
  it('allows the harmless line and tells the truth about the other', () => {
    assert.deepStrictEqual(run('git ls-files | xargs grep -l category'), {});
    const out = run('git ls-files | xargs cat').hookSpecificOutput;
    assert.strictEqual(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /\[xargs-cat-env\] Cannot execute: xargs with cat on the same line/);
  });
});
