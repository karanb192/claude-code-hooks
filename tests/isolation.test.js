#!/usr/bin/env node
/**
 * A test run must not write to the contributor's home folder or git index, and
 * must not change with their environment or git configuration.
 *
 * Run: node --test tests/isolation.test.js
 * Or:  npm test
 *
 * `npm test` itself also fails when any test file writes to its home folder
 * (tests/run.js). The checks here cover a file started alone with `node --test`.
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

// A contributor's machine: a home folder with commit signing on and no usable
// key, a git index of their own, and settings for the hooks they use.
let machines = 0;
function machine(settings = {}) {
  const dir = path.join(temp, `machine-${machines++}`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = no-such-gpg\n');
  // The test runner marks its children with NODE_TEST_CONTEXT, and a nested run
  // that inherits it reports to the outer runner instead of exiting with a code.
  const { NODE_TEST_CONTEXT, ...inherited } = process.env;
  const index = path.join(dir, 'index');
  return { home, index, env: { ...inherited, HOME: home, USERPROFILE: home, GIT_INDEX_FILE: index, ...settings } };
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
    for (const name of ['HOME', 'USERPROFILE']) names.delete(name);
    assert.ok(names.has('HOOK_SAFETY_LEVEL') && names.has('CONTEXT_HOGS_BYTES_PER_TOKEN'), [...names].join(' '));
    const { env } = machine(Object.fromEntries([...names].map((name) => [name, '8'])));
    const left = JSON.parse(isolated(env, 'JSON.stringify(Object.keys(process.env))')).filter((name) => names.has(name));
    assert.deepEqual(left, [], 'add these to AMBIENT in tests/isolate.js');
  });

  it('hides the git configuration, repository and index of the caller', () => {
    const { env } = machine({ GIT_DIR: path.join(temp, 'elsewhere'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true' });
    const git = `child_process.spawnSync('git', ['config', '--get', 'commit.gpgsign'], { encoding: 'utf8' }).stdout`;
    assert.equal(isolated(env, git), '');
    assert.equal(isolated(env, `Object.keys(process.env).filter((name) => name.startsWith('GIT_')).join()`), 'GIT_CONFIG_NOSYSTEM');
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
    ['plugins/auto-stage/tests/auto-stage.test.js', 'commit signing, and the index of the caller'],
    ['plugins/protect-tests/tests/regression-skip-markers.test.js', 'the safety level read at load'],
  ]) {
    it(`${path.basename(file)} started alone is not affected by, and does not touch: ${how}`, () => {
      const { home, index, env } = machine({ HOOK_SAFETY_LEVEL: 'critical' });
      const r = spawnSync(process.execPath, ['--test', file], { cwd: ROOT, env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(fs.readdirSync(home), ['.gitconfig']);
      assert.equal(fs.existsSync(index), false);
    });
  }
});
