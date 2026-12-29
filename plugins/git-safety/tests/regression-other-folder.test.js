#!/usr/bin/env node
/**
 * Regression tests for git-safety: from a session on main, a commit or push in
 * another folder (a linked worktree or a separate repository) that has another
 * branch checked out is allowed. Whatever leaves the folder or its branch in
 * doubt keeps the refusal.
 *
 * Run: node --test plugins/git-safety/tests/regression-other-folder.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.HOOK_SAFETY_LEVEL;
for (const key of Object.keys(process.env)) if (/^GIT_/.test(key)) delete process.env[key];

const { checkCommand } = require('../git-safety.js');

const SCRIPTS = {
  'git-safety': path.join(__dirname, '../git-safety.js'),
  'guard-pack': path.join(__dirname, '../../guard-pack/guard-pack.js'),
};

// The session is in main/ on main. wt/ is its worktree on feat/x, other/ a
// separate repository on feature, and wt-main/ a worktree of other/ on main.
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-folder-')));
const dir = (...names) => path.join(temp, ...names);
const session = dir('main');

function git(...args) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}
function repo(branch, ...names) {
  git('init', '-q', '-b', branch, dir(...names));
  git('-C', dir(...names), 'commit', '-q', '--allow-empty', '-m', 'init');
}

before(() => {
  repo('main', 'main');
  git('-C', session, 'worktree', 'add', '-q', '-b', 'feat/x', dir('wt'));
  git('-C', session, 'worktree', 'add', '-q', '--detach', dir('detached'));
  repo('feature', 'other');
  git('-C', dir('other'), 'worktree', 'add', '-q', '-b', 'main', dir('wt-main'));
  repo('master', 'on-master');
  repo('worktree-a+b#1', 'odd-name');
  fs.mkdirSync(dir('wt', 'sub'));
  fs.mkdirSync(dir('main', 'sub'));
});
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const check = (cmd) => checkCommand(cmd.replaceAll('/T/', temp + '/'), null, 'high', session);

function allowed(...cmds) {
  for (const c of cmds) assert.strictEqual(check(c).blocked, false, `Expected ALLOWED but was BLOCKED: ${c}`);
}
function refused(id, ...cmds) {
  for (const c of cmds) assert.strictEqual(check(c).pattern?.id, id, `Expected ${id}: ${c}`);
}
const noCommit = (...cmds) => refused('commit-on-protected', ...cmds);
const noPush = (...cmds) => refused('push-on-protected', ...cmds);

describe('a folder on another branch, from a session on main', () => {
  it('allows the calls from the report', () =>
    allowed('cd /T/wt && git commit -m x', 'git -C /T/wt push -u origin feat/x', 'git -C /T/other commit -m x'));
  it('allows them with a relative folder, pushd, a subfolder and a subshell', () =>
    allowed('cd ../wt && git commit -m x', 'cd ./../wt/sub && git commit -m x', 'pushd ../wt && git commit -m x', 'cd "/T/wt" && git commit -m "$msg"',
      'git -C ../wt commit -m x', 'git -C .. -C wt commit -m x', 'git --no-pager -C /T/wt commit -m x', '(cd /T/wt && git commit -m x)',
      'cd ./sub && cd ../../wt && git commit -m x', 'cd /T/odd-name && git commit -m x'));
  it('allows the usual sequence there', () =>
    allowed('cd /T/wt && git add -A && git commit -m x && git push -u origin HEAD 2>&1 | tail -3',
      'git -C /T/wt add -A; git -C /T/wt commit -m x; git -C /T/wt push --force-with-lease origin feat/x',
      'cd /T/wt && git fetch origin && git rebase origin/main && git push'));
  it('allows the other branch rules there', () =>
    allowed('git -C /T/wt merge main', 'git -C /T/wt rebase main', 'git -C /T/wt reset --soft HEAD~1', 'git -C /T/wt cherry-pick abc',
      'git -C /T/wt revert abc', 'git -C /T/wt am a.patch', 'git -C /T/wt pull --rebase origin main'));
  for (const [name, script] of Object.entries(SCRIPTS)) {
    it(`${name} allows the commit in the worktree and refuses the one on main`, () => {
      const env = { ...process.env, HOME: temp, USERPROFILE: temp };
      for (const key of Object.keys(env)) if (/^HOOK_/.test(key)) delete env[key];
      for (const [folder, want] of [['wt', undefined], ['wt-main', 'deny']]) {
        const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `cd ${dir(folder)} && git commit -m x` }, cwd: session });
        const r = spawnSync(process.execPath, [script], { cwd: temp, env, input, encoding: 'utf8' });
        assert.strictEqual(JSON.parse(r.stdout.trim()).hookSpecificOutput?.permissionDecision, want, r.stdout);
      }
    });
  }
});

describe('a call that still reaches main', () => {
  it('refuses the calls from the report', () =>
    noCommit('git commit -m x', 'cd /T/wt-main && git commit -m x', 'git -C /T/wt commit -m x && git commit -m y', 'cd /T/missing && git commit -m x'));
  it('refuses a folder on main or master, and a way back to the session', () =>
    noCommit('git -C /T/wt-main commit -m x', 'cd /T/on-master && git commit -m x', 'cd /T/wt && cd /T/main && git commit -m x', 'cd /T/wt && cd ../main/sub && git commit -m x',
      '(cd /T/wt && git commit -m x) && git commit -m y', '(cd /T/wt) && git commit -m x', 'cd /T/wt && git -C ../main commit -m x', 'cd /T/wt && popd && git commit -m x'));
  it('keeps the branch the hook read for the session folder itself', () => {
    for (const c of ['git commit -m x', `cd ${dir('wt')} && git commit -m x`, `git -C ${dir('wt')} commit -m x`])
      assert.strictEqual(checkCommand(c, 'main', 'high', dir('wt')).pattern?.id, 'commit-on-protected', c);
  });
  it('refuses a push that names main, or can reach it without naming it', () => {
    refused('push-main', 'git -C /T/wt push origin HEAD:main', 'cd /T/wt && git push origin main', 'git -C /T/wt push origin feat/x:refs/heads/main');
    noPush('git -C /T/wt push --all origin', 'git -C /T/wt push --al origin', 'git -C /T/wt push --branches origin', 'git -C /T/wt push --mirror origin', 'git -C /T/wt push --prune origin',
      'git -C /T/wt push origin :', 'git -C /T/wt push origin +:', "git -C /T/wt push origin 'refs/heads/*'", 'git -C /T/wt push origin {feat/x,main}',
      'git -C /T/wt push origin $ref', 'git -C /T/wt push origin "HEAD:$ref"', 'git -C /T/wt push --exec=x origin feat/x');
  });
});

describe('a cd that may not lead to the folder', () => {
  it('refuses when a failed or skipped cd leaves the call in the session', () =>
    noCommit('cd /T/wt; git commit -m x', 'cd /T/wt\ngit commit -m x', 'cd /T/wt || git commit -m x', 'cd /T/wt || true && git commit -m x', 'true || cd /T/wt && git commit -m x',
      'true | cd /T/wt && git commit -m x', 'cd /T/wt | cat && git commit -m x', '! cd /T/wt && git commit -m x', 'cd /T/wt & git commit -m x', 'if true; then cd /T/wt; fi && git commit -m x',
      'cd /T/wt && git add . ; git commit -m x', 'cd /T/wt && git commit -m x || git commit -m y'));
  it('refuses a relative folder after such a cd, but not an absolute one', () => {
    noCommit('cd ./sub; cd ../../wt && git commit -m x', 'cd ./sub; git -C ../../wt commit -m x', 'cd ./sub || cd ../../wt && git commit -m x',
      'cd ./sub; (cd /T/wt && true) && git -C ../../wt commit -m x');
    allowed('cd ./sub; cd /T/wt && git commit -m x', '(cd ./sub; ls) && git -C ../wt commit -m x', 'cd ./sub; git -C /T/wt commit -m x');
  });
  it('refuses pushd -n, a second word and a bare name, which CDPATH can send elsewhere', () => {
    repo('feature', 'main', 'inner');
    noCommit('pushd -n /T/wt && git commit -m x', 'cd main /T/wt && git commit -m x', 'cd /T/wt extra && git commit -m x', 'cd inner && git commit -m x');
    allowed('cd ./inner && git commit -m x', 'git -C inner commit -m x');
  });
  it('refuses a folder known only when the shell runs, also when one has that very name', () => {
    for (const name of ['~', 'w*', '{a,b}', '$d']) repo('feature', 'main', name);
    noCommit('cd "$d" && git commit -m x', 'git -C $d commit -m x', 'cd ./$d && git commit -m x', 'cd $(echo /T/wt) && git commit -m x', 'git -C "`echo /T/wt`" commit -m x',
      'cd ~ && git commit -m x', 'git -C ~ commit -m x', 'cd ./w* && git commit -m x', 'git -C w* commit -m x', 'git -C {a,b} commit -m x');
  });
  it('refuses .. after a symlink, where cd and git -C lead to different folders', () => {
    // far/link/.. is far/ for cd and deep/ for git.
    repo('feature', 'far', 'repo');
    repo('main', 'deep', 'repo');
    fs.mkdirSync(dir('deep', 'target'));
    fs.symlinkSync(dir('deep', 'target'), dir('far', 'link'));
    fs.symlinkSync(dir('wt'), dir('to-wt'));
    fs.symlinkSync(dir('wt', 'sub'), dir('to-sub'));
    noCommit('git -C /T/far/link/../repo commit -m x', 'cd /T/far/link/../repo && git commit -m x', 'cd /T/far/link && git -C ../repo commit -m x', 'cd /T/far/link && cd ../repo && git commit -m x');
    allowed('cd /T/to-wt && git commit -m x', 'git -C /T/to-wt/sub commit -m x', 'cd /T/to-sub && git commit -m x');
  });
  it('refuses cd .. when the shell knows the session by a symlink with another parent', () => {
    fs.mkdirSync(dir('links'));
    fs.symlinkSync(session, dir('links', 'main'));
    repo('main', 'links', 'wt');
    const pwd = process.env.PWD;
    try {
      process.env.PWD = dir('links', 'main');
      noCommit('cd ../wt && git commit -m x', 'cd ./sub && cd ../../wt && git commit -m x', '(cd /T/other) && cd ../wt && git commit -m x');
      allowed('cd /T/wt && git commit -m x', 'cd /T/other && cd ../wt && git commit -m x', 'git -C ../wt commit -m x');
    } finally {
      if (pwd === undefined) delete process.env.PWD; else process.env.PWD = pwd;
    }
  });
});

describe('a branch the files do not settle', () => {
  it('refuses a detached HEAD and a folder without a repository', () => {
    fs.mkdirSync(dir('plain'));
    noCommit('cd /T/detached && git commit -m x', 'git -C /T/detached commit -m x', 'cd /T/plain && git commit -m x');
  });
  it('refuses a reftable repository, whose HEAD file names .invalid', () => {
    repo('feature', 'reftable');
    fs.writeFileSync(dir('reftable', '.git', 'HEAD'), 'ref: refs/heads/.invalid\n');
    noCommit('git -C /T/reftable commit -m x');
  });
  it('refuses a branch that is a symbolic ref, and main in another letter case', () => {
    repo('main', 'alias');
    git('-C', dir('alias'), 'symbolic-ref', 'refs/heads/trunk', 'refs/heads/main');
    git('-C', dir('alias'), 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    repo('main', 'upper');
    fs.writeFileSync(dir('upper', '.git', 'HEAD'), 'ref: refs/heads/MAIN\n');
    noCommit('git -C /T/alias commit -m x', 'git -C /T/upper commit -m x');
  });
  it('refuses a branch whose ref file, or a folder on the way to it, is a link', () => {
    repo('main', 'ref-link');
    fs.symlinkSync('refs/heads/main', dir('ref-link', '.git', 'refs', 'heads', 'trunk'));
    fs.symlinkSync('.', dir('ref-link', '.git', 'refs', 'heads', 'feat'));
    for (const name of ['trunk', 'feat/main', 'x/../main', '../heads/main']) {
      fs.writeFileSync(dir('ref-link', '.git', 'HEAD'), `ref: refs/heads/${name}\n`);
      noCommit('git -C /T/ref-link commit -m x');
    }
    fs.writeFileSync(dir('ref-link', '.git', 'HEAD'), 'ref: refs/heads/feature\n');
    allowed('git -C /T/ref-link commit -m x');
  });
  it('refuses a repository that keeps its refs, HEAD included, somewhere else', () => {
    repo('feature', 'moved-refs');
    allowed('git -C /T/moved-refs commit -m x');
    fs.appendFileSync(dir('moved-refs', '.git', 'config'), `[extensions]\n\trefStorage = files://${dir('main', '.git')}\n`);
    noCommit('git -C /T/moved-refs commit -m x');
    fs.rmSync(dir('moved-refs', '.git', 'config'));
    noCommit('git -C /T/moved-refs commit -m x');
  });
  it('refuses where git finds another repository than the nearest .git', () => {
    // A bare repository, a git dir of a worktree on main, and a .git folder git passes over.
    git('clone', '-q', '--bare', session, dir('other', 'bare.git'));
    const broken = dir('wt-main', 'broken', '.git');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'HEAD'), 'ref: refs/heads/feature\n');
    fs.copyFileSync(dir('other', '.git', 'config'), path.join(broken, 'config'));
    noPush('cd /T/other/bare.git && git push origin HEAD', 'git -C /T/other/.git/worktrees/wt-main push origin HEAD', 'git -C /T/wt-main/broken push origin HEAD');
  });
  it('refuses a link into a repository on main from a folder in another repository', () => {
    fs.symlinkSync(dir('main', 'sub'), dir('other', 'to-sub'));
    noCommit('cd /T/other/to-sub && git commit -m x', 'git -C /T/other/to-sub commit -m x');
  });
});

describe('a line that can take git elsewhere', () => {
  it('refuses --git-dir, --work-tree and other global options', () =>
    noCommit('git --git-dir=/T/other/.git commit -m x', 'git --git-dir /T/other/.git -C /T/other commit -m x', 'git --work-tree=/T/main -C /T/wt commit -m x', 'git -C /T/wt --bare commit -m x', 'git -c core.x=y -C /T/wt commit -m x',
      'git -C /T/wt --git-dir=/T/main/.git commit -m x', 'GIT_DIR=/T/main/.git git -C /T/wt commit -m x', 'export GIT_DIR=/T/main/.git; git -C /T/wt commit -m x', 'env GIT_DIR=/T/main/.git git -C /T/wt commit -m x'));
  it('refuses when the environment names a repository', () => {
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_REFERENCE_BACKEND']) {
      try {
        process.env[key] = dir('main', '.git');
        for (const c of [`cd ${dir('wt')} && git commit -m x`, `git -C ${dir('wt')} commit -m x`])
          assert.strictEqual(checkCommand(c, 'main', 'high', session).pattern?.id, 'commit-on-protected', `${key}: ${c}`);
      } finally {
        delete process.env[key];
      }
    }
  });
  it('refuses after a call that can move HEAD there', () => {
    fs.symlinkSync(dir('other'), dir('to-other'));
    noCommit('cd /T/other && git checkout -Bmain && git commit -m x', 'cd /T/other && git checkout --conflict merge main && git commit -m x', 'git -C /T/other switch -Cmain; git -C /T/other commit -m x',
      'git -C /T/to-other switch main; git -C /T/other commit -m x', 'cd /T/other && git stash branch main && git commit -m x', "cd /T/other && git rebase --ex 'git checkout main' && git commit -m x",
      'cd /T/other && git rebase $args && git commit -m x', 'cd /T/other && git rebase up main && git commit -m x', 'cd /T/other && git branch -M main && git commit -m x',
      'cd /T/other && git symbolic-ref HEAD refs/heads/main && git commit -m x');
  });
  it('refuses in a loop, where a later cd or checkout comes before an earlier call', () =>
    noCommit('while git -C ../wt commit -m x; do cd ./sub && true; done', 'until cd ../wt && git commit -m x; do true; done'));
  it('refuses next to a command that can run git out of sight', () =>
    noCommit('cd /T/wt && make && git commit -m x', 'cd /T/wt && sh -c "cd /T/main" && git commit -m x', 'cd /T/wt && git commit -m "$(git -C /T/main commit -m y)"',
      'cd /T/wt && git commit -m x && git fetch --upload-pack="git -C /T/main commit -m y" origin', 'sudo git -C /T/wt commit -m x'));
  it('refuses a worktree the same line adds', () =>
    noCommit('git worktree add ../new -b feat/y && cd ../new && git commit -m x'));
});
