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

// What cat may carry inside "$( )", and messages for standard input only.
const PLAIN = ['Add a thing', 'fix: run git push origin main, see #12', 'feat!: a & b; 50% [skip ci] a=b *x* what?', '- one\n- two\n\nCo-Authored-By: A B <a@b.example>', '# title\n  EO F, x EOF'];
const OTHER = ["Don't", 'Say "no"', 'Use `a`', 'fix(api): a', 'Costs $5', 'a \\ b', 'a\\\nb', 'a << b', 'a | b', '{a,b}', 'a\tb', 'caf\u00e9'];
const hint = (flag) => `. The same commit works with ${flag}F - <<'EOF' in place of ${flag}m and its value; keep the other options`;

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
  it('with cat, a message of plain characters', () => {
    for (const m of PLAIN) allowed(`${NEW}git commit -m ${inCat(m)}`);
    allowed(`${NEW}git commit -m ${inCat('a'.repeat(4000))}`);
    for (const d of ['EOF', 'EOT', 'EOM', 'END', 'MSG', 'COMMIT_MSG']) allowed(`${NEW}git commit -m "$(cat <<'${d}'\nAdd a thing\n${d}\n)"`);
  });
  it('on standard input, any message', () => {
    for (const m of [...PLAIN, ...OTHER]) allowed(`${NEW}git commit ${onStdin(m)}`);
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
  it('with cat, any other message, and the refusal names the form that takes it', () => {
    for (const m of OTHER) {
      const cmd = `${NEW}git commit -m ${inCat(m)}`;
      refused(cmd);
      assert.ok(checkCommand(cmd, 'main').reason.endsWith(hint('-')), cmd);
    }
    refused(`${NEW}git commit -m ${inCat('a'.repeat(4001))}`);
  });
  it('with cat, a delimiter split over two lines or one that is also a command', () => {
    for (const d of ['EOF', 'true', 'done', 'exit', 'cat', 'eof', 'EOF_', 'X']) {
      const split = `${d.slice(0, 1)}\\\n${d.slice(1)}`;
      refused(`git switch -c topic && git commit --allow-empty -m "$(cat <<'${d}'\nmsg\n${split}\nmore\n${d}\n)"`);
      if (d !== 'EOF') refused(`${NEW}git commit -m "$(cat <<'${d}'\nmsg\n${d}\n)"`);
    }
    refused(`${NEW}git commit -m "$(cat <<'EOF'\nmsg\nEOF \nmore\nEOF\n)"`);
    refused(`${NEW}git commit -m "$(cat <<'EOF'\nmsg\nEOF\nmore\nEOF\n)"`);
    refused(`${NEW}git commit -m "$(cat <<-'EOF'\nmsg\n\tEOF\n)"`);
  });
  it('the hint is given only where the other form is allowed', () => {
    const hinted = (cmd) => checkCommand(cmd, 'main').reason.includes('The same commit works');
    const m = inCat("don't");
    for (const cmd of [`git commit -m ${m}`, `git checkout -b new; git commit -m ${m}`, `git checkout main && git commit -m ${m}`, `${NEW}git commit -m ${m}; git status`, `${NEW}git commit -m ${m} && git push`, `${NEW}git commit --amend -m ${m}`, `git switch feat && git commit -m ${m}`, `${NEW}git commit -m "$(cat <<'X'\ndon't\nEOF\nX\n)"`, `${NEW}git commit -m ${m} && \\\n git status`]) assert.ok(!hinted(cmd), cmd);
  });
  it('the hint replaces only the message option, and the line it leads to is allowed', () => {
    for (const [options, flag] of [['-', '-'], ['-a', '-a'], ['-as', '-as'], ['-a -s -', '-'], ['--signoff -q', '-q']]) {
      const line = (option) => `${NEW}git add -A && git commit ${options}${option} && git status`;
      assert.ok(checkCommand(line(`m ${inCat("don't")}`), 'main').reason.endsWith(hint(flag)), options);
      allowed(`${NEW}git add -A && git commit ${options}F - <<'EOF' && git status\ndon't\nEOF`);
    }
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

// Each shell without its start-up files. dash, ksh and sh have no option for it: they read a file only
// when ENV names one, or as a login shell.
const SHELLS = [['/bin/bash', '--noprofile', '--norc'], ['/bin/zsh', '-f'], ['/bin/dash'], ['/bin/ksh'], ['/bin/sh']].filter(([shell]) => fs.existsSync(shell));

// The lines above, run: a git on PATH records its arguments, then runs the real one. These shells make
// real commits, so nothing of the caller's environment reaches them but PATH.
describe('real shells read an allowed line as the guard does', { skip: process.platform === 'win32' }, () => {
  let root;
  let repo;
  // Built anew for each process, from nothing the caller has set but PATH.
  const env = () => ({ PATH: process.env.PATH, HOME: path.join(root, 'home'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' });
  const git = (dir, ...args) => {
    const r = spawnSync('git', args, { cwd: dir, env: env(), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.trimEnd();
  };
  const create = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
    return dir;
  };
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-safety-shells-')));
    fs.mkdirSync(path.join(root, 'home'));
    fs.mkdirSync(path.join(root, 'bin'));
    repo = create('repo');
    fs.writeFileSync(path.join(root, 'bin', 'git'), `#!/bin/sh
{ printf '%s\\0' "$@"; printf '\\001'; } >> "$LOG"
PATH="$REAL_PATH" exec git "$@"
`, { mode: 0o755 });
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  // bash does not read BASH_ENV when its standard input is a socket, which is what node gives a child
  // unless told otherwise. Without one, the test below sees what a shell would do in any other caller.
  const stdio = ['ignore', 'pipe', 'pipe'];
  const run = ([shell, ...options], cmd) => spawnSync(shell, [...options, '-c', cmd], {
    cwd: repo, stdio, encoding: 'utf8', env: { ...env(), LOG: path.join(root, 'log'), REAL_PATH: process.env.PATH, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` },
  });
  const log = () => fs.readFileSync(path.join(root, 'log'), 'utf8').split('\u0001').slice(0, -1).map((c) => c.split('\0').slice(0, -1));
  const check = (shell, message, form) => {
    const start = git(repo, 'rev-parse', 'main');
    const cmd = `git switch -c topic && git commit -q --allow-empty ${form}`;
    allowed(cmd);
    fs.rmSync(path.join(root, 'log'), { force: true });
    const r = run(shell, cmd);
    assert.strictEqual(r.status, 0, `${cmd}\n${r.stderr}`);
    const given = form.startsWith('-m') ? ['-m', message] : ['-F', '-'];
    assert.deepStrictEqual(log(), [['switch', '-c', 'topic'], ['commit', '-q', '--allow-empty', ...given]], cmd);
    assert.strictEqual(git(repo, 'log', '-1', '--format=%B', 'topic'), message, cmd);
    assert.strictEqual(git(repo, 'rev-parse', 'topic^'), start);
    assert.strictEqual(git(repo, 'rev-parse', 'main'), start);
    git(repo, 'switch', '-q', 'main');
    git(repo, 'branch', '-q', '-D', 'topic');
  };

  for (const shell of SHELLS) {
    it(shell[0], () => {
      // Every character cat may carry, alone, doubled and beside a letter, then the messages above.
      const plain = [...'.,:;/_+=@#%&*?![]>-', 'a', 'Z', '0'].map((c) => `${c} ${c}${c} a${c}b`).join('\n') + '\n< a<b\n\n' + PLAIN.join('\n\n');
      check(shell, plain, `-m ${inCat(plain)}`);
      check(shell, plain, onStdin(plain));
      check(shell, OTHER.join('\n\n'), onStdin(OTHER.join('\n\n')));
    });
  }

  it("the caller's shell start-up files cannot send a commit to another repository", () => {
    const decoy = create('decoy');
    const startUp = path.join(root, 'start-up');
    fs.mkdirSync(startUp);
    const file = path.join(startUp, '.zshenv');
    fs.writeFileSync(file, `export GIT_DIR='${decoy}/.git' GIT_WORK_TREE='${decoy}'\n`);
    const callers = { BASH_ENV: file, ENV: file, ZDOTDIR: startUp };
    const state = () => [git(decoy, 'for-each-ref'), git(decoy, 'symbolic-ref', 'HEAD'), git(decoy, 'count-objects')];
    const untouched = state();
    // The files do what they are meant to: a shell that is given them reaches the decoy.
    for (const shell of ['/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s))) {
      const r = spawnSync(shell, ['-c', 'git rev-parse --absolute-git-dir'], { cwd: repo, stdio, env: { ...env(), ...callers }, encoding: 'utf8' });
      assert.strictEqual(r.stdout.trim(), path.join(decoy, '.git'), shell);
    }
    // zsh reads this one unless it is started with -f.
    fs.copyFileSync(file, path.join(root, 'home', '.zshenv'));
    const saved = Object.keys(callers).map((name) => [name, process.env[name]]);
    Object.assign(process.env, callers);
    try {
      for (const shell of SHELLS) check(shell, 'Add a thing', `-m ${inCat('Add a thing')}`);
    } finally {
      for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    assert.deepStrictEqual(state(), untouched);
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
