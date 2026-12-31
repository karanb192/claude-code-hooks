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
const { renderScorecard, emptyLedger, handlePostToolUse, handleSessionEnd, ledgerPath, resolveProject } = require(SCRIPT);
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
    assert.deepStrictEqual(texts(load({ root: null })), ['S', 'M', 'I', 'J']);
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
  const listed = (out) => out.split('\n').filter(l => l.startsWith('│ @ ')).map(l => l.slice(6).replace(/ {2,}/g, ' '));
  const own = (out) => out.split('└')[0].split('\n').filter(l => /^│ (?:\d|- |  #|⚠)/.test(l));
  const data = () => path.join(home, '.claude', 'dead-rules-audit');
  const ledger = () => {
    const dir = path.join(data(), 'projects');
    return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json'))), 'utf-8'));
  };
  const countsPath = () => path.join(data(), fs.readdirSync(data()).find(f => f.endsWith('.counts')));
  const forget = () => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  const MORE = /edit some files/;

  it('the rules of imported files are listed and said not to be judged', () => {
    put({ 'CLAUDE.md': '@rules.md\n@AGENTS.md\n', 'rules.md': '- Never use `eval` in handlers\n', 'AGENTS.md': '- Never use `any` in types\n' });
    event('SessionStart');
    write('src/a.ts', 'const y: any = eval("1");\n');
    for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
      assert.match(out, /Rules from imported files[^]*2 rules, listed and not judged · 1 diffs observed/);
      assert.deepStrictEqual(listed(out), ['Never use eval in handlers 1 - - · imported', 'Never use any in types 1 - - · imported']);
      assert.doesNotMatch(out, MORE);
    }
  });
  it('they are never judged or promoted, however clearly they are broken', () => {
    put({ 'CLAUDE.md': '@a.md\n', 'a.md': '- Never use `eval`\n- Never use `var`\n' });
    for (let i = 0; i < 4; i += 1) write(`a${i}.js`, 'var x = eval("1");\n');
    assert.deepStrictEqual(listed(card()), ['Never use eval 4 - - · imported', 'Never use var 4 - - · imported']);
    assert.match(card(), /overall compliance on judgeable rules: n\/a/);
    assert.doesNotMatch(card(), /promot|violated|\d%/);
    assert.throws(() => ledger(), /ENOENT/);
    const counts = JSON.parse(fs.readFileSync(countsPath(), 'utf-8'));
    assert.deepStrictEqual([counts.diffs, ...Object.values(counts.rules)], [4, 4, 4]);
  });
  it('an edit counts for them only when it has to do with them, and once', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n- Never use `eval`\n', 'b.md': '* Never use **`eval`**\n- Always test the `parser`\n' });
    write('a.js', 'eval("1");\n');
    write('b.js', 'f();\n');
    assert.deepStrictEqual(listed(card()), ['Never use eval 1 - - · imported', 'Always test the parser 0 - - · imported']);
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
      assert.deepStrictEqual(listed(card()), ['Never use var 0 - - · imported'], text);
    }
    put({ 'a.md': `<rules>\n${rule}\n</rules>` });
    assert.strictEqual(listed(card()).length, 1);
  });
  it('a change to an imported file, or a new one, holds from the next edit', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n' });
    event('SessionStart');
    write('1.js', 'eval("1");\n');
    put({ 'a.md': '- Never use `alert`\n', 'b.md': '- Never use `var`\n' });
    write('2.js', 'var x = 1; alert(eval("1"));\n');
    assert.deepStrictEqual(listed(card()), ['Never use alert 1 - - · imported', 'Never use var 1 - - · imported']);
  });
  it('20 of them are shown, 200 are kept, and the card says what is left out', () => {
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
    assert.deepStrictEqual(listed(card(path.join(app, 'pkg'))), ['Never use eval 0 - - · imported']);
  });
  it('the personal CLAUDE.md may import from anywhere', () => {
    put({ '.claude/CLAUDE.md': '@~/notes/mine.md\n@../../shared.md\n', 'notes/mine.md': '- Never use `eval`\n' }, home);
    put({ 'shared.md': '- Never use `var`\n' }, tmp);
    assert.strictEqual(listed(card()).length, 2);
    assert.doesNotMatch(card(), /not read/);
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

  describe('a failure with imports costs only their list', () => {
    const CLAUDE = '# Rules\n\n- Never use `var`, use `const` instead\n\n## Reference\n\n@style.md\n';
    const FAILED = /The list could not be updated, so it is not shown/;
    const noRoot = { skip: process.platform === 'win32' || process.getuid() === 0 };
    // Three edits that break the rule, the fault, four edits that follow it.
    const run = (fault, undo = () => {}) => {
      put({ 'CLAUDE.md': CLAUDE, 'style.md': '- Always write short functions\n' });
      for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
      fault();
      for (let i = 0; i < 4; i += 1) write(`b${i}.js`, 'const x = 1;\n');
      const out = card();
      const { updated, ...rest } = ledger();
      undo();
      return { out, own: own(out), rest };
    };
    // The rule was followed in four edits of seven: 57%, and no promotion.
    const check = ({ own: rows, rest }) => {
      assert.deepStrictEqual(rows, ['│ 1 rules tracked · 7 diffs observed · 0 sessions', '│ 1   Never use var, use const instead   7    3     57%   ']);
      assert.strictEqual(rest.diffs, 7);
      assert.deepStrictEqual(Object.values(rest.rules).map(e => [e.relevant, e.judged, e.violated]), [[7, 7, 3]]);
    };

    it('an image of 40,000 characters in a rule', () => {
      const { out, ...result } = run(() => put({ 'style.md': `- Use this icon: ![icon](data:image/png;base64,${'iVBORw0KGgo'.repeat(3700)})\n` }));
      check(result);
      assert.match(listed(out)[0], /^Use this icon: .* 0 - - · imported$/);
    });
    it('a folder that cannot be written to', noRoot, () => {
      const { out, ...result } = run(() => fs.chmodSync(data(), 0o500), () => fs.chmodSync(data(), 0o700));
      check(result);
      assert.match(out, FAILED);
      assert.deepStrictEqual(listed(out), []);
      // The counts miss four edits, so they begin again with the next one.
      assert.match(card(), FAILED);
      write('c.js', 'const y = 1; // short functions\n');
      assert.match(card(), /1 rules, listed and not judged · 1 diffs observed/);
      assert.strictEqual(listed(card()).length, 1);
    });
    it('something else in the place of the counts is left alone', () => {
      const texts = ['{', '', '[]', 'null', '{"diffs":1,"rules":{}}', '{"format":"dead-rules-audit imports 1","diffs":-1,"rules":{}}', '{"format":"dead-rules-audit imports 1","diffs":1}'];
      for (const text of [...texts, null]) {
        let file;
        const { out, ...result } = run(() => {
          file = countsPath();
          fs.rmSync(file);
          if (text === null) fs.mkdirSync(file); else fs.writeFileSync(file, text);
        });
        check(result);
        assert.match(out, FAILED, String(text));
        if (text === null) assert.ok(fs.statSync(file).isDirectory()); else assert.strictEqual(fs.readFileSync(file, 'utf-8'), text);
        fs.rmSync(file, { recursive: true });
        write('c.js', 'const y = 1;\n');
        assert.match(card(), /1 rules, listed and not judged · 1 diffs observed/);
        forget();
      }
    });

    describe('a file that the plugin did not write stays as it is', () => {
      const MARK = 'dead-rules-audit imports 1';
      const COUNTS = '{"format":"dead-rules-audit imports 1","diffs":1,"rules":{"0123456789ab":1}}';
      const stem = () => path.basename(ledgerPath(resolveProject(app, path.join(app, 'CLAUDE.md'))), '.json');
      const PLACES = {
        mark: () => path.join(data(), `imports-${stem()}.failed`),
        'second mark': () => path.join(data(), 'projects', `imports-${stem()}.failed`),
        counts: () => path.join(data(), `imports-${stem()}.counts`),
      };
      const prefixes = (text) => Array.from({ length: text.length }, (_, n) => text.slice(0, n));
      const others = (text) => [`${text}\n`, ` ${text}`, `${text}${text}`, text.toUpperCase(), `\ufeff${text}`, 'dead', '{}', '{"diffs":1,"rules":{}}'];
      const FOREIGN = {
        mark: [...prefixes(MARK), ...others(MARK), COUNTS],
        counts: [...prefixes(COUNTS), ...others(COUNTS), MARK, COUNTS.replace('}}', '},"more":1}'), COUNTS.replace('ab"', 'xy"'), COUNTS.replace('"diffs"', '"diffs":1,"diffs"')],
      };
      FOREIGN['second mark'] = FOREIGN.mark;
      let before;
      beforeEach(() => {
        before = process.env.HOME;
        process.env.HOME = home;
        put({ 'CLAUDE.md': '- Never use `var`, use `const` instead\n\n@style.md\n', 'style.md': '- Always use `logger`\n' });
        fs.mkdirSync(path.join(data(), 'projects'), { recursive: true });
      });
      afterEach(() => { process.env.HOME = before; });
      const edit = () => {
        handlePostToolUse({ tool_name: 'Write', cwd: app, tool_input: { file_path: path.join(app, 'a.js'), content: 'const x = logger();\n' }, tool_response: { type: 'create', originalFile: null } });
        return handleSessionEnd({ cwd: app, session_id: 'x' }).systemMessage;
      };
      const says = (out, file) => out.includes(`${path.basename(file)} is not a file of this plugin. Move it away to get the list back.`);

      for (const [name, place] of Object.entries(PLACES)) {
        it(`${name}: every other text, a prefix of its own too`, () => {
          const wrong = [];
          for (const text of FOREIGN[name]) {
            const file = place();
            fs.writeFileSync(file, text);
            const { ino } = fs.statSync(file);
            const out = edit();
            const kept = fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === text && fs.statSync(file).ino === ino;
            if (!kept || !says(out, file) || listed(out).length) wrong.push(text);
            fs.rmSync(file);
          }
          assert.deepStrictEqual(wrong, []);
          for (const f of Object.values(PLACES)) fs.rmSync(f(), { force: true });
          assert.deepStrictEqual(listed(edit()), ['Always use logger 1 - - · imported']);
        });
        it(`${name}: a folder, a link and a pipe`, POSIX_ONLY, () => {
          const target = path.join(tmp, 'target');
          for (const make of [f => fs.mkdirSync(f), f => fs.symlinkSync(target, f), f => execFileSync('mkfifo', [f])]) {
            for (const text of [name === 'counts' ? COUNTS : MARK, 'x']) {
              fs.writeFileSync(target, text);
              const file = place();
              make(file);
              const { ino, mode } = fs.lstatSync(file);
              const out = edit();
              assert.deepStrictEqual([fs.lstatSync(file).ino, fs.lstatSync(file).mode, fs.readFileSync(target, 'utf-8')], [ino, mode, text]);
              assert.ok(says(out, file), out);
              fs.rmSync(file, { recursive: true });
            }
          }
        });
      }
      it('its own complete files are used and removed', () => {
        for (const place of [PLACES.mark, PLACES['second mark']]) {
          edit();
          fs.writeFileSync(place(), MARK);
          assert.match(handleSessionEnd({ cwd: app, session_id: 'x' }).systemMessage, /not shown\.\n│ It begins again with the next edit that can be counted/);
          assert.match(edit(), /1 rules, listed and not judged · 1 diffs observed/);
          assert.ok(!fs.existsSync(place()));
          assert.match(edit(), / · 2 diffs observed/);
        }
        assert.deepStrictEqual(fs.readdirSync(data()).filter(f => f.startsWith('imports-')), [path.basename(PLACES.counts())]);
      });
      it('through the hook, as it was found', () => {
        for (const place of [PLACES.mark, PLACES['second mark']]) {
          for (const text of ['dead', '']) {
            fs.writeFileSync(place(), text);
            write('a.js', 'const x = logger();\n');
            assert.strictEqual(fs.readFileSync(place(), 'utf-8'), text);
            assert.ok(says(card(), place()));
            fs.rmSync(place());
          }
        }
      });
    });

    describe('the ledger is safe from it in every layout of the data folder', POSIX_ONLY, () => {
      const inData = (...parts) => path.join(data(), ...parts);
      const link = (target, name) => { fs.rmSync(inData(name), { recursive: true, force: true }); fs.symlinkSync(target, inData(name)); };
      const LAYOUTS = {
        'imported is a link to projects': () => link('projects', 'imported'),
        'imported is a link to the data folder': () => link('.', 'imported'),
        'imported is a link to its parent': () => link('..', 'imported'),
        'projects is a link to imported': () => { fs.renameSync(inData('projects'), inData('imported')); link('imported', 'projects'); },
        'projects is a link to the data folder': () => {
          for (const f of fs.readdirSync(inData('projects'))) fs.renameSync(inData('projects', f), inData(f));
          link('.', 'projects');
        },
      };
      const main = () => { const dir = inData('projects'); return path.join(dir, fs.readdirSync(dir).find(f => /-[0-9a-f]{16}\.json$/.test(f))); };
      const ownPaths = () => { const name = path.basename(main(), '.json'); return ['imports-NAME.counts', 'imports-NAME.failed', 'projects/imports-NAME.failed'].map(f => inData(f.replace('NAME', name))); };
      for (const how of ['linkSync', 'symlinkSync']) {
        [0, 1, 2].forEach((n) => { LAYOUTS[`${how} from its own path ${n + 1} to the ledger`] = () => { fs.rmSync(ownPaths()[n], { force: true }); fs[how](main(), ownPaths()[n]); }; });
      }
      for (const [name, layout] of Object.entries(LAYOUTS)) {
        it(name, () => {
          // The history is from a time without imports, as one of an older version is.
          put({ 'CLAUDE.md': '# Rules\n\n- Never use `var`, use `const` instead\n' });
          for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
          layout();
          put({ 'CLAUDE.md': '# Rules\n\n- Never use `var`, use `const` instead\n\n## Reference\n\n@style.md\n', 'style.md': '- Always use `logger`\n' });
          write('b.js', 'const x = 1;\n');
          const saved = JSON.parse(fs.readFileSync(main(), 'utf-8'));
          assert.deepStrictEqual([saved.diffs, saved.judgement, ...Object.values(saved.rules).map(e => [e.relevant, e.violated])], [4, 2, [4, 3]]);
          const out = card();
          assert.match(own(out).join('\n'), /1 rules tracked · 4 diffs observed.*\n.*4 +3 +25% +⚠ promote/);
          const linked = /its own path/.test(name);
          assert.strictEqual(FAILED.test(out), linked, out);
          assert.strictEqual(listed(out).length, linked ? 0 : 1);
          if (name.startsWith('linkSync')) assert.ok(ownPaths().some(f => fs.existsSync(f)), 'what is not its own stays');
        });
      }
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
  it('is read in time that grows with the text, not with its square', () => {
    // An edit and the card, from the files to the finished lists.
    const ms = (text, main = '@big.md\n') => {
      put({ 'CLAUDE.md': main, 'big.md': text, 'a.md': '- Never use `eval`\n', a: 'a' });
      const began = process.hrtime.bigint();
      const content = 'eval(x);\n'.repeat(1000);
      handlePostToolUse({ tool_name: 'Write', cwd: app, tool_input: { file_path: path.join(app, 'a.js'), content }, tool_response: { type: 'create', originalFile: null } });
      handleSessionEnd({ cwd: app, session_id: 'long' });
      return Number(process.hrtime.bigint() - began) / 1e6;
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
