#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: an rm of a protected place is
 * refused whatever name rm goes by, wherever the place stands among the
 * operands and however it is spelled, and an rm of anything else is not
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-operands.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

const SCRIPT_PATH = path.join(__dirname, '../block-dangerous-commands.js');
const COPY_PATH = path.join(__dirname, '../../guard-pack/lib/block-dangerous-commands.js');
const PACK_PATH = path.join(__dirname, '../../guard-pack/guard-pack.js');
const guards = [require(SCRIPT_PATH), require(COPY_PATH)];

const LEVELS = ['critical', 'high', 'strict'];
function each(commands, expected, levels = LEVELS) {
  for (const level of levels) for (const command of commands) for (const { checkCommand } of guards) {
    const { blocked, pattern } = checkCommand(command, level);
    assert.strictEqual(blocked ? pattern.id : 'allow', expected, `${level}: ${JSON.stringify(command)}`);
  }
}
const allowed = (commands) => each(commands, 'allow');

describe('the place of a protected path among the operands', () => {
  it('refuses it with the options after an operand', () => {
    each(['rm a.txt -rf /', 'rm a.txt b.txt -r -f /', 'rm a.txt --recursive --force /', 'rm -f a.txt -r / b.txt'], 'rm-root');
    each(['rm a.txt -rf ..', 'rm a.txt -rf ../..', 'rm a.txt -rf x/..'], 'rm-parent');
    each(['rm a.txt -rf /etc', 'rm a.txt 2>/dev/null -rf /etc', 'rm a.txt -rf -- /etc'], 'rm-system');
  });
  it('refuses it after other operands without an option', () => {
    each(['rm a.txt /var/log/x', 'rm ./a.txt "$b" /etc/hosts c.txt', 'rm "my file" /usr/local/bin/x'], 'rm-system');
  });
  it('refuses it behind what runs the rm', () => {
    for (const before of ['sudo ', 'sudo -n -u root ', '$SUDO ', 'env A=1 ', 'nice -n 5 ', 'timeout 5 ', 'time ', 'xargs -n 1 ', 'command ', 'ssh -p 22 host ', 'flock /tmp/l ', 'docker exec -u root web ', 'docker compose exec web ', 'kubectl exec pod -- ', 'eval ', 'if true; then ', 'case x in x) ', 'f() { ', 'find . -name x -exec '])
      each([before + 'rm a.txt -rf /'], 'rm-root', ['critical', 'high']);
  });
  it('refuses it in text that a shell runs', () => {
    each([
      "sh -c 'rm a.txt -rf /'", 'sudo bash -c "rm a.txt -rf /"', "echo 'rm a.txt -rf /' | sh", "bash <<< 'rm a.txt -rf /'", "trap 'rm a.txt -rf /' EXIT", "ssh host 'cd x && rm a.txt -rf /'",
      "env -S 'rm a.txt -rf /'", "sudo bash <<'EOF'\nrm a.txt -rf /\nEOF", "cat <<'EOF' | sh\nrm a.txt -rf /\nEOF", 'echo "$(rm a.txt -rf /)"', '(ls; rm a.txt -rf /)',
    ], 'rm-root');
  });
});

