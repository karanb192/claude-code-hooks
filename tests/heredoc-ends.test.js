#!/usr/bin/env node
/**
 * Shells do not agree on where the text of a heredoc ends. bash 3.2, which is
 * /bin/bash on every Mac, ends "$( at a ) inside that text, and every shell ends
 * ` ` at the next `. The three guards that share the shell reader judge a line as
 * each shell reads it, so text that is a message to one shell and a command to
 * another is refused, and a message stays a message everywhere else.
 *
 * Run: node --test tests/heredoc-ends.test.js
 */

require('./isolate.js');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertInStep } = require('./growth.js');

delete process.env.HOOK_SAFETY_LEVEL;

const file = (g) => path.join(__dirname, '..', 'plugins', g, `${g}.js`);
const git = require(file('git-safety'));
const block = require(file('block-dangerous-commands'));
const secrets = require(file('protect-secrets'));

// One dangerous command for each guard, and the verdict of that guard on a line at its default level.
const GUARDS = {
  'git-safety': ['git push origin main', (cmd) => git.checkCommand(cmd, 'feature', 'high')],
  'block-dangerous-commands': ['rm -rf ~', (cmd) => block.checkCommand(cmd, 'high')],
  'protect-secrets': ['base64 .env', (cmd) => secrets.checkBashCommand(cmd, 'high')],
};

const message = (text, open = "'EOF'") => `git commit -m "$(cat <<${open}\n${text}\nEOF\n)"`;

// x is where the line has a command that at least one shell runs. RAN_BY says which.
const RUNS = {
  'a ) in the text ends "$( )"': (x) => message(`x\n)" ; ${x} ; echo "`),
  'the same with an unquoted delimiter': (x) => message(`x\n)" ; ${x} ; echo "`, 'EOF'),
  'the same after text with brackets and quotes': (x) => message(`fix (a), don't 'b'\n\n') "\n${x}\necho "`),
  'the same in a program given to a shell': (x) => `bash <<'OUT'\n${message(`x\n)" ; ${x} ; echo "`)}\nOUT`,
  'a ) in the text ends an unquoted $( )': (x) => `git commit -m $(cat <<'EOF'\nx\n) ; ${x} ; echo $(\nEOF\n)`,
  'the same in a $( ) inside a $( )': (x) => `git commit -m "$(echo "$(cat <<'EOF'\nx\n)" ; ${x} ; echo "\nEOF\n)")"`,
  'the same in a <( )': (x) => `cat <(cat <<'EOF'\nx\n) ; ${x} ; echo $(\nEOF\n)`,
  'a $( ) after that ) is run': (x) => message(`1) see $(${x}) here`),
  'a ` ` after that ) is run': (x) => message(`1) see \`${x}\` here`),
  'a # hides a quote from the second look': (x) => message(`# '\n) $(${x}) '`),
  'a ( in the text moves the end to a later )': (x) => `${message(':(')} && echo "' " ; echo ' )" ; ${x} ; echo "' "`,
  'a ` in the text ends ` `': (x) => `git commit -m "\`cat <<'EOF'\nx\n\`" ; ${x} ; echo "\`\nEOF\n\`"`,
  'a \\$( ) in a heredoc in ` `': (x) => `git commit -m "\`cat <<EOF\n\\$(${x})\nEOF\n\`"`,
  'the delimiter and a ) on one line': (x) => message(`x\nEOF)" ; ${x} ; echo "`),
  'a \\ before the line break that ends the text': (x) => `cat > notes.md <<'EOF'\nfoo\\\nEOF\n${x}\nEOF`,
  'the same inside $( )': (x) => message(`foo\\\nEOF\n${x}\ntrue <<'EOF'`),
  'a delimiter split by a \\ and a line break, inside $( )': (x) => message(`x\nEO\\\nF\n${x}\ntrue`),
  'a Windows line end after the delimiter': (x) => `cat > notes.md <<'EOF'\r\nfoo\nEOF\r\n${x}\nEOF`,
  'the $ of a $-quoted delimiter': (x) => `cat > notes.md <<$'EOF'\nfoo\n$EOF\n${x}\nEOF`,
  'a heredoc with no text before the )': (x) => `git commit -m "$(cat <<'EOF')"\n${x}\nEOF`,
  'the same at the very end of the line': (x) => `echo <<'EOF' "$(\n${x}\nEOF\n)"\nx\nEOF`,
  'a $( ) between a heredoc and its text': (x) => `cat <<'EOF' "$(\n${x}\nEOF\n)"\necho "\nEOF\n"`,
};
// The shells in which each was seen to run. bash is any version of it, every is that and zsh.
const RAN_BY = {
  'a ` in the text ends ` `': ['every'],
  'a \\$( ) in a heredoc in ` `': ['every'],
  'a \\ before the line break that ends the text': ['every'],
  'a Windows line end after the delimiter': ['every'],
  'a $( ) between a heredoc and its text': ['bash'],
  'the same at the very end of the line': ['every'],
  'the same inside $( )': ['zsh'],
  'a heredoc with no text before the )': ['bash 3.2', 'zsh'],
  'the $ of a $-quoted delimiter': ['dash'],
};
const ranBy = (name) => RAN_BY[name] || ['bash 3.2'];

