/**
 * What auto-stage puts in the index, through the real hooks of both hosts, alone
 * and together with format-code (#217, #212). Every repository is made here.
 */
require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const plugins = path.join(__dirname, '..', '..');
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'own-edits-')));
after(() => fs.rmSync(top, { recursive: true, force: true }));

// Stands in for npx and prettier: it turns runs of spaces into one. BEFORE and
// AFTER are commands to run while it is at work, before and after it has written.
const bin = path.join(top, 'bin');
fs.mkdirSync(bin);
for (const name of ['npx', 'prettier']) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh
for last; do :; done
case " $* " in
  *" --version "*) echo 3.10.1;;
  *" --stdin-filepath "*) sed 's/  */ /g';;
  *) text=$(sed 's/  */ /g' "$last"; echo x)
    eval "$BEFORE"
    [ -z "$FAIL" ] || exit 2
    printf '%s' "\${text%x}" > "$last"
    eval "$AFTER";;
esac
`, { mode: 0o755 });
}

const N = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
const MINE = N.replace('1', 'MINE');
let count = 0;

function repository(files = {}, config = {}) {
  const dir = path.join(top, `case-${count++}`), repo = path.join(dir, 'repo'), home = path.join(dir, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
  const full = (file) => path.join(repo, file);
  const r = {
    repo, home, git, calls: 0, full,
    write: (file, text) => { fs.mkdirSync(path.dirname(full(file)), { recursive: true }); fs.writeFileSync(full(file), text); },
    read: (file) => (fs.existsSync(full(file)) ? fs.readFileSync(full(file), 'utf8') : null),
    // What the index holds, or null.
    staged: (file) => (git('ls-files', '--', file) ? git('cat-file', 'blob', `:${file}`) : null),
    commit: () => { git('add', '-A'); git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x', '--allow-empty'); },
    log: () => ['.claude', '.codex'].flatMap((d) => {
      const logs = path.join(home, d, 'hooks-logs');
      return fs.existsSync(logs) ? fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l))) : [];
    }),
    levels: (hook = 'auto-stage') => r.log().filter((l) => l.hook === hook).map((l) => l.level),
  };
  git('init', '-q');
  for (const [key, value] of Object.entries(config)) git('config', key, value);
  for (const [file, text] of Object.entries(files)) r.write(file, text);
  r.commit();
  return r;
}

const environment = (r) => ({ ...process.env, HOME: r.home, USERPROFILE: r.home, CODEX_HOME: path.join(r.home, '.codex'), PATH: bin + path.delimiter + process.env.PATH });

function hook(r, plugin, script, event, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(plugins, plugin, script)], { cwd: r.repo, env: { ...environment(r), ...env } });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => { try { assert.deepEqual([status, stderr], [0, '']); resolve(); } catch (e) { reject(e); } });
    child.stdin.end(JSON.stringify(event));
  });
}

// Runs the hooks of one tool call in the given order. An order is a list of
// plugins, 'together', or 'before' / 'after': auto-stage runs while the formatter
// is at work, before or after it has written the file.
async function fire(r, script, event, order) {
  const names = { 'auto-stage': script === 'codex.js' ? script : 'auto-stage.js', 'format-code': script === 'codex.js' ? script : 'format-code.js' };
  if (order === 'together') return Promise.all(Object.keys(names).map((p) => hook(r, p, names[p], event)));
  if (order === 'before' || order === 'after') {
    const input = path.join(path.dirname(r.repo), 'event.json');
    fs.writeFileSync(input, JSON.stringify(event));
    const command = `'${process.execPath}' '${path.join(plugins, 'auto-stage', names['auto-stage'])}' < '${input}' > /dev/null`;
    return hook(r, 'format-code', names['format-code'], event, { [order.toUpperCase()]: command });
  }
  for (const p of order) await hook(r, p, names[p], event);
}

const ALONE = ['auto-stage'];
const call = (r) => ({ session_id: 'test-session', tool_use_id: `call-${r.calls++}`, cwd: r.repo });

// The tools of Claude Code, with the event fields of version 2.1.358.
const claude = {
  async edit(r, file, from, to, { order = ALONE, all = false, response = {}, then = () => {} } = {}) {
    const originalFile = r.read(file);
    r.write(file, all ? originalFile.replaceAll(from, to) : originalFile.replace(from, to));
    then();
    await fire(r, 'claude', {
      ...call(r), hook_event_name: 'PostToolUse', tool_name: 'Edit',
      tool_input: { file_path: r.full(file), old_string: from, new_string: to, replace_all: all },
      tool_response: { filePath: r.full(file), oldString: from, newString: to, originalFile, userModified: false, replaceAll: all, ...response },
    }, order);
  },
  async create(r, file, content, { order = ALONE, response } = {}) {
    const originalFile = r.read(file);
    r.write(file, content);
    await fire(r, 'claude', {
      ...call(r), hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: r.full(file), content },
      tool_response: response ?? { type: originalFile === null ? 'create' : 'update', filePath: r.full(file), content, structuredPatch: [], originalFile, userModified: false },
    }, order);
  },
};

// Codex's patch tool, for the simple patches used here.
async function patch(r, lines, change, { order = ALONE, seen = true } = {}) {
  const event = { ...call(r), tool_name: 'apply_patch', tool_input: { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') } };
  if (seen) await hook(r, 'auto-stage', 'codex.js', { ...event, hook_event_name: 'PreToolUse' });
  change();
  await fire(r, 'codex.js', { ...event, hook_event_name: 'PostToolUse' }, order);
}
const codex = {
  edit: (r, file, from, to, options) => patch(r, [`*** Update File: ${file}`, '@@', `-${from}`, `+${to}`], () => r.write(file, r.read(file).replace(from, to)), options),
  create: (r, file, content, options) => patch(r, [`*** Add File: ${file}`, ...content.trimEnd().split('\n').map((l) => `+${l}`)], () => r.write(file, content), options),
};

for (const [host, tool] of [['Claude Code', claude], ['Codex CLI', codex]]) {
  describe(`${host}: only the edit is staged (#217)`, () => {
    it('stages an edit of a clean file, and an edit of the same line after it', async () => {
      const r = repository({ 'n.txt': N });
      await tool.edit(r, 'n.txt', '9', 'one');
      assert.equal(r.staged('n.txt'), N.replace('9', 'one'));
      await tool.edit(r, 'n.txt', 'one', 'two');
      assert.equal(r.staged('n.txt'), N.replace('9', 'two'));
      assert.deepEqual(r.levels(), ['STAGED', 'STAGED']);
      assert.equal(r.git('diff-files'), '');
    });

    it('leaves a file alone that had unstaged changes, and says so in the log', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.git('diff', '--cached'), '');
      assert.equal(r.read('n.txt'), MINE.replace('9', 'agent'));
      assert.deepEqual(r.levels(), ['SKIP']);
      assert.match(r.log()[0].reason, /unstaged changes before/);
      r.git('add', 'n.txt');
      await tool.edit(r, 'n.txt', '7', 'later');
      assert.equal(r.staged('n.txt'), r.read('n.txt'));
    });

    it('keeps what you selected by hand when another change was left out', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      r.git('add', 'n.txt');
      const index = r.git('ls-files', '--stage');
      r.write('n.txt', MINE.replace('5', 'NOT YET'));
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.git('ls-files', '--stage'), index);
      assert.deepEqual(r.levels(), ['SKIP']);
    });

    it('adds an edit next to a hunk you staged, and keeps the hunk', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      r.git('add', 'n.txt');
      await tool.edit(r, 'n.txt', '9', 'agent');
      await tool.edit(r, 'n.txt', 'agent', 'again');
      assert.equal(r.staged('n.txt'), MINE.replace('9', 'again'));
    });

    it('does not replace a line you staged, also after an edit of its own', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      r.git('add', 'n.txt');
      await tool.edit(r, 'n.txt', '9', 'agent');
      const index = r.git('ls-files', '--stage');
      await tool.edit(r, 'n.txt', 'MINE', 'agent too');
      assert.equal(r.git('ls-files', '--stage'), index);
      assert.deepEqual(r.levels(), ['STAGED', 'SKIP']);
    });

    it('does not restore a line whose deletion you staged', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', N.replace('5\n', ''));
      r.git('add', 'n.txt');
      const index = r.git('ls-files', '--stage');
      if (host === 'Codex CLI') await patch(r, ['*** Update File: n.txt', '@@', ' 4', '+5', ' 6'], () => r.write('n.txt', N));
      else await claude.edit(r, 'n.txt', '4\n6', '4\n5\n6');
      assert.equal(r.git('ls-files', '--stage'), index);
    });

    it('takes commits that git reset --soft put back in the index for yours', async () => {
      const r = repository({ 'n.txt': N });
      await tool.edit(r, 'n.txt', '9', 'agent');
      r.git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'y');
      r.git('reset', '-q', '--soft', 'HEAD~1');
      r.write('n.txt', MINE.replace('9', 'agent'));
      r.commit();
      r.git('reset', '-q', '--soft', 'HEAD~1');
      const index = r.git('ls-files', '--stage');
      await tool.edit(r, 'n.txt', 'MINE', 'agent');
      assert.equal(r.git('ls-files', '--stage'), index);
    });

    it('stages a new file, and leaves one alone that was there and untracked', async () => {
      const r = repository();
      await tool.create(r, 'new.txt', 'agent\n');
      assert.equal(r.staged('new.txt'), 'agent\n');
      r.write('mine.txt', 'mine\n');
      await tool.create(r, 'mine.txt', 'mine\nagent\n');
      r.write('mine-too.txt', 'mine\n');
      await tool.edit(r, 'mine-too.txt', 'mine', 'agent');
      assert.equal(r.git('ls-files'), 'new.txt\n');
      assert.deepEqual(r.levels(), ['STAGED', 'SKIP', 'SKIP']);
    });

    it('leaves a rewritten file alone that had unstaged changes', async () => {
      const r = repository({ 'n.txt': N, 'clean.txt': N });
      await tool.create(r, 'clean.txt', 'agent\n');
      assert.equal(r.staged('clean.txt'), 'agent\n');
      r.write('n.txt', MINE);
      await tool.create(r, 'n.txt', MINE.replace('9', 'agent'));
      assert.equal(r.staged('n.txt'), N);
      assert.deepEqual(r.levels(), ['STAGED', 'SKIP']);
    });

    it('stages nothing when the event does not say what was there before', async () => {
      const r = repository({ 'n.txt': N });
      const unknown = { response: { success: true }, seen: false };
      await tool.create(r, 'new.txt', 'agent\n', unknown);
      await tool.create(r, 'n.txt', 'agent\n', unknown);
      assert.equal(r.git('diff', '--cached'), '');
      assert.deepEqual(r.levels(), ['SKIP', 'SKIP']);
    });

    it('does not bring back a path whose deletion you staged', async () => {
      const r = repository({ 'n.txt': N });
      r.git('rm', '-q', 'n.txt');
      await tool.create(r, 'n.txt', 'agent\n');
      assert.equal(r.staged('n.txt'), null);
      assert.deepEqual(r.levels(), ['SKIP']);
    });

    it('leaves conflicts, assume-unchanged files and the file mode alone', async () => {
      const r = repository({ 'n.txt': N, 'quiet.txt': N, 'mode.txt': N });
      const blob = r.git('rev-parse', 'HEAD:n.txt').trim();
      r.git('update-index', '--force-remove', 'n.txt');
      execFileSync('git', ['update-index', '--index-info'], { cwd: r.repo, input: `100644 ${blob} 2\tn.txt\n100644 ${blob} 3\tn.txt\n` });
      r.git('update-index', '--assume-unchanged', 'quiet.txt');
      fs.chmodSync(r.full('mode.txt'), 0o755);
      const index = r.git('ls-files', '--stage', '-v', 'n.txt', 'quiet.txt');
      for (const file of ['n.txt', 'quiet.txt', 'mode.txt']) await tool.edit(r, file, '9', 'agent');
      assert.equal(r.git('ls-files', '--stage', '-v', 'n.txt', 'quiet.txt'), index);
      assert.match(r.git('ls-files', '--stage', 'mode.txt'), /^100644 /);
      assert.equal(r.staged('mode.txt'), N.replace('9', 'agent'));
      assert.deepEqual(r.levels(), ['SKIP', 'SKIP', 'STAGED']);
    });

    it('stages an edit of a file with Windows line endings, in both ways Git stores them', async () => {
      const crlf = N.replaceAll('\n', '\r\n');
      for (const autocrlf of ['true', 'false']) {
        for (const stored of ['true', 'false']) {
          const r = repository({}, { 'core.autocrlf': stored, 'core.safecrlf': 'false' });
          r.write('n.txt', crlf);
          r.commit();
          const before = r.staged('n.txt');
          r.git('config', 'core.autocrlf', autocrlf);
          if (before === N && autocrlf === 'false') continue;
          await tool.edit(r, 'n.txt', '9', 'agent');
          assert.equal(r.read('n.txt'), crlf.replace('9', 'agent'));
          assert.equal(r.staged('n.txt'), before.replace('9', 'agent'), `stored with ${stored}, edited with ${autocrlf}`);
        }
      }
    });

    it('works when nothing can be kept in the home folder', async () => {
      const r = repository({ 'n.txt': N });
      for (const d of ['.claude', '.codex']) { fs.mkdirSync(path.join(r.home, d)); fs.writeFileSync(path.join(r.home, d, 'auto-stage'), ''); }
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.staged('n.txt'), N.replace('9', 'agent'));
    });

    it('does not touch other entries of the index', async () => {
      const r = repository({ 'n.txt': N, 'other.txt': N });
      r.write('other.txt', MINE);
      r.write('third.txt', 'mine\n');
      r.git('add', 'other.txt');
      const index = r.git('ls-files', '--stage', 'other.txt');
      r.write('other.txt', N);
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.git('ls-files', '--stage', 'other.txt'), index);
      assert.equal(r.git('ls-files'), 'n.txt\nother.txt\n');
    });
  });

  describe(`${host}: together with format-code the formatted version is staged (#212)`, () => {
    const orders = { 'auto-stage first': ['auto-stage', 'format-code'], 'format-code first': ['format-code', 'auto-stage'], 'both at once': 'together', 'auto-stage before the formatter writes': 'before', 'auto-stage after the formatter wrote': 'after' };
    const ready = async (files) => {
      const r = repository({ ...files, 'first.txt': 'x\n' });
      await tool.edit(r, 'first.txt', 'x', 'y'); // so that auto-stage has been in use
      r.git('reset', '-q', '--hard');
      fs.rmSync(path.join(r.home, host === 'Codex CLI' ? '.codex' : '.claude', 'hooks-logs'), { recursive: true });
      return r;
    };
    for (const [name, order] of Object.entries(orders)) {
      it(`a new file, an edit and an edit of the same line: ${name}`, async () => {
        const r = await ready({ 'x.js': 'let q = 1;\n' });
        await tool.create(r, 'new.js', 'const  a =   1;\n', { order });
        assert.deepEqual([r.staged('new.js'), r.read('new.js')], ['const a = 1;\n', 'const a = 1;\n']);
        await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order });
        await tool.edit(r, 'x.js', 'let q = 2;', 'let q =   3;', { order });
        assert.deepEqual([r.staged('x.js'), r.read('x.js')], ['let q = 3;\n', 'let q = 3;\n']);
        assert.equal(r.git('diff'), '');
      });

      if (order === 'before' || order === 'after') continue;

      it(`your own unstaged edit in the file: ${name}`, async () => {
        const r = await ready({ 'x.js': 'let q = 1;\nlet r = 1;\n' });
        r.write('x.js', 'let q = 1;\nlet   MINE = 1;\n');
        await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order });
        assert.equal(r.git('diff', '--cached'), '');
        assert.equal(r.read('x.js'), 'let q = 2;\nlet MINE = 1;\n');
      });

      it(`next to a line you staged, which stays as you staged it: ${name}`, async () => {
        for (const [mine, staged] of [['let MINE = 1;', 'let q = 2;'], ['let   MINE = 1;', 'let   q = 2;']]) {
          const r = await ready({ 'x.js': 'let q = 1;\n//\nlet r = 1;\n' });
          r.write('x.js', `let q = 1;\n//\n${mine}\n`);
          r.git('add', 'x.js');
          await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order });
          assert.equal(r.staged('x.js'), `${staged}\n//\n${mine}\n`);
          assert.equal(r.read('x.js'), 'let q = 2;\n//\nlet MINE = 1;\n');
          assert.equal(r.log().some((l) => /formatter changed lines you had staged/.test(l.note || l.reason)), mine !== 'let MINE = 1;');
        }
      });
    }

    it('stages the edit as it is when the formatter fails', async () => {
      const r = await ready({ 'x.js': 'let q = 1;\n' });
      process.env.FAIL = '1';
      try {
        for (const order of [orders['auto-stage first'], orders['format-code first']]) await tool.edit(r, 'x.js', r.read('x.js').trim(), `let   q = '${order[0]}';`, { order });
      } finally {
        delete process.env.FAIL;
      }
      assert.equal(r.staged('x.js'), r.read('x.js'));
    });

    it('does not stage what you saved while the formatter was at work', async () => {
      for (const when of ['BEFORE', 'AFTER']) {
        for (const order of [orders['auto-stage first'], orders['format-code first']]) {
          const r = await ready({ 'x.js': 'let q = 1;\n' });
          // BEFORE: you save before the formatter reads, so its result has your text.
          process.env[when] = when === 'AFTER' ? 'echo "let MINE = 1;" >> "$last"' : 'text="$text let MINE = 1;"';
          try {
            await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order });
          } finally {
            delete process.env[when];
          }
          assert.match(r.read('x.js'), /MINE/);
          assert.doesNotMatch(r.staged('x.js'), /MINE/);
        }
      }
    });

    it('waits for a locked index, and never removes the lock', async () => {
      const r = await ready({ 'x.js': 'let q = 1;\n' });
      const lock = path.join(r.repo, '.git', 'index.lock');
      process.env.BEFORE = `: > '${lock}'; (sleep 0.5; rm -f '${lock}') > /dev/null 2>&1 &`;
      try {
        await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order: orders['auto-stage first'] });
      } finally {
        delete process.env.BEFORE;
      }
      assert.equal(r.staged('x.js'), 'let q = 2;\n');
    });
  });
}

