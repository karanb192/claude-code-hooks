/**
 * echo and printf of a variable whose name only contains a secret word: allowed when the whole line is one
 * print and every expansion on it is an ordinary name or ${NAME:+word}. Any other line is refused as before. The allowed lines are also run, with
 * made-up values, to check what they print.
 */
require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '../protect-secrets.js');
const PACK = path.join(__dirname, '../../guard-pack/guard-pack.js');
const GUARDS = { 'protect-secrets': require(SCRIPT), 'guard-pack': require('../../guard-pack/lib/protect-secrets.js') };
const S = String.raw;

// [line, what it prints when ordinary names hold "plain" and every secret name holds MARK]
const MARK = '7319042';
const ALLOWED = [
  ['echo "$AUTHOR"', 'plain\n'],
  ['echo "tokens: $TOKENS_USED"', 'tokens: plain\n'],
  ['echo "$monkey"', 'plain\n'],
  [S`printf '%s\n' "$AUTHOR"`, 'plain\n'],
  ['echo "API key set: ${API_KEY:+yes}"', 'API key set: yes\n'],
  ['echo $AUTHOR ${KEYWORDS} "$KEYBOARD"', 'plain plain plain\n'],
  ['echo -n "$GIT_AUTHOR_NAME: $MONKEY_COUNT, $MAX_TOKENS"', 'plain: plain, plain'],
  ['echo "${AUTHOR:-nobody}" by-"$author"', 'plain by-plain\n'],
  ['echo ${API_KEY+set} "${GITHUB_TOKEN:+also set}"', 'set also set\n'],
  [S`printf "%s has 100%% of %s\n" 'x y' "$TOKENS_USED"`, 'x y has 100% of plain\n'],
];

