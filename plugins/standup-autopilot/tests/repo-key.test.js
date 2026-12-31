#!/usr/bin/env node
/**
 * One repo is one entry on the standup, wherever in it a session ended. How the repo of a
 * folder is found is tested with context-hogs, which has the same code.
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

const SCRIPT = path.join(__dirname, '../standup-autopilot.js');
const NO_TIME_LIMITS = require.resolve('../../../tests/no-time-limits.js');
const DAY = '2026-12-24';

let dir;
let home;
let mono;
let src;

const file = (name, text = 'x') => {
  const full = path.join(dir, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
};
const repo = (name) => path.dirname(path.dirname(file(`${name}/.git/HEAD`, 'ref: refs/heads/main\n')));

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-su-repo-key-')));
  home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'standup'), { recursive: true });
  mono = repo('work/mono');
  src = path.dirname(file('work/mono/src/a.js'));
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args, input = '', extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
  const r = spawnSync(process.execPath, ['--require', NO_TIME_LIMITS, SCRIPT, ...args], { env, input, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const stop = (id, start, cwd, task = `the work of session ${id}`, event = 'Stop') => {
  const transcript_path = file(`${id}.jsonl`, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: task }] } }) + '\n');
  run([], JSON.stringify({ hook_event_name: event, session_id: id, cwd, transcript_path }), { CLAUDE_PROJECT_DIR: start });
};
const ledger = (date) => path.join(home, '.claude', 'standup', `${date}.jsonl`);
const lastRow = () => {
  const [name] = fs.readdirSync(path.dirname(ledger(DAY))).filter((f) => f.endsWith('.jsonl'));
  return JSON.parse(fs.readFileSync(path.join(path.dirname(ledger(DAY)), name), 'utf8').trim().split('\n').pop());
};
const entries = (card) => [...card.matchAll(/^ {2}• \[(.*?)\]/gm)].map((m) => m[1]);
/** Rows as 1.0.6 and earlier wrote them: the folder the session ended in is the repo. */
const oldRows = (...rows) => fs.writeFileSync(ledger(DAY), rows.map(([session_id, cwd, more]) => JSON.stringify({
  session_id, cwd, repo: path.basename(cwd), branch: '', diffstat: '', task: `task ${session_id}`, tests: [], prs: [], blockers: [], reason: '', updated_at: `${DAY}T10:00:00.000Z`, ...more,
}) + '\n').join(''));

describe('a session that moves inside its repo', () => {
  it('is recorded under the repo, and shares its entry with the other sessions there', () => {
    stop('one', mono, src);
    assert.deepStrictEqual([lastRow().repo, lastRow().root, lastRow().cwd], ['mono', mono, src]);
    stop('two', src, src, undefined, 'SessionEnd');
    stop('three', mono, mono);
    const card = run(['--render']);
    assert.deepStrictEqual(entries(card), ['mono'], card);
    for (const id of ['one', 'two', 'three']) assert.ok(card.includes(`- the work of session ${id}`), card);
  });

  it('outside git counts for the folder it started in, with that folder\'s branch', () => {
    const elsewhere = path.dirname(file('elsewhere/x'));
    stop('one', path.join(dir, 'work'), path.dirname(file('work/notes/n.md')));
    assert.strictEqual(lastRow().repo, 'work');
    const app = path.join(dir, 'app');
    fs.mkdirSync(app);
    execFileSync('git', ['init', '-q', '-b', 'feat'], { cwd: app });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'i'], { cwd: app });
    stop('two', app, elsewhere);
    assert.deepStrictEqual([lastRow().repo, lastRow().branch], ['app', 'feat']);
  });

  it('two repos with one folder name are two entries that can be told apart', () => {
    const [a, b, c] = [repo('work/api'), repo('oss/api'), repo('old/oss/api')];
    stop('a', a, a);
    stop('b', b, b);
    assert.deepStrictEqual(entries(run(['--render'])), ['work/api', 'oss/api']);
    stop('c', c, c);
    stop('m', mono, src);
    const names = entries(run(['--render']));
    assert.deepStrictEqual([names[0], names[2], names[3]], ['work/api', 'old/oss/api', 'mono']);
    assert.match(names[1], /[^/]+\/oss\/api$/);
    assert.ok(run(['--render', '--slack']).includes('• [work/api] the work of session a'));
  });
});

describe('ledgers of 1.0.6 and earlier', () => {
  it('a repo split over its folders is one entry, and no session is lost or counted twice', () => {
    fs.mkdirSync(path.join(mono, '.claude', 'worktrees', 'w'), { recursive: true });
    oldRows(
      ['1', mono, { prs: ['#1'], tests: [{ command: 'npm test', passed: 3, failed: 0 }] }],
      ['2', src, { tests: [{ command: 'npm test', passed: 2, failed: 0 }], blockers: ['error: no disk'] }],
      ['3', path.join(mono, '.claude', 'worktrees', 'w', 'gone')], // the folder is not there any more
      ['2', src, { task: 'task 2, later', tests: [{ command: 'npm test', passed: 4, failed: 0 }], blockers: ['error: no disk'] }],
    );
    const before = fs.readFileSync(ledger(DAY), 'utf8');
    const card = run(['--render', DAY]);
    assert.deepStrictEqual(entries(card), ['mono'], card);
    assert.match(card, /PR #1: tests 7\/7/);
    assert.match(card, /- task 1\n {6}- task 3\n {6}- task 2, later\n/);
    assert.match(card, /⚠ \[mono\] error: no disk/);
    assert.strictEqual(fs.readFileSync(ledger(DAY), 'utf8'), before);
  });

  it('a session that goes on after the update is still one session', () => {
    stop('one', mono, mono);
    const [name] = fs.readdirSync(path.dirname(ledger(DAY))).filter((f) => f.endsWith('.jsonl'));
    const today = path.join(path.dirname(ledger(DAY)), name);
    const { root, ...old } = lastRow();
    fs.writeFileSync(today, JSON.stringify({ ...old, repo: 'src', cwd: src, task: 'before the update' }) + '\n');
    stop('one', mono, src, 'after the update');
    const card = run(['--render']);
    assert.match(card, /• \[mono\] after the update\n/);
    assert.doesNotMatch(card, /before the update/);
  });

  it('a folder that is gone or in no repo keeps the name it was recorded under', () => {
    oldRows(['1', path.join(dir, 'gone', 'shop')], ['2', path.join(dir, 'gone', 'blog')], ['3', src, { cwd: '', repo: 'nowhere' }], ['4', src, { cwd: 7, repo: 'seven' }]);
    assert.deepStrictEqual(entries(run(['--render', DAY])), ['shop', 'blog', 'nowhere', 'seven']);
  });
});
