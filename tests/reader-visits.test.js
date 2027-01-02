#!/usr/bin/env node
/**
 * The shell reader that block-dangerous-commands, git-safety and protect-secrets
 * share does no work twice: for a line twice as long it does twice the work,
 * whatever the line is made of. Work is counted, not timed (see visits.js), so
 * the answer is the same on every machine.
 *
 * Run: node --test tests/reader-visits.test.js
 */

require('./isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { visitsOf } = require('./visits.js');

// One copy is enough: shell-reading.test.js holds the others to the same text.
const SCRIPT = path.resolve(__dirname, '../plugins/git-safety/git-safety.js');
const count = visitsOf(SCRIPT, { from: '// >>> shell-reading', to: '// <<< shell-reading' });
// Everything the guard reads of a line: as the rules always have, and as each shell does.
const readAll = (typed) => count((guard) => {
  const cmd = typed.replace(/\\\r?\n/g, '');
  try {
    return [...guard.shellViews(cmd).map((view) => view.text), ...guard.otherReadings(typed, cmd)];
  } catch (error) {
    if (!/expands to more text/.test(error.message)) throw error;
    return ['']; // a line that the guard refuses
  }
});

// Twice the line may take this much more. Healthy code stays at 2.07 and below.
const LIMIT = 2.1;
// The text that is read may be this many times as long as the line.
const LONGEST = 8;
const checked = (id, input, size) => {
  const short = readAll(input(size));
  const line = input(size * 2);
  const long = readAll(line);
  const times = long.visits / short.visits;
  const longest = Math.max(...long.result.map((text) => text.length));
  if (times > LIMIT) return `${id}: ${long.visits} visits, ${times.toFixed(2)} times those of half the line`;
  if (longest > LONGEST * line.length + 100) return `${id}: ${line.length} characters became ${longest}`;
  return null;
};

const PIECES = {
  'heredoc': '<<E\nx\nE\n',
  'heredoc with no text': '<<E ',
  '<<-': '<<-E\n\tx\n\tE\n',
  'quoted delimiter': "<<'E' ",
  'here-string': '<<<a ',
  '$( )': '$(a) ',
  'open $(': '$(a ',
  '$( ) with a line break': '$(\n) ',
  '$( ) with a comment': '$(: # ) ',
  '` `': '`a` ',
  'open `': '`a ',
  "' '": "'a b' ",
  "open '": "'a ",
  '" "': '"a b" ',
  'open "': '"a ',
  "$' '": "$'a' ",
  "open $'": "$'a ",
  'comment': '# a ',
  '\\ at a line end': 'a\\\n',
  'subshell': '(a) ',
  'open (': '( ',
  'line break': 'a\n',
  ';': 'a ; ',
  'delimiter and )': 'E) ',
  'heredoc for bash': 'bash <<E ',
  'assignment': 'a=b ; ',
};
const NESTED = { 'plain': (text) => text, 'in " "': (text) => `x "${text}"`, 'in $( )': (text) => `x $(${text})` };

describe('the work of the shell reader grows in step with the line', () => {
  for (const [where, nest] of Object.entries(NESTED)) {
    it(`for every two of its constructs, one after the other, ${where}`, () => {
      const found = [];
      for (const [a, one] of Object.entries(PIECES)) {
        for (const [b, two] of Object.entries(PIECES)) {
          const problem = checked(`${a}, ${b}`, (n) => nest((one + two).repeat(n)), 64);
          if (problem) found.push(problem);
        }
      }
      assert.deepStrictEqual(found, []);
    });
  }

  const many = (text, n) => text.repeat(n);
  const LINES = {
    'many heredocs on one command': (n) => `cat ${many("<<'E' ", n)}\`x\`\nE\n`,
    'many heredocs, and $( ) with a line break': (n) => `cat ${many("<<'E' ", n)}${many('$(\n)', n)}\nE\n`,
    'many heredocs, and ` ` with a line break': (n) => `cat ${many("<<'E' ", n)}${many('`\n`', n)}\nE\n`,
    'many heredocs in one $( )': (n) => `"$(cat ${many("<<'E' ", n)}\n)"`,
    'a long pipeline of echo': (n) => `git commit -m "$(cat <<'E'\n1) a\nE\n)" ; ${many('echo "a $b" | ', n)}cat`,
    '<< and an open quote': (n) => `<<'E' "$(${many("<<'", n)})"`,
    'heredocs in turn with $( )': (n) => many('<<E $(\n) ', n),
    'many texts that end on one line': (n) => `x $(cat ${many('<<E ', n)}\n${many('E', n)})`,
    'the same, over joined lines': (n) => `x $(cat ${many('<<E ', n)}\n${many('E\\\n', n)})`,
    'heredocs with no text behind an open `': (n) => `for a in b\`${many('<<E done "', n)}`,
    'heredocs with no text and a $name': (n) => `$a ${many('cat <<E ; ', n)}`,
    'programs in programs': (n) => many("bash <<E\nbash <<'F'\na <<G\nF\nE\n", n),
    'numbered delimiters': (n) => Array.from({ length: n }, (_, k) => `$(cat <<E${k}\n) `).join(''),
    'quoted words of a message': (n) => `git commit -m "$(cat <<'E'\n1) a\nE\n)" ; echo ${many('"$a"', n)}`,
    // What a name stands for, until the line is refused for it.
    'a=$a$a': (n) => `a=xx;${many('a=$a$a;', n)}`,
    'a=$b$b and b=$a$a': (n) => `a=xx;${many('a=$b$b;b=$a$a;', n)}`,
    '${a}${a} in quotes': (n) => `a=xx;${many('a="${a}${a}";', n)}`,
    'a list of names': (n) => `a=(x y);${many('a=(${a[@]} ${a[@]});', n)}`,
    'one long value, many times': (n) => `a=${many('x', n)};${many('$a ', n)}`,
    'a value that grows': (n) => `a=x;${many("a=${a}'y';$a ", n)}`,
  };
  it('for lines that two constructs do not make', () => {
    assert.deepStrictEqual(Object.entries(LINES).map(([id, input]) => checked(id, input, 400)).filter(Boolean), []);
  });
});
