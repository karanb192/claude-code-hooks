/** Run: node --test tests/no-time-limits.test.js */

require('./isolate.js');
const { it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const NO_TIME_LIMITS = require.resolve('./no-time-limits.js');
const run = (program, env = {}) => spawnSync(process.execPath, ['--require', NO_TIME_LIMITS, '-e', program], { encoding: 'utf8', env: { ...process.env, ...env } });

it('takes the limit away from a program that a script starts', () => {
  const program = `const { execFileSync } = require('child_process');
    console.log(String(execFileSync(process.execPath, ['-e', 'setTimeout(() => console.log("late"), 300)'], { timeout: 1 })).trim());`;
  const { status, stdout, stderr } = run(program);
  assert.deepStrictEqual([status, stdout, stderr], [0, 'late\n', '']);
});

it('takes the limit away from a program started with spawnSync too', () => {
  const program = `const { spawnSync } = require('child_process');
    const late = ['-e', 'setTimeout(() => console.log("late"), 300)'];
    const a = spawnSync(process.execPath, late, { timeout: 1, encoding: 'utf8' });
    const b = spawnSync(process.execPath, { timeout: 1 });
    const c = spawnSync(process.execPath, undefined, { input: 'console.log("options kept")', encoding: 'utf8' });
    console.log(a.stdout.trim(), a.status, a.error, b.error && b.error.code, c.stdout.trim());`;
  const { status, stdout, stderr } = run(program);
  assert.deepStrictEqual([status, stdout, stderr], [0, 'late 0 undefined undefined options kept\n', '']);
});

it('ends the script, with the reason, when a program started with spawnSync never answers', () => {
  const program = `require(${JSON.stringify(NO_TIME_LIMITS)}).limits.stalledMs = 1000;
    require('child_process').spawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    console.log('went on');`;
  const { status, stdout, stderr } = run(program);
  assert.deepStrictEqual([status, stdout], [1, '']);
  assert.match(stderr, /no answer for 1000 ms, so it is stuck and not slow/);
});

it('ends the script, with the reason, when the program never answers', () => {
  const program = `require(${JSON.stringify(NO_TIME_LIMITS)}).limits.stalledMs = 1000;
    const { execFileSync } = require('child_process');
    try { execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); } catch {}
    console.log('went on');`;
  const { status, stdout, stderr } = run(program);
  assert.deepStrictEqual([status, stdout], [1, '']);
  assert.match(stderr, /no answer for 1000 ms, so it is stuck and not slow/);
});

it('takes no limit from the environment, where it was once read from', () => {
  const program = `console.log(String(require('child_process').execFileSync(process.execPath, ['-p', '1'])).trim());`;
  for (const value of ['-1', '1', 'Infinity']) {
    const { status, stdout, stderr } = run(program, { TEST_STALLED_MS: value });
    assert.deepStrictEqual([status, stdout, stderr], [0, '1\n', ''], value);
  }
});

it('stops the clock that a script reads its budget from', () => {
  assert.strictEqual(run(`const start = Date.now(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); console.log(Date.now() - start);`).stdout, '0\n');
});
