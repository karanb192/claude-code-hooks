#!/usr/bin/env node
/**
 * For one line git-safety reads a file of a repository at most once under one
 * path, however many calls and worktrees on the line lead to it, and only when
 * its answer is needed. The next line reads the disk again. A link gives a file
 * another path, and what one path answers is never taken for another.
 *
 * Run: node --test plugins/git-safety/tests/regression-file-reads.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { checkCommand } = require('../git-safety.js');

const MANY = 40;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-reads-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const each = (text, by = ' ; ') => Array.from({ length: MANY }, (_, i) => text(i)).join(by);

// One repository with worktrees w0, w1 and so on, and as many repositories r0, r1 and so on.
const PACKED = `# pack-refs with: peeled fully-peeled sorted\n${'0'.repeat(40)} refs/heads/packed\n`;
write('one/.git/HEAD', 'ref: refs/heads/main\n');
write('one/.git/packed-refs', PACKED);
write('one/.git/refs/heads/loose', '0\n');
for (let i = 0; i < MANY; i++) {
  write(`w${i}/.git`, `gitdir: ${path.join(root, `one/.git/worktrees/w${i}`)}\n`);
  write(`w${i}/src/a.js`, '');
  write(`one/.git/worktrees/w${i}/HEAD`, 'ref: refs/heads/feature\n');
  write(`one/.git/worktrees/w${i}/commondir`, '../..\n');
  write(`r${i}/.git/HEAD`, 'ref: refs/heads/feature\n');
  write(`r${i}/.git/packed-refs`, PACKED);
  write(`r${i}/.git/refs/heads/loose`, '0\n');
}

// How often each kind of file is read for a line: { kind: [files, reads] }.
function readsFor(command, cwd = root) {
  const times = new Map();
  const { readFileSync } = fs;
  fs.readFileSync = (file, ...rest) => {
    times.set(file, (times.get(file) || 0) + 1);
    return readFileSync(file, ...rest);
  };
  let verdict;
  try { verdict = checkCommand(command, 'feature', 'high', cwd); } finally { fs.readFileSync = readFileSync; }
  for (const [file, count] of times) assert.strictEqual(count, 1, `${path.relative(root, file)} was read ${count} times for: ${command.slice(0, 80)}`);
  const kinds = {};
  for (const file of times.keys()) kinds[path.basename(file)] = (kinds[path.basename(file)] || 0) + 1;
  return { kinds, blocked: verdict.blocked };
}

describe('the files read for one line', () => {
  const LINES = {
    'a loose branch in many worktrees': [each((i) => `git -C w${i} checkout loose`), { '.git': MANY, HEAD: MANY, commondir: MANY }],
    'a packed branch in many worktrees': [each((i) => `git -C w${i} checkout packed`), { '.git': MANY, HEAD: MANY, commondir: MANY, 'packed-refs': 1 }],
    'no branch of that name in many worktrees': [each((i) => `git -C w${i} checkout none`), { '.git': MANY, HEAD: MANY, commondir: MANY, 'packed-refs': 1 }],
    'a name that no branch can have': [each((i) => `git -C w${i} checkout 'a b'`), { '.git': MANY, HEAD: MANY }],
    'files in many worktrees': [each((i) => `git -C w${i} checkout -- src/a.js`), { '.git': MANY, HEAD: MANY }],
    'a loose branch in many repositories': [each((i) => `git -C r${i} checkout loose`), { HEAD: MANY }],
    'a packed branch in many repositories': [each((i) => `cd r${i} && git checkout packed && git status ; cd ..`), { HEAD: MANY, 'packed-refs': MANY }],
    'many names in one repository': [each((i) => `git -C one switch -c x${i} ; git -C one checkout y${i}`), { HEAD: 1, 'packed-refs': 1 }],
    'one worktree from many folders': [each((i) => `cd w1${i % 2 ? '/src' : ''} ; git checkout none${i} ; cd ${i % 2 ? '../..' : '..'}`), { '.git': 1, HEAD: 1, commondir: 1, 'packed-refs': 1 }],
    'no git call': ['ls ; cd w1 ; npm test', {}],
  };
  for (const [id, [command, wanted]] of Object.entries(LINES)) {
    it(id, () => {
      const { kinds, blocked } = readsFor(command);
      assert.deepStrictEqual(kinds, wanted);
      assert.strictEqual(blocked, false);
    });
  }
  it('a line that is read in more than one way', () => {
    readsFor("git -C w1 checkout packed ; git commit -m \"$(cat <<'E'\n)\" ; git -C w2 checkout none ; echo \"\nE\n)\"");
    readsFor('grep "git push origin main" a ; git -C w1 checkout none');
  });
  it('many links to one repository, each on its own', { skip: process.platform === 'win32' }, () => {
    for (let i = 0; i < MANY; i++) fs.symlinkSync(path.join(root, 'one'), path.join(root, `l${i}`));
    assert.deepStrictEqual(readsFor(each((i) => `git -C l${i} checkout none ; git -C l${i} checkout packed`)).kinds, { HEAD: MANY, 'packed-refs': MANY });
  });
});

describe('the next line', () => {
  const id = (command) => { const r = checkCommand(command, 'feature', 'high', root); return r.blocked ? r.pattern.id : 'allowed'; };
  it('reads the branch again', () => {
    assert.strictEqual(id('git -C r1 commit -m a'), 'allowed');
    write('r1/.git/HEAD', 'ref: refs/heads/main\n');
    assert.strictEqual(id('git -C r1 commit -m a'), 'commit-on-protected');
    write('r1/.git/HEAD', 'ref: refs/heads/feature\n');
    assert.strictEqual(id('git -C r1 commit -m a'), 'allowed');
  });
  it('reads the list of branches and the folders again', () => {
    write('r2/.git/HEAD', 'ref: refs/heads/main\n');
    const line = 'git -C r2 checkout later && git -C r2 commit -m a';
    assert.strictEqual(id(line), 'commit-on-protected');
    write('r2/.git/packed-refs', `${PACKED}${'0'.repeat(40)} refs/heads/later\n`);
    assert.strictEqual(id(line), 'allowed');
    assert.strictEqual(id('git -C r2/new commit -m a'), 'allowed');
    write('r2/new/.git/HEAD', 'ref: refs/heads/main\n');
    assert.strictEqual(id('git -C r2/new commit -m a'), 'commit-on-protected');
  });
});