const ECHO = 'echo-secret-var';
const PRINTF = 'printf-secret-var';
const REFUSED = [
  // the lines that must stay refused
  ['echo "$GITHUB_TOKEN"', ECHO],
  ['echo "$APIKEY"', ECHO],
  ['echo "${API_KEY:-none}"', ECHO],
  [`printf '%s' "$API_KEY"`, PRINTF],
  // a secret word is a whole part of the name, in any case, and nothing on the line shows what it holds
  ...['key', 'KEY', 'CACHE_KEY', 'token', 'AUTH_HEADER', 'TOKEN_ENDPOINT', 'KEY_NAME', 'PRIVATE_NOTE', 'AUTHOR_TOKEN', 'AUTHOR_PASS', 'TOKENS_USED_KEY'].map(n => [`echo "$${n}"`, ECHO]),
  [S`printf '%s\n' "$key"`, PRINTF],
  ['echo "$CACHE_KEY" | sha256sum', ECHO],
  // a secret word joined to another word, and names that are not only ordinary words
  ...['GITHUBTOKEN', 'MYSECRET', 'apiKey', 'authToken', 'AUTHORKEY', 'monKey', 'TOKENS', 'GITHUB_TOKENS', 'INPUT_TOKENS', 'API_KEYS', 'AUTHOR_CREDS', 'AUTHOR_JWT', 'AUTHOR2', '_AUTHOR', 'AUTHOR_'].map(n => [`echo "$${n}"`, ECHO]),
  // an ordinary name beside one that is not
  ['echo "$AUTHOR $API_KEY"', ECHO],
  ['echo "$AUTHOR" "${API_KEY}"', ECHO],
  ['echo "$AUTHOR $HOME"', ECHO],
  // the word after :+ is expanded too, and its sibling forms print the value
  ...['${API_KEY:+$API_KEY}', '${API_KEY:+${API_KEY}}', '${API_KEY:+x $CACHE_KEY}', '${API_KEY:+$(echo $API_KEY)}', '${API_KEY:+`echo $API_KEY`}', '${API_KEY:+"$API_KEY"}', '${API_KEY:+}',
    '${API_KEY-none}', '${API_KEY:=none}', '${API_KEY:?none}', '${API_KEY:0:4}', '${API_KEY%x}', '${API_KEY/a/b}', '${API_KEY[0]}', '${API_KEY[0]:+yes}', '${AUTHOR:-$API_KEY}', '${AUTHOR:-${API_KEY}}', '${AUTHOR:=x}', '${AUTHOR%x}', '${AUTHOR[0]}',
  ].map(e => [`echo "${e}"`, ECHO]),
  // forms that zsh reads as more than the name
  ['echo "$AUTHOR[1]"', ECHO],
  ['echo "$AUTHOR:h"', ECHO],
  // a format that is not quoted plain text and %s
  [S`printf '%d\n' "$AUTHOR"`, PRINTF],
  [`printf '%*s' "$AUTHOR" x`, PRINTF],
  ['printf "$AUTHOR"', PRINTF],
  ['printf "$AUTHOR %s" x', PRINTF],
  ['printf %s "$AUTHOR"', PRINTF],
  [`printf -v out '%s' "$AUTHOR"`, PRINTF],
  // the value may come from another command on the line
  ['AUTHOR=$CACHE; echo "$AUTHOR"', ECHO],
  ['AUTHOR=x echo "$AUTHOR"', ECHO],
  ['read -r AUTHOR && echo "$AUTHOR"', ECHO],
  ['source a.sh; echo "$AUTHOR"', ECHO],
  ['git log -1; echo "$AUTHOR"', ECHO],
  ['ls\necho "$AUTHOR"', ECHO],
  ['echo "$AUTHOR"; ls', ECHO],
  ['echo "$AUTHOR" && ls', ECHO],
  ['echo "$AUTHOR" &', ECHO],
  // the output goes somewhere, or another program reads the line
  ['echo "$AUTHOR" | sh', ECHO],
  ['echo "$AUTHOR" > out.txt', ECHO],
  ['echo "$AUTHOR" > "$API_KEY"', ECHO],
  ['echo "$AUTHOR" <<< x', ECHO],
  ['eval echo "$AUTHOR"', ECHO],
  ['env echo "$AUTHOR"', ECHO],
  [`sh -c 'echo "$AUTHOR"'`, ECHO],
  ['(echo "$AUTHOR")', ECHO],
  ['{ echo "$AUTHOR"; }', ECHO],
  ['echo "$(echo $AUTHOR)"', ECHO],
  ['echo "$AUTHOR" *', ECHO],
  ['echo "$AUTHOR" ~', ECHO],
  ['echo "$AUTHOR" # note', ECHO],
  [`echo "$AUTHOR ${'x'.repeat(4096)}"`, ECHO],
  // another rule wants the line
  ['echo xargs cat "$AUTHOR"', ECHO],
  // a loop: what its variable holds also depends on how the shell declared it earlier
  ['for key in API_KEY; do echo "$key"; done', ECHO],
  [`for key in API_KEY; do printf '%s' "$key"; done`, PRINTF],
  ['for key in a b; do echo "$key"; done', ECHO],
  [S`for key in a b; do printf '%s\n' "$key"; done`, PRINTF],
  ['for author in API_KEY; do echo "$author"; done', ECHO],
  ['for f in a b; do echo "$AUTHOR"; done', ECHO],
  ['for f in a b; do echo "${API_KEY:+set}"; done', ECHO],
  ['while read -r key value; do echo "$key=$value"; done < config.txt', ECHO],
  ['for key in $NAMES; do echo "$key"; done', ECHO],
  ['for key in "$API_KEY"; do echo "$key"; done', ECHO],
  ['for key in $(cat list.txt); do echo "$key"; done', ECHO],
  ['for key in *.txt; do echo "$key"; done', ECHO],
  ['for key in "$@"; do echo "$key"; done', ECHO],
  ['for key; do echo "$key"; done', ECHO],
  ['for key in; do echo "$key"; done', ECHO],
  ['for key in a b; do echo "$token"; done', ECHO],
  ['for key in a b; do echo "$key $token"; done', ECHO],
  ['for key in API_KEY; do echo "$key ${!key}"; done', ECHO],
  ['for key in API_KEY; do echo "$key ${(P)key}"; done', ECHO],
  [`for key in API_KEY; do printf '%d' "$key"; done`, PRINTF],
  ['for key in a b; do read -r key; echo "$key"; done', ECHO],
  ['for key in a b; do key=$CACHE; echo "$key"; done', ECHO],
  ['for key in a b; do echo x; done; echo "$key"', ECHO],
  ['for key in a b; do echo "$key"; done | sh', ECHO],
  ['for KEY in a b; do echo "$KEY"; done', ECHO],
  ['for key in a b\ndo echo "$key"\ndone', ECHO],
];

