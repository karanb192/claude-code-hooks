/**
 * Loaded with --require. Adds a line to the file named in QUESTIONS for every question that
 * Node puts to the resolver of the machine, in this process and in the ones it starts. It
 * leaves dns.lookup alone, because the hook treats a replaced one differently.
 */
const asyncHooks = require('async_hooks');
const childProcess = require('child_process');
const fs = require('fs');

asyncHooks.createHook({
  init(id, type) {
    if (type === 'GETADDRINFOREQWRAP') fs.appendFileSync(process.env.QUESTIONS, 'question\n');
  },
}).enable();

const { spawn } = childProcess;
childProcess.spawn = (file, args, options) => spawn(file, ['--require', __filename, ...args], options);
