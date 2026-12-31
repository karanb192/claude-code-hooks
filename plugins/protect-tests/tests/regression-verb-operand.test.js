#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a line that names a test in one
 * command and holds rm or mv in another, or only mentions the verb
 *
 * Run: node --test plugins/protect-tests/tests/regression-verb-operand.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

const LEVELS = ['critical', 'high', 'strict'];
const T = 'tests/a.test.js';
const RUN = `npx vitest run ${T}`;
// No such folder, so nothing here depends on the disk.
const NOWHERE = path.join(os.tmpdir(), 'protect-tests-no-such-folder');
const verdict = (command, level, cwd = NOWHERE) => {
  const result = checkTool('Bash', { command }, level, cwd);
  return result.blocked ? result.id : 'allow';
};
function each(commands, expected, levels = LEVELS, cwd = undefined) {
  for (const level of levels) for (const command of commands) {
    assert.strictEqual(verdict(command, level, cwd), expected, `${level}: ${command}`);
  }
}

const folders = [];
after(() => { for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true }); });
// files: a path ending in / is an empty folder; links: [target, name].
function project(files, links = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-line-'));
  folders.push(dir);
  for (const f of files) {
    fs.mkdirSync(path.join(dir, f.endsWith('/') ? f : path.dirname(f)), { recursive: true });
    if (!f.endsWith('/')) fs.writeFileSync(path.join(dir, f), 'x\n');
  }
  for (const [target, name] of links) fs.symlinkSync(target, path.join(dir, name), 'junction');
  return dir;
}

describe('Regression: a plain line is judged command by command', () => {
  it('allows a test run or a read next to an unrelated delete or rename', () => {
    each([`${RUN} && rm -rf coverage`, `${RUN}; rm -f /tmp/out.txt`, `rm -rf coverage && ${RUN}`, `${RUN} 2>&1 | tail -20; rm -rf ./packages/app/coverage/`,
      'pytest -q tests/test_a.py && rm -rf .pytest_cache', `ls ${T} >/dev/null || rm notes.log;`, `cat "${T}" && rm "old notes.log"`,
      `git add ${T} && git commit -m "rm unused helper"`, `git add ${T} && git commit -m 'mv a.bak away' && git push`, `cat ${T} | grep rm`, `cat ${T} | grep -n 'mv x.bak' | head -n 5`,
      `mv notes.md notes.md.bak && npx jest ${T}`], 'allow');
  });

  it('gives a delete the verdict it has when sent alone', () => {
    const dir = project([T, 'packages/build/tests/b.test.js', 'report.json/a.test.js', 'tests/testmath.txt', 'tests/test_a.py', 'testmath.txt'], [['tests', 'suite']]);
    for (const [first, second] of [[`ls ${T}`, 'rm -rf packages/build'], [`cat ${T}`, 'rm -rf report.json'], ['cat tests/testmath.txt', 'rm suite/testmath.txt'],
      ['pytest tests/test_a.py testmath.txt', 'rm testmath.txt'], [`ls ${T}`, 'rm -rf src'], [`ls ${T}`, 'rm src/old.js'],
      [`ls ${T}`, 'rm -rf tests'], [`ls ${T}`, `rm ${T}`], [`ls ${T}`, 'rm -rf packages/build/tests'], ['ls report.json', `mv ${T} ${T}.bak`]]) {
      for (const level of LEVELS) for (const cwd of [dir, path.join(dir, 'tests')]) {
        assert.strictEqual(verdict(first, level, cwd), 'allow', first);
        assert.strictEqual(verdict(`${first} && ${second}`, level, cwd) === 'allow', verdict(second, level, cwd) === 'allow', `${level}: ${first} && ${second}`);
      }
    }
  });

  // Fixed answers for commands sent alone: the test above compares the check with itself.
  it('gives a command sent alone a known verdict', () => {
    each(['rm -rf coverage', 'rm -rf packages/build', 'rm -rf report.json', 'rm testmath.txt', 'rm suite/testmath.txt', 'rm -rf src', 'rm src/old.js', 'rm -f /tmp/out.txt', 'rm notes.log',
      'mv notes.md notes.txt', RUN, `ls ${T}`, `cat ${T}`, 'pytest tests/test_a.py testmath.txt', `git add ${T}`, 'git commit -m "tidy up"'], 'allow');
    each(['rm -rf tests', `rm ${T}`, 'rm -rf packages/build/tests', `git rm ${T}`, 'rm test_a.py', 'rm *.test.js', 'find tests -delete', `mv ${T} /tmp/`], 'delete-test');
    each([`mv ${T} ${T}.bak`, 'mv a.test.js a.js', 'mv tests old'], 'rename-test', ['high', 'strict']);
    each([`mv ${T} ${T}.bak`, 'mv a.test.js a.js', 'mv tests old'], 'allow', ['critical']);
  });

  it('denies a line in which one command is a delete or rename of a test', () => {
    each([`npx vitest run && rm ${T}`, `${RUN} && rm -rf tests`, `${RUN} && rm -rf coverage tests`, `${RUN} && rm -rf coverage; rm ${T}`, `git add ${T} && git rm ${T}`,
      'docker run --rm node:22 rm -rf tests', `cat ${T} | grep rm; rm ${T}`, `rm ${T}; ls | head -5`], 'delete-test');
    each([`mv ${T} ${T}.bak && npx jest`, `npx jest ${T} && mv ${T} ${T}.bak`], 'rename-test', ['high', 'strict']);
  });
});

