#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a delete of tests gets the verdict of
 * rm tests/a.test.js, whatever program does it and whatever folder it runs in
 *
 * Run: node --test plugins/protect-tests/tests/regression-delete-spellings.test.js
 */

require('../../../tests/isolate.js');
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

const SCRIPT = path.join(__dirname, '..', 'protect-tests.js');
const { checkTool } = require(SCRIPT);

const LEVELS = ['critical', 'high', 'strict'];
// No such folders, so nothing here depends on the disk.
const REPO = '/protect-tests-no-such-folder/app';
const TESTS = `${REPO}/tests`;
const verdict = (command, level, cwd) => {
  const result = checkTool('Bash', { command }, level, cwd);
  return result.blocked ? result.id : 'allow';
};
function each(commands, expected, cwd = REPO, levels = LEVELS) {
  for (const level of levels) for (const command of commands) {
    assert.strictEqual(verdict(command, level, cwd), expected, `${level} in ${cwd}: ${command}`);
  }
}

describe('Regression: the folder a delete runs in', () => {
  it('denies a delete by a bare name when the session works in a test folder', () => {
    each(['rm -r unit', 'rm helpers.js', 'rm *', 'git rm -r .', 'rm "$PWD/unit"', 'unlink helpers.js', 'find . -delete', "find . -name '*.js' -delete", 'ls | xargs rm -r',
      `cd ${TESTS} && rm -r unit`, 'rm ../tests/unit', 'git clean -fd', 'for f in *; do rm "$f"; done'], 'delete-test', TESTS);
    each(['rm a.js', 'rm ../b.js', 'rm -r ..'], 'delete-test', `${TESTS}/unit`);
  });

  it('follows a cd with options, quotes, a redirect or a group around it', () => {
    each(['cd tests 2>/dev/null && rm -r unit', 'cd -P tests && rm -r unit', 'cd te"st"s && rm -r unit', '{ cd tests; rm -r unit; }', 'if cd tests; then rm -r unit; fi',
      "bash -c 'cd tests; rm -r unit'", 'D=tests; cd $D && rm -r unit', 'env -C tests rm -r unit', 'git -C tests rm -r unit', 'cd tests && git clean -fd', 'cd tests && find . -delete'], 'delete-test');
  });

  it('allows output, names outside the folder and names it cannot see', () => {
    each(['rm -rf __pycache__', 'rm -rf build coverage', 'rm -rf bin obj', 'rm -f *.pyc', 'rm ../src/old.js', 'rm -rf ../dist', 'rm /tmp/out.txt', 'rm -f "$TMPFILE"', 'rm -rf unit/__pycache__',
      "find . -name '*.pyc' -delete", 'find . -name __pycache__ -type d -prune -exec rm -rf {} +', 'find . -type d -empty -delete', 'git clean -fdX', 'git clean -nd', 'npx rimraf coverage', 'ls *.log | xargs rm',
      'cd .. && rm notes.txt', 'npm rm lodash', 'docker ps -aq | xargs docker rm', 'pytest -q', 'git add .', 'npx rimraf node_modules package-lock.json && npm install'], 'allow', TESTS);
  });

  it('reads a move out of the test folder as a delete, and a disabled name as a rename', () => {
    each(['cd tests && mv unit /tmp/x', 'cd tests && mv -t /tmp unit'], 'delete-test');
    each(['cd tests && mv helpers.js helpers.js.bak'], 'rename-test', REPO, ['high', 'strict']);
    each(['cd tests && mv helpers.js helpers.js.bak'], 'allow', REPO, ['critical']);
    each(['cd tests && mv helpers.js support.js', 'cd tests && mv build /tmp/x', 'mv /tmp/a.js tests/a.js'], 'allow');
  });
});

describe('Regression: a project that is kept in a folder called test', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-home-')));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  after(() => {
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, 'work/test/app/.git'), { recursive: true });
  fs.mkdirSync(path.join(home, 'work/test/app/tests'));

  it('allows deletes in the repository, and denies them in its test folder', () => {
    each(['rm notes.txt', 'rm -r lib', 'npx rimraf lib', 'ls lib/*.js && rm lib/a.js'], 'allow', path.join(home, 'work/test/app'));
    each(['rm notes.txt', 'rm -r unit', 'npx rimraf unit'], 'delete-test', path.join(home, 'work/test/app/tests'));
  });

  it('takes a folder directly in the home or temp folder for a project, with no repository', () => {
    process.env.HOME = process.env.USERPROFILE = '/protect-tests-home';
    each(['rm notes.txt', 'rm -r lib', 'npx rimraf lib'], 'allow', '/protect-tests-home/test');
    each(['rm notes.txt', 'rm -r lib', 'npx rimraf lib'], 'allow', '/protect-tests-home/test/app');
    each(['rm notes.txt'], 'delete-test', '/protect-tests-home/app/tests');
    each(['npx rimraf /tmp/test', 'cd /tmp && npx rimraf test'], 'allow');
  });
});

