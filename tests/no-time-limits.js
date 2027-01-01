/**
 * Takes away the limits that a script puts on its own time, so that a busy
 * machine cannot change what a test sees: the time git may take, and a budget
 * that the script reads off the clock. Load it before the script:
 *
 *   require('../../../tests/no-time-limits.js');             // in this process
 *   spawn('node', ['--require', NO_TIME_LIMITS, SCRIPT]);    // in a new one
 *
 * A test about such a limit sets a clock of its own.
 */
const childProcess = require('node:child_process');

// An emergency stop for a program that never answers. The scripts take a program
// that was stopped for one that failed, so this process says why and ends.
// It is not read from the environment, where the caller could have set it.
const limits = { stalledMs: 120000 };

const stuck = (file, args) => {
  console.error(`${[file, ...args].join(' ')}: no answer for ${limits.stalledMs} ms, so it is stuck and not slow`);
  process.exit(1);
};

const { execFileSync, spawnSync } = childProcess;
childProcess.execFileSync = (file, args, options) => {
  try {
    return execFileSync(file, args, { ...options, timeout: limits.stalledMs });
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error;
    stuck(file, args);
  }
};
// spawnSync reports a timeout in its result and does not throw.
childProcess.spawnSync = (file, args, options) => {
  const list = Array.isArray(args) ? args : [];
  const given = Array.isArray(args) || args == null ? options : args;
  const result = spawnSync(file, list, { ...given, timeout: limits.stalledMs });
  if (result.error && result.error.code === 'ETIMEDOUT') stuck(file, list);
  return result;
};

const loadedAt = Date.now();
Date.now = () => loadedAt;

module.exports = { limits };