for (const [name, { check }] of Object.entries(GUARDS)) {
  const verdict = (command, level) => check('Bash', { command }, level);
  describe(`${name}: a secret word inside an ordinary variable name`, () => {
    for (const [command] of ALLOWED) it(`allows ${command}`, () => {
      for (const level of ['critical', 'high', 'strict']) assert.strictEqual(verdict(command, level).blocked, false, level);
    });
    for (const [command, id] of REFUSED) it(`refuses ${JSON.stringify(command.slice(0, 90))}`, () => {
      for (const level of ['high', 'strict']) {
        const { blocked, pattern } = verdict(command, level);
        assert.ok(blocked, level);
        assert.strictEqual(pattern.id, id);
        assert.strictEqual(pattern.level, 'high');
      }
    });
  });
}

describe('what the allowed lines print', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, () => {
  const names = (line) => [...line.matchAll(/\$\{?(\w+)/g)].map(m => m[1]);
  const ordinary = /^(?:git_)?(?:author|monkey|keywords|keyboard|tokens_used|max_tokens)/i;
  const env = Object.fromEntries(['key', ...ALLOWED.flatMap(([line]) => names(line))].map(n => [n, ordinary.test(n) ? 'plain' : MARK]));
  const run = ([program, ...flags], line) => spawnSync(program, [...flags, '-c', line], { env: { PATH: process.env.PATH, LC_ALL: 'C', ...env }, encoding: 'utf8', input: '' });
  const SHELLS = [['bash', '--noprofile', '--norc'], ['zsh', '-f']].filter(s => run(s, ':').status === 0);
  it('has a shell to run them in', () => assert.ok(SHELLS.length));
  for (const shell of SHELLS) {
    for (const [line, prints] of ALLOWED) it(`${shell[0]}: ${line}`, () => assert.strictEqual(run(shell, line).stdout, prints));
    it(`${shell[0]}: the same run shows the value for a refused line`, () => {
      for (const line of ['echo "$key"', 'echo "${API_KEY:-none}"', 'echo "${API_KEY:+$API_KEY}"']) assert.match(run(shell, line).stdout, new RegExp(MARK), line);
    });
    it(`${shell[0]}: an empty variable counts as set for + and not for :+`, () => {
      const both = 'echo "[${API_KEY:+yes}] [${API_KEY+yes}]"';
      for (const [before, prints] of [[':', '[yes] [yes]\n'], ['API_KEY=', '[] [yes]\n'], ['unset API_KEY', '[] []\n']]) assert.strictEqual(run(shell, `${before}\n${both}`).stdout, prints, before);
    });
    it(`${shell[0]}: \${NAME:+word} shows no value whatever the variable was declared as`, () => {
      for (const kind of ['-i', '-x', '-r']) assert.strictEqual(run(shell, `typeset ${kind} API_KEY\necho "key: \${API_KEY:+set}"`).stdout, 'key: set\n', kind);
    });
  }
});

describe('end to end', () => {
  const LINES = [
    ['echo "$CACHE_KEY"', /\[echo-secret-var\] Cannot execute: Echoing secret variable/],
    ['for key in API_KEY; do echo "$key"; done', /\[echo-secret-var\] Cannot execute/],
    [S`for key in API_KEY; do printf '%s\n' "$key"; done`, /\[printf-secret-var\] Cannot execute/],
  ];
  for (const [name, script] of [['protect-secrets', SCRIPT], ['guard-pack', PACK]]) for (const level of ['high', 'strict']) it(`${name} answers through the hook at ${level}`, () => {
    const ask = (command) => JSON.parse(spawnSync(process.execPath, [script], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...process.env, HOOK_SAFETY_LEVEL: level } }).stdout).hookSpecificOutput;
    assert.strictEqual(ask('echo "$AUTHOR"'), undefined);
    for (const [command, reason] of LINES) {
      const out = ask(command);
      assert.strictEqual(out?.permissionDecision, 'deny', command);
      assert.match(out.permissionDecisionReason, reason);
    }
  });
});
