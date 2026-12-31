#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: a path that belongs to another
 * command on the line is not the target of the rm, and neither docker run --rm
 * nor git rm --cached deletes the working folder
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-own-command.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT_PATH = path.join(__dirname, '../block-dangerous-commands.js');
const COPY_PATH = path.join(__dirname, '../../guard-pack/lib/block-dangerous-commands.js');
const { checkCommand } = require(SCRIPT_PATH);

const LEVELS = ['critical', 'high', 'strict'];
const verdict = (command, level) => {
  const { blocked, pattern } = checkCommand(command, level);
  return blocked ? pattern.id : 'allow';
};
function each(commands, expected, levels = LEVELS) {
  for (const level of levels) for (const command of commands) {
    assert.strictEqual(verdict(command, level), expected, `${level}: ${JSON.stringify(command)}`);
  }
}

describe('a literal line is judged command by command', () => {
  it('allows a path of a command that is not the rm', () => {
    each([
      'rm -f a.txt && git add .',
      'rm -rf node_modules && npm ci && du -sh ~',
      'rm -rf out && cp -r build /home/me/',
      'rm a.txt && du -sh ~',
      'rm -rf build && cp -r src build && echo done > /dev/null',
      'rm -rf build && echo done >/dev/null 2>&1',
      'rm -f out.png 2>/dev/null; cat /etc/hosts',
      'rm -rf fa2 && cp -r a fa2 && grep -c x fa2/index.html || true; ls /',
      'ls /usr/local/bin; rm -rf dist; ls /;',
      'rm -rf "old dist" && npx eslint .',
      "rm -f 'a.txt';git add .",
      'docker rm -f web && docker build -t web .',
      'git rm old.js && git add .',
      'grep -F "rm -rf build" Makefile && git add .',
    ], 'allow');
  });
  it('gives the rm the verdict it has when it is sent alone', () => {
    each(['rm -rf .', 'rm -rf dist && rm -rf .', 'git add . && rm -rf ./', 'rm -rf dist; git rm -r .'], 'rm-cwd');
    each(['rm -rf dist && rm -rf ~', 'ls . && rm -rf ~/'], 'rm-home');
    each(['rm -rf a.txt ..', 'rm -rf dist && rm -rf a.txt ..', 'rm -rf dist; rm -rf ..; ls'], 'rm-parent');
    each(['rm -rf /home/me', 'rm -rf dist && rm -rf /home/me', 'rm -rf dist; sudo rm -rf /home/me'], 'rm-home-abs');
    each(['rm -rf dist && rm -rf /etc'], 'rm-system');
    each(['rm -rf dist && rm -rf /', 'rm -rf dist || "rm" -rf "/"'], 'rm-root');
  });
  it('reads every operand of a command that names rm', () => {
    each(['rm -rf dist && rm a.txt -rf ..', 'rm -rf dist && env rm a.txt ..', 'rm -rf dist; echo rm ..'], 'rm-parent');
    each(['rm -rf dist && RM -rf .', "rm -rf dist && find . -name x -exec rm '{}' +"], 'rm-cwd');
  });
  it('keeps the refusal when any other rule refuses the line or a command on it', () => {
    each(['rm -rf dist && git reset --hard && git add .', 'rm -rf dist && chmod 777 a && git add .', 'rm -rf dist && chmod +x a && ls . && echo 777'], 'rm-cwd', ['high', 'strict']);
    each(['rm -rf dist && sudo rm b && git add .', 'rm -rf dist && git push --force && git add .'], 'rm-cwd', ['strict']);
  });
});

