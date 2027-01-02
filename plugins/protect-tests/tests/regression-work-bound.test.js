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
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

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

// The guard with a listener for every cost that is charged.
function listeningGuard() {
  const opening = 'function charge(members, characters = 0) {\n';
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.strictEqual(source.split(opening).length, 2);
  const copy = new Module(SCRIPT);
  copy.filename = SCRIPT;
  copy.paths = Module._nodeModulePaths(path.dirname(SCRIPT));
  copy._compile(source.replace(opening, `${opening}  module.exports.onCharge?.(members, characters);\n`), SCRIPT);
  return copy.exports;
}
const below = (folderLength, rest) => `cd /${'d'.repeat(folderLength - 1)}; ${rest}`;
const answers = (command, level = 'high') => { const { blocked, id } = checkTool('Bash', { command }, level, REPO); return { id: blocked ? id : 'allow', work: workDone() }; };

describe('the count of the work is exact and only goes up', () => {
  const TOO_MANY = 2 ** 31; // from here on a 32-bit number is negative

  it('on both sides of 2^31 for operands below a long folder', () => {
    for (const length of [4096, 1000]) {
      const edge = Math.ceil(TOO_MANY / (length * 5)); // five eighths of a unit for each character of each resolved operand
      for (const operands of [edge - 1, edge, edge + 1, 2 * edge, 2 * edge + 1]) {
        for (const program of ['rm', 'git rm', 'rm -rf']) {
          const { id, work } = answers(below(length, `${program} ${'a '.repeat(operands)}`));
          assert.strictEqual(id, 'too-much-text', `${program} of ${operands} names below ${length} characters: ${work}`);
          assert.ok(work > MOST_WORK, `${work}`);
        }
      }
    }
  });

  it('on both sides of 2^31 for the names of two brace lists', () => {
    for (const names of [46340, 46341, 65536]) {
      const list = `{${'a,'.repeat(names - 1)}a}`;
      const { id, work } = answers(`rm ${list}${list}`);
      assert.strictEqual(id, 'too-much-text', `${names} names twice`);
      assert.ok(work > MOST_WORK, `${work}`);
    }
  });

  it('on both sides of 2^31 for text that stands for a long folder', () => {
    for (const times of [3000, 2 ** 19 - 1, 2 ** 19, 2 ** 19 + 1]) {
      const { id, work } = answers(below(4096, `echo '${'$PWD/'.repeat(times)}'`));
      assert.strictEqual(id, 'too-much-text', `${times} times`);
      assert.ok(work > MOST_WORK, `${work}`);
    }
  });

  it('for the size of a file, whatever the disk says it is', () => {
    const line = "echo 'it.skip(1)' > tests/a.test.js";
    const sized = (size) => {
      const { statSync, readFileSync } = fs;
      fs.statSync = () => ({ size, isFile: () => true, isDirectory: () => false });
      fs.readFileSync = () => '';
      try { return answers(line); } finally { Object.assign(fs, { statSync, readFileSync }); }
    };
    for (const size of [2 ** 31 - 1, 2 ** 31, 3e9, 2 ** 40]) { // too large to be read
      const { id, work } = sized(size);
      assert.ok(work > 0 && work < MOST_WORK, `${size}: ${id}, ${work}`);
    }
    // A cost that is no count is refused, also where the check catches its own errors.
    for (const size of [-1, -3e9, NaN, -Infinity]) assert.strictEqual(sized(size).id, 'too-much-text', `${size}`);
  });

  it('for random lines: no cost is negative, and they add up', () => {
    const guard = listeningGuard();
    let state = 20270102; // mulberry32
    const random = (n) => { state = (state + 0x6D2B79F5) >>> 0; let t = Math.imul(state ^ (state >>> 15), state | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
    const pick = (list) => list[random(list.length)];
    const pieces = ['a ', 'tests/a.test.js ', '$PWD/ ', '"$v" ', '{a,b} ', '> f ', '2>&1 ', '; rm a ', '; mv a b ', '; cd a ', '; cd .. ', '| xargs rm ', '$(a) ', '<<E\na\nE\n', '; sed -i s/a/b/ ', '; tee ', '; cp /dev/null ', 'sudo ', '; git rm ', '; tar --remove-files -cf t ', "'it.skip(' ", '\n', '; pushd a ', '*.a ', '~/a '];
    const seen = new Set();
    for (let n = 0; n < 600; n++) {
      const unit = Array.from({ length: 1 + random(3) }, () => pick(pieces)).join('');
      const command = random(12)
        ? (random(3) ? '' : below(2 + random(4094), '')) + (pick(['', 'rm ', 'echo ']) + unit).repeat(10 ** (1 + random(4)) * (1 + random(3)))
        // As many short names below a long folder as the reader takes before the bound.
        : below(3700 + random(396), pick(['rm ', 'git rm ', 'rm -r '])) + pick(['a ', 'b ']).repeat(100000 + random(20000));
      if (seen.has(command)) continue;
      seen.add(command);
      let sum = 0;
      guard.onCharge = (members, characters) => {
        assert.ok(members >= 0 && characters >= 0 && members + characters < Infinity, `${members} members, ${characters} characters: ${command.slice(0, 20)} ... ${JSON.stringify(command.slice(-30))}`);
        sum += members * 8 + characters;
      };
      const { id } = guard.checkTool('Bash', { command }, 'strict', REPO);
      guard.onCharge = undefined;
      assert.strictEqual(guard.workDone(), sum);
      assert.strictEqual(sum > MOST_WORK, id === 'too-much-text', `${id}: ${sum}`);
    }
    assert.ok(seen.size > 500, `${seen.size} different lines`);
  });

  it('with no 32-bit operator in what is charged or limited', () => {
    const lines = fs.readFileSync(SCRIPT, 'utf8').split('\n').filter(line => /\b(?:charge|spend)\(|MAX_|MOST_|workLeft|\.left\b/.test(line));
    assert.ok(lines.length > 60);
    for (const line of lines) assert.doesNotMatch(line.replace(/\/\/.*$/, '').replace(/'[^']*'|`[^`]*`/g, "''").replace(/\/(?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\n[])+\/[a-z]*/g, ' '), />>|<<|~|\^|[^|]\|[^|]|[^&]&[^&]|imul|\|0/, line.trim());
  });
});

describe('the rules that read a line as text read it once', () => {
  it('for starts that lead nowhere', () => {
    const SHAPES = {
      'open mktemp substitutions': (n) => `echo '${'$(mktemp '.repeat(n / 9)}'`,
      'wrappers on lines of their own': (n) => `echo "${'time \n'.repeat(n / 6)}"`,
      'wrappers with options on lines of their own': (n) => 'sudo -a\n'.repeat(n / 8),
      'copies in a group after a script that adds a marker': (n) => `sed 's/it(/it.skip(/' x > y; { cat y; ${'mv '.repeat(n / 3)}\n}`,
    };
    const judge = (guard, command) => guard.checkTool('Bash', { command }, 'high', '/protect-tests-no-such-folder/app').id;
    assertInStep(SCRIPT, judge, Object.entries(SHAPES).map(([id, input]) => ({ id, input, size: 100000 })));
  });
});
