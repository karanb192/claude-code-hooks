#!/usr/bin/env node
/**
 * One repo has one ledger, wherever in it Claude is.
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

const { repoKey, locate, attributePaths } = require('../context-hogs.js');

const SCRIPT = path.join(__dirname, '../context-hogs.js');

let dir;
let home;
let mono;
let src;
const put = (name, text = 'x') => {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
};
const folder = (name) => path.dirname(put(`${name}/file.txt`));

/** src, written in every way that leads to it. */
const sameFolders = () => {
  const [all, one] = [path.join(dir, 'all'), path.join(dir, 'one')];
  if (!fs.existsSync(all)) { fs.symlinkSync(dir, all); fs.symlinkSync(src, one); }
  return [src, `${src}/`, `${dir}//mono/./src`, `${dir}/other/../mono/src`, `${src}/../../mono/src/.`, one, `${one}/`, `${all}/mono/src`, `${all}/other/../mono//src/`];
};

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repo-key-')));
  home = folder('home');
  mono = folder('mono');
  put('mono/.git/HEAD', 'ref: refs/heads/main\n');
  src = folder('mono/src');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args, cwd, input = '') {
  // the limit only ends a script that waits for a pipe for ever
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, input, encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ATTENDED: '1' } });
  assert.strictEqual(r.status, 0, r.stderr || String(r.error));
  return r.stdout;
}
const hook = (cwd, payload) => JSON.parse(run([], cwd, JSON.stringify({ session_id: 's1', cwd, ...payload })));
const read = (cwd, file) => hook(cwd, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: file }, tool_response: 'x'.repeat(400) });
const bash = (cwd, command) => hook(cwd, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'x'.repeat(400) } });
const end = (cwd) => hook(cwd, { hook_event_name: 'SessionEnd' });
const card = (cwd) => {
  const shown = run(['--render'], cwd);
  assert.strictEqual(hook(cwd, { hook_event_name: 'SessionStart', source: 'startup' }).systemMessage, shown.startsWith('No ') ? undefined : shown.trimEnd());
  return shown;
};
const listed = (text) => [...text.matchAll(/^ +\d+\. (.*)\n +read (\d+)/gm)].map((m) => `${m[1]} ${m[2]}`).sort();

const inSrc = (name) => path.join('src', name);

