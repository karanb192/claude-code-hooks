#!/usr/bin/env node
/**
 * One repo has one registry, wherever in it Claude is working. How the repo of a folder
 * is found is tested with context-hogs, which has the same code.
 *
 * Run: node tests/run.js plugins/dead-end-registry/tests/repo-key.test.js
 */
require('../../../tests/isolate.js');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { registryFileFor, extractDeadEnds } = require('../dead-end-registry.js');

const SCRIPT = path.join(__dirname, '../dead-end-registry.js');
const NO_TIME_LIMITS = require.resolve('../../../tests/no-time-limits.js');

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

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-de-repo-key-')));
  home = path.join(dir, 'home');
  fs.mkdirSync(home);
  mono = path.join(dir, 'work', 'mono');
  src = path.join(mono, 'src');
  file('work/mono/.git/HEAD', 'ref: refs/heads/main\n');
  file('work/mono/src/a.js');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args, cwd, input, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
  const r = spawnSync(process.execPath, ['--require', NO_TIME_LIMITS, SCRIPT, ...args], { cwd, env, input, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const hook = (start, cwd, payload) => JSON.parse(run([], cwd, JSON.stringify({ session_id: 's1', cwd, ...payload }), { CLAUDE_PROJECT_DIR: start }));
const render = (cwd, extra) => run(['--render'], cwd, '', extra);

const QUEUE = 'I tried a worker pool for the queue parser and it deadlocked, so I reverted to the sequential loop';
const CACHE = 'We abandoned the redis session cache because eviction lost carts';
const CODE = 'const pool = new WorkerPool(4);\npool.onMessage(handleParsed);\nawait pool.parse(queueFile);\nreturn pool.results();';
const messages = (...texts) => texts.map((content) => ({ type: 'user', message: { role: 'user', content } }));
// The messages in between keep one dead end out of the context of the next.
const transcript = (...texts) => file('t.jsonl', messages(...texts.flatMap((t) => [t, 'next', 'next', 'next'])).map((m) => JSON.stringify(m)).join('\n') + '\n');
const mine = (start, cwd, texts, event = 'Stop') => hook(start, cwd, { hook_event_name: event, transcript_path: transcript(...texts) });
const prompt = (start, cwd, text = 'Speed up the queue parser with a worker pool') => {
  const out = hook(start, cwd, { hook_event_name: 'UserPromptSubmit', prompt: text });
  return out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : '';
};
const edit = (start, cwd) => {
  const out = hook(start, cwd, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(mono, 'x.js'), new_string: CODE } });
  return out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision : undefined;
};

const store = () => path.join(home, '.claude', 'dead-end-registry');
const registries = () => (fs.existsSync(store()) ? fs.readdirSync(store()).sort() : []);
const nameFor = (folder) => path.basename(registryFileFor(folder));
const text = (folder) => fs.readFileSync(path.join(store(), nameFor(folder)), 'utf8');
/** Dead ends as 1.0.3 and earlier stored them: in a file for the folder Claude was in. */
const oldEntries = (folder, texts, { daysAgo = 3, code } = {}) => {
  const ts = new Date(Date.now() - daysAgo * 86400000);
  const full = path.join(store(), nameFor(folder));
  fs.mkdirSync(store(), { recursive: true });
  fs.appendFileSync(full, texts.map((t) => {
    const [c] = extractDeadEnds(messages(t));
    return JSON.stringify({
      id: `${daysAgo}-${c.fingerprint.length}`, date: ts.toISOString().slice(0, 10), ts: ts.toISOString(), summary: c.summary, reason: c.reason, signal: c.signal,
      keywords: c.keywords, fingerprint: c.fingerprint, code, tokens: 100000, usd: 0.9, session_id: 'old', source_event: 'Stop',
    }) + '\n';
  }).join(''));
  fs.utimesSync(full, ts, ts);
};

