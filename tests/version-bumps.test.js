/**
 * tests/version-bumps.js against throwaway repositories.
 *
 * Run: node --test tests/version-bumps.test.js
 */
const { describe, it, test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'version-bumps.js');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'version-bumps-')));
after(() => fs.rmSync(temp, { recursive: true, force: true }));

// Run from a git hook, this suite inherits GIT_DIR and GIT_INDEX_FILE, which
// would point every git command below at the caller's repository.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  HOME: temp,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: temp,
};
for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(env, { [`GIT_${who}_NAME`]: 'test', [`GIT_${who}_EMAIL`]: 'test@example.com' });

let dir;
function git(...args) {
  const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function put(file, text) {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof text === 'string' ? text : JSON.stringify(text));
}
const version = (name, v, extra = {}) => put(`plugins/${name}/.claude-plugin/plugin.json`, { name, version: v, ...extra });
function plugin(name, v) {
  version(name, v);
  put(`plugins/${name}/${name}.js`, `// ${name}\n`);
  put(`plugins/${name}/README.md`, `${name}\n`);
  put(`plugins/${name}/tests/${name}.test.js`, '// test\n');
}
function commit() {
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
}
function run(base, cwd = dir) {
  const r = spawnSync(process.execPath, base ? [SCRIPT, base] : [SCRIPT], { cwd, env, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}
function passes(pattern, base = 'main') {
  const r = run(base);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Plugin version check passed/);
  if (pattern) assert.match(r.out, pattern);
}
function fails(pattern, base = 'main') {
  const r = run(base);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, pattern);
  return r.out;
}

test('this checkout', (t) => {
  t.skip('the plugin version check did not run: npm test has no base commit to compare with. CI runs it on every pull request; by hand: node tests/version-bumps.js');
});

