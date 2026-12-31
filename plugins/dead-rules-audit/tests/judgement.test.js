#!/usr/bin/env node
/**
 * Tests for how dead-rules-audit judges an edit: a rule is violated only when the edit
 * proves that the code it forbids was added, and is not judged when anything is in doubt.
 *
 * Run: node --test plugins/dead-rules-audit/tests/judgement.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../../../tests/isolate.js');
const SCRIPT = path.join(__dirname, '../dead-rules-audit.js');
const { parseRules, judge, changeOf } = require(SCRIPT);

const V = 'violated';
const F = 'followed';
const N = 'not judged';
const ROOT = path.resolve('/work/app');

const asMarkdown = (md) => (/^[-#>*\d]|\n/.test(md) ? md : `- ${md}`);
const verdictOf = (r) => (r.violated ? V : r.judged ? F : N);

// The verdict of one rule of a CLAUDE.md (the last, unless said) on one change.
function outcome(md, file, change, which) {
  const rules = parseRules(asMarkdown(md));
  const rule = rules[which === undefined ? rules.length - 1 : which];
  assert.ok(rule, `no rule in: ${md}`);
  return verdictOf(judge(rule, path.resolve(ROOT, file), change.added, { folder: ROOT, ...change }));
}
const created = (text) => ({ added: text, before: '', after: text, kind: 'create' });
const rewritten = (before, after) => ({ added: after, before, after, kind: 'overwrite' });

// Rows of [rule, file, text of a new file, verdict, which rule], all reported at once.
function check(rows) {
  const wrong = rows.map(([md, file, text, want, which]) => [outcome(md, file, typeof text === 'string' ? created(text) : text, which), want, md, file, text])
    .filter(([got, want]) => (want === 'no violation' ? got === V : got !== want))
    .map(([got, want, ...row]) => `${got}, expected ${want}: ${JSON.stringify(row)}`);
  assert.deepStrictEqual(wrong.slice(0, 20), []);
}
const CLEAR = 'no violation';

// Every kind of ban, with uses of it as separate tokens.
const KINDS = [
  ['`eval`', 'a.js', ['eval ( x )', 'const r = eval ( x )', 'if ( a ) { eval ( x ) }', 'return eval ( x ) + 1']],
  ['`fetch`', 'a.ts', ['fetch ( x )', 'const r = await fetch ( x )', 'function f ( ) { fetch ( x ) }']],
  ['`print`', 'a.py', ['print ( x )', 'y = print ( x )']],
  ['`console.log`', 'a.js', ['console . log ( x )', 'p . then ( console . log )', 'a && console ?. log ( x )']],
  ['`process.env`', 'a.ts', ['const p = process . env . PORT']],
  ['`Date.now()`', 'a.js', ['const t = Date . now ( )']],
  ['`os.system`', 'a.py', ['import os \n os . system ( x )']],
  ['`.then()`', 'a.js', ['load ( ) . then ( go )']],
  ['`moment`', 'a.js', ["import moment from 'moment'", "const m = require ( 'moment' )", "import { a , b } from 'moment'"]],
  ['`date-fns`', 'a.ts', ["import { format } from 'date-fns'", "import ( 'date-fns' )"]],
  ['`requests`', 'a.py', ['import requests', 'from requests import get']],
  ['`var`', 'a.js', ['var x = 1', 'var x', 'for ( var i = 0 ; i < 3 ; i ++ ) { }', 'var { a } = b']],
  ['`let`', 'a.ts', ['let x : number = 1', 'for ( let i of xs ) { }']],
  ['`enum`', 'a.ts', ['enum Color { Red }', 'export const enum Color { Red }']],
  ['`==`', 'a.js', ['if ( a == b ) { }', 'const c = a == b']],
  ['`!=`', 'a.ts', ['if ( a != b ) { }']],
  ['`new Date()`', 'a.js', ['const d = new Date ( )']],
  ['`export default`', 'a.js', ['export default a', 'export default function ( ) { }']],
  ['`import *`', 'a.ts', ["import * as a from 'a'"]],
  ['`import *`', 'a.py', ['from a import *']],
  ['`any`', 'a.ts', ['let v : any = f ( )', 'g ( x as any )', 'function f ( a : any , b ? : any ) { }', 'let v : any [ ]']],
  ['`as any`', 'a.ts', ['g ( x as any )', 'const v = ( x as any ) . y']],
];

describe('formatting', () => {
  // The same tokens with other spacing, line breaks, semicolons and neighbours, and with
  // the code in a comment, in a string, and its first word as a property beside it.
  function layouts(code, file) {
    const mark = file.endsWith('.py') ? '#' : '//';
    const flat = code.replace(/\n/g, '');
    const word = /[a-zA-Z]+/.exec(flat)[0];
    const line = 'other ( )';
    const join = (gap) => code.split(' ').reduce((text, t) => text + (/[\w$]$/.test(text) && /^[\w$]/.test(t) ? gap || ' ' : gap) + t);
    const forms = ['', ' ', '\n', '  \t', '\n\n    ', '\r\n'].map(join);
    return forms.flatMap(f => [f, f + ';', `${f}\n${line}\n`, `${line}\n${f}\n`, `${line};\n    ${f};\n`, `${line}\n\n${f}`,
      `${f}\n${mark} ${flat}\n`, `${f}\nz.${word}\n`, `z.${word};\n${f}\nz = "${flat.replace(/"/g, '')}"`]);
  }
  it('of forbidden code that is there already is never a violation', () => {
    const bad = [];
    let pairs = 0;
    for (const [code, file, uses] of KINDS) {
      const [rule] = parseRules(`- Never use ${code}`);
      for (const use of uses) {
        const all = layouts(use, file);
        for (const before of all) {
          for (const after of all) {
            pairs += 1;
            if (judge(rule, path.join(ROOT, file), after, { ...rewritten(before, after), folder: ROOT }).violated) bad.push([code, before, after]);
          }
        }
      }
    }
    assert.ok(pairs > 50000);
    assert.deepStrictEqual(bad.slice(0, 5), []);
  });
  it('of a string, a path or a regular expression that is there already is never a violation', () => {
    // Each group says one thing in several ways. Going from any of them to any other adds nothing.
    const split = (q, m) => [`${q}${m}${q}`, `${q}${m.slice(0, 2)}${q} + ${q}${m.slice(2)}${q}`, `${q}${m.slice(0, 2)}${q}+${q}${m.slice(2)}${q}`, `${q}${q} + ${q}${m}${q}`, `(${q}${m}${q})`,
      `${q}\\${m}${q}`, `${q}\\x${m.charCodeAt(0).toString(16)}${m.slice(1)}${q}`, `\`${m}\``, `\`\${'${m[0]}'}${m.slice(1)}\``];
    const strings = (m) => ["'", '"'].flatMap(q => split(q, m));
    const groups = [];
    for (const m of ['moment', 'fs', 'date-fns']) {
      for (const load of ['require', 'import']) groups.push([[`Never import \`${m}\``, `Never use the \`${m}\` package`], 'a.js', strings(m).map(x => `const a = ${load}(${x});`)]);
      groups.push([[`Never import \`${m}\`, use \`${m}-es\``, `Never import \`${m}\``], 'a.ts', [...strings(`${m}-es`), ...[`'${m}' + '-es'`, `"${m}" + "-es"`, `'${m}'+'-es'`, `\`${m}\` + '-es'`, `'${m}'.concat('-es')`]].map(x => `const a = import(${x});`)]);
    }
    for (const [o, k, rest] of [['console', 'log', '(1);'], ['process', 'env', '.A;'], ['Date', 'now', '();'], ['p', 'then', '(f);']]) {
      groups.push([[`Never use \`${o === 'p' ? '.then()' : `${o}.${k}`}\``], 'a.js', [`x = ${o}.${k}${rest}`, ...strings(k).map(q => `x = ${o}[${q}]${rest}`)]]);
    }
    for (const code of ['==', '!=']) {
      groups.push([[`Never use \`${code}\``], 'a.js', [`r = /a${code}b/;`, `r = new RegExp('a${code}b');`, `r = new RegExp("a" + "${code}b");`, `r = RegExp(\`a${code}b\`);`, `r = /a[${code[0]}]${code[1]}b/;`]]);
    }
    for (const file of ['a.css', 'a.scss', 'a.less']) {
      groups.push([['Never use `!important`'], file, ['"/i/a!important.svg"', "'/i/a!important.svg'", '/i/a!important.svg', ' /i/a!important.svg ', '/i/a\\!important.svg'].map(u => `.a { background: url(${u}); }`)]);
    }
    const bad = [];
    for (const [rules, file, all] of groups) for (const rule of rules) for (const before of all) for (const after of all) if (outcome(rule, file, rewritten(before, after)) === V) bad.push([rule, before, after]);
    assert.deepStrictEqual(bad.slice(0, 5), []);
  });
  it('does not hide forbidden code that is new', () => {
    const rows = KINDS.flatMap(([code, file, uses]) => uses.flatMap(use => [
      [`Never use ${code}`, file, use, V],
      [`Never use ${code}`, file, use.replace(/ ([(.,:;)\]])/g, '$1').replace(/([(.])(?: )/g, '$1'), V],
      [`Never use ${code}`, file, rewritten(use, `${use}\n${use}\n`), V],
    ])).filter(([, file, text]) => !(file === 'a.py' && typeof text !== 'string' && text.after.includes('import os')));
    check(rows);
  });
});

describe('the forbidden code and the other code in a rule', () => {
  // {X} is forbidden, {Y} is not.
  const TEMPLATES = ['Never use {X}, use {Y} instead', 'Never use {X}; use {Y}', 'Do not use {X}. Use {Y}.', "Don't use {X} (use {Y})", 'Avoid {X}, prefer {Y}',
    'Avoid using {X}: use {Y} instead', 'Never use {X} - always use {Y}', '**Never** use {X}, use the {Y} helper', 'Use {Y}, never {X}', 'Always use {Y}; never use {X}',
    'You must not use {X}. Please use {Y}.', 'Never use {X} here, use {Y}'];
  it('adding the replacement is never a violation, adding the forbidden code is', () => {
    const rows = [];
    for (const [i, [x, file, [use]]] of KINDS.entries()) {
      for (const [y, , [useY]] of [KINDS[(i + 1) % KINDS.length], KINDS[(i + 7) % KINDS.length]]) {
        if (x === y || (x.includes('any') && y.includes('any'))) continue;
        for (const t of TEMPLATES) {
          const rule = t.replace('{X}', x).replace('{Y}', y);
          rows.push([rule, file, use, V], [rule, file, useY, CLEAR]);
        }
      }
    }
    assert.ok(rows.length > 1000);
    check(rows);
  });
  it('a list forbids each part only when it says "or"', () => {
    check([
      ['Never use `var` or `let`, use `const`', 'a.js', 'let x = 1;', V],
      ['Never use `var` or `let`, use `const`', 'a.js', 'const x = 1;', F],
      ['Never use `alert`, `confirm`, or `prompt`', 'a.js', 'prompt("x");', V],
      ['Never use `alert`/`confirm`', 'a.js', 'confirm("x");', V],
      ['Never use `eval` and `alert`', 'a.js', 'alert(1);', N],
      ['Never use `alert`, `confirm` instead', 'a.js', 'confirm(1);', N],
      ['Never use `alert`, `confirm`', 'a.js', 'confirm(1);', N],
      ['Never use `eval` or `myHelper`', 'a.js', 'eval(1);', N],
    ]);
  });
  it('a replacement that contains the forbidden code is not judged', () => {
    check([
      ['Never use `fetch`, use `api.fetch`', 'a.js', 'fetch(x);', N],
      ['Never use `console.log`, use `console.log.bind`', 'a.js', 'console.log(1);', N],
      ['Never import `fs`, use `fs/promises`', 'a.js', "import fs from 'fs/promises';", CLEAR],
      ['Never import `fs`, use `fs/promises`', 'a.js', "import fs from 'fs';", V],
      ['Never use `lodash`, use `lodash-es`', 'a.js', "import { map } from 'lodash-es';", CLEAR],
      ['Never use `any`, use `unknown`, not `object`', 'a.ts', 'let v: any;', V],
      ['Never use `any`, use `unknown`, not `object`', 'a.ts', 'let v: object; let w: unknown;', N],
    ]);
  });
});

describe('which role a name has', () => {
  it('a rule about a module looks at the source of an import, not at the names', () => {
    const rows = [];
    for (const m of ['fs', 'moment', 'lodash', 'config']) {
      for (const rule of [`Never import from \`${m}\`, use \`memfs\` instead`, `Never import \`${m}\``, `Never use the \`${m}\` library`]) {
        for (const text of [`import { ${m} } from 'memfs';`, `import ${m} from './x';`, `import * as ${m} from 'memfs';`, `import { a as ${m} } from 'memfs';`,
          `export { ${m} } from 'memfs';`, `const { ${m} } = require('memfs');`, `const ${m} = load('${m}');`, `import a from '${m}/sub';`, `import a from './${m}';`,
          `${m}('${m}');`, `const s = "import ${m} from '${m}'";`, `x.require('${m}');`, `const require = make(); require('${m}');`]) rows.push([rule, 'a.ts', text, CLEAR]);
        for (const text of [`from memfs import ${m}`, `import memfs as ${m}`, `from . import ${m}`, `from ${m}.sub import a`, `from .${m} import a`, `${m} = load('${m}')`]) {
          rows.push([rule, 'a.py', text, CLEAR]);
        }
        rows.push([rule, 'a.ts', `import a from '${m}';`, V], [rule, 'a.py', `from ${m} import a`, V]);
      }
    }
    check(rows);
  });
  it('a type counts only where nothing but a type can be', () => {
    const others = ['import { some as any } from "x";', 'import { a, some as any } from "x";', 'import { type some as any } from "x";', 'import * as any from "x";',
      'export { some as any };', 'export { "some" as any };', 'export { a, some as any } from "x";', 'function flags(any: boolean) { return { enabled: any }; }',
      'const { enabled: any } = flags; use({ on: any });', 'const any = 1; use(any, [any], any > 2);', 'use(a ? b : any);', 'use(a ? (b) : any);', 'use(a < b, any > c);',
      'use(a < any, b);', 'switch (x) { case any: go(); }', 'any: for (;;) break any;', 'expect.any(String); z.any();', 'x = { any: 1, b: any };', 'class A { any = 1; }',
      '// let v: any', '"let v: any"', '`x as any`', 'use(any[0]);', 'const o = { type: any };', 'const type = { a: any };'];
    check([...others, 'x = <any>y;', 'interface A { b: any }', 'type M = Record<string, any>;', 'function f(): any { }'].flatMap(text => ['Never use the `any` type', 'Never use `any`', 'Never use `as any`'].map(rule => [rule, 'a.ts', text, CLEAR])));
    check(['a.js', 'a.py', 'a.tsx'].map(file => ['Never use `any`', file, 'let v: any = 1;', N]));
  });
  it('a rule about calling is broken by a call only', () => {
    const rows = [];
    for (const name of ['fetch', 'alert', 'console.log', 'Date.now']) {
      const last = name.split('.').pop();
      for (const rule of [`Never call \`${name}\``, `Never use \`${name}()\``, `Never use the \`${name}\` function`]) {
        rows.push([rule, 'a.ts', `class A extends mixin(B) { ${last}(1); }`, CLEAR]);
        for (const text of [`f(<Widget ${last}={true} />);`, `const o = { ${last}: true };`, `o.${last} = true;`, `const f = ${name};`, `use(${name});`, `x.${last}();`,
          `class A { ${last}() {} }`, `class A { static ${last}(x) { return x; } }`, `const o = { ${last}(x) { return x; } };`]) rows.push([rule, 'a.js', text, CLEAR]);
        for (const text of [`interface A { ${last}(x: string): void }`, `interface A { b: string; ${last}(); }`, `type A = { ${last}(); };`, `let a: { ${last}(); };`,
          `declare function ${last}(x: string): void;`, `type F = () => { ${last}(); };`, `let f: (a: A) => { ${last}(x); b: B };`, `abstract class A { abstract ${last}(): void; }`, `class A { ${last}(x: string);\n ${last}(x) {} }`]) rows.push([rule, 'a.ts', text, CLEAR]);
        rows.push([rule, 'a.js', `${name}(1);`, V], [rule, 'a.ts', `function f() { ${name}(1); }`, V]);
      }
    }
    for (const rule of ['Never call `debug`', 'Never use `debug()`', 'Never use `debug`']) for (const text of ['<W debug={true} />', 'debug(1);', 'o.debug = 1;']) rows.push([rule, 'a.js', text, CLEAR]);
    check(rows);
  });
  it('a name that the file may have redefined is not judged', () => {
    const js = ['function send(NAME) { USE }', 'const send = (NAME) => { USE };', 'const send = NAME => { USE };', 'const send = async (a, { NAME }) => { USE };', 'const NAME = make(); USE',
      'const { NAME } = make(); USE', 'const { a: NAME } = make(); USE', 'let a, NAME; USE', 'function NAME() {} USE', 'class NAME {} USE', "import NAME from 'x'; USE", "import { NAME } from './x'; USE",
      "import { a as NAME } from 'x'; USE", "import * as NAME from 'x'; USE", 'try { a(); } catch (NAME) { USE }', 'for (const NAME of xs) { USE }', 'function f(NAME = a) { USE }', 'function f(...NAME) { USE }'];
    js.push('globalThis.NAME = mine; USE', "window['NAME'] = mine; USE", 'Object.assign(global, { NAME: mine }); USE', "vi.stubGlobal('NAME', mine); USE");
    const ts = ['function send(NAME: Fetcher) { USE }', 'function send(a: A, NAME?: Fetcher): void { USE }', 'class A { constructor(private NAME: Fetcher) { USE } }', 'declare const NAME: X; USE',
      "import type { NAME } from 'x'; USE", 'enum NAME { A } USE', 'namespace NAME { } USE'];
    const py = ['def send(NAME):\n    USE', 'def send(a, NAME=None):\n    USE', 'def send(NAME: Printer):\n    USE', 'NAME = make()\nUSE', 'from x import NAME\nUSE', 'from x import a as NAME\nUSE',
      'from x import *\nUSE', 'for NAME in xs:\n    USE', 'with a() as NAME:\n    USE', 'def NAME(x):\n    pass\nUSE', 'class NAME:\n    pass\nUSE', 'f = lambda NAME: USE', '(NAME := make())\nUSE', 'a, NAME = make()\nUSE'];
    const names = [['fetch', 'fetch(url);'], ['eval', 'eval(x);'], ['console', 'console.log(x);', 'console.log'], ['process', 'f(process.env.A);', 'process.env']];
    const rows = [];
    for (const [name, use, code = name] of names) {
      const fill = (t) => t.replace('NAME', name).replace('USE', use);
      for (const t of js) rows.push([`Never use \`${code}\``, 'a.js', fill(t), CLEAR], [`Never use \`${code}\``, 'a.ts', fill(t), CLEAR]);
      for (const t of ts) rows.push([`Never use \`${code}\``, 'a.ts', fill(t), CLEAR]);
      rows.push([`Never use \`${code}\``, 'a.js', use, V], [`Never use \`${code}\``, 'a.ts', use, V]);
    }
    for (const [name, use, code = name] of [['print', 'print(x)'], ['open', 'open(x)'], ['os', 'os.system(x)', 'os.system']]) {
      for (const t of py) rows.push([`Never use \`${code}\``, 'a.py', `import os\n${t.replace('NAME', name).replace('USE', use)}`, CLEAR]);
      rows.push([`Never use \`${code}\``, 'a.py', `import os\n${use}`, V]);
    }
    rows.push(['Never use `os.system`', 'a.py', 'os.system(x)', N], ['Never use `print`', 'a.js', 'print(x);', N], ['Never use `myHelper`', 'a.js', 'myHelper(x);', N]);
    check(rows);
  });
});

describe('where a rule applies', () => {
  it('a place counts only when the path shows it, and is never widened', () => {
    check([
      ['Never use `eval` in `.ts` files', 'a.ts', 'const a = 1;', F],
      ['Never use `eval` in `.ts` files', 'a.ts', 'eval(s);', V],
      ['Never use `eval` in `.ts` files', 'a.js', 'eval(s);', N],
      ['Never use `eval` in `*.ts` or `*.js` files', 'a.js', 'eval(s);', V],
      ['Never use `eval` in Python', 'a.py', 'eval(1)', V],
      ['Never use `eval` in Python', 'a.js', 'eval(1);', N],
      ['In TypeScript, never use `eval`', 'a.js', 'eval(1);', N],
      ['Never use `console.log` in src', 'src/a.js', "console.error('boom');", F],
      ['Never use `console.log` in src', 'src/a.js', 'console.log(1);', V],
      ['Never use `console.log` in src', 'scripts/a.js', 'console.log(1);', N],
      ['Never use `console.log` in src', 'packages/x/src/a.js', 'console.log(1);', N],
      ['Never use `console.log` in `src/api/`', 'src/api/a.js', 'console.log(1);', V],
      ['Never use `console.log` in `src/api/`', 'src/a.js', 'console.log(1);', N],
      ['Never use `eval` in SRC', 'src/a.js', 'eval(1);', N],
    ]);
    const narrow = ['in tests', 'in unit tests', 'in integration tests', 'in production', 'in production code', 'in prod', 'in component tests', 'in Go', 'in React', 'in new files', 'in shared code'];
    const files = ['a.js', 'src/a.js', 'src/a.test.js', 'e2e/login.spec.js', 'cypress/login.cy.js', 'test/unit/a.test.js'];
    check(narrow.flatMap(place => files.map(file => [`Never use \`eval\` ${place}`, file, 'eval(1);', N])));
  });
  it('every title and paragraph above or beside a rule can limit it', () => {
    const scopes = ['Production code only', 'Production', 'Tests', 'Unit tests', 'Backend', 'Backend guide', 'Browser bundle', 'Payments', 'Go', 'Logging', 'Error handling', 'For migrations', 'New modules', 'Legacy', 'Release scripts', 'Acme'];
    const places = [(t) => `# ${t}\n\n`, (t) => `# ${t}\n\n## Style\n\n`, (t) => `# Project\n\n## ${t}\n\n`, (t) => `# Project\n\n## ${t}\n\n### Rules\n\n`, (t) => `## Style\n\n# ${t}\n\n`,
      (t) => `${t}:\n\n`, (t) => `**${t}**\n\n`, (t) => `# Project\n\n${t}.\n\n`, (t) => `${t}\n\n## Rules\n\n`.replace(/^/, '# Project\n\n'), (t) => `- ${t}:\n  `, (t) => `- ${t}\n`, (t) => `###### ${t}\n\n`];
    check(scopes.flatMap(t => places.flatMap(at => ['src/a.js', 'test/assert.test.js'].map(f => [`${at(t)}- Never use \`==\``, f, 'const empty = value==null;', N]))));
    check(scopes.flatMap(t => [`- Never use \`==\`\n\n${t}.`, `- Never use \`==\`\n- ${t} is free.`, `- Never use \`==\`\n\n## More\n\n- Use whatever you like in ${t}`].map(md => [md, 'a.js', 'x = a==b;', N, 0])));
    for (const t of ['# Python', '# Python style', '# Project\n\n## Python', '# Python\n\n## Style', 'Python:', '**Python**']) {
      check([[`${t}\n\n- Never use \`eval\``, 'a.js', 'eval(1);', N], [`${t}\n\n- Never use \`eval\``, 'a.py', 'eval(1)', V]]);
    }
    const neutral = ['# CLAUDE.md', '# Project rules', '# Project\n\n## Code style', '# Project\n\n## Tests\n\n- Be quick\n\n## JavaScript',
      '# CLAUDE.md\n\nThis file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.\n\n## Rules'];
    check(neutral.map(t => [`${t}\n\n- Never use \`eval\``, 'a.js', 'eval(1);', V]));
  });
  it('a title may be the name of the project', () => {
    const run = (title, name) => parseRules(`# ${title}\n\n- Never use \`eval\``, name)[0].ban !== null;
    assert.deepStrictEqual([run('Acme Web', 'acme-web'), run('AcmeWeb', 'acme-web'), run('acme-web style guide', 'acme-web'), run('Acme Web rules', 'acme-web'), run('Acme Web', 'mono/acme-web')], [true, true, false, true, true]);
    assert.deepStrictEqual([run('Acme Web', ''), run('Acme Web tests', 'acme-web'), run('Acme', 'shop'), run('Production', 'acme-production'), run('Project\n\n## Tests', 'tests')], [false, false, false, false, false]);
  });
  it('a path that differs in anything, case too, is another path', () => {
    const rows = [];
    for (const [folder, others] of [['src/ui', ['src/UI', 'Src/ui', 'SRC/UI', 'src/ui2', 'src/u', 'src', 'x/src/ui']], ['src/', ['Src', 'SRC', 'source', 'x/src']], ['Lib/Core', ['lib/core', 'Lib/core', 'lib/Core']]]) {
      const dir = folder.replace(/\/$/, '');
      rows.push([`Never use \`==\` in \`${folder}\``, `${dir}/page.js`, 'x = a==b;', V], ...others.map(o => [`Never use \`==\` in \`${folder}\``, `${o}/page.js`, 'x = a==b;', N]));
    }
    for (const [ext, others] of [['.ts', ['a.TS', 'a.Ts', 'a.ts.js', 'a.mts']], ['.js', ['a.JS', 'a.cjs']]]) rows.push([`Never use \`==\` in \`${ext}\` files`, `a${ext}`, 'x = a==b;', V], ...others.map(f => [`Never use \`==\` in \`${ext}\` files`, f, 'x = a==b;', N]));
    const edit = { ...rewritten('x', 'y'), kind: 'edit' };
    rows.push(['Never edit `.min.js` files', 'a.min.js', edit, V], ['Never edit `.min.js` files', 'a.MIN.js', edit, CLEAR], ['Never edit `.env`', '.ENV', edit, CLEAR], ['Never use `==` in Src', 'src/a.js', 'x = a==b;', N], ['Never use `==` in src/UI', 'src/ui/a.js', 'x = a==b;', N]);
    check(rows);
  });
  it('a folder is looked for in the project, not in the path to it', () => {
    const [rule] = parseRules('- Never use `eval` in src');
    const run = (file, folder) => verdictOf(judge(rule, path.resolve(file), 'eval(s);', { ...created('eval(s);'), folder }));
    const folder = path.resolve('/home/src/app');
    assert.strictEqual(run('/home/src/app/tools/a.js', folder), N);
    assert.strictEqual(run('/home/src/app/src/a.js', folder), V);
    assert.strictEqual(run('/home/src/app/src/a.js', null), N);
  });
  it('a condition or exception is not judged, wherever it stands', () => {
    const limits = ['unless the input is trusted', 'except in tests', 'Except in tests.', 'if you can avoid it', 'when parsing input', 'Exception: `src/x.js`.', 'Tests are exempt.', 'where possible'];
    const layouts = [(l) => `- Never use \`eval\` ${l}`, (l) => `- Never use \`eval\`, ${l}`, (l) => `- Never use \`eval\` (${l})`, (l) => `- Never use \`eval\`. ${l}`,
      (l) => `- Never use \`eval\`\n  ${l}`, (l) => `- Never use \`eval\`\n${l}`, (l) => `- Never use \`eval\`\n\n  ${l}`, (l) => `- Never use \`eval\`\n\n    ${l}`, (l) => `1. Never use \`eval\`\n\n   ${l}`,
      (l) => `- Never use \`eval\`\n\n\n  ${l}`, (l) => `- Never use \`eval\`,\n  use \`parse\`\n\n  ${l}`, (l) => `- Never use \`eval\`\n  - ${l}`, (l) => `- Never use \`eval\`\n\n  - ${l}`,
      (l) => `- Never use \`eval\`\n  ${l.split(' ')[0]}\n  ${l.split(' ').slice(1).join(' ')}`, (l) => `> Never use \`eval\`\n> ${l}`, (l) => `Never use \`eval\`\n${l}`];
    check(limits.flatMap(l => layouts.map(at => [at(l), 'src/a.js', 'eval(s);', N, 0])));
    check([
      ['- Never use `eval`\n\nTests are exempt.', 'a.js', 'eval(s);', N, 0],
      ['These rules apply to `api/` only.\n\n- Never use `eval`', 'a.js', 'eval(s);', N],
      ['- Never use `eval`\n- Exempt: tests', 'a.js', 'eval(s);', N, 0],
      ['## Rules\n\n- Never use `console.log`\n\n## Scripts\n\n- `console.log` is fine here', 'a.js', 'console.log(1);', N, 0],
      ['## Rules\n\n- Never use `eval`\n\n## Exceptions\n\n- Tests', 'a.js', 'eval(1);', N, 0],
      ['## Rules\n\n- Never use `eval`\n\n## Scripts\n\nThe style rules do not count here.', 'a.js', 'eval(1);', N, 0],
      ['- Never use `console.log`\n- Use `logger` instead of `console.log`', 'a.js', 'console.log(1);', V, 0],
      ['- When parsing input,\n  never use `eval`', 'a.js', 'eval(s);', N, 0],
      ['- Never use `eval`,\n  use `parse` instead', 'a.js', 'eval(s);', V, 0],
      ['- Never use `eval`\n\n  Use `parse` instead.', 'a.js', 'eval(s);', V, 0],
      ['- Never use `eval`\n  - Use `parse` instead', 'a.js', 'eval(s);', V, 0],
      ['- Never use `eval`\n- Write tests for new code', 'a.js', 'eval(s);', V, 0],
      ['Never use `eval`\nNever use `alert`', 'a.js', 'eval(s);', V, 0],
    ].filter(([md, , , , which]) => parseRules(md)[which || 0]));
    const tails = ['in handlers', 'in library code', 'in `render`', 'outside `src/log.js`', 'without a reason', 'for user input', 'directly', 'more than once', 'on the server', 'from `./x`', '; it is fine in tests',
      ', use it only in tests', ', `src/x.js` wraps it', ', use `alert` only when debugging', ', use `alert` mostly', ', use `alert` by default', ', use `alert` after login', ', but scripts may', 'before `init`',
      'together with `alert`'];
    check(tails.map(t => [`Never use \`eval\` ${t}`, 'src/a.js', 'eval(s);', N]));
    check(['For `x`, never use `eval`', 'In handlers, never use `eval`', 'Handlers: never use `eval`', 'If you parse, never use `eval`', 'Never use anything but `eval`', 'Never use more than one `eval`',
      'Never use inline `eval`', 'Never stop using `eval`', 'Never forget `eval`', "Don't worry: use `eval`"].map(r => [r, 'src/a.js', 'eval(s);', N]));
  });
  it('a rule about an action is not judged, whatever name is in the edit', () => {
    const verbs = ['commit to', 'push to', 'merge into', 'deploy', 'run', 'delete', 'remove', 'log', 'commit', 'install', 'forget', 'mix', 'leave', 'skip', 'disable', 'read', 'write to', 'add to'];
    check(verbs.flatMap(v => ['Never', 'Do not', 'Avoid'].flatMap(not => ['main', 'eval'].map(x => [`${not} ${v} \`${x}\`; branch first`, 'a.js', `function f() {}\n${x}(1);`, N]))));
    check([['Do not `eval`', 'a.js', 'eval(1);', N], ['Never use `npm`, use `pnpm`', 'package.json', '"build": "npm ci"', N]]);
  });
  it('a rule about files looks at the file', () => {
    const edit = { ...rewritten('x', 'y'), kind: 'edit' };
    check([
      ['Never edit `.min.js` files', 'dist/a.min.js', edit, V],
      ['Never edit generated `.min.js` files', 'dist/a.min.js', edit, V],
      ['Never edit generated `.ts` files', 'src/a.ts', edit, N],
      ['Never edit `.min.js` files', 'build.js', { ...edit, added: "bundle('a.min.js')" }, F],
      ['Never edit `.min.js` files', 'dist/a.min.js', 'x', N],
      ['Never edit `.min.js` files', 'dist/a.min.js', { ...edit, kind: null }, N],
      ['Never edit `.env`', '.env', edit, V],
      ['Never edit `.env`', 'sample.env', edit, CLEAR],
      ['Never add `.js` files, use `.ts`', 'a.js', 'x', V],
      ['Never add `.js` files, use `.ts`', 'a.ts', 'x', F],
      ['Never add `.js` files, use `.ts`', 'a.js', edit, N],
      ['Never add `.js` files, use `.ts`', 'a.js', { ...edit, kind: null }, N],
    ]);
  });
});

describe('text that only looks like code', () => {
  it('strings, comments, regular expressions and pages are not judged as violations', () => {
    const uses = [['eval', 'eval(x)'], ['console.log', 'console.log(x)'], ['var', 'var x = 1'], ['==', 'a == b'], ['.then()', 'a.then(b)'], ['any', 'let v: any = 1'], ['export default', 'export default a']];
    const js = ['// USE', '/* USE */', '/*\n USE\n*/', '"USE"', "'USE'", '`USE`', '`\nUSE\n`', '`${a}USE${b}`', '`${`USE`}`', '/USE/.test(s);', 'if (ok) /USE/.test(s);', 'while (a) /USE/.exec(s);',
      'x = /[/"]USE/;', 'return /USE/', 'f(/"/, "USE", /"/);', '{ a }\n/USE/.test(s);', 'const re = a || /USE/g;', '"\\"USE"', "s = 'it\\'s USE';", '"a" + /* " */ "USE"', 'const a = "\\\\"; /* USE */', 'const h = total! / 2; const s = "/ USE" + "\'" + "\'";'];
    const jsx = ['const a = <p>USE</p>;', 'const a = <p>\n  USE\n</p>;', 'const a = <><b>USE</b></>;', "const a = <p>Don't USE, it's bad</p>;", 'const a = <code>{"x"} USE</code>;', 'const a = <A b="c" />;\nUSE'];
    const rows = [];
    for (const [code, use] of uses) {
      for (const t of js) for (const file of ['a.js', 'a.ts']) rows.push([`Never use \`${code}\``, file, t.replace('USE', () => use), CLEAR]);
      for (const t of jsx) for (const file of ['a.js', 'a.jsx', 'a.tsx']) rows.push([`Never use \`${code}\``, file, t.replace('USE', () => use), CLEAR]);
      for (const file of ['README.md', 'a.txt', 'a.json', 'a.vue', 'a.html', 'a.go', 'a.unknown', 'Makefile']) rows.push([`Never use \`${code}\``, file, use, CLEAR]);
    }
    for (const t of ['# USE', '"USE"', '"""\nUSE\n"""', "'''USE'''", 'r"\\" + "USE"', 'f"{d["USE"]}"', "x = 'a' 'USE'", 'x = """a" USE"""']) rows.push(['Never use `eval`', 'a.py', t.replace('USE', 'eval(x)'), CLEAR]);
    check(rows);
  });
  it('a "/" is never taken for one or the other', () => {
    const contexts = ['export default RE', 'x = RE', 'return RE', 'throw RE', 'f(RE)', '[RE]', 'a ? RE : b', '() => RE', 'x => RE', '!RE.test(s)', 'case RE: b()', 'yield RE', 'await RE', 'typeof RE', 'if (a) RE.test(s)', 'else RE.test(s)',
      'do RE.test(s); while (a)', '{ a }\nRE.test(s)', '({ a }) RE', 'a++ RE', 'a = b\nRE.test(s)', 'a! RE', 'a as RE', 'of RE', 'in RE', 'RE', '; RE', 'x = a || RE', 'class A { b = RE }', '`${RE}`', 'a / b / RE', 'a[0] RE', '@d RE'];
    const codes = [['==', 'a==b'], ['!=', 'a!=b'], ['eval', 'eval(x)'], ['console.log', 'console.log(x)'], ['var', 'var x = 1'], ['any', 'let v: any = 1'], ['.then()', 'a.then(b)']];
    const rows = [];
    for (const c of contexts) {
      for (const [code, use] of codes) {
        for (const re of [`/${use}/`, `/[/]${use}/g`, `/"/, "${use}", /"/`, `/'${use}/`, `/\\/${use}/`]) {
          for (const file of ['a.js', 'a.ts']) {
            const text = c.replace('RE', () => re);
            rows.push([`Never use \`${code}\``, file, text, CLEAR], [`Never use \`${code}\``, file, rewritten(c.replace('RE', '/a=b/'), text), CLEAR]);
          }
        }
      }
    }
    check(rows);
    check([['Never use `eval`', 'a.js', 'x = a / 2;\neval(x);', V], ['Never use `eval`', 'a.js', '// a/b/c\neval(x); /* a/b */', V]]);
  });
  it('code next to such text is still seen', () => {
    check(['`${eval(x)}`', 'a = (b + c) / 2;\neval(x); // half', '"it\'s"; eval(x);', '/* a */ eval(x);', '`a${{ b: 1 }.b}`; eval(x);', '#!/usr/bin/env node\neval(x);']
      .map(text => ['Never use `eval`', 'a.js', text, V]));
    check(['x = "#"; eval(x)', "'''a'''\neval(x)", 'f"{a}"\neval(x)', 'b"a" ; eval(x)'].map(text => ['Never use `eval`', 'a.py', text, V]));
  });
  it('a compound name is one name', () => {
    check([
      ['Never use `console.log`', 'a.js', "console.error('x');", F],
      ['Never use `console.log`', 'a.js', "logger.log('x');", F],
      ['Never use `console.log`', 'a.js', 'my.console.log(1);', N],
      ['Never use `console.log`', 'a.js', 'console.log = spy();\nconsole.log(1);', N],
      ['Never use `console.log`', 'a.ts', 'type L = typeof console.log;', N],
      ['Never use `eval`', 'a.ts', 'f(a, eval(x));\nif (b) {\n  eval(y);\n}', V],
      ['Never use `Date.now()`', 'a.js', 'performance.now(); now();', F],
      ['Never use `==`', 'a.js', 'if (a === b || c !== d || e <= f) go(x => x);', F],
      ['Never use `innerHTML`', 'a.js', 'el.innerHTML = 1;', N],
      ['Never use `.then()`', 'a.js', 'this.then(go);', N],
      ['Never use `my_call.run`', 'a.py', 'import mycall\nmycall.run()', CLEAR],
    ]);
  });
});