describe('Claude Code: what the edit tool does to a file', () => {
  it('follows replace_all, a deleted line and adapted quotes', async () => {
    const r = repository({ 'a.txt': 'a b a\n', 'd.txt': '1\n2\n3\n', 'q.txt': 'say “hi” now\nx\n' });
    await claude.edit(r, 'a.txt', 'a', 'c', { all: true });
    assert.equal(r.staged('a.txt'), 'c b c\n');
    r.write('d.txt', '1\n3\n');
    const deleted = (originalFile, lines) => ({ originalFile, structuredPatch: [{ oldStart: 1, oldLines: lines.length - 1, newStart: 1, newLines: 2, lines }] });
    await claude.edit(r, 'd.txt', 'no such text', '', { response: { oldString: '2', newString: '', ...deleted('1\n2\n3\n', [' 1', '-2', ' 3']) } });
    assert.equal(r.staged('d.txt'), '1\n3\n');
    r.write('q.txt', 'say “bye” now\nx\n');
    await claude.edit(r, 'q.txt', 'no such text', '', { response: { oldString: 'say “hi” now', newString: 'say "bye" now', ...deleted('say “hi” now\nx\n', ['-say “hi” now', '+say “bye” now', ' x']) } });
    assert.equal(r.staged('q.txt'), 'say “bye” now\nx\n');
  });

  it('leaves the file alone when your unstaged change is one that the edit makes too', async () => {
    const r = repository({ 'a.txt': 'a\nx\na\n' });
    r.write('a.txt', 'b\nx\na\n');
    await claude.edit(r, 'a.txt', 'a', 'b', { all: true });
    assert.equal(r.staged('a.txt'), 'a\nx\na\n');
  });

  it('stages an edit of a file with a byte order mark', async () => {
    const r = repository({ 'bom.txt': '\ufeffone\ntwo\n' });
    await claude.edit(r, 'bom.txt', 'two', 'three', { response: { originalFile: 'one\ntwo\n' } });
    assert.equal(r.staged('bom.txt'), '\ufeffone\nthree\n');
  });

  it('leaves the file alone when a reported hunk has your unstaged text around the edit', async () => {
    const r = repository({ 'n.txt': N });
    r.write('n.txt', MINE.replace('2', 'agent'));
    await claude.edit(r, 'n.txt', 'no such text', '', { response: { oldString: '2', newString: 'agent', originalFile: null, structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' MINE', '-2', '+agent', ' 3'] }] } });
    assert.equal(r.staged('n.txt'), N);
  });

  it('leaves the file alone when you save it between the edit and the hook', async () => {
    const r = repository({ 'n.txt': N });
    await claude.edit(r, 'n.txt', '9', 'agent', { then: () => r.write('n.txt', MINE.replace('9', 'agent')) });
    assert.equal(r.staged('n.txt'), N);
  });

  it('runs your clean and smudge filters, and stages what Git would store', async () => {
    const r = repository({ '.gitattributes': '*.up filter=up\n' }, { 'filter.up.clean': 'tr a-z A-Z', 'filter.up.smudge': 'tr A-Z a-z' });
    r.write('f.up', 'one\ntwo\n');
    r.commit();
    await claude.edit(r, 'f.up', 'two', 'three');
    assert.equal(r.staged('f.up'), 'ONE\nTHREE\n');
    r.write('f.up', 'mine\nthree\n');
    await claude.edit(r, 'f.up', 'three', 'four');
    assert.equal(r.staged('f.up'), 'ONE\nTHREE\n');
  });

  it('stages in the submodule, and says nothing about a failed edit', async () => {
    const r = repository({ 'n.txt': N });
    const lib = repository({ 'n.txt': N });
    r.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.repo, 'lib');
    r.commit();
    await claude.edit(r, 'lib/n.txt', '9', 'agent');
    assert.equal(execFileSync('git', ['cat-file', 'blob', ':n.txt'], { cwd: r.full('lib'), encoding: 'utf8' }), N.replace('9', 'agent'));
    assert.equal(r.git('diff', '--cached'), '');
  });

  it('knows on the first edit after installing only what auto-stage saw itself', async () => {
    const r = repository({ 'x.js': 'let q = 1;\n' });
    await claude.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order: ['format-code', 'auto-stage'] });
    assert.equal(r.staged('x.js'), 'let q = 1;\n');
    assert.deepEqual(r.levels(), ['SKIP']);
  });

  it('format-code alone keeps no state and leaves the index as it is', async () => {
    const r = repository({ 'x.js': 'let q = 1;\n' });
    r.write('x.js', 'let   q = 2;\n');
    r.git('add', 'x.js');
    const index = r.git('ls-files', '--stage');
    await claude.create(r, 'x.js', 'let   q = 2;\n', { order: ['format-code'] });
    assert.equal(r.read('x.js'), 'let q = 2;\n');
    assert.equal(r.git('ls-files', '--stage'), index);
    assert.deepEqual(fs.readdirSync(path.join(r.home, '.claude')), ['hooks-logs']);
  });
});

