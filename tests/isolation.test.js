#!/usr/bin/env node
/**
 * A test run must not write to the contributor's home folder or git index, and
 * must not change with their environment or git configuration.
 *
 * Run: node --test tests/isolation.test.js
 * Or:  npm test
 *
 * `npm test` itself also fails when any test file writes to its home folder
 * (tests/run.js). That folder is not the contributor's, so it cannot show a tool
 * writing to a path of theirs. The checks here watch a stand-in for their machine.
 */
require('./isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ISOLATE = path.join(__dirname, 'isolate.js');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-')));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const list = (dir, keep) => fs.readdirSync(path.join(ROOT, dir)).filter(keep).map((name) => `${dir}/${name}`);
const isTest = (name) => name.endsWith('.test.js');
const inPlugins = (sub, keep) => list('plugins', () => true)
  .map((dir) => path.posix.join(dir, sub))
  .filter((dir) => fs.existsSync(path.join(ROOT, dir)) && fs.statSync(path.join(ROOT, dir)).isDirectory())
  .flatMap((dir) => list(dir, keep));
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// Every file and folder under dir, with the size of each file.
function tree(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? [`${full}/`, ...tree(full)] : [`${full} ${fs.statSync(full).size}`];
  }).sort();
}

// Paths of the caller that each tool the tests start can take from the environment.
const TOOL_PATHS = [
  'RUFF_CACHE_DIR', 'RUFF_OUTPUT_FILE', 'UV_CACHE_DIR', 'UV_TOOL_DIR', 'UV_PYTHON_INSTALL_DIR', 'UV_PROJECT_ENVIRONMENT',
  'npm_config_cache', 'npm_config_logs_dir', 'GIT_INDEX_FILE', 'GIT_TRACE',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OTHER_TOOL_CACHE_DIR', 'OTHER_TOOL_LOG_DIR',
];

