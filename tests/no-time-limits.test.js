/** Run: node --test tests/no-time-limits.test.js */

require('./isolate.js');
const { it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const run = (program, env = {}) => spawnSync(process.execPath, ['--require', require.resolve('./no-time-limits.js'), '-e', program], { encoding: 'utf8', env: { ...process.env, ...env } });

it('takes the limit away from a program that a script starts', () => {
  const program = `const { execFileSync } = require('child_process');
    console.log(String(execFileSync(process.execPath, ['-e', 'setTimeout(() => console.log("late"), 300)'], { timeout: 1 })).trim());`;
  const { status, stdout, stderr } = run(program);
  assert.deepStrictEqual([status, stdout, stderr], [0, 'late\n', '']);
});

it('ends the script, with the reason, when the program never answers', () => {
  const program = `const { execFileSync } = require('child_process');
    try { execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); } catch {}
    console.log('went on');`;
  const { status, stdout, stderr } = run(program, { TEST_STALLED_MS: '1000' });
  assert.deepStrictEqual([status, stdout], [1, '']);
  assert.match(stderr, /no answer for 1000 ms, so it is stuck and not slow/);
});

it('stops the clock that a script reads its budget from', () => {
  assert.strictEqual(run(`const start = Date.now(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); console.log(Date.now() - start);`).stdout, '0\n');
});