describe('Regression: a generated name in the path of a delete', () => {
  it('denies a path that goes through an output folder and out again', () => {
    each(['cd tests && rm -r build/../unit', 'cd tests && rm -r build/./../unit', 'cd tests && rm -r node_modules/../dist/../unit', 'cd tests && rm -r build/{../unit,x}', 'npx rimraf build/../tests'], 'delete-test');
    each(['rm -r build/../unit'], 'delete-test', TESTS);
  });

  it('allows output by any path, and tests that were built', () => {
    each(['cd tests && rm -r build/../dist', 'cd tests && rm -rf ./build', 'cd tests && rm -r build/{a,b}', 'npx rimraf tests/__pycache__ tests/unit/__pycache__', 'npx rimraf dist/test', 'npx rimraf build/test'], 'allow');
  });

  it('denies tests in a package that is called build', () => {
    each(['npx rimraf packages/build/tests'], 'delete-test');
  });
});

describe('Regression: programs that delete', () => {
  it('denies rimraf, del-cli and trash-cli on tests, however they are started', () => {
    each(['rimraf tests', 'npx rimraf tests/a.test.js', 'npx -y rimraf@5 ./tests', 'npx -p rimraf rimraf tests', 'npx rimraf --glob "tests/**"', 'npx rimraf "**/*.test.js"', 'npx -c "rimraf tests"', 'npm exec -- rimraf tests',
      'pnpm exec rimraf tests', 'pnpm --dir tests exec rimraf unit', 'pnpm dlx rimraf tests', 'yarn rimraf tests', 'bunx rimraf tests', './node_modules/.bin/rimraf tests', 'node node_modules/rimraf/bin.js tests', 'npx del-cli tests',
      'npx trash-cli tests', 'npx cross-env A=1 rimraf tests', 'npx rimraf dist tests', 'npx rimraf dist && npx rimraf tests', 'su -c "rimraf tests"', 'script -q /dev/null rimraf tests', 'function clean { rimraf tests; }; clean', 'grm -rf tests', 'gio trash "tests"'], 'delete-test');
  });

  it('allows the same programs on other paths, and their names as text', () => {
    each(['npx rimraf dist', 'npx rimraf dist && npx vitest run tests/a.test.js', 'npx rimraf dist && npx vitest run tests/a.test.js > out.log', 'npx rimraf coverage && npx jest tests/ 2>&1 | tee test.log', 'npx rimraf "dist/**/*.map"',
      'npx rimraf test-results', 'npm i -D rimraf && npx jest tests/a.test.js', 'grep -rn rimraf tests/', 'grep -rn "rimraf tests" .', 'echo "npx rimraf tests"', 'echo rimraf tests/a.test.js', 'git commit -m "replace rimraf tests"',
      'ls tests # npx rimraf tests', "cat > notes.md <<'EOF'\nnpx rimraf tests\nEOF", 'npx del-cli --dry-run tests'], 'allow');
  });

  it('denies git clean of a test folder, and allows its dry run and ignored files', () => {
    each(['git clean -fdx tests', 'git clean -f -d -- tests/unit', 'git -C tests clean -fdx'], 'delete-test');
    each(['git clean -nd tests', 'git clean -fdX tests', 'git clean -fd src', 'git clean -fdx node_modules dist'], 'allow');
  });

  it('denies a delete by inline code', () => {
    each([`python3 -c "import shutil; shutil.rmtree('tests')"`, `python3 -c "import os; os.remove('tests/a.py')"`, `python3 - <<'EOF'\nimport shutil\nshutil.rmtree("tests")\nEOF`, `node -e "require('fs').rmSync('tests', { recursive: true })"`,
      `node -e "require('child_process').execSync('npx rimraf tests')"`, `ruby -e "File.delete('tests/a_test.rb')"`,
      `node --eval="require('fs').rmSync('tests')"`, `awk 'BEGIN { system("rimraf tests") }'`], 'delete-test');
    each([`python3 -c "import shutil; shutil.rmtree('dist'); print(open('tests/a.py').read())"`, `python3 -c "import os; print(os.listdir('tests'))"`, `node -e "require('fs').rmSync('dist', { recursive: true })"`,
      `awk '/rimraf/ { print }' tests/a.test.js`, `awk '{ system("echo " $1) }' tests/a.txt`], 'allow');
  });
});

