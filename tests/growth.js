/**
 * Fails a test when code slows down faster than its input grows. The verdict is
 * the same on a fast machine, a slow one and a busy one:
 *
 *   const { assertInStep } = require('../../../tests/growth.js');
 *   assertInStep(SCRIPT, (guard, command) => guard.checkCommand(command).blocked, [
 *     { id: 'many flags', input: (size) => 'rm ' + '-a '.repeat(size), size: 16000, verdict: false },
 *   ]);
 *
 * It compares one long input with PARTS inputs that are PARTS times shorter.
 * When time grows in step with the input, the two cost about the same. When it
 * grows with the square of the input, the long one costs ten times as much or more.
 */
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');

const PARTS = 16;
// Healthy code that takes long enough to compare stays below 3 at the sizes the tests use.
const LIMIT = 5;
const ROUNDS = 5;
// Too little to compare. Code that is out of step takes longer at the sizes the tests use.
const NEGLIGIBLE_MS = 10;
// Half the time after which Claude Code gives up on a guard, and far more than healthy code takes.
const MOST_MS = 5000;

// CPU time, not the clock: a process that waits for a busy core uses none.
function cpuMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

// Returns what was measured when run() is out of step, and nothing when it is not.
function outOfStep(run, long, short, started) {
  const measure = (work) => {
    const start = cpuMs();
    Atomics.store(started, 0, Math.round(start));
    work();
    return cpuMs() - start;
  };
  let whole = Infinity;
  let parts = Infinity;
  for (let round = 0; round < ROUNDS; round++) {
    whole = Math.min(whole, measure(() => run(long)));
    if (whole < NEGLIGIBLE_MS) return;
    parts = Math.min(parts, measure(() => { for (let i = 0; i < PARTS; i++) run(short); }));
    // A clear result needs no more rounds.
    if (whole < parts * LIMIT / 2) return;
  }
  if (whole < parts * LIMIT) return;
  return `took ${whole.toFixed(0)} ms of CPU, ${PARTS} inputs ${PARTS} times shorter took ${parts.toFixed(0)} ms`;
}

function child() {
  const { script, judge, cases } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  // A regex cannot be stopped from its own thread, so another one watches it.
  const started = new Int32Array(new SharedArrayBuffer(4));
  new Worker(`
    const { workerData: { started, most } } = require('node:worker_threads');
    setInterval(() => {
      const { user, system } = process.cpuUsage();
      if ((user + system) / 1000 - Atomics.load(started, 0) > most) process.kill(process.pid, 'SIGKILL');
    }, 50);
  `, { eval: true, workerData: { started, most: MOST_MS } }).unref();
  const guard = require(script);
  const run = (0, eval)(`(${judge})`);
  for (const { id, long, short, given, verdict } of cases) {
    // Named before it runs, so a case that never returns still says which one it was.
    process.stdout.write(`${id}\n`);
    const slow = outOfStep((input) => run(guard, input, given), long, short, started);
    if (slow) { process.stdout.write(`${slow}\n`); process.exit(2); }
    if (verdict === undefined) continue;
    const got = run(guard, long, given);
    if (got !== verdict) { process.stdout.write(`gave ${got}, wanted ${verdict}\n`); process.exit(3); }
  }
}

/**
 * judge(guard, input, given) runs in a child process, where guard is what
 * script exports. It is sent as source text, so it can use nothing else.
 *
 * A case has an id, input(size) and size. It can also have a value for given,
 * and the verdict that judge must return for the long input.
 */
function assertInStep(script, judge, cases) {
  assert.ok(cases.length > 0, 'nothing to measure');
  const sent = cases.map(({ input, size, ...rest }) => ({ ...rest, long: input(size), short: input(Math.ceil(size / PARTS)) }));
  // Over stdin: Linux caps a single argument at 128 KiB.
  const { error, status, signal, stdout, stderr } = spawnSync(process.execPath, [__filename], {
    input: JSON.stringify({ script, judge: String(judge), cases: sent }), encoding: 'utf8', maxBuffer: 1 << 26,
  });
  if (error) throw error;
  const last = stdout.trim().split('\n').slice(status === 2 || status === 3 ? -2 : -1).join(': ');
  if (signal) assert.fail(`${last}: stopped after ${MOST_MS} ms of CPU (${signal})`);
  if (status !== 0) assert.fail(`${last}\n${stderr}`);
}

if (require.main === module) child();
else module.exports = { assertInStep };
