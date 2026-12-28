/**
 * Keeps a test run away from the machine it runs on. A test file loads this
 * before the script it tests:
 *
 *   require('../../../tests/isolate.js');   // from plugins/<name>/tests/
 *   require('./isolate.js');                // from tests/
 *
 * It has to come first because the scripts read HOME and their settings once,
 * at load. It works on process.env, so spawned processes inherit it, and a test
 * that wants a setting or its own HOME still sets one afterwards.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Settings the scripts read; the git variables that select another repository,
// index or config (git sets some of them while it runs a hook); and the
// variables that keep config or caches in the real home after HOME has moved.
const AMBIENT = new RegExp('^(?:'
  + '(?:HOOK|CONFIG_GUARD|CONFIG_WATCH|SPAWN_CAP|CACHE_TAX|CONTEXT_HOGS|CC_SESSION|CCH|CLAUDE|CODEX|GIT)_.*'
  + '|XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|UV_CACHE_DIR|npm_config_cache'
  + ')$', 'i');

for (const name of Object.keys(process.env)) if (AMBIENT.test(name)) delete process.env[name];

// realpathSync: /var is a link to /private/var on macOS, and some tests compare paths.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
// The global git config moved with HOME; this switches off the system one.
process.env.GIT_CONFIG_NOSYSTEM = '1';

process.on('exit', () => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});
