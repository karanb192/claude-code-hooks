#!/usr/bin/env node
/**
 * A file that is overwritten, replaced or deleted through a name typed in
 * another case, by any program, and the lines beside it that lose nothing.
 *
 * Run: node --test plugins/case-insensitive-guard/tests/overwrites.test.js
 * Or:  npm test
 *
 * The unit tests use a fake disk, so they run the same on every platform. The
 * tests with links use a real folder and skip where the disk tells case apart.
 */

require('../../../tests/isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { assertInStep } = require('../../../tests/growth.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Resolved, because TMPDIR can be relative or lead through a link.
const tempFolder = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));

const SCRIPT = path.join(__dirname, '../case-insensitive-guard.js');
const { Places, collisions, checkCommand, formatReason, tokenize, splitSegments, LEVELS } = require(SCRIPT);

const DISK = {
  '/repo': ['README.md', 'other.md', 'Price$.md', 'Content', 'docs', 'src'],
  '/repo/Content': ['README.md', 'sub'], '/repo/Content/sub': ['a.txt'],
  '/repo/docs': ['README.md', 'guide.md'], '/repo/src': ['readme.md', 'index.js'],
};
// What the hook answers, in a process of its own.
const decide = (line, env, cwd) => JSON.parse(spawnSync('node', [SCRIPT], {
  input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: line }, cwd }), encoding: 'utf8',
  env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
}).stdout).hookSpecificOutput?.permissionDecision ?? 'pass';
function fakeDisk({ foldsCase = true, disk = DISK } = {}) {
  const fold = (p) => foldsCase ? p.toLowerCase() : p;
  const dirs = new Map(Object.keys(disk).map(d => [fold(d), d]));
  const all = new Set(Object.entries(disk).flatMap(([d, names]) => [fold(d), ...names.map(n => fold(`${d}/${n}`))]));
  return {
    listDir: (d) => disk[dirs.get(fold(d))] ?? null,
    pathExists: (p) => all.has(fold(p)),
    isDirectory: (p) => dirs.has(fold(p)),
    nameIsFree: (p) => !all.has(fold(p)),
    isLink: () => false,
    realPath: (p) => all.has(fold(p)) ? [...dirs.values()].find(d => fold(d) === fold(p)) ?? p : null,
  };
}
const fsx = fakeDisk();
const levelsOf = (line, disk = fsx) => Object.keys(LEVELS).map((level) => {
  const r = checkCommand(line, '/repo', level, disk);
  return r.blocked ? r.hit.level : 'pass';
});
const AT = { high: ['pass', 'high', 'high'], critical: ['critical', 'critical', 'critical'], strict: ['pass', 'pass', 'strict'], pass: ['pass', 'pass', 'pass'] };
const all = (level, lines) => { for (const line of lines) assert.deepStrictEqual(levelsOf(line), AT[level], JSON.stringify(line)); };

describe('an overwrite through a miscased name has the level of mv', () => {
  it('mv itself, for comparison', () => all('high', ['mv other.md readme.md', 'rm readme.md']));
  it('cp, with its options and by its other names', () => all('high', [
    'cp other.md readme.md', 'cp -f other.md ./readme.md', 'cp other.md readme.md -v', "cp other.md 'readme.md'", 'cp -n -f other.md readme.md',
    '/bin/cp other.md readme.md', 'CP other.md readme.md', 'gcp other.md readme.md', 'sudo cp other.md readme.md', 'env A=1 cp other.md readme.md', 'cp other.md docs/readme.md',
  ]));
  it('ln with -f', () => all('high', ['ln -sf other.md readme.md', 'ln -f other.md readme.md', 'ln --symbolic --force other.md readme.md', 'ln -sf README.md readme.md']));
  it('a copy, a move or a link into a folder that has the file', () => all('high', [
    'cp src/readme.md .', 'cp src/readme.md docs/', 'cp "$SRC/readme.md" docs', 'cp src/index.js src/readme.md docs', 'cp -t docs src/readme.md', 'mv src/readme.md docs',
    'mv -t docs src/readme.md', 'ln -sf src/readme.md', 'ln -sf ../src/readme.md docs', 'install src/readme.md docs', 'rsync src/readme.md docs', 'scp host:/srv/readme.md .', 'cp README.md src',
  ]));
  it('a redirect, wherever it stands', () => all('high', [
    'echo x > readme.md', 'echo x>readme.md', '> readme.md', 'echo x >| readme.md', 'echo x &> readme.md', 'echo x >& readme.md', 'make 2> readme.md', 'echo x >! readme.md',
    "echo x > 'readme.md'", 'echo $(date) > readme.md', 'cat > readme.md <<EOF\nx\nEOF', '{ echo a; echo b; } > readme.md', '(cd src; echo a) > readme.md',
    'for f in a b; do echo $f; done > readme.md', 'if true; then echo x > readme.md; fi', '[[ a ]] && echo x > readme.md', '[[ -f a ]] > readme.md', '((echo x) > readme.md)', 'exec 3> readme.md',
  ]));
  it('programs that write to a file named on their command line', () => all('high', [
    'echo x | tee readme.md', 'sort other.md | sponge readme.md', 'echo x | sudo tee out.txt readme.md', 'truncate -s 0 readme.md', 'shred readme.md', 'unlink readme.md', 'dd if=other.md of=readme.md', 'install -m 644 other.md readme.md',
    'ditto other.md readme.md', 'rsync other.md readme.md', 'sort -o readme.md other.md', 'curl -fsSLo readme.md https://h/x', 'curl -O https://h/readme.md', 'curl --output-dir docs -O https://h/readme.md',
    'wget -O readme.md https://h/x', 'find . -fprint readme.md', 'git mv -f other.md readme.md',
  ]));
  it('through xargs and find -exec', () => all('high', [
    'echo readme.md | xargs cp other.md', 'echo readme.md | xargs -I{} cp other.md {}', 'ls | xargs -I{} cp {} readme.md', 'find . -name other.md -exec cp {} readme.md \\;',
  ]));
  it('rsync --delete empties the folder, so it has the level of rm -r', () => all('critical', ['rsync -a --delete src/ content/', 'rsync -a --delete src/ content']));
  it('never on a disk that tells case apart', () => {
    const exact = fakeDisk({ foldsCase: false });
    for (const line of ['cp other.md readme.md', 'echo x > readme.md', 'ln -sf other.md readme.md', "mv other.md $'readme.md'", 'mkdir -p content; rm -rf content']) assert.deepStrictEqual(levelsOf(line, exact), AT.pass, line);
  });
  it('the reason names both spellings', () => {
    const { hit } = checkCommand('echo x > docs/readme.md', '/repo', 'high', fsx);
    assert.deepStrictEqual([hit.cmd, hit.typed, hit.actual, hit.isParent], ["a '>' redirect", 'readme.md', 'README.md', false]);
  });
});

