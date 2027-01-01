#!/usr/bin/env node
// Hook latency benchmark. Times each PreToolUse/PostToolUse hook plugin in
// plugins/ end-to-end: fresh Node process per invocation, realistic
// event JSON on stdin, verdict read from stdout. See bench/README.md.
//
// Usage: node bench/run.mjs [--n=20] [--write]

import { spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const N = Number((process.argv.find(a => a.startsWith('--n=')) || '--n=20').slice(4));
const WRITE = process.argv.includes('--write');
if (!Number.isInteger(N) || N < 1) {
  console.error('invalid --n: expected a positive integer, e.g. --n=20');
  process.exit(1);
}

// Sandbox HOME so hook logs (~/.claude/hooks-logs) never touch the real home,
// plus a throwaway git repo so auto-stage exercises its real staging path.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-bench-'));
const repoDir = path.join(sandbox, 'repo');
fs.mkdirSync(repoDir);
// Every command of the run gets this environment. A GIT_ variable of the caller,
// such as GIT_INDEX_FILE, would point it at another repository, and a guard's own
// setting, such as CONFIG_GUARD_ALLOW, would have it skip the work that is timed.
// So would FORMAT_CODE_STAGE=off: the formatter then leaves out two git calls.
// CLAUDE_CONFIG_DIR, CLAUDE_PROJECT_DIR and CODEX_HOME would send a hook to the
// caller's real folders, past the HOME set here.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT_|HOOK_|CONFIG_GUARD_|SPAWN_CAP_|FORMAT_CODE_|CLAUDE_|CODEX_)/i.test(name)));
Object.assign(env, { HOME: sandbox, USERPROFILE: sandbox, GIT_CONFIG_NOSYSTEM: '1' });
execSync('git init -q && git config user.email bench@bench && git config user.name bench', { cwd: repoDir, env });
const stagedFile = path.join(repoDir, 'file.js');
fs.writeFileSync(stagedFile, 'console.log("bench");\n');
execSync('git add file.js', { cwd: repoDir, env });
// Deliberately unformatted so format-code's ruff run has real work every sample.
const pyFile = path.join(repoDir, 'script.py');
const PY_UNFORMATTED = 'x=1\ny  =  2\n';

const base = { session_id: 'bench-session', cwd: repoDir, permission_mode: 'default' };

// One benign payload per hook, shaped like the hook's own test fixtures.
// Each must take the clean allow path (exit 0, no deny/ask in the verdict).
const HOOKS = [
  {
    script: 'plugins/block-dangerous-commands/block-dangerous-commands.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'git status && ls -la src/' } },
  },
  {
    script: 'plugins/case-insensitive-guard/case-insensitive-guard.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'mkdir -p dist && mv notes.txt dist/archive.txt && rm -rf dist/cache' } },
  },
  {
    script: 'plugins/git-safety/git-safety.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'git status --short && git log --oneline -3' } },
  },
  {
    script: 'plugins/protect-secrets/protect-secrets.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Read',
      tool_input: { file_path: path.join(repoDir, 'src', 'index.js') } },
  },
  {
    script: 'plugins/protect-tests/protect-tests.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: path.join(repoDir, 'src', 'app.js'), content: 'module.exports = () => 42;\n' } },
  },
  {
    script: 'plugins/config-guard/config-guard.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'git status && ls -la src/' } },
  },
  {
    // The PreToolUse enforcement arm: with no lockdown flag for the session,
    // this is its cost on every tool call for anyone who installs it.
    script: 'plugins/instructions-audit/instructions-audit.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'git status && ls -la src/' } },
  },
  {
    // All seven guards in one process. A Bash payload exercises the six pattern
    // guards (the spawn cap returns on its tool-name compare). The rows above
    // have payloads of their own and each ran alone, so they do not add up to
    // what the separate plugins cost on this call.
    script: 'plugins/guard-pack/guard-pack.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'git status && ls -la src/' } },
  },
  {
    // Spawn budget: reads and appends the session ledger on every call, so
    // the sample measures the real per-spawn cost. Caps are raised so N
    // samples never cross the ask threshold (a verdict aborts the run).
    script: 'plugins/subagent-spawn-cap/subagent-spawn-cap.js',
    payload: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Agent',
      tool_input: { description: 'bench', prompt: 'list the files', subagent_type: 'Explore' } },
    env: { SPAWN_CAP_ASK: '100000', SPAWN_CAP_DENY: '100000' },
  },
  {
    script: 'plugins/auto-stage/auto-stage.js',
    payload: { ...base, hook_event_name: 'PostToolUse', tool_name: 'Write',
      tool_input: { file_path: stagedFile } },
    // Each sample is an edit that has to be staged: the file goes back and forth
    // between two contents, and the event has the text from before, which
    // auto-stage compares with the index.
    prepare() {
      const originalFile = fs.readFileSync(stagedFile, 'utf8');
      const content = originalFile.includes('bench') ? 'console.log("other");\n' : 'console.log("bench");\n';
      fs.writeFileSync(stagedFile, content);
      Object.assign(this.payload, { tool_input: { file_path: stagedFile, content }, tool_response: { type: 'update', filePath: stagedFile, originalFile } });
    },
    verify: () => {
      if (execSync('git show :file.js', { cwd: repoDir, env, encoding: 'utf8' }) !== fs.readFileSync(stagedFile, 'utf8')) {
        throw new Error('auto-stage: the sample edit was not staged');
      }
    },
  },
  {
    script: 'plugins/format-code/format-code.js',
    payload: { ...base, hook_event_name: 'PostToolUse', tool_name: 'Write',
      tool_input: { file_path: pyFile, content: PY_UNFORMATTED } },
    prepare: () => fs.writeFileSync(pyFile, PY_UNFORMATTED),
    // The hook swallows a missing formatter (exit 0, '{}'), which would bench a
    // no-op. Prove ruff really reformatted the sample or refuse to report.
    verify: () => {
      if (fs.readFileSync(pyFile, 'utf8') === PY_UNFORMATTED) {
        throw new Error('format-code: ruff did not reformat the sample; install ruff (CI does)');
      }
    },
  },
];