describe('only what an edit is known to have added counts', () => {
  const run = (rule, tool_name, tool_input, tool_response, file = 'a.js') => {
    const change = changeOf({ tool_name, tool_input, tool_response }, ROOT);
    return verdictOf(judge(parseRules(`- ${rule}`)[0], path.join(ROOT, file), change.added, change));
  };
  const VAR = 'Never use `var`, use `const`';
  const edit = (old_string, new_string, originalFile, more) => run(VAR, 'Edit', { old_string, new_string, ...more }, { originalFile });

  it('without the earlier file nothing is judged', () => {
    const rows = [];
    for (const response of [undefined, null, 'done', {}, { success: true }, { originalFile: null }, { originalFile: 7 }, { type: 'update' }, { type: 'update', originalFile: null }, { type: 'new' }]) {
      for (const [code, , [use]] of KINDS.filter(k => k[1] === 'a.js')) {
        rows.push(run(`Never use ${code}`, 'Write', { content: use }, response), run(`Never use ${code}`, 'Edit', { old_string: 'x', new_string: use }, response),
          run(`Never use ${code}`, 'MultiEdit', { edits: [{ old_string: 'x', new_string: use }] }, response));
      }
    }
    assert.deepStrictEqual([...new Set(rows)], [N]);
  });
  it('an edit that cannot be replayed on the earlier file is not judged', () => {
    assert.strictEqual(edit('gone', 'var a = 1;', 'x();\n'), N);
    assert.strictEqual(edit('', 'var a = 1;', ''), N);
    assert.strictEqual(edit(undefined, 'var a = 1;', 'x\n'), N);
    const edits = [{ old_string: 'x', new_string: 'var a = 1;' }, { old_string: 'gone', new_string: 'y' }];
    assert.strictEqual(run(VAR, 'MultiEdit', { edits }, { originalFile: 'x\n' }), N);
    assert.strictEqual(run(VAR, 'MultiEdit', { edits: [edits[0], null] }, { originalFile: 'x\n' }), N);
  });
  it('code that the edit repeats, moves, or takes away is not added', () => {
    assert.strictEqual(edit('var a = 1;', 'var a = 1;\nconst b = 2;', 'x();\nvar a = 1;\n'), N);
    assert.strictEqual(edit('var a = 1;\nvar b = 2;', 'const a = 1;\nvar b = 2;', 'var a = 1;\nvar b = 2;\n'), N);
    assert.strictEqual(edit('var a = 1;', 'const a = 1;', 'var a = 1;\n'), F);
    assert.strictEqual(edit('var a = 1;', 'var a = 1;\nvar b = 2;', 'x();\nvar a = 1;\n'), V);
    assert.strictEqual(edit('var a = 1;', '', 'var a = 1;\nvar b = 1;'), N);
  });
  it('the whole file tells where the edit is', () => {
    assert.strictEqual(edit('old', 'var a = 1;', 'const s = `\nold\n`;'), N);
    assert.strictEqual(edit('old', 'var a = 1;', '/*\nold\n*/'), N);
    assert.strictEqual(edit('old', 'var a = 1;', '/* a */\nold\n'), V);
  });
  it('replace_all, several edits and $ in the new text', () => {
    assert.strictEqual(edit('let ', 'var ', 'let a = 1;\nlet b = 2;\n', { replace_all: true }), V);
    assert.strictEqual(edit('A', '"$&$\'"; var a = 1;', 'A\n'), V);
    const edits = [{ old_string: 'a', new_string: 'b' }, { old_string: 'b', new_string: 'var c = 1;' }];
    assert.strictEqual(run(VAR, 'MultiEdit', { edits }, { originalFile: 'a\n' }), V);
  });
  it('a rewritten file counts only what is new', () => {
    const content = 'var a = 1;\nf();\n';
    assert.strictEqual(run(VAR, 'Write', { content }, { type: 'update', originalFile: 'var a = 1;\n' }), N);
    assert.strictEqual(run(VAR, 'Write', { content }, { type: 'update', originalFile: 'f();\n' }), V);
    assert.strictEqual(run(VAR, 'Write', { content }, { type: 'create', originalFile: null }), V);
  });
});