describe('what loses nothing passes', () => {
  it('the exact name, and names that are free', () => all('pass', ['cp other.md README.md', 'echo x > README.md', 'ln -sf other.md latest.md', 'cp other.md docs/', 'cp src/index.js docs', 'echo x > new.md', 'curl -o page.html https://h/readme.md']));
  it('calls that add to the file, or stop when the name is taken', () => all('pass', [
    'echo x >> readme.md', 'echo x | tee -a readme.md', 'cp -n other.md readme.md', 'cp -f -n other.md readme.md', 'mv -n src/readme.md .', 'ln -s other.md readme.md', 'rsync -n other.md readme.md', 'rsync --ignore-existing other.md readme.md',
  ]));
  it('source and target are one file', () => all('pass', ['cp README.md readme.md', 'mv README.md readme.md', 'mv README readme', 'git mv README.md readme.md']));
  it('reading the file, and text that only looks like a write', () => all('pass', [
    'cat < readme.md', 'cat readme.md > out.txt', 'diff README.md readme.md', 'sort readme.md', 'dd if=readme.md of=copy.md', 'scp readme.md host:/tmp/', 'rsync docs/ host:readme.md', 'curl https://h/readme.md',
    'echo "x > readme.md"', 'echo x \\> readme.md', 'git commit -m "cp other.md readme.md"', "grep -rn '> readme.md' docs", '# cp other.md readme.md', 'cat > out.txt <<EOF\necho x > readme.md\nEOF',
    '[[ a > readme.md ]]', '[[ a > readme.md && b > readme.md ]] && echo x', '(( count > readme.md ))', 'for ((i=9; i > other; i--)); do echo $i; done', 'echo x 2>&1',
  ]));
  it('a folder on the way to the file is not judged for a write', () => all('pass', ['cp other.md content/README.md', 'echo x > content/README.md']));
});

describe('what the line itself did before the write counts', () => {
  it('a name it has freed or renamed', () => all('pass', [
    'rm README.md && echo x > readme.md', 'rm README.md; cp other.md readme.md', 'mv README.md old.md && cp other.md readme.md', 'mv README.md readme.md && echo x > readme.md', 'git mv README.md readme.md && echo x > readme.md',
    'rm -rf docs && mkdir docs && cp other.md docs/readme.md',
  ]));
  it('refused when the name may not be free, or is taken again', () => all('high', [
    'mv README.md old.md; echo x > readme.md', 'mv README.md src/index.js && echo x > readme.md', 'false && rm README.md; echo x > readme.md', 'if false; then rm README.md; fi; echo x > readme.md',
    'rm README.md; cp other.md README.md; echo x > readme.md', 'rm README.md; git checkout README.md; echo x > readme.md', 'rm docs/README.md; echo x > readme.md', 'mv README.md readme.md && echo x > README.md',
  ]));
  it('a folder it has made', () => all('pass', [
    'mkdir sub && cd sub && echo x > readme.md', 'mkdir sub; cd sub; echo x > readme.md', 'mkdir -p a/b\ncd a/b\ncp /repo/other.md readme.md', 'mkdir sub &&\n  cd sub &&\n  echo x > readme.md',
    'npm init -y && mkdir sub && cd sub && echo x > readme.md', 'git clone https://h/r.git r && cd r && echo x > readme.md', 'cd "$(mktemp -d)" && echo x > readme.md',
  ]));
  it('refused when the write can still land in the folder before', () => all('high', [
    'cd nope; echo x > readme.md', 'mkdir nope/x; cd nope/x; echo x > readme.md', '(mkdir sub && cd sub); echo x > readme.md', 'mkdir sub && cd sub && echo x > ../readme.md', 'false && mkdir sub; cd sub; echo x > readme.md',
  ]));
});

describe('only the shell itself changes its folder', () => {
  it('a program that is called cd, or a cd behind another program, moves nothing', () => {
    for (const step of ['CD src', 'Cd src', 'PUSHD src', 'ENV cd src', 'env cd src', 'sudo cd src', 'nohup cd src', '/usr/bin/cd src', 'command -v cd src', '! cd nope']) {
      all('high', [`${step}; cp other.md readme.md`, `${step}; echo x > readme.md`]);
    }
    for (const step of ['CD docs', 'PUSHD docs', 'ENV cd docs']) all('critical', [`${step}; rm -r CONTENT`, `${step}; rm -rf CONTENT/sub`]);
  });
  it('cd, command cd and builtin cd do, with options too', () => {
    all('pass', ['cd src; echo x > readme.md', 'command cd src; echo x > readme.md', 'builtin cd src && echo x > readme.md', 'cd -- src && echo x > readme.md', 'cd -P src; echo x > readme.md', 'pushd src; echo x > readme.md']);
    all('high', ['cd -P docs && echo x > readme.md', 'pushd src; popd; echo x > readme.md', 'pushd src; pushd nope; popd; echo x > readme.md', '{ cd src; } | cat; echo x > readme.md', '{ cd src; } & echo x > readme.md', 'cd src && cd - && echo x > readme.md']);
  });
  it('cd - goes where the shell was before, also after popd and after a subshell', () => {
    all('pass', [
      'pushd src && popd && cd - && echo x > readme.md', 'pushd src; popd; cd -; echo x > readme.md', 'cd src; cd ..; (cd docs); cd -; echo x > readme.md', 'cd src; cd ..; { cd docs; } | cat; cd -; echo x > readme.md',
      'cd src; cd ..; cd docs | cat; cd -; echo x > readme.md',
    ]);
    all('high', ['pushd docs; popd; cd -; echo x > readme.md', 'cd docs; cd ..; (cd src); cd -; echo x > readme.md', 'cd docs; cd ..; { cd src; } & cd -; echo x > readme.md', 'cd docs; cd ..; cd nope; cd -; echo x > readme.md']);
  });
  it('a pushd or popd in a subshell leaves the folders outside as they were', () => {
    all('pass', ['pushd src; (popd); echo x > readme.md', 'pushd src; (pushd ../docs; popd); echo x > readme.md']);
    all('high', ['(pushd src; pushd ../docs); popd; echo x > readme.md', 'pushd src; (popd); popd; echo x > readme.md']);
  });
  it('a dry run or a command that only looks a program up takes no folder away', () => {
    all('pass', ['git mv -n src tmp; cd src; echo x > readme.md', 'git mv --dry-run src tmp; cd src; echo x > readme.md', 'command -v rm -rf src; cd src; echo x > readme.md']);
    all('high', ['git mv src tmp; cd src; echo x > readme.md', 'git mv -k src tmp; cd src; echo x > readme.md', 'mv -n src tmp; cd src; echo x > readme.md']);
  });
  it('a folder that the line has taken away again is not entered', () => {
    all('high', ['mkdir sub; rmdir sub; cd sub; echo x > readme.md', 'rm -rf src; cd src; echo x > readme.md', 'mkdir -p other.md; cd other.md; echo x > readme.md']);
    all('pass', ['rm -rf docs; mkdir docs; cd docs; echo x > readme.md', 'mkdir sub; mv other.md sub; cd sub; echo x > readme.md', 'mv other.md src; cd src; echo x > readme.md']);
  });
});

describe('a step that may not have happened frees no name', () => {
  it('a dry run, a removal that asks, or a command that does not run', () => all('high', [
    'git mv -n README.md old.md && cp other.md readme.md', 'git mv --dry-run README.md old.md && cp other.md readme.md', 'git mv -k README.md old.md && cp other.md readme.md', 'mv -n README.md old.md && cp other.md readme.md',
    'rm -i README.md; cp other.md readme.md', 'rm -I README.md && cp other.md readme.md', 'rm --interactive README.md; cp other.md readme.md', 'echo README.md | xargs -p rm; cp other.md readme.md',
    'command -v rm README.md; cp other.md readme.md', '! rm README.md && cp other.md readme.md', 'rm README.md & cp other.md readme.md', 'rm -d docs; echo x > docs/readme.md',
  ]));
  it('nor does a name that a later step fills', () => all('high', [
    'rm README.md; cp -n src/readme.md README.md; echo x > readme.md', 'rm README.md && git mv other.md README.md && echo x > readme.md', 'rm README.md; cat other.md >> README.md; echo x > readme.md', 'rm README.md; ln -s other.md README.md; echo x > readme.md',
  ]));
  it('options that change nothing about it still free the name', () => all('pass', ['rm -fv README.md; cp other.md readme.md', 'mv -f README.md old.md && cp other.md readme.md', 'git mv -v README.md old.md && cp other.md readme.md']));
  it('on a disk that tells case apart a rename makes two names', () => {
    const exact = fakeDisk({ foldsCase: false });
    for (const line of ['mv README.md readme.md && echo x > README.md', 'git mv README.md readme.md && echo x > README.md', 'mv README.md readme.md; cp other.md README.md']) {
      assert.deepStrictEqual(levelsOf(line, exact), AT.pass, line);
      assert.deepStrictEqual(levelsOf(line), AT.high, line);
    }
  });
});

