#!/usr/bin/env node
/**
 * Tests for the files that a CLAUDE.md imports with `@path`: which are read, that their
 * rules are listed and never judged, that they change nothing about the rules of CLAUDE.md
 * itself, and what the card says when there is nothing to score.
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
const { renderScorecard, emptyLedger, handleSessionStart, handlePostToolUse, handleSessionEnd } = require(SCRIPT);
const { readImports } = require('../lib/imports.js');
const { readMarkdown } = require('../lib/markdown.js');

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
const load = (options) => {
  const source = path.join(app, 'CLAUDE.md');
  return readImports(source, fs.readFileSync(source, 'utf-8'), { root: app, home, maxBytes: MAX, ...options });
};
const texts = (loaded) => loaded.files.map(lines => lines.map(l => l.text).join('\n').trim());

describe('which "@" is an import', () => {
  const targets = (text) => readMarkdown(text).imports;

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
  it('a comment goes on until it ends, across lists and titles', () => {
    for (const hidden of ['Rules <!--\n- @a.md\n- b\n-->', '# Rules <!--\n\n@a.md\n\n# B\n@a.md\n-->', '- a <!--\n- @a.md\n-->', '> a <!--\n\n@a.md\n-->', '<!-- x --> text <!--\n@a.md\n-->', 'x <!--\n```\n-->\n```\n@a.md\n```']) {
      assert.deepStrictEqual(targets(`${hidden}\n\n@b.md`), ['b.md'], hidden);
    }
    // Without an end it is a comment only where it begins the line.
    assert.deepStrictEqual(targets('Write <!-- to open one\n@b.md'), ['b.md']);
    assert.deepStrictEqual(targets('<!-- open\n@b.md'), []);
  });
});

describe('a line of more than 2000 characters', () => {
  const x = 'x'.repeat(2000);
  const read = (text) => { const { imports, lines, cut } = readMarkdown(text); return { imports, cut, text: lines.map(l => l.text.trim()).filter(Boolean).map(t => t.slice(0, 12)) }; };
  it('is read up to there, and what may be an import behind that is told', () => {
    assert.deepStrictEqual(read(`@a.md ${x} @b.md\n@c.md`), { imports: ['a.md', 'c.md'], cut: true, text: [`@a.md ${x}`.slice(0, 12), '@c.md'] });
    assert.strictEqual(read(`${x} me@example.com\n@c.md`).cut, false);
    for (const path of ['docs/rules.md', 'My\\ Docs/rules.md']) {
      const { imports, cut } = read(`${x.slice(9)} @${path}`);
      assert.deepStrictEqual([imports, cut], [[], true], path);
    }
    assert.deepStrictEqual(read(`${x.slice(6)} @a.md`), { imports: ['a.md'], cut: false, text: ['xxxxxxxxxxxx'] });
    put({ 'CLAUDE.md': `@a.md ${x} @b.md`, 'a.md': 'A', 'b.md': 'B' });
    assert.deepStrictEqual(texts(load()), ['A']);
    assert.deepStrictEqual(load().unread, [{ target: '', why: 'what follows the first 2000 characters of a line' }]);
  });
  it('a comment that ends or begins behind that is still one', () => {
    for (const text of [`<!-- ${x} @a.md -->`, `<!--\n${x} -->`, `<!-- @a.md\n${x} --> @a.md <!--\n@a.md\n-->`, `<!-- a\n${x} --> <!-- \n\n@a.md -->`]) {
      const { imports } = read(`${text}\n\n@b.md`);
      assert.deepStrictEqual(imports, ['b.md'], text.slice(0, 20));
    }
    assert.deepStrictEqual(read(`text <!-- hidden ${x} -->\n@b.md`).text, ['text', '@b.md']);
    assert.deepStrictEqual(read(`${x} <!--\n@a.md\n-->\n@b.md`).imports, ['b.md']);
    assert.deepStrictEqual(read(`${x} <!--\n@b.md`).imports, ['b.md']);
  });
  it('a carriage return alone ends a line too', () => {
    assert.deepStrictEqual(read('```\r@a.md\r```\r@b.md\r\n@c.md').imports, ['b.md', 'c.md']);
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
    assert.deepStrictEqual(loaded.unread, [{ target: '5.md', why: 'more than 4 imports deep' }]);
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
    assert.deepStrictEqual(loaded.unread, ['../secret.md', '~/mine.md', 'link.md'].map(target => ({ target, why: 'outside the project' })));
  });
  it('nothing for a CLAUDE.md that is not in the project, or when there is no project', () => {
    put({ 'CLAUDE.md': '@sub/in.md\n@out.md\n@~/mine.md\n@someone', 'sub/in.md': 'I', 'out.md': 'O' });
    put({ 'mine.md': 'M' }, home);
    const why = 'named by a CLAUDE.md outside the project';
    for (const root of [path.join(app, 'sub'), null]) {
      const loaded = load({ root });
      assert.deepStrictEqual(texts(loaded), []);
      assert.deepStrictEqual(loaded.unread, ['sub/in.md', 'out.md', '~/mine.md'].map(target => ({ target, why })));
    }
  });
  it('a folder whose name begins like the project is outside it', () => {
    put({ 'x.md': 'X' }, path.join(tmp, 'app-two'));
    put({ 'CLAUDE.md': '@../app-two/x.md\n@..x/y.md', '..x/y.md': 'Y' });
    assert.deepStrictEqual(texts(load()), ['Y']);
  });
  it('only text and Markdown', () => {
    put({ 'CLAUDE.md': '@package.json @run.py @logo.png @NOTES @a.MD @b.txt', 'package.json': '{}', 'run.py': '# never call this', 'logo.png': 'x', NOTES: 'N', 'a.MD': 'A', 'b.txt': 'B' });
    assert.deepStrictEqual(texts(load()), ['N', 'A', 'B']);
    assert.deepStrictEqual(load().unread, []);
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
    assert.deepStrictEqual(load().unread, [{ target: `${tmp}/NOTES`, why: 'outside the project' }]);
  });
  it('what cannot be opened is named', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
    put({ 'CLAUDE.md': '@shut.md\n@a.md', 'shut.md': 'S', 'a.md': 'A' });
    fs.chmodSync(path.join(app, 'shut.md'), 0);
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['A']);
    assert.deepStrictEqual(loaded.unread, [{ target: 'shut.md', why: 'not readable' }]);
  });
  it('one size limit holds for all files together', () => {
    put({ 'CLAUDE.md': '@big.md\n@small.md\n@big2.md', 'big.md': 'b'.repeat(600), 'small.md': 'S', 'big2.md': 'c'.repeat(600) });
    const loaded = load({ maxBytes: 1000 });
    assert.deepStrictEqual(texts(loaded).map(t => t[0]), ['b', 'S']);
    assert.deepStrictEqual(loaded.unread, [{ target: 'big2.md', why: 'too large' }]);
  });
  it('and so does the number of paths looked up', () => {
    const names = Array.from({ length: 300 }, (_, i) => `n${i}.md`);
    put({ 'CLAUDE.md': names.map(n => `@${n}`).join('\n'), ...Object.fromEntries(names.map(n => [n, `x\n@${n}`])) });
    const loaded = load();
    assert.ok(loaded.files.length <= 100, String(loaded.files.length));
    assert.deepStrictEqual(loaded.unread, [{ target: '', why: 'more than 100 imports' }]);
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
  const listed = (out) => out.split('\n').filter(l => l.startsWith('│ @ ')).map(l => l.slice(6).replace(/ +· imported$/, ''));
  const own = (out) => out.split('└')[0].split('\n').filter(l => /^│ (?:\d|- |  #|⚠)/.test(l));
  const data = () => path.join(home, '.claude', 'dead-rules-audit');
  const ledger = () => {
    const dir = path.join(data(), 'projects');
    return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json'))), 'utf-8'));
  };
  const forget = () => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  const MORE = /edit some files/;

  it('the rules of imported files are listed and said not to be judged', () => {
    put({ 'CLAUDE.md': '@rules.md\n@AGENTS.md\n', 'rules.md': '- Never use `eval` in handlers\n', 'AGENTS.md': '- Never use `any` in types\n' });
    event('SessionStart');
    write('src/a.ts', 'const y: any = eval("1");\n');
    for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
      assert.match(out, /Rules from imported files[^]*2 rules, listed and not judged\. Only rules in CLAUDE\.md itself are\.\n│ @   Never use eval in handlers +· imported\n/);
      assert.deepStrictEqual(listed(out), ['Never use eval in handlers', 'Never use any in types']);
      assert.doesNotMatch(out, MORE);
    }
  });
  it('they are never judged or promoted, however clearly they are broken', () => {
    put({ 'CLAUDE.md': '@a.md\n', 'a.md': '- Never use `eval`\n- Never use `var`\n' });
    for (let i = 0; i < 4; i += 1) write(`a${i}.js`, 'var x = eval("1");\n');
    assert.deepStrictEqual(listed(card()), ['Never use eval', 'Never use var']);
    assert.match(card(), /0 rules tracked · 0 diffs observed[^]*overall compliance on judgeable rules: n\/a/);
    assert.doesNotMatch(card(), /promot|violated|\d%/);
    assert.ok(!fs.existsSync(data()));
  });
  it('a rule is listed once, in the order in which the files are loaded', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n- Never use `eval`\n', 'b.md': '* Never use **`eval`**\n- Always test the `parser`\n' });
    assert.deepStrictEqual(listed(card()), ['Never use eval', 'Always test the parser']);
  });
  it('a rule that CLAUDE.md has too is a rule of CLAUDE.md', () => {
    const long = `- Never use \`eval\` for ${'x'.repeat(240)}`;
    put({ 'CLAUDE.md': `- Never use \`var\`\n${long}\n\n@a.md\n`, 'a.md': `1. Never use \`var\`\n${long}\n${long} and more\n` });
    for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
    assert.match(card(), /1 +Never use var +3 +3 +0% +⚠/);
    assert.strictEqual(listed(card()).length, 1);
  });
  it('imports change nothing about the rules of CLAUDE.md itself', () => {
    const rules = ['- Never use `eval`', '- Never use `var`, use `const` instead', '- Use `logger` instead of `console.log`', '- Always run `npm test`', '<!--\n- Never use `alert`\n-->', '    - Never use `fetch`'].join('\n');
    const others = {
      'a.md': '- Never use `let`, use `var` instead\n', 'b.md': 'The ban on eval does not apply to tests.\n', 'c.md': '# Tests\n\nThese rules are only for production. Anything goes here.\n',
      'd.md': 'Rules <!--\n- Never use `eval`\n', 'e.md': '- Never use `eval`\n- Never use `parse`\n',
    };
    const edits = () => {
      for (let i = 0; i < 3; i += 1) write(`tests/${i}.js`, 'var x = eval("1"); console.log(x); alert(fetch(x));\n');
      event('SessionEnd');
      const out = [own(card()), { ...ledger(), updated: null }];
      forget();
      return out;
    };
    put({ 'CLAUDE.md': `${rules}\n` });
    const alone = edits();
    assert.ok(alone[0].some(l => l.includes('promote')));
    for (const place of ['below', 'above']) {
      const imports = `${Object.keys(others).map(f => `@${f}`).join('\n')}\n@~/x.md\n@gone.md`;
      // The import lines are text of CLAUDE.md, which has its own say in what is judged.
      const text = (lines) => (place === 'below' ? `${rules}\n\n# Notes\n\n${lines}\n` : `# Notes\n\n${lines}\n\n# Rules\n\n${rules}\n`);
      put({ 'CLAUDE.md': text(imports) });
      const without = edits();
      put({ 'CLAUDE.md': text(imports), ...others });
      assert.deepStrictEqual(edits(), without, place);
      for (const f of Object.keys(others)) fs.rmSync(path.join(app, f));
      if (place === 'below') assert.deepStrictEqual(without, alone);
    }
  });
  it('what is commented out, an example or a path is not listed', () => {
    const rule = '- Never use `eval`';
    for (const text of [`<!-- ${rule} -->`, `<!--\n${rule}\n\n-->`, `- item\n\n  <!--\n  ${rule}\n\n  -->`, '- <!-- Never use `eval` -->', `Rules <!--\n${rule}\n${rule}\n-->`, `# Rules <!--\n${rule}\n-->`, `text\n\n    ${rule}`,
      `\`\`\`\n${rule}\n\`\`\``, `\`\`\`\`\n\`\`\`\n${rule}\n\`\`\`\n\`\`\`\``, `<example>\n\`\`\`\n${rule}\n\`\`\`\n</example>`, '- @docs/never.md', '- @Design\\ Docs/never.md', '- [@docs/run.md](docs/run.md)', '- See `@docs/run.md`']) {
      put({ 'CLAUDE.md': '@a.md', 'a.md': text });
      assert.deepStrictEqual(listed(card()), [], text);
      put({ 'a.md': `${text}\n\n- Never use \`var\`` });
      assert.deepStrictEqual(listed(card()), ['Never use var'], text);
    }
    put({ 'a.md': `<rules>\n${rule}\n</rules>` });
    assert.strictEqual(listed(card()).length, 1);
  });
  it('a change to an imported file, or a new one, is on the next card', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n' });
    event('SessionStart');
    assert.deepStrictEqual(listed(card()), ['Never use eval']);
    put({ 'a.md': '- Never use `alert`\n', 'b.md': '- Never use `var`\n' });
    assert.deepStrictEqual(listed(JSON.parse(event('SessionEnd')).systemMessage), ['Never use alert', 'Never use var']);
  });
  it('20 of them are shown, 200 are looked for, and the card says what is left out', () => {
    put({ 'CLAUDE.md': '@a.md', 'a.md': Array.from({ length: 300 }, (_, i) => `- Never do thing number ${i}`).join('\n') });
    const out = card();
    assert.strictEqual(listed(out).length, 20);
    assert.match(out, /and 180 more/);
    assert.match(out, /Only the first 200 rules are listed/);
  });
  it('inside a repository a package may import from its root, outside git only from its own folder', () => {
    put({ 'pkg/CLAUDE.md': '@../shared.md\n', 'shared.md': '- Never use `eval`\n' });
    assert.match(card(path.join(app, 'pkg')), /CLAUDE\.md has no rules of its own[^]*@\.\.\/shared\.md \(outside the project\)/);
    execFileSync('git', ['init', '-q'], { cwd: app });
    assert.deepStrictEqual(listed(card(path.join(app, 'pkg'))), ['Never use eval']);
  });
  describe('rules of one project are not on the card of another', () => {
    const OTHER = '- Never use `secret` of other\n';
    let other;
    beforeEach(() => {
      other = path.join(tmp, 'other');
      put({ 'notes.md': OTHER }, other);
      put({ 'guide.md': '- Never use `eval`\n\n@../other/notes.md\n@deep/er.md\n', 'deep/er.md': `- Never use \`var\`\n\n@../../other/notes.md\n@${tmp}/other/notes.md\n` });
      for (const cwd of [app, other]) execFileSync('git', ['init', '-q'], { cwd });
    });
    const cards = () => [card(), JSON.parse(event('SessionEnd')).systemMessage, JSON.parse(event('Manual')).systemMessage];

    it('with the import in a CLAUDE.md of the repository', () => {
      put({ 'CLAUDE.md': '@guide.md\n' });
      for (const out of cards()) {
        assert.deepStrictEqual(listed(out), ['Never use eval', 'Never use var']);
        assert.match(out, /not listed: @\.\.\/other\/notes\.md \(outside the project\)\n/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('with the same import in a CLAUDE.md above both', () => {
      put({ 'CLAUDE.md': '- Always write tests\n\n@app/guide.md\n@other/notes.md\n' }, tmp);
      for (const out of cards()) {
        assert.deepStrictEqual(listed(out), []);
        assert.match(out, /@app\/guide\.md \(named by a CLAUDE\.md outside the project\), @other\/notes\.md \(named by/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('through links', POSIX_ONLY, () => {
      fs.symlinkSync(other, path.join(app, 'linked'));
      fs.symlinkSync(path.join(other, 'notes.md'), path.join(app, 'notes.md'));
      put({ 'CLAUDE.md': '@linked/notes.md\n@notes.md\n' });
      for (const out of cards()) assert.match(out, /not listed: @linked\/notes\.md \(outside the project\), @notes\.md \(outside the project\)\n/);
      // A CLAUDE.md is where it really is.
      fs.rmSync(path.join(app, 'CLAUDE.md'));
      put({ 'CLAUDE.md': '@notes.md\n' }, other);
      fs.symlinkSync(path.join(other, 'CLAUDE.md'), path.join(app, 'CLAUDE.md'));
      for (const out of cards()) {
        assert.match(out, /@notes\.md \(named by a CLAUDE\.md outside the project\)/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('in a worktree inside the repository, from the worktree alone', () => {
      put({ 'CLAUDE.md': '@guide.md\n' });
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: app, stdio: 'ignore' });
      git('add', '.');
      git('commit', '-qm', 'x');
      git('worktree', 'add', '-q', 'trees/one');
      const tree = path.join(app, 'trees', 'one');
      put({ 'CLAUDE.md': '@guide.md\n@../../guide.md\n', 'guide.md': '- Never use `alert`\n' }, tree);
      const out = card(tree);
      assert.deepStrictEqual(listed(out), ['Never use alert']);
      assert.match(out, /@\.\.\/\.\.\/guide\.md \(outside the project\)/);
    });
  });
  it('the personal CLAUDE.md brings in nothing, and the card says so', () => {
    put({ '.claude/CLAUDE.md': '- Never use `alert`\n\n@~/notes/mine.md\n@../../shared.md\n', 'notes/mine.md': '- Never use `eval`\n' }, home);
    put({ 'shared.md': '- Never use `var`\n' }, tmp);
    assert.deepStrictEqual(listed(card()), []);
    assert.match(card(), /not listed: @~\/notes\/mine\.md \(named by a CLAUDE\.md outside the project\), @\.\.\/\.\.\/shared\.md \(named by/);
  });
  it('a session that began before an update of the plugin still ends', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n' });
    event('SessionStart');
    const file = path.join(home, '.claude', 'dead-rules-audit', 'session-s.json');
    const { cwd, project, ts, rules } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(file, JSON.stringify({ cwd, project, ts, rules }));
    fs.rmSync(path.join(app, 'CLAUDE.md'));
    event('SessionStart', { source: 'compact' });
    assert.match(JSON.parse(event('SessionEnd')).systemMessage, /1 sessions/);
  });

  describe('nothing is saved about imported rules', () => {
    const OWN = '# Rules\n\n- Never use `var`, use `const` instead\n';
    const IMPORTING = `${OWN}\n## Reference\n\n@style.md @gone.md\n`;
    let before;
    beforeEach(() => { before = process.env.HOME; process.env.HOME = home; });
    afterEach(() => { process.env.HOME = before; });
    const session = () => {
      const input = { session_id: 's', cwd: app };
      handleSessionStart(input);
      for (const [file, content] of [['a.js', 'var x = logger();\n'], ['b.js', 'const y = 1;\n']]) {
        handlePostToolUse({ ...input, tool_name: 'Write', tool_input: { file_path: path.join(app, file), content }, tool_response: { type: 'create', originalFile: null } });
      }
      return handleSessionEnd(input).systemMessage;
    };
    // Every call that changes something on disk, by any module of the plugin.
    const changes = (work) => {
      const names = Object.keys(fs).filter(k => /^(?:write|append|rename|unlink|rm|mkdir|mkdtemp|copy|cp|link|symlink|truncate|ftruncate|chmod|fchmod|lchmod|chown|fchown|lchown|utimes|futimes|lutimes|createWrite|fsync|fdatasync)/.test(k) && typeof fs[k] === 'function');
      const real = Object.fromEntries([...names, 'openSync', 'open'].map(k => [k, fs[k]]));
      const calls = [];
      const note = (k, args) => calls.push(`${k} ${args.filter(a => typeof a === 'string' && a.startsWith(tmp)).map(a => path.relative(tmp, a).replace(/\d+\.tmp$/, 'tmp')).join(' ')}`);
      for (const k of names) fs[k] = (...args) => { note(k, args); return real[k](...args); };
      for (const k of ['openSync', 'open']) fs[k] = (...args) => { if (![undefined, 'r', 0].includes(args[1])) note(k, args); return real[k](...args); };
      try { work(); } finally { Object.assign(fs, real); }
      return calls;
    };
    const files = () => fs.readdirSync(path.join(home, '.claude'), { recursive: true }).map(String).sort();

    it('a session with imports makes the same changes on disk as one without', () => {
      put({ 'CLAUDE.md': OWN, 'style.md': '- Always use `logger`\n' });
      const without = changes(session);
      const names = files();
      forget();
      put({ 'CLAUDE.md': IMPORTING });
      let out;
      const withImports = changes(() => { out = session(); });
      assert.deepStrictEqual(listed(out), ['Always use logger']);
      assert.ok(without.length > 4, String(without));
      assert.deepStrictEqual(withImports, without);
      assert.deepStrictEqual(files(), names);
    });
    it('with imported rules alone an edit and a card change nothing', () => {
      put({ 'CLAUDE.md': '@style.md\n', 'style.md': '- Always use `logger`\n' });
      const edit = () => handlePostToolUse({ cwd: app, tool_name: 'Write', tool_input: { file_path: path.join(app, 'a.js'), content: 'logger();\n' }, tool_response: { type: 'create', originalFile: null } });
      assert.deepStrictEqual(changes(edit), []);
      assert.deepStrictEqual(listed(card()), ['Always use logger']);
      assert.deepStrictEqual(fs.readdirSync(home), []);
    });
    it('a card leaves the data folder byte for byte as it is', () => {
      put({ 'CLAUDE.md': IMPORTING, 'style.md': '- Always use `logger`\n' });
      session();
      const content = () => files().map((f) => { const file = path.join(home, '.claude', f); return [f, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf-8') : '', fs.statSync(file).mtimeMs]; });
      const was = content();
      assert.strictEqual(listed(card()).length, 1);
      assert.deepStrictEqual(content(), was);
    });
  });

  describe('a failure with imports costs only their list', () => {
    const NOT_NOW = /┌─ Rules from imported files ─+\n│ The list is not available this time\.\n└─+\n$/;
    // Runs the plugin with a fault in reading imports.
    const faulty = (fault, args, input) => {
      const preload = path.join(tmp, 'fault.js');
      fs.writeFileSync(preload, fault);
      const r = spawnSync(process.execPath, ['-r', preload, SCRIPT, ...args], { cwd: app, env: { ...process.env, HOME: home }, input, encoding: 'utf-8' });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout;
    };
    const FAULTS = {
      'an error in reading': "const fs = require('fs'); fs.realpathSync.native = () => { throw Object.assign(new Error('no'), { code: 'EMFILE' }); };",
      'no time left': "let t = 0; Object.defineProperty(globalThis, 'performance', { value: { now: () => (t += 501) } });",
    };
    for (const [name, fault] of Object.entries(FAULTS)) {
      it(name, () => {
        put({ 'CLAUDE.md': '# Rules\n\n- Never use `var`, use `const` instead\n\n## Reference\n\n@style.md\n', 'style.md': '- Always use `logger`\n' });
        for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
        const well = card();
        assert.strictEqual(listed(well).length, 1);
        const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's', cwd: app });
        for (const out of [faulty(fault, ['--render']), JSON.parse(faulty(fault, [], end)).systemMessage]) {
          assert.match(out, NOT_NOW);
          assert.deepStrictEqual(listed(out), []);
          assert.deepStrictEqual(own(out).slice(1), own(well).slice(1));
          assert.ok(own(out).some(l => l.includes('promote')));
        }
        assert.strictEqual(ledger().sessions, 1);
        assert.strictEqual(listed(card()).length, 1);
      });
    }
    it('an image of 40,000 characters in a rule', () => {
      put({ 'CLAUDE.md': '- Never use `var`\n\n@style.md\n', 'style.md': `- Use this icon: ![icon](data:image/png;base64,${'iVBORw0KGgo'.repeat(3700)})\n` });
      write('a.js', 'var x = 1;\n');
      assert.match(card(), /1 +Never use var +1 +1 +0%/);
      assert.match(listed(card())[0], /^Use this icon: .{1,40}\.\.\.$/);
    });
  });

  describe('a card without rules says why, and does not ask for more edits', () => {
    it('no CLAUDE.md', () => {
      assert.match(card(), /No CLAUDE\.md found for this folder/);
      assert.doesNotMatch(card(), MORE);
    });
    it('an empty or a large one, and whose rules are used then', () => {
      for (const [text, why] of [['', 'is empty'], ['x'.repeat(MAX + 1), 'is larger than 256 KB and is not read']]) {
        put({ 'pkg/CLAUDE.md': text });
        const at = path.join(app, 'pkg');
        assert.ok(card(at).includes(`The nearest CLAUDE.md ${why}, so there are no rules to score.`), card(at));
        assert.doesNotMatch(card(at), /edit some files|No CLAUDE\.md|no rules of its own/);
        put({ 'CLAUDE.md': '- Never use `eval`\n' });
        write('pkg/a.js', 'eval("1");\n');
        assert.ok(card(at).includes(`The nearest CLAUDE.md ${why}. The rules are those of the next one found.`), card(at));
        assert.match(card(at), /Never use eval/);
        fs.rmSync(path.join(app, 'CLAUDE.md'));
      }
    });
    it('one that cannot be read', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      fs.chmodSync(path.join(app, 'CLAUDE.md'), 0);
      assert.match(card(), /CLAUDE\.md cannot be read/);
      assert.doesNotMatch(card(), /edit some files|No CLAUDE\.md|no rules of its own/);
    });
    it('one without rules, also at the end of a session', () => {
      put({ 'CLAUDE.md': 'A web shop.\n\n@notes.md\n', 'notes.md': 'It sells shoes.\n' });
      event('SessionStart');
      write('a.js', 'eval("1");\n');
      for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
        assert.match(out, /CLAUDE\.md has no rules of its own/);
        assert.doesNotMatch(out, MORE);
      }
    });
    it('also when older rows are still listed', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      write('a.js', 'eval("1");\n');
      put({ 'CLAUDE.md': 'A web shop.\n' });
      assert.match(card(), /CLAUDE\.md has no rules of its own[^]*Never use eval.*not in CLAUDE\.md now/);
    });
    it('with rules of its own that no edit has touched, it still asks for edits', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n\n@a.md', 'a.md': '- Never use `var`\n' });
      assert.match(card(), MORE);
      assert.strictEqual(listed(card()).length, 1);
    });
  });
  it('imports that are not read are named beside the rules that are', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n\n# Notes\n\n@gone.md @~/b.md @~/c.md @~/d.md @~/e.md\n' });
    for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'eval("1");\n');
    assert.match(card(), /violated 3\/3/);
    assert.match(card(), /Imports not read, their rules are not listed: @gone\.md \(not found\), @~\/b\.md \(outside the project\), @~\/c\.md \(outside the project\), 2 more\n/);
  });
  it('a path cannot add lines to the card or fill it', () => {
    put({ 'CLAUDE.md': `@~/a\u2028b\u0007c.md @~/${'x'.repeat(500)}.md\n` });
    const line = card().split('\n').find(l => l.includes('not read'));
    assert.ok(line.length < 250, line);
    assert.doesNotMatch(card(), /[\u2028\u0007]/);
  });
  it('a card rendered from a ledger alone has no such lines', () => {
    assert.doesNotMatch(renderScorecard(emptyLedger()), /No rules found|No CLAUDE\.md|imported/);
  });
});

describe('long input', () => {
  const LONG = 2000;
  const cpu = (work) => {
    const { user, system } = process.cpuUsage();
    work();
    const now = process.cpuUsage();
    return (now.user + now.system - user - system) / 1000;
  };
  const rows = (row) => `${row}\n`.repeat(Math.ceil(MAX / row.length)).slice(0, MAX);
  // What a pattern could try again from every place, or for every length.
  const HOSTILE = {
    'a fence and a carriage return': `${'~'.repeat(100000)}\rtext`,
    'fences and a line separator': rows(`${'~'.repeat(LONG - 9)}\u2028text`),
    'ticks and a carriage return': `${'`'.repeat(100000)}\rtext`,
    'ticks, one more each time': Array.from({ length: 700 }, (_, i) => '`'.repeat(i + 1)).join(' '),
    'paths that end in punctuation': rows(`@a${'!'.repeat(1000)}a`),
    'paths of punctuation': rows(`@a${'!a'.repeat(500)}!`),
    'list marks': rows(`${'- '.repeat(900)}~~`),
    'numbers': rows(`${'1. '.repeat(600)}\`\``),
    'a line of dashes': rows(`${'- '.repeat(900)}x`),
    'a line of spaces': rows(`-${' '.repeat(900)}-${' '.repeat(900)}x`),
    'a tag that does not end': rows(`<a ${'b '.repeat(900)}<`),
    'the name of a tag': rows(`<${'a'.repeat(1900)}!`),
    'comments that do not end': '<!-- ` '.repeat(MAX / 7),
    'rules': rows(`- Never use ${'`a '.repeat(600)}`),
    'numbers in a rule': rows(`- Never ${'1'.repeat(1800)}`),
    'spaces in a rule': rows(`- Never${' '.repeat(1800)}x`),
    'carriage returns': '\r'.repeat(MAX),
  };

  it('takes processor time in line with its size, whatever is in it', () => {
    readMarkdown('warm up');
    for (const [name, text] of Object.entries(HOSTILE)) {
      const ms = cpu(() => readMarkdown(text));
      assert.ok(ms < 600, `${name}: ${ms} ms`);
    }
  });
  it('nor does it hold up the card', () => {
    for (const [name, text] of Object.entries(HOSTILE)) {
      put({ 'CLAUDE.md': '- Never use `var`\n\n@big.md\n', 'big.md': text.slice(0, MAX - 100) });
      const ms = cpu(() => handleSessionEnd({ cwd: app, session_id: 'long' }));
      assert.ok(ms < 1200, `${name}: ${ms} ms`);
    }
  });
  it('and so do many references and small parts', () => {
    const ms = (text, main = '@big.md\n') => {
      put({ 'CLAUDE.md': main, 'big.md': text, 'a.md': '- Never use `eval`\n', a: 'a' });
      return cpu(() => handleSessionEnd({ cwd: app, session_id: 'long' }));
    };
    const references = '@a.md '.repeat(32000);
    assert.ok(ms(references) < 1500);
    assert.ok(ms('', references) < 1500);
    let total = 0;
    for (const seed of ['`', '` `` ', '<!--', '<!-- `', '@', '@a ', '@.', '@a\\ ', '[@a](', '    @a\n\n', '- `\n', '> ', '```\n', '-->', ' ', '#', '<a ', '<a>\n', '@a.md\n', '- @a.md\n', 'a <!--\n@a.md\n-->\n', 'a <!--\n', '* * * ', '- a\n  - b\n', '- Never use `eval`\n', '- Use it\n', 'use ', '- Use `.a.a.a', '- Use $$$(((', '- Use a b c d ', `- Use ${'x'.repeat(150)}\n`]) {
      total += ms(`@${seed.repeat(Math.ceil(MAX / seed.length))}`.slice(0, MAX - 2000));
    }
    assert.ok(total < 20000, String(total));
  });
});