// A contributor's machine: a home folder with commit signing on and no usable
// key, a repository selected for git, their own paths for each tool, shell
// start-up files that select that repository again, and settings for the hooks
// they use. written() lists what a run changed there.
let machines = 0;
function machine(settings = {}) {
  const dir = path.join(temp, `machine-${machines++}`);
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(home, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  fs.writeFileSync(path.join(home, '.gitconfig'), '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = no-such-gpg\n');
  // npm test passes the caller's .npmrc on, and npx takes these two from it.
  const npmrc = path.join(home, '.npmrc');
  fs.writeFileSync(npmrc, `cache=${dir}/npmrc-cache\nlogs-dir=${dir}/npmrc-logs\n`);
  const startUp = path.join(dir, 'start-up');
  fs.mkdirSync(startUp);
  const startUpFile = path.join(startUp, '.zshenv');
  fs.writeFileSync(startUpFile, `export GIT_DIR='${repo}/.git' GIT_WORK_TREE='${repo}'\n`);
  // The test runner marks its children with NODE_TEST_CONTEXT, and a nested run
  // that inherits it reports to the outer runner instead of exiting with a code.
  const { NODE_TEST_CONTEXT, ...inherited } = process.env;
  const env = {
    ...inherited, HOME: home, USERPROFILE: home, GIT_DIR: path.join(repo, '.git'), npm_config_userconfig: npmrc,
    BASH_ENV: startUpFile, ENV: startUpFile, ZDOTDIR: startUp,
    ...Object.fromEntries(TOOL_PATHS.map((name) => [name, path.join(dir, name)])), ...settings,
  };
  const before = new Set(tree(dir));
  return { dir, home, repo, env, written: () => tree(dir).filter((line) => !before.has(line)) };
}

function isolated(env, expression) {
  const r = spawnSync(process.execPath, ['-r', ISOLATE, '-p', expression], { env, cwd: temp, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

describe('tests/isolate.js', () => {
  it('gives the process an empty home of its own and removes it at exit', () => {
    const { home, env } = machine();
    const seen = JSON.parse(isolated(env, `JSON.stringify({
      home: process.env.HOME, profile: process.env.USERPROFILE, os: os.homedir(), files: fs.readdirSync(os.homedir()),
    })`));
    assert.notEqual(seen.home, home);
    assert.deepEqual([seen.profile, seen.os, seen.files], [seen.home, seen.home, []]);
    assert.equal(fs.existsSync(seen.home), false);
  });

  it('clears every setting the shipped scripts read', () => {
    const scripts = ['', 'lib'].flatMap((sub) => inPlugins(sub, (name) => name.endsWith('.js')));
    const names = new Set(scripts.flatMap((file) => [...read(file).matchAll(/\benv\.([A-Z][A-Z0-9_]+)|\benvBool\('([A-Z0-9_]+)'/g)].map((m) => m[1] || m[2])));
    // PATH, PWD and LC_ALL belong to the system, not to the scripts: a run needs the first, the shell keeps the second at its own folder, and the scripts set the locale of the git they start.
    for (const name of ['HOME', 'USERPROFILE', 'PATH', 'PWD', 'LC_ALL']) names.delete(name);
    assert.ok(names.has('HOOK_SAFETY_LEVEL') && names.has('CONTEXT_HOGS_BYTES_PER_TOKEN'), [...names].join(' '));
    const { env } = machine(Object.fromEntries([...names].map((name) => [name, '8'])));
    const left = JSON.parse(isolated(env, 'JSON.stringify(Object.keys(process.env))')).filter((name) => names.has(name));
    assert.deepEqual(left, [], 'add these to AMBIENT in tests/isolate.js');
  });

  it('leaves no variable that points into the machine of the caller, but keeps the npm prefix', () => {
    const { dir, env } = machine({ npm_config_prefix: '/opt/tools' });
    const seen = JSON.parse(isolated(env, 'JSON.stringify(process.env)'));
    assert.deepEqual(Object.keys(seen).filter((name) => seen[name].includes(dir)), []);
    assert.equal(seen.npm_config_prefix, '/opt/tools');
  });

  it('hides the git configuration, repository and index of the caller', () => {
    const { env } = machine({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true' });
    const git = `child_process.spawnSync('git', ['config', '--get', 'commit.gpgsign'], { encoding: 'utf8' }).stdout`;
    assert.equal(isolated(env, git), '');
    assert.equal(isolated(env, `Object.keys(process.env).filter((name) => name.startsWith('GIT_')).join()`), 'GIT_CONFIG_NOSYSTEM');
  });
});

describe('a shell started by a test', { skip: process.platform === 'win32' }, () => {
  for (const shell of ['/bin/bash', '/bin/zsh', '/bin/sh'].filter((s) => fs.existsSync(s))) {
    it(`${shell} does not run the start-up files of the caller`, () => {
      const { repo, env, written } = machine();
      // With the socket node gives a child as standard input, bash would not read BASH_ENV.
      const stdio = ['ignore', 'pipe', 'pipe'];
      const script = 'git rev-parse --absolute-git-dir; git init -q -b main ./work && git -C ./work -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m x';
      if (shell !== '/bin/sh') assert.equal(spawnSync(shell, ['-c', 'echo "$GIT_WORK_TREE"'], { env: { ...env, GIT_WORK_TREE: '' }, stdio, encoding: 'utf8' }).stdout.trim(), repo);
      const out = isolated(env, `const r = child_process.spawnSync('${shell}', ['-c', ${JSON.stringify(script)}], { cwd: os.homedir(), stdio: ${JSON.stringify(stdio)}, encoding: 'utf8' }); r.status + r.stdout`);
      assert.equal(out, '0');
      assert.deepEqual(written(), []);
    });
  }
});

describe('a cd in a shell started by a test', { skip: process.platform === 'win32' }, () => {
  it('cannot be sent to a folder of the caller through CDPATH', () => {
    const { dir, env } = machine();
    const decoy = path.join(dir, 'projects', 'work');
    fs.mkdirSync(decoy, { recursive: true });
    const out = isolated({ ...env, CDPATH: path.join(dir, 'projects') }, `String(process.env.CDPATH) + ' ' + child_process.spawnSync('/bin/sh', ['-c', 'mkdir -p work && cd work >/dev/null && pwd -P'], { cwd: os.homedir(), encoding: 'utf8' }).stdout.trim()`);
    const [cdpath, landed] = out.split(' ');
    assert.equal(cdpath, 'undefined');
    assert.notEqual(landed, fs.realpathSync(decoy));
    assert.ok(landed.endsWith(path.sep + 'work'), landed);
  });
});

describe('test files', () => {
  it('load tests/isolate.js before anything else of ours, if they start processes', () => {
    const late = [...list('tests', isTest), ...inPlugins('tests', isTest)].filter((file) => {
      const source = read(file);
      const first = /require\((?!['"]node:)[^)]*\)/.exec(source);
      return source.includes('child_process') && !(first && first[0].endsWith("isolate.js')"));
    });
    assert.deepEqual(late, []);
  });

  // One file for each way a run used to reach the machine.
  for (const [file, how] of [
    ['plugins/notify-permission/tests/notify-permission.test.js', 'the log written by hooks it starts'],
    ['plugins/dead-end-registry/tests/dead-end-registry.test.js', 'the state folder created by a call in its own process'],
    ['plugins/auto-stage/tests/auto-stage.test.js', 'commit signing, and the repository and index of the caller'],
    ['plugins/protect-tests/tests/regression-skip-markers.test.js', 'the safety level read at load'],
    ['plugins/format-code/tests/format-code.test.js', 'the caches and logs of uv, ruff, npx and Prettier'],
    ['plugins/git-safety/tests/regression-heredoc-commit.test.js', 'the repository named by shell start-up files'],
    ['tests/codex-workflows.test.js', 'the caches of ruff and Prettier started without uv and npx'],
  ]) {
    it(`${path.basename(file)} started alone is not affected by, and does not touch: ${how}`, () => {
      const { env, written } = machine({ HOOK_SAFETY_LEVEL: 'critical' });
      const r = spawnSync(process.execPath, ['--test', file], { cwd: ROOT, env, encoding: 'utf8' });
      assert.deepEqual(written(), []);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });
  }
});

describe('tests/run.js', () => {
  const run = (source, ...args) => {
    const file = path.join(fs.mkdtempSync(path.join(temp, 'run-')), 'fixture.test.js');
    fs.writeFileSync(file, `const { test } = require('node:test');\n${source}`);
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    return spawnSync(process.execPath, [path.join(__dirname, 'run.js'), file, ...args], { env, encoding: 'utf8' });
  };
  const oneFails = `test('good', () => {});\ntest('bad', () => { throw new Error('bad'); });`;

  for (const args of [['--test-name-pattern', 'good'], ['--test-name-pattern=good']]) {
    it(`passes on ${args.join(' ')}`, () => {
      const r = run(oneFails, ...args);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    });
  }

  it('fails when a test fails', () => assert.equal(run(oneFails).status, 1));

  it('fails and names the file when a test wrote to the home folder', () => {
    const r = run(`test('leaks', () => require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'leaked.txt'), ''));`);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /wrote to the home folder:\n {2}leaked\.txt/);
  });
});
