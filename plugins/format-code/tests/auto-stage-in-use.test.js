/**
 * Whether format-code finds auto-stage installed and switched on, from the files
 * the hosts keep. The setups are ones in which real sessions of Claude Code 2.1.358
 * and Codex 0.180.0 were seen to run auto-stage, or not to run it.
 */
require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { autoStageInClaude, mayStage, pluginInstall } = require('../format-code.js');
const { autoStageInCodex } = require('../codex.js');

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'in-use-')));
after(() => fs.rmSync(top, { recursive: true, force: true }));

const ID = 'auto-stage@market';
let count = 0;
// A home, a repository in it and a folder of the repository, with the given files.
function machine(files) {
  const dir = path.join(top, `case-${count++}`);
  for (const [name, content] of Object.entries({ 'repo/sub/keep': '', 'repo/.git/HEAD': '', 'home/keep': '', ...files })) {
    if (content === undefined) continue;
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content.replaceAll('DIR', dir) : JSON.stringify(content));
  }
  return { install: { home: path.join(dir, 'home'), id: ID }, at: (name) => path.join(dir, name) };
}

describe('Claude Code', () => {
  const on = { enabledPlugins: { [ID]: true } }, off = { enabledPlugins: { [ID]: false } };
  const USER = 'home/settings.json', PROJECT = 'repo/.claude/settings.json', LOCAL = 'repo/.claude/settings.local.json';
  const installed = { 'home/plugins/installed_plugins.json': { version: 2, plugins: { [ID]: [{ scope: 'user' }] } } };
  const installedFor = (project) => ({ 'home/plugins/installed_plugins.json': `{"version":2,"plugins":{"${ID}":[{"scope":"project","projectPath":"DIR/${project}"}]}}` });

  for (const [name, expected, files, project = 'repo'] of [
    ['on for the user', true, { ...installed, [USER]: on }],
    ['off for the user', false, { ...installed, [USER]: off }],
    ['not named in any settings', false, { ...installed, [USER]: {} }],
    ['on, but no longer installed', false, { 'home/plugins/installed_plugins.json': { version: 2, plugins: {} }, [USER]: on }],
    ['on, but nothing says what is installed', false, { [USER]: on }],
    ['on for the project', true, { ...installed, [PROJECT]: on }],
    ['installed and on for the project', true, { ...installedFor('repo'), [PROJECT]: on }],
    ['on for the project, but installed for another one only', false, { ...installedFor('other'), [PROJECT]: on }],
    ['on for the project, in a session that starts in a folder of it', false, { ...installed, [PROJECT]: on }, 'repo/sub'],
    ['on for the project over off for the user', true, { ...installed, [USER]: off, [PROJECT]: on }],
    ['off for the project over on for the user', false, { ...installed, [USER]: on, [PROJECT]: off }],
    ['off in the local settings', false, { ...installed, [USER]: on, [PROJECT]: on, [LOCAL]: off }],
    ['off in the local settings, in a session that starts in a folder', false, { ...installed, [USER]: on, [LOCAL]: off }, 'repo/sub'],
    ['off in the local settings of the main checkout, in a linked worktree', false, { ...installed, [USER]: on, [LOCAL]: off, 'tree/.git': 'gitdir: DIR/repo/.git/worktrees/tree\n' }, 'tree'],
    ['on, in a linked worktree', true, { ...installed, [USER]: on, 'tree/.git': 'gitdir: DIR/repo/.git/worktrees/tree\n' }, 'tree'],
    ['on, outside a repository', true, { ...installed, [USER]: on, 'plain/keep': '' }, 'plain'],
    ['a value that is not true or false', false, { ...installed, [USER]: { enabledPlugins: { [ID]: 'true' } } }],
    ['settings that cannot be read', false, { ...installed, [USER]: '{' }],
    ['another plugin of that name', false, { ...installed, [USER]: { enabledPlugins: { 'auto-stage@other': true } } }],
  ]) {
    it(`${expected ? 'in use' : 'not in use'}: ${name}`, () => {
      const m = machine(files);
      assert.equal(autoStageInClaude(m.install, m.at(project)), expected);
    });
  }

  it('not in use when the project or the install is not known', () => {
    const m = machine({ ...installed, [USER]: on });
    assert.equal(autoStageInClaude(m.install, undefined), false);
    assert.equal(autoStageInClaude(null, m.at('repo')), false);
  });
});

