#!/usr/bin/env node
/**
 * Cards built at SessionEnd and shown at the next SessionStart. Each plugin
 * installs on its own, so the block between the `>>> waiting-cards` and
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

function hook(name, { home, project }, payload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script(name)], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ATTENDED: '1', ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      try { resolve({ code, output: JSON.parse(out) }); } catch { reject(new Error(`not JSON: ${out}`)); }
    });
    child.stdin.end(JSON.stringify({ cwd: project, ...payload }));
  });
}

const read = (name, w, session_id, extra) => hook(name, w, {
  hook_event_name: 'PostToolUse', session_id, tool_name: 'Read', tool_use_id: `t-${session_id}`,
  tool_input: { file_path: path.join(w.project, 'src.js') }, tool_response: 'x'.repeat(4000), ...extra,
});
const end = (name, w, session_id, extra, env) => hook(name, w, { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit', session_id, ...extra }, env);
const start = (name, w, source = 'startup', env) => hook(name, w, { hook_event_name: 'SessionStart', source, session_id: 'later' }, env);

const PLUGINS = {
  'context-hogs': {
    shows: 'most expensive files',
    // a ledger row as 1.0.6 writes it
    seed: ({ home, project }) => {
      const dir = path.join(home, '.claude', 'context-hogs', require(script('context-hogs')).repoKey(project));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'ledger.jsonl'), JSON.stringify({ ts: '2026-12-01T00:00:00.000Z', path: 'old.js', tool: 'Read', bytes: 8000, tokens: 2000, images: 0, session_id: 'seed' }) + '\n');
    },
    upgraded: /2 files · 2 reads · ~3\.0K tokens[^]*old\.js/,
  },
  'nerf-receipts': {
    shows: 'NERF RECEIPTS',
    upgraded: /sessions recorded: 7 /,
    // the ledger as origin/main's 1.0.5 writes it: a trend needs six sessions
    seed: ({ home }) => {
      const dir = path.join(home, '.claude', 'nerf-receipts');
      fs.mkdirSync(dir, { recursive: true });
      const row = { ts: '2026-12-01T00:00:00.000Z', counting: 2, model: 'claude-x', cc_version: '2.1.0', tool_calls: 10, tool_failures: 1, failure_rate: 0.1, edit_churn: 0, stop_events: 1, total_tokens: 1000, prompts: 1, tokens_per_task: 1000 };
      fs.writeFileSync(path.join(dir, 'sessions.jsonl'), Array.from({ length: 6 }, (_, i) => JSON.stringify({ ...row, session_id: `seed-${i}` }) + '\n').join(''));
    },
  },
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
  const { shows, seed, upgraded } = PLUGINS[name];
  const ready = () => { const w = world(); seed(w); return w; };

  describe(`${name}: a card from one session is shown at the next`, () => {
    it('is shown once, to the person only, and says which session it is from and when that ended', async () => {
      const w = ready();
      await read(name, w, 'one');
      assert.deepStrictEqual((await end(name, w, 'one')).output, {});
      const { output } = await start(name, w);
      assert.deepStrictEqual(Object.keys(output), ['systemMessage'], 'no field that reaches the model');
      assert.match(output.systemMessage, new RegExp(`^${name}: card from session one in shop, ended \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\n`));
      assert.ok(output.systemMessage.includes(shows));
      assert.match(output.systemMessage, upgraded, 'what the version before recorded is counted, once');
      assert.deepStrictEqual((await start(name, w)).output, {}, 'the second start has nothing left to show');
    });

    for (const source of ['clear', 'resume']) {
      it(`is shown after ${source}`, async () => {
        const w = ready();
        await read(name, w, 'one');
        await end(name, w, 'one', { reason: source });
        assert.ok((await start(name, w, source)).output.systemMessage.includes('session one'));
      });
    }

    it('stays waiting through a compaction, a fork and a headless start', async () => {
      const w = ready();
      await read(name, w, 'one');
      await end(name, w, 'one');
      for (const args of [['compact'], ['fork'], ['startup', { CLAUDE_CODE_SESSION_ATTENDED: '0' }],
        ['startup', { CLAUDE_CODE_SESSION_ATTENDED: '', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]]) {
        assert.deepStrictEqual((await start(name, w, ...args)).output, {}, args.join(' '));
      }
      // an interactive session started from inside a headless one inherits its entry point
      const shown = await start(name, w, 'startup', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      assert.ok(shown.output.systemMessage.includes('session one'));
    });

    it('names both sessions when two end at the same moment', async () => {
      const w = ready();
      await read(name, w, 'one');
      await read(name, w, 'two');
      await Promise.all([end(name, w, 'one'), end(name, w, 'two')]);
      const text = (await start(name, w)).output.systemMessage;
      assert.strictEqual(count(text, 'session one in shop, ended'), 1);
      assert.strictEqual(count(text, 'session two in shop, ended'), 1);
      assert.strictEqual(count(text, shows), 1, 'the same totals are not printed twice');
    });

    it('is shown by one of two sessions that start at the same moment', async () => {
      const w = ready();
      await read(name, w, 'one');
      await end(name, w, 'one');
      const both = await Promise.all([start(name, w), start(name, w)]);
      assert.strictEqual(both.filter((r) => r.output.systemMessage).length, 1);
    });

    it('is shown when the session ended in another folder than it started in', async () => {
      const w = ready();
      await read(name, w, 'one');
      await end(name, w, 'one', { cwd: path.join(w.project, 'api') });
      const text = (await start(name, w)).output.systemMessage;
      assert.ok(text.includes('session one in shop'));
      assert.ok(text.includes(shows));
    });

    it('saves no card for a headless session or one that did nothing', async () => {
      const w = ready();
      await read(name, w, 'one');
      await end(name, w, 'one', {}, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
      await end(name, w, 'idle');
      assert.deepStrictEqual((await start(name, w)).output, {});
    });

    it('survives a damaged waiting file and an unwritable folder', async () => {
      const w = ready();
      await read(name, w, 'one');
      await end(name, w, 'one');
      const [dir] = fs.readdirSync(path.join(w.home, '.claude', name), { recursive: true })
        .filter((f) => path.basename(f) === 'waiting-cards').map((f) => path.join(w.home, '.claude', name, f));
      fs.writeFileSync(path.join(dir, '0.json'), '{"card":');
      assert.ok((await start(name, w)).output.systemMessage.includes('session one'));
      assert.deepStrictEqual(fs.readdirSync(dir), []);
      fs.rmSync(dir, { recursive: true });
      fs.writeFileSync(dir, 'a file where the folder should be');
      const r = await end(name, w, 'one');
      assert.deepStrictEqual([r.code, r.output], [0, {}]);
    });
  });
}

describe('the block itself', () => {
  const { saveCard, takeCards, cardsMessage } = require(script('context-hogs'));
  const dir = () => path.join(world().home, 'cards');

  it('prints every card that covers one session only', () => {
    const d = dir();
    saveCard(d, 'CARD A', { session_id: 'a', cwd: '/x/shop' });
    saveCard(d, 'CARD B', { session_id: 'b', cwd: '/x/shop' });
    const text = cardsMessage('p', takeCards(d, { source: 'startup' }));
    assert.match(text, /^p: card from session [ab] in shop, ended .*\nCARD [AB]\n\np: card from session [ab] in shop, ended .*\nCARD [AB]$/);
    assert.ok(text.includes('CARD A') && text.includes('CARD B'));
  });

  it('keeps cards of different totals apart, and names at most five earlier ones', () => {
    const card = (session_id, totals) => ({ session_id, totals, card: `CARD ${totals}`, ended_at: '2026-12-31T10:00:00.000Z' });
    const text = cardsMessage('p', [card('other', 'T2'), ...Array.from({ length: 8 }, (_, i) => card(`s${i}`, 'T1'))]);
    assert.strictEqual(count(text, 'CARD T2'), 1);
    assert.strictEqual(count(text, 'CARD T1'), 1);
    assert.match(text, /card from session s7, ended/);
    assert.match(text, /not repeated:\n  2 older\n  session s2, ended/);
  });

  it('never prints a terminal code or an extra line from a name', () => {
    const text = cardsMessage('p', [{ session_id: 'a\nb', folder: 'x\x1b]0;t\x07y', card: 'c\x1b[2Jd', ended_at: 'never' }]);
    assert.strictEqual(text, 'p: card from session a b in x]0;ty, ended at an unknown time\nc[2Jd');
  });

  it('keeps the newest twenty when no session start ever takes them', () => {
    const d = dir();
    fs.mkdirSync(d);
    for (let i = 10; i < 40; i++) fs.writeFileSync(path.join(d, `2020-${i}.json`), '{}');
    saveCard(d, 'NEW', { session_id: 'a' });
    const left = fs.readdirSync(d).sort();
    assert.strictEqual(left.length, 20);
    assert.ok(fs.readFileSync(path.join(d, left[19]), 'utf8').includes('NEW'));
  });
});
