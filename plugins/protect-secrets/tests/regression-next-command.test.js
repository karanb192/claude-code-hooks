/**
 * The .env and key rules for cat and rm on a line with a later command, on a longer file name that holds
 * .key or .env, and on a public key: allowed when every command of a plain line passes on its own or every
 * operand is an ordinary name, refused with the same id and level otherwise. The allowed lines are also
 * run, on made-up files, to check what they print.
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
const LEVELS = ['critical', 'high', 'strict'];
const WINDOWS = process.platform === 'win32';
const POSIX = { skip: WINDOWS && 'needs POSIX links, modes and shells' };

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'next-command-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const SECRET = 'SYNTHETIC .key process.env.HOME\n';
const PLAIN = 'plain text\n';
const PUBLIC = 'ssh-ed25519 public half\n';
function write(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}
// A project beside a home of its own, new each time.
function world() {
  const root = fs.mkdtempSync(path.join(TMP, 'world-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  for (const f of ['.env', 'server.key', 'id_rsa', 'dist/.env', '.aws/config', '.aws/README.md', '.aws/user.key.ts', 'keys/id_dsa']) write(path.join(project, f), SECRET);
  for (const f of ['README.md', 'src/user.key.ts', 'dist/app.env.js', 'src/app.env.ts', 'src/id_rsa.key.ts']) write(path.join(project, f), PLAIN);
  write(path.join(project, 'package.json'), '{"name":"plain","key":"plain"}\n');
  write(path.join(project, 'data.json'), '{"key":"plain","list":[{"key":"plain"}]}\n');
  write(path.join(project, 'id_rsa.pub'), PUBLIC);
  write(path.join(home, '.ssh/id_ed25519'), SECRET, 0o600);
  for (const f of ['id_ed25519.pub', 'id_work.pub']) write(path.join(home, '.ssh', f), PUBLIC);
  // A private key under the name of a public one: renamed, and by either kind of link.
  write(path.join(home, '.ssh/id_dsa.pub'), SECRET, 0o600);
  if (!WINDOWS) {
    fs.symlinkSync('id_ed25519', path.join(home, '.ssh/id_rsa.pub'));
    fs.linkSync(path.join(project, 'keys/id_dsa'), path.join(project, 'keys/id_rsa.pub'));
    fs.symlinkSync('.env', path.join(project, 'notes.txt'));
    fs.linkSync(path.join(project, 'server.key'), path.join(project, 'copy.txt'));
    fs.symlinkSync('.aws', path.join(project, 'cloud'));
    fs.symlinkSync('../server.key', path.join(project, 'src/link.key.ts'));
    fs.linkSync(path.join(project, 'server.key'), path.join(project, 'src/hard.key.ts'));
  }
  return { project, home };
}
const { project: ROOT, home: HOME } = world();
process.env.HOME = HOME;

// [line, what it prints]
const ALLOWED = [
  // a later command that reads no secret
  ['cat package.json && jq ".key" data.json', /"key":"plain"[\s\S]*^"plain"$/m],
  ['cat README.md && node -e "console.log(process.env.HOME)"', /^plain text\n\/.*home\n$/],
  ['rm -rf dist && node -e "console.log(process.env.HOME)"', /^\/.*home\n$/],
  ["cat -n README.md 2>/dev/null | head -5 && jq -r '.list[0].key' ./data.json", /1\tplain text\nplain\n$/],
  ["head -n 1 README.md && echo 'then read .key or process.env.HOME'", /^plain text\nthen read/],
  ['cat README.md | cat && node -p process.env.HOME | wc -l', /^plain text\n\s*1\n$/],
  ['rm -rf dist && ls src/app.env.ts', /^src\/app\.env\.ts\n$/],
  ['rm -rf dist; mkdir -p dist; ls; pwd; echo "see process.env"', /README\.md[\s\S]*see process\.env\n$/],
];
// .key and .env inside the name of a source file
const NAMES = [
  ['cat src/user.key.ts', /^plain text\n$/],
  ["cat -n './src/user.key.ts'", /1\tplain text/],
  ['rm -f dist/app.env.js', /^$/],
  ['rm dist/app.env.js src/app.env.ts 2>/dev/null', /^$/],
];
const PUBLIC_KEYS = [
  ['cat ~/.ssh/id_ed25519.pub', /^ssh-ed25519 public half\n$/],
  ['cat ~/.ssh/id_work.pub ~/.ssh/id_ed25519.pub', /^(?:ssh-ed25519 public half\n){2}$/],
  ['cat ./id_rsa.pub', /^ssh-ed25519 public half\n$/],
];
const PASS = [...ALLOWED, ...NAMES, ...PUBLIC_KEYS];

const AWS = path.join(ROOT, '.aws');
// [line, id at high, folder when it is not the project]
const REFUSED = [
  // the lines that must stay refused
  ['cat ~/.ssh/id_ed25519', 'cat-ssh-key'],
  ['cat package.json && cat server.key', 'cat-ssh-key'],
  ['cat README.md && cat .env', 'cat-env'],
  ['rm -rf dist && rm .env', 'rm-env'],
  // the secret in another place, another spelling or another command
  ['cat .env && jq ".key" data.json', 'cat-env'],
  ['jq . data.json && cat README.md && jq . .env', 'cat-env'],
  ['cat README.md && jq ".key" .env', 'cat-env'],
  ['cat README.md && head -n 1 "./.env"', 'cat-env'],
  ["cat README.md && head -n 1 .e''nv", 'cat-env'],
  ['cat README.md && node -e "console.log(process.env.API_KEY)"', 'cat-env'],
  ['cat README.md && node -p process.env.GITHUB_TOKEN', 'cat-env'],
  ['cat README.md && jq -n "env.API.key"', 'cat-ssh-key'],
  ['cat README.md && jq -f .key data.json', 'cat-ssh-key'],
  // a program that can read, copy or run more than the line names
  ...['node -e "require(\'fs\').readdirSync(\'.\')"', 'node build.js', 'node', 'sh -c "sort notes.txt"', 'npm run build', 'npx vitest run', 'make', './run.sh', 'cp -r . out',
    'grep -r plain .', 'git add src', 'tar cf out.tar .', 'env', 'python3 build.py', 'docker compose config', 'mv a b', 'ln -s a b', 'tee a', 'm4 notes.txt', 'toString',
  ].map(c => [`${c} && rm -rf dist && ls src/app.env.ts`, c === 'env' ? 'env-dump' : 'rm-env']),
  ['git ls-files | xargs wc -l && cat README.md && jq ".key" data.json', 'cat-ssh-key'],
  // a pipe into anything but a filter that names no file
  ...['grep plain', 'sh', 'tee out.txt', 'xargs ls', 'head -n 5 README.md', 'cat -'].map(c => [`cat package.json && jq ".key" data.json | ${c}`, 'cat-ssh-key']),
  // a line that is not plain
  ['cat package.json\njq ".key" data.json', 'cat-ssh-key'],
  ['cat package.json & jq ".key" data.json', 'cat-ssh-key'],
  ['cat package.json && (jq ".key" data.json)', 'cat-ssh-key'],
  ['cat package.json && jq ".key" $FILE', 'cat-ssh-key'],
  ['cat package.json && jq ".key" *.json', 'cat-ssh-key'],
  ['cat package.json && jq ".key" data.json > out.txt', 'cat-ssh-key'],
  ['cat package.json && jq ".key" < data.json', 'cat-ssh-key'],
  ['cat package.json 10>/dev/null && jq ".key" data.json', 'cat-ssh-key'],
  ['cat package.json && jq ".key" data.json &&', 'cat-ssh-key'],
  ['cd .aws && cat README.md && jq ".key" data.json', 'cat-ssh-key'],
  ['alias jq=cat; cat package.json && jq ".key" data.json', 'cat-ssh-key'],
  ['A=1 cat package.json && jq ".key" data.json', 'cat-ssh-key'],
  ['cat package.json && jq -r .list[0].key data.json', 'cat-ssh-key'],
  [`cat package.json && jq ".key" data.json && echo ${'x'.repeat(4096)}`, 'cat-ssh-key'],
  // a file that is not what its name says, by the folder or by a link
  ['cat config && jq ".key" /work/data.json', 'cat-ssh-key', AWS],
  ['cat ../README.md && jq ".key" missing.json', 'cat-ssh-key', AWS],
  ['cat package.json && jq ".key" data.json', 'cat-ssh-key', null],
  ['cat package.json && jq ".key" data.json', 'cat-ssh-key', 'src'],
  // an ordinary name must be the whole story of the line
  ['cat server.key.bak', 'cat-ssh-key'],
  ['cat dist/app.env.js', 'cat-env'],
  ['cat src/id_rsa.key.ts', 'cat-ssh-key'],
  ['cat src/user.key.ts server.key', 'cat-ssh-key'],
  ['cat src/user.key.ts README.md', 'cat-ssh-key'],
  ['cat src/user.key.ts && ls', 'cat-ssh-key'],
  ['cat src/user.key.ts > out.txt', 'cat-ssh-key'],
  ['cat src/missing.key.ts', 'cat-ssh-key'],
  ['cat user.key.ts', 'cat-ssh-key', AWS],
  ['cat src/user.key.ts', 'cat-ssh-key', null],
  ['rm -f .env.js', 'rm-env'],
  ['rm -f app.env', 'rm-env'],
  ['rm -f app.env.js .env', 'rm-env'],
  ['rm -f .env/app.env.js', 'rm-env'],
  ['rm -f app.env.bak', 'rm-env'],
  // public keys
  ['cat ~/.ssh/id_ed25519.pub ~/.ssh/id_ed25519', 'cat-ssh-key'],
  ['cat ~/.ssh/id_*.pub', 'read-secret-file'],
  ['cat ~/.ssh/../.ssh/id_ed25519.pub', 'cat-ssh-key'],
  ['cat "~/.ssh/id_ed25519.pub"', 'cat-ssh-key'],
  ['cat ~/.ssh/id_ed25519.pub | head', 'cat-ssh-key'],
  ['cat ~/.ssh/id_missing.pub', 'read-secret-file'],
  ['cat id_rsa.pub', 'cat-ssh-key', null],
  ['cat id_rsa.pub', 'cat-ssh-key', 'project'],
  ['cp ~/.ssh/id_ed25519.pub out', 'cp-ssh-key'],
  ['rm ~/.ssh/id_ed25519.pub', 'rm-ssh-key'],
  ['sort ~/.ssh/id_ed25519.pub', 'read-secret-file'],
];
const REFUSED_LINKS = [
  ['cat notes.txt && jq ".key" data.json', 'cat-ssh-key'],
  ['cat copy.txt && jq ".key" data.json', 'cat-ssh-key'],
  ['cat package.json && jq ".key" cloud/README.md', 'cat-ssh-key'],
  ['cat package.json && jq ".key" data.json && head README.md', 'cat-ssh-key', path.join(ROOT, 'cloud')],
  ['cat src/link.key.ts', 'cat-ssh-key'],
  ['cat src/hard.key.ts', 'cat-ssh-key'],
  ['cat ~/.ssh/id_rsa.pub', 'cat-ssh-key'],
  ['cat ~/.ssh/id_dsa.pub', 'cat-ssh-key'],
  ['cat keys/id_rsa.pub', 'cat-ssh-key'],
];

for (const [name, { check }] of Object.entries(GUARDS)) {
  const verdict = (command, level, cwd = ROOT) => check('Bash', { command }, level, cwd);
  const refuses = ([command, id, cwd = ROOT]) => it(`refuses ${command.slice(0, 90)}${cwd === ROOT ? '' : ` in ${cwd && (path.relative(ROOT, cwd) || cwd)}`}`, () => {
    for (const level of ['high', 'strict']) {
      const { blocked, pattern } = verdict(command, level, cwd);
      assert.ok(blocked, level);
      assert.strictEqual(pattern.id, id);
    }
    if (/^cat-/.test(id)) assert.strictEqual(verdict(command, 'critical', cwd).pattern?.level, 'critical');
  });
  describe(`${name}: .env and key names beside the operands of cat and rm`, () => {
    for (const [command] of [...ALLOWED, ...NAMES.slice(2)]) it(`allows ${command}`, () => {
      for (const level of LEVELS) assert.strictEqual(verdict(command, level).blocked, false, level);
    });
    REFUSED.forEach(refuses);
  });
  describe(`${name}: names judged by the file they reach`, POSIX, () => {
    for (const [command] of [...NAMES.slice(0, 2), ...PUBLIC_KEYS]) it(`allows ${command}`, () => {
      for (const level of LEVELS) assert.strictEqual(verdict(command, level).blocked, false, level);
    });
    REFUSED_LINKS.forEach(refuses);
    it('gives the Read tool the same answer for a public key', () => {
      const read = (tool, file, cwd) => LEVELS.map(level => check(tool, { file_path: file }, level, cwd).pattern?.id);
      const key = path.join(HOME, '.ssh/id_ed25519.pub');
      assert.deepStrictEqual(read('Read', key), [undefined, undefined, undefined]);
      assert.deepStrictEqual(read('Read', '.ssh/id_work.pub', HOME), [undefined, undefined, undefined]);
      const no = ['ssh-private-key', 'ssh-private-key', 'ssh-private-key'];
      for (const f of ['id_ed25519', 'id_rsa.pub', 'id_dsa.pub', 'id_missing.pub']) assert.deepStrictEqual(read('Read', path.join(HOME, '.ssh', f)), no, f);
      assert.deepStrictEqual(read('Read', '.ssh/id_work.pub'), no);
      for (const tool of ['Edit', 'Write']) assert.deepStrictEqual(read(tool, key), no, tool);
    });
  });
}

describe('what the allowed lines print', POSIX, () => {
  const MOVED = 97;
  const start = (home) => ({ PATH: process.env.PATH, HOME: home, LC_ALL: 'C' });
  const SHELLS = [['bash', '--noprofile', '--norc'], ['zsh', '-f']].filter(([program, ...flags]) => spawnSync(program, [...flags, '-c', ':'], { env: start(HOME), input: '' }).status === 0);
  // The line starts only when the shell stands in its own new folder, and a delete names that folder in full.
  const run = ([program, ...flags], command, { project, home }) => {
    assert.ok(project.startsWith(TMP + path.sep) && fs.realpathSync(project) === project, project);
    const line = command.replace(/\brm .*?(?=$| 2>|;| &&)/g, m => m.replace(/ (?=dist|src)/g, ' "$1"/'));
    const r = spawnSync(program, [...flags, '-c', `[ "$(pwd -P)" = "$1" ] || exit ${MOVED}\n${line}`, program, project], { cwd: project, env: start(home), encoding: 'utf8', input: '' });
    assert.ifError(r.error);
    return r;
  };
  it('has a shell to run them in', () => assert.ok(SHELLS.length));
  for (const shell of SHELLS) {
    for (const [command, prints] of PASS) it(`${shell[0]}: no protected text from ${command}`, (t) => {
      if (/\bjq\b/.test(command) && spawnSync('jq', ['--version']).error) return t.skip('no jq here');
      const at = world();
      const { status, stdout, stderr } = run(shell, command, at);
      assert.strictEqual(status, 0, stderr);
      assert.match(stdout, prints);
      assert.doesNotMatch(stdout + stderr, /SYNTHETIC/);
      assert.strictEqual(fs.existsSync(path.join(at.project, 'dist/app.env.js')), !/\brm\b/.test(command));
    });
    it(`${shell[0]}: the same check catches a refused line that prints it`, () => {
      for (const command of ['cat notes.txt && node -e "console.log(process.env.HOME)"', 'cat src/link.key.ts', 'cat src/hard.key.ts', 'cat ~/.ssh/id_rsa.pub', 'cat ~/.ssh/id_dsa.pub', 'cat keys/id_rsa.pub']) {
        assert.match(run(shell, command, world()).stdout, /SYNTHETIC/, command);
      }
    });
  }
});

describe('end to end', () => {
  const run = (script, args, input) => spawnSync(process.execPath, [script, ...args], { input: JSON.stringify({ hook_event_name: 'PreToolUse', ...input }), encoding: 'utf8' });
  const LINE = 'cat package.json && jq ".key" data.json';
  for (const [name, script] of [['protect-secrets', SCRIPT], ['guard-pack', PACK]]) {
    it(`${name} judges the line by the folder of the call`, () => {
      const ask = (command, cwd) => JSON.parse(run(script, [], { tool_name: 'Bash', tool_input: { command }, cwd }).stdout).hookSpecificOutput;
      assert.strictEqual(ask(LINE, ROOT), undefined);
      for (const [command, cwd] of [[LINE, undefined], ['cat package.json && cat server.key', ROOT]]) {
        const out = ask(command, cwd);
        assert.strictEqual(out.permissionDecision, 'deny');
        assert.match(out.permissionDecisionReason, /\[cat-ssh-key\] Cannot execute: Reading private key/);
      }
    });
  }
  // Codex reports the folder of the session, which need not be the folder of the command.
  for (const [name, script, args] of [['protect-secrets', path.join(__dirname, '../codex.js'), []], ['guard-pack', PACK, ['--host', 'codex']]]) {
    it(`${name} on Codex keeps refusing relative names`, () => {
      const r = run(script, args, { tool_name: 'Bash', tool_input: { command: LINE }, cwd: ROOT });
      assert.strictEqual(r.status, 2, r.stderr);
      assert.match(r.stderr, /cat-ssh-key/);
    });
  }
});
