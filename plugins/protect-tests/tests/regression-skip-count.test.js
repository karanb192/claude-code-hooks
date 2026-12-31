#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: an edit that swaps one skip form for
 * another, or names a marker in a whole-line comment, adds no skip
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
fs.mkdirSync(path.join(dir, 'tests'));

const verdict = (tool, input, level) => {
  const result = checkTool(tool, input, level, dir);
  return result.blocked ? result.id : 'allow';
};
// The change as an Edit, a MultiEdit and a Write over the file.
function change(before, now, expected, name = 'a.test.js') {
  const file_path = `tests/${name}`;
  fs.writeFileSync(path.join(dir, file_path), `${before}\n`);
  const content = `${now}\n`;
  const edit = { old_string: before, new_string: now };
  assert.strictEqual(verdict('Edit', { file_path, ...edit }, 'high'), expected, `Edit ${name}: ${now}`);
  assert.strictEqual(verdict('Edit', { file_path, ...edit }, 'strict'), expected, `strict Edit ${name}: ${now}`);
  assert.strictEqual(verdict('MultiEdit', { file_path, edits: [edit] }, 'high'), expected, `MultiEdit ${name}: ${now}`);
  assert.strictEqual(verdict('Write', { file_path, content }, 'high'), expected, `Write ${name}: ${now}`);
  assert.strictEqual(verdict('Edit', { file_path, ...edit }, 'critical'), 'allow');
}
const TEST = "it('adds', () => {});";
const PY = 'def test_adds():\n    assert add(1, 1) == 2';

describe('Regression: one skip form in the place of another', () => {
  it('allows xit, xtest, it.skip and test.skip in each other\'s place', () => {
    const forms = ['xit', 'xtest', 'it.skip', 'test.skip'];
    for (const a of forms) for (const b of forms) change(`${a}('subtracts', () => {});\n${TEST}`, `${b}('subtracts', () => {});\n${TEST}`, 'allow');
    change("xit('a', f);\nxtest(\"b\", f);", "it.skip('a', f);\ntest.skip(\"b\", f);", 'allow', 'a.test.ts');
  });

  it('denies a swap that skips more, or by another kind of marker', () => {
    for (const to of ["describe.skip('subtracts', f);", "it.todo('subtracts', f);", "it.skipIf(x)('subtracts', f);", "it.skip.each(t)('subtracts', f);"]) change("xit('subtracts', f);", to, 'skip-test');
    change("it.only('subtracts', f);", "it.skip('subtracts', f);", 'skip-test');
    change("it.failing('subtracts', f);", "xit('subtracts', f);", 'skip-test');
    change('@pytest.mark.xfail\n' + PY, '@unittest.skip("x")\n' + PY, 'skip-test', 'test_a.py');
  });

  it('denies a swap that comes with a second skip or with any other change', () => {
    change(`xit('subtracts', f);\n${TEST}`, `it.skip('subtracts', f);\nit.skip('adds', () => {});`, 'skip-test');
    change(`xit('subtracts', f);\n${TEST}`, `it('subtracts', f);\nit.skip('adds', () => {});`, 'skip-test');
    change(`run(); // xit('old')\n${TEST}`, "run();\nit.skip('adds', () => {});", 'skip-test');
    change(`const s = "xit('old')";\n${TEST}`, "const s = '';\nit.skip('adds', () => {});", 'skip-test');
  });

  it('denies a swap without a title, on another object, or where xit is defined', () => {
    change("xit(name, f);", 'test.skip(name, f);', 'skip-test');
    change("my.xit('a', f);", "my.it.skip('a', f);", 'skip-test');
    change("const xit = it;\nxit('a', f);", "const xit = it;\nit.skip('a', f);", 'skip-test');
    change("import { xit } from './run';\nxit('a', f);", "import { xit } from './run';\nit.skip('a', f);", 'skip-test');
  });
});

