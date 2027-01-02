#!/usr/bin/env node
/**
 * Protect Tests - PreToolUse Hook for Bash|Edit|MultiEdit|Write
 * Blocks the "fake green" failure mode: an agent that makes a suite pass by
 * deleting, renaming-away, or disabling (skip/xfail/ignore) test cases instead
 * of fixing the code. Logs to: ~/.claude/hooks-logs/
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default: 'high')
 *   critical - deleting test files or whole test directories (rm, git rm,
 *              rimraf, find -delete and the like), emptying one (: > file,
 *              cp /dev/null, truncate -s 0) or taking it away while copying
 *              or packing (rsync --delete, tar --remove-files)
 *   high     - + renaming a test file to a disabled name, + introducing a
 *              skip/xfail/ignore marker into an existing test (Edit/MultiEdit,
 *              a Write over an existing test file, or a shell in-place edit or
 *              redirect into one: sed -i, perl -pi, >, >>, tee)
 *   strict   - + writing a whole new test file that is already skipped (Write)
 * Override via the HOOK_SAFETY_LEVEL env var; invalid values fall back to
 * 'high'. Tune via env, not by editing this file: plugin updates overwrite it.
 *
 * It does NOT block writing new, real tests, refactor-renaming a test to another
 * test name, or editing test bodies: only removal and disabling.
 *
 * Setup (plugin, recommended):
 *   /plugin marketplace add karanb192/claude-code-hooks   # once per machine
 *   /plugin install protect-tests@claude-code-hooks
 *
 * The classic path still works too: copy this file somewhere stable and
 * register it in .claude/settings.json:
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Bash|Edit|MultiEdit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/protect-tests.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');

// 'critical' | 'high' | 'strict'. Overridable via HOOK_SAFETY_LEVEL so an
// installed plugin can be tuned without editing this file; anything else
// falls back to the default.
const SAFETY_LEVEL = ['critical', 'high', 'strict'].includes(process.env.HOOK_SAFETY_LEVEL)
  ? process.env.HOOK_SAFETY_LEVEL
  : 'high';

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🚨', high: '⛔', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

// A path that looks like a test file (many languages / conventions).
const TEST_PATH = new RegExp(
  [
    '(^|/)(tests?|__tests__|spec|specs)/',        // inside a test directory
    '(^|/)[^/]+\\.tests?/',                         // .NET test project (MyApp.Tests/)
    '(^|/)test_[^/]+\\.py$',                        // pytest / unittest
    '_test\\.(py|go|rb|rs|js|jsx|ts|tsx|mjs|cjs|mts|cts)$', // *_test.*
    '\\.(test|spec)\\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$',  // *.test.* / *.spec.*
    '(^|/)[^/]+_spec\\.rb$',                        // rspec
    '(^|/)[^/]*Tests?\\.(java|kt|cs)$',             // JUnit / xUnit / NUnit
    '(^|/)Test[^/]*\\.(java|kt|cs)$',
  ].join('|'),
  'i'
);

// The same, but as it would appear as a token inside a shell command. A glob
// stands where the name would be (rm *.test.js, rm test_*.py).
// Case-insensitive: on a default macOS or Windows volume, Tests/ is tests/.
// Only presence is asked, so one name character before a marker stands for the
// name and test_ is searched once per word. A `+` there rescans a long word
// from every position and takes the check past the hook timeout.
const testTokenPattern = (name) => new RegExp(
  `((?<!${name})(?:(?!test_)${name})*test_${name}+\\.\\w|${name}_test\\.\\w|${name}\\.(test|spec)\\.\\w|${name}_spec\\.rb|(^|[\\s'"/])(tests?|__tests__|specs?)\\/)`, 'i');
const TEST_TOKEN = testTokenPattern('[\\w.*?[\\]-]');
// JUnit / NUnit class names and .NET test projects. Case-sensitive, so
// Latest.java or contests.cs is not a test. A `*` both opens a name and sits
// inside one, so each name stops at the next `*` that can open one. Otherwise
// a run of them is rescanned from every `*`.
const CLASS_TEST_TOKEN = /(?:^|[\s'"/=*])(?:[\w?-]*Tests?|Test(?:(?!\*Test)[\w*?-])*)\.(?:java|kt|cs)(?![\w.])|[\w-]\.Tests?(?=[\s'"/;&|)]|$)/;
const TEST_WORD = /test|spec/i; // every pattern for a test name needs one of them
const testToken = (cmd) => TEST_WORD.test(cmd) && (TEST_TOKEN.test(cmd) || CLASS_TEST_TOKEN.test(cmd));
// A literal test file name anywhere in the command keeps the long-standing
// whole-command pairing with a delete or rename verb; judgedApart below is the
// way out of it for a plain line. A glob or class name
// counts only in the same command as the verb, so `ls *.test.js && rm x.log`
// is not a delete of tests, unless a loop, xargs or a substitution can feed
// the glob's matches to the verb.
const FEEDS_ITEMS = /\bfor\s+\w+\s+in\b|\b(?:while|until)\s|\bxargs\b|\$\(|`/;
const LITERAL_TEST_TOKEN = testTokenPattern('[\\w.-]');
// Judged per shell word: a word with a glob character is not a literal name,
// even when part of it reads like one (*.unit.test.js).
const literalTestWord = (cmd) => TEST_WORD.test(cmd) && (cmd.match(/"[^"]*"|'[^']*'|[^\s;&|()<>]+/g) || [])
  .some(w => !/[*?[\]{}]/.test(w) && LITERAL_TEST_TOKEN.test(w.replace(/^(["'])(.*)\1$/, '$2')));
const pairedWith = (cmd, parts, verb) => charge(parts.length) ||
  (verb(cmd) && (literalTestWord(cmd) || (FEEDS_ITEMS.test(cmd) && testToken(cmd)))) ||
  parts.some(part => testToken(part) && verb(part));

// The work of judging one line. Everything that goes through a list or a text
// charges for it: a member costs MEMBER, and a character one. A line that costs
// more than MOST_WORK is refused, so what two long lists do to each other inside
// a check can make it refuse a line, and never make it slow. Weights follow
// what a visit takes, so the most costly line below the bound takes the hook about
// 0.3 seconds of CPU. Nothing is charged outside checkTool.
const MEMBER = 8;
const MOST_WORK = 10e6;
let workLeft = Infinity;
class TooDeep extends Error {}
class TooMuchText extends TooDeep {}
// For a catch that answers for a failed check: used up work is not its to answer for.
const unlessTooMuch = (e, answer) => { if (e instanceof TooMuchText) throw e; return answer; };
// The count only ever goes up. It stays exact because it uses no 32-bit operator such as
// >>, which makes a large product negative. A cost that is no count uses up all that is
// left, and stays that way even if a caller catches the error.
function charge(members, characters = 0) {
  const cost = members * MEMBER + characters;
  workLeft = cost >= 0 && cost < Infinity ? workLeft - cost : -1;
  if (workLeft < 0) throw new TooMuchText('this line is too long for the guard to follow');
}

// Rust keeps unit tests inline in src/, and a test class can sit outside any
// test folder: a file whose own text defines tests is a test file too.
const TEST_DEFINITION = {
  rs: /#\[(?:\w+::)*test\b|#\[cfg\(test\)\]/,
  java: /@(?:Test|ParameterizedTest|RepeatedTest|TestFactory)\b/,
  kt: /@(?:Test|ParameterizedTest|RepeatedTest|TestFactory)\b/,
  cs: /\[(?:Test|TestCase|TestMethod|TestFixture|TestClass|Fact|Theory)\b/,
  py: /^\s*(?:async\s+)?def\s+test\w*\s*\(|^\s*class\s+Test\w*/m,
};

const DELETE_VERB = /(\brm\b|\bunlink\b|\bshred\b|\btrash\b|\bgit\s+rm\b)/;
const RENAME_VERB = /\bmv\b/;
const DISABLED_DEST = /(\.bak|\.old|\.orig|\.disabled|\.skip|\.ignore|\.tmp|~)(["'\s]|$)/i;

// Ways to drop a suite that carry no test/ slash or test file name: a bare
// directory operand (rm -rf tests, tests*, {tests,}), find or xargs feeding a
// delete, or a move to a temp or trash folder. Each is judged within one
// command; a pipe stays inside it, so find ... | xargs rm is one command.
const TEST_DIR_ARG = '(?:^|[\\s\'"/{,*?])(?:tests?|__tests__|specs?)(?=[\\s\'"/)*?},]|$)';
const DEL_CMD = '(?:(?:env|sudo|command|nice|nohup)\\s+(?:-\\S+\\s+)*)?(?:["\']?(?:[^\\s"\'|;&]*\\/)?(?:rm|unlink|shred|trash)["\']?(?![\\w.-])|\\bgit\\s+rm\\b)';
// The scan after a verb stops where the same verb starts again: that start
// reads the rest, so a command that repeats the verb is read once, not once
// per repeat. FIND_DELETE and IN_PLACE below do the same.
const DELETE_WORD = '(?:\\b(?:rm|unlink|shred|trash)\\b|\\bgit\\s+rm\\b)';
const BARE_DIR_DELETE = new RegExp(DELETE_WORD + '(?:(?!' + DELETE_WORD + ')[^|])*?' + TEST_DIR_ARG, 'i');
const TEST_NAME_GLOB = new RegExp(TEST_DIR_ARG + '|test_|_test\\.|\\.(?:test|spec)\\.|_spec\\.rb', 'i');
const testNameGlob = (seg) => TEST_NAME_GLOB.test(seg) || CLASS_TEST_TOKEN.test(seg);
const FIND_DELETE = new RegExp('\\bfind\\b(?:(?!\\bfind\\b).)*?(?:\\s-delete\\b|\\s-exec(?:dir)?\\s+' + DEL_CMD + ')');
// xargs flags that take a value (-n 1, -I {}, -P 4) consume the next word.
const XARGS_DELETE = new RegExp('\\|\\s*xargs\\b(?:\\s+(?:-[0prtxo]+|-[adEIJLnPRSsil]\\s*[^\\s|;&]+|--[\\w-]+(?:=\\S+)?))*\\s+' + DEL_CMD);
// The destination is mv's last operand; a temp path earlier is a source.
const DISCARD_DEST = /\s["']?(?:\/tmp|\/var\/tmp|\/private\/tmp|\/(?:private\/)?var\/folders|\/dev\/null|\$\{?TMPDIR(?::-[^}\s]*)?\}?|(?:~|\$\{?HOME\}?)\/\.Trash)(?:\/[^\s"']*)?["']?\s*$/;

// mv's operands end where a comment, redirect or pipe begins. The lookbehind
// starts the match at the head of a run of spaces only, so a long run is read once.
const MV_TAIL = /(?<!\s)\s+(?:#|\d*[<>]|\|)[\s\S]*$/;

function dropsTestSuite(cmd) {
  return cmd.replace(/\\\r?\n/g, '').split(/[;&\n]+|\|\|/).some(seg => charge(0, 4) ||
    BARE_DIR_DELETE.test(seg) ||
    ((FIND_DELETE.test(seg) || XARGS_DELETE.test(seg)) && testNameGlob(seg)) ||
    (RENAME_VERB.test(seg) && testNameGlob(seg) && DISCARD_DEST.test(seg.replace(MV_TAIL, ''))));
}

// mv and git mv read as words: -t names the target first, a brace list
// such as a.test.js{,.bak} expands, and the call ends at ; | & ) or a
// newline whatever follows the name. Only a command in command position
// counts (after a separator, a group opener or a wrapper), so a mention
// such as `echo mv a b` is text. A newline opens a command only as the last
// one of its run, so a long run of them is read once.
const MOVE_START = /(?:[;&|({]|^)\s*|\n[^\S\n]*/g;
const MOVE_WRAPPER = /(?:sudo|doas|env|command|nohup|nice|time|exec)\s+(?:-\S+\s+)*/y;
const MOVE_CALL = /(git\s+mv|mv)\s+([^;&|\n)]*)/y;
function* moveCalls(text) {
  const passed = new Set(); // where wrappers led that start no mv: one that leads there again starts none either
  MOVE_START.lastIndex = 0;
  for (let start; (start = MOVE_START.exec(text)) !== null;) {
    const next = start.index + 1;
    let at = start.index + start[0].length;
    let call = null;
    while (!passed.has(at) && (call = runAt(MOVE_CALL, text, at)) === null) {
      charge(0, 4);
      passed.add(at);
      if (!runAt(MOVE_WRAPPER, text, at)) break;
      at = MOVE_WRAPPER.lastIndex;
    }
    if (call) yield [call[1], call[2]];
    MOVE_START.lastIndex = call ? MOVE_CALL.lastIndex : next;
  }
}
const TEST_NAME = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.\w+|[^/]+\.(?:test|spec)\.\w+|[^/]+_spec\.rb)$|(?:^|\/)(?:[^/]*Tests?|Test[^/]*)\.(?:java|kt|cs)$/;
const TESTS_FOLDER = /(?:^|\/)__tests__\//;
const TEST_DIR_NAME = /(?:^|\/)(?:tests?|__tests__|specs?)$/i;
const DISABLED_NAME = /(?:\.(?:bak|backup|old|orig|disabled|off|skip|skipped|ignore|ignored|tmp)|~)$/i;
const TEMP_DEST = /^(?:\/tmp|\/var\/tmp|\/private\/(?:var\/)?tmp|\/(?:private\/)?var\/folders|\/dev\/null|\$\{?TMPDIR(?::-[^}]*)?\}?|(?:~|\$\{?HOME\}?)\/\.Trash)(?:\/|$)|^\$MKTEMP\b/;

// The lookbehind starts the match at the head of a run only, so a long run inside a name is read once.
const END_SLASHES = /(?<!\/)\/+$/;

function moveWords(args) {
  const words = [];
  for (const [, dq, sq, bare] of args.matchAll(/"([^"]*)"|'([^']*)'|((?:\\.|[^\s"'\\])+)/g)) {
    charge(0, 4);
    const word = dq ?? sq ?? bare.replace(/\\(.)/g, '$1');
    const brace = bare && word.match(/^(.*)\{([^{}]*,[^{}]*)\}(.*)$/);
    if (brace) for (const alt of brace[2].split(',')) { charge(1, word.length - brace[2].length); words.push(brace[1] + alt + brace[3]); }
    else words.push(word);
  }
  return words;
}

// Every look a check takes at the disk goes through here and is counted, so
// judgedApart can tell a verdict that depends on it.
const LOOK = 128; // a look at the disk costs what so many members do
const disk = {
  count: 0,
  get looks() { return this.count; },
  set looks(count) { charge(LOOK); this.count = count; },
  stat(p) { this.looks++; return fs.statSync(p); },
  read(p) { this.looks++; return fs.readFileSync(p, 'utf8'); },
};

const isDirectory = (p) => { try { return disk.stat(p).isDirectory(); } catch (e) { return unlessTooMuch(e, false); } };

function moveOperands(words) {
  const operands = [];
  let target = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--') { for (i++; i < words.length; i++) operands.push(words[i]); break; } // a spread of a long list overflows the stack
    if (w.startsWith('--target-directory=')) target = w.slice(19);
    else if (w === '--target-directory' || /^-[a-zA-Z]*t$/.test(w)) target = words[++i];
    else if (!w.startsWith('-') || w === '-') operands.push(w);
  }
  const flagged = target !== null;
  if (!flagged) target = operands.pop();
  return { operands, target, flagged };
}

