#!/usr/bin/env node
/**
 * Tests for how dead-rules-audit judges an edit: a rule is violated only when the
 * code it forbids was added, and is not judged when the rule or the edit leaves doubt.
 *
 * Run: node --test plugins/dead-rules-audit/tests/judgement.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '../dead-rules-audit.js');
const { parseRules, judge, changeOf } = require(SCRIPT);
const { parseBan } = require('../lib/bans.js');

const V = 'violated';
const F = 'followed';
const N = 'not judged';
const ROOT = path.resolve('/work/app');

// The verdict of the last rule in a CLAUDE.md on one edit. A text without a list
// mark is one bullet.
function outcome(md, file, added, extra = {}) {
  const rules = parseRules(/^[-#>*\d]|\n/.test(md) ? md : `- ${md}`);
  const rule = extra.rule === undefined ? rules[rules.length - 1] : rules[extra.rule];
  assert.ok(rule, `no rule in: ${md}`);
  const filePath = path.resolve(ROOT, file);
  const change = { added, before: '', after: added, kind: 'edit', folder: ROOT, ...extra.change };
  const r = judge(rule, filePath, added, change);
  return r.violated ? V : r.judged ? F : N;
}
// Rows of [rule, file, added text, verdict], all reported at once.
function check(rows) {
  const wrong = rows.map(([md, file, added, want, extra]) => [outcome(md, file, added, extra), want, md, file, added])
    .filter(([got, want]) => (Array.isArray(want) ? !want.includes(got) : got !== want))
    .map(([got, want, ...row]) => `${got}, expected ${want}: ${JSON.stringify(row)}`);
  assert.deepStrictEqual(wrong, []);
}
const CLEAR = [F, N]; // anything but a violation

// Code of each kind: how it looks when it is used.
const CODE = [
  ['var', 'a.js', 'var x = 1;'],
  ['any', 'a.ts', 'let v: any = f();'],
  ['as any', 'a.ts', 'const v = (x as any).y;'],
  ['eval', 'a.js', 'const r = eval(s);'],
  ['console.log', 'a.js', "console.log('x');"],
  ['Date.now()', 'a.js', 'const t = Date.now();'],
  ['process.env', 'a.js', 'const p = process.env.PORT;'],
  ['React.FC', 'a.tsx', 'const A: React.FC<Props> = p => null;'],
  ['==', 'a.js', 'if (a == b) go();'],
  ['innerHTML', 'a.js', 'el.innerHTML = s;'],
  ['.then()', 'a.js', 'load().then(go);'],
  ['moment', 'a.js', "import moment from 'moment';"],
  ['date-fns', 'a.js', "import { format } from 'date-fns';"],
  ['<img>', 'a.jsx', 'const a = <img src={s} />;'],
  ['enum', 'a.ts', 'export enum Color { Red }'],
  ['export default', 'a.js', 'export default a;'],
  ['new Date()', 'a.js', 'const d = new Date();'],
  ['os.system', 'a.py', 'os.system(cmd)'],
  ['print', 'a.py', "print('x')"],
  ['fmt.Println', 'a.go', 'fmt.Println("x")'],
  ['unwrap()', 'a.rs', 'let v = f().unwrap();'],
  ['!important', 'a.css', '.a { color: red !important; }'],
];

describe('the forbidden code and the other code in a rule', () => {
  // {X} is forbidden, {Y} is not.
  const TEMPLATES = [
    'Never use `{X}`, use `{Y}` instead', 'Never use `{X}`; use `{Y}`', 'Do not use `{X}`. Use `{Y}`.', "Don't use `{X}` (use `{Y}`)",
    'Avoid `{X}`, prefer `{Y}`', 'Avoid using `{X}`: use `{Y}` instead', 'Never use `{X}` - always use `{Y}`', '**Never** use `{X}`, use the `{Y}` helper',
    'Use `{Y}`, never `{X}`', 'Always use `{Y}`; never use `{X}`', 'You must not use `{X}`. Please use `{Y}`.', 'Never use `{X}` here, use `{Y}`',
  ];
  it('adding the replacement is never a violation, adding the forbidden code is', () => {
    const rows = [];
    for (const [i, [x, file, usesX]] of CODE.entries()) {
      for (const [y, , usesY] of [CODE[(i + 1) % CODE.length], CODE[(i + 5) % CODE.length]]) {
        if (x.includes('any') && y.includes('any')) continue;
        for (const t of TEMPLATES) {
          const rule = t.replace('{X}', x).replace('{Y}', y);
          rows.push([rule, file, usesX, V], [rule, file, usesY, CLEAR]);
        }
      }
    }
    assert.ok(rows.length > 900);
    check(rows);
  });
  it('a list with "or" forbids each of its parts', () => {
    check([
      ['Never use `var` or `let`, use `const`', 'a.js', 'let x = 1;', V],
      ['Never use `var` or `let`, use `const`', 'a.js', 'const x = 1;', F],
      ['Never use `alert`, `confirm`, or `prompt`', 'a.js', 'prompt("x");', V],
      ['Never use `alert`/`confirm`', 'a.js', 'confirm("x");', V],
    ]);
  });
  it('a list that may mean the combination, or hide the replacement, is not judged', () => {
    check([
      ['Never use `eval` and `alert`', 'a.js', 'alert(1);', N],
      ['Never use `alert`, `toast` instead', 'a.js', 'toast(1);', N],
      ['Never use `alert`, `toast`', 'a.js', 'toast(1);', N],
      ['Never use `async` with `then`', 'a.js', 'async function f() {}', N],
    ]);
  });
  it('a replacement that contains the forbidden code is not judged', () => {
    check([
      ['Never use `logger`, use `logger.child()`', 'a.js', 'logger.child();', N],
      ['Never use `fetch`, use `api.fetch`', 'a.js', "fetch('/x');", N],
      ['Never use `var`, except `var` in loops', 'a.js', 'var x = 1;', N],
      ['Never use `fs`, use `fs/promises`', 'a.js', "import fs from 'fs/promises';", CLEAR],
      ['Never import `fs`, use `fs/promises`', 'a.js', "import fs from 'fs/promises';", CLEAR],
      ['Never import `lodash`, import `lodash-es`', 'a.js', "import { map } from 'lodash-es';", CLEAR],
      ['Never import `lodash`, import `lodash-es`', 'a.js', "import { map } from 'lodash';", V],
    ]);
  });
  it('a negation in the replacement leaves the ban, but compliance is not claimed', () => {
    check([
      ['Never use `any`, use `unknown`, not `object`', 'a.ts', 'let v: any;', V],
      ['Never use `any`, use `unknown`, not `object`', 'a.ts', 'let v: object; let w: unknown;', N],
    ]);
  });
});

describe('where a rule applies', () => {
  it('the name of the place is no evidence, and other places are not judged', () => {
    check([
      ['Never use `eval` in `.ts` files', 'a.ts', 'const a = 1;', F],
      ['Never use `eval` in `.ts` files', 'a.ts', 'eval(s);', V],
      ['Never use `eval` in `.ts` files', 'a.js', 'eval(s);', N],
      ['Never use `eval` in `*.ts` or `*.tsx` files', 'a.tsx', 'eval(s);', V],
      ['Never use `print` in Python', 'a.py', 'print(1)', V],
      ['Never use `print` in Python', 'a.js', 'print(1);', N],
      ['In TypeScript, never use `any`', 'a.ts', 'let v: any;', V],
      ['Never use `console.log` in src', 'src/a.js', "console.error('boom');", F],
      ['Never use `console.log` in src', 'src/a.js', "console.log('boom');", V],
      ['Never use `console.log` in src', 'scripts/a.js', "console.log('boom');", N],
      ['Never use `console.log` in src', 'packages/x/src/a.js', "console.log('boom');", N],
      ['Never use `console.log` in `src/api/`', 'src/api/a.js', "console.log('boom');", V],
      ['Never use `console.log` in `src/api/`', 'src/a.js', "console.log('boom');", N],
      ['Never use `sleep` in tests', 'a.test.js', 'sleep(5);', V],
      ['Never use `sleep` in tests', 'a.js', 'sleep(5);', N],
      ['Never use `console.log` in production code', 'src/a.js', "console.log('x');", V],
      ['Never use `console.log` in production code', 'src/a.test.js', "console.log('x');", N],
      ['Never use `console.log` in production code', 'scripts/a.js', "console.log('x');", N],
    ]);
  });
  it('a folder is looked for in the project, not in the path to it', () => {
    const change = { folder: path.resolve('/home/src/app') };
    const [rule] = parseRules('- Never use `eval` in src');
    const run = (file, c) => judge(rule, path.resolve(file), 'eval(s);', { added: 'eval(s);', before: '', after: 'eval(s);', kind: 'edit', ...c });
    assert.strictEqual(run('/home/src/app/tools/a.js', change).violated, false);
    assert.strictEqual(run('/home/src/app/src/a.js', change).violated, true);
    assert.strictEqual(run('/home/src/app/src/a.js', { folder: null }).violated, false);
  });
  it('a place, condition or exception that a path cannot confirm is not judged', () => {
    const tails = ['in handlers', 'in library code', 'in hot paths', 'in `render`', 'outside `src/log.js`', 'unless you must', 'except in tests', 'without a reason',
      'if you can avoid it', 'when parsing input', 'for user input', 'directly', 'where possible', 'more than once', 'on the server', 'from `./x`',
      '(tests are exempt)', '(except in tests)', '; it is fine in tests', ', use it only in tests', '. In tests it is allowed.', ', `src/x.js` wraps it',
      ', use `alert` only when debugging', ', use `alert` in tests', ', use `alert` mostly', ', use `alert` wherever possible', ', use `alert` after login', ', use `alert` by default', ', but scripts may', 'before `init`', 'instead of thinking', 'together with `alert`', '!== `alert`'];
    check(tails.map(t => [`Never use \`eval\` ${t}`, 'src/a.js', 'eval(s);', N]));
    check(['For `x`, never use `eval`', 'In handlers, never use `eval`', 'Handlers: never use `eval`', 'If you parse, never use `eval`', 'Never ever do `eval`',
      'Never use anything but `eval`', 'Never use more than one `eval`', 'Never use inline `eval`', 'Never stop using `eval`', 'Never forget `eval`',
      'Do not remove `eval`', 'Never avoid `eval`', "Don't worry: use `eval`"].map(r => [r, 'src/a.js', 'eval(s);', N]));
  });
  it('the lines, titles and items around a rule can limit it', () => {
    const js = ['src/a.js', 'eval(s);'];
    check([
      ['- Never use `eval`\n  unless the input is trusted', ...js, N],
      ['- Never use `eval`\nunless the input is trusted', ...js, N],
      ['- Never use `eval`,\n  use `parse` instead', ...js, V, { rule: 0 }],
      ['- Never use `eval`\n  - Exception: tests', ...js, N, { rule: 0 }],
      ['- Never use `eval`\n  - Use `parse` instead', ...js, V, { rule: 0 }],
      ['- In tests:\n  - Never use `eval`', ...js, N],
      ['- Security:\n  - Never use `eval`', ...js, V],
      ['# App\n\n## Tests\n\n- Never use `eval`', ...js, N],
      ['# App\n\n## Backend\n\n### Style\n\n- Never use `eval`', ...js, N],
      ['# App\n\n## Tests\n\n- Be quick\n\n## Code style\n\n- Never use `eval`', ...js, V],
      ['# App\n\n## Python\n\n- Never use `eval`', ...js, N],
      ['# App\n\n## JavaScript\n\n- Never use `eval`', ...js, V],
      ['For migrations:\n\n- Never use `eval`', ...js, N],
      ['**Tests**\n\n- Never use `eval`', ...js, N],
      ['In tests:\n\nNever use `eval`', ...js, N],
      ['When a test needs it, and only then, you may break this:\nNever use `eval`', ...js, N],
      ['This is about tests, where you should\nnever use `eval`', ...js, N],
      ['> Never use `eval`\n> unless it is a test', ...js, N, { rule: 0 }],
      ['Never use `eval`\nNever use `alert`', ...js, V, { rule: 0 }],
    ]);
  });
});

describe('what an edit can show', () => {
  it('a rule about an action is not judged, whatever name is in the edit', () => {
    const verbs = ['commit to', 'push to', 'merge into', 'deploy', 'run', 'delete', 'remove', 'rename', 'log', 'commit', 'install', 'rebase', 'expose', 'forget',
      'mix', 'hardcode', 'leave', 'skip', 'disable', 'read', 'share', 'print', 'touch the', 'write to', 'add to'];
    check(verbs.flatMap(v => ['Never', 'Do not', 'Avoid'].flatMap(not => [
      [`${not} ${v} \`main\`; branch first`, 'a.js', 'function main() {}', N],
      [`${not} ${v} \`main\``, 'a.js', 'main();', N],
    ])));
    check([
      ['Never `git push` to `main`', 'a.js', 'main();', N],
      ['Do not `rm -rf`', 'a.js', "exec('rm -rf x');", N],
      ['Never use `npm`, use `pnpm`', 'package.json', '"build": "npm ci"', N],
    ]);
  });
  it('a compound name is one name', () => {
    check([
      ['Never use `console.log`', 'a.js', "console.error('x');", F],
      ['Never use `console.log`', 'a.js', "logger.log('x');", F],
      ['Never use `console.log`', 'a.js', 'my.console.log(1);', N],
      ['Never use `console.log`', 'a.js', 'console.logger(1);', F],
      ['Never use `console.log`', 'a.js', 'window.console.log(1);', V],
      ['Never use `console.log`', 'a.js', 'p.then(console.log);', V],
      ['Never use `console.log`', 'a.js', 'console.log = jest.fn();', N],
      ['Never use `os.system`', 'a.py', "import os\nos.path.join('a')\nplatform.system()", F],
      ['Never use `Math.random()`', 'a.js', 'Math.floor(x); random();', F],
      ['Never use `fmt.Println`', 'a.go', 'fmt.Printf("x")', F],
      ['Never use `export default`', 'a.js', 'export const a = 1; // default', F],
      ['Never use `new Date()`', 'a.js', 'const f = (d) => new Map([[Date, d]]);', F],
      ['Never use `==`', 'a.js', 'if (a === b || c !== d || e <= f) go(x => x);', F],
      ['Never use `date-fns`', 'a.js', "const date = 1; import x from 'date-fns-tz';", CLEAR],
    ]);
  });
  it('the same name for another thing is not a violation', () => {
    check([
      ['Never use `any`', 'a.ts', 'expect(f).toBe(expect.any(String));', N],
      ['Never use `any`', 'a.ts', 'const any = 1; g(any);', N],
      ['Never use `any`', 'a.tsx', '<p>Choose any plan</p>', N],
      ['Never use `any`', 'a.tsx', '      any plan, as good as any,\n      is fine', N],
      ['Never use `any`', 'a.py', 'ok = any(xs)', N],
      ['Never use `eval`', 'a.js', 'await redis.eval(s);', N],
      ['Never use `eval`', 'a.js', 'await redis\n  .eval(s);', N],
      ['Never use `eval`', 'a.py', 'model.eval()', N],
      ['Never use `eval`', 'a.js', 'class A { eval(x) { return x; } }', N],
      ['Never use `eval`', 'a.js', 'function eval2() {}\nconst o = { eval: 1 };', N],
      ['Never use `eval`', 'a.ts', 'interface E { eval(x: string): void }', N],
      ['Never use `fetch`', 'a.js', "import { fetch } from './http';\nfetch('/x');", N],
      ['Never use `fetch`', 'a.js', "const { fetch } = useApi();\nfetch('/x');", N],
      ['Never use `fetch`', 'a.js', "export const f = ({ fetch }) => fetch('/x');", N],
      ['Never use `fetch`', 'a.js', 'function fetch(u) { return get(u); }', N],
      ['Never use `print`', 'a.py', "from rich import print\nprint('x')", N],
      ['Never use `print`', 'a.py', 'def print(x):\n    pass', N],
      ['Never use `open`', 'a.jsx', '<details open={isOpen} />', N],
      ['Never use `var`', 'a.css', '.a { color: var(--x); }', N],
      ['Never use `var`', 'a.js', 'const x = o.var;', N],
      ['Never use `enum`', 'a.ts', 'z.enum(["a"]);', N],
      ['Never use `class`', 'a.jsx', '<p class="x">class act</p>', N],
      ['Never use `moment`', 'a.js', "const moment = pick(); // a moment\nimport { x } from './moment';", N],
      ['Never use the `Foo` type', 'a.ts', 'new Foo();', N],
      ['Never use the `moment` library', 'a.js', 'at(moment);', N],
    ]);
  });
  it('a mention in a comment, a string or a document is not a violation', () => {
    check([
      ['Never use `eval`', 'a.js', '// eval(x) is gone', F],
      ['Never use `eval`', 'a.js', '/* eval(x)\n eval(y) */ go();', F],
      ['Never use `eval`', 'a.js', ' * eval(x) in a doc comment\n */\ngo();', F],
      ['Never use `eval`', 'a.js', "throw new Error('eval(x) is not allowed');", N],
      ['Never use `eval`', 'a.js', 'const s = `eval(x)`;', N],
      ['Never use `eval`', 'a.js', 'const s = `${eval(x)}`;', V],
      ['Never use `eval`', 'a.js', 'const re = /"/; const s = "eval(x)";', N],
      ['Never use `eval`', 'a.js', 'const re = /eval(x)/;', N],
      ['Never use `eval`', 'a.js', 'eval(x)`;', N],
      ['Never use `eval`', 'a.jsx', "<p>Don't call eval(x), it's 'eval(y)'</p>", N],
      ['Never use `eval`', 'a.jsx', '<code>eval(x)</code>', N],
      ['Never use `eval`', 'a.jsx', '  eval(x) is banned', N],
      ['Never use `console.log`', 'a.jsx', "<code>console.log('x')</code>", N],
      ['Never use `console.log`', 'a.jsx', 'Call console.log(x) to debug', N],
      ['Never use `eval`', 'a.py', '"""\neval(x)\n"""', N],
      ['Never use `eval`', 'a.py', '# eval(x)', F],
      ['Never use `eval`', 'a.go', 's := `eval(x)`', N],
      ['Never use `eval`', 'a.rs', 'let s = r#"a" eval(x) "#;', N],
      ['Never use `eval`', 'README.md', 'eval(x)', N],
      ['Never use `eval`', 'notes.txt', 'eval(x)', N],
      ['Never use `eval`', 'a.unknown', 'eval(x)', N],
      ['Never use `@ts-ignore`', 'a.ts', '// @ts-ignore\nf();', N],
      ['Never write `TODO`', 'a.js', '// TODO: later', N],
      ['Never use `eslint-disable`', 'a.js', '/* eslint-disable */', N],
    ]);
  });
  it('a rule about files looks at the file', () => {
    check([
      ['Never edit `.min.js` files', 'dist/a.min.js', 'x', V],
      ['Never edit generated `.min.js` files', 'dist/a.min.js', 'x', V],
      ['Never edit generated `.ts` files', 'src/a.ts', 'x', N],
      ['Never edit `.min.js` files', 'dist/a.min.js', 'x', N, { change: { kind: 'create' } }],
      ['Never edit `.min.js` files', 'dist/a.min.js', 'x', N, { change: { kind: undefined } }],
      ['Never edit `.min.js` files', 'build.js', "bundle('a.min.js');", F],
      ['Never edit `.env`', '.env', 'A=1', V],
      ['Never edit `.env`', 'sample.env', 'A=1', CLEAR],
      ['Never add `.js` files, use `.ts`', 'a.js', 'x', V, { change: { kind: 'create' } }],
      ['Never add `.js` files, use `.ts`', 'a.ts', 'x', F, { change: { kind: 'create' } }],
      ['Never add `.js` files, use `.ts`', 'a.js', 'x', N, { change: { kind: 'overwrite' } }],
      ['Never add `.js` files, use `.ts`', 'a.js', 'x', N, { change: { kind: undefined } }],
    ]);
  });
});