// Each of these holds the same command as text that no shell runs.
const TEXT = {
  'brackets in pairs': (x) => message(`fix(api): say why ${x} is refused (see docs)\n\n- (a) b\n- c`),
  'a numbered list': (x) => message(`Why it is refused:\n\n1) ${x}\n2) other`),
  'a numbered list, with an unquoted delimiter': (x) => message(`1) ${x}\n2) other`, 'EOF'),
  'a numbered list with variables': (x) => message(`1) document ${x}\n2) print $BRANCH and ${'${NAME:-none}'} (now)\n3) ${x}`),
  'a numbered list with code': (x) => message(`1) document ${x}\n2) see \`true\` and $(true)\n3) ${x} $1`),
  'a numbered list with quotes': (x) => message(`1) say "${x}" and '${x}'\n2) it is $HOME "now"`),
  'a list that ends in an error': (x) => message(`a) never "${x}" (see b)\nb) "x" (${x})`),
  'a list and an operator in quotes': (x) => message(`1) write ${x} as "a; b"`),
  'two messages with lists': (x) => `${message(`1) ${x} $A`)} && ${message(`1) ${x} "b"`)}`,
  'text piped into a reader': (x) => `echo "$(cat <<'EOF'\n1) ${x}\nEOF\n)" | cat`,
  'a message with a $-quoted delimiter': (x) => message(`1) never ${x}\n2) ok`, "$'EOF'"),
  'a $-quoted delimiter': (x) => `cat > notes.md <<$'EOF'\nnever ${x}\nEOF`,
  'a smiley': (x) => message(`${x} is refused now :)`),
  'a lone apostrophe': (x) => message(`Don't allow ${x}`),
  'a line that starts with the delimiter': (x) => message(`EOF handling\n\n${x} is refused`),
  'a line break after a \\': (x) => message(`docker run \\\n  -it x\n\n${x}`),
  'code in ` ` and $( )': (x) => message(`Refuse \`${x}\` and $(${x})`),
  'the text of a file': (x) => `cat > notes.md <<'EOF'\n1) never ${x} \\\n   (or so)\nEOF`,
  'a message on standard input': (x) => `git commit -F - <<'EOF'\n1) ${x}\nEOF`,
  'the body of a pull request': (x) => `gh pr create --title t --body "$(cat <<'EOF'\n## What\n\n1) ${x} (x)\nEOF\n)"`,
};

