#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: an rm rule that matched a path
 * of another command is dropped only for a line that needs no reading: plain
 * characters, plain words and a short list of commands
 * (issues 146 and 170)
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-own-command.test.js
 * Or:  npm test
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
  it('allows the ones made of plain words and listed commands', () => shouldAllow([
    'rm -rf build && cp -r src build && echo done > /dev/null',
    'rm -f out.png 2>/dev/null; cat /etc/hosts | head -1',
    'rm -rf fa2 && cp -r a fa2 && grep -c x fa2/index.html || true; ls / | head -1',
    'rm -f a.txt && git add .',
    'rm -rf dist && cd ..',
    'git rm -r --cached .',
    'rm a.txt && du -sh ~',
  ]));
  it('still refuses on purpose the ones with a variable, a container, a program or a write outside the project', () => {
    shouldRefuse(['S=/tmp/scratch; rm -rf $S; mkdir -p $S; ls /usr/local/bin | head', 'docker run --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile'], 'rm-system');
    shouldRefuse(['rm -rf out && ls "$HOME"'], 'rm-home-var');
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
    for (const join of [' && ', '; ', ' || ', ' | ', ';', '&&']) shouldAllow([`rm -rf dist${join}ls /`, `rm -rf dist${join}ls ~`, `rm -rf dist${join}ls ..`]);
  });
  it('allows a plain path in /tmp and output sent to /dev/null', () => shouldAllow([
    'rm -rf /tmp/x/y build/out/; ls ~/work',
    'rm -rf dist >/dev/null 2>&1; ls /',
    'rm -rf dist > /dev/null 2> /dev/null; ls /',
    'ls / 2>&1 | head -3 && rm -rf dist',
  ]));
  it('allows git rm --cached of any plain path', () => shouldAllow(['git rm --cached -r /etc && cd ..', 'git rm -rf --cached .. && ls /']));
});

describe('a target the line does not spell out', () => {
  it('refuses a substitution', () => shouldRefuse([
    'rm -rf $(dirname /home/test/fixture) && ls /home/test',
    'D=$(dirname /home/test/fixture); rm -rf "$D"; ls /home/test',
    'rm -rf `cat list`; ls /',
    'rm -rf dist; ls $(cat x) /',
    'rm -rf dist; ls `cat x` /',
  ]));
  it('refuses a variable, whatever the line sets it to', () => shouldRefuse([
    'rm -rf "$F" && ls /',
    'F=x; rm -rf "$F"; ls /',
    'F=x && rm -rf $F & ls /',
    'O=x; OUT=y; rm -rf "$O"UT; ls /',
    'O=x; cp a "$O"UT; rm -f b; ls -a /',
    'F=x rm -rf a; ls /',
    'PATH=x; rm -rf a; ls /',
    'rm -rf dist; ls "$HOME" /',
  ]));
  it('refuses a quoted name', () => shouldRefuse(['rm -f "out.png" 2>/dev/null', "rm -rf 'dist'; ls /", 'rm -rf dist; ls "a" /', 'rm -rf dist; "ls" /']));
  it('refuses a glob, a brace list, a hidden name and a path outside the project', () => shouldRefuse([
    'rm -f a.txt; wc -l *', 'rm -f a.txt; cat {a,b} /', "rm -rf ~x '=ls'; ls /",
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
    'rm -f a.txt; cp -- x y; ls -a /',
    'rm -f a.txt; mkdir x; ls -a /',
  ]));
  it('refuses a program it does not know, an archive tool included', () => shouldRefuse([
    'rm -f a.txt; tar xf b.tar -C ..',
    'rm -f a.txt; printf n x; ls -a /',
    'rm -f a.txt; test x -eq 1; ls -a /',
    'rm -f a.txt; echo rm b; ls -a /',
    'rm -f a.txt; unzip b.zip -d ..',
    'rm -f a.txt; npx eslint .',
    'rm -f a.txt; mv x y; ls /',
    'rm -f a.txt; find ~ -delete',
    'rm -f a.txt; sudo ls /',
    'rm -f a.txt; echo / | xargs ls -a /',
    'rm -f a.txt; "$X" /',
  ]));
  it('refuses a write or read through a redirect, except to /dev/null', () => shouldRefuse([
    'rm -f a.txt; echo x > /etc/hosts', 'rm -f a.txt > log; ls /', 'rm -f a.txt; ls / >& log', 'rm -f a.txt; ls / 3>/dev/null', 'rm -f a.txt; ls / >/dev/null/x', 'rm -f a.txt; ls / >', 'rm -f a.txt < x; ls /', 'rm -f a.txt; cat <<EOF /\nx\nEOF',
  ]));
  it('refuses a copy and git on one line, since git runs hooks', () => shouldRefuse(['rm -f a.txt; cp x hooks/pre-commit; git add .']));
  it('refuses the background, a group, a loop, a comment and a program given as text', () => shouldRefuse([
    'rm -rf dist & ls /', '(rm -rf dist); ls /', 'for f in a; do rm -f a; done; ls /', 'rm -f x # see ~', 'rm -f x; ls #\n/', "rm -f a; bash -c 'ls' /", "rm -f a.txt; echo 'rm -rf b' /", 'rm -f a.txt; ls x\u00a0 /', 'rm -rf a;; ls /', 'rm -rf a; ls / &', 'rm -rf a |& ls /', "rm -f a.txt; ls / 'x", 'rm -rf di\\st; ls /', 'r\\m -rf a; ls /',
  ]));
});

