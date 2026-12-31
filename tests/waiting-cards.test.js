#!/usr/bin/env node
/**
 * A session that ends leaves a waiting card; the next SessionStart in the same
 * project shows it. Each plugin installs on its own, so the block between the `>>> waiting-cards` and
 * `<<< waiting-cards` markers is copied, not shared at run time: this file pins
 * the copies and runs every plugin that has one through its real hook. To add a
 * plugin, copy the block and add an entry to PLUGINS.
 *
 * Run: node --test tests/waiting-cards.test.js
 */

require('./isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const script = (name) => path.join(ROOT, 'plugins', name, `${name}.js`);

const homes = [];
after(() => { for (const h of homes) fs.rmSync(h, { recursive: true, force: true }); });

function world() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-cards-'));
  homes.push(home);
  const project = path.join(home, 'shop');
  fs.mkdirSync(path.join(project, 'api'), { recursive: true });
  return { home, project };
}

const PRELOAD = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cch-faults-')), 'faults.js');
homes.push(path.dirname(PRELOAD));
fs.writeFileSync(PRELOAD, `
const fs = require('fs');
const [kind, part, flag] = JSON.parse(process.env.TEST_FAULT);
const hit = (p) => typeof p === 'string' && p.includes(part);
if (kind === 'unreadable') { // a read error that is gone the next time
  const fail = () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); };
  const { readFileSync, openSync } = fs;
  fs.readFileSync = (p, ...a) => (hit(p) ? fail() : readFileSync(p, ...a));
  fs.openSync = (p, ...a) => (hit(p) ? fail() : openSync(p, ...a));
}
if (kind.startsWith('pause-after-')) { // hold the hook at this point until the test lets go
  const call = { 'pause-after-read': 'readFileSync', 'pause-after-rename': 'renameSync' }[kind];
  const real = fs[call];
  fs[call] = (p, ...a) => {
    const result = real(p, ...a);
    if (hit(p) && !fs.existsSync(flag)) {
      fs.writeFileSync(flag, '');
      while (!fs.existsSync(flag + '.go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return result;
  };
}
if (kind === 'append-fails') {
  const { appendFileSync } = fs;
  fs.appendFileSync = (p, ...a) => { if (hit(p)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return appendFileSync(p, ...a); };
}
if (kind === 'answer-not-written') process.stdout.write = (text, done) => { if (typeof done === 'function') done(new Error('EPIPE')); return false; };
if (kind === 'killed-at-print') process.stdout.write = console.log = () => process.kill(process.pid, 'SIGKILL');
`);
const fault = (...what) => ({ NODE_OPTIONS: `--require ${PRELOAD}`, TEST_FAULT: JSON.stringify(what) });

function hook(name, { home, project }, payload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script(name)], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ATTENDED: '1', ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      try { resolve({ code, output: out ? JSON.parse(out) : null }); } catch { reject(new Error(`not JSON: ${out}`)); }
    });
    child.stdin.end(JSON.stringify({ cwd: project, ...payload }));
  });
}