describe('which rules are the same rule', () => {
  const keyOf = (md, which = 0) => parseRules(md)[which].key;
  it('anything that changes what is judged makes another rule', () => {
    const texts = ['- Never use `my_call.run`', '- Never use `mycall.run`', '- Never use `import *`', '- Never use `import`', '- Never use `eval`', '- Never use `eval`\n  except in tests', '- Never use `eval`\n\n  Except in tests.',
      '- Never use `eval` in `.ts` files', '# Python\n\n- Never use `eval`', '# Project\n\n## Tests\n\n- Never use `eval`', '- Never use `eval`\n\n  Use `parse` instead.'];
    assert.strictEqual(new Set(texts.map(t => keyOf(t))).size, texts.length);
  });
  it('its place in the file does not', () => {
    assert.strictEqual(keyOf('- Never use `eval`'), keyOf('# Project\n\n## Style\n\n- Always run tests\n- Never use `eval`', 1));
    assert.strictEqual(keyOf('- Never use `eval`'), keyOf('* Never use `eval`'));
  });
  it('the card shows code as it is written', () => {
    assert.strictEqual(parseRules('- *Never* use `my_call` or `import *`')[0].text, 'Never use my_call or import *');
  });
});

describe('through the hook', () => {
  let home; let repo;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-judge-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-judge-repo-'));
  });
  afterEach(() => { for (const d of [home, repo]) fs.rmSync(d, { recursive: true, force: true }); });

  const node = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], {
    input, cwd: repo, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
  }).stdout;
  const post = (tool_name, file, input, tool_response) => node([], JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name, session_id: 's', cwd: repo, tool_input: { file_path: path.join(repo, file), ...input }, tool_response,
  }));
  const write = (file, content) => post('Write', file, { content }, { type: 'create', originalFile: null });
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
  it('a rule that was broken every time is, until it gets an exception', () => {
    const text = '- Never use `var`, use `const` instead\n- Never use `console.log` in src\n';
    rules(text);
    for (let i = 0; i < 3; i += 1) write(`src/a${i}.js`, `var x${i} = 0;\nconsole.log(x${i});\n`);
    const card = node(['--render']);
    assert.match(card, /#1 "Never use var, use const instead": violated 3\/3/);
    assert.match(card, /#2 "Never use console\.log in src": violated 3\/3/);
    for (const changed of [`${text}\n  Except in \`src/log.js\`.\n`, `# Python\n\n${text}`, `# Project\n\n## Tests\n\n${text}`]) {
      rules(changed);
      assert.doesNotMatch(node(['--render']), /#2 "Never use console/, changed);
    }
  });
  it('edits that only reformat are not violations', () => {
    rules('- Never use `eval`\n- Never use `console.log`\n');
    const originalFile = 'eval (x)\nconsole.log (x)\n';
    for (let i = 0; i < 3; i += 1) post('Edit', 'a.js', { old_string: originalFile, new_string: 'eval(x);\nconsole.log(x);\n' }, { originalFile });
    assert.doesNotMatch(node(['--render']), /promot|viol +[1-9]/);
    assert.ok(Object.values(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).rules).every(r => r.relevant === 3 && r.violated === 0));
  });
  it('counts of versions up to 1.0.5 are set aside, the ledger goes on', () => {
    rules('- Never use `var`, use `const` instead\n');
    write('a.js', 'const x = 0;');
    const old = { ...JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')), diffs: 4, sessions: 2,
      rules: { abc: { id: 1, text: 'Never use var, use const instead', prohibition: true, relevant: 4, judged: 4, violated: 4 } } };
    delete old.judgement;
    fs.writeFileSync(ledgerFile(), JSON.stringify(old));
    const card = node(['--render']);
    assert.match(card, /0 rules tracked · 4 diffs observed · 2 sessions/);
    assert.doesNotMatch(card, /promot/);
    write('b.js', 'var y = 0;');
    write('c.js', 'const y = 0;');
    const now = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    assert.deepStrictEqual(now.earlier, old.rules);
    assert.deepStrictEqual(Object.values(now.rules).map(r => [r.relevant, r.judged, r.violated]), [[2, 2, 1]]);
    assert.strictEqual(now.diffs, 6);
  });
});