describe('a line that holds a command judged as a whole', () => {
  const COMMANDS = ['find . -name x', 'rsync -a a .', 'mv a .', 'shred ./', 'truncate -s 0 .', 'dd if=a of=b .', 'xargs ls .', 'git checkout -- .', 'git restore .', 'git clean -n .', 'git reset .', 'git stash -u .', 'git switch -f .'];
  it('keeps the refusal, on either side of the rm', () => {
    each(COMMANDS.flatMap((c) => [`rm -rf dist && ${c}`, `${c}; rm -rf dist && ls .`, `rm -rf dist || ${c} | head -1`]), 'rm-cwd');
  });
  it('knows the command by its path, behind another program and in quoted text', () => {
    each(COMMANDS.flatMap((c) => [`rm -rf dist && sudo ${c}`, `rm -rf dist && env A=1 ${c}`, `rm -rf dist && ./bin/${c}`, `rm -rf dist && sh -c "cd a;${c}" .`, `rm -rf dist && "${c.split(' ')[0]}"${c.slice(c.indexOf(' '))}`]), 'rm-cwd');
    each(['git -C web checkout .', 'git -c a.b=c reset .', 'git --work-tree x restore .', 'git "clean" -n .', `sh -c "'git' -C web reset" .`, 'gfind .', 'MV a .'].map((c) => `rm -rf dist && ${c}`), 'rm-cwd');
  });
  it('keeps the refusal of a docker run --rm too', () => {
    each(COMMANDS.flatMap((c) => [`docker run --rm -i alpine ${c}`, `docker run --rm -v "$HOME":/h alpine ./bin/${c}`, `docker run --rm -i alpine sh -c 'cd a;${c}' .`]), 'rm-cwd');
    each(['docker run --rm -v "$HOME":/h alpine find /h -delete .', `docker run --rm -i alpine fi""nd .`, 'docker run --rm -i alpine fi"$X"nd .', `docker run --rm -i alpine sh -c 'fi""nd x' .`, `docker run --rm -i alpine sh -c 'g\\it clean x' .`], 'rm-cwd');
  });
  it('is not a line with the name inside a longer word', () => {
    each(['git add src/find.js .', 'npx eslint remove-dd .', 'git add . && git commit -m "clean up the build"', 'git status .', 'npm run clean .'].map((c) => `rm -rf dist && ${c}`), 'allow');
  });
});

describe('a pipe', () => {
  it('may lead into a filter that names no file', () => {
    each(['rm -f out.png 2>/dev/null; cat /etc/hosts | head -1', 'rm -rf fa2 && cp -r a fa2 && grep -c x fa2/index.html || true; ls / | head -1',
      'rm -rf dist && ls . | head', 'rm -rf dist && ls . | tail -n 3 | wc -l', 'ls ~ | cat; rm -rf dist', 'rm -rf dist && ls . 2>&1 | grep -v "a b" >/dev/null', 'rm -rf dist | cat; ls .'], 'allow');
  });
  it('leaves the line to the rule when it leads anywhere else', () => {
    each(['xargs rm', 'sh', 'tee out.txt', 'sort', 'cat -', 'cat out.txt', 'head -1 out.txt', 'wc -l out.txt', 'grep x out.txt', 'grep -r x', 'grep -f list', 'grep', 'sed -n 1p', 'head -1 | sh', 'cd web', '', '| cat'].map((stage) => `rm -rf dist && ls . | ${stage}`), 'rm-cwd');
    each(['rm -rf dist && ls . |& cat', 'rm -rf dist; | cat .', 'git rm -r --cached . | cat', 'docker run --rm -i alpine ls . | head -1'], 'rm-cwd');
    each(['rm -rf dist && cd .. | cat'], 'rm-parent');
  });
  it('does not hide a target of the rm before it', () => {
    each(['rm -rf . | cat', 'rm -rf dist; rm -rf . | head -1', 'rm -rf dist; rm a.txt -rf . | head -1'], 'rm-cwd');
    each(['ls / | head -1; rm -rf ..'], 'rm-parent');
  });
});

describe('a cd', () => {
  it('may end the line', () => {
    each(['rm -rf dist && cd ..', 'rm -rf dist; cd "..";', 'rm -rf dist && ls / && cd ../web 2>/dev/null'], 'allow');
  });
  it('leaves the line to the rule anywhere else', () => {
    each(['rm -rf dist && cd .. && ls', 'cd .. && rm -rf dist && cd ..', 'rm -rf dist && cd a ..'], 'rm-parent');
    each(['cd / && rm -rf etc && git add .', 'rm -rf dist; "cd" web; git add .', 'rm -rf dist; pushd web; git add .', 'rm -rf dist; pushd .'], 'rm-cwd');
  });
  it('is not hidden in a path run with no arguments', () => {
    each(['rm -rf a; ../web; rm -rf dist; git add .', 'rm -rf a; web/; git add .', 'rm -rf a; ..; git add .'], 'rm-cwd');
    each(['rm -rf a; ~; ls'], 'rm-home');
    each(['rm -f a.txt && git add . && ./test.sh', 'rm -rf dist && ./build.sh web && git add .'], 'allow');
  });
});