// Node starting, reading the same kind of input and ending, with no hook in it.
// What a hook's row is above this is the hook's own share.
const emptyScript = path.join(sandbox, 'empty.js');
fs.writeFileSync(emptyScript, '');
function invokeNodeAlone() {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(process.execPath, [emptyScript], { input: JSON.stringify(HOOKS[0].payload), encoding: 'utf8', env });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (res.status !== 0) throw new Error(`node exited ${res.status}: ${res.stderr}`);
  return ms;
}

function invoke(hook) {
  const t0 = process.hrtime.bigint();
  const res = spawnSync(process.execPath, [path.join(ROOT, hook.script)], {
    input: JSON.stringify(hook.payload),
    encoding: 'utf8',
    env: { ...env, ...(hook.env || {}) },
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (res.status !== 0) throw new Error(`${hook.script} exited ${res.status}: ${res.stderr}`);
  const verdict = JSON.parse(res.stdout);
  // PreToolUse verdicts use hookSpecificOutput.permissionDecision; PostToolUse
  // blocks use a top-level decision field. Either one means the payload was
  // not benign to the hook.
  const decision = verdict.hookSpecificOutput?.permissionDecision ?? verdict.decision;
  if (decision) throw new Error(`${hook.script} returned "${decision}" for a benign payload`);
  return ms;
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return {
    median: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2,
    min: s[0],
    max: s[s.length - 1],
    mean: s.reduce((a, b) => a + b, 0) / s.length,
  };
}

const rows = [];
const alone = [];
try {
  invokeNodeAlone(); // warm-up, discarded
  for (const hook of HOOKS) {
    hook.prepare?.();
    invoke(hook); // warm-up, discarded
    hook.verify?.();
    const samples = [];
    // Node alone is timed next to every sample: a machine's speed drifts by
    // more over a run than some hooks add.
    const beside = [];
    for (let i = 0; i < N; i++) {
      beside.push(invokeNodeAlone());
      hook.prepare?.();
      samples.push(invoke(hook));
      hook.verify?.();
    }
    alone.push(...beside);
    const row = stats(samples);
    rows.push({ name: path.basename(hook.script), ...row, above: row.median - stats(beside).median });
  }
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

const nodeAlone = stats(alone);
const fmt = v => v.toFixed(1);
const table = [
  '| Hook | Median (ms) | Above Node alone | Min | Max | Mean |',
  '|------|------------:|-----------------:|----:|----:|-----:|',
  `| Node alone (an empty script) | ${fmt(nodeAlone.median)} | | ${fmt(nodeAlone.min)} | ${fmt(nodeAlone.max)} | ${fmt(nodeAlone.mean)} |`,
  ...rows.map(r => `| ${r.name} | ${fmt(r.median)} | ${fmt(r.above)} | ${fmt(r.min)} | ${fmt(r.max)} | ${fmt(r.mean)} |`),
].join('\n');

console.log(table);

if (WRITE) {
  const doc = `# Hook latency results

- Machine: ${os.cpus()[0].model} (${os.platform()} ${os.arch()})
- Node: ${process.version}
- Date: ${new Date().toISOString().slice(0, 10)}
- Samples: 1 warm-up (discarded) + N=${N} per hook, fresh process per invocation; Node alone is timed once beside every sample

${table}

Single-machine spot measurement. The first row is Node starting and ending with
no hook in it, which differs a lot between machines and Node builds. "Above Node
alone" is a hook's median less the median of the Node-alone samples timed beside
it: the hook's own share. Treat the medians as what a call typically cost on
this machine, not as a limit and not as a cross-machine latency ladder.

Reproduce: \`node bench/run.mjs --n=${N} --write\`
`;
  fs.writeFileSync(path.join(ROOT, 'bench', 'RESULTS.md'), doc);
  console.log('\nWrote bench/RESULTS.md');
}
