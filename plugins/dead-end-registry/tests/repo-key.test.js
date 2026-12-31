#!/usr/bin/env node
/**
 * One repo has one registry, wherever in it Claude is.
 *
 * Run: node tests/run.js plugins/dead-end-registry/tests/repo-key.test.js
 */
require('../../../tests/isolate.js');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { registryFileFor, locate, extractDeadEnds } = require('../dead-end-registry.js');

const SCRIPT = path.join(__dirname, '../dead-end-registry.js');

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

const QUEUE = 'I tried a worker pool for the queue parser and it deadlocked, so I reverted to the sequential loop';
const CACHE = 'We abandoned the redis session cache because eviction lost carts';
const CODE = 'const pool = new WorkerPool(4);\npool.onMessage(handleParsed);\nawait pool.parse(queueFile);\nreturn pool.results();';
const message = (content) => ({ type: 'user', message: { role: 'user', content } });
// the messages in between keep one dead end out of the context of the next
const mine = (cwd, texts, { event = 'Stop', code } = {}) => hook(cwd, {
  hook_event_name: event,
  transcript_path: put('t.jsonl', [
    ...(code ? [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { new_string: code } }] } }] : []),
    ...texts.flatMap((t) => [t, 'next', 'next', 'next']).map(message),
  ].map((m) => JSON.stringify(m) + '\n').join('')),
});
const warning = (cwd) => {
  const out = hook(cwd, { hook_event_name: 'UserPromptSubmit', prompt: 'Speed up the queue parser with a worker pool' });
  return out.hookSpecificOutput ? out.hookSpecificOutput.additionalContext : '';
};
const edit = (cwd, code = CODE) => {
  const out = hook(cwd, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'x.js'), new_string: code } });
  return out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision : 'none';
};
const count = (cwd) => Number((/^(\d+) recorded dead end/m.exec(run(['--render'], cwd)) || [0, 0])[1]);

const store = () => path.join(home, '.claude', 'dead-end-registry');
const fileOf = (at) => path.join(store(), path.basename(registryFileFor(at)));
const kept = () => (fs.existsSync(store()) ? fs.readdirSync(store()).sort() : []);
const names = (...folders) => folders.map((at) => path.basename(fileOf(at))).sort();
/** A dead end as 1.0.3 stored it: in the registry of the folder Claude was in. */
const older = (at, text, { daysAgo = 3, ...more } = {}) => {
  const ts = new Date(Date.now() - daysAgo * 86400000).toISOString();
  const [{ summary, reason, signal, keywords, fingerprint }] = extractDeadEnds([message(text)]);
  fs.mkdirSync(store(), { recursive: true });
  fs.appendFileSync(fileOf(at), JSON.stringify({ id: `${daysAgo}`, date: ts.slice(0, 10), ts, summary, reason, signal, keywords, fingerprint, tokens: 100000, usd: 0.9, session_id: 'old', source_event: 'Stop', ...more }) + '\n');
  return fs.readFileSync(fileOf(at), 'utf8');
};

describe('new records', () => {
  it('a dead end mined in a subfolder warns and is listed in the whole repo', () => {
    mine(src, [QUEUE]);
    mine(mono, [QUEUE, CACHE], { event: 'PreCompact' });
    mine(src, [QUEUE, CACHE], { event: 'SubagentStop' });
    assert.deepStrictEqual(kept(), names(mono));
    for (const at of [mono, src]) {
      assert.match(warning(at), /DEAD END.*worker pool/);
      assert.strictEqual(count(at), 2);
    }
  });

  it('a folder in no repo, a linked worktree, a submodule and a nested repo have their own', () => {
    put('tree/.git', 'gitdir: ../mono/.git/worktrees/tree\n');
    put('mono/vendor/lib/.git', 'gitdir: ../../.git/modules/lib\n');
    put('mono/inner/.git/HEAD');
    const own = [folder('plain'), folder('tree'), path.join(mono, 'vendor', 'lib'), path.join(mono, 'inner')];
    for (const at of own) {
      assert.strictEqual(warning(at), '', at);
      mine(at, [QUEUE]);
      assert.match(warning(at), /DEAD END/, at);
    }
    assert.deepStrictEqual(kept(), names(...own));
    assert.strictEqual(warning(mono), '');
    assert.match(warning(folder('tree/deep')), /DEAD END/);
    assert.strictEqual(warning(folder('plain/sub')), '', 'outside git each folder is its own, as before');
  });
});

