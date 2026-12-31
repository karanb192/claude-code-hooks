#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { changes, record, run } = require('./lib/codex-workflow');
const { codeOf, failure, hasFilter, mayStage, pluginInstall, restage } = require('./format-code');

const prettier = new Set(['.js', '.ts', '.json', '.md', '.yaml', '.yml', '.html']);

function projectSettings(file, python) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const names = fs.readdirSync(dir);
    const config = names.find((name) => python
      ? ['ruff.toml', '.ruff.toml', 'pyproject.toml'].includes(name)
      : /^(?:\.prettierrc(?:\..+)?|prettier\.config\..+|\.editorconfig|\.prettierignore)$/.test(name));
    if (config) return path.join(dir, config);
    if (!python && names.includes('package.json')) {
      const candidate = path.join(dir, 'package.json');
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || stat.size > 1024 * 1024) return candidate;
      const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (pkg && Object.hasOwn(pkg, 'prettier')) return candidate;
    }
    if (names.includes('.git') || path.dirname(dir) === dir) return null;
  }
}

// The lines of one table of a config.toml that Codex wrote, or null. A table that
// is there twice, or that is written in any other way, is not found.
function tomlTable(text, name) {
  const lines = text.split(/\r?\n/);
  const at = lines.indexOf(`[${name}]`);
  if (at < 0 || lines.indexOf(`[${name}]`, at + 1) >= 0) return null;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => /^\s*\[/.test(line));
  return end < 0 ? rest : rest.slice(0, end);
}

// Whether Codex has auto-stage switched on and its hook approved, from the
// config.toml where it keeps that. Only read, and anything unclear is a no.
function autoStageInCodex(cwd, install = pluginInstall()) {
  try {
    if (!install) return false;
    const config = fs.readFileSync(path.join(install.home, 'config.toml'), 'utf8');
    if (!tomlTable(config, `plugins."${install.id}"`)?.includes('enabled = true')) return false;
    const hook = tomlTable(config, `hooks.state."${install.id}:hooks/codex-hooks.json:post_tool_use:0:0"`);
    if (!hook?.some((line) => line.startsWith('trusted_hash = "')) || hook.includes('enabled = false')) return false;
    // The settings of a project come before those of the user.
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      const file = path.join(dir, '.codex', 'config.toml');
      if (fs.existsSync(file) && fs.realpathSync(path.dirname(file)) !== install.home && fs.readFileSync(file, 'utf8').includes(install.id)) return false;
      if (path.dirname(dir) === dir) return true;
    }
  } catch {
    return false;
  }
}

// Git for restage, with the limits auto-stage has in Codex: hooks run outside the
// sandbox, so no filter, monitor or hook may start, and only the repository of the
// session is touched. Throws for a file outside those limits.
function gitFor(cwd, file) {
  const options = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${os.devNull}`, '--literal-pathspecs'];
  const dir = path.dirname(file);
  const git = (from, args, input) => execFileSync('git', [...options, ...args], { cwd: from, input, encoding: 'utf8', stdio: 'pipe', timeout: 10000, maxBuffer: Infinity });
  const root = (from) => fs.realpathSync(git(from, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  if (root(cwd) !== root(dir)) throw new Error('a different repository');
  if (hasFilter((args) => git(dir, args), file)) throw new Error('a filtered file');
  let keys = '';
  try { keys = git(dir, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$']); } catch (e) { if (e.status !== 1) throw e; }
  const drivers = keys.split('\0').filter(Boolean);
  // `-c` ends the name at the first `=`.
  if (drivers.some((key) => key.includes('='))) throw new Error('a filter that cannot be switched off');
  const off = drivers.flatMap((key) => ['-c', `${key}=`]);
  return (args, input) => git(dir, [...off, ...args], input);
}

// An error whose text was chosen here, so that it may go into the log.
const known = (text) => Object.assign(new Error(text), { known: true });

const main = () => run('format-code', (data) => {
  const files = new Set(changes(data).filter((c) => c.kind !== 'delete').map((c) => path.resolve(data.cwd, c.path)));
  let prettierVersion;
  for (const file of files) {
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.py' && !prettier.has(ext)) continue;
      const config = projectSettings(file, ext === '.py');
      if (config) {
        record('format-code', { level: 'SKIP', file, reason: 'Project formatter settings require a sandboxed formatter command', config, session_id: data.session_id });
        continue;
      }
      if (prettier.has(ext)) {
        if (!prettierVersion) prettierVersion = spawnSync('prettier', ['--version'], { cwd: __dirname, encoding: 'utf8', timeout: 10000 });
        if (prettierVersion.status !== 0 || !/^3\.\d+\.\d+$/.test(prettierVersion.stdout.trim())) throw known('Codex formatting requires Prettier 3 on PATH');
      }
      // Hooks run outside the agent sandbox. Never load workspace config or plugins.
      const commands = ext === '.py'
        ? [['ruff', 'format', '--isolated', '--no-cache', '--quiet', file]]
        : prettier.has(ext) ? [['prettier', '--no-config', '--no-editorconfig', '--write', file]] : [];
      let staging;
      for (const [command, ...args] of commands) {
        const before = fs.readFileSync(file);
        const result = spawnSync(command, args, { cwd: __dirname, encoding: 'utf8', timeout: 10000 });
        const failed = failure(command, result);
        if (failed) throw known(failed);
        const after = fs.readFileSync(file);
        if (!before.equals(after) && mayStage(() => autoStageInCodex(data.cwd))) {
          let git;
          try { git = gitFor(data.cwd, file); } catch {}
          staging = git && restage(file, before, after, git);
        }
      }
      if (commands.length) record('format-code', { level: 'FORMATTED', file, session_id: data.session_id });
      if (staging) record('format-code', { ...staging, file, session_id: data.session_id });
    } catch (error) {
      record('format-code', { level: 'ERROR', file, error: error.known ? error.message : `the file could not be formatted${codeOf(error)}`, session_id: data.session_id });
    }
  }
});

if (require.main === module) main();
else module.exports = { autoStageInCodex };
