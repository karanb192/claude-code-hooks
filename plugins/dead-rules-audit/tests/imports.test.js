#!/usr/bin/env node
/**
 * Tests for the files that a CLAUDE.md imports with `@path`: which are read, how their
 * rules are scored, and what the card says when there is nothing to score.
 *
 * Run: node --test plugins/dead-rules-audit/tests/imports.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../../../tests/isolate.js');
const SCRIPT = path.join(__dirname, '../dead-rules-audit.js');
const { parseRules, judge, renderScorecard, emptyLedger } = require(SCRIPT);
const { loadInstructions } = require('../lib/imports.js');
const { readMarkdown } = require('../lib/markdown.js');
const importsOf = (text) => readMarkdown(text).imports;

const POSIX_ONLY = { skip: process.platform === 'win32' };
const MAX = 256 * 1024;

let tmp; let home; let app;
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-imports-')));
  home = path.join(tmp, 'home');
  app = path.join(tmp, 'app');
  fs.mkdirSync(home);
  fs.mkdirSync(app);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function put(files, folder = app) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
const unreadOf = (loaded) => loaded.unread.map(({ target, why, known }) => ({ target, why: known ? why : `${why}!` }));
const load = (options) => loadInstructions(path.join(app, 'CLAUDE.md'), { root: app, home, maxBytes: MAX, ...options });
const texts = (loaded) => loaded.files.slice(1).map(f => f.lines.map(l => l.text).join('\n').trim());

describe('which "@" is an import', () => {
  const targets = (text) => importsOf(text).map(i => i.target);

  it('a path anywhere in the text, with the spaces that a backslash keeps', () => {
    for (const [text, want] of [
      ['@rules.md', ['rules.md']],
      ['See @README.md for an overview and @docs/a.md, or @./b.md.', ['README.md', 'docs/a.md', './b.md']],
      ['- git workflow @docs/git-instructions.md', ['docs/git-instructions.md']],
      ['- @~/.claude/my-project-instructions.md', ['~/.claude/my-project-instructions.md']],
      ['- API conventions @Design\\ Docs/api-conventions.md', ['Design Docs/api-conventions.md']],
      ['@Design Docs/api.md', ['Design']],
      ['**@AGENTS.md** and [@notes.md](notes.md)', ['AGENTS.md', 'notes.md']],
      ['@guide.md#style', ['guide.md']],
      ['> @quoted.md\r\n\t@tab.md', ['quoted.md', 'tab.md']],
      ['- a list\n\n  - deeper\n\n    @in-item.md', ['in-item.md']],
    ]) assert.deepStrictEqual(targets(text), want, text);
  });
  it('not in quotes, in an address or behind another character', () => {
    for (const text of ['"@a.md"', "'@a.md'", '"@My\\ Docs/a.md"', 'me@example.md', '(@a.md)', '\\@a.md', '[@a.md]', '@@a.md', '@', '@ a.md', '@...']) {
      assert.deepStrictEqual(targets(text), [], text);
    }
  });
  it('not in code spans, code blocks and comments, and again after them', () => {
    for (const hidden of [
      '`@a.md`', '``see ` @a.md``', 'a span `over\n@a.md two` lines',
      '```\n@a.md\n```', '~~~\n```\n@a.md\n~~~', '````\n```\n@a.md\n````', '- item\n  ```md\n  @a.md\n  ```',
      'text\n\n    @a.md', 'text\n\n---\n    @a.md', '- item\n\n      @a.md',
      '<div>\n@a.md\n</div>', '<rules>\n@a.md\n</rules>', 'text\n</details>\n@a.md',
      '<!-- @a.md -->', '<!--\n@a.md\n\n@a.md\n-->', 'text <!-- @a.md --> text',
    ]) assert.deepStrictEqual(targets(`${hidden}\n\n@b.md`), ['b.md'], hidden);
    assert.deepStrictEqual(targets('- a lone ` here\n- @a.md and ` there'), ['a.md']);
    assert.deepStrictEqual(targets('```\n@a.md'), []);
    for (const text of ['<rules>\n\n@a.md\n\n</rules>', 'text\n<rules>\n@a.md', '<b>bold</b> and @a.md', '<https://example.com>\n@a.md']) {
      assert.deepStrictEqual(targets(text), ['a.md'], text);
    }
  });
  it('is found in time that grows with the text, not with its square', () => {
    const began = process.hrtime.bigint();
    const all = (text) => { put({ 'CLAUDE.md': text, 'a.md': '- Never use `eval`\n', a: 'a' }); parseRules(load(), 'app'); };
    const refs = (count) => {
      const start = process.hrtime.bigint();
      all('@a.md '.repeat(count));
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    refs(8000);
    assert.ok(refs(32000) < 1500);
    for (const seed of ['`', '` `` ', '<!--', '<!-- `', '@', '@a ', '@.', '@a\\ ', '[@a](', '    @a\n\n', '- `\n', '> ', '```\n', '-->', ' ', '#', '<a ', '<a>\n', '@a.md ', '@a.md\n', '- @a.md\n', '- Never use `eval`\n', '- Never use eval\n', '- Always eval\n', '# eval\n', 'eval ', '- a\n  - b\n', 'a <!--\n@a.md\n-->\n', '* * * ', 'use any, ']) {
      all(`${'@'}${seed.repeat(Math.ceil(MAX / seed.length))}`.slice(0, MAX - 100));
    }
    assert.ok(Number(process.hrtime.bigint() - began) / 1e9 < 20);
  });
});

describe('which files are read', () => {
  it('in the order of Claude Code, each once, circles too', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n@./a.md\n@CLAUDE.md', 'a.md': 'A\n@c.md', 'b.md': 'B\n@a.md\n@b.md', 'c.md': 'C\n@a.md' });
    const loaded = load();
    assert.deepStrictEqual(texts(loaded).map(t => t[0]), ['A', 'C', 'B']);
    assert.deepStrictEqual(loaded.unread, []);
  });
  it('a path is relative to the file that has it', () => {
    put({ 'CLAUDE.md': '@docs/a.md', 'docs/a.md': '@b.md\n@../c.md', 'docs/b.md': 'right', 'b.md': 'wrong', 'c.md': 'up' });
    assert.deepStrictEqual(texts(load()).slice(1), ['right', 'up']);
  });
  it('for a link, to the file it leads to', POSIX_ONLY, () => {
    put({ 'conf/main.md': '@near.md\n@root.md', 'conf/near.md': 'near', 'root.md': 'root' });
    fs.symlinkSync(path.join('conf', 'main.md'), path.join(app, 'CLAUDE.md'));
    assert.deepStrictEqual(texts(load()), ['near']);
  });
  it('four hops, and no more', () => {
    put({ 'CLAUDE.md': '@1.md' });
    for (let i = 1; i < 7; i += 1) put({ [`${i}.md`]: `@${i + 1}.md` });
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['@2.md', '@3.md', '@4.md', '@5.md']);
    assert.deepStrictEqual(unreadOf(loaded), [{ target: '5.md', why: 'more than 4 imports deep' }]);
    put({ 'CLAUDE.md': '@1.md\n@5.md', '7.md': 'end' });
    assert.deepStrictEqual(load().unread, []);
  });
  it('nothing outside the project, also through a link, and the caller is told', POSIX_ONLY, () => {
    put({ 'secret.md': 'S' }, tmp);
    put({ 'mine.md': 'M' }, home);
    put({ 'CLAUDE.md': `@../secret.md\n@~/mine.md\n@${tmp}/secret.md\n@link.md\n@in.md\n@../app/also-in.md`, 'in.md': 'I', 'also-in.md': 'J' });
    fs.symlinkSync(path.join(tmp, 'secret.md'), path.join(app, 'link.md'));
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['I', 'J']);
    assert.deepStrictEqual(unreadOf(loaded), ['../secret.md', '~/mine.md', 'link.md'].map(target => ({ target, why: 'outside the project!' })));
    assert.deepStrictEqual(texts(load({ root: null })), ['S', 'M', 'I', 'J']);
  });
  it('a folder whose name begins like the project is outside it', () => {
    put({ 'x.md': 'X' }, path.join(tmp, 'app-two'));
    put({ 'CLAUDE.md': '@../app-two/x.md\n@..x/y.md', '..x/y.md': 'Y' });
    assert.deepStrictEqual(texts(load()), ['Y']);
  });
  it('files that are not Markdown as one block of code, with their imports, and no pictures', () => {
    put({ 'CLAUDE.md': '@package.json @run.py @logo.png @NOTES @a.MD @b.txt', 'package.json': '{}', 'run.py': '# never call this\n@c.md', 'c.md': '- Never use `eval`', 'logo.png': 'x', NOTES: 'N', 'a.MD': 'A', 'b.txt': 'B' });
    assert.deepStrictEqual(texts(load()), ['{}', '# never call this\n@c.md', '- Never use `eval`', 'N', 'A', 'B']);
    assert.deepStrictEqual(parseRules(load()).map(r => [r.text, r.ban]), [['Never use eval', null]]);
  });
  it('a path that names a file and leads to none is named', POSIX_ONLY, () => {
    put({ 'CLAUDE.md': '@gone.md @dir.md @bin.md @pipe.md @loop.md @a.md/b.md ask @someone about @/components @a.md', 'dir.md/x': '', 'bin.md': '- Never use \0', 'a.md': 'A' });
    execFileSync('mkfifo', [path.join(app, 'pipe.md')]);
    fs.symlinkSync('loop.md', path.join(app, 'loop.md'));
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['A']);
    assert.deepStrictEqual(loaded.unread.map(u => `${u.target}: ${u.why}`),
      ['gone.md: not found', 'dir.md: not a file', 'bin.md: not text', 'pipe.md: not a file', 'loop.md: not found', 'a.md/b.md: not found']);
  });
  it('also one without an ending, when it is written as a path', () => {
    put({ NOTES: 'N' }, tmp);
    const paths = ['../NOTES', '~/NOTES', './NOTES', '../app/GONE', `${tmp}/NOTES`, '/net/host/NOTES'];
    put({ 'CLAUDE.md': `${paths.map(p => `@${p}`).join('\n')}\n@someone @/components/Button @team/backend` });
    assert.deepStrictEqual(load().unread.map(u => `${u.target}: ${u.why}`),
      ['../NOTES: outside the project', '~/NOTES: outside the project', './NOTES: not found', '../app/GONE: not found', '/net/host/NOTES: outside the project']);
    put({ 'CLAUDE.md': `@${tmp}/NOTES` });
    assert.deepStrictEqual(unreadOf(load()), [{ target: `${tmp}/NOTES`, why: 'outside the project!' }]);
  });
  it('what cannot be opened is named', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
    put({ 'CLAUDE.md': '@shut.md\n@a.md', 'shut.md': 'S', 'a.md': 'A' });
    fs.chmodSync(path.join(app, 'shut.md'), 0);
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['A']);
    assert.deepStrictEqual(unreadOf(loaded), [{ target: 'shut.md', why: 'not readable!' }]);
  });
  it('one size limit holds for all files together', () => {
    put({ 'CLAUDE.md': '@big.md\n@small.md\n@big2.md', 'big.md': 'b'.repeat(600), 'small.md': 'S', 'big2.md': 'c'.repeat(600) });
    const loaded = load({ maxBytes: 1000 });
    assert.deepStrictEqual(texts(loaded).map(t => t[0]), ['b', 'S']);
    assert.deepStrictEqual(unreadOf(loaded), [{ target: 'big2.md', why: 'too large!' }]);
  });
  it('and so does the number of paths looked up', () => {
    const names = Array.from({ length: 300 }, (_, i) => `n${i}.md`);
    put({ 'CLAUDE.md': names.map(n => `@${n}`).join('\n'), ...Object.fromEntries(names.map(n => [n, `x\n@${n}`])) });
    const loaded = load();
    assert.ok(loaded.files.length <= 101, String(loaded.files.length));
    assert.deepStrictEqual(unreadOf(loaded), [{ target: '', why: 'more than 100 imports!' }]);
  });
});

describe('how imported rules are judged', () => {
  const NEVER = '- Never use `eval`\n';
  // 'judged' or not, of each rule about eval, in the order of the card.
  const evalRules = (files) => {
    put(files);
    const rules = parseRules(load(), 'app').filter(r => /eval/.test(r.text));
    for (const name of Object.keys(files)) fs.rmSync(path.join(app, name));
    const change = { added: 'eval(x);', before: '', after: 'eval(x);', kind: 'create', folder: app };
    return rules.map(r => judge(r, path.join(app, 'a.js'), change.added, change).judged);
  };

  it('like rules of CLAUDE.md where nothing around the import limits them', () => {
    for (const main of ['@r.md', '# Project\n\n@r.md\n', '## Code style\n- @r.md', '> @r.md', '**@r.md**', '[@r.md](r.md)', '@r.md @r.md',
      '# App\n\n- Always run `npm test`\n@r.md', 'Rules:\n@r.md']) {
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': main, 'r.md': NEVER }), [true], main);
    }
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': '@AGENTS.md', 'AGENTS.md': `# AGENTS.md\n\n${NEVER}` }), [true]);
  });
  it('not where a title, a sentence or an item around the import may limit them', () => {
    for (const main of ['## Backend\n\n@r.md', 'For the backend see @r.md', '- Backend\n  - @r.md', '- Backend rules\n  @r.md', 'See @r.md', '- Always follow @r.md', 'See @r.md for the project conventions.', 'Do not follow the rules in @r.md', 'Never follow @r.md.',
      'Do not follow\n@r.md', 'Do not follow this file.\n@r.md', 'Never follow the next file.\n\n@r.md', '- Do not follow:\n- @r.md', '## Do not follow these\n\n@r.md', 'text <!-- a\n@r.md\n-->', 'In tests:\n@r.md', 'In tests:\n\n@x.md\n@r.md',
      '- @r.md\n  - unless it is a test', '@r.md\n\nThese hold in production.', '## Setup @r.md', '@m.md']) {
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': main, 'r.md': `# Rules\n\n${NEVER}`, 'x.md': '- Always run `npm test`', 'm.md': '## Backend\n@r.md' }), [false], main);
    }
  });
  it('not when another file allows the code, whichever imports the other', () => {
    for (const other of ['In scripts, `eval` is fine.', '- Exceptions to these rules need a comment', '# Notes\n\nEverything above is only for production.']) {
      const wanted = [false];
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': '@r.md\n@x.md', 'r.md': NEVER, 'x.md': other }), wanted, other);
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@x.md`, 'x.md': other }), wanted, other);
    }
  });
  it('a title in an imported file ends with that file', () => {
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `@x.md\n\n${NEVER}`, 'x.md': '# Backend\n\n- Always run `npm test`' }), [true]);
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `@x.md\n@r.md`, 'x.md': '```\nopen', 'r.md': NEVER }), [true]);
  });
  it('an import that is not read leaves the rules beside it unjudged, one of a missing file does not', () => {
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@my-notes.md` }), [true]);
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@backend` }), [false]);
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@~/limits.md` }), [false]);
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@~/NOTES` }), [false]);
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n@../rules.md` }), [false]);
    for (const line of ['- Always follow @~/tests.md', '- Use @~/tests.md', '## Tests\n\n@~/tests.md', 'text <!-- a\n@~/tests.md\n-->', '@r.json', `@~/${'x'.repeat(2000)}.md`]) {
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `${NEVER}\n${line}`, 'r.json': '@~/tests.md' }), [false], line);
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': '@a.md\n@b.md', 'a.md': NEVER, 'b.md': line, 'r.json': '@~/tests.md' }), [false], line);
    }
    put({ 'CLAUDE.md': '- Always use @~/tests.md' });
    assert.deepStrictEqual(parseRules(load()), []);
  });
  it('a path is no rule, whatever words are in it', () => {
    put({ 'docs/never-use.md': NEVER, 'docs/run.md': 'text', 'Design Docs/never.md': 'text' });
    for (const line of ['@docs/never-use.md', 'workflow: @docs/run.md', '@gone/always.md', '@Design\\ Docs/never.md', 'workflow: @Design\\ Docs/never.md',
      '[@docs/run.md](docs/run.md)', '[@docs/run.md]', '(@docs/run.md)', '`@docs/run.md`', '**@docs/run.md**', '@docs/run.md#always-do', `@docs/never/${'x'.repeat(2000)}`]) {
      put({ 'CLAUDE.md': `- ${line}\n` });
      assert.deepStrictEqual(parseRules(load()).map(r => r.text), line.includes('never-use') ? ['Never use eval'] : [], line);
    }
    put({ 'CLAUDE.md': '- Never edit @docs/run.md by hand' });
    assert.deepStrictEqual(parseRules(load()).map(r => r.text), ['Never edit @docs/run.md by hand']);
  });
  it('what is commented out or an example is no rule', () => {
    const rule = '- Never use `eval`';
    for (const text of [`<!-- ${rule} -->`, `<!--\n${rule}\n\n-->`, `<!--\n\n${rule}\n-->`, `text\n<!-- a\n\n${rule}\n\n-->`, `- item\n\n  <!--\n  ${rule}\n\n  -->`,
      `- <!-- Never use \`eval\` -->`, `<div>\n<!--\n${rule}\n-->\n</div>`, `<!-- a\n\n${rule}`, `text\n\n    ${rule}`, `- item\n\n      ${rule}`,
      `\`\`\`\n${rule}\n\`\`\``, `\`\`\`\`\n\`\`\`\n${rule}\n\`\`\`\n\`\`\`\``, `~~~\n\`\`\`\n${rule}\n~~~`, `<example>\n\`\`\`\n${rule}\n\`\`\`\n</example>`,
      `Rules <!--\n${rule}\n- Never use \`var\`\n-->`, `# Rules <!--\n\n${rule}\n\n# More\n\n${rule}\n-->`, `- item <!-- a\n- b\n${rule}\n-->`, `> text <!--\n\n${rule}\n-->`, `<!-- a --> text <!--\n${rule}\n-->`, `Rules <!--\n\`\`\`\n-->\n\`\`\`\n${rule}\n\`\`\``,
      `Rules <!--\n${rule}`]) {
      for (const files of [{ 'CLAUDE.md': text }, { 'CLAUDE.md': '@r.md', 'r.md': text }]) assert.deepStrictEqual(evalRules(files), [], text);
    }
  });
  it('what follows such text is one, and so is a rule inside a tag', () => {
    const rule = '- Never use `eval`';
    for (const text of [`<!-- a -->\n${rule}`, `<!--\na\n\n-->\n${rule}`, `\`\`\`\`\n\`\`\`\n\`\`\`\`\n${rule}`, `- Write tests\n\n    - Run all tests\n\n${rule}`, `- Rules\n    ${rule}`]) {
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': text }), [true], text);
    }
    assert.strictEqual(evalRules({ 'CLAUDE.md': `<rules>\n${rule}\n</rules>` }).length, 1);
  });
  it('an exception counts where Claude reads it, in a comment or an example too', () => {
    for (const rest of [' <!-- except in tests -->', '\n  <!-- except in tests -->', '\n\n      except in tests', '\n\n  <!--\n\n  Tests are exempt.\n\n  -->']) {
      assert.deepStrictEqual(evalRules({ 'CLAUDE.md': `- Never use \`eval\`${rest}` }), [false], rest);
    }
    // This comment is removed before Claude reads the file.
    assert.deepStrictEqual(evalRules({ 'CLAUDE.md': '- Never use `eval`\n\n<!-- Tests are exempt. -->' }), [true]);
  });
  it('200 rules are kept from all files together, those of CLAUDE.md first', () => {
    const many = (name) => Array.from({ length: 150 }, (_, i) => `- Never do ${name} number ${i}`).join('\n');
    put({ 'CLAUDE.md': `@r.md\n\n${many('main')}`, 'r.md': many('other') });
    const rules = parseRules(load());
    assert.deepStrictEqual([rules.length, rules[0].text, rules[150].text, rules[199].id], [200, 'Never do main number 0', 'Never do other number 0', 200]);
  });
});

describe('a permission is seen however the code is written', () => {
  // Rule, file, text that breaks it, name of the code.
  const BANS = [
    ['- Never use `eval`', 'a.js', 'eval(x);', 'eval'], ['- Never use `console.log`', 'a.js', 'console.log(1);', 'console.log'],
    ['- Never use `any`', 'a.ts', 'let v: any;', 'any'], ['- Never use `var`', 'a.js', 'var x = 1;', 'var'], ['- Never use `let`', 'a.js', 'let x = 1;', 'let'],
    ['- Never use `==`', 'a.js', 'if (a == b) f();', '=='], ['- Never use `print`', 'a.py', 'print(1)', 'print'], ['- Never use `moment`', 'a.js', "import m from 'moment';", 'moment'],
    ['- Never use `process.env`', 'a.js', 'f(process.env.A);', 'process.env'], ['- Never use `.then()`', 'a.js', 'p.then(f);', '.then()'], ['- Never use `new Date()`', 'a.js', 'f(new Date());', 'new Date()'],
    ['- Never use `export default`', 'a.js', 'export default 1;', 'export default'], ['- Never use `import *`', 'a.js', "import * as a from 'a';", 'import *'],
    ['- Never edit `.min.js` files', 'a.min.js', null, '.min.js'],
  ];
  const PERMISSIONS = ['The ban on NAME does not apply to tests.', 'Tests may use NAME.', 'NAME is fine in tests.', 'NAME is OK in scripts', 'You can use NAME in tests', 'Use NAME in tests.',
    'In tests, use NAME freely.', 'NAME is allowed in tests.', 'NAME: only in tests', 'Only tests need NAME.', 'Do not use NAME unless it is a test.', 'Do not worry about NAME in tests.',
    'There is no need to avoid NAME in tests.', 'Never use NAME, except in tests.', 'Avoid NAME, but tests may have it.', 'NAME is acceptable for prototypes', 'We permit NAME in migrations',
    'The rule about NAME is waived for scripts.', 'Scripts are excluded from the NAME ban.', 'Generated code keeps NAME.',
    'NAME', 'For tests: NAME.', 'NAME is encouraged in scripts', 'Reach for NAME in tests.'];
  const MARKS = [n => n, n => `\`${n}\``, n => `"${n}"`, n => `**${n}**`, n => `\`${n}\``.toUpperCase(), n => n.toUpperCase()];
  const PLACES = [
    (rule, line) => [`${rule}\n\n# Tests\n\n${line}`], (rule, line) => [`# Tests\n\n- ${line}\n\n# Rules\n\n${rule}`], (rule, line) => [`${rule}\n\n## ${line}`],
    (rule, line) => [`${rule}\n\n# Tests\n\n| a | b |\n|---|---|\n| x | ${line} |`], (rule, line) => [`${rule}\n\n# Tests\n\n\`\`\`text\n${line}\n\`\`\``],
    (rule, line) => [`${rule}\n\n@x.md`, `# Tests\n\n${line}`], (rule, line) => ['@x.md\n@y.md', rule, `# Tests\n\n> ${line}`], (rule, line) => [`# Tests\n\n${line}\n\n# Rules\n\n@x.md`, rule],
  ];
  const verdictsOf = ([main, x, y], file, added) => {
    put({ 'CLAUDE.md': main, 'x.md': x || '', 'y.md': y || '' });
    const kind = added === null ? 'edit' : 'create';
    const change = { added: added || 'x', before: added === null ? 'y' : '', after: added || 'x', kind, folder: app };
    return parseRules(load(), 'app').filter(r => r.ban).map(r => judge(r, path.join(app, file), change.added, change)).filter(v => v.violated).length;
  };

  it('in another section and in another file, with and without code marks', () => {
    const wrong = [];
    for (const [rule, file, added, name] of BANS) {
      assert.strictEqual(verdictsOf([rule], file, added), 1, rule);
      for (const sentence of PERMISSIONS) for (const mark of MARKS) for (const [i, place] of PLACES.entries()) {
        const files = place(rule, sentence.replace('NAME', () => mark(name)));
        // In a code block, "Use X" is what the code does.
        if (i === 4 && /^(?:Use|Generated|NAME$|For|Reach)/.test(sentence)) continue;
        if (verdictsOf(files, file, added)) wrong.push(files);
      }
    }
    assert.deepStrictEqual([wrong.length, wrong.slice(0, 40).map(w => JSON.stringify(w))], [0, []]);
  });
  it('a line without the name leaves the rule as it is, and so does another ban on it', () => {
    const wrong = [];
    for (const [i, line] of [[2, 'Run the tests before each commit.'], [5, 'Write small functions.'], [0, 'We do evaluations every week.'], [3, 'The variable names are English.'], [5, 'Compose small modules'], [1, 'Write logs in English.']]) {
      const [rule, file, added] = BANS[i];
      for (const place of [PLACES[0], PLACES[1], PLACES[5]]) if (verdictsOf(place(rule, line), file, added) !== 1) wrong.push([rule, line]);
    }
    for (const [i, line] of [[0, 'Never use eval'], [0, 'Do not use `eval` in src'], [0, 'Avoid eval, use a parser instead'], [5, 'Use `===`, never `==`'], [1, 'Never use `console.error`'], [3, 'Never use `var`, use `let`']]) {
      const [rule, file, added] = BANS[i];
      for (const files of [[`${rule}\n- ${line}`], [`${rule}\n\n@x.md`, `# Rules\n\n- ${line}`]]) if (verdictsOf(files, file, added) < 1) wrong.push([rule, line]);
    }
    assert.deepStrictEqual(wrong, []);
  });
  // The name may be an ordinary word here. That is not told apart.
  it('any other line with the name leaves the rule unjudged', () => {
    const wrong = [];
    for (const [i, line] of [[2, 'Run the tests before any commit.'], [4, 'Do not let tests fail.'], [6, 'Do not print secrets.'], [7, 'At the moment there are two services.'], [5, 'Use === for equality.'],
      [1, 'Use the logger instead of console.log'], [1, 'Use `logger` instead of `console.log`'], [1, 'Use the console for output.'], [8, 'The build process runs every night.'], [10, 'Write the date in UTC.'], [9, 'Build first, then deploy.'],
      [3, 'Never use `let`, use `var` instead.'], [3, 'Use `var`, never `let`.'], [3, 'Prefer `var`'], [3, 'Never use let, use var instead'], [12, 'Import only what is needed.'], [13, 'Edit minified files by hand']]) {
      const [rule, file, added] = BANS[i];
      for (const place of PLACES) if (verdictsOf(place(rule, line), file, added)) wrong.push([rule, line]);
    }
    assert.deepStrictEqual(wrong, []);
  });
  it('a ban that is itself in doubt is no second ban', () => {
    const [rule, file, added] = BANS[3];
    for (const other of ['Not in tests:\n\n- Never use `var`', '## Not for tests\n\n- Never use var', 'Rules <!--\n- Never use `var`\n-->', '```\n- Never use `var`\n```']) {
      assert.strictEqual(verdictsOf([`${rule}\n\n@x.md`, other], file, added), 0, other);
    }
  });
});

describe('through the hook', () => {
  const node = (args, input, cwd = app) => spawnSync(process.execPath, [SCRIPT, ...args], {
    input, cwd, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
  }).stdout;
  const event = (hook_event_name, more) => node([], JSON.stringify({ hook_event_name, session_id: 's', cwd: app, ...more }));
  const write = (file, content) => event('PostToolUse', {
    tool_name: 'Write', tool_input: { file_path: path.join(app, file), content }, tool_response: { type: 'create', originalFile: null },
  });
  const card = (cwd) => node(['--render'], undefined, cwd);

  it('rules split over three files give the card that they give in one', () => {
    const rules = ['- Never use `eval` in handlers\n', '- Never use `any` in types\n'];
    const run = () => {
      event('SessionStart');
      write('src/a.ts', 'const y: any = eval("1");\n');
      const out = card();
      fs.rmSync(path.join(home, '.claude'), { recursive: true });
      return out;
    };
    put({ 'CLAUDE.md': '@rules.md\n@AGENTS.md\n', 'rules.md': rules[0], 'AGENTS.md': rules[1] });
    const split = run();
    put({ 'CLAUDE.md': rules.join('') });
    assert.strictEqual(split, run());
    assert.match(split, /2 rules tracked · 1 diffs observed/);
    assert.doesNotMatch(split, /not read|No rules/);
  });
  it('a broken rule of an imported file is counted and promoted', () => {
    put({ 'CLAUDE.md': '- Never use `var`\n\n@AGENTS.md\n', 'AGENTS.md': '# AGENTS.md\n\n- Never use `eval`\n' });
    for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = eval("1");\n');
    assert.match(card(), /#1 "Never use var": violated 3\/3\n.*#2 "Never use eval": violated 3\/3/);
  });
  it('an edit breaks a rule once, however many files repeat it', () => {
    const rule = '- Never use `eval`\n';
    put({ 'CLAUDE.md': `${rule}\n@a.md\n@b.md\n@a.md\n`, 'a.md': rule + rule, 'b.md': `${rule}\n@a.md\n` });
    write('a.js', 'eval("1");\n');
    assert.match(card(), /1 rules tracked · 1 diffs/);
    assert.match(card(), /Never use eval +1 +1 +0%/);
    assert.doesNotMatch(card(), /promot/);
  });
  it('a change to an imported file, or a new one, holds from the next edit', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n' });
    event('SessionStart');
    write('1.js', 'eval("1");\n');
    put({ 'a.md': '- Never use `alert`\n', 'b.md': '- Never use `var`\n' });
    write('2.js', 'var x = 1; alert(eval("1"));\n');
    const out = card();
    assert.match(out, /1 +Never use alert +1 +1 /);
    assert.match(out, /2 +Never use var +1 +1 /);
    assert.match(out, /- +Never use eval +1 +1 .*not in CLAUDE\.md now/);
  });
  it('inside a repository a package may import from its root, outside git only from its own folder', () => {
    put({ 'pkg/CLAUDE.md': '@../shared.md\n', 'shared.md': '- Never use `eval`\n' });
    write('pkg/a.js', 'eval("1");\n');
    assert.match(card(path.join(app, 'pkg')), /No rules found.*\n.*@\.\.\/shared\.md \(outside the project\)/);
    execFileSync('git', ['init', '-q'], { cwd: app });
    write('pkg/a.js', 'eval("1");\n');
    assert.match(card(path.join(app, 'pkg')), /1 rules tracked · 1 diffs/);
  });
  it('the personal CLAUDE.md may import from anywhere', () => {
    put({ '.claude/CLAUDE.md': '@~/notes/mine.md\n@../../shared.md\n', 'notes/mine.md': '- Never use `eval`\n' }, home);
    put({ 'shared.md': '- Never use `var`\n' }, tmp);
    write('a.js', 'var x = eval("1");\n');
    assert.match(card(), /2 rules tracked/);
    assert.doesNotMatch(card(), /not read/);
  });

  it('three edits that an exception in another file permits are no violation', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n\n@limits.md\n', 'limits.md': '# Tests\n\nThe ban on eval does not apply to tests.\n' });
    for (let i = 0; i < 3; i += 1) write(`tests/${i}.js`, 'eval("1");\n');
    assert.match(card(), /Never use eval +3 +0 +n\/a +· advisory/);
    assert.doesNotMatch(card(), /promot/);
  });

  describe('a card without rules says why, and does not ask for more edits', () => {
    const MORE = /edit some files/;
    it('an empty, a large or an unreadable CLAUDE.md, whose place no other takes', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      const unreadable = process.platform !== 'win32' && process.getuid() !== 0;
      for (const [text, why] of [['', 'is empty'], [' \n', 'is empty'], ['x'.repeat(MAX + 1), 'is larger than 256 KB and is not read'], ...(unreadable ? [[null, 'cannot be read']] : [])]) {
        put({ 'pkg/CLAUDE.md': text || '' });
        if (text === null) fs.chmodSync(path.join(app, 'pkg/CLAUDE.md'), 0);
        write('pkg/a.js', 'eval("1");\n');
        const out = card(path.join(app, 'pkg'));
        assert.ok(out.includes(`The nearest CLAUDE.md ${why}, so edits are not scored.`), out);
        assert.doesNotMatch(out, /edit some files|No CLAUDE\.md|No rules found|Never use eval/);
      }
    });
    it('a CLAUDE.md that only imports a missing file', () => {
      put({ 'CLAUDE.md': '@rules.md\n' });
      assert.match(card(), /No rules found[^]*Imports that lead to no file[^\n]*@rules\.md \(not found\)/);
    });
    it('a CLAUDE.md with nothing but paths', () => {
      put({ 'CLAUDE.md': '- @Design\\ Docs/never.md\n- [@docs/run.md](docs/run.md)\n', 'Design Docs/never.md': 'text', 'docs/run.md': 'text' });
      assert.match(card(), /No rules found/);
      assert.doesNotMatch(card(), MORE);
    });
    it('no CLAUDE.md', () => {
      assert.match(card(), /No CLAUDE\.md found for this folder/);
      assert.doesNotMatch(card(), MORE);
    });
    it('a CLAUDE.md without rules, also at the end of a session', () => {
      put({ 'CLAUDE.md': 'A web shop.\n\n@notes.md\n', 'notes.md': 'It sells shoes.\n' });
      event('SessionStart');
      write('a.js', 'eval("1");\n');
      for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
        assert.match(out, /No rules found in CLAUDE\.md or its imports/);
        assert.doesNotMatch(out, MORE);
      }
    });
    it('also when older rows are still listed', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      write('a.js', 'eval("1");\n');
      put({ 'CLAUDE.md': 'A web shop.\n' });
      assert.match(card(), /No rules found[^]*Never use eval.*not in CLAUDE\.md now/);
    });
    it('with rules that no edit has touched, it still asks for edits', () => {
      put({ 'CLAUDE.md': '@a.md', 'a.md': '- Never use `eval`\n' });
      assert.match(card(), MORE);
      assert.doesNotMatch(card(), /No rules found/);
    });
  });
  it('imports that are not read are named beside the rules that are', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n\n@~/a.md @~/b.md @~/c.md @~/d.md @~/e.md\n' });
    write('a.js', 'eval("1");\n');
    assert.match(card(), /1 rules tracked/);
    assert.match(card(), /Imports not read, so no rule is judged: Claude may know an exception from @~\/a\.md \(outside the project\), @~\/b\.md \(outside the project\), @~\/c\.md \(outside the project\), 2 more\n/);
  });
  it('a path cannot add lines to the card or fill it', () => {
    put({ 'CLAUDE.md': `@~/a\u2028b\u0007c.md @~/${'x'.repeat(500)}.md\n` });
    const line = card().split('\n').find(l => l.includes('not read'));
    assert.ok(line.length < 250, line);
    assert.doesNotMatch(card(), /[\u2028\u0007]/);
  });
  it('a card rendered from a ledger alone has no such lines', () => {
    assert.doesNotMatch(renderScorecard(emptyLedger()), /No rules found|No CLAUDE\.md/);
  });
});