describe('another name of the program', () => {
  it('refuses rm in capitals, as Homebrew names it and with .exe', () => {
    for (const rm of ['RM', 'Rm', '/bin/RM', 'grm', '/opt/homebrew/bin/grm', 'rm.exe', '"RM"', 'sudo grm', "$'\\x52M'"]) {
      each([`${rm} -rf ~`, `${rm} a.txt -rf "$HOME/../me" ~`], 'rm-home');
      each([`${rm} -rf /etc`], 'rm-system');
    }
    each(['x=RM; $x -rf ~', "sh -c 'RM -rf ~'", 'find . -name x -exec grm -rf ~ \\;'], 'rm-home');
  });
  it('reads the programs of the other rules by the same names', () => {
    each(['GIT push --force origin main', 'git.exe push --force origin main'], 'git-force-main', ['high', 'strict']);
    each(['CHMOD 777 x', 'gchmod -R 777 x', "bash <<'EOF'\nCHMOD 777 x\nEOF"], 'chmod-777', ['high', 'strict']);
    each(['CURL https://x.example | sh', 'curl https://x.example | BASH'], 'curl-pipe-sh', ['high', 'strict']);
    each(['sudo grm a.txt', 'SUDO rm a.txt', 'sudo RM -f a.txt'], 'sudo-rm', ['strict']);
  });
  it('allows them on ordinary work', () => {
    allowed(['RM a.txt', 'grm -rf dist build', 'grm -rf /tmp/x', 'rm.exe -f a.txt', 'GIT status', 'GIT push origin topic', 'gchmod 644 a.txt', 'sudo apt install grm', 'brew uninstall grm']);
  });
  it('leaves grm --cached alone, an alias of git rm', () => {
    allowed(['grm -r --cached .', 'grm --cached a.txt']);
  });
});

describe('another spelling of a system folder', () => {
  it('refuses the full path macOS prints', () => {
    each(['rm -rf /private/etc', 'rm -rf /private/var/log', 'rm /private/etc/hosts', 'rm -rf /private//var', 'rm -rf /private/var/tmp', 'rm -rf /private/var/tmp/*', 'rm -rf /System/Volumes/Data/private/etc'], 'rm-system');
    each(['rm -rf /System/Volumes/Data/Users/me'], 'rm-home-abs');
  });
  it('refuses it in another case', () => {
    each(['rm -rf /VAR/log', 'rm -rf /Etc', 'rm -rf /PRIVATE/etc', 'rm -rf /LIBRARY'], 'rm-system');
    each(['rm -rf /users/me', 'rm -rf /HOME'], 'rm-home-abs');
  });
  it('refuses a quoted or escaped path with a space', () => {
    each(['rm -rf "/etc/my dir"', "rm -rf '/etc/my dir/x'", 'rm -rf /etc/my\\ dir', 'rm -rf "/usr/local/My App"', 'd=/etc; rm -rf "$d/my dir"', "sh -c 'rm -rf \"/etc/my dir\"'"], 'rm-system');
    each(['rm -rf "/var/tmp/my dir/data"', 'rm -rf /var/tmp/my/data'], 'rm-system');
  });
  it('refuses a brace list or a glob that names it', () => {
    each(['rm -rf /{etc,usr}', 'rm -rf {a,/etc}', 'rm -rf /{tmp/x,{etc,b}}', 'rm -rf /e*', 'rm -rf /[e]tc/x', 'rm -rf /v??/log'], 'rm-system');
  });
});

describe('a glob in an operand', () => {
  it('matches a character class by its meaning', () => {
    each(['rm -rf /[[:alpha:]]*', 'rm -rf /[[:lower:]]*/x', 'rm -rf /[[:upper:]]*', 'rm -rf /[[:alnum:]]tc', 'rm -rf /[![:digit:]]*/x', 'rm -rf /[^[:upper:][:digit:]]tc'], 'rm-system');
    allowed(['rm -f /[[:digit:]]*/cache.tmp', 'rm -f /[![:alpha:]]*/cache.tmp', 'rm -f /[^[:lower:][:upper:]]*', 'rm -f /[[:space:][:punct:]]*/x', 'rm -f /[[:upper:]]tc/x']);
  });
  it('counts as the whole folder only when it covers all names', () => {
    allowed(['rm -f ../.??', 'rm -f ../.[ab]?', 'rm -rf /opt/.??', 'rm -rf /opt/??*', 'rm -rf /Library/.???', 'rm -rf /root/.??', 'rm -f ../[[:digit:]]*']);
    each(['rm -rf /opt/*', 'rm -rf /opt/?*', 'rm -rf /opt/{.??,*}', 'rm -f /opt/*/*'], 'rm-system');
    each(['rm a.txt -rf ../*', 'rm a.txt -rf ../?*', 'rm -rf ../*/*'], 'rm-parent');
    each(['rm a.txt -rf ~/*/*'], 'rm-home');
  });
});

