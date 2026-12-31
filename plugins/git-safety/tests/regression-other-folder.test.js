#!/usr/bin/env node
/**
 * Regression tests for git-safety: from a session on main, a line that is one
 * commit or push in another folder gets the verdict of that folder. Everything
 * is judged through the hook, in real repositories, and the allowed lines are
 * then run to show that main stays where it was.
 *
 * Run: node --test plugins/git-safety/tests/regression-other-folder.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '../../..');
const GUARD = path.join(ROOT, 'plugins/git-safety/git-safety.js');
const PACK = path.join(ROOT, 'plugins/guard-pack/guard-pack.js');
const PREFIX = 'git-safety-other-folder-';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
const dir = (...names) => path.join(temp, ...names);
const session = dir('session');
const marker = dir('MARKER');

// Built from scratch, so no start-up file, CDPATH or git setting of the machine reaches a test.
const env = {
  PATH: process.env.PATH, HOME: dir('home'), USERPROFILE: dir('home'), GIT_CONFIG_NOSYSTEM: '1', GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
};

function git(at, ...args) {
  const r = spawnSync('git', args, { cwd: at, env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function repo(name, branch) {
  git(temp, 'clone', '-q', dir('remote.git'), dir(name));
  if (branch !== 'main') git(dir(name), 'checkout', '-q', '-b', branch, 'origin/main');
  return dir(name);
}

before(() => {
  fs.mkdirSync(dir('home'));
  git(temp, 'init', '-q', '--bare', '-b', 'main', dir('remote.git'));
  git(temp, 'init', '-q', '-b', 'main', session);
  git(session, 'remote', 'add', 'origin', dir('remote.git'));
  git(session, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(session, 'push', '-q', '-u', 'origin', 'main');
  git(session, 'worktree', 'add', '-q', '-b', 'feat/x', dir('worktree'), 'origin/main');
  git(session, 'worktree', 'add', '-q', '-b', 'spaced', dir('with space'));
  git(session, 'worktree', 'add', '-q', '-b', 'inside', path.join(session, 'inside'));
  git(session, 'worktree', 'add', '-q', '--detach', dir('detached'));
  repo('other-feature', 'feat/x');
  repo('other-main', 'main');
  git(repo('other-master', 'main'), 'checkout', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo('other-case', 'main'), '.git', 'HEAD'), 'ref: refs/heads/MAIN\n');
  git(temp, 'init', '-q', '--bare', '-b', 'feat', dir('bare.git'));
  fs.mkdirSync(dir('plain'));
  // feat/alias is a symbolic ref to main, so a commit on it moves main.
  repo('symbolic', 'main');
  git(dir('symbolic'), 'symbolic-ref', 'refs/heads/feat/alias', 'refs/heads/main');
  git(dir('symbolic'), 'symbolic-ref', 'HEAD', 'refs/heads/feat/alias');
  fs.symlinkSync(dir('worktree'), path.join(session, 'link'));
  fs.symlinkSync(dir('other-main'), path.join(session, 'link-main'));
  // cd ../near from here is dir('near') by the link's name and dir('deep', 'near') by its target.
  fs.mkdirSync(dir('deep', 'place'), { recursive: true });
  git(dir('deep', 'place'), 'init', '-q', '-b', 'main');
  fs.symlinkSync(dir('deep', 'place'), dir('entry'));
  git(temp, 'init', '-q', '-b', 'main', dir('near'));
  git(temp, 'init', '-q', '-b', 'feat', dir('deep', 'near'));
});
after(() => {
  if (path.basename(temp).startsWith(PREFIX)) fs.rmSync(temp, { recursive: true, force: true });
});

// 'allow', or the rule id with the reason in `why`.
function judge(command, { cwd = session, script = GUARD, extra = {}, level } = {}) {
  const r = spawnSync(process.execPath, [script], {
    cwd: fs.existsSync(cwd) ? cwd : temp, encoding: 'utf8', env: { ...env, ...extra, ...(level ? { HOOK_SAFETY_LEVEL: level } : {}) },
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }),
  });
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  return out ? { id: /\[([\w-]+)\]/.exec(out.permissionDecisionReason)[1], why: out.permissionDecisionReason } : { id: 'allow', why: '' };
}
const allows = (command, options) => assert.strictEqual(judge(command, options).id, 'allow', command);
const refuses = (command, id, options) => {
  const got = judge(command, options);
  assert.strictEqual(got.id, id, command);
  return got.why;
};
const COMMIT = 'commit-on-protected';
const PUSH = 'push-on-protected';

const ALLOWED = () => [
  `cd ${dir('worktree')} && git commit --allow-empty -m x`,
  `git -C ${dir('worktree')} push -u origin feat/x`,
  `git -C ${dir('other-feature')} commit --allow-empty -m x`,
  'git -C ../worktree commit --allow-empty -m "fix: a thing (it\'s small); then b && c"',
  "git -C '../with space' commit --allow-empty -m 'x'",
  'cd "../with space" && git commit --allow-empty --message="a b" 2>&1',
  'cd ./inside && git commit --allow-empty -m x >/dev/null',
  'git -C inside commit --allow-empty -m x',
  'git -C link commit --allow-empty -m x',
  'git -C ../worktree push origin HEAD',
  'cd ../worktree && git push origin HEAD:refs/heads/feat/y',
  'git -C ../worktree push --force-with-lease origin feat/x',
  'git -C ../worktree push origin --delete feat/x',
];

describe('a commit or push in a folder on another branch', () => {
  it('is allowed as the whole line', () => { for (const c of ALLOWED()) allows(c); });
  it('is allowed by guard-pack too', () => { for (const c of ALLOWED().slice(0, 3)) allows(c, { script: PACK }); });
  it('is allowed from a session on master', () => allows('git -C ../worktree commit -m x', { cwd: dir('other-master') }));
  it('moves no protected branch when it runs', { skip: process.platform === 'win32' }, () => {
    const tips = () => [git(session, 'rev-parse', 'main'), git(dir('remote.git'), 'rev-parse', 'main'), git(dir('other-feature'), 'rev-parse', 'main')].join();
    const start = tips();
    for (const c of ALLOWED()) {
      const r = spawnSync('/bin/sh', ['-c', c], { cwd: session, env, encoding: 'utf8' });
      assert.strictEqual(r.status, 0, `${c}: ${r.stderr}`);
      assert.strictEqual(tips(), start, c);
    }
  });
});

describe('the verdict is the one of the folder', () => {
  it('refuses a folder on main or master and names that branch', () => {
    assert.match(refuses('git -C ../other-main commit -m x', COMMIT), /on main /);
    assert.match(refuses('cd ../other-main && git push origin feat/x', PUSH), /from main /);
    assert.match(refuses('git -C ../other-master commit -m x', COMMIT), /on master /);
    refuses('git -C link-main commit -m x', COMMIT);
    refuses('git -C . commit -m x', COMMIT);
  });
  it('refuses a push that names main or master', () => {
    refuses('git -C ../worktree push origin main', 'push-main');
    refuses('cd ../worktree && git push origin HEAD:main', 'push-main');
    refuses('git -C ../worktree push origin feat/x:refs/heads/master', 'push-master');
    refuses('git -C ../worktree push origin "HEAD:main"', 'push-main');
    refuses('git -C ../worktree push origin HEAD:Main', PUSH);
  });
  it('refuses a force-push at strict only', () => {
    allows('git -C ../worktree push --force origin feat/x');
    refuses('git -C ../worktree push --force origin feat/x', 'force-push', { level: 'strict' });
    refuses('git -C ../worktree push origin +feat/x', 'force-push', { level: 'strict' });
  });
  it('keeps the refusal when the branch there is in doubt', () => {
    for (const f of ['../missing', '../plain', '../detached', '../bare.git', '../other-case', '../symbolic', '..']) {
      refuses(`git -C ${f} commit -m x`, COMMIT);
      refuses(`cd ${f} && git commit -m x`, COMMIT);
    }
  });
  it('keeps the refusal in a repository with another ref format', (t) => {
    const made = spawnSync('git', ['init', '-q', '-b', 'main', '--ref-format=reftable', dir('reftable')], { env, encoding: 'utf8' });
    if (made.status !== 0) return t.skip('this git has no reftable');
    refuses('git -C ../reftable commit -m x', COMMIT);
  });
  it('keeps the refusal when the session branch cannot be read', () =>
    refuses(`git -C ${dir('worktree')} commit -m x`, COMMIT, { cwd: dir('missing') }));
});

describe('any other line keeps the refusal', () => {
  it('a second command, before or after', () => {
    for (const c of [
      'git -C ../worktree commit -m x && git commit -m y', 'git -C ../worktree commit -m x; git commit -m y', 'git -C ../worktree commit -m x || git commit -m y',
      'git -C ../worktree commit -m x & git commit -m y', 'git -C ../worktree commit -m x\ngit commit -m y', 'git -C ../worktree commit -m x | git commit -F -',
      'git restore -- link && git -C link commit -m x', 'rm link; git -C link commit -m x', 'cd ../worktree && cd ../session && git commit -m x',
      'cd ../worktree && git add -A && git commit -m x', 'cd ../worktree; git commit -m x', 'cd ../worktree || git commit -m x', 'cd ../worktree & git commit -m x',
      'cd ../worktree\ngit commit -m x', '(cd ../worktree) && git commit -m x', '(git -C ../worktree commit -m x)', '{ git -C ../worktree commit -m x; }',
      'git worktree add ../new -b feat/y && cd ../new && git commit -m x', 'cd ../worktree && git -C ../session commit -m x', 'pushd ../worktree && git commit -m x',
    ]) refuses(c, COMMIT);
  });
  it('a word the shell rewrites', () => {
    for (const c of [
      'git -C $D commit -m x', 'git -C "$D" commit -m x', 'git -C "${D:-../worktree}" commit -m x', 'git -C $(echo ../worktree) commit -m x', 'git -C `echo ../worktree` commit -m x',
      'git -C ../work* commit -m x', 'git -C ../{worktree,x} commit -m x', 'git -C ~/worktree commit -m x', 'git -C ../work\\tree commit -m x', "git -C $'../worktree' commit -m x",
      "git -C '../work''tree' commit -m x", 'git -C ../worktree commit -m "$(git commit -m y)"', 'git -C ../worktree commit -m "a\nb"', "git -C ../worktree commit -F - <<'EOF'\nx\nEOF",
      'git -C ../worktree commit -m x > out', 'git -C ../worktree commit -F < in', 'git -C ../worktree commit -m x # y', 'git -C ../worktree commit -m =git', 'git -C ../worktree commit -m "x',
    ]) refuses(c, COMMIT);
  });
  it('another option, assignment or program in front', () => {
    for (const c of [
      'git -C ../worktree -C ../session commit -m x', 'git --git-dir=.git -C ../worktree commit -m x', 'git -C ../worktree --git-dir=../session/.git commit -m x', 'git -C ../worktree --work-tree . commit -m x',
      'git -C ../worktree -c core.x=y commit -m x', 'git -c core.x=y -C ../worktree commit -m x', 'git -C ../worktree --namespace=n commit -m x', 'git -C ../worktree --no-pager commit -m x', 'git -C "" commit -m x',
      'GIT_DIR=.git git -C ../worktree commit -m x', 'cd ../worktree && GIT_DIR=../session/.git git commit -m x', 'env git -C ../worktree commit -m x', 'command git -C ../worktree commit -m x', 'sh -c "git -C ../worktree commit -m x"',
    ]) refuses(c, COMMIT);
    refuses('git -C ../worktree commit -m x', COMMIT, { extra: { GIT_DIR: path.join(session, '.git') } });
  });
  it('a cd whose folder the guard cannot be sure of', () => {
    for (const c of ['cd inside && git commit -m x', 'cd - && git commit -m x', 'cd -P ../worktree && git commit -m x', 'cd -- ../worktree && git commit -m x', 'cd ../worktree x && git commit -m x', 'cd && git commit -m x', 'cd +1 && git commit -m x'])
      refuses(c, COMMIT);
    // After the link, .. is the session folder to cd and the folder of the worktree to git -C.
    refuses('git -C link/../other-feature commit -m x', COMMIT);
    refuses('cd ./link/../other-feature && git commit -m x', COMMIT);
  });
  it('a relative cd from a session folder the shell came to through a link', { skip: process.platform === 'win32' }, () => {
    const from = { cwd: dir('deep', 'place') };
    allows('cd ../near && git commit -m x', from);
    refuses('cd ../near && git commit -m x', COMMIT, { ...from, extra: { PWD: dir('entry') } });
    // The shell itself: with that PWD, cd ../near is the repository on main.
    const r = spawnSync('/bin/sh', ['-c', 'cd ../near && git branch --show-current'], { ...from, env: { ...env, PWD: dir('entry') }, encoding: 'utf8' });
    assert.strictEqual(r.stdout.trim(), 'main', r.stderr);
  });
  it('another subcommand', () => {
    for (const [sub, id] of [['reset --hard HEAD~1', 'reset-on-protected'], ['merge other', 'merge-on-protected'], ['rebase other', 'rebase-on-protected'], ['cherry-pick abc', 'cherry-pick-on-protected'], ['revert HEAD', 'revert-on-protected'], ['am x.patch', 'am-on-protected'], ['pull --rebase', 'pull-merge-on-protected']]) {
      refuses(`git -C ../worktree ${sub}`, id);
      refuses(`cd ../worktree && git ${sub}`, id);
    }
  });
});

describe('a push that may update another branch', () => {
  it('is refused for its words, with the reason', () => {
    for (const w of ['--all', '--all origin', '--branches origin', '--mirror origin', '--prune origin', '--al origin', 'origin :', 'origin +:', 'origin other', 'origin tag v1', 'origin "refs/heads/*:refs/heads/*"', 'origin main-worktree/HEAD',
      'origin feat/x:HEAD', 'origin HEAD:refs/heads/main/', '-d origin HEAD', '--delete origin HEAD', '--repo=origin', '--repo origin', '-o x origin', '--receive-pack=x origin', '--exec x origin', '--recurse-submodules=on-demand origin', '-- origin feat/x'])
      assert.match(refuses(`git -C ../worktree push ${w}`, PUSH), /folder on feat\/x, but its words/, w);
  });
  it('is refused for the configuration there, with the reason', () => {
    const cases = [['push.default', 'upstream'], ['push.default', 'tracking'], ['push.default', 'matching'], ['remote.origin.push', 'refs/heads/feat/x:refs/heads/main'], ['remote.origin.mirror', 'true'], ['push.recurseSubmodules', 'on-demand'], ['submodule.recurse', 'true']];
    const at = repo('configured', 'feat/x');
    for (const c of ['git -C ../configured push', 'git -C ../configured push -u origin feat/x']) allows(c);
    for (const [key, value] of cases) {
      git(at, 'config', key, value);
      for (const c of ['git -C ../configured push', 'git -C ../configured push -u origin feat/x', 'cd ../configured && git push origin HEAD'])
        assert.match(refuses(c, PUSH), /git configuration there/, `${key}=${value}: ${c}`);
      allows('git -C ../configured commit -m x');
      git(at, 'config', '--unset', key);
    }
    for (const value of ['simple', 'current', 'nothing']) { git(at, 'config', 'push.default', value); allows('git -C ../configured push -u origin feat/x'); }
    fs.mkdirSync(path.join(at, '.git', 'remotes'), { recursive: true });
    fs.writeFileSync(path.join(at, '.git', 'remotes', 'old'), `URL: ${dir('remote.git')}\nPush: refs/heads/feat/x:refs/heads/main\n`);
    refuses('git -C ../configured push old feat/x', PUSH);
  });
});

describe('on Codex', () => {
  const codex = (args, command) => spawnSync(process.execPath, args, { cwd: session, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: session }) });
  for (const [name, args] of [['git-safety', [path.join(ROOT, 'plugins/git-safety/codex.js')]], ['guard-pack', [PACK, '--host', 'codex']]]) {
    it(`${name} allows a folder given by its full path and refuses a relative one`, () => {
      for (const c of [`git -C ${dir('worktree')} commit -m x`, `cd ${dir('worktree')} && git push -u origin feat/x`]) assert.strictEqual(codex(args, c).status, 0, c);
      for (const c of ['git -C ../worktree commit -m x', 'cd ../worktree && git commit -m x']) {
        const r = codex(args, c);
        assert.strictEqual(r.status, 2, c);
        assert.match(r.stderr, /commit-on-protected/);
      }
    });
  }
});

describe('what the guard runs in the folder', () => {
  it('starts no program the repository configuration names', { skip: process.platform === 'win32' }, () => {
    const at = repo('trapped', 'feat/x');
    const trap = dir('trap.sh');
    fs.writeFileSync(trap, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n`, { mode: 0o755 });
    fs.mkdirSync(dir('hooks'));
    for (const h of ['pre-commit', 'pre-push', 'reference-transaction', 'post-index-change']) { fs.copyFileSync(trap, dir('hooks', h)); fs.chmodSync(dir('hooks', h), 0o755); }
    for (const [key, value] of [['core.fsmonitor', trap], ['core.hooksPath', dir('hooks')], ['core.pager', trap], ['pager.branch', trap], ['pager.config', trap], ['core.editor', trap], ['core.sshCommand', trap], ['alias.branch', `!${trap}`], ['alias.config', `!${trap}`], ['credential.helper', `!${trap}`]])
      git(at, 'config', key, value);
    spawnSync('git', ['status'], { cwd: at, env });
    assert.ok(fs.existsSync(marker), 'the trap did not fire for git status');
    fs.rmSync(marker);
    allows('git -C ../trapped commit -m x');
    allows('cd ../trapped && git push -u origin feat/x');
    assert.ok(!fs.existsSync(marker), 'a program named by the repository configuration ran');
  });
});
