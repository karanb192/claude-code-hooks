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

// Other ways to get at the input, which the check of each line would not see.
const OTHER_WAYS = [
  /\{[^}]*\bstdin\b[^}]*\}\s*=\s*(?:process\b|require\()/,
  /process\s*\[\s*['"`]stdin['"`]\s*\]/,
  /\bopenStdin\s*\(/,
  /read(?:File)?Sync\(\s*(?:0\b|['"`]\/dev\/(?:stdin|fd\/0)['"`])/,
  /createReadStream\([^)]*(?:\/dev\/stdin|fd:\s*0)/,
];

// The input arrives in pieces. Read as bytes and joined as text, a character
// whose bytes fall into two pieces is damaged, and a guard then judges other text
// than the one that was sent.
for (const [text, caught] of [
  ["const { stdin } = process;", true], ["const { env, stdin: input } = require('node:process');", true],
  ["process['stdin'].on('data', f);", true], ["process.openStdin();", true],
  ["fs.readFileSync(0, 'utf8');", true], ["fs.readSync(0, buffer);", true], ["fs.readFileSync('/dev/stdin');", true],
  ["fs.createReadStream(null, { fd: 0 });", true],
  ["fs.readFileSync(file, 'utf8');", false], ["const { stdout } = process;", false], ["child.stdin.end(text);", false],
]) {
  it(`${caught ? 'sees' : 'lets pass'}: ${text}`, () => {
    assert.strictEqual(OTHER_WAYS.some((way) => way.test(text)), caught);
  });
}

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
    for (const way of OTHER_WAYS) assert.doesNotMatch(lines.join('\n'), way, `${name} gets at the input in another way`);
  }
  assert.ok(loops >= 30, `found ${loops} reading loops`);
});
