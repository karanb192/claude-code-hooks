/**
 * xargs or find -exec with cat on the same line: allowed when no text of a listed file can be printed
 * and a later cat reads only files the line names, refused otherwise with a reason that says what the
 * guard cannot see. The allowed lines are also run, on made-up secret files, to check what they print.
 */
require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '../protect-secrets.js');
const PACK = path.join(__dirname, '../../guard-pack/guard-pack.js');
const GUARDS = { 'protect-secrets': require(SCRIPT), 'guard-pack': require('../../guard-pack/lib/protect-secrets.js') };
const S = String.raw;
const XARGS = 'xargs-cat-env';
const FIND = 'find-exec-cat-env';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xargs-find-cat-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Every line of a protected file holds SYNTHETIC, and the word the searches look for.
function fixture(name) {
  const root = path.join(TMP, name);
  fs.rmSync(root, { recursive: true, force: true });
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  for (const f of ['.env', 'src/.env', 'server.key', '.aws/config', '.aws/credentials', '.aws/sub/config']) write(f, 'category=SYNTHETIC\nSYNTHETIC useless category\n');
  for (const f of ['README.md', 'summary.txt', 'config', 'one.ts', 'old.log', 'src/two.ts', '.aws/README.md', 'docs/notes.md', 'src/config']) write(f, 'plain category\n');
  fs.symlinkSync('.env', path.join(root, 'notes.txt'));
  fs.symlinkSync('.aws', path.join(root, 'cloud'), 'junction');
  fs.symlinkSync('.aws/sub', path.join(root, 'deep'), 'junction');
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['add', '-Af'], { cwd: root });
  return root;
}
const ROOT = fixture('project');
const AWS = path.join(ROOT, '.aws');

const ALLOWED = [
  // cat is part of another word
  'git ls-files | xargs grep -l category',
  "git ls-files '*.ts' | xargs -n 1 grep -ln \"product category\"",
  'git ls-files | xargs grep -L category 2>/dev/null | head -20',
  'ls src/*.ts | xargs -I{} grep -c category {}',
  'ls | xargs egrep -q category',
  'git ls-files | xargs fgrep --files-with-matches category | sort -u',
  "find . -name '*.py' -exec grep -l 'category' {} +",
  'find . -type f -exec grep -c category {} +',
  S`find . \( -name '*.ts' -o -name '*.js' \) -not -path '*/node_modules/*' -exec grep -il useless {} \;`,
  'find . -type f -print0 | xargs -0 grep -l category',
  // cat is a later command and reads a file the line names
  'git diff --name-only | xargs wc -l && cat README.md',
  'cat README.md; ls -A | xargs ls -l; cat -n docs/notes.md | head -5',
  'ls | xargs wc -l && cat config',
  'ls | xargs wc -l && cat ./src/config',
  S`find . -name '*.log' -exec rm {} \; && cat summary.txt`,
];

