/**
 * Creates conditions around the hook that it has no setting for. A test writes a small
 * file that calls this with its values and its own path, and loads it with --require. It
 * reaches the hook, and is added to the process that looks up a name.
 *
 * deadline     replaces the hook's own deadline where it sets one. It never adds a
 *              deadline, so a hook without one still hangs.
 * stuckLookup  path of a FIFO nobody writes to. A name lookup opens it and blocks a
 *              libuv pool thread, as a lookup does when the resolver is unreachable.
 *              Node cannot cancel that, and waits for it on exit.
 * failedLookup error code that every name lookup ends with.
 * replaced     true when stuckLookup or failedLookup is a replacement for dns.lookup in the
 *              hook. Otherwise it stands for the resolver of the machine: the hook has Node's
 *              own lookup, and the process that it starts for it gets stuck or fails.
 * names        names that a replacement for dns.lookup answers with 127.0.0.1.
 * record       file that receives the process id, arguments, environment and order of
 *              addresses of every process.
 * connections  file that gets a line for every TCP connection that any process attempts.
 */
const asyncHooks = require('async_hooks');
const childProcess = require('child_process');
const dns = require('dns');
const fs = require('fs');

module.exports = ({ deadline, stuckLookup, failedLookup, replaced, names, record, connections }, preload) => {
  asyncHooks.createHook({
    init(id, type) {
      if (type === 'TCPCONNECTWRAP') fs.appendFileSync(connections, 'attempt\n');
    },
  }).enable();

  if (deadline) {
    const signalAfter = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = () => signalAfter(deadline);
  }

  const { spawn } = childProcess;
  childProcess.spawn = (file, args, options) =>
    spawn(file, args.includes('--lookup') ? ['--require', preload, ...args] : args, options);

  const lookup = dns.lookup;
  if (replaced || process.argv.includes('--lookup')) {
    if (stuckLookup) dns.lookup = () => { fs.open(stuckLookup, 'r', () => {}); };
    if (failedLookup) dns.lookup = (name, options, callback) => callback(Object.assign(new Error(`${failedLookup} ${name}`), { code: failedLookup }));
  }
  if (names) dns.lookup = (name, ...rest) => lookup(names.includes(name) ? '127.0.0.1' : name, ...rest);

  fs.appendFileSync(record, JSON.stringify({
    pid: process.pid, argv: process.argv, execArgv: process.execArgv, env: process.env, order: dns.getDefaultResultOrder(),
  }) + '\n');
};
