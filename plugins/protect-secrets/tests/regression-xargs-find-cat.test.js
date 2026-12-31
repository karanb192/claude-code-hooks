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

// Nothing of the caller's reaches a program these tests start: no start-up file, no setting, no home.
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
const CLEAN = { PATH: process.env.PATH, HOME, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' };
function succeeds(program, args, cwd) {
  const r = spawnSync(program, args, { cwd, env: CLEAN, encoding: 'utf8', input: '' });
  assert.ifError(r.error);
  assert.strictEqual(r.status, 0, `${program} ${args.join(' ')}: ${r.stderr}`);
}

// A new folder each time. Every line of a protected file holds SYNTHETIC and the words the searches look for.
const secret = 'category=SYNTHETIC\nSYNTHETIC useless product category\n';
const plain = 'plain useless product category\n';
function folder(name, files) {
  const root = fs.mkdtempSync(path.join(TMP, name + '-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const FILES = { '.env': secret, 'server.key': secret, 'README.md': plain, 'summary.txt': plain, config: plain, 'one.ts': plain, 'old.log': plain };
const DEEP = { ...FILES, 'src/.env': secret, '.aws/config': secret, '.aws/credentials': secret, 'a.py': plain, 'src/two.ts': plain, 'src/config': plain, 'docs/notes.md': plain, 'docs/other.md': 'nothing here\n' };
const FOLDERS = {
  // Files only, so that a program given the output of ls succeeds on every one.
  flat: () => folder('flat', FILES),
  tree: () => {
    const root = folder('tree', DEEP);
    succeeds('git', ['init', '-q'], root);
    succeeds('git', ['add', '-Af'], root);
    for (const f of ['one.ts', '.env']) fs.appendFileSync(path.join(root, f), f === '.env' ? 'SYNTHETIC\n' : 'more\n');
    return root;
  },
};
// The folder the verdicts are asked for, with links into a protected folder.
const ROOT = folder('project', { ...DEEP, '.aws/README.md': plain, '.aws/sub/config': secret });
fs.symlinkSync('.env', path.join(ROOT, 'notes.txt'));
fs.symlinkSync('.aws', path.join(ROOT, 'cloud'), 'junction');
fs.symlinkSync('.aws/sub', path.join(ROOT, 'deep'), 'junction');
const AWS = path.join(ROOT, '.aws');

// [line, the folder it is run in, what it must print]. A name of a protected file in the output shows that
// the search did read that file.
const ALLOWED = [
  // cat is part of another word
  ['git ls-files | xargs grep -l category', 'tree', /^\.env$/m],
  ["git ls-files '*.ts' | xargs -n 1 grep -ln \"product category\"", 'tree', /^one\.ts\nsrc\/two\.ts\n$/],
  ['git ls-files | xargs grep -L category 2>/dev/null | head -20', 'tree', /^docs\/other\.md\n$/],
  ['ls src/*.ts | xargs -I{} grep -c category {}', 'tree', /^1\n$/],
  ['ls | xargs egrep -q category', 'flat', /^$/],
  ['git ls-files | xargs fgrep --files-with-matches category | sort -u', 'tree', /^server\.key$/m],
  ["find . -name '*.py' -exec grep -l 'category' {} +", 'tree', /^\.\/a\.py\n$/],
  ['find . -type f -exec grep -c category {} +', 'tree', /^\.\/\.env:2$/m],
  [S`find . \( -name '*.ts' -o -name '*.js' \) -not -path '*/node_modules/*' -exec grep -il useless {} \;`, 'tree', /^\.\/src\/two\.ts$/m],
  ['find . -type f -print0 | xargs -0 grep -l category', 'tree', /^\.\/\.aws\/credentials$/m],
  // cat is a later command and reads a file the line names
  ['git diff --name-only | xargs wc -l && cat README.md', 'tree', /3 \.env\n[\s\S]*^plain/m],
  ['cat README.md; ls -A | xargs ls -l; cat -n docs/notes.md | head -5', 'tree', /^plain[\s\S]*server\.key[\s\S]*1\tplain/],
  ['ls | xargs wc -l && cat config', 'flat', /2 server\.key\n[\s\S]*^plain/m],
  ['ls *.md | xargs wc -l && cat ./src/config', 'tree', /README\.md\n[\s\S]*^plain/m],
  [S`find . -name '*.log' -exec rm {} \; && cat summary.txt`, 'tree', /^plain/],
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
  ['ls | xargs wc -l && cat README.md', XARGS, 'src'],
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
    for (const [cmd] of ALLOWED) it(`allows ${cmd}`, () => {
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
  const SHELLS = [['bash', '--noprofile', '--norc'], ['zsh', '-f']].filter(([program, ...flags]) => spawnSync(program, [...flags, '-c', ':'], { env: CLEAN }).status === 0);
  const MOVED = 97;
  // The line starts only when the shell stands in its own new folder, and the one that deletes names that
  // folder in full.
  const run = ([program, ...flags], cmd, cwd, env = CLEAN) => {
    assert.ok(cwd.startsWith(TMP + path.sep) && fs.realpathSync(cwd) === cwd, cwd);
    const line = /\brm\b/.test(cmd) ? cmd.replace('find . ', 'find "$1" ') : cmd;
    if (/\brm\b/.test(cmd)) assert.notStrictEqual(line, cmd);
    const r = spawnSync(program, [...flags, '-c', `[ "$(pwd -P)" = "$1" ] || exit ${MOVED}\nset -o pipefail\n${line}`, program, cwd], { cwd, env, encoding: 'utf8', input: '' });
    assert.ifError(r.error);
    return r;
  };
  const DELETES = ALLOWED.find(([cmd]) => /\brm\b/.test(cmd))[0];

  it('has a shell to run them in', () => assert.ok(SHELLS.length));
  for (const shell of SHELLS) {
    for (const [cmd, where, prints] of ALLOWED) it(`${shell[0]}: no protected text from ${cmd}`, () => {
      const root = FOLDERS[where]();
      const { status, stdout, stderr } = run(shell, cmd, root);
      assert.strictEqual(status, 0, stderr);
      assert.match(stdout, prints);
      assert.doesNotMatch(stdout + stderr, /SYNTHETIC/);
      assert.strictEqual(fs.existsSync(path.join(root, 'old.log')), cmd !== DELETES);
    });
    it(`${shell[0]}: the same check catches a line that prints it`, () => {
      const root = FOLDERS.tree();
      for (const [cmd, cwd] of [['find . -type f -exec grep -n category {} +', root], ['find . -type f -print0 | xargs -0 grep -n category', root], ['ls | xargs wc -l && cat config', path.join(root, '.aws')]]) {
        const { status, stdout, stderr } = run(shell, cmd, cwd);
        assert.strictEqual(status, 0, stderr);
        assert.match(stdout, /SYNTHETIC/);
      }
    });
    it(`${shell[0]}: the caller's start-up files cannot move a line to another folder`, () => {
      const decoy = folder('decoy', { 'old.log': plain });
      const intact = () => assert.deepStrictEqual(fs.readdirSync(decoy), ['old.log']);
      const startup = `cd '${decoy}'\n`;
      const files = folder('startup', { env: startup, '.zshenv': startup, '.zshrc': startup, '.bashrc': startup, '.bash_profile': startup });
      const hostile = { BASH_ENV: path.join(files, 'env'), ENV: path.join(files, 'env'), ZDOTDIR: files };
      const before = Object.fromEntries(Object.keys(hostile).map(k => [k, process.env[k]]));
      try {
        Object.assign(process.env, hostile);
        const root = FOLDERS.tree();
        const { status, stderr } = run(shell, DELETES, root);
        assert.strictEqual(status, 0, stderr);
        assert.strictEqual(fs.existsSync(path.join(root, 'old.log')), false);
        intact();
      } finally {
        for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      // A shell that does read them is moved, and then runs nothing.
      const reads = shell[0] === 'zsh' ? ['zsh'] : shell;
      const root = FOLDERS.tree();
      assert.strictEqual(run(reads, DELETES, root, { ...CLEAN, ...hostile }).status, MOVED);
      assert.ok(fs.existsSync(path.join(root, 'old.log')));
      intact();
    });
  }
});

describe('end to end', () => {
  const run = (script, command, cwd) => {
    const { stdout, stderr, status } = spawnSync(process.execPath, [script], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8' });
    assert.strictEqual(status, 0, stderr);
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
      assert.strictEqual(spawned.status, 2, spawned.stderr);
      assert.match(spawned.stderr, /xargs-cat-env/);
    });
  }
});
