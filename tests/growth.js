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
const os = require('node:os');
const path = require('node:path');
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
// The process watches its own measurements for that. This many times as long is the most that the
// process may take in all, which also ends one that gets stuck before or after it can watch itself.
const WHOLE_LIFE = 10;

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

function child(request) {
  const { script, judge, cases, limits } = JSON.parse(fs.readFileSync(request, 'utf8'));
  // One line in all, however many cases there are: a pipe that is full refuses more until it is read.
  const say = (line) => fs.writeSync(1, `${line}\n`);

  // Neither a regex nor a wait can be stopped from its own thread, so another one watches.
  // It counts from the start of each measurement: the CPU time and the time on the clock.
  // The third number is the case that is running, so that it can be named.
  const now = new Float64Array(new SharedArrayBuffer(24));
  const start = () => { now[0] = cpuMs(); now[1] = Date.now(); };
  start();
  new Worker(`
    const { workerData: { now, ids, limits } } = require('node:worker_threads');
    // Said once: the timer can fire again before the signal has ended the process.
    const stop = (why) => { clearInterval(timer); require('node:fs').writeSync(1, ids[now[2]] + ': stopped: ' + why + '\\n'); process.kill(process.pid, 'SIGKILL'); };
    const timer = setInterval(() => {
      const { user, system } = process.cpuUsage();
      if ((user + system) / 1000 - now[0] > limits.cpuMs) stop('one measurement used more than ' + limits.cpuMs + ' ms of CPU');
      else if (Date.now() - now[1] > limits.stalledMs) stop('no progress for ' + limits.stalledMs + ' ms, so it is stuck and not slow');
    }, 50);
  `, { eval: true, workerData: { now, ids: cases.map(({ id }) => id), limits } }).unref();

  const measure = (work) => {
    start();
    const before = now[0];
    work();
    return cpuMs() - before;
  };
  const guard = require(script);
  const run = (0, eval)(`(${judge})`);
  const problem = ({ given, verdict, ...sizes }) => {
    try {
      // Every run of the long input is judged, not one more at the end: a guard that is started
      // for each call only ever gives its first verdict.
      let wrong;
      const judged = (input) => {
        const got = run(guard, input, given);
        if (input === sizes.long && verdict !== undefined && got !== verdict) wrong ??= `gave ${got}, wanted ${verdict}`;
      };
      const slow = outOfStep(judged, sizes, measure);
      return wrong ?? slow;
    } catch (error) {
      return `threw ${String(error && error.stack).slice(0, 2000)}`;
    }
  };
  for (const [at, { id, ...rest }] of cases.entries()) {
    now[2] = at;
    const found = problem(rest);
    if (found) { say(`${id}: ${found}`); process.exit(1); }
  }
  say('done');
}

/**
 * judge(guard, input, given) runs in a child process, where guard is what
 * script exports. It is sent as source text, so it can use nothing else.
 *
 * A case has an id, input(size) and size. It can also have
 *   given    a value for judge
 *   verdict  what judge must return for the long input, every time it runs
 *   limitMs  a limit on the CPU time of the long input, instead of the comparison
 */
function assertInStep(script, judge, cases, limits = {}) {
  assert.ok(cases.length > 0, 'nothing to measure');
  const sent = cases.map(({ input, size, ...rest }) => ({ ...rest, long: input(size), short: input(Math.ceil(size / PARTS)) }));
  // In a file: Linux caps a single argument at 128 KiB, and on macOS a process that is sent
  // this much over stdin now and then waits for it forever, before it can start its own stop.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'growth-'));
  const request = path.join(dir, 'request.json');
  const most = { cpuMs: MOST_CPU_MS, stalledMs: STALLED_MS, ...limits };
  const timeout = most.stalledMs * WHOLE_LIFE;
  let result;
  try {
    fs.writeFileSync(request, JSON.stringify({ script, judge: String(judge), cases: sent, limits: most }));
    result = spawnSync(process.execPath, [__filename, request], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 26, timeout, killSignal: 'SIGKILL' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const { error, status, signal, stdout, stderr } = result;
  if (error?.code === 'ETIMEDOUT') assert.fail(`stopped: the process did not end within ${timeout} ms, so it is stuck and not slow\n${stdout}${stderr}`);
  if (error) throw error;
  if (status === 0 && stdout === 'done\n') return;
  assert.fail(`${stdout.trim()}${signal ? ` (${signal})` : ''}\n${stderr}`);
}

if (require.main === module) child(process.argv[2]);
else module.exports = { assertInStep, outOfStep, PARTS, ROUNDS };