describe('only what the edit added counts', () => {
  const RULE = 'Never use `var`, use `const`';
  const run = (tool_name, tool_input, tool_response) => {
    const data = { tool_name, tool_input, tool_response };
    const [rule] = parseRules(`- ${RULE}`);
    const change = changeOf(data, ROOT);
    const r = judge(rule, path.join(ROOT, 'a.js'), change.added, change);
    return r.violated ? V : r.judged ? F : N;
  };
  const edit = (old_string, new_string, originalFile, more) => run('Edit', { old_string, new_string, ...more }, { originalFile });

  it('code that the edit repeats, moves, or takes away is not added', () => {
    assert.strictEqual(edit('var a = 1;', 'var a = 1;\nconst b = 2;', 'x();\nvar a = 1;\n'), N);
    assert.strictEqual(edit('var a = 1;\nvar b = 2;', 'const a = 1;\nvar b = 2;', 'var a = 1;\nvar b = 2;\n'), N);
    assert.strictEqual(edit('var a = 1;', 'const a = 1;', 'var a = 1;\n'), F);
    assert.strictEqual(edit('var a = 1;', 'var a = 1;\nvar b = 2;', 'x();\nvar a = 1;\n'), V);
  });
  it('the same holds when the earlier file is not known', () => {
    for (const response of [undefined, 'done', { originalFile: null }, { success: true }]) {
      assert.strictEqual(run('Edit', { old_string: 'var a = 1;', new_string: 'var a = 1; f();' }, response), N);
      assert.strictEqual(run('Edit', { old_string: 'x', new_string: 'var a = 1;' }, response), V);
    }
  });
  it('the whole file tells that the edit is inside a string or a comment', () => {
    assert.strictEqual(edit('old', 'var a = 1;', 'const s = `\nold\n`;'), N);
    assert.strictEqual(edit('old', 'var a = 1;', '/*\nold\n*/'), N);
    assert.strictEqual(edit('old', 'var a = 1;', '/* a */\nold\n'), V);
  });
  it('replace_all, several edits and $ in the new text', () => {
    assert.strictEqual(edit('let ', 'var ', 'let a = 1;\nlet b = 2;\n', { replace_all: true }), V);
    assert.strictEqual(edit('let a', 'var a', 'let a = 1;\nlet a2 = 2;\n', { replace_all: true }), V);
    assert.strictEqual(edit('A', "$'$&var a = 1;", 'A\n'), N);
    const edits = [{ old_string: 'a', new_string: 'b' }, { old_string: 'b', new_string: 'var c = 1;' }];
    assert.strictEqual(run('MultiEdit', { edits }, { originalFile: 'a\n' }), V);
  });
  it('an edit without old text may make the file, so it is not an edit of one', () => {
    assert.strictEqual(changeOf({ tool_name: 'Edit', tool_input: { old_string: '', new_string: 'x' } }, ROOT).kind, undefined);
    assert.strictEqual(changeOf({ tool_name: 'Edit', tool_input: { old_string: 'a', new_string: 'x' } }, ROOT).kind, 'edit');
  });
  it('a rewritten file counts only what is new, and nothing when the old one is not known', () => {
    const content = 'var a = 1;\nf();\n';
    assert.strictEqual(run('Write', { content }, { type: 'update', originalFile: 'var a = 1;\n' }), N);
    assert.strictEqual(run('Write', { content }, { type: 'update', originalFile: 'f();\n' }), V);
    assert.strictEqual(run('Write', { content }, { type: 'update', originalFile: null }), N);
    assert.strictEqual(run('Write', { content }, { type: 'create', originalFile: null }), V);
  });
});