describe('plugin version check', () => {
  let template;
  before(() => {
    template = dir = path.join(temp, 'template');
    fs.mkdirSync(dir);
    git('init', '-q', '-b', 'main');
    plugin('alpha', '1.2.9');
    plugin('beta', '2.0.0');
    plugin('cache-tax', '1.1.5');
    commit();
    git('checkout', '-q', '-b', 'topic');
  });
  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(temp, 'case-')), 'repo');
    fs.cpSync(template, dir, { recursive: true });
  });

  describe('fails when shipped files change and the version stays', () => {
    const cases = {
      'the script': () => put('plugins/alpha/alpha.js', '// new\n'),
      'a shared library': () => put('plugins/alpha/lib/host.js', '// new\n'),
      'a hook registration': () => put('plugins/alpha/hooks/hooks.json', { hooks: {} }),
      'a skill': () => put('plugins/alpha/skills/card/SKILL.md', 'new\n'),
      'a README inside a skill': () => put('plugins/alpha/skills/card/README.md', 'new\n'),
      'a data file': () => put('plugins/alpha/prices.json', {}),
      'a file name outside ASCII': () => put('plugins/alpha/é "x".js', '// new\n'),
      'the manifest itself': () => version('alpha', '1.2.9', { description: 'new' }),
      'a deleted file': () => fs.rmSync(path.join(dir, 'plugins/alpha/alpha.js')),
      'a file moved into tests/': () => git('mv', 'plugins/alpha/alpha.js', 'plugins/alpha/tests/alpha.js'),
      'a file moved out of tests/': () => git('mv', 'plugins/alpha/tests/alpha.test.js', 'plugins/alpha/alpha.test.js'),
    };
    for (const [name, change] of Object.entries(cases)) {
      it(name, () => {
        change();
        commit();
        const out = fails(/^alpha: shipped files changed, but the version is 1\.2\.9, the same as on the base$/m);
        assert.doesNotMatch(out, /beta/);
      });
    }
  });

  it('names every plugin that missed its bump, its files and each manifest to edit', () => {
    put('plugins/alpha/.codex-plugin/plugin.json', { name: 'alpha', version: '1.2.9' });
    put('plugins/beta/beta.js', '// new\n');
    commit();
    const out = fails(/^alpha: shipped files changed/m);
    assert.match(out, /^ {4}plugins\/alpha\/\.codex-plugin\/plugin\.json$/m);
    assert.match(out, /Set "version" to a number above 1\.2\.9 in plugins\/alpha\/\.claude-plugin\/plugin\.json and plugins\/alpha\/\.codex-plugin\/plugin\.json\./);
    assert.match(out, /^beta: shipped files changed, but the version is 2\.0\.0, the same as on the base$/m);
  });

  it('passes a change with a higher version, compared as numbers', () => {
    put('plugins/alpha/alpha.js', '// new\n');
    version('alpha', '1.2.10');
    commit();
    passes(/^alpha: 1\.2\.9 to 1\.2\.10$/m);
  });

  for (const lower of ['1.2.8', '1.1.10', '0.9.9']) {
    it(`fails a version that goes back to ${lower}, with or without another change`, () => {
      version('alpha', lower);
      commit();
      fails(/^alpha: version .* is lower than 1\.2\.9/m);
      put('plugins/alpha/alpha.js', '// new\n');
      commit();
      fails(/^alpha: version .* is lower than 1\.2\.9/m);
    });
  }

  for (const bad of ['1.3', 'v1.3.0', '1.3.0-beta', '1.03.0', undefined]) {
    it(`fails the version ${bad}`, () => {
      version('alpha', bad);
      commit();
      fails(/^alpha: its manifest has no version of the form 1\.2\.3$/m);
    });
  }

  it('fails when a manifest is gone but the plugin is not', () => {
    fs.rmSync(path.join(dir, 'plugins/alpha/.claude-plugin'), { recursive: true });
    commit();
    fails(/^alpha: its manifest has no version/m);
  });

  it('passes README, test and repository changes without a version', () => {
    put('plugins/alpha/README.md', 'new\n');
    put('plugins/alpha/tests/alpha.test.js', '// new\n');
    put('plugins/alpha/tests/fixtures/a.json', {});
    put('CONTRIBUTING.md', 'new\n');
    commit();
    passes(/passed against main \(0 changed\)/);
  });

  it('passes a version-only change, a new plugin and a removed one', () => {
    version('alpha', '1.3.0');
    plugin('gamma', '1.0.0');
    fs.rmSync(path.join(dir, 'plugins/beta'), { recursive: true });
    commit();
    passes(/^alpha: 1\.2\.9 to 1\.3\.0\nbeta: removed\ngamma: 1\.0\.0, no earlier version on the base$/m);
  });

  it('lets cache-tax change without a version, but not go back', () => {
    put('plugins/cache-tax/cache-tax.js', '// new\n');
    commit();
    passes(/^cache-tax: changed, still 1\.1\.5/m);
    version('cache-tax', '1.1.6');
    commit();
    passes(/^cache-tax: 1\.1\.5 to 1\.1\.6$/m);
    version('cache-tax', '1.1.4');
    commit();
    fails(/^cache-tax: version 1\.1\.4 is lower than 1\.1\.5/m);
  });

  describe('when the base has moved on', () => {
    beforeEach(() => {
      git('checkout', '-q', 'main');
      put('plugins/alpha/alpha.js', '// from main\n');
      version('alpha', '1.2.10');
      commit();
      git('checkout', '-q', 'topic');
    });

    it('does not blame the branch for the changes of the base', () => {
      put('plugins/beta/beta.js', '// new\n');
      version('beta', '2.0.1');
      commit();
      passes(/\(1 changed\)/);
    });

    it('fails a number the base has taken, by hand and on the merge commit', () => {
      put('plugins/alpha/lib/x.js', '// new\n');
      version('alpha', '1.2.10');
      commit();
      const taken = /^alpha: shipped files changed, but the version is 1\.2\.10, the same as on the base$/m;
      fails(taken);
      git('checkout', '-q', 'main');
      git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
      fails(taken, 'HEAD^1');
    });
  });

  it('compares with the first parent of a merge fetched at depth 2, as in CI', () => {
    put('plugins/alpha/alpha.js', '// one\n');
    commit();
    put('plugins/alpha/alpha.js', '// two\n');
    commit();
    git('checkout', '-q', 'main');
    put('plugins/beta/beta.js', '// from main\n');
    commit();
    git('merge', '-q', '--no-ff', '-m', 'merge', 'topic');
    const origin = pathToFileURL(dir).href;
    const shallow = path.join(path.dirname(dir), 'shallow');
    git('clone', '-q', '--depth', '2', origin, shallow);
    dir = shallow;
    assert.equal(git('rev-parse', '--is-shallow-repository'), 'true');
    assert.doesNotMatch(fails(/^alpha: shipped files changed/m, 'HEAD^1'), /beta/);
  });

  it('says that uncommitted plugin changes were not checked', () => {
    put('plugins/alpha/alpha.js', '// new\n');
    passes(/Uncommitted changes under plugins\/ were not checked/);
  });

  it('says that it did not run without a base, and exits 0', () => {
    const exported = path.join(path.dirname(dir), 'exported');
    fs.mkdirSync(exported);
    for (const cwd of [dir, exported]) {
      const r = run(undefined, cwd);
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^Plugin version check did not run/);
      assert.doesNotMatch(r.out, /passed/);
    }
  });

  it('fails when the base it was given cannot be read', () => {
    fails(/could not compare/, 'no-such-commit');
  });
});
