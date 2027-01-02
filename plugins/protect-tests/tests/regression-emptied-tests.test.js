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
    denies([': >! tests/a.test.js', '>! tests/a.test.js', 'cat /dev/null >! tests/a.test.js', 'echo -n >! tests/a.test.js', 'echo -n "" >! tests/a.test.js', ': >!tests/a.test.js']);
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
    allows(["cat > tests/a.test.js <<'EOF'\nit('adds', () => {});\nEOF", 'echo "it(1)" > tests/a.test.js', "printf 'it(1)' > tests/a.test.js", 'echo "$BODY" > tests/a.test.js', 'echo "$(cat src/a.js)" > tests/a.test.js', 'cat > tests/a.test.js', 'cat src/a.js > tests/a.test.js',
      'cat src/a.js /dev/null > tests/a.test.js', 'cat /dev/null <(ls) > tests/a.test.js', 'head -10 src/a.js > tests/a.test.js', 'tail -n +0 src/a.js > tests/a.test.js', 'npm test > tests/out.txt 2>&1', 'npm test 2> tests/err.txt', 'sh gen.sh > tests/a.test.js', '(:; cat src/a.js) > tests/a.test.js', '{ :; echo a; } > tests/a.test.js', '{ echo a; :; } > tests/a.test.js',
      'for f in a b; do :; cat $f; done > tests/a.test.js', 'if [ -f x ]; then :; else cat y; fi > tests/a.test.js', 'f() { echo a; }; f > tests/a.test.js', 'echo hi 2> tests/a.test.js >&2', '{ echo hi >&2; } > tests/a.test.js 2>&1', 'exec > tests/out.txt', 'echo "it(1)" > tests/a.test.js > tests/b.test.js']);
    allows(['echo "it(1)" | tee tests/a.test.js', 'tee tests/a.test.js', 'tee tests/a.test.js < src/a.js', "cat <<'EOF' | tee tests/a.test.js\nit(1)\nEOF", 'tee -a tests/a.test.js < /dev/null']);
    allows([': >> tests/a.test.js', 'echo "" >> tests/a.test.js', 'cat /dev/null >> tests/a.test.js', 'touch tests/a.test.js']);
  });

  it('follows each descriptor through the redirects in their order', () => {
    denies(['head -c 0 src/a.js 2>&1 > tests/a.test.js', 'touch src/a.js 2>&1 > tests/a.test.js', 'touch src/a.js 1>&2 > tests/a.test.js', 'touch src/a.js > tests/a.test.js 2> err.txt', 'echo hi > tests/a.test.js 1>&- 2>&1', 'echo hi 3> tests/a.test.js', 'true > tests/a.test.js 2>&1', 'echo hi > out.txt 2> tests/a.test.js', ': 2>&1 > tests/a.test.js 2>&1']);
    allows(['head -c 0 src/a.js > tests/a.test.js 2>&1', 'touch src/a.js &> tests/a.test.js', 'touch src/a.js >& tests/a.test.js', 'echo hi > tests/a.test.js 2> tests/a.test.js', 'echo hi 2> ./tests/a.test.js > tests/a.test.js', 'echo hi 2>&1 > tests/a.test.js', 'echo hi 2> tests/a.test.js 1>&-', 'true 1>&- 2>&1 > tests/a.test.js', 'npm test 2>&1 > tests/out.txt', 'true >> tests/a.test.js 2>&1']);
  });

  // What two or three redirects do to the test, in a shell that sends a descriptor to the
  // last place named (bash) and in one that sends it to all of them (zsh).
  const T = 'tests/a.test.js';
  const PARTS = { [`> ${T}`]: [1], [`2> ${T}`]: [2], [`&> ${T}`]: [1, 2], [`>& ${T}`]: [1, 2], [`>| ${T}`]: [1], [`>> ${T}`]: [1], '> out.txt': [1], '2> out.txt': [2], '&> out.txt': [1, 2], '2>&1': 1, '>&2': 2, '>&-': 'close 1', '2>&-': 'close 2' };
  const PROGRAMS = { 'true': [], 'echo hi': [1], 'head -c 0 src/a.js': [2], 'sh gen.sh': [1, 2] };
  const empties = (parts, writes, toAll) => {
    const to = { 1: ['screen'], 2: ['screen'] };
    const named = { 1: false, 2: false };
    const send = (fd, places) => { to[fd] = toAll && named[fd] ? [...to[fd], ...places] : [...places]; named[fd] = true; };
    let emptied = false;
    let ran = true;
    for (const part of parts) {
      const does = PARTS[part];
      if (typeof does === 'string') { const fd = does.slice(-1); to[fd] = []; named[fd] = false; } else if (typeof does === 'number') {
        if (!to[does].length) { ran = false; break; } // a closed descriptor cannot be copied, so the command does not run
        send(3 - does, to[does]);
      } else for (const fd of does) { send(fd, [part.endsWith(T) ? T : 'out.txt']); if (part.endsWith(T) && !part.startsWith('>>')) emptied = true; }
    }
    // The shell, or the program, reports what it could not write.
    const complains = !ran || (writes.includes(1) && !to[1].length);
    return emptied && !(ran && writes.some(fd => to[fd].includes(T))) && !(complains && to[2].includes(T));
  };

  it('answers every order of two and three redirects', () => {
    const parts = Object.keys(PARTS);
    const orders = parts.flatMap(a => parts.flatMap(b => [[a, b], ...parts.map(c => [a, b, c])]));
    for (const order of orders) for (const [program, writes] of Object.entries(PROGRAMS)) {
      const command = `${program} ${order.join(' ')}`;
      const lost = empties(order, writes, false);
      if (lost !== empties(order, writes, true)) continue; // not the same in every shell
      assert.strictEqual(verdict(command, 'critical', REPO), lost ? 'delete-test/critical' : 'allow', command);
    }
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

describe('Regression: a command that gets its source from a variable', () => {
  it('denies a variable that is set once, to the null device', () => {
    denies(['S=/dev/null; cat "$S" > tests/a.test.js', 'S=/dev/null; cp "${S}" tests/a.test.js', 'S=/dev/null; cat < $S > tests/a.test.js', "S='/dev/null' && ln -sf \"$S\" tests/a.test.js", 'N=0; truncate -s $N tests/a.test.js']);
  });

  it('allows a loop, a branch or a list that always has something to write', () => {
    allows(['for s in src/a.js /dev/null; do cat "$s"; done > tests/a.test.js', 'for s in src/a.js /dev/null; do cat "$s"; done | tee tests/a.test.js', 'for s in src/a.js /dev/null; do cat "$s" src/b.js > tests/a.test.js; done', 'for s in src/a.js /dev/null; do cat "$s" >> tests/a.test.js; done', 'for s in src/a.js /dev/null; do cat "$s" > out.js; done', 'for f in tests/a.js /dev/null; do cat "$f" > "$f.bak"; done', 'F=(src/a.js /dev/null); cat "${F[@]}" > tests/a.test.js', 'echo src/a.js /dev/null | xargs cat > tests/a.test.js',
      'for s in "" .min; do cat dist/app$s.js > tests/fixtures/app$s.js; done', 'for i in 0 1 2; do echo $i > tests/fixtures/$i.txt; done', 'for f in a b; do echo "$f" | tee tests/fixtures/$f.txt; done', 'for log in tests/out.txt /dev/null; do npm test > "$log"; done']);
  });

  it('allows a variable that is set again, or whose value the line does not show', () => {
    allows(['S=/dev/null; S=src/a.js; cat "$S" > tests/a.test.js', 'S=/dev/null; if [ -f x ]; then S=a; else S=b; fi; cat "$S" > tests/a.test.js', 'S=/dev/null; case "$1" in a) S=a;; *) S=b;; esac; cat "$S" > tests/a.test.js', 'X=""; X=$(cat src/a.js); echo "$X" > tests/a.test.js', 'X=""; if [ -n "$1" ]; then X=a; else exit 1; fi; echo "$X" > tests/a.test.js', 'X=""; if ! X=$(date); then exit 1; fi; echo "$X" > tests/a.test.js', 'X=""; cd src && X=it && echo "$X" > ../tests/a.test.js',
      'X=""; for f in a b; do X="$X $f"; done; echo "$X" > tests/fixtures/x.txt', 'X=""; read X; echo "$X" > tests/fixtures/x.txt', 'X=""; . ./env.sh; echo "$X" > tests/fixtures/x.txt', 'load() { X=hi; }; X=""; load; echo "$X" > tests/fixtures/x.txt', "printf -v X '%s' ''; echo \"$X\" > tests/fixtures/x.txt", 'X=abc; X+=""; echo "$X" > tests/fixtures/x.txt', 'X=""; echo "$X" "$Y" > tests/fixtures/x.txt', 'Y=${1:-}; echo "$Y" > tests/fixtures/x.txt', '(X=""); echo "$X" > tests/fixtures/x.txt', 'X=; if true; then X=it; fi; echo "$X" > tests/a.test.js', 'cat "$1" > tests/a.test.js', 'cat src/*.js > tests/a.test.js']);
  });
});

describe('Regression: text and programs that only look like nothing', () => {
  const OUT = 'tests/fixtures/out.txt';

  it('allows text that looks like a format, an escape or an option', () => {
    for (const text of ['%s', '%b', '%s\\n', '\\c', '\\n', '\\t', '%', '%%', ' ', '  ', '-', '--', '-x', '/dev/null', 'true', ':', '0']) {
      allows([`echo '${text}' > ${OUT}`, `echo '${text}' | tee ${OUT}`, `printf '%s' '${text}' > ${OUT}`, `cat <<< '${text}' > ${OUT}`, `cat > ${OUT} <<'E'\n${text}\nE`]);
    }
    allows(['echo "%s" > tests/fixtures/format.txt', `echo '' -n > ${OUT}`, `echo -n '' -e > ${OUT}`, `echo -e 'a' '\\c' > ${OUT}`, `printf '%s' '\\c' > ${OUT}`, `printf '%b' 'a\\c' > ${OUT}`, 'echo -- > tests/fixtures/out.txt', 'echo x -n > tests/fixtures/out.txt', 'echo -E "\\n" > tests/fixtures/out.txt', 'echo -e " " > tests/fixtures/out.txt', "printf '%%' > tests/fixtures/out.txt", "printf '%d' > tests/fixtures/out.txt", "printf ' ' > tests/fixtures/out.txt", "printf '\\0' > tests/fixtures/out.bin", "cat > tests/fixtures/out.txt <<E\n$X\nE"]);
  });

  it('denies the formats and escapes that do print nothing', () => {
    for (const text of ['echo', "echo ''", 'echo -n', "echo -n '' ''", "echo -e ''", "echo -e '\\n'", "echo -e '\\n\\n\\c'", "echo -ne '\\c'", "printf ''", "printf -- ''", "printf '\\n'", "printf '%s'", "printf '%s\\n'", "printf '%s\\n' ''", "printf '%b%s\\c' '' ''", "printf '%b' '\\n'", "printf '%b' '\\c'"]) {
      denies([`${text} > ${OUT}`, `${text} | tee ${OUT}`]);
    }
  });

  it('allows scripts and programs with the name of one that prints nothing', () => {
    for (const script of ['./scripts/test.js', './test', './true.sh', './bin/true', 'bin/test', 'true.js', './tools/echo.js', 'scripts/false.cjs', 'test-runner', ':foo', '"$PWD/bin/test"', '~/bin/true', 'npx test']) {
      allows([`${script} > ${OUT}`, `${script} 2> ${OUT}`, `${script} | tee ${OUT}`, `env ${script} > ${OUT}`, `sh -c '${script} > ${OUT}'`]);
    }
    allows([`./scripts/cat.js /dev/null > ${OUT}`, `./cat /dev/null | tee ${OUT}`, './scripts/truncate.js -s 0 tests/fixtures/a.json', './scripts/compress.js tests/fixtures/a.json', './bin/install /dev/null tests/fixtures/a.json', 'scripts/zip.js -m t.zip tests', 'tools/tar.js --remove-files -cf t.tar tests', './scripts/time.js cp /dev/null tests/fixtures/a.json']);
  });

  it('denies the programs by their own names', () => {
    denies([`env : &> ${OUT}`, `sudo true 2> ${OUT}`, `/bin/cat /dev/null > ${OUT}`, `/usr/bin/true > ${OUT}`, `command true > ${OUT}`, `env true | tee ${OUT}`, `\\true > ${OUT}`, 'node_modules/.bin/shx cp /dev/null tests/a.test.js', '/opt/homebrew/bin/gtruncate -s 0 tests/a.test.js']);
  });

  it('allows a program that may print after all', () => {
    allows([`tail -n 0 -f app.log > ${OUT}`, `cat --help < /dev/null > ${OUT}`, `head -- -n 0 > ${OUT}`, `cat dev/null > ${OUT}`, `cp fixtures/dev/null ${OUT}`, `touch /root/x 2> ${OUT}`, `touch /root/x > ${OUT} 2>&1`, `time true 2> ${OUT}`, `nohup true &> ${OUT}`, `printf '%d' "$n" 2> ${OUT}`]);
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

  it('follows a cd for the rest of the line however it is started', () => {
    denies(['A=1 npx cd tests; rm a.js', 'c=cd; $c tests; rm a.js', 'for c in cd; do $c tests; rm a.js; done', 'for c in command; do $c cd tests; rm a.js; done']);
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
    'redirects and copies of descriptors': (n) => `: ${numbered(i => `> f${i} 2>&1 >&2`, n)}`,
    'two redirects to each name': (n) => `: ${numbered(i => `> f${i} 2> f${i}`, n)}`,
    'redirects with a number': (n) => `echo ${numbered(i => `${i}> f${i}`, n)}`,
    'a long number before a redirect': (n) => `: ${'1'.repeat(n)}> f`,
    'redirects below a deep folder': (n) => `cd ${deep(n / 2)} && : ${numbered(i => `> f${i}`, n / 4)}`,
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
    'zip of many names below a deep folder': (n) => `cd ${deep(n / 2)} && zip -rm t ${names(n / 5)}`,
    'zip with many lists': (n) => `zip -rm t a ${fill('-x a @ ', n)}`,
    '7z with many names': (n) => `7z a -sdel t ${numbered(i => `-i!f${i}`, n)}`,
    'many variables that are nothing': (n) => numbered(i => `v${i}=/dev/null;`, n / 2) + numbered(i => `cat $v${i} > f;`, n / 2),
    'one word of many variables': (n) => `S=; echo "${fill('$S', n)}x" > f`,
    'many long variables in a word with a substitution': (n) => 'S=; echo "' + fill('$Saaaaaaa', n) + '`a`" > f',
    'double parentheses': (n) => fill('((a) ) ', n),
    'double parentheses after a $': (n) => fill('$((a) ) ', n),
    'double parentheses in assignments': (n) => fill('x=$((a) ); ', n),
    'double parentheses before one that closes': (n) => fill('((a) ); ', n) + '))',
    'many that start another program': (n) => fill(`${'sudo '.repeat(150)}a; `, n),
    'gzip of many names with a shared part': (n) => `gzip ${shared(n)}`,
  };

  it('on 100,000 characters, in folders that exist and folders that do not', () => {
    const judge = (guard, command, cwd) => guard.checkTool('Bash', { command }, 'critical', cwd).blocked;
    assertInStep(SCRIPT, judge, [REPO, real].flatMap(cwd => Object.entries(SHAPES).map(([id, input]) => ({ id: `${id}, in ${cwd}`, input, size: 100000, given: cwd, verdict: false }))));
  });
});