describe('Codex CLI: deletions and renames', () => {
  const remove = (r, file, options) => patch(r, [`*** Delete File: ${file}`], () => fs.rmSync(r.full(file)), options);
  const move = (r, from, to, options) => patch(r, [`*** Update File: ${from}`, `*** Move to: ${to}`, '@@', '-9', '+agent'], () => {
    const text = r.read(from).replace('9', 'agent');
    fs.rmSync(r.full(from));
    r.write(to, text);
  }, options);

  it('stages a deletion of a clean file, also of one it had added', async () => {
    const r = repository({ 'n.txt': N });
    await remove(r, 'n.txt');
    await codex.create(r, 'new.txt', 'agent\n');
    await remove(r, 'new.txt');
    assert.equal(r.git('ls-files'), '');
  });

  it('keeps a deleted file in the index that had changes of yours, staged or not', async () => {
    const r = repository({ 'staged.txt': N, 'unstaged.txt': N, 'unseen.txt': N });
    r.write('staged.txt', MINE);
    r.git('add', 'staged.txt');
    r.write('unstaged.txt', MINE);
    await remove(r, 'staged.txt');
    await remove(r, 'unstaged.txt');
    await remove(r, 'unseen.txt', { seen: false });
    assert.equal(r.staged('staged.txt'), MINE);
    assert.equal(r.staged('unstaged.txt'), N);
    assert.equal(r.staged('unseen.txt'), N);
    assert.deepEqual(r.levels(), ['SKIP', 'SKIP', 'SKIP']);
  });

  it('stages both sides of a rename, with a hunk you had staged', async () => {
    const r = repository({ 'n.txt': N });
    r.write('n.txt', MINE);
    r.git('add', 'n.txt');
    await move(r, 'n.txt', 'sub/m.txt');
    assert.equal(r.git('ls-files'), 'sub/m.txt\n');
    assert.equal(r.staged('sub/m.txt'), MINE.replace('9', 'agent'));
  });

  it('stages neither side when you had unstaged changes or the new name was taken', async () => {
    const r = repository({ 'n.txt': N, 'm.txt': N });
    r.write('n.txt', MINE);
    await move(r, 'n.txt', 'new.txt');
    r.write('taken.txt', 'mine\n');
    await move(r, 'm.txt', 'taken.txt');
    assert.equal(r.git('ls-files'), 'm.txt\nn.txt\n');
    assert.equal(r.git('diff', '--cached'), '');
  });

  it('leaves a file alone that the patch changes twice', async () => {
    const r = repository({ 'n.txt': N });
    await patch(r, ['*** Update File: n.txt', '@@', '-1', '+one', '*** Update File: n.txt', '@@', '-9', '+nine'], () => r.write('n.txt', N.replace('1', 'one').replace('9', 'nine')));
    assert.equal(r.git('diff', '--cached'), '');
  });

  it('follows context lines, several hunks and additions at the end', () => {
    const { applyHunks, updateHunks } = require('../codex.js');
    const apply = (text, ...lines) => applyHunks(text, updateHunks(['*** Begin Patch', '*** Update File: f', ...lines, '*** End Patch'].join('\n'))[0]);
    assert.equal(apply('a\nx\nb\nx\n', '@@ b', '-x', '+y'), 'a\nx\nb\ny\n');
    assert.equal(apply('a\nb\nc\nd\n', '@@', '-a', '+A', '@@', ' c', '-d', '+D', '+E'), 'A\nb\nc\nD\nE\n');
    assert.equal(apply('x\nx\n', '@@', '-x', '+y', '*** End of File'), 'x\ny\n');
    assert.equal(apply('a', '@@', '+b'), 'a\nb\n');
    assert.equal(apply('a\n', '@@', '-b', '+c'), null);
  });
});

it('works on the repository of the test, not on the one it runs in', () => {
  assert.equal(spawnSync('git', ['-C', top, 'rev-parse', '--show-toplevel']).status, 128);
});
