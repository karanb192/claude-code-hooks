#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: the rm rules judge what the
 * line's own rm commands delete, not a path that belongs to another command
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

function shouldRefuse(cmds, expectedId, levels = LEVELS) {
  for (const cmd of cmds) {
    for (const level of levels) {
      const result = checkCommand(cmd, level);
      assert.strictEqual(result.blocked, true, `Expected BLOCKED at ${level} but was ALLOWED: ${cmd}`);
      if (expectedId) assert.strictEqual(result.pattern.id, expectedId, `Expected '${expectedId}' but got '${result.pattern.id}': ${cmd}`);
      assert.strictEqual(result.pattern.level, 'critical', `Expected a critical rule but got '${result.pattern.id}': ${cmd}`);
    }
  }
}

function shouldAllow(cmds, levels = LEVELS) {
  for (const cmd of cmds) {
    for (const level of levels) {
      const result = checkCommand(cmd, level);
      assert.strictEqual(result.blocked, false, `Expected ALLOWED at ${level} but was BLOCKED by '${result.pattern?.id}': ${cmd}`);
    }
  }
}

describe('issue 146: a system path or / in another command', () => {
  it('allows every reported line', () => shouldAllow([
    'rm -rf build && cp -r src build && echo done > /dev/null',
    'S=/tmp/scratch; rm -rf $S; mkdir -p $S; ls /usr/local/bin | head',
    'rm -f out.png 2>/dev/null; cat /etc/hosts | head -1',
    'docker run --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile',
    'rm -rf fa2 && cp -r a fa2 && grep -c x fa2/index.html || true; ls / | head -1',
  ]));
});

describe('issue 170: the cwd, its parent or a home in another command', () => {
  it('allows every reported line', () => shouldAllow([
    'rm -f a.txt && git add .',
    'rm -rf dist && cd ..',
    'rm -rf node_modules && npm ci && du -sh ~',
    'rm -rf out && cp -r build /home/me/',
    'git rm -r --cached .',
    'docker run --rm -v "$PWD":/src node:22 npx eslint .',
    'rm -rf out && ls "$HOME"',
    'rm a.txt && du -sh ~',
  ]));
  it('still refuses the lines it lists as refused', () => {
    shouldRefuse(['rm -rf .'], 'rm-cwd');
    shouldRefuse(['rm -rf dist && rm -rf ~'], 'rm-home');
    shouldRefuse(['rm -rf a.txt ..'], 'rm-parent');
    shouldRefuse(['rm -rf /home/me'], 'rm-home-abs');
  });
});

describe('another command on the line', () => {
  it('allows its path whatever separates the two', () => {
    for (const join of [' && ', '; ', ' ; ', ' || ', ' | ', ' & ', '\n', ';', '&&']) shouldAllow([`rm -rf dist${join}ls /`, `rm -rf dist${join}git add .`, `rm -rf dist${join}ls ~`]);
  });
  it('allows it around a group, an if and a prefix that stays in the project', () => shouldAllow([
    '(rm -rf dist); ls /',
    '{ rm -rf dist; }; cd ..',
    'if [ -d dist ]; then rm -rf dist; fi; ls ~',
    'cd /Users/me/repo && rm -rf dist && npm run build && cd ..',
    'cd "$REPO" && rm -rf dist && ls /usr/local/bin',
    'rm -rf dist && mv build dist && cd ..',
    'rm -rf "$OUT/build" && ls /usr/bin',
    'T=$(mktemp -d); rm -rf "$T"; ls /usr/bin',
  ]));
  it('allows a quoted separator inside an rm operand', () => shouldAllow(["rm -f 'a;b' && ls /", 'rm -f a\\;b && ls ~']));
});

describe('a target of the rm itself', () => {
  it('refuses it after other operands and redirects', () => {
    shouldRefuse(['rm -rf a.txt /etc/hosts; ls', 'rm -rf a.txt 2>/dev/null /etc && ls', 'rm -rf "a b" /etc/hosts | cat'], 'rm-system');
    shouldRefuse(['rm -rf a.txt / && ls', "rm -rf 'x;y' / ; ls"], 'rm-root');
    shouldRefuse(['rm -rf dist > log ~ && ls'], 'rm-home');
  });
  it('refuses it in any rm on the line and in a nested one', () => {
    shouldRefuse(['rm -f a; rm -f b; rm -rf .', 'ls && (rm -f a; rm -rf .)', 'rm -f a; echo "$(rm -rf .)"', "rm -f a; bash -c 'rm -rf .'", "rm -f a; r''m -rf ."]);
  });
  it('refuses it when the line gives the value of a name the target uses', () => {
    shouldRefuse(["D='a; /'; rm -rf $D; ls", 'D=/; rm -rf $D; ls /', 'D=/; D=x; rm -rf $D; ls /', 'for d in / /tmp; do rm -rf $d; done; ls /', 'set -- /; rm -rf "$1"; ls /']);
  });
  it('refuses it when a substitution on the line spells it', () => {
    shouldRefuse(['rm -rf `echo /etc` && ls /etc/', 'rm $(echo /); ls ~', 'cd $(echo /) && rm -rf etc && ls /etc/', 'D=`echo /etc`; rm -rf $D && ls /etc/']);
  });
  it('refuses a target that is the root or the cwd once an unset name is empty', () => {
    shouldRefuse(['rm -rf "$DIR"/* && ls /', 'rm -rf "$DIR/" && ls /', 'rm -rf "$PWD" && cd ..', 'rm -rf "$(pwd)" && cd ..']);
  });
  it('refuses a relative target after a move to a protected directory', () => {
    shouldRefuse(['cd / && rm -rf etc && ls /etc/', 'cd ~ && rm -rf .config && ls ~', 'env -C / rm -rf etc; ls /etc/']);
  });
});

