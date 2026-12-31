/**
 * What auto-stage puts in the index, through the real hooks of both hosts, alone
 * and together with format-code (#217, #212). Every repository is made here.
 */
require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MARKER, noMarkerInLogs } = require('../../../tests/log-marker.js');

const plugins = path.join(__dirname, '..', '..');
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'own-edits-')));
after(() => { noMarkerInLogs(top); fs.rmSync(top, { recursive: true, force: true }); });

// Stands in for npx and prettier: it turns runs of spaces into one. With SAVED it
// changes nothing itself, and an editor saves that text while it runs.
const bin = path.join(top, 'bin');
fs.mkdirSync(bin);
for (const name of ['npx', 'prettier']) {
  fs.writeFileSync(path.join(bin, name), `#!${process.execPath}
const fs = require('fs'), file = process.argv[process.argv.length - 1];
if (file === '--version') console.log('3.10.1');
else fs.writeFileSync(file, process.env.SAVED ?? fs.readFileSync(file, 'utf8').replace(/ +/g, ' '));
`, { mode: 0o755 });
}

const N = `1\n2 ${MARKER}\n3\n4\n5\n6\n7\n8\n9\n`;
const MINE = N.replace('1', 'MINE');
let count = 0;

function repository(files = {}, config = {}) {
  const dir = path.join(top, `case-${count++}`), repo = path.join(dir, 'repo'), home = path.join(dir, 'home'), tmp = path.join(dir, 'tmp');
  for (const d of [repo, home, tmp]) fs.mkdirSync(d, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), TMPDIR: tmp, PATH: bin + path.delimiter + process.env.PATH };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
  const full = (file) => path.join(repo, file);
  const r = {
    dir, repo, home, env, git, full,
    write: (file, text) => { fs.mkdirSync(path.dirname(full(file)), { recursive: true }); fs.writeFileSync(full(file), text); },
    read: (file) => (fs.existsSync(full(file)) ? fs.readFileSync(full(file), 'utf8') : null),
    // What the index holds, or null.
    staged: (file) => (git('ls-files', '--', file) ? git('cat-file', 'blob', `:${file}`) : null),
    index: () => git('ls-files', '--stage'),
    commit: () => { git('add', '-A'); git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x', '--allow-empty'); },
    // Level and reason of each line in the log of one hook.
    log: (hook = 'auto-stage') => ['.claude', '.codex'].flatMap((d) => {
      const logs = path.join(home, d, 'hooks-logs');
      return fs.existsSync(logs) ? fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), 'utf8').trim().split('\n').map((l) => JSON.parse(l))) : [];
    }).filter((l) => l.hook === hook),
  };
  git('init', '-q');
  for (const [key, value] of Object.entries(config)) git('config', key, value);
  for (const [file, text] of Object.entries(files)) r.write(file, text);
  r.commit();
  return r;
}
const BOTH = ['auto-stage', 'format-code'];