describe('an option speaks only for the file it is about', () => {
  it('rsync --ignore-existing still lets --delete empty the folder', () => {
    all('critical', ['rsync -a --delete --ignore-existing src/ content/', 'rsync -a --ignore-existing --delete-after src/ content/']);
    all('pass', ['rsync -a --ignore-existing src/readme.md docs/', 'rsync -an --delete --ignore-existing src/ content/']);
  });
  it('curl and wget keep the download, not the log or the cookies', () => {
    all('high', ['curl --no-clobber -o new.md -D readme.md https://h/x', 'curl -C - -O https://h/x.tgz -c readme.md', 'wget -c -O new.md -o readme.md https://h/x']);
    all('pass', ['curl --no-clobber -o readme.md https://h/x', 'curl --no-clobber -O https://h/readme.md', 'curl -C - -o readme.md https://h/x', 'wget -nc -O readme.md https://h/x', 'wget -c -O readme.md https://h/x']);
  });
});

describe('forms that only look like a write', () => {
  it('a ! after a redirect that adds or reads', () => {
    all('pass', ['echo x >>!readme.md', 'echo x >>! readme.md', 'cat <!readme.md', 'cat <! readme.md']);
    all('high', ['echo x >!readme.md', 'echo x >! readme.md']);
  });
  it('an argument of find -exec that is spelled like an option of find', () => {
    all('pass', ['find . -exec echo -fprint readme.md {} +', 'find . -exec echo -fls readme.md {} \\;', 'find . -ok echo -fprintf readme.md %p {} \\;']);
    all('high', ['find . -exec echo {} \\; -fprint readme.md', 'find . -fls readme.md -exec echo {} +']);
  });
  it('calls that only add, ask or read', () => all('pass', [
    'dd if=other.md of=readme.md oflag=append conv=notrunc', 'truncate -s +10 readme.md', 'sort -u ./readme.md -o readme.md', 'sort readme.md | sponge readme.md', 'cp --attributes-only other.md readme.md',
    'command -v tee readme.md', 'sudo -l cp other.md readme.md', 'echo $[3 > readme.md]',
  ]));
});

describe('a word with a $ that stands for plain text', () => {
  it("$'…' and $\"…\" are read as the text they stand for", () => {
    const text = (line) => tokenize(line).map(t => [t.text, !!t.unresolvable]);
    assert.deepStrictEqual(text("a $'readme.md' $'\\x72\\145\\u0061d' $'a\\tb\\'c' $\"d e\""), [['a', false], ['readme.md', false], ['read', false], ["a\tb'c", false], ['d e', false]]);
    assert.deepStrictEqual(text("$'caf\\xc3\\xa9' 'p$x' \"p\\$x\" p\\$x p$"), [['caf\u00e9', false], ['p$x', false], ['p$x', false], ['p$x', false], ['p$', false]]);
    assert.deepStrictEqual(text('$x "$x" a$(b) `c` ${d} "e`f`"').map(([, unknown]) => unknown), [true, true, true, true, true, true]);
  });
  it('refused like the plain name', () => {
    all('high', ["mv other.md $'readme.md'", "rm $'readme.md'", "cp other.md $'\\x72eadme.md'", "rm 'price$.md'", 'rm price\\$.md', "$'rm' readme.md"]);
    all('critical', ["rm -rf $'content'", "rm $'-rf' content"]);
    all('pass', ["rm $'README.md'", "rm 'Price$.md'", "rm '$readme.md'", 'rm "$X"', 'rm $X/readme.md']);
  });
  it('a rename that is refused when its first name holds a $ stays refused', () => all('high', ["mv $'README.md' readme.md"]));
});