let calls = 0;
/** One read of a file of its own, so a card's totals say which reads it holds. */
const read = (name, w, session_id, extra, env) => {
  const n = ++calls;
  return hook(name, w, {
    hook_event_name: 'PostToolUse', session_id, tool_name: 'Read', tool_use_id: `t-${n}`,
    tool_input: { file_path: path.join((extra && extra.cwd) || w.project, `f${n}.js`) }, tool_response: 'x'.repeat(4000), ...extra,
  }, env);
};
const stop = (name, w, session_id) => hook(name, w, { hook_event_name: 'Stop', session_id });
const end = (name, w, session_id, extra, env) => hook(name, w, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', session_id, ...extra }, env);
const start = (name, w, source = 'startup', env, session_id = 'later') => hook(name, w, { hook_event_name: 'SessionStart', source, session_id }, env);
/** Resolves once the paused hook has reached its pause, or has ended without one. */
const paused = async (run, flag) => {
  let over = false;
  run.finally(() => { over = true; }).catch(() => {});
  while (!over && !fs.existsSync(flag)) await new Promise((r) => setTimeout(r, 20));
};
const textOf = (r) => (r.output && r.output.systemMessage) || '';
const HEADLESS = { CLAUDE_CODE_SESSION_ATTENDED: '0' };

const seedContextHogs = ({ home, project }) => {
  const dir = path.join(home, '.claude', 'context-hogs', require(script('context-hogs')).repoKey(project));
  fs.mkdirSync(dir, { recursive: true });
  // a ledger row as 1.0.6 writes it
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', path: 'old.js', tool: 'Read', bytes: 8000, tokens: 2000, images: 0, session_id: 'seed' }) + '\n');
};
const seedNerfReceipts = ({ home }) => {
  const dir = path.join(home, '.claude', 'nerf-receipts');
  fs.mkdirSync(dir, { recursive: true });
  // the ledger as 1.0.5 writes it: a trend needs six sessions
  const row = { ts: '2026-12-01T00:00:00.000Z', counting: 2, model: 'claude-x', cc_version: '2.1.0', tool_calls: 10, tool_failures: 1, failure_rate: 0.1, edit_churn: 0, stop_events: 1, total_tokens: 1000, prompts: 1, tokens_per_task: 1000 };
  fs.writeFileSync(path.join(dir, 'sessions.jsonl'), Array.from({ length: 6 }, (_, i) => JSON.stringify({ ...row, session_id: `seed-${i}` }) + '\n').join(''));
};

/**
 * `total` is the number on the card that grows by one with every session that reads
 * once; `seeded` is what it starts from. The seeded context-hogs row does not say which
 * folder it is from, so no card counts it.
 */
const PLUGINS = {
  'context-hogs': { shows: 'most expensive files', ledger: 'ledger.jsonl', seed: seedContextHogs, seeded: 0, total: /(\d+) reads ·/ },
  'nerf-receipts': { shows: 'NERF RECEIPTS', ledger: 'sessions.jsonl', seed: seedNerfReceipts, seeded: 6, total: /sessions recorded: (\d+)/ },
};
const NAMES = Object.keys(PLUGINS);
const count = (text, part) => text.split(part).length - 1;

const block = (name) => {
  const s = fs.readFileSync(script(name), 'utf8');
  const a = s.indexOf('// >>> waiting-cards');
  const b = s.indexOf('// <<< waiting-cards');
  assert.ok(a >= 0 && b > a, `${name}: waiting-cards markers missing`);
  return s.slice(a, b);
};

it('every plugin that carries the block is listed here, with the same bytes', () => {
  const carriers = fs.readdirSync(path.join(ROOT, 'plugins'))
    .filter((n) => fs.existsSync(script(n)) && fs.readFileSync(script(n), 'utf8').includes('>>> waiting-cards'));
  assert.deepStrictEqual(carriers.sort(), [...NAMES].sort());
  for (const n of NAMES) assert.strictEqual(block(n), block(NAMES[0]), `${n} drifted from ${NAMES[0]}; copy the block over`);
});

for (const name of NAMES) {
  const { shows, ledger, seed, seeded, total } = PLUGINS[name];
  const ready = () => { const w = world(); seed(w); return w; };
  const totalOn = (text) => Number((total.exec(text) || [])[1]);
  const session = async (w, id, env) => { await read(name, w, id, {}, env); await end(name, w, id, {}, env); };
  const waitingDir = (w) => {
    const base = path.join(w.home, '.claude', name);
    const [dir] = fs.readdirSync(base, { recursive: true }).filter((f) => path.basename(f) === 'waiting-cards');
    return path.join(base, dir);
  };

  describe(`${name}: a session leaves a card and the next one shows it`, () => {
    it('is shown once, to the person only, and says which session it is from and when that ended', async () => {
      const w = ready();
      await read(name, w, 'one');
      assert.deepStrictEqual((await end(name, w, 'one')).output, {});
      const { output } = await start(name, w);
      assert.deepStrictEqual(Object.keys(output), ['systemMessage'], 'no field that reaches the model');
      assert.match(output.systemMessage, new RegExp(`^${name}: card from session one in shop, ended \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\n`));
      assert.ok(output.systemMessage.includes(shows));
      assert.strictEqual(totalOn(output.systemMessage), seeded + 1, 'what the version before recorded is counted once, where it can be told whose it is');
      assert.deepStrictEqual((await start(name, w)).output, {}, 'the second start has nothing left to show');
      assert.deepStrictEqual(fs.readdirSync(waitingDir(w)), []);
    });

    for (const source of ['clear', 'resume']) {
      it(`is shown after ${source}`, async () => {
        const w = ready();
        await read(name, w, 'one');
        await end(name, w, 'one', { reason: source });
        assert.ok(textOf(await start(name, w, source)).includes('session one'));
      });
    }

    it('stays waiting through a compaction, a fork and a headless start', async () => {
      const w = ready();
      await session(w, 'one');
      for (const args of [['compact'], ['fork'], ['startup', HEADLESS],
        ['startup', { CLAUDE_CODE_SESSION_ATTENDED: '', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]]) {
        assert.deepStrictEqual((await start(name, w, ...args)).output, {}, args.join(' '));
      }
      // an interactive session started from inside a headless one inherits its entry point
      assert.ok(textOf(await start(name, w, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).includes('session one'));
    });
  });

  describe(`${name}: only its own files`, () => {
    it('leaves every other file in the waiting folder as it is', async () => {
      const w = ready();
      await session(w, 'one');
      const dir = waitingDir(w);
      const [mine] = fs.readdirSync(dir);
      const card = fs.readFileSync(path.join(dir, mine), 'utf8');
      const id = (c) => `waiting-card-1700000000000-${c.repeat(32)}.json`;
      const others = {
        'notes.json': '{"mine":true}',
        '0.json': JSON.stringify({ card: 'x', session_id: 'x' }),
        [id('a')]: card.slice(0, -9), // cut off
        [id('b')]: card, // the id inside is another one
        [id('c')]: JSON.stringify({ ...JSON.parse(card), id: 'c'.repeat(32), plugin: 'another-plugin' }),
        [`${id('d')}.tmp`]: card,
      };
      for (const [n, text] of Object.entries(others)) fs.writeFileSync(path.join(dir, n), text);
      fs.mkdirSync(path.join(dir, id('e')));
      const target = path.join(w.home, 'target.json');
      fs.writeFileSync(target, JSON.stringify({ ...JSON.parse(card), id: 'f'.repeat(32) }));
      fs.symlinkSync(target, path.join(dir, id('f')));
      const before = fs.readdirSync(dir).filter((n) => n !== mine).sort();

      const text = textOf(await start(name, w));
      assert.strictEqual(count(text, 'session one'), 1);
      assert.strictEqual(count(text, ', ended '), 1, 'and none of them is shown');
      for (let i = 0; i < 22; i++) fs.writeFileSync(path.join(dir, `extra-${i}.json`), '{}');
      await session(w, 'two'); // the limit on waiting cards counts own cards only
      const after = fs.readdirSync(dir);
      for (const n of before) assert.ok(after.includes(n), `${n} is still there`);
      assert.strictEqual(after.filter((n) => n.startsWith('extra-')).length, 22);
      for (const [n, was] of Object.entries(others)) assert.strictEqual(fs.readFileSync(path.join(dir, n), 'utf8'), was);
      assert.ok(fs.lstatSync(path.join(dir, id('f'))).isSymbolicLink() && fs.existsSync(target));
    });

    it('neither reads nor writes through a waiting folder that is a link', async () => {
      const w = ready();
      await session(w, 'one');
      const dir = waitingDir(w);
      const elsewhere = path.join(w.home, 'elsewhere');
      fs.renameSync(dir, elsewhere);
      fs.symlinkSync(elsewhere, dir);
      const before = fs.readdirSync(elsewhere);
      assert.deepStrictEqual((await start(name, w)).output, {});
      await session(w, 'two');
      assert.deepStrictEqual(fs.readdirSync(elsewhere), before);
    });

    it('ends quietly when the folder cannot be made', async () => {
      const w = ready();
      await session(w, 'one');
      const dir = waitingDir(w);
      fs.rmSync(dir, { recursive: true });
      fs.writeFileSync(dir, 'a file where the folder should be');
      await read(name, w, 'two');
      const r = await end(name, w, 'two');
      assert.deepStrictEqual([r.code, r.output], [0, {}]);
      assert.deepStrictEqual((await start(name, w)).output, {});
      assert.strictEqual(fs.readFileSync(dir, 'utf8'), 'a file where the folder should be');
    });
  });

  describe(`${name}: the totals are those of the ledger when shown`, () => {
    it('when an older view of the ledger is finished last', async () => {
      const w = ready();
      const flag = path.join(w.home, 'flag');
      await read(name, w, 'slow');
      await read(name, w, 'quick');
      const slow = end(name, w, 'slow', {}, fault('pause-after-read', ledger, flag));
      await paused(slow, flag);
      if (name === 'context-hogs') await read(name, w, 'quick');
      await end(name, w, 'quick');
      fs.writeFileSync(`${flag}.go`, '');
      await slow;
      const text = textOf(await start(name, w));
      assert.strictEqual(totalOn(text), seeded + (name === 'context-hogs' ? 3 : 2));
      assert.ok(text.includes('session slow') && text.includes('session quick'));
    });

    it('when two sessions end at the same moment', async () => {
      const w = ready();
      await Promise.all(['one', 'two'].map((id) => read(name, w, id)));
      await Promise.all(['one', 'two'].map((id) => end(name, w, id)));
      const text = textOf(await start(name, w));
      assert.strictEqual(totalOn(text), seeded + 2);
      for (const id of ['one', 'two']) assert.strictEqual(count(text, `session ${id} in shop, ended`), 1);
      assert.strictEqual(count(text, shows), 1, 'the same totals are not printed twice');
    });

    it('when a headless session has added to it since', async () => {
      const w = ready();
      await session(w, 'one');
      await session(w, 'headless', HEADLESS);
      const text = textOf(await start(name, w));
      assert.strictEqual(totalOn(text), seeded + 2);
      assert.ok(!text.includes('session headless'));
    });
  });

  describe(`${name}: one card for what a session did since it started or last ended`, () => {
    it('gives a resumed session a second card only when it did something', async () => {
      const w = ready();
      await session(w, 'one');
      assert.ok(textOf(await start(name, w, 'resume', {}, 'one')).includes('session one'));
      await end(name, w, 'one');
      assert.deepStrictEqual((await start(name, w, 'resume', {}, 'one')).output, {}, 'resumed, nothing read');
      await session(w, 'one');
      const text = textOf(await start(name, w));
      assert.strictEqual(count(text, 'session one'), 1);
      assert.ok(totalOn(text) >= seeded + 2);
    });

    it('gives no card to a session that did nothing, or only ended a turn', async () => {
      const w = ready();
      await end(name, w, 'idle');
      await stop(name, w, 'turn-only');
      await end(name, w, 'turn-only');
      assert.deepStrictEqual((await start(name, w)).output, {});
    });

    it('gives no card to a headless session', async () => {
      const w = ready();
      await session(w, 'one', HEADLESS);
      assert.deepStrictEqual((await start(name, w)).output, {});
    });
  });

  describe(`${name}: shown in its own project`, () => {
    it('wherever in the project the session read and ended', async () => {
      const w = ready();
      const api = path.join(w.project, 'api');
      for (const [readIn, endIn] of [[api, w.project], [w.project, api], [api, api]]) {
        await read(name, w, 'one', { cwd: readIn });
        await end(name, w, 'one', { cwd: endIn });
        const text = textOf(await start(name, w));
        assert.ok(text.includes('session one in shop') && text.includes(shows), `read in ${readIn}, ended in ${endIn}`);
        assert.ok(text.includes(name === 'context-hogs' ? `f${calls}.js` : shows), 'the file it read is on the card');
      }
    });

    it('and not in another one whose old key is the same', async () => {
      const w = ready();
      const [a, b] = ['Aa', 'BB'].map((n) => ({ home: w.home, project: path.join(w.home, n, 'shop') }));
      for (const p of [a, b]) fs.mkdirSync(p.project, { recursive: true });
      const { repoKey } = require(script('context-hogs'));
      assert.strictEqual(repoKey(a.project), repoKey(b.project), 'the premise');
      seed(a);
      await session(a, 'one');
      const aFile = `f${calls}.js`;
      assert.deepStrictEqual((await start(name, b)).output, {});
      await session(b, 'two');
      const inB = textOf(await start(name, b));
      assert.ok(inB.includes('session two') && !inB.includes('session one') && !inB.includes(aFile) && !inB.includes('old.js'));
      assert.ok(textOf(await start(name, a)).includes('session one'), 'the first card is still there for its own project');
    });

    it('and not in another folder put in its place', async () => {
      const w = ready();
      await session(w, 'one');
      const waiting = fs.readdirSync(waitingDir(w));
      fs.renameSync(w.project, `${w.project}-moved`);
      fs.mkdirSync(w.project);
      assert.deepStrictEqual((await start(name, w)).output, {});
      assert.deepStrictEqual(fs.readdirSync(waitingDir(w)), waiting, 'and it is left where it is');
    });

    it('also when the project folder is reached through a link', async () => {
      const w = ready();
      const link = path.join(w.home, 'link');
      fs.symlinkSync(w.project, link);
      await session(w, 'one');
      assert.ok(textOf(await start(name, { home: w.home, project: link })).includes('session one in shop'));
    });
  });

  describe(`${name}: a card is used up only by being shown`, () => {
    for (const [what, part] of [['the card', 'waiting-cards/'], ['the ledger', ledger]]) {
      it(`stays when ${what} cannot be read this time`, async () => {
        const w = ready();
        await session(w, 'one');
        const r = await start(name, w, 'startup', fault('unreadable', part));
        assert.deepStrictEqual([r.code, r.output], [0, {}]);
        assert.ok(textOf(await start(name, w)).includes('session one'));
      });
    }

    it('stays when the hook dies before it has answered', async () => {
      const w = ready();
      await session(w, 'one');
      const dir = waitingDir(w);
      const [card] = fs.readdirSync(dir);
      const text = fs.readFileSync(path.join(dir, card), 'utf8');
      assert.strictEqual((await start(name, w, 'startup', fault('killed-at-print'))).output, null);
      assert.strictEqual(fs.readFileSync(path.join(dir, card), 'utf8'), text);
      // the lock of the killed start expires after ten minutes: make it eleven minutes old
      for (const n of fs.readdirSync(dir).filter((f) => f.endsWith('.lock'))) {
        fs.renameSync(path.join(dir, n), path.join(dir, n.replace(/\d{13}/, String(Date.now() - 11 * 60 * 1000))));
      }
      assert.ok(textOf(await start(name, w)).includes('session one'));
      assert.deepStrictEqual((await start(name, w)).output, {});
    });

    it('stays, and is not logged as shown, when the answer cannot be written', async () => {
      const w = ready();
      await session(w, 'one');
      assert.strictEqual((await start(name, w, 'startup', fault('answer-not-written'))).output, null);
      assert.ok(textOf(await start(name, w)).includes('session one'));
      const logs = path.join(w.home, '.claude', 'hooks-logs');
      const lines = fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), 'utf8').split('\n'));
      assert.strictEqual(lines.filter((l) => l.includes('CARD_SHOWN')).length, 1);
    });

    it('and a start that fails replaces no file', async () => {
      const w = ready();
      await session(w, 'one');
      const dir = waitingDir(w);
      const [card] = fs.readdirSync(dir);
      const abandoned = `${card}.claim-999999999-1700000000000`; // as a killed start could have left it
      fs.renameSync(path.join(dir, card), path.join(dir, abandoned));
      fs.writeFileSync(path.join(dir, card), 'not a card');
      const before = fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]);
      await start(name, w, 'startup', fault('unreadable', ledger));
      await start(name, w);
      assert.deepStrictEqual(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]), before);
    });

    it('is shown by one of two sessions that start at the same moment', async () => {
      const w = ready();
      await session(w, 'one');
      await session(w, 'two');
      const texts = (await Promise.all([start(name, w), start(name, w)])).map(textOf).filter(Boolean);
      assert.ok(texts.length <= 1);
      const text = texts[0] || textOf(await start(name, w)); // if each saw the other, the cards waited
      assert.ok(text.includes('session one') && text.includes('session two'));
      assert.deepStrictEqual((await start(name, w)).output, {});
    });

    for (const [when, part] of [['pause-after-rename', 'waiting-card-'], ['pause-after-read', ledger]]) {
      it(`is not split between two starts (${when})`, async () => {
        const w = ready();
        await session(w, 'one');
        await session(w, 'two');
        const flag = path.join(w.home, 'flag');
        const first = start(name, w, 'startup', fault(when, part, flag));
        await paused(first, flag);
        const second = textOf(await start(name, w));
        fs.writeFileSync(`${flag}.go`, '');
        const texts = [textOf(await first), second].filter(Boolean);
        assert.strictEqual(texts.length, 1);
        assert.ok(texts[0].includes('session one') && texts[0].includes('session two'));
      });
    }
  });
}

