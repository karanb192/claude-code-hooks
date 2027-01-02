#!/usr/bin/env node
/**
 * The rules and checks of block-dangerous-commands and git-safety do no work
 * twice: for a line twice as long they do twice the work, whatever the line is
 * made of. Work is counted, not timed (see visits.js), so the answer is the same
 * on every machine. tests/reader-visits.test.js does this for the shell reader
 * that they share.
 *
 * Run: node --test tests/guard-visits.test.js
 */

require('./isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { visitsOf } = require('./visits.js');

const script = (name) => path.resolve(__dirname, `../plugins/${name}/${name}.js`);
const WHOLE = { from: 'const fs = require', to: 'if (require.main === module)' };

// Twice the line may take this much more. Healthy code stays at 2.05 and below.
const LIMIT = 2.1;
// Repeats, and twice as many. Both can be divided by three, since three open quotes of two kinds read
// like none, and a line with one more or one less is another line.
const REPEATS = 24;

// Reports each part of a guard that does more than twice the work. parts are { name: (guard, line) => ... }.
function grows(count, parts, lines) {
  const found = [];
  for (const [id, line] of Object.entries(lines)) {
    for (const [name, run] of Object.entries(parts)) {
      const [short, long] = [REPEATS, REPEATS * 2].map((n) => count((guard) => {
        try { run(guard, line(n)); } catch (error) { if (!/expands to more text/.test(error.message)) throw error; }
      }).visits);
      if (long / short > LIMIT) found.push(`${name}, ${id}: ${long} visits, ${(long / short).toFixed(2)} times those of half the line`);
    }
  }
  return found;
}
// Every ordered pair of pieces, in each form.
const pairs = (pieces, form) => Object.fromEntries(Object.entries(pieces).flatMap(([a, one]) => Object.entries(pieces).map(([b, two]) => [`${a} and ${b}`, form(one, two)])));

describe('the work of block-dangerous-commands grows in step with the line', () => {
  const count = visitsOf(script('block-dangerous-commands'), WHOLE);
  const PIECES = {
    'a function': 'a() { ', 'a call': 'b|b& ', ':(){ :|': ':(){ :| ', 'a comment': '# a ', 'a line break': '\n',
    "' '": "'a b' ", "open '": "'a ", 'open "': '"a ', '\\"': '\\" ', 'a heredoc with no text': 'bash <<E ; ', 'a heredoc': 'cat <<E\na\nE\n',
    'sudo -n': 'sudo -n ', '-u sudo': '-u sudo ', 'sudo a': 'sudo a ; ', 'a download': 'curl x | ', 'an interpreter': '| python3 a ', '<( )': '<(curl x) ', '$( )': '$(curl x) ',
    'a startup file': '--rcfile <(a) ', 'a mode': 'u+r,', 'chmod': 'chmod u+r 777 ', 'open {': '{a', '{a,b}': '{a,b} ', 'git clean': 'git clean -e ', '-exec': '-exec rm a \\; ',
  };
  // Opens the checks that first look whether the line holds what they refuse.
  const END = '\nz|z& sudo -n x rm 777 | y $(a)';
  const confirm = (ids) => (guard, line) => { for (const p of guard.PATTERNS) if (p.confirm && ids(p.id)) p.confirm(line, line, line); };
  const PARTS = {
    'the check of functions': confirm((id) => id === 'fork-bomb'),
    'the other checks': (guard, line) => { confirm((id) => id !== 'fork-bomb')(guard, line); guard.checkCommand(line, 'strict'); },
  };
  const FORMS = {
    'one after the other': (a, b) => (n) => (a + b).repeat(n) + END,
    'each pair in a comment of one line': (a, b) => (n) => `# ${a}${b}`.repeat(n) + END,
    'all in the body of a function': (a, b) => (n) => `x() { ${(a + b).repeat(n)}}${END}`,
  };
  for (const [form, make] of Object.entries(FORMS)) {
    it(`for every two constructs, ${form}`, () => assert.deepStrictEqual(grows(count, PARTS, pairs(PIECES, make)), []));
  }
  it('for its rules', () => {
    const rules = { rules: (guard, line) => { for (const p of guard.PATTERNS) for (const key of ['regex', 'plain', 'quoted', 'plainQuoted']) if (p[key]) p[key].test(line); } };
    const names = Object.fromEntries(['rm ', 'rm -a ', 'rm "a" ', 'git push ', '-c git ', 'git reset ', 'git clean ', 'docker ', '-H docker ', 'docker compose -f ', 'dd ', 'mkfs ', 'chmod ', 'sudo ', 'a; ', '"a ', '../', '/*'].map((text) => [text, text]));
    assert.deepStrictEqual(grows(count, rules, pairs(names, (a, b) => (n) => (a + b).repeat(n))), []);
  });
});

describe('the work of git-safety grows in step with the line', () => {
  const count = visitsOf(script('git-safety'), WHOLE);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-visits-')));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [dir, branch] of [['m', 'main'], ['m/in/f', 'feature']]) {
    fs.mkdirSync(path.join(root, dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  }
  const PIECES = {
    'cd a': 'cd a ; ', 'cd ..': 'cd .. ; ', 'cd to a repository': 'cd m && ', '( cd': '( cd a ; ', ')': ') ; ', '-C a': '-C a ', '-C ../b': '-C ../b ', 'git -C': 'git -C m/in/f commit ; ', '--git-dir': 'git --git-dir=m/.git commit ; ',
    'git add': 'git add b ; ', 'git checkout': 'git checkout x ; ', 'git checkout -': 'git checkout - ; ', 'git switch -c': 'git switch -c y && ', 'git pull': 'git pull --rebase a b ; ', 'git commit': 'git commit -m a ; ',
    'git push': 'git push origin +a ; ', '-c git': '-c git ', 'open {': '{', 'a comment': '# a ', 'a line break': '\n', "open '": "'a ", 'open "': '"a ', 'a heredoc': 'cat <<E\na\nE\n', 'a mention': 'echo git commit ; ',
  };
  const PARTS = {
    'on main': (guard, line) => guard.checkCommand(line, 'main', 'high', root),
    'on feature': (guard, line) => guard.checkCommand(line, 'feature', 'strict', root),
  };
  const FORMS = {
    'one after the other': (a, b) => (n) => (a + b).repeat(n),
    'after a git': (a, b) => (n) => `git ${(a + b).repeat(n)}`,
  };
  for (const [form, make] of Object.entries(FORMS)) {
    it(`for every two constructs, ${form}`, () => assert.deepStrictEqual(grows(count, PARTS, pairs(PIECES, make)), []));
  }
});
