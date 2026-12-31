#!/usr/bin/env node
/**
 * A session is recorded under the repo it ended in, wherever in the repo that was.
 *
 * Run: node tests/run.js plugins/standup-autopilot/tests/repo-key.test.js
 */
require('../../../tests/isolate.js');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mod = require('../standup-autopilot.js');

const SCRIPT = path.join(__dirname, '../standup-autopilot.js');

let dir;
let home;
let mono;
let src;
const put = (name, text = 'x') => {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
};
const folder = (name) => path.dirname(put(`${name}/file.txt`));

/** src, written in every way that leads to it. */
const sameFolders = () => {
  const [all, one] = [path.join(dir, 'all'), path.join(dir, 'one')];
  if (!fs.existsSync(all)) { fs.symlinkSync(dir, all); fs.symlinkSync(src, one); }
  return [src, `${src}/`, `${dir}//mono/./src`, `${dir}/other/../mono/src`, `${src}/../../mono/src/.`, one, `${one}/`, `${all}/mono/src`, `${all}/other/../mono//src/`];
};

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-repo-key-')));
  home = folder('home');
  mono = folder('mono');
  put('mono/.git/HEAD', 'ref: refs/heads/main\n');
  src = folder('mono/src');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args, cwd, input = '') {
  // the limit only ends a script that waits for a pipe for ever
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, input, encoding: 'utf8', timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ATTENDED: '1' } });
  assert.strictEqual(r.status, 0, r.stderr || String(r.error));
  return r.stdout;
}
const hook = (cwd, payload) => JSON.parse(run([], cwd, JSON.stringify({ session_id: 's1', cwd, ...payload })));
const stop = (id, cwd, event = 'Stop') => hook(cwd, {
  hook_event_name: event, session_id: id, transcript_path: put('t.jsonl', JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: `the work of session ${id}` } }) + '\n'),
});
const store = () => path.join(home, '.claude', 'standup');
const ledger = () => path.join(store(), fs.readdirSync(store()).find((f) => f.endsWith('.jsonl')));
const rows = () => fs.readFileSync(ledger(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const card = () => run(['--render'], dir);
const lines = () => [...card().matchAll(/^ {2}• \[(.*?)\]/gm)].map((m) => m[1]);

it('sessions that ended at the top and in subfolders of a repo share its line', () => {
  stop('one', src);
  stop('two', mono, 'SessionEnd');
  stop('three', folder('mono/docs/deep'));
  assert.deepStrictEqual(rows().map((r) => [r.repo, r.cwd]), [['mono', src], ['mono', mono], ['mono', path.join(mono, 'docs', 'deep')]]);
  assert.deepStrictEqual(lines(), ['mono']);
  stop('four', `${mono}${path.sep}`);
  assert.deepStrictEqual(lines(), ['mono']);
  for (const id of ['one', 'two', 'three', 'four']) assert.ok(card().includes(`- the work of session ${id}`));
});

it('one folder is one repo however its path is written, and not one the path only passes through', { skip: process.platform === 'win32' }, () => {
  const app = folder('other/app');
  for (const at of sameFolders()) stop('s', at);
  assert.deepStrictEqual([...new Set(rows().map((r) => r.repo))], ['mono']);
  fs.symlinkSync(app, path.join(mono, 'link'));
  stop('a', `${mono}/../other/app`);
  stop('b', path.join(mono, 'link'));
  assert.deepStrictEqual(rows().slice(-2).map((r) => r.repo), ['app', 'link']);
});

it('a folder in no repo, a linked worktree, a submodule and a nested repo have their own', () => {
  put('tree/.git', 'gitdir: ../mono/.git/worktrees/tree\n');
  put('mono/vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n');
  put('mono/inner/.git/HEAD');
  for (const at of ['plain', 'plain/sub', 'tree/deep', 'mono/vendor/lib/src', 'mono/inner/src']) stop(at, folder(at));
  assert.deepStrictEqual(lines(), ['plain', 'sub', 'tree', 'lib', 'inner']);
});

describe('after an update from 1.0.6', () => {
  it('older rows stay as they are, and a session that goes on is still one session', () => {
    const row = (session_id, repo, cwd) => JSON.stringify({ session_id, cwd, repo, branch: '', diffstat: '', task: `older ${session_id}`, tests: [], prs: [], blockers: [], reason: '', updated_at: '' }) + '\n';
    const before = row('one', 'mono', mono) + row('two', 'src', src) + row('three', 'src', src);
    fs.mkdirSync(store(), { recursive: true });
    fs.writeFileSync(path.join(store(), `${mod.today()}.jsonl`), before);
    assert.deepStrictEqual(lines(), ['mono', 'src']);
    stop('two', src);
    assert.ok(fs.readFileSync(ledger(), 'utf8').startsWith(before));
    assert.deepStrictEqual(lines(), ['mono', 'src']);
    assert.match(card(), /\[mono\] \n {6}- older one\n {6}- the work of session two\n {2}• \[src\] older three\n/);
  });
});

it('a ledger that is a named pipe is not opened', { skip: process.platform === 'win32' }, () => {
  fs.mkdirSync(store(), { recursive: true });
  for (const day of [mod.today(), mod.shiftDate(mod.today(), -1)]) execFileSync('mkfifo', [path.join(store(), `${day}.jsonl`)]);
  assert.match(card(), /no sessions recorded/);
  assert.deepStrictEqual(stop('one', src), {});
  assert.deepStrictEqual(hook(src, { hook_event_name: 'SessionStart', source: 'startup' }), {});
});