describe('the reported rules, through the hook', () => {
  let home; let repo;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-judge-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-judge-repo-'));
  });
  afterEach(() => { for (const d of [home, repo]) fs.rmSync(d, { recursive: true, force: true }); });

  const node = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], {
    input, cwd: repo, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
  }).stdout;
  const write = (file, content) => node([], JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 's', cwd: repo,
    tool_input: { file_path: path.join(repo, file), content }, tool_response: { type: 'create', originalFile: null },
  }));
  const rules = text => fs.writeFileSync(path.join(repo, 'CLAUDE.md'), text);
  const ledgerFile = () => {
    const dir = path.join(home, '.claude', 'dead-rules-audit', 'projects');
    return path.join(dir, fs.readdirSync(dir)[0]);
  };

  it('a rule that was followed every time is not listed for promotion', () => {
    rules('- Never use `var`, use `const` instead\n- Never use `console.log` in src\n- Never commit to `main`; branch first\n');
    for (let i = 0; i < 4; i += 1) write(`src/a${i}.js`, `const x${i} = 0;\nconsole.error('boom');\nfunction main() {}\n`);
    const card = node(['--render']);
    assert.match(card, /Never use var, use const instead +4 +0 +100%/);
    assert.match(card, /Never use console\.log in src +4 +0 +100%/);
    assert.match(card, /Never commit to main; branch first +4 +0 +n\/a +· advisory/);
    assert.doesNotMatch(card, /promot/);
  });
  it('a rule that was broken every time still is', () => {
    rules('- Never use `var`, use `const` instead\n- Never use `console.log` in src\n');
    for (let i = 0; i < 3; i += 1) write(`src/a${i}.js`, `var x${i} = 0;\nconsole.log(x${i});\n`);
    const card = node(['--render']);
    assert.match(card, /#1 "Never use var, use const instead": violated 3\/3/);
    assert.match(card, /#2 "Never use console\.log in src": violated 3\/3/);
  });
  it('verdicts of versions up to 1.0.5 are set aside, the rest of the ledger goes on', () => {
    rules('- Never use `var`, use `const` instead\n');
    write('a.js', 'const x = 0;');
    const old = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    delete old.judgement;
    const [key] = Object.keys(old.rules);
    Object.assign(old.rules[key], { relevant: 4, judged: 4, violated: 4 });
    Object.assign(old, { diffs: 4, sessions: 2 });
    fs.writeFileSync(ledgerFile(), JSON.stringify(old));
    const card = node(['--render']);
    assert.match(card, /4 diffs observed · 2 sessions/);
    assert.match(card, /Never use var, use const instead +4 +0 +n\/a/);
    assert.doesNotMatch(card, /promot/);
    write('b.js', 'var y = 0;');
    write('c.js', 'const y = 0;');
    const { relevant, judged, violated, earlier } = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).rules[key];
    assert.deepStrictEqual({ relevant, judged, violated, earlier }, { relevant: 6, judged: 2, violated: 1, earlier: { judged: 4, violated: 4 } });
  });
});

