#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { changes, record, run } = require('./lib/codex-workflow');
const { parsePatch } = require('./lib/host');
const { undoHunks, updateHunks } = require('./lib/undo-patch');
const { codeOf, failure, hasFilter, mayStage, restage } = require('./format-code');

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

// Codex also applies a patch whose old lines differ from the file in blank lines,
// in spaces around a line, or in these characters.
const loosely = (text) => text.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"')
  .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, ' ').split('\n').map((line) => line.trim()).filter(Boolean).join('\n');

// What each file held before the patch: a function of its text and stat from after
// the patch. It gives null for no file, and undefined when it cannot be known.
function textsBefore(cwd, command) {
  const patch = parsePatch(command);
  if (!patch.ok) return () => undefined;
  const updates = updateHunks(command);
  const named = patch.ops.flatMap((op) => [op.path, op.moveTo]).filter((name) => name !== undefined).map((name) => path.resolve(cwd, name));
  const hunks = new Map(patch.ops.filter((op) => op.kind === 'update').map((op, i) => [path.resolve(cwd, op.moveTo ?? op.path), op.moveTo === undefined && updates[i]]));
  return (file, text, stat) => {
    if (named.filter((name) => name === file).length !== 1) return undefined;
    if (hunks.get(file)) {
      const before = undoHunks(text, hunks.get(file));
      return before !== undefined && loosely(before) !== loosely(text) ? before : undefined;
    }
    // An added file, or the new name of a moved one. The event does not say
    // whether it replaced a file; one that is older than the patch was there.
    return stat.mtimeMs - stat.birthtimeMs < 1000 ? null : undefined;
  };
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

run('format-code', (data) => {
  const files = new Set(changes(data).filter((c) => c.kind !== 'delete').map((c) => path.resolve(data.cwd, c.path)));
  const textBefore = textsBefore(data.cwd, data.tool_input?.command ?? data.tool_input?.input);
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
        const edited = fs.readFileSync(file), stat = fs.lstatSync(file);
        const result = spawnSync(command, args, { cwd: __dirname, encoding: 'utf8', timeout: 10000 });
        const failed = failure(command, result);
        if (failed) throw known(failed);
        const after = fs.readFileSync(file);
        if (!edited.equals(after) && mayStage()) {
          let git;
          try { git = gitFor(data.cwd, file); } catch {}
          staging = git && restage(file, edited, after, textBefore(file, edited.toString('utf8'), stat), git);
        }
      }
      if (commands.length) record('format-code', { level: 'FORMATTED', file, session_id: data.session_id });
      if (staging) record('format-code', { ...staging, file, session_id: data.session_id });
    } catch (error) {
      record('format-code', { level: 'ERROR', file, error: error.known ? error.message : `the file could not be formatted${codeOf(error)}`, session_id: data.session_id });
    }
  }
});
