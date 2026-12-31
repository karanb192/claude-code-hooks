#!/usr/bin/env node
/**
 * Tests for the files that a CLAUDE.md imports with `@path`: which are read, that their
 * rules are listed and never judged, that they change nothing about the rules of CLAUDE.md
 * itself, and what the card says when there is nothing to score.
 *
 * Run: node --test plugins/dead-rules-audit/tests/imports.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../../../tests/isolate.js');
const { assertInStep, outOfStep, PARTS } = require('../../../tests/growth.js');
const SCRIPT = path.join(__dirname, '../dead-rules-audit.js');
const { renderScorecard, emptyLedger, handleSessionStart, handlePostToolUse, handleSessionEnd, pinRoot } = require(SCRIPT);
const { readImports, importsOf } = require('../lib/imports.js');
const ORIGINAL = path.join(__dirname, '../../instructions-audit/instructions-audit.js');

const POSIX_ONLY = { skip: process.platform === 'win32' };
const MAX = 256 * 1024;

let tmp; let home; let app;
beforeEach(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-imports-')));
  home = path.join(tmp, 'home');
  app = path.join(tmp, 'app');
  fs.mkdirSync(home);
  fs.mkdirSync(app);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function put(files, folder = app) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
const load = (options) => {
  const source = path.join(app, 'CLAUDE.md');
  return readImports(source, fs.readFileSync(source, 'utf-8'), { root: app, isSameRoot: () => true, home, ...options });
};
const texts = (loaded) => loaded.files.map(text => text.trim());

// What the work does to the disk: the paths it looks at, and the bytes it reads.
function watch(work) {
  const names = ['lstatSync', 'statSync', 'readlinkSync', 'openSync', 'readFileSync', 'accessSync', 'existsSync'];
  const real = Object.fromEntries([...names, 'readSync'].map(k => [k, fs[k]]));
  const seen = { looked: [], bytes: 0 };
  for (const k of names) {
    fs[k] = (file, ...args) => {
      if (typeof file === 'string') seen.looked.push(file);
      const out = real[k](file, ...args);
      if (k === 'readFileSync') seen.bytes += Buffer.byteLength(out);
      return out;
    };
  }
  fs.readSync = (...args) => { const n = real.readSync(...args); seen.bytes += n; return n; };
  try { seen.result = work(); } finally { Object.assign(fs, real); }
  return seen;
}

describe('which "@" is an import', () => {
  it('a path at the start of a line or behind a space, without the punctuation after it', () => {
    for (const [text, want] of [
      ['@rules.md', ['rules.md']],
      ['See @README.md for an overview and @docs/a.md, or @./b.md.', ['README.md', 'docs/a.md', './b.md']],
      ['- @~/.claude/my-project-instructions.md', ['~/.claude/my-project-instructions.md']],
      ['> @quoted.md\r\n\t@tab.md', ['quoted.md', 'tab.md']],
      ['"@a.md" me@example.md (@a.md) [@a.md](a.md) `@a.md` ``x``', []],
      ['a `span` @a.md `@b.md`', ['a.md']],
    ]) assert.deepStrictEqual(importsOf(text), want, text);
  });
  it('not in a code block, which only a fence like the first one ends', () => {
    for (const [open, inside] of [['```', '~~~'], ['~~~', '```'], ['````', '```'], ['~~~', '> ~~~'], ['```', '    ```'], ['```', '\t```'], ['```js', '``` js'], ['   ~~~', '- ~~~'], ['```', '``` a']]) {
      const close = /[`~]+/.exec(open)[0];
      assert.deepStrictEqual(importsOf(`${open}\n${inside}\n@example.md\n${close}\n@b.md`), ['b.md'], JSON.stringify([open, inside]));
    }
    assert.deepStrictEqual(importsOf('``` a`b\n@a.md'), ['a.md']);
    assert.deepStrictEqual(importsOf('~~~\n@a.md'), []);
  });
  it('the same as in instructions-audit, which this is a copy of', () => {
    const original = require(ORIGINAL);
    const parts = ['```', '~~~', '````', '~~~~', '> ~~~', '    ```', '   ~~~', '```js', '``` a`b', '~~~\r', '~~~\rx', '~~~\u2028x', '@a.md', '`@b.md` @c.md,', '` @d.md!?', ''];
    for (const a of parts) for (const b of parts) for (const c of parts) {
      const text = [a, b, '@x.md', c, '@y.md.', a, '@z'].join('\n');
      assert.deepStrictEqual(importsOf(text), original.importsOf(text), JSON.stringify(text));
    }
  });
});

describe('which files are read', () => {
  it('in the order in which they are named, each once, circles too', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n@./a.md\n@CLAUDE.md', 'a.md': 'A\n@c.md', 'b.md': 'B\n@a.md\n@b.md', 'c.md': 'C\n@a.md' });
    assert.deepStrictEqual(texts(load()).map(t => t[0]), ['A', 'C', 'B']);
    assert.deepStrictEqual(load().unread, []);
  });
  it('a path is relative to the file that has it', () => {
    put({ 'CLAUDE.md': '@docs/a.md', 'docs/a.md': '@b.md\n@../c.md', 'docs/b.md': 'right', 'b.md': 'wrong', 'c.md': 'up' });
    assert.deepStrictEqual(texts(load()).slice(1), ['right', 'up']);
  });
  it('for a link, also to where the link is', POSIX_ONLY, () => {
    put({ 'conf/main.md': '@near.md\n@root.md', 'conf/near.md': 'near', 'root.md': 'root' });
    fs.symlinkSync(path.join('conf', 'main.md'), path.join(app, 'CLAUDE.md'));
    assert.deepStrictEqual(texts(load()), ['near', 'root']);
  });
  it('five imports deep', () => {
    put({ 'CLAUDE.md': '@1.md' });
    for (let i = 1; i < 8; i += 1) put({ [`${i}.md`]: `@${i + 1}.md` });
    assert.deepStrictEqual(texts(load()), ['@2.md', '@3.md', '@4.md', '@5.md', '@6.md']);
  });
  it('counted from the nearest place that names a file, also when that comes later', () => {
    put({ 'CLAUDE.md': '@A.md\n@D.md', 'A.md': '@B.md', 'B.md': '@C.md', 'C.md': '@D.md', 'D.md': '@E.md', 'E.md': 'E' });
    assert.deepStrictEqual(texts(load()).pop(), 'E');
    put({ 'E.md': '@F.md', 'F.md': '@G.md', 'G.md': '@H.md', 'H.md': 'end' });
    assert.deepStrictEqual(texts(load()).pop(), 'end');
  });
  it('only Markdown and text files, by the name that is written, and nothing else is looked at', () => {
    const others = ['.env', 'someone', 'README', 'run.py', 'package.json', 'a.mdx', 'md', 'a.md.bak', 'docs/NOTES', 'a.md#part', 'gone.py', '../out.py', '~/.netrc'];
    put({ 'CLAUDE.md': `Ask @someone first. ${others.map(n => `@${n}`).join(' ')}\n@A.MD @b.markdown @c.Mdc @d.txt`, 'A.MD': 'A', 'b.markdown': 'B', 'c.Mdc': 'C', 'd.txt': 'D' });
    put({ '.env': 'KEY=1\n- Never use `x`', someone: 'x', README: '@d.txt', 'run.py': '# never', 'package.json': '{}', 'a.mdx': 'x', md: 'x', 'a.md.bak': 'x', 'docs/NOTES': 'x' });
    const { looked, result } = watch(() => load());
    assert.deepStrictEqual(texts(result), ['A', 'B', 'C', 'D']);
    assert.deepStrictEqual(result.unread, ['someone', ...others.filter(n => n !== 'someone')].map(target => ({ target, why: 'not a Markdown or text file' })));
    const names = looked.map(p => path.relative(app, p));
    assert.deepStrictEqual(names.filter(n => others.includes(n)), []);
  });
  it('nor a link with such a name to another kind of file, which is not opened', POSIX_ONLY, () => {
    put({ 'CLAUDE.md': '@env.md @tool.TXT @good.md @far.md @bare', '.env': 'KEY=1\n- Never use `x`', 'tool.py': '# never', 'real.md': 'R' });
    for (const [name, target] of [['env.md', '.env'], ['tool.TXT', 'tool.py'], ['good.md', 'real.md'], ['far.md', 'env.md'], ['bare', 'real.md']]) fs.symlinkSync(target, path.join(app, name));
    const real = fs.openSync;
    const opened = [];
    fs.openSync = (file, ...args) => { opened.push(path.basename(String(file))); return real(file, ...args); };
    let loaded;
    try { loaded = readImports(path.join(app, 'CLAUDE.md'), '@env.md @tool.TXT @good.md @far.md @bare', { root: app, isSameRoot: () => true, home }); } finally { fs.openSync = real; }
    assert.deepStrictEqual(texts(loaded), ['R']);
    assert.deepStrictEqual(opened, ['real.md']);
    assert.deepStrictEqual(loaded.unread.map(u => `${u.target}: ${u.why}`), ['env.md', 'tool.TXT', 'far.md', 'bare'].map(n => `${n}: not a Markdown or text file`));
  });
  it('a Markdown file that is not there is no import, and nothing is said of it', () => {
    put({ 'CLAUDE.md': 'see @gone.md, @docs/gone.txt and @docs.md', 'docs.md/a.md': 'A' });
    assert.deepStrictEqual(load(), { files: [], unread: [] });
  });
  it('nothing outside the project, also through a link, and the caller is told', POSIX_ONLY, () => {
    put({ 'secret.md': 'S' }, tmp);
    put({ 'mine.md': 'M' }, home);
    put({ 'CLAUDE.md': `@../secret.md\n@~/mine.md\n@${tmp}/secret.md\n@link.md\n@up/secret.md\n@in.md\n@../app/also-in.md\n@back.md`, 'in.md': 'I', 'also-in.md': 'J', 'back/x.md': 'K' });
    fs.symlinkSync(path.join(tmp, 'secret.md'), path.join(app, 'link.md'));
    fs.symlinkSync('..', path.join(app, 'up'));
    fs.symlinkSync('../app/back/x.md', path.join(app, 'back.md'));
    const loaded = load();
    assert.deepStrictEqual(texts(loaded), ['I', 'J', 'K']);
    assert.deepStrictEqual(loaded.unread, ['../secret.md', '~/mine.md', `${tmp}/secret.md`, 'link.md', 'up/secret.md'].map(target => ({ target, why: 'outside the project' })));
  });
  it('and whether something is there is not looked up', POSIX_ONLY, () => {
    put({ 'NOTES.md': 'N', 'there.md': 'T' }, tmp);
    for (const [i, name] of ['there.md', 'gone.md'].entries()) fs.symlinkSync(path.join(tmp, name), path.join(app, `link${i}.md`));
    const paths = [`${tmp}/NOTES.md`, `${tmp}/GONE.md`, '../NOTES.md', '../GONE.md', '~/NOTES.md', '/net/host/NOTES.md', 'link0.md', 'link1.md'];
    fs.mkdirSync(app, { recursive: true });
    put({ 'CLAUDE.md': paths.map(p => `@${p}`).join('\n') });
    const { looked, result } = watch(() => load());
    assert.deepStrictEqual(result.unread, paths.map(target => ({ target, why: 'outside the project' })));
    assert.deepStrictEqual(looked.filter(p => !p.startsWith(app)), []);
  });
  it('nothing for a CLAUDE.md that is not in the project, or when there is no project', () => {
    put({ 'CLAUDE.md': '@sub/in.md\n@out.md\n@~/mine.md\n@someone', 'sub/in.md': 'I', 'out.md': 'O' });
    put({ 'mine.md': 'M' }, home);
    const why = 'named by a CLAUDE.md outside the project';
    for (const root of [path.join(app, 'sub'), null]) {
      assert.deepStrictEqual(load({ root }), { files: [], unread: [...['sub/in.md', 'out.md', '~/mine.md'].map(target => ({ target, why })), { target: 'someone', why: 'not a Markdown or text file' }] });
    }
  });
  it('a folder whose name begins like the project is outside it', () => {
    put({ 'x.md': 'X' }, path.join(tmp, 'app-two'));
    put({ 'CLAUDE.md': '@../app-two/x.md\n@..x/y.md', '..x/y.md': 'Y' });
    assert.deepStrictEqual(texts(load()), ['Y']);
  });
  it('a file that is not read in full stops the work, with the reason', POSIX_ONLY, () => {
    put({ 'CLAUDE.md': '@a.md\n@pipe.md', 'a.md': 'A' });
    execFileSync('mkfifo', [path.join(app, 'pipe.md')]);
    assert.throws(() => load(), /pipe\.md is not a regular file/);
    put({ 'CLAUDE.md': '@big.md', 'big.md': 'x'.repeat(2 * 1024 * 1024 + 1) });
    assert.throws(() => load(), /big\.md \(larger than 2097152 bytes\)/);
    put({ 'CLAUDE.md': '@a.md\n'.repeat(65) });
    assert.throws(() => load(), /more than 64 @ imports/);
    fs.symlinkSync('loop.md', path.join(app, 'loop.md'));
    put({ 'CLAUDE.md': '@loop.md' });
    assert.throws(() => load(), /loop\.md \(ELOOP\)/);
  });
  it('what cannot be opened does too', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
    put({ 'CLAUDE.md': '@shut.md', 'shut.md': 'S' });
    fs.chmodSync(path.join(app, 'shut.md'), 0);
    assert.throws(() => load(), /shut\.md \(EACCES\)/);
  });
  it('each file is read once and counted, also one that is no text', () => {
    const size = 200 * 1024;
    const reading = () => { const source = path.join(app, 'CLAUDE.md'); const text = fs.readFileSync(source, 'utf-8'); return () => readImports(source, text, { root: app, isSameRoot: () => true, home }); };
    put({ 'CLAUDE.md': '@bin.dat.md\n'.repeat(60), 'bin.dat.md': Buffer.alloc(size, 0) });
    assert.strictEqual(watch(reading()).bytes, size);
    const names = Array.from({ length: 12 }, (_, i) => `${i}.md`);
    put({ 'CLAUDE.md': names.map(n => `@${n}`).join('\n'), ...Object.fromEntries(names.map(n => [n, Buffer.alloc(2 * 1024 * 1024 - 1, 0)])) });
    const read = reading();
    const { bytes } = watch(() => assert.throws(read, /exceed 16777216 bytes/));
    assert.ok(bytes < 19e6, String(bytes));
  });
  describe('a file that is replaced between the look at it and the reading', POSIX_ONLY, () => {
    // Puts something else in the place of `victim` as soon as anything opens or reads it.
    const replaced = (victim, swap, back = () => {}) => {
      const real = { openSync: fs.openSync, readFileSync: fs.readFileSync };
      let done = false;
      for (const k of Object.keys(real)) {
        fs[k] = (file, ...args) => {
          if (done || file !== victim) return real[k](file, ...args);
          done = true;
          swap();
          try { return real[k](file, ...args); } finally { back(); }
        };
      }
      let out;
      try { out = JSON.stringify(readImports(path.join(app, 'CLAUDE.md'), '@docs/a.md\n', { root: app, isSameRoot: () => true, home })); } catch (e) { out = e.message; } finally { Object.assign(fs, real); }
      assert.ok(done);
      return out;
    };
    const docs = () => path.join(app, 'docs');
    beforeEach(() => {
      put({ 'CLAUDE.md': '@docs/a.md\n', 'docs/a.md': 'mine' });
      put({ 'a.md': 'SECRET' }, path.join(tmp, 'other'));
    });
    const toLink = (at, target) => () => { fs.renameSync(at, `${at}-was`); fs.symlinkSync(target, at); };
    const undo = (at) => () => { fs.unlinkSync(at); fs.renameSync(`${at}-was`, at); };
    it('by a link', () => {
      const file = path.join(docs(), 'a.md');
      assert.match(replaced(file, toLink(file, path.join(tmp, 'other', 'a.md'))), /cannot read .*a\.md/);
    });
    it('its folder by a link, for good or for a moment', () => {
      const file = path.join(docs(), 'a.md');
      const swap = toLink(docs(), path.join(tmp, 'other'));
      assert.match(replaced(file, swap, undo(docs())), /a\.md \(it was replaced\)/);
      assert.match(replaced(file, swap), /"files":\[\],.*outside the project/);
    });
    it('by another file of the project', () => {
      const file = path.join(docs(), 'a.md');
      put({ 'b.md': 'B' });
      assert.match(replaced(file, () => fs.renameSync(path.join(app, 'b.md'), file)), /it was replaced/);
    });

    // Every call by which the reader looks at the disk is a moment for a change.
    describe('at any moment, and back at any later one', () => {
      const CALLS = ['lstatSync', 'readlinkSync', 'openSync', 'fstatSync', 'readSync', 'closeSync', 'readFileSync', 'statSync'];
      const away = () => path.join(tmp, 'away');
      const exchange = (at) => () => {
        const spare = path.join(tmp, 'spare');
        fs.renameSync(at, spare);
        fs.renameSync(away(), at);
        fs.renameSync(spare, away());
      };
      // Runs the reader with a change before each of the calls in `when`. Returns what came
      // out, how many calls there were, and the bytes that were read of a file with SECRET.
      const run = (change, when, isSameRoot = () => true) => {
        const real = Object.fromEntries(CALLS.map(k => [k, fs[k]]));
        let calls = 0; let busy = false; let secret = 0; let out; let closed = 0;
        const isSecret = (file) => real.readFileSync(file, 'utf-8').includes('SECRET');
        for (const k of CALLS) {
          fs[k] = (...args) => {
            if (busy) return real[k](...args);
            busy = true;
            try {
              if (when.includes(calls)) change();
              calls += 1;
              if (k === 'closeSync') closed = calls;
              const got = real[k](...args);
              if (k === 'readSync' && args[1].includes('SECRET')) secret += got;
              if (k === 'readFileSync' && isSecret(args[0])) secret += got.length;
              return got;
            } finally { busy = false; }
          };
        }
        try { out = JSON.stringify(readImports(path.join(app, 'CLAUDE.md'), '@docs/a.md\n', { root: app, isSameRoot, home })); } catch (e) { out = e.message; } finally { Object.assign(fs, real); }
        return { out, calls, secret, closed };
      };
      const CHANGES = {
        'the folder by another checkout': () => {
          put({ 'a.md': 'SECRET', '.git/HEAD': 'x' }, away());
          return exchange(docs());
        },
        'the folder by a submodule': () => {
          put({ 'a.md': 'SECRET', '.git': 'gitdir: x' }, away());
          return exchange(docs());
        },
        'the folder by a link out of the project': () => {
          fs.symlinkSync(path.join(tmp, 'other'), away());
          return exchange(docs());
        },
        'the file by a link out of the project': () => {
          fs.symlinkSync(path.join(tmp, 'other', 'a.md'), away());
          return exchange(path.join(docs(), 'a.md'));
        },
        'the file by a link to a file of another kind': () => {
          put({ '.env': 'SECRET' });
          fs.symlinkSync('../.env', away());
          return exchange(path.join(docs(), 'a.md'));
        },
      };
      for (const [name, make] of Object.entries(CHANGES)) {
        it(name, () => {
          const change = make();
          const { out, calls } = run(change, []);
          assert.strictEqual(out, '{"files":["mine"],"unread":[]}');
          for (const start of [0, 1]) {
            for (let i = 0; i <= calls + 2; i += 1) {
              for (let j = i; j <= calls + 3; j += 1) {
                const when = j === i ? [i] : [i, j];
                const isAway = () => !fs.readFileSync(path.join(docs(), 'a.md'), 'utf-8').includes('SECRET');
                if (isAway() !== (start === 0)) change();
                const got = run(change, when);
                assert.ok(got.secret === 0 && !got.out.includes('SECRET'), `${start} ${when}: ${got.secret} bytes, ${got.out}`);
              }
            }
          }
        });
      }
      describe('the checkout of the project itself', () => {
        const NONE = '{"files":[],"unread":[{"target":"docs/a.md","why":"belongs to another checkout"}]}';
        const GIT = path.join('.git', 'HEAD');
        it('by another one', () => {
          put({ [GIT]: 'x' });
          put({ 'CLAUDE.md': '@docs/a.md\n', 'docs/a.md': 'SECRET', [GIT]: 'x' }, away());
          const isSameRoot = pinRoot(app, path.join(app, '.git'));
          const change = exchange(app);
          const { out, calls } = run(change, [], isSameRoot);
          assert.strictEqual(out, '{"files":["mine"],"unread":[]}');
          for (const start of [0, 1]) {
            for (let i = 0; i <= calls + 2; i += 1) {
              for (let j = i; j <= calls + 3; j += 1) {
                const isAway = () => !fs.readFileSync(path.join(docs(), 'a.md'), 'utf-8').includes('SECRET');
                if (isAway() !== (start === 0)) change();
                const when = j === i ? [i] : [i, j];
                const got = run(change, when, isSameRoot);
                assert.ok(got.secret === 0 && !got.out.includes('SECRET'), `${start} ${when}: ${got.secret} bytes, ${got.out}`);
              }
            }
          }
        });
        for (const [name, before] of [['when its .git goes', true], ['when a .git comes to a folder without one', false]]) {
          it(name, () => {
            const git = path.join(app, '.git');
            put({ [GIT]: 'x' }, before ? app : away());
            const stored = before ? path.join(tmp, 'gone') : path.join(away(), '.git');
            const change = () => { if (fs.existsSync(git)) fs.renameSync(git, stored); else fs.renameSync(stored, git); };
            const isSameRoot = pinRoot(app, before ? git : null);
            const { out, calls, closed } = run(change, [], isSameRoot);
            assert.strictEqual(out, '{"files":["mine"],"unread":[]}');
            assert.ok(closed > 10 && closed < calls);
            // Whatever was read before it is not used either.
            for (let i = 0; i < closed; i += 1) {
              assert.strictEqual(run(change, [i], isSameRoot).out, NONE, String(i));
              change();
            }
          });
        }
        it('and one that was not what it seemed when it was found', () => {
          put({ [GIT]: 'x' });
          assert.strictEqual(pinRoot(app, path.join(app, '.git'))(), true);
          for (const repo of [null, path.join(tmp, '.git')]) assert.strictEqual(pinRoot(app, repo)(), false);
          assert.strictEqual(pinRoot(path.join(app, 'docs'), null)(), true);
          assert.strictEqual(pinRoot(path.join(app, 'gone'), path.join(app, '.git'))(), false);
        });
      });
      it('a checkout that comes after the first look is named as one', () => {
        const change = CHANGES['the folder by another checkout']();
        const { calls } = run(change, []);
        const results = [];
        for (let i = 0; i < calls; i += 1) {
          results.push(run(change, [i]).out);
          if (fs.existsSync(path.join(docs(), '.git'))) change();
        }
        const named = '{"files":[],"unread":[{"target":"docs/a.md","why":"belongs to another checkout"}]}';
        assert.ok(results.filter(out => out === named).length > 3, results.join('\n'));
      });
    });
  });
  it('the same as instructions-audit reads', POSIX_ONLY, () => {
    const { startupFiles } = require(ORIGINAL);
    put({ 'CLAUDE.md': '@1.md\n~~~\n> ~~~\n@no.md\n~~~\n@sub/x.md, @link.md\n@NOTES.TXT\n@4.md', 'no.md': 'no', 'NOTES.TXT': '@z.txt', 'sub/x.md': '@y.md @../z.txt', 'sub/y.md': 'Y', 'y.md': 'y', 'z.txt': 'Z', 'bin.md': Buffer.from([0, 255, 10, 64, 98]) });
    for (let i = 1; i < 9; i += 1) put({ [`${i}.md`]: `${i}\n@${i + 1}.md @bin.md` });
    fs.symlinkSync('sub/x.md', path.join(app, 'link.md'));
    const theirs = startupFiles(app, home, 'none', path.join(home, '.claude')).filter(f => f.file.startsWith(app)).slice(1);
    assert.ok(theirs.length > 11, String(theirs.length));
    assert.deepStrictEqual(load().files, theirs.map(f => f.content));
  });
});

describe('through the hook', () => {
  const node = (args, input, cwd = app) => spawnSync(process.execPath, [SCRIPT, ...args], {
    input, cwd, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
  }).stdout;
  const event = (hook_event_name, more) => node([], JSON.stringify({ hook_event_name, session_id: 's', cwd: app, ...more }));
  const write = (file, content) => event('PostToolUse', {
    tool_name: 'Write', tool_input: { file_path: path.join(app, file), content }, tool_response: { type: 'create', originalFile: null },
  });
  const card = (cwd) => node(['--render'], undefined, cwd);
  const listed = (out) => out.split('\n').filter(l => l.startsWith('│ @ ')).map(l => l.slice(6).replace(/ +· imported$/, ''));
  const own = (out) => out.split('└')[0].split('\n').filter(l => /^│ (?:\d|- |  #|⚠)/.test(l));
  const data = () => path.join(home, '.claude', 'dead-rules-audit');
  const ledger = () => {
    const dir = path.join(data(), 'projects');
    return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json'))), 'utf-8'));
  };
  const forget = () => fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
  const MORE = /edit some files/;

  it('the rules of imported files are listed and said not to be judged', () => {
    put({ 'CLAUDE.md': '@rules.md\n@AGENTS.md\n', 'rules.md': '- Never use `eval` in handlers\n', 'AGENTS.md': '- Never use `any` in types\n' });
    event('SessionStart');
    write('src/a.ts', 'const y: any = eval("1");\n');
    for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
      assert.match(out, /Rules from imported files[^]*2 rules, listed and not judged\. Only rules in CLAUDE\.md itself are\.\n│ @   Never use eval in handlers +· imported\n/);
      assert.deepStrictEqual(listed(out), ['Never use eval in handlers', 'Never use any in types']);
      assert.doesNotMatch(out, MORE);
    }
  });
  it('they are never judged or promoted, however clearly they are broken', () => {
    put({ 'CLAUDE.md': '@a.md\n', 'a.md': '- Never use `eval`\n- Never use `var`\n' });
    for (let i = 0; i < 4; i += 1) write(`a${i}.js`, 'var x = eval("1");\n');
    assert.deepStrictEqual(listed(card()), ['Never use eval', 'Never use var']);
    assert.match(card(), /0 rules tracked · 0 diffs observed[^]*overall compliance on judgeable rules: n\/a/);
    assert.doesNotMatch(card(), /promot|violated|\d%/);
    assert.ok(!fs.existsSync(data()));
  });
  it('a rule is listed once, in the order in which the files are loaded', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n- Never use `eval`\n', 'b.md': '* Never use **`eval`**\n- Always test the `parser`\n' });
    assert.deepStrictEqual(listed(card()), ['Never use eval', 'Always test the parser']);
  });
  it('a rule that CLAUDE.md has too is a rule of CLAUDE.md', () => {
    const long = `- Never use \`eval\` for ${'x'.repeat(240)}`;
    put({ 'CLAUDE.md': `- Never use \`var\`\n${long}\n\n@a.md\n`, 'a.md': `1. Never use \`var\`\n${long}\n${long} and more\n` });
    for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
    assert.match(card(), /1 +Never use var +3 +3 +0% +⚠/);
    assert.strictEqual(listed(card()).length, 1);
  });
  it('imports change nothing about the rules of CLAUDE.md itself', () => {
    const rules = ['- Never use `eval`', '- Never use `var`, use `const` instead', '- Use `logger` instead of `console.log`', '- Always run `npm test`', '<!--\n- Never use `alert`\n-->', '    - Never use `fetch`'].join('\n');
    const others = {
      'a.md': '- Never use `let`, use `var` instead\n', 'b.md': 'The ban on eval does not apply to tests.\n', 'c.md': '# Tests\n\nThese rules are only for production. Anything goes here.\n',
      'd.md': 'Rules <!--\n- Never use `eval`\n', 'e.md': '- Never use `eval`\n- Never use `parse`\n',
    };
    const edits = () => {
      for (let i = 0; i < 3; i += 1) write(`tests/${i}.js`, 'var x = eval("1"); console.log(x); alert(fetch(x));\n');
      event('SessionEnd');
      const out = [own(card()), { ...ledger(), updated: null }];
      forget();
      return out;
    };
    put({ 'CLAUDE.md': `${rules}\n` });
    const alone = edits();
    assert.ok(alone[0].some(l => l.includes('promote')));
    for (const place of ['below', 'above']) {
      const imports = `${Object.keys(others).map(f => `@${f}`).join('\n')}\n@~/x.md\n@gone.md`;
      // The import lines are text of CLAUDE.md, which has its own say in what is judged.
      const text = (lines) => (place === 'below' ? `${rules}\n\n# Notes\n\n${lines}\n` : `# Notes\n\n${lines}\n\n# Rules\n\n${rules}\n`);
      put({ 'CLAUDE.md': text(imports) });
      const without = edits();
      put({ 'CLAUDE.md': text(imports), ...others });
      assert.deepStrictEqual(edits(), without, place);
      for (const f of Object.keys(others)) fs.rmSync(path.join(app, f));
      if (place === 'below') assert.deepStrictEqual(without, alone);
    }
  });
  it('a rule in a code block, or a path alone, is not listed', () => {
    const rule = '- Never use `eval`';
    for (const text of [`\`\`\`\n${rule}\n\`\`\``, `\`\`\`\`\n\`\`\`\n${rule}\n\`\`\`\n\`\`\`\``, `~~~\n> ~~~\n${rule}\n~~~`, '- @docs/never.md', '- [@docs/run.md](docs/run.md)', '- See `@docs/run.md`']) {
      put({ 'CLAUDE.md': '@a.md', 'a.md': text });
      assert.deepStrictEqual(listed(card()), [], text);
      put({ 'a.md': `${text}\n\n- Never use \`var\`` });
      assert.deepStrictEqual(listed(card()), ['Never use var'], text);
    }
  });
  it('a change to an imported file, or a new one, is on the next card', () => {
    put({ 'CLAUDE.md': '@a.md\n@b.md\n', 'a.md': '- Never use `eval`\n' });
    event('SessionStart');
    assert.deepStrictEqual(listed(card()), ['Never use eval']);
    put({ 'a.md': '- Never use `alert`\n', 'b.md': '- Never use `var`\n' });
    assert.deepStrictEqual(listed(JSON.parse(event('SessionEnd')).systemMessage), ['Never use alert', 'Never use var']);
  });
  it('20 of them are shown, 200 are looked for, and the card says what is left out', () => {
    put({ 'CLAUDE.md': '@a.md', 'a.md': Array.from({ length: 300 }, (_, i) => `- Never do thing number ${i}`).join('\n') });
    const out = card();
    assert.strictEqual(listed(out).length, 20);
    assert.match(out, /and 180 more/);
    assert.match(out, /Only the first 200 rules are listed/);
  });
  it('inside a repository a package may import from its root, outside git only from its own folder', () => {
    put({ 'pkg/CLAUDE.md': '@../shared.md\n', 'shared.md': '- Never use `eval`\n' });
    assert.match(card(path.join(app, 'pkg')), /CLAUDE\.md has no rules of its own[^]*@\.\.\/shared\.md \(outside the project\)/);
    execFileSync('git', ['init', '-q'], { cwd: app });
    assert.deepStrictEqual(listed(card(path.join(app, 'pkg'))), ['Never use eval']);
  });
  describe('rules of one project are not on the card of another', () => {
    const OTHER = '- Never use `secret` of other\n';
    let other;
    beforeEach(() => {
      other = path.join(tmp, 'other');
      put({ 'notes.md': OTHER }, other);
      put({ 'guide.md': '- Never use `eval`\n\n@../other/notes.md\n@deep/er.md\n', 'deep/er.md': `- Never use \`var\`\n\n@../../other/notes.md\n@${tmp}/other/notes.md\n` });
      for (const cwd of [app, other]) execFileSync('git', ['init', '-q'], { cwd });
    });
    const cards = () => [card(), JSON.parse(event('SessionEnd')).systemMessage, JSON.parse(event('Manual')).systemMessage];

    it('with the import in a CLAUDE.md of the repository', () => {
      put({ 'CLAUDE.md': '@guide.md\n' });
      for (const out of cards()) {
        assert.deepStrictEqual(listed(out), ['Never use eval', 'Never use var']);
        assert.match(out, /not listed: @\.\.\/other\/notes\.md \(outside the project\), @\.\.\/\.\.\/other\/notes\.md \(outside/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('with the same import in a CLAUDE.md above both', () => {
      put({ 'CLAUDE.md': '- Always write tests\n\n@app/guide.md\n@other/notes.md\n' }, tmp);
      for (const out of cards()) {
        assert.deepStrictEqual(listed(out), []);
        assert.match(out, /@app\/guide\.md \(named by a CLAUDE\.md outside the project\), @other\/notes\.md \(named by/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('through links', POSIX_ONLY, () => {
      fs.symlinkSync(other, path.join(app, 'linked'));
      fs.symlinkSync(path.join(other, 'notes.md'), path.join(app, 'notes.md'));
      put({ 'CLAUDE.md': '@linked/notes.md\n@notes.md\n' });
      for (const out of cards()) assert.match(out, /not listed: @linked\/notes\.md \(outside the project\), @notes\.md \(outside the project\)\n/);
      // A CLAUDE.md is where it really is.
      fs.rmSync(path.join(app, 'CLAUDE.md'));
      put({ 'CLAUDE.md': '@notes.md\n' }, other);
      fs.symlinkSync(path.join(other, 'CLAUDE.md'), path.join(app, 'CLAUDE.md'));
      for (const out of cards()) {
        assert.match(out, /@notes\.md \(named by a CLAUDE\.md outside the project\)/);
        assert.doesNotMatch(out, /secret/);
      }
    });
    it('in a worktree inside the repository, from the worktree alone', () => {
      put({ 'CLAUDE.md': '@guide.md\n' });
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: app, stdio: 'ignore' });
      git('add', '.');
      git('commit', '-qm', 'x');
      git('worktree', 'add', '-q', 'trees/one');
      const tree = path.join(app, 'trees', 'one');
      put({ 'CLAUDE.md': '@guide.md\n@../../guide.md\n', 'guide.md': '- Never use `alert`\n' }, tree);
      const out = card(tree);
      assert.deepStrictEqual(listed(out), ['Never use alert']);
      assert.match(out, /@\.\.\/\.\.\/guide\.md \(outside the project\)/);
    });
    describe('nor those of a checkout inside it', () => {
      const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' });
      const inner = () => path.join(app, 'inner');
      const KINDS = {
        'a nested repository': () => { put({ 'rules.md': OTHER, 'deep/er.md': OTHER }, inner()); git(inner(), 'init', '-q'); },
        'a submodule': () => {
          put({ 'rules.md': OTHER, 'deep/er.md': OTHER }, other);
          git(other, 'add', '.');
          git(other, 'commit', '-qm', 'x');
          git(app, 'submodule', '--quiet', 'add', other, 'inner');
          assert.ok(fs.statSync(path.join(inner(), '.git')).isFile());
        },
        'a worktree': () => {
          put({ 'rules.md': OTHER, 'deep/er.md': OTHER });
          git(app, 'add', '.');
          git(app, 'commit', '-qm', 'x');
          git(app, 'worktree', 'add', '-q', 'inner');
        },
      };
      for (const [name, make] of Object.entries(KINDS)) {
        it(`${name}, at every level and through a link`, () => {
          make();
          put({ 'CLAUDE.md': '@guide.md\n@inner/deep/er.md\n', 'guide.md': '- Never use `eval`\n\n@inner/rules.md\n@linked.md\n@inner/gone.md\n' });
          if (process.platform !== 'win32') fs.symlinkSync('inner/rules.md', path.join(app, 'linked.md'));
          for (const out of cards()) {
            assert.deepStrictEqual(listed(out), ['Never use eval']);
            assert.match(out, /not listed: @inner\/rules\.md \(belongs to another checkout\), /);
            assert.doesNotMatch(out, /secret/);
          }
          const { looked, result } = watch(() => load());
          const names = ['inner/rules.md', ...(process.platform === 'win32' ? [] : ['linked.md']), 'inner/deep/er.md'];
          assert.deepStrictEqual(result.unread, names.map(target => ({ target, why: 'belongs to another checkout' })));
          assert.deepStrictEqual(looked.filter(p => !p.startsWith(app) || p === path.join(app, '.git')), []);
          // On its own card the inner one has its rules, and none of the outer one.
          put({ 'CLAUDE.md': '@rules.md\n@../guide.md\n' }, inner());
          const own = card(inner());
          assert.deepStrictEqual(listed(own), ['Never use secret of other']);
          assert.match(own, /@\.\.\/guide\.md \(outside the project\)/);
        });
      }
      it('also when the project is a folder without git', () => {
        const plain = path.join(tmp, 'plain');
        put({ 'CLAUDE.md': '@a.md\n@repo/rules.md\n', 'a.md': '- Never use `eval`\n', 'repo/rules.md': OTHER }, plain);
        git(path.join(plain, 'repo'), 'init', '-q');
        assert.deepStrictEqual(listed(card(plain)), ['Never use eval']);
        assert.match(card(plain), /@repo\/rules\.md \(belongs to another checkout\)/);
      });
      it('a CLAUDE.md that is a link into one brings in nothing', POSIX_ONLY, () => {
        KINDS['a nested repository']();
        put({ 'CLAUDE.md': '@rules.md\n@guide.md\n' }, inner());
        fs.symlinkSync('inner/CLAUDE.md', path.join(app, 'CLAUDE.md'));
        assert.deepStrictEqual(listed(card()), []);
        assert.match(card(), /@rules\.md \(named by a CLAUDE\.md outside the project\), @guide\.md \(named by/);
      });
    });
    describe('nor when the checkout changes while the card is made', () => {
      // Runs the plugin, and moves something when it reads the ledger of the project.
      const during = (from, to, cwd, args, input) => {
        const preload = path.join(tmp, 'move.js');
        fs.writeFileSync(preload, `const fs = require('fs'); const real = fs.readFileSync; let done = false;
          fs.readFileSync = (file, ...args) => {
            if (!done && /dead-rules-audit.projects.[^/]*\\.json$/.test(String(file))) { done = true; fs.renameSync(${JSON.stringify(from)}, ${JSON.stringify(to)}); }
            return real(file, ...args);
          };`);
        const { stdout, stderr } = spawnSync(process.execPath, ['-r', preload, SCRIPT, ...args], { cwd, input, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home } });
        assert.ok(!fs.existsSync(from) && fs.existsSync(to), stderr);
        return args.length ? stdout : JSON.parse(stdout).systemMessage;
      };
      const say = (hook_event_name, cwd, more) => JSON.stringify({ hook_event_name, session_id: 's', cwd, ...more });
      const CALLERS = {
        'at the end of a session': cwd => [[], say('SessionEnd', cwd)],
        'at the end of a session that was compacted': (cwd) => {
          for (const source of ['startup', 'compact']) node([], say('SessionStart', cwd, { source }), cwd);
          return [[], say('SessionEnd', cwd)];
        },
        'at the next start': (cwd) => {
          node([], say('SessionEnd', cwd), cwd);
          return [[], say('SessionStart', cwd, { source: 'startup' })];
        },
        'with --render': () => [['--render'], undefined],
        'with a manual payload': cwd => [[], say('Manual', cwd)],
      };
      for (const [name, how] of Object.entries(CALLERS)) {
        it(`${name}: its .git goes, and the repository around it is next`, () => {
          const inner = path.join(app, 'inner');
          put({ 'parent.md': OTHER });
          put({ 'CLAUDE.md': '- Never use `var`\n\n@../parent.md\n@own.md\n', 'own.md': '- Never use `eval`\n' }, inner);
          execFileSync('git', ['init', '-q'], { cwd: inner });
          const before = card(inner);
          assert.deepStrictEqual(listed(before), ['Never use eval']);
          assert.match(before, /@\.\.\/parent\.md \(outside the project\)/);
          const [args, input] = how(inner);
          const out = during(path.join(inner, '.git'), path.join(tmp, 'gone'), inner, args, input);
          assert.match(out, /project: inner\n/);
          assert.deepStrictEqual(listed(out), []);
          assert.match(out, /not listed: @\.\.\/parent\.md \(belongs to another checkout\), @own\.md \(belongs to another checkout\)\n/);
          assert.doesNotMatch(out, /secret/);
        });
        it(`${name}: a .git comes to a folder without one`, () => {
          const plain = path.join(tmp, 'plain');
          put({ 'CLAUDE.md': '- Never use `var`\n\n@own.md\n', 'own.md': '- Never use `eval`\n' }, plain);
          put({ '.git/HEAD': 'ref: refs/heads/main\n' }, path.join(tmp, 'new'));
          assert.deepStrictEqual(listed(card(plain)), ['Never use eval']);
          const [args, input] = how(plain);
          const out = during(path.join(tmp, 'new', '.git'), path.join(plain, '.git'), plain, args, input);
          assert.deepStrictEqual(listed(out), []);
          assert.match(out, /not listed: @own\.md \(belongs to another checkout\)\n/);
        });
      }
    });
  });
  it('the personal CLAUDE.md brings in nothing, and the card says so', () => {
    put({ '.claude/CLAUDE.md': '- Never use `alert`\n\n@~/notes/mine.md\n@../../shared.md\n', 'notes/mine.md': '- Never use `eval`\n' }, home);
    put({ 'shared.md': '- Never use `var`\n' }, tmp);
    assert.deepStrictEqual(listed(card()), []);
    assert.match(card(), /not listed: @~\/notes\/mine\.md \(named by a CLAUDE\.md outside the project\), @\.\.\/\.\.\/shared\.md \(named by/);
  });
  it('a session that began before an update of the plugin still ends', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n' });
    event('SessionStart');
    const file = path.join(home, '.claude', 'dead-rules-audit', 'session-s.json');
    const { cwd, project, ts, rules } = JSON.parse(fs.readFileSync(file, 'utf-8'));
    fs.writeFileSync(file, JSON.stringify({ cwd, project, ts, rules }));
    fs.rmSync(path.join(app, 'CLAUDE.md'));
    event('SessionStart', { source: 'compact' });
    assert.match(JSON.parse(event('SessionEnd')).systemMessage, /1 sessions/);
  });

  describe('nothing is saved about imported rules', () => {
    const OWN = '# Rules\n\n- Never use `var`, use `const` instead\n';
    const IMPORTING = `${OWN}\n## Reference\n\n@style.md @gone.md\n`;
    let before;
    beforeEach(() => { before = process.env.HOME; process.env.HOME = home; });
    afterEach(() => { process.env.HOME = before; });
    const session = () => {
      const input = { session_id: 's', cwd: app };
      handleSessionStart(input);
      for (const [file, content] of [['a.js', 'var x = logger();\n'], ['b.js', 'const y = 1;\n']]) {
        handlePostToolUse({ ...input, tool_name: 'Write', tool_input: { file_path: path.join(app, file), content }, tool_response: { type: 'create', originalFile: null } });
      }
      return handleSessionEnd(input).systemMessage;
    };
    // Every call that changes something on disk, by any module of the plugin.
    const changes = (work) => {
      const names = Object.keys(fs).filter(k => /^(?:write|append|rename|unlink|rm|mkdir|mkdtemp|copy|cp|link|symlink|truncate|ftruncate|chmod|fchmod|lchmod|chown|fchown|lchown|utimes|futimes|lutimes|createWrite|fsync|fdatasync)/.test(k) && typeof fs[k] === 'function');
      const real = Object.fromEntries([...names, 'openSync', 'open'].map(k => [k, fs[k]]));
      const calls = [];
      const note = (k, args) => calls.push(`${k} ${args.filter(a => typeof a === 'string' && a.startsWith(tmp)).map(a => path.relative(tmp, a).replace(/\d+\.tmp$/, 'tmp')).join(' ')}`);
      for (const k of names) fs[k] = (...args) => { note(k, args); return real[k](...args); };
      for (const k of ['openSync', 'open']) fs[k] = (...args) => { if (typeof args[1] === 'number' ? args[1] & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT) : (args[1] || 'r') !== 'r') note(k, args); return real[k](...args); };
      try { work(); } finally { Object.assign(fs, real); }
      return calls;
    };
    const files = () => fs.readdirSync(path.join(home, '.claude'), { recursive: true }).map(String).sort();

    it('a session with imports makes the same changes on disk as one without', () => {
      put({ 'CLAUDE.md': OWN, 'style.md': '- Always use `logger`\n' });
      const without = changes(session);
      const names = files();
      forget();
      put({ 'CLAUDE.md': IMPORTING });
      let out;
      const withImports = changes(() => { out = session(); });
      assert.deepStrictEqual(listed(out), ['Always use logger']);
      assert.ok(without.length > 4, String(without));
      assert.deepStrictEqual(withImports, without);
      assert.deepStrictEqual(files(), names);
    });
    it('with imported rules alone an edit and a card change nothing', () => {
      put({ 'CLAUDE.md': '@style.md\n', 'style.md': '- Always use `logger`\n' });
      const edit = () => handlePostToolUse({ cwd: app, tool_name: 'Write', tool_input: { file_path: path.join(app, 'a.js'), content: 'logger();\n' }, tool_response: { type: 'create', originalFile: null } });
      assert.deepStrictEqual(changes(edit), []);
      assert.deepStrictEqual(listed(card()), ['Always use logger']);
      assert.deepStrictEqual(fs.readdirSync(home), []);
    });
    it('a card leaves the data folder byte for byte as it is', () => {
      put({ 'CLAUDE.md': IMPORTING, 'style.md': '- Always use `logger`\n' });
      session();
      const content = () => files().map((f) => { const file = path.join(home, '.claude', f); return [f, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf-8') : '', fs.statSync(file).mtimeMs]; });
      const was = content();
      assert.strictEqual(listed(card()).length, 1);
      assert.deepStrictEqual(content(), was);
    });
  });

  describe('a failure with imports costs only their list', () => {
    const NOT_NOW = /┌─ Rules from imported files ─+\n│ The list is not available this time: (?:no|out of time)\n└─+\n$/;
    // Runs the plugin with a fault in reading imports.
    const faulty = (fault, args, input) => {
      const preload = path.join(tmp, 'fault.js');
      fs.writeFileSync(preload, fault);
      const r = spawnSync(process.execPath, ['-r', preload, SCRIPT, ...args], { cwd: app, env: { ...process.env, HOME: home }, input, encoding: 'utf-8' });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout;
    };
    const FAULTS = {
      'an error in reading': "const fs = require('fs'); fs.realpathSync.native = () => { throw Object.assign(new Error('no'), { code: 'EMFILE' }); };",
      'no time left': "let t = 0; Object.defineProperty(globalThis, 'performance', { value: { now: () => (t += 501) } });",
    };
    for (const [name, fault] of Object.entries(FAULTS)) {
      it(name, () => {
        put({ 'CLAUDE.md': '# Rules\n\n- Never use `var`, use `const` instead\n\n## Reference\n\n@style.md\n', 'style.md': '- Always use `logger`\n' });
        for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'var x = 1;\n');
        const well = card();
        assert.strictEqual(listed(well).length, 1);
        const end = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 's', cwd: app });
        for (const out of [faulty(fault, ['--render']), JSON.parse(faulty(fault, [], end)).systemMessage]) {
          assert.match(out, NOT_NOW);
          assert.deepStrictEqual(listed(out), []);
          assert.deepStrictEqual(own(out).slice(1), own(well).slice(1));
          assert.ok(own(out).some(l => l.includes('promote')));
        }
        assert.strictEqual(ledger().sessions, 1);
        assert.strictEqual(listed(card()).length, 1);
      });
    }
    it('an image of 40,000 characters in a rule', () => {
      put({ 'CLAUDE.md': '- Never use `var`\n\n@style.md\n', 'style.md': `- Use this icon: ![icon](data:image/png;base64,${'iVBORw0KGgo'.repeat(3700)})\n` });
      write('a.js', 'var x = 1;\n');
      assert.match(card(), /1 +Never use var +1 +1 +0%/);
      assert.match(listed(card())[0], /^Use this icon: .{1,40}\.\.\.$/);
    });
  });

  describe('a card without rules says why, and does not ask for more edits', () => {
    it('no CLAUDE.md', () => {
      assert.match(card(), /No CLAUDE\.md found for this folder/);
      assert.doesNotMatch(card(), MORE);
    });
    it('an empty or a large one, and whose rules are used then', () => {
      for (const [text, why] of [['', 'is empty'], ['x'.repeat(MAX + 1), 'is larger than 256 KB and is not read']]) {
        put({ 'pkg/CLAUDE.md': text });
        const at = path.join(app, 'pkg');
        assert.ok(card(at).includes(`The nearest CLAUDE.md ${why}, so there are no rules to score.`), card(at));
        assert.doesNotMatch(card(at), /edit some files|No CLAUDE\.md|no rules of its own/);
        put({ 'CLAUDE.md': '- Never use `eval`\n' });
        write('pkg/a.js', 'eval("1");\n');
        assert.ok(card(at).includes(`The nearest CLAUDE.md ${why}. The rules are those of the next one found.`), card(at));
        assert.match(card(at), /Never use eval/);
        fs.rmSync(path.join(app, 'CLAUDE.md'));
      }
    });
    it('one that cannot be read', { skip: process.platform === 'win32' || process.getuid() === 0 }, () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      fs.chmodSync(path.join(app, 'CLAUDE.md'), 0);
      assert.match(card(), /CLAUDE\.md cannot be read/);
      assert.doesNotMatch(card(), /edit some files|No CLAUDE\.md|no rules of its own/);
    });
    it('one without rules, also at the end of a session', () => {
      put({ 'CLAUDE.md': 'A web shop.\n\n@notes.md\n', 'notes.md': 'It sells shoes.\n' });
      event('SessionStart');
      write('a.js', 'eval("1");\n');
      for (const out of [card(), JSON.parse(event('SessionEnd')).systemMessage]) {
        assert.match(out, /CLAUDE\.md has no rules of its own/);
        assert.doesNotMatch(out, MORE);
      }
    });
    it('also when older rows are still listed', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n' });
      write('a.js', 'eval("1");\n');
      put({ 'CLAUDE.md': 'A web shop.\n' });
      assert.match(card(), /CLAUDE\.md has no rules of its own[^]*Never use eval.*not in CLAUDE\.md now/);
    });
    it('with rules of its own that no edit has touched, it still asks for edits', () => {
      put({ 'CLAUDE.md': '- Never use `eval`\n\n@a.md', 'a.md': '- Never use `var`\n' });
      assert.match(card(), MORE);
      assert.strictEqual(listed(card()).length, 1);
    });
  });
  it('imports that are not read are named beside the rules that are', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n\n# Notes\n\n@gone.md @~/b.md @~/c.md @~/d.md @~/e.md\n' });
    for (let i = 0; i < 3; i += 1) write(`a${i}.js`, 'eval("1");\n');
    assert.match(card(), /violated 3\/3/);
    assert.match(card(), /Imports not read, their rules are not listed: @~\/b\.md \(outside the project\), @~\/c\.md \(outside the project\), @~\/d\.md \(outside the project\), 1 more\n/);
  });
  it('the card has the reason when the list cannot be made', () => {
    put({ 'CLAUDE.md': '- Never use `eval`\n\n@docs/a.md\n', 'docs/a.md': '@b.md\n'.repeat(65) });
    assert.match(card(), /0 rules tracked[^]*\n│ The list is not available this time: more than 64 @ imports in one instruction file\n/);
    put({ 'docs/a.md': 'x'.repeat(2 * 1024 * 1024 + 1) });
    assert.match(card(), /this time: cannot read docs\/a\.md \(larger than 2097152 bytes\)\n/);
  });
  it('a path cannot add lines to the card or fill it', () => {
    put({ 'CLAUDE.md': `@~/a\u2028b\u0007c.md @~/${'x'.repeat(500)}.md\n` });
    const line = card().split('\n').find(l => l.includes('not read'));
    assert.ok(line.length < 250, line);
    assert.doesNotMatch(card(), /[\u2028\u0007]/);
  });
  it('a card rendered from a ledger alone has no such lines', () => {
    assert.doesNotMatch(renderScorecard(emptyLedger()), /No rules found|No CLAUDE\.md|imported/);
  });
});

describe('long input', () => {
  // What a pattern could try again from every place, or for every length.
  const SEEDS = ['`', '` `` ', '~', '~~~ ', '~~~\n', '```\n', '```\n~~~\n', '> ', '- ', '1. ', ' ', '\n', '\r', '\u2028', '!', '@', '@a ', '@.', '@a.md!', '@a.md\n', '@a\\ ', '[@a](', '<!--', '-->', '<a ', 'a/../', '- Never use `eval`\n', '- Never use `a ', '- Use `.a.a.a', '- Use $$$(((', '- Use a b c d '];
  const repeated = (seed, size) => seed.repeat(Math.ceil(size / seed.length)).slice(0, size);

  it('is taken apart in time that grows with the text, whatever is in it', () => {
    const cases = SEEDS.flatMap(seed => [
      { id: JSON.stringify(seed), input: size => `@a${repeated(seed, size)}`, size: 100000 },
      { id: `${JSON.stringify(seed)}, with something behind it`, input: size => `${repeated(seed, size)}\rtext`, size: 100000 },
      { id: `a path and ${JSON.stringify(seed)}`, input: size => `@a${repeated(seed, size)}a`, size: 100000 },
    ]);
    cases.push({ id: 'ticks, one more each time', input: size => Array.from({ length: Math.sqrt(size) }, (_, i) => '`'.repeat(i + 1)).join(' '), size: 200000 });
    assertInStep(require.resolve('../lib/imports.js'), ({ importsOf, proseLines }, text) => {
      try { importsOf(text); } catch (e) { if (!/more than 64/.test(e.message)) throw e; }
      return [...proseLines(text)].length > 0;
    }, cases);
  });
  it('does not hold up the card', () => {
    const cpu = (work) => {
      const from = process.cpuUsage();
      work();
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    };
    const run = (text) => {
      put({ 'CLAUDE.md': '- Never use `var`\n\n@big.md\n', 'big.md': text });
      handleSessionEnd({ cwd: app, session_id: 'long' });
    };
    for (const seed of ['- Never use `eval`\n', `- Never use ${'`a '.repeat(600)}\n`, `- Never ${'1'.repeat(1800)}\n`, `- Never${' '.repeat(1800)}x\n`, '- Never use `a ', '- Never 1', '\n']) {
      const slow = outOfStep(run, { long: repeated(seed, MAX), short: repeated(seed, Math.ceil(MAX / PARTS)) }, cpu);
      assert.strictEqual(slow, undefined, `${JSON.stringify(seed.slice(0, 30))}: ${slow}`);
    }
  });
});
