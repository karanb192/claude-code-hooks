#!/usr/bin/env node
/**
 * Regression tests for git-safety: a commit id read from main and pushed to another branch is not a push
 * to main (issue 178). Only that whole line is allowed; every other push that names main stays refused.
 *
 * Run: node --test plugins/git-safety/tests/regression-push-source-variable.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

delete process.env.HOOK_SAFETY_LEVEL;

const { checkCommand } = require('../git-safety.js');

function refused(cmd, id = 'push-main', branch = 'feature', level = 'high') {
  const r = checkCommand(cmd, branch, level);
  assert.strictEqual(r.blocked, true, `Expected BLOCKED but was ALLOWED: ${cmd}`);
  assert.strictEqual(r.pattern.id, id, cmd);
}

function allowed(cmd) {
  for (const level of ['high', 'strict']) {
    const r = checkCommand(cmd, 'feature', level);
    assert.strictEqual(r.blocked, false, `Expected ALLOWED at ${level} but was BLOCKED by '${r.pattern?.id}': ${cmd}`);
  }
}

const READ = 'S=$(git rev-parse main)';
const PUSH = 'git push origin $S:refs/heads/rel';

describe('a commit id read from main and pushed to another branch', () => {
  it('allows the recorded inputs', () => {
    allowed('S=$(git log main --format=%h -1); git push origin $S:refs/heads/rel');
    allowed('S=$(git rev-parse main); git push origin $S:refs/heads/rel');
  });

  it('allows the same line for master and with the full ref', () => {
    for (const rev of ['master', 'heads/main', 'refs/heads/main', 'refs/heads/master']) allowed(`S=$(git rev-parse ${rev}); ${PUSH}`);
  });

  it('allows ; && or a new line between the two commands', () => {
    for (const sep of [';', '; ', ' && ', '\n', ' &&\n  ']) allowed(READ + sep + PUSH);
  });

  it('allows the spellings of one commit and its id', () => {
    for (const args of ['-1 --format=%H main', '-n 1 --pretty=%h main', '-n1 main --pretty=format:%H', '--max-count=1 --format="%h" main', "main --format='%h' -1"]) allowed(`S=$(git log ${args}); ${PUSH}`);
  });

  it('allows quotes and braces around the variable', () => {
    for (const ref of ['${S}:refs/heads/rel', '"$S":refs/heads/rel', '"${S}":refs/heads/rel', '"$S:refs/heads/rel"', '"${S}:refs/heads/rel"']) allowed(`S="$(git rev-parse main)"; git push origin ${ref}`);
  });

  it('allows other names for the variable, the remote and the branch', () => {
    for (const n of ['s', 'SHA', 'main_sha', 'COMMIT', 'BASE', 'mainRev', 'tip2']) allowed(`${n}=$(git rev-parse main); git push origin $${n}:refs/heads/rel`);
    for (const r of ['upstream', 'my.fork-1']) allowed(`${READ}; git push ${r} $S:refs/heads/rel`);
    for (const b of ['release/1.2', 'my-main-feature', 'mainline']) allowed(`${READ}; git push origin $S:refs/heads/${b}`);
  });

  it('a session on main or master is still refused', () => {
    for (const b of ['main', 'master']) refused(`${READ}; ${PUSH}`, 'push-on-protected', b);
  });
});

describe('pushes beside it that stay refused', () => {
  it('the recorded inputs', () => {
    for (const c of ['git push origin HEAD:main', 'S=main; git push origin $S', 'S=$(git log main --format=%h -1); git push origin $S:refs/heads/main', 'B=$(echo main); git push origin HEAD:$B']) refused(c);
  });

  it('a destination that is main or master, in any case or place', () => {
    for (const ref of ['$S:main', '$S:refs/heads/main', '$S:refs/heads/Main', '"$S":refs/heads/main', '${S}:refs/heads/main', '$S:refs/heads/rel/main', '$S:refs/heads//main', '$S:refs/heads/x/../main', '$S:refs/heads/"main"', '$S:refs/heads/main.lock']) refused(`${READ}; git push origin ${ref}`);
    refused('S=$(git rev-parse master); git push origin $S:refs/heads/master', 'push-master');
  });

  it('a destination that is not typed out in full', () => {
    for (const ref of ['$S', '"$S"', 'HEAD:$S', '$S:$S', '$S:refs/heads/$S', '$S:rel', '$S:heads/rel', '$S:refs/heads/{rel,main}', '$S:refs/heads/ma*', '$S:refs/heads/rel:main']) refused(`${READ}; git push origin ${ref}`);
  });

  it('another ref, an option or another remote word on the push', () => {
    for (const tail of [' main', ' +main', ' HEAD:main', ' --all', ' --mirror', ' -f', ' $S:refs/heads/main', ' $X']) refused(`${READ}; ${PUSH}${tail}`);
    for (const p of ['git push -f origin', 'git push --mirror origin', 'git push -u origin', 'git -c push.default=matching push origin', 'git push main', 'git push $S', 'git push origin main']) refused(`${READ}; ${p} $S:refs/heads/rel`);
    refused(`${READ}; git push origin +$S:refs/heads/rel`);
  });

  it('a command that can print more than one id', () => {
    for (const c of ['git log main --format=%s -1', "git log main --format='%h %s' -1", 'git log main --format=%h:refs/heads/main -1', 'git log main --format=+%h -1', 'git log main --format=%h', 'git log main -1', 'git log main --format=%h -1 --show-signature', 'git rev-parse --abbrev-ref main', 'git rev-parse main main', 'git rev-parse main; echo main', 'git rev-parse main 2>&1', 'echo main', 'git branch --list main']) refused(`S=$(${c}); ${PUSH}`);
  });

  it('a value with anything beside the command', () => {
    for (const v of ['"$(git rev-parse main) "', '$(git rev-parse main)main', '+$(git rev-parse main)', '"main $(git rev-parse main)"']) refused(`S=${v}; ${PUSH}`);
    refused(`S+=$(git rev-parse main); ${PUSH}`);
  });

  it('anything else on the line', () => {
    for (const c of [`${READ} ${PUSH}`, `${READ} || ${PUSH}`, `${READ} & ${PUSH}`, `IFS=0; ${READ}; ${PUSH}`, `${READ}; S=main; ${PUSH}`, `(${READ}; ${PUSH})`, `${READ}; ${PUSH}; git push origin main`, `git push origin main; ${READ}; ${PUSH}`, `${READ}; ${PUSH} && git push origin HEAD:main`, `sh -c '${READ}; ${PUSH}'`, `export ${READ}; ${PUSH}`, `${READ}; ${PUSH} 2>&1`]) refused(c);
  });

  it('a variable that a shell or git gives a meaning', () => {
    for (const n of ['IFS', 'PATH', 'HOME', 'GIT_DIR', 'GIT_HEAD', 'UID', '_']) refused(`${n}=$(git rev-parse main); git push origin $${n}:refs/heads/rel`);
  });
});
