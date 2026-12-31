#!/usr/bin/env node
/**
 * The guards share one log, so every line has to say which guard wrote it.
 *
 * Run: node --test tests/log-hook-field.test.js
 */

require('./isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REFUSED = [
  ['block-dangerous-commands', 'Bash', { command: 'rm -rf /' }],
  ['git-safety', 'Bash', { command: 'git push --force origin main' }],
  ['protect-tests', 'Bash', { command: 'rm tests/a.test.js' }],
  ['protect-secrets', 'Read', { file_path: '.env' }],
  ['config-guard', 'Bash', { command: 'rm .claude/settings.json' }],
];

describe('log lines name the guard that wrote them', () => {
  let repo;
  before(() => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'log-hook-repo-')));
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  });
  after(() => fs.rmSync(repo, { recursive: true, force: true }));

  for (const [guard, tool, input] of REFUSED) {
    it(guard, () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'log-hook-home-'));
      try {
        const run = spawnSync('node', [path.join(__dirname, '..', 'plugins', guard, `${guard}.js`)], {
          cwd: repo,
          env: { ...process.env, HOME: home, USERPROFILE: home },
          input: JSON.stringify({ tool_name: tool, tool_input: input, session_id: 'log-hook', cwd: repo }),
          encoding: 'utf8',
        });
        assert.strictEqual(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, 'deny');
        const dir = path.join(home, '.claude', 'hooks-logs');
        const lines = fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
        assert.ok(lines.length > 0, 'the refusal is logged');
        assert.deepStrictEqual([...new Set(lines.map((l) => l.hook))], [guard]);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  }
});