describe('Regression: a program that another program runs on the files it finds', () => {
  it('denies git grep -O with a program that deletes', () => {
    each(['git grep -Orm x tests/a.test.js', 'git grep -nOrm x tests', 'git grep -Ounlink -e x -- tests', 'git grep -O"rm -f" x tests/a.test.js', 'git -C tests grep -Orm x', 'GIT_PAGER=unlink git grep -O x tests', 'git -c core.pager=unlink grep -O x tests'], 'delete-test');
    each(['git grep -Orm x'], 'delete-test', TESTS);
  });

  it('allows git grep with a pager, and on other files', () => {
    each(['git grep -O x tests/a.test.js', 'git grep -Oless x tests/a.test.js', 'git grep -O"code -w" x tests', 'git grep -n x tests/a.test.js', 'git grep -e Orm tests/a.test.js', 'git grep -eOrm tests/a.test.js', 'git grep -Orm x src'], 'allow');
  });

  it('denies find, fd, xargs, parallel and loops that hand tests to a delete', () => {
    each(["find . -name '*.test.js' -exec npx rimraf {} +", 'find tests -type f -exec sh -c \'rimraf "$@"\' _ {} +', "find . -name '*.test.js' -print0 | xargs -0 npx rimraf", 'git ls-files tests | xargs rimraf', "grep -rl 'describe(' tests | xargs rimraf",
      'ls tests | xargs -I % rimraf %', 'fd . tests -x rm', "fd '\\.test\\.js$' -X rm", 'parallel rimraf ::: tests/a.test.js', 'find tests | while read -r f; do rm "$f"; done', 'while read -r f; do rm "$f"; done < <(find tests)',
      'for f in $(find tests -type f); do rimraf "$f"; done', 'echo "npx rimraf tests" | sh'], 'delete-test');
    each(["find . -not -empty -delete", "find . -name '*.pyc' -o -name '*.js' -delete"], 'delete-test', TESTS);
  });

  it('allows the same searches when tests are only read', () => {
    each(["find tests -name '*.js' -exec grep -l rimraf {} +", 'git ls-files tests | xargs wc -l', 'git diff --name-only tests | xargs npx prettier --write', 'fd . tests -x wc -l', 'ls dist | xargs npx rimraf', 'cat files.txt | xargs npx rimraf',
      'for f in tests/*.js; do node "$f"; done', 'ls tests && npx rimraf dist'], 'allow');
  });
});

describe('Regression: options are read before operands', () => {
  it('does not take the value of an option for a flag, or -- for a folder', () => {
    each(['git clean -fd -enode_modules -- tests', 'git clean -fdenode_modules tests', 'git clean -fd -e -n tests', 'git clean --force --exclude=-n -d tests', 'git -C tests rm -r -- unit -n', 'cd -P -- tests && rm -r unit', 'cd -- tests && npx rimraf unit',
      'cd -- tests && git clean -fd', 'pushd -- tests && npx rimraf unit', 'sudo -nu me rimraf tests', 'timeout -k 5 10 rimraf tests', 'env -u A -- rimraf tests', 'bash -c -- "rimraf tests"', 'pnpm --dir=tests exec rimraf unit',
      `node -r dotenv/config -e "fs.rmSync('tests')"`, 'git ls-files tests | xargs --max-args 1 rimraf', 'git grep -m 1 -Orm -e x -- tests'], 'delete-test');
  });

  it('does not take the value of an option for a program or a path', () => {
    each(['git grep -e -Orm -- tests', 'git grep -e -Ounlink -- tests', 'git grep -e -Orm tests', 'git clean -fd -e tests src', 'git clean -fdx --exclude tests dist', 'git clean -fdn -e x tests', 'env -u tests rimraf dist', 'npx --package tests rimraf dist',
      'grep -e rimraf tests/a.test.js', 'ls dist | xargs -I tests rimraf dist/tests'], 'allow');
  });
});

