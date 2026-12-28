#!/usr/bin/env node
/**
 * Tests for format-code.js
 *
 * Run: node --test plugins/format-code/tests/format-code.test.js
 * Or:  npm test
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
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
const RUFF = needs('uv and ruff', ['uv', 'run', '--offline', '--no-python-downloads', '--no-project', 'ruff'], probe);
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
    const child = spawn(process.execPath, [SCRIPT_PATH], { env: { ...process.env, HOME: TEST_HOME, ...env } });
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
// Integration Tests - a Python edit changes the file's formatting, nothing else
// ----------------------------------------------------------------------------

// A project in its own temp folder and a HOME of its own, so a test can list
// everything the hook left behind. UV_OFFLINE keeps a regression from downloading.
function pyProject(files) {
  const root = fs.realpathSync(tmpDir());
  const home = fs.realpathSync(tmpDir());
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const read = (name) => readContent(path.join(root, name));
  const format = async (name, env = {}) => {
    const { code, output } = await runHook(
      { tool_name: 'Edit', tool_input: { file_path: path.join(root, name) }, session_id: 'test-session', cwd: root },
      { HOME: home, UV_OFFLINE: '1', ...env },
    );
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const logs = path.join(home, '.claude/hooks-logs');
    const lines = fs.readdirSync(logs).sort().flatMap((f) => readContent(path.join(logs, f)).trim().split('\n'));
    return JSON.parse(lines.at(-1));
  };
  return { root, home, read, format };
}

function venv(dir, home) {
  const r = spawnSync('uv', ['venv', '--quiet', '--no-cache', '--offline', '--no-python-downloads', '--no-config', dir], {
    encoding: 'utf8', cwd: home, env: { ...process.env, HOME: home },
  });
  assert.strictEqual(r.status, 0, r.stderr);
}

function onPath(command) {
  const dir = process.env.PATH.split(path.delimiter).find((d) => fs.existsSync(path.join(d, command)));
  return fs.realpathSync(path.join(dir, command));
}

describe('Integration: Python formatting', () => {
  it('keeps an import added one edit before the code that uses it', RUFF, async () => {
    const p = pyProject({ 'a.py': 'print(1)\n' });
    const edit = async (change) => {
      fs.writeFileSync(path.join(p.root, 'a.py'), change(p.read('a.py')));
      assert.strictEqual((await p.format('a.py')).level, 'FORMATTED');
    };
    await edit((text) => text);
    await edit((text) => `import json\n${text}`);
    await edit((text) => text.replace('print(1)', 'print(json.dumps(1))'));
    assert.strictEqual(p.read('a.py'), 'import json\n\nprint(json.dumps(1))\n');
  });

  it('keeps a re-export, the import order and an f-string without placeholders', RUFF, async () => {
    const source = 'from .x import y\nimport sys\nimport os\n\nprint(f"abc", os, sys)\n';
    const p = pyProject({
      'ruff.toml': 'lint.select = ["F", "I"]\nfix = true\n',
      'pkg/__init__.py': `${source}z=1\n`,
      'pkg/x.py': 'y = 1\n',
    });
    await p.format('pkg/__init__.py');
    assert.strictEqual(p.read('pkg/__init__.py'), `${source}z = 1\n`);
  });

  for (const [title, dependencies] of [['one dependency', '["a-dependency-that-is-not-installed"]'], ['no dependencies', '[]']]) {
    it(`changes only the edited file in a project with ${title}`, RUFF, async () => {
      const files = {
        'pyproject.toml': `[project]\nname = "demo"\nversion = "0"\nrequires-python = ">=3.8"\ndependencies = ${dependencies}\n`,
        '.gitignore': '.venv\n',
      };
      const p = pyProject({ ...files, 'a.py': 'x=1\n' });
      spawnSync('git', ['init', '--quiet'], { cwd: p.root });
      const before = fs.readdirSync(p.root, { recursive: true }).sort();
      await p.format('a.py');
      assert.deepStrictEqual(fs.readdirSync(p.root, { recursive: true }).sort(), before);
      for (const [name, content] of Object.entries(files)) assert.strictEqual(p.read(name), content);
      assert.strictEqual(p.read('a.py'), 'x = 1\n');
      assert.deepStrictEqual(fs.readdirSync(p.home), ['.claude']);
    });
  }

  it('never lets uv use the network', () => {
    // Everything above also passes with downloads allowed, on a machine that needs none.
    for (const args of FORMATTERS['.py']('a.py')) {
      for (const flag of ['--offline', '--no-python-downloads']) assert.ok(args.includes(flag), flag);
    }
  });

  it("follows the project's quote style", RUFF, async () => {
    const p = pyProject({ 'pyproject.toml': '[tool.ruff.format]\nquote-style = "single"\n', 'src/a.py': 'x="a"\n' });
    await p.format('src/a.py');
    assert.strictEqual(p.read('src/a.py'), "x = 'a'\n");
  });

  for (const [setting, config] of [['exclude', 'extend-exclude = ["gen"]\n'], ['format.exclude', 'format.exclude = ["gen/*.py"]\n']]) {
    it(`leaves a file alone that ruff's ${setting} names, and logs that`, RUFF, async () => {
      const p = pyProject({ 'ruff.toml': config, 'gen/a.py': 'x=1\n', 'b.py': 'x=1\n' });
      const entry = await p.format('gen/a.py');
      assert.strictEqual(p.read('gen/a.py'), 'x=1\n');
      assert.strictEqual(entry.level, 'SKIP');
      assert.match(entry.reason, /excluded/);
      assert.strictEqual((await p.format('b.py')).level, 'FORMATTED');
      assert.strictEqual(p.read('b.py'), 'x = 1\n');
    });
  }

  it('formats whatever uv version or Python version the project pins', RUFF, async () => {
    const p = pyProject({ '.python-version': '3.99\n', 'uv.toml': 'required-version = ">=999"\n', 'a.py': 'x=1\n' });
    const entry = await p.format('a.py');
    assert.strictEqual(entry.level, 'FORMATTED', entry.error);
    assert.strictEqual(p.read('a.py'), 'x = 1\n');
  });

  it("runs the project's own ruff, even with another virtualenv active", RUFF, async () => {
    const p = pyProject({ 'pyproject.toml': '[project]\nname = "demo"\nversion = "0"\n', 'src/a.py': 'x=1\n' });
    const active = path.join(p.home, 'active');
    for (const [dir, name] of [[path.join(p.root, '.venv'), 'project'], [active, 'active']]) {
      venv(dir, p.home);
      fs.writeFileSync(path.join(dir, 'bin/ruff'), `#!/bin/sh\necho ${name} > "${p.root}/ran"\necho 1 file reformatted\n`, { mode: 0o755 });
    }
    await p.format('src/a.py', { VIRTUAL_ENV: active });
    assert.strictEqual(p.read('ran'), 'project\n');
  });

  it('leaves invalid Python alone and logs why', RUFF, async () => {
    const p = pyProject({ 'a.py': 'import json\ndef broken(\n' });
    const entry = await p.format('a.py');
    assert.strictEqual(p.read('a.py'), 'import json\ndef broken(\n');
    assert.strictEqual(entry.level, 'ERROR');
    assert.match(entry.error, /Failed to parse/);
  });
});

describe('Integration: missing programs are named in the log', () => {
  it('ruff, when only uv is installed', RUFF, async () => {
    const p = pyProject({ 'a.py': 'x=1\n' });
    // An empty virtualenv gives uv a Python whose folder cannot also hold a ruff.
    venv(path.join(p.root, '.venv'), p.home);
    const bin = tmpDir();
    fs.symlinkSync(onPath('uv'), path.join(bin, 'uv'));
    const entry = await p.format('a.py', { PATH: bin });
    assert.strictEqual(p.read('a.py'), 'x=1\n');
    assert.strictEqual(entry.level, 'ERROR');
    assert.match(entry.error, /ruff/);
  });

  for (const [program, name, content] of [['uv', 'a.py', 'x=1\n'], ['npx', 'a.json', '{"a":1}']]) {
    it(`${program}, when it is not installed`, async () => {
      const p = pyProject({ [name]: content });
      const entry = await p.format(name, { PATH: tmpDir() });
      assert.strictEqual(p.read(name), content);
      assert.strictEqual(entry.level, 'ERROR');
      assert.strictEqual(entry.error, `Could not start ${program}: not found on PATH`);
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