describe('the whole line is judged, not only its first collision', () => {
  it('a delete after a mkdir or touch that only strict refuses', () => {
    all('critical', ['mkdir -p content; rm -rf content', 'mkdir -p content && rm -rf content/sub', 'touch readme.md; rm -rf content', 'rm readme.md; rm -rf content', 'mkdir -p content; find content -delete']);
    all('high', ['touch readme.md; rm readme.md', 'touch readme.md && mv other.md readme.md']);
    all('strict', ['mkdir -p content', 'mkdir -p content; ls', 'touch readme.md; rm other.md']);
  });
  it('a level that asks does not soften one that is denied', { skip: !folds() && 'the temp folder tells case apart' }, () => {
    const d = tempFolder('cig-ask-');
    try {
      fs.mkdirSync(path.join(d, 'Content')); fs.writeFileSync(path.join(d, 'README.md'), 'x');
      for (const line of ['rm readme.md; rm -rf content', 'rm -rf content; rm readme.md']) {
        assert.strictEqual(decide(line, { HOOK_ASK_HIGH: 'true' }, d), 'deny', line);
        assert.strictEqual(decide(line, { HOOK_ASK_CRITICAL: 'true' }, d), 'deny', line);
        assert.strictEqual(decide(line, { HOOK_ASK_CRITICAL: 'true', HOOK_ASK_HIGH: 'true' }, d), 'ask', line);
      }
      // The touch is denied at strict, and the overwrite beside it only asks.
      for (const line of ['touch readme.md; cp other.md readme.md', 'echo x > readme.md; touch readme.md']) {
        assert.strictEqual(decide(line, { HOOK_SAFETY_LEVEL: 'strict', HOOK_ASK_HIGH: 'true' }, d), 'deny', line);
        assert.strictEqual(decide(line, { HOOK_SAFETY_LEVEL: 'strict', HOOK_ASK_STRICT: 'true' }, d), 'deny', line);
        assert.strictEqual(decide(line, { HOOK_ASK_HIGH: 'true' }, d), 'ask', line);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  });
});

describe('no limit turns a refusal into a pass', () => {
  // Folders that hold one another until the path of the file has `length` characters.
  const deepDisk = (length) => {
    const disk = {};
    let at = '/repo';
    while (at.length + 202 < length - 10) { disk[at] = ['d'.repeat(200)]; at += `/${'d'.repeat(200)}`; }
    const last = 'e'.repeat(length - at.length - '//README.md'.length);
    disk[at] = [last];
    at += `/${last}`;
    disk[at] = ['README.md', 'Content']; disk[`${at}/Content`] = ['a'];
    return { at, disk: fakeDisk({ disk }) };
  };
  it('a path that is on the disk is compared, whatever its length', () => {
    for (const length of [900, 4095, 4096, 4097, 4098, 9000, 40000]) {
      const { at, disk } = deepDisk(length);
      assert.strictEqual(`${at}/README.md`.length, length);
      for (const [level, line] of [
        ['strict', `touch ${at}/readme.md`], ['strict', `mkdir ${at}/content`], ['high', `rm ${at}/readme.md`], ['critical', `rm -r ${at}/content`], ['high', `mv /repo/a ${at}/readme.md`], ['critical', `find ${at}/content -delete`],
        ['high', `cp /repo/a ${at}/readme.md`], ['high', `echo x > ${at}/readme.md`], ['high', `cp /repo/readme.md ${at}`], ['high', `cd ${at} && echo x > readme.md`], ['high', `echo x > ${at}/Content/../readme.md`],
        ['pass', `touch ${at}/README.md`], ['pass', `rm ${at}/README.md && echo x > ${at}/readme.md`], [length < 1000 ? 'pass' : 'high', `mkdir -p ${at}/new && cd ${at}/new && echo x > readme.md`], // a long folder that is not there yet is not followed
      ]) assert.deepStrictEqual(levelsOf(line, disk), AT[level], `${length}: ${line.replace(at, 'DEEP').slice(0, 80)}`);
    }
  });
  it('a relative write is refused once the folder is no longer followed', () => {
    const gone = (n) => Array.from({ length: n }, (_, i) => `cd gone${i}; `).join('');
    for (const n of [1, 5, 6, 7, 8, 40]) all('high', [`${gone(n)}echo x > readme.md`, `${gone(n)}cp other.md readme.md`, `${gone(n)}cd docs; echo x > readme.md`, ...(n > 6 ? [`${gone(n)}curl --output-dir docs -o readme.md https://h/x`, `${gone(n)}curl --output-dir docs -O https://h/readme.md`] : []), `make; cd made; ${gone(n)}cd ..; echo x > readme.md`]);
    all('pass', [`${gone(40)}echo x > /repo/new.md`, `${gone(40)}cd /repo/src; echo x > readme.md`, `${gone(40)}cd /repo/src && echo x > new.md`, `${gone(40)}ls > /dev/null`, `${gone(40)}cat readme.md`, `${gone(40)}mv README.md readme.md`]);
    all('critical', [`${gone(40)}rsync -a --delete src/ content/`, `${gone(40)}rm -rf content`]);
    // The folders that the delete rules follow have a limit of their own.
    const visits = (n) => Array.from({ length: n }, (_, i) => `npm i && cd v${i} && cd .. && `).join('');
    for (const n of [1, 3, 7, 8, 9, 30, 300]) all('critical', [`${visits(n)}rm -rf content`, `${visits(n)}rm -rf /repo/content`]);
    for (const n of [1, 30, 300]) all('pass', [`${visits(n)}rm -rf /repo/Content`, `${visits(n)}ls`]);
    for (const n of [254, 255, 256, 257, 1023, 1024, 1025]) all('critical', [`${Array.from({ length: n }, (_, i) => `make || cd /v${i}; `).join('')}rm -rf content`]);
    const { hit } = checkCommand(`${gone(40)}echo x > new.md`, '/repo', 'high', fsx);
    assert.match(formatReason(hit), /^\[case-collision\] a '>' redirect acts on 'new\.md' after more changes of folder than this guard follows/);
  });
});

it('each folder of a line is looked up a few times, not once per folder before it', () => {
  const count = (n, line) => {
    const names = Array.from({ length: n }, (_, i) => `f${i}`);
    const disk = fakeDisk({ disk: { '/repo': ['README.md', ...names], ...Object.fromEntries(names.map(d => [`/repo/${d}`, []])) } });
    let calls = 0;
    const counted = Object.fromEntries(Object.entries(disk).map(([name, read]) => [name, (p) => { calls++; return read(p); }]));
    checkCommand(line(names), '/repo', 'strict', counted);
    return calls;
  };
  const lines = {
    'pushd': (d) => d.map(f => `pushd /repo/${f}; `).join(''),
    'pushd, then popd': (d) => d.map(f => `pushd /repo/${f}; `).join('') + 'popd; '.repeat(d.length),
    'pushd, one that fails, then popd': (d) => d.map(f => `pushd /repo/${f}; `).join('') + 'pushd nope; ' + 'popd; '.repeat(d.length),
    'pushd and popd with writes': (d) => d.map(f => `pushd /repo/${f}; echo x > a; popd; `).join(''),
    'cd with writes': (d) => d.map(f => `cd /repo/${f}; echo x > a; `).join(''),
    'cd in one chain': (d) => 'make && ' + d.map(f => `cd /repo/${f} && `).join('') + 'echo x > a',
    'cd -': (d) => d.map(f => `cd /repo/${f}; cd -; `).join(''),
    'removed and made again': (d) => d.map(f => `rm -r ${f}; mkdir ${f}; cd ${f}; cd ..; `).join(''),
  };
  for (const [id, line] of Object.entries(lines)) {
    const small = count(128, line), large = count(1024, line);
    assert.ok(large <= small * 8 * 1.2 && large <= 1024 * 40, `${id}: ${small} looks at the disk for 128 folders, ${large} for 1024`);
  }
});

it('a folder is listed only for a name that is compared with what is in it', () => {
  // Above the folder of the session and the home folder there can be very many entries.
  const above = path.dirname(os.homedir());
  const disk = fakeDisk({ disk: { '/': ['repo'], '/repo': ['README.md', 'Content'], '/repo/Content': ['a'], [above]: [path.basename(os.homedir())], [os.homedir()]: ['a'] } });
  for (const line of ['rm -rf ~', 'rm -rf ~; echo x > /repo/new.md', 'echo x > ~', 'tee ~', 'cp a ~', 'mv a ~/b', 'rm -rf /repo', 'echo x > /repo', 'cp a /repo']) {
    const seen = [];
    checkCommand(line, '/repo', 'strict', { ...disk, listDir: (d) => { seen.push(d); return disk.listDir(d); } });
    assert.deepStrictEqual(seen.filter(d => d === above || d === '/'), [], line);
  }
});

it('names are compared in a folder that can be listed, whatever else the disk says about it', () => {
  const disk = { ...fsx, isDirectory: (p) => p !== '/repo' && fsx.isDirectory(p) };
  for (const [level, line] of [['critical', 'rm -rf content'], ['high', 'rm readme.md'], ['high', 'echo x > readme.md'], ['high', 'cp a readme.md'], ['high', 'env -C /repo cp a readme.md'], ['pass', 'rm -rf Content']]) assert.deepStrictEqual(levelsOf(line, disk), AT[level], line);
});

it('a long line is judged in time that grows in step with it', () => {
  const list = (n, item) => Array.from({ length: n }, (_, i) => item(i)).join('');
  const LONG = { 'a long path': (n) => 'nope/../'.repeat(n) + 'b', 'a deep folder that is not there': (n) => 'a/'.repeat(n) + 'b' };
  const cases = {
    'pipes with arguments': [3000, (n) => `echo ${'a b c d '.repeat(8)}| `.repeat(n) + 'cat'],
    'find with many -exec clauses': [12000, (n) => 'find . ' + '-exec echo {} \\; '.repeat(n)],
    'find with clauses, read by xargs rm': [12000, (n) => 'find . ' + '-exec true \\; '.repeat(n) + '| xargs rm'],
    'pushd to folders that are not there, then popd': [3000, (n) => list(n, (i) => `pushd n${i}; `) + 'popd; '.repeat(n)],
    'a deep mkdir -p after rm -r': [20000, (n) => 'rm -r docs; mkdir -p ' + 'a/'.repeat(n)],
    'a URL with many question marks': [60000, (n) => `curl -O "https://h/${'?'.repeat(n)}\n"`],
    'sort with many outputs': [6000, (n) => 'sort ' + '-o a b '.repeat(n)],
    // One long thing that many short ones share: a folder, a stack, a list of folders.
    ...Object.fromEntries(['cp', 'mv', 'ln -sf', 'install'].map((cmd) => [`${cmd} -t into a deep folder that is not there`, [2000, (n) => `${cmd} -t ${'a/'.repeat(n)}b ` + list(n, (i) => `n${i} `)]])),
    ...Object.fromEntries(Object.entries(LONG).map(([id, folder]) => [`curl into ${id}`, [2000, (n) => `curl --output-dir ${folder(n)} ` + list(n, (i) => `-o n${i} `) + 'https://h/x']])),
    'mv of many files into a long path': [2000, (n) => 'mv ' + 'a '.repeat(n) + 'nope/../'.repeat(n) + 'b'],
    'many names in a folder that is not there': [2000, (n) => 'env -C ' + 'a/'.repeat(n) + 'b tee ' + list(n, (i) => `n${i} `)],
    'a stack that a subshell gives back': [8000, (n) => 'pushd .; '.repeat(n) + 'pushd nope; ' + '(popd); '.repeat(n)],
    'a cd in the background': [1000, (n) => 'cd tests & '.repeat(n) + 'rm a'],
    'a cd in a pipeline': [1000, (n) => 'cd tests | cat; '.repeat(n) + 'echo x > a'],
    'made and entered in one chain': [1000, (n) => 'true && ' + list(n, (i) => `mkdir -p /m${i} && cd /m${i} && `) + 'echo x > a'],
    'made and entered in one chain, then deletes': [1000, (n) => 'true && ' + list(n, (i) => `mkdir -p /m${i} && cd /m${i} && `) + 'true; ' + 'rm a; '.repeat(n)],
  };
  assertInStep(SCRIPT, (guard, command, cwd) => { guard.checkCommand(command, cwd, 'strict'); },
    Object.entries(cases).map(([id, [size, input]]) => ({ id, size, input, given: path.dirname(__dirname) })));
});

it('a name costs the same in a long folder as in a short one', () => {
  // Both grow at once: the path of the folder, and the names in it. It is longer than some
  // systems open, so the disk is simulated, and it answers from the end of the path.
  const judge = (guard, { folder, line, inside }) => {
    const names = ['README.md', 'docs', ...Array.from({ length: 1024 }, (_, i) => `f${i}`), ...Array.from({ length: 1024 }, (_, i) => `A${i}.md`)];
    globalThis.entries ??= new Map(names.map((name) => [name.toLowerCase(), name]));
    const find = (p) => {
      if (p === folder) return { dir: true, real: p, names };
      if (p.length < folder.length) return p === '/' || (folder[p.length] === '/' && folder.slice(0, p.length) === p) ? { dir: true, real: p, names: [folder.slice(p.length).split('/', 2).join('')] } : null;
      if (p[folder.length] !== '/' || p.slice(0, folder.length) !== folder) return null;
      const name = globalThis.entries.get(p.slice(folder.length + 1).toLowerCase());
      return name ? { dir: !name.endsWith('.md'), real: `${folder}/${name}`, names: name.endsWith('.md') ? null : [] } : null;
    };
    guard.checkCommand(line, inside ? folder : '/w', 'strict', {
      listDir: (p) => find(p)?.names ?? null, pathExists: (p) => !!find(p), isDirectory: (p) => !!find(p)?.dir,
      nameIsFree: (p) => !find(p), isLink: () => false, realPath: (p) => find(p)?.real ?? null,
    });
  };
  const list = (n, item) => Array.from({ length: n }, (_, i) => item(i)).join('');
  const file = (i) => `a${i % 1024}.md `, missing = (i) => `n${i} `, sub = (i) => `f${i % 1024} `;
  const cases = {
    // the folder is named once in the command
    'curl --output-dir with -O': (n, d) => `curl --output-dir ${d} -O ` + list(n, (i) => `https://h/n${i} `),
    'curl --output-dir with -o': (n, d) => `curl --output-dir ${d} ` + list(n, (i) => `-o ${file(i)}`) + 'https://h/x',
    'cp -t': (n, d) => `cp -t ${d} ` + list(n, file),
    'mv into it': (n, d) => 'mv ' + list(n, file) + d,
    'ln into it': (n, d) => 'ln -sf ' + list(n, file) + d,
    'env -C': (n, d) => `env -C ${d} tee ` + list(n, missing),
    'cd, then a list': (n, d) => `cd ${d} && truncate -s 0 ` + list(n, missing),
    'xargs, each name after the folder': (n, d) => 'echo ' + list(n, (i) => `n${i},`) + `| xargs -I{} -d, touch ${d}/{}`,
  };
  const inside = {
    // the session is in the folder
    'rm': (n) => 'rm ' + list(n, (i) => `A${i % 1024}.md `),
    'rm of folders': (n) => 'rm -r ' + list(n, sub),
    'touch': (n) => 'touch ' + list(n, (i) => `A${i % 1024}.md `),
    'mkdir': (n) => 'mkdir ' + list(n, missing),
    'mkdir -p': (n) => 'mkdir -p ' + list(n, missing),
    'redirects': (n) => 'echo ' + list(n, (i) => `> ${missing(i)}`),
    'names through ..': (n) => 'tee ' + list(n, (i) => `f0/../${missing(i)}`),
    'mv into a folder in it': (n) => 'mv ' + list(n, missing) + 'docs',
    'a write for each name after rm': (n) => 'rm README.md; ' + list(n / 4, (i) => `cp a ${missing(i)}; `),
    'mkdir -p for each name after rm': (n) => 'rm README.md; ' + list(n / 4, (i) => `mkdir -p ${missing(i)}; `),
    'cd to each folder': (n) => list(n / 4, (i) => `cd f${i % 1024}; cd ..; `),
    'find paths': (n) => 'find ' + list(n, sub) + '-delete',
  };
  const folder = (length) => '/w' + `/${'d'.repeat(15)}`.repeat(Math.ceil(length / 16));
  const grown = (lines, inFolder) => Object.entries(lines).map(([id, line]) => ({ id, size: 4800, input: (n) => { const d = folder(n * 3); return { folder: d, line: line(n, d), inside: inFolder }; } }));
  assertInStep(SCRIPT, judge, [...grown(cases, false), ...grown(inside, true),
    { id: 'xargs, one word with many places', size: 12000, input: (n) => ({ folder: '/w/d', line: `echo ${'y'.repeat(n)} | xargs -J % tee ${'%'.repeat(n)}`, inside: true }) },
    { id: 'a word with many brace lists', size: 5000, input: (n) => ({ folder: '/w/d', line: 'rm ' + '{a,b}'.repeat(n), inside: true }) },
    { id: 'braces in braces', size: 24000, input: (n) => ({ folder: '/w/d', line: `rm ${'{'.repeat(n)}a${'}'.repeat(n)}`, inside: true }) },
    { id: 'xargs, many items in many places', size: 800, input: (n) => ({ folder: '/w/d', line: 'echo ' + list(n, missing) + '| xargs -J % rm ' + '% '.repeat(n), inside: true }) }]);
});

describe('where the guard stops following a line, its answer is not weaker than the rule it stands for', () => {
  const ASKS = Array.from({ length: 8 }, (_, n) => ({ ...(n & 1 && { HOOK_ASK_CRITICAL: 'true' }), ...(n & 2 && { HOOK_ASK_HIGH: 'true' }), ...(n & 4 && { HOOK_ASK_STRICT: 'true' }) }));
  const items = (n, pad = 1) => Array.from({ length: n }, (_, i) => `new${i}`.padEnd(pad, 'x')).join(' ');
  const gone = Array.from({ length: 8 }, (_, i) => `cd gone${i}; `).join('');
  const many = `${Array.from({ length: 9 }, (_, i) => `make && cd v${i} && make && cd .. && `).join('')}true; `; // each round doubles the folders it may be in
  const long = `cd ${`${'l'.repeat(200)}/`.repeat(6)}`;
  let dir;
  before(() => { dir = tempFolder('cig-limits-'); for (let i = 0; i < 9; i++) fs.mkdirSync(path.join(dir, `v${i}`)); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('more text than is followed is a denial at every level, and no ask setting softens it', () => {
    for (const line of [
      `echo readme.md ${items(300)} | xargs -J % rm ${'% '.repeat(300)}`, // rm alone is high, so an ask for critical must not reach it
      `echo ${items(64, 64)} | xargs -J % touch ${'%'.repeat(64)}`,
      `rm ${'{a,b}'.repeat(1001)}`,
      `echo readme.md ${items(6000)} | xargs rm`,
      `echo ${items(6000)} | xargs touch`,
    ]) for (const level of ['critical', 'high', 'strict']) for (const asks of ASKS) assert.strictEqual(decide(line, { HOOK_SAFETY_LEVEL: level, ...asks }, dir), 'deny', `${level} ${JSON.stringify(asks)} ${line.slice(0, 60)}`);
    const { hit } = checkCommand(`rm ${'{a,b}'.repeat(1001)}`, '/repo', 'critical', fsx);
    assert.match(formatReason(hit), /^\[too-much-text\] This line expands to more text than the guard follows/);
  });
  it('a folder that is not followed any more has the level of the command, and asks where that level asks', () => {
    for (const [line, level, setting] of [
      [`${many}rm -rf new`, 'critical', 'HOOK_ASK_CRITICAL'], [`${many}rm new.md`, 'high', 'HOOK_ASK_HIGH'], [`${many}touch new.md`, 'strict', 'HOOK_ASK_STRICT'],
      [`${gone}echo x > new.md`, 'high', 'HOOK_ASK_HIGH'], [`${gone}rsync -a --delete a/ new/`, 'critical', 'HOOK_ASK_CRITICAL'], [`${gone}curl --output-dir new -O https://h/new.md`, 'high', 'HOOK_ASK_HIGH'],
      [`${long}; echo x > new.md`, 'high', 'HOOK_ASK_HIGH'], ['curl --output-dir new -o ../new.md https://h/x', 'high', 'HOOK_ASK_HIGH'],
    ]) for (const asks of ASKS) assert.strictEqual(decide(line, { HOOK_SAFETY_LEVEL: level, ...asks }, dir), asks[setting] ? 'ask' : 'deny', `${level} ${JSON.stringify(asks)} ${line.slice(-60)}`);
  });
  it('a check that fails is a denial that no ask setting softens', () => {
    for (const asks of ASKS) {
      const { stdout } = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm a' }, cwd: 7 }), encoding: 'utf8', env: { ...process.env, ...asks } });
      const answer = JSON.parse(stdout).hookSpecificOutput;
      assert.strictEqual(answer.permissionDecision, 'deny');
      assert.match(answer.permissionDecisionReason, /\[guard-error\]/);
    }
  });
  it('a folder that the line made where it is not followed can be entered by its full path', () => {
    for (const n of [254, 255, 256, 257, 300]) {
      const before = Array.from({ length: n }, (_, i) => `make || cd /v${i}; `).join('');
      const disk = fakeDisk({ disk: { ...DISK, ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`/v${i}`, []])) } });
      for (const [level, end] of [['critical', 'rm -rf /repo/content'], ['high', 'rm /repo/readme.md'], ['high', 'rmdir /repo/content']]) {
        assert.deepStrictEqual(levelsOf(`${before}mkdir x; cd /repo/x && ${end}`, disk), AT[level], `${n} ${end}`);
      }
    }
  });
});

it('what xargs would repeat is counted, each place of it, before any of it is made', () => {
  const line = (n, places, size = 30) => `echo ${Array.from({ length: n }, (_, i) => `new${i}`.padEnd(size, 'x')).join(' ')} | xargs -J % ${places}`;
  const refused = (text) => checkCommand(text, '/repo', 'critical', fsx).hit?.id === 'too-much-text';
  for (const cmd of ['rm', 'cp', 'mv', 'tee', 'touch', 'dd']) {
    for (const passes of [line(20, `${cmd} ${'% '.repeat(20)}`), line(1000, `${cmd} % /repo/docs/new`), line(1, `${cmd} ${'%'.repeat(2000)}`)]) assert.ok(!refused(passes), passes.slice(-80));
    // in many words, in one word with more text, and many times in one word
    for (const held of [line(400, `${cmd} ${'% '.repeat(400)}`), line(400, `${cmd} %${'x'.repeat(4000)}`), line(1, `${cmd} ${'%'.repeat(1024)}`, 1024), line(33, `${cmd} ${'%'.repeat(1024)}`)]) assert.ok(refused(held), held.slice(-80));
  }
  // 64 items of 32 characters: 65,536 more than once each is followed, and one place more is not.
  assert.ok(!refused(line(64, `tee ${'%'.repeat(33)}`, 32)));
  assert.ok(refused(line(64, `tee ${'%'.repeat(34)}`, 32)));
  const asked = [];
  const disk = { ...fsx, realPath: (p) => { asked.push(p.length); return fsx.realPath(p); }, isDirectory: (p) => { asked.push(p.length); return fsx.isDirectory(p); } };
  checkCommand(line(1, `tee ${'%'.repeat(1024)}`, 1024), '/repo', 'strict', disk);
  assert.ok(Math.max(0, ...asked) < 5000, 'no name of a million characters was made');
});

it('the work of following xargs is counted for the whole line, and past the bound the line is refused', () => {
  const names = (n, more = '') => `${more}${Array.from({ length: n }, (_, i) => `new${i}`).join(' ')}`;
  const answer = (line) => { const { hit } = checkCommand(line, '/repo', 'strict', fsx); return hit ? hit.id ?? hit.level : 'pass'; };
  // The first size of a line that is refused for its work.
  const edge = (line) => {
    let low = 1, high = 1 << 17;
    while (high - low > 1) { const mid = (low + high) >> 1; if (answer(line(mid)) === 'too-much-text') high = mid; else low = mid; }
    return high;
  };
  for (const [id, below, line] of [
    ['many items', 'pass', (n) => `echo ${names(n)} | xargs rm`],
    ['many items, one of them wrong', 'high', (n) => `echo ${names(n, 'readme.md ')} | xargs rm`],
    ['many items into a folder', 'pass', (n) => `echo ${names(n)} | xargs -J % cp % docs`],
    ['one item and many words', 'high', (n) => `echo readme.md | xargs -J % tee % ${names(n)}`],
    ['many xargs commands', 'strict', (n) => `${'echo new | xargs touch; '.repeat(n)}touch readme.md`],
    ['many items in one of many folders', 'pass', (n) => `${Array.from({ length: 60 }, (_, i) => `make || cd /v${i}; `).join('')}echo ${names(n)} | xargs rm`],
    ['find with many paths', 'critical', (n) => `find ${names(n, 'content ')} | xargs rm`],
  ]) {
    const n = edge(line);
    assert.ok(n > 300 && n < 1 << 17, `${id}: refused from ${n}`);
    assert.strictEqual(answer(line(n - 1)), below, id);
    for (const more of [n, n + 1, 2 * n]) assert.strictEqual(answer(line(more)), 'too-much-text', `${id}, ${more}`);
  }
});

it('the work counted for xargs is in step with what it reads and writes, whatever grows together', () => {
  const list = (n, item) => Array.from({ length: n }, (_, i) => item(i)).join(' ');
  const x = (n) => 'x'.repeat(n);
  const word = 32; // one more word counts for this much
  // items, their length, the marker's length, its places in each word, and the words: n of each that is named
  const line = ({ items = 4, length = 4, marker = 1, places = 1, words = 1 }) => {
    const text = `echo ${list(items, (i) => `${i}`.padEnd(length, 'i'))} | xargs -J ${x(marker)} cp ${list(words, () => x(marker * places))} docs`;
    return { text, written: items * words * (length * places + word) };
  };
  for (const [id, shape, sizes] of [
    ['marker and items', (n) => ({ marker: n * 4, items: n }), [50, 200, 800, 1600]],
    ['marker, twice in a word, and items', (n) => ({ marker: n * 4, items: n, places: 2 }), [50, 200, 800, 1600]], // split anew for each item this is n * n * 8
    ['places and items', (n) => ({ places: n, items: n }), [10, 30, 60, 120]],
    ['words and items', (n) => ({ words: n, items: n }), [5, 10, 20, 40]],
    ['item length and items', (n) => ({ length: n, items: n }), [10, 50, 100, 200]],
    ['marker, places and items', (n) => ({ marker: n, places: n, items: n }), [10, 20, 40, 60]],
    ['marker, words and items', (n) => ({ marker: n * 4, words: n, items: n }), [5, 10, 20, 40]],
    ['item length, words and items', (n) => ({ length: n, words: n, items: n }), [5, 10, 20, 30]],
  ]) for (const n of sizes) {
    const { text, written } = line(shape(n)), places = new Places(fsx, '/repo');
    const hits = collisions(text, '/repo', fsx, places);
    assert.deepStrictEqual(hits, [], `${id}, ${n}`);
    const part = places.work / (text.length + written);
    assert.ok(part > 1 && part < 30, `${id}, ${n}: counted ${places.work} for ${text.length} characters read and ${written} written`);
  }
  const places = new Places(fsx, '/repo');
  collisions('rm a; echo x > b; mv c d', '/repo', fsx, places);
  assert.strictEqual(places.followsXargs, false, 'without an xargs there is no bound');
});

describe('the bound on the work belongs to an xargs that is followed, and to nothing else', () => {
  const names = Array.from({ length: 8000 }, (_, i) => `p${i}`).join(' ');
  const follows = (line) => { const places = new Places(fsx, '/repo'); collisions(line, '/repo', fsx, places); return places.followsXargs; };
  const answer = (line, level = 'strict') => { const { hit } = checkCommand(line, '/repo', level, fsx); return hit ? hit.id ?? hit.level : 'pass'; };
  it('a long line that only has the letters in it is judged as any other', () => {
    for (const level of Object.keys(LEVELS)) {
      assert.strictEqual(answer(`echo maxArgs; touch ${names}`, level), 'pass', level);
      assert.strictEqual(answer(`echo maxSize; touch ${names}`, level), 'pass', level);
    }
    assert.strictEqual(answer(`echo maxArgs; touch ${names} readme.md`), 'strict');
  });
  it('an xargs with quotes in its name is counted like any other', () => {
    for (const line of [`xarg"s" touch ${names}`, `xargs touch ${names}`, `touch ${names}; echo a | xarg"s" touch`]) {
      for (const level of Object.keys(LEVELS)) assert.strictEqual(answer(line, level), 'too-much-text', line.slice(0, 20));
    }
    const work = (line) => { const places = new Places(fsx, '/repo'); collisions(line, '/repo', fsx, places); return places.work; };
    assert.ok(work('echo a | xarg"s" touch b') >= work('echo a | xargs touch b'));
  });
  it('however it is spelled, and wherever it stands', () => {
    for (const line of [
      'echo a | xargs rm', 'xargs rm', 'echo a | xarg"s" rm', "echo a | 'xargs' rm", 'echo a | x\\args rm', "echo a | $'xargs' rm", "echo a | $'x\\x61rgs' rm", 'echo a | "x"args rm', 'echo a | xar\\\ngs rm', 'echo a | /usr/bin/xargs rm',
      'echo a | XARGS rm', 'echo a | /usr/bin/Xargs rm', 'echo a | gxargs rm', 'echo a | GXARGS rm', 'echo a | xargs.exe rm', 'echo a | sudo xargs rm', 'echo a | sudo -u me env A=1 nice -n 5 xargs rm', 'echo a | command xargs rm', 'echo a | time xargs rm', 'echo a | A=1 xargs rm',
      'echo a | ! xargs rm', '(echo a | xargs rm)', 'if true; then echo a | xargs rm; fi', 'for i in 1; do echo $i | xargs rm; done', '{ echo a | xargs rm; }', 'true && echo a | xargs rm', 'ls\nls | xargs ls', 'echo a | xargs', 'echo a | xargs xargs rm', 'find . -exec xargs rm {} +', 'echo a | {xargs,rm}',
    ]) assert.ok(follows(line), line);
  });
  it('and not where it is only text, another program, or a command that is not read', () => {
    for (const line of [
      'echo maxArgs', 'echo xargs', 'echo "a | xargs rm"', "echo 'a | xargs rm'", 'echo a \\| xargs rm', 'rm xargs', 'rm xargs.md', 'cat docs/xargs', 'rm ./xargs/a', 'touch gxargs', 'cd xargs', 'echo x > xargs', 'grep -rn xargs src', 'git commit -m "use xargs"', 'ls # | xargs rm', '# xargs rm',
      'cat > a.sh <<EOF\nls | xargs rm\nEOF', "cat <<'xargs'\na\nxargs", 'xargs=1', 'XARGS=rm ls', 'export xargs', 'echo $xargs', '$xargs rm', 'echo a | $XARGS rm', 'maxargs rm', 'echo a | xargs2 rm', 'echo a | myxargs rm', 'echo a | xargs-old rm', 'echo a | ggxargs rm', 'echo a | xarg rm',
      'echo a | /opt/xargs/rm b', 'man xargs', 'which xargs', 'type xargs', 'command ls xargs', 'sudo rm xargs', 'env xargs=1 rm a', 'find . -name xargs -delete', 'find . -exec rm xargs {} +', 'echo a | tee xargs',
      'sh -c "ls | xargs rm"', 'echo $(ls | xargs rm)', 'echo `ls | xargs rm`', 'eval "ls | xargs rm"', // what these run is not read here at all
    ]) assert.ok(!follows(line), line);
  });
});

it('only a substitution that runs mktemp leads to a new folder', () => {
  all('pass', ['cd "$(mktemp -d)"; echo x > readme.md', 'cd $(mktemp -d) && echo x > readme.md', 'cd `mktemp -d`; echo x > readme.md', 'cd "$(TMPDIR=/v command mktemp -d)/a"; echo x > readme.md', 'cd "$(/usr/bin/mktemp -d)"; echo x > readme.md', 'cd "$(umask 77; mk"temp" -d)"; echo x > readme.md']);
  all('high', ['cd "$(git rev-parse --show-toplevel)"; echo x > readme.md', 'cd "$(cat mktemp)"; echo x > readme.md', 'cd "$(echo mktemp-dir)"; echo x > readme.md', 'cd "$(git rev-parse --show-toplevel)/mktemp"; echo x > readme.md', 'cd "$(dirname /v/mktemp/a)" && cp other.md readme.md']);
});

it('following xargs takes time that grows in step with the line, whatever grows together', () => {
  const list = (n, item) => Array.from({ length: n }, (_, i) => item(i)).join('');
  const x = (n) => 'x'.repeat(n);
  const cases = {
    'a long marker, twice in a word, and many items': [2800, (n) => `echo ${list(n, (i) => `i${i} `)} | xargs -J ${x(n * 10)} cp ${x(n * 20)} docs`],
    'a long marker in each of many words, and many items': [10000, (n) => `echo ${list(n / 50, (i) => `${i} `)} | xargs -J ${x(Math.sqrt(n) * 30)} cp ${list(Math.sqrt(n) / 20, () => `${x(Math.sqrt(n) * 30)} `)} docs`],
    'a long marker that nearly fits in each of a few words': [4000, (n) => `echo a b | xargs -J ${x(n)}y${x(n)} tee ${`${x(n * 4)} `.repeat(8)}`],
    'a long marker that differs in its middle': [20000, (n) => `echo a | xargs -J ${x(n / 2)}y${x(n / 2)} cp ${x(n * 2)} docs`],
    'many places in a word, and many items': [200, (n) => `echo ${list(n, (i) => `${i % 10}${i} `)} | xargs -J % tee ${'%'.repeat(n / 4)}`],
    'many words, and many items': [60, (n) => `echo ${list(n, (i) => `i${i} `)} | xargs -J % tee ${'% '.repeat(n / 2)}`],
    'long items, and many of them': [60000, (n) => `echo ${list(Math.sqrt(n), (i) => `${x(Math.sqrt(n))}${i} `)} | xargs -J % tee %`],
    'many items, many words and many folders': [20, (n) => `${list(n, (i) => `make || cd /repo/f${i}; `)}echo ${list(n, (i) => `i${i} `)} | xargs -J % rm ${'% '.repeat(n / 4)}`],
    'many items behind many wrappers': [960, (n) => `echo ${list(n, (i) => `i${i} `)} | xargs ${'env '.repeat(n)}rm`],
  };
  assertInStep(SCRIPT, (guard, command) => guard.checkCommand(command, '/repo', 'high', {
    listDir: (p) => p === '/repo' ? ['docs', 'README.md', ...Array.from({ length: 48 }, (_, i) => `f${i}`)] : p === '/' ? ['repo'] : null,
    pathExists: (p) => /^\/(repo(\/(docs|README\.md|f\d+))?)?$/.test(p), isDirectory: (p) => /^\/(repo(\/(docs|f\d+))?)?$/.test(p),
    nameIsFree: () => true, isLink: () => false, realPath: (p) => /^\/(repo(\/(docs|README\.md|f\d+))?)?$/.test(p) ? p : null,
  }).blocked, [
    ...Object.entries(cases).map(([id, [size, input]]) => ({ id, size, input, verdict: false })),
    // So large that the long line is past the bound: it has to be refused before the work is done.
    { id: 'a long marker, twice in a word, and very many items', size: 16000, input: (n) => `echo ${list(n, (i) => `i${i} `)} | xargs -J ${x(n * 4)} tee ${x(n * 8)}` },
  ]);
});

it('the words of a brace list are counted before they are made', () => {
  const words = (word) => tokenize(word).map(t => t.unresolvable ? null : t.text);
  const list = (n) => `{${Array.from({ length: n }, (_, i) => `w${i}`).join(',')}}`;
  for (const n of [2, 63, 64]) assert.strictEqual(words(list(n)).length, n);
  for (const word of [list(65), '{a,b}'.repeat(7), `${list(33)}{a,b}`, '{a,b}'.repeat(1000)]) assert.deepStrictEqual(words(word), [null], word.slice(0, 40));
  assert.deepStrictEqual(words('a{b,c{d,e}f}g{h,}'), ['abgh', 'abg', 'acdfgh', 'acdfg', 'acefgh', 'acefg']);
  assert.deepStrictEqual(words('{a,b}{c,{d}{e,f'), ['a{c,{d}{e,f', 'b{c,{d}{e,f']);
  assert.deepStrictEqual(words('{x}{a{b,c}}}'), ['{x}{ab}}', '{x}{ac}}']);
});

it('splitSegments keeps >| in one command, and the operator before a line break', () => {
  assert.deepStrictEqual(splitSegments('a >| b | c'), [{ text: 'a >| b', connector: null }, { text: 'c', connector: '|' }]);
  assert.deepStrictEqual(splitSegments('a &&\n b\nc'), [{ text: 'a', connector: null }, { text: 'b', connector: '\n', joined: '&&' }, { text: 'c', connector: '\n' }]);
});

function folds() {
  const d = tempFolder('cig-probe-');
  try { fs.writeFileSync(path.join(d, 'a'), ''); return fs.existsSync(path.join(d, 'A')); } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

describe('a link on the way to the file', { skip: !folds() && 'the temp folder tells case apart' }, () => {
  let top, repo;
  before(() => {
    top = tempFolder('cig-links-'); repo = path.join(top, 'repo');
    for (const f of ['repo/notes.txt', 'repo/other.md', 'repo/Alias/a.txt', 'else/in/a.txt', 'else/README.md', 'v1/a.txt']) {
      fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true }); fs.writeFileSync(path.join(top, f), f);
    }
    fs.symlinkSync('../else/in', path.join(repo, 'link')); fs.symlinkSync('../v1', path.join(repo, 'Current'));
  });
  after(() => fs.rmSync(top, { recursive: true, force: true }));
  const verdict = (line) => { const r = checkCommand(line, repo, 'high'); return r.blocked ? r.hit.level : 'pass'; };
  it('.. goes up from the folder that the link points to', () => {
    assert.strictEqual(fs.readFileSync(`${repo}/link/../readme.md`, 'utf8'), 'else/README.md', 'what the system opens');
    for (const line of ['rm link/../readme.md', 'rm -f ./link/../readme.md', 'cd link && rm ../readme.md', 'env -C link rm ../readme.md', 'mv other.md link/../readme.md', 'cp other.md link/../readme.md', 'echo x > link/../readme.md']) assert.strictEqual(verdict(line), 'high', line);
    for (const line of ['rm link/../README.md', 'rm link/../notes.txt', 'echo x > link/../new.md', 'cd link/.. && rm notes.txt']) assert.strictEqual(verdict(line), 'pass', line);
  });
  it('a rename is not case-only when .. after a link leads to another folder', () => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'repo');
    try { assert.strictEqual(verdict('mv link/../README.md readme.md'), 'high'); } finally { fs.rmSync(path.join(repo, 'README.md')); }
  });
  it('a link to a folder is deleted or replaced like a file', () => {
    for (const line of ['rm current', 'unlink current', 'ln -sfn ../v1 current', 'mv -T other.md current']) assert.strictEqual(verdict(line), 'high', line);
    for (const line of ['rm Current', 'ln -sfn ../v1 Current', 'rm alias', 'mv other.md current', 'sort -o current other.md', 'cp -T other.md current']) assert.strictEqual(verdict(line), 'pass', line);
  });
});