describe('Regression: text is judged by what it resolves to', () => {
  it('denies a test that is moved to another name from inside its folder', () => {
    const moves = ['git -C tests mv widget.test.js ../src/widget.js', 'git -C tests mv widget.test.js widget.js', 'git -C tests mv -- widget.test.js widget.js', 'env -C tests mv a.test.js a.js', 'git -C tests mv helpers.js helpers.js.bak', 'git -C packages mv app/tests app/old'];
    each(moves, 'rename-test', REPO, ['high', 'strict']);
    each(moves, 'allow', REPO, ['critical']);
    each(['git -C tests mv unit /tmp/x', 'cd -- tests && mv unit ~/.Trash/'], 'delete-test');
    each(['git -C tests mv widget.test.js ../src/widget.test.js', 'git -C tests mv widget.test.js unit/widget.test.js', 'git -C tests mv helpers.js ../src/helpers.js', 'git -C tests mv -n widget.test.js widget.js', 'git -C packages mv app/tests app/spec'], 'allow');
  });

  it('allows a delete call that is a comment or a text in code', () => {
    each([`python3 -c "print(42) # shutil.rmtree('tests')"`, `python3 -c "print('os.remove(1)', 'tests/a')"`, `python3 - <<'EOF'\n"""\nshutil.rmtree('tests')\n"""\nEOF`, `node -e "console.log('fs.rmSync(1)', 'tests')"`, `node -e "// fs.rmSync('tests')"`,
      `node -e "/* fs.rmSync('tests') */ fs.rmSync('dist')"`, `node -e "console.log('npx rimraf tests'); require('child_process').execSync('ls')"`, `awk '{ print "rimraf tests" }' a.txt`,
      `python3 -c "p='dist/a'; print(open('tests/a.py').read()); os.remove(p)"`, `node -e "fs.rmSync(path.join('dist', 'tests'))"`], 'allow');
  });

  it('denies a delete call next to a comment or a text', () => {
    each([`python3 -c "print('#'); shutil.rmtree('tests')"`, `node -e "console.log('//'); fs.rmSync('tests')"`, `node -e "x = /'/; fs.rmSync('tests')"`, `node -e "const a = 4 / 2; fs.rmSync('tests'); const b = 1 / 2"`, `python3 -c "p='tests/a.py'; os.remove(p)"`,
      `python3 -c "os.remove(os.path.join('tests', 'a.py'))"`, `node -e "cp.spawnSync('npx', ['rimraf', 'tests'])"`, `python3 -c "os.system('rimraf tests')"`], 'delete-test');
  });

  it('judges an item of a list by the whole path it is put in', () => {
    each(['git ls-files tests | xargs -I{} rimraf dist/{}', 'find tests -type f -exec rimraf dist/{} +', 'for f in $(git ls-files tests); do rimraf "dist/$f"; done', 'while read -r f; do rimraf "dist/$f"; done < <(git ls-files tests)', 'git ls-files tests | xargs -I{} rimraf /tmp/out/{}',
      'ls tests | xargs -I{} rimraf lib/{}'], 'allow');
    each(['git ls-files tests | xargs -I{} rimraf ./{}', 'ls tests | xargs -I{} rimraf tests/{}', 'find tests -type f -exec rimraf ./{} +'], 'delete-test');
  });
});

describe('Regression: a delete and a rename on one line', () => {
  it('answers with the delete, at the critical level, in either order', () => {
    for (const rename of ['git -C tests mv helpers.js helpers.js.bak', '(cd tests && mv helpers.js helpers.js.bak)', 'mv tests/a.test.js tests/a.test.js.bak', 'git -C tests mv widget.test.js ../src/widget.js']) {
      for (const remove of ['rm dist/widget.test.js', 'rm -rf tests', 'npx rimraf tests']) for (const command of [`${rename} && ${remove}`, `${remove}; ${rename}`]) for (const level of LEVELS) {
        const { id, level: answered } = checkTool('Bash', { command }, level, REPO);
        assert.deepStrictEqual([id, answered], ['delete-test', 'critical'], `${level}: ${command}`);
      }
    }
  });
});

describe('Regression: a cd that may not move the shell', () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-folders-')));
  after(() => fs.rmSync(project, { recursive: true, force: true }));
  for (const folder of ['.git', 'src', 'tests/unit']) fs.mkdirSync(path.join(project, folder), { recursive: true });
  const inside = path.join(project, 'tests');

  it('keeps the test folder in mind when the cd can fail, or runs beside the shell', () => {
    each(['cd ../nowhere; rm -r unit', 'cd ../nowhere || true; rm -r unit', 'cd ../nowhere && ls; rm -r unit', 'CD ../src && rm -r unit', 'env cd ../src; rm -r unit', '(cd ../src); rm -r unit', 'cd ../src | cat; rm -r unit', 'cd ../src & rm -r unit'], 'delete-test', inside);
  });

  it('follows a cd that works, or without which the line stops', () => {
    each(['cd ../src; rm old.js', 'cd ../nowhere && rm old.js', 'cd ../nowhere || exit 1; rm old.js', 'cd ../nowhere || { echo no; exit 1; }; rm old.js', 'set -e; cd ../nowhere; rm old.js', 'cd ..; rm notes.txt', 'command cd ../src; rm old.js', 'cd "$DIR"; rm -rf foo'], 'allow', inside);
  });
});

