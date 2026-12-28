const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('test processes get fresh homes and leave the original home intact', () => {
  const setup = path.join(__dirname, 'test-home.js');
  if (process.env.npm_lifecycle_event === 'test') {
    assert.ok(require.cache[setup], 'npm test must preload tests/test-home.js');
  }

  const caller = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-caller-'));
  try {
    const sentinel = path.join(caller, 'keep');
    fs.writeFileSync(sentinel, 'unchanged');
    // Write as a hook would, then change HOME to check that cleanup uses its original path.
    const probe = `
      const { HOME, USERPROFILE } = process.env;
      require('node:fs').writeFileSync(require('node:path').join(HOME, 'hook.log'), 'entry');
      process.stdout.write(JSON.stringify([HOME, USERPROFILE]));
      process.env.HOME = process.env.USERPROFILE = process.argv[1];
    `;
    function run() {
      const output = execFileSync(process.execPath, ['--require', setup, '-e', probe, caller], {
        env: { ...process.env, HOME: caller, USERPROFILE: caller },
        encoding: 'utf8',
      });
      const [home, profile] = JSON.parse(output);
      assert.notEqual(home, caller);
      assert.equal(profile, home);
      assert.equal(fs.existsSync(home), false, 'the test home should be removed at exit');
      return home;
    }

    assert.notEqual(run(), run());
    assert.deepEqual(fs.readdirSync(caller), ['keep']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged');
  } finally {
    fs.rmSync(caller, { recursive: true, force: true });
  }
});
