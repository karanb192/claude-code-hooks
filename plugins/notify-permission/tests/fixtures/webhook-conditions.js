/**
 * Creates conditions around the hook that it has no setting for. A test writes a small
 * file that calls this with its values and loads it with --require, which reaches the hook
 * and the process that looks up a name.
 *
 * deadline     replaces the hook's own deadline where it sets one. It never adds a
 *              deadline, so a hook without one still hangs.
 * stuckLookup  path of a FIFO nobody writes to. A name lookup opens it and blocks a
 *              libuv pool thread, as a lookup does when the resolver is unreachable.
 *              Node cannot cancel that, and waits for it on exit.
 * failedLookup error code that every name lookup ends with.
 * names        names that a lookup answers with 127.0.0.1.
 * record       file that receives the process id, arguments and environment of every process.
 */
const dns = require('dns');
const fs = require('fs');

module.exports = ({ deadline, stuckLookup, failedLookup, names, record }) => {
  if (deadline) {
    const signalAfter = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = () => signalAfter(deadline);
  }

  const lookup = dns.lookup;
  if (stuckLookup) dns.lookup = () => { fs.open(stuckLookup, 'r', () => {}); };
  if (failedLookup) dns.lookup = (name, options, callback) => callback(Object.assign(new Error(`${failedLookup} ${name}`), { code: failedLookup }));
  if (names) dns.lookup = (name, ...rest) => lookup(names.includes(name) ? '127.0.0.1' : name, ...rest);

  if (record) fs.appendFileSync(record, JSON.stringify({ pid: process.pid, argv: process.argv, execArgv: process.execArgv, env: process.env }) + '\n');
};