describe('Regression: words the shell puts together', () => {
  it('denies a name or a program split by quotes, a backslash, a variable or a glob', () => {
    each(['rm -rf te"st"s', 'r\\m -rf t\\ests', 'T=tests; rm -rf "$T"', 'T=te; rm -rf "${T}sts"', 'rm -rf "${D:-tests}"', 'T=(tests src/x); rimraf "${T[@]}"', 'CMD="rimraf tests"; $CMD', '$(which rimraf) tests', 'rm -rf [t]ests', 'rm -rf tes?s',
      'rimraf te{st,}s', 'find te"st"s -delete', "git rm -r ':(top)tests'"], 'delete-test');
  });

  it('allows other names spelled the same ways', () => {
    each(['rm -rf di"st"', 'OUT=dist; rm -rf "$OUT"', 'rm -rf "${TMPDIR:-/tmp}/work"', 'rm -rf [d]ist', 'rm -rf t*', 'for d in dist build; do rm -rf $d; done', 'T=tests; npx vitest run $T', 'tmp=$(mktemp -d); rm -rf $tmp', 'echo $((1 << 2)); rm -rf dist'], 'allow');
  });
});

describe('Regression: reading a line as words', () => {
  it('denies from the hook script, in the session folder it is given', () => {
    const run = (command, cwd) => {
      const child = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }) });
      assert.strictEqual(child.status, 0, child.stderr);
      return JSON.parse(child.stdout).hookSpecificOutput?.permissionDecision ?? 'allow';
    };
    assert.strictEqual(run('rm -r unit', TESTS), 'deny');
    assert.strictEqual(run('npx rimraf tests/a.test.js', REPO), 'deny');
    assert.strictEqual(run('rm -r unit', REPO), 'allow');
    assert.strictEqual(run('npx rimraf dist', REPO), 'allow');
  });

  it('gives an answer for text that is no complete command', () => {
    each(['rm "', "rm '", 'rm $(', 'rm `', 'rm ${', 'rm {', 'cat <<', 'cat <<X', '(', ')', '|', 'for x in; do rm $x; done', 'T=(; rm "${T[@]}"', 'find -exec', 'xargs -I', 'git -C', 'git grep -O', 'env -S', 'npx -c', 'cd', 'rm \\'], 'allow');
  });

  it('reads 100,000 characters in time that grows in step with them', () => {
    const repeat = (unit, before = '', tail = '') => (size) => before + unit.repeat(size / unit.length) + tail;
    const cases = [
      ['brace lists', repeat('{a,b}', 'rm '), 'allow'], ['open braces', repeat('{a,', 'rm '), 'allow'], ['globs', repeat('te*x ', 'rm '), 'allow'], ['heredocs', repeat('cat <<a\nx\na\n'), 'allow'], ['open heredocs', repeat('<<a '), 'allow'],
      ['substitutions', repeat('$(a) '), 'allow'], ['nested substitutions', repeat('$('), 'allow'], ['nested defaults', repeat('${a:-', 'echo '), 'allow'], ['a variable that holds itself', repeat('D=$D$D; '), 'allow'], ['groups with a cd', repeat('{ cd a; rm x; }; '), 'allow'],
      ['nested xargs', repeat('xargs '), 'allow'], ['nested find', repeat('find . -exec '), 'allow'], ['pipes into xargs', repeat('ls | xargs rm | '), 'allow'], ['deletes in code', repeat("rm('a');", 'node -e "', '"'), 'allow'],
      ['assignments in code', repeat("a='b';rm(a);", 'node -e "', '"'), 'allow'], ['quotes that never end', repeat("'a\\\\", 'node -e "', '"'), 'allow'], ['folders left and entered', repeat('cd ../x; ', 'cd tests; '), 'allow'],
      ['parent folders', repeat('../a ', 'cd b/c; rm '), 'allow'], ['brace lists, then a delete of tests', repeat('{a,b} ', 'rimraf ', 'tests'), 'delete-test'],
    ];
    assertInStep(SCRIPT, (guard, command, cwd) => {
      const result = guard.checkTool('Bash', { command }, 'high', cwd);
      return result.blocked ? result.id : 'allow';
    }, cases.map(([id, input, expected]) => ({ id, given: REPO, size: 100000, input, verdict: expected })));
  });
});
