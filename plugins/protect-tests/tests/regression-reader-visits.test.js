#!/usr/bin/env node
/**
 * protect-tests reads a line once: for a line twice as long it does twice the
 * work, whatever two constructs the line is made of, by turns or one list after
 * the other. Work is counted, not timed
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

const many = (piece, size) => Array.from({ length: size }, (_, i) => piece(i)).join('');
// Lists in which each item has a name of its own. Two of them on one line grow at once, and
// each can be read again for every item of the other.
const LISTS = {
  'redirects': i => `> f${i} `, 'numbered redirects': i => `${i % 9 + 1}> f${i} `, 'copies': i => `${i % 9 + 1}>&${i % 7 + 1} `, '2>&1 > f': i => `2>&1 > f${i} `, '>> f': i => `>> f${i} `, '&> f': i => `&> f${i} `, 'two redirects to one file': () => '> f 2> f ', 'inputs': i => `< f${i} `,
  'operands': i => `f${i} `, 'null operands': () => '/dev/null ', 'paths': i => `d${i}/f${i} `, 'options': i => `-x${i} `, 'starters': () => 'sudo ', 'starters with a value': i => `env a${i}=b `, 'brace lists': i => `{a${i},b} `, 'pipes': i => `| tee f${i} `, 'substitutions': i => `$(a${i}) `,
  'heredocs': i => `cat <<E${i} > f${i}\nx\nE${i}\n`, 'heredoc marks': i => `<<E${i} `, 'here-strings': i => `<<< a${i} `, 'commands': i => `: > f${i}; `, 'copies of null': i => `cp /dev/null f${i}; `, 'xargs': i => `| xargs -I{} cp {} f${i} `, 'sh -c': i => `sh -c 'a > f${i}'; `,
  'assignments': i => `v${i}=/dev/null; `, 'assignments of one name': () => 'v=/dev/null; ', 'assignments in front': i => `v${i}=a `, 'arrays': i => `v${i}=(a b); `, 'uses': i => `cat $v${i} > f; `, 'variables': i => `$v${i} `, 'reads': i => `read v${i}; `,
  'if': i => `if a; then v${i}=; `, 'fi': () => 'fi; ', 'for': i => `for v${i} in a b; do `, 'done': () => 'done; ', 'branches of case': i => `a${i}) v${i}=;; `, '&&': i => `a && v${i}=; `, 'groups': i => `(v${i}=a); `, '{': () => '{ ', '} > f': i => `} > f${i}; `, 'functions': i => `g${i}() { a; }; `,
};
const BLOCKS = { 'if': ['if a; then ', 'fi; '], 'else': ['if a; then b; else ', 'fi; '], 'for': ['for s in b /dev/null; do ', 'done; '], 'while': ['while a; do ', 'done; '], 'case': ['case a in b) ', ';; esac; '], '{ }': ['{ ', '}; '] };
const MEET = {
  'many names of read and many words': n => `echo ${many(i => `w${i} `, n)}| read ${many(i => `v${i} `, n)}`,
  'many names of read in a loop, and many lines': n => `printf '${many(i => `w${i}\\n`, n)}' | while read ${many(i => `v${i} `, n)}; do a; done`,
  'many redirects on many commands, then on one': n => `${many(i => `: ${many(k => `> f${i}${k} `, 8)}; `, n)}: ${many(i => `> g${i} `, n)}`,
  'copies of descriptors between redirects': n => `: ${many(i => `> f${i} 2>&1 >&2 `, n)}`,
  'many programs that start one, and many operands': n => `${many(() => 'sudo ', n)}cat ${many(() => '/dev/null ', n)}> f`,
  'many heredocs of one command, and many commands': n => `cat ${many(i => `<<E${i} `, n)}; ${many(i => `: > f${i}; `, n)}\n${many(i => `x\nE${i}\n`, n)}`,
  'many uses in a script, and many parameters': n => `sh -c '${many(() => 'cat $1 > f; ', n)}' _ ${many(i => `p${i} `, n)}`,
};
for (const [block, [open, close]] of Object.entries(BLOCKS)) {
  for (const list of ['assignments', 'reads', 'commands', 'heredocs']) {
    MEET[`${list} inside many ${block}`] = n => `${many(() => open, n)}${many(LISTS[list], n)}${many(() => close, n)}`;
    MEET[`${list} at each level of many ${block}`] = n => `${many(i => open + LISTS[list](i), n)}${many(() => close, n)}`;
  }
}

function tooMuch(name, line) {
  const short = work(line(SIZE));
  const long = work(line(SIZE * 2));
  // A line that is refused for holding too much is not read to its end.
  const times = long.visits / short.visits;
  return short.result === long.result && times > LIMIT ? [`${name}: ${long.visits} visits, ${times.toFixed(2)} times those of half the line`] : [];
}
const everyPair = (names, line) => names.flatMap(a => names.flatMap(b => tooMuch(`${a}, ${b}`, line(a, b))));
const outOfStep = (names, nest) => everyPair(names, (a, b) => (n) => nest((PIECES[a] + PIECES[b]).repeat(n)));

describe('the work of protect-tests grows in step with the line', () => {
  it('for every two constructs, one after the other', () => {
    assert.deepStrictEqual(outOfStep(Object.keys(PIECES), (text) => text), []);
  });
  for (const [where, nest] of Object.entries(NESTED)) {
    it(`for every two that open, close or hold something, ${where}`, () => {
      assert.deepStrictEqual(outOfStep(STRUCTURE, nest), []);
    });
  }
  it('for every two lists, one after the other', () => {
    assert.deepStrictEqual(everyPair(Object.keys(LISTS), (a, b) => (n) => many(LISTS[a], n) + many(LISTS[b], n)), []);
  });
  it('where a list meets many blocks, names or operands', () => {
    assert.deepStrictEqual(Object.entries(MEET).flatMap(([name, line]) => tooMuch(name, line)), []);
  });
});
