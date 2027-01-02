/**
 * case-insensitive-guard in the pack: the answer to a line that it does not follow to its end.
 *
 * Run: node --test plugins/guard-pack/tests/case-limits.test.js
 */
require('../../../tests/isolate.js');
const { it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PACK = path.join(__dirname, '../guard-pack.js');
const items = Array.from({ length: 300 }, (_, i) => `new${i}`).join(' ');
const line = `echo readme.md ${items} | xargs -J % rm ${'% '.repeat(300)}`;
const ASK = { HOOK_ASK_CRITICAL: 'true', HOOK_ASK_HIGH: 'true', HOOK_ASK_STRICT: 'true' };

it('no ask setting softens a case-insensitive-guard answer to more text than it follows', () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'case-limits-')));
  try {
    for (const level of ['critical', 'high', 'strict']) for (const ask of [{}, { HOOK_ASK_CRITICAL: 'true' }, ASK]) {
      const { stdout } = spawnSync(process.execPath, [PACK], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: line }, cwd }), encoding: 'utf8', env: { ...process.env, HOOK_SAFETY_LEVEL: level, ...ask } });
      const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput;
      assert.strictEqual(permissionDecision, 'deny', `${level} ${JSON.stringify(ask)}`);
      assert.match(permissionDecisionReason, /\[too-much-text\].*\(via guard-pack\)$/);
    }
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