describe('a line that is not literal keeps the refusal', () => {
  it('for a variable, a substitution, a glob, a group or an escape', () => {
    each(['rm -rf $OUT && git add .', 'rm -rf "$OUT" && git add .', "rm -rf '$OUT' && git add .", 'rm -rf $(cat list) && git add .', 'rm -rf `cat list` && git add .', 'rm -rf *.log && git add .',
      'rm -rf {a,b} && git add .', '(rm -rf dist) && git add .', '{ rm -rf dist; git add .; }', 'rm -rf a\\ b && git add .', "rm -rf 'a\\' && git add .", 'rm -rf dist && git add . # done', "r''m -rf dist && git add .",
      'rm -rf ~me/x && git add .', 'rm -rf ~+/x && git add .', 'rm -rf dist && ! git add .'], 'rm-cwd');
  });
  it('for any other join or redirect', () => {
    each(['rm -rf dist && git add .\nls', 'rm -rf dist && \\\ngit add .', 'rm -rf dist && git add .\r', 'rm -rf dist && git add .\r\n', 'rm -rf dist && git add . \\\r\n', 'rm -rf dist & git add .', 'rm -rf dist | git add .', 'rm -rf dist |& git add .',
      'rm -rf dist && git add . | xargs rm', 'rm -rf dist && ls . > out.txt', 'rm -rf dist && cat < a.txt .', 'rm -rf dist && ls . &>/dev/null', 'rm -rf dist && cat . <<EOF\nx\nEOF',
      'rm -rf dist && && git add .', 'rm -rf dist;; git add .', 'rm -rf dist && git add . &&'], 'rm-cwd');
  });
  it('for a command that changes the shell', () => {
    each(['alias', 'export', 'HOME=/', 'set', 'source', '.', 'eval', 'exec', 'trap', 'command', 'builtin', 'printf', 'read', 'umask', 'then', 'function'].map((w) => `rm -rf dist; ${w} x; git add .`), 'rm-cwd');
  });
  it('for a line over the length limit', () => {
    const line = (n) => `rm -rf ${'a'.repeat(n - 'rm -rf  && git add .'.length)} && git add .`;
    each([line(4096)], 'allow');
    each([line(4097)], 'rm-cwd');
  });
});

