#!/usr/bin/env node
/**
 * For one line git-safety makes each call to the file system once and keeps the
 * answer. That changes no verdict, whatever the disk answers: each line here is
 * judged over a stand-in file system in which calls fail or answer oddly, by the
 * guard as it is, by the same guard with nothing kept, and by one that has hardly
 * any room to keep text. No real repository is read and git is not started.
 *
 * Run: node --test plugins/git-safety/tests/regression-disk-faults.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const { dirname, join, resolve } = require('node:path').posix;

const ROOT = '/stand-in';
const ID = '0'.repeat(40);
const bytes = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const FILES = {
  'session/.git/HEAD': 'ref: refs/heads/feature\n',
  'a/.git/HEAD': 'ref: refs/heads/feature\n',
  'b/.git/HEAD': 'ref: refs/heads/main\n',
  'b/.git/packed-refs': `# pack-refs with: peeled\n${ID} refs/heads/packed\n${ID} refs/heads/feature\n`,
  'b/.git/refs/heads/loose': ID,
  'b/src/deep/file': '',
  'b/.git/worktrees/w/HEAD': 'ref: refs/heads/topic\n',
  'b/.git/worktrees/w/commondir': '../..\n',
  'b/.git/worktrees/m/HEAD': 'ref: refs/heads/master\n',
  'b/.git/worktrees/m/commondir': '../..\n',
  'w/.git': `gitdir: ${ROOT}/b/.git/worktrees/w\n`,
  'w/src/file': '',
  'm/.git': 'gitdir: ../b/.git/worktrees/m\n',
  // Two names that are no valid UTF-8 and differ in that byte alone.
  'x/.git': bytes(`gitdir: ${ROOT}/n`, [0xfe], '\n'),
  'y/.git': bytes(`gitdir: ${ROOT}/n`, [0xff], '\n'),
  'n\ufffd/HEAD': 'ref: refs/heads/main\n',
  'bin/git': '',
};
const LINKS = { [`${ROOT}/link`]: `${ROOT}/b`, [`${ROOT}/link-w`]: `${ROOT}/w` };

const files = new Map();
const folders = new Set(['/', ROOT]);
for (const [name, content] of Object.entries(FILES)) {
  const file = join(ROOT, name);
  files.set(file, Buffer.from(content));
  for (let folder = dirname(file); !folders.has(folder); folder = dirname(folder)) folders.add(folder);
}
const target = (file) => {
  const link = Object.keys(LINKS).find((l) => file === l || file.startsWith(`${l}/`));
  return link ? LINKS[link] + file.slice(link.length) : file;
};
const standsIn = (file) => typeof file === 'string' && (file === '/' || file === '/.git' || file === ROOT || file.startsWith(`${ROOT}/`));

// What goes wrong: { 'read /stand-in/b/.git/HEAD': 'EACCES' }. made counts the calls of one line.
let faults = {};
let made = new Map();
const fail = (code, call) => Object.assign(new Error(`${code}: ${call}`), { code });
function meet(call) {
  made.set(call, (made.get(call) || 0) + 1);
  if (/^E[A-Z]+$/.test(faults[call])) throw fail(faults[call], call);
  return faults[call];
}
const stats = (kind, size = 0) => ({ isFile: () => kind === 'a file', isDirectory: () => kind === 'a folder', size });
const ANSWERS = {
  stat(file, odd) {
    if (odd) return stats(odd, odd === 'a file' ? 10 : 0);
    const at = target(file);
    if (files.has(at)) return stats('a file', files.get(at).length);
    if (folders.has(at)) return stats('a folder');
    throw fail('ENOENT', file);
  },
  read(file, odd) {
    const at = target(file);
    if (!files.has(at) && !odd) throw fail('ENOENT', file);
    const content = files.get(at) || Buffer.alloc(0);
    if (odd === 'empty') return '';
    if (odd === 'no last line break') return content.toString('utf8').replace(/\n$/, '');
    if (odd === 'half of it') return content.toString('utf8', 0, content.length >> 1);
    if (odd === 'no valid UTF-8') return bytes(content, [0xff]).toString('utf8');
    return content.toString('utf8');
  },
};
const ODD = { stat: ['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR', 'EISDIR', 'a file', 'a folder', 'neither'], read: ['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR', 'EISDIR', 'empty', 'no last line break', 'half of it', 'no valid UTF-8'], git: ['ENOENT'] };

const real = { statSync: fs.statSync, readFileSync: fs.readFileSync, accessSync: fs.accessSync, native: fs.realpathSync.native, execFileSync: childProcess.execFileSync, PATH: process.env.PATH };
function standIn() {
  fs.statSync = (file, ...rest) => (standsIn(file) ? ANSWERS.stat(file, meet(`stat ${file}`)) : real.statSync(file, ...rest));
  fs.readFileSync = (file, ...rest) => (standsIn(file) ? ANSWERS.read(file, meet(`read ${file}`)) : real.readFileSync(file, ...rest));
  fs.accessSync = (file, ...rest) => { if (!standsIn(file)) real.accessSync(file, ...rest); };
  // Only the search for the git program asks where a folder really is. For any other path it fails.
  fs.realpathSync.native = (file, ...rest) => {
    if (!standsIn(file)) return real.native(file, ...rest);
    if (file !== `${ROOT}/bin`) throw fail('EACCES', `realpath ${file}`);
    return file;
  };
  // Answers what git symbolic-ref would for a folder, from the files as they are.
  childProcess.execFileSync = (program, args, { cwd }) => {
    meet(`git ${args[1]}`);
    const head = files.get(target(join(resolve(cwd, args[1]), '.git', 'HEAD')));
    if (!head) throw fail('ENOENT', args[1]);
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

const SCRIPT = require.resolve('../git-safety.js');
const source = fs.readFileSync(SCRIPT, 'utf8');
// The guard with parts of its text replaced. It takes its functions of fs and child_process when it loads.
function load(changes) {
  let text = source;
  for (const [from, to] of changes) {
    assert.strictEqual(text.split(from).length, 2, `git-safety.js holds this once: ${from}`);
    text = text.replace(from, () => to);
  }
  const loaded = new Module(SCRIPT, module);
  loaded.filename = SCRIPT;
  loaded.paths = module.paths;
  loaded._compile(text, SCRIPT);
  return loaded.exports;
}
standIn();
const guard = load([]);
const nothingKept = load([['if (!known.has(key)) known.set', 'known.set'], ['if (disk.texts.has(file))', 'if (false)'], ['if (disk.above.has(d))', 'if (false)'], ['if (disk.names.has(packed))', 'if (false)']]);
const littleRoom = load([['left: 1 << 24', 'left: 30']]);
putBack();

function judge(which, { line, session, level = 'high', cwd = ROOT, wrong = {} }) {
  faults = wrong;
  made = new Map();
  standIn();
  try {
    const { blocked, pattern, reason } = which.checkCommand(line, session, level, cwd);
    return { verdict: blocked ? `${pattern.id}: ${reason}` : 'allowed', made };
  } finally { putBack(); }
}

const LINES = [
  'git -C b commit -m note', "git -C 'b' commit -m note", "git -C 'a' commit -m note", 'cd b && git commit -m x', 'cd b/src/deep ; git merge y ; cd ../.. ; git commit -m x', 'cd b/src ; git status ; cd .. ; git commit -m x',
  'git -C w checkout packed ; git -C w commit -m x', 'cd w/src && git checkout loose && git commit -m x', 'git -C m checkout none && git -C m commit -m x', 'git -C b checkout packed && git -C b commit -m x', 'git -C b checkout main ; git -C b commit -m x',
  'git -C w checkout packed ; git -C b checkout packed ; git -C link commit -m x', 'git -C b status ; git -C link commit -m x', 'git -C link-w checkout loose ; git -C w commit -m x', 'git -C x status ; git -C y commit -m x',
  'git --git-dir=b/.git/worktrees/m commit -m x ; git -C w push', 'git switch packed && git commit -m x', 'git merge --abort ; git -C b merge y', 'git -C b pull --rebase ; git -C no/folder commit -m x',
  'git commit -m "$(cat <<\'E\'\n)" ; git -C b commit -m y ; echo "\nE\n)"', 'grep "git push origin main" x ; git -C b commit -m y',
];
after(putBack);

describe('a kept answer changes no verdict', { skip: process.platform === 'win32' }, () => {
  const SESSIONS = [{ session: 'feature', cwd: ROOT }, { session: 'feature', cwd: `${ROOT}/session` }, { session: 'main', cwd: `${ROOT}/b` }, { session: 'main', cwd: ROOT }];
  // Compares the three guards and gives the calls the one with nothing kept made.
  function same(asked) {
    const plain = judge(nothingKept, asked);
    const kept = judge(guard, asked);
    const where = JSON.stringify(asked);
    assert.strictEqual(kept.verdict, plain.verdict, where);
    assert.strictEqual(judge(littleRoom, asked).verdict, plain.verdict, `with little room: ${where}`);
    for (const [call, times] of kept.made) {
      assert.ok(plain.made.has(call), `a call that is not needed, ${call}: ${where}`);
      if (!call.startsWith('git ')) assert.strictEqual(times, 1, `${call}: ${where}`);
    }
    return plain;
  }
  for (const faultCount of [1, 2]) {
    it(`when ${faultCount === 1 ? 'one call goes' : 'two calls go'} wrong`, () => {
      let changed = 0;
      let turn = 0;
      for (const line of LINES) {
        for (const session of SESSIONS) {
          for (const level of ['critical', 'high', 'strict']) {
            const asked = { line, level, ...session };
            const healthy = same(asked);
            for (const call of healthy.made.keys()) {
              for (const odd of ODD[call.split(' ')[0]]) {
                let wrong = { [call]: odd };
                if (faultCount === 2) {
                  // The second one among the calls that are left after the first, another one each time.
                  const others = [...judge(nothingKept, { ...asked, wrong }).made.keys()].filter((c) => c !== call);
                  if (!others.length) continue;
                  const second = others[turn++ % others.length];
                  const ways = ODD[second.split(' ')[0]];
                  wrong = { ...wrong, [second]: ways[turn % ways.length] };
                }
                if (same({ ...asked, wrong }).verdict !== healthy.verdict) changed++;
              }
            }
          }
        }
      }
      assert.ok(changed > 500, `the faults reach the verdict: ${changed} did`);
    });
  }
});

describe('the verdict when the disk does not answer as usual', { skip: process.platform === 'win32' }, () => {
  const ON_MAIN = 'commit-on-protected: Committing directly on main is not allowed';
  const CASES = {
    'a readable HEAD counts when the real path of its folder cannot be found': [{ line: 'git -C b commit -m note', session: 'feature' }, ON_MAIN],
    'the same at strict': [{ line: 'git -C b commit -m note', session: 'feature', level: 'strict' }, ON_MAIN],
    'the same through a .git file and a commondir': [{ line: 'git -C m commit -m x', session: 'feature' }, ON_MAIN.replace('main', 'master')],
    'the same for a branch in packed-refs': [{ line: 'git -C b checkout packed && git -C b commit -m x', session: 'feature' }, 'allowed'],
    'packed-refs that cannot be read': [{ line: 'git -C b checkout packed && git -C b commit -m x', session: 'feature', wrong: { [`read ${ROOT}/b/.git/packed-refs`]: 'EACCES' } }, ON_MAIN],
    'a link whose HEAD can be read, after a folder whose HEAD cannot': [{ line: 'git -C b status ; git -C b commit -m x ; git -C link commit -m x', session: 'feature', wrong: { [`read ${ROOT}/b/.git/HEAD`]: 'EACCES' } }, ON_MAIN],
    'a HEAD that cannot be read names no branch': [{ line: 'git -C b commit -m x', session: 'feature', wrong: { [`read ${ROOT}/b/.git/HEAD`]: 'EACCES' } }, 'allowed'],
    'a folder that cannot be looked at, after one below it': [{ line: 'cd b/src ; git status ; cd .. ; git commit -m x', session: 'feature', wrong: { [`stat ${ROOT}/b`]: 'EACCES' } }, 'allowed'],
    'two worktrees whose names are no valid UTF-8': [{ line: 'git -C x status ; git -C y commit -m x', session: 'feature' }, ON_MAIN],
  };
  for (const [id, [asked, wanted]] of Object.entries(CASES)) {
    it(id, () => assert.strictEqual(judge(guard, asked).verdict, wanted));
  }
});
