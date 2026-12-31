#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: an rm refusal on a line with a command separator says that the rule reads the whole line
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-whole-line-note.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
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

const NOTE = 'This rule reads the whole line, so a path that belongs to another command on the line can trigger it.';

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-whole-line-note-'));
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
const shouldNote = (cmd, id) => assert.strictEqual(reasonFor(cmd, id), `${plainReason(id)}. ${NOTE}`, cmd);
const shouldNotNote = (cmd, id) => assert.strictEqual(reasonFor(cmd, id), plainReason(id), cmd);

describe('the hook output of an rm refusal', () => {
  const LINES = [
    ['rm -f *.txt && git add .', 'rm-cwd', ['rm -f *.txt', 'git add .']],
    ['rm -rf dist && cd .. && ls', 'rm-parent', ['rm -rf dist', 'cd .. && ls']],
    ['rm -f out.png 2>/dev/null; cat /etc/hosts | head -1', 'rm-system', ['rm -f out.png 2>/dev/null', 'cat /etc/hosts | head -1']],
  ];
  for (const [line, id, calls] of LINES) {
    it(`says the rule reads the whole line: ${line}`, () => {
      const out = hookOutput(line);
      assert.strictEqual(out.permissionDecision, 'deny');
      assert.strictEqual(out.permissionDecisionReason, `🚨 [${id}] ${plainReason(id)}. ${NOTE}`);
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
    assert.ok(out.permissionDecisionReason.endsWith(NOTE));
  });
});

describe('which refusals carry the note', () => {
  it('every rm rule, on a line with a command separator', () => {
    shouldNote('rm -rf $OUT && du -sh ~', 'rm-home');
    shouldNote('rm -rf out && ls "$HOME"', 'rm-home-var');
    shouldNote('rm *.txt && du -sh ~', 'rm-home-trailing');
    shouldNote('rm -rf $OUT && cp -r build /home/me/', 'rm-home-abs');
    shouldNote('rm -rf $OUT; ls /', 'rm-root');
    shouldNote('rm -rf out | tee /dev/null', 'rm-system');
    shouldNote('rm -rf $OUT && git add .', 'rm-cwd');
    shouldNote('rm -rf $OUT || cd ..', 'rm-parent');
    shouldNote('echo start\nrm -rf ~', 'rm-home');
    shouldNote('S=/tmp/scratch; rm -rf $S; mkdir -p $S; ls /usr/local/bin | head', 'rm-system');
  });
  it('not a line without one', () => {
    for (const c of ['rm -rf ~', 'sudo rm -rf ~', 'rm -rf ~ 2>/dev/null', '(rm -rf ~)']) shouldNotNote(c, 'rm-home');
    shouldNotNote('git rm -r .', 'rm-cwd');
    shouldNotNote('docker run -v data:/data --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile', 'rm-system');
  });
  it('not a rule about something other than rm', () => {
    const { pattern } = checkCommand('git reset --hard && ls');
    assert.strictEqual(pattern.reason, plainReason('git-reset-hard'));
  });
});

// What is safe to retry depends on the shell: the rm may be quoted text, a
// condition or a pipe may join the commands, an earlier command may end the
// shell. So the note states the cause and tells nobody what to run.
describe('the note gives no advice', () => {
  it('holds no instruction', () => {
    assert.doesNotMatch(NOTE, /\b(?:run|retry|split|separate|instead|try|should|must)\b/i);
  });
  it('is the same sentence whatever joins the commands', () => {
    shouldNote('grep -F "rm -rf build" *.mk && git add .', 'rm-cwd');
    shouldNote('rm -f *.pid || cp /etc/app/defaults.conf app.conf', 'rm-system');
    shouldNote('cleanup() { rm -rf build; ls /etc; }', 'rm-system');
    shouldNote('exec true && rm -f a.txt && git add .', 'rm-cwd');
  });
});