// Puts a stand-in for git in front of the real one, with a shell script that sees
// the arguments in $* and the number of this call in $n, and can run "$real" "$@".
function standInGit(r, script) {
  const shim = path.join(r.dir, 'shim');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env: r.env, encoding: 'utf8' }).trim();
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh
real='${real}'; calls='${path.join(r.dir, 'calls')}'
echo "$*" | tr '\\n' ' ' >> "$calls"; echo >> "$calls"; n=$(grep -c . "$calls")
${script}
exec "$real" "$@"
`, { mode: 0o755 });
  r.env = { ...r.env, PATH: shim + path.delimiter + r.env.PATH };
  return () => fs.readFileSync(path.join(r.dir, 'calls'), 'utf8').split('\n').filter(Boolean);
}
// A script for it: after the git command with these arguments, x.js is staged with this text.
function selectAfter(r, args, text) {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.repo, env: r.env, input: text, encoding: 'utf8' }).trim();
  return `case " $* " in *" ${args} "*) "$real" "$@"; status=$?; "$real" update-index --cacheinfo 100644,${blob},x.js; exit $status;; esac`;
}
const levels = (r, hook) => r.log(hook).map((l) => l.level);

function hook(r, codexHost, plugin, event) {
  return new Promise((resolve, reject) => {
    const script = r.script ?? path.join(plugins, plugin, codexHost ? 'codex.js' : `${plugin}.js`);
    const child = spawn(process.execPath, [script], { cwd: r.repo, env: r.env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => { try { assert.deepEqual([status, stderr], [0, '']); resolve(); } catch (e) { reject(e); } });
    child.stdin.end(JSON.stringify({ session_id: 'test-session', tool_use_id: 'call-1', cwd: r.repo, hook_event_name: 'PostToolUse', ...event }));
  });
}
async function fire(r, codexHost, event, order) {
  const run = (plugin) => hook(r, codexHost, plugin, event);
  if (order === 'together') return Promise.all(BOTH.map(run));
  for (const plugin of order) await run(plugin);
}
const ALONE = ['auto-stage'];

// The tools of Claude Code, with the event fields of version 2.1.358: the file
// before the edit is reported with LF, whatever its line endings. `then` changes
// something between the edit and the hooks.
const claude = {
  async edit(r, file, from, to, { order = ALONE, response = {}, then } = {}) {
    const was = r.read(file);
    r.write(file, was.replace(from, to));
    then?.();
    await fire(r, false, {
      tool_name: 'Edit', tool_input: { file_path: r.full(file), old_string: from, new_string: to },
      tool_response: { filePath: r.full(file), oldString: from, newString: to, originalFile: was.replaceAll('\r\n', '\n'), ...response },
    }, order);
  },
  async create(r, file, content, { order = ALONE, response, then } = {}) {
    const was = r.read(file)?.replaceAll('\r\n', '\n') ?? null;
    r.write(file, content);
    then?.();
    await fire(r, false, {
      tool_name: 'Write', tool_input: { file_path: r.full(file), content },
      tool_response: response ?? { type: was === null ? 'create' : 'update', filePath: r.full(file), content, originalFile: was },
    }, order);
  },
};

async function patch(r, lines, change, { order = ALONE, then } = {}) {
  change();
  then?.();
  await fire(r, true, { tool_name: 'apply_patch', tool_input: { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') } }, order);
}
const codex = {
  edit: (r, file, from, to, options) => patch(r, [`*** Update File: ${file}`, '@@', `-${from}`, ...to.split('\n').map((l) => `+${l}`)], () => {
    const text = r.read(file);
    r.write(file, text.replace(from, text.includes('\r\n') ? to.replaceAll('\n', '\r\n') : to));
  }, options),
  create: (r, file, content, options) => patch(r, [`*** Add File: ${file}`, ...content.trimEnd().split('\n').map((l) => `+${l}`)], () => r.write(file, content), options),
  remove: (r, file) => patch(r, [`*** Delete File: ${file}`], () => fs.rmSync(r.full(file))),
  move: (r, from, to, options) => patch(r, [`*** Update File: ${from}`, `*** Move to: ${to}`, '@@', '-9', '+agent'], () => {
    const text = r.read(from).replace('9', 'agent');
    fs.rmSync(r.full(from));
    r.write(to, text);
  }, options),
};

// Leaves a file as auto-stage does when it is first: the edit is on disk and in the
// index. The same is there when somebody had staged that text and changed the file since.
async function stagedEdit(r, tool, file, text, { was = 'let z;\n', ...options } = {}) {
  r.write(file, text);
  r.git('add', file);
  r.write(file, was);
  await tool.edit(r, file, was.trimEnd(), text.trimEnd(), { order: ['format-code'], ...options });
}

for (const [host, tool] of [['Claude Code', claude], ['Codex CLI', codex]]) {
  describe(`${host}: a file is staged only when it had no unstaged changes (#217)`, () => {
    it('stages an edit of a clean file, and an edit of the same line after it', async () => {
      const r = repository({ 'n.txt': N });
      await tool.edit(r, 'n.txt', '9', 'one');
      await tool.edit(r, 'n.txt', 'one', 'two');
      assert.equal(r.staged('n.txt'), N.replace('9', 'two'));
      assert.deepEqual(levels(r), ['STAGED', 'STAGED']);
    });

    it('leaves a file alone that had unstaged changes, says why, and stages again after git add', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.git('diff', '--cached'), '');
      assert.deepEqual(r.log().map((l) => [l.level, l.reason]), [['SKIP', 'the file had unstaged changes before this edit']]);
      r.git('add', 'n.txt');
      await tool.edit(r, 'n.txt', '7', 'later');
      assert.equal(r.staged('n.txt'), r.read('n.txt'));
    });

    it('keeps what you selected by hand when another change was left out', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      r.git('add', 'n.txt');
      const index = r.index();
      r.write('n.txt', MINE.replace('5', 'NOT YET'));
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.index(), index);
      assert.deepEqual(levels(r), ['SKIP']);
    });

    it('adds an edit to a file that you had staged in full', async () => {
      const r = repository({ 'n.txt': N });
      r.write('n.txt', MINE);
      r.git('add', 'n.txt');
      await tool.edit(r, 'n.txt', '9', 'agent');
      assert.equal(r.staged('n.txt'), MINE.replace('9', 'agent'));
    });

    it('keeps a staged deletion next to the edited line', async () => {
      const r = repository({ 'abc.txt': 'A\nB\nC\n' });
      r.write('abc.txt', 'A\nC\n');
      r.git('add', 'abc.txt');
      await tool.edit(r, 'abc.txt', 'A', 'X\nY');
      assert.equal(r.staged('abc.txt'), 'X\nY\nC\n');
    });

    it('stages what the edit itself writes, also over a line you had staged or deleted', async () => {
      const r = repository({ 'abc.txt': 'A\nB\nC\n' });
      r.write('abc.txt', 'A\nMINE\n');
      r.git('add', 'abc.txt');
      await tool.edit(r, 'abc.txt', 'A', 'X\nB');
      await tool.edit(r, 'abc.txt', 'MINE', 'agent');
      assert.equal(r.staged('abc.txt'), 'X\nB\nagent\n');
      assert.equal(r.staged('abc.txt'), r.read('abc.txt'));
    });

    it('treats commits that a soft reset put back in the index like any other staged change', async () => {
      const r = repository({ 'n.txt': N });
      await tool.edit(r, 'n.txt', '9', 'agent');
      r.commit();
      r.git('reset', '-q', '--soft', 'HEAD~1');
      r.write('n.txt', r.read('n.txt').replace('1', 'NOT YET'));
      const index = r.index();
      await tool.edit(r, 'n.txt', 'agent', 'again');
      assert.equal(r.index(), index);
      assert.deepEqual(levels(r), ['STAGED', 'SKIP']);
    });

    it('leaves a tracked file with a Git filter alone, and does not run the filter', async () => {
      const r = repository({ '.gitattributes': 'sub/*.up filter=up\n', 'sub/f.up': 'one\ntwo\n' }, { 'filter.up.clean': 'tr a-z A-Z' });
      const ran = path.join(r.dir, 'ran');
      r.git('config', 'filter.up.clean', `echo ran >> '${ran}'; tr a-z A-Z`);
      const index = r.index();
      await tool.edit(r, 'sub/f.up', 'two', 'three');
      assert.equal(r.index(), index);
      assert.equal(fs.existsSync(ran), false);
      assert.deepEqual(r.log().map((l) => [l.level, l.reason]), [['SKIP', 'the file has a Git filter, so the hook cannot compare it']]);
    });

    it('stages a new file with a Git filter as Git stores it, but not in Codex', async () => {
      const r = repository({ '.gitattributes': '*.up filter=up\n' }, { 'filter.up.clean': 'tr a-z A-Z' });
      await tool.create(r, 'new.up', 'one\n');
      assert.equal(r.staged('new.up'), host === 'Codex CLI' ? null : 'ONE\n');
    });

    it('leaves a file alone whose line endings or executable bit you had changed', async () => {
      const crlf = N.replaceAll('\n', '\r\n');
      const r = repository({ 'to-crlf.txt': N, 'to-lf.txt': crlf, 'mixed.txt': crlf, 'crlf.txt': crlf, 'mode.sh': N, 'staged-mode.sh': N }, { 'core.autocrlf': 'false' });
      r.write('to-crlf.txt', crlf);
      r.write('to-lf.txt', N);
      r.write('mixed.txt', crlf.replace('3\r\n', '3\n'));
      fs.chmodSync(r.full('mode.sh'), 0o755);
      r.git('update-index', '--chmod=+x', 'staged-mode.sh');
      const before = r.index();
      for (const file of ['to-crlf.txt', 'to-lf.txt', 'mixed.txt', 'mode.sh', 'staged-mode.sh']) await tool.edit(r, file, '9', 'agent');
      assert.equal(r.index(), before);
      await tool.edit(r, 'crlf.txt', '9', 'agent');
      assert.equal(r.staged('crlf.txt'), crlf.replace('9', 'agent'));
    });

    it('does not mind line endings that Git converts, or modes it is told to ignore', async () => {
      const r = repository({ 'n.txt': N, 'mode.sh': N }, { 'core.autocrlf': 'true', 'core.safecrlf': 'false', 'core.fileMode': 'false' });
      r.write('n.txt', N.replaceAll('\n', '\r\n'));
      fs.chmodSync(r.full('mode.sh'), 0o755);
      for (const file of ['n.txt', 'mode.sh']) {
        await tool.edit(r, file, '9', 'agent');
        assert.equal(r.staged(file), N.replace('9', 'agent'));
      }
    });

    it('leaves alone a merge conflict, an edited untracked file and a path the index already had', async () => {
      const r = repository({ 'n.txt': N, 'gone.txt': N });
      const blob = r.git('rev-parse', 'HEAD:n.txt').trim();
      r.git('update-index', '--force-remove', 'n.txt');
      execFileSync('git', ['update-index', '--index-info'], { cwd: r.repo, env: r.env, input: `100644 ${blob} 2\tn.txt\n100644 ${blob} 3\tn.txt\n` });
      r.write('mine.txt', 'mine\n');
      fs.rmSync(r.full('gone.txt'));
      const index = r.index();
      await tool.edit(r, 'n.txt', '9', 'agent');
      await tool.edit(r, 'mine.txt', 'mine', 'agent');
      await tool.create(r, 'gone.txt', 'agent\n');
      assert.equal(r.index(), index);
      assert.deepEqual(r.log().map((l) => l.reason), [
        'the file has a merge conflict',
        'the file was there before this edit and Git does not track it',
        'the index already had a file at this path, which was not on disk before this edit',
      ]);
    });

    it('leaves a file alone that took the place of a tracked folder', async () => {
      const r = repository({ 'x.js/a': 'let q;\n', 'x.js/b': 'let q;\n' });
      r.write('x.js/b', 'staged\n');
      r.git('add', 'x.js/b');
      fs.rmSync(r.full('x.js'), { recursive: true });
      r.write('x.js', 'let q;\n');
      const index = r.index();
      await tool.edit(r, 'x.js', 'let q;', 'let   q;', { order: ['auto-stage', 'format-code'] });
      assert.equal(r.read('x.js'), 'let q;\n');
      assert.equal(r.index(), index);
      // The formatter starts from the very text that x.js/a has in the index.
      const raw = repository({ 'x.js/a': 'let   q;\n', 'x.js/b': 'let q;\n' });
      fs.rmSync(raw.full('x.js'), { recursive: true });
      raw.write('x.js', 'let r;\n');
      const before = raw.index();
      await tool.edit(raw, 'x.js', 'let r;', 'let   q;', { order: ['auto-stage', 'format-code'] });
      assert.equal(raw.index(), before);
      assert.deepEqual([...levels(r), ...levels(raw)], ['SKIP', 'SKIP']);
    });

    it('leaves a new file alone whose folder is a file in the index', async () => {
      const r = repository({ 'top/a': 'let   a;\n', 'top/ab': N });
      r.write('top/a', 'staged\n');
      r.git('add', 'top/a');
      fs.rmSync(r.full('top/a'));
      const index = r.index();
      await tool.create(r, 'top/a/sub/b.js', 'let   b;\n', { order: ['auto-stage', 'format-code'] });
      assert.equal(r.index(), index);
      assert.deepEqual(r.log().map((l) => l.reason), ['the index has a file where this file has a folder']);
      await tool.create(r, 'top/new/b.js', 'let b;\n');
      assert.equal(r.staged('top/new/b.js'), 'let b;\n');
    });

    it('leaves a link alone, also when the edit is said to have created it', async () => {
      const r = repository();
      const outside = path.join(r.dir, 'outside.txt');
      fs.writeFileSync(outside, '');
      fs.symlinkSync(outside, r.full('link.txt'));
      if (host === 'Codex CLI') await codex.create(r, 'link.txt', 'agent\n');
      else {
        await claude.create(r, 'link.txt', 'agent\n', { response: { type: 'create', originalFile: null } });
        await claude.edit(r, 'link.txt', '', 'more\n', { response: { originalFile: '' } });
      }
      assert.equal(r.git('ls-files'), '');
      assert.deepEqual(new Set(r.log().map((l) => l.reason)), new Set(['not a regular file']));
    });

    it('stages a new file', async () => {
      const r = repository();
      await tool.create(r, 'new.txt', 'agent\n');
      assert.equal(r.staged('new.txt'), 'agent\n');
    });

    it('writes to the index, the objects and its log, and nowhere else', async () => {
      const r = repository({ 'n.txt': N, 'mine.txt': N });
      r.write('mine.txt', MINE);
      const list = () => fs.readdirSync(r.dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
        .map((e) => path.join(e.parentPath ?? e.path, e.name)).filter((f) => !f.includes('/.git/objects/'))
        .map((f) => [path.relative(r.dir, f), fs.readFileSync(f, 'latin1')]);
      r.write('n.txt', N.replace('9', 'agent')); // so that the edit below changes no other file
      const before = new Map(list());
      r.write('n.txt', N);
      await tool.edit(r, 'n.txt', '9', 'agent');
      r.write('mine.txt', MINE);
      await tool.edit(r, 'mine.txt', 'MINE', 'MINE');
      const changed = list().filter(([file, text]) => before.get(file) !== text).map(([file]) => file.replace(/\d{4}-\d\d-\d\d/, 'DATE'));
      assert.deepEqual(changed.sort(), [`home/${host === 'Codex CLI' ? '.codex' : '.claude'}/hooks-logs/DATE.jsonl`, 'repo/.git/index']);
      assert.deepEqual(levels(r), ['STAGED', 'SKIP']);
    });
  });

  describe(`${host}: together with format-code (#212)`, () => {
    const first = { 'auto-stage first': ['auto-stage', 'format-code'], 'format-code first': ['format-code', 'auto-stage'] };
    // In Codex, format-code never touches the index: the event does not prove enough.
    const inClaude = host === 'Claude Code' ? it : () => {};
    const stagers = host === 'Claude Code' ? BOTH : ALONE;

    for (const [name, order] of Object.entries({ ...first, 'both at once': 'together' })) {
      inClaude(`stages the formatted version of a new file: ${name}`, async () => {
        const r = repository();
        await tool.create(r, 'x.js', 'const  a =   1;\n', { order });
        assert.deepEqual([r.staged('x.js'), r.read('x.js')], ['const a = 1;\n', 'const a = 1;\n']);
      });
    }

    inClaude('stages the formatted version of an edit, and of an edit of the same line after it', async () => {
      const r = repository({ 'x.js': 'let q = 1;\n' });
      for (const [i, order] of [...Object.values(first), 'together'].entries()) {
        await tool.edit(r, 'x.js', `let q = ${i + 1};`, `let   q = ${i + 2};`, { order });
        assert.deepEqual([r.staged('x.js'), r.read('x.js')], [`let q = ${i + 2};\n`, `let q = ${i + 2};\n`]);
      }
    });

    for (const [name, order] of Object.entries({ ...first, 'both at once': 'together' })) {
      it(`never stages a file with unstaged changes of yours: ${name}`, async () => {
        const r = repository({ 'x.js': 'let q = 1;\nlet r = 1;\n' });
        r.write('x.js', 'let q = 1;\nlet   MINE = 1;\n');
        await tool.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order });
        assert.equal(r.git('diff', '--cached'), '');
        assert.equal(r.read('x.js'), 'let q = 2;\nlet MINE = 1;\n');
        assert.deepEqual([levels(r), levels(r, 'format-code')], [['SKIP'], ['FORMATTED']]);
      });
    }

    // A git add that has read the unformatted file and not yet written the index:
    // index.lock is there and holds the new index. The stand-in for git reports when
    // format-code comes to the index, and only then the lock becomes the index.
    inClaude('waits for a git add that read the file before it was formatted', async () => {
      const r = repository({ 'x.js': 'let q = 1;\n' });
      const index = r.full('.git/index'), lock = `${index}.lock`, arrived = path.join(r.dir, 'arrived');
      r.write('x.js', 'let   q = 2;\n');
      fs.copyFileSync(index, `${index}.new`);
      execFileSync('git', ['add', 'x.js'], { cwd: r.repo, env: { ...r.env, GIT_INDEX_FILE: `${index}.new` } });
      fs.renameSync(`${index}.new`, lock);
      const publish = setInterval(() => {
        if (!fs.existsSync(arrived)) return;
        clearInterval(publish);
        fs.renameSync(lock, index);
      }, 5);
      standInGit(r, `"$real" "$@"; status=$?; case " $* " in *" --git-path "*|*" ls-files "*) : > '${arrived}';; esac; exit $status`);
      await fire(r, false, {
        tool_name: 'Edit', tool_input: { file_path: r.full('x.js') },
        tool_response: { originalFile: 'let q = 1;\n', oldString: 'let q = 1;', newString: 'let   q = 2;' },
      }, ['format-code']);
      clearInterval(publish);
      assert.deepEqual([r.staged('x.js'), r.read('x.js')], ['let q = 2;\n', 'let q = 2;\n']);
    });

    inClaude('leaves the index alone when it stays locked, and says so', async () => {
      const r = repository({ 'x.js': 'let   q = 1;\n' });
      const index = r.index();
      r.write('x.js', 'let z;\n');
      fs.writeFileSync(r.full('.git/index.lock'), 'held');
      await tool.edit(r, 'x.js', 'let z;', 'let   q = 1;', { order: ['format-code'] });
      assert.equal(fs.readFileSync(r.full('.git/index.lock'), 'utf8'), 'held');
      assert.equal(r.index(), index);
      assert.deepEqual(r.log('format-code').map((l) => [l.level, l.reason]), [['FORMATTED', undefined], ['SKIP', 'the formatted version is not staged: the index stayed locked']]);
    });

    inClaude('does not stage a formatted file whose folder is a file in the index', async () => {
      const r = repository({ 'a/b.js': 'let z;\n' });
      r.write('a/b.js', 'let   b;\n');
      r.git('add', 'a/b.js');
      // Git keeps both only while the file a is in a conflict.
      const blob = r.git('rev-parse', ':a/b.js').trim();
      execFileSync('git', ['update-index', '--index-info'], { cwd: r.repo, env: r.env, input: `100644 ${blob} 2\ta\n` });
      const index = r.index();
      await tool.create(r, 'a/b.js', 'let   b;\n', { order: ['format-code'] });
      assert.equal(r.read('a/b.js'), 'let b;\n');
      assert.equal(r.index(), index);
      assert.match(r.log('format-code')[1].reason, /the index has a file where this file has a folder/);
    });

    it('stages nothing when any of its checks fails', async () => {
      for (const plugin of stagers) {
        const start = () => {
          const r = repository({ 'a/x.js': 'let q = 1;\n' });
          if (plugin === 'format-code') {
            r.write('a/x.js', 'let   q = 2;\n');
            r.git('add', 'a/x.js');
            r.write('a/x.js', 'let q = 1;\n');
          }
          return r;
        };
        const edit = (r) => tool.edit(r, 'a/x.js', 'let q = 1;', 'let   q = 2;', { order: [plugin] });
        const good = start(), before = good.index(), calls = standInGit(good, '');
        await edit(good);
        const checks = calls().findIndex((call) => / add -- /.test(call));
        assert.notEqual(good.index(), before);
        assert.ok(checks > 3);
        for (const code of [1, 128]) {
          for (let n = 1; n <= checks; n++) {
            // Here 1 is Git's own answer for "nothing found", and not a failure.
            if (code === 1 && / --get-regexp /.test(calls()[n - 1])) continue;
            const r = start(), index = r.index();
            const asked = standInGit(r, `if [ $n = ${n} ]; then echo 'fatal: ${MARKER}' | tee /dev/stderr; exit ${code}; fi`);
            await edit(r);
            assert.equal(r.index(), index, `${plugin}, exit ${code}: ${asked()[n - 1]}`);
            assert.ok(!asked().some((call) => / add -- /.test(call)), `${plugin}, exit ${code}: ${asked()[n - 1]}`);
          }
        }
      }
    });

    it('stages nothing when the file has become a folder or has changed by the time of git add', async () => {
      const swap = (r) => `rm -f '${r.full('top/x.js')}'; mkdir '${r.full('top/x.js')}'; echo mine > '${r.full('top/x.js/mine')}'`;
      const save = (r) => `echo mine >> '${r.full('top/x.js')}'`;
      for (const [plugin, change, when] of [['auto-stage', swap, 'hash-object'], ['format-code', swap, 'ls-files --stage -z --full-name'], ['format-code', save, 'ls-files --stage -z --full-name']].filter(([name]) => stagers.includes(name))) {
        const r = repository({ 'top/x.js': 'let   q = 2;\n', 'top/y': '' });
        // A folder has the executable bit too, so the mode alone would not tell.
        r.git('update-index', '--chmod=+x', 'top/x.js');
        fs.chmodSync(r.full('top/x.js'), 0o755);
        if (plugin === 'auto-stage') r.commit();
        else r.write('top/x.js', 'let q = 1;\n');
        const [from, to] = plugin === 'auto-stage' ? ['let   q = 2;', 'let q = 3;'] : ['let q = 1;', 'let   q = 2;'];
        const index = r.index();
        standInGit(r, `case " $* " in *" ${when} "*) "$real" "$@"; status=$?; ${change(r)}; exit $status;; esac`);
        await tool.edit(r, 'top/x.js', from, to, { order: [plugin] });
        assert.ok(fs.existsSync(r.full('top/x.js/mine')) || /mine/.test(r.read('top/x.js')));
        assert.equal(r.index(), index, plugin);
        assert.deepEqual(levels(r, plugin).at(-1), 'SKIP');
      }
    });

    // The selection changes after format-code has read the index, as late as it can.
    inClaude('leaves a staged version alone that changed after it was looked at', async () => {
      const r = repository({ 'x.js': 'let z;\n' });
      standInGit(r, selectAfter(r, 'core.fileMode', 'let   MINE;\n'));
      await stagedEdit(r, tool, 'x.js', 'let   q = 1;\n');
      assert.deepEqual([r.staged('x.js'), r.read('x.js')], ['let   MINE;\n', 'let q = 1;\n']);
      assert.deepEqual(r.log('format-code').map((l) => [l.level, l.reason]), [['FORMATTED', undefined], ['SKIP', 'the formatted version is not staged: the index has changed since it was checked']]);
    });

    // The one case in which format-code stages without auto-stage: it cannot tell
    // this from a version that auto-stage has staged. Its README describes it.
    inClaude('stages the formatted version when an edit brings back the staged text, and only then', async () => {
      for (const order of [['format-code'], ...Object.values(first)]) {
        const r = repository({ 'x.js': 'let z;\n//\n' });
        r.write('x.js', 'let   x = 1;\n//\n');
        r.git('add', 'x.js');
        r.write('x.js', 'let   x = 2;\n//\n');
        await tool.edit(r, 'x.js', 'let   x = 2;', 'let   x = 1;', { order });
        assert.equal(r.staged('x.js'), 'let x = 1;\n//\n');

        const other = repository({ 'x.js': 'let z;\n//\n' });
        other.write('x.js', 'let   x = 1;\n//\n');
        other.git('add', 'x.js');
        other.write('x.js', 'let   x = 2;\n// mine\n');
        await tool.edit(other, 'x.js', 'let   x = 2;', 'let   x = 1;', { order });
        assert.equal(other.staged('x.js'), 'let   x = 1;\n//\n');

        // The same without anything staged: the edit brings back the committed text.
        const clean = repository({ 'x.js': 'let   x = 1;\n//\n', 'sub/x.js': 'let   y = 1;\n' });
        clean.write('x.js', 'let   x = 2;\n//\n');
        clean.write('sub/x.js', 'let   y = 2;\n');
        await tool.edit(clean, 'x.js', 'let   x = 2;', 'let   x = 1;', { order: ['format-code'] });
        await tool.edit(clean, 'sub/x.js', 'let   y = 2;', 'let   y = 1;', { order: ['format-code'] });
        assert.equal(clean.git('diff', '--cached'), '');
        assert.deepEqual([clean.read('x.js'), clean.read('sub/x.js')], ['let x = 1;\n//\n', 'let y = 1;\n']);
      }
    });

    inClaude('leaves the formatting unstaged before the first commit, unless format-code is first', async () => {
      const r = repository();
      r.git('update-ref', '-d', 'HEAD');
      await tool.create(r, 'x.js', 'let   x = 1;\n', { order: first['auto-stage first'] });
      assert.deepEqual([r.staged('x.js'), r.read('x.js')], ['let   x = 1;\n', 'let x = 1;\n']);
      assert.match(r.log('format-code').at(-1).reason, /a check failed with exit code 128/);
      await tool.create(r, 'y.js', 'let   y = 1;\n', { order: first['format-code first'] });
      assert.equal(r.staged('y.js'), 'let y = 1;\n');
    });

    // The edit brings back the committed text, but Git cannot say what is committed.
    for (const [name, file] of [['the file of the branch', '.git/refs/heads/main'], ['packed-refs', '.git/packed-refs']]) {
      const options = { skip: (process.platform === 'win32' || process.getuid() === 0) && 'needs a file that the user cannot read' };
      inClaude(`leaves the index alone when ${name} cannot be read`, options, async () => {
        const r = repository({ 'x.js': 'let z;\n' });
        r.git('branch', '-M', 'main');
        // For the first case packed-refs keeps the older commit.
        if (name === 'the file of the branch') r.git('pack-refs', '--all');
        r.write('x.js', 'let   x = 1;\n');
        r.commit();
        if (name === 'packed-refs') r.git('pack-refs', '--all');
        r.write('x.js', 'let   other;\n');
        const index = fs.readFileSync(r.full('.git/index'));
        fs.chmodSync(r.full(file), 0);
        try {
          await tool.edit(r, 'x.js', 'let   other;', 'let   x = 1;', { order: ['format-code'] });
        } finally {
          fs.chmodSync(r.full(file), 0o644);
        }
        assert.equal(r.read('x.js'), 'let x = 1;\n');
        assert.ok(fs.readFileSync(r.full('.git/index')).equals(index));
        assert.match(r.log('format-code').at(-1).reason, /a check failed with exit code 128/);
      });
    }

    inClaude('takes a staged executable bit for no staged text', async () => {
      const mode = repository({ 'x.js': 'let   x = 1;\n' });
      fs.chmodSync(mode.full('x.js'), 0o755);
      mode.git('add', 'x.js');
      mode.write('x.js', 'let   x = 2;\n');
      await tool.create(mode, 'x.js', 'let   x = 1;\n', { order: ['format-code'] });
      assert.equal(mode.staged('x.js'), 'let   x = 1;\n');
    });

    inClaude('does the same when the staged file was gone and the edit creates it again', async () => {
      const r = repository();
      r.write('x.js', 'let   x = 1;\n');
      r.git('add', 'x.js');
      fs.rmSync(r.full('x.js'));
      await tool.create(r, 'x.js', 'let   x = 1;\n', { order: ['format-code'] });
      assert.equal(r.staged('x.js'), 'let x = 1;\n');
    });

    // The filter hides the value only as it is written before formatting. Git
    // prints three of these names also for a file that has no filter.
    for (const name of ['hide', 'unset', 'unspecified', 'set']) {
      it(`never stages a file with a filter that formatting could get around, called ${name}`, async () => {
        const secret = `secret-${MARKER}`;
        for (const order of [['format-code'], ...Object.values(first)]) {
          const r = repository({ '.gitattributes': `*.js filter=${name}\n`, 'x.js': 'let  z;\n' }, { [`filter.${name}.clean`]: `sed 's/token  =  .*/token  =  HIDDEN/'` });
          r.write('x.js', `token  =  "${secret}"\n`);
          r.commit();
          r.write('x.js', 'let  z;\n');
          const index = r.index();
          assert.equal(r.staged('x.js'), 'token  =  HIDDEN\n');
          // The edit puts the text back that the index has in its hidden form.
          await tool.edit(r, 'x.js', 'let  z;', `token  =  "${secret}"`, { order });
          assert.equal(r.read('x.js'), `token = "${secret}"\n`);
          assert.equal(r.index(), index);
          const says = (hook) => r.log(hook).map((l) => l.reason).filter(Boolean);
          if (order.includes('auto-stage')) assert.deepEqual(says('auto-stage'), ['the file has a Git filter, so the hook cannot compare it']);
        }
      });
    }

    it('stages a file whose attributes say that it has no filter', async () => {
      for (const attribute of ['-filter', '!filter']) {
        const r = repository({ '.gitattributes': `* filter=hide\n*.js ${attribute}\n.gitattributes !filter\n`, 'x.js': 'let z;\n' }, { 'filter.hide.clean': 'cat' });
        await tool.edit(r, 'x.js', 'let z;', 'let   a;', { order: first['auto-stage first'] });
        assert.equal(r.staged('x.js'), host === 'Claude Code' ? 'let a;\n' : 'let   a;\n', attribute);
      }
    });

    it('does not start a filter for an untracked file, and never logs what one prints', async () => {
      // Fails, and prints its input, as a filter can.
      const config = { 'filter.loud.clean': 'tee /dev/stderr; exit 1', 'filter.loud.required': 'true' };
      const text = `let   a = "${MARKER}";\n`;
      for (const order of [['format-code'], ...Object.values(first)]) {
        const r = repository({ 'x.js': 'let   z;\n' }, config);
        r.write('.gitattributes', '*.js filter=loud\n');
        const index = r.index();
        r.write('mine.js', 'let   z;\n');
        await tool.edit(r, 'mine.js', 'let   z;', text.trimEnd(), { order });
        await tool.edit(r, 'x.js', 'let   z;', text.trimEnd(), { order });
        await tool.create(r, 'new.js', text, { order });
        assert.equal(r.index(), index);
        const lines = [...r.log(), ...r.log('format-code')];
        assert.ok(lines.length >= 3);
        assert.doesNotMatch(JSON.stringify(lines), new RegExp(MARKER));
      }
    });
  });
}

