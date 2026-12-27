#!/usr/bin/env node
/**
 * Meta: every inline command in a plugin skill is pre-approved by that skill.
 *
 * Run: node --test tests/skill-commands.test.js
 *
 * A skill line that starts with !` runs a shell command when the slash command
 * loads. Outside auto mode Claude Code aborts the slash command unless the
 * skill's allowed-tools frontmatter approves that exact command, and it checks
 * a compound line (||, &&, ;, |, a redirect) part by part.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLUGINS = path.resolve(__dirname, '..', 'plugins');

function skillFiles() {
  const out = [];
  for (const plugin of fs.readdirSync(PLUGINS)) {
    const skills = path.join(PLUGINS, plugin, 'skills');
    if (!fs.existsSync(skills)) continue;
    for (const skill of fs.readdirSync(skills)) {
      const file = path.join(skills, skill, 'SKILL.md');
      if (fs.existsSync(file)) out.push({ plugin, file });
    }
  }
  return out;
}

function read(file) {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(m, `${file}: no frontmatter`);
  const allowed = /^allowed-tools:[ \t]*(.*)$/m.exec(m[1]);
  const commands = [...m[2].matchAll(/^!`(.*)`[ \t]*$/gm)].map((c) => c[1]);
  return { allowed: allowed ? allowed[1].trim() : '', commands };
}

test('the repo has skills with inline commands to check', () => {
  assert.ok(skillFiles().some(({ file }) => read(file).commands.length > 0));
});

for (const { plugin, file } of skillFiles()) {
  const rel = path.relative(path.resolve(__dirname, '..'), file).split(path.sep).join('/');
  const { allowed, commands } = read(file);
  for (const command of commands) {
    test(`${rel}: the inline command is one plain command`, () => {
      assert.doesNotMatch(command, /[;&|<>]|\$\(/, `checked part by part, so allowed-tools cannot cover it: ${command}`);
    });
    test(`${rel}: allowed-tools approves the inline command`, () => {
      assert.strictEqual(allowed, `Bash(${command})`);
    });
    test(`${rel}: the inline command runs this plugin's own script`, () => {
      assert.ok(command.startsWith(`node "\${CLAUDE_PLUGIN_ROOT}/${plugin}.js" `), command);
    });
  }
}