describe('Codex CLI', () => {
  const PLUGIN = `[plugins."${ID}"]\nenabled = true\n`;
  const HOOK = `[hooks.state."${ID}:hooks/codex-hooks.json:post_tool_use:0:0"]\ntrusted_hash = "sha256:00"\n`;
  const CONFIG = 'home/config.toml';
  for (const [name, expected, files] of [
    ['on and approved', true, { [CONFIG]: `model = "m"\n\n${PLUGIN}\n[hooks.state]\n\n${HOOK}\n[other]\nenabled = false\n` }],
    ['with Windows line endings', true, { [CONFIG]: `${PLUGIN}\n${HOOK}`.replaceAll('\n', '\r\n') }],
    ['switched off', false, { [CONFIG]: PLUGIN.replace('true', 'false') + HOOK }],
    ['its hook is not approved', false, { [CONFIG]: PLUGIN }],
    ['its hook is switched off', false, { [CONFIG]: `${PLUGIN}${HOOK}enabled = false\n` }],
    ['removed, with the approval left behind', false, { [CONFIG]: HOOK }],
    ['no value of its own before the next table', false, { [CONFIG]: `[plugins."${ID}"]\n[plugins."other@market"]\nenabled = true\n${HOOK}` }],
    ['written twice', false, { [CONFIG]: PLUGIN + PLUGIN + HOOK }],
    ['named in the settings of the project', false, { [CONFIG]: PLUGIN + HOOK, 'repo/.codex/config.toml': PLUGIN.replace('true', 'false') }],
    ['other settings in the project', true, { [CONFIG]: PLUGIN + HOOK, 'repo/.codex/config.toml': 'model = "m"\n' }],
    ['no config.toml', false, {}],
  ]) {
    it(`${expected ? 'in use' : 'not in use'}: ${name}`, () => {
      const m = machine(files);
      assert.equal(autoStageInCodex(m.at('repo/sub'), m.install), expected);
    });
  }

  it('not in use when the install is not known', () => assert.equal(autoStageInCodex(top, null), false));
});

it('knows a plugin install by its folder, and nothing else', () => {
  assert.deepEqual(pluginInstall('/h/.claude/plugins/cache/market/format-code/1.2.0'), { home: '/h/.claude', id: ID });
  assert.deepEqual(pluginInstall('C:\\h\\.codex\\plugins\\cache\\market\\format-code\\1.2.0'), { home: 'C:\\h\\.codex', id: ID });
  for (const dir of ['/h/hooks', '/h/market/plugins/format-code', '/h/.claude/plugins/marketplaces/market/plugins/format-code', '/h/.claude/plugins/cache/market/other/1.2.0', __dirname]) {
    assert.equal(pluginInstall(dir), null, dir);
  }
});

it('FORMAT_CODE_STAGE decides, and anything but on and off asks whether auto-stage is in use', () => {
  const answers = (value) => {
    if (value === undefined) delete process.env.FORMAT_CODE_STAGE; else process.env.FORMAT_CODE_STAGE = value;
    return [mayStage(() => true), mayStage(() => false)];
  };
  for (const value of ['on', ' ON ']) assert.deepEqual(answers(value), [true, true], value);
  for (const value of ['off', 'Off']) assert.deepEqual(answers(value), [false, false], value);
  for (const value of ['auto', '', 'true', undefined]) assert.deepEqual(answers(value), [true, false], String(value));
});
