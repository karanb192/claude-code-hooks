#!/usr/bin/env node
/**
 * Regression tests for git-safety: on main, a commit whose message is a quoted
 * heredoc is allowed after a switch to a branch the same line creates, and
 * nothing else about the line is taken on trust.
 *
 * Run: node --test plugins/git-safety/tests/regression-heredoc-commit.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

delete process.env.HOOK_SAFETY_LEVEL;

const GUARDS = {
  'git-safety': path.join(__dirname, '../git-safety.js'),
  'guard-pack': path.join(__dirname, '../../guard-pack/guard-pack.js'),
};
const { checkCommand } = require('../git-safety.js');

const inCat = (message, open = "'EOF'") => `"$(cat <<${open}\n${message}\nEOF\n)"`;
const onStdin = (message, rest = '') => `-F - <<'EOF'${rest}\n${message}\nEOF`;
const NEW = 'git checkout -b new && ';

const allowed = (cmd) => {
  for (const branch of ['main', 'master']) for (const level of ['high', 'strict']) {
    assert.strictEqual(checkCommand(cmd, branch, level).blocked, false, `${branch} ${level}: ${cmd}`);
  }
};
const refused = (cmd, id = 'commit-on-protected') => {
  for (const branch of ['main', 'master']) for (const level of ['high', 'strict']) {
    const r = checkCommand(cmd, branch, level);
    assert.strictEqual(r.blocked && r.pattern.id, id, `${branch} ${level}: ${cmd}`);
  }
};

describe('allowed on main: a new branch, then a heredoc commit', () => {
  it('takes the message from cat or from standard input', () => {
    allowed(`${NEW}git commit -m ${inCat('Add a thing')}`);
    allowed(`git switch -c new && git commit ${onStdin('Add a thing')}`);
    allowed(`git switch --create new && git commit -m ${inCat('Add a thing', '"EOF"')}\n`);
    allowed(`git checkout -b fix/a-1 origin/main && git commit -q -s -m ${inCat('Add a thing')}`);
    allowed(`${NEW}git commit -am ${inCat('Add a thing')}`);
  });
  it('with cd first and git add, git status or git log around it', () => {
    allowed(`cd app && git checkout -b new && git add -A && git commit -m ${inCat('Add a thing')} && git status`);
    allowed(`git add src/a.js && \\\n  git switch -c new &&\n  git commit ${onStdin('Add a thing', ' && git log --oneline -1')}`);
  });
  it('whatever the message says, when it is clearly text', () => {
    for (const m of ['fix(api): run git push origin main (#12)', "Don't git commit on main", 'Rename `a()` to `b()` (the `c` flag)', 'Say "no" (see "why")', '- one\n- two (a\n  b)']) {
      allowed(`${NEW}git commit -m ${inCat(m)}`);
      allowed(`${NEW}git commit ${onStdin(m)}`);
    }
    allowed(`${NEW}git commit ${onStdin('Cost: $(price) and ) or `x`')}`);
  });
});

describe('still refused on main', () => {
  it('a heredoc commit with no new branch before it', () => {
    refused(`git commit -m ${inCat('x')}`);
    refused(`git commit ${onStdin('x')}`);
    refused(`git commit -m ${inCat('x')} && git checkout -b new`);
    for (const s of ['git checkout -b main', 'git switch -c Master', 'git checkout -b $B', 'git checkout -b "new"', 'git checkout main', 'git switch -', 'git switch -C new', 'git branch new', 'git -C ../o checkout -b new', 'env git checkout -b new', 'X=1 git checkout -b new', '! git checkout -b new']) refused(`${s} && git commit -m ${inCat('x')}`);
  });
  it('a switch the commit does not depend on', () => {
    for (const sep of ['; ', '\n', ' || ', ' | ', ' & ']) refused(`git checkout -b new${sep}git commit -m ${inCat('x')}`);
  });
  it('a substitution that runs anything but cat on the heredoc', () => {
    refused('git checkout -b fix && git commit -m "$(git checkout main)"');
    refused(`${NEW}git commit -m "$(git checkout main; cat <<'EOF'\nx\nEOF\n)"`);
    refused(`${NEW}git commit -m "$(cat <<'EOF'\nx\nEOF\ngit checkout main)"`);
    refused(`${NEW}git commit -m "$(cat <<'EOF' | sh\ngit checkout main\nEOF\n)"`);
    refused(`${NEW}git commit -m "$(cat f <<'EOF'\nx\nEOF\n)"`);
    refused(`${NEW}git commit -m ${inCat('x')} -m "$(git checkout main)"`);
  });
  it('a heredoc whose text the shell expands', () => {
    refused(`${NEW}git commit -m ${inCat('$(git checkout main)', 'EOF')}`);
    refused(`${NEW}git commit -F - <<EOF\n\`git checkout main\`\nEOF`);
  });
  it('a message in cat that is not clearly text: $, unpaired brackets with quotes, an early delimiter', () => {
    for (const m of ['Costs $5', 'a "b" c) d', "' ( ' ) `a`", '\\( a ) "b"', '# (a\nb) "c"', '(a `b(` c) ) `d`', '(a "b` c`)', 'x\nEOF) y']) refused(`${NEW}git commit -m ${inCat(m)}`);
  });
  it('anything else on the line', () => {
    refused(`git checkout -b new && git checkout main && git commit -m ${inCat('x')}`);
    refused(`${NEW}cd ../other && git commit -m ${inCat('x')}`);
    refused(`${NEW}make && git commit -m ${inCat('x')}`);
    refused(`${NEW}git add $(git checkout main) && git commit -m ${inCat('x')}`);
    refused(`${NEW}git commit -m ${inCat('x')} > out`);
    refused(`${NEW}git commit -m ${inCat('x')} && git checkout main && git commit -m y`);
    refused(`${NEW}git commit ${onStdin('x')}\ngit checkout main\ngit commit -m y`);
    refused(`${NEW}git commit -m ${inCat('x')}`.replace(/\n/g, '\r\n'));
  });
  it('a push on the same line', () => {
    refused(`${NEW}git commit -m ${inCat('x')} && git push -u origin new`);
    refused(`${NEW}git commit -m ${inCat('x')} && git push origin main`, 'push-main');
  });
  it('the plain lines from before', () => {
    refused('git checkout -b new ; git checkout main && git commit -m x');
    refused('git commit -m x');
  });
});

describe('through the hook, in a repository on main', () => {
  let repo;
  before(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-heredoc-'));
    assert.strictEqual(spawnSync('git', ['init', '-q', '-b', 'main', repo]).status, 0);
  });
  after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const hook = (script, command) => {
    const r = spawnSync('node', [script], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo }), encoding: 'utf8' });
    return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecisionReason || 'allowed';
  };
  for (const [name, script] of Object.entries(GUARDS)) {
    it(name, () => {
      assert.strictEqual(hook(script, `${NEW}git commit -m ${inCat('Add a thing')}`), 'allowed');
      assert.strictEqual(hook(script, `git switch -c new && git commit ${onStdin('Add a thing')}`), 'allowed');
      assert.match(hook(script, `git commit -m ${inCat('Add a thing')}`), /commit-on-protected/);
      assert.match(hook(script, 'git checkout -b fix && git commit -m "$(git checkout main)"'), /commit-on-protected/);
    });
  }
});