// [line, the rule that refuses it, the folder it runs in when it is not the project]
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
  // the search prints lines of the listed files, whatever word it looks for
  ['find . -type f -exec grep -n category {} +', FIND],
  ['find . -type f -print0 | xargs -0 grep -n category', XARGS],
  ['git ls-files | xargs grep category', XARGS],
  ['git ls-files | xargs egrep -n category', XARGS],
  ['git ls-files | xargs fgrep -h category', XARGS],
  ['git ls-files | xargs grep -o category', XARGS],
  ['git ls-files | xargs grep -v category', XARGS],
  ['git ls-files | xargs grep -A 9 category', XARGS],
  ['git ls-files | xargs grep --only-matching category', XARGS],
  // an option that is not on the list, even beside -l
  ['git ls-files | xargs grep -lo category', XARGS],
  ['git ls-files | xargs grep -l --color=always category', XARGS],
  ['git ls-files | xargs grep -l -e category', XARGS],
  ['git ls-files | xargs grep -n . && cat README.md', XARGS],
  ['git ls-files | xargs head && cat README.md', XARGS],
  ["find . -name '*.ts' -exec head {} + && cat README.md", FIND],
  // the later cat reaches a file the file tools refuse, by the folder it runs in or by a link
  ['ls | xargs wc -l && cat config', XARGS, AWS],
  ['ls | xargs wc -l && cat ./config', XARGS, AWS],
  ['ls | xargs wc -l && cat config', XARGS, path.join(ROOT, 'cloud')],
  ['ls | xargs wc -l && cat README.md', XARGS, AWS],
  ['ls | xargs wc -l && cat notes.txt', XARGS],
  ['ls | xargs wc -l && cat cloud/config', XARGS],
  ['ls | xargs wc -l && cat deep/../config', XARGS],
  ['ls | xargs wc -l && cat ../config', XARGS, path.join(ROOT, '.aws/sub')],
  ['ls | xargs wc -l && cat ../config', XARGS, path.join(ROOT, 'deep')],
  ['ls | xargs wc -l && cat missing.txt', XARGS, path.join(ROOT, 'deep')],
  // the folder is not known, or the line changes it
  ['ls | xargs wc -l && cat README.md', XARGS, null],
  ['ls | xargs wc -l && cat README.md', XARGS, 'project'],
  ['cd src && ls | xargs wc -l && cat README.md', XARGS],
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
  ['git ls-files | xargs wc -l && ln -s server.txt a && cat a', XARGS],
  ['git ls-files | xargs wc -l && grep -rn category .', XARGS],
  ['git ls-files | xargs wc -l | cat', XARGS],
  ['git ls-files | xargs wc -l && cat README.md | sort -n 5', XARGS],
  ['ls() { cat; }; git ls-files | xargs ls && cat README.md', XARGS],
  // a name that may be a secret, or a cat of its own, anywhere on the line
  ['ls id_rsa | xargs grep -l category', XARGS],
  ['ls ~/.ssh | xargs grep -l category', XARGS],
  ["find . -name 'id_*' -exec grep -l category {} +", FIND],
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
      for (const level of ['critical', 'high', 'strict']) assert.strictEqual(checkBashCommand(cmd, level, ROOT).blocked, false, level);
    });
    for (const [cmd, id, cwd = ROOT] of UNSEEN) it(`refuses ${cmd}${cwd === ROOT ? '' : ` in ${cwd && (path.relative(ROOT, cwd) || cwd)}`}`, () => {
      for (const level of ['high', 'strict']) {
        const { blocked, pattern } = checkBashCommand(cmd, level, cwd);
        assert.ok(blocked, level);
        assert.strictEqual(pattern.id, id);
        assert.strictEqual(pattern.level, 'high');
        assert.match(pattern.reason, /cannot see which files/);
        assert.doesNotMatch(pattern.reason, /\.env/);
      }
    });
    for (const [cmd, id] of NAMED) it(`refuses ${cmd} and names .env`, () => {
      const { blocked, pattern } = checkBashCommand(cmd, 'high', ROOT);
      assert.ok(blocked);
      assert.strictEqual(pattern.id, id);
      assert.match(pattern.reason, /\.env/);
    });
    it('still refuses a secret file read by the later cat', () => {
      for (const file of ['.env', 'id_rsa', 'credentials.json', '.netrc', 'server.key', '/etc/ssl/server.pem']) {
        assert.ok(checkBashCommand(`git ls-files | xargs wc -l && cat ${file}`, 'high', ROOT).blocked, file);
      }
    });
    it('needs no folder when the line has no later cat or names a whole path', () => {
      assert.strictEqual(checkBashCommand('git ls-files | xargs grep -l category', 'high').blocked, false);
      assert.strictEqual(checkBashCommand('ls | xargs wc -l && cat /work/README.md', 'high').blocked, false);
    });
    it('keeps the high verdict when a strict rule also matches', () => {
      const { pattern } = checkBashCommand('git ls-files | xargs grep -l category && cat README.md | llm', 'strict', ROOT);
      assert.strictEqual(pattern.id, XARGS);
      assert.strictEqual(pattern.level, 'high');
    });
  });
}

describe('what the allowed lines print', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, () => {
  // && as ; so that the later command runs even when wc fails on a folder.
  const run = (cmd, cwd) => { const r = spawnSync('bash', ['-c', cmd.replaceAll('&&', ';')], { cwd, encoding: 'utf8', input: '' }); assert.ifError(r.error); return r.stdout + r.stderr; };
  for (const cmd of ALLOWED) it(`no protected text from ${cmd}`, () => assert.doesNotMatch(run(cmd, fixture('run')), /SYNTHETIC/));
  it('the same check catches a line that prints it', () => {
    for (const [cmd, cwd] of [['find . -type f -exec grep -n category {} +', ROOT], ['find . -type f -print0 | xargs -0 grep -n category', ROOT], ['ls | xargs wc -l && cat config', AWS]]) {
      assert.match(run(cmd, cwd), /SYNTHETIC/);
    }
  });
});

describe('end to end', () => {
  const run = (script, command, cwd) => {
    const { stdout } = spawnSync(process.execPath, [script], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8' });
    return JSON.parse(stdout).hookSpecificOutput;
  };
  for (const [name, script] of [['protect-secrets', SCRIPT], ['guard-pack', PACK]]) {
    it(`${name} judges a later cat by the folder of the call`, () => {
      const line = 'ls | xargs wc -l && cat config';
      assert.strictEqual(run(script, line, ROOT), undefined);
      for (const cwd of [AWS, undefined]) {
        const out = run(script, line, cwd);
        assert.strictEqual(out.permissionDecision, 'deny');
        assert.match(out.permissionDecisionReason, /\[xargs-cat-env\] Cannot execute: xargs with cat on the same line/);
      }
    });
    it(`${name} allows a search that prints names only`, () => {
      assert.strictEqual(run(script, 'git ls-files | xargs grep -l category', ROOT), undefined);
      assert.strictEqual(run(script, 'git ls-files | xargs grep -n category', ROOT).permissionDecision, 'deny');
    });
  }
  // Codex reports the folder of the session, which need not be the folder of the command.
  for (const [name, script, args] of [['protect-secrets', path.join(__dirname, '../codex.js'), []], ['guard-pack', PACK, ['--host', 'codex']]]) {
    it(`${name} on Codex keeps refusing a later cat of a relative name`, () => {
      const spawned = spawnSync(process.execPath, [script, ...args], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls | xargs wc -l && cat config' }, cwd: ROOT }), encoding: 'utf8' });
      assert.match(spawned.stdout + spawned.stderr, /xargs-cat-env/);
    });
  }
});
