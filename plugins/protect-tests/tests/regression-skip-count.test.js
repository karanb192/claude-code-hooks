#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: every added marker counts, one named
 * in a comment and one skip form in the place of another included
 *
 * Run: node --test plugins/protect-tests/tests/regression-skip-count.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { checkTool } = require('../protect-tests.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-count-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file_path = 'tests/a.test.js';
const TEXT = "xit('subtracts', () => {\n});\nit('adds', () => {\n});\n";
fs.mkdirSync(path.join(dir, 'tests'));
fs.writeFileSync(path.join(dir, file_path), TEXT);

function denied(tool, input) {
  for (const [level, expected] of [['critical', 'allow'], ['high', 'skip-test high'], ['strict', 'skip-test high']]) {
    const result = checkTool(tool, input, level, dir);
    assert.strictEqual(result.blocked ? `${result.id} ${result.level}` : 'allow', expected, `${level} ${tool}: ${JSON.stringify(input)}`);
  }
}
function change(old_string, new_string) {
  denied('Edit', { file_path, old_string, new_string });
  denied('MultiEdit', { file_path, edits: [{ old_string, new_string }] });
  denied('Write', { file_path, content: TEXT.replace(old_string, new_string) });
}

// What a marker means depends on the file's own definitions and its language,
// which the guard does not work out. So it counts them and nothing more.
describe('Regression: a marker counts wherever it stands', () => {
  it('denies a comment that mentions a skip', () => {
    change("it('adds', () => {", "// was it.skip before\n            it('adds', () => {");
  });

  it('denies one skip form in the place of another', () => {
    change("xit('subtracts'", "it.skip('subtracts'");
  });

  it('denies a skip added by an edit, a rewrite or sed', () => {
    change("it('adds', () => {", "it.skip('adds', () => {");
    change("it('adds', () => {", "xit('adds', () => {");
    denied('Write', { file_path, content: "it.skip('adds', () => {\n});\n" });
    denied('Bash', { command: "sed -i '' 's/it(/it.skip(/' tests/a.test.js" });
  });
});
