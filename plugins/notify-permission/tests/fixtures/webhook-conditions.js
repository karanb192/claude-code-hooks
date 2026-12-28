/**
 * Loaded into the hook's processes with NODE_OPTIONS=--require, so the tests can
 * create webhook conditions without the hook having a setting for them.
 *
 * TEST_DEADLINE_MS   replaces the hook's own deadline wherever it sets one. It never
 *                    adds a deadline, so a hook without one still hangs.
 * TEST_STUCK_LOOKUP  path of a FIFO nobody writes to. A name lookup opens it and
 *                    blocks a libuv pool thread, as a lookup does when the resolver
 *                    is unreachable. Node cannot cancel that, and waits for it on exit.
 */
const childProcess = require('child_process');
const dns = require('dns');
const fs = require('fs');

const deadline = Number(process.env.TEST_DEADLINE_MS);
if (deadline) {
  const { spawnSync } = childProcess;
  childProcess.spawnSync = (file, args, options) =>
    spawnSync(file, args, options && options.timeout ? { ...options, timeout: deadline } : options);

  const signalAfter = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = () => signalAfter(deadline);
}

const fifo = process.env.TEST_STUCK_LOOKUP;
if (fifo) dns.lookup = () => { fs.open(fifo, 'r', () => {}); };