describe('long and odd input', () => {
  it('code spans keep their underscores and stars', () => {
    check([
      ['Never use `my_call`', 'a.py', 'my_call()', V],
      ['Never use `import *`', 'a.py', 'from os import *', V],
      ['__Never__ use `my_call`', 'a.py', 'mycall()', CLEAR],
    ]);
  });
  it('100,000 characters of any one pattern are read to the end', () => {
    const names = ['any', 'as any', 'eval', 'console.log', '.then()', 'var', 'enum', '@A', 'export default', '<img>', '==', 'new Date()', 'import *', 'innerHTML', 'moment'];
    const rules = parseRules(names.map(n => `- Never use \`${n}\``).join('\n'));
    assert.ok(rules.every(r => r.ban));
    const seeds = ['(', '(/', '/[(', '*/', '`', '`${', '"', ' ', '\n', ' * ', 'as any ', '<any', 'eval(', 'eval<a', 'console.log(', '.then(', 'import ', 'import a from ',
      'var a', 'for (var ', 'enum A ', '  @A', 'export  default', '<img', '= =', 'new Date(', 'type A = ', '([{'];
    for (const seed of seeds) {
      const text = seed.repeat(Math.ceil(1e5 / seed.length));
      for (const file of ['a.tsx', 'a.py', 'a.go']) for (const rule of rules) outcomeOf(rule, file, text);
    }
    for (const seed of ['`a`, ', '`a` or ', 'never use ', 'the ', '; ', ', ', '(', ' ', 'in `.ts` ', 'and ']) {
      for (const start of ['', 'Never use `a`', 'Never use `a`, use ']) parseBan(start + seed.repeat(Math.ceil(1e5 / seed.length)));
    }
  });
  function outcomeOf(rule, file, text) {
    return judge(rule, path.join(ROOT, file), text);
  }
});
