#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: an rm rule that matched a path
 * of another command is dropped only for a line proven harmless
 * (issues 146 and 170)
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-own-command.test.js
 * Or:  npm test
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

// A HOOK_SAFETY_LEVEL leaking in from the runner's shell would change the default level.
delete process.env.HOOK_SAFETY_LEVEL;

const { checkCommand } = require('../block-dangerous-commands.js');

const LEVELS = ['critical', 'high', 'strict'];

function shouldAllow(cmds) {
  for (const cmd of cmds) {
    for (const level of LEVELS) {
      const result = checkCommand(cmd, level);
      assert.strictEqual(result.blocked, false, `Expected ALLOWED at ${level} but was BLOCKED by '${result.pattern?.id}': ${cmd}`);
    }
  }
}

// Refused by an rm rule at critical, whatever the configured level.
function shouldRefuse(cmds, expectedId) {
  for (const cmd of cmds) {
    for (const level of LEVELS) {
      const result = checkCommand(cmd, level);
      assert.strictEqual(result.blocked, true, `Expected BLOCKED at ${level} but was ALLOWED: ${cmd}`);
      assert.match(result.pattern.id, /^rm-/, `Expected an rm rule at ${level} but got '${result.pattern.id}': ${cmd}`);
      if (expectedId) assert.strictEqual(result.pattern.id, expectedId, cmd);
    }
  }
}

describe('issues 146 and 170: the reported lines', () => {
  it('allows the ones that are proven harmless', () => shouldAllow([
    'rm -rf build && cp -r src build && echo done > /dev/null',
    'S=/tmp/scratch; rm -rf $S; mkdir -p $S; ls /usr/local/bin | head',
    'rm -f out.png 2>/dev/null; cat /etc/hosts | head -1',
    'docker run --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile',
    'rm -rf fa2 && cp -r a fa2 && grep -c x fa2/index.html || true; ls / | head -1',
    'rm -f a.txt && git add .',
    'rm -rf dist && cd ..',
    'git rm -r --cached .',
    'rm -rf out && ls "$HOME"',
    'rm a.txt && du -sh ~',
  ]));
  it('still refuses on purpose the ones that run a program or write outside the project', () => {
    shouldRefuse(['rm -rf node_modules && npm ci && du -sh ~'], 'rm-home');
    shouldRefuse(['rm -rf out && cp -r build /home/me/'], 'rm-home-abs');
    shouldRefuse(['docker run --rm -v "$PWD":/src node:22 npx eslint .'], 'rm-cwd');
  });
  it('still refuses the lines issue 170 lists as refused', () => {
    shouldRefuse(['rm -rf .'], 'rm-cwd');
    shouldRefuse(['rm -rf dist && rm -rf ~'], 'rm-home');
    shouldRefuse(['rm -rf a.txt ..'], 'rm-parent');
    shouldRefuse(['rm -rf /home/me'], 'rm-home-abs');
  });
});

describe('an rm of plain paths beside commands that only read', () => {
  it('allows it whatever separates them', () => {
    for (const join of [' && ', '; ', ' || ', ' | ', ' & ', '\n', ';', '&&']) shouldAllow([`rm -rf dist${join}ls /`, `rm -rf dist${join}ls ~`, `rm -rf dist${join}ls ..`]);
  });
  it('allows quoted plain paths, -- and a name set once at the start', () => shouldAllow([
    'rm -rf "dist" -- build/out && ls /',
    'OUT=build && rm -rf "$OUT" ${OUT}/x; ls ~',
    'rm -rf dist >/dev/null 2>&1; ls /',
    'rm -f "out.png" 2>/dev/null',
    '[ -d dist ] && rm -rf dist && ls ~',
  ]));
  it('allows git rm --cached and docker run --rm without anything of the host', () => shouldAllow([
    'git rm --cached -r -- /etc && cd ..',
    'docker run --rm -it --name x -w /app node:22 node /usr/src/app.js',
  ]));
});

describe('a target the line does not spell out', () => {
  it('refuses a substitution', () => shouldRefuse([
    'rm -rf $(dirname /home/test/fixture) && ls /home/test',
    'D=$(dirname /home/test/fixture); rm -rf "$D"; ls /home/test',
    'rm -rf `cat list`; ls /',
    'rm -rf dist; ls $(cat x) /',
  ]));
  it('refuses a name without one plain value set at the start', () => shouldRefuse([
    'rm -rf "$F" && ls /',
    'rm -rf "$F/build" && ls /',
    'F=x; F=y; rm -rf $F; ls /',
    'false && F=x; rm -rf $F; ls /',
    'F=x & rm -rf $F; ls /',
    'F=../x; rm -rf $F; ls /',
    "F='a b'; rm -rf $F; ls /",
    'F=x rm -rf a; ls /',
    'PATH=x; rm -rf a; ls /',
    'F=x; rm -rf "${F} /"; ls /',
    'rm -rf "$HOME"/x; ls /',
    "F='x -v /:/h'; docker run --rm -e $F img ls /",
  ]));
  it('refuses a glob, a brace list, a hidden name and a path outside the project', () => shouldRefuse([
    'rm -f *.log && ls /', 'rm -rf {dist,build} && cd ..', 'rm -rf .git && ls /', 'rm -rf ../x && ls /', 'rm -rf ~/x && ls /', 'rm -rf /opt/x && ls /', 'rm -rf /tmp && ls /',
  ]));
});