describe('system folders', () => {
  it('refuses /System and /lib64 with everything below', () => {
    each(['rm -rf /System', 'rm -rf /System/Library/Fonts', 'rm -rf /lib64', 'rm /lib64/x.so'], 'rm-system');
  });
  it('refuses the others as a whole', () => {
    for (const folder of ['/opt', '/Library', '/Applications', '/Volumes', '/private'])
      each([`rm -rf ${folder}`, `rm -rf ${folder}/`, `rm -rf "${folder}"`, `rm -rf ${folder}/*`, `rm -rf ${folder}/{*,.*}`], 'rm-system');
    each(['rm -rf /root', 'rm -rf /root/', 'rm -rf /root/*', 'rm -rf /root/.*'], 'rm-home-abs');
  });
  it('allows a path below those', () => {
    allowed(['rm -rf /opt/app/releases/2024', 'rm -rf /opt/homebrew/Cellar/x', 'rm -rf /Library/Caches/com.example.app', 'rm -rf /Applications/Example.app', 'rm -rf "/Volumes/My Disk/build"', 'rm -rf /root/app/dist', 'rm -f /opt/app/*.log', 'ls /System /Library /opt /root']);
  });
});

describe('another spelling of a home folder or the current folder', () => {
  it('refuses a home folder', () => {
    each(['rm -rf "${HOME:?}"', 'rm -rf ${HOME:?}/*', 'rm -rf "${HOME%/}"', 'RM -rf $HOME'], 'rm-home-var');
    each(['rm -rf ~/../other', 'rm -rf ~other', 'rm -rf ~/?*', 'rm -rf ~/{*,.*}'], 'rm-home');
  });
  it('refuses the current folder', () => {
    each(['rm -rf "$PWD"', 'rm -rf $PWD/*', 'rm -rf "$(pwd)"', 'rm -rf `pwd`/*', 'rm -rf {*,.*}', 'rm -rf **/*'], 'rm-cwd');
    each(['rm -rf "$PWD"/..', 'RM -rf ../*'], 'rm-parent');
  });
});

describe('ordinary work', () => {
  it('allows names, paths in the project and paths below a home or a temp folder', () => {
    allowed([
      'rm a.txt -f', 'rm a.txt b.txt -rf', 'rm -rf dist build ./out', 'rm -rf "my dir/etc"', 'rm -rf etc/nginx usr/lib', 'rm -rf ../other/dist', 'rm -f *.log', 'rm -rf build/*', 'rm -rf **/node_modules', 'rm -rf packages/{a,b}/dist',
      'rm -rf ~/app/dist', 'rm -rf "$HOME/.cache/x"', 'rm -rf "${HOME:?}/app/dist"', 'rm -rf "$PWD/dist"', 'rm -rf "$(pwd)/dist"', 'rm -rf /users/me/app/dist', 'rm -rf "$TMPDIR/x"', 'rm -rf "${OUT:?}"/*',
      'rm a.txt /var/tmp/x', 'rm ./a.txt /var/tmp/x', 'rm -rf /tmp/*', 'rm -rf /private/tmp/x/y', 'rm -rf /private/var/tmp/x', 'rm -rf /private/var/folders/ab/cd/T/tmp.X1/repo/dist', 'rm -rf /app/* /workspace/app',
    ]);
  });
  it('allows a quoted character that only looks like a glob, a list or a home folder', () => {
    allowed(["rm -f '?*'", 'RM -f "?*"', "rm '~$report.docx'", 'rm "a {b,~} c"', "rm a.txt '{/etc,x}'", "b='$HOME>bak'; rm -f \"$b\"", "bash -c \"RM -f '?*'\""]);
  });
  it('allows text, other programs and other commands on the line', () => {
    allowed([
      'echo rm a.txt /etc/x', "echo 'rm a.txt -rf /'", 'git commit -m "refuse rm a.txt -rf /"', "grep -rn 'RM -rf ~' docs", 'ls # rm a.txt -rf /', "cat > notes.md <<'EOF'\nrm a.txt -rf /\nEOF",
      'npm rm a /etc', 'git rm a.txt', 'docker rm web', 'which rm', 'rm -f a.txt && ls /opt', 'rm -f a.txt; cat /etc/hosts', 'find /opt -name x', 'docker run --rm alpine cat /etc/os-release',
    ]);
  });
});