// $(mktemp ...) and `mktemp ...` up to the first character that closes them, as $MKTEMP.
// Once nothing closes one that opens with $(, nothing closes the next ones either.
function namedMktemp(text) {
  const out = [];
  const closes = { '$': ')', '`': '`' };
  let from = 0;
  for (const start = /(?:\$\(|`)\s*mktemp\b/g; ;) {
    const found = start.exec(text);
    if (!found) break;
    const close = closes[found[0][0]];
    const end = close ? text.indexOf(close, start.lastIndex) : -1;
    if (end < 0) { closes[found[0][0]] = null; continue; }
    out.push(text.slice(from, found.index), '$MKTEMP');
    from = start.lastIndex = end + 1;
  }
  return from ? out.join('') + text.slice(from) : text;
}

// A test moved to a temp or trash folder is a delete; one renamed to a
// disabled suffix, or from a test name to a name no runner collects, or a
// test folder renamed to a non-test name, is a rename-away.
// Returns the most severe verdict across every mv in the command, so a
// rename found first cannot hide a later move to a temp folder.
function moveVerdict(cmd, cwd) {
  let verdict = null;
  const text = namedMktemp(cmd.replace(/\\\r?\n/g, ''));
  for (const [verb, args] of moveCalls(text)) {
    const words = moveWords(args.replace(MV_TAIL, ''));
    // git mv -n is a dry run; plain mv -n only refuses to overwrite.
    const end = words.indexOf('--');
    const options = end < 0 ? words : words.slice(0, end);
    if (verb !== 'mv' && options.some(w => w === '--dry-run' || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(w))) continue;
    const { operands, target, flagged } = moveOperands(words);
    if (!target || !operands.length) continue;
    charge(1, operands.length + target.length);
    const intoDir = flagged || operands.length > 1 || /\/$/.test(target) || isDirectory(path.resolve(cwd || process.cwd(), target));
    // In a folder the last name decides, so a long target is read once and not for every operand.
    const intoTests = TESTS_FOLDER.test(intoDir ? `${target}/` : target);
    for (const raw of operands) {
      charge(0, 4 + raw.length);
      const src = raw.replace(END_SLASHES, '');
      const file = TEST_NAME.test(src);
      const folder = TEST_DIR_NAME.test(src);
      if (!file && !folder && !TEST_PATH.test(src)) continue;
      if (TEMP_DEST.test(target)) return 'delete-test';
      const final = intoDir ? `/${path.basename(src)}` : target;
      if (DISABLED_NAME.test(final) ||
          (file && !TEST_NAME.test(final) && !intoTests) ||
          (folder && !TEST_DIR_NAME.test(final.replace(END_SLASHES, '')))) verdict = 'rename-test';
    }
  }
  return verdict;
}

// Markers that turn an existing test off in place.
const SKIP_MARKERS = [
  /\bpytest\s*\.\s*mark\s*\.\s*(?:skip|skipif|xfail)(?!\w)/, // pytest decorator or pytestmark
  /@mark\s*\.\s*(?:skip|skipif|xfail)(?!\w)/,                 // from pytest import mark
  /\bpytest\s*\.\s*(?:skip|xfail)\s*\(/,
  /@unittest\s*\.\s*(?:skip\w*|expectedFailure)\b/,     // unittest
  /\.\s*skipTest\s*\(|\braise\s+(?:unittest\.)?SkipTest\b/,
  /@Disabled\w*/,                                          // JUnit 5, including @DisabledIf...
  /@Ignore\b/,                                             // JUnit 4
  // TestNG. This and the xUnit marker stop their scan where the next
  // annotation opens, then take the rest of the bracket, so text that opens
  // many annotations is read once and still counts one per bracket.
  /@Test\s*\((?:(?!@Test\s*\()[^)])*?\benabled\s*=\s*false\b[^)]*/,
  /\b(?:it|test|describe|context|suite|specify)(?:\s*\.\s*(?:concurrent|sequential|each|only|fails|failing))*\s*\.\s*(?:skip|skipIf|todo)\b/, // jest / mocha / vitest
  /\bthis\s*\.\s*skip\s*\(/,                              // mocha, inside a test
  /\bx(?:it|describe|test|context|specify)\b\s*[('"`]/,     // xit( / RSpec xit 'name'
  /^[ \t]*(?:skip|pending)(?:[ \t]+|[ \t]*\([ \t]*)['"]/m,    // RSpec skip 'reason' / pending('reason')
  /\b[tb]\s*\.\s*Skip(?:f|Now)?\s*\(/,                      // Go
  /#\[\s*ignore\b/,                                          // Rust, bare or with a reason
  /[[,]\s*Ignore\s*[\](]/,                                  // NUnit / MSTest, bare or with a reason
  /\[\s*(?:Fact|Theory)\s*\((?:(?!\[\s*(?:Fact|Theory)\s*\()[^)\]])*?\bSkip\s*=[^)\]]*/, // xUnit
];

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'protect-tests', ...data }) + '\n');
  } catch {}
}

// Keeps the answers for the text asked about last: a command that writes one
// text to many files asks the same thing once per file.
function forLastText(compute) {
  let last;
  let answers;
  return (key, text) => {
    if (text !== last) { last = text; answers = new Map(); }
    if (!answers.has(key)) answers.set(key, compute(key, text));
    return answers.get(key);
  };
}

const countMarker = (marker, text) => charge(1, text.length / 4) || (text.match(new RegExp(marker.source, marker.flags + 'g')) || []).length;
const markerCount = forLastText(countMarker);

// Counts, not presence: a file that already has one it.skip( must still trip
// when a second one is added.
function addedMarker(oldStr, newStr) {
  const before = oldStr || '';
  const after = newStr || '';
  for (const m of SKIP_MARKERS) {
    const count = markerCount(m, after);
    if (count && count > countMarker(m, before)) return true;
  }
  return false;
}

// Large files are left to the other checks rather than read on every call.
const MAX_READ_BYTES = 2 * 1024 * 1024;

function readExisting(filePath, cwd) {
  try {
    const abs = path.resolve(cwd || process.cwd(), filePath);
    const st = disk.stat(abs);
    if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
    charge(0, st.size / 16);
    return disk.read(abs);
  } catch (e) {
    return unlessTooMuch(e, null);
  }
}

// sed -i / perl -pi / ruby -pi edit files in place; their s/// replacement is
// what lands in the file, so only the replacement side is compared.
const IN_PLACE = /\b(sed\b(?:(?!\bsed\b)[^|;&])*?\s(-[a-zA-Z]*i|--in-place)|(perl|ruby)\b(?:(?!\b(?:perl|ruby)\b)[^|;&])*?\s-[a-zA-Z0-9]*i|g?awk\b(?:(?!\bg?awk\b)[^|;&])*?\s-i\s*inplace\b)/;
// A stream editor whose output can be redirected or moved over a test file.
const STREAM_EDITOR = /(?:^|[\s;&|(])(?:sed|gsed|perl|ruby|g?awk)\s/;
// [^\\] keeps the two alternatives disjoint: when both took a backslash, a run
// of them with no closing delimiter backtracked exponentially.
const SUBST = /\bs([/|#,:@!])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1/g;
// > file, >> file, >| file; a quoted or escaped name keeps its spaces.
const REDIRECT = /(>>?\|?)\s*(?:"([^"]*)"|'([^']*)'|((?:\\.|[^\s"'|;&<>\\])+))/g;
// tee writes every file operand; -a / --append keeps what is there.
const TEE = /\btee((?:\s+-[-\w]*)*)((?:\s+(?:"[^"]*"|'[^']*'|(?:\\.|[^\s"'|;&<>\\])+))+)/g;
const SHELL_WORD = /"([^"]*)"|'([^']*)'|((?:\\.|[^\s"'|;&<>\\])+)/g;
// A replacement can finish a marker with the text around it: s/test/test.skip/
// turns `test(` into `test.skip(`, and s/(/.skip(/ turns `it(` into `it.skip(`.
const MARKER_CONTEXT = ['', 'it', 'test', 'describe', 'context'];

function substAddsMarker(pat, rep) {
  return MARKER_CONTEXT.some(pre => ['', '('].some(post => addedMarker(pre + pat + post, pre + rep + post)));
}

// The (pattern, replacement) pairs a sed, perl, ruby or awk script writes:
// s commands with any delimiter (and perl's s{}{}), sed a / i / c text
// commands, perl print, and ruby or awk sub / gsub. Inserted text has an
// empty pattern.
const S_ANY = /(?:^|[^\w$@%])s([^\w\s\\{(\[<])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1/g;
const S_BRACES = /(?:^|[^\w$@%])s\{((?:\\.|[^\\{}])*)\}\s*\{((?:\\.|[^\\{}])*)\}/g;
const SED_TEXT = /(?:^|[\s;{'"])(?:\d+|\$|\/(?:\\.|[^\/\\\n])*\/)\s*[aic]\\?[ \t]*([^'"\n;]+)/g;
const PRINT_TEXT = /\bprint\s+(?:STDOUT\s+)?(["'])((?:\\.|(?!\1)[^\\])*)\1/g;
const SUB_CALL = /\bg?sub!?\s*\(\s*\/((?:\\.|[^\/\\])*)\/\s*,\s*(["'])((?:\\.|(?!\2)[^\\])*)\2/g;
const BACKREF = /\\[0-9]|\$[0-9&]|\$\{[0-9]+\}|(?<!\\)&/g;

function scriptPairs(script) {
  charge(1, script.length);
  const unesc = (t) => t.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
  const pairs = [];
  for (const [, , pat, rep] of script.matchAll(S_ANY)) pairs.push([pat, rep]);
  for (const [, pat, rep] of script.matchAll(S_BRACES)) pairs.push([pat, rep]);
  for (const [, pat, , rep] of script.matchAll(SUB_CALL)) pairs.push([pat, rep]);
  for (const [, text] of script.matchAll(SED_TEXT)) pairs.push(['', text]);
  for (const [, , text] of script.matchAll(PRINT_TEXT)) pairs.push(['', text]);
  return pairs.map(([pat, rep]) => [unesc(pat), rep, unesc]);
}

// A backreference carries matched text into the replacement (s/^it/x&/ makes
// xit), so each one is tried as the pattern's own literal text and as each
// test-function name.
function scriptAddsMarker(script) {
  return scriptPairs(script).some(([pat, rep, unesc]) => {
    const literal = pat.replace(/[\^$()|?*+\[\]]/g, '');
    // Bounded so a long script cannot multiply into megabytes of candidates.
    const fills = [...new Set([literal, ...literal.split(/[^\w.]+/), ...MARKER_CONTEXT])].filter(f => f.length <= 64);
    const hasRef = BACKREF.test(rep);
    BACKREF.lastIndex = 0;
    const reps = !hasRef ? [rep] : rep.length > 1024 ? [rep.replace(BACKREF, '')] : fills.map(f => rep.replace(BACKREF, () => f));
    return reps.some(r => substAddsMarker(pat, unesc(r)));
  });
}

// The characters of a line: 1 is part of a plain word, 2 ends a word. The rest,
// and every character beyond ASCII, is read with more care.
const PLAIN = 1;
const ENDS_WORD = 2;
const [SPACE, HASH, OPEN_GROUP, CLOSE_GROUP, OPEN_BRACE] = [32, 35, 40, 41, 123];
const CHARACTERS = new Uint8Array(128).fill(PLAIN);
for (const c of '"\'`\\${},~') CHARACTERS[c.charCodeAt(0)] = 0;
for (const c of ' \t\n\v\f\r;&|<>()') CHARACTERS[c.charCodeAt(0)] = ENDS_WORD;
// The end of the run of plain characters that starts at i.
function plainEnd(text, i) {
  while (i < text.length && CHARACTERS[text.charCodeAt(i)] === PLAIN) i++;
  return i;
}

// Split complete top-level commands, retaining pipelines and grouped output.
// This is a bounded shell boundary scanner, not an evaluator. Heredoc contents
// stay together because their delimiter rules need a separate parser.
function shellCommands(cmd) {
  if (cmd.includes('<<')) return [cmd];
  const parts = [];
  const groups = []; // the code of the character that opened each
  let start = 0;
  let quote = '';
  let word = '';
  let wordActive = false;
  let plainWord = true;
  let commandStart = true;
  let afterPipe = false;
  const finishWord = () => {
    if (!wordActive) return;
    // These reserved words introduce a command rather than being its name.
    commandStart = commandStart && plainWord &&
      /^(?:if|then|elif|else|while|until|do|!|time|coproc)$/.test(word);
    word = '';
    wordActive = false;
    plainWord = true;
  };
  const tokenEnd = (ch) => !ch || /[\s;&|<>()]/.test(ch);
  for (let i = 0; i < cmd.length; i++) {
    const code = cmd.charCodeAt(i);
    if (!quote) { // the common characters first
      if (code === OPEN_GROUP) {
        if (wordActive) finishWord();
        groups.push(OPEN_GROUP);
        commandStart = true;
        afterPipe = false;
        continue;
      }
      if (code === CLOSE_GROUP && groups[groups.length - 1] === OPEN_GROUP) {
        if (wordActive) finishWord();
        groups.pop();
        commandStart = false;
        afterPipe = false;
        continue;
      }
      if (code === SPACE) { if (wordActive) finishWord(); continue; }
      if (CHARACTERS[code] === PLAIN && (code !== HASH || wordActive)) {
        const end = plainEnd(cmd, i);
        wordActive = true;
        word += cmd.slice(i, end);
        afterPipe = false;
        i = end - 1;
        continue;
      }
    }
    const ch = cmd[i];
    if (ch === '\\' && quote !== "'") {
      if (cmd[i + 1] === '\n') { i++; continue; }
      wordActive = true;
      plainWord = false;
      afterPipe = false;
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      wordActive = true;
      plainWord = false;
      afterPipe = false;
      continue;
    }
    if (ch === '#' && !wordActive) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    if (ch === '{' && !wordActive && commandStart && tokenEnd(cmd[i + 1])) {
      groups.push(code);
      commandStart = true;
      afterPipe = false;
      continue;
    }
    if (ch === '}' && !wordActive && commandStart && tokenEnd(cmd[i + 1]) &&
        groups[groups.length - 1] === OPEN_BRACE) {
      groups.pop();
      commandStart = false;
      afterPipe = false;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&' || ch === '\n') {
      finishWord();
      // Descriptor duplication and combined redirection are not separators.
      if (ch === '&' && (cmd[i - 1] === '>' || cmd[i - 1] === '<' || cmd[i + 1] === '>')) continue;
      if (ch === '\n' && afterPipe) continue;
      if (ch === '|' && cmd[i + 1] !== '|') {
        if (cmd[i + 1] === '&') i++;
        commandStart = true;
        afterPipe = true;
        continue;
      }
      charge(1);
      if (!groups.length && i > start) parts.push(cmd.slice(start, i));
      if ((ch === '|' && cmd[i + 1] === '|') || (ch === '&' && cmd[i + 1] === '&')) i++;
      if (!groups.length) start = i + 1;
      commandStart = true;
      afterPipe = false;
      continue;
    }
    if (/\s/.test(ch)) { finishWord(); continue; }
    wordActive = true;
    word += ch;
    afterPipe = false;
  }
  if (start < cmd.length) parts.push(cmd.slice(start));
  return parts;
}

// A cd or pushd earlier in the command moves where later operands land:
// after `cd tests`, `rm -r unit` deletes tests. Each top-level command is
// paired with the directory it runs in; a ( ) group keeps its cd inside.
const CD = /^\s*(cd|pushd)\s+(?:--\s+)?("[^"]*"|'[^']*'|[^\s;&|()]+)\s*$/;
const POPD = /^\s*popd\s*$/;
// Longer than any path a system accepts, and deeper than any script nests.
// Every command after a cd is resolved against the directory, and every group
// level reads its text again, so following more costs that much each time.
const MAX_DIR_LENGTH = 4096;
const MAX_GROUP_DEPTH = 32;

// path.resolve(dir, arg), without reading dir again for one name or one .. of it.
function stepInto(dir, arg) {
  if (path.sep !== '/' || arg === '' || arg === '.' || dir === '/') return path.resolve(dir, arg);
  if (arg === '..') return path.dirname(dir);
  return arg.includes('/') ? path.resolve(dir, arg) : `${dir}/${arg}`;
}

// parts: shellCommands(cmd), when the caller has it.
function commandsWithDir(cmd, cwd, parts = shellCommands(cmd)) {
  const out = [];
  const base = path.resolve(cwd || process.cwd());
  const walk = (parts, dir, stack, depth = 0) => {
    if (depth > MAX_GROUP_DEPTH) throw new TooDeep('a command wrapped in more ( ) than can be followed');
    for (const part of parts) {
      charge(1);
      const first = part.trimStart()[0];
      const group = first === '(' && part.match(/^\s*\(([\s\S]*)\)\s*$/);
      if (group) { charge(stack.length, group[1].length); walk(shellCommands(group[1]), dir, [...stack], depth + 1); continue; }
      if (first === 'p' && POPD.test(part)) { dir = stack.length ? stack.pop() : dir; continue; }
      const cd = (first === 'c' || first === 'p') && part.match(CD);
      if (cd) {
        const arg = cd[2].replace(/^(["'])(.*)\1$/, '$2');
        if (cd[1] === 'pushd') stack.push(dir);
        charge(1, (dir.length + arg.length) / 2);
        dir = /[$`~*?]/.test(arg) ? base : stepInto(dir, arg);
        if (dir.length > MAX_DIR_LENGTH) throw new TooDeep('a command that changes into a directory deeper than can be followed');
        continue;
      }
      out.push({ part, dir, moved: dir !== base });
    }
  };
  walk(parts, base, []);
  return out;
}

// Operands of a command, resolved against the directory it runs in: the
// words after its name (and after git's subcommand, past wrappers such as
// sudo), without options. For an in-place editor the script is not an
// operand: the word after -e / -f, or else its first operand.
const WRAPPER = /^(?:sudo|doas|env|command|nohup|nice|time|exec)$/;

function operandPaths(part, dir, editor = false) {
  charge(1, part.length);
  const words = [...part.matchAll(/(?:^|\s)(?:"([^"]*)"|'([^']*)'|([^\s"';&|<>()]+))/g)].map(([, dq, sq, bare]) => dq ?? sq ?? bare);
  let i = 0;
  while (i < words.length && WRAPPER.test(words[i])) { i++; while (i < words.length && words[i].startsWith('-')) i++; }
  if (words[i] === 'git') i++;
  i++;
  const operands = [];
  let scriptNext = false;
  let scriptGiven = false;
  for (const w of words.slice(i)) {
    if (editor && /^(?:-e|-f|--expression|--file)$/.test(w)) { scriptNext = true; scriptGiven = true; continue; }
    if (editor && /^--(?:expression|file)=/.test(w)) { scriptGiven = true; continue; }
    if (scriptNext) { scriptNext = false; continue; }
    if (!w || w.startsWith('-')) continue;
    operands.push(w);
  }
  if (editor && !scriptGiven) operands.shift();
  charge(2 * words.length + operands.length, operands.length * dir.length * 0.625);
  return operands.map(w => ({ word: w, abs: path.resolve(dir, w).replace(/\\/g, '/') }));
}

// Build and cache output that lives next to tests and is safe to clear.
const GENERATED = /(?:^|\/)(?:__pycache__|\.pytest_cache|node_modules|coverage|\.cache|tmp|temp|dist|build|out)(?:\/|$)|\.(?:pyc|pyo|log|tmp)$/;

// Judged on the path the word leads to: build/../unit is unit, and every name of
// a brace list has to be output.
function isGenerated(word) {
  if (!GENERATED.test(word)) return false;
  try { return expandBraces(word, { left: MAX_SPELLED }).every(w => GENERATED.test(path.posix.normalize(w))); } catch (e) { return unlessTooMuch(e, false); }
}

function deletesInTestDir(placed) {
  return placed.some(({ part, dir, moved }) => {
    if (!moved || !DELETE_VERB.test(part)) return false;
    return operandPaths(part, dir).some(({ word, abs }) => TEST_PATH.test(abs) && !isGenerated(word));
  });
}

// The checks above look for a delete verb in the text. This one reads the line
// the way a shell does and asks, for each program that deletes, whether an
// operand is a test once it is resolved against the folder the program runs in.
// It only ever adds a refusal, and it runs nothing.

const FILE_DELETERS = new Set(['rm', 'grm', 'srm', 'safe-rm', 'unlink', 'gunlink', 'shred', 'gshred', 'trash', 'trash-put',
  'rimraf', 'del', 'del-cli', 'trash-cli', 'premove']);
// What a package runner can start by its own name. npm rm and yarn unlink
// remove a dependency, so rm and unlink are not here.
const PACKAGE_DELETERS = new Set(['rimraf', 'del-cli', 'trash-cli', 'premove']);
// Programs that start the program named after their options. values, long: as in
// readOptions. skip: operands of their own.
const DURATION = { values: 'sk', long: { signal: 's', 'kill-after': 'k' }, skip: 1 };
const STARTERS = {
  sudo: { values: 'CDghpRrTtUu', long: { user: 'u', group: 'g', chdir: 'D', host: 'h', prompt: 'p', chroot: 'R', role: 'r', type: 't', 'other-user': 'U' } },
  doas: { values: 'uC' }, env: { values: 'uCSP', long: { unset: 'u', chdir: 'C', 'split-string': 'S' } },
  nice: { values: 'n', long: { adjustment: 'n' } }, ionice: { values: 'cnp', long: { class: 'c', classdata: 'n' } }, timeout: DURATION, gtimeout: DURATION,
  stdbuf: { values: 'ioe', long: { input: 'i', output: 'o', error: 'e' } }, exec: { values: 'a' }, time: { values: 'fo', long: { format: 'f', output: 'o' } },
  caffeinate: { values: 'tw' }, flock: { values: 'wE', long: { timeout: 'w', wait: 'w', 'conflict-exit-code': 'E' }, skip: 1 },
  watch: { values: 'n', long: { interval: 'n' } }, dotenv: { values: 'evc' }, script: { values: 'tTc', long: { command: 'c' }, skip: 1 },
  nohup: {}, command: {}, builtin: {}, noglob: {}, nocorrect: {}, setsid: {}, arch: {}, chronic: {}, unbuffer: {}, busybox: {}, toybox: {}, shx: {}, 'cross-env': {},
};
// The ones the shell runs itself, so a cd after them moves the shell.
const IN_SHELL = new Set(['command', 'builtin', 'noglob', 'nocorrect', 'time']);
// Commands of the shell, known by this spelling only: CD is another program.
const BUILTINS = new Set(['cd', 'pushd', 'popd', 'eval', 'trap', 'export', 'declare', 'local', 'typeset', 'readonly', 'read', 'mapfile', 'readarray', 'set', 'exit', 'return']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'su', 'cross-env-shell']);
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'corepack']);
const RUNNER_LONG = { package: 'p', dir: 'C', cwd: 'C', filter: 'F', workspace: '=', prefix: '=', call: 'c' };
const GREP = { values: 'efABCmdD', long: { regexp: 'e', file: 'f', 'max-count': 'm', include: '=', exclude: '=', 'exclude-dir': '=', 'after-context': 'A', 'before-context': 'B', context: 'C', 'invert-match': 'v' } };
const RIPGREP = { values: 'efgtTABCMmjrdE', long: { ...GREP.long, glob: 'g', iglob: 'g', type: 't', 'type-not': 'T', threads: 'j', replace: 'r', 'max-depth': 'd', files: 'files' } };
const SEARCHERS = { grep: GREP, egrep: GREP, fgrep: GREP, ggrep: GREP, rg: RIPGREP, ag: { ...GREP, values: 'ABCGmp' }, ack: GREP };
const FD = { values: 'edtEcjSo', long: { extension: 'e', 'max-depth': 'd', type: 't', exclude: 'E', color: 'c', threads: 'j', size: 'S', owner: 'o', 'base-directory': '=', 'search-path': '=', 'changed-within': '=', 'changed-before': '=' } };
// Options of git's subcommands. -O of grep names the program that gets the files.
const GIT_OPTIONS = {
  rm: { long: { 'dry-run': 'n', 'pathspec-from-file': '=' } },
  clean: { values: 'e', long: { 'dry-run': 'n', force: 'f', exclude: 'e' } },
  mv: { long: { 'dry-run': 'n' } },
  grep: { values: 'efABCm', optional: 'O', long: { 'open-files-in-pager': 'O', 'after-context': 'A', 'before-context': 'B', context: 'C', 'max-count': 'm', 'max-depth': '=', threads: '=', parent: '=' } },
  'ls-files': { values: 'xX', long: { exclude: 'x', 'exclude-from': 'X', 'exclude-per-directory': '=', ignored: 'i' } },
  diff: { values: 'SGOlU', long: {} },
};
const OPENS = new Set(['{', 'if', 'while', 'until']);
const CLOSES = new Set(['}', 'fi', 'done']);
const HEADS = new Set(['for', 'select', 'case']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}', 'coproc']);
const XARGS = { values: 'adEIJLnPRSs', optional: 'iel', long: { 'arg-file': 'a', delimiter: 'd', 'max-args': 'n', 'max-procs': 'P', 'max-chars': 's', 'max-lines': 'l', replace: 'i', eof: 'e', 'process-slot-var': '=' } };
const PARALLEL = { values: 'jPnNISa', long: { jobs: 'j', 'max-args': 'n', 'max-procs': 'P', 'arg-file': 'a', colsep: '=', delay: '=', timeout: '=', joblog: '=', retries: '=' } };
// Options of the programs that can run a package's script by its path.
const NODE = { values: 'erpC', long: { eval: 'e', print: 'p', require: 'r', import: '=', 'input-type': '=', loader: '=', conditions: 'C', 'env-file': '=' } };

// Options as a program reads them. values: letters that take the rest of their
// word or the next one. optional: letters that take the rest of their word.
// long: name -> its letter, '=' for a name that takes a value, or another name.
// A long name may be shortened, unless exact is set. stop: the first operand ends the options.
function readOptions(args, spec, stop = false) {
  charge(1, args.length);
  const { given, operands, next } = optionsFrom(args, 0, spec, stop);
  const rest = args.slice(next);
  return { given, rest, operands: stop ? rest : rest.length ? operands.concat(rest) : operands };
}

// The same from a place in the list, and the place after the options.
function optionsFrom(args, from, { values = '', optional = '', long = {}, exact = false } = {}, stop = false) {
  const given = new Map();
  const add = (key, value) => { if (given.has(key)) given.get(key).push(value); else given.set(key, [value]); };
  const operands = [];
  let i = from;
  for (; i < args.length; i++) {
    const word = args[i];
    charge(1);
    if (word === '--') { i++; break; }
    if (word[0] !== '-' || word === '-') { if (stop) break; operands.push(word); continue; }
    if (word[1] === '-') {
      const eq = word.indexOf('=');
      const name = word.slice(2, eq < 0 ? undefined : eq);
      const full = Object.hasOwn(long, name) ? name : name.length > 1 && !exact ? Object.keys(long).find(n => n.startsWith(name)) : undefined;
      const key = full === undefined ? name : long[full] === '=' ? full : long[full];
      if (eq >= 0) add(key, word.slice(eq + 1));
      else add(key, full !== undefined && (long[full] === '=' || values.includes(key)) ? args[++i] ?? '' : '');
      continue;
    }
    for (let k = 1; k < word.length; k++) {
      charge(1);
      if (values.includes(word[k])) { add(word[k], k + 1 < word.length ? word.slice(k + 1) : args[++i] ?? ''); break; }
      if (optional.includes(word[k])) { add(word[k], word.slice(k + 1)); break; }
      add(word[k], '');
    }
  }
  return { given, operands, next: i };
}

// A file can also be lost without a delete: a program empties it, links it to
// the null device, or takes it away while it syncs or packs. EMPTIES and REMOVES
// hold those programs. Each entry returns the operands that are lost that way, from
// its words and from
//   nothing   whether its input is empty
//   feed      the stand-in for the tests that come before it in a pipeline
//   isNull    whether a name is the null device, or an input that is empty
//   sameWord  every name that the word of a name stands for, as $f does in a loop
//   isZero    whether a size is zero
const withGnuNames = (table) => new Map(Object.entries(table).flatMap(([name, value]) => [[name, value], ['g' + name, value]]));
// Programs that may print nothing: true for those that never print anything, so a
// redirect of theirs leaves an empty file, 'input' for those that print their input
// and take files to write, and the options of those that print the files they read.
const PRINTS = new Map([
  ...[':', 'true', 'gtrue', 'false', 'gfalse', 'test', 'gtest', '[', 'sleep', 'gsleep', 'wait', 'unset', 'shift', 'touch', 'gtouch'].map(name => [name, true]),
  ...['tee', 'gtee', 'sponge'].map(name => [name, 'input']),
  ...withGnuNames({ cat: {}, tac: {}, rev: {}, head: { values: 'nc', long: { lines: 'n', bytes: 'c' } }, tail: { values: 'nc', long: { lines: 'n', bytes: 'c' }, follows: true }, sort: { values: 'kotST' }, uniq: { values: 'fsw' } }),
]);
// Of those, the ones that cannot fail either, so they write no errors.
const NEVER_FAILS = new Set([':', 'true', 'gtrue', 'false', 'gfalse']);
// The shapes of echo and printf that leave a file with no text. Nothing else is
// worked out: any other format, escape or argument counts as text.
//   echo     no words, or empty ones, after -n, -e and -E. afterEmpty: how many
//            words follow the first empty one, and so are no options
//   echo -e  the same, or one word of \n, which may end in \c
//   printf   no words, or a format of %s, %b and \n, which may end in \c, with no
//            other word but empty ones
//   printf   %b with the one word \n or \c
const NO_TEXT = /^\n*$/;
const ONLY_LINE_ENDS = /^(?:\n|\\n)*(?:\\c)?$/;
const EMPTY_FORMAT = /^(?:\n|\\n|%[sb])*(?:\\c)?$/;
function printsNoText(program, args, afterEmpty) {
  if (program === 'echo') {
    let from = 0;
    while (args.length - from > Math.max(afterEmpty, 0) && /^-[neE]+$/.test(args[from])) from++;
    const words = args.slice(from);
    return words.every(a => NO_TEXT.test(a)) || (words.length === 1 && ONLY_LINE_ENDS.test(words[0]) && args.slice(0, from).some(a => a.includes('e')));
  }
  const words = args[0] === '--' ? args.slice(1) : args;
  return words.length === 0 || (words.length === 1 && EMPTY_FORMAT.test(words[0])) || (words.length === 2 && words[0] === '%b' && /^\\[nc]$/.test(words[1]));
}
// The program a word names, and not a script or a file of the project with its
// name: ./scripts/test.js is no test, and bin/true no true.
const SYSTEM_PROGRAM = /^(?:\/(?:usr\/|usr\/local\/|opt\/homebrew\/|opt\/local\/)?s?bin|(?:.*\/)?node_modules\/\.bin|\/.*\/gnubin)\/[^/]+$/;
const isItself = (word) => !/\.[cm]?js$/i.test(word) && (!word.includes('/') || SYSTEM_PROGRAM.test(word));
const ZERO_SIZE = /^<?0+[a-z]*$/i;
// Files that are made empty on purpose. No runner looks for tests in them.
const MADE_EMPTY = /(?:^|\/)(?:__init__\.py|py\.typed|\.(?:git)?keep)$/i;

// The last operand of cp, install and ln when the one before it is the null device.
const ontoItsTarget = (spec) => (args, { isNull, sameWord }) => {
  const { given, operands } = readOptions(args, spec);
  if (operands.length < 2 || given.has('t')) return [];
  const targets = sameWord(operands[operands.length - 1]);
  const source = operands[operands.length - 1 - targets.length];
  return source !== undefined && isNull(source) ? targets.filter(t => !t.endsWith('/')) : [];
};
const intoItsTargets = (args, { nothing }) => {
  if (!nothing) return [];
  const { given, operands } = readOptions(args, { long: { append: 'a' } });
  return given.has('a') ? [] : operands;
};
const EMPTIES = withGnuNames({
  cp: ontoItsTarget({ values: 'tS', long: { 'target-directory': 't', suffix: 'S' } }),
  ln: ontoItsTarget({ values: 'tS', long: { 'target-directory': 't', suffix: 'S' } }),
  install: ontoItsTarget({ values: 'tSmog', long: { 'target-directory': 't', suffix: 'S', mode: 'm', owner: 'o', group: 'g' } }),
  tee: intoItsTargets,
  sponge: intoItsTargets,
  truncate: (args, { isNull, isZero }) => {
    const { given, operands } = readOptions(args, { values: 'sr', long: { size: 's', reference: 'r' } });
    return given.get('s')?.some(isZero) || given.get('r')?.some(isNull) ? operands : [];
  },
  dd: (args, { isNull, isZero, nothing }) => {
    const given = new Map(args.map(a => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
    const empty = given.has('if') ? isNull(given.get('if')) : nothing;
    const part = /notrunc/.test(given.get('conv')) || !/^0*$/.test(given.get('seek') ?? given.get('oseek') ?? '');
    return !part && (empty || isZero(given.get('count') ?? '')) ? args.filter(a => a.startsWith('of=')).map(a => a.slice(3)) : [];
  },
});

// host:path, s3://bucket and remote:path are not on this machine.
const isRemote = (name) => /^[^/]+:/.test(name);
const onThisMachine = (names) => names.filter(n => !isRemote(n));
const RSYNC = { values: 'efBTM@', exact: true, long: Object.fromEntries(('exclude include exclude-from include-from files-from filter rsh rsync-path temp-dir partial-dir backup-dir suffix chmod chown usermap groupmap log-file log-file-format out-format ' +
  'max-size min-size max-delete max-alloc bwlimit timeout contimeout port address sockopts password-file early-input compare-dest copy-dest link-dest block-size modify-window info debug iconv skip-compress compress-level compress-choice ' +
  'checksum-choice checksum-seed stop-at stop-after time-limit remote-option outbuf protocol write-batch only-write-batch read-batch').split(' ').map(name => [name, '='])) };
const CLOUD = { values: '', exact: true, long: Object.fromEntries(('transfers checkers exclude include filter exclude-from include-from filter-from files-from config bwlimit log-file log-level max-age min-age max-size min-size max-delete ' +
  'max-transfer backup-dir suffix compare-dest copy-dest retries stats timeout contimeout tpslimit buffer-size profile region endpoint-url acl storage-class sse').split(' ').map(name => [name, '='])) };
// sync SOURCE TARGET, move SOURCE TARGET, delete TARGET.
const cloudCopy = (args, { sameWord }, syncDeletes) => {
  const { given, operands } = readOptions(args, CLOUD);
  const at = operands.findIndex(w => /^(?:sync|move|moveto|mv|purge|delete|deletefile)$/.test(w));
  if (at < 0 || given.has('n') || given.has('dry-run') || given.has('dryrun')) return [];
  const sync = operands[at] === 'sync';
  const name = operands[at + (sync ? 2 : 1)];
  return name === undefined || (sync && !syncDeletes(given)) ? [] : onThisMachine(sameWord(name));
};
// Archivers that take a command first and the archive next: moves is the command
// that deletes what it packs, deletes the option that does so.
const packer = (moves, deletes) => (args) => {
  const operands = args.filter(a => a[0] !== '-');
  if (!moves.test(operands[0] ?? '') && !(/^[auf]$/i.test(operands[0] ?? '') && args.some(a => deletes.test(a)))) return [];
  return operands.slice(2).concat(args.flatMap(a => a.match(/^-i[^!]{0,3}!([^]+)$/i)?.[1] ?? []));
};
const SEVEN_ZIP = packer(/^(?!)/, /^-sdel$/i);
const RAR = packer(/^mf?$/i, /^-d[frw]$/i);
// Compressors put a packed file in the place of the one they read. remover: the
// option that asks for it, for those that keep the file without one.
const compressor = (values, remover) => (args) => {
  const { given, operands } = readOptions(args, { values, long: { keep: 'k', stdout: 'c', 'to-stdout': 'c', decompress: 'd', uncompress: 'd', test: 't', list: 'l', help: 'h', version: 'V', suffix: 'S' } });
  if (['c', 'd', 't', 'l', 'h', 'V'].some(o => given.has(o))) return [];
  return (remover ? remover.some(o => given.has(o)) : !given.has('k')) ? operands : [];
};
const REMOVES = new Map(Object.entries({
  rsync: (args, { feed, sameWord }) => {
    const { given, operands } = readOptions(args, RSYNC);
    if (given.has('n') || given.has('dry-run') || given.has('list-only')) return [];
    const lost = operands.length > 1 && [...given.keys()].some(o => /^del(?:ete)?(?:-|$)/.test(o)) ? sameWord(operands[operands.length - 1]) : [];
    if (!given.has('remove-source-files') && !given.has('remove-sent-files')) return onThisMachine(lost);
    return onThisMachine(lost.concat(operands.slice(0, -1), feed && given.get('files-from')?.includes('-') ? feed : []));
  },
  rclone: (args, io) => cloudCopy(args, io, () => true),
  aws: (args, io) => args.includes('s3') ? cloudCopy(args.slice(args.indexOf('s3') + 1), io, given => given.has('delete')) : [],
  zip: (args, { feed }) => {
    // -x and -i take a list of names, up to the next option or an @.
    const words = [];
    for (let i = 0; i < args.length; i++) {
      words.push(args[i]);
      if (/^-(?:[a-zA-Z]*[xi]|-exclude|-include)$/.test(args[i])) { while (i + 1 < args.length && args[i + 1][0] !== '-' && args[i + 1] !== '@') i++; }
    }
    const { given, operands } = readOptions(words, { values: 'bnPstZO', long: { move: 'm' } });
    return given.has('m') ? operands.slice(1).concat(feed && (given.has('@') || operands.includes('@')) ? feed : []) : [];
  },
  '7z': SEVEN_ZIP, '7za': SEVEN_ZIP, '7zr': SEVEN_ZIP, '7zz': SEVEN_ZIP, rar: RAR,
  gzip: compressor('S'), pigz: compressor('pbSIJ'), bzip2: compressor(''), pbzip2: compressor(''), lbzip2: compressor('n'), xz: compressor('STFCM'), lzma: compressor('STFCM'), lzip: compressor('bmsSo'), compress: compressor('b'), p7zip: compressor(''),
  zstd: compressor('oD', ['rm']), zstdmt: compressor('oD', ['rm']), pzstd: compressor('oDp', ['rm']), lz4: compressor('', ['rm']), brotli: compressor('oqwSD', ['j', 'rm']), lzop: compressor('oSp', ['U', 'delete', 'unlink']),
}));
const TAKES = new Map([...EMPTIES, ...REMOVES]);
const TAR = { values: 'fCXTbgKLNVIH', long: { file: 'f', directory: 'C', 'exclude-from': 'X', 'files-from': 'T', 'blocking-factor': 'b', 'listed-incremental': 'g', 'starting-file': 'K', 'tape-length': 'L', newer: 'N', label: 'V', 'use-compress-program': 'I',
  format: 'H', create: 'c', append: 'r', update: 'u', 'remove-files': 'remove-files', exclude: '=', transform: '=', xform: '=', owner: '=', group: '=', mode: '=', mtime: '=', sort: '=', 'newer-mtime': '=', 'strip-components': '=', suffix: '=', warning: '=' } };

// Output that is not in GENERATED because the checks above refuse it after a cd.
const MORE_OUTPUT = /(?:^|\/)(?:bin|obj|target|htmlcov|test-results|playwright-report|\.(?:nyc_output|next|mypy_cache|ruff_cache|hypothesis|turbo|vitest|tox|DS_Store)|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)(?:\/|$)|\.(?:sw[op]|tsbuildinfo|orig|rej)$/;
const isOutput = (p) => GENERATED.test(p) || MORE_OUTPUT.test(p);

// Stand-ins inside a word: text the line does not show, an item of a search
// that is a test (its path, or its bare name as ls prints it), and a brace list
// the shell expands.
const HIDDEN = '\0';
const TEST_ITEM = '\x01';
const TEST_NAME_ITEM = '\x06';
const ITEM = /[\x01\x05\x06]/;
const [OPEN, COMMA, CLOSE] = ['\x02', '\x03', '\x04'];
const withBraces = (name) => name.replace(/[\x02-\x04]/g, c => '{,}'[c.charCodeAt(0) - 2]);
// A name that a loop reads from a list given after its done.
const LATER = '\x05';
// How much one line may hold: scripts inside scripts, $( ) inside $( ), and
// characters of all the names that its brace lists and variables stand for. A
// line beyond that is refused, because what it does was not read to the end.
const MAX_SCRIPTS = 16;
const MAX_NESTED = 200;
const MAX_SPELLED = 2 * 1024 * 1024;
const notFollowed = () => new TooDeep('a command that holds more scripts, substitutions or names than can be followed');
const lengthOf = (names) => names.reduce((sum, n) => sum + n.length, 0);
function spend(budget, amount) {
  charge(0, amount);
  budget.left -= amount;
  if (budget.left < 0) throw notFollowed();
}

// Every start with every end.
function combine(starts, ends, budget) {
  if (starts.length === 1 && ends.length === 1) return [starts[0] + ends[0]];
  // At least four for each name: a short or an empty name costs as much to hold as its characters do.
  spend(budget, Math.max(4 * starts.length * ends.length, starts.length * lengthOf(ends) + ends.length * lengthOf(starts)));
  return starts.flatMap(a => ends.map(b => a + b));
}

// Every name a word with brace lists stands for. Braces without a comma, or
// without an end, are characters of the name.
function expandBraces(word, budget, [open, comma, close] = ['{', ',', '}']) {
  charge(1, 2 * word.length);
  if (!word.includes(comma)) return [word];
  const stack = [{ lists: [], names: [''] }];
  const add = (names) => { const top = stack[stack.length - 1]; top.names = combine(top.names, names, budget); };
  for (const part of word.split(new RegExp(`([${open}${comma}${close}])`))) {
    charge(1);
    const top = stack[stack.length - 1];
    if (part === open) stack.push({ lists: [], names: [''] });
    else if (part === comma && stack.length > 1) { top.lists.push(top.names); top.names = ['']; } else if (part === close && stack.length > 1) {
      stack.pop();
      add(top.lists.length ? [...top.lists, top.names].flat() : top.names.map(n => open + n + close));
    } else if (part) add([part]);
  }
  while (stack.length > 1) {
    const { lists, names } = stack.pop();
    add([open]);
    for (const list of [...lists, names]) { if (list !== lists[0] && lists.length) add([comma]); add(list); }
  }
  return stack[0].names;
}

const WORD_RUN = /[^\s;&|<>()"'`\\${},~]+/y;
const QUOTED_RUN = /[^"\\$`]+/y;
const BRACED_RUN = /[^}\\$`"']+/y;
const PARAMETER = /\$(?:\{[#!]?(\w+|[@*])(?:\[[@*\w]*\])?|(\w+|[@*#?$!-]))/y;
const OTHERWISE = /:?[-=]/y;
const NO_ARGUMENTS = /\(\s*\)/y;
const ASSIGNMENT = /\w+\+?=/y;
const runAt = (pattern, text, i) => { pattern.lastIndex = i; return pattern.exec(text); };
// A word is its text when that is the only name it stands for, or { names, bare }.
const bareOf = (word) => typeof word === 'string' ? word : word.bare;
const namesOf = (word) => typeof word === 'string' ? [word] : word.names;

// Puts the plain words from i on into words, and returns where the first
// character that is none of them stands. The number of a descriptor (2>) belongs
// to its redirect and is left out.
function takeWords(text, i, words) {
  for (;;) {
    while (text.charCodeAt(i) === SPACE) i++;
    const code = text.charCodeAt(i);
    if (CHARACTERS[code] !== PLAIN || code === HASH) return i;
    charge(1);
    const end = plainEnd(text, i);
    if (end < text.length && CHARACTERS[text.charCodeAt(end)] !== ENDS_WORD) return i;
    const word = text.slice(i, end);
    if ((text[end] !== '>' && text[end] !== '<') || !/^\d+$/.test(word)) words.push(word);
    i = end;
  }
}

// The number right before the redirect at i, as in 2>, or -1.
function descriptorBefore(text, i) {
  let from = i;
  while (from > 0 && text.charCodeAt(from - 1) >= 48 && text.charCodeAt(from - 1) <= 57) from--;
  return from < i && (from === 0 || CHARACTERS[text.charCodeAt(from - 1)] === ENDS_WORD) ? Number(text.slice(from, i)) : -1;
}

const TEST_FOLDERS = ['test', 'tests', '__tests__', 'spec', 'specs'];
const LONGEST_FOLDER = 9;
// A folder name of tests, or a glob that matches one and has three characters
// of its own, so that * and t* are not read as tests.
function namesTestFolder(name) {
  if (TEST_DIR_NAME.test(name)) return true;
  if (!/[*?[]/.test(name)) return false;
  const parts = name.toLowerCase().match(/\*+|\[[!^]?[\w-]+\]|[^]/g);
  if (parts.filter(p => p[0] !== '*').length > LONGEST_FOLDER || parts.filter(p => !/^[*?]/.test(p)).length < 3) return false;
  charge(96); // a pattern to build
  const pattern = parts.map(p => p[0] === '*' ? '.*' : p === '?' ? '.' : p.length > 1 ? p.replace('[!', '[^') : /\w/.test(p) ? p : '\\' + p).join('');
  try { const re = new RegExp(`^${pattern}$`); return TEST_FOLDERS.some(f => re.test(f)); } catch { return false; }
}

// 'test', 'output' or 'other' for a path inside a project. Output below a test
// folder is output, and so are tests inside a folder of output, such as
// dist/test. A package can be called build, so build counts there only when it
// comes first. A path that ends in / is a folder.
function kindOf(p, insideOutput = true) {
  charge(2, p.length);
  const names = p.split('/').filter(n => n && n !== '.');
  const last = names.length - 1;
  const folder = p.endsWith('/');
  const at = names.findIndex((n, i) => namesTestFolder(n) || (i < last || folder ? /.\.tests?$/i.test(n) : testToken(n)));
  if (at < 0) return isOutput(names.join('/')) ? 'output' : 'other';
  if (isOutput(names.slice(at + 1).join('/')) || (at === last && /\.(?:log|tmp|py[co])$/.test(names[at]))) return 'output';
  return insideOutput && names.slice(0, at).some((n, i) => n === 'build' ? i === 0 : GENERATED.test(n)) ? 'output' : 'test';
}

// kindOf for a folder, built up name by name, so that a cd into a folder does
// not read the whole path again. Each step is kept with the folder it leads to.
const factsOf = (name) => ({
  test: namesTestFolder(name) || /.\.tests?$/i.test(name), // as the name of a folder
  within: isOutput(name + '/x'), // all below it is output
  output: isOutput(name),
  generated: GENERATED.test(name),
  cleared: /\.(?:log|tmp|py[co])$/.test(name),
});
const NO_NAMES = { count: 0, test: false, within: false, last: null, lastIsTest: false, generated: false };
function withName(trail, name, facts) {
  const starts = facts.test && !trail.test;
  return {
    count: trail.count + 1,
    test: trail.test || facts.test,
    within: starts ? false : trail.within || facts.within,
    last: facts,
    lastIsTest: starts,
    generated: trail.generated || (!trail.test && !facts.test && (name === 'build' ? trail.count === 0 : facts.generated)),
  };
}
function kindOfTrail({ test, within, last, lastIsTest, generated }, insideOutput) {
  if (!test) return within || last?.output ? 'output' : 'other';
  if (lastIsTest ? last.cleared : within || last.output) return 'output';
  return insideOutput && generated ? 'output' : 'test';
}

const slashes = (p) => p.replace(/\\/g, '/');
const homeFolder = () => { const home = slashes(process.env.HOME || process.env.USERPROFILE || ''); return home && path.posix.normalize(home).replace(/\/$/, ''); };
const isInside = (p, folder) => p === folder || p.startsWith(folder === '/' ? '/' : folder + '/');
const TEMP_FOLDER = /^(?:(?:\/private)?\/(?:var\/)?tmp|(?:\/private)?\/var\/folders\/[^/]+\/[^/]+\/T)(?=\/|$)/;
function tempFolder(p) {
  const named = p.match(TEMP_FOLDER);
  if (named) return named[0];
  const own = slashes(require('os').tmpdir());
  return isInside(p, own) ? own : null;
}

// The part of an absolute path that says what it is. A folder directly in the
// home or temp folder is a project or scratch space whatever it is called.
function withoutContainer(abs) {
  const home = homeFolder();
  const container = tempFolder(abs) ?? (home && isInside(abs, home) ? home : null);
  return container === null ? abs : abs.slice(container.length).split('/').slice(2).join('/');
}

// The git repository the working folder is in, asked for only when a folder on
// the way there is named like tests: ~/test/app is a project, app/tests is not.
function projectRoot(cwd) {
  const base = path.resolve(cwd || process.cwd());
  if (!slashes(base).split('/').some(namesTestFolder)) return null;
  for (let dir = base; ; dir = path.dirname(dir)) {
    if (slashes(dir) === homeFolder() || dir === path.dirname(dir)) return null;
    try { disk.stat(path.join(dir, '.git')); return slashes(dir); } catch { /* not here */ }
  }
}

// 'delete-test', 'rename-test' or null for a whole line.
function readVerdict(line, cwd, root) {
  const base = slashes(path.resolve(cwd || process.cwd()));
  const baseIsTest = !root && kindOf(withoutContainer(base) + '/', false) === 'test';
  let verdict = null;
  let deletesLater = false;
  const budget = { left: MAX_SPELLED };
  const deeper = (depth) => { if (depth >= MAX_SCRIPTS) throw notFollowed(); return depth + 1; };
  const report = (found) => { if (found && verdict !== 'delete-test') verdict = found; };

  const kindOfAbsolute = (abs) => {
    if (root && isInside(abs, root)) return kindOf(abs.slice(root.length));
    if (!root && !baseIsTest && isInside(abs, base)) return kindOf(abs.slice(base.length));
    const temp = tempFolder(abs);
    return temp !== null && !isInside(base, temp) ? 'other' : kindOf(withoutContainer(abs), false);
  };
  const isAbsolute = (p) => /^(?:\/|[A-Za-z]:\/)/.test(p);
  const resolveIn = (folder, p) => {
    charge(1, p.length + (folder.abs?.length ?? 0) * 0.75);
    if (isAbsolute(p)) return path.posix.normalize(p).replace(/(.)\/$/, '$1');
    return folder.abs === null || p[0] === HIDDEN || ITEM.test(p[0]) ? null : path.posix.join(folder.abs, p).replace(/(.)\/$/, '$1');
  };
  const known = new Map(); // name -> factsOf
  const factsAbout = (name) => { let facts = known.get(name); if (!facts) known.set(name, facts = factsOf(name)); return facts; };
  const tooLong = (abs) => { if (abs.length > MAX_DIR_LENGTH) throw new TooDeep('a command that changes into a directory deeper than can be followed'); };
  // trail: the names below the project, for a folder inside it. below: folders
  // already entered from here. kinds: operands already judged here.
  const places = new Map(); // path -> what folderAt found out about it
  const folderAt = (abs) => {
    if (abs === null) return { abs, kind: 'other', trail: null, below: null, kinds: null };
    tooLong(abs);
    charge(1, abs.length / 4);
    let place = places.get(abs);
    if (place === undefined) {
      charge(8, 2 * abs.length);
      const top = root && isInside(abs, root) ? root : !root && !baseIsTest && isInside(abs, base) ? base : null;
      let trail = null;
      if (top !== null) { trail = NO_NAMES; for (const name of abs.slice(top.length).split('/')) if (name && name !== '.') trail = withName(trail, name, factsAbout(name)); }
      places.set(abs, place = { kind: trail ? kindOfTrail(trail, true) : kindOfAbsolute(abs + '/'), trail });
    }
    return { abs, kind: place.kind, trail: place.trail, below: null, kinds: null };
  };
  const folderAbove = (folder) => folder.above ??= folderAt(path.posix.dirname(folder.abs));
  // One plain name down from a folder inside the project.
  const folderBelow = (folder, name) => {
    let next = folder.below?.get(name);
    if (next) return next;
    const abs = `${folder.abs}/${name}`;
    charge(4, abs.length / 2);
    tooLong(abs);
    const trail = withName(folder.trail, name, factsAbout(name));
    next = { abs, kind: kindOfTrail(trail, true), trail, below: null, kinds: null, above: folder, name };
    (folder.below ??= new Map()).set(name, next);
    return next;
  };
  const isPlainName = (p) => !p.includes('/') && p !== '' && p !== '.' && p !== '..' && p[0] !== HIDDEN && !ITEM.test(p[0]);
  const containers = new Set(['tmp', 'T', ...[homeFolder(), slashes(require('os').tmpdir())].map(p => path.posix.basename(p))]);
  // A folder that only holds projects or scratch space says nothing about the names in it.
  const holdsProjects = (folder) => {
    // Below a folder that holds none, only a folder with the name of the home or a temp folder can.
    if (folder.holds === undefined && folder.name !== undefined && !containers.has(folder.name) && !holdsProjects(folder.above)) folder.holds = false;
    if (folder.holds === undefined) {
      const temp = folder.abs === null ? null : tempFolder(folder.abs);
      folder.holds = folder.abs !== null && ((temp !== null && !isInside(base, temp)) || withoutContainer(folder.abs) === '');
    }
    return folder.holds;
  };
  const kindIn = (folder, operand) => {
    const kinds = folder.kinds ??= new Map();
    let kind = kinds.get(operand);
    if (kind === undefined) kinds.set(operand, kind = judgeIn(folder, operand));
    return kind;
  };
  const judgeIn = (folder, operand) => {
    if (!operand) return 'other';
    const item = operand.search(ITEM);
    if (item >= 0) {
      const mark = operand[item];
      // The item by itself is the test. In dist/{} it is a name in dist.
      if (/^(?:\.\/)*$/.test(operand.slice(0, item))) return !/^(?:\/|$)/.test(operand.slice(item + 1)) ? 'other' : mark === LATER ? 'later' : 'test';
      const kind = kindIn(folder, operand.slice(0, item) + (mark === TEST_NAME_ITEM ? 'x.js' : 'tests/x.test.js') + operand.slice(item + 1).replace(/[\x01\x05\x06]/g, 'x'));
      return kind === 'test' && mark === LATER ? 'later' : kind;
    }
    const p = path.posix.normalize(operand);
    if (p[0] === HIDDEN) return kindOf(p);
    if (isAbsolute(p)) return kindOfAbsolute(p);
    if (/^\.\.(?:\/|$)/.test(p)) {
      if (folder.abs === null) return kindOf(p);
      let at = 0;
      for (; p.startsWith('..', at) && /^\/?$/.test(p[at + 2] ?? ''); at += 3) folder = folderAbove(folder);
      return kindIn(folder, p.slice(at) || '.');
    }
    if (holdsProjects(folder)) {
      // What kindOfAbsolute says about a name in the session's own folder, without the way there.
      if (folder.abs === base && !root && !baseIsTest) return kindOf(p.replace(/(.)\/$/, '$1'));
      return kindOfAbsolute(resolveIn(folder, p));
    }
    if (folder.kind === 'other') return kindOf(p);
    return folder.kind === 'test' && isOutput(p) ? 'output' : folder.kind;
  };
  // or: the folders the shell is in when a cd on the line did not work.
  const isTest = (folder, operand) => kindIn(folder, operand) === 'test' || (folder.or !== undefined && folder.or.some(f => kindIn(f, operand) === 'test'));
  // What a list of these names feeds to the next program: false, or the
  // stand-in for one of its tests.
  const textKinds = new Map();
  const kindOfText = (name) => { charge(1, name.length); let kind = textKinds.get(name); if (!kind) textKinds.set(name, kind = kindOf(name)); return kind; };
  const itemOf = (folder, names) => names.some(n => kindOfText(n) === 'test' || ITEM.test(n) && isTest(folder, n)) ? TEST_ITEM : names.some(n => isTest(folder, n)) && TEST_NAME_ITEM;

  const deletes = (operands, folder) => {
    let found = false;
    for (const w of operands) {
      charge(1);
      const kind = kindIn(folder, w);
      if (kind === 'later') deletesLater = true;
      else if (kind === 'test' || (folder.or !== undefined && isTest(folder, w))) found = true;
    }
    return found;
  };

  // What a program or a redirect takes away. A garbled text is not read for it.
  const loses = (names, folder, state) => { if (names.length && !state.garbled && deletes(names, folder)) report('delete-test'); };
  const empties = (names, folder, state) => { if (deletes(names, folder)) loses(names.filter(n => !MADE_EMPTY.test(n)), folder, state); };
  // doubted: words of the command that come from a value the line does not fix; see fixed.
  const isNull = (folder, name, nothing, doubted) => {
    charge(1, name.length);
    if (doubted?.has(name)) return false;
    if (nothing && /^(?:-|\/dev\/(?:stdin|fd\/0)|\/proc\/self\/fd\/0)$/.test(name)) return true;
    return /null$/i.test(name) && resolveIn(folder, name)?.toLowerCase() === '/dev/null';
  };
  // Whether cat, head and the like print nothing: no operand of theirs is anything but the null device.
  const passesNothing = (spec, args, folder, { nothing, clobber, lists, doubted }) => {
    charge(2 * args.length);
    if (lists === false || args.some(a => /^--(?:help|version)$/.test(a)) || (spec.follows && args.some(a => /^(?:-[a-zA-Z0-9]*[fF]|--follow)/.test(a)))) return false;
    let any = lists === true;
    let ended = false; // after --, which makes every other word an operand
    for (let i = 0; i < args.length; i++) {
      const { given, next } = ended ? { given: new Map(), next: i } : optionsFrom(args, i, spec, true);
      ended ||= next > i && args[next - 1] === '--';
      // head -n 0, head -c0 and head -0, but not head -10.
      if (spec.values === 'nc' && !doubted?.option && (['n', 'c'].some(o => given.get(o)?.some(size => /^0+[a-z]*$/i.test(size) && !doubted?.has(size))) || (given.has('0') && ![...given.keys()].some(o => /[1-9]/.test(o))))) return true;
      i = next;
      if (i >= args.length) break;
      if (args[i] === clobber) continue;
      if (!isNull(folder, args[i], nothing, doubted)) return false;
      any = true;
    }
    return any || Boolean(nothing);
  };

  // state: folder, vars (name -> the values it can have), stack (pushd), garbled,
  // maybe (in a branch, a loop or a pipeline, or after && or ||), doubt (a script put
  // together from values the line does not fix).
  const inner = (state) => ({ ...state, vars: Object.create(state.vars) });

  // What a command reads from is known only where the line says it: as a word, or as a
  // variable that is set once, outright, to plain text. fixed says so for each name
  // that was set. Every other value (a loop, a branch, a parameter, an element, an
  // item) leaves the command as it was before emptied files were looked for.
  const fixed = new Map();
  let period = 0; // a new one begins where anything can have changed the variables
  let functions = false;
  const setOnce = (name, sure) => { fixed.set(name, sure && !functions && !fixed.has(name) ? period : -1); };
  const isFixed = (name) => fixed.get(name) === period;
  // The words of a command that come from other values, with what an option in them holds.
  const doubtedIn = (words) => {
    let doubted;
    for (const word of words) {
      if (typeof word === 'string' || !word.guessed) continue;
      doubted ??= Object.assign(new Set(), { option: false }); // option: one of them is an option
      for (const n of word.names) {
        charge(1, n.length);
        doubted.add(n);
        if (n[0] === '-') { doubted.option = true; doubted.add(n.slice(2)); }
        if (n.includes('=')) doubted.add(n.slice(n.indexOf('=') + 1));
      }
    }
    return doubted;
  };

  const operandsOf = (args, spec) => readOptions(args, spec).operands;

  const stepTo = (folder, to) => {
    if (!folder.trail || isAbsolute(to) || to[0] === HIDDEN || ITEM.test(to[0])) return folderAt(resolveIn(folder, to));
    for (const name of to.split('/')) {
      if (name === '..') { if (folder.abs !== '/') folder = folderAbove(folder); } else if (name && name !== '.') folder = folder.trail ? folderBelow(folder, name) : folderAt(resolveIn(folder, name));
    }
    return folder;
  };

  // cd and pushd. The folder stays possible when the cd may fail and the line
  // goes on all the same; finish() in read settles that.
  const enter = (state, to) => {
    const from = state.folder;
    if (to.length > MAX_DIR_LENGTH) return; // no system takes a path this long
    if (!from.or && from.abs !== null && from.abs !== '/') {
      if (to === '..') { state.folder = folderAbove(from); return; }
      if (from.trail && to !== '-' && isPlainName(to)) {
        const next = folderBelow(from, to);
        if (next.kind !== from.kind && !state.errexit) state.left ??= from;
        state.folder = next;
        return;
      }
    }
    const move = (folder) => folderAt(to === '-' ? null : resolveIn(folder, to));
    const next = move(from);
    charge(4 + (from.or?.length ?? 0));
    if (from.or) next.or = from.or.map(f => { const to = move(f); spend(budget, to.abs?.length ?? 1); return to; });
    const sure = state.errexit || next.abs === null || from.abs === null || isInside(from.abs, next.abs) || (next.kind === from.kind && !from.or);
    if (!sure) state.left ??= from;
    state.folder = next;
  };
  const settle = (state) => {
    const { left, folder } = state;
    state.left = null;
    if (!left || isDirectory(folder.abs ?? '')) return;
    state.folder = { ...folder, or: [...new Map([...(folder.or || []), left, ...(left.or || [])].map(f => [f.abs, f])).values()] };
  };

  // A command started once per item of a list: {} or the -I word is the item,
  // and without one the items follow the other words.
  const runWithItems = (argv, item, feed, state, depth) => {
    if (!argv.length) return;
    charge(8, 2 * argv.length + lengthOf(argv));
    const mark = feed || HIDDEN;
    const filled = item ? argv.map(w => w.includes(item) ? w.split(item).join(mark) : w) : argv;
    run(filled.some((w, i) => w !== argv[i]) ? filled : [...argv, mark], inner(state), {}, deeper(depth));
  };

  const runScript = (text, args, state, depth) => {
    charge(args.length);
    const nested = inner(state);
    args.forEach((w, i) => { nested.vars[i] = [w]; });
    nested.vars['@'] = nested.vars['*'] = args.length > 1 ? args.slice(1) : [HIDDEN];
    read(text, nested, deeper(depth));
  };

  // The name a search pattern looks for: \.test\.js$ is x.test.js.
  const nameIn = (pattern) => pattern.replace(/\\(.)/g, '$1').replace(/^\^|\$$/g, '').replace(/^(?=[._])/, 'x');

  // find: where it starts, what its name tests let through, and what it runs.
  const readFind = (args, state, depth) => {
    charge(args.length);
    let i = 0;
    while (/^-(?:[HLPEXdsx]+|O\d|D)$/.test(args[i])) i += args[i] === '-D' ? 2 : 1;
    const starts = [];
    while (i < args.length && !/^[-(!]/.test(args[i])) starts.push(args[i++]);
    const actions = [];
    let names = [];
    let group = 0;
    let pruned = false;
    let unnamed = false; // a side of -o that lets every name through
    let either = false;
    let empty = false;
    let deletes = false;
    const endGroup = () => {
      // What -prune leaves out is not what the rest of the search finds.
      if (pruned) names = names.slice(0, group);
      else if (names.length === group) unnamed = true;
      pruned = false;
      group = names.length;
    };
    for (; i < args.length; i++) {
      const arg = args[i];
      if (/^-(?:i?(?:name|path|regex)|i?wholename)$/.test(arg)) {
        const name = args[++i] || '';
        if (!/^(?:!|-not)$/.test(args[i - 2])) names.push(/regex$/.test(arg) ? name.replace(/\\(.)/g, '$1').replace(/\.\*/g, '*').replace(/\$$/, '') : name);
      } else if (arg === '-prune') pruned = true;
      else if (arg === '-o' || arg === '-or') { endGroup(); either = true; }
      else if (arg === '-empty') empty = !/^(?:!|-not)$/.test(args[i - 1]);
      else if (arg === '-delete') deletes = true;
      else if (/^-(?:exec|ok)(?:dir)?$/.test(arg)) {
        const from = ++i;
        while (i < args.length && args[i] !== ';' && !(args[i] === '+' && args[i - 1] === '{}')) i++;
        actions.push(args.slice(from, i));
      }
    }
    if (either && !pruned) endGroup();
    const kinds = names.map(n => kindOf(n));
    const output = names.length > 0 && !unnamed && names.every((n, k) => kinds[k] !== 'test' && isOutput(path.posix.normalize(n)));
    const { folder } = state;
    const search = () => !(empty && !either) && !output && (kinds.includes('test') ? TEST_ITEM : itemOf(folder, starts.length ? starts : ['.']));
    if (!deletes && !actions.length) return { get feed() { return search(); } };
    const finds = search();
    if (deletes && finds) report('delete-test');
    for (const action of actions) runWithItems(action, '{}', finds, state, depth);
    return { feed: finds };
  };

  const readFd = (args, state, depth) => {
    charge(24 + 2 * args.length, lengthOf(args));
    const at = args.findIndex(a => /^(?:-[HIuLasigFlpq01]*[xX]|--exec(?:-batch)?)$/.test(a));
    const { given, operands } = readOptions(at < 0 ? args : args.slice(0, at), FD);
    const base = given.get('base-directory');
    const folder = base ? folderAt(resolveIn(state.folder, base[0])) : state.folder;
    const pattern = operands[0] || '';
    const paths = [...operands.slice(1), ...(given.get('search-path') || [])];
    const output = given.has('e') ? given.get('e').every(e => isOutput(`x.${e.replace(/^\./, '')}`)) : isOutput(nameIn(pattern).replace(/^[.*]*(?=\w+$)/, 'x.')) || isOutput(pattern);
    const finds = !output && (kindOf(nameIn(pattern)) === 'test' ? TEST_ITEM : itemOf(folder, paths.length ? paths : ['.']));
    if (at >= 0) runWithItems(args.slice(at + 1), '{}', finds, state, depth);
    return { feed: finds };
  };

  // Whether a search program lists tests. At the start of a pipeline it reads
  // files; further on it lets lines through.
  const readSearch = (args, spec, state, io) => {
    const { given, operands } = readOptions(args, spec);
    const pattern = given.has('e') || given.has('f') || given.has('files') ? given.get('e')?.[0] ?? '' : operands.shift() || '';
    if (io.piped) {
      if (given.has('v')) return { feed: io.feed };
      const name = nameIn(pattern);
      return { feed: kindOf(name) === 'test' ? io.feed || TEST_ITEM : io.feed && !isOutput(name) && io.feed };
    }
    const included = [...(given.get('include') || []), ...(spec === RIPGREP && given.get('g') || [])].filter(g => g[0] !== '!');
    if (included.length && included.every(isOutput)) return { feed: false };
    return { feed: included.some(g => kindOf(g) === 'test') ? TEST_ITEM : itemOf(state.folder, operands.length ? operands : ['.']) };
  };

  const readGit = (args, state, io, depth) => {
    charge(4 * args.length, lengthOf(args));
    let { folder } = state;
    let pager = [io.env?.GIT_PAGER, state.vars.GIT_PAGER?.[0], io.env?.PAGER, state.vars.PAGER?.[0]].find(Boolean) || '';
    let i = 0;
    for (; i < args.length && args[i][0] === '-'; i++) {
      if (args[i] === '-C') folder = folderAt(resolveIn(folder, args[++i] || ''));
      else if (args[i] === '-c') pager = ((args[++i] || '').match(/^core\.pager=([\s\S]*)$/i) || [, pager])[1];
      else if (/^--work-tree(?:=|$)/.test(args[i])) folder = folderAt(resolveIn(folder, args[i].slice(12) || args[++i] || ''));
      else if (/^--(?:git-dir|namespace|config-env|super-prefix)$/.test(args[i])) i++;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);
    const top = root || (baseIsTest ? null : base);
    // :/x and :(top)x start at the top of the repository; :!x leaves x out.
    const paths = (words) => !words.some(w => w[0] === ':') ? words : words.flatMap((w) => {
      const [, magic, rest] = w.match(/^:(?:\(([^)]*)\)|([/!^]))/) || [];
      if (magic === undefined && rest === undefined) return [w];
      if (rest === '!' || rest === '^' || magic?.includes('exclude')) return [];
      const name = w.slice(rest ? 2 : magic.length + 3);
      return [rest || magic.split(',').includes('top') ? `${top === null ? HIDDEN : top}/${name}` : name];
    });
    const at = { ...state, folder };
    const { given, operands } = readOptions(rest, Object.hasOwn(GIT_OPTIONS, sub ?? '') ? GIT_OPTIONS[sub] : {});
    if (given.has('n') && /^(?:rm|clean|mv)$/.test(sub)) return {}; // a dry run
    if (sub === 'rm') {
      if (deletes(paths(operands), folder)) report('delete-test');
    } else if (sub === 'clean') {
      if (given.has('f') && !given.has('X') && (operands.length ? paths(operands) : ['.']).some(p => isTest(folder, p))) report('delete-test');
    } else if (sub === 'mv') readMove(rest, at);
    else if (sub === 'grep') {
      const result = readSearch(rest, GIT_OPTIONS.grep, at, {});
      for (const program of given.get('O') || []) if (program || pager) runScript(`${program || pager} "$@"`, ['', result.feed || HIDDEN], at, depth);
      return result;
    } else if (/^(?:ls-files|ls-tree|diff|status)$/.test(sub)) {
      const named = paths(operands).filter(w => w !== 'HEAD');
      return { feed: !(sub === 'ls-files' && given.has('i')) && itemOf(folder, named.length ? named : ['.']) };
    } else if (sub === 'rev-parse' && rest[0] === '--show-toplevel') return { output: top ?? HIDDEN };
    return {};
  };

  // The checks of moveVerdict, on what the operands of a move resolve to.
  const readMove = (args, { folder }) => {
    const { operands, target, flagged } = moveOperands(args);
    if (!target) return;
    const home = homeFolder();
    const at = resolveIn(folder, target) ?? path.posix.normalize(target);
    const temp = tempFolder(at);
    const discards = TEMP_DEST.test(target) || (temp !== null && !isInside(base, temp)) || (home && isInside(at, `${home}/.Trash`));
    const intoDir = flagged || operands.length > 1 || /\/$/.test(target);
    const intoTests = TESTS_FOLDER.test(`${at}/`);
    charge(1, 4 * at.length);
    for (const source of operands.filter(w => isTest(folder, w))) {
      charge(8, 3 * source.length);
      if (discards) return report('delete-test');
      const src = path.posix.normalize(source).replace(/(.)\/$/, '$1');
      const file = TEST_NAME.test(src);
      const isFolder = TEST_DIR_NAME.test(resolveIn(folder, src) ?? src);
      const moved = `/${path.posix.basename(src)}`;
      const keeps = (to, inTests) => !DISABLED_NAME.test(to) && (!file || TEST_NAME.test(to) || inTests) && (!isFolder || TEST_DIR_NAME.test(to));
      const keepsMoved = () => keeps(moved, intoTests);
      if (!(intoDir ? keepsMoved() : keeps(at, TESTS_FOLDER.test(at))) && (intoDir || !keepsMoved() || !isDirectory(at))) report('rename-test');
    }
  };

  // tar: each -C moves the folder that the names after it are in.
  const readTar = (args, state, io) => {
    charge(2 * args.length, lengthOf(args));
    if (!args.some(a => a.startsWith('--rem'))) return;
    let words = args;
    if (args.length && args[0][0] !== '-') { // tar cf FILE, with the values of the letters after them
      let next = 1;
      words = [];
      for (const letter of args[0]) { words.push('-' + letter); if (TAR.values.includes(letter) && next < args.length) words.push(args[next++]); }
      for (; next < args.length; next++) words.push(args[next]);
    }
    const all = readOptions(words, TAR).given;
    if (!all.has('remove-files') || !['c', 'r', 'u'].some(o => all.has(o))) return;
    if (io.feed && all.get('T')?.includes('-')) loses([io.feed], state.folder, state);
    let { folder } = state;
    for (let i = 0; i < words.length; i++) {
      const { given, next } = optionsFrom(words, i, TAR, true);
      for (const to of given.get('C') || []) folder = stepTo(folder, to);
      i = next;
      if (i < words.length) loses([words[i]], folder, state);
    }
  };

  const programs = new Map();
  const selves = new Map(); // the same words -> isItself
  const nameOf = (word) => { let name = programs.get(word); if (name === undefined) { programs.set(word, name = programNamed(word)); selves.set(word, isItself(word)); } return name; };
  const programNamed = (word) => word.slice(word.lastIndexOf('/') + 1).toLowerCase().replace(/^npm:/, '').replace(/^([^]+?)@[^]*$/, '$1').replace(/\.(?:exe|[cm]?js)$/, '');

  // One command. io: env (assignments in front of it), piped and feed (what
  // comes before it in the pipeline, and whether that lists tests), text (its
  // input, when the line shows it), nothing (its input is empty), words (as
  // read), doubted (see isNull), reports (time or nohup, which write errors of their
  // own, is in front). Returns feed and, when known, output, nothing (it prints
  // nothing) and calm (it writes no errors).
  const run = (argv, state, io, depth) => {
    // Set for this command only. A cd in it still moves the shell.
    const { garbled } = state;
    const result = runProgram(argv, state, io, depth);
    state.garbled = garbled;
    return result;
  };
  const runProgram = (argv, state, io, depth) => {
    let from = 0; // where the program is, after those that start another one
    for (let starters = 0; starters < MAX_NESTED; starters++) {
      charge(5, (argv[from] || '').length);
      const program = nameOf(argv[from] || '');
      if (Object.hasOwn(STARTERS, program) && program !== 'arch' && !(program === 'command' && /^-[vV]$/.test(argv[from + 1]))) {
        if (!selves.get(argv[from]) || io.doubted?.has(argv[from])) state.garbled = true;
        const spec = STARTERS[program];
        const { given, next } = optionsFrom(argv, from + 1, spec, true);
        if (!IN_SHELL.has(argv[from])) state = inner(state);
        const chdir = program === 'env' ? given.get('C') : program === 'sudo' ? given.get('D') : null;
        if (chdir) state = { ...inner(state), folder: folderAt(resolveIn(state.folder, chdir[0])) };
        let i = next + (spec.skip || 0);
        let env = io.env;
        for (; i < argv.length && (/^\w+=/.test(argv[i]) || (argv[i] === '-' && program === 'env')); i++) {
          if (env === io.env) env = Object.create(io.env ?? null);
          env[argv[i].split('=')[0]] = argv[i].slice(argv[i].indexOf('=') + 1);
        }
        io = { ...io, env, reports: io.reports || program === 'time' || program === 'nohup' };
        const script = (program === 'env' && given.get('S')) || (program === 'script' && given.get('c'));
        if (script || program === 'watch' || (program === 'flock' && argv[i] === '-c')) {
          runScript([...(script || []), ...(program === 'script' ? [] : argv.slice(program === 'flock' ? i + 1 : i))].join(' '), [], state, depth);
          return {};
        }
        if (i >= argv.length) return {};
        from = i;
        continue;
      }
      if (from) { argv = argv.slice(from); from = 0; }
      charge(1, 2 * argv.length);
      const args = argv.slice(1);
      if (!selves.get(argv[0] || '') || io.doubted?.has(argv[0])) state.garbled = true;
      if (FILE_DELETERS.has(program)) {
        const del = /^del(?:-cli)?$/.test(program); // it has a dry run, and !name keeps a file
        const operands = operandsOf(args, /shred$/.test(program) ? { values: 'ns', long: { iterations: 'n', size: 's', 'random-source': '=' } } : {});
        if (deletes(del ? operands.filter(w => w[0] !== '!') : operands, state.folder) && !(del && args.includes('--dry-run'))) report('delete-test');
        return {};
      }
      const takes = TAKES.get(program);
      const sure = !state.doubt && !io.doubted?.option; // no option comes from such a value
      if (program === 'tar' || program === 'gtar') { if (sure) readTar(args, state, io); }
      else if (takes !== undefined) {
        const names = takes(args, {
          nothing: io.nothing, feed: io.feed, isNull: (name) => !state.doubt && isNull(state.folder, name, io.nothing, io.doubted),
          isZero: (size) => sure && !io.doubted?.has(size) && ZERO_SIZE.test(size.trim()),
          sameWord: (name) => { const word = io.words?.find(w => typeof w !== 'string' && w.names.length > 1 && w.bare.includes('$') && w.names.includes(name)); return word ? word.names.filter(n => n !== '') : [name]; },
        });
        if (EMPTIES.has(program)) empties(names, state.folder, state);
        else if (sure) loses(names, state.folder, state);
      }
      if (program === 'command') return { output: args[1] }; // command -v
      if (program === 'arch') { argv = ['setsid', ...args.filter((w, k) => w !== '-arch' && args[k - 1] !== '-arch')]; continue; }
      if (SHELLS.has(program)) {
        if (program === 'cross-env-shell') { runScript(args.join(' '), [], state, depth); return {}; }
        if (program === 'su') { runScript(readOptions(args, { values: 'cgGsw', long: { command: 'c' } }).given.get('c')?.[0] || '', [], state, depth); return {}; }
        const { given, rest } = readOptions(args, { values: 'oO', long: { rcfile: '=', 'init-file': '=' } }, true);
        if (given.has('c')) { runScript(rest[0] || '', rest.slice(1), io.doubted?.has(rest[0]) ? { ...state, doubt: true } : state, depth); return { nothing: silent && !state.garbled, calm: silentErrors && !io.reports && !state.garbled }; }
        if (io.text && (given.has('s') || !rest.length || rest[0] === '-')) runScript(io.text, [], state, depth);
        return {};
      }
      if (RUNNERS.has(program) && !(/^(?:bun|deno)$/.test(program) && /^(?:-[ep]|--eval|--print|eval)$/.test(args[0]))) {
        const spec = { values: /^np[mx]$/.test(program) ? 'pcw' : 'pCFc', long: RUNNER_LONG };
        let starts = /x$/.test(program);
        let i = 0;
        for (;; i++) {
          const { given, next } = optionsFrom(args, i, spec, true);
          if (given.has('C')) state = { ...inner(state), folder: folderAt(resolveIn(state.folder, given.get('C')[0])) };
          if (given.get('c')?.[0]) { runScript(given.get('c')[0], [], state, depth); return {}; }
          i = next;
          if (starts || i >= args.length) break;
          if (/^(?:exec|x|dlx)$/.test(args[i])) starts = true;
          else if (args[i] !== 'run' && !RUNNERS.has(args[i])) break;
        }
        if (i >= args.length || (!starts && !PACKAGE_DELETERS.has(nameOf(args[i])))) return {};
        argv = args.slice(i);
        // npx test starts a package with that name, and not the program.
        if (starts && program !== 'pnpm' && program !== 'yarn' && !Object.hasOwn(STARTERS, nameOf(argv[0]))) state.garbled = true;
        continue;
      }
      if (program === 'node' || program === 'bun' || program === 'deno') {
        const { rest } = readOptions(args, NODE, true);
        if (!/\/(?:rimraf|del-cli|trash-cli|premove)(?:\/|$)/.test(rest[0] || '')) return {};
        argv = ['rimraf', ...rest.slice(1)];
        continue;
      }
      switch (BUILTINS.has(program) && argv[0] !== program ? '' : program) {
        case 'cd': case 'pushd': {
          if (program === 'cd' && args.length === 1 && args[0][0] !== '-') { enter(state, args[0]); return {}; }
          const { given, operands } = readOptions(args, {});
          const [to] = operands;
          if (program === 'pushd') {
            if (to === undefined) { // the two folders on top change places
              if (state.stack) [state.folder, state.stack] = [state.stack.folder, { folder: state.folder, next: state.stack.next }];
              return {};
            }
            const last = { folder: given.has('n') ? folderAt(resolveIn(state.folder, to)) : state.folder, next: state.stack };
            state.stack = last;
            if (given.has('n')) return {};
          }
          enter(state, to === undefined ? homeFolder() || '-' : /^\+\d+$/.test(to) && program === 'pushd' ? '-' : to);
          return {};
        }
        case 'set':
          if (args.some((a, k) => /^-[a-zA-Z]*e/.test(a) || (a === 'errexit' && args[k - 1] === '-o'))) state.errexit = true;
          return {};
        case 'exit': case 'return':
          // cd src || exit: whatever follows runs only when the cd worked.
          if (state.failing) state.folder = { ...state.folder, or: undefined };
          return {};
        case 'popd':
          if (state.stack) { state.folder = state.stack.folder; state.stack = state.stack.next; }
          return {};
        case 'eval': case 'concurrently':
          for (const text of program === 'eval' ? [(args[0] === '--' ? args.slice(1) : args).join(' ')] : args) {
            const before = state.doubt;
            state.doubt ||= io.doubted !== undefined;
            read(text, state, deeper(depth));
            state.doubt = before;
          }
          return { nothing: program === 'eval' && silent, calm: program === 'eval' && silentErrors };
        case 'trap': runScript(operandsOf(args)[0] || '', [], state, depth); return {};
        case 'export': case 'declare': case 'local': case 'typeset': case 'readonly':
          for (const a of args) { const [, name, value] = a.match(/^(\w+)=([\s\S]*)$/) || []; if (name) state.vars[name] = [value]; setOnce(name ?? a, false); }
          return {};
        case 'unset': case 'getopts':
          for (const a of args) setOnce(a, false);
          return { nothing: !state.garbled && program === 'unset' };
        case '.': case 'source': // it can set every variable
          period++;
          return {};
        case 'read':
        {
          const { given, operands } = readOptions(args, { values: 'adnNptui' });
          for (const name of [...operands, ...(given.get('a') || [])]) {
            state.vars[name] = [io.feed || (io.piped ? HIDDEN : LATER)];
            setOnce(name, false);
          }
          return {};
        }
        case 'mapfile': case 'readarray':
        {
          const name = operandsOf(args, { values: 'dnOsuCc' })[0] || 'MAPFILE';
          state.vars[name] = [io.feed || HIDDEN];
          setOnce(name, false);
          return {};
        }
        case 'sed': case 'gsed':
          charge(args.length, lengthOf(args));
          // s/^tests/dist/ hands on other names than it was given.
          return { feed: io.feed && !args.some(a => [...a.matchAll(/s([^\w\s\\])(?:\\.|(?!\1)[^\\])*\1((?:\\.|(?!\1)[^\\])*)\1/g)].some(m => isOutput(m[2]))) && io.feed };
        case 'mv': case 'gmv': readMove(args, state); return {};
        case 'git': return readGit(args, state, io, depth);
        case 'gio': case 'gvfs-trash':
          if (program === 'gvfs-trash' || /^(?:trash|remove)$/.test(args[0])) { argv = ['trash', ...(program === 'gio' ? args.slice(1) : args)]; continue; }
          return {};
        case 'find': case 'gfind': return readFind(args, state, depth);
        case 'fd': case 'fdfind': return readFd(args, state, depth);
        case 'xargs': case 'gxargs': {
          charge(24, 2 * (io.text || '').length);
          const { given, rest } = readOptions(args, XARGS, true);
          const item = given.get('I')?.[0] || given.get('J')?.[0] || (given.has('i') ? given.get('i')[0] || '{}' : null);
          runWithItems(rest, item, io.feed || itemOf(state.folder, (io.text || '').split(/\s+/)), state, depth);
          return {};
        }
        case 'parallel': {
          const at = args.indexOf(':::');
          const { given, rest } = readOptions(at < 0 ? args : args.slice(0, at), PARALLEL, true);
          runWithItems(rest, given.get('I')?.[0] || '{}', at < 0 ? io.feed : itemOf(state.folder, args.slice(at + 1)), state, depth);
          return {};
        }
        case 'pwd': return { output: state.folder.abs ?? HIDDEN };
        case 'mktemp': return { output: '/tmp/mktemp' };
        case 'which': return { output: args[args.length - 1] };
        case 'echo': case 'printf': {
          if (program === 'printf' && args[0] === '-v') setOnce(args[1] ?? '', false);
          charge(4 * args.length + (io.words?.length ?? 0), 2 * lengthOf(args));
          const words = args.filter(a => !/^-[neE]+$/.test(a));
          const shown = program === 'printf' && words.length > 1 ? words.slice(1) : words;
          const { folder } = state;
          return {
            get feed() { return itemOf(folder, shown); }, get output() { return shown.join(' '); },
            calm: !io.reports && !state.garbled && (program === 'echo' || !/%[^%sb]/.test(args[0])),
            // Text that comes from a variable or a substitution is not known to be empty.
            nothing: !state.garbled && !state.doubt && io.lists === undefined && io.words !== undefined && (io.clobber === undefined ? printsNoText(program, args, io.afterEmpty) : printsNoText(program, args.filter(w => w !== io.clobber), io.afterEmpty - 1)) && io.words.every(w => typeof w === 'string' || !/\$(?!['"])|`/.test(w.bare)),
          };
        }
        case 'ls': {
          const named = operandsOf(args);
          // For a folder it prints the names inside, without the folder.
          const { folder } = state;
          const feed = () => itemOf(folder, named.length ? named : ['.']);
          return { get feed() { return feed() && named.every(w => !isTest(folder, w) || (kindOf(w + '/') === 'test' && namesTestFolder(path.posix.basename(w)) && !/[*?[]/.test(w))) ? TEST_NAME_ITEM : feed(); } };
        }
        default:
          if (Object.hasOwn(SEARCHERS, program)) return readSearch(args, SEARCHERS[program], state, io);
          const prints = PRINTS.get(program);
          return {
            get feed() { return io.feed || (!io.piped && args.some(w => kindOfText(w) === 'test') && TEST_ITEM); },
            nothing: prints === undefined || state.garbled ? false : typeof prints === 'object' ? !state.doubt && passesNothing(prints, args, state.folder, io) : prints === 'input' ? io.nothing : argv[0].endsWith(program),
            calm: !io.reports && !state.garbled && (NEVER_FAILS.has(program) || (typeof prints === 'object' && args.length > 0 && args.every(a => isNull(state.folder, a, io.nothing, io.doubted)))),
          };
      }
    }
    throw notFollowed();
  };

  // Whether the list of commands that was read last prints nothing, and whether it writes no errors.
  let silent = false;
  let silentErrors = false;
  const read = (text, state, depth) => {
    charge(1, text.length);
    let i = 0;
    let bodies = -1; // where the text of the last heredoc ends
    let nested = 0;

    // Where a mark comes next, from i on, or Infinity. Kept until i has passed it: to
    // look again for each of many heredocs or (( would read the rest of the text each time.
    const marks = new Map();
    const next = (mark) => {
      let at = marks.get(mark);
      if (at === undefined || at < i) { at = text.indexOf(mark, i); if (at < 0) at = Infinity; marks.set(mark, at); }
      return at;
    };
    const nest = (close, from) => {
      charge(12);
      if (++nested > MAX_NESTED) throw notFollowed();
      const result = list(close, inner(from));
      nested--;
      return result;
    };
    // (( 1 << 2 )) is no heredoc. Every other (( is read as two groups.
    const shifts = () => {
      if (text[i + 1] !== '(') return false;
      const end = next('))');
      if (end === Infinity || next('<<') > end) return false;
      i = end + 2;
      return true;
    };
    let guessed = false; // whether the word being read holds a value the line does not fix
    const substitution = (from) => {
      guessed = true;
      const { feed, output } = nest(')', from);
      if (output === undefined) return feed || HIDDEN;
      let end = output.length;
      while (output[end - 1] === '\n') end--;
      return output.slice(0, end);
    };

    // At a $: the values it stands for.
    const dollar = (from) => {
      const values = dollarValues(from);
      return values.length ? values : [''];
    };
    const otherwiseText = (from) => {
      if (++nested > MAX_NESTED) throw notFollowed();
      const names = quoted('}', from);
      nested--;
      return names;
    };
    const dollarValues = (from) => {
      if (text[i + 1] === '(') {
        i++;
        if (shifts()) return [HIDDEN];
        i++;
        return [substitution(from)];
      }
      const found = runAt(PARAMETER, text, i);
      if (!found) { i++; return ['$']; }
      i = PARAMETER.lastIndex;
      const key = found[1] ?? (/^\d/.test(found[2]) ? found[2][0] : found[2]);
      if (found[2] !== undefined && key !== found[2]) i -= found[2].length - 1;
      if (!isFixed(key) && !/^(?:PWD|HOME|TMPDIR)$/.test(key)) guessed = true;
      let values = key === 'PWD' ? [from.folder.abs ?? HIDDEN] : from.vars[key] ?? (key === 'HOME' ? [homeFolder() || HIDDEN] : key === 'TMPDIR' ? ['/tmp'] : null);
      if (found[1] !== undefined) {
        const plain = text[i] === '}';
        if (runAt(OTHERWISE, text, i)) {
          i = OTHERWISE.lastIndex;
          const word = otherwiseText(from);
          guessed = true;
          values ??= word;
        } else if (!plain) { otherwiseText(from); values = [HIDDEN]; } else i++;
      }
      return values ?? [HIDDEN];
    };

    // What a variable stands for is paid for each time it is used.
    const put = (names, values) => {
      if (names.length === 1 && values.length === 1) spend(budget, values[0].length);
      return combine(names, values, budget);
    };

    // Text up to an unquoted close, in which only $ ` and \ are special.
    const quoted = (close, from) => {
      let names = [''];
      const plain = close === '}' ? BRACED_RUN : QUOTED_RUN;
      while (i < text.length) {
        charge(2);
        const run = runAt(plain, text, i);
        if (run) { i = plain.lastIndex; names = combine(names, [run[0]], budget); continue; }
        const ch = text[i];
        if (ch === close) { i++; return names; }
        if (ch === '$') names = put(names, dollar(from));
        else if (ch === '`') names = put(names, [backticks(from)]);
        else if (ch === '\\') { if (text[i + 1] !== '\n') names = combine(names, [/[$`"\\}]/.test(text[i + 1]) ? text[i + 1] : text.slice(i, i + 2)], budget); i += 2; } else i++;
      }
      return names;
    };
    const backticks = (from) => {
      guessed = true;
      const start = ++i;
      while (i < text.length && text[i] !== '`') i += text[i] === '\\' ? 2 : 1;
      charge(1, i - start);
      const script = text.slice(start, i++).replace(/\\([`$\\])/g, '$1');
      const { feed, output } = read(script, inner(from), deeper(depth));
      return output !== undefined ? output : feed || HIDDEN;
    };

    // One word: every name it stands for.
    const word = (from) => {
      const start = i;
      const around = guessed;
      guessed = false;
      let names = [''];
      let braces = false;
      let marks = false;
      let marked = false; // whether it has quotes, so that it is a word even with nothing in it
      while (i < text.length && !/[\s;&|<>()]/.test(text[i])) {
        charge(3);
        const run = runAt(WORD_RUN, text, i);
        if (run) { i = WORD_RUN.lastIndex; names = combine(names, [run[0]], budget); continue; }
        const ch = text[i];
        if (ch === "'" || ch === '"') marked = true;
        if (ch === "'") {
          const end = text.indexOf("'", i + 1);
          names = combine(names, [text.slice(i + 1, end < 0 ? text.length : end)], budget);
          i = end < 0 ? text.length : end + 1;
        } else if (ch === '"') { i++; names = combine(names, quoted('"', from), budget); }
        else if (ch === '`') names = put(names, backticks(from).split(/\s+/));
        else if (ch === '\\') { if (text[i + 1] !== '\n') names = combine(names, [text[i + 1] ?? ''], budget); i += 2; }
        else if (ch === '$') {
          if (text[i + 1] === "'" || text[i + 1] === '"') { i++; continue; }
          const values = dollar(from);
          names = put(names, values.some(v => /\s/.test(v)) ? values.flatMap(v => v.split(/\s+/)) : values);
        } else if (ch === '~') {
          charge(6);
          const home = i === start && /[\s;&|)/]|$/.test(text[i + 1] ?? '') && !/[\w.-]/.test(text[i + 1] ?? '');
          names = combine(names, [home ? homeFolder() || HIDDEN : ch], budget);
          i++;
        } else {
          braces ||= ch === '{';
          marks = true;
          names = combine(names, [ch === '{' ? OPEN : ch === ',' ? COMMA : CLOSE], budget);
          i++;
        }
      }
      if (braces) names = names.flatMap(n => expandBraces(n, budget, [OPEN, COMMA, CLOSE]));
      const read = { names: marks ? names.map(withBraces) : names, bare: text.slice(start, i), guessed, marked };
      guessed = around;
      return read;
    };

    // The same for most words: nothing in them is special, so the text is the name.
    const nextWord = (from) => {
      const end = plainEnd(text, i);
      if (end === i || (end < text.length && CHARACTERS[text.charCodeAt(end)] !== ENDS_WORD)) return word(from);
      const plain = text.slice(i, end);
      i = end;
      return plain;
    };

    // At <<: takes the text below the line, and returns it.
    const heredoc = (from) => {
      i += 2;
      const dash = text[i] === '-';
      if (dash) i++;
      while (text[i] === ' ' || text[i] === '\t') i++;
      const mark = word(from);
      const begin = bodies >= i ? bodies : next('\n') + 1;
      if (begin === Infinity) return '';
      let at = begin;
      while (at < text.length) {
        const eol = text.indexOf('\n', at);
        const end = eol < 0 ? text.length : eol;
        const row = text.slice(at, end);
        if ((dash ? row.replace(/^\t+/, '') : row) === mark.names[0]) { bodies = end; break; }
        at = end + 1;
      }
      if (at >= text.length) bodies = text.length;
      const body = text.slice(begin, at);
      if (!/["'\\]/.test(mark.bare) && /[$`]/.test(body)) {
        const at = inner(from);
        const quotes = body.includes('"');
        if (quotes && body.includes('\\"')) at.garbled = true;
        read(`heredoc "${quotes ? body.replace(/"/g, '\\"') : body}"`, at, deeper(depth));
      }
      return body;
    };

    // Where the redirects of a command send a descriptor, in their order: null when it is
    // closed, or else a list of steps, each a file or the steps of the descriptor it
    // copies. zsh writes to every file it is sent to, and bash to the last one. A file
    // counts as written when either writes it.
    const leads = (ends, number, step) => { ends.set(number, { ...step, before: ends.get(number) ?? undefined, seen: undefined }); };
    const mark = (lead, as) => {
      const steps = [lead];
      while (steps.length) {
        charge(1);
        const step = steps.pop();
        if (!step || step.seen === as) continue;
        step.seen = as;
        if (step.file) step.file[as] = true;
        steps.push(step.same, step.before);
      }
    };

    // Commands up to close. Returns what the last pipeline feeds or prints.
    const list = (nested, state) => {
      let words = [];
      let input; // text given by a heredoc or <<<
      let piped = false;
      let before = {};
      let given; // what < <( ) lists
      let start = state.folder; // where this chain of && began
      let source; // whether a redirect gives the command an empty input
      let none = false; // whether the command before a | prints nothing
      let lists; // whether all its < <( ) and <( ) print nothing
      let group; // whether the ( ) in front of the redirects prints nothing
      let groupErrors = false;
      let operator = ''; // in front of the command
      let opened = null; // the files that redirects write, in order
      let ends = null; // descriptor -> where it leads; see leads
      let broken = false; // whether a redirect failed, so that the command does not run
      let quiet = true; // whether the commands so far print nothing, in the innermost { if while for that is open
      let calm = true; // whether they write no errors
      let around = null; // the same for each one around it
      let nothing; // whether the command that ends prints nothing, and whether it writes no errors
      let errorless;
      let branches = 0; // open if, while, until, for and case, whose commands may not run
      const opens = () => { (around ??= []).push([quiet, calm]); quiet = calm = true; };
      const closes = () => {
        const outside = around?.pop() ?? [false, false];
        nothing = around !== null && quiet;
        errorless = around !== null && calm;
        [quiet, calm] = outside;
      };
      const finish = (op) => {
        charge(14, words.length);
        const { folder } = state;
        nothing = group ?? true;
        errorless = group === undefined || groupErrors;
        const { maybe } = state;
        state.maybe ||= branches > 0 || piped || op === '|' || operator === '&&' || operator === '||';
        // function NAME { is followed by a command, as { is.
        if (words.length) {
          const opening = bareOf(words[0]);
          let first = opening === 'function' ? 2 : 0;
          if (first) functions = true;
          for (; first < words.length && KEYWORDS.has(bareOf(words[first])); first++) {
            const keyword = bareOf(words[first]);
            if (OPENS.has(keyword)) { opens(); if (keyword !== '{') branches++; } else if (CLOSES.has(keyword)) { closes(); if (keyword !== '}' && branches > 0) branches--; }
          }
          if (given && deletesLater && opening === 'done') report('delete-test');
          if (first < words.length) {
            const clobber = opened === null ? -1 : opened[opened.length - 1].next;
            const program = bareOf(words[first]);
            const io = {
              piped, feed: (piped && before.feed) || given || false, text: input ?? (piped ? before.output : undefined), inPipe: piped || op === '|', env: undefined,
              nothing: source ?? (piped && none), lists, words, clobber: clobber < 0 || !words[clobber] ? undefined : namesOf(words[clobber])[0], doubted: doubtedIn(words), reports: false,
            };
            before = command(words, first, state, io, depth);
            if (HEADS.has(program)) {
              opens();
              branches++;
              if (program === 'case') quiet = calm = false;
            } else if (program === 'esac') {
              closes();
              if (branches > 0) branches--;
            } else if (first !== clobber) {
              nothing = Boolean(before.nothing);
              errorless = Boolean(before.calm);
            }
          }
        }
        state.maybe = maybe;
        if (words.length || group !== undefined || opened !== null) {
          if (opened !== null) {
            // A program whose output is closed says so, if it has anything to say.
            if (ends.get(1) === null && !nothing) errorless = false;
            for (const [number, lead] of ends) mark(lead, number === 1 ? 'output' : number === 2 ? 'errors' : 'more');
            const written = ({ output, errors, more }) => broken ? errors : ((output && !nothing) || (errors && !errorless) || (more && !nothing && !errorless));
            const named = (file) => namesOf(words[file.next] ?? file.target);
            const at = (name) => resolveIn(folder, name) ?? name;
            const kept = new Set(); // > NAME 2> NAME: the text of one of them stays
            if (opened.length > 1) for (const file of opened) if (written(file)) for (const name of named(file)) kept.add(at(name));
            charge(4 * opened.length);
            for (const file of opened) if (!file.adds && !written(file)) empties(kept.size ? named(file).filter(name => !kept.has(at(name))) : named(file), folder, state);
          }
          none = nothing;
          if (op !== '|') quiet &&= nothing;
          calm &&= errorless;
          if (words.length) words = [];
          opened = ends = null;
          broken = false;
          group = undefined;
        }
        operator = op;
        input = given = source = lists = undefined;
        piped = op === '|';
        if (op === '|' || op === '&&' || op === '' || op === ')') return; // nothing runs yet that the cd could fail for
        if (op === '&') state.folder = start; // all of it ran beside the shell
        if (state.left) settle(state);
        state.failing = op === '||' && state.folder.or !== undefined || (state.failing && op === ';');
        start = state.folder;
      };
      while (i < text.length) {
        charge(1);
        i = takeWords(text, i, words);
        if (i >= text.length) break;
        const ch = text[i];
        if (ch === '\n') {
          // A pipeline goes on after a newline that follows its |.
          if (words.length || !piped) finish('\n');
          i = bodies > i ? bodies : i + 1;
          if (bodies <= i) bodies = -1;
          if (bodies < 0) while (text[i] === '\n') i++; // the first newline of a run says it all
        } else if (/\s/.test(ch)) i++;
        else if (ch === '\\' && text[i + 1] === '\n') i += 2;
        else if (ch === '#') { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end; }
        else if (ch === ';' || ch === '&' || ch === '|') {
          if (ch === '&' && text[i + 1] === '>') { i += 1; continue; }
          const pipe = ch === '|' && text[i + 1] !== '|';
          finish(pipe ? '|' : text[i + 1] === ch ? ch + ch : ch);
          i += text[i + 1] === ch || (pipe && text[i + 1] === '&') ? 2 : 1;
        } else if (ch === ')') {
          i++;
          finish(')');
          if (nested) { silent = quiet && !around?.length; silentErrors = calm && !around?.length; return before; }
        } else if (ch === '(') {
          const last = words[words.length - 1];
          if (last && runAt(NO_ARGUMENTS, text, i)) { i = NO_ARGUMENTS.lastIndex; words = []; functions = true; } // the head of a function
          else if (last && bareOf(last).endsWith('=') && text[i - 1] === '=') {
            i++;
            const values = [];
            while (i < text.length && text[i] !== ')') {
              if (/[\s;&|<>(]/.test(text[i])) i++;
              else for (const name of namesOf(nextWord(state))) values.push(name);
            }
            i++;
            words.pop();
            state.vars[bareOf(last).slice(0, -1)] = values;
            setOnce(bareOf(last).slice(0, -1), false);
          } else if (!shifts()) { i++; before = nest(')', state); group = silent; groupErrors = silentErrors; }
        } else if (ch === '<' || ch === '>') {
          if (text[i + 1] === '(') { i += 2; given = nest(')', state).feed || given; if (ch === '<') lists = silent && lists !== false; continue; }
          if (text.startsWith('<<<', i)) {
            i += 3;
            while (text[i] === ' ') i++;
            const line = word(state);
            input = line.names.join(' ');
            source = !state.doubt && !/[$`]/.test(line.bare) && NO_TEXT.test(input);
          } else if (text.startsWith('<<', i)) { input = heredoc(state); source = !state.doubt && NO_TEXT.test(input); }
          else {
            const from = i;
            while (/[<>&|]/.test(text[i])) i++;
            const op = text.slice(from, i);
            while (text[i] === ' ' || text[i] === '\t') i++;
            if (i >= text.length || /[\s;()]/.test(text[i])) continue;
            const target = nextWord(state);
            charge(5);
            const number = descriptorBefore(text, from);
            if (ch === '<') {
              if (op === '<' && number <= 0) source = !state.doubt && !(typeof target !== 'string' && target.guessed) && namesOf(target).every(n => isNull(state.folder, n));
              continue;
            }
            if (broken) continue; // the shell stops at the first redirect that fails
            ends ??= new Map();
            const fd = number < 0 ? 1 : number;
            const copy = op === '>&' && bareOf(target).match(/^(?:(\d+)-?|-)$/);
            if (copy) {
              charge(8);
              const other = Number(copy[1]);
              // 2>&1 leads where 1 leads now, and not where it is sent later. >&- closes.
              if (copy[1] === undefined) ends.set(fd, null);
              else if (ends.get(other) === null) broken = true;
              else leads(ends, fd, { file: undefined, same: ends.get(other) });
              continue;
            }
            // zsh: >! NAME writes NAME as >| does. Elsewhere ! is the file and NAME a word of the command.
            const file = { target: bareOf(target).startsWith('!') ? bareOf(target).slice(1) : target, next: bareOf(target) === '!' ? words.length : -1, output: false, errors: false, more: false, adds: op.startsWith('>>') };
            leads(ends, fd, { file, same: undefined });
            if (text[from - 1] === '&' || (op === '>&' && number < 0)) leads(ends, 2, { file, same: undefined });
            (opened ??= []).push(file);
          }
        } else {
          words.push(word(state));
        }
      }
      finish('');
      silent = quiet && !around?.length; silentErrors = calm && !around?.length;
      return before;
    };
    return list('', state);
  };

  // The command that starts at words[i].
  const command = (words, i, state, io, depth) => {
    const start = i;
    let env; // the assignments in front of it
    for (; i < words.length && runAt(ASSIGNMENT, bareOf(words[i]), 0); i++) {
      charge(12);
      const names = namesOf(words[i]);
      (env ??= {})[names[0].split(/\+?=/)[0]] = names.map(n => n.slice(n.indexOf('=') + 1));
    }
    if (i === words.length) {
      let calm = true;
      for (const word of words.slice(start)) {
        const bare = bareOf(word);
        const at = bare.indexOf('=');
        const plain = !/[$`]/.test(bare);
        setOnce(bare.slice(0, at).replace(/\+$/, ''), plain && !state.maybe && bare[at - 1] !== '+' && namesOf(word).length === 1);
        calm &&= plain;
      }
      Object.assign(state.vars, env);
      return { nothing: true, calm };
    }
    const program = bareOf(words[i]);
    if ((program === 'for' || program === 'select') && i + 2 < words.length && bareOf(words[i + 2]) === 'in') {
      const name = namesOf(words[i + 1])[0];
      setOnce(name, false);
      state.vars[name] = words.slice(i + 3).flatMap(namesOf);
      return {};
    }
    const argv = [];
    let empty = -1; // where the first "" was; no program but echo needs to know
    for (; i < words.length; i++) {
      const word = words[i];
      if (typeof word === 'string') argv.push(word);
      else {
        for (const name of word.names) if (name !== '') argv.push(name);
        if (empty < 0 && word.marked && word.names[0] === '') empty = argv.length;
      }
    }
    if (!argv.length) return {};
    io.afterEmpty = empty < 0 ? 0 : argv.length - empty;
    if (env) { for (const name of Object.keys(env)) env[name] = env[name][0]; io.env = env; }
    // A cd inside a pipeline moves only its own part of it.
    return run(argv, io.inPipe && /^(?:cd|pushd|popd)$/.test(argv[0]) ? inner(state) : state, io, depth);
  };

  const vars = Object.create(null);
  read(line.replace(/[\0-\x06]/g, ''), { folder: folderAt(base), vars, stack: null, garbled: false, maybe: false, doubt: false }, 0);
  return verdict;
}

const PLAIN_FILE = `(?:"[A-Za-z0-9_./ -]+"|'[A-Za-z0-9_./ -]+'|[A-Za-z0-9_./-]+)`;
const SIMPLE_REDIRECT = new RegExp(`^\\s*(sed(?:\\s+-e)?|perl\\s+-pe|grep(?:\\s+-[vF]{1,2}){0,2})\\s+'([^'\\n]{1,520})'\\s+(${PLAIN_FILE})\\s*(?:>>?\\s*|\\|\\s*tee\\s+(?:-a\\s+)?)${PLAIN_FILE}\\s*$`);

// Infer only small literal sed/perl substitutions or grep filters. Unsupported
// syntax uses the command-text heuristic; no submitted command is executed.
function simpleRedirectResult(cmd, cwd) {
  if (cmd.length > 4096 || /[\r\n]/.test(cmd)) return null;
  const match = cmd.match(SIMPLE_REDIRECT);
  if (!match) return null;
  const [, producer, script, source] = match;
  const grep = producer.startsWith('grep');
  const perl = producer.startsWith('perl');
  const fixed = grep && producer.includes('F');
  const inverse = grep && producer.includes('v');
  const subst = !grep && script.match(/^s\/([^/]{1,256})\/([^/]{0,256})\/(g?)$/);
  if (!grep && !subst) return null;
  const [, pat, rep = '', flag = ''] = grep ? [null, script] : subst;
  if (pat.length > 256 || (grep && pat.startsWith('-')) || /[^A-Za-z0-9_ .(),:=\-]/.test(rep)) return null;
  // Only literals and fixed-width dots. BRE parentheses are literal; Perl
  // parentheses must be escaped. Never pass arbitrary regex into JavaScript.
  let regex = '';
  for (let i = 0; i < pat.length; i++) {
    let ch = pat[i];
    if (ch === '\\' && !fixed) {
      ch = pat[++i];
      if (ch !== '.' && !(perl && (ch === '(' || ch === ')'))) return null;
    } else if (ch === '.' && !fixed) { regex += '[^\\n]'; continue; }
    else if (!/[A-Za-z0-9_ .(),:=\-]/.test(ch) || (perl && /[()]/.test(ch))) return null;
    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  const file = source.replace(/^(["'])(.*)\1$/, '$2');
  // Perl's diamond input uses magic open, which trims filename whitespace.
  // Do not infer from a different file than the producer would actually read.
  if (file.startsWith('-') || (perl && file !== file.trim())) return null;
  const input = readExisting(file, cwd);
  // Locale/byte semantics differ across these tools for Unicode and binary
  // files. Infer only ASCII text, with bounded matching work and output.
  if (input === null || /[^\x01-\x7f]/.test(input) || input.length * regex.length > 8 * 1024 * 1024) return null;
  const chunks = [];
  let size = 0;
  let matches = 0;
  if (grep) {
    const re = new RegExp(regex);
    for (const line of input.matchAll(/[^\n]*\n|[^\n]+$/g)) {
      if (++matches > 10000) return null;
      if (re.test(line[0]) === inverse) continue;
      const out = line[0].endsWith('\n') ? line[0] : line[0] + '\n';
      size += out.length;
      if (size > MAX_READ_BYTES) return null;
      chunks.push(out);
    }
  } else {
    let end = 0;
    let nextLine = 0;
    for (const m of input.matchAll(new RegExp(regex, 'g'))) {
      if (++matches > 10000) return null;
      if (!flag) {
        if (m.index < nextLine) continue;
        const newline = input.indexOf('\n', m.index);
        nextLine = newline < 0 ? input.length : newline + 1;
      }
      size += m.index - end + rep.length;
      if (size > MAX_READ_BYTES) return null;
      chunks.push(input.slice(end, m.index), rep);
      end = m.index + m[0].length;
    }
    if (size + input.length - end > MAX_READ_BYTES) return null;
    chunks.push(input.slice(end));
  }
  return { input, output: chunks.join('') };
}

function simpleRedirectOutput(cmd, cwd) {
  const result = simpleRedirectResult(cmd, cwd);
  return result && result.output;
}

// Files a command writes: redirect targets and every tee operand.
function writeTargets(part) {
  charge(1);
  const unesc = (s) => s.includes('\\') ? s.replace(/\\(.)/g, '$1') : s;
  const targets = [];
  if (part.includes('>')) for (const [, op, dq, sq, bare] of part.matchAll(REDIRECT)) { charge(2); targets.push({ file: dq ?? sq ?? unesc(bare), append: op.startsWith('>>') }); }
  if (part.includes('tee')) for (const [, opts, files] of part.matchAll(TEE)) {
    const append = /(?:^|\s)(?:-\w*a\w*|--append)\b/.test(opts);
    for (const [, dq, sq, bare] of files.matchAll(SHELL_WORD)) {
      charge(2);
      const file = dq ?? sq ?? unesc(bare);
      if (file === '--' || file.startsWith('-')) continue;
      targets.push({ file, append });
    }
  }
  return targets;
}

// mv or cp onto a test file: the last operand, unless -t names the target.
// Only one whose operands end the text counts. Each start is asked where it is and not
// whether the rest of the text fits, which would read the rest once for each start.
const COPY = /(?<=^|[\s;&|(])(?:mv|cp)\s+/g;
function copiesOntoTest(part) {
  const lastLine = Math.max(...['\n', '\r', '\u2028', '\u2029'].map(end => part.lastIndexOf(end))) + 1;
  const first = [...part.matchAll(COPY)].find(m => m.index + m[0].length >= lastLine);
  if (!first) return false;
  const words = [...part.slice(first.index + first[0].length).replace(MV_TAIL, '').matchAll(SHELL_WORD)].map(([, dq, sq, bare]) => dq ?? sq ?? bare);
  const t = words.findIndex(w => w === '-t' || w.startsWith('--target-directory'));
  const dest = t >= 0 ? words[t + 1] : words[words.length - 1];
  return typeof dest === 'string' && TEST_PATH.test(dest);
}

function shellAddsMarker(cmd, cwd, parts = shellCommands(cmd), placed = commandsWithDir(cmd, cwd, parts)) {
  // Both loops below ask it about the same commands.
  const known = new Map();
  const marks = forLastText((_, part) => scriptAddsMarker(part));
  const targetsOf = (part) => { let targets = known.get(part); if (!targets) known.set(part, targets = writeTargets(part)); return targets; };
  // sed and perl write \n in a replacement as a newline.
  const unesc = (s) => s.includes('\\') ? s.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1') : s;
  for (const { part: raw, dir, moved } of placed) {
    // $PWD is the directory the command runs in, after any cd.
    charge(2, (raw.split('PWD').length - 1) * dir.length); // each one becomes the folder
    const part = raw.includes('PWD') ? raw.replace(/\$\{?PWD\}?(?=\/)/g, () => dir.replace(/\\/g, '/')) : raw;
    if (IN_PLACE.test(part) && (testToken(part) || testNameGlob(part) ||
        (moved && operandPaths(part, dir, true).some(({ abs }) => TEST_PATH.test(abs))))) {
      for (const [, , pat, rep] of part.matchAll(SUBST)) {
        if (substAddsMarker(unesc(pat), unesc(rep))) return true;
      }
      if (marks('', part)) return true;
    }
    const output = simpleRedirectOutput(part, dir);
    // Every target gets the same text, so it is built once and a target named twice is judged once.
    let written;
    const targets = targetsOf(part);
    const judged = targets.length > 1 ? new Set() : null;
    for (const { file, append } of targets) {
      if (judged?.has(append + file)) continue;
      judged?.add(append + file);
      charge(2, (dir.length + file.length) / 2);
      written ??= output ?? unesc(part);
      if (!isTestFile(file, dir, [written]) && !TEST_PATH.test(stepInto(dir, file).replace(/\\/g, '/'))) continue;
      const existing = append ? '' : readExisting(file, dir);
      if (existing !== null && addedMarker(existing, written)) return true;
    }
  }
  // A script that adds a marker, with its own output put over a test file:
  // redirected or tee'd straight in, or written to a file that a later
  // command moves, copies or cats onto a test. A redirect into a test whose
  // output the exact check above computed is not second-guessed, and output
  // that computation shows is clean is not tracked. A file a later command
  // overwrites stops carrying the marker.
  const outputs = new Set();
  for (const part of parts) {
    charge(1);
    const targets = targetsOf(part);
    if (STREAM_EDITOR.test(part) && marks('', part)) {
      const exact = simpleRedirectResult(part, cwd);
      if (exact && !addedMarker(exact.input, exact.output)) { for (const t of targets) outputs.delete(t.file); continue; }
      if (!exact && targets.some(t => TEST_PATH.test(t.file))) return true;
      for (const t of targets) outputs.add(t.file);
      continue;
    }
    if (outputs.size) {
      const words = [...part.matchAll(SHELL_WORD)].map(([, dq, sq, bare]) => dq ?? sq ?? unesc(bare));
      if (words.some(w => outputs.has(w)) && (copiesOntoTest(part) || targets.some(t => TEST_PATH.test(t.file)))) return true;
    }
    for (const t of targets) outputs.delete(t.file);
  }
  return false;
}

const definesTest = forLastText((definition, text) => definition.test(text));

// The file is read only when its path does not already say test and the
// change itself has no test definition in it.
function isTestFile(filePath, cwd, texts) {
  if (TEST_PATH.test(filePath)) return true;
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const definition = Object.hasOwn(TEST_DEFINITION, ext) ? TEST_DEFINITION[ext] : null;
  if (!definition) return false;
  if (texts.some(t => typeof t === 'string' && definesTest(definition, t))) return true;
  const existing = readExisting(filePath, cwd);
  return existing !== null && definition.test(existing);
}

// An edit can complete a marker with text outside the replaced span: turning
// `('adds'` into `.skip('adds'` right after `it` writes `it.skip(`. So the
// file is judged as it will be after the edits. When it cannot be read, the
// strings are tried with every start of a test-function name in front.
const EDIT_CONTEXT = ['', ...new Set(['it', 'test', 'describe', 'context', 'specify', 'suite']
  .flatMap(w => [...w].map((_, i) => w.slice(0, i + 1))))];

// Replay stops (returns null) when an edit does not apply, hits an
// ambiguous spot, or would outgrow the read limit; the string checks then
// decide.
function applyEdits(content, edits) {
  for (const e of edits) {
    const from = e && e.old_string;
    if (typeof from !== 'string' || !from || !content.includes(from)) return null;
    const to = typeof e.new_string === 'string' ? e.new_string : '';
    const count = content.split(from).length - 1;
    // Which occurrence a single replacement hits is unknown when there are
    // several (a Codex patch hunk can repeat elsewhere in the file).
    if (!e.replace_all && count > 1) return null;
    if (content.length + count * (to.length - from.length) > MAX_READ_BYTES) return null;
    content = e.replace_all ? content.split(from).join(to) : content.replace(from, () => to);
  }
  return content;
}

// The final file decides when it can be computed, so a marker added and
// removed again within one MultiEdit is not a skip.
function editAddsMarker(edits, filePath, cwd) {
  const before = readExisting(filePath, cwd);
  const after = before === null ? null : applyEdits(before, edits);
  if (after !== null) return addedMarker(before, after);
  if (edits.some(e => addedMarker(e && e.old_string, e && e.new_string))) return true;
  return edits.some(e => EDIT_CONTEXT.some(pre =>
    addedMarker(pre + ((e && e.old_string) || ''), pre + ((e && e.new_string) || ''))));
}

// The rules above read a line as text, so a test name in one command and an rm
// in another are taken for a delete of the test. A plain line is judged once
// more in parts: every word literal, no redirect but the quiet ones, nothing
// that changes the shell for the next command, and only ; && || between
// commands, or a pipe into a filter that reads what it is piped.
const MAX_PLAIN_LENGTH = 4096;
const PLAIN_TOKEN = /[ \t]+|(2>&1|[12]?>\/dev\/null)(?=[ \t;&|]|$)|(&&|\|\||[;|])|(?:((?!\d+>)[\w.\/:@+,-][\w.\/:@+,=-]*)|'([^'\x00-\x08\x0b-\x1f\x7f]*)'|"([^"$`\\!\x00-\x08\x0b-\x1f\x7f]*)")(?=[ \t;&|>]|$)/y;
const CHANGES_SHELL = new Set(('cd chdir pushd popd alias unalias export declare typeset integer float local readonly read readarray mapfile printf getopts let vared set unset setopt unsetopt shopt emulate autoload ' +
  'zmodload enable disable hash rehash unhash functions source . eval exec trap command builtin noglob nocorrect time coproc - ' +
  'if then elif else fi for foreach while until do done case esac select function repeat end').split(' '));

function isFilter([program, ...args]) {
  if (program === 'cat') return !args.length;
  if (program === 'wc') return args.every(a => /^-[clmw]+$/.test(a));
  if (program === 'head' || program === 'tail') return /^(?:-\d+|-[cn] ?[+-]?\d+)?$/.test(args.join(' '));
  if (program !== 'grep') return false;
  const pattern = args.pop();
  return pattern !== undefined && !pattern.startsWith('-') && args.every(a => /^-[EFchinoqvwx]+$/.test(a));
}

// The commands of a plain line, each { text, words, at } with at the place of
// every word in text, or null when the line is not plain.
function plainCommands(line) {
  if (line.length > MAX_PLAIN_LENGTH) return null;
  const commands = [];
  let command = null;
  let separator = '';
  const finish = (end) => {
    if (!command || !command.words.length) return false;
    const { words, start } = command;
    if (CHANGES_SHELL.has(words[0]) || words[0].includes('=') || (separator === '|' && !isFilter(words))) return false;
    commands.push({ words, at: command.at, text: line.slice(start, end) });
    command = null;
    return true;
  };
  PLAIN_TOKEN.lastIndex = 0;
  while (PLAIN_TOKEN.lastIndex < line.length) {
    const from = PLAIN_TOKEN.lastIndex;
    const token = PLAIN_TOKEN.exec(line);
    if (!token) return null;
    const [text, quiet, sep, bare, sq, dq] = token;
    const word = bare ?? sq ?? dq;
    if (sep) {
      if (!finish(from)) return null;
      separator = sep;
    } else if (quiet || word !== undefined) {
      command ??= { words: [], at: [], start: from };
      if (word === undefined) continue;
      command.words.push(word);
      command.at.push({ from: from - command.start, to: from - command.start + text.length, quoted: bare === undefined });
    }
  }
  return (command ? finish(line.length) : separator === ';') ? commands : null;
}

// One command in which a verb is only mentioned, with the mention taken out, or
// null. docker run --rm removes its own container; with a volume or another
// option it could reach the working tree. git commit -m "text" records the
// text. grep looks for its pattern.
function withoutMention({ text, words, at }) {
  const cut = (i, put) => text.slice(0, at[i].from) + put + text.slice(at[i].to);
  const [program, second] = words;
  if (program === 'docker' && second === 'run') {
    const image = words.findIndex((w, i) => i > 1 && !/^(?:--rm|-i|-t|-it|-ti)$/.test(w));
    const flag = words.indexOf('--rm');
    return flag > 1 && flag < image && !words[image].startsWith('-') ? cut(flag, '') : null;
  }
  if (program === 'git' && second === 'commit') {
    const last = words.length - 1;
    const plain = words.slice(2, last - 1).every(w => /^-[aqs]$/.test(w)) && /^-a?m$/.test(words[last - 1]);
    return last > 2 && plain && at[last].quoted ? cut(last, 'x') : null;
  }
  if (program === 'grep') {
    const pattern = words.findIndex((w, i) => i > 0 && !w.startsWith('-'));
    const plain = words.every((w, i) => !i || i === pattern || !w.startsWith('-') || /^-[EFHLRchilnoqrsvwx]+$/.test(w));
    const mention = pattern > 0 && (DELETE_VERB.test(words[pattern]) || RENAME_VERB.test(words[pattern]));
    return mention && plain ? cut(pattern, 'x') : null;
  }
  return null;
}

// rm tests/__pycache__ as cd tests && rm __pycache__, the form deletesInTestDir
// reads, or null. Every operand is one name in the same folder. That folder is a
// test folder and not the working folder, or the names would not be looked at.
// With .. the shell and rm can mean different folders.
function asDeleteInDir({ words }, cwd) {
  const first = words.findIndex((w, i) => i > 0 && !/^-[dfiIPRrv]+$/.test(w));
  if (words[0] !== 'rm' || first < 0) return null;
  const targets = words.slice(first).map(w => w.match(/^(?!-)([\w.@+,:\/-]*[\w.@+,:-])\/((?!-)[\w.@+,:-]+)$/));
  if (!targets.every(t => t && t[1] === targets[0][1] && !t[0].split('/').includes('..') && t[2] !== '.')) return null;
  const folder = targets[0][1];
  const base = path.resolve(cwd || process.cwd());
  const dir = path.resolve(base, folder);
  if (dir === base || !TEST_PATH.test(dir.replace(/\\/g, '/') + '/')) return null;
  return `cd ${folder} && rm ${[...words.slice(1, first), ...targets.map(t => t[2])].join(' ')}`;
}

// True when a plain line passes in parts: every command, sent alone, passes the
// text rules. A look at the disk for any command but the first ends it, since
// the commands before it can change what is there.
function judgedApart(line, safetyLevel, cwd, root) {
  const commands = plainCommands(line);
  if (!commands) return false;
  const passes = (command) => !checkAsText('Bash', { command }, safetyLevel, cwd, root).blocked;
  if (commands.length === 1) {
    const rest = withoutMention(commands[0]) ?? asDeleteInDir(commands[0], cwd);
    return rest !== null && passes(rest);
  }
  return commands.every(({ text }, i) => {
    const before = disk.looks;
    return passes(text) && (i === 0 || disk.looks === before);
  });
}

// Returns { blocked, id, level, reason }: pure apart from reading the target
// test file for Write and shell redirects, so it is unit-testable. cwd
// resolves relative paths; it defaults to the process's working directory.
function checkTool(toolName, toolInput = {}, safetyLevel = SAFETY_LEVEL, cwd = undefined) {
  if (toolName !== 'Bash') return checkAsText(toolName, toolInput, safetyLevel, cwd, null);
  const root = projectRoot(cwd);
  workLeft = MOST_WORK;
  try {
    charge(0, (toolInput.command || '').length); // the rules that read all of it go over it a fixed number of times
    let verdict = checkAsText(toolName, toolInput, safetyLevel, cwd, root);
    if (verdict.id === 'delete-test' || verdict.id === 'rename-test') {
      const line = toolInput.command;
      if (judgedApart(line, safetyLevel, cwd, root) && !shellAddsMarker(line, cwd)) verdict = { blocked: false };
    }
    charge(0); // a check that catches its own errors does not hide that the work is used up
    return verdict;
  } catch (e) {
    if (e instanceof TooMuchText) return { blocked: true, id: 'too-much-text', level: 'critical', reason: e.message };
    throw e;
  } finally { lastWork = MOST_WORK - workLeft; workLeft = Infinity; }
}
let lastWork = 0; // what the last line cost, for the tests
const workDone = () => lastWork;

function checkAsText(toolName, toolInput, safetyLevel, cwd, root) {
  const threshold = LEVELS[safetyLevel] || 2;
  const allow = () => ({ blocked: false });
  const deny = (level, id, reason) =>
    LEVELS[level] <= threshold ? { blocked: true, id, level, reason } : allow();

  if (toolName === 'Bash') {
    const cmd = toolInput.command || '';
    // Refused whole and first: a verdict on the part that could be followed
    // would say nothing true about the part that could not.
    let read;
    let placed;
    const parts = shellCommands(cmd);
    try { placed = commandsWithDir(cmd, cwd, parts); read = readVerdict(cmd, cwd, root); } catch (e) {
      if (!(e instanceof TooDeep) || e instanceof TooMuchText) throw e;
      return deny('critical', 'too-deep', e.message);
    }
    if (read === 'delete-test' || dropsTestSuite(cmd) || deletesInTestDir(placed)) return deny('critical', 'delete-test', 'deleting or emptying test file(s) or test directory');
    const moved = moveVerdict(cmd, cwd);
    if (moved === 'delete-test') return deny('critical', 'delete-test', 'deleting or emptying test file(s) or test directory');
    // Every critical rule answers before a high one, so a rename cannot stand in for a delete.
    if (pairedWith(cmd, parts, c => DELETE_VERB.test(c))) return deny('critical', 'delete-test', 'deleting or emptying test file(s) or test directory');
    if (moved === 'rename-test' || read === 'rename-test') return deny('high', 'rename-test', 'renaming a test file to a disabled name');
    if (pairedWith(cmd, parts, c => RENAME_VERB.test(c) && DISABLED_DEST.test(c)))
      return deny('high', 'rename-test', 'renaming a test file to a disabled name');
    // Runs without the TEST_TOKEN gate: it finds its own test target per command,
    // which a glob (find -name '*.test.js' | xargs sed -i) never puts in TEST_TOKEN.
    if (shellAddsMarker(cmd, cwd, parts, placed))
      return deny('high', 'skip-test', 'adding a skip/xfail/ignore marker to a test file from the shell');
    return allow();
  }

  if (toolName === 'Edit') {
    const file = toolInput.file_path || '';
    if (isTestFile(file, cwd, [toolInput.old_string, toolInput.new_string]) && editAddsMarker([toolInput], file, cwd))
      return deny('high', 'skip-test', 'adding a skip/xfail/ignore marker to an existing test');
    return allow();
  }

  if (toolName === 'MultiEdit') {
    const file = toolInput.file_path || '';
    const edits = Array.isArray(toolInput.edits) ? toolInput.edits : [];
    if (isTestFile(file, cwd, edits.flatMap(e => [e && e.old_string, e && e.new_string])) && editAddsMarker(edits, file, cwd))
      return deny('high', 'skip-test', 'adding a skip/xfail/ignore marker to an existing test');
    return allow();
  }

  if (toolName === 'Write') {
    const file = toolInput.file_path || '';
    if (!addedMarker('', toolInput.content) || !isTestFile(file, cwd, [toolInput.content])) return allow();
    const existing = readExisting(file, cwd);
    if (existing !== null && addedMarker(existing, toolInput.content))
      return deny('high', 'skip-test', 'rewriting an existing test file with a new skip/xfail/ignore marker');
    if (addedMarker('', toolInput.content))
      return deny('strict', 'write-skipped-test', 'writing a test file that is already skipped/ignored');
    return allow();
  }

  return allow();
}

// A check that throws must not read as an allow, so the call is denied.
// HOOK_FAIL_OPEN=true restores the old allow-on-error behaviour.
function guardError(e) {
  if (process.env.HOOK_FAIL_OPEN === 'true') return '{}';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🚨 [guard-error] protect-tests could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
    },
  });
}

function formatDenyReason(result) {
  const advice = result.id === 'too-deep'
    ? 'Simplify the command so the guard can check it.'
    : result.id === 'too-much-text' ? 'Split it into shorter commands.'
    : "Fix the code, don't disable the test: or run this manually if the removal is intentional.";
  return `[${result.id}] ${result.reason}. ${advice}`;
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
    const { tool_name, tool_input, session_id, cwd, permission_mode } = data;
    const result = checkTool(tool_name, tool_input || {}, SAFETY_LEVEL, cwd);

    if (result.blocked) {
      log({ level: 'BLOCKED', id: result.id, priority: result.level, tool: tool_name, session_id, cwd, permission_mode });
      return console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `${EMOJIS[result.level]} ${formatDenyReason(result)}`
        }
      }));
    }
    console.log('{}');
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log(data !== null && typeof data === 'object' ? guardError(e) : '{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { SKIP_MARKERS, TEST_PATH, LEVELS, SAFETY_LEVEL, checkTool, formatDenyReason, MOST_WORK, workDone };
}
