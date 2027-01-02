#!/usr/bin/env node
/**
 * block-dangerous-commands answers a long line in time that grows in step with
 * its length: the rules, and the checks that read a line in code.
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-growth.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertInStep } = require('../../../tests/growth.js');

const SCRIPT = require.resolve('../block-dangerous-commands.js');
const guard = require(SCRIPT);
const { checkCommand, PATTERNS } = guard;

const many = (unit, before = '', after = '') => (n) => before + unit.repeat(n) + after;
const numbered = (n, text) => Array.from({ length: n }, (_, i) => text(i)).join('');

// Each case: the size, the line of a size, the verdict for it, then a target to put at its end and the rule
// that finds it there. A check that gives up early would be fast as well, and would miss the target.
const LINES = {
  // A name that a rule starts from, again and again, and no target.
  'rm': [4000, many('rm '), 'allowed', '~', 'rm-home'],
  'rm and a name': [2000, many('rm a '), 'allowed', '~', 'rm-home'],
  'rm and a name, then many names': [1500, (n) => 'rm a '.repeat(n) + 'b '.repeat(n), 'allowed', '~', 'rm-home'],
  'rm and an option': [2000, many('rm -a '), 'allowed', '~', 'rm-home'],
  'rm and a name that starts like a home': [1500, many('rm ~x '), 'rm-home', '; rm -r /', 'rm-root'],
  'rm and a folder that starts like a system folder': [1500, many('rm /etcx '), 'allowed', '/etc', 'rm-system'],
  'rm and quoted names': [1500, many('rm "a" '), 'allowed', '"$HOME"', 'rm-home-var'],
  'rm of a path of parents': [6000, many('../', 'rm ', 'x'), 'allowed', ' ..', 'rm-parent'],
  'dd': [5000, many('dd a '), 'allowed', 'of=/dev/sda', 'dd-disk'],
  'mkfs': [5000, many('mkfs '), 'allowed', '/dev/sda', 'mkfs'],
  'chmod': [5000, many('chmod a '), 'allowed', '777 b', 'chmod-777'],
  'git push': [3000, many('git push '), 'allowed', '-f origin main', 'git-force-main'],
  'git push, then many words': [3000, (n) => 'git push '.repeat(n) + 'a '.repeat(n), 'allowed', '-f main', 'git-force-main'],
  'git push and letters that are no flag': [12000, many('f', 'git push -', '!'), 'allowed', ' --force main', 'git-force-main'],
  'git as the value of an option': [1200, many('-c git ', 'git '), 'allowed', 'push -f origin main', 'git-force-main'],
  'git reset': [4000, many('git reset '), 'allowed', '--hard', 'git-reset-hard'],
  'git clean': [3000, many('git clean '), 'allowed', '-fd', 'git-clean-f'],
  'docker as the value of an option': [800, many('-H docker ', 'docker '), 'allowed', 'volume rm a', 'docker-vol-rm'],
  'docker system prune': [1500, many('docker system prune '), 'docker-prune', '; docker volume rm a', 'docker-vol-rm'],
  'docker compose down': [1500, many('docker compose down '), 'allowed', '-v', 'docker-vol-rm'],
  // A mode, where two readings fit each part.
  'chmod with a long mode': [1000, many('u+r,', 'chmod ', 'u+rz 777'), 'chmod-777', ' ; rm -r /', 'rm-root'],
  // Functions.
  'functions in comments': [3000, many('# a() {\n', 'x() {\n'), 'allowed', 'x|x& }', 'fork-bomb'],
  'functions in comments, then calls': [1500, (n) => '# a() {\n'.repeat(n) + 'b|b& '.repeat(n), 'allowed', 'a|a& }', 'fork-bomb'],
  'functions of many names, then calls of many others': [1000, (n) => numbered(n, (i) => `# a${i}() {\n`) + numbered(n, (i) => `b${i}|b${i}& `), 'allowed', 'a0|a0& }', 'fork-bomb'],
  ':(){ and a pipe': [800, many(':(){ :|'), 'allowed', ':& };:', 'fork-bomb'],
  // Downloads.
  'a pipeline of downloads': [800, many('curl x | '), 'allowed', 'bash', 'curl-pipe-sh'],
  'a pipeline of downloads and interpreters': [500, many('curl x | python3 a | '), 'allowed', 'python3', 'curl-pipe-sh'],
  'a long option of a shell': [14000, many('c', 'sh -', '! $(curl x)'), 'allowed', ' ; sh -c "$(curl x)"', 'curl-subst-sh'],
  // sudo.
  'sudo': [6000, many('sudo '), 'allowed', 'rm x', 'sudo-rm'],
  'sudo and an option': [1500, many('sudo -n ', '', 'arm rm'), 'allowed', ' ; sudo -n rm x', 'sudo-rm'],
  'sudo as the value of an option': [1500, many('-u sudo ', 'sudo ', 'x rm'), 'allowed', ' ; sudo -u sudo rm x', 'sudo-rm'],
  'sudo and a command': [2000, many('sudo a ', '', 'rm x'), 'allowed', ' ; sudo -n rm x', 'sudo-rm'],
  // Programs that a command runs.
  'find with many -exec': [1500, many('-exec rm a \\; ', 'find . '), 'allowed', '-exec rm ~ \\;', 'rm-home'],
  'xargs': [1000, many('xargs rm '), 'allowed', '~', 'rm-home'],
  // Heredocs that a shell reads, on a line that ends before their text.
  'shells with a heredoc': [300, many('bash <<E ; '), 'allowed', 'rm -r ~', 'rm-home'],
  'shells with a heredoc, after an rm': [300, many('bash <<E ; ', 'rm a ; '), 'too-much-text', 'rm -r ~', 'rm-home'],
  'one shell with many heredocs': [400, many('<<E ', 'bash '), 'allowed', '; rm -r ~', 'rm-home'],
  'many heredocs piped into a shell': [400, many('<<E ', 'cat ', '| bash'), 'allowed', ' ; rm -r ~', 'rm-home'],
};

const verdictOf = (guard, command) => { const r = guard.checkCommand(command, 'strict'); return r.blocked ? r.pattern.id : 'allowed'; };
// The same for assertInStep, which gives it to another process as text, so it uses nothing from here. One
// check of these lines takes a few milliseconds or less. A run of the garbage collector takes longer and
// comes every few checks, in step with the rounds if it happens so. So each measurement is of as many checks
// as take 10 ms, the same number for the long line and for the short ones. A new line is checked for a while
// before that: it falls in the first round, which is not measured, and the engine compiles what it needs.
// Every check has to give the verdict, of the short lines too.
const measured = (guard, command, verdict) => {
  const state = guard.measured ??= { known: new Set(), checks: 0, isLong: false };
  const run = () => {
    const { blocked, pattern } = guard.checkCommand(command, 'strict');
    const got = blocked ? pattern.id : 'allowed';
    if (got !== verdict) throw new Error(`gave ${got}, wanted ${verdict}, for ${command.length} characters`);
  };
  if (!state.known.has(command)) {
    state.known.add(command);
    const start = performance.now();
    let runs = 0;
    for (let now = start; now < start + 40; runs++) { run(); now = performance.now(); }
    // The long line of a case comes first.
    state.isLong = !state.isLong;
    if (state.isLong) state.checks = Math.min(100, Math.ceil(10 * runs / (performance.now() - start)));
  }
  for (let k = 0; k < state.checks; k++) run();
  return verdict;
};
// The text of a heredoc is read by the rules and as commands, which can find more.
const asText = (line) => `bash <<'END'\n${line}\nEND`;
const TEXTS = { 'rm and a name': 'allowed', 'git push': 'allowed', 'sudo and a command': 'sudo-rm', 'functions in comments': 'allowed', 'a pipeline of downloads': 'allowed', 'docker system prune': 'docker-prune', 'chmod with a long mode': 'chmod-777' };

describe('a long line is answered in time that grows in step with it', () => {
  it('as a command', () => {
    assertInStep(SCRIPT, measured, Object.entries(LINES).map(([id, [size, input, verdict]]) => ({ id, size, input, verdict, given: verdict })));
  });
  it('as the text that a shell runs', () => {
    assertInStep(SCRIPT, measured, Object.entries(TEXTS).map(([id, verdict]) => ({ id, size: LINES[id][0], input: (n) => asText(LINES[id][1](n)), verdict, given: verdict })));
  });
  it('and a target at its end is found', () => {
    for (const [id, [size, input, verdict, target, rule]] of Object.entries(LINES)) {
      for (const n of [1, 3, size]) assert.strictEqual(verdictOf(guard, input(n) + target), rule, `${id}, ${n}`);
      if (verdict !== 'too-much-text') assert.strictEqual(verdictOf(guard, input(3)), verdict, `${id}, a short one`);
    }
  });
});

describe('a heredoc that a shell reads on a line that ends before its text', () => {
  it('stands for the whole line once for each, in what the line may expand to', () => {
    for (const [count, wanted] of [[1, null], [6, null], [7, 'too-much-text'], [300, 'too-much-text']]) {
      for (const level of ['critical', 'high', 'strict']) {
        const { blocked, pattern } = checkCommand('rm -rf a ; ' + 'bash <<E ; '.repeat(count), level);
        assert.strictEqual(blocked ? pattern.id : null, wanted, `${count} at ${level}`);
      }
    }
  });
});

describe('a function that pipes itself into itself', () => {
  const rule = PATTERNS.find((p) => p.id === 'fork-bomb');
  const found = (text) => rule.regex.test(text) && rule.confirm(text);
  // The same rule as one regex. The engine reads the body again for every function.
  const ENGINE = /(?<![^\s;&|({])([^\s;&|(){}<>]+)\s*\(\)\s*\{(?:\\[\s\S]|[^{}'"\\#]|(?<![^\s;&|{(])(?=(#[^\n]*))\2|(?<=[^\s;&|{(])#|'[^']*'|"(?:\\[\s\S]|[^"\\])*")*(?<![^\s;&|{])\1\s*\|\s*\1\s*&|:\(\)\s*\{.*:\s*\|\s*:.*&/;
  const LINES = [
    ':(){ :|:& };:', 'a() { a | a & }; a', 'a () {\n  a|a &\n}', 'b() { echo "x | y"; b|b& }', "b() { echo 'b | b &'; b | b & }", 'c() { # c | c &\n c|c& }', 'x() { # a() {\n a|a& }',
    "x() { '\" a() { ' b() { a|a& }", 'd() { echo \\" \\{ d|d& }', 'd() { e#f ; d|d& }', 'a() { b|b& }; b() { a|a& }', 'a() { aa|aa& }', 'aa() { a|a& }', 'a() { a|b& a|a; }', 'é-1() { é-1 | é-1 & }',
    "a() { ' } a|a& ' ; }", 'a() { (a|a&) }', 'a() { x;a|a& }', 'a(){ "\\"" a|a& }', '( f(){ f|f& } )', 'g() { "open ; g|g& }',
  ];
  it('is found where the engine finds it, on lines cut, broken and joined at every place', () => {
    const texts = new Set();
    LINES.forEach((line, n) => {
      for (let k = 0; k <= line.length; k++) {
        texts.add(line.slice(0, k));
        texts.add(line.slice(k));
        texts.add(line.slice(0, k) + line.slice(k + 1));
        for (const ch of [' ', '\n', ';', '|', '"', "'", '\\', '#', '{', '}', 'a', '\x7f', '\u0081', '\uffff']) texts.add(line.slice(0, k) + ch + line.slice(k));
      }
      for (let m = 1; m < LINES.length; m++) for (const by of [' ', '\n', ' # ', ' "']) texts.add(line + by + LINES[(n + m) % LINES.length]);
    });
    let matched = 0;
    for (const text of texts) {
      const wanted = ENGINE.test(text);
      matched += wanted;
      if (found(text) !== wanted) assert.fail(`should be ${wanted} for ${JSON.stringify(text)}`);
    }
    assert.ok(matched > 1000 && matched < texts.size - 1000, `${matched} of ${texts.size} match`);
  });
});

describe('sudo is followed past its options to the program', () => {
  const id = (command) => { const r = checkCommand(command, 'strict'); return r.blocked ? r.pattern.id : null; };
  it('however many sudo stand before it', () => {
    for (const command of [
      'sudo -u sudo -n rm x', 'sudo a ; sudo b ; sudo -n rm x', 'sudo -u sudo sudo -n rm x', 'sudo echo sudo -n rm x', 'sudo -n -u a -- rm x', 'sudo A=1 rm x', 'sudo --user a rm x', 'sudo --user=a rm x', 'sudo -nu a rm x', 'sudo -n "rm" x',
      'sudo a | sudo -n rm x', 'sudo -n 2>/dev/null rm x', "sudo -u 'a b' rm x", '/usr/bin/sudo -n /bin/rm x',
    ]) assert.strictEqual(id(command), 'sudo-rm', command);
    for (const command of ['sudo a ; sudo b ; rm x', 'sudo -u rm x', 'sudo -u sudo x rm', 'sudo a | rm x', 'sudo apt-get install rm', 'sudo -- a rm', 'sudo -u rm sudo x']) assert.strictEqual(id(command), null, command);
  });
});

describe('a download in a pipeline reaches every later stage', () => {
  const id = (command) => { const r = checkCommand(command, 'high'); return r.blocked ? r.pattern.id : null; };
  it('and only those', () => {
    for (const command of ['curl x | curl y | python3', 'curl x | tee a | python3 -', 'curl x | curl y | tee a | node', 'curl x | grep a ; curl y | python3', 'curl x | cat ; curl y | tee b | perl', 'curl x | python3 a.py | python3']) assert.strictEqual(id(command), 'curl-pipe-sh', command);
    for (const command of ['curl x | curl y | python3 a.py', 'curl x | tee a ; python3', 'curl x | curl y ; cat a | python3', 'curl x | python3 a.py | python3 b.py', 'curl x | python3 < a.py']) assert.strictEqual(id(command), null, command);
  });
});

describe('a download anywhere in the text of a shell or in a list of startup files', () => {
  it('is found among many', () => {
    for (const command of ['bash -c "$(x) $(y) $(curl x)"', 'bash -c "$(x)$(curl x)$(y)"', 'bash --rcfile <(a) --rcfile <(curl x)', 'bash --rcfile <(curl x) --init-file <(a)']) {
      assert.strictEqual(checkCommand(command, 'high').pattern?.id, 'curl-subst-sh', command);
    }
    for (const command of ['bash -c "$(x) $(y) $(z)"', 'bash --rcfile <(a) --init-file b']) assert.strictEqual(checkCommand(command, 'high').blocked, false, command);
  });
});