describe('another command that is not proven to only read', () => {
  it('refuses a write after a cd', () => shouldRefuse([
    'rm -f a.txt; cd /etc && echo x > hosts',
    'rm -f a.txt; cd /etc && cp x hosts',
    'rm -f a.txt; cd /etc; mkdir x',
    'cd / && rm -rf etc && ls /',
    'rm -f a.txt && cd .. && git add .',
  ]));
  it('refuses a copy with an option or operand it does not know', () => shouldRefuse([
    'rm -f a.txt; cp x /etc/example.conf -f',
    'rm -f a.txt; cp x y -t /etc',
    'rm -f a.txt; cp --target-directory=y x; ls /etc/',
    'rm -f a.txt; cp x ..',
    'rm -f a.txt; mkdir -m 777 x; ls /',
  ]));
  it('refuses a program it does not know, an archive tool included', () => shouldRefuse([
    'rm -f a.txt; tar xf b.tar -C ..',
    'rm -f a.txt; unzip b.zip -d ..',
    'rm -f a.txt; npx eslint .',
    'rm -f a.txt; mv x y; ls /',
    'rm -f a.txt; find ~ -delete',
    'rm -f a.txt; sudo ls /',
    'rm -f a.txt; echo / | xargs ls -a /',
    'rm -f a.txt; "$X" /',
  ]));
  it('refuses a write or read through a redirect, except to /dev/null', () => shouldRefuse([
    'rm -f a.txt; echo x > /etc/hosts', 'rm -f a.txt > log; ls /', 'rm -f a.txt; ls / >& log', 'rm -f a.txt < x; ls /', 'rm -f a.txt; cat <<EOF /\nx\nEOF',
  ]));
  it('refuses a copy and git on one line, since git runs hooks', () => shouldRefuse(['rm -f a.txt; cp x hooks/pre-commit; git add .']));
  it('refuses a group, a loop, a comment and a program given as text', () => shouldRefuse([
    '(rm -rf dist); ls /', 'for f in a; do rm -f a; done; ls /', 'rm -f x # see ~', 'rm -f x; ls #\n/', "rm -f a; bash -c 'ls' /", "rm -f a.txt; echo 'rm -rf b' /", "rm -f a.txt; printf -v x y; ls /", 'rm -f a.txt; ls x\u00a0 /', 'rm -rf a;; ls /', "rm -f a.txt; ls / 'x", 'r\\m -rf a; ls /',
  ]));
});

describe('git rm and docker run', () => {
  it('refuses git rm unless --cached is in force and every option is known', () => {
    shouldRefuse(['git rm -r -f .', 'git rm -r --cached --no-cached .', 'git rm -r -- --cached .', 'git rm -rf --cached "$X" .'], 'rm-cwd');
    shouldRefuse(['git rm -r --cached "$HOME" .', 'git rm -rf --pathspec-from-file=list && git add .', 'git rm -r --cached --pathspec-from-file=list && git add .', 'git rm -r --pathspec-from-file --cached && git add .', 'rm -f a.txt; git add --pathspec-from-file=list .']);
  });
  it('refuses a container that is given anything of the host', () => shouldRefuse([
    'docker run --rm -v /var/run/docker.sock:/var/run/docker.sock:ro img ls /',
    'docker run --rm -v "$PWD":/w -w /w img tar xf x -C ..',
    'docker run --rm --volumes-from x img ls /',
    'docker run --rm --privileged img ls /',
    'docker run --rm --unknown img ls /',
    'docker run --rm .. ls /',
    'docker run --rm -w /w -v /:/h img ls /',
    'docker run --rm img rm -rf /',
    'docker run --rm -e A=1 $IMG ls /',
  ]));
});

describe('another rule matches the same line', () => {
  it('keeps the critical refusal at every level', () => shouldRefuse([
    'rm -f a.txt && git add . && git reset --hard',
    'rm -f a.txt; ls /; docker volume prune',
    'sudo rm -f a.txt && ls ~',
    // Every command here only reads, so the other rule alone keeps the line.
    'rm -f a.txt; echo git reset --hard; ls ~',
    'rm -f a.txt; echo crontab -r; ls /',
  ]));
});
