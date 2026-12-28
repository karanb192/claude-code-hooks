#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: an rm refusal on a line with more than one command says to split it
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-split-hint.test.js
 * Or:  npm test
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A HOOK_SAFETY_LEVEL leaking in from the runner's shell would change the default level.
delete process.env.HOOK_SAFETY_LEVEL;

const SCRIPT_PATH = path.join(__dirname, '../block-dangerous-commands.js');
const { PATTERNS, checkCommand } = require(SCRIPT_PATH);

const HINT = 'A path from another command on this line may have triggered this rule. If it is safe, retry the original commands as separate calls, keeping their order, conditions, pipelines, working directory and variables. Never run text that was only an argument.';

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-split-hint-'));
after(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

function hookOutput(command, envOverrides = {}) {
  const env = { ...process.env, HOME: TMP_HOME, USERPROFILE: TMP_HOME };
  for (const key of Object.keys(env)) if (key.startsWith('HOOK_')) delete env[key];
  const { stdout } = spawnSync('node', [SCRIPT_PATH], {
    env: { ...env, ...envOverrides },
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, session_id: 'test-session', cwd: TMP_HOME, permission_mode: 'default' }),
    encoding: 'utf8',
  });
  return JSON.parse(stdout).hookSpecificOutput;
}

function reasonFor(cmd, id) {
  const { blocked, pattern } = checkCommand(cmd);
  assert.strictEqual(blocked, true, `Expected BLOCKED but was ALLOWED: ${cmd}`);
  assert.strictEqual(pattern.id, id, cmd);
  return pattern.reason;
}
const plainReason = (id) => PATTERNS.find((p) => p.id === id).reason;
const shouldHint = (cmd, id) => assert.strictEqual(reasonFor(cmd, id), `${plainReason(id)}. ${HINT}`, cmd);
const shouldNotHint = (cmd, id) => assert.strictEqual(reasonFor(cmd, id), plainReason(id), cmd);

describe('the hook output of an rm refusal', () => {
  const LINES = [
    ['rm -f a.txt && git add .', 'rm-cwd', ['rm -f a.txt', 'git add .']],
    ['rm -rf dist && cd ..', 'rm-parent', ['rm -rf dist', 'cd ..']],
    ['rm -f out.png 2>/dev/null; cat /etc/hosts | head -1', 'rm-system', ['rm -f out.png 2>/dev/null', 'cat /etc/hosts | head -1']],
  ];
  for (const [line, id, calls] of LINES) {
    it(`says to split: ${line}`, () => {
      const out = hookOutput(line);
      assert.strictEqual(out.permissionDecision, 'deny');
      assert.strictEqual(out.permissionDecisionReason, `🚨 [${id}] ${plainReason(id)}. ${HINT}`);
    });
    it(`and each call passes alone: ${calls.join(' | then | ')}`, () => {
      for (const call of calls) assert.strictEqual(hookOutput(call), undefined, call);
    });
  }
  it('stays as it was for one command', () => {
    assert.strictEqual(hookOutput('rm -rf ~').permissionDecisionReason, '🚨 [rm-home] rm targeting home directory');
  });
  it('says the same in ask mode', () => {
    const out = hookOutput(LINES[0][0], { HOOK_ASK_CRITICAL: 'true' });
    assert.strictEqual(out.permissionDecision, 'ask');
    assert.ok(out.permissionDecisionReason.endsWith(HINT));
  });
});

