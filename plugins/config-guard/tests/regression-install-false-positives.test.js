#!/usr/bin/env node
/**
 * Regression tests for config-guard.js: install(1) verb false positives (#167)
 *
 * Run: node --test plugins/config-guard/tests/regression-install-false-positives.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

delete process.env.HOOK_SAFETY_LEVEL;
delete process.env.CLAUDE_CONFIG_DIR;

const { checkBashCommand } = require('../config-guard.js');

function bashBlocked(cmd, expectedId = null, level = undefined) {
  const result = checkBashCommand(cmd, level);
  assert.strictEqual(result.blocked, true, `Expected BLOCKED but ALLOWED: ${cmd}`);
  if (expectedId) assert.strictEqual(result.id, expectedId, `Expected '${expectedId}' but got '${result.id}'`);
}

function bashAllowed(cmd, level = undefined) {
  const result = checkBashCommand(cmd, level);
  assert.strictEqual(result.blocked, false, `Expected ALLOWED but BLOCKED by '${result.id}': ${cmd}`);
}

describe('Regression: install(1) command matching (#167)', () => {
  it('allows reads containing the word install as a search term, filename, or package-manager subcommand', () => {
    for (const cmd of [
      'grep -rn install ~/.claude/plugins',
      'ls ~/.claude/plugins | grep install',
      'cat .claude/hooks/pre-install.sh',
      'npm install && cat .claude/settings.json',
      'npm install; ls .claude/hooks',
      'pnpm install && grep matcher ~/.claude/plugins/installed_plugins.json',
      'pip install pytest && cat .claude/settings.json',
      'find ~/.claude/plugins -name "*install*" -print',
      'sh -c "cat .claude/hooks/pre-install.sh"',
      'sh -c "npm install && cat .claude/settings.json"',
    ]) bashAllowed(cmd);
  });

  it('still blocks actual install(1) and ginstall(1) commands targeting protected config', () => {
    for (const cmd of [
      'install -m 644 settings.json .claude/settings.json',
      '/usr/bin/install -m 644 settings.json .claude/settings.json',
      'INSTALL -m 644 settings.json .claude/settings.json',
      'ginstall -m 644 settings.json .claude/settings.json',
      'sudo -u root install -m 644 settings.json .claude/settings.json',
      'FOO=1 env -u BAR command install settings.json .claude/settings.json',
      'echo settings.json | xargs -I{} install {} .claude/settings.json',
      '(install -m 644 settings.json .claude/settings.json)',
      'echo $(install -m 644 settings.json .claude/settings.json)',
      'echo "$(install -m 644 settings.json .claude/settings.json)"',
      'echo `install -m 644 settings.json .claude/settings.json`',
      'sh -c "install -m 644 settings.json .claude/settings.json"',
      "bash -lc 'install -m 644 settings.json .claude/settings.json'",
      "eval 'install -m 644 settings.json .claude/settings.json'",
      'if true; then install -m 644 settings.json .claude/settings.json; fi',
      'npm install && install -m 644 settings.json .claude/settings.json',
    ]) bashBlocked(cmd, 'settings-file');

    for (const cmd of [
      'find . -name "*.js" -exec install {} .claude/hooks/ \\;',
      'find . -name "*.js" -execdir /usr/bin/install {} .claude/hooks/ +',
    ]) bashBlocked(cmd, 'hook-script');
  });

  it('still blocks other move, copy, and delete verbs alongside install words', () => {
    bashBlocked('npm install && cp settings.json .claude/settings.json', 'settings-file');
    bashBlocked('mv guard.js .claude/hooks/guard.js', 'hook-script');
    bashBlocked('rm .claude/hooks/pre-install.sh', 'hook-script');
  });

  it('keeps guard-pack/lib/config-guard.js byte-identical to plugins/config-guard/config-guard.js', () => {
    const root = path.resolve(__dirname, '..', '..', '..');
    const a = fs.readFileSync(path.join(root, 'plugins/config-guard/config-guard.js'), 'utf8');
    const b = fs.readFileSync(path.join(root, 'plugins/guard-pack/lib/config-guard.js'), 'utf8');
    assert.strictEqual(b, a);
  });
});
