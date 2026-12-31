#!/usr/bin/env node
/**
 * One repo has one set of records, wherever in it Claude is working.
 *
 * Run: node tests/run.js plugins/context-hogs/tests/repo-key.test.js
 */
require('../../../tests/isolate.js');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { repoKey, repoAt, projectOf, olderRecords, attributePaths } = require('../context-hogs.js');

const SCRIPT = path.join(__dirname, '../context-hogs.js');
const NO_TIME_LIMITS = require.resolve('../../../tests/no-time-limits.js');
const BLOCK = /^\/\/ Which repo a folder is in\.[\s\S]*?^function projectOf[\s\S]*?^}$/m;
const p = (posix) => posix.split('/').join(path.sep);

let dir;
let home;
let mono;

const file = (name, text = 'x') => {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
};
/** A folder that git takes for a repo's git directory. */
const gitDir = (name) => { file(`${name}/HEAD`, 'ref: refs/heads/main\n'); return path.join(dir, name); };

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repo-key-')));
  home = path.join(dir, 'home');
  fs.mkdirSync(home);
  mono = path.join(dir, 'work', 'mono');
  gitDir('work/mono/.git');
  file('work/mono/README.md');
  file('work/mono/src/a.js');
  file('work/mono/packages/api/index.js');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args, cwd, input, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ATTENDED: '1', ...extra };
  const r = spawnSync(process.execPath, ['--require', NO_TIME_LIMITS, SCRIPT, ...args], { cwd, env, input, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
/** One hook call of a session that started in `start`, with Claude now in `cwd`. */
const hook = (start, cwd, payload, extra) => JSON.parse(run([], cwd, JSON.stringify({ session_id: 's1', cwd, ...payload }), { CLAUDE_PROJECT_DIR: start, ...extra }));
const read = (start, cwd, full) => hook(start, cwd, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: full }, tool_response: 'x'.repeat(400) });
const bash = (start, cwd, command) => hook(start, cwd, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'x'.repeat(400), stderr: '' } });
const render = (cwd, extra) => run(['--render'], cwd, '', extra);
const card = (start, cwd) => hook(start, cwd, { hook_event_name: 'SessionStart', source: 'resume' }).systemMessage;

const state = () => path.join(home, '.claude', 'context-hogs');
const ledgers = () => (fs.existsSync(state()) ? fs.readdirSync(state()).sort() : []);
const ledgerOf = (folder) => path.join(state(), repoKey(folder), 'ledger.jsonl');
const rows = (folder) => fs.readFileSync(ledgerOf(folder), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
/** Rows as 1.0.7 and earlier wrote them: a ledger for the folder Claude was in, paths from there. */
const oldRows = (folder, paths, day = '2026-12-01') => {
  fs.mkdirSync(path.dirname(ledgerOf(folder)), { recursive: true });
  fs.writeFileSync(ledgerOf(folder), paths.map((name, i) => JSON.stringify({
    ts: `${day}T10:00:0${i}.000Z`, path: name, tool: 'Read', bytes: 400, tokens: 100, images: 0, session_id: 'old',
  }) + '\n').join(''));
};
const files = (at) => Object.fromEntries(fs.readdirSync(at, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(at, e.name);
  return e.isDirectory() ? Object.entries(files(full)) : [[full, fs.readFileSync(full, 'utf8')]];
}));