describe('another command that can delete or overwrite', () => {
  it('keeps the refusal when that command holds the protected path', () => shouldRefuse([
    'rm -f a; find ~ -delete',
    'rm -f a; npx rimraf .',
    'rm -f a; echo / | xargs rimraf',
    "rm -f a; bash -c 'find ~ -delete'",
    'rm -f a; echo x > /etc/passwd',
    'D=/etc; rm -f a; ls > $D/hosts',
    'rm -f a; cp x /etc/hosts',
    'rm -f a; tar xf b.tar -C /',
    'rm -f a; chmod -R 0 /',
  ]));
});

describe('git rm', () => {
  it('allows --cached, which keeps the files', () => shouldAllow(['git rm -r --cached .', 'git rm --cached -r -- .', 'git -C sub rm -r --cached . && git add .']));
  it('allows a path of another command', () => shouldAllow(['git rm -r old && cd ..']));
  it('refuses it without --cached in force', () => shouldRefuse(['git rm -r -f .', 'git rm -r --cached --no-cached .', 'git rm -r -- --cached .'], 'rm-cwd'));
});

describe('docker run --rm', () => {
  it('allows a path among the arguments of a container that is not handed a deleter', () => shouldAllow([
    'docker compose run --rm web pytest .',
    'sudo docker run -it --rm -v "$PWD":/w node:22 node /usr/src/app.js',
    'docker run --rm -v /etc/localtime:/etc/localtime:ro img /usr/bin/x',
  ]));
  it('refuses a deletion in the container and a protected mount', () => shouldRefuse([
    'docker run --rm -v "$PWD":/s -w /s alpine find . -delete',
    'docker run --rm -v "$PWD":/s alpine rm -rf .',
    'docker run --rm -v "$PWD":/s alpine sh -c "find /s -delete" .',
    'docker run --rm -v /:/host img ls /',
    'docker run --rm -v ~:/h img ls .',
  ]));
});

describe('the other rules on a line whose rm match was not real', () => {
  it('judge it at their own level', () => {
    const cases = [
      ['rm -f a.txt && git add . && git reset --hard', 'git-reset-hard', ['high', 'strict'], ['critical']],
      ['rm -f a.txt && ls / && docker volume rm data', null, ['critical', 'high', 'strict'], []],
      ['docker run --rm img ls / ; docker volume prune', 'docker-vol-rm', ['high', 'strict'], ['critical']],
      ['sudo rm -f a.txt && ls ~', 'sudo-rm', ['strict'], ['critical', 'high']],
    ];
    for (const [cmd, id, refused, allowed] of cases) {
      for (const level of refused) {
        const result = checkCommand(cmd, level);
        assert.strictEqual(result.blocked, true, `Expected BLOCKED at ${level}: ${cmd}`);
        if (id) assert.strictEqual(result.pattern.id, id, cmd);
      }
      shouldAllow([cmd], allowed);
    }
  });
});

describe('a line too long to follow', () => {
  it('keeps the refusal instead of throwing', () => {
    const chain = Array.from({ length: 5000 }, (_, i) => `V${i + 1}=$V${i}`).join('; ');
    assert.strictEqual(checkCommand(`V0=$(echo a); ${chain}; rm -rf $V5000; ls /`).blocked, true);
  });
});

describe('harmless lines still refused on purpose', () => {
  it('refuses when the line does not show what the rm deletes', () => shouldRefuse([
    'for f in a b; do rm -f "$f"; done; ls ~',
    'rm -rf {dist,build} && cd ..',
    'cd .. && rm -rf dist && git add .',
    "trap 'rm -rf x' EXIT; ls /",
    'sudo -u me rm -f a && ls ~',
    'rm -f x # see ~',
  ]));
});