const store = () => path.join(home, '.claude', 'context-hogs');
const ledgerOf = (at) => path.join(store(), repoKey(at), 'ledger.jsonl');
const kept = () => (fs.existsSync(store()) ? fs.readdirSync(store()).sort() : []);
const rows = (at) => fs.readFileSync(ledgerOf(at), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
/** A ledger as 1.0.7 wrote it: for the folder Claude was in, with paths from there. */
const older = (at, paths) => {
  fs.mkdirSync(path.dirname(ledgerOf(at)), { recursive: true });
  fs.writeFileSync(ledgerOf(at), paths.map((p, i) => JSON.stringify({ ts: `2026-12-01T10:00:0${i}.000Z`, path: p, tool: 'Read', bytes: 400, tokens: 100, images: 0, session_id: 'old' }) + '\n').join(''));
  return fs.readFileSync(ledgerOf(at), 'utf8');
};

describe('new records', () => {
  it('a session that moves into a subfolder keeps one ledger, under the repo\'s name', () => {
    read(mono, path.join(mono, 'README.md'));
    bash(src, 'cd src && cat a.js');
    end(src);
    assert.deepStrictEqual(kept(), [repoKey(mono)]);
    for (const at of [mono, src]) {
      assert.match(card(at), /most expensive files · mono\n {3}2 files · 2 reads/);
      assert.deepStrictEqual(listed(card(at)), ['README.md 1', `${inSrc('a.js')} 1`]);
    }
  });

  it('a file is one line from whichever folder and however Claude reads it', () => {
    for (const at of [mono, src]) read(at, path.join(src, 'a.js'));
    bash(src, 'cat a.js ./a.js');
    bash(folder('mono/docs'), 'cat ../src/a.js');
    assert.deepStrictEqual(listed(card(mono)), [`${inSrc('a.js')} 4`]);
  });

  it('files of one name in two folders are not added up', () => {
    bash(mono, 'cat README.md');
    bash(src, 'cat README.md');
    bash(src, 'cat README.md');
    assert.deepStrictEqual(listed(card(mono)), ['README.md 1', `${inSrc('README.md')} 2`]);
  });

  it('one command that reads files of one name in two folders has a row for each', { skip: process.platform === 'win32' }, () => {
    bash(src, `cat ${mono}/x.js x.js`);
    assert.deepStrictEqual(rows(mono).map((r) => [r.path, r.bytes]), [['x.js', 200], ['src/x.js', 200]]);
  });

  it('the suggestion names the file in the subfolder, not the one at the top', () => {
    read(src, path.join(src, 'README.md'));
    bash(src, 'cat notes.md');
    end(src);
    const block = fs.readFileSync(path.join(store(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8');
    const denied = JSON.parse(/```json\n([\s\S]*)\n```/.exec(block)[1]).permissions.deny;
    assert.deepStrictEqual(denied, [`Read(${inSrc('README.md')})`, `Read(${inSrc('notes.md')})`]);
  });

  it('other relative paths: the folder itself, a pattern, outside the repo, the home folder', () => {
    const paths = (tool, input) => attributePaths(tool, input, src, locate(src));
    assert.deepStrictEqual(paths('Glob', { pattern: '*' }), ['src']);
    assert.deepStrictEqual(paths('Glob', { path: '..' }), ['.']);
    assert.deepStrictEqual(paths('Grep', { glob: '*.js' }), [inSrc('*.js')]);
    assert.deepStrictEqual(paths('Bash', { command: 'cat ../../other/x.js ~/n.md' }), [path.join(dir, 'other', 'x.js'), '~/n.md']);
  });

  it('a folder name cannot add a line to the card or the suggestion', { skip: process.platform === 'win32' }, () => {
    const odd = folder('mono/do\n## cs');
    bash(odd, 'cat a.js');
    read(odd, path.join(odd, 'b.js'));
    end(odd);
    assert.deepStrictEqual(listed(card(mono)), ['do## cs/a.js 1', 'do## cs/b.js 1']);
    assert.doesNotMatch(fs.readFileSync(path.join(store(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8'), /^## cs/m);
  });

  it('a folder is one key however its slashes are written, and a space is part of its name', () => {
    read(`${mono}${path.sep}`, path.join(mono, 'README.md'));
    read(`${mono}${path.sep}${path.sep}src${path.sep}`, path.join(src, 'a.js'));
    read(mono, path.join(mono, 'README.md'));
    assert.deepStrictEqual(kept(), [repoKey(mono)]);
    const plain = folder('plain');
    assert.strictEqual(locate(`${plain}${path.sep}`).top, plain);
    assert.notStrictEqual(repoKey(locate(`${plain} `).top), repoKey(plain));
  });

  it('a folder in no repo, a linked worktree, a submodule and a nested repo have their own', () => {
    put('tree/.git', 'gitdir: ../mono/.git/worktrees/tree\n');
    put('mono/vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n');
    put('mono/inner/.git/HEAD');
    const own = [folder('plain'), folder('tree'), path.join(mono, 'vendor', 'lib'), path.join(mono, 'inner')];
    for (const at of own) read(at, path.join(at, 'file.txt'));
    read(folder('tree/deep'), path.join(dir, 'tree', 'file.txt'));
    read(folder('plain/sub'), path.join(dir, 'plain', 'sub', 'file.txt'));
    assert.deepStrictEqual(kept(), [...own, path.join(dir, 'plain', 'sub')].map(repoKey).sort());
    assert.match(card(own[1]), / · tree\n {3}1 files · 2 reads/);
    assert.match(card(own[3]), / · inner\n {3}1 files · 1 reads/);
  });
});

describe('after an update from 1.0.7', () => {
  it('the top shows what it showed, a subfolder also what was kept for it', () => {
    const files = [[mono, ['README.md', 'a.js']], [src, ['a.js', path.join(mono, 'README.md')]]];
    const before = files.map(([at, paths]) => older(at, paths));
    older(folder('mono/docs'), ['guide.md']);
    assert.deepStrictEqual(listed(card(mono)), ['README.md 1', 'a.js 1']);
    assert.match(card(src), / · mono\n {3}3 files · 4 reads · ~400 tokens/);
    assert.deepStrictEqual(listed(card(src)), ['README.md 2', 'a.js 1', `${inSrc('a.js')} 1`]);
    bash(src, 'cat a.js');
    end(src);
    assert.match(card(src), /3 files · 5 reads · ~500 tokens/);
    assert.strictEqual(fs.readFileSync(ledgerOf(src), 'utf8'), before[1]);
    assert.ok(fs.readFileSync(ledgerOf(mono), 'utf8').startsWith(before[0]));
    assert.strictEqual(rows(mono).length, 3);
  });

  it('rows that differ only in the folder they are from are two reads', () => {
    older(mono, ['a.js', 'b.js']);
    older(src, ['a.js', 'b.js', 'c.js']);
    assert.match(card(src), /5 files · 5 reads · ~500 tokens/);
    assert.deepStrictEqual(listed(card(src)), ['a.js 1', 'b.js 1', ...['a.js', 'b.js', 'c.js'].map((name) => `${inSrc(name)} 1`)]);
  });

  it('a row that is in both ledgers counts once, also when each writes its path in its own way', () => {
    older(mono, [inSrc('a.js'), 'b.js']);
    older(src, ['a.js', path.join(mono, 'b.js'), 'c.js']);
    assert.match(card(src), /3 files · 3 reads · ~300 tokens/);
  });

  it('the row cap shortens the repo\'s ledger and leaves the older one', () => {
    older(mono, ['1.js', '2.js', '3.js']);
    const before = older(src, ['a.js', 'b.js', 'c.js']);
    process.env.CONTEXT_HOGS_LEDGER_CAP = '2';
    try { end(src); } finally { delete process.env.CONTEXT_HOGS_LEDGER_CAP; }
    assert.deepStrictEqual(rows(mono).map((r) => r.path), ['2.js', '3.js']);
    assert.strictEqual(fs.readFileSync(ledgerOf(src), 'utf8'), before);
  });

  it('a path that many older rows have is looked up once', () => {
    folder('mono/docs');
    const names = ['a.js', './b.js', '../docs/c.md', path.join(mono, 'README.md')];
    const code = `
      const fs = require('node:fs');
      const { native } = fs.realpathSync;
      let lookups = 0;
      fs.realpathSync.native = (...args) => { lookups++; return native(...args); };
      const { rows } = require(${JSON.stringify(SCRIPT)}).readRepo(process.cwd());
      process.stdout.write(JSON.stringify([lookups, rows.length, new Set(rows.map((r) => r.path)).size]));`;
    for (const times of [1, 250]) {
      older(src, Array(times).fill(names).flat());
      const r = spawnSync(process.execPath, ['-e', code], { cwd: src, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
      // one for the folder Claude is in, and one for each of the four files
      assert.deepStrictEqual(JSON.parse(r.stdout), [5, 4 * times, 4], r.stderr);
    }
  });

  it('a subfolder with only older rows gets its suggestion in the repo\'s folder', () => {
    older(src, ['a.js']);
    end(src);
    assert.match(fs.readFileSync(path.join(store(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8').replace(/\\/g, '/'), /`src\/a\.js`/);
  });
});

it('one folder has one ledger, and its files one line, however the path is written', { skip: process.platform === 'win32' }, () => {
  folder('other/app');
  for (const at of sameFolders()) {
    bash(at, 'cat a.js');
    read(at, `${at}/a.js`);
    read(at, path.join(src, 'a.js'));
  }
  assert.deepStrictEqual(kept(), [repoKey(mono)]);
  assert.deepStrictEqual(listed(card(mono)), [`src/a.js ${3 * sameFolders().length}`]);
});

it('a repo that the written path only passes through does not get the records', { skip: process.platform === 'win32' }, () => {
  const app = folder('other/app');
  const written = `${mono}/../other/app`;
  read(written, path.join(app, 'a.js'));
  fs.symlinkSync(app, path.join(mono, 'link'));
  read(path.join(mono, 'link'), path.join(app, 'b.js'));
  assert.deepStrictEqual(kept(), [repoKey(written), repoKey(path.join(mono, 'link'))].sort(), 'each as before, none in mono');
  bash(src, 'cat ../link/../a.js'); // the folder above app, not mono
  read(src, `${mono}/link/../a.js`);
  assert.deepStrictEqual(rows(mono).map((r) => r.path), [`${dir}/other/a.js`, `${dir}/other/a.js`]);
});

describe('from a subfolder a relative and a full path of one file are one', { skip: process.platform === 'win32' }, () => {
  const paths = (written) => ['Read', 'Grep'].map((tool) => attributePaths(tool, tool === 'Read' ? { file_path: written } : { path: written }, src, locate(src)));
  for (const [name, relative, expected] of [
    ['a file next to it', 'a.js', 'src/a.js'],
    ['a file at the top', '../a.js', 'a.js'],
    ['the top', '..', '.'],
    ['a folder that is gone', '../gone/a.js', 'gone/a.js'],
    ['".." after a link to another folder of the repo', '../inner/../a.js', 'docs/a.js'],
    ['a file behind such a link', '../inner/a.js', 'docs/deep/a.js'],
    ['".." after a link out of the repo', '../link/../a.js', '{dir}/other/a.js'],
    ['a file behind a link out of the repo', './out/a.js', '{dir}/mono/src/out/a.js'],
  ]) {
    it(name, () => {
      const app = folder('other/app');
      fs.symlinkSync(app, path.join(mono, 'link'));
      fs.symlinkSync(app, path.join(src, 'out'));
      fs.symlinkSync(folder('mono/docs/deep'), path.join(mono, 'inner'));
      const want = [expected.replace('{dir}', dir)];
      assert.deepStrictEqual(paths(relative), [want, want]);
      assert.deepStrictEqual(paths(relative.startsWith('./') ? path.join(src, relative) : `${src}/${relative}`), [want, want]);
      older(src, [relative, `${src}/${relative}`]);
      assert.deepStrictEqual(listed(card(src)).length, 1, 'older rows go the same way');
    });
  }

  it('".." after something that is gone is not guessed', () => {
    for (const written of ['../gone/../a.js', `${src}/../gone/../a.js`]) {
      assert.deepStrictEqual(paths(written), [[`${src}/../gone/../a.js`], [`${src}/../gone/../a.js`]]);
    }
  });
});

it('a file outside the repo is not added to one in it, nor suggested in its place', { skip: process.platform === 'win32' }, () => {
  fs.symlinkSync(folder('other/app'), path.join(mono, 'link'));
  const passes = `${mono}/link/../a.js`;
  older(src, [passes, path.join(mono, 'a.js')]);
  read(src, passes);
  read(src, path.join(mono, 'a.js'));
  end(src);
  assert.match(card(src), /2 files · 4 reads/);
  assert.deepStrictEqual(rows(mono).map((r) => r.path), [`${dir}/other/a.js`, 'a.js']);
  const block = fs.readFileSync(path.join(store(), repoKey(mono), 'suggested-claude-md.txt'), 'utf8');
  assert.ok(block.includes('"Read(a.js)"') && block.includes(`"Read(${dir}/other/a.js)"`), block);
});

describe('a file has one name, recorded before the update or read after it', { skip: process.platform === 'win32' }, () => {
  // the path Claude reads, what 1.0.7 stored for it in the ledger of src, what is shown
  const files = [
    ['src/a.js', 'a.js', 'src/a.js'],
    ['src/ a.js', ' a.js', 'src/ a.js'],
    ["src/'a.js", "'a.js", "src/'a.js"],
    ['src/"a.js', '"a.js', 'src/"a.js'],
    ["src/it's.js", "it's.js", "src/it's.js"],
    ["src/'b'.js", "'b'.js", "src/'b'.js"],
    ['src/c.js ', 'c.js', 'src/c.js'], // both drop a space or a quote at the very end
    ["src/d.js'", 'd.js', 'src/d.js'],
    ['src/e\nf.js', 'ef.js', 'src/ef.js'],
    ['src/übër 漢字.js', 'übër 漢字.js', 'src/übër 漢字.js'],
    ['src/~g.js', '~g.js', 'src/~g.js'],
    ['src/out/h.js', 'out/h.js', '{dir}/mono/src/out/h.js'],
    ['link/i.js', '{dir}/mono/link/i.js', '{dir}/mono/link/i.js'],
    [' j.js', '{dir}/mono/ j.js', ' j.js'],
    ["'k.js", "{dir}/mono/'k.js", "'k.js"],
  ];
  const at = (text) => text.replace('{dir}', dir);
  /** The full names behind the card: it shortens long ones. */
  const shown = (cwd) => {
    const code = `process.stdout.write(JSON.stringify(require(${JSON.stringify(SCRIPT)}).readRepo(process.cwd()).rows.map((r) => r.path)))`;
    return JSON.parse(spawnSync(process.execPath, ['-e', code], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } }).stdout);
  };

  beforeEach(() => {
    fs.symlinkSync(folder('other/app'), path.join(mono, 'link'));
    fs.symlinkSync(folder('other/app'), path.join(src, 'out'));
  });

  it('the same list from older records, from new reads and from both', () => {
    const want = files.map(([, , name]) => at(name));
    older(src, files.map(([, stored]) => at(stored)));
    assert.deepStrictEqual(shown(src), want);
    for (const [name] of files) read(src, `${mono}/${name}`);
    assert.deepStrictEqual(rows(mono).map((r) => r.path), want);
    assert.match(card(src), new RegExp(`${files.length} files · ${2 * files.length} reads`));
    fs.rmSync(ledgerOf(src));
    assert.deepStrictEqual(shown(src), want);
  });

  for (const [name, other] of [['a space', ' a.js'], ['an apostrophe', "'a.js"]]) {
    it(`a name that begins with ${name} is another file`, () => {
      older(src, [other, 'a.js']);
      assert.deepStrictEqual(listed(card(src)), [`src/${other} 1`, 'src/a.js 1'].sort());
    });
  }
});

it('at the top paths are as they were, links and ".." included', { skip: process.platform === 'win32' }, () => {
  const paths = (written) => attributePaths('Read', { file_path: written }, mono, locate(mono))[0];
  assert.deepStrictEqual(['./a.js', 'src/../a.js', `${mono}/src/a.js`, '/etc/hosts', mono].map(paths), ['./a.js', 'src/../a.js', 'src/a.js', '/etc/hosts', mono]);
});

it('a folder that is gone keeps its own records', () => {
  const gone = path.join(mono, 'worktree');
  assert.deepStrictEqual(locate(gone), { top: gone, folder: gone });
});

it('a ledger that is a named pipe is not opened', { skip: process.platform === 'win32' }, () => {
  older(src, ['a.js']);
  fs.mkdirSync(path.dirname(ledgerOf(mono)));
  execFileSync('mkfifo', [ledgerOf(mono)]);
  assert.match(card(mono), /^No context-cost data/);
  assert.deepStrictEqual(listed(card(src)), [`${inSrc('a.js')} 1`]);
  assert.deepStrictEqual(read(src, path.join(src, 'a.js')), {});
  end(src);
});

it('a .git that is a pipe is no repo and is not opened', { skip: process.platform === 'win32' }, () => {
  const odd = folder('odd');
  execFileSync('mkfifo', [path.join(odd, '.git')]);
  read(folder('odd/sub'), path.join(odd, 'sub', 'file.txt'));
  assert.deepStrictEqual(kept(), [repoKey(path.join(odd, 'sub'))]);
});

it('the three plugins find the repo with the same code', () => {
  const code = (name) => /^function locate[\s\S]*?^}$/m.exec(fs.readFileSync(path.join(__dirname, '..', '..', name, `${name}.js`), 'utf8'))[0];
  for (const name of ['dead-end-registry', 'standup-autopilot']) assert.strictEqual(code(name), code('context-hogs'), name);
});