describe('a session that moves inside its repo', () => {
  it('keeps one ledger, and every card shows all of it under the repo\'s name', () => {
    read(mono, mono, path.join(mono, 'README.md'));
    bash(mono, path.join(mono, 'src'), 'cd src && cat a.js');
    assert.deepStrictEqual(ledgers(), [repoKey(mono)]);
    assert.deepStrictEqual(rows(mono).map((r) => r.path), ['README.md', p('src/a.js')]);
    for (const at of [mono, path.join(mono, 'src'), path.join(mono, 'packages', 'api')]) {
      assert.match(render(at), /most expensive files · mono\n {3}2 files · 2 reads · ~200 tokens/, at);
      assert.strictEqual(card(mono, at), render(at).trimEnd(), at);
    }
    hook(mono, path.join(mono, 'src'), { hook_event_name: 'SessionEnd' });
    assert.deepStrictEqual(ledgers(), [repoKey(mono)]);
    assert.match(fs.readFileSync(path.join(state(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8'), /`README\.md`/);
  });

  it('is one with a session that starts in a subfolder', () => {
    const api = path.join(mono, 'packages', 'api');
    read(api, api, path.join(api, 'index.js'));
    read(mono, mono, path.join(api, 'index.js'));
    assert.deepStrictEqual(ledgers(), [repoKey(mono)]);
    assert.match(render(mono), /1 files · 2 reads/);
  });

  it('moves to another ledger with another repo, and back', () => {
    gitDir('work/oss/mono/.git');
    const other = path.join(dir, 'work', 'oss', 'mono');
    file('work/oss/mono/b.js');
    const above = path.join(dir, 'work'); // a folder of repos, itself in none
    read(above, mono, path.join(mono, 'README.md'));
    bash(above, other, 'cat b.js');
    read(above, above, path.join(above, 'notes.md'));
    assert.deepStrictEqual(ledgers(), [repoKey(mono), repoKey(other), repoKey(above)].sort());
    assert.deepStrictEqual(rows(other).map((r) => r.path), ['b.js']);
    assert.match(render(other), / · mono\n {3}1 files · 1 reads/);
  });

  it('counts a folder in no repo for the folder the session started in', () => {
    const plain = path.join(dir, 'plain');
    const sub = path.join(plain, 'sub');
    file('plain/sub/f.txt');
    bash(plain, sub, 'cd sub && cat f.txt');
    read(mono, sub, path.join(sub, 'f.txt'));
    assert.deepStrictEqual(ledgers(), [repoKey(plain), repoKey(mono)].sort());
    assert.deepStrictEqual(rows(plain).map((r) => r.path), [p('sub/f.txt')]);
    assert.deepStrictEqual(rows(mono).map((r) => r.path), [path.join(sub, 'f.txt')]);
    // a.txt is not there, and the one further up is outside the session's project
    file('plain/a.txt');
    bash(mono, sub, 'cat a.txt');
    assert.strictEqual(rows(mono)[1].path, path.join(sub, 'a.txt'));
  });

  it('the slash command finds a start folder outside git from the session\'s transcript', () => {
    const plain = path.join(dir, 'plain');
    const sub = path.join(plain, 'sub');
    file('plain/sub/f.txt');
    bash(plain, sub, 'cat f.txt');
    file('home/.claude/projects/-other/s0.jsonl', '');
    file('home/.claude/projects/-plain/s1.jsonl', `{"type":"queue-operation"}\n${JSON.stringify({ type: 'user', cwd: plain })}\n${JSON.stringify({ type: 'user', cwd: sub })}\n{"cut`);
    assert.match(render(sub, { CLAUDE_CODE_SESSION_ID: 's1' }), / · plain\n {3}1 files/);
    for (const id of ['', 's0', 's9', '../s1']) assert.match(render(sub, { CLAUDE_CODE_SESSION_ID: id }), /No context-cost data/, id);
  });
});

describe('file paths are from the repo\'s top', () => {
  const at = (name) => path.join(mono, ...name.split('/'));
  const paths = (tool, input, cwd) => attributePaths(tool, input, cwd, mono);
  for (const [name, tool, input, cwd, expected] of [
    ['a file of the folder', 'Bash', { command: 'cat a.js' }, 'src', 'src/a.js'],
    ['the cd came after the read', 'Bash', { command: 'cat README.md && cd src' }, 'src', 'README.md'],
    ['a parent folder', 'Bash', { command: 'cat ../packages/api/index.js' }, 'src', 'packages/api/index.js'],
    ['no such file', 'Bash', { command: 'cat gone.js' }, 'src', 'src/gone.js'],
    ['the home folder', 'Bash', { command: 'cat ~/notes.md' }, 'src', '~/notes.md'],
    ['the folder itself', 'Glob', { pattern: '*' }, 'src', 'src'],
    ['a glob', 'Grep', { pattern: 'x', glob: '**/*.js' }, 'src', 'src/**/*.js'],
    ['the top', 'Glob', { pattern: '*' }, '', '.'],
  ]) {
    it(name, () => assert.deepStrictEqual(paths(tool, input, at(cwd)), [/^[~.]/.test(expected) ? expected : p(expected)]));
  }

  it('a folder spelled through a link is the same folder', { skip: process.platform === 'win32' }, () => {
    fs.symlinkSync(path.join(dir, 'work'), path.join(dir, 'link'));
    const linked = path.join(dir, 'link', 'mono');
    read(linked, linked, path.join(linked, 'README.md'));
    read(mono, mono, path.join(mono, 'README.md'));
    assert.deepStrictEqual(rows(mono).map((r) => r.path), ['README.md', 'README.md']);
    assert.deepStrictEqual(ledgers(), [repoKey(mono)]);
  });
});

describe('ledgers of 1.0.7 and earlier', () => {
  it('split over a repo\'s folders: every card counts each row once, with its path from the top', () => {
    const deep = path.join(mono, 'packages', 'api');
    oldRows(mono, ['README.md', p('src/a.js')], '2026-12-01');
    oldRows(path.join(mono, 'src'), ['a.js', 'README.md', path.join(mono, 'README.md')], '2026-12-02');
    oldRows(deep, ['index.js'], '2026-12-03');
    const before = files(state());
    const expected = render(mono);
    assert.match(expected, / · mono\n {3}3 files · 6 reads · ~600 tokens/);
    // src has no README.md, so the row says where a `cat README.md && cd src` was
    assert.match(expected, /README\.md\n {7}read 3×/);
    assert.ok(expected.includes(`${p('src/a.js')}\n       read 2×`), expected);
    assert.ok(expected.includes(p('packages/api/index.js')), expected);
    for (const at of [path.join(mono, 'src'), deep, mono]) {
      assert.strictEqual(render(at), expected);
      assert.strictEqual(card(mono, at), expected.trimEnd());
    }
    assert.deepStrictEqual(files(state()), before, 'showing a card writes nothing');

    read(mono, path.join(mono, 'src'), path.join(mono, 'src', 'a.js'));
    hook(mono, mono, { hook_event_name: 'SessionEnd' });
    assert.match(render(mono), /3 files · 7 reads · ~700 tokens/);
    for (const [name, text] of Object.entries(before)) {
      assert.ok(fs.readFileSync(name, 'utf8').startsWith(text), `${name} keeps its rows`);
    }
    assert.strictEqual(fs.readFileSync(ledgerOf(path.join(mono, 'src')), 'utf8'), before[ledgerOf(path.join(mono, 'src'))]);
  });

  it('in a subfolder only: the repo\'s card shows them, also after a session that recorded nothing', () => {
    oldRows(path.join(mono, 'src'), ['a.js']);
    hook(mono, mono, { hook_event_name: 'SessionEnd' });
    assert.ok(render(mono).includes(p('src/a.js')));
    assert.match(fs.readFileSync(path.join(state(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8'), /a\.js/);
  });

  it('the cap at session end shortens the repo\'s own ledger and copies nothing into it', () => {
    oldRows(mono, ['1.js', '2.js', '3.js'], '2026-12-02');
    oldRows(path.join(mono, 'src'), ['a.js', 'b.js'], '2026-12-01');
    hook(mono, mono, { hook_event_name: 'SessionEnd' }, { CONTEXT_HOGS_LEDGER_CAP: '2' });
    assert.deepStrictEqual(rows(mono).map((r) => r.path), ['2.js', '3.js']);
    assert.deepStrictEqual(rows(path.join(mono, 'src')).map((r) => r.path), ['a.js', 'b.js']);
    assert.match(render(mono), /4 files · 4 reads/);
  });

  it('leaves out the ledgers of other repos, also of one inside this one', () => {
    gitDir('work/mono/vendor/lib/.git');
    gitDir('oss/mono/.git');
    const [inner, other] = [path.join(mono, 'vendor', 'lib'), path.join(dir, 'oss', 'mono')];
    file('work/mono/vendor/lib/src/c.js');
    file('oss/mono/src/d.js');
    oldRows(mono, ['README.md']);
    oldRows(inner, ['c.js']);
    oldRows(path.join(inner, 'src'), ['c.js']);
    oldRows(other, ['d.js']);
    oldRows(path.join(other, 'src'), ['d.js']);
    assert.match(render(mono), / · mono\n {3}1 files · 1 reads/);
    assert.match(render(inner), / · lib\n {3}2 files · 2 reads/);
    assert.match(render(other), / · mono\n {3}2 files · 2 reads/);
  });

  it('outside git they stay with their own folder', () => {
    const plain = path.join(dir, 'plain');
    const sub = path.join(plain, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    oldRows(plain, ['a.txt']);
    oldRows(sub, ['b.txt', 'c.txt']);
    assert.match(card(plain, plain), / · plain\n {3}1 files/);
    assert.match(card(sub, sub), / · sub\n {3}2 files/);
  });

  it('a folder that became part of a repo later is found by its folder.txt', () => {
    const later = path.join(dir, 'later');
    const deep = path.join(later, 'node_modules', 'x'); // not a folder the search goes into
    fs.mkdirSync(deep, { recursive: true });
    read(deep, deep, path.join(deep, 'i.js'));
    gitDir('later/.git');
    assert.ok(render(later).includes(p('node_modules/x/i.js')));
  });

  it('says so when the search stopped before it had looked everywhere', () => {
    fs.mkdirSync(path.join(mono, 'many'));
    for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(mono, 'many', String(i)));
    const project = projectOf(mono);
    const names = [[repoKey(path.join(mono, 'many', '4')), ''], ['another-1', '']];
    const search = (limit, of = names) => olderRecords(project, new Map(of), repoKey, [], limit);
    assert.deepStrictEqual([search(3).found.size, search(3).cut], [0, true]);
    assert.deepStrictEqual([search(100).found.size, search(100).cut], [1, false]);
    assert.strictEqual(search(3, []).cut, false, 'nothing to look for');

    for (let i = 0; i < 5100; i++) fs.mkdirSync(path.join(mono, 'many', `n${i}`));
    oldRows(mono, ['README.md']);
    assert.doesNotMatch(render(mono), /cut short/);
    oldRows(path.join(dir, 'elsewhere'), ['z.js']);
    assert.match(render(mono), /1 files · 1 reads[\s\S]*\n {3}Older records of some subfolders may be missing: the search for them was cut short\.\n$/);
  });
});

describe('which repo a folder is in', () => {
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

  it('agrees with git in every kind of checkout', () => {
    const at = (name) => path.join(dir, ...name.split('/'));
    const init = (name, ...args) => { fs.mkdirSync(at(name), { recursive: true }); git(at(name), 'init', '-q', ...args); git(at(name), 'commit', '-q', '--allow-empty', '-m', 'i'); };
    init('lib');
    init('app');
    file('app/src/deep/x.js');
    git(at('app'), 'worktree', 'add', '-q', at('app-wt'));
    git(at('app'), 'worktree', 'add', '-q', at('app/.claude/worktrees/w'));
    git(at('app'), 'submodule', '--quiet', 'add', at('lib'), 'vendor/lib');
    git(at('app/vendor/lib'), 'worktree', 'add', '-q', at('lib-wt'));
    init('apart', `--separate-git-dir=${at('apart-data')}`);
    git(dir, 'clone', '-q', '--bare', at('lib'), at('bare.git'));
    git(at('bare.git'), 'worktree', 'add', '-q', at('bare-wt'));
    fs.mkdirSync(at('hub'));
    git(dir, 'clone', '-q', '--bare', at('lib'), at('hub/.bare'));
    file('hub/.git', 'gitdir: ./.bare\n');
    git(at('hub'), 'worktree', 'add', '-q', at('hub/one'));

    const folders = {
      app: ['app', 'app'], 'app/src/deep': ['app', 'app'], 'app-wt': ['app', 'app'], 'app/.claude/worktrees/w': ['app', 'app'],
      'app/vendor/lib': ['app/vendor/lib', 'lib'], 'lib-wt': ['app/vendor/lib', 'lib'], lib: ['lib', 'lib'],
      apart: ['apart', 'apart'], 'bare-wt': ['bare.git', 'bare'], hub: ['hub', 'hub'], 'hub/one': ['hub', 'hub'],
    };
    for (const [folder, [root, name]] of Object.entries(folders)) {
      const found = repoAt(at(folder));
      assert.deepStrictEqual([found.root, found.name], [at(root), name], folder);
      assert.strictEqual(found.git, fs.realpathSync.native(path.resolve(at(folder), git(at(folder), 'rev-parse', '--git-common-dir'))), folder);
    }

    oldRows(at('app-wt'), ['w.js']);
    oldRows(at('app/.claude/worktrees/w'), ['w.js']);
    assert.match(render(at('app')), / · app\n {3}1 files · 2 reads/);
    assert.match(render(at('app-wt')), / · app\n {3}1 files · 2 reads/);
  });

  it('starts no program', () => {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    read(mono, path.join(mono, 'src'), path.join(mono, 'README.md'), { PATH: bin });
    const source = fs.readFileSync(SCRIPT, 'utf8');
    assert.doesNotMatch(source, /child_process/);
  });

  it('a .git that is no ordinary file is none, and is not waited for', { skip: process.platform === 'win32' }, () => {
    const odd = path.join(dir, 'odd');
    fs.mkdirSync(odd);
    execFileSync('mkfifo', [path.join(odd, '.git')]);
    assert.strictEqual(repoAt(odd), null);
    for (const text of ['', 'gitdir:', 'gitdir: ./nowhere', 'x'.repeat(70000)]) {
      fs.rmSync(path.join(odd, '.git'));
      fs.writeFileSync(path.join(odd, '.git'), text);
      assert.strictEqual(repoAt(odd), null, text.slice(0, 20));
    }
    fs.mkdirSync(path.join(mono, 'fixture', '.git'), { recursive: true }); // no HEAD: git passes it over too
    assert.strictEqual(repoAt(path.join(mono, 'fixture')).root, mono);
  });

  it('a home folder kept in git does not take in the folders under it', () => {
    file('home/.git/HEAD', 'ref: refs/heads/main\n');
    const notes = path.join(home, 'notes');
    fs.mkdirSync(notes);
    read(notes, notes, path.join(notes, 'n.md'));
    read(home, home, path.join(home, '.zshrc'));
    assert.deepStrictEqual(ledgers(), [repoKey(home), repoKey(notes)].sort());
    oldRows(path.join(home, 'other'), ['o.md']);
    assert.match(render(home), /1 files · 1 reads/);
  });

  it('is told by the same code in the three plugins', () => {
    const block = (name) => BLOCK.exec(fs.readFileSync(path.join(__dirname, '..', '..', name, `${name}.js`), 'utf8'))[0];
    assert.strictEqual(block('dead-end-registry'), block('context-hogs'));
    assert.strictEqual(block('standup-autopilot'), block('context-hogs'));
  });
});