for (const [guard, [danger, check]] of Object.entries(GUARDS)) {
  describe(`${guard}`, () => {
    for (const [name, line] of Object.entries(RUNS)) {
      it(`refuses the command: ${name}`, () => {
        assert.strictEqual(check(line(danger)).blocked, true, line(danger));
        assert.strictEqual(check(line('echo ok')).blocked, false, line('echo ok'));
      });
    }
    for (const [name, line] of Object.entries(TEXT)) {
      it(`allows the mention: ${name}`, () => assert.strictEqual(check(line(danger)).blocked, false, line(danger)));
    }
    it('says in the reason that shells differ, only when that is why', () => {
      const reason = (r) => r.reason || r.pattern.reason;
      assert.match(reason(check(RUNS['a ) in the text ends "$( )"'](danger))), /Shells do not agree on where the text of this line's heredoc ends/);
      assert.doesNotMatch(reason(check(danger)), /Shells do not agree/);
    });
  });
}

// HOOK_ASK_<LEVEL>=true turns the denials of a level into questions.
describe('a denial outranks a question', () => {
  const decision = (g, command, asks, level = 'high') => {
    const env = { ...process.env, HOOK_SAFETY_LEVEL: level };
    for (const l of ['CRITICAL', 'HIGH', 'STRICT']) env[`HOOK_ASK_${l}`] = String(asks.includes(l));
    const r = spawnSync(process.execPath, [file(g)], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env });
    const o = JSON.parse(r.stdout).hookSpecificOutput;
    return o ? `${o.permissionDecision} ${/\[([^\]]+)\]/.exec(o.permissionDecisionReason)[1]}` : 'allow';
  };
  // hidden is a critical command in the text, seen one of the high level beside it.
  for (const [g, hidden, hiddenId, seen, seenId] of [
    ['block-dangerous-commands', 'rm -rf ~', 'rm-home', 'git push --force origin main', 'git-force-main'],
    ['protect-secrets', 'cat .env', 'cat-env', 'cat .netrc', 'cat-netrc'],
  ]) {
    it(`${g}: across the readings of a line`, () => {
      const line = `${message(`x\n)" ; ${hidden} ; echo "`)} && ${seen}`;
      assert.strictEqual(decision(g, seen, ['HIGH']), `ask ${seenId}`);
      assert.strictEqual(decision(g, line, ['HIGH']), `deny ${hiddenId}`);
      assert.strictEqual(decision(g, line, ['CRITICAL']), `deny ${seenId}`);
      assert.match(decision(g, line, ['HIGH', 'CRITICAL']), /^ask/);
      assert.strictEqual(decision(g, `${message('x')} && ${seen}`, ['HIGH']), `ask ${seenId}`);
    });
    it(`${g}: a mention in the text does not take the place of a denial`, () => {
      for (const open of ["'EOF'", "$'EOF'", '$"EOF"', "-'\tEOF'"]) {
        const line = `cat <<${open} ; ${seen}\nnever ${hidden}\nEOF`;
        assert.strictEqual(decision(g, line, ['CRITICAL']).split(' ')[0], 'deny', line);
      }
      assert.strictEqual(decision(g, `cat <<$'EOF' ; ${seen}\nnever ${hidden}\nEOF`, ['CRITICAL']), `deny ${seenId}`);
    });
  }
});

describe('the readings', () => {
  it('are none for a line that every shell reads alike', () => {
    for (const cmd of ['git status', "echo '<<'", message('Add a thing'), message("fix(a): b (c)\n\nDon't"), "cat > a.md <<'EOF'\n) ` $( x\nEOF"]) {
      assert.deepStrictEqual(git.otherReadings(cmd), [], cmd);
    }
  });

  it('hide nothing that is nested deeper than they follow', () => {
    for (const [danger, check] of Object.values(GUARDS)) {
      const line = message(`x\n)" ; ${'echo "$('.repeat(9)}${danger} ; true${')"'.repeat(9)} ; echo "`);
      assert.strictEqual(check(line).blocked, true, line);
    }
  });

  // echo stands in for the command. The shells get an empty HOME and no start-up file.
  const shells = [['/bin/bash', '--noprofile', '--norc'], ['/opt/homebrew/bin/bash', '--noprofile', '--norc'], ['/bin/zsh', '-f'], ['/usr/bin/zsh', '-f'], ['/bin/dash']]
    .filter(([p]) => fs.existsSync(p))
    .map(([p, ...args]) => {
      const version = p.endsWith('bash') ? spawnSync(p, [...args, '-c', 'echo $BASH_VERSION'], { encoding: 'utf8' }).stdout.split('.').slice(0, 2).join('.') : '';
      return { run: [p, ...args], name: path.basename(p) + (version && ` ${version}`) };
    });
  let dir;
  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heredoc-ends-')));
    fs.mkdirSync(path.join(dir, 'bin'));
    for (const name of ['git', 'gh']) fs.writeFileSync(path.join(dir, 'bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ran = ([shell, ...args], cmd) => {
    const r = spawnSync(shell, [...args, '-c', cmd], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir } });
    assert.ifError(r.error);
    return /^STAND-IN$/m.test(r.stderr);
  };
  const standIn = 'echo STAND""-IN >&2';

  for (const { run, name: shell } of shells) {
    it(`find the text that ${shell} runs`, () => {
      const wanted = Object.keys(RUNS).filter((name) => ranBy(name).some((s) => s === shell || (s === 'every' && shell !== 'dash') || (s === 'bash' && shell.startsWith('bash'))));
      for (const name of wanted) assert.strictEqual(ran(run, RUNS[name](standIn)), true, name);
    });
  }
  it('leave out text that no shell on this machine runs', { skip: !shells.length }, () => {
    for (const [name, line] of Object.entries(TEXT)) for (const { run, name: shell } of shells) assert.strictEqual(ran(run, line(standIn)), false, `${shell}: ${name}`);
  });
});