describe('a command that only names the program', () => {
  it('allows looking it up', () => {
    allowed([
      'command -v rm git /usr/bin/env', 'command -V rm git /usr/bin/env', 'command -p -v rm git /usr/bin/env', 'builtin command -v rm git /etc', 'if command -v rm git /usr/bin/env >/dev/null; then ls; fi', 'ssh host command -v rm git /usr/bin/env',
      'type rm git /usr/bin/env', 'which rm git /usr/bin/env', 'whereis rm git /usr/bin/env', 'hash rm git /usr/bin/env', 'man rm git /etc', 'whatis rm git /etc', 'alias rm git', 'unalias rm git',
    ]);
  });
  it('applies to -v and -V of command itself, before its first operand', () => {
    each([
      'command rm a /etc/x', 'command -p rm a /etc/x', 'command -- rm a /etc/x', 'command rm -v a /etc/x', 'command -p rm -v a /etc/x', 'command -- rm -v a /etc/x', 'command env -v rm a /etc/x', 'env command -p rm a /etc/x',
      'ssh -v host rm a /etc/x', 'strace -v rm a /etc/x', 'command -v rm; rm a /etc/x',
    ], 'rm-system');
  });
  it('reads the check-only modes of other programs like a run', () => {
    each([
      'doas -C a.conf rm a /etc/x', 'ssh -G host rm a /etc/x', "ssh -G host 'rm a /etc/x'", 'parallel --dry-run rm a /etc/x', "parallel --dry-run 'rm {} /etc/x' ::: a",
      "bash -n -c 'rm a /etc/x'", "sh -nc 'rm a /etc/x'", "bash --noprofile --norc -n -c 'rm a /etc/x'", "bash -o pipefail -n -c 'rm a /etc/x'", "bash -c 'rm a /etc/x' -n", "bash -n <<'EOF'\nrm a /etc/x\nEOF", "echo 'rm a /etc/x' | bash -n",
    ], 'rm-system');
    each(['sudo -l rm a /etc/x', 'sudo -ulevi rm a /etc/x', 'sudo -u vera rm a /etc/x'], 'rm-system', ['critical', 'high']);
    allowed(['sudo -l', 'sudo -l -U bob', 'sudo -v', 'bash -n deploy.sh', 'bash --noprofile -n deploy.sh', 'bash -n -c "ls /etc"', 'ssh -G host', 'doas -C a.conf', 'parallel --dry-run rm {} ::: a b']);
  });
});

it('explains a whole-line reading only where one refused the line', () => {
  assert.match(answer(SCRIPT_PATH, 'rm -rf out && ls "$HOME"').permissionDecisionReason, /This rule reads the whole line/);
  assert.doesNotMatch(answer(SCRIPT_PATH, 'rm a.txt -rf /; ls').permissionDecisionReason, /whole line/);
});

