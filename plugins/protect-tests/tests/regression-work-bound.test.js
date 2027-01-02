#!/usr/bin/env node
/**
 * protect-tests counts the work it does for a line, and refuses a line that costs
 * more than a fixed amount. Below the bound a line gets the verdict it would get
 * without one. Above it the line is refused at every level, whatever it holds.
 *
 * Run: node --test plugins/protect-tests/tests/regression-work-bound.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const PACK = path.join(__dirname, '../../guard-pack/guard-pack.js');
const { checkTool, formatDenyReason, workDone, MOST_WORK } = require(SCRIPT);

const LEVELS = ['critical', 'high', 'strict'];
const REPO = '/protect-tests-no-such-folder/app';
// Numbers of one length, so that every item costs the same.
const many = (piece, size) => Array.from({ length: size }, (_, i) => piece(1000000 + i)).join('');
const WAYS = {
  'operands': n => `eslint ${many(i => `src/f${i}.js `, n)}; `,
  'names with a variable': n => `cat ${many(i => `f${i}"$v" `, n)}; `,
  'redirects': n => `: ${many(i => `> f${i} `, n)}; `,
  'heredocs': n => many(i => `cat > f${i} <<E\n$a\nE\n`, n),
  'commands': n => many(i => `mkdir d${i}; `, n),
  'programs that start another one': n => many(() => `${'sudo '.repeat(100)}ls; `, Math.ceil(n / 100)),
};
const verdict = (command, level = 'critical') => { const { blocked, id, level: of } = checkTool('Bash', { command }, level, REPO); return blocked ? `${id}/${of}` : 'allow'; };
const costs = (command) => { verdict(command); return workDone(); };

// The longest start of each kind that stays below the bound, and one a little longer.
const aroundTheBound = (way) => {
  const each = (costs(way(4000)) - costs(way(2000))) / 2000;
  const most = Math.floor(MOST_WORK / each);
  return { under: way(Math.floor(most * 0.97)), over: way(Math.ceil(most * 1.03)) };
};
const names = Object.keys(WAYS);
const PAIRS = names.flatMap((a, i) => names.slice(i + 1).map(b => [`${a} and ${b}`, n => WAYS[a](n) + WAYS[b](n)]));
const STARTS = [...Object.entries(WAYS), ...PAIRS].map(([name, way]) => ({ name, ...aroundTheBound(way) }));
const LINES = { 'npm test': 'allow', 'echo "it(1)" > tests/a.test.js': 'allow', 'rm tests/a.test.js': 'delete-test/critical', ': > tests/a.test.js': 'delete-test/critical' };

describe('the work for one line has a bound', () => {
  it('gives a line below the bound the verdict it has on its own', () => {
    for (const { name, under } of STARTS) {
      const work = costs(`${under}npm test`);
      assert.ok(work > MOST_WORK * 0.9 && work <= MOST_WORK, `${name}: ${work}`);
      for (const [line, expected] of Object.entries(LINES)) assert.strictEqual(verdict(under + line), expected, `${name}, then ${line}`);
    }
  });

  it('refuses a line above the bound at every level', () => {
    for (const { name, over } of STARTS) for (const level of LEVELS) for (const [line, alone] of Object.entries(LINES)) {
      if (level !== 'critical' && line !== 'npm test') continue;
      // A delete that is found before the work is used up keeps its own reason.
      const expected = alone === 'allow' ? ['too-much-text/critical'] : ['too-much-text/critical', alone];
      const given = verdict(over + line, level);
      assert.ok(expected.includes(given), `${level}: ${name}, then ${line}: ${given}`);
    }
  });

  it('says what to do about it', () => {
    const result = checkTool('Bash', { command: STARTS[0].over }, 'critical', REPO);
    assert.strictEqual(formatDenyReason(result), '[too-much-text] this line is too long for the guard to follow. Split it into shorter commands.');
  });

  it('is denied by the hook and by guard-pack, and no ask setting makes it a question', () => {
    const command = `${STARTS[2].over}npm test`;
    for (const script of [SCRIPT, PACK]) for (const level of LEVELS) for (const ask of ['false', 'true']) {
      const env = { ...process.env, HOOK_SAFETY_LEVEL: level, HOOK_ASK_CRITICAL: ask, HOOK_ASK_HIGH: ask, HOOK_ASK_STRICT: ask };
      const { stdout } = spawnSync(process.execPath, [script], { env, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: REPO }) });
      const { permissionDecision, permissionDecisionReason } = JSON.parse(stdout).hookSpecificOutput;
      assert.strictEqual(permissionDecision, 'deny', `${path.basename(script)} at ${level}, ask ${ask}`);
      assert.match(permissionDecisionReason, /\[too-much-text\]/);
    }
  });

  it('starts again for each line', () => {
    verdict(STARTS[0].over);
    assert.strictEqual(verdict('npm test'), 'allow');
    assert.ok(workDone() < 1000);
  });

  it('allows long lines that people write', () => {
    const source = many(i => `  const value${i} = compute(${i}, { name: "item ${i}" }); // it's one step\n`, 7000);
    const everyday = {
      'a file of 500,000 characters': `cat > src/big.js <<'EOF'\n${source}EOF`,
      'the same with variables': `cat > src/big.js <<EOF\n${source.replace(/value/g, '$value')}EOF`,
      'a test of 500,000 characters': `cat > tests/big.test.js <<'EOF'\n${source}EOF`,
      '10,000 file names': `eslint ${many(i => `src/components/part${i}/index.ts `, 10000)}`,
      '2,000 commands': many(i => `mkdir -p dist/a${i}; cp src/a${i}.js dist/a${i}/\n`, 2000),
    };
    for (const [name, command] of Object.entries(everyday)) {
      assert.strictEqual(verdict(command, 'strict'), 'allow', name);
      assert.ok(workDone() < MOST_WORK / 2, `${name}: ${workDone()}`);
    }
  });
});