describe('nerf-receipts: a session with a transcript', () => {
  it('leaves a card for a turn with token data, and none when it is resumed and left', async () => {
    const name = 'nerf-receipts';
    const w = world();
    seedNerfReceipts(w);
    const transcript_path = path.join(w.home, 't.jsonl');
    fs.writeFileSync(transcript_path, [
      { type: 'user', message: { content: 'hello' } },
      { type: 'assistant', message: { id: 'm1', model: 'claude-x', content: [], usage: { input_tokens: 900, output_tokens: 100 } } },
    ].map((r) => JSON.stringify(r) + '\n').join(''));
    await stop(name, w, 'one');
    await end(name, w, 'one', { transcript_path });
    assert.ok(textOf(await start(name, w, 'resume', {}, 'one')).includes('session one'));
    await end(name, w, 'one', { transcript_path });
    assert.deepStrictEqual((await start(name, w)).output, {});
  });
});

describe('nerf-receipts: a record that cannot be written', () => {
  it('leaves no card, and the session is recorded at its next end', async () => {
    const name = 'nerf-receipts';
    const w = world();
    seedNerfReceipts(w);
    await read(name, w, 'one');
    const r = await end(name, w, 'one', {}, fault('append-fails', 'sessions.jsonl'));
    assert.deepStrictEqual([r.code, r.output], [0, {}]);
    assert.deepStrictEqual((await start(name, w)).output, {});
    await end(name, w, 'one');
    const text = textOf(await start(name, w));
    assert.match(text, /sessions recorded: 7 /);
    assert.ok(text.includes('session one'));
  });
});