describe('a session that moves inside its repo', () => {
  it('keeps one registry: a dead end mined in a subfolder warns everywhere in the repo', () => {
    mine(mono, src, [QUEUE]);
    assert.deepStrictEqual(registries(), [nameFor(mono)]);
    for (const at of [mono, src]) {
      assert.match(prompt(mono, at), /DEAD END.*worker pool/, at);
      assert.match(render(at), /1 recorded dead end for this repo/, at);
    }
    mine(mono, mono, [QUEUE, CACHE], 'PreCompact');
    mine(src, src, [QUEUE, CACHE], 'SubagentStop');
    assert.deepStrictEqual(registries(), [nameFor(mono)]);
    assert.match(render(mono), /2 recorded dead ends/);
  });

  it('another repo has its own, also with the same folder name', () => {
    file('oss/mono/.git/HEAD', 'ref: refs/heads/main\n');
    const other = path.join(dir, 'oss', 'mono');
    mine(mono, src, [QUEUE]);
    assert.strictEqual(prompt(other, other), '');
    assert.strictEqual(prompt(mono, other), '', 'the session moved to the other repo');
    assert.match(render(other), /No dead ends recorded yet/);
  });

  it('outside git the folder the session started in counts', () => {
    const sub = path.join(dir, 'plain', 'sub');
    fs.mkdirSync(sub, { recursive: true });
    mine(path.dirname(sub), sub, [QUEUE]);
    assert.deepStrictEqual(registries(), [nameFor(path.dirname(sub))]);
    assert.match(prompt(path.dirname(sub), path.dirname(sub)), /DEAD END/);
    assert.match(render(sub), /No dead ends recorded yet/);
    file('home/.claude/projects/-plain/s1.jsonl', JSON.stringify({ type: 'user', cwd: path.dirname(sub) }) + '\n');
    assert.match(render(sub, { CLAUDE_CODE_SESSION_ID: 's1' }), /1 recorded dead end/);
  });
});

describe('registries of 1.0.3 and earlier', () => {
  it('in a subfolder: they warn, ask and are listed from the whole repo at once', () => {
    oldEntries(src, [QUEUE], { code: CODE });
    const before = text(src);
    for (const at of [mono, src]) {
      assert.match(prompt(mono, at), /DEAD END.*worker pool/, at);
      assert.strictEqual(edit(mono, at), 'ask', at);
      assert.match(render(at), /1 recorded dead end /, at);
    }
    assert.deepStrictEqual(registries(), [nameFor(src)], 'reading writes nothing');
    mine(mono, mono, [QUEUE, CACHE]);
    assert.strictEqual(text(src), before);
    assert.strictEqual(text(mono).trim().split('\n').length, 1, 'only the new one is stored');
    assert.match(render(mono), /2 recorded dead ends/);
  });

  it('one session mined into two folders: its dead end is listed, and paid for, once', () => {
    oldEntries(mono, [QUEUE], { daysAgo: 5 });
    oldEntries(src, [QUEUE, CACHE], { daysAgo: 4 });
    const card = render(mono);
    assert.match(card, /2 recorded dead ends/);
    assert.match(card, /~\$1\.80 in tokens\./);
    const first = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    assert.ok(card.includes(`tried ${first}`), 'the day it was first recorded');
    assert.strictEqual(render(src), card);
    assert.strictEqual(prompt(mono, mono).match(/DEAD END\b.*%/g).length, 1);
  });

  it('expired ones stay expired', () => {
    oldEntries(src, [QUEUE], { daysAgo: 61 });
    assert.strictEqual(prompt(mono, mono), '');
    oldEntries(src, [CACHE], { daysAgo: 2 });
    assert.match(render(mono), /1 recorded dead end /);
  });

  it('of other repos, also of one inside this one, are left out', () => {
    file('work/mono/vendor/lib/.git/HEAD', 'ref: refs/heads/main\n');
    const inner = path.join(mono, 'vendor', 'lib');
    oldEntries(inner, [QUEUE]);
    oldEntries(path.join(dir, 'elsewhere'), [QUEUE]);
    assert.strictEqual(prompt(mono, mono), '');
    assert.match(prompt(mono, inner), /DEAD END/);
  });
});
