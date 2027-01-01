/**
 * The speed tests rest on tests/growth.js, so it has tests of its own. Those of
 * the comparison use a made-up cost instead of real time and always give the
 * same result.
 *
 * Run: node --test tests/growth.test.js
 */

require('./isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep, outOfStep, PARTS, ROUNDS } = require('./growth.js');

describe('the comparison', () => {
  const SIZE = 1600;
  // costOf(size) is the cost of one input. extra(n) is added to measurement n, counted from 0.
  const judged = (costOf, { extra = () => 0, limitMs } = {}) => {
    let spent = 0;
    let n = 0;
    const measure = (work) => { spent = 0; work(); return spent + extra(n++); };
    return outOfStep((size) => { spent += costOf(size); }, { long: SIZE, short: SIZE / PARTS, limitMs }, measure);
  };
  const linear = (size) => size / 10;
  const quadratic = (size) => size ** 2 / 10000;

  it('passes work that grows in step with its input, also with a fixed cost per input', () => {
    assert.strictEqual(judged(linear), undefined);
    assert.strictEqual(judged((size) => 50 + size / 10), undefined);
    assert.strictEqual(judged((size) => size * Math.log2(size) / 100), undefined);
  });

  it('reports work that grows with the square of its input, with both costs', () => {
    assert.strictEqual(judged(quadratic), 'took 256 ms of CPU, 16 inputs 16 times shorter took 16 ms');
    assert.match(judged((size) => 2 ** (size / 100)), /^took 65536 ms of CPU/);
  });

  it('is not misled by a cost that comes once, whichever measurement pays for it', () => {
    for (let slow = 0; slow < 2 + 2 * ROUNDS; slow++) {
      const extra = (n) => (n === slow ? 100 : 0);
      assert.match(judged(quadratic, { extra }) ?? 'passed', /^took/, `quadratic, measurement ${slow}`);
      assert.strictEqual(judged(linear, { extra }), undefined, `linear, measurement ${slow}`);
    }
    // Start-up cost that fades over the first two measurements.
    assert.match(judged(quadratic, { extra: (n) => [500, 300][n] ?? 0 }) ?? 'passed', /^took/);
  });

  it('does not compare what takes next to no time', () => {
    assert.strictEqual(judged((size) => quadratic(size) / 100), undefined);
  });

  it('holds a case with a limit of its own to that limit', () => {
    assert.strictEqual(judged(quadratic, { limitMs: 300 }), undefined);
    assert.strictEqual(judged(quadratic, { limitMs: 200 }), 'took 256 ms of CPU, and may take 200');
    assert.strictEqual(judged(quadratic, { limitMs: 300, extra: (n) => (n === 2 ? 1000 : 0) }), undefined);
  });
});

describe('the child process', () => {
  const SCRIPT = require.resolve('./growth.js');
  const once = (id, verdict) => [{ id, input: (size) => size, size: PARTS, verdict }];

  it('passes work with the right verdict and runs every case', () => {
    assertInStep(SCRIPT, (guard, size) => size, [...once('first', PARTS), ...once('second', PARTS)]);
    assert.throws(() => assertInStep(SCRIPT, (guard, size) => size, [...once('first', PARTS), ...once('second', 3)]), /second: gave 16, wanted 3/);
  });

  it('fails when one verdict is wrong, also when all others are right', () => {
    // The long input runs once to warm up and once to be measured, with the short ones in between.
    const wrongAt = (guard, size, call) => { guard.calls = (guard.calls ?? 0) + 1; return guard.calls === call ? 'wrong' : size; };
    for (const given of [1, PARTS + 2]) {
      assert.throws(() => assertInStep(SCRIPT, wrongAt, [{ ...once(`call ${given}`, PARTS)[0], given }]), new RegExp(`call ${given}: gave wrong, wanted 16`));
    }
  });

  it('reports a real loop that grows with the square of its input', () => {
    const loop = (guard, size) => { let n = 0; for (let i = 0; i < size; i++) for (let j = 0; j < size; j++) n = (n + i * j) % 1000003; return n; };
    assert.throws(() => assertInStep(SCRIPT, loop, [{ id: 'loop', input: (size) => size, size: 4800 }]), /loop: (took \d+ ms of CPU, 16 inputs|stopped: one measurement used)/);
  });

  it('stops work that never ends', () => {
    assert.throws(() => assertInStep(SCRIPT, () => { for (;;); }, once('endless'), { cpuMs: 1000 }), /endless: stopped: one measurement used more than 1000 ms of CPU \(/);
  });

  it('stops a process that waits for something that never comes', () => {
    const wait = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
    assert.throws(() => assertInStep(SCRIPT, wait, once('asleep'), { stalledMs: 1000 }), /asleep: stopped: no progress for 1000 ms/);
  });

  it('stops a process that gets stuck before it can watch itself', () => {
    // The real path: Node takes a relative path after --require for the name of a package.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'growth-test-')));
    try {
      const stuck = path.join(dir, 'stuck.js');
      fs.writeFileSync(stuck, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);');
      // In a process of its own, so that a helper that waits forever fails this test instead of hanging it.
      const program = `process.env.NODE_OPTIONS = ${JSON.stringify(`--require ${JSON.stringify(stuck)}`)};
        require(${JSON.stringify(SCRIPT)}).assertInStep(${JSON.stringify(SCRIPT)}, () => {}, [{ id: 'never starts', input: (size) => size, size: 16 }], { stalledMs: 100 });`;
      const { status, stderr } = spawnSync(process.execPath, ['-e', program], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' });
      assert.strictEqual(status, 1, 'the helper itself had to be stopped');
      assert.match(stderr, /stopped: the process did not end within 1000 ms, so it is stuck and not slow/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('fails when the code throws, and says what it threw', () => {
    assert.throws(() => assertInStep(SCRIPT, () => { throw new Error('broken on purpose'); }, once('throws')), /throws: threw Error: broken on purpose/);
  });

  it('runs more cases than a pipe could name', () => {
    assertInStep(SCRIPT, (guard, size) => size, Array.from({ length: 3000 }, (_, i) => once(`case ${i} ${'x'.repeat(100)}`, PARTS)[0]));
  });

  it('refuses to pass with nothing to measure', () => {
    assert.throws(() => assertInStep(SCRIPT, () => {}, []), /nothing to measure/);
  });
});
