/**
 * Heredoc text written to a script is still refused when it loads, reads or copies a secret file. The
 * reason says that the text of the script is the cause, and only when it is. It keeps the words of the
 * rule whose id is shown, whatever else the text matches. The verdict, the id and the level do not change.
 */
require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '../protect-secrets.js');
const PACK = path.join(__dirname, '../../guard-pack/guard-pack.js');
const GUARDS = { 'protect-secrets': require(SCRIPT), 'guard-pack': require('../../guard-pack/lib/protect-secrets.js') };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'script-text-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const heredoc = (head, body, tail = '') => `${head} <<'EOF'\n${body}\nEOF${tail}`;
const DEPLOY = heredoc('cat > deploy.sh', '#!/bin/sh\nset -a\nsource .env\nset +a\nnpm run deploy', '\nchmod +x deploy.sh');
const WHY = ' Text written to a script, hook, shell profile or system file is checked, because it can run later.';
const matched = (reason, kind = 'script') => `The text of the ${kind} this command writes matched this rule: ${reason}.${WHY}`;
const LOADS = 'Sourcing .env loads secrets';
const READS = 'Reading .env file exposes secrets';
const holds = (reason, kind = 'script') => `The text of the ${kind} this command writes holds a name this rule covers: ${reason}.${WHY}`;

// [command, id, level, reason] at the level high
const FROM_THE_SCRIPT = [
  [DEPLOY, 'cat-env', 'critical', holds(READS)],
  [heredoc('cat > deploy.sh', 'source .env'), 'cat-env', 'critical', holds(READS)],
  [heredoc('cat >> "$HOME/bin/deploy.sh"', '. ./.env'), 'cat-env', 'critical', holds(READS)],
  ["cat <<'EOF' > deploy.sh\nsource .env\nEOF", 'cat-env', 'critical', holds(READS)],
  ['cat > deploy.sh <<EOF\nsource .env\nEOF', 'cat-env', 'critical', holds(READS)],
  [heredoc('mkdir -p bin && cat > bin/deploy.sh', 'source .env', '\nbash bin/deploy.sh'), 'cat-env', 'critical', holds(READS)],
  [heredoc('tee deploy.sh', 'source .env'), 'source-env', 'high', matched(LOADS)],
  ["cat <<'EOF' | tee -a deploy.sh\nsource .env\nEOF", 'source-env', 'high', matched(LOADS)],
  [heredoc('cat > show.sh', 'cat .env'), 'cat-env', 'critical', matched(READS)],
  [heredoc('cat > show.sh', 'echo "$API_KEY"'), 'echo-secret-var', 'high', matched('Echoing secret variable')],
  [heredoc('cat > .git/hooks/pre-commit', 'source .env'), 'cat-env', 'critical', holds(READS, 'file')],
  [heredoc('cat >> ~/.zshrc', 'source ~/.env'), 'cat-env', 'critical', holds(READS, 'file')],
  // Two rules match the text, and the reason is that of the one that decides.
  [heredoc('cat > deploy.sh', '# needs .env\necho "$AUTHOR"'), 'cat-env', 'critical', holds(READS)],
  [heredoc('cat > deploy.sh', 'echo "$AUTHOR"'), 'echo-secret-var', 'high', matched('Echoing secret variable')],
  [heredoc('cat > deploy.sh', '# needs .env'), 'cat-env', 'critical', holds(READS)],
  [heredoc('tee deploy.sh', 'echo "$API_KEY"\nsource .env'), 'echo-secret-var', 'high', matched('Echoing secret variable')],
  [heredoc('tee deploy.sh', 'source .env\ncat id_rsa'), 'cat-ssh-key', 'critical', matched('Reading private key')],
  [heredoc('cat > a.sh', 'echo "$API_KEY"', `\n${heredoc('cat > b.sh', '. ./.env')}`), 'cat-env', 'critical', holds(READS)],
  [heredoc('cat > start.sh', '# needs a .env file\nnpm start'), 'cat-env', 'critical', holds(READS)],
];

// The command itself is a cause, or the line does not show that the text goes into a script.
const FROM_THE_COMMAND = [
  ['source .env', 'source-env', 'Sourcing .env loads secrets'],
  ['cat .env', 'cat-env', READS],
  [heredoc('bash', 'cat .env'), 'cat-env', READS],
  [heredoc('bash', 'source .env'), 'source-env', 'Sourcing .env loads secrets'],
  [heredoc('cat .env\ncat > deploy.sh', 'source .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh', 'source .env', '\ncat .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh', 'source .env', "\nbash <<'EOF'\ncat .env\nEOF"), 'cat-env', READS],
  ['cat > deploy.sh <<EOF\n$(cat .env)\nEOF', 'cat-env', READS],
  ['cat > deploy.sh <<EOF\n`cat .env`\nEOF', 'cat-env', READS],
  [heredoc('cat .env > deploy.sh', 'npm start'), 'cat-env', READS],
  [heredoc('cat - .env > deploy.sh', 'source .env'), 'cat-env', READS],
  [heredoc('cat 2> deploy.sh', 'source .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh 2>/dev/null', 'source .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh >&2', 'source .env'), 'cat-env', READS],
  [heredoc('tee deploy.sh', 'cat a.txt', '\necho .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh < notes.txt', 'source .env'), 'cat-env', READS],
  [heredoc('cat > deploy.sh > notes.txt', 'source .env'), 'cat-env', READS],
  ["cat > deploy.sh <<'EOF'\nsource .env", 'cat-env', READS],
  [heredoc('cat > deploy.sh', `source .env\n${'# note\n'.repeat(1200)}`), 'cat-env', READS],
  ["cat <<'EOF' | sh > deploy.sh\nsource .env\nEOF", 'source-env', 'Sourcing .env loads secrets'],
];

