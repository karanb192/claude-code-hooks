#!/usr/bin/env node
/**
 * Regression: a code search whose pattern holds .env (grep -rn "process.env" src) reads no .env file
 * (issue 159). The pattern is only set aside when every word of the line is plain and no command on it
 * can use what the search prints, so a line that can still reach a real file stays refused.
 *
 * Run: node --test plugins/protect-secrets/tests/regression-search-pattern.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');

const standalone = require('../protect-secrets.js');
const bundled = require('../../guard-pack/lib/protect-secrets.js');

const ALLOWED = [
  // The five commands of the issue.
  'grep -rn "process.env" src',
  'rg "import.meta.env" src',
  'rg process.env src',
  'grep -n ".env" .gitignore',
  'ls -la | grep .env',
  // Other spellings of the pattern.
  "grep -rnE 'process\\.env\\.[A-Z_]+' src",
  'grep -rn process\\.env src',
  'grep -e process.env src/a.ts',
  'grep -e foo -e process.env src/a.ts',
  'grep -rneprocess.env src',
  'grep --regexp=process.env src/a.ts',
  'grep --regexp process.env src/a.ts',
  'grep -- .env .gitignore',
  'grep -rn "process.env.API_KEY" src',
  'grep -rn "a|process.env;b" src',
  // Options, globs and several files.
  'grep -A 3 -m 1 process.env src/a.ts src/b.ts',
  "grep -rn --include='*.ts' --exclude-dir=node_modules process.env src",
  'grep -rn --include="*.{ts,tsx}" --exclude-dir=dist process.env src',
  "rg -n -g '*.ts' -g '!dist/**' process.env src",
  'rg -t ts --glob "*.ts" process.env',
  'ag process.env src',
  'egrep process.env src/a.ts',
  'fgrep process.env src/a.ts',
  // Piped into head, tail or wc, or after an ls whose names it filters.
  'grep -rn process.env src | head -20',
  'grep -rn process.env src | wc -l',
  'rg process.env src | tail -n 3',
  'rg -tvue process.env src',
  'grep -n "^.env$" .gitignore',
  "grep -rn 'process.env$' src",
  "grep -rnE '\\$\\{?[A-Z_]+_ENV|process.env' src",
  'grep -n .env$ .gitignore',
  "rg -g'*.vue' process.env src",
  'grep -rn process.env src | head -n20',
  "rg -g '!dist/**' process.env src",
  'ls -la | grep .env | head -5',
  'ls -a app | grep -c .env',
  'grep --context=2 process.env src/a.ts',
];

const REFUSED = [
  // A real file, whatever the pattern is.
  'grep API_KEY .env',
  'grep -rn "process.env" .env',
  'rg TOKEN config/.env',
  "awk -F= '{print $2}' .env",
  'grep process.env src/a.ts .env',
  'grep process.env .env src/a.ts',
  'grep process.env src/a.ts .env.local src/b.ts',
  'grep process.env -- .env',
  'grep -- process.env .env',
  'grep process.env ".e"nv',
  'grep process.env src; grep KEY .env',
  'grep process.env src && cat .env',
  'cat .env | grep process.env',
  'cat .env | grep x',
  'grep x < .env',
  'grep process.env < .env',
  'grep process.env<.env',
  // With -e or -f the first operand is a file, and -f names one.
  'grep .env -e KEY',
  'grep -e KEY .env',
  'grep -eKEY .env',
  'grep --regexp=KEY .env',
  'grep .env --regexp KEY',
  'grep -f .env src/a.ts',
  'grep -nf .env src/a.ts',
  'grep process.env -f .env',
  'grep --file=.env src/a.ts',
  'rg -f .env src',
  'rg --files .env',
  'rg --pre cat process.env src',
  'ag -g .env',
  // An option value is not the pattern, and an unknown option may take the next word.
  'grep -A 3 KEY .env',
  'grep -A .env KEY',
  'grep --unknown process.env src',
  // Words the shell expands.
  'grep .env*',
  'grep KEY .env*',
  'grep process.env .e*',
  'grep process.env ".e"*',
  'grep process.env .[e]nv',
  'grep process.env ?env',
  'grep process.env {.e,x}nv',
  'grep process.env $FILE',
  'grep process.env "$(ls -a)"',
  'grep x process.env; cat $_',
  'grep x -e .env; cat $_',
  'F=.env; grep process.env $F',
  // The search prints the file name and something else opens it.
  'ls -a | grep .env | xargs cat',
  'cat $(ls -a | grep .env)',
  'cat "$(ls -a | grep .env)"',
  'cat `ls -a | grep .env`',
  'ls -a | grep .env | while read f; do cat "$f"; done',
  'for f in $(ls -a | grep .env); do cat $f; done',
  'while read f; do cat $f; done < <(ls -a | grep .env)',
  'ls -a | grep .env > list; xargs cat < list',
  'ls -a | grep .env | tee list; xargs cat < list',
  "ls -a | grep .env | tr '\\n' '\\0' | sort --files0-from=-",
  'echo "cat .env" | grep .env | sh',
  '(ls -a | grep .env) | xargs cat',
  'exec > list; ls -a | grep .env',
  // Another command that runs the name grep, or runs a program of its own.
  'grep() { cat "$@"; }; grep .env',
  'function grep { cat "$@"; }; grep .env',
  'alias grep=cat; grep .env',
  './grep .env',
  'PATH=. grep .env',
  'bash -c "grep KEY .env"',
  "sh -c 'cat $1' grep .env",
  'xargs grep KEY .env',
  'find . -exec grep KEY .env {} +',
  // An awk operand is a program, and a program can open a file.
  "awk 'BEGIN { while ((getline l < \".env\") > 0) print l }'",
  "awk '/process.env/' src/a.js",
  // A glob in or before the pattern: its first match is the pattern and the rest are files.
  'grep -v */.env',
  'grep -v packages/*/.env',
  'grep -v *.env',
  'grep -e */.env',
  'rg -v */.env',
  'grep -m * .env',
  // A path to .env with the pattern left out.
  'grep "/tmp/.env"',
  'grep -n config/.env',
  'grep -n -e/tmp/.env',
  // Quotes or an escape inside the text: taking .env out of what was typed changes nothing.
  "grep -rn 'process.'env src",
  'grep -rn process."env" src',
  'grep -rn process.e\\nv src',
  'grep .\\env src',
  "grep -e .env -e '.e'nv src",
  // Text one shell or grep reads differently from another.
  'grep --context KEY prod.env',
  "grep -v $'\\-e' .env",
  'grep -v $"-e" .env',
  'grep -v foo\r-e .env',
  'grep -A\\\\\nnl .env',
  'grep -A \\\n\nnl prod.env',
  'grep -v KEY -e .env',
  // A git command that takes the names from the pipe, and another command that names the file.
  'ls -a | grep .env | git add -f --pathspec-from-file=- && git diff --cached',
  '{ ls -a | grep .env; } | git add -f --pathspec-from-file=-',
  'ls -a | grep .env | tee list; git add -f --pathspec-from-file=list',
  'grep process.env src; date -f .env',
  'tee < prod.env | grep -v process.env',
  'cut -c1- < prod.env.local; grep process.env src',
  'echo x < prod.env | grep process.env',
  // Too long to check quickly.
  'grep process.env ' + 'a'.repeat(6000),
  // More than one command on the line: the refusal also covers what the rest of the line does.
  'grep -n process.env src/*.ts',
  'cd app && grep -rn process.env src | head -20',
  'grep -rn process.env src | grep -v test | wc -l',
  'grep -q .env .gitignore && echo ignored',
  'grep -q "^.env$" .gitignore || echo ".env" >> .gitignore',
  'if grep -q .env .gitignore; then echo yes; fi',
  'git status --short | grep .env',
  'grep -rn process.env src && git status',
  'grep process.env src; cat id_*',
  'grep -rn process.env src | tee out.txt',
  'grep -rn process.env src | head -5 .env',
  'grep -rn process.env src | head -n5 id_rsa',
  'grep -rn process.env src | sort -o .env',
  'grep -rn process.env src | cat',
  'cat list | grep .env',
  'git ls-files | grep .env',
  'ls -a .e* | grep .env',
  'ls -a | grep .env | xargs cat',
  '(grep -rn process.env src)',
  'grep -rn process.env src &',
  'X=1 grep -rn process.env src',
  // A glob after the pattern: it can add an option (a file named -eKEY) or name a secret file.
  'grep -n .env *',
  'rg .env *',
  'grep process.env id_*',
  'grep process.env src/*',
  // Words the shell turns into other words, also in an option.
  'grep -rn process.env src --include=*.ts',
  'grep -rn process.env src --exclude-dir={dist,build}',
  'grep -v -- --exclude={process.env,demo.key}',
  // An option after the first operand: with POSIXLY_CORRECT set the tool takes it for a file name.
  "grep -rn process.env src --include='*.ts' --exclude-dir=node_modules",
  'grep -rn process.env src --include="*.{ts,tsx}" --exclude-dir=dist',
  'rg process.env -tvue src',
  'grep -v process.env -A1-demo-261.key',
  'egrep process.env -n',
  'fgrep process.env src -l',
  'grep process.env src -r',
  // Any redirect: shells differ on where one begins, and a number left over is a word of the search.
  'grep -rn process.env src 2>/dev/null',
  'grep -rn process.env src 2>&1 | tail -5',
  'grep -e process.env -e 2&>/dev/null .env',
  'grep -e process.env -e 12>&1 .env',
  'grep -rn process.env src >/dev/null',
  'grep -rn process.env src 2>&1',
  'grep -rn process.env src >&2',
  'grep -rn process.env src < input.txt',
  // head or tail with a word that is a file, and a redirect into a file.
  'grep process.env README.md | head 1',
  'grep process.env README.md | tail 2',
  'grep process.env README.md | head -n',
  'grep process.env README.md | head -n 5 6',
  'grep process.env README.md | wc -l 1',
  'grep process.env README.md >1',
  'grep process.env README.md > out.txt',
  'grep process.env README.md 2>err',
  'grep process.env README.md >&3',
  // An expansion inside a word, in any spelling.
  'grep process.env "id_ed$[25519]"',
  'grep process.env "demo.p$[12]"',
  'grep process.env id_ed$[25519]',
  'grep process.env "id_ed$((25519))"',
  'grep process.env "id_$X"',
  'grep process.env "id_${X}"',
  'grep process.env "id_`echo rsa`"',
  "grep process.env $'id_rsa'",
  'grep "process.env$X" src',
  // A protected file named after an option whose value is attached.
  'rg process.env -tvue id_rsa',
  'rg process.env -Tvue id_rsa',
  "rg process.env -g'*.vue' credentials.json",
  "rg process.env -g'!cache' .npmrc",
  'rg -tvue process.env id_ed25519',
  'grep -rne process.env id_rsa',
  'grep -A3 process.env server.pem',
  'grep -m1 process.env .netrc',
  'rg process.env -tvue src id_rsa',
  // A filter that names a secret file, or any file that is not source code.
  "grep -rv --include='!*.ke?' process.env src",
  "grep -r --include='!x' process.env src",
  "grep -r --include='*.json' process.env src",
  'grep -r --include=*.{ts,json} process.env src',
  "rg -g '*.json' process.env src",
  "rg -g '*.yml' process.env",
  'rg -t json process.env src',
  'rg --type=yaml process.env src',
  'grep -r process.env . --include=.env',
  "grep -r process.env . --include='?env'",
  "grep -r process.env . --include='*.{env,ts}'",
  "rg -g '.env' process.env",
  "rg -g '.e*' process.env",
  'rg --hidden process.env',
];