describe('context-hogs: more than one folder', () => {
  const name = 'context-hogs';
  it('shows nothing through a link that leads elsewhere since', async () => {
    const w = world();
    const link = path.join(w.project, 'link');
    const other = path.join(w.home, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(w.project, 'api'), link);
    await read(name, w, 'one', { cwd: link });
    await end(name, w, 'one');
    fs.unlinkSync(link);
    fs.symlinkSync(other, link);
    await read(name, w, 'two', { cwd: link });
    await end(name, w, 'two');
    assert.deepStrictEqual((await start(name, w)).output, {});
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(w.project, 'api'), link);
    const text = textOf(await start(name, w));
    assert.ok(text.includes('session one') && text.includes(`f${calls - 1}.js`));
    assert.ok(!text.includes('session two') && !text.includes(`f${calls}.js`), 'what was read elsewhere is not on it');
  });

  it('says when older reads are left out', async () => {
    const w = world();
    seedContextHogs(w);
    await read(name, w, 'one');
    await end(name, w, 'one');
    const text = textOf(await start(name, w));
    assert.ok(!text.includes('old.js'));
    assert.match(text, /\nNot counted here: reads recorded before 1\.0\.7\. \/context-hogs:leaderboard has them\.$/);
  });

  it('shows the leaderboard of each folder read in, at most three, and names the rest', async () => {
    const w = world();
    const other = path.join(w.home, 'other');
    for (const f of [w.project, 'api', 'web', 'lib', other]) {
      const cwd = path.resolve(w.project, f);
      fs.mkdirSync(cwd, { recursive: true });
      await read(name, w, 'one', { cwd, tool_input: { file_path: path.join(cwd, `${path.basename(cwd)}.js`) } });
    }
    await read(name, w, 'one', { cwd: path.join(w.project, 'lib') });
    await end(name, w, 'one');
    const text = textOf(await start(name, w));
    assert.strictEqual(count(text, 'most expensive files'), 3);
    assert.match(text, /most expensive files · shop\/lib\n/);
    assert.match(text, /run \/context-hogs:leaderboard there: shop/);
    assert.ok(!text.includes('other.js'), 'a folder outside the project is not shown in it');
  });
});