for (const [name, guard] of Object.entries(GUARDS)) {
  describe(`${name}: text written to a script`, () => {
    for (const [cmd, id, level, reason] of FROM_THE_SCRIPT) {
      it(`refuses, and names the script: ${JSON.stringify(cmd)}`, () => {
        const { blocked, pattern } = guard.checkBashCommand(cmd, 'high');
        assert.deepStrictEqual([blocked, pattern?.id, pattern?.level, pattern?.reason], [true, id, level, reason]);
      });
    }
    for (const [cmd, id, start] of FROM_THE_COMMAND) {
      it(`refuses, and keeps the reason of the rule: ${JSON.stringify(cmd).slice(0, 120)}`, () => {
        const { blocked, pattern } = guard.checkBashCommand(cmd, 'high');
        assert.deepStrictEqual([blocked, pattern?.id], [true, id]);
        assert.ok(pattern.reason.startsWith(start), pattern.reason);
      });
    }
    it('names the script at every level', () => {
      for (const level of ['critical', 'high', 'strict']) {
        const { blocked, pattern } = guard.checkBashCommand(DEPLOY, level);
        assert.deepStrictEqual([blocked, pattern?.id, pattern?.level], [true, 'cat-env', 'critical']);
        assert.strictEqual(pattern.reason, holds(READS));
      }
    });
    it('allows a script that names no secret, and text that is not written to a script', () => {
      for (const cmd of [heredoc('cat > deploy.sh', '#!/bin/sh\nnpm run deploy', '\nchmod +x deploy.sh'), heredoc('cat > notes.md', 'source .env'), "echo 'never cat .env'"])
        assert.strictEqual(guard.checkBashCommand(cmd, 'high').blocked, false, cmd);
    });
  });
}

describe('through the hook', () => {
  const run = (script, home, extra = {}, command = DEPLOY) => {
    const r = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: TMP, session_id: 's' }),
      encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, HOOK_SAFETY_LEVEL: 'high', ...extra },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput;
  };
  for (const [name, script, emoji, tail] of [['protect-secrets', SCRIPT, '🔐', ''], ['guard-pack', PACK, '🚨', ' (via guard-pack)']]) {
    it(`${name} denies with the reason, and logs neither the text nor the name of the script`, () => {
      const home = path.join(TMP, name);
      fs.mkdirSync(home);
      const out = run(script, home);
      assert.strictEqual(out.permissionDecision, 'deny');
      assert.strictEqual(out.permissionDecisionReason, `${emoji} [cat-env] Cannot execute: ${holds(READS)}${tail}`);
      const dir = path.join(home, '.claude', 'hooks-logs');
      const lines = fs.readdirSync(dir).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'));
      assert.strictEqual(lines.length, 1);
      assert.strictEqual(JSON.parse(lines[0]).id, 'cat-env');
      assert.doesNotMatch(lines[0], /deploy|source|npm|\.env/);
    });
  }
  for (const [name, script] of [['protect-secrets', SCRIPT], ['guard-pack', PACK]]) {
    it(`${name} explains the rule that decides, with ask mode on for high and without`, () => {
      const home = path.join(TMP, `${name}-rules`);
      const both = heredoc('cat > deploy.sh', '# needs .env\necho "$AUTHOR"');
      for (const [command, id, reason, asked] of [
        [both, 'cat-env', holds(READS), 'deny'],
        [heredoc('cat > deploy.sh', 'echo "$AUTHOR"'), 'echo-secret-var', matched('Echoing secret variable'), 'ask'],
        [heredoc('cat > deploy.sh', '# needs .env'), 'cat-env', holds(READS), 'deny'],
      ]) {
        for (const [extra, decision] of [[{}, 'deny'], [{ HOOK_ASK_HIGH: 'true' }, asked]]) {
          const out = run(script, home, extra, command);
          assert.strictEqual(out.permissionDecision, decision, command);
          assert.ok(out.permissionDecisionReason.includes(`[${id}] Cannot execute: ${reason}`), out.permissionDecisionReason);
        }
      }
    });
  }
  it('asks for a critical refusal only when critical is set to ask', () => {
    const home = path.join(TMP, 'ask');
    assert.strictEqual(run(SCRIPT, home, { HOOK_ASK_HIGH: 'true' }).permissionDecision, 'deny');
    assert.strictEqual(run(SCRIPT, home, { HOOK_ASK_CRITICAL: 'true' }).permissionDecision, 'ask');
  });
});
