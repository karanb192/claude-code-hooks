#!/usr/bin/env node
/**
 * Regression tests for config-guard.js: what may follow a protected path
 *
 * The verdict on a delete, a move or a write does not depend on the character
 * after the path, and a line that only reads the path keeps passing.
 *
 * Run: node --test plugins/config-guard/tests/regression-path-end.test.js
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { assertInStep } = require('../../../tests/growth.js');

delete process.env.HOOK_SAFETY_LEVEL;
delete process.env.CLAUDE_CONFIG_DIR;

const SCRIPT_PATH = path.join(__dirname, '..', 'config-guard.js');
const { checkBashCommand } = require(SCRIPT_PATH);
const ALL = ['critical', 'high', 'strict'];

function blocked(cmd, id, levels = ALL) {
  for (const level of ALL) {
    const r = checkBashCommand(cmd, level);
    assert.strictEqual(r.blocked ? r.id : 'allowed', levels.includes(level) ? id : 'allowed', `${level}: ${cmd}`);
  }
}
function allowed(cmd) {
  for (const level of ALL) {
    const r = checkBashCommand(cmd, level);
    assert.strictEqual(r.blocked, false, `${level}: refused by '${r.id}': ${cmd}`);
  }
}

describe('Regression: the hooks folder, whatever follows the path', () => {
  const CHANGES = ['rm -rf .claude/hooks', 'git rm -r .claude/hooks', 'mv /tmp/x .claude/hooks', 'mv -t /tmp .claude/hooks', 'cp -r /tmp/x .claude/hooks',
    'rsync -a --delete /tmp/x/ ~/.claude/hooks', 'ln -sfn /tmp/x ./.claude/hooks', 'echo x > .claude/hooks', 'echo x | tee "$HOME"/.claude/hooks'];

  for (const end of ['; ls', ';ls', '&&ls', '||ls', '|cat', '&', '>/dev/null', '</dev/null', '\\\n;ls', '*', '*;ls', '$X', '${X};ls', '$(true)', '`true`', '{,.bak}'])
    it(`refuses a change followed by ${JSON.stringify(end)}`, () => { for (const c of CHANGES) blocked(c + end, 'hook-script'); });

  for (const [open, close] of [['(', ')'], ['(', ');ls'], ['{ ', ';}'], ['if true;then ', ';fi'], ['ls;', ';ls'], ['echo "$(', ')"'], ['echo `', '`'], ['cat <(', ')'], ['f(){ ', ';};f'],
    ["sh -c '", ";ls'"], ["find . -exec sh -c '", ";ls' \\;"], ["eval '", ";ls'"], ["trap '", ";ls' EXIT"], ["bash <<'E'\n", ';ls\nE'], ["echo '", ";ls'|sh"], ["cat <<'E' | sh\n", ';ls\nE'], ['cat <<E\n$(', ')\nE'], ["echo '", ";ls'>x.sh;sh x.sh"]])
    it(`refuses a change inside ${JSON.stringify(open + '...' + close)}`, () => { for (const c of CHANGES) blocked(open + c + close, 'hook-script'); });

  for (const c of [
    'echo .claude/hooks|xargs rm -rf', 'find .claude/hooks|sort|xargs rm -f', '(echo .claude/hooks)|xargs rm -rf', 'echo .claude/hooks|while read d;do rm -rf "$d";done',
    'D=.claude/hooks;rm -rf "$D"', 'export D=.claude/hooks&&rm -rf "${D}"', 'D=$(echo .claude/hooks);rm -rf $D', 'for d in a .claude/hooks;do rm -rf "$d";done', 'set -- .claude/hooks;rm -rf "$@"',
    'rm -rf $(echo .claude/hooks)', 'rm -rf ${D:-.claude/hooks}', 'echo .claude/hooks>l;xargs rm -rf<l', 'xargs rm -rf < <(echo .claude/hooks)', '{ cd .claude/hooks;rm -rf *;}', 'rm -rf {.claude/hooks,x}', 'rm -rf .claude/{rules,hooks}',
    'cd .claude&&rm -rf hooks>/dev/null', 'cd .claude;rm -rf hooks*',
    'cd .claude;rm -rf {hooks,x};ls', 'D=.claude/hooks;cd "$D"&&rm -rf *', 'set -- a b .claude/hooks;rm -rf $3', 'mapfile -t A < <(echo .claude/hooks);rm -rf ${A[0]}', 'while read d;do rm -rf $d;done < <(echo .claude/hooks)',
    'echo ${x:-$(rm -rf .claude/hooks)}', "bash -c -- 'rm -rf .claude/hooks;ls'", "echo 'rm -rf .claude/hooks;'>r.sh;chmod +x r.sh;./r.sh", "printf 'rm -rf %s;' .claude/hooks|sh", 'function f { rm -rf $1;};f .claude/hooks;ls',
    `python3 -c "import os;os.system('rm -rf .claude/hooks;ls')"`, "rm -rf .claude/hooks;echo 'unclosed",
  ]) it(`refuses a change the path reaches another way: ${JSON.stringify(c)}`, () => blocked(c, 'hook-script'));
});

describe('Regression: the other protected paths, whatever follows them', () => {
  for (const [target, id, levels] of [
    ['.claude', 'claude-dir', ALL], ['~/.claude/plugins', 'claude-plugins', ALL], ['~/.codex', 'codex-config', ALL], ['.claude/subagent-spawn-cap', 'spawn-cap-state', ALL],
    ['.claude-plugin', 'plugin-manifest', ['high', 'strict']], ['.codex-plugin', 'codex-plugin-manifest', ['high', 'strict']],
    ['.claude/rules', 'rules-dir', ['strict']], ['.claude/agents', 'rules-dir', ['strict']], ['AGENTS.md', 'agents-md', ['strict']],
  ]) it(`refuses deleting ${target} at its own level`, () => {
    for (const end of [';ls', '&&ls', '|cat', '>/dev/null', '*']) blocked(`rm -rf ${target}${end}`, id, levels);
    blocked(`(rm -rf ${target})`, id, levels);
  });
});

describe('Regression: lines that leave the hooks folder alone pass', () => {
  for (const c of [
    'ls .claude/hooks; rm -rf dist', 'ls .claude/hooks&&rm -rf dist', '(ls .claude/hooks); mv a b', 'test -d .claude/hooks||mkdir -p build; touch done.txt', 'node --check .claude/hooks; rm x.log',
    'git add .claude/hooks; git rm old.txt', 'ls .claude/hooks|tee list.txt', 'ls .claude/hooks>list.txt; cat list.txt; rm list.txt', 'echo "$(ls .claude/hooks)"; rm -rf dist',
    'D=.claude/hooks; ls "$D"; rm -rf dist', 'for f in .claude/hooks; do ls "$f"; done; rm x.log', 'docker run --rm img ls .claude/hooks; ls', 'sh -c "ls .claude/hooks; rm -rf dist"',
  ]) it(`a read beside a change elsewhere: ${JSON.stringify(c)}`, () => allowed(c));

  for (const c of [
    'grep -rn rm .claude/hooks; ls', 'grep -rn "install" .claude/hooks|head -5', 'git log --grep install -- .claude/hooks; ls', 'echo "rm is refused in (.claude/hooks)"', 'echo "rm -rf .claude/hooks; ls"',
    'git commit -m "rm (.claude/hooks); docs" && git push', "cd /repo && git commit -m \"$(cat <<'EOF'\ninstall (.claude/hooks) and rm;\nEOF\n)\" && git push", "cat > notes.md <<'EOF'\nrm (.claude/hooks);\nEOF\nwc -l notes.md",
    'ls # rm -rf .claude/hooks;', "sed -i 's|.claude/hooks|.config/hooks|' docs.txt", "perl -pi -e 's|.claude/hooks|x|' docs.txt",
  ]) it(`the words as text or a search term: ${JSON.stringify(c)}`, () => allowed(c));

  for (const name of ['.bak', '-old', '_old', '2', 's', '.bak*', '*.bak', '{.bak,.old}', '?', '$X.bak', '2>/dev/null'])
    it(`another name: .claude/hooks${name}`, () => { for (const end of ['', ';ls', '&&ls', '|cat']) allowed(`rm -rf .claude/hooks${name}${end}`); });
});

describe('Regression: a positional parameter stands for every argument before it', () => {
  for (const c of [
    'set -- x .claude/hooks;rm -rf "$2"', 'set -- x .claude/hooks;rm -rf "$1"', 'set -- x .claude/hooks;shift;rm -rf "$1"', 'set -- .claude/hooks;shift 5;rm -rf "$1"', 'set -- .claude/hooks;shift 5;rm -rf "$@"', 'set -- x .claude/hooks;rm -rf "${@:2}"',
    'set -- x .claude/hooks;while [ $# -gt 0 ];do rm -rf "$1";shift;done', 'set -- x .claude/hooks;for d;do rm -rf "$d";done', 'set -- a b c d e f g h i .claude/hooks;rm -rf "${10}"', 'set -- $X .claude/hooks;rm -rf $1', 'set -- {a,.claude/hooks};rm -rf $2',
  ]) it(`refuses ${JSON.stringify(c)}`, () => blocked(c, 'hook-script'));
  it('allows a change when no argument is a protected path', () => { for (const c of ['set -- a b; ls .claude/hooks; rm "$1"', 'set -euo pipefail; ls .claude/hooks; rm x']) allowed(c); });
});

describe('Regression: an expansion after the path can be empty', () => {
  for (const e of ['$X', '$$', '$?', '$@', '$RANDOM', '$PWD', '${PWD}', '${X:-}', '${X:+.bak}', '${X%%.*}', '$(cat x)', '$(pwd)', '$(date +%s >/dev/null)', '$(date +%s 2>&1 >x)', '`date +%s >x`', '@(|x)', '?(x)', '{$X,.bak}'])
    it(`refuses ${e}`, () => blocked(`rm -rf .claude/hooks${e};ls`, 'hook-script'));
  it('allows literal text after it', () => { for (const e of ['$X.bak', '.$$', '-$(date +%s)', '${X:-.bak}']) allowed(`rm -rf .claude/hooks${e};ls`); });
});

describe('Regression: a search over the hooks folder, whatever it looks for', () => {
  for (const pipeline of [
    (text) => `git ls-files -z .claude/hooks|xargs -0 grep -n -- "${text}"`, (text) => `git ls-files .claude/hooks|xargs -n1 grep -l "${text}"|head`, (text) => `find .claude/hooks|xargs -I{} grep -Hn "${text}" {}`,
    (text) => `git diff -- .claude/hooks|grep "${text}"`, (text) => `git log -p -- .claude/hooks|grep -n "${text}"`, (text) => `cat .claude/hooks|grep "${text}"|wc -l`, (text) => `grep -rn "${text}" .claude/hooks|sort`,
    (text) => `git diff -- .claude/hooks|sed -n "/${text} /p"`, (text) => `git diff -- .claude/hooks|awk '/${text}/{print $1}'`, (text) => `sudo grep -rn "${text}" .claude/hooks;ls`, (text) => `git ls-files .claude-plugin|xargs grep "${text}"`,
  ]) it(`allows ${pipeline('TEXT')}`, () => { for (const text of ['rm -rf', 'mv', 'cp', 'install', 'touch', 'TODO']) allowed(pipeline(text)); });

  for (const c of [
    'git ls-files -z .claude/hooks|xargs -0 rm -rf', 'git ls-files -z .claude/hooks|xargs -0 -n 1 rm', 'find .claude/hooks|xargs -I{} mv {} /tmp', 'git ls-files .claude/hooks|xargs env rm', 'git ls-files .claude/hooks|xargs -J cat rm -rf cat',
    'git ls-files .claude/hooks|xargs grep -l TODO|xargs rm', `git ls-files .claude/hooks|xargs sh -c 'rm -rf "$@"' _`, `find .claude/hooks|xargs -I{} bash -c 'grep TODO {};rm {}'`, 'env -S "rm -rf" cat .claude/hooks;ls',
    `git ls-files .claude/hooks|xargs sed -i 's/rm/x/'`, `ls .claude/hooks|sed 's/^/rm -rf /'|sh`, `ls .claude/hooks|sed 's/^/rm -rf /e'`, `sed '/rm/w .claude/hooks' x;ls`, `ls .claude/hooks|awk '{system("rm -rf " $0)}'`, `ls .claude/hooks|awk '{print "rm " $0 | "sh"}'`,
    'find .claude/hooks* -delete', 'find .claude/hooks|xargs -I{} find {} -exec rm {} +', 'find {.claude/hooks,x} -{delete,print};ls',
  ]) it(`refuses ${JSON.stringify(c)}`, () => blocked(c, 'hook-script'));
});

describe('Regression: ask mode, whatever follows the path', () => {
  const decision = (command, asks) => {
    const env = { ...process.env, HOOK_SAFETY_LEVEL: 'strict' };
    for (const level of asks) env[`HOOK_ASK_${level.toUpperCase()}`] = 'true';
    const r = spawnSync(process.execPath, [SCRIPT_PATH], { env, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }) });
    assert.ifError(r.error);
    return JSON.parse(r.stdout).hookSpecificOutput?.permissionDecision ?? 'allow';
  };

  it('asks or denies by the level of the path', () => {
    assert.strictEqual(decision('rm -rf .claude/hooks; ls', []), 'deny');
    assert.strictEqual(decision('rm -rf .claude/hooks; ls', ['critical']), 'ask');
    assert.strictEqual(decision('rm -rf .claude/hooks; ls', ['high', 'strict']), 'deny');
    assert.strictEqual(decision('(rm -rf .claude-plugin)', ['high']), 'ask');
  });

  it('denies the line when one of its commands is denied and another asks', () => {
    for (const line of ['rm -rf .claude-plugin;rm -rf .claude/hooks;ls', 'rm -rf .claude/hooks;rm -rf .claude-plugin;ls', 'rm -rf .claude-plugin ; rm -rf .claude/hooks;ls', 'rm -rf .claude/rules;(rm -rf .claude/hooks)'])
      assert.strictEqual(decision(line, ['high', 'strict']), 'deny', line);
  });

  it('decides the same for commands on lines of their own, in either order', () => {
    for (const [a, b] of [['.mcp.json', 'AGENTS.md'], ['AGENTS.md', '.mcp.json']])
      for (const between of ['\n', ' \n', '\r\n', ' && ', '; ']) for (const asks of [['high'], ['strict']])
        assert.strictEqual(decision(`touch ${a}${between}touch ${b}`, asks), 'deny', JSON.stringify([a, between, b, asks]));
    assert.strictEqual(decision('touch .mcp.json\ntouch AGENTS.md', ['high', 'strict']), 'ask');
  });
});

it('judges long lines in time that grows in step with them', () => {
  assertInStep(SCRIPT_PATH, (guard, command) => { guard.checkBashCommand(command); }, [
    { id: 'commands', size: 8000, input: (size) => 'rm x;'.repeat(size) },
    { id: 'pipes', size: 8000, input: (size) => 'ls .claude/hooks' + '|xargs echo'.repeat(size) },
    { id: 'groups', size: 8000, input: (size) => '{ ' + '(ls a)|x;'.repeat(size) + '}' },
    { id: 'files', size: 8000, input: (size) => 'ls a>f;' + 'x f;'.repeat(size) },
    { id: 'brace lists', size: 8000, input: (size) => 'rm ' + 'a{b,c}'.repeat(size) },
    { id: 'open brace', size: 64000, input: (size) => 'rm a{' + ','.repeat(size) },
    { id: 'expansions', size: 32000, input: (size) => 'rm a' + '$a'.repeat(size) + '.b' },
    { id: 'quoted dollars', size: 32000, input: (size) => 'rm "' + 'a$'.repeat(size) + '"' },
    { id: 'arguments', size: 8000, input: (size) => 'set -- ' + 'a '.repeat(size) + ';' + 'echo $@ $1;shift;'.repeat(size) },
    { id: 'xargs options', size: 8000, input: (size) => 'ls .claude/hooks|xargs ' + '-0 '.repeat(size) + 'grep rm' },
    { id: 'sed script', size: 32000, input: (size) => 'ls .claude/hooks|sed \'s/' + 'a\\/'.repeat(size) + 'x\'' },
    { id: 'quotes in a word', size: 16000, input: (size) => 'ls .claude/hooks|sed {' + 'a"b"'.repeat(size) },
    { id: 'substitutions', size: 8000, input: (size) => 'rm ' + '$(ls a) '.repeat(size) },
  ]);
});
