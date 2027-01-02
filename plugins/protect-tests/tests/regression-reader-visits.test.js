#!/usr/bin/env node
/**
 * protect-tests reads a line once: for a line twice as long it does twice the
 * work, whatever two constructs the line is made of. Work is counted, not timed
 * (see tests/visits.js), so the answer is the same on every machine.
 *
 * Run: node --test plugins/protect-tests/tests/regression-reader-visits.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { visitsOf } = require('../../../tests/visits.js');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
// All of the guard but the part that reads the call and prints the answer.
const count = visitsOf(SCRIPT, { from: 'const LEVELS = ', to: 'async function main()' });
const work = (command) => count((guard) => guard.checkTool('Bash', { command }, 'critical', '/protect-tests-no-such-folder/app').id);

// Twice the line may take this much more. A row of cd makes the folder longer, up to
// the longest path a system takes, and every name is resolved in it: that stays at
// 2.14. Work that reads the rest of the line again takes most of its pairs to 2.4 and
// more.
const LIMIT = 2.15;
const SIZE = 32;
const PIECES = {
  'heredoc': '<<E\nx\nE\n', 'heredoc with no text': '<<E ', '<<-': '<<-E\n\tx\n\tE\n', 'quoted delimiter': "<<'E' ", 'here-string': '<<<a ', 'heredoc with $': '<<E\n$a\nE\n',
  '$( )': '$(a) ', 'open $(': '$(a ', '` `': '`a` ', 'open `': '`a ', "' '": "'a b' ", "open '": "'a ", '" "': '"a b" ', 'open "': '"a ', "$' '": "$'a' ", '"$a"': '"$a" ', '${a:-b}': '${a:-b} ', 'open ${': '${a:- ', '${a[1]}': '"${a[1]}" ',
  'comment': '# a ', '\\ at a line end': 'a\\\n', 'escape': '\\a ', 'subshell': '(a) ', 'open (': '( ', 'close )': ') ', '((a) )': '((a) ) ', '$((a) )': '$((a) ) ', '(( )) with <<': '((1<<2)) ', 'open ((': '((a ', '))': ')) ',
  'line break': 'a\n', ';': 'a ; ', '&&': 'a && ', '|': 'a | ', '{ }': '{ a; } ', 'open {': '{ ', '}': '} ', 'brace list': '{a,b} ', 'open brace list': '{a, ', '~': '~ ', '>': '> a ', '2>&1': '2>&1 ', '>!': '>! a ', '<( )': '<(a) ', 'array': 'a=(b c) ',
  'assignment': 'a=b ; ', 'a=': 'a= ; ', 'a=null': 'a=/dev/null ; ', 'for': 'for a in b /dev/null; do ', 'done': 'done ; ', 'if': 'if a; then ', 'else': 'else ', 'fi': 'fi ; ', 'case': 'case a in ', 'a)': 'a) ', ';;': ';; ', 'esac': 'esac ; ', 'function': 'f() { ', 'cat $a': 'cat $a > b ; ', 'echo $a': 'echo "$a" > b ; ',
  'cd': 'cd a ; ', 'cd ..': 'cd .. ; ', 'sudo': 'sudo ', 'xargs': '| xargs ', 'sh -c': "sh -c 'a' ; ", 'eval': 'eval a ; ', 'tee': '| tee a ', 'rm': 'rm a ; ', 'mv': 'mv a b ; ', 'tar -C': 'tar --remove-files -c -C a b ; ', 'read': 'read a ; ', 'a word': 'ab ', 'digits': '12 ',
};
// The ones that open, close or hold something, in every nesting.
const STRUCTURE = ['heredoc', 'heredoc with no text', '<<-', "$( )", 'open $(', '` `', "' '", '" "', 'open "', '${a:-b}', 'subshell', 'open (', '((a) )', '$((a) )', '(( )) with <<', 'open ((', ';', '|', '{ }', 'brace list', '>', '<( )', 'array', 'a=null', 'for', 'done', 'if', 'case', 'cat $a', 'sudo', 'xargs', 'sh -c'];
const NESTED = { 'in " "': (text) => `x "${text}"`, 'in $( )': (text) => `x $(${text})`, 'in a loop': (text) => `for a in b /dev/null; do ${text}; done`, 'as operands': (text) => `rm ${text}` };

function outOfStep(names, nest) {
  const found = [];
  for (const a of names) for (const b of names) {
    const pair = PIECES[a] + PIECES[b];
    const short = work(nest(pair.repeat(SIZE)));
    const long = work(nest(pair.repeat(SIZE * 2)));
    // A line that is refused for holding too much is not read to its end.
    const times = long.visits / short.visits;
    if (short.result === long.result && times > LIMIT) found.push(`${a}, ${b}: ${long.visits} visits, ${times.toFixed(2)} times those of half the line`);
  }
  return found;
}

describe('the work of protect-tests grows in step with the line', () => {
  it('for every two constructs, one after the other', () => {
    assert.deepStrictEqual(outOfStep(Object.keys(PIECES), (text) => text), []);
  });
  for (const [where, nest] of Object.entries(NESTED)) {
    it(`for every two that open, close or hold something, ${where}`, () => {
      assert.deepStrictEqual(outOfStep(STRUCTURE, nest), []);
    });
  }
});
