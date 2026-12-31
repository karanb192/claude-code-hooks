/**
 * tests/version-bumps.js against throwaway repositories.
 *
 * Run: node --test tests/version-bumps.test.js
 */
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
require('./isolate.js');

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
const version = (folder, v, extra = {}) => put(`plugins/${folder}/.claude-plugin/plugin.json`, { name: folder, version: v, ...extra });
function plugin(name, v) {
  version(name, v);
  put(`plugins/${name}/${name}.js`, `// ${name}\n`);
  put(`plugins/${name}/README.md`, `${name}\n`);
  put(`plugins/${name}/tests/${name}.test.js`, '// test\n');
}
const entry = (name, source = `./plugins/${name}`) => ({ name, source });
const list = (plugins, extra = {}) => put('.claude-plugin/marketplace.json', { plugins, ...extra });
const LISTED = ['alpha', 'beta', 'cache-tax'].map((name) => entry(name));
const codex = (folder, v, name = folder) => put(`plugins/${folder}/.codex-plugin/plugin.json`, { name, version: v });
const rename = (from, to) => fs.renameSync(path.join(dir, from), path.join(dir, to));
const remove = (folder) => fs.rmSync(path.join(dir, folder), { recursive: true });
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

describe('plugin version check', () => {
  let template;
  before(() => {
    template = dir = path.join(temp, 'template');
    fs.mkdirSync(dir);
    git('init', '-q', '-b', 'main');
    plugin('alpha', '1.2.9');
    plugin('beta', '2.0.0');
    plugin('cache-tax', '1.1.5');
    list(LISTED);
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
    codex('alpha', '1.2.9');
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

  for (const bad of ['1.3', 'v1.3.0', '1.3.0-beta', '1.03.0', undefined, ['1.3.0'], [['1.3.0']], 1.3]) {
    it(`fails the version ${JSON.stringify(bad)}, on a plugin that exists and on a new one`, () => {
      version('alpha', bad);
      plugin('gamma', bad);
      list([...LISTED, entry('gamma')]);
      commit();
      fails(/^alpha: its manifests do not carry one version of the form 1\.2\.3$/m);
      fails(/^gamma: its manifests do not carry one version of the form 1\.2\.3$/m);
    });
  }

  it('fails when the version on the base cannot be read, instead of calling the plugin new', () => {
    git('checkout', '-q', 'main');
    version('alpha', ['1.2.9']);
    commit();
    git('checkout', '-q', '-B', 'topic');
    version('alpha', '1.0.0');
    commit();
    fails(/^alpha: its version on the base cannot be read/m);
  });

  it('compares numbers too large for a double exactly, in every place', () => {
    const [low, high] = ['9007199254740992', '9007199254740993'];
    for (const [from, to] of [[`${high}.0.0`, `${low}.0.1`], [`1.${high}.0`, `1.${low}.1`], [`1.0.${high}`, `1.0.${low}`]]) {
      git('checkout', '-q', '-B', 'topic', 'main');
      version('alpha', from);
      commit();
      const base = git('rev-parse', 'HEAD');
      version('alpha', to);
      commit();
      fails(/^alpha: version .* is lower than /m, base);
    }
  });

  describe('compares both manifests', () => {
    // The base of a case: alpha with these two versions.
    function onMain(claude, other) {
      git('checkout', '-q', 'main');
      version('alpha', claude);
      codex('alpha', other);
      commit();
      git('checkout', '-q', '-B', 'topic');
    }

    it('fails when they carry different versions', () => {
      version('alpha', '1.3.0');
      codex('alpha', '1.2.8');
      commit();
      fails(/^alpha: its manifests do not carry one version/m);
    });

    it('fails a version that is not above the higher one on the base', () => {
      onMain('1.0.0', '2.0.0');
      version('alpha', '1.2.0');
      codex('alpha', '1.2.0');
      commit();
      fails(/^alpha: version 1\.2\.0 is lower than 2\.0\.0, the version on the base$/m);
    });

    it('fails when the Codex version on the base cannot be read', () => {
      onMain('1.0.0', ['2.0.0']);
      version('alpha', '1.2.0');
      codex('alpha', '1.2.0');
      commit();
      fails(/^alpha: its version on the base cannot be read/m);
    });
  });

  describe('refuses a layout it cannot compare by folder', () => {
    function refuses(...problems) {
      commit();
      const out = fails(/could not compare: it knows a plugin by its folder and cannot follow this layout/);
      assert.match(out, /a maintainer has to look/);
      for (const problem of problems) assert.ok(out.includes(`\n    ${problem}\n`), out);
    }

    it('a renamed plugin whose old folder stays behind', () => {
      plugin('tax', '1.0.0');
      list([entry('alpha'), entry('beta'), entry('tax')], { renames: { 'cache-tax': 'tax' } });
      refuses('.claude-plugin/marketplace.json has a "renames" map', '.claude-plugin/marketplace.json should list "cache-tax" once, with the source "./plugins/cache-tax"; it has no entry');
    });

    it('a plugin renamed into an existing one that does not change', () => {
      remove('plugins/beta');
      list([entry('alpha'), entry('cache-tax')], { renames: { beta: 'alpha' } });
      refuses('.claude-plugin/marketplace.json has a "renames" map');
    });

    it('a plugin renamed into one that moves unchanged', () => {
      remove('plugins/beta');
      rename('plugins/alpha', 'plugins/first');
      list([entry('alpha', './plugins/first'), entry('cache-tax')], { renames: { beta: 'alpha' } });
      refuses('.claude-plugin/marketplace.json has a "renames" map', '.claude-plugin/marketplace.json lists "alpha", which has no folder plugins/alpha', 'plugins/first/.claude-plugin/plugin.json should have the name "first"; it has "alpha"');
    });

    it('a plugin renamed into one that needs no bump', () => {
      remove('plugins/beta');
      put('plugins/cache-tax/cache-tax.js', '// new\n');
      list([entry('alpha'), entry('cache-tax')], { renames: { beta: 'cache-tax' } });
      refuses('.claude-plugin/marketplace.json has a "renames" map');
    });

    it('a Codex manifest with the name of another plugin', () => {
      version('alpha', '1.3.0');
      codex('alpha', '1.3.0', 'beta');
      refuses('plugins/alpha/.codex-plugin/plugin.json should have the name "alpha"; it has "beta"');
    });

    it('a source outside plugins/, with or without uncommitted changes there', () => {
      fs.mkdirSync(path.join(dir, 'extras'));
      rename('plugins/beta', 'extras/beta');
      put('extras/beta/.claude-plugin/plugin.json', { name: 'beta', version: '2.0.1' });
      list([entry('alpha'), entry('beta', './extras/beta'), entry('cache-tax')]);
      commit();
      put('extras/beta/beta.js', '// uncommitted\n');
      fails(/^ {4}\.claude-plugin\/marketplace\.json lists "beta", which has no folder plugins\/beta$/m);
    });

    it('a plugin moved to another folder', () => {
      rename('plugins/cache-tax', 'plugins/tax');
      version('tax', '1.0.1', { name: 'cache-tax' });
      list([entry('alpha'), entry('beta'), entry('cache-tax', './plugins/tax')]);
      refuses('.claude-plugin/marketplace.json lists "cache-tax", which has no folder plugins/cache-tax', '.claude-plugin/marketplace.json should list "tax" once, with the source "./plugins/tax"; it has no entry');
    });

    it('a source that is another folder', () => {
      list([entry('alpha', './plugins/beta'), entry('beta'), entry('cache-tax')]);
      refuses('.claude-plugin/marketplace.json should list "alpha" once, with the source "./plugins/alpha"; it has "./plugins/beta"');
    });

    it('a plugin listed twice', () => {
      list([...LISTED, entry('alpha')]);
      refuses('.claude-plugin/marketplace.json should list "alpha" once, with the source "./plugins/alpha"; it has "./plugins/alpha" and "./plugins/alpha"');
    });

    it('a folder without a Claude manifest', () => {
      remove('plugins/alpha/.claude-plugin');
      refuses('plugins/alpha/.claude-plugin/plugin.json should have the name "alpha"; it has none');
    });

    it('a marketplace file that cannot be read, or is gone', () => {
      put('.claude-plugin/marketplace.json', '{');
      refuses('.claude-plugin/marketplace.json has no readable list of plugins');
      remove('.claude-plugin');
      refuses('.claude-plugin/marketplace.json has no readable list of plugins');
    });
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
    remove('plugins/beta');
    list([entry('alpha'), entry('cache-tax'), entry('gamma')]);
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
    passes(/Uncommitted changes under plugins\/ and \.claude-plugin\/ were not checked/);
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

  it('fails, rather than not running, when origin/main is there but cannot be compared', () => {
    git('checkout', '-q', '--orphan', 'unrelated');
    commit();
    git('update-ref', 'refs/remotes/origin/main', 'main');
    fails(/could not compare: origin\/main and HEAD have no common commit/, null);
    fs.writeFileSync(path.join(dir, '.git/refs/remotes/origin/main'), 'broken\n');
    fails(/could not compare: origin\/main: .*broken/, null);
  });

  it('fails when the base it was given cannot be read', () => {
    fails(/could not compare/, 'no-such-commit');
  });
});