describe('one dead end from two folders of a repo', () => {
  const OTHER = 'const a = one();\nconst b = two();\nconst c = three();';
  for (const [name, first, second] of [['only the later has', undefined, CODE], ['only the earlier has', CODE, undefined], ['each has its own', OTHER, CODE]]) {
    it(`the code that ${name} asks everywhere, and the dead end counts once`, () => {
      for (const [one, two] of [[mono, src], [src, mono]]) {
        fs.rmSync(store(), { recursive: true, force: true });
        mine(one, [QUEUE], { code: first });
        mine(two, [QUEUE], { code: second });
        for (const at of [mono, src, folder('mono/docs')]) {
          for (const code of [first, second].filter(Boolean)) assert.strictEqual(edit(at, code), 'ask', at);
          assert.strictEqual(count(at), 1);
          assert.strictEqual(warning(at).match(/DEAD END \[/g).length, 1);
        }
        const before = fs.readFileSync(fileOf(mono), 'utf8');
        for (const at of [one, two, folder('mono/docs')]) mine(at, [QUEUE], { code: second });
        assert.strictEqual(fs.readFileSync(fileOf(mono), 'utf8'), before, 'nothing new, nothing stored');
      }
    });
  }

  it('from one folder the first is kept, as before', () => {
    mine(mono, [QUEUE]);
    mine(mono, [QUEUE], { code: CODE });
    assert.strictEqual(edit(mono), 'none');
  });
});

describe('which folder a registry is for', () => {
  it('slashes that change nothing make no other registry', () => {
    mine(`${mono}${path.sep}`, [QUEUE]);
    mine(`${mono}${path.sep}${path.sep}src${path.sep}`, [QUEUE, CACHE]);
    assert.deepStrictEqual(kept(), names(mono));
    assert.strictEqual(count(mono), 2);
    const plain = folder('plain');
    assert.strictEqual(locate(`${plain}${path.sep}`).top, plain);
  });

  it('one folder has one registry however its path is written', { skip: process.platform === 'win32' }, () => {
    folder('other/app');
    for (const at of sameFolders()) {
      fs.rmSync(store(), { recursive: true, force: true });
      mine(at, [QUEUE]);
      assert.deepStrictEqual(kept(), names(mono), at);
      assert.strictEqual(JSON.parse(fs.readFileSync(fileOf(mono), 'utf8')).folder, 'src', at);
      assert.match(warning(at), /DEAD END/, at);
    }
  });

  it('a repo that the written path only passes through is not warned', { skip: process.platform === 'win32' }, () => {
    const app = folder('other/app');
    const written = `${mono}/../other/app`;
    mine(written, [QUEUE], { code: CODE });
    assert.deepStrictEqual([warning(mono), edit(mono)], ['', 'none']);
    assert.strictEqual(edit(written), 'ask');
    fs.symlinkSync(app, path.join(mono, 'link'));
    mine(path.join(mono, 'link'), [QUEUE], { code: CODE });
    assert.deepStrictEqual([warning(mono), edit(mono)], ['', 'none']);
  });

  it('a folder whose name ends in a space is another folder', { skip: process.platform === 'win32' }, () => {
    put('mono /.git/HEAD');
    const spaced = folder('mono /lib');
    mine(spaced, [QUEUE]);
    assert.match(warning(spaced), /DEAD END/);
    assert.match(warning(`${mono} `), /DEAD END/);
    assert.deepStrictEqual([warning(mono), warning(folder('mono/lib'))], ['', '']);
    // 1.0.3 had one registry for both names: it is that of the folder without the space
    older(mono, CACHE);
    assert.deepStrictEqual([count(mono), count(`${mono} `)], [1, 1]);
    fs.rmSync(mono, { recursive: true });
    assert.strictEqual(count(`${mono} `), 2);
  });
});

describe('after an update from 1.0.3', () => {
  it('the top has what it had, a subfolder also what was kept for it', () => {
    const before = older(src, QUEUE, { code: CODE });
    older(mono, CACHE);
    assert.deepStrictEqual([warning(mono), edit(mono), count(mono)], ['', 'none', 1]);
    assert.match(warning(src), /DEAD END.*worker pool/);
    assert.deepStrictEqual([edit(src), count(src)], ['ask', 2]);
    mine(src, [QUEUE]);
    assert.strictEqual(fs.readFileSync(fileOf(src), 'utf8'), before);
    assert.match(warning(mono), /DEAD END/);
    assert.deepStrictEqual([count(mono), count(src)], [2, 2]);
  });

  it('a dead end in both registries is listed, warned about and paid for once', () => {
    older(mono, QUEUE, { daysAgo: 5 });
    older(src, QUEUE, { daysAgo: 4 });
    older(src, CACHE, { daysAgo: 4 });
    const shown = run(['--render'], src);
    assert.match(shown, /^2 recorded dead ends/m);
    assert.match(shown, /~\$1\.80 in tokens\./);
    assert.ok(shown.includes(`tried ${new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10)}`), shown);
    assert.strictEqual(warning(src).match(/DEAD END \[/g).length, 1);
  });

  for (const [where, first, second] of [['the later', {}, { code: CODE }], ['the earlier', { code: CODE }, {}], ['each', { code: 'const a = one();\nconst b = two();\nconst c = three();' }, { code: CODE }]]) {
    it(`the code that only ${where} copy has still asks`, () => {
      older(mono, QUEUE, { daysAgo: 5, ...first });
      older(src, QUEUE, { daysAgo: 4, ...second });
      assert.strictEqual(edit(src), 'ask');
      if (first.code) assert.strictEqual(edit(src, first.code), 'ask');
    });
  }

  it('the words that only one copy has still warn', () => {
    older(mono, QUEUE, { keywords: ['worker', 'pool', 'other', 'words', 'that', 'share', 'nothing', 'more'] });
    older(src, QUEUE);
    assert.match(warning(src), /DEAD END/);
  });
});

it('a registry that is a named pipe is not opened', { skip: process.platform === 'win32' }, () => {
  older(src, QUEUE);
  execFileSync('mkfifo', [fileOf(mono)]);
  assert.deepStrictEqual([warning(mono), edit(mono), count(mono)], ['', 'none', 0]);
  assert.match(warning(src), /DEAD END/);
  assert.deepStrictEqual(mine(src, [CACHE]), {});
});