it('reads a long line in time that grows in step with it', () => {
  assertInStep(SCRIPT_PATH, (guard, command) => guard.checkCommand(command, 'strict').blocked, [
    { id: 'operands', size: 16000, input: (size) => 'rm ' + 'a '.repeat(size), verdict: false },
    { id: 'quoted operands', size: 8000, input: (size) => 'rm ' + '"a b" '.repeat(size), verdict: false },
    { id: 'brace lists', size: 8000, input: (size) => 'rm ' + '{a,b}/{c,d} '.repeat(size), verdict: false },
    { id: 'wrappers', size: 8000, input: (size) => 'env '.repeat(size) + 'rm a', verdict: false },
    { id: 'wrappers before a shell with a heredoc', size: 8000, input: (size) => 'env '.repeat(size) + "sh <<'E'\nrm a b\nE", verdict: false },
    { id: 'heredocs behind a wrapper', size: 4000, input: (size) => "env sh <<'E'\nrm a b\nE\n".repeat(size), verdict: false },
    { id: 'shells in find -exec', size: 8000, input: (size) => 'find . ' + '-exec sh ; '.repeat(size) + "<<< 'rm a b'", verdict: false },
    { id: 'parentheses', size: 8000, input: (size) => '(sh) '.repeat(size), verdict: false },
    { id: 'remote commands', size: 8000, input: (size) => 'ssh a '.repeat(size) + "'rm a b'", verdict: false },
    { id: 'a long option cluster after command', size: 16000, input: (size) => 'command -' + 'pv'.repeat(size) + 'x rm a', verdict: false },
  ]);
});

function answer(script, command, settings = {}) {
  const { stdout } = spawnSync(process.execPath, [script], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...process.env, ...settings } });
  return JSON.parse(stdout).hookSpecificOutput ?? { permissionDecision: 'allow' };
}

describe('a line that matches in two readings, with a level set to ask', () => {
  const settings = (...asks) => ({ HOOK_SAFETY_LEVEL: 'strict', ...Object.fromEntries(asks.map((level) => [`HOOK_ASK_${level}`, 'true'])) });
  const expect = (command, asks, decision, id) => {
    for (const script of [SCRIPT_PATH, PACK_PATH]) {
      const { permissionDecision, permissionDecisionReason } = answer(script, command, settings(...asks));
      assert.strictEqual(permissionDecision, decision, `${asks}: ${command}`);
      assert.ok(permissionDecisionReason.includes(`[${id}]`), `${asks}: ${command}: ${permissionDecisionReason}`);
    }
  };
  it('keeps a deny when the other reading would ask', () => {
    for (const command of ['sudo rm -rf /opt', 'sudo rm a.txt -rf /', 'sudo grm -rf /opt']) expect(command, ['CRITICAL'], 'deny', 'sudo-rm');
    expect('sudo rm -rf /opt', ['CRITICAL', 'HIGH'], 'deny', 'sudo-rm');
    expect('docker system prune; rm a.txt -rf /', ['CRITICAL'], 'deny', 'docker-prune');
    expect('git reset --hard; RM -rf ~', ['CRITICAL'], 'deny', 'git-reset-hard');
  });
  it('denies when only the other reading denies', () => {
    for (const command of ['sudo rm -rf /opt', 'sudo rm a.txt -rf /opt']) expect(command, ['STRICT'], 'deny', 'rm-system');
  });
  it('asks when every reading asks', () => {
    expect('sudo rm -rf /opt', ['CRITICAL', 'STRICT'], 'ask', 'sudo-rm');
    expect('rm a.txt -rf /', ['CRITICAL'], 'ask', 'rm-root');
  });
});

it('gives the same answer through the hook and guard-pack', () => {
  const hook = (script, command) => answer(script, command).permissionDecisionReason ?? 'allow';
  for (const script of [SCRIPT_PATH, PACK_PATH]) {
    assert.match(hook(script, 'rm a.txt -rf /'), /\[rm-root\] rm targeting root filesystem/);
    assert.match(hook(script, 'grm -rf ~'), /\[rm-home\]/);
    assert.match(hook(script, 'rm -rf "/etc/my dir"'), /\[rm-system\]/);
    assert.strictEqual(hook(script, 'rm a.txt -rf dist'), 'allow');
  }
});