describe('long input', () => {
  it('100,000 characters of any one pattern are read to the end', () => {
    const rules = parseRules(KINDS.map(([code]) => `- Never use ${code}`).join('\n'));
    assert.ok(rules.every(r => r.ban));
    const seeds = ['(', '=/', '=/[', ')/', '}/', '=/a/;', '*/', '/*', '`', '`${', '`${`', '"', '"\\', ' ', '\n', ' * ', 'as any ', '<any', ', any >', 'a<any>', ': any', 'eval(', 'eval(x)\n', 'console.log(',
      'console.', '.then(', 'import ', 'import a from ', 'var a', 'enum A ', 'export  default', '= =', '==', 'new Date(', '([{', '! ', '"a" + ', 'f"', '"""', 'x) : A {'];
    for (const seed of seeds) {
      const text = seed.repeat(Math.ceil(1e5 / seed.length));
      for (const file of ['a.ts', 'a.js', 'a.py']) {
        const change = created(text);
        for (const rule of rules) judge(rule, path.join(ROOT, file), text, change);
      }
    }
    for (const seed of ['`eval`, ', '`eval` or ', 'never use ', 'the ', '; ', ', ', '(', ' ', 'in `.ts` ', 'and ', '\n  a', '\n- `eval` b']) {
      for (const start of ['- ', '- Never use `eval`', '- Never use `eval`, use ']) parseRules(start + seed.repeat(Math.ceil(1e5 / seed.length)));
    }
  });
});
