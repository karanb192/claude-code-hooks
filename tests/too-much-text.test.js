#!/usr/bin/env node
/**
 * A line can stand for far more text than it holds: each a=$a$a doubles what $a
 * is. A guard follows such a line up to a bound and refuses it past that, at
 * every level and under every setting.
 *
 * Run: node --test tests/too-much-text.test.js
 */

require('./isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep } = require('./growth.js');

const ROOT = path.resolve(__dirname, '..');
const file = (g) => path.join(ROOT, 'plugins', g, `${g}.js`);
const GUARDS = {
  'git-safety': { check: (guard, command, level) => guard.checkCommand(command, 'feature', level), danger: 'git push --force', id: 'force-push' },
  'block-dangerous-commands': { check: (guard, command, level) => guard.checkCommand(command, level), danger: 'rm -rf ~', id: 'rm-home' },
  'protect-secrets': { check: (guard, command, level) => guard.checkBashCommand(command, level), danger: 'cat .env', id: 'cat-env' },
};
const LEVELS = ['critical', 'high', 'strict'];
const doubled = (n, last = 'true') => `a=xx;${'a=$a$a;'.repeat(n)}${last}`;
const idOf = ({ blocked, pattern }) => (blocked ? pattern.id : null);

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'too-much-text-')));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const hook = (args, command, extra = {}) => {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') };
  for (const key of Object.keys(env)) if (/^(HOOK_|CONFIG_GUARD_)/.test(key)) delete env[key];
  return spawnSync(process.execPath, [path.join(ROOT, args[0]), ...args.slice(1)], {
    env: { ...env, ...extra }, cwd: home, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home }),
  });
};

describe('a line that expands to far more text than it holds', () => {
  for (const [name, { check, danger, id }] of Object.entries(GUARDS)) {
    const guard = require(file(name));
    let least = 1;
    while (least < 60 && !check(guard, doubled(least), 'critical').blocked) least++;

    it(`${name}: is refused from the first doubling past the bound, at every level`, () => {
      assert.ok(least < 20, `${least} doublings`);
      for (const level of LEVELS) {
        for (const n of [least, least + 1, 60, 3000]) {
          const verdict = check(guard, doubled(n), level);
          assert.strictEqual(idOf(verdict), 'too-much-text', `${level}, ${n}`);
          assert.match(verdict.pattern.reason, /expands to more text than the guard follows.*Split it/);
        }
      }
    });
    it(`${name}: is judged as any other line one doubling before that`, () => {
      assert.strictEqual(idOf(check(guard, doubled(least - 1), 'strict')), null);
      const before = doubled(least - 2, danger);
      assert.strictEqual(idOf(check(guard, before, 'strict')), id);
    });
    it(`${name}: is refused in the other forms too`, () => {
      for (const command of [
        `a=xx;${'a=$b$b;b=$a$a;'.repeat(20)}true`, `a=xx;${'a="${a}${a}";'.repeat(30)}true`, `a=${'x'.repeat(3000)};echo ${'$a '.repeat(3000)}`,
        `bash -c '${doubled(30)}'`, `bash <<'E'\n${doubled(30)}\nE\n`, `cat <<'E'\r\n$(a)\nE\r\n${doubled(30)}`,
      ]) assert.strictEqual(idOf(check(guard, command, 'critical')), 'too-much-text', command.slice(0, 60));
    });
    it(`${name}: leaves a name that is used often alone`, () => {
      const script = `root=/srv/app/releases/current\n${'mkdir -p "$root/logs" && ls "$root/logs"\n'.repeat(200)}`;
      assert.strictEqual(idOf(check(guard, script, 'strict')), null);
    });
    it(`${name}: is answered in time that grows in step with it`, () => {
      assertInStep(file(name), check, [
        ['doubling', 6000, (n) => doubled(n)],
        ['two names in turn', 4000, (n) => `a=xx;${'a=$b$b;b=$a$a;'.repeat(n)}`],
        ['one long value used often', 8000, (n) => `a=${'x'.repeat(n)};${'$a '.repeat(n)}`],
        ['a value that grows', 4000, (n) => `a=x;${"a=${a}'y';$a ".repeat(n)}`],
      ].map(([kind, size, input]) => ({ id: kind, size, input, given: 'strict' })));
    });
    it(`${name}: is denied by the hook, whatever is set`, () => {
      const ask = { HOOK_ASK_CRITICAL: 'true', HOOK_ASK_HIGH: 'true', HOOK_ASK_STRICT: 'true' };
      for (const extra of [{}, { HOOK_SAFETY_LEVEL: 'critical' }, ask, { HOOK_FAIL_OPEN: 'true' }]) {
        const { permissionDecision, permissionDecisionReason } = JSON.parse(hook([`plugins/${name}/${name}.js`], doubled(40), extra).stdout).hookSpecificOutput;
        assert.strictEqual(permissionDecision, 'deny', JSON.stringify(extra));
        assert.match(permissionDecisionReason, /\[too-much-text\]/);
      }
    });
  }

  it('guard-pack denies it, whatever is set, on Claude Code and on Codex', () => {
    for (const extra of [{}, { HOOK_ASK_CRITICAL: 'true' }, { HOOK_FAIL_OPEN: 'true' }]) {
      const { permissionDecision, permissionDecisionReason } = JSON.parse(hook(['plugins/guard-pack/guard-pack.js'], doubled(40), extra).stdout).hookSpecificOutput;
      assert.strictEqual(permissionDecision, 'deny', JSON.stringify(extra));
      assert.match(permissionDecisionReason, /\[too-much-text\]/);
      const codex = hook(['plugins/guard-pack/guard-pack.js', '--host', 'codex'], doubled(40), extra);
      assert.strictEqual(codex.status, 2, codex.stderr);
      assert.match(codex.stderr, /\[too-much-text\]/);
    }
  });
  it('config-guard, which does not follow what a name stands for, answers it in time that grows in step', () => {
    assertInStep(file('config-guard'), (guard, command) => guard.checkTool('Bash', { command }, 'strict', '/').blocked, [
      { id: 'doubling', size: 6000, input: (n) => doubled(n), verdict: false },
      { id: 'doubling and a write', size: 6000, input: (n) => doubled(n, 'echo {} > .claude/settings.json'), verdict: true },
    ]);
  });
});
