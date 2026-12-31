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

// Which variables are cleared:
// 1. every setting of the shipped scripts;
// 2. every setting of a tool the tests start: git, uv, ruff, Prettier and npm
//    (for npx). Each can name a folder, file or repository of the caller, and
//    that name still holds after HOME has moved. npm's prefix stays, because it
//    says where Prettier is installed;
// 3. for any other tool, a variable whose name says it holds a cache, log,
//    config or state folder;
// 4. the start-up files of a shell (BASH_ENV, ENV and ZDOTDIR). Code there runs in
//    every shell a test starts and could set any of the above again. CDPATH goes
//    too: with it, a `cd name` in such a shell can land in a folder of the caller.
// NODE_OPTIONS and NODE_V8_COVERAGE stay: they are requests about this run.
const AMBIENT = new RegExp('^(?:'
  + '(?:HOOK|CONFIG_GUARD|CONFIG_WATCH|SPAWN_CAP|CACHE_TAX|CONTEXT_HOGS|FORMAT_CODE|CC_SESSION|CCH|CLAUDE|CODEX)_.*'
  + '|(?:GIT|UV|RUFF|PRETTIER)_.*|npm_config_(?!(?:(?:global|local)_)?prefix$).*'
  + '|.*_(?:CACHE|LOGS?|CONFIG|STATE)_(?:DIR|HOME)|XDG_DATA_HOME|NODE_COMPILE_CACHE'
  + '|BASH_ENV|ENV|ZDOTDIR|CDPATH'
  + ')$', 'i');

for (const name of Object.keys(process.env)) if (AMBIENT.test(name)) delete process.env[name];

// realpathSync: /var is a link to /private/var on macOS, and some tests compare paths.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-test-home-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
// The global git config moved with HOME; this switches off the system one.
process.env.GIT_CONFIG_NOSYSTEM = '1';
// npm and uv have machine-wide config files too, which can name these folders.
process.env.npm_config_cache = path.join(home, '.npm');
process.env.npm_config_logs_dir = path.join(home, '.npm', '_logs');
process.env.UV_CACHE_DIR = path.join(home, '.cache', 'uv');

process.on('exit', () => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});