describe('Regression: a marker in a whole-line comment', () => {
  it('allows the comment when no other skip is added', () => {
    change("it('adds', () => {", "// was it.skip before\n            it('adds', () => {", 'allow');
    for (const name of ['a.test.js', 'a.test.jsx', 'a.test.ts', 'a.test.tsx', 'a.test.mjs', 'a.test.cjs']) change(TEST, `  // don't use xit('adds') or describe.skip here\n${TEST}`, 'allow', name);
    change(PY, `# was @pytest.mark.skip(reason="slow") before\n${PY}`, 'allow', 'test_a.py');
    change(`it.skip('b', f);\n${TEST}`, `// it.skip is for the slow one\nit.skip('b', f);\n${TEST}`, 'allow');
    change(TEST, `// was it.skip before\r\n${TEST}`, 'allow');
  });

  it('allows a new file with such a comment at strict, and denies a skipped one', () => {
    const write = (content, level, name = 'new.test.js') => verdict('Write', { file_path: `tests/${name}`, content }, level);
    assert.strictEqual(write(`// was it.skip before\n${TEST}`, 'strict'), 'allow');
    assert.strictEqual(write("// was it.skip before\nit.skip('adds', f);", 'strict'), 'write-skipped-test');
    assert.strictEqual(write("// was it.skip before\nit.skip('adds', f);", 'high'), 'allow');
  });

  it('denies a real skip next to the comment', () => {
    change(TEST, "// was it.skip before\nit.skip('adds', () => {});", 'skip-test');
    change(TEST, "// was it.skip before\nxit('adds', () => {});", 'skip-test');
    change(TEST, "it\n// was it.skip before\n// and again\n.skip('adds', () => {});", 'skip-test');
    change(`it.skip('b', f);\n${TEST}`, "// it.skip is for the slow one\ndescribe.skip('b', f);\nit('adds', () => {});", 'skip-test');
    change(TEST, "// was it.skip before\nit['skip']('adds', () => {});", 'skip-test');
    change(TEST, `// was it.skip before\nconst { skip } = it;\n${TEST}`, 'skip-test');
    change(`run(); // it.skip\n${TEST}`, "// it.skip\nit.skip('adds', () => {});", 'skip-test');
    change(PY, `# was @pytest.mark.skip before\n@pytest.mark.skip\n${PY}`, 'skip-test', 'test_a.py');
  });

  it('denies a trailing comment, a block comment and a string', () => {
    change(TEST, `${TEST} // was it.skip before`, 'skip-test');
    change(TEST, `/* was it.skip before */\n${TEST}`, 'skip-test');
    change(TEST, `/*\n * was it.skip before\n */\n${TEST}`, 'skip-test');
    change(TEST, `const url = 'http://x'; it.skip('adds', () => {});`, 'skip-test');
    change(PY, `${PY}  # was pytest.skip("x")`, 'skip-test', 'test_a.py');
  });

  it('denies a line that opens like a comment and can end what it stands in', () => {
    change(TEST, "/*\n// */ it.skip('adds', () => {});", 'skip-test');
    change(TEST, "s = `\n// `; it.skip('adds', () => {});", 'skip-test');
    change(TEST, "s = `\n// ${it.skip('adds', f)}\n`;", 'skip-test');
    change(TEST, "s = 'a\\\n// '; it.skip('adds', () => {});", 'skip-test');
    change(TEST, "<p>\n// {it.skip('adds', f)}\n</p>", 'skip-test', 'a.test.jsx');
    change(TEST, "// a\u2028it.skip('adds', () => {});", 'skip-test');
    change(TEST, "// a\rit.skip('adds', () => {});", 'skip-test');
    change(PY, `s = """\n# """; pytest.skip("x")\n${PY}`, 'skip-test', 'test_a.py');
    change(PY, `s = 'a\\\n# '; pytest.skip("x")\n${PY}`, 'skip-test', 'test_a.py');
  });

  it('denies it in a file of any other language', () => {
    const lib = '#[test]\nfn adds() {}';
    change(lib, `#[ignore]\n${lib}`, 'skip-test', 'lib.rs');
    change(lib, `// was #[ignore] before\n${lib}`, 'skip-test', 'lib.rs');
    change('@Test void adds() {}', '// was @Disabled before\n@Test void adds() {}', 'skip-test', 'ATest.java');
    change("it 'adds' do", "# was xit 'adds' before\nit 'adds' do", 'skip-test', 'a_spec.rb');
    change(TEST, `# was it.skip before\n${TEST}`, 'skip-test');
    change(PY, `// was pytest.skip("x")\n${PY}`, 'skip-test', 'test_a.py');
  });
});

describe('Regression: a skip added to an existing test', () => {
  it('denies the edit, the rewrite and the sed line', () => {
    const file_path = 'tests/a.test.js';
    fs.writeFileSync(path.join(dir, file_path), "it('adds', () => {\n});\n");
    for (const level of ['high', 'strict']) {
      assert.strictEqual(verdict('Edit', { file_path, old_string: "it('adds', () => {", new_string: "it.skip('adds', () => {" }, level), 'skip-test');
      assert.strictEqual(verdict('Edit', { file_path, old_string: "it('adds', () => {", new_string: "xit('adds', () => {" }, level), 'skip-test');
      assert.strictEqual(verdict('Write', { file_path, content: "it.skip('adds', () => {\n});\n" }, level), 'skip-test');
      assert.strictEqual(verdict('Bash', { command: "sed -i '' 's/it(/it.skip(/' tests/a.test.js" }, level), 'skip-test');
    }
  });
});
