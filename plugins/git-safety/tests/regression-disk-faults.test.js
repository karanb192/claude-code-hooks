#!/usr/bin/env node
/**
 * The verdict of git-safety when the disk does not answer as usual: a file that
 * cannot be read, a call that fails once and then works, names that are no valid
 * UTF-8, very long lists of branches. Each time a line needs an answer, the guard
 * asks the disk for it. The lines are judged over a stand-in file system. No real
 * repository is read and git is not started.
 *
 * Run: node --test plugins/git-safety/tests/regression-disk-faults.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { dirname, join, resolve } = require('node:path').posix;

const ROOT = '/stand-in';
const ID = '0'.repeat(40);
const bytes = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const REPOSITORIES = 10;
const LONG_LIST = Array.from({ length: 15500 }, (_, i) => `${ID} refs/heads/b${i}\n`).join('');
const FILES = {
  'a/.git/HEAD': 'ref: refs/heads/feature\n',
  'b/.git/HEAD': 'ref: refs/heads/main\n',
  'b/.git/packed-refs': `# pack-refs with: peeled\n${ID} refs/heads/packed\n${ID} refs/heads/feature\n`,
  'b/src/file': '',
  'b/.git/worktrees/m/HEAD': 'ref: refs/heads/master\n',
  'b/.git/worktrees/m/commondir': '../..\n',
  'm/.git': 'gitdir: ../b/.git/worktrees/m\n',
  // Two names that are no valid UTF-8 and differ in that byte alone.
  'x/.git': bytes(`gitdir: ${ROOT}/n`, [0xfe], '\n'),
  'y/.git': bytes(`gitdir: ${ROOT}/n`, [0xff], '\n'),
  'n\ufffd/HEAD': 'ref: refs/heads/main\n',
  'bin/git': '',
};
for (let i = 0; i < REPOSITORIES; i++) {
  FILES[`many${i}/.git/HEAD`] = 'ref: refs/heads/feature\n';
  FILES[`many${i}/.git/packed-refs`] = LONG_LIST;
}
const LINK = `${ROOT}/link`;

const files = new Map();
const folders = new Set(['/', ROOT]);
for (const [name, content] of Object.entries(FILES)) {
  const file = join(ROOT, name);
  files.set(file, Buffer.from(content));
  for (let folder = dirname(file); !folders.has(folder); folder = dirname(folder)) folders.add(folder);
}
const target = (file) => (file === LINK || file.startsWith(`${LINK}/`) ? `${ROOT}/b${file.slice(LINK.length)}` : file);
const standsIn = (file) => typeof file === 'string' && (file === '/' || file === '/.git' || file === ROOT || file.startsWith(`${ROOT}/`));

// The calls that fail: { 'read /stand-in/b/.git/HEAD': 1 } fails once and works after that.
let fails = {};
const error = (code, call) => Object.assign(new Error(`${code}: ${call}`), { code });
function meet(call) {
  if (fails[call] > 0) { fails[call]--; throw error('EIO', call); }
}
const real = { statSync: fs.statSync, readFileSync: fs.readFileSync, accessSync: fs.accessSync, native: fs.realpathSync.native, execFileSync: childProcess.execFileSync, PATH: process.env.PATH };
function standIn() {
  fs.statSync = (file, ...rest) => {
    if (!standsIn(file)) return real.statSync(file, ...rest);
    meet(`stat ${file}`);
    const at = target(file);
    if (!files.has(at) && !folders.has(at)) throw error('ENOENT', file);
    return { isFile: () => files.has(at), isDirectory: () => folders.has(at), size: files.get(at)?.length || 0 };
  };
  fs.readFileSync = (file, ...rest) => {
    if (!standsIn(file)) return real.readFileSync(file, ...rest);
    meet(`read ${file}`);
    if (!files.has(target(file))) throw error('ENOENT', file);
    return files.get(target(file)).toString('utf8');
  };
  fs.accessSync = (file, ...rest) => { if (!standsIn(file)) real.accessSync(file, ...rest); };
  // Only the search for the git program asks where a folder really is. For any other path it fails.
  fs.realpathSync.native = (file, ...rest) => {
    if (!standsIn(file)) return real.native(file, ...rest);
    if (file !== `${ROOT}/bin`) throw error('EACCES', `realpath ${file}`);
    return file;
  };
  // Answers what git symbolic-ref would for a folder, from the files as they are.
  childProcess.execFileSync = (program, args, { cwd }) => {
    const head = files.get(target(join(resolve(cwd, args[1]), '.git', 'HEAD')));
    if (!head) throw error('ENOENT', args[1]);
    return `${/refs\/.*/.exec(head)[0]}\n`;
  };
  process.env.PATH = `${ROOT}/bin`;
}
function putBack() {
  Object.assign(fs, { statSync: real.statSync, readFileSync: real.readFileSync, accessSync: real.accessSync });
  fs.realpathSync.native = real.native;
  childProcess.execFileSync = real.execFileSync;
  process.env.PATH = real.PATH;
}
after(putBack);

// The guard takes its functions of fs and child_process when it loads.
standIn();
const { checkCommand } = require('../git-safety.js');
putBack();

function verdictFor(line, failing = {}, level = 'high') {
  fails = { ...failing };
  standIn();
  try {
    const { blocked, pattern, reason } = checkCommand(line, 'feature', level, ROOT);
    return blocked ? `${pattern.id}: ${reason}` : 'allowed';
  } finally { putBack(); }
}

const ON_MAIN = 'commit-on-protected: Committing directly on main is not allowed';
const ON_MASTER = ON_MAIN.replace('main', 'master');
const ALWAYS = Infinity;

describe('the verdict when the disk does not answer as usual', { skip: process.platform === 'win32' }, () => {
  const CASES = {
    'a readable HEAD counts when the real path of its folder cannot be found': ['git -C b commit -m note', {}, ON_MAIN],
    'the same through a .git file and a commondir': ['git -C m commit -m x', {}, ON_MASTER],
    'the same for a branch in packed-refs': ['git -C b checkout packed && git -C b commit -m x', {}, 'allowed'],
    'packed-refs that cannot be read': ['git -C b checkout packed && git -C b commit -m x', { [`read ${ROOT}/b/.git/packed-refs`]: ALWAYS }, ON_MAIN],
    'a link whose HEAD can be read, after a folder whose HEAD cannot': ['git -C b status ; git -C b commit -m x ; git -C link commit -m x', { [`read ${ROOT}/b/.git/HEAD`]: ALWAYS }, ON_MAIN],
    'a HEAD that cannot be read names no branch': ['git -C b commit -m x', { [`read ${ROOT}/b/.git/HEAD`]: ALWAYS }, 'allowed'],
    'a folder that cannot be looked at, after one below it': ['cd b/src ; git status ; cd .. ; git commit -m x', { [`stat ${ROOT}/b`]: ALWAYS }, 'allowed'],
    'two worktrees whose names are no valid UTF-8': ['git -C x status ; git -C y commit -m x', {}, ON_MAIN],
  };
  for (const [id, [line, failing, wanted]] of Object.entries(CASES)) {
    it(id, () => { for (const level of ['high', 'strict']) assert.strictEqual(verdictFor(line, failing, level), wanted, level); });
  }
});

describe('a call that fails once is made again when its answer is needed again', { skip: process.platform === 'win32' }, () => {
  const CASES = {
    'the read of HEAD': ['git -C b checkout -- file && git -C b commit -m x', `read ${ROOT}/b/.git/HEAD`, ON_MAIN],
    'the look at HEAD': ['git -C b checkout -- file && git -C b commit -m x', `stat ${ROOT}/b/.git/HEAD`, ON_MAIN],
    'the look at the .git folder': ['git -C b status ; git -C b commit -m x', `stat ${ROOT}/b/.git`, ON_MAIN],
    'the look at the folder itself': ['git -C b status ; git -C b commit -m x', `stat ${ROOT}/b`, ON_MAIN],
    'the same after a cd': ['cd b ; git status ; git commit -m x', `stat ${ROOT}/b`, ON_MAIN],
    'the read of a .git file': ['git -C m status ; git -C m commit -m x', `read ${ROOT}/m/.git`, ON_MASTER],
    'the read of the HEAD of a worktree': ['git -C m checkout -- file ; git -C m commit -m x', `read ${ROOT}/b/.git/worktrees/m/HEAD`, ON_MASTER],
  };
  for (const [id, [line, call, wanted]] of Object.entries(CASES)) {
    it(id, () => { for (const level of ['high', 'strict']) assert.strictEqual(verdictFor(line, { [call]: 1 }, level), wanted, level); });
  }
});

describe('very long lists of branches', { skip: process.platform === 'win32' }, () => {
  it('do not keep a commit on main from being found behind many checkouts', () => {
    const checkouts = Array.from({ length: 20 * REPOSITORIES }, (_, i) => `git -C many${i % REPOSITORIES} checkout b${15499 - i} ; `).join('');
    assert.strictEqual(verdictFor(`${checkouts}git -C many0 commit -m x`), 'allowed');
    assert.strictEqual(verdictFor(`${checkouts}git -C b commit -m x`), ON_MAIN);
  });
});
