#!/usr/bin/env node
/**
 * Tests for the scorecard that a session start puts on the person's screen: that it is the
 * card of /dead-rules-audit:scorecard, when it is shown, and that showing it writes nothing.
 *
 * Run: node --test plugins/dead-rules-audit/tests/start-card.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..');
const SCRIPT = path.join(PLUGIN, 'dead-rules-audit.js');
const HEADLESS = { CLAUDE_CODE_SESSION_ATTENDED: '0' };
const RULES = '# Rules\n\n- Never use `eval`\n\n## Reference\n\n@docs/style.md\n';

let tmp; let home; let app;
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-start-')));
  home = path.join(tmp, 'home');
  app = path.join(tmp, 'app');
  fs.mkdirSync(home);
  put('CLAUDE.md', RULES);
  put('docs/style.md', '- Never use any in types\n');
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function put(name, text, folder = app) {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function run(args, payload, { env, cwd = app } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, input: payload && JSON.stringify(payload), encoding: 'utf-8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ATTENDED: '1', ...env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const event = (hook_event_name, more, options = {}) =>
  JSON.parse(run([], { hook_event_name, session_id: 'one', cwd: options.cwd || app, ...more }, options));
const start = (source = 'startup', options) => event('SessionStart', { source, session_id: 'next' }, options);
const render = (cwd) => run(['--render'], undefined, { cwd });
const write = (file, content, cwd = app) => event('PostToolUse', {
  tool_name: 'Write', tool_input: { file_path: path.join(cwd, file), content }, tool_response: { type: 'create', originalFile: null },
}, { cwd });
const session = (cwd = app) => {
  event('SessionStart', { source: 'startup' }, { cwd });
  write('a.js', 'const y = eval(x);\n', cwd);
  event('SessionEnd', {}, { cwd });
};
const ledgerFile = () => {
  const dir = path.join(home, '.claude', 'dead-rules-audit', 'projects');
  return path.join(dir, fs.readdirSync(dir)[0]);
};

// Every file, folder and link in the home and project folders, with what is in it.
const tree = (at = tmp) => Object.fromEntries(fs.readdirSync(at, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(at, e.name);
  if (e.isSymbolicLink()) return [[full, `link to ${fs.readlinkSync(full)}`]];
  return e.isDirectory() ? [[full, 'folder'], ...Object.entries(tree(full))] : [[full, fs.readFileSync(full, 'utf-8')]];
}));

describe('the scorecard at a session start', () => {
  it('is what the slash command prints, imports included, at every start, resume and /clear', () => {
    session();
    const card = render();
    assert.match(card, /1 rules tracked · 1 diffs observed · 1 sessions/);
    assert.match(card, /Never use eval +1 +1 +0%/);
    assert.match(card, /@ {3}Never use any in types +· imported/);
    for (const source of ['startup', 'resume', 'clear']) {
      assert.deepStrictEqual(start(source), { systemMessage: card }, 'and no field that reaches the model');
    }
  });

  it('is not shown for a compaction, a fork or an unknown source', () => {
    session();
    for (const source of ['compact', 'fork', 'other', undefined]) assert.deepStrictEqual(event('SessionStart', { source }), {}, source);
  });

  it('is not shown in a headless run', () => {
    session();
    for (const env of [HEADLESS, { CLAUDE_CODE_SESSION_ATTENDED: '', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }]) {
      assert.deepStrictEqual(start('startup', { env }), {});
    }
    const nested = { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' };
    assert.ok(start('startup', { env: nested }).systemMessage, 'an interactive session started inside a headless one');
  });

  it('is the one of the folder the session starts in, also after a `cd` and /clear', () => {
    const api = path.join(tmp, 'api');
    put('CLAUDE.md', '- Never use `eval` in this project\n', api);
    session();
    session(api);
    assert.match(start('startup', { cwd: api }).systemMessage, /project: api\n[^]*Never use eval in this project/);
    assert.strictEqual(start('clear', { cwd: api }).systemMessage, render(api));
    assert.strictEqual(start('clear').systemMessage, render());
  });

  it('comes once something is recorded for the project', () => {
    assert.deepStrictEqual(start(), {}, 'nothing yet');
    event('SessionEnd');
    assert.strictEqual(start().systemMessage, render());
    assert.match(render(), /0 rules tracked · 0 diffs observed · 1 sessions/);
    // Another folder has nothing, and the records from before 1.0.5 belong to no project.
    put('CLAUDE.md', RULES, path.join(tmp, 'new'));
    put('.claude/dead-rules-audit/ledger.json', '{"rules":{"x":{"text":"old"}},"diffs":1}', home);
    assert.deepStrictEqual(start('startup', { cwd: path.join(tmp, 'new') }), {});
  });

  it('is not shown where nothing can be recorded', () => {
    put('CLAUDE.md', '@docs/style.md\n');
    session();
    assert.deepStrictEqual(start(), {});
    assert.match(render(), /Never use any in types/, 'the slash command lists the imported rules');
  });

  it('stays when CLAUDE.md is gone, and says so', () => {
    const git = spawnSync('git', ['init', '-q'], { cwd: app, encoding: 'utf-8' });
    assert.strictEqual(git.status, 0, git.stderr);
    session();
    fs.rmSync(path.join(app, 'CLAUDE.md'));
    assert.match(start().systemMessage, /No CLAUDE\.md found[^]*Never use eval .*not in CLAUDE\.md now/);
    assert.strictEqual(start().systemMessage, render());
  });

  it('shows the counts that the versions before kept', () => {
    session();
    const file = ledgerFile();
    const { judgement, ...old } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(file, JSON.stringify(old)); // 1.0.5: judged another way, so the rules start again
    const before = fs.readFileSync(file, 'utf-8');
    assert.match(start().systemMessage, /0 rules tracked · 1 diffs observed · 1 sessions/);
    assert.strictEqual(start().systemMessage, render());
    assert.strictEqual(fs.readFileSync(file, 'utf-8'), before);
  });
});

describe('showing the scorecard changes nothing on disk', () => {
  // A start has always noted the session and written a log line. With times left out, those
  // are the same whether the card is shown or not.
  const timeless = (files) => JSON.parse(JSON.stringify(files).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, 'TIME'));
  const afterStart = (source, env) => {
    const kept = path.join(os.tmpdir(), `${path.basename(tmp)}-kept`);
    fs.cpSync(tmp, kept, { recursive: true, verbatimSymlinks: true });
    try {
      const out = start(source, { env });
      return { shown: !!out.systemMessage, files: timeless(tree()) };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.renameSync(kept, tmp);
    }
  };

  it('a start leaves the same files with the card as without it', () => {
    session();
    const data = path.join(home, '.claude', 'dead-rules-audit');
    fs.writeFileSync(path.join(data, 'notes.json'), '{"mine":true}');
    fs.writeFileSync(`${ledgerFile()}.1.tmp`, 'not finished');
    fs.symlinkSync(path.join(data, 'notes.json'), path.join(data, 'link'));
    for (const source of ['startup', 'resume', 'clear']) {
      const shown = afterStart(source);
      const silent = afterStart(source, HEADLESS);
      assert.deepStrictEqual([shown.shown, silent.shown], [true, false]);
      assert.deepStrictEqual(shown.files, silent.files, source);
    }
  });

  it('the ledger keeps its bytes, also behind a link', () => {
    session();
    const file = ledgerFile();
    const elsewhere = path.join(tmp, 'elsewhere.json');
    fs.renameSync(file, elsewhere);
    fs.symlinkSync(elsewhere, file);
    const before = fs.readFileSync(elsewhere, 'utf-8');
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) start(source);
    assert.strictEqual(fs.readFileSync(elsewhere, 'utf-8'), before);
    assert.strictEqual(fs.readlinkSync(file), elsewhere);
  });
});

it('a rule cannot send control characters to the terminal', () => {
  put('CLAUDE.md', '- Never use \u001b[31m`eval`\u001b[0m\u0007 or \u009b8m`alert`\n');
  session();
  const card = start().systemMessage;
  assert.match(card, /Never use \[31meval\[0m or 8malert/);
  assert.doesNotMatch(card, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  assert.strictEqual(card, render());
});

it('the session start hook is synchronous and runs for every source', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf-8'));
  const [group, ...others] = hooks.SessionStart;
  assert.deepStrictEqual(others, []);
  assert.strictEqual(group.matcher, undefined);
  assert.deepStrictEqual(group.hooks.map(h => !!h.async), [false]);
});
