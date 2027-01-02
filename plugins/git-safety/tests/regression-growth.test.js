#!/usr/bin/env node
/**
 * git-safety answers a long line in time that grows in step with its length:
 * the rules, the words of a call, and the folders and branches it looks up.
 *
 * Run: node --test plugins/git-safety/tests/regression-growth.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

const SCRIPT = require.resolve('../git-safety.js');
const guard = require(SCRIPT);
const { checkCommand } = guard;

const many = (unit, before = '', after = '') => (n) => before + unit.repeat(n) + after;
const numbered = (n, text) => Array.from({ length: n }, (_, i) => text(i)).join('');

// Each case: the size, the line of a size, the verdict for it, then a target to put at its end and the rule
// that finds it there. A check that gives up early would be fast as well, and would miss the target.
const LINES = {
  // A name that a rule starts from, again and again, and no target.
  'git push': [3000, many('git push '), 'allowed', ' origin main', 'push-main'],
  'git push, then many words': [3000, (n) => 'git push '.repeat(n) + 'a '.repeat(n), 'allowed', ' main', 'push-main'],
  'git push and a branch that is not protected': [2000, many('git push main- '), 'allowed', ' main', 'push-main'],
  'git push and quoted words': [1000, many('git push "a" \'b\' '), 'allowed', " 'main'", 'push-main'],
  'git as the value of an option': [1500, many('-c git ', 'git '), 'allowed', 'push origin main', 'push-main'],
  'git as an attached value': [1500, many('--exec-path=git ', 'git '), 'allowed', 'push origin main', 'push-main'],
  'git push and letters that are no flag': [800, many('git push -ffffffffffffffffffff! '), 'allowed', ' ; git push -ff a', 'force-push'],
  'gh as the value of an option': [3000, many('-gh pr ', 'gh pr '), 'allowed', 'merge', 'gh-pr-merge'],
  // One long word.
  'a pull of open braces': [12000, many('{', 'git pull '), 'allowed', ' ; git push a main', 'push-main'],
  'a checkout of open braces': [12000, many('{', 'git checkout '), 'allowed', ' ; git push a main', 'push-main'],
  'a checkout with letters that are no flag': [14000, many('t', 'git checkout a -', '!'), 'allowed', ' ; git push a main', 'push-main'],
  // A folder that grows with every step.
  'git -C into folders': [5000, many('-C a ', 'git ', 'commit'), 'allowed', ' ; git push a main', 'push-main'],
  'git -C in and out of folders': [5000, many('-C a/b -C .. ', 'git ', 'commit'), 'allowed', ' ; git push a main', 'push-main'],
  'a long git -C and many short ones': [3000, (n) => `git -C ${'a/'.repeat(n)} ` + '-C b '.repeat(n) + 'commit', 'allowed', ' ; git push a main', 'push-main'],
  'cd into folders, each in a group': [2000, (n) => '( cd a ; '.repeat(n) + 'git add b ; ' + ') ; '.repeat(n), 'allowed', ' git push a main', 'push-main'],
};

const verdictOf = (guard, command, cwd = '/') => { const r = guard.checkCommand(command, 'feature', 'strict', cwd); return r.blocked ? r.pattern.id : 'allowed'; };
// The same for assertInStep, which gives it to another process as text, so it uses nothing from here. One
// check of these lines takes a few milliseconds or less. A run of the garbage collector takes longer and
// comes every few checks, in step with the rounds if it happens so. So each measurement is of as many checks
// as take 10 ms, the same number for the long line and for the short ones. A new line is checked for a while
// before that: it falls in the first round, which is not measured, and the engine compiles what it needs.
// Every check has to give the verdict, of the short lines too.
const measured = (guard, command, { verdict, cwd }) => {
  const state = guard.measured ??= { known: new Set(), checks: 0, isLong: false };
  const run = () => {
    const { blocked, pattern } = guard.checkCommand(command, 'feature', 'strict', cwd);
    const got = blocked ? pattern.id : 'allowed';
    if (got !== verdict) throw new Error(`gave ${got}, wanted ${verdict}, for ${command.length} characters`);
  };
  if (!state.known.has(command)) {
    state.known.add(command);
    const start = performance.now();
    let runs = 0;
    for (let now = start; now < start + 40; runs++) { run(); now = performance.now(); }
    // The long line of a case comes first.
    state.isLong = !state.isLong;
    if (state.isLong) state.checks = Math.min(100, Math.ceil(10 * runs / (performance.now() - start)));
  }
  for (let k = 0; k < state.checks; k++) run();
  return verdict;
};

describe('a long line is answered in time that grows in step with it', () => {
  it('whatever its words are', () => {
    assertInStep(SCRIPT, measured, Object.entries(LINES).map(([id, [size, input, verdict]]) => ({ id, size, input, verdict, given: { verdict, cwd: '/' } })));
  });
  it('and a target at its end is found', () => {
    for (const [id, [size, input, verdict, target, rule]] of Object.entries(LINES)) {
      for (const n of [1, 3, size]) assert.strictEqual(verdictOf(guard, input(n) + target), rule, `${id}, ${n}`);
      assert.strictEqual(verdictOf(guard, input(3)), verdict, `${id}, a short one`);
    }
  });

  describe('in folders that exist', { skip: process.platform === 'win32' }, () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-growth-')));
    after(() => fs.rmSync(root, { recursive: true, force: true }));
    const DEPTH = 320;
    fs.mkdirSync(path.join(root, 'd/'.repeat(DEPTH)), { recursive: true });
    // One line of packed-refs for every four characters of the line that is judged.
    const repo = (size) => {
      const dir = path.join(root, `repo${size}`, '.git');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/feature\n');
      fs.writeFileSync(path.join(dir, 'packed-refs'), numbered(size, (i) => `${'0'.repeat(40)} refs/heads/b${i}\n`));
      return `repo${size}`;
    };
    const down = (n) => 'd/'.repeat(Math.min(n, DEPTH));

    it('one deep folder and many calls in it', () => {
      assertInStep(SCRIPT, measured, [
        { id: 'after a cd', input: (n) => `cd ${down(n)} ; ` + 'git add b ; '.repeat(n) },
        { id: 'with -C', input: (n) => `cd ${down(n)} ; ` + 'git -C . commit ; '.repeat(n) },
        { id: 'on the way up', input: (n) => `cd ${down(n)} ; ` + 'cd .. ; git add b ; '.repeat(n) },
      ].map((c) => ({ ...c, size: DEPTH, verdict: 'allowed', given: { verdict: 'allowed', cwd: root } })));
    });
    it('one long list of branches and many checkouts', () => {
      assertInStep(SCRIPT, measured, [
        { id: 'of other names', size: 12000, verdict: 'allowed', given: { verdict: 'allowed', cwd: root }, input: (n) => `cd ${repo(n)} ; ` + numbered(n / 4, (i) => `git checkout x${i} ; `) },
      ]);
    });
  });
});

describe('the folder a call reaches', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-folders-')));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [dir, branch] of [['on-main', 'main'], ['on-feature', 'feature'], ['on-main/inner', 'feature'], ['on-feature/inner', 'main']]) {
    fs.mkdirSync(path.join(root, dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  }
  fs.mkdirSync(path.join(root, 'on-main/src/deep'), { recursive: true });
  const blocked = (command) => checkCommand(command, 'feature', 'high', root).blocked;

  it('is found through every spelling of the way there', () => {
    const TO_MAIN = ['on-main', './on-main', 'on-main/', 'on-main//src/deep', 'on-main/src/./deep/..', 'on-feature/../on-main', 'on-main/inner/..', 'on-feature/inner', 'on-main/inner/../src', 'no/../on-main', `../${path.basename(root)}/on-main`, path.join(root, 'on-main'), `/../..${root}/on-main`];
    const TO_FEATURE = ['on-feature', 'on-main/inner', 'on-main/src/../inner/', 'on-main/../on-feature', '.', '..', '/', 'no/on-main'];
    for (const [ways, wanted] of [[TO_MAIN, true], [TO_FEATURE, false]]) {
      for (const way of ways) {
        for (const line of [`cd ${way} && git commit -m x`, `git -C ${way} commit -m x`, `cd no ; cd .. ; cd ${way} ; git commit -m x`, `git -C no -C .. -C "" -C ${way} commit -m x`, `git -C ${way} status ; git -C ${way} commit -m x`]) {
          assert.strictEqual(blocked(line), wanted, line);
        }
      }
    }
  });
  it('is found in several steps', () => {
    for (const [line, wanted] of [
      ['cd on-main ; cd src ; cd deep ; git commit -m x', true],
      ['cd on-main/src/deep ; cd ../.. ; git commit -m x', true],
      ['cd on-main/src/deep ; cd ../../.. ; git commit -m x', false],
      ['cd on-main ; cd inner ; git add a ; cd .. ; git commit -m x', true],
      ['( cd on-main ; git add a ) ; git commit -m x', false],
      ['git -C on-main -C src -C ../inner commit -m x', false],
      ['git -C on-main -C src -C .. commit -m x', true],
      [`git -C on-feature -C ${root} -C on-main commit -m x`, true],
    ]) assert.strictEqual(blocked(line), wanted, line);
  });
});
