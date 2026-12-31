/**
 * Loaded with --require into a hook that writes a session note. The hook waits
 * for the lock on the note a fixed number of times, about a second in all. Here
 * a wait lasts until the lock is released, and a lock never counts as left
 * behind, so the number of other hooks decides how often one waits, and the
 * speed of the machine does not. A lock that nobody releases ends the hook.
 */
const fs = require('node:fs');

const isLocked = () => fs.readdirSync(process.env.CC_SESSION_LOG_DIR).some((file) => file.endsWith('.lock'));
const { wait } = Atomics;
// Far more than all the hooks of a test need together, also on a busy machine.
const MOST_WAITS = 4000;
Atomics.wait = (...args) => {
  for (let i = 0; i < MOST_WAITS; i++) {
    wait(...args);
    if (!isLocked()) return;
  }
  throw new Error('the lock was never released');
};
Date.now = () => 0;

// Reading a note, or finding none, takes longer here, so hooks that do not take turns overlap.
for (const name of ['readFileSync', 'existsSync']) {
  const original = fs[name];
  fs[name] = (file, ...rest) => {
    const result = original(file, ...rest);
    if (String(file).endsWith('.md')) wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    return result;
  };
}
