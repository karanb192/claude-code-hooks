/**
 * Creates conditions around the hook that it has no setting for. A test writes a small
 * file that calls this with its values and loads it with NODE_OPTIONS=--require, which
 * reaches the hook and the process that posts.
 *
 * deadline     replaces the hook's own deadline wherever it sets one. It never adds a
 *              deadline, so a hook without one still hangs.
 * stuckLookup  path of a FIFO nobody writes to. A name lookup opens it and blocks a
 *              libuv pool thread, as a lookup does when the resolver is unreachable.
 *              Node cannot cancel that, and waits for it on exit.
 * record       file that receives the arguments and environment of every process.
 */
const childProcess = require('child_process');
const dns = require('dns');
const fs = require('fs');

module.exports = ({ deadline, stuckLookup, record }) => {
  for (const name of ['spawn', 'spawnSync']) {
    const original = childProcess[name];
    childProcess[name] = (file, args, options) =>
      original(file, args, options && options.timeout ? { ...options, timeout: deadline } : options);
  }
  const signalAfter = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = () => signalAfter(deadline);

  if (stuckLookup) dns.lookup = () => { fs.open(stuckLookup, 'r', () => {}); };

  fs.appendFileSync(record, JSON.stringify({ argv: process.argv, execArgv: process.execArgv, env: process.env }) + '\n');
};