describe('Claude Code: events', () => {
  it('leaves an entry alone that differs only in upper and lower case, where Git ignores that', async () => {
    const r = repository({ 'name.txt': N }, { 'core.ignorecase': 'true' });
    fs.rmSync(r.full('name.txt'));
    const index = r.index();
    await claude.create(r, 'NAME.txt', 'agent\n');
    assert.equal(r.index(), index);
    assert.deepEqual(levels(r), ['SKIP']);
  });

  it('stages nothing when the event does not say what the file held', async () => {
    const r = repository({ 'n.txt': N });
    await claude.create(r, 'n.txt', 'agent\n', { response: { success: true } });
    await claude.edit(r, 'n.txt', 'agent', 'again', { response: { originalFile: null } });
    assert.equal(r.git('diff', '--cached'), '');
    assert.deepEqual(levels(r), ['SKIP', 'SKIP']);
  });

  it('leaves a rewritten file alone that had unstaged changes or was untracked', async () => {
    const r = repository({ 'n.txt': N, 'clean.txt': N });
    r.write('n.txt', MINE);
    r.write('mine.txt', 'mine\n');
    for (const file of ['clean.txt', 'n.txt', 'mine.txt']) await claude.create(r, file, 'agent\n');
    assert.deepEqual([r.staged('clean.txt'), r.staged('n.txt'), r.staged('mine.txt')], ['agent\n', N, null]);
  });

  it('stages in a submodule, and leaves a file in another encoding alone', async () => {
    const lib = repository({ 'n.txt': N });
    const r = repository({ 'u16.txt': '\ufeffone\n' });
    r.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.repo, 'lib');
    r.commit();
    await claude.edit(r, 'lib/n.txt', '9', 'agent');
    assert.equal(execFileSync('git', ['cat-file', 'blob', ':n.txt'], { cwd: r.full('lib'), env: r.env, encoding: 'utf8' }), N.replace('9', 'agent'));
    fs.writeFileSync(r.full('u16.txt'), Buffer.from('\ufeffONE\n', 'utf16le'));
    await fire(r, false, { tool_name: 'Edit', tool_input: { file_path: r.full('u16.txt') }, tool_response: { originalFile: '\ufeffone\n' } }, ALONE);
    assert.equal(r.staged('u16.txt'), '\ufeffone\n');
  });
});

