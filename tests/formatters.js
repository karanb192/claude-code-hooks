/**
 * Options for tests that run a real formatter: skip them, naming the tool,
 * where it is not installed. In CI they never skip, because the workflow
 * installs every formatter and a missing one means the workflow is broken.
 */
const { spawnSync } = require('node:child_process');

function needs(tool, command, { version = /\d/, ...options } = {}) {
  if (process.env.CI === 'true') return {};
  const r = spawnSync(command[0], [...command.slice(1), '--version'], { encoding: 'utf8', ...options });
  return r.status === 0 && version.test(r.stdout) ? {} : { skip: `${tool} not found (\`${command.join(' ')} --version\`)` };
}

module.exports = { needs };
