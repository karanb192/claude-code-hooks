/** Run: node --test tests/stdin-text.test.js */

const { it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PLUGINS = path.join(__dirname, '..', 'plugins');

function scripts(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'tests' || entry.name === 'node_modules' ? [] : scripts(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

// The input arrives in pieces. Read as bytes and joined as text, a character
// whose bytes fall into two pieces is damaged, and a guard then judges other text
// than the one that was sent.
it('every script that reads its input decodes it as UTF-8 text before the first read', () => {
  let loops = 0;
  for (const file of scripts(PLUGINS)) {
    const name = path.relative(PLUGINS, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/\bprocess\.stdin\b/.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      if (/for await \(const \w+ of process\.stdin\)/.test(line)) {
        loops++;
        assert.match(lines[i - 1], /^\s*process\.stdin\.setEncoding\('utf8'\);/, `${name}:${i + 1} reads without the decoding line before it`);
      } else {
        assert.match(line, /process\.stdin\.(setEncoding\('utf8'\)|isTTY\b)/, `${name}:${i + 1} reads the input in another way`);
      }
    });
    assert.doesNotMatch(lines.join('\n'), /readFileSync\(\s*(0|['"]\/dev\/stdin['"])/, `${name} reads the input in one synchronous call`);
  }
  assert.ok(loops >= 30, `found ${loops} reading loops`);
});
