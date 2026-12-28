#!/usr/bin/env node
/**
 * Tests for format-code.js
 *
 * Run: node --test plugins/format-code/tests/format-code.test.js
 * Or:  npm test
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { getFormatter, formatFile, log, FORMATTERS } = require('../format-code.js');
const { needs } = require('../../../tests/formatters.js');

const SCRIPT_PATH = path.join(__dirname, '../format-code.js');

// Hermetic HOME: the hook logs to ~/.claude/hooks-logs: keep test noise
// out of the real home directory. realpathSync: /var vs /private/var on macOS.
const TEST_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-test-home-')));

// Asked the way the hook runs them, from a folder outside any project. The hook's
// `npx --yes` would download a missing Prettier; a test run should not.
const probe = { env: { ...process.env, HOME: TEST_HOME }, cwd: TEST_HOME };
const RUFF = needs('ruff', ['ruff'], probe);
const PRETTIER = needs('Prettier 3', ['npx', '--no-install', 'prettier'], { ...probe, version: /^3\./ });

// ----------------------------------------------------------------------------
// Test helpers
// ----------------------------------------------------------------------------

const tmpDirs = [];

afterEach(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'format-code-test-'));
  tmpDirs.push(dir);
  return dir;
}

function tmpFile(ext, content) {
  const filePath = path.join(tmpDir(), `test${ext}`);
  fs.writeFileSync(filePath, content || '');
  return filePath;
}

function readContent(filePath) {
  return fs.readFileSync(filePath, 'utf-8');
}

function runHook(hookData, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH], { cwd: hookData.cwd, env: { ...process.env, HOME: TEST_HOME, ...env } });
    let stdout = '';

    child.stdout.on('data', (data) => { stdout += data; });
    child.on('close', (code) => {
      try {
        resolve({ code, output: JSON.parse(stdout.trim() || '{}') });
      } catch (e) {
        reject(new Error(`Failed to parse output: ${stdout}`));
      }
    });

    child.stdin.write(JSON.stringify(hookData));
    child.stdin.end();
  });
}

// ----------------------------------------------------------------------------
// Unit Tests - getFormatter
// ----------------------------------------------------------------------------

describe('Unit: getFormatter()', () => {
  it('returns ruff for .py files', () => {
    const result = getFormatter('/path/to/file.py');
    assert.strictEqual(typeof result, 'function');
    assert.ok(Array.isArray(result('/path/to/file.py')));
  });

  it('returns prettier for .js files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/file.js'), 'function');
  });

  it('returns prettier for .ts files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/file.ts'), 'function');
  });

  it('returns prettier for .md files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/readme.md'), 'function');
  });

  it('returns prettier for .yaml files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/config.yaml'), 'function');
  });

  it('returns prettier for .yml files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/config.yml'), 'function');
  });

  it('returns prettier for .json files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/package.json'), 'function');
  });

  it('returns prettier for .html files', () => {
    assert.strictEqual(typeof getFormatter('/path/to/index.html'), 'function');
  });

  it('returns null for unsupported extensions', () => {
    assert.strictEqual(getFormatter('/path/to/file.go'), null);
    assert.strictEqual(getFormatter('/path/to/file.txt'), null);
  });

  it('handles uppercase extensions', () => {
    assert.strictEqual(typeof getFormatter('/path/to/file.PY'), 'function');
    assert.strictEqual(typeof getFormatter('/path/to/file.MD'), 'function');
    assert.strictEqual(typeof getFormatter('/path/to/file.JSON'), 'function');
  });

  it('handles extensions with paths containing dots', () => {
    assert.strictEqual(typeof getFormatter('/path/to/some.config.file.yaml'), 'function');
  });
});

// ----------------------------------------------------------------------------
// Unit Tests - formatFile
// ----------------------------------------------------------------------------

describe('Unit: formatFile()', () => {
  it('returns error for non-existent file', () => {
    const result = formatFile('/nonexistent/path/file.py', '/tmp', 'test-session');
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.error, 'file not found');
  });

  it('returns error for unsupported file type', () => {
    const fp = tmpFile('.txt', 'hello world');
    const result = formatFile(fp, '/tmp', 'test-session');
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.error, 'unsupported file type');
  });

  it('returns error for invalid Python syntax', RUFF, () => {
    const fp = tmpFile('.py', 'def broken(\n');
    const result = formatFile(fp, '/tmp', 'test-session');
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.formatter, 'ruff');
    assert.match(result.error, /Failed to parse/);
  });

  it('formats .py files with ruff and fixes spacing', RUFF, () => {
    const fp = tmpFile('.py', 'x=1\n');
    const result = formatFile(fp, '/tmp', 'test-session');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.formatter, 'ruff');
    const content = readContent(fp);
    assert.ok(content.includes('x = 1'), `Expected ruff to add spaces around '=' but got: ${JSON.stringify(content)}`);
  });

  it('formats .md files with prettier', PRETTIER, () => {
    const fp = tmpFile('.md', '# Hello\n');
    const result = formatFile(fp, '/tmp', 'test-session');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.formatter, 'prettier');
  });

  it('formats .json files with prettier', PRETTIER, () => {
    const fp = tmpFile('.json', '{"a":1}');
    const result = formatFile(fp, '/tmp', 'test-session');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.formatter, 'prettier');
    const content = readContent(fp);
    assert.ok(content.includes('"a": 1'), `Expected prettier to add space after colon but got: ${JSON.stringify(content)}`);
  });

  it('resolves relative paths using cwd', RUFF, () => {
    const fp = tmpFile('.py', 'x=1\n');
    const relPath = path.basename(fp);
    const result = formatFile(relPath, path.dirname(fp), 'test-session');
    assert.strictEqual(result.success, true);
  });
});

// ----------------------------------------------------------------------------
// Integration Tests - stdin/stdout hook flow
// ----------------------------------------------------------------------------

describe('Integration: stdin/stdout hook flow', () => {
  it('honors project .prettierignore patterns for nested files and formats their siblings', PRETTIER, async () => {
    const root = tmpDir();
    fs.writeFileSync(path.join(root, '.prettierignore'), 'gen/*.js\n!gen/keep.js\n');
    fs.mkdirSync(path.join(root, 'gen'));
    const before = 'const  a = 1\n';
    for (const name of ['skip.js', 'keep.js']) {
      const file = path.join('gen', name);
      fs.writeFileSync(path.join(root, file), before);
      const { code, output } = await runHook({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: root });
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(output, {});
    }
    assert.strictEqual(readContent(path.join(root, 'gen/skip.js')), before);
    assert.strictEqual(readContent(path.join(root, 'gen/keep.js')), 'const a = 1;\n');
  });

  it('does not inherit .prettierignore across a nested repository boundary', PRETTIER, async () => {
    const root = tmpDir();
    fs.writeFileSync(path.join(root, '.prettierignore'), '*.json\n');
    const repo = path.join(root, 'child');
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(repo, '.git'));
    const file = path.join(repo, 'app.json');
    fs.writeFileSync(file, '{"a":1}');
    await runHook({ tool_name: 'Write', tool_input: { file_path: file }, cwd: root });
    assert.ok(readContent(file).includes('"a": 1'));
  });

  it('formats .py file via Write tool and returns {}', RUFF, async () => {
    const fp = tmpFile('.py', 'x=1\n');
    const { code, output } = await runHook({
      tool_name: 'Write',
      tool_input: { file_path: fp },
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const content = readContent(fp);
    assert.ok(content.includes('x = 1'), `Expected formatting but got: ${JSON.stringify(content)}`);
  });

  it('formats .json file via Edit tool and returns {}', PRETTIER, async () => {
    const fp = tmpFile('.json', '{"a":1}');
    const { code, output } = await runHook({
      tool_name: 'Edit',
      tool_input: { file_path: fp },
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const content = readContent(fp);
    assert.ok(content.includes('"a": 1'), `Expected formatting but got: ${JSON.stringify(content)}`);
  });

  it('handles filenames with shell characters safely', async () => {
    const maliciousName = 'test$(touch HACKED).py';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'format-code-sec-'));
    tmpDirs.push(dir);
    const fp = path.join(dir, maliciousName);
    fs.writeFileSync(fp, 'x=1\n');

    const { code, output } = await runHook({
      tool_name: 'Write',
      tool_input: { file_path: fp },
      session_id: 'test-session',
      cwd: dir,
    });

    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    assert.strictEqual(fs.existsSync(path.join(dir, 'HACKED')), false, 'Shell injection triggered: HACKED file created');

    // The check above needs no formatter: a shell would run the substitution before looking for one.
    if (!RUFF.skip) assert.ok(readContent(fp).includes('x = 1'), 'File should still be processed');
  });

  it('returns {} for non-matching tool (Read)', async () => {
    const { code, output } = await runHook({
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/test.py' },
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for non-matching tool (Bash)', async () => {
    const { code, output } = await runHook({
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for malformed JSON gracefully', async () => {
    const child = spawn('node', [SCRIPT_PATH], { env: { ...process.env, HOME: TEST_HOME } });
    let stdout = '';

    const result = await new Promise((resolve) => {
      child.stdout.on('data', (data) => { stdout += data; });
      child.on('close', (code) => resolve({ code, output: stdout.trim() }));
      child.stdin.write('not valid json');
      child.stdin.end();
    });

    assert.strictEqual(result.output, '{}');
  });

  it('returns {} when no file_path provided', async () => {
    const { code, output } = await runHook({
      tool_name: 'Write',
      tool_input: {},
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for non-existent file_path', async () => {
    const { code, output } = await runHook({
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/nonexistent-format-code-test.py' },
      session_id: 'test-session',
      cwd: '/tmp',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });
});

// ----------------------------------------------------------------------------
// Integration Tests - an edit changes the file's formatting, nothing else
// ----------------------------------------------------------------------------

// Everything under a folder: kind, mode, content or link target, and write time.
function snapshot(base) {
  const found = {};
  const visit = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      const entry = { mode: stat.mode };
      if (stat.isSymbolicLink()) entry.target = fs.readlinkSync(file);
      if (stat.isFile()) Object.assign(entry, { content: readContent(file), written: stat.mtimeMs });
      if (!/^home\/\.claude(\/hooks-logs(\/[^/]+)?)?$/.test(path.relative(base, file))) found[path.relative(base, file)] = entry;
      if (stat.isDirectory()) visit(file);
    }
  };
  visit(base);
  return found;
}

// A repository, the folder above it, a HOME and a folder that comes first on PATH,
// all in one temp folder. `format` runs the hook and fails unless the only
// difference anywhere in there is the edited file, which must now hold `after`.
// `input` is the path as Claude spells it, passed on without being tidied.
// UV_OFFLINE keeps a regression from downloading.
function project(files) {
  const base = fs.realpathSync(tmpDir());
  const root = path.join(base, 'work/repo');
  const [home, bin] = ['home', 'bin'].map((name) => path.join(base, name));
  for (const dir of [root, home, bin]) fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode: content.startsWith('#!') ? 0o755 : 0o644 });
  }
  const read = (name) => readContent(path.join(root, name));
  const format = async (name, after, env = {}, input = path.join(root, name)) => {
    const expected = snapshot(base);
    const { code, output } = await runHook(
      { tool_name: 'Edit', tool_input: { file_path: input }, session_id: 'test-session', cwd: root },
      { HOME: home, UV_OFFLINE: '1', PATH: [bin, process.env.PATH].join(path.delimiter), ...env },
    );
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const actual = snapshot(base);
    const key = path.relative(base, path.join(root, name));
    if (after !== undefined) Object.assign(expected[key], { content: after, written: actual[key].written });
    assert.deepStrictEqual(actual, expected);
    const logs = path.join(home, '.claude/hooks-logs');
    const lines = fs.readdirSync(logs).sort().flatMap((f) => readContent(path.join(logs, f)).trim().split('\n'));
    return JSON.parse(lines.at(-1));
  };
  return { root, bin, read, format };
}

const GIT = { '.git/HEAD': 'ref: refs/heads/main\n' };

// Stands in for ruff: replaces the edited file with its own name and arguments.
const STAND_INS = { skip: process.platform === 'win32' && 'the stand-ins are shell scripts' };
const standIn = (name) => `#!/bin/sh\nfor file; do :; done\necho "# ${name}: $*" > "$file"\n`;

describe('Integration: Python formatting', () => {
  it('keeps an import added one edit before the code that uses it', RUFF, async () => {
    const p = project({ 'a.py': 'print(1)\n' });
    const edit = async (change, after, level) => {
      fs.writeFileSync(path.join(p.root, 'a.py'), change(p.read('a.py')));
      assert.strictEqual((await p.format('a.py', after)).level, level);
    };
    await edit((text) => text, 'print(1)\n', 'UNCHANGED');
    await edit((text) => `import json\n${text}`, 'import json\n\nprint(1)\n', 'FORMATTED');
    await edit((text) => text.replace('print(1)', 'print(json.dumps(1))'), 'import json\n\nprint(json.dumps(1))\n', 'UNCHANGED');
  });

  it('keeps a re-export, the import order and an f-string without placeholders', RUFF, async () => {
    const source = 'from .x import y\nimport sys\nimport os\n\nprint(f"abc", os, sys)\n';
    const p = project({
      'ruff.toml': 'lint.select = ["F", "I"]\nfix = true\n',
      'pkg/__init__.py': `${source}z=1\n`,
      'pkg/x.py': 'y=1\n',
    });
    await p.format('pkg/__init__.py', `${source}z = 1\n`);
  });

  for (const [title, dependencies] of [['one dependency', '["a-dependency-that-is-not-installed"]'], ['no dependencies', '[]']]) {
    it(`changes only the edited file in a project with ${title}`, RUFF, async () => {
      const p = project({
        ...GIT,
        'pyproject.toml': `[project]\nname = "demo"\nversion = "0"\nrequires-python = ">=3.8"\ndependencies = ${dependencies}\n`,
        '.gitignore': '.venv\n',
        'a.py': 'x=1\n',
        'b.py': 'x=1\n',
      });
      await p.format('a.py', 'x = 1\n');
    });
  }

  it("follows the project's quote style", RUFF, async () => {
    const p = project({ 'pyproject.toml': '[tool.ruff.format]\nquote-style = "single"\n', 'src/a.py': 'x="a"\n' });
    await p.format('src/a.py', "x = 'a'\n");
  });

  it('formats an edited file that git ignores or the ruff settings exclude', RUFF, async () => {
    const p = project({
      ...GIT,
      '.gitignore': 'ignored.py\n',
      'ruff.toml': 'respect-gitignore = true\nextend-exclude = ["gen"]\n',
      'ignored.py': 'x=1\n',
      'gen/a.py': 'x=1\n',
    });
    for (const name of ['ignored.py', 'gen/a.py']) {
      assert.strictEqual((await p.format(name, 'x = 1\n')).level, 'FORMATTED');
    }
  });

  it('logs UNCHANGED for a file that the project makes ruff leave out', RUFF, async () => {
    const p = project({ 'ruff.toml': 'force-exclude = true\nextend-exclude = ["gen"]\n', 'gen/a.py': 'x=1\n', 'b.py': 'x=1\n' });
    assert.strictEqual((await p.format('gen/a.py')).level, 'UNCHANGED');
    assert.strictEqual((await p.format('b.py', 'x = 1\n')).level, 'FORMATTED');
  });

  it('leaves invalid Python alone and logs why', RUFF, async () => {
    const p = project({ 'a.py': 'import json\ndef broken(\n' });
    const entry = await p.format('a.py');
    assert.strictEqual(entry.level, 'ERROR');
    assert.match(entry.error, /Failed to parse/);
  });
});

describe('Integration: only a regular file is formatted', () => {
  for (const [ext, before] of [['py', 'x=1\n'], ['json', '{"a":1}']]) {
    it(`leaves the files in a folder named like a .${ext} file alone`, async () => {
      const p = project({ [`group.${ext}/a.${ext}`]: before, [`group.${ext}/b.${ext}`]: before });
      const entry = await p.format(`group.${ext}`);
      assert.deepStrictEqual([entry.level, entry.reason], ['SKIP', 'not a regular file']);
    });

    it(`leaves a linked .${ext} file and its target alone`, async () => {
      const p = project({ [`../shared.${ext}`]: before });
      fs.symlinkSync(`../shared.${ext}`, path.join(p.root, `link.${ext}`));
      const entry = await p.format(`link.${ext}`);
      assert.deepStrictEqual([entry.level, entry.reason], ['SKIP', 'not a regular file']);
    });

    it(`leaves a .${ext} file with a second name alone`, async () => {
      const p = project({ [`../shared.${ext}`]: before });
      fs.linkSync(path.join(p.root, `../shared.${ext}`), path.join(p.root, `a.${ext}`));
      const entry = await p.format(`a.${ext}`);
      assert.deepStrictEqual([entry.level, entry.reason], ['SKIP', 'the file has more than one name (hard links)']);
    });
  }

  // `linked/..` is the folder above the link's target. Tidied as text it would be
  // the repository, where the same name is a folder of other files.
  const throughLink = (ext, before) => {
    const p = project({ [`../other/group.${ext}`]: before, [`group.${ext}/a.${ext}`]: before, [`group.${ext}/b.${ext}`]: before });
    fs.mkdirSync(path.join(p.root, '../other/deep'));
    fs.symlinkSync('../other/deep', path.join(p.root, 'linked'));
    return p;
  };
  for (const [kind, prefix] of [['an absolute', (p) => `${p.root}/`], ['a relative', () => '']]) {
    it(`formats the file that ${kind} path through a linked folder and .. leads to`, RUFF, async () => {
      const p = throughLink('py', 'x=1\n');
      const entry = await p.format('../other/group.py', 'x = 1\n', {}, `${prefix(p)}linked/../group.py`);
      assert.deepStrictEqual([entry.level, entry.file], ['FORMATTED', path.join(p.root, '../other/group.py')]);
    });

    it(`gives prettier the same file for ${kind} path`, STAND_INS, async () => {
      const p = throughLink('json', '{"a":1}');
      fs.writeFileSync(path.join(p.bin, 'npx'), standIn('npx'), { mode: 0o755 });
      const file = path.join(p.root, '../other/group.json');
      await p.format('../other/group.json', `# npx: --yes prettier --write ${file}\n`, {}, `${prefix(p)}linked/../group.json`);
    });
  }

  it('returns {} for a path that cannot be read', async () => {
    const p = project({});
    fs.symlinkSync('loop', path.join(p.root, 'loop'));
    assert.strictEqual((await p.format('loop/a.py')).reason, 'file not found');
  });
});

describe('Integration: which ruff runs', STAND_INS, () => {
  const RUFF_IN = (dir) => path.join(dir, '.venv/bin/ruff');
  const INSTALLED = { '../../bin/ruff': standIn('installed') };
  const cases = [
    ["the repository's own, for a file below it", 'repository', { ...GIT, [RUFF_IN('.')]: standIn('repository') }],
    ['the nearest one inside the repository', 'package', { ...GIT, [RUFF_IN('.')]: standIn('repository'), [RUFF_IN('src')]: standIn('package') }],
    ['the one at the root when a nearer .venv has none', 'repository', { ...GIT, [RUFF_IN('.')]: standIn('repository'), 'src/.venv/pyvenv.cfg': '' }],
    ['the installed one, not one above the repository', 'installed', { ...GIT, [RUFF_IN('..')]: standIn('above') }],
    ['the installed one, not one above a linked worktree or submodule', 'installed', { '.git': 'gitdir: elsewhere\n', '../.git/HEAD': 'ref: refs/heads/main\n', [RUFF_IN('..')]: standIn('above') }],
    ['the installed one outside a repository', 'installed', { [RUFF_IN('.')]: standIn('folder') }],
  ];
  for (const [title, expected, files] of cases) {
    it(title, async () => {
      const p = project({ ...INSTALLED, ...files, 'src/a.py': 'x=1\n' });
      const file = path.join(p.root, 'src/a.py');
      await p.format('src/a.py', `# ${expected}: format --no-cache ${file}\n`, { VIRTUAL_ENV: path.join(p.root, 'src') });
    });
  }

  it("the installed one when the repository's .venv links out of it", async () => {
    const p = project({ ...INSTALLED, ...GIT, '../env/bin/ruff': standIn('outside'), 'a.py': 'x=1\n' });
    fs.symlinkSync('../env', path.join(p.root, '.venv'));
    await p.format('a.py', `# installed: format --no-cache ${path.join(p.root, 'a.py')}\n`);
  });

  it("a ruff that PATH finds in the repository's .venv, even when that links out of it", async () => {
    const p = project({ ...INSTALLED, ...GIT, '../env/bin/ruff': standIn('activated'), 'a.py': 'x=1\n' });
    fs.symlinkSync('../env', path.join(p.root, '.venv'));
    const PATH = [path.join(p.root, '.venv/bin'), p.bin].join(path.delimiter);
    await p.format('a.py', `# activated: format --no-cache ${path.join(p.root, 'a.py')}\n`, { PATH });
  });

  it('the one a shell would find for a PATH entry through a linked folder and ..', async () => {
    const p = project({ '../other/bin/ruff': standIn('installed'), 'bin/ruff': standIn('folder'), 'a.py': 'x=1\n' });
    fs.mkdirSync(path.join(p.root, '../other/deep'));
    fs.symlinkSync('../other/deep', path.join(p.root, 'linked'));
    await p.format('a.py', `# installed: format --no-cache ${path.join(p.root, 'a.py')}\n`, { PATH: `${p.root}/linked/../bin` });
  });

  it('the installed one for a file whose folder is linked from the repository', async () => {
    const p = project({ ...INSTALLED, ...GIT, [RUFF_IN('.')]: standIn('repository'), '../other/a.py': 'x=1\n' });
    fs.symlinkSync('../other', path.join(p.root, 'linked'));
    const file = path.join(p.root, '../other/a.py');
    await p.format('../other/a.py', `# installed: format --no-cache ${file}\n`, {}, path.join(p.root, 'linked/a.py'));
  });

  it("the installed one, not one that a relative PATH entry finds in the file's folder", async () => {
    const p = project({ ...INSTALLED, ruff: standIn('folder'), 'a.py': 'x=1\n' });
    await p.format('a.py', `# installed: format --no-cache ${path.join(p.root, 'a.py')}\n`, { PATH: ['.', '', p.bin].join(path.delimiter) });
  });

  it('nothing else is started, such as a tool that could download', async () => {
    const p = project({ ...INSTALLED, 'pyproject.toml': '[project]\nname = "demo"\nversion = "0"\ndependencies = ["requests"]\n', 'a.py': 'x=1\n' });
    // Each one leaves a file behind when it is started, which `format` reports.
    for (const name of ['uv', 'uvx', 'pip', 'pip3', 'pipx', 'python', 'python3', 'npx', 'npm', 'curl', 'git']) {
      fs.writeFileSync(path.join(p.bin, name), `#!/bin/sh\necho "$0 $*" >> "${p.bin}/STARTED"\nexit 97\n`, { mode: 0o755 });
    }
    await p.format('a.py', `# installed: format --no-cache ${path.join(p.root, 'a.py')}\n`);
  });
});

describe('Integration: missing programs are named in the log', () => {
  for (const [name, content, error] of [
    ['a.py', 'x=1\n', "Could not start ruff: not found in the repository's .venv or on PATH"],
    ['a.json', '{"a":1}', 'Could not start npx: not found on PATH'],
  ]) {
    it(error, async () => {
      const p = project({ ...GIT, [name]: content });
      const entry = await p.format(name, undefined, { PATH: p.bin });
      assert.deepStrictEqual([entry.level, entry.error], ['ERROR', error]);
    });
  }
});

// ----------------------------------------------------------------------------
// Config Tests - validate FORMATTERS structure
// ----------------------------------------------------------------------------

describe('Config: FORMATTERS structure', () => {
  it('has valid extensions as keys', () => {
    const exts = Object.keys(FORMATTERS);
    assert.ok(exts.length > 0);
    for (const ext of exts) {
      assert.ok(ext.startsWith('.'), `Extension should start with dot: ${ext}`);
    }
  });

  it('has commands for each formatter', () => {
    for (const [ext, getCmds] of Object.entries(FORMATTERS)) {
      assert.ok(typeof getCmds === 'function', `Formatter ${ext} missing commands function`);
      const cmds = getCmds(`/tmp/test${ext}`);
      assert.ok(Array.isArray(cmds), `commands for ${ext} should return array`);
      assert.ok(cmds.length > 0, `commands for ${ext} should have at least one command`);
    }
  });

  it('exports expected functions', () => {
    assert.strictEqual(typeof getFormatter, 'function');
    assert.strictEqual(typeof formatFile, 'function');
    assert.strictEqual(typeof log, 'function');
  });
});
