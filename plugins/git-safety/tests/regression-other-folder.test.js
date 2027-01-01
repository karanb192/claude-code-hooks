#!/usr/bin/env node
/**
 * Regression tests for git-safety: from a session on main, a line that is one
 * commit git runs in another folder gets the verdict of the branch it lands on.
 * Everything is judged through the hook, in real repositories, and the allowed
 * lines are then run to show that main stays where it was. A cd and a push stay
 * refused.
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
// Every hook here but the one in the test of the limit runs without it, so a busy machine changes no verdict.
const UNLIMITED = ['--require', path.join(ROOT, 'tests/no-time-limits.js')];
const PREFIX = 'git-safety-other-folder-';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), PREFIX)));
const dir = (...names) => path.join(temp, ...names);
const session = dir('session');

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
  fs.mkdirSync(dir('plain'));
  git(repo('packed', 'feat/packed'), 'pack-refs', '--all');
  git(temp, 'init', '-q', '-b', 'feat', dir('unborn'));
  fs.mkdirSync(dir('not-git', '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(dir('not-git', '.git', 'HEAD'), 'ref: refs/heads/feat\n');
  fs.writeFileSync(dir('not-git', '.git', 'refs', 'heads', 'feat'), git(session, 'rev-parse', 'main') + '\n');
  git(dir('packed'), 'init', '-q', '--bare', '-b', 'main', 'bare.git');
  fs.mkdirSync(path.join(repo('ends', 'feature/main'), 'x'));
  git(temp, 'clone', '-q', dir('remote.git'), dir('super'));
  git(dir('super'), '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', dir('remote.git'), 'module');
  git(dir('super', 'module'), 'checkout', '-q', '-b', 'feat/module');
  // feat/alias is a symbolic ref to main, so a commit on it moves main.
  repo('symbolic', 'main');
  git(dir('symbolic'), 'symbolic-ref', 'refs/heads/feat/alias', 'refs/heads/main');
  git(dir('symbolic'), 'symbolic-ref', 'HEAD', 'refs/heads/feat/alias');
  fs.symlinkSync(dir('worktree'), path.join(session, 'link'));
  fs.symlinkSync(dir('other-main'), path.join(session, 'link-main'));
  // A .git that git passes over, inside a repository on main: its objects is a file.
  const nested = dir('other-main', 'nested', '.git');
  fs.mkdirSync(path.join(nested, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'HEAD'), 'ref: refs/heads/feat\n');
  fs.writeFileSync(path.join(nested, 'refs', 'heads', 'feat'), git(session, 'rev-parse', 'main') + '\n');
  fs.writeFileSync(path.join(nested, 'objects'), '');
  // A .git file that points at a folder whose name ends in a space. That one is on main, and the
  // folder of the same name without the space is on feat.
  if (process.platform !== 'win32') {
    git(temp, 'init', '-q', '-b', 'feat', dir('store'));
    git(dir('store'), 'commit', '-q', '--allow-empty', '-m', 'init');
    git(temp, 'init', '-q', '-b', 'main', dir('store '));
    git(dir('store '), 'commit', '-q', '--allow-empty', '-m', 'init');
    fs.renameSync(dir('store', '.git'), dir('data'));
    fs.renameSync(dir('store ', '.git'), dir('data '));
    fs.mkdirSync(dir('pointer'));
    fs.writeFileSync(dir('pointer', '.git'), 'gitdir: ../data \n');
  }
  // A tag named main makes git print the branch as heads/main where it shortens names.
  git(repo('tagged', 'main'), 'tag', 'main');
});
after(() => {
  if (path.basename(temp).startsWith(PREFIX)) fs.rmSync(temp, { recursive: true, force: true });
});

// 'allow', or the rule id with the reason in `why`.
function judge(command, { cwd = session, script = GUARD, extra = {}, level, limited = false } = {}) {
  const r = spawnSync(process.execPath, [...(limited ? [] : UNLIMITED), script], {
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
  `git -C "${dir('worktree')}" commit --allow-empty -m x`,
  `git -C "${dir('other-feature')}" commit --allow-empty -m x`,
  'git -C "../worktree" commit --allow-empty -m "fix: a thing (it\'s small); then b && c"',
  "git -C '../with space' commit --allow-empty -m 'x'",
  'git -C "../with space" commit --allow-empty --message="a b" 2>&1',
  'git -C "./inside" commit --allow-empty -m x >/dev/null',
  'git -C "inside" commit --allow-empty -m x',
  'git -C "link" commit --allow-empty -m x',
  'git -C "../unborn" commit --allow-empty -m x',
  'git -C "../packed" commit --allow-empty -m x',
  'git -C "../super/module" commit --allow-empty -m x',
];

describe('a commit in a folder on another branch', () => {
  it('is allowed as the whole line', () => { for (const c of ALLOWED()) allows(c); });
  it('is allowed by guard-pack too', () => { for (const c of ALLOWED().slice(0, 2)) allows(c, { script: PACK }); });
  it('is allowed from a session on master', () => allows('git -C "../worktree" commit -m x', { cwd: dir('other-master') }));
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

describe('the folder is in one pair of quotes', () => {
  for (const [name, hook] of [['git-safety', GUARD], ['guard-pack', PACK]]) {
    it(`or the line keeps its refusal (${name})`, () => {
      for (const f of ['../worktree', dir('worktree'), 'inside', './inside', '../"worktree"', '"../work"tree', '"../worktree"/.', "''../worktree"]) refuses(`git -C ${f} commit --allow-empty -m x`, COMMIT, { script: hook });
      for (const f of ['"../worktree"', "'../worktree'", `"${dir('worktree')}"`, "'inside'"]) allows(`git -C ${f} commit --allow-empty -m x`, { script: hook });
    });
  }

  // A stand-in for git writes down the folder it is given, by the guard and then by a shell where the
  // folder's name is an alias for the session folder. It never commits.
  for (const [shell, ...options] of [['/bin/zsh', '-f'], ['/bin/bash', '--noprofile', '--norc']]) {
    it(`so ${path.basename(shell)} gives git the folder the guard asked about`, { skip: !fs.existsSync(shell) }, () => {
      const bin = dir(`stand-in-${path.basename(shell)}`);
      const log = path.join(bin, 'log');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n[ "$1" = -C ] && echo "$2 $3" >> '${log}'\n[ "$3" = commit ] && exit\nPATH='${env.PATH}' exec git "$@"\n`, { mode: 0o755 });
      const seen = () => { const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : ''; fs.rmSync(log, { force: true }); return text; };
      const PATH = `${bin}:${env.PATH}`;
      const run = (line) => {
        const setUp = shell.endsWith('zsh') ? 'alias -g inside=.' : 'shopt -s expand_aliases; alias inside=.';
        const r = spawnSync(shell, [...options, '-c', `${setUp}\neval "$LINE"`], { cwd: session, env: { ...env, PATH, LINE: line }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
        assert.strictEqual(r.status, 0, r.stderr);
        return seen();
      };
      for (const line of ["git -C 'inside' commit --allow-empty -m x", 'git -C "inside" commit --allow-empty -m x']) {
        allows(line, { extra: { PATH } });
        assert.strictEqual(seen(), 'inside symbolic-ref');
        assert.strictEqual(run(line), 'inside commit');
      }
      // Without quotes zsh gives git the session folder, and the guard does not even ask.
      const bare = 'git -C inside commit --allow-empty -m x';
      refuses(bare, COMMIT, { extra: { PATH } });
      assert.strictEqual(seen(), '');
      assert.strictEqual(run(bare), shell.endsWith('zsh') ? '. commit' : 'inside commit');
    });
  }
});

describe('the verdict is the one of the folder', () => {
  it('refuses a folder on main or master and names that branch', () => {
    assert.match(refuses('git -C "../other-main" commit -m x', COMMIT), /on main /);
    assert.match(refuses('git -C "../other-master" commit -m x', COMMIT), /on master /);
    refuses('git -C "link-main" commit -m x', COMMIT);
    refuses('git -C "." commit -m x', COMMIT);
  });
  it('keeps the refusal when the branch there is in doubt', () => {
    for (const f of ['../missing', '../plain', '../detached', '../other-case', '../symbolic', '../not-git', '../packed/bare.git', '../ends/x', '../tagged', '..'])
      refuses(`git -C "${f}" commit -m x`, COMMIT);
  });
  it('finds the repository git finds', { skip: process.platform === 'win32' }, () => {
    for (const [f, name] of [['../other-main/nested', 'other-main'], ['../pointer', 'pointer']]) {
      const at = path.join(session, f);
      assert.strictEqual(git(at, 'symbolic-ref', 'HEAD'), 'refs/heads/main', name);
      assert.match(refuses(`git -C "${f}" commit --allow-empty -m x`, COMMIT), /on main /);
      // The commit itself moves main, so the refusal is the right answer.
      const before = git(at, 'rev-parse', 'refs/heads/main');
      if (name === 'pointer') git(dir('data '), 'config', 'core.worktree', at);
      git(at, 'commit', '-q', '--allow-empty', '-m', 'x');
      assert.notStrictEqual(git(at, 'rev-parse', 'refs/heads/main'), before, name);
    }
  });
  it('reads a repository with another ref format', (t) => {
    const made = spawnSync('git', ['init', '-q', '-b', 'main', '--ref-format=reftable', dir('reftable')], { env, encoding: 'utf8' });
    if (made.status !== 0) return t.skip('this git has no reftable');
    refuses('git -C "../reftable" commit -m x', COMMIT);
    git(dir('reftable'), 'symbolic-ref', 'HEAD', 'refs/heads/feat');
    allows('git -C "../reftable" commit -m x');
  });
  it('keeps the refusal when the session branch cannot be read', () =>
    refuses(`git -C "${dir('worktree')}" commit -m x`, COMMIT, { cwd: dir('missing') }));
});

describe('any other line keeps the refusal', () => {
  it('a second command, before or after', () => {
    for (const c of [
      'git -C "../worktree" commit -m x && git commit -m y', 'git -C "../worktree" commit -m x; git commit -m y', 'git -C "../worktree" commit -m x || git commit -m y',
      'git -C "../worktree" commit -m x & git commit -m y', 'git -C "../worktree" commit -m x\ngit commit -m y', 'git -C "../worktree" commit -m x | git commit -F -',
      'git restore -- link && git -C "link" commit -m x', 'rm link; git -C "link" commit -m x', 'cd ../worktree && cd ../session && git commit -m x',
      'cd ../worktree && git add -A && git commit -m x', 'cd ../worktree; git commit -m x', 'cd ../worktree || git commit -m x', 'cd ../worktree & git commit -m x',
      'cd ../worktree\ngit commit -m x', '(cd ../worktree) && git commit -m x', '(git -C "../worktree" commit -m x)', '{ git -C "../worktree" commit -m x; }',
      'git worktree add ../new -b feat/y && cd ../new && git commit -m x', 'cd ../worktree && git -C "../session" commit -m x', 'pushd ../worktree && git commit -m x',
    ]) refuses(c, COMMIT);
  });
  it('a word the shell rewrites', () => {
    for (const c of [
      'git -C $D commit -m x', 'git -C "$D" commit -m x', 'git -C "${D:-../worktree}" commit -m x', 'git -C $(echo ../worktree) commit -m x', 'git -C `echo ../worktree` commit -m x',
      'git -C ../work* commit -m x', 'git -C ../{worktree,x} commit -m x', 'git -C ~/worktree commit -m x', 'git -C ../work\\tree commit -m x', "git -C $'../worktree' commit -m x",
      "git -C '../work''tree' commit -m x", 'git -C "../worktree" commit -m "$(git commit -m y)"', 'git -C "../worktree" commit -m "a\nb"', "git -C '../worktree' commit -F - <<'EOF'\nx\nEOF",
      'git -C "../worktree" commit -m x > out', 'git -C "../worktree" commit -F < in', 'git -C "../worktree" commit -m x # y', 'git -C "../worktree" commit -m =git', 'git -C "../worktree" commit -m "x',
    ]) refuses(c, COMMIT);
  });
  it('another option, assignment or program in front', () => {
    for (const c of [
      'git -C "../worktree" -C ../session commit -m x', 'git --git-dir=.git -C "../worktree" commit -m x', 'git -C "../worktree" --git-dir=../session/.git commit -m x', 'git -C "../worktree" --work-tree . commit -m x',
      'git -C "../worktree" -c core.x=y commit -m x', 'git -c core.x=y -C ../worktree commit -m x', 'git -C "../worktree" --namespace=n commit -m x', 'git -C "../worktree" --no-pager commit -m x', 'git -C "" commit -m x',
      'GIT_DIR=.git git -C "../worktree" commit -m x', 'cd ../worktree && GIT_DIR=../session/.git git commit -m x', 'env git -C "../worktree" commit -m x', 'command git -C "../worktree" commit -m x', `sh -c "git -C '../worktree' commit -m x"`,
    ]) refuses(c, COMMIT);
    refuses('git -C "../worktree" commit -m x', COMMIT, { extra: { GIT_DIR: path.join(session, '.git') } });
  });
  it('a cd, wherever it leads', () => {
    for (const c of [
      `cd ${dir('worktree')} && git commit -m x`, 'cd ../worktree && git commit -m x', 'cd ./inside && git commit -m x', 'cd inside && git commit -m x', 'cd - && git commit -m x', 'cd -P ../worktree && git commit -m x',
      'cd "../with space" && git commit -m x', 'cd ./link && git commit -m x', 'cd ../other-main && git commit -m x', 'cd ../worktree && git -C "../worktree" commit -m x', 'cd .. && git -C worktree commit -m x',
    ]) refuses(c, COMMIT);
  });
  it('another subcommand', () => {
    for (const [sub, id] of [['reset --hard HEAD~1', 'reset-on-protected'], ['merge other', 'merge-on-protected'], ['rebase other', 'rebase-on-protected'], ['cherry-pick abc', 'cherry-pick-on-protected'], ['revert HEAD', 'revert-on-protected'], ['am x.patch', 'am-on-protected'], ['pull --rebase', 'pull-merge-on-protected']]) {
      refuses(`git -C "../worktree" ${sub}`, id);
      refuses(`cd ../worktree && git ${sub}`, id);
    }
  });
});

describe('a push in another folder', () => {
  it('keeps the refusal of a session on main', () => {
    for (const w of ['', ' origin', ' -u origin feat/x', ' origin HEAD', ' origin feat/x:feat/x', ' --all', ' origin --delete feat/x']) {
      assert.match(refuses(`git -C "../worktree" push${w}`, PUSH), /Pushing from main is not allowed/, w);
      refuses(`cd ${dir('worktree')} && git push${w}`, PUSH);
    }
    refuses('git -C "../worktree" push -u origin feat/x', PUSH, { script: PACK });
    refuses('git -C "../worktree" push origin HEAD:main', 'push-main');
  });
});

describe('on Codex', () => {
  const codex = (args, command) => spawnSync(process.execPath, [...UNLIMITED, ...args], { cwd: session, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: session }) });
  for (const [name, args] of [['git-safety', [path.join(ROOT, 'plugins/git-safety/codex.js')]], ['guard-pack', [PACK, '--host', 'codex']]]) {
    it(`${name} allows a folder given by its full path and refuses a relative one`, () => {
      for (const c of [`git -C "${dir('worktree')}" commit -m x`]) assert.strictEqual(codex(args, c).status, 0, c);
      for (const c of ['git -C "../worktree" commit -m x', `cd ${dir('worktree')} && git commit -m x`]) {
        const r = codex(args, c);
        assert.strictEqual(r.status, 2, c);
        assert.match(r.stderr, /commit-on-protected/);
      }
    });
  }
});

describe('a folder that is not in plain ASCII', () => {
  const HOSTS = [['git-safety', [GUARD]], ['guard-pack', [PACK]], ['git-safety on Codex', [path.join(ROOT, 'plugins/git-safety/codex.js')]], ['guard-pack on Codex', [PACK, '--host', 'codex']]];
  // Every one of these is a repository on feat, so only its name can keep the refusal.
  const NAMES = ['café', 'поток', '枝', 'w\u00a0t', 'w\u200bt', 'w\ufffdt', 'w🌱t', 'w\tt', 'w\u0001t', 'w\u007ft'];
  const make = (at, branch) => { git(temp, 'init', '-q', '-b', branch, at); git(at, 'commit', '-q', '--allow-empty', '-m', 'init'); };
  before(() => {
    for (const name of NAMES) make(dir('names', name), 'feat');
    make(dir('séance'), 'main');
    make(dir('séance', 'child'), 'feat');
  });
  const verdict = (args, command, cwd = session) => {
    const r = spawnSync(process.execPath, [...UNLIMITED, ...args], { cwd: session, env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }) });
    const id = /\[([\w-]+)\]/.exec(r.stdout + r.stderr);
    return id ? id[1] : r.status === 0 ? 'allow' : r.stderr;
  };

  for (const [name, args] of HOSTS) {
    it(`keeps the refusal (${name})`, () => {
      for (const f of NAMES) for (const q of ["'", '"']) assert.strictEqual(verdict(args, `git -C ${q}${dir('names', f)}${q} commit --allow-empty -m x`), COMMIT, JSON.stringify(f));
      // Only the folder is held to this: a message can have any character.
      assert.strictEqual(verdict(args, `git -C '${dir('worktree')}' commit --allow-empty -m 'café'`), 'allow');
    });
    it(`a session folder that is not: a relative folder keeps the refusal, a full path is judged (${name})`, () => {
      for (const f of ["'child'", '"./child"', "'../worktree'"]) assert.strictEqual(verdict(args, `git -C ${f} commit --allow-empty -m x`, dir('séance')), COMMIT, f);
      assert.strictEqual(verdict(args, `git -C '${dir('worktree')}' commit --allow-empty -m x`, dir('séance')), 'allow');
      assert.strictEqual(verdict(args, `git -C '${dir('other-main')}' commit --allow-empty -m x`, dir('séance')), COMMIT);
    });
  }
});

// There is no Windows here. The guard is loaded with Node's Windows path rules, and stand-ins for the file
// system and for git answer for the repositories below. This checks how the guard reads a path, not Windows.
describe('with the path rules of Windows', () => {
  const load = `
    const Module = require('node:module');
    const { win32 } = require('node:path');
    const [guard, onCodex, session, lines] = JSON.parse(process.argv[1]);
    const branches = { 'c:\\\\session': 'main', 'c:\\\\work': 'feat', 'd:\\\\work': 'main', 'd:\\\\run': 'feat', 'c:\\\\session\\\\sub': 'feat', 'c:\\\\my work': 'feat', '\\\\\\\\server\\\\share\\\\work': 'feat', '\\\\\\\\server\\\\share\\\\main': 'main', 'c:\\\\c\\\\work': 'feat' };
    const asked = [];
    const missing = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    // Every entry of PATH below holds a git, so the test sees which one the guard takes.
    const isGit = (file) => /git\\\\cmd\\\\git\\.exe$/i.test(file);
    const fs = { ...require('node:fs'), statSync: (f) => (isGit(f) ? { isFile: () => true, isDirectory: () => false } : missing()), accessSync: (f) => (isGit(f) ? undefined : missing()), realpathSync: { native: (f) => f } };
    const execFileSync = (program, args, { cwd }) => {
      const folder = args[0] === '-C' ? args[1] : null;
      if (folder !== null) asked.push([program, folder, cwd]);
      const branch = branches[win32.resolve(cwd, folder || '.').replace(/\\\\$/, '').toLowerCase()];
      if (!branch) missing();
      return folder === null ? branch + '\\n' : 'refs/heads/' + branch + '\\n';
    };
    const real = Module._load;
    Module._load = (name, ...rest) => ({ path: win32, fs, child_process: { execFileSync } })[name] || real(name, ...rest);
    process.argv[1] = onCodex ? 'C:\\\\guard\\\\codex.js' : 'C:\\\\guard\\\\git-safety.js';
    const { checkCommand } = require(guard);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.PATH = '\\\\git\\\\cmd;git\\\\cmd;C:git\\\\cmd;C:\\\\git\\\\cmd';
    process.stdout.write(JSON.stringify(lines.map((line) => { asked.length = 0; const r = checkCommand(line, null, 'high', session); return [r.blocked ? r.pattern.id : 'allow', [...asked]]; })));
  `;
  const LIB = path.join(ROOT, 'plugins/guard-pack/lib/git-safety.js');
  const judgeAll = (guard, onCodex, folders, at = 'C:\\session') => {
    const lines = folders.map((f) => `git -C ${f} commit -m x`);
    const r = spawnSync(process.execPath, ['-e', load, JSON.stringify([guard, onCodex, at, lines])], { env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const FULL = ["'C:\\work'", "'c:/work'", '"C:/work"', '"C:/my work"', "'C:\\work/'", "'\\\\server\\share\\work'"];
  // C:\work is on feat and D:\work is on main, so the drive decides.
  const NOT_FULL = ["'\\work'", "'/work'", '"/work"', "'C:work'", "'C:'", "'D:work'", "'\\\\work'", "'//server/share/work'", "'\\\\?\\C:\\work'", "'\\\\.\\C:\\work'", "'/c/work'"];
  const UNSURE = ["'C:\\work\\'", "'C:\\work.'", "'C:\\work '", "'C:\\work. '", "'C:\\work\\...'", "'C:\\ work'", "'C:\\\\work'", "'C:/work:x'", "'C:/%X%'", "'C:/WORK~1'", "'C:/w\u00f6rk'", "'C:/a=/work'", "'C:/@x'"];
  const RELATIVE = ["'sub'", '"./sub"', "'.\\sub'", "'../work'", '"../my work"', "'..\\session\\sub'", "'sub/..\\sub'"];
  for (const [name, guard] of [['git-safety', GUARD], ['guard-pack', LIB]]) {
    it(`Codex: a folder needs its drive or its share (${name})`, () => {
      for (const [i, [verdict, asked]] of judgeAll(guard, true, FULL).entries()) {
        assert.strictEqual(verdict, 'allow', FULL[i]);
        assert.deepStrictEqual(asked, [['C:\\git\\cmd\\git.exe', FULL[i].slice(1, -1), 'C:\\session']]);
      }
      const refused = [...NOT_FULL, ...UNSURE, ...RELATIVE];
      for (const [i, [verdict, asked]] of judgeAll(guard, true, refused).entries()) assert.deepStrictEqual([verdict, asked], [COMMIT, []], refused[i]);
      const onMain = ["'D:\\work'", '"D:/work"', "'\\\\server\\share\\main'"];
      for (const [i, [verdict]] of judgeAll(guard, true, onMain).entries()) assert.strictEqual(verdict, COMMIT, onMain[i]);
    });
    it(`elsewhere: a relative folder is asked about as typed, from the session's folder (${name})`, () => {
      const allowed = [...FULL, ...RELATIVE];
      for (const [i, [verdict, asked]] of judgeAll(guard, false, allowed).entries()) {
        assert.strictEqual(verdict, 'allow', allowed[i]);
        assert.deepStrictEqual(asked, [['C:\\git\\cmd\\git.exe', allowed[i].slice(1, -1), 'C:\\session']]);
      }
      const refused = [...NOT_FULL, ...UNSURE, "'sub.'", "'sub '", "'sub\\'", "'\\session\\sub'"];
      for (const [i, [verdict, asked]] of judgeAll(guard, false, refused).entries()) assert.deepStrictEqual([verdict, asked], [COMMIT, []], refused[i]);
      // A session folder without its drive says as little.
      assert.deepStrictEqual(judgeAll(guard, false, ["'sub'", "'C:\\work'"], '\\session').map(([, asked]) => asked), [[], []]);
    });
  }
});

describe('what the guard starts for such a line', () => {
  // The guard takes its child_process functions at load, so they are counted from before the require.
  const count = `
    const cp = require('node:child_process');
    const started = [];
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
      const real = cp[name];
      cp[name] = function (...args) { started.push([name, args[0], ...(args[1] || []), (args[2] || {}).cwd].join(' ')); return real.apply(this, args); };
    }
    const { checkCommand } = require(process.argv[1]);
    const [cwd, lines] = JSON.parse(process.argv[2]);
    process.stdout.write(JSON.stringify(lines.map(([command, branch]) => { started.length = 0; return [checkCommand(command, branch, 'high', cwd).blocked, [...started]]; })));
  `;
  const started = (lines, at = session) => {
    const r = spawnSync(process.execPath, [...UNLIMITED, '-e', count, GUARD, JSON.stringify([at, lines])], { cwd: session, env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const ask = (folder) => new RegExp(`^execFileSync /[^ ]*/git -C ${folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} symbolic-ref --quiet HEAD ${session}$`);
  it('is git once, by its full path, in the session folder and with the folder as typed', { skip: process.platform === 'win32' }, () => {
    const lines = ['../worktree', dir('worktree'), 'link', '../other-main', '../missing'];
    for (const [i, [blocked, calls]] of started(lines.map((f) => [`git -C "${f}" commit -m x`, 'main'])).entries()) {
      assert.strictEqual(blocked, i > 2);
      assert.strictEqual(calls.length, 1, calls.join('\n'));
      assert.match(calls[0], ask(lines[i]));
    }
    // The branch of the session is read as before, first.
    const [[, calls]] = started([['git -C "../worktree" commit -m x', null]]);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0], `execFileSync git branch --show-current ${session}`);
  });
  it('is nothing for any other line', () => {
    const lines = ['git commit -m x', 'cd ../worktree && git commit -m x', 'git -C "../worktree" push origin feat/x', 'git -C "../worktree" reset --hard', 'git -C "../worktree" commit -m x; ls', 'git -C "../worktree" -C . commit -m x', 'git -C "../worktree" status'].map((c) => [c, 'main']);
    assert.deepStrictEqual(started(lines).map(([, calls]) => calls), lines.map(() => []));
    assert.deepStrictEqual(started([['git -C "../worktree" commit -m x', 'feature']]), [[false, []]]);
  });
  it('is nothing for a folder that is refused by its name', () => {
    const lines = ['../café', dir('café'), '../w\u00a0t', '../w\tt'].map((f) => [`git -C '${f}' commit -m x`, 'main']);
    assert.deepStrictEqual(started(lines), lines.map(() => [true, []]));
    // A relative folder is read from the session's folder, whose name then counts too.
    const at = dir('séance');
    assert.deepStrictEqual(started([["git -C 'child' commit -m x", 'main']], at), [[true, []]]);
    // Where the branch of the session has to be read, that is the only call.
    assert.deepStrictEqual(started([["git -C '../café' commit -m x", null]]), [[true, [`execFileSync git branch --show-current ${session}`]]]);
  });
});

describe('the git the guard starts in the folder', { skip: process.platform === 'win32' }, () => {
  const marker = dir('MARKER');
  const script = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return file; };
  const ran = () => { const yes = fs.existsSync(marker); fs.rmSync(marker, { force: true }); return yes; };
  const COMMIT_THERE = 'git -C "../trapped" commit -m x';

  it('is never one that a relative or empty PATH entry names', () => {
    const fake = `echo ran >> '${marker}'; echo refs/heads/feat`;
    repo('planted', 'main');
    for (const f of ['git', 'bin/git']) script(dir('planted', f), fake);
    const normal = env.PATH;
    for (const first of ['./bin', 'bin', '.', '']) {
      const extra = { PATH: `${first}:${normal}` };
      // The control: a shell in the folder does run the planted git.
      spawnSync('/bin/sh', ['-c', 'git status'], { cwd: dir('planted'), env: { ...env, ...extra } });
      assert.ok(ran(), `control: ${first}`);
      refuses('git -C "../planted" commit -m x', COMMIT, { extra });
      assert.ok(!ran(), first);
    }
  });
  for (const [name, hook] of [['git-safety', GUARD], ['guard-pack', PACK]]) {
    for (const [entry, found] of [['link/..', true], ['missing/..', false]]) {
      it(`is the one the file system finds for a PATH entry that ends in ${entry} (${name})`, () => {
        const at = dir(`path-${name}-${found}`);
        const [flat, real, planted, used] = ['flat', 'real', 'planted', 'used'].map((n) => path.join(at, n));
        // By its text the entry is flat, whose git answers with another branch.
        script(path.join(flat, 'git'), `echo ran >> '${planted}'; echo refs/heads/feat`);
        script(path.join(real, 'git'), `echo "$*" >> '${used}'; PATH='${env.PATH}' exec git "$@"`);
        fs.mkdirSync(path.join(real, 'sub'));
        fs.symlinkSync(path.join(real, 'sub'), path.join(flat, 'link'));
        const extra = { PATH: `${flat}/${entry}:${env.PATH}` };
        const calls = () => { const text = fs.existsSync(used) ? fs.readFileSync(used, 'utf8') : ''; fs.rmSync(used, { force: true }); return text; };
        // The control: a shell takes the git beside the linked folder, or passes the entry over.
        spawnSync('/bin/sh', ['-c', 'git --version'], { cwd: session, env: { ...env, ...extra } });
        assert.strictEqual(calls(), found ? '--version\n' : '');
        refuses('git -C "../other-main" commit -m x', COMMIT, { script: hook, extra });
        assert.strictEqual(/^-C \.\.\/other-main symbolic-ref --quiet HEAD$/m.test(calls()), found);
        allows('git -C "../worktree" commit -m x', { script: hook, extra });
        assert.ok(!fs.existsSync(planted), 'the git of the flattened path ran');
      });
    }
  }
  it('is a regular executable file, or the refusal stays', () => {
    fs.mkdirSync(dir('path-folder', 'git'), { recursive: true });
    fs.mkdirSync(dir('path-text'));
    fs.writeFileSync(dir('path-text', 'git'), 'not a program', { mode: 0o644 });
    allows('git -C "../worktree" commit -m x', { extra: { PATH: [dir('path-folder'), dir('path-text'), env.PATH].join(':') } });
    for (const answer of ['', 'exit 1', 'echo feat', 'echo refs/tags/feat', 'echo "refs/heads/a b"', 'printf "refs/heads/feat\\nrefs/heads/main\\n"', 'printf refs/heads/feat', 'echo refs/heads/feat; exit 3', 'yes refs/heads/feat', 'echo refs/heads/Main', 'echo refs/heads/x/main']) {
      // The stand-in is the only git the guard finds, and it answers the session read with main.
      script(dir('answers', 'git'), `if [ "$1" = branch ]; then echo main; exit; fi\n${answer}`);
      refuses('git -C "../worktree" commit -m x', COMMIT, { extra: { PATH: `${dir('answers')}:${env.PATH}` } });
    }
  });

  // Every setting of a repository known to name a program git starts, one at a time.
  it('starts no program the configuration there names', () => {
    const at = repo('trapped', 'feat/x');
    const trap = script(dir('trap.sh'), `echo "$0 $*" >> '${marker}'`);
    for (const h of ['pre-commit', 'post-checkout', 'reference-transaction', 'post-index-change', 'fsmonitor-watchman']) script(dir('hooks', h), `echo "$0" >> '${marker}'`);
    for (const h of fs.readdirSync(dir('hooks'))) script(path.join(at, '.git', 'hooks', h), `echo "$0" >> '${marker}'`);
    const settings = [
      ['core.fsmonitor', trap], ['core.hooksPath', dir('hooks')], ['core.pager', trap], ['pager.symbolic-ref', trap], ['pager.branch', trap], ['core.editor', trap], ['sequence.editor', trap], ['core.sshCommand', trap], ['core.gitProxy', trap], ['core.askPass', trap],
      ['alias.symbolic-ref', `!${trap}`], ['credential.helper', `!${trap}`], ['diff.external', trap], ['filter.x.clean', trap], ['filter.x.process', trap], ['gpg.program', trap], ['uploadpack.packObjectsHook', trap], ['core.alternateRefsCommand', trap], ['trace2.eventTarget', marker], ['remote.origin.vcs', 'trap'],
    ];
    const included = dir('included');
    for (const [key, value] of settings) {
      git(at, 'config', key, value);
      allows(COMMIT_THERE);
      assert.ok(!ran(), key);
      git(at, 'config', '--unset', key);
      git(temp, 'config', '-f', included, key, value);
    }
    fs.writeFileSync(path.join(at, '.gitattributes'), '* filter=x\n');
    for (const key of ['include.path', 'includeIf.gitdir:**.path']) {
      git(at, 'config', key, included);
      allows(COMMIT_THERE);
      assert.ok(!ran(), key);
      // The control: the trap is live, and git status starts it through the include.
      spawnSync('git', ['status'], { cwd: at, env });
      assert.ok(ran(), `control: ${key}`);
      git(at, 'config', '--unset', key);
    }
  });
  it('is not trusted with a repository of another owner, whatever that repository says', () => {
    const extra = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
    const asked = spawnSync('git', ['-C', '../trapped', 'symbolic-ref', 'HEAD'], { cwd: session, env: { ...env, ...extra }, encoding: 'utf8' });
    assert.match(asked.stderr, /dubious ownership/);
    git(dir('trapped'), 'config', 'safe.directory', '*');
    refuses(COMMIT_THERE, COMMIT, { extra });
  });
  it('is stopped after three seconds, and the refusal stays', () => {
    const at = repo('blocked', 'feat/x');
    assert.strictEqual(spawnSync('mkfifo', [dir('fifo')], { env }).status, 0);
    git(at, 'config', 'include.path', dir('fifo'));
    // The control: git itself waits for the pipe.
    assert.strictEqual(spawnSync('git', ['symbolic-ref', 'HEAD'], { cwd: at, env, timeout: 1000, killSignal: 'SIGKILL' }).error?.code, 'ETIMEDOUT');
    const start = process.hrtime.bigint();
    refuses('git -C "../blocked" commit -m x', COMMIT, { limited: true });
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    assert.ok(seconds >= 3, `${seconds} s`);
    // Nothing is left behind.
    assert.strictEqual(spawnSync('pgrep', ['-f', '-C ../blocked symbolic-ref'], { env, encoding: 'utf8' }).stdout, '');
  });
});