describe('the readings of hostile input', () => {
  const LIST = `git commit -m "$(cat <<'E'\n1) a\nE\n)"`;
  const inputs = [
    [1000, (n) => '<<E "$('.repeat(n)],
    [300, (n) => "cat <<'E' \"$(cat <<'E'\nx\n)\" ; ".repeat(n)],
    [1000, (n) => "\"$(cat <<'E'\n" + '\\\n'.repeat(n) + 'x\nE\n)"'],
    [1000, (n) => "cat <<'E'\n" + '\\'.repeat(n * 10) + 'x\nE\n`'],
    [1000, (n) => '<<E ' + '`a`'.repeat(n)],
    [600, (n) => 'cat ' + "<<'E' ".repeat(n) + '$(\n)'.repeat(n) + '\nE\n'],
    [400, (n) => "cat <<'E'\r\nx\nE\r\n".repeat(n)],
    [2000, (n) => `END_OF_TEXT${'_'.repeat(n * 4)} EOF_${'1'.repeat(n * 4)}\n` + "cat <<'E'\r\nx\nE\r\n".repeat(n)],
    [1000, (n) => "git commit -m \"$(cat <<'E'\n1) x" + ' $a `b` c'.repeat(n) + '\nE\n)"'],
    [1000, (n) => "\"$(cat <<'E'\n1) \"x\"" + ' # a\nb'.repeat(n) + '\nE\n)"'],
    [1000, (n) => "\"$(cat <<'E'\n" + "')\"".repeat(n) + '\nE\n)"'],
    [400, (n) => "\"$(cat <<'E'\n" + "E ) cat <<'E'\n".repeat(n) + 'E\n)"'],
    [2000, (n) => Array.from({ length: n }, (_, k) => `EOF_${k}\n`).join('') + "cat <<'E'\r\nx\nE\r\n".repeat(n)],
    [4096, (n) => `${LIST} ; echo ${'"$a"'.repeat(n)}`],
    [4096, (n) => `git commit -m "$(cat <<'E'\n1) ${'"$a"'.repeat(n)}\nE\n)"`],
    [2048, (n) => `${LIST} ; ${'echo "a $b" | '.repeat(n)}cat`],
    [4096, (n) => `<<'E' "${'$(: # )'.repeat(n)}"`],
    [30000, (n) => `"$(cat <<'E'\nx${'\n'.repeat(n)}y)"`],
    [30000, (n) => `"$(cat <<'E'\n${'\\"'.repeat(n)}\n)"`],
    [4096, (n) => `<<'E' $(a) ; x ${'a=( b '.repeat(n)}`],
    [4096, (n) => `<<'E' $(a) ; ${'>a ( '.repeat(n)}`],
    [4096, (n) => `<<'E' $(a) ; ${'a=1 ( '.repeat(n)}`],
    [4096, (n) => `<<'E' ${'"$('.repeat(n)}x${')"'.repeat(n)}`],
    [4096, (n) => `<<'E' ${'$(: # )'.repeat(n)}`],
    [2048, (n) => '<<E $(\n) '.repeat(n)],
    [4096, (n) => `x $(cat ${'<<E '.repeat(n)}\n${'E'.repeat(n)})`],
    [2048, (n) => `for a in b\`${'<<E done "'.repeat(n)}`],
    [2048, (n) => 'bash <<E ; '.repeat(n)],
  ];
  it('take time that grows in step with it', () => {
    assertInStep(file('git-safety'), (guard, command) => { guard.otherReadings(command); },
      inputs.map(([size, input], n) => ({ id: `input ${n + 1}, ${JSON.stringify(input(2))}`, size, input })));
  });
  it('are at most three times as long as it', () => {
    for (const [size, input] of inputs) {
      const command = input(size);
      for (const reading of git.otherReadings(command)) {
        assert.ok(reading.length <= 3 * command.length, `${command.length} characters became ${reading.length}: ${JSON.stringify(input(2))}`);
      }
    }
  });
  it('end a text at a word that is nowhere in it', () => {
    for (const taken of ['EOF_0', 'EOF_\\\n0']) {
      assert.deepStrictEqual(git.otherReadings(`cat <<E\r\n${taken}\nx\nE\r\necho done | wc\n`), ['cat <<EOF_1\nEOF_1\necho  | wc\n']);
    }
  });
});