describe('which refusals say to split', () => {
  it('every rm rule, on a line with a second command', () => {
    shouldHint('rm -rf out && du -sh ~', 'rm-home');
    shouldHint('rm -rf out && ls "$HOME"', 'rm-home-var');
    shouldHint('rm a.txt && du -sh ~', 'rm-home-trailing');
    shouldHint('rm -rf out && cp -r build /home/me/', 'rm-home-abs');
    shouldHint('rm -rf out; ls /', 'rm-root');
    shouldHint('rm -rf out; cat /etc/hosts | head -1', 'rm-system');
    shouldHint('rm -rf build && cp -r src build && echo done for now > /dev/null', 'rm-system');
    shouldHint('rm -rf out && git add .', 'rm-cwd');
    shouldHint('rm -rf out || cd ..', 'rm-parent');
    shouldHint('echo start\nrm -rf ~', 'rm-home');
  });
  it('words the advice so that it cannot add a delete or drop a condition', () => {
    // The rm here is only text given to grep, and the second line runs cp only when rm fails.
    shouldHint('grep -F "rm -rf build" Makefile && git add .', 'rm-cwd');
    shouldHint('rm -f stale.pid || cp /etc/app/defaults.conf app.conf', 'rm-system');
    assert.match(HINT, /retry the original commands as separate calls/);
    assert.match(HINT, /keeping their order, conditions, pipelines, working directory and variables/);
    assert.match(HINT, /Never run text that was only an argument/);
  });
  it('not one command, whatever it is written with', () => {
    for (const c of ['rm -rf ~', 'rm -rf ~;', 'rm -rf ~ &', 'rm -rf ~\n', '(rm -rf ~)', '{ rm -rf ~; }', 'sudo rm -rf ~', 'rm -rf ~ 2>/dev/null', 'rm -rf ~ # tidy; then ls', "rm -rf 'a;b' ~", 'rm -rf \\\n ~']) shouldNotHint(c, 'rm-home');
    shouldNotHint('for i in 1 2; do rm -rf ~; done', 'rm-home');
    shouldNotHint('for ((i = 0; i < 2; i++)); do rm -rf ~; done', 'rm-home');
    shouldNotHint('rm -rf ~ @(cache|build)', 'rm-home');
    shouldNotHint('case $x in a) rm -rf ~;; esac', 'rm-home');
    shouldNotHint('git rm -r --cached .', 'rm-cwd');
    shouldNotHint('docker run --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile', 'rm-system');
  });
  it('not a line whose parts cannot be retried one by one', () => {
    // Defining a function runs nothing, a pipe carries data, and a loop or a case groups its body.
    shouldNotHint('cleanup() { rm -rf build; ls /etc; }', 'rm-system');
    shouldNotHint('function cleanup { rm -rf build; ls /etc; }', 'rm-system');
    shouldNotHint('rm -rf out | tee /dev/null', 'rm-system');
    shouldNotHint('rm -v old |& tee /dev/null > cleanup.log', 'rm-system');
    shouldNotHint('for d in a b; do rm -rf $d; done; ls ~', 'rm-home');
    shouldNotHint('echo a; if true; then rm -rf out; fi; ls ~', 'rm-home');
    shouldNotHint('echo a && while false; do rm -rf out; done; ls ~', 'rm-home');
    shouldNotHint('case "$env" in dev|test|ci) rm -rf ~;; esac', 'rm-home');
    shouldNotHint('[[ -d a || -d b ]] && rm -rf ~', 'rm-home');
    shouldNotHint('rm -rf out; ls / # see the list', 'rm-root');
    shouldNotHint('rm -rf out; ls / <<EOF\nx\nEOF', 'rm-root');
  });
  it('not commands that only fill in or run the text of one command', () => {
    shouldNotHint('rm -rf ~ $(ls a | head -1)', 'rm-home');
    shouldNotHint("bash -c 'rm -rf ~'", 'rm-home');
    shouldNotHint('S=/etc; rm -rf $S', 'rm-system');
  });
  it('not a rule about something other than rm', () => {
    const { pattern } = checkCommand('git reset --hard && ls');
    assert.strictEqual(pattern.reason, plainReason('git-reset-hard'));
  });
});

// A name set on the line is gone in the next call, and the guard cannot see its
// value there, so the advice has to say to keep the two together.
describe('a call that keeps its variables is judged with them', () => {
  it('passes for a scratch folder and stays refused for a system one', () => {
    shouldHint('S=/tmp/scratch; rm -rf $S; mkdir -p $S; ls /usr/local/bin | head', 'rm-system');
    assert.strictEqual(checkCommand('S=/tmp/scratch; rm -rf $S').blocked, false);
    assert.strictEqual(checkCommand('S=/tmp/scratch; mkdir -p $S; ls /usr/local/bin | head').blocked, false);
    assert.strictEqual(checkCommand('S=/etc; rm -rf $S').blocked, true);
  });
});
