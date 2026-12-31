#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: chmod 777 in other spellings
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-chmod-modes.test.js
 * Or:  npm test
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

// A HOOK_SAFETY_LEVEL leaking in from the runner's shell would change the default level.
delete process.env.HOOK_SAFETY_LEVEL;

const { checkCommand } = require('../block-dangerous-commands.js');

function shouldBlock(cmd, expectedId, safetyLevel = undefined) {
  const result = checkCommand(cmd, safetyLevel);
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but was ALLOWED: ${cmd}`);
  assert.strictEqual(result.pattern.id, expectedId, `Expected pattern '${expectedId}' but got '${result.pattern.id}'`);
}

function shouldAllow(cmd, safetyLevel = undefined) {
  const result = checkCommand(cmd, safetyLevel);
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but was BLOCKED by '${result.pattern?.id}': ${cmd}`);
}

describe('chmod 777 in other spellings', () => {
  it('blocks a leading 0 or a special bit', () => {
    for (const c of ['chmod 0777 deploy.sh', 'chmod -R 0777 .', 'chmod 1777 /srv/x']) shouldBlock(c, 'chmod-777');
  });
  it('blocks rwx for everyone spelled symbolically', () => {
    for (const c of ['chmod a+rwx deploy.sh', 'chmod ugo+rwx deploy.sh']) shouldBlock(c, 'chmod-777');
  });
  it('allows narrower modes', () => {
    for (const c of ['chmod 0755 x', 'chmod 0644 f', 'chmod a+x run.sh', 'chmod u+rwx x', 'chmod ugo+rx x', 'chmod 2775 dir']) shouldAllow(c);
  });
});

describe('chmod 777 only as the mode', () => {
  it('allows a file named like the mode', () => {
    for (const c of ['chmod 0644 0777', 'chmod 644 a+rwx', 'chmod -w 1777']) shouldAllow(c);
  });
  it('still blocks the mode after options', () => {
    for (const c of ['chmod -R 0777 d', 'chmod -- 1777 /tmp/x', 'chmod -R a+rwx .']) shouldBlock(c, 'chmod-777');
  });
});

describe('777 that is a file name or a port, not a mode', () => {
  it('allows it on a line of chmod calls and the one file they name', () => {
    for (const c of [
      'chmod +x run.sh && ./run.sh --port 777', 'chmod 600 notes-777.txt', 'chmod +x run.sh; ./run.sh --port=777 &',
      'chmod +x run && ./run localhost:777', 'chmod u+x a b; ls -l; ./b --port 777 >/dev/null 2>&1 &', 'chmod 600 ~/notes-777.txt',
      'chmod -R 0644 logs/777', 'chmod 644 777', 'chmod go-rwx,u+x run-777.sh', 'chmod 600 notes-777.txt && ls -l notes-777.txt',
      'chmod 600 notes-777.txt\nchmod u+x run.sh 2>/dev/null',
    ]) shouldAllow(c, 'strict');
  });
  it('still blocks the mode in any command on the line', () => {
    for (const c of [
      'chmod +x run.sh && chmod 777 run.sh', 'chmod -R 0777 dir', 'chmod 600 notes-777.txt; chmod 777 x', 'chmod 777 notes-777.txt', 'chmod a+rwx notes-777.txt',
      'chmod =777 x', 'chmod +777 x', 'chmod 644 --reference=x notes-777.txt', 'chmod 600 notes-777.txt && sudo chmod 1777 x',
      'chmod +x x && mkdir -m 777 d', 'chmod +x x && install -m 777 a b', 'chmod +x x && ./x --mode=777', 'chmod +x x && ./x 777',
      'chmod 600 notes-777.txt && find . -exec chmod a+rwx {} +',
    ]) shouldBlock(c, 'chmod-777');
  });
  it('still blocks a mode that lets others write, beside a file named 777', () => {
    for (const c of ['chmod 666 notes-777.txt', 'chmod o+w notes-777.txt', 'chmod u=rwx,go=u notes-777.txt', 'chmod a+rw,a+x notes-777.txt', 'chmod +w notes-777.txt'])
      shouldBlock(c, 'chmod-777');
  });
  it('still blocks a run after a change of folder, and any spelling but ./ and the exact name', () => {
    for (const c of [
      'chmod +x run.sh && cd app && ./run.sh --port 777', 'chmod +x ~/run.sh && ./~/run.sh --port 777',
      'cd app && chmod +x run.sh && ./run.sh --port 777', 'chmod +x run.sh; pushd app; ./run.sh --port 777', 'cd app && chmod 600 notes-777.txt',
      'chmod +x ./run.sh && ./run.sh --port 777', 'chmod +x bin/run && ./bin/run --port 777', 'chmod +x bin/run && bin/run --port 777',
      'chmod +x ~/run.sh && ~/run.sh --port 777', 'chmod +x /opt/run.sh && /opt/run.sh --port 777', 'chmod +x run.sh && ././run.sh --port 777',
      'chmod +x run.sh && .//run.sh --port 777', 'chmod +x run.sh && ../run.sh --port 777', 'chmod +x .. && ./.. --port 777', 'chmod +x run.sh && ./run.sh/ --port 777',
      'chmod +x run.sh/ && ./run.sh/ --port 777', 'chmod +x run.sh && ./Run.sh --port 777', 'chmod -R +x run.sh && ./run.sh --port 777',
      'chmod +x app run.sh; ./app; ./run.sh --port 777', './run.sh --port 777; chmod +x run.sh; chmod 600 n-777',
    ]) shouldBlock(c, 'chmod-777');
  });
  it('leaves a line it does not understand whole to the rule', () => {
    for (const c of [
      'chmod 600 "notes-777.txt"', 'chmod 600 $f notes-777.txt', 'chmod $m notes-777.txt', 'chmod 600 notes-777.*', 'chmod 600 notes-777.txt | cat',
      'chmod 600 notes-777.txt > log', '(chmod 600 notes-777.txt)', 'm=1 chmod 600 notes-777.txt', '/bin/chmod 600 notes-777.txt', 'sudo chmod 600 notes-777.txt',
      'chmod +x run.sh && sh run.sh --port 777', 'chmod +x run.sh && ./other.sh --port 777', 'chmod 600 notes-777.txt && \\\r\nchmod +x x',
    ]) shouldBlock(c, 'chmod-777');
  });
});
