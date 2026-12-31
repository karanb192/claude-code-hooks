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
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');

const PARTS = 16;
// Healthy code that takes long enough to compare stays below 3 at the sizes the tests use.
const LIMIT = 5;
const ROUNDS = 5;
// Too little to compare. Code that is out of step takes longer at the sizes the tests use.
const NEGLIGIBLE_MS = 10;
// Half the time after which Claude Code gives up on a guard, and far more than healthy code takes.
const MOST_CPU_MS = 5000;
// An emergency stop for a process that waits for something that never comes, and so uses no CPU.
// No measurement comes near it, however busy the machine is.
const STALLED_MS = 120000;

/**
 * Returns what was measured when run() is out of step, and nothing when it is
 * not. measure(work) returns the cost of work().
 *
 * The first calls also pay for compiling the code. Nothing is measured before
 * both inputs have run, and only the best of all rounds count, so a cost that
 * comes once cannot make the short inputs look expensive.
 */
function outOfStep(run, { long, short, limitMs }, measure) {
  const runParts = () => { for (let i = 0; i < PARTS; i++) run(short); };
  measure(() => run(long));
  measure(runParts);
  let whole = Infinity;
  let parts = Infinity;
  for (let round = 0; round < ROUNDS; round++) {
    whole = Math.min(whole, measure(() => run(long)));
    // One result this low settles it: no later round can raise the best.
    if (whole < (limitMs ?? NEGLIGIBLE_MS)) return;
    if (limitMs === undefined) parts = Math.min(parts, measure(runParts));
  }
  if (limitMs !== undefined) return `took ${whole.toFixed(0)} ms of CPU, and may take ${limitMs}`;
  if (whole < parts * LIMIT) return;
  return `took ${whole.toFixed(0)} ms of CPU, ${PARTS} inputs ${PARTS} times shorter took ${parts.toFixed(0)} ms`;
}

// CPU time, not the clock: a process that waits for a busy core uses none.
function cpuMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

function child() {
  const { script, judge, cases, limits } = JSON.parse(fs.readFileSync(0, 'utf8'));
  // Not process.stdout: what is said last must be out before the process is killed.
  const say = (line) => fs.writeSync(1, `${line}\n`);

  // Neither a regex nor a wait can be stopped from its own thread, so another one watches.
  // It counts from the start of each measurement: the CPU time and the time on the clock.
  const started = new Float64Array(new SharedArrayBuffer(16));
  const start = () => { started[0] = cpuMs(); started[1] = Date.now(); };
  start();
  new Worker(`
    const { workerData: { started, limits } } = require('node:worker_threads');
    const stop = (why) => { require('node:fs').writeSync(1, 'stopped: ' + why + '\\n'); process.kill(process.pid, 'SIGKILL'); };
    setInterval(() => {
      const { user, system } = process.cpuUsage();
      if ((user + system) / 1000 - started[0] > limits.cpuMs) stop('one measurement used more than ' + limits.cpuMs + ' ms of CPU');
      if (Date.now() - started[1] > limits.stalledMs) stop('no progress for ' + limits.stalledMs + ' ms, so it is stuck and not slow');
    }, 50);
  `, { eval: true, workerData: { started, limits } }).unref();

  const measure = (work) => {
    start();
    const before = started[0];
    work();
    return cpuMs() - before;
  };
  const guard = require(script);
  const run = (0, eval)(`(${judge})`);
  for (const { id, given, verdict, ...sizes } of cases) {
    // Named before it runs, so a case that never returns still says which one it was.
    say(id);
    const slow = outOfStep((input) => run(guard, input, given), sizes, measure);
    if (slow) { say(slow); process.exit(1); }
    if (verdict === undefined) continue;
    start();
    const got = run(guard, sizes.long, given);
    if (got !== verdict) { say(`gave ${got}, wanted ${verdict}`); process.exit(1); }
  }
  say('done');
}

/**
 * judge(guard, input, given) runs in a child process, where guard is what
 * script exports. It is sent as source text, so it can use nothing else.
 *
 * A case has an id, input(size) and size. It can also have
 *   given    a value for judge
 *   verdict  what judge must return for the long input
 *   limitMs  a limit on the CPU time of the long input, instead of the comparison:
 *            for code that is known to be out of step at that size
 */
function assertInStep(script, judge, cases, limits = {}) {
  assert.ok(cases.length > 0, 'nothing to measure');
  const sent = cases.map(({ input, size, ...rest }) => ({ ...rest, long: input(size), short: input(Math.ceil(size / PARTS)) }));
  // Over stdin: Linux caps a single argument at 128 KiB.
  const { error, status, signal, stdout, stderr } = spawnSync(process.execPath, [__filename], {
    input: JSON.stringify({ script, judge: String(judge), cases: sent, limits: { cpuMs: MOST_CPU_MS, stalledMs: STALLED_MS, ...limits } }),
    encoding: 'utf8', maxBuffer: 1 << 26,
  });
  if (error) throw error;
  if (status === 0 && stdout.endsWith('done\n')) return;
  assert.fail(`${stdout.trim().split('\n').slice(-2).join(': ')}${signal ? ` (${signal})` : ''}\n${stderr}`);
}

if (require.main === module) child();
else module.exports = { assertInStep, outOfStep, PARTS, ROUNDS };
