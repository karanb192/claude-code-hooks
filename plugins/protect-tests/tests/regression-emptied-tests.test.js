#!/usr/bin/env node
/**
 * Regression tests for protect-tests.js: a test that is emptied, linked to the
 * null device or taken away by a sync or archive program gets the verdict of
 * rm tests/a.test.js, and writing a test stays allowed
 *
 * Run: node --test plugins/protect-tests/tests/regression-emptied-tests.test.js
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
  return result.blocked ? `${result.id}/${result.level}` : 'allow';
};
const each = (commands, expected, cwd = REPO) => {
  for (const level of LEVELS) for (const command of commands) {
    assert.strictEqual(verdict(command, level, cwd), expected, `${level} in ${cwd}: ${command}`);
  }
};
const denies = (commands, cwd) => each(commands, 'delete-test/critical', cwd);
const allows = (commands, cwd) => each(commands, 'allow', cwd);

describe('Regression: a redirect that leaves a test empty', () => {
  it('denies a redirect with no command, or with one that prints nothing', () => {
    denies([': > tests/a.test.js', '> tests/a.test.js', '>| tests/a.test.js', '2> tests/a.test.js', ': &> tests/a.test.js', ': >& tests/a.test.js', ':>"tests/a.test.js"', 'true > tests/a.test.js', '/usr/bin/true > tests/a.test.js', '> tests/a.test.js :',
      'X=1 > tests/a.test.js', ': > te"st"s/a.test.js', ': > build/../tests/a.js', ': > "$PWD/tests/a.js"', ': > src/a.spec.ts', ': > handler_test.go', '(:) > tests/a.test.js', '{ :; } > tests/a.test.js', 'if true; then :; fi > tests/a.test.js', 'for i in 1 2; do :; done > tests/a.test.js', ': > tests/a.test.js > /dev/null']);
  });

  it('reads the zsh spelling of the same redirect', () => {
    denies([': >! tests/a.test.js', '>! tests/a.test.js', 'cat /dev/null >! tests/a.test.js', 'echo -n >! tests/a.test.js', ': >!tests/a.test.js']);
  });

  it('denies blank text and an empty input', () => {
    denies(['echo -n > tests/a.test.js', 'echo -n "" > tests/a.test.js', 'echo > tests/a.test.js', 'echo "" > tests/a.test.js', "echo $'' > tests/a.test.js", "printf '' > tests/a.test.js", "printf '%s' '' > tests/a.test.js", 'echo hi 2> tests/a.test.js',
      'cat /dev/null > tests/a.test.js', 'cat < /dev/null > tests/a.test.js', "cat > tests/a.test.js <<'EOF'\nEOF", 'cat <<< "" > tests/a.test.js', 'head -c 0 src/a.js > tests/a.test.js', 'head -n0 src/a.js > tests/a.test.js', 'head -0 src/a.js > tests/a.test.js', 'sort /dev/null > tests/a.test.js', 'cat <(:) > tests/a.test.js',
      "sh -c ':' > tests/a.test.js"]);
  });

  it('denies tee and sponge with an empty input', () => {
    denies([': | tee tests/a.test.js', 'echo -n | tee out.log tests/a.test.js > /dev/null', 'tee tests/a.test.js < /dev/null', 'cat /dev/null | sudo tee tests/a.test.js', ': | cat | tee tests/a.test.js', '(:) | tee tests/a.test.js', ': | sponge tests/a.test.js', ': | cat > tests/a.test.js']);
  });

  it('allows a redirect whose command may print something', () => {
    allows(["cat > tests/a.test.js <<'EOF'\nit('adds', () => {});\nEOF", 'echo "it(1)" > tests/a.test.js', "printf 'it(1)' > tests/a.test.js", 'echo "$BODY" > tests/a.test.js', 'echo "$(cat src/a.js)" > tests/a.test.js', 'X=; if true; then X=it; fi; echo "$X" > tests/a.test.js', 'cat > tests/a.test.js', 'cat src/a.js > tests/a.test.js',
      'cat src/a.js /dev/null > tests/a.test.js', 'cat /dev/null <(ls) > tests/a.test.js', 'head -10 src/a.js > tests/a.test.js', 'tail -n +0 src/a.js > tests/a.test.js', 'npm test > tests/out.txt 2>&1', 'npm test 2> tests/err.txt', 'sh gen.sh > tests/a.test.js', '(:; cat src/a.js) > tests/a.test.js', '{ :; echo a; } > tests/a.test.js', '{ echo a; :; } > tests/a.test.js',
      'for f in a b; do :; cat $f; done > tests/a.test.js', 'if [ -f x ]; then :; else cat y; fi > tests/a.test.js', 'f() { echo a; }; f > tests/a.test.js', 'echo hi 2> tests/a.test.js >&2', '{ echo hi >&2; } > tests/a.test.js 2>&1', 'exec > tests/out.txt', 'echo "it(1)" > tests/a.test.js > tests/b.test.js']);
    allows(['echo "it(1)" | tee tests/a.test.js', 'tee tests/a.test.js', 'tee tests/a.test.js < src/a.js', "cat <<'EOF' | tee tests/a.test.js\nit(1)\nEOF", 'tee -a tests/a.test.js < /dev/null']);
    allows([': >> tests/a.test.js', 'echo "" >> tests/a.test.js', 'cat /dev/null >> tests/a.test.js', 'touch tests/a.test.js']);
  });

  it('allows other files, output in a test folder, and files that are made empty on purpose', () => {
    allows([': > notes.txt', '> "$LOG"', ': > /tmp/out.txt', 'truncate -s 0 src/a.js', ': > tests/out.log', 'truncate -s 0 tests/out.log', ': > dist/test/a.js', 'cd tests && : > out.log', 'cd tests/.. && : > notes.txt', 'cat /dev/null | wc -c',
      ': > tests/__init__.py', 'echo "" > tests/unit/__init__.py', 'cp /dev/null tests/__init__.py', 'for d in tests tests/unit; do : > "$d/__init__.py"; done', 'mkdir -p tests/empty && : > tests/empty/.gitkeep']);
  });

  it('allows the same text where nothing runs it', () => {
    allows(['echo ": > tests/a.test.js"', 'git commit -m "truncate -s 0 tests/a.test.js is refused now"', "git commit -m \"$(cat <<'EOF'\nfix the guard\n\n> tests/a.test.js was empty\nEOF\n)\"", "cat > notes.md <<'EOF'\n: > tests/a.test.js\ncp /dev/null tests/a.test.js\nEOF",
      'cat > notes.md <<EOF\nsay \\"$x\\" ; > tests/a.test.js\ncp /dev/null tests/a.test.js\nEOF', 'ls tests # : > tests/a.test.js', 'grep -rn "/dev/null" tests', '[[ "$a" > "tests/a.test.js" ]] && echo later', 'if (( tests > 0 )); then echo ok; fi', "awk '{ print > \"tests/a.txt\" }' src/a.txt"]);
  });
});

describe('Regression: a program that leaves a test empty', () => {
  it('denies cp, install, ln and dd from the null device', () => {
    denies(['cp /dev/null tests/a.test.js', 'cp -fv -- "/dev/null" tests/a.test.js', '/bin/cp /dev/null tests/a.test.js', '\\cp /dev/null tests/a.test.js', 'CP /dev/null tests/a.test.js', 'gcp /dev/null tests/a.test.js', 'cp //dev/./null tests/a.test.js', 'cp /dev/stdin tests/a.test.js < /dev/null', 'cd /dev && cp null ' + TESTS + '/a.test.js',
      'install /dev/null tests/a.test.js', 'install -D -m644 /dev/null tests/a.test.js', 'install /dev/null tests/a.test.js -m 644', 'ln -sfn /dev/null tests/a.test.js', 'ln -s -f /dev/null tests/a.test.js', 'ln --symbolic --force /dev/null tests/a.test.js', 'dd if=/dev/null of=tests/a.test.js', 'dd of=tests/a.test.js if=src/a.js count=0', 'dd of=tests/a.test.js < /dev/null']);
  });

  it('denies truncate to nothing', () => {
    denies(['truncate -s 0 tests/a.test.js', 'truncate -s0 tests/a.test.js', 'truncate tests/a.test.js -s 0', 'truncate --size=0 tests/a.test.js', 'truncate --size 0 -- tests/a.test.js', "truncate -cs '<0' tests/a.test.js", 'truncate -s 0K tests/a.test.js', 'truncate -r /dev/null tests/a.test.js', 'truncate -s 0 src/a.js tests/a.test.js', 'truncate -s 0 tests/*.test.js', 'truncate -s 0 $(git ls-files tests)']);
  });

  it('allows a copy, a link or a size that keeps or writes content', () => {
    allows(['cp src/a.js tests/a.test.js', 'cp -r lib tests/lib', 'cp tests/a.test.js /dev/null', 'install -m 644 src/a.js tests/a.test.js', 'install -d tests/unit', 'ln -s ../fixtures tests/fixtures', 'ln -sf ../src/a.js tests/a.js', 'truncate -s 10M tests/fixtures/big.bin', 'truncate -s -1 tests/a.test.js', 'truncate -s +0 tests/a.test.js',
      'dd if=/dev/zero of=tests/fixtures/big.bin bs=1M count=10', 'dd if=/dev/null of=tests/a.js conv=notrunc', 'dd if=/dev/null of=tests/a.bin bs=1 seek=100', 'dd if=tests/a.bin of=/dev/null', 'sed -i "s/a/b/" tests/a.test.js', 'mv tests/a.test.js tests/b.test.js', 'git diff --no-index /dev/null tests/a.test.js']);
  });
});

describe('Regression: a program that takes tests away while it copies or packs', () => {
  it('denies a sync that deletes in a test folder, or removes what it read there', () => {
    denies(['rsync -a --delete empty/ tests/', 'rsync --delete -a empty/ tests', 'rsync -a empty/ tests/ --delete', 'rsync -a --del empty/ tests/', 'rsync -a --delete-after --exclude x empty/ tests/', 'rsync -a --delete empty/ tests/ --exclude x', 'rsync -a --delete --partial --compress empty/ tests/', 'cd tests && rsync -a --delete ../empty/ ./',
      'rsync -a --remove-source-files tests/ /tmp/x/', 'find tests -type f | rsync -a --remove-source-files --files-from=- . /tmp/x', 'rclone sync --transfers 4 empty tests', 'rclone move tests remote:x', 'rclone purge tests', 'aws s3 sync s3://b/x tests --delete', 'aws --profile x s3 mv tests s3://b/x --recursive']);
  });

  it('denies an archiver that removes what it packs', () => {
    denies(['tar --remove-files -cf /tmp/t.tar tests', 'tar -czf /tmp/t.tgz tests --remove-files', 'tar czf /tmp/t.tgz --remove-files tests', 'tar --remove-f --create --file=t.tar tests', 'tar --remove-files -cf t.tar -C tests unit', 'tar --remove-files -cf t.tar -C src a.js -C ../tests unit', 'tar cfC t.tar tests unit --remove-files', "find tests -name '*.js' | tar --remove-files -cf t.tar -T -",
      '7z a -sdel t.7z tests', '7z a t.7z ./tests/ -sdel', '7z a -sdel t.7z -ir!tests', 'zip -m t.zip tests/a.test.js', "zip -r -mq t.zip tests -x '*.log'", 'zip -r --move t.zip tests', 'find tests | zip -m t.zip -@', 'rar m t.rar tests', 'rar a -df t.rar tests']);
  });

  it('denies a compressor that puts a packed file in the place of a test', () => {
    denies(['gzip tests/a.test.js', 'gzip -r9 tests', 'bzip2 tests/a.test.js', 'xz -T 4 tests/a.test.js', 'brotli -j tests/a.test.js', 'find tests -type f -exec gzip {} +']);
  });

  it('allows the same programs without that option, on other paths, and in a dry run', () => {
    allows(['rsync -a src/ tests/', 'rsync -a --delete build/ dist/', 'rsync -a --delete --exclude tests src/ dist/', 'rsync -a --delete src tests package.json dist/', 'rsync -avn --delete empty/ tests/', 'rsync -a --delete tests/ host:app/tests/', 'rsync -a --delete tests/ dist/', 'rsync -a --remove-source-files /tmp/x/ tests/', 'rclone sync tests remote:tests', 'rclone sync --dry-run empty tests', 'aws s3 sync tests s3://b/tests --delete',
      'tar -cf t.tar tests', 'tar -xf t.tar -C tests', 'tar --remove-files -cf t.tar dist', 'tar --remove-files --exclude tests -cf t.tar src', 'tar --remove-files -cf t.tar tests/out.log', '7z a t.7z tests', '7z x t.7z -otests', '7z a -sdel logs.7z logs', 'zip -r t.zip tests', "zip -r -m t.zip dist -x 'tests/*'", 'unzip t.zip -d tests', 'rar a t.rar tests',
      'gzip -k tests/fixtures/a.json', 'gzip -c tests/fixtures/a.json > a.gz', 'gzip -d tests/fixtures/a.json.gz', 'gunzip tests/fixtures/a.json.gz', 'gzip app.log', 'xz -dk tests/fixtures/a.xz', 'zstd tests/fixtures/a.json', "find . -name '*.log' -exec gzip {} +"]);
  });
});

describe('Regression: where and how the line runs', () => {
  it('follows folders, wrappers, scripts, loops and lists as for a delete', () => {
    denies(['cd tests && : > a.js', '(cd tests; cp /dev/null unit/a.js)', 'pushd tests && truncate -s 0 a.js', 'env -C tests truncate -s 0 a.js', 'sudo -u me cp /dev/null tests/a.test.js', 'timeout 5 truncate -s 0 tests/a.test.js', 'npx shx cp /dev/null tests/a.test.js', "sudo sh -c '> tests/a.test.js'", "bash -c ': > \"$1\"' _ tests/a.test.js", "eval ': > tests/a.test.js'",
      'echo "$(: > tests/a.test.js)"', 'npm test || : > tests/a.test.js', 'npm run build && truncate -s 0 tests/a.test.js', 'T=tests/a.test.js; : > "$T"', 'for f in tests/*.test.js; do : > "$f"; done', 'while read f; do : > "$f"; done < <(find tests -type f)', 'find tests -type f -exec truncate -s 0 {} +', 'find tests -type f | xargs -I{} cp /dev/null {}', 'git ls-files tests | xargs truncate -s 0', "find tests -type f -exec sh -c ': > \"$1\"' _ {} \\;"]);
    denies([': > helpers.js', 'truncate -s 0 a.test.js', 'rsync -a --delete ../empty/ .', 'gzip *.js'], TESTS);
  });

  it('judges each name that a loop variable stands for', () => {
    denies(['for f in tests/a.test.js src/b.js; do cp /dev/null "$f"; done', 'for f in tests/a.test.js src/b.js; do ln -sf /dev/null $f; done', 'for f in tests/a.test.js src/b.js; do dd if=/dev/null of=$f; done', 'for d in tests src; do rsync -a --delete empty/ "$d"; done', 'for d in tests src; do rclone sync empty $d; done', 'for d in tests src; do zip -r -m $d.zip $d; done']);
    allows(['for f in tests/a.test.js src/b.js; do cp "$f" /tmp/; done', 'for d in dist build; do rsync -a --delete empty/ "$d"; done']);
  });

  it('does not take back an answer because of what follows on the line', () => {
    denies([': > tests/a.test.js && echo "it(1)" >> tests/a.test.js', 'truncate -s 0 tests/a.test.js; npm test']);
  });

  it('answers through the hook as for rm', () => {
    const ask = (command) => JSON.parse(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: REPO }) }).stdout);
    for (const command of [': > tests/a.test.js', 'cp /dev/null tests/a.test.js', 'truncate -s 0 tests/a.test.js', 'install /dev/null tests/a.test.js', 'ln -sfn /dev/null tests/a.test.js', 'rsync -a --delete empty/ tests/', 'tar --remove-files -cf /tmp/t.tar tests', '7z a -sdel t.7z tests']) {
      assert.deepStrictEqual(ask(command), ask('rm tests/a.test.js'), command);
    }
    for (const command of ['echo "it(1)" > tests/a.test.js', 'cp src/a.js tests/a.test.js', 'rsync -a src/ tests/']) assert.deepStrictEqual(ask(command), {}, command);
  });
});

describe('Regression: time grows in step with the line', () => {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'protect-tests-emptied-')));
  after(() => fs.rmSync(real, { recursive: true, force: true }));
  fs.mkdirSync(path.join(real, 'dir/dir'), { recursive: true });

  const fill = (text, length) => text.repeat(Math.max(1, Math.floor(length / text.length)));
  const numbered = (name, length) => { let all = ''; for (let i = 0; all.length < length; i++) all += `${name(i)} `; return all; };
  const names = (length) => numbered(i => `f${i}`, length);
  // A shared folder as deep as a path can be, and as long a list of names below it.
  const deep = (length) => fill('dir/', Math.min(length, 3600));
  const shared = (length) => numbered(i => `${fill('dir/', Math.sqrt(length))}f${i}`, length);
  const tests = (length) => numbered(i => `tests/a${i}.test.js`, length);

  const SHAPES = {
    'mv, slashes inside a name': (n) => `mv tests${'/'.repeat(n)}a.test.js x.test.js`,
    'mv, slashes inside the target of a folder': (n) => `mv tests b${'/'.repeat(n)}tests`,
    'mv, a long target and many tests': (n) => `mv ${tests(n / 2)} ${fill('dir/', n / 2)}`,
    'mv -t, a long target and many tests': (n) => `mv -t ${fill('dir/', n / 2)} ${tests(n / 2)}`,
    'redirects of one command': (n) => `: ${numbered(i => `> f${i}`, n)}`,
    'redirects with a number': (n) => `echo ${numbered(i => `${i}> f${i}`, n)}`,
    'a long number before a redirect': (n) => `: ${'1'.repeat(n)}> f`,
    'redirects below a deep folder': (n) => `cd ${deep(n / 2)} && : ${numbered(i => `> f${i}`, n / 2)}`,
    'commands that print nothing': (n) => numbered(i => `: > f${i};`, n),
    'groups': (n) => fill('(:) > f; ', n),
    'open braces': (n) => fill('{ ', n / 2) + fill('} > f; ', n / 2),
    'loops': (n) => fill('for i in a; do :; done > f; ', n),
    'a pipeline that carries nothing': (n) => `: ${numbered(i => `| tee f${i}`, n)}`,
    'blank words': (n) => `echo ${fill("' ' ", n)} > f`,
    'one blank word': (n) => `echo "${' '.repeat(n)}x" > f`,
    'heredocs': (n) => fill('cat > f <<E\n\\"$a\nE\n', n),
    'cat of the null device': (n) => `cat ${fill('/dev/null ', n)} > f`,
    'cat of the null device from a deep folder': (n) => `cd ${deep(n / 2)} && cat ${fill('../null ', n / 2)} > f`,
    'tee of many names with a shared part': (n) => `: | tee ${shared(n)}`,
    'cp of many names to a long target': (n) => `cp ${names(n / 2)} /dev/null ${fill('dir/', n / 2)}x`,
    'cp into a loop variable': (n) => `for f in ${names(n)}; do cp /dev/null "$f"; done`,
    'truncate of many names below a deep folder': (n) => `cd ${deep(n / 2)} && truncate -s 0 ${names(n / 2)}`,
    'dd with many operands': (n) => `dd if=/dev/null ${numbered(i => `of=f${i}`, n)}`,
    'rsync of many names to a long target': (n) => `rsync -a --delete --remove-source-files ${names(n / 2)} ${fill('dir/', n / 2)}`,
    'rsync of many names below a deep folder': (n) => `cd ${deep(n / 2)} && rsync -a --remove-source-files ${names(n / 2)} x/`,
    'rsync with many options': (n) => `rsync -a --delete ${fill('--exclude x ', n)} a b/`,
    'tar of many names below a deep folder': (n) => `tar --remove-files -cf t -C ${deep(n / 2)} ${names(n / 2)}`,
    'tar in and out of folders below a deep one': (n) => `tar --remove-files -cf t -C ${deep(n / 2)} ${numbered(i => `-C d/e${i} f -C ../..`, n / 2)}`,
    'tar with many letters': (n) => `tar ${'v'.repeat(n / 2)}cf t --remove-files ${names(n / 2)}`,
    'zip of many names below a deep folder': (n) => `cd ${deep(n / 2)} && zip -rm t ${names(n / 2)}`,
    'zip with many lists': (n) => `zip -rm t a ${fill('-x a @ ', n)}`,
    '7z with many names': (n) => `7z a -sdel t ${numbered(i => `-i!f${i}`, n)}`,
    'gzip of many names with a shared part': (n) => `gzip ${shared(n)}`,
  };

  it('on 100,000 characters, in folders that exist and folders that do not', () => {
    const judge = (guard, command, cwd) => guard.checkTool('Bash', { command }, 'critical', cwd).blocked;
    assertInStep(SCRIPT, judge, [REPO, real].flatMap(cwd => Object.entries(SHAPES).map(([id, input]) => ({ id: `${id}, in ${cwd}`, input, size: 100000, given: cwd, verdict: false }))));
  });
});