describe('Codex CLI: deletions, renames and patches', () => {
  it('stages a deletion only when the index has what the last commit has', async () => {
    const r = repository({ 'n.txt': N, 'staged.txt': N, 'mode.sh': N });
    r.write('staged.txt', MINE);
    r.write('added.txt', 'mine\n');
    r.git('add', 'staged.txt', 'added.txt');
    r.git('update-index', '--chmod=+x', 'mode.sh');
    for (const file of ['n.txt', 'staged.txt', 'added.txt', 'mode.sh']) await codex.remove(r, file);
    assert.equal(r.git('ls-files'), 'added.txt\nmode.sh\nstaged.txt\n');
    assert.equal(r.staged('staged.txt'), MINE);
    assert.deepEqual(levels(r), ['STAGED', 'SKIP', 'SKIP', 'SKIP']);
  });

  it('leaves a deletion alone before the first commit', async () => {
    const r = repository({ 'n.txt': N });
    r.git('update-ref', '-d', 'HEAD');
    await codex.remove(r, 'n.txt');
    assert.equal(r.staged('n.txt'), N);
    assert.match(r.log()[0].reason, /no commit/);
  });

  it('stages an added file that the index does not have, also over an untracked one', async () => {
    const r = repository({ 'n.txt': N });
    r.write('mine.txt', 'mine\n');
    await codex.create(r, 'mine.txt', 'agent\n');
    await codex.create(r, 'n.txt', 'agent\n');
    assert.deepEqual([r.staged('mine.txt'), r.staged('n.txt')], ['agent\n', N]);
  });

  it('stages both sides of a rename, or neither', async () => {
    const files = Object.fromEntries(['clean', 'dirty', 'staged', 'taken', 'there'].map((f) => [`${f}.txt`, `${f}\n${N}`]));
    const r = repository(files);
    r.write('dirty.txt', `dirty\n${MINE}`);
    r.write('staged.txt', `staged\n${MINE}`);
    r.git('add', 'staged.txt');
    await codex.move(r, 'clean.txt', 'sub/new.txt');
    const index = r.index();
    await codex.move(r, 'dirty.txt', 'new-2.txt');
    await codex.move(r, 'staged.txt', 'new-3.txt');
    await codex.move(r, 'taken.txt', 'there.txt');
    assert.equal(r.index(), index);
    assert.equal(r.git('diff', '--cached', '--name-only', '--no-renames'), 'clean.txt\nstaged.txt\nsub/new.txt\n');
    assert.equal(r.staged('sub/new.txt'), `clean\n${N.replace('9', 'agent')}`);
    assert.deepEqual(levels(r), ['STAGED', 'STAGED', ...Array(6).fill('SKIP')]);
  });

  it('stages neither side of a rename when one of them has a filter or is ignored', async () => {
    const r = repository({ '.gitattributes': '*.up filter=up\n', '.gitignore': '*.ignored\n', 'a.up': `a\n${N}`, 'b.txt': `b\n${N}`, 'c.txt': `c\n${N}` });
    const index = r.index();
    await codex.move(r, 'a.up', 'a.txt');
    await codex.move(r, 'b.txt', 'b.up');
    await codex.move(r, 'c.txt', 'c.ignored');
    assert.equal(r.index(), index);
    assert.deepEqual(levels(r), Array(6).fill('SKIP'));
  });

  it('stages neither side of a rename into a folder that is a file in the index', async () => {
    const r = repository({ a: 'a\n', 'n.txt': N });
    fs.rmSync(r.full('a'));
    const index = r.index();
    await codex.move(r, 'n.txt', 'a/n.txt');
    assert.equal(r.index(), index);
    assert.deepEqual(levels(r), ['SKIP', 'SKIP']);
  });

  it('gives up on a patch that takes too many comparisons to undo, also in a rename', async () => {
    const { UNDO_BUDGET, undoHunks } = require('../codex.js');
    // Every line of the file starts a block that matches until its last line.
    const same = 'the same line\n', block = [...Array(40000).fill('the same line'), 'end'];
    const text = `${same.repeat(80000)}end\n`;
    const budget = { left: UNDO_BUDGET };
    assert.equal(undoHunks(text, [{ old: ['x'], now: block }], budget), undefined);
    assert.ok(budget.left < 0 && budget.left > -1000, `stopped at once, not after ${UNDO_BUDGET - budget.left}`);

    const r = repository({ 'n.txt': 'x\n', 'm.txt': 'x\n' });
    const index = r.index();
    const lines = ['@@', '-x', ...block.map((line) => `+${line}`)];
    await patch(r, ['*** Update File: n.txt', ...lines], () => r.write('n.txt', text));
    await patch(r, ['*** Update File: m.txt', '*** Move to: new.txt', ...lines], () => { fs.rmSync(r.full('m.txt')); r.write('new.txt', text); });
    assert.equal(r.index(), index);
    assert.deepEqual(r.log().map((l) => l.reason), Array(3).fill('the patch is too large to undo exactly'));
  });

  it('stages nothing while a filter cannot be switched off, because of its name', async () => {
    const r = repository({ 'x.js': 'let z;\n' }, { 'filter.a=b.clean': 'cat' });
    const index = r.index();
    await codex.edit(r, 'x.js', 'let z;', 'let   a;', { order: ['auto-stage', 'format-code'] });
    assert.equal(r.index(), index);
    assert.deepEqual(r.log().map((l) => l.reason), ['the repository has a Git filter whose name this hook cannot switch off']);
  });

  it('tells a repository from one whose name only has a space more', async () => {
    const r = repository({ 'n.txt': N });
    const other = `${r.repo} `;
    fs.cpSync(r.repo, other, { recursive: true });
    fs.writeFileSync(path.join(other, 'n.txt'), N.replace('9', 'agent'));
    await fire(r, true, { tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Update File: ../repo /n.txt\n@@\n-9\n+agent\n*** End Patch` } }, ALONE);
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: other, env: r.env, encoding: 'utf8' }), '');
    assert.deepEqual(r.log().map((l) => l.reason), ['the file is not in the repository of the session']);
  });

  it('undoes an edit near the end of a very long file', async () => {
    const long = `${Array.from({ length: 200000 }, (_, i) => i).join('\n')}\n`;
    const r = repository({ 'long.txt': long });
    await codex.edit(r, 'long.txt', '199998', 'agent');
    assert.equal(r.git('diff', '--cached', '--numstat'), '1\t1\tlong.txt\n');
    const { undoHunks } = require('../codex.js');
    assert.equal(undoHunks('new\n', [{ old: long.trimEnd().split('\n'), now: ['new'] }]), long);
  });

  it('leaves a file alone when the patch does not show where it was applied', async () => {
    const r = repository({ 'twice.txt': 'a\nx\na\n', 'removed.txt': N, 'named.txt': N });
    await codex.edit(r, 'twice.txt', 'a', 'x');
    await patch(r, ['*** Update File: removed.txt', '@@', '-5'], () => r.write('removed.txt', N.replace('5\n', '')));
    await patch(r, ['*** Update File: named.txt', '@@', '-1', '+one', '*** Update File: named.txt', '@@', '-9', '+nine'], () => r.write('named.txt', N.replace('1', 'one').replace('9', 'nine')));
    assert.equal(r.git('diff', '--cached'), '');
    assert.deepEqual(new Set(levels(r)), new Set(['SKIP']));
  });

  it('leaves an edit alone that was formatted before auto-stage saw it', async () => {
    const r = repository({ 'x.js': 'let q = 1;\n' });
    await codex.edit(r, 'x.js', 'let q = 1;', 'let   q = 2;', { order: ['format-code', 'auto-stage'] });
    assert.equal(r.staged('x.js'), 'let q = 1;\n');
    assert.deepEqual(levels(r), ['SKIP']);
  });

  it('undoes a patch of several hunks with context, and one that adds at the end', () => {
    const { undoHunks, updateHunks } = require('../codex.js');
    const undo = (text, ...lines) => undoHunks(text, updateHunks(['*** Begin Patch', '*** Update File: f', ...lines, '*** End Patch'].join('\n'))[0]);
    assert.equal(undo('A\nb\nc\nD\nE\n', '@@', '-a', '+A', '@@ b', ' c', '-d', '+D', '+E'), 'a\nb\nc\nd\n');
    assert.equal(undo('a\nb\n', '@@', '+b'), 'a\n');
    assert.equal(undo('a\r\nB\r\n', '@@', ' a', '-b', '+B', '*** End of File'), 'a\nb\n');
    assert.equal(undo('B\nA\n', '@@', '-a', '+A', '@@', '-b', '+B'), undefined);
  });
});

describe('Logs', () => {
  it('have no text of a file that a formatter, a manifest or an event quotes', async () => {
    const r = repository({ 'x.js': 'let z;\n' });
    fs.mkdirSync(path.join(r.dir, 'loud'));
    for (const name of ['npx', 'prettier']) {
      fs.writeFileSync(path.join(r.dir, 'loud', name), `#!/bin/sh\ncase " $* " in *" --version "*) echo 3.10.1; exit;; esac\nfor last; do :; done\ntee /dev/stderr < "$last"; exit 2\n`, { mode: 0o755 });
    }
    r.env = { ...r.env, PATH: path.join(r.dir, 'loud') + path.delimiter + r.env.PATH };
    await claude.edit(r, 'x.js', 'let z;', `let ${MARKER}`, { order: ['format-code'] });
    await codex.edit(r, 'x.js', `let ${MARKER}`, `var ${MARKER}`, { order: ['format-code'] });
    r.write('package.json', `${MARKER} is not JSON`);
    await codex.edit(r, 'x.js', `var ${MARKER}`, `let ${MARKER}`, { order: ['format-code'] });
    assert.deepEqual(r.log('format-code').map((l) => l.error), ['npx exited with code 2', 'prettier exited with code 2', 'the file could not be formatted']);
    for (const plugin of ['auto-stage', 'format-code']) {
      const child = spawn(process.execPath, [path.join(plugins, plugin, `${plugin}.js`)], { env: r.env, stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.end(`${MARKER} is not JSON`);
      await new Promise((resolve) => child.on('close', resolve));
      assert.ok(r.log(plugin).some((l) => l.error === 'the hook event is not valid JSON'), plugin);
    }
    assert.doesNotMatch(JSON.stringify([...r.log(), ...r.log('format-code')]), new RegExp(MARKER));
  });
});

describe('Claude Code: format-code', () => {
  it('replaces a staged version only when it is what was on disk before formatting', async () => {
    const r = repository({ 'x.js': 'let q = 1;\n', 'mode.js': 'let q = 1;\n' });
    r.write('x.js', 'let   staged = 1;\n');
    r.git('add', 'x.js');
    await claude.edit(r, 'x.js', 'staged', 'edited', { order: ['format-code'] });
    assert.equal(r.staged('x.js'), 'let   staged = 1;\n');
    await claude.create(r, 'new.js', 'let   n;\n', { order: ['format-code'] });
    assert.equal(r.staged('new.js'), null);
    fs.chmodSync(r.full('mode.js'), 0o755);
    r.git('config', 'core.fileMode', 'false');
    r.write('mode.js', 'let   q = 2;\n');
    r.git('add', 'mode.js');
    r.git('config', 'core.fileMode', 'true');
    r.write('mode.js', 'let q = 1;\n');
    await claude.edit(r, 'mode.js', 'let q = 1;', 'let   q = 2;', { order: ['format-code'] });
    assert.equal(r.staged('mode.js'), 'let   q = 2;\n');
    assert.deepEqual(levels(r, 'format-code'), ['FORMATTED', 'FORMATTED', 'FORMATTED', 'SKIP']);
    assert.match(r.log('format-code').at(-1).reason, /executable bit/);
  });
});

// Without auto-stage. `set` prepares the file and the index, `edit` is the tool call.
const STAGED = 'let   q = 1;\n';
const same = (r, tool, options) => tool.create(r, 'x.js', STAGED, options);
const ALONE_CASES = {
  'an edit of a clean file': { edit: (r, tool, options) => tool.edit(r, 'x.js', 'q = 1', 'q  =  2', options) },
  'a new file': { edit: (r, tool, options) => tool.create(r, 'new.js', STAGED, options) },
  'an edit that changes nothing': { edit: (r, tool, options) => tool.edit(r, 'x.js', 'let   q = 1;', 'let   q = 1;', options) },
  'a clean file that is written again with the same text': { edit: same },
  'a file staged in full that is written again with the same text': { set: (r) => { r.write('x.js', STAGED); r.git('add', 'x.js'); }, from: 'let z;\n', edit: same },
  'a new file, staged, that is written again with the same text': { set: (r) => { r.write('x.js', STAGED); r.git('add', 'x.js'); }, from: null, edit: same },
  'an edit next to a staged selection': { set: (r) => { r.write('x.js', 'let   mine;\n'); r.git('add', 'x.js'); r.write('x.js', STAGED); }, edit: (r, tool, options) => tool.edit(r, 'x.js', 'q = 1', 'q  =  2', options) },
  'an editor saves the file while the formatter changes nothing': { from: 'let q = 1;\n', env: { SAVED: 'let mine = 1;\n' }, edit: (r, tool, options) => tool.create(r, 'x.js', 'let q = 1;\n', options) },
  'an editor saves an edited file while the formatter changes nothing': { from: 'let z;\n', env: { SAVED: 'let mine = 1;\n' }, edit: (r, tool, options) => tool.edit(r, 'x.js', 'let z;', 'let q;', options) },
  'an edit that brings back the committed text, with nothing staged': { set: (r) => r.write('x.js', 'let   q = 2;\n'), edit: (r, tool, options) => tool.edit(r, 'x.js', 'q = 2', 'q = 1', options) },
  'a write that brings back the committed text, with nothing staged': { set: (r) => r.write('x.js', 'let   q = 2;\n'), edit: same },
  'a deleted file that is written again as it was committed': { set: (r) => fs.rmSync(r.full('x.js')), edit: same },
  'a write that brings back the committed text, with another text staged': { set: (r) => { r.write('x.js', 'let   q = 2;\n'); r.git('add', 'x.js'); }, edit: same },
  'a write that brings back the committed text, after a git reset': { set: (r) => { r.write('x.js', 'let   q = 2;\n'); r.git('add', 'x.js'); r.git('reset', '-q'); }, edit: same },
  'an untracked file that is written twice': { from: null, edit: async (r, tool, options) => { await tool.create(r, 'x.js', 'let   q = 2;\n', options); await same(r, tool, options); } },
  'the staged text is put back between an edit and the hook': {
    from: 'let z;\n', set: (r) => { r.write('x.js', STAGED); r.git('add', 'x.js'); r.write('x.js', 'let q = 2;\n'); },
    edit: (r, tool, options) => tool.edit(r, 'x.js', 'q = 2', 'q = 3', { ...options, then: () => r.write('x.js', STAGED) }),
  },
  'the staged text is put back between a write and the hook': {
    from: 'let z;\n', set: (r) => { r.write('x.js', STAGED); r.git('add', 'x.js'); r.write('x.js', 'let q = 2;\n'); },
    edit: (r, tool, options) => tool.create(r, 'x.js', 'let q = 3;\n', { ...options, then: () => r.write('x.js', STAGED) }),
  },
  'the staged text is put back, and the edit wrote a part of it': {
    from: 'let z;\n', set: (r) => { r.write('x.js', `${STAGED}let r = 1;\n`); r.git('add', 'x.js'); r.write('x.js', 'let q = 2;\nlet r = 5;\n'); },
    edit: (r, tool, options) => tool.edit(r, 'x.js', 'let r = 5;', 'let r = 1;', { ...options, then: () => r.write('x.js', `${STAGED}let r = 1;\n`) }),
  },
  'a clean file with CRLF that is written again with the same text': { from: 'let   q = 1;\r\n', edit: (r, tool, options) => tool.create(r, 'x.js', 'let   q = 1;\r\n', options) },
  'the staged selection changes while the hook runs': { selects: 'let   MINE;\n', edit: same },
  'a filter hides a value': {
    config: { 'filter.hide.clean': "sed 's/token  =  .*/token  =  HIDDEN/'" }, attributes: '*.js filter=hide\n', from: `token  =  "${MARKER}"\n`,
    set: (r) => r.write('x.js', 'let  z;\n'), edit: (r, tool, options) => tool.edit(r, 'x.js', 'let  z;', `token  =  "${MARKER}"`, options),
  },
};
for (const [host, tool] of [['Claude Code', claude], ['Codex CLI', codex]]) {
  const codexHost = host === 'Codex CLI';
  describe(`${host}: format-code without auto-stage leaves the index as it is`, () => {
    for (const [name, c] of Object.entries(ALONE_CASES)) {
      it(name, async () => {
        const from = c.from === undefined ? STAGED : c.from;
        const r = repository({ ...(from !== null && { 'x.js': from }), ...(c.attributes && { '.gitattributes': c.attributes }) }, c.config);
        c.set?.(r);
        const index = r.full('.git/index');
        const bytes = fs.readFileSync(index);
        const calls = standInGit(r, c.selects ? selectAfter(r, 'ls-files --stage', c.selects) : '');
        r.env = { ...r.env, ...c.env };
        await c.edit(r, tool, { order: ['format-code'] });
        if (c.selects && !codexHost) assert.equal(r.staged('x.js'), c.selects);
        else assert.ok(fs.readFileSync(index).equals(bytes));
        if (codexHost) assert.equal(fs.existsSync(path.join(r.dir, 'calls')), false);
        else assert.ok(!calls().some((call) => /(^| )add( |$)/.test(call)), calls().join('\n'));
        assert.equal(levels(r, 'format-code')[0], 'FORMATTED');
      });
    }

    for (const value of ['off', 'on', 'no']) {
      it(`starts no git with FORMAT_CODE_STAGE=${value}`, async () => {
        const r = repository({ 'x.js': 'let z;\n' });
        r.env = { ...r.env, FORMAT_CODE_STAGE: value };
        r.write('x.js', STAGED);
        r.git('add', 'x.js');
        r.write('x.js', 'let z;\n');
        standInGit(r, '');
        await tool.edit(r, 'x.js', 'let z;', STAGED.trimEnd(), { order: ['format-code'] });
        assert.equal(fs.existsSync(path.join(r.dir, 'calls')), false);
        assert.deepEqual([r.staged('x.js'), r.read('x.js')], [STAGED, 'let q = 1;\n']);
        assert.deepEqual(levels(r, 'format-code'), ['FORMATTED']);
      });
    }

    // Installed as the host installs it, with settings that name auto-stage.
    it('opens no file but those of the repository, its own and its log', async () => {
      const r = repository({ 'x.js': 'let z;\n' });
      const home = path.join(r.home, codexHost ? '.codex' : '.claude');
      const installed = path.join(home, 'plugins/cache/market/format-code/1.2.0');
      fs.cpSync(path.join(plugins, 'format-code'), installed, { recursive: true });
      const script = path.join(installed, codexHost ? 'codex.js' : 'format-code.js');
      fs.writeFileSync(path.join(home, 'settings.json'), '{"enabledPlugins":{"auto-stage@market":true}}');
      fs.writeFileSync(path.join(home, 'config.toml'), '[plugins."auto-stage@market"]\nenabled = true\n');
      fs.writeFileSync(path.join(home, 'plugins/installed_plugins.json'), '{"version":2,"plugins":{"auto-stage@market":[{"scope":"user"}]}}');
      const trace = path.join(r.dir, 'trace.js'), opened = path.join(r.dir, 'opened');
      fs.writeFileSync(trace, `const fs = require('fs');
if (process.argv[1] === ${JSON.stringify(script)}) {
  const append = fs.appendFileSync;
  let noting = false; // appendFileSync opens a file too, in some versions through fs.openSync
  for (const [owner, names] of [[fs, Object.keys(fs)], [fs.promises, Object.keys(fs.promises)]]) {
    for (const name of names.filter((n) => /^(open|read(?!link|v)|createRead|exists|stat|lstat|access|copy|cp)/.test(n) && typeof owner[n] === 'function')) {
      const real = owner[name];
      owner[name] = Object.assign(function (file, ...rest) {
        if (typeof file === 'string' && !noting) {
          noting = true;
          try { append(${JSON.stringify(opened)}, require('path').resolve(file) + '\\n'); } finally { noting = false; }
        }
        return real.call(this, file, ...rest);
      }, real);
    }
  }
}
`);
      r.env = { ...r.env, NODE_OPTIONS: `--require ${trace}`, CLAUDE_PROJECT_DIR: r.repo };
      r.script = script;
      await stagedEdit(r, tool, 'x.js', STAGED);
      assert.equal(r.staged('x.js'), codexHost ? STAGED : 'let q = 1;\n');
      const files = fs.readFileSync(opened, 'utf8').trim().split('\n');
      assert.ok(files.includes(r.full('x.js')));
      const own = [r.repo, path.dirname(script), path.join(home, 'hooks-logs')];
      assert.deepEqual(files.filter((file) => !own.some((dir) => file === dir || file.startsWith(dir + path.sep))), []);
    });
  });
}

describe('Claude Code: what an edit wrote, for format-code', () => {
  // Events as version 2.1.358 sends them, with the text it left on disk.
  const edit = (originalFile, oldString, newString, more) => ({ tool_name: 'Edit', tool_response: { originalFile, oldString, newString, replaceAll: false, ...more } });
  const write = (originalFile, content, type = 'update') => ({ tool_name: 'Write', tool_response: { type, content, originalFile } });
  const start = async ({ before, disk, event, config }) => {
    const r = repository(before === null ? {} : { 'x.js': before }, config);
    r.write('x.js', disk);
    await fire(r, false, { ...event, tool_input: { file_path: r.full('x.js') } }, BOTH);
    return r;
  };

  for (const [name, c] of Object.entries({
    'text that is replaced everywhere': { before: 'a a\na\n', disk: 'b  c b  c\nb  c\n', event: edit('a a\na\n', 'a', 'b  c', { replaceAll: true }) },
    'text with characters that replace() reads': { before: 'let a;\n', disk: 'let  $& $1 $$;\n', event: edit('let a;\n', 'let a;', 'let  $& $1 $$;') },
    'a line that is removed, with its line break': { before: 'let  a;\nlet b;\nlet c;\n', disk: 'let  a;\nlet c;\n', event: edit('let  a;\nlet b;\nlet c;\n', 'let b;', '') },
    'an empty file that is filled': { before: '', disk: 'let  a;\n', event: edit('', '', 'let  a;\n') },
    'a file that is written over': { before: 'let a;\n', disk: 'let  b;\n', event: write('let a;\n', 'let  b;\n') },
    'a new file': { before: null, disk: 'let  b;\n', event: write(null, 'let  b;\n', 'create') },
    'a file with CRLF that Git stores with LF': { before: 'let a;\r\nlet b;\r\n', disk: 'let  z;\r\nlet b;\r\n', event: edit('let a;\nlet b;\n', 'let a;', 'let  z;'), config: { 'core.autocrlf': 'true' } },
  })) {
    it(`is known for ${name}`, async () => {
      const r = await start(c);
      assert.equal(r.staged('x.js'), r.read('x.js').replaceAll('\r\n', '\n'));
      assert.deepEqual(levels(r, 'format-code'), ['FORMATTED', 'STAGED']);
    });
  }

  for (const [name, reason, c] of [
    ['the event has no text', /does not say/, { before: 'let a;\n', disk: 'let  b;\n', event: edit('let a;\n', undefined, undefined) }],
    ['the text to replace is there twice', /does not say/, { before: 'a a\n', disk: 'b  c a\n', event: edit('a a\n', 'a', 'b  c') }],
    ['the tool wrote other quotes than the event says', /file is not exactly/, { before: 'let a = \u201cq\u201d;\n', disk: 'let  a = \u201cz\u201d;\n', event: edit('let a = \u201cq\u201d;\n', 'let a = \u201cq\u201d;', 'let  a = "z";') }],
    ['Git stores CRLF, which the event leaves out', /index is not exactly/, { before: 'let a;\r\n', disk: 'let  b;\r\n', event: edit('let a;\n', 'let a;', 'let  b;') }],
  ]) {
    it(`leaves the unformatted version staged when ${name}`, async () => {
      const r = await start(c);
      assert.equal(r.staged('x.js'), c.disk);
      assert.match(r.log('format-code').at(-1).reason, reason);
    });
  }
});

// What a user with both plugins sees in Codex. Both READMEs describe it.
describe('Codex CLI: both plugins', () => {
  it('stage a new file and an update as Codex wrote them when auto-stage is first, and the next edit after git add', async () => {
    const r = repository({ 'old.js': 'let a;\n' });
    await codex.create(r, 'x.js', STAGED, { order: BOTH });
    await codex.edit(r, 'old.js', 'let a;', 'let   b;', { order: BOTH });
    assert.equal(r.git('status', '--short'), 'MM old.js\nAM x.js\n');
    assert.deepEqual([r.staged('x.js'), r.read('x.js')], [STAGED, 'let q = 1;\n']);
    await codex.edit(r, 'x.js', 'let q = 1;', 'let q = 2;', { order: BOTH });
    assert.equal(r.staged('x.js'), STAGED);
    assert.equal(r.log().at(-1).reason, 'the file had unstaged changes before this edit');
    r.git('add', 'x.js');
    await codex.edit(r, 'x.js', 'let q = 2;', 'let q = 3;', { order: BOTH });
    assert.equal(r.staged('x.js'), 'let q = 3;\n');
  });

  it('stage a new file as formatted when format-code is first', async () => {
    const r = repository();
    await codex.create(r, 'x.js', STAGED, { order: ['format-code', 'auto-stage'] });
    assert.equal(r.staged('x.js'), 'let q = 1;\n');
  });
});