describe('the block itself', () => {
  const { saveCard, takeCards, cardsHeading } = require(script('context-hogs'));
  const dir = () => path.join(world().home, 'cards');
  const { project } = world();
  const data = (session_id) => ({ session_id, cwd: project, source: 'startup' });

  it('keeps what a plugin saved with each card, oldest first', () => {
    const d = dir();
    for (const id of ['a', 'b']) assert.strictEqual(saveCard(d, 'p', data(id), { text: `CARD ${id}` }), true);
    const { cards, settle } = takeCards(d, 'p', data('c'));
    assert.deepStrictEqual(cards.map((c) => c.data.text).sort(), ['CARD a', 'CARD b']);
    settle(false);
    assert.strictEqual(takeCards(d, 'another', data('c')).cards.length, 0);
    assert.strictEqual(fs.readdirSync(d).length, 2, 'no lock is left behind');
    const again = takeCards(d, 'p', data('c'));
    assert.strictEqual(again.cards.length, 2);
    again.settle(true);
    assert.deepStrictEqual(fs.readdirSync(d), []);
  });

  it('names at most five earlier sessions', () => {
    const card = (session_id) => ({ session_id, ended_at: '2026-12-31T10:00:00.000Z' });
    const text = cardsHeading('p', Array.from({ length: 8 }, (_, i) => card(`s${i}`)));
    assert.match(text, /^p: card from session s7, ended .*\nAlso ended since the last card:\n  2 older\n  session s2, ended/);
    assert.strictEqual(text.split('\n').length, 8);
  });

  it('keeps an id or folder name on its line', () => {
    assert.strictEqual(cardsHeading('p', [{ session_id: 'a\nb', folder: 'x\ty', ended_at: 'never' }]),
      'p: card from session a b in x y, ended at an unknown time');
  });

  it('keeps the newest twenty when no session start ever takes them', () => {
    const d = dir();
    for (let i = 0; i < 25; i++) saveCard(d, 'p', data(`s${i}`), {});
    assert.strictEqual(fs.readdirSync(d).length, 20);
  });
});

it('a terminal code in a folder name is not printed', async () => {
  const w = world();
  w.project = path.join(w.home, 'x\x1b]0;t\x07y');
  fs.mkdirSync(w.project);
  await read('context-hogs', w, 'one');
  await end('context-hogs', w, 'one');
  const text = textOf(await start('context-hogs', w));
  assert.ok(text.includes('x]0;ty') && !/[\x00-\x09\x0b-\x1f]/.test(text));
});