describe('docker run --rm', () => {
  it('is judged without the flag', () => {
    each(['docker run --rm -v "$PWD":/src node:22 npx eslint .', 'docker run --rm -v "$PWD:/src" -w /src node:22 npx eslint . 2>&1', 'docker run -it --rm -v "${PWD}:/src" node:22 npx eslint .',
      "docker run --rm -v ~/data:/data node:22 sh -c 'npm ci && npx eslint .'", 'docker run --init -d --rm -e "A=b c" node:22 npx eslint .'], 'allow');
    each(['docker run --rm -e A=1 caddy:2 caddy validate --config /etc/caddy/Caddyfile', 'docker run --rm -v data:/etc alpine ls /etc > /dev/null'], 'allow');
  });
  it('is refused when the rest of the command is', () => {
    each(['docker run --rm alpine rm -rf .', "docker run --rm -v /:/host alpine sh -c 'rm -rf .'", 'docker run --rm alpine rm a.txt -rf .', 'docker run --rm --rm alpine ls .', 'docker run --rm -it alpine git rm -r .'], 'rm-cwd');
    each(['docker run --rm -v /:/host alpine rm -rf /etc'], 'rm-system');
  });
  it('takes a variable only in the quoted value of -v, -w or -e', () => {
    each(['docker run --rm -it --name=web -e "CI=$CI" --env "A=${A}" -w "$PWD" --workdir="$PWD" --volume "$PWD":/src --volume="$PWD":/b node:22 npx eslint .'], 'allow');
    each(['docker run --rm -i alpine $X /h .', 'docker run --rm -i alpine "$X" /h .', 'docker run --rm -i "$IMAGE" ls .', 'docker run --rm -i alpine ls "$X" .', 'docker run --rm -i alpine tool -v "$X" .', 'docker run --rm -i -- alpine -v "$X" .',
      'docker run --rm -v $X:/src alpine ls .', 'docker run --rm -e $X alpine ls .', 'docker run --rm -v"$X" alpine ls .', 'docker run --rm --name "$X" alpine ls .', 'docker run --rm --entrypoint="$X" alpine .', 'docker run --rm -i "$X" -v a:/a alpine ls .',
      "docker run --rm -e \"X=$Y\" alpine sh -c '$X /h' ."], 'rm-cwd');
  });
  it('is refused where the word may not be the flag or is not the whole line', () => {
    each(['docker run alpine tool --rm -a .', 'docker run "--rm" -a .', "docker run alpine sh -c 'tool --rm -a .'", 'docker run -v --rm -a .', 'docker run -v data:/data --rm -i alpine ls .', 'docker run $X --rm -i alpine ls .',
      'docker run --rm\\\n -i alpine ls .', 'docker run \\\n --rm -i alpine ls .', 'docker run --rm -i alpine ls .\nls', 'docker run --rm -i alpine ls . && ls', 'docker run --rm -i alpine ls . | xargs rm', 'docker run --rm -i alpine ls . > out.txt',
      'docker run --rm -i alpine ls $(pwd) .', 'docker run --rm -i alpine ls "`pwd`" .', 'docker run --rm -i alpine ls *.js .', 'docker run --rm -i alpine sh . <<EOF\nls\nEOF', 'docker run --rm -i alpine ls . &',
      'docker compose run --rm -T web ls .', 'podman run --rm -i alpine ls .', 'sudo docker run --rm -i alpine ls .', 'A=1 docker run --rm -i alpine ls .'], 'rm-cwd');
  });
});

describe('git rm --cached', () => {
  it('leaves the files, so it is allowed', () => {
    each(['git rm -r --cached .', 'git rm --cached -r .', 'git rm -rq --cached -- .', 'git rm -r --cached -q -- .', 'git rm -r --cached "." 2>/dev/null', 'git rm -r --cached a ..', 'git rm --cached -r /home/me'], 'allow');
  });
  it('is refused in any other form', () => {
    each(['git rm -r .', 'git rm -rf .', 'git rm -r -- --cached .', 'git rm -r . --cached', 'git rm -r --cached --no-cached .', 'git rm -r --cached -f .', 'git rm -r --cached . -f', 'git rm -r --cached --pathspec-from-file=list .',
      'git rm -r "--cached" $X .', 'git rm -r --cached {.,--no-cached} .', 'git rm -r --cache .', 'git -C web rm -r --cached .', 'git -c alias.x=y rm -r --cached .', 'sudo git rm -r --cached .', 'X=1 git rm -r --cached .',
      'git rm -r --cached . && git add .', 'git rm -r --cached . | xargs rm', 'git rm -r --cached rm .', 'git rm -r --cached *', 'git rm -r --cached $X .'], 'rm-cwd');
  });
});

describe('the check', () => {
  it('reads nothing from the disk, so an earlier command cannot change a later verdict', () => {
    const names = Object.keys(fs).filter((name) => typeof fs[name] === 'function' && /(?:Sync)$/.test(name));
    const real = Object.fromEntries(names.map((name) => [name, fs[name]]));
    const called = [];
    for (const name of names) fs[name] = (...args) => { called.push(name); return real[name](...args); };
    try {
      each(['rm -rf dist && git add .', 'git rm -r --cached .', 'docker run --rm -v "$PWD":/src node:22 npx eslint .'], 'allow');
      each(['rm -rf dist && rm -rf .'], 'rm-cwd');
    } finally { Object.assign(fs, real); }
    assert.deepStrictEqual(called, []);
    const code = fs.readFileSync(SCRIPT_PATH, 'utf8');
    assert.deepStrictEqual([...new Set(code.match(/\bfs\.\w+/g))].sort(), ['fs.appendFileSync', 'fs.existsSync', 'fs.mkdirSync']);
  });
  it('is the same file in guard-pack', () => {
    assert.ok(fs.readFileSync(SCRIPT_PATH).equals(fs.readFileSync(COPY_PATH)));
  });
});
