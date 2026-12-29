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
// The guard reads the settings git has in a folder, so keep the user's own out.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });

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
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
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
  it('refuses a push of another branch than the one there, which can stand for main', () => {
    git('-C', session, 'symbolic-ref', 'refs/heads/trunk', 'refs/heads/main');
    noPush('git -C /T/wt push origin trunk', 'git -C /T/wt push origin feat/x +refs/heads/trunk', 'git -C /T/wt push origin main-worktree/HEAD', 'git -C /T/wt push origin feat/x:MAIN', 'git -C /T/wt push origin HEAD:refs/heads/Master');
    allowed('git -C /T/wt push origin HEAD', 'git -C /T/wt push origin @', 'git -C /T/wt push origin +feat/x', 'git -C /T/wt push origin refs/heads/feat/x', 'git -C /T/wt push origin feat/x:feat/y', 'git -C /T/wt push origin :feat/y');
  });
  it('refuses a pull or fetch that names the branch it writes to', () => {
    refused('pull-merge-on-protected', 'git -C /T/wt pull --rebase origin +topic:main', 'git -C /T/wt pull --rebase origin $ref', 'git -C /T/wt pull --rebase --recurse-submodules');
    noCommit('cd /T/wt && git fetch origin topic:main && git commit -m x', 'cd /T/wt && git fetch --refmap=+refs/heads/topic:refs/heads/main origin topic && git commit -m x',
      'cd /T/wt && git fetch origin $ref && git commit -m x', 'echo topic:main | git -C /T/wt fetch --st origin; git -C /T/wt commit -m x', 'git fetch origin topic:main; git -C /T/wt commit -m x');
    allowed('git -C /T/wt pull --rebase origin main', 'cd /T/wt && git fetch --prune origin main && git commit -m x');
  });
  it('refuses a rebase that also moves other branches or starts on another one', () => {
    refused('rebase-on-protected', 'git -C /T/wt rebase --update-refs main', 'git -C /T/wt rebase --upd main', 'git -C /T/wt rebase - main', 'git -C /T/wt rebase --ro main');
    allowed('git -C /T/wt rebase --no-update-refs main', 'git -C /T/wt rebase --autostash origin/main');
  });
  it('refuses next to a call that can write to any ref or file', () => {
    noCommit('cd /T/wt && git stash export --to-ref refs/heads/main && git commit -m x', 'cd /T/wt && git log -1 --format=%H --output=../main/.git/refs/heads/main && git commit -m x', 'cd /T/wt && git diff --output /T/main/.git/HEAD && git commit -m x',
      'cd /T/other && git mv -f file .git/refs/heads/main && git commit -m x', 'uniq /T/other/file /T/other/.git/HEAD && git -C /T/other commit -m x');
    allowed('cd /T/wt && git stash && git log -1 --oneline && git mv file sub/.gitignore && git commit -m x', 'head -1 /T/other/file | wc -l; git -C /T/other commit -m x');
  });
  it('refuses a line that sets a variable, which can be HOME or PATH', () => {
    noPush('HOME=/T/x; git -C /T/other push', 'printf -v HOME /T/x; git -C /T/other push', ': "${HOME:=/T/x}"; git -C /T/other push', 'echo ${HOME::=/T/x}; git -C /T/other push');
    allowed('echo "${HOME}"; git -C /T/other push', 'git -C /T/other commit -m "${MSG}"');
  });
});

