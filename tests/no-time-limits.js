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

const { execFileSync } = childProcess;
childProcess.execFileSync = (file, args, options) => execFileSync(file, args, { ...options, timeout: undefined });

const loadedAt = Date.now();
Date.now = () => loadedAt;