describe('git rm and docker run', () => {
  it('refuses git rm unless --cached is in force and every option is known', () => {
    shouldRefuse(['git rm -r -f .', 'git rm -r --cached --no-cached .', 'git rm -r -- --cached .', 'git rm -rf --cached "$X" .', 'git rm -rf --cached ./x~ .', 'git rm -rf --cached {--no-cached,.} .'], 'rm-cwd');
    shouldRefuse(['git rm -r --cached "$HOME" .', 'git rm -rf --pathspec-from-file=list && git add .', 'git rm -r --cached --pathspec-from-file=list && git add .', 'git rm -r --pathspec-from-file --cached && git add .', 'rm -f a.txt; git add --pathspec-from-file=list .', 'rm -f a.txt; git add -p .', 'rm -f a.txt; git add ..']);
  });
  it('refuses every docker run', () => shouldRefuse([
    'docker run --rm -t img ls /',
    'docker run --rm -e A img ls /',
    'docker run --rm -e {A,-v,/:/h} img ls /',
    'cat x | docker run --rm -i img ls /',
    'rm -f a.txt; docker run img ls /',
    'docker run --rm -v "$PWD":/w -w /w img tar xf x -C ..',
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

// The release looks at the string as received. One character it does not know,
// anywhere, must leave the verdict exactly as it is with no release at all.
describe('any character outside the plain alphabet', () => {
  const file = path.join(__dirname, '..', 'block-dangerous-commands.js');
  const source = fs.readFileSync(file, 'utf8');
  const gate = '  if (!PLAIN_LINE.test(raw)) return false;\n';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdc-no-release-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const noRelease = () => {
    assert.strictEqual(source.split(gate).length, 2, 'the gate must be the first line of the release');
    const copy = path.join(dir, 'no-release.js');
    fs.writeFileSync(copy, source.replace(gate, '  return false;\n'));
    return require(copy).checkCommand;
  };
  const plain = /[A-Za-z0-9_.\/~ ;&|>-]/;
  const inserts = [...Array(128).keys()].map((c) => String.fromCharCode(c)).filter((c) => !plain.test(c)).concat(
    [0x85, 0xa0, 0x1680, 0x2000, 0x2003, 0x2009, 0x200b, 0x200d, 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x3000, 0xfeff, 0xff0f, 0xff1b, 0xd800].map((c) => String.fromCharCode(c)),
    ['\\\n', '\\\r\n', '\\\r', '\r\n', '\\\\\n', ' \\\r\n', '\\\r\n ', '\\ ', '$(', '""', "''"]);
  const lines = [
    'rm -f a.txt && git add .', 'rm -rf dist && cd ..', 'git rm -r --cached .', 'rm a.txt && du -sh ~', 'rm -f out.png 2>/dev/null; cat /etc/hosts | head -1',
    'rm -rf build && cp -r src build && echo done > /dev/null', 'echo a tar xf b -C /; rm -f a; ls -a /', 'rm -rf dist; rm -rf ~', 'rm -rf dist; npm ci; ls ~',
  ];

  it('is exactly this alphabet', () => {
    assert.ok(source.includes('const PLAIN_LINE = /^[A-Za-z0-9_.\\/~ ;&|>-]+$/;'), 'widening it needs a reader that agrees with the shell on every new character');
  });
  it('leaves every verdict unchanged, at every position and in place of every separator', () => {
    const before = noRelease();
    let checked = 0;
    const same = (cmd) => {
      const [a, b] = [before(cmd, 'strict'), checkCommand(cmd, 'strict')];
      assert.strictEqual(b.pattern?.id, a.pattern?.id, JSON.stringify(cmd));
      checked++;
    };
    for (const line of lines) {
      for (const s of inserts) {
        for (let k = 0; k <= line.length; k++) same(line.slice(0, k) + s + line.slice(k));
        for (const m of line.matchAll(/&&|\|\||[;| ]/g)) same(line.slice(0, m.index) + s + line.slice(m.index + m[0].length));
      }
    }
    assert.ok(checked > 20000, `only ${checked} lines were checked`);
  });
  it('refuses an escaped line break that puts another command on its own line', () => shouldRefuse([
    'rm -f a.txt; echo x \\\r\ntar xf b.tar -C / ; ls -a /', 'rm -f a.txt; echo x \\\ncp y /etc/hosts', 'rm -f a.txt; ls x\r/', 'rm -rf dist; ls -a /\\',
  ]));
});