describe('settings that send a call to another branch', () => {
  const lines = {
    push: ['push-on-protected', 'git -C /T/set push', 'git -C /T/set push origin', 'cd /T/set && git push -u origin feature'],
    pull: ['pull-merge-on-protected', 'git -C /T/set pull --rebase'],
    fetch: ['commit-on-protected', 'cd /T/set && git fetch && git commit -m x', 'git -C /T/set fetch; git -C /T/other fetch; git -C /T/other commit -m x'],
    rebase: ['rebase-on-protected', 'git -C /T/set rebase origin/main'],
  };
  const config = (...names) => dir('set', '.git', ...names);
  // With these settings in the repository the named calls are refused, and the
  // others and a commit stay allowed.
  function refuses(subs, ...settings) {
    const text = fs.readFileSync(config('config'), 'utf8');
    try {
      for (const setting of settings) git('-C', dir('set'), 'config', ...setting);
      allowed('git -C /T/set commit -m x');
      for (const [sub, [id, ...cmds]] of Object.entries(lines)) subs.includes(sub) ? refused(id, ...cmds) : allowed(...cmds);
    } finally {
      fs.writeFileSync(config('config'), text);
    }
  }
  before(() => {
    repo('feature', 'set');
    git('-C', dir('set'), 'remote', 'add', 'origin', 'https://example.com/set.git');
  });

  for (const [subs, ...setting] of [
    [['push'], 'remote.origin.mirror', 'true'],
    [['push'], 'remote.backup.push', 'refs/heads/feature:refs/heads/main'],
    [['push'], 'push.default', 'matching'],
    [['push'], 'push.default', 'upstream'],
    [['push'], 'push.default', 'tracking'],
    [['push'], 'push.pushOption', 'merge_request.auto_merge'],
    [['push'], 'push.recurseSubmodules', 'on-demand'],
    [['push', 'pull'], 'submodule.recurse', 'true'],
    [['pull', 'rebase'], 'rebase.updateRefs', 'yes'],
    [['pull', 'fetch'], '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'],
    [['pull', 'fetch'], '--add', 'remote.origin.fetch', 'topic:main'],
    [['pull', 'fetch'], 'submodule.sub.url', 'https://example.com/sub.git'],
  ]) it(`refuses ${subs.join(' and ')} with ${setting.join(' ')}`, () => refuses(subs, setting));

  for (const setting of [['push.default', 'simple'], ['push.default', 'current'], ['push.default', 'nothing'], ['push.autoSetupRemote', 'true'], ['push.recurseSubmodules', 'check'], ['remote.origin.mirror', 'false'], ['remote.origin.url', 'https://git.mirror.example.com/set.git'],
    ['remote.pushDefault', 'origin'], ['branch.feature.pushRemote', 'origin'], ['rebase.updateRefs', 'false'], ['submodule.recurse', 'false'], ['--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*']])
    it(`allows every call with ${setting.join(' ')}`, () => refuses([], setting));

  it('finds a setting of the user, in an included file or of one worktree', () => {
    fs.writeFileSync(dir('matching'), '[push]\n\tdefault = matching\n');
    const include = (header) => `[${header}]\n\tpath = matching\n`;
    try {
      process.env.GIT_CONFIG_GLOBAL = dir('user');
      for (const [subs, text] of [[['push'], '[push]\n\tdefault = matching\n'], [['push'], include('include')], [['push'], include(`includeIf "gitdir:${dir('set')}/"`)], [['push'], include('includeIf "onbranch:feature"')], [[], include(`includeIf "gitdir:${dir('other')}/"`)]]) {
        fs.writeFileSync(dir('user'), text);
        refuses(subs);
      }
    } finally {
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
    refuses(['push'], ['extensions.worktreeConfig', 'true'], ['--worktree', 'push.default', 'matching']);
  });
  it('finds a setting included for the symlinked name the shell has for a folder', () => {
    fs.symlinkSync(temp, dir('named'));
    fs.writeFileSync(dir('user'), `[includeIf "gitdir:${dir('named')}/"]\n\tpath = matching\n`);
    const pwd = process.env.PWD;
    try {
      process.env.GIT_CONFIG_GLOBAL = dir('user');
      allowed('cd /T/set && git push', 'cd ../set && git push');
      noPush('cd /T/named/set && git push', 'cd /T/set && git push && cd /T/named/set && git push');
      process.env.PWD = dir('named', 'main');
      noPush('cd ../set && git push');
    } finally {
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
      if (pwd === undefined) delete process.env.PWD; else process.env.PWD = pwd;
    }
  });
  it('refuses in a repository whose own config includes a file, which the line can change', () => {
    fs.writeFileSync(dir('set', '.shared'), '[alias]\n\tst = status\n');
    refuses(Object.keys(lines), ['include.path', '../.shared']);
    refuses(Object.keys(lines), ['includeIf.onbranch:feature.path', '../.shared']);
    refuses(Object.keys(lines), ['extensions.worktreeConfig', 'true'], ['--worktree', 'include.path', '../.shared']);
    fs.rmSync(config('config.worktree'));
  });
  it('refuses next to a fetch in a repository whose config is too long to read', () => {
    const text = fs.readFileSync(config('config'), 'utf8');
    fs.appendFileSync(config('config'), `${'#'.repeat(1 << 16)}\n[include]\n\tpath = ../.shared\n`);
    try { noCommit('git -C /T/set fetch; git -C /T/other commit -m x'); } finally { fs.writeFileSync(config('config'), text); }
  });
  it('refuses next to a fetch in a folder that is not certain', () =>
    noCommit('cd /T/set; git fetch; git -C /T/other commit -m x', 'git -C /T/nowhere fetch; git -C /T/other commit -m x'));
  it('refuses when the settings cannot be listed or are in the files of old git versions', () => {
    const text = fs.readFileSync(config('config'), 'utf8');
    fs.writeFileSync(config('config'), text + '[broken\n');
    try { refuses(Object.keys(lines)); } finally { fs.writeFileSync(config('config'), text); }
    for (const name of ['remotes', 'branches']) {
      fs.mkdirSync(config(name), { recursive: true });
      refuses([]);
      fs.writeFileSync(config(name, 'old'), 'https://example.com/old.git#main\n');
      try { refuses(Object.keys(lines)); } finally { fs.rmSync(config(name), { recursive: true }); }
    }
  });
  it('lists the settings of a line in two seconds or refuses it', () => {
    const { now } = Date;
    const names = Array.from({ length: 9 }, (_, i) => `set-${i}`);
    for (const name of names) fs.symlinkSync(dir('set'), dir(name));
    const line = names.map(name => `git -C /T/${name} fetch`).join('; ') + '; git -C /T/other commit -m x';
    try {
      let time = 0;
      Date.now = () => time;
      allowed(line);
      Date.now = () => (time += 300);
      noCommit(line);
    } finally {
      Date.now = now;
    }
  });
  it('reads a long setting in linear time', () => {
    const long = 'x.fetch='.repeat(25_000);
    fs.writeFileSync(dir('user'), `[remote "${long}"]\n\turl = ${long}\n\tfetch = ${long}\n`);
    try {
      process.env.GIT_CONFIG_GLOBAL = dir('user');
      const start = Date.now();
      allowed('cd /T/set && git fetch && git pull --rebase');
      assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
    }
  });
  it('runs none of the programs the settings name', () => {
    fs.writeFileSync(dir('program'), `#!/bin/sh\ntouch "${dir('ran')}"\n`, { mode: 0o755 });
    refuses([], ...['core.fsmonitor', 'core.pager', 'pager.config', 'core.sshCommand', 'core.editor', 'credential.helper', 'diff.external'].map(key => [key, dir('program')]), ['alias.config', '!' + dir('program')]);
    assert.strictEqual(fs.existsSync(dir('ran')), false);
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
    for (const name of ['trunk', 'feat/main', 'x/../main', '../heads/main', 'main\0x']) {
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
    // Files named objects and refs do not make it a repository, nor does a HEAD that links to a file.
    for (const name of ['objects', 'refs']) fs.writeFileSync(path.join(broken, name), '');
    noCommit('git -C /T/wt-main/broken commit -m x', 'cd /T/wt-main/broken && git commit -m x');
    for (const [file, folder] of [['objects', 'refs'], ['refs', 'objects']]) {
      for (const name of [file, folder]) fs.rmSync(path.join(broken, name), { recursive: true });
      fs.writeFileSync(path.join(broken, file), '');
      fs.mkdirSync(path.join(broken, folder));
      noCommit('git -C /T/wt-main/broken commit -m x');
    }
    fs.rmSync(path.join(broken, 'refs'));
    fs.mkdirSync(path.join(broken, 'refs'));
    fs.rmSync(path.join(broken, 'objects'), { recursive: true });
    fs.mkdirSync(path.join(broken, 'objects'));
    allowed('git -C /T/wt-main/broken commit -m x', 'git -C /T/wt-main/broken fetch; git -C /T/wt commit -m x');
    fs.renameSync(path.join(broken, 'HEAD'), path.join(broken, 'head-file'));
    fs.symlinkSync('head-file', path.join(broken, 'HEAD'));
    noCommit('git -C /T/wt-main/broken commit -m x');
    fs.rmSync(path.join(broken, 'HEAD'));
    fs.writeFileSync(path.join(broken, 'HEAD'), 'broken\n');
    noCommit('git -C /T/wt-main/broken fetch; git -C /T/wt commit -m x');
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
  it('refuses when the environment names a repository or a config file', () => {
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_REFERENCE_BACKEND', 'GIT_CONFIG']) {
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
  it('refuses where a stopped rebase of another branch can go on or be aborted', () => {
    repo('main', 'stopped');
    const at = (...args) => git('-C', dir('stopped'), ...args);
    const write = (text) => { fs.writeFileSync(dir('stopped', 'file'), text); at('add', 'file'); at('commit', '-q', '-m', text); };
    at('branch', 'feature');
    write('on main');
    at('checkout', '-q', '-b', 'up', 'feature');
    write('on up');
    for (const backend of ['--merge', '--apply']) {
      at('checkout', '-q', 'main');
      assert.throws(() => at('rebase', backend, 'up'));
      at('checkout', '-q', '-f', 'feature');
      noCommit('cd /T/stopped && git rebase --abort && git commit -m x', 'git -C /T/stopped rebase --abort; git -C /T/stopped commit -m x');
      refused('rebase-on-protected', 'git -C /T/stopped rebase --abort', 'git -C /T/stopped rebase --continue', 'git -C /T/stopped rebase --skip');
      at('rebase', '--quit');
      allowed('cd /T/stopped && git rebase --abort && git commit -m x', 'git -C /T/stopped rebase up; git -C /T/stopped rebase --abort');
    }
  });
  it('refuses in a loop, where a later cd or checkout comes before an earlier call', () =>
    noCommit('while git -C ../wt commit -m x; do cd ./sub && true; done', 'until cd ../wt && git commit -m x; do true; done'));
  it('refuses next to a command that can run git out of sight', () =>
    noCommit('cd /T/wt && make && git commit -m x', 'cd /T/wt && sh -c "cd /T/main" && git commit -m x', 'cd /T/wt && git commit -m "$(git -C /T/main commit -m y)"',
      'cd /T/wt && git commit -m x && git fetch --upload-pack="git -C /T/main commit -m y" origin', 'sudo git -C /T/wt commit -m x',
      ...['fetch', 'pull'].map(sub => `cd /T/wt && git commit -m x && git ${sub} --upload-pac="git -C /T/main commit -m y" origin`)));
  it('refuses a worktree the same line adds', () =>
    noCommit('git worktree add ../new -b feat/y && cd ../new && git commit -m x'));
});
