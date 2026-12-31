#!/usr/bin/env node
/**
 * Regression tests for git-safety: cherry-pick, revert, am and a merging or
 * rebasing pull write commits on a protected branch, like commit and merge.
 * Calls that end a merge or a rebase, and merge-base, merge-tree and
 * commit-graph, do not.
 *
 * Run: node --test plugins/git-safety/tests/regression-commit-creating.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

delete process.env.HOOK_SAFETY_LEVEL;

const { checkCommand } = require('../git-safety.js');

function shouldBlock(cmd, expectedId, branch = 'main') {
  const result = checkCommand(cmd, branch, 'high');
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but was ALLOWED: ${cmd}`);
  assert.strictEqual(result.pattern.id, expectedId, `Expected pattern '${expectedId}' but got '${result.pattern.id}'`);
  assert.ok(result.reason.includes('main'), result.reason);
}

function shouldAllow(cmd, branch = 'main') {
  const result = checkCommand(cmd, branch, 'high');
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but was BLOCKED by '${result.pattern?.id}': ${cmd}`);
}

describe('commit-creating calls on main', () => {
  it('blocks the recorded inputs', () => {
    shouldBlock('git cherry-pick abc123', 'cherry-pick-on-protected');
    shouldBlock('git revert HEAD', 'revert-on-protected');
    shouldBlock('git am fix.patch', 'am-on-protected');
  });
  it('blocks nearby spellings', () => {
    for (const c of ['git -C . cherry-pick abc', 'git cherry-pick -x abc', 'git cherry-pick -m 1 abc', 'git cherry-pick --continue', '/usr/bin/git cherry-pick abc', 'sh -c "git cherry-pick abc"'])
      shouldBlock(c, 'cherry-pick-on-protected');
    for (const c of ['git revert --no-edit HEAD', 'git -C . revert HEAD~2']) shouldBlock(c, 'revert-on-protected');
    for (const c of ['git am -3 fix.patch', 'git am --skip', 'git am < fix.patch']) shouldBlock(c, 'am-on-protected');
  });
  it('blocks after a switch to main earlier in the line', () =>
    shouldBlock('git checkout main && git cherry-pick abc', 'cherry-pick-on-protected', 'feature'));
});

describe('calls that write no commit', () => {
  it('allows -n/--no-commit, which only stages the change, and --abort/--quit', () => {
    for (const c of ['git cherry-pick -n abc', 'git cherry-pick --no-commit abc', 'git revert -n HEAD', 'git cherry-pick --abort', 'git revert --quit', 'git am --abort', 'git am --show-current-patch'])
      shouldAllow(c);
  });
  it('keeps -n refused when it is an option value, follows an unknown long option or the line cannot be read exactly', () => {
    for (const c of ['git cherry-pick -m -n abc', 'git cherry-pick -X -n abc', 'git cherry-pick --main -n abc', 'git cherry-pick -n $REV', 'env git cherry-pick abc; git cherry-pick -n def'])
      shouldBlock(c, 'cherry-pick-on-protected');
  });
});

describe('ending a merge or a rebase on main', () => {
  it('allows git merge --abort and --quit and git rebase --quit, which leave main where it is', () => {
    for (const c of ['git merge --abort', 'git merge --quit', 'git rebase --quit', 'git -C . merge --abort', 'git pull || git merge --abort', 'git merge --abort 2>&1 | tail -3', 'git merge --abort && git status'])
      shouldAllow(c);
    shouldAllow('git checkout main && git merge --abort', 'feature');
  });
  it('keeps every other merge refused', () => {
    for (const c of ['git merge feat/x', 'git merge --continue', 'git merge --abort && git merge feat/x', 'git merge feat/x || git merge --abort', 'git merge --abort feat/x', 'git merge --no-abort feat/x', 'git merge -m --abort feat/x', 'git merge --abort$X', 'git merge $ARGS --abort', 'sudo git merge --abort', 'echo feat/x | xargs git merge --abort'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('git merge --abort; git commit -m x', 'commit-on-protected');
    shouldBlock('git merge --abort && git reset --hard HEAD~1', 'reset-on-protected');
  });
  it('keeps every other rebase refused, and --abort, which can move main back when main is checked out', () => {
    for (const c of ['git rebase feat/x', 'git rebase --continue', 'git rebase --skip', 'git rebase --quit && git rebase feat/x', 'git rebase --quit feat/x', 'git rebase -x --quit feat/x', 'git rebase --abort'])
      shouldBlock(c, 'rebase-on-protected');
    shouldBlock('git checkout main && git rebase --abort', 'rebase-on-protected', 'feature');
  });
  it('allows them after a switch to another branch, also when the line names merge or rebase again', () => {
    for (const c of ['git switch feat && git merge --abort', 'git switch fix/merge && git merge --abort', 'git checkout -b fix/merge && git merge --abort', 'git switch feat && git merge --quit && echo merge stopped', 'git switch feat && git merge --abort && git commit -m "drop merge"', 'git switch feat && git merge --abort && git add src/merge.js', 'git switch feat && git merge --abort && git merge main', 'git switch -c fix/rebase && git rebase --quit'])
      shouldAllow(c);
  });
  it('keeps a merge or rebase of main refused next to them, whatever the switch', () => {
    for (const c of ['git switch feat; git merge --abort; git merge main', 'git switch feat && git merge --abort && git switch main && git merge feat', 'git merge feat && git switch fix/merge && git merge --abort'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('git switch fix/rebase && git rebase --quit && git switch main && git rebase feat', 'rebase-on-protected');
    shouldBlock('git switch main && git merge --abort && git merge feat', 'merge-on-protected', 'feature');
  });
});

describe('commands whose names only start with merge or commit', () => {
  it('allows merge-base, merge-tree and commit-graph on main', () => {
    for (const c of ['git merge-base main HEAD', 'git diff $(git merge-base main HEAD)', 'git diff $(git -C . merge-base main HEAD)', 'git merge-tree --write-tree a b', 'git commit-graph write'])
      shouldAllow(c);
  });
  it('still reads a merge or a commit next to them', () => {
    for (const c of ['git merge-base main HEAD && git merge feat/x', 'git merge $(git merge-base a b)', 'git merge-tree a b; git merge feat/x', 'git merge -base'])
      shouldBlock(c, 'merge-on-protected');
    for (const c of ['git commit --amend', 'git merge-base main HEAD; git commit -m x', 'git commit-graph write && git commit -m x', 'git commit -graph'])
      shouldBlock(c, 'commit-on-protected');
    shouldBlock('git reset --soft $(git merge-base main HEAD)', 'reset-on-protected');
  });
  it('keeps commit-tree, whose commit git update-ref can put on main, and names it does not know', () => {
    shouldBlock("git update-ref refs/heads/main $(git commit-tree 'HEAD^{tree}' -p HEAD -m x)", 'commit-on-protected');
    shouldBlock('git commit-graph-all', 'commit-on-protected');
    shouldBlock('git merge-base-into feat/x', 'merge-on-protected');
  });
  it('keeps a name that only starts like one of them', () => {
    for (const c of ['git merge-base.local topic', 'git merge-tree.x a b', 'git merge-base$MODE topic', 'git merge-base"$MODE" topic', 'git merge-base<(:) topic', 'git merge-tree>(:) a b', 'git merge-base\u00a0topic', 'git merge-base\rtopic', 'git merge-base{,x} topic', 'git merge-base(N) topic'])
      shouldBlock(c, 'merge-on-protected');
    for (const c of ['git commit-graph.local', 'git commit-graph$X write', 'git commit-graph<(:) write', 'git commit-graph\u00a0write'])
      shouldBlock(c, 'commit-on-protected');
  });
  it('allows them before a pipe, a list operator or the end of a group', () => {
    for (const c of ['git merge-base main HEAD|cat', 'git merge-base main HEAD;git status', '(git merge-base main HEAD)', 'git merge-base\tmain HEAD', 'git commit-graph write&&git status', 'echo $(git merge-base)'])
      shouldAllow(c);
  });
  it('judges a line with a quote, a backslash, a redirect to a file, a brace or a comment as before', () => {
    for (const c of ['git merge "--abort"', "git merge '--quit'", 'git merge --abort > out.txt', 'git merge --abort # done', 'git merge --abort && echo "aborted"', 'git "merge-base" main HEAD', 'git "merge-base"<(:) topic', 'git merge-"base"<(:) topic', 'git diff "$(git merge-base main HEAD)"', 'git merge-base main HEAD > base.txt', 'git merge-base main HEAD \\\n && true', 'git merge-base {a,b}'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('git rebase "--quit"', 'rebase-on-protected');
    shouldBlock('git "commit-graph" write', 'commit-on-protected');
    shouldBlock('git commit-graph write # x', 'commit-on-protected');
  });
  it('judges a line with a variable as before, since the variable can hold another command name', () => {
    for (const c of ['op=merge; (op=merge-base); git $op topic', 'git merge-base main $BRANCH', 'git merge --abort; echo $?', 'for b in a b; do git merge-base main $b; done'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('op=commit; false && op=commit-graph; git $op -m test', 'commit-on-protected');
    shouldBlock('git commit-graph write $OPTS', 'commit-on-protected');
    shouldBlock('git rebase --quit; echo $?', 'rebase-on-protected');
  });
  it('keeps a line where the name is only text that another command can change', () => {
    for (const c of ['$(echo git merge-base | cut -d- -f1) topic', 'echo git merge-base topic | cut -d- -f1 | sh', 'echo git merge-tree a b | sh', 'xargs git merge-base', 'eval git merge-base a b'])
      shouldBlock(c, 'merge-on-protected');
    for (const c of ['$(echo git commit-graph | cut -d- -f1) -m test', 'echo git commit-graph write | sh'])
      shouldBlock(c, 'commit-on-protected');
  });
  it('keeps a line with a command it does not know, which could run a merge unseen', () => {
    for (const c of ['git merge-base a b; git $(echo mer)ge topic', 'git -C $(echo . merge -m) merge-base topic', 'git merge-base a b; make', 'git merge-base a b | sh', 'git merge-base a b; git lg', 'git -c alias.x=merge merge-base a b', 'GIT_DIR=x git merge-base a b', 'git merge --abort; npm test', 'echo mer,ge topic | tr -d , | xargs git; git merge-base a b'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('git -C $(echo . commit -m) commit-graph', 'commit-on-protected');
    shouldBlock('git commit-graph write; ./release.sh', 'commit-on-protected');
    shouldBlock('git rebase --quit; make', 'rebase-on-protected');
  });
  it('keeps a line with arithmetic or with a bracket glued to a word', () => {
    for (const c of ['git merge-base main HEAD; echo $((1 + $(make)))', 'git merge-base main HEAD; ((x = $(make)))', 'git merge-base main HEAD; f() make', 'git merge-base main HEAD; ls x(e:make:)', 'git merge-base(N) main HEAD', 'git merge --abort; echo $((1+1))'])
      shouldBlock(c, 'merge-on-protected');
    shouldBlock('git commit-graph write; echo $(($(make)))', 'commit-on-protected');
  });
  it('allows them next to commands that run nothing and to other plain git calls', () => {
    for (const c of ['cd app && git merge --abort', 'git merge --abort && git status', 'git merge --abort; git stash pop', 'git merge-base --is-ancestor a b && echo yes', 'git log $(git merge-base main HEAD)..HEAD --oneline | head -5', 'git fetch && git merge-base main HEAD', 'git -C . --no-pager merge-base a b | cat'])
      shouldAllow(c);
  });
  it('still allows them with a quiet redirect', () => {
    for (const c of ['git merge --abort 2>&1 | tail -3', 'git merge --abort 2>/dev/null', 'git merge-base main HEAD 2>/dev/null', 'git rebase --quit >/dev/null 2>&1', 'git commit-graph write 2>&1'])
      shouldAllow(c);
  });
  it('keeps another merge or rebase command refused next to a call that ends one', () => {
    for (const c of ['git merge --quit; git merge-base-into feat/x', 'git merge --quit; git merge-file a b c', 'git merge --abort && git merge-ours x', 'git merge-file a b c && git merge --abort'])
      shouldBlock(c, 'merge-on-protected');
    for (const c of ['git rebase --quit; git rebase-onto topic', 'git rebase-onto topic && git rebase --quit'])
      shouldBlock(c, 'rebase-on-protected');
  });
});

describe('git pull on main', () => {
  it('blocks a pull that merges another branch or rebases', () => {
    for (const c of ['git pull --no-ff', 'git pull --rebase', 'git pull -r', 'git pull --rebase=merges', 'git pull origin other-branch', 'git pull origin feature:main', 'git pull --ff-only origin feature'])
      shouldBlock(c, 'pull-merge-on-protected');
  });
  it('allows a plain pull of the branch itself', () => {
    for (const c of ['git pull', 'git pull origin main', 'git pull --ff-only', 'git pull -q', 'git pull --no-rebase', 'git pull --rebase=false', 'git pull --depth 1 origin main'])
      shouldAllow(c);
  });
  it('blocks a pull whose branch or options are known only when the shell runs', () => {
    for (const c of ['git pull origin "$BRANCH"', 'git pull origin $BRANCH', 'git pull origin $(git rev-parse --abbrev-ref @{u})', 'git pull origin `cat branch`', 'git pull origin feat*', 'git pull origin {main,feature}', 'git pull $ARGS', 'git pull "$REMOTE" main'])
      shouldBlock(c, 'pull-merge-on-protected');
  });
});

describe('pull forms read exactly', () => {
  it('blocks a wrapped git, whose call the guard cannot clear', () => {
    for (const c of ['env git pull --rebase', 'env GIT_TRACE=1 git pull origin feature']) shouldBlock(c, 'pull-merge-on-protected');
    shouldBlock('sudo git cherry-pick abc', 'cherry-pick-on-protected');
    shouldBlock('nice git am fix.patch', 'am-on-protected');
  });
  it('a flag with an optional attached value does not take the remote as its value', () => {
    for (const c of ['git pull --recurse-submodules origin feature', 'git pull --gpg-sign origin feature']) shouldBlock(c, 'pull-merge-on-protected');
  });
  it('compares the pulled branch with the branch the pull lands on', () => {
    for (const c of ['git pull origin master', 'git pull origin HEAD']) shouldBlock(c, 'pull-merge-on-protected');
    shouldAllow('git pull origin main:main');
    shouldBlock('git checkout main && git pull origin feature', 'pull-merge-on-protected', 'feature');
    shouldAllow('git pull origin feature', 'feature');
  });
  it('allows modes that write nothing', () => {
    for (const c of ['git pull --dry-run', 'git pull --dry-run origin feature', 'git revert --no-commit --no-edit HEAD', 'git cherry-pick -n --signoff abc', 'git am --show-current-patch=diff'])
      shouldAllow(c);
  });
});

describe('only a plain git call moves the branch', () => {
  it('words handed to another program do not leave main', () => {
    for (const c of ['git switch main && logger git switch scratch && git commit -m x', 'git switch main && echo git switch scratch && git commit -m x', 'git switch main && ./git switch scratch && git commit -m x'])
      shouldBlock(c, 'commit-on-protected', 'feature');
  });
  it('a wrapped switch does not leave main either', () => {
    for (const c of ['git switch main && env git switch scratch && git commit -m x', 'git switch main && sudo git switch scratch && git commit -m x'])
      shouldBlock(c, 'commit-on-protected', 'feature');
    shouldBlock('env git switch -c fix && git commit -m x', 'commit-on-protected');
  });
  it('words handed to another program do not move a feature session onto main', () => {
    for (const c of ['logger git switch main; git commit -m x', 'logger "git switch main" && git commit -m x'])
      shouldAllow(c, 'feature');
  });
});

describe('a pull judged on the branch it reaches', () => {
  it('allows a same-branch pull after a certain switch to master', () => shouldAllow('git switch master && git pull origin master'));
  it('blocks it when the switch may not have run, or the source differs', () => {
    for (const c of ['git switch master; git pull origin master', 'git switch master && git pull origin feature'])
      shouldBlock(c, 'pull-merge-on-protected');
  });
});

describe('controls', () => {
  it('allows the same calls on a feature branch', () => {
    for (const c of ['git cherry-pick abc123', 'git revert HEAD', 'git am fix.patch', 'git pull --rebase', 'git pull origin other-branch'])
      shouldAllow(c, 'feature');
  });
  it('allows them on main after a certain switch to a new branch', () => {
    for (const c of ['git checkout -b fix && git cherry-pick x', 'git switch -c fix && git revert HEAD', 'git checkout -b fix && git pull origin feature', 'git checkout -b fix && git am fix.patch && git commit -m x'])
      shouldAllow(c);
  });
  it('keeps commit and merge refused on main', () => {
    shouldBlock('git commit -m x', 'commit-on-protected');
    shouldBlock('git merge topic', 'merge-on-protected');
  });
});