describe('Regression: a later command whose verdict depends on the disk', () => {
  it('denies a move into a folder that an earlier command removes', () => {
    const dir = project(['a.test.js', 'archive/']);
    each(['rm -r archive', 'mv a.test.js archive'], 'allow', LEVELS, dir);
    each(['rm -r archive && mv a.test.js archive', 'rm -r archive; mv a.test.js archive', 'rm -r archive || mv a.test.js archive'], 'delete-test', LEVELS, dir);
    fs.rmdirSync(path.join(dir, 'archive'));
    each(['mv a.test.js archive'], 'rename-test', ['high', 'strict'], dir);
  });

  it('judges the line as a whole whenever a later command looks at the disk', () => {
    each([`mv notes.md notes.md.bak && npx jest ${T}`], 'allow');
    each([`npx jest ${T} && mv notes.md notes.md.bak`, `mv a.md a.md.bak; ls ${T}; mv notes.md notes.md.bak`], 'rename-test', ['high', 'strict']);
  });

  it('has one place where a check reads the disk', () => {
    const lines = fs.readFileSync(SCRIPT, 'utf8').split('\n').filter(l => /\bfs\.\w/.test(l)).map(l => l.trim());
    assert.deepStrictEqual(lines, [
      'stat(p) { this.looks++; return fs.statSync(p); },',
      "read(p) { this.looks++; return fs.readFileSync(p, 'utf8'); },",
      'if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });',
      "fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'protect-tests', ...data }) + '\\n');",
    ]);
  });
});

describe('Regression: a line that is not plain is judged as a whole', () => {
  it('denies a test name that can reach a delete from another command', () => {
    each(['for f in tests/a.test.js tests/b.test.js; do rm "$f"; done', `ls ${T} | xargs rm`, `f=${T}; rm $f`, `rm $(ls ${T})`, `sh -c "rm ${T}"`, `git commit -m "$(rm ${T})"`], 'delete-test');
  });

  it('denies a line that changes the shell for the next command', () => {
    each(['cd tests/ && rm -r unit', '"cd" tests/ && rm -r unit', 'command cd tests/ && rm -r unit', `alias cat=rm; cat ${T}`, `X=${T}; rm x.log`, `source tests/env.sh; rm x.log`, `if ls ${T}; then rm x.log; fi`], 'delete-test');
  });

  it('denies other separators, redirects, and pipes into anything but a filter', () => {
    each([`ls ${T} & rm x.log`, `ls ${T}\nrm x.log`, `ls ${T} |& cat; rm x.log`, `ls ${T}; ; rm x.log`, `(ls ${T}); rm x.log`, `ls ${T} > out.log; rm x.log`, `ls ${T} 3>/dev/null; rm x.log`, `rm -rf coverage &>/dev/null cat ${T}`,
      `rm -rf coverage >/dev/null ${T}`, `ls ${T} | rm x.log`, `ls ${T} | tee x.log; rm x.log`, `ls | grep x ${T}; rm x.log`, `ls ${T} && rm *.log`, `ls ${T} && rm ~/x.log`, `ls ${T} # rm`], 'delete-test');
  });

  it('reads a line of up to 4,096 characters', () => {
    const line = (length) => { const rest = ` ${T} && rm notes.log`; return 'ls ' + 'a'.repeat(length - 3 - rest.length) + rest; };
    each([line(4096)], 'allow');
    each([line(4097)], 'delete-test');
  });
});

describe('Regression: a single command that only mentions the verb', () => {
  it('allows docker run --rm, a quoted commit message and a grep pattern', () => {
    each([`docker run --rm node:22 ${RUN}`, 'docker run --rm node:22 npm test', 'docker run --rm -it node:22 npm test 2>&1', 'docker run -t --rm node:22 cat tests/a.txt',
      'git commit -m "rm unused tests"', "git commit -am 'rm tests/old.test.js'", 'git commit -q -m "one\n\nrm the old tests"',
      'grep -rn "rm " tests/', `grep rm ${T}`, `grep -n 'mv x.bak' ${T}`], 'allow');
  });

  it('denies the same programs when the verb can still run or is not the mention', () => {
    each(['docker run --rm node:22 rm -rf tests', 'docker run --rm node:22 sh -c "rm -rf tests"', 'docker run --rm rm -rf tests', 'docker run --rm node:22 find tests -delete',
      `docker run --rm -v .:/app node:22 ${RUN}`, `docker run --rm --entrypoint rm node:22 ${RUN}`, `docker exec web rm ${T}`, `podman run --rm node:22 ${RUN}`,
      'git commit -m rm tests/a.test.js', `git commit -m "rm" ${T}`, 'git -c core.editor=rm commit -m "rm tests"', `git rm ${T}`,
      `grep x rm ${T}`, `grep -e "rm " ${T}`, 'grep tests/ -rn "rm "', 'rg --pre rm x tests/', 'rg "rm " tests/'], 'delete-test');
  });
});