// Refused at critical on main: another secret file or rule on the line must not lower that.
const STILL_CRITICAL = [
  'grep process.env .npmrc',
  'grep process.env credentials.json',
  'grep process.env ~/.gitconfig',
  'grep -rn process.env ~/.docker',
  'cd ~/.config/gcloud && grep process.env x',
  'grep process.env src; cat credentials.json',
  'grep process.env src; printenv',
];

for (const [name, mod] of [['protect-secrets', standalone], ['guard-pack copy', bundled]]) {
  describe(`${name}: a search for text that holds .env`, () => {
    for (const command of ALLOWED) {
      it(`allows ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, 'high');
        assert.strictEqual(r.blocked, false, `refused as ${r.pattern && r.pattern.id}: ${command}`);
      });
    }
  });

  describe(`${name}: a line that can reach a real .env`, () => {
    for (const command of REFUSED) {
      it(`refuses ${JSON.stringify(command)}`, () => {
        const r = mod.check('Bash', { command }, 'critical');
        assert.strictEqual(r.blocked, true, `allowed: ${command}`);
      });
    }
  });

  describe(`${name}: a refusal keeps its level`, () => {
    for (const command of STILL_CRITICAL) {
      it(`critical: ${JSON.stringify(command)}`, () => {
        for (const level of ['critical', 'high', 'strict']) {
          assert.strictEqual(mod.check('Bash', { command }, level).pattern?.level, 'critical', `${level}: ${command}`);
        }
      });
    }
    it('strict: a recursive search for a secret word is refused as before', () => {
      const r = mod.check('Bash', { command: 'grep -rn "process.env.API_KEY" src' }, 'strict');
      assert.strictEqual(r.pattern?.level, 'critical');
    });
  });
}
