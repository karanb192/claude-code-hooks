#!/usr/bin/env node
/**
 * Git Safety - PreToolUse Hook for Bash
 * Blocks destructive git and gh CLI operations. Logs to: ~/.claude/hooks-logs/
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default 'high')
 *   Override via the HOOK_SAFETY_LEVEL env var; invalid values fall back to the
 *   default. Prefer the env var over editing this file: plugin updates
 *   overwrite installed files.
 *   critical - no git-safety rules apply (defer entirely to block-dangerous-commands.js)
 *   high     - branch-aware guardrails (commit/merge/rebase/reset/push,
 *              cherry-pick/revert/am and a merging or rebasing pull while on a
 *              protected branch), protected-branch deletion, direct pushes to
 *              main/master by name, and destructive gh CLI operations
 *   strict   - + force-push, so this hook is self-sufficient standalone
 *
 * Composition with block-dangerous-commands.js:
 *   That hook already blocks force-push (any, and to main/master) and
 *   `git reset --hard` on any branch. At the default 'high' level this hook adds
 *   only the complementary coverage above, so the two do not overlap. Raise this
 *   hook to 'strict' (or leave the sibling out) if you run git-safety on its own.
 *
 * Setup (plugin, recommended):
 *   /plugin marketplace add karanb192/claude-code-hooks
 *   /plugin install git-safety@claude-code-hooks
 *
 * Classic setup still works: copy the script somewhere stable and register it
 * in .claude/settings.json:
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Bash",
 *       "hooks": [{ "type": "command", "command": "node /path/to/git-safety.js" }]
 *     }]
 *   }
 * }
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_SAFETY_LEVEL = 'high';
const SAFETY_LEVEL = ['critical', 'high', 'strict'].includes(process.env.HOOK_SAFETY_LEVEL)
  ? process.env.HOOK_SAFETY_LEVEL
  : DEFAULT_SAFETY_LEVEL;

const PROTECTED_BRANCHES = ['main', 'master'];

// >>> rule-search: kept identical in block-dangerous-commands, git-safety and protect-secrets;
// tests/rule-search.test.js pins the three copies.

// A rule of the form "a name, anything, a target" makes the engine's own search start again at every
// name, so its time grows with the square of a long line. RuleRegExp has the same source and gives the
// same answer, but keeps for each place in the rule where in the text it cannot match, so it looks at
// each pair once. It knows the syntax the rules use, and its first test throws on any other.
class RuleRegExp extends RegExp {
  // Private: a pattern is part of what check returns, and may be printed or serialized.
  #parsed;
  #needs;
  #rule;
  test(text) {
    this.#parsed ??= parseRule(this.source);
    this.#needs ??= neededBy(this.#parsed).map((words) => new RegExp(words.join('|'), this.flags));
    if (!this.#needs.every((words) => words.test(text))) return false;
    this.#rule ??= buildRule(this.#parsed, this.flags);
    return ruleMatches(this.#rule, String(text));
  }
}

const MATCH = 0; const CHAR = 1; const BRANCH = 2; const ASSERT = 3; const LOOK = 4; const ATOMIC = 5;
const NOT_ASCII = 128;
const AT_END = 129;
const ruleSets = new Map();

// Which characters one piece of a rule (a letter, \s, [^;|&]) takes. The engine itself is asked, once for
// each character.
function ruleSet(source, flags) {
  const key = flags + source;
  if (!ruleSets.has(key)) {
    const known = new Map();
    const ascii = new Int8Array(128);
    let regex;
    const ask = (c) => { regex ??= new RegExp(`^${source}$`, flags); return regex.test(String.fromCharCode(c)); };
    ruleSets.set(key, (c) => {
      if (c < 128) return (ascii[c] ||= ask(c) ? 1 : -1) > 0;
      if (!known.has(c)) known.set(c, ask(c));
      return known.get(c);
    });
  }
  return ruleSets.get(key);
}

function parseRule(source) {
  let i = 0;
  let groups = 0;
  const unknown = () => { throw new Error(`a rule has syntax RuleRegExp does not read, at ${i}: ${source.slice(i, i + 20)}`); };
  const eat = (s) => source.startsWith(s, i) && !!(i += s.length);
  const either = () => {
    const of = [sequence()];
    while (eat('|')) of.push(sequence());
    return of.length > 1 ? { either: of } : of[0];
  };
  const inside = () => { const body = either(); if (!eat(')')) unknown(); return body; };
  const sequence = () => {
    const all = [];
    while (i < source.length && source[i] !== '|' && source[i] !== ')') all.push(repeated(piece()));
    return { all };
  };
  const repeated = (body) => {
    const count = /^(?:[*+?]|\{(\d+)(,(\d*))?\})(\??)/.exec(source.slice(i, i + 20));
    if (!count) return body;
    i += count[0].length;
    const [min, max] = { '*': [0, Infinity], '+': [1, Infinity], '?': [0, 1] }[count[0][0]] || [Number(count[1]), count[2] ? Number(count[3] || Infinity) : Number(count[1])];
    return { body, min, max, lazy: !!count[4] };
  };
  const piece = () => {
    if (eat('(?:')) return inside();
    for (const [open, behind, not] of [['(?=', false, false], ['(?!', false, true], ['(?<=', true, false], ['(?<!', true, true]]) {
      if (!eat(open)) continue;
      const look = inside();
      const only = look.all?.length === 1 && look.all[0].group;
      // (?=(...))\1 takes the first way its text matches and never another one.
      if (open === '(?=' && only && (eat(`\\${only}`) || eat(`\\k<${look.all[0].name}>`))) return { atomic: look };
      return { look, behind, not };
    }
    if (eat('(')) {
      const name = /^\?<(\w+)>/.exec(source.slice(i, i + 40));
      if (name) i += name[0].length; else if (source[i] === '?') unknown();
      const group = ++groups;
      return { all: [inside()], group, name: name?.[1] };
    }
    if (eat('^')) return { assert: '^' };
    if (eat('$')) return { assert: '$' };
    if (eat('\\b')) return { assert: 'b' };
    const one = /^(?:\[(?:[^\]\\]|\\[^])+\]|\\[sSwWdDnrt]|\\[^A-Za-z0-9]|[^\\[\](){}*+?|^$])/.exec(source.slice(i, i + 200));
    if (!one) unknown();
    i += one[0].length;
    return { set: one[0] };
  };
  const rule = either();
  if (i < source.length) unknown();
  return rule;
}

// The words a text must hold to match: lists, of each of which it holds at least one. The engine looks for
// them first, which answers most texts.
function neededBy(part) {
  if (part.look) return part.not ? [] : neededBy(part.look);
  if (part.atomic) return neededBy(part.atomic);
  if (part.body) return part.min > 0 ? neededBy(part.body) : [];
  if (part.either) {
    // One list of each branch makes a list for the whole: all first ones, all second ones and so on.
    const each = part.either.map(neededBy);
    if (!each.every((lists) => lists.length)) return [];
    const most = Math.max(...each.map((lists) => lists.length));
    return Array.from({ length: most }, (_, k) => [...new Set(each.flatMap((lists) => lists[Math.min(k, lists.length - 1)]))]);
  }
  const lists = [];
  let word = '';
  const end = () => { if (word.replace(/\\/g, '').length > 1) lists.push([word]); word = ''; };
  for (const p of part.all || []) {
    if (p.set && /^(?:[^\\[.]|\\[^A-Za-z0-9])$/.test(p.set)) { word += p.set; continue; }
    end();
    lists.push(...neededBy(p));
  }
  end();
  return lists;
}

// The states of a rule. back: the text is read from right to left, for (?<= ) and (?<! ).
function buildRule(parsed, flags) {
  if (/[^i]/.test(flags)) throw new Error(`a rule has a flag RuleRegExp does not know: ${flags}`);
  let ids = 0;
  const branch = (outs, atomic) => ({ op: BRANCH, id: ids++, outs, by: new Array(130), goesOn: new Uint8Array(130), atomic, seen: null });
  const build = (part, next, back, atomic) => {
    if (part.set) return { op: CHAR, takes: ruleSet(part.set, flags), source: part.set, next };
    if (part.assert) return { op: ASSERT, kind: part.assert, next };
    if (part.look) return { op: LOOK, start: program(part.look, part.behind, false), behind: part.behind, not: part.not, next };
    if (part.atomic) {
      if (back) throw new Error('a rule has (?=(...))\\1 in a (?<= )');
      return { op: ATOMIC, start: program(part.atomic, false, true), next };
    }
    if (part.all) return (back ? part.all : [...part.all].reverse()).reduce((to, p) => build(p, to, back, atomic), next);
    if (part.either) return branch(part.either.map(p => build(p, next, back, atomic)), atomic);
    const order = (again, out) => (part.lazy ? [out, again] : [again, out]);
    let to = next;
    if (part.max === Infinity) {
      to = branch([], atomic);
      const again = build(part.body, to, back, atomic);
      to.outs = order(again, next);
      if (part.min > 0) to = again;
    } else for (let k = part.min; k < part.max; k++) to = branch(order(build(part.body, to, back, atomic), next), atomic);
    for (let k = part.max === Infinity ? 1 : 0; k < part.min; k++) to = build(part.body, to, back, atomic);
    return to;
  };
  const program = (part, back, atomic) => branch([build(part, { op: MATCH }, back, atomic)], atomic);
  const start = program(parsed, false, false);
  return { start, opening: openingOf(start, flags) };
}

// A regex for the first characters of a match, by which the engine finds the places where one can begin.
function openingOf(start, flags) {
  for (let length = 4; ; length--) {
    const openings = new Set();
    const seen = new Set();
    const add = (s, typed, left) => {
      if (!left || s.op === MATCH) { openings.add(typed); return; }
      if (s.op === BRANCH) {
        const key = `${s.id} ${typed}`;
        if (!seen.has(key) && seen.add(key)) for (const out of s.outs) { if (openings.size > 150) return; add(out, typed, left); }
      } else if (s.op === CHAR) add(s.next, typed + s.source, left - 1);
      else if (s.op === ATOMIC) openings.add(typed);
      else add(s.next, s.op === ASSERT ? typed + (s.kind === 'b' ? '\\b' : s.kind) : typed, left);
    };
    add(start, '', length);
    if (openings.size <= 150 || length === 1) return new RegExp([...openings].join('|'), `g${flags}`);
  }
}

// Whether a state can go on when c is the next character.
function canTake(state, c, busy = new Set()) {
  switch (state.op) {
    case MATCH: return true;
    case CHAR: return c === NOT_ASCII || (c !== AT_END && state.takes(c));
    case ATOMIC: return canTake(state.start, c, busy);
    case BRANCH: return !busy.has(state) && !!busy.add(state) && state.outs.some(s => canTake(s, c, busy));
    default: return canTake(state.next, c, busy);
  }
}

// The states a branch leads to when c is the next character, in the order the rule tries them.
function waysOn(state, c) {
  const ways = [];
  const seen = new Set();
  const add = (s) => {
    if (seen.has(s)) return;
    seen.add(s);
    if (s.op === BRANCH) s.outs.forEach(add);
    else if (canTake(s, c)) ways.push(s);
  };
  add(state);
  return ways;
}

// The character at a place as waysOn wants it.
const kindAt = (text, at) => (at < 0 || at >= text.length ? AT_END : Math.min(text.charCodeAt(at), NOT_ASCII));
const inUse = []; // the branches that hold something about the text at hand
const isWord = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;

// Where the rule that begins at start ends when it matches at `from`, or -1. Each branch keeps, for each
// place in the text, 1 when nothing matches from there, or the end it leads to plus 2. part: this is a
// (?= ) or the like, which is asked again from other places, so the way to a match is kept as well.
function runRule(start, text, from, back, part) {
  const n = text.length;
  const states = [start];
  const places = [from];
  const parents = [-1];
  const passed = [];
  const done = (end, parent) => {
    for (let k = parent; k >= 0; k = passed[k + 2]) passed[k].seen[passed[k + 1]] = start.atomic ? end + 2 : 2;
    return end;
  };
  while (states.length) {
    let s = states.pop();
    let p = places.pop();
    let parent = parents.pop();
    for (;;) {
      if (s.op === BRANCH) {
        if (!s.seen) { s.seen = s.atomic ? new Int32Array(n + 1) : new Uint8Array(n + 1); inUse.push(s); }
        let known;
        let c;
        // Where the next character leads only back to this branch, as in the middle of [^;]*, the walk goes on.
        for (;; p += back ? -1 : 1) {
          known = s.seen[p];
          if (known) break;
          s.seen[p] = 1;
          c = kindAt(text, back ? p - 1 : p);
          if (!s.by[c]) {
            s.by[c] = waysOn(s, c);
            s.goesOn[c] = !part && c < NOT_ASCII && s.by[c].length === 1 && s.by[c][0].op === CHAR && s.by[c][0].next === s ? 1 : 0;
          }
          if (!s.goesOn[c]) break;
        }
        if (known === 1) break;
        if (known) return done(known - 2, parent);
        const ways = s.by[c];
        if (!ways.length) break;
        if (part) { passed.push(s, p, parent); parent = passed.length - 3; }
        for (let k = ways.length - 1; k > 0; k--) { states.push(ways[k]); places.push(p); parents.push(parent); }
        s = ways[0];
        continue;
      }
      if (s.op === MATCH) return done(p, parent);
      if (s.op === CHAR) {
        const at = back ? p - 1 : p;
        if (at < 0 || at >= n || !s.takes(text.charCodeAt(at))) break;
        p = back ? p - 1 : p + 1;
      } else if (s.op === ASSERT) {
        if (s.kind === '^' ? p !== 0 : s.kind === '$' ? p !== n
          : (p > 0 && isWord(text.charCodeAt(p - 1))) === (p < n && isWord(text.charCodeAt(p)))) break;
      } else if (s.op === LOOK) {
        if ((runRule(s.start, text, p, s.behind, true) >= 0) === s.not) break;
      } else {
        p = runRule(s.start, text, p, false, true);
        if (p < 0) break;
      }
      s = s.next;
    }
  }
  return -1;
}

function ruleMatches({ start, opening }, text) {
  let matches = false;
  for (let p = 0; p <= text.length && !matches; p++) {
    opening.lastIndex = p;
    const begin = opening.exec(text);
    if (!begin) break;
    p = begin.index;
    matches = runRule(start, text, p, false, false) >= 0;
  }
  for (const s of inUse) s.seen = null;
  inUse.length = 0;
  return matches;
}
// <<< rule-search

// git with global options before the subcommand (git -C repo push, git -c k=v push).
// Option values may be quoted, attached (-C/repo) or a separate word (--git-dir /repo).
// A value is one shell word, so quotes and escapes may sit anywhere in it
// (user.name="Ada Lovelace", my\ repo). The alternatives never match the same
// text, so a long option run stays linear.
const GIT_VAL = '(?:[^\\s"\'\\\\]|\\\\[\\s\\S]|"[^"]*"|\'[^\']*\')+';
const GIT_LONG_VAL = '(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env|attr-source)';
const GIT = '\\bgit(?:\\s+(?:-[Cc]\\s*' + GIT_VAL + '|--' + GIT_LONG_VAL + '(?:=|\\s+)' + GIT_VAL + '|--(?!' + GIT_LONG_VAL + '\\b)[\\w-]+(?:=' + GIT_VAL + ')?|-(?![Cc])[A-Za-z]))*\\s+';

// gh pr|issue|release|repo <verb>, with group flags such as -R owner/repo between the two words.
const gh = (group, verb) => new RegExp('\\bgh\\s+' + group + '(?:\\s+-[^\\s;&|]*(?:\\s+[^-\\s;&|][^\\s;&|]*)?)*\\s+' + verb + '\\b');

// What is allowed on a protected branch besides main's own list: a call that only ends a merge
// or a rebase, and the commands merge-base, merge-tree and commit-graph, which move no branch.
// Each is allowed only when it is the whole line: one git call, written with letters, digits,
// spaces and . / : = @ ^ ~ , + - only. With a quote, a variable, a substitution, a pipe, a list
// operator or a second command on the line, what the call's output or the rest of the line does
// is not known (git merge-base a b | tee .git/refs/heads/main), so that line is judged as
// before. Three quiet redirects are taken out first.
const QUIET = /(^|[ \t])(?:2>&1|[12]?>\/dev\/null|>&2)(?=$|[ \t])/g;
const PLAIN_LINE = /^[\w \t.\/:=@^~,+-]*$/;
const isPlain = (typed) => PLAIN_LINE.test(String(typed).replace(QUIET, '$1'));
// Set by checkLine for the line it is judging.
let plain = false;
// Other commands whose names start like a rule's command.
const OTHER = { commit: ['commit-graph'], merge: ['merge-base', 'merge-tree'] };

const PATTERNS = [
  // STRICT - force-push is normally handled by block-dangerous-commands.js.
  // Only enforced here at 'strict' so git-safety is self-sufficient standalone.
  // -f may sit in a short-flag cluster (-fu, -uf), but not after -o, whose value is the rest of the word.
  // A refspec with a leading + (origin +feature) force-updates that ref. flags is the rule without
  // that branch: when only a + word matched, plusIsPushOption may waive it.
  { level: 'strict', id: 'force-push',              segment: true, regex: new RegExp(GIT + 'push\\b[^;&|\\n]*\\s["\']?(?:(?:--force|-[A-Za-eg-np-z0-9]*f[A-Za-z0-9]*)["\']?(?=\\s|$|[;&|"\')<>])|\\+[^\\s;&|])'), flags: new RegExp(GIT + 'push\\b[^;&|\\n]*\\s["\']?(?:--force|-[A-Za-eg-np-z0-9]*f[A-Za-z0-9]*)["\']?(?=\\s|$|[;&|"\')<>])'), reason: 'Force-pushing is not allowed' },

  // HIGH - complementary coverage the sibling hook does not provide

  // Block pushing directly to a protected branch by name
  // The branch as a whole ref (origin main, HEAD:main, +main, refs/heads/main, heads/main), so my-main-feature is not main.
  // A ref ends at a space, separator, quote, closing paren or redirect: (cd repo && git push origin main).
  { level: 'high', id: 'push-main',                 segment: true, regex: new RegExp(GIT + 'push\\b[^;&|\\n]*[\\s:+"\'](?:(?:refs\\/)?heads\\/)?main(?=$|[\\s;&|:"\')<>])'),   reason: 'Pushing to main is not allowed' },
  { level: 'high', id: 'push-master',               segment: true, regex: new RegExp(GIT + 'push\\b[^;&|\\n]*[\\s:+"\'](?:(?:refs\\/)?heads\\/)?master(?=$|[\\s;&|:"\')<>])'), reason: 'Pushing to master is not allowed' },

  // Block deleting protected branches locally: a delete flag anywhere in the call (-d, -D, -Dq,
  // --delete) and main or master as any whole branch word (-d -f main, -D old main, -D -- main).
  { level: 'high', id: 'branch-delete-protected',   segment: true, regex: new RegExp(GIT + 'branch\\b(?=[^;&|\\n]*\\s["\']?(?:-[A-CE-Za-ce-z]*[dD]|--delete\\b))[^;&|\\n]*[\\s"\'](?:main|master)(?=$|[\\s;&|)"\'<>])'), reason: 'Deleting a protected branch is not allowed' },

  // Block direct changes when on a protected branch. The patterns match every word that starts like
  // the command (commit-graph, merge-base, merge-file); writesCommit then lets a line go when each such
  // word is a call that writes no commit. commit-tree still counts as a commit: git update-ref can put
  // what it writes on the branch.
  { level: 'high', id: 'commit-on-protected',       regex: new RegExp(GIT + 'commit\\b'),                                reason: 'Committing directly on {branch} is not allowed', branchOnly: true, sub: 'commit', mention: 'commit\\b' },
  { level: 'high', id: 'merge-on-protected',        regex: new RegExp(GIT + 'merge\\b'),                                 reason: 'Merging into {branch} is not allowed', branchOnly: true, sub: 'merge', mention: 'merge\\b' },
  { level: 'high', id: 'rebase-on-protected',       regex: new RegExp(GIT + 'rebase\\b'),                                reason: 'Rebasing {branch} is not allowed', branchOnly: true, sub: 'rebase', mention: 'rebase\\b' },
  { level: 'high', id: 'reset-on-protected',        regex: new RegExp(GIT + 'reset\\b'),                                 reason: 'Resetting {branch} is not allowed', branchOnly: true },
  { level: 'high', id: 'push-on-protected',         regex: new RegExp(GIT + 'push\\b'),                                  reason: 'Pushing from {branch} is not allowed', branchOnly: true },
  // Other calls that write commits on the branch. -n/--no-commit and --abort/--quit write none (see commitFree).
  { level: 'high', id: 'cherry-pick-on-protected',  regex: new RegExp(GIT + 'cherry-pick\\b'),                           reason: 'Cherry-picking onto {branch} is not allowed', branchOnly: true, sub: 'cherry-pick' },
  { level: 'high', id: 'revert-on-protected',       regex: new RegExp(GIT + 'revert\\b'),                                reason: 'Reverting commits on {branch} is not allowed', branchOnly: true, sub: 'revert' },
  { level: 'high', id: 'am-on-protected',           regex: new RegExp(GIT + 'am\\b'),                                    reason: 'Applying patches with git am on {branch} is not allowed', branchOnly: true, sub: 'am' },
  // A plain pull (git pull, git pull origin main, --ff-only) stays allowed; see pullMerges.
  { level: 'high', id: 'pull-merge-on-protected',   regex: new RegExp(GIT + 'pull\\b'),                                  reason: 'Merging or rebasing into {branch} with git pull is not allowed', branchOnly: true, sub: 'pull' },

  // Block destructive gh CLI operations
  { level: 'high', id: 'gh-pr-merge',               regex: gh('pr', 'merge'),                                 reason: 'Merging PRs via gh CLI is not allowed' },
  { level: 'high', id: 'gh-pr-close',               regex: gh('pr', 'close'),                                 reason: 'Closing PRs via gh CLI is not allowed' },
  { level: 'high', id: 'gh-issue-close',            regex: gh('issue', 'close'),                              reason: 'Closing issues via gh CLI is not allowed' },
  { level: 'high', id: 'gh-release-delete',         regex: gh('release', 'delete'),                           reason: 'Deleting releases via gh CLI is not allowed' },
  { level: 'high', id: 'gh-repo-delete',            regex: gh('repo', 'delete'),                              reason: 'Deleting repos via gh CLI is not allowed' },
];

// A name that a rule starts from can stand on a line many times.
for (const p of PATTERNS) for (const key of ['regex', 'flags']) if (p[key]) p[key] = new RuleRegExp(p[key]);

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🚨', high: '⛔', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'git-safety', ...data }) + '\n');
  } catch {}
}

// The branch git reports for a folder. With the payload's cwd given, a folder
// that is not a git repository has no branch (''), and any other failure (the
// folder is missing, git cannot run) reads as UNREADABLE, which the branch
// rules refuse. Without a cwd, the hook's own folder is read as before.
const UNREADABLE = '(unreadable branch)';
const isProtectedBranch = (b) => b === UNREADABLE || PROTECTED_BRANCHES.includes(b);

function getCurrentBranch(cwd) {
  if (!cwd) {
    try {
      return execFileSync('git', ['branch', '--show-current'], { encoding: 'utf-8' }).trim();
    } catch {
      return '';
    }
  }
  try {
    return execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } }).trim();
  } catch (e) {
    return /not a git repository/i.test(String(e.stderr || '')) ? '' : UNREADABLE;
  }
}

// >>> shell-reading: kept identical in block-dangerous-commands, git-safety and
// protect-secrets; tests/shell-reading.test.js pins the three copies.

// Separators inside quotes are argument text, not command boundaries, and an
// unquoted # starts a comment, so segment-scoped patterns run on a copy with
// quoted and escaped separators blanked and comments dropped. A quote that
// opens right after = (--push-option="x;main") is an option value: its text is
// blanked too, so it cannot pose as a ref. A quoted whole word ("main") or
// a quoted refspec side (HEAD:"main") stays.
function maskQuotedSeparators(cmd) {
  let out = '';
  let last = ''; // the end of out: to read it there would copy out at every quote
  let q = '';
  let blank = false;
  const put = (s) => { out += s; last = s; };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && q !== "'" && i + 1 < cmd.length) {
      const next = cmd[++i];
      put(blank || /[;&|]/.test(next) ? '__' : ch + next);
      continue;
    }
    if (q) {
      if (ch === q) { q = ''; blank = false; }
      else if (blank) { put('_'); continue; }
      // A placeholder, not a space: "topic;main" is one ref word, not topic and main.
      else if (/[;&|]/.test(ch)) { put('_'); continue; }
      else if (ch === '\n') { put(' '); continue; }
    } else if (ch === '"' || ch === "'") {
      q = ch;
      blank = last.endsWith('=');
    } else if (ch === '#' && (i === 0 || /\s/.test(cmd[i - 1]))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    put(ch);
  }
  return out;
}

const SHELL_NAME = /^(?:ba|z|da|k)?sh$/;
// Readers that never run what arrives on stdin (not sort: --compress-program runs one).
const DATA_READERS = new Set(['cat', 'tee', 'head', 'tail', 'wc', 'uniq', 'tr', 'cut', 'nl', 'fold']);
const KEYWORDS = new Set(['!', '{', '}', '(', ')', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'select', 'time', 'export', 'local', 'declare', 'typeset', 'readonly']);
const OPENERS = new Set(['{', 'if', 'for', 'while', 'until', 'select', 'case']);
const CLOSERS = new Set(['}', 'fi', 'done', 'esac']);
// The mention exceptions hold only for a line in which no command can make the
// dropped text run. Every command must be one of these, which run nothing they
// are handed: the readers above, the commands below, and the git and gh calls
// below. git runs hooks (commit, push, ref and index updates all can, from any
// directory core.hooksPath names), so a line with git or gh pr must not write,
// copy, move, link, delete or chmod any file, since that file could be a hook.
// No line may write to a path a shell, git or the system runs, or write after
// cd or pushd, which hides the real path from that check.
const INERT = new Set(['cd', 'pushd', 'popd', 'pwd', 'ls', 'mkdir', 'true', 'false', ':', 'test', '[', 'sleep', 'date', 'grep', 'echo', 'printf']);
const WRITERS = new Set(['tee', 'cp', 'mv', 'ln', 'rm', 'touch', 'chmod']);
const GIT_INERT = /^(?:add|status|diff|log|show|commit|branch|switch|checkout|restore|stash|rm|mv|tag|push|fetch|pull)$/;
const GIT_INERT_GLOBALS = new Set(['-C', '-P', '--no-pager']);
const GIT_RUNS = /^--?(?:upload-pack|receive-pack|exec|ext-diff|textconv)\b/;
const WRITE_REDIRECT = new Set(['>', '>>', '>|', '&>', '&>>', '<>', '>&']);
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
const SAFE_TARGET = /^(?:\/dev\/(?:null|stdout|stderr)|[12]|-)$/;
// Paths a shell, git or the system runs.
const SCRIPT_FILE = /(?:^|\/)(?:\.git\/(?:hooks\/[^/]+|config)|\.?(?:husky|githooks)\/[^/]+|\.gitconfig|\.(?:bash|zsh|ksh|csh|tcsh)rc|\.(?:bash_)?profile|\.bash_login|\.z(?:profile|shenv|login))$|^\/etc\/|cron|Launch(?:Agents|Daemons)\/|systemd\/|\.(?:sh|bash|zsh|ksh|command)$/;
const REDIRECT = /^\d*(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<&|<>|<|>)/;
const ANSI = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const MAX_DEPTH = 6;
const HEREDOC_START = /<<(?!<)(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^ \t\n;&|<>()'"\\])+)/y;
// The end lines that these heredocs lack, to stand after the text before. A \ there gets a space,
// or it would join them.
const endLines = (before, heredocs) => (before.endsWith('\\') ? ' \n' : '\n') + heredocs.map((h) => h.as + '\n').join('');

// Reads a command line the way bash splits it: words with their quotes
// removed, operators, redirects, heredoc bodies, and each command
// substitution as a nested frame. It never runs anything. sure is false when
// the text is not plain enough to read with certainty (an open quote, an
// unmatched paren, a function definition, nesting past MAX_DEPTH).
//
// how (one of SHELLS) and outer are for respell alone: where that shell ends each
// heredoc and $( ). Then only edits, moved, broken, unended and top.open count, and
// without how nothing here reads differently.
function readShell(src, how = null, outer = 0) {
  const frames = [];
  const heredocs = [];
  const comments = [];
  let pending = [];
  let sure = true;
  let i = 0;
  let n = src.length;

  const scans = how === 'bash 3' || how === 'bash 4';
  const edits = []; // [from, to, text to put there]
  let moved = false; // some text is not where the reading without how has it
  let broken = -1; // from here on the shell finds no command it can run
  let unit = 0; // where the last command that bash reads as a whole starts
  let tooDeep = false;
  const hasCase = scans && /\bcase\b/.test(src); // then a ) may end a pattern
  let unended = []; // heredocs whose text runs to the end of what is read
  let waiting = null; // { list, rest }: heredocs outside the $( ) being read, whose text comes after it
  let inSub = 0;
  let gaveUp = false; // a look for a ) has failed in this line, $( ) or "..."
  let endWord = ''; // a short delimiter that is nowhere in src, since every such heredoc gets it
  const gone = new Set(); // each \ that bash drops with the line break after it
  // Something that starts at begin has no end. With how, reading stops there.
  const lost = (begin) => {
    sure = false;
    if (!how) return false;
    if (broken < 0) broken = begin;
    i = n;
    return true;
  };

  // Where bash before 5.1 ends the "..." or $(...) that p is in, or -1. It looks for
  // the end before it reads any command, by counting brackets and quotes. To bash 3 the
  // text of a heredoc counts too; bash 4 skips it, up to a line that starts with the
  // delimiter. notes: a # can start a comment. deep: in a nested $( ) as well.
  const pairEnd = (p, close, { notes = false, deep = false, joins = true } = {}) => {
    const up = [];
    let top = { close, open: close === ')' ? '(' : '', count: 1, notes };
    let dollar = false;
    let comment = false;
    const enter = (next) => { up.push(top); top = { count: 1, ...next }; };
    const joined = (at) => src[at] === '\\' && src[at + 1] === '\n' && (joins || gone.has(at)) && !!gone.add(at);
    for (; p < n; p++) {
      const c = src[p];
      if (top.close !== "'" && joined(p)) { p++; continue; }
      if (comment && c !== '\n') continue;
      comment = false;
      const after = dollar;
      dollar = c === '$';
      if (c === top.close) {
        if (--top.count) continue;
        if (!up.length) return p;
        top = up.pop();
      } else if (c === '\\' && (top.close !== "'" || top.ansi)) p++;
      else if (top.close === "'") continue;
      else if (c === '#' && top.notes && /\s/.test(src[p - 1])) comment = true;
      else if (how === 'bash 4' && top.open === '(' && c === '<') {
        HEREDOC_START.lastIndex = p;
        const m = HEREDOC_START.exec(src);
        if (!m) continue;
        top.delim = top.delim || m[2].replace(/\\(.)|['"]/g, '$1');
        top.dash = !!m[1];
        p += m[0].length - 1;
      } else if (c === '\n' && top.delim) {
        let found = false;
        while (!found && p < n) {
          let line = '';
          for (p++; p < n && src[p] !== '\n' && !(src[p] === ')' && line === top.delim); p++) {
            if (joined(p)) p++;
            else if (line || !top.dash || src[p] !== '\t') line += src[p];
          }
          found = line.startsWith(top.delim);
        }
        top.delim = '';
        p--;
      } else if (c === top.open && (c !== '{' || after)) top.count++;
      else if (top.open ? /['"`]/.test(c) : top.close === '"' && c === '`') enter({ close: c, ansi: after });
      else if (top.close === '"' && after && /[({[]/.test(c)) enter({ close: { '(': ')', '{': '}', '[': ']' }[c], open: c, notes: deep });
    }
    return -1;
  };

  // h.delim as this shell reads it. Where readShell reads another one, a word that is nowhere in src
  // takes its place in the spelling.
  const shellDelimiter = (h, target, depth, cmd, tick) => {
    const typed = src.slice(target.start, target.end);
    const usual = h.delim;
    // To dash the $ of $'EOF' and $"EOF" is a letter, to zsh that of $"EOF".
    if (/^\$['"]/.test(typed) && (how === 'dash' || (how === 'zsh' && typed[1] === '"'))) h.delim = '$' + typed.slice(2, -1);
    if (h.dash && how === 'zsh') h.delim = h.delim.replace(/^\t+/, '');
    // To a shell the \r of a Windows line end is one more letter.
    while (src[i] === '\r') h.delim += src[i++] + readWord(depth, cmd, tick).value;
    if (h.delim === usual) return;
    if (!endWord) {
      const used = new Set(src.replace(/\\\n/g, '').match(/EOF_\d+/g));
      let k = 0;
      while (used.has(`EOF_${k}`)) k++;
      endWord = `EOF_${k}`;
    }
    h.as = endWord;
    edits.push([target.start, target.end, h.quoted ? `'${h.as}'` : h.as], [target.end, i, '']);
  };

  // The next line of the text of h, as the shell compares it with the delimiter. A
  // guard joins every \ and line break, so one the shell joins is joined in edits
  // as well, and one it keeps gets a space.
  const textLine = (h) => {
    let line = '';
    for (;;) {
      const eol = src.indexOf('\n', i);
      const end = eol === -1 || eol >= n ? n : eol;
      const part = src.slice(i, end);
      i = end < n ? end + 1 : n;
      const cr = part.endsWith('\r') ? 1 : 0;
      let slashes = 0;
      while (end < n && part[part.length - cr - slashes - 1] === '\\') slashes++;
      if (!slashes) return line + part;
      if (cr || !(gone.has(end - 1) || (!h.quoted && slashes % 2))) {
        edits.push([end - cr, end - cr, ' ']);
        return line + part;
      }
      edits.push([end - 1, end + 1, '']);
      line += part.slice(0, -1);
    }
  };
  // Inside $( ), bash 5.2 also takes the delimiter with a ) after it on the line, and the next text
  // starts right behind it. Of such a line its end and last ) are kept, so that it is read once however
  // many texts end in it. A quoted text has lines of its own, since it joins none.
  const shared = new Map();
  const endsInside = (h) => {
    const line = shared.get(h.quoted);
    if (!line || i >= line.end) return false;
    const next = (p) => {
      for (; src[p] === '\\' && src[p + 1] === '\n'; p += 2) {
        let slashes = 1;
        while (src[p - slashes] === '\\' && p - slashes >= i) slashes++;
        if (!gone.has(p) && (h.quoted || slashes % 2 === 0)) break;
      }
      return p;
    };
    let p = next(i);
    while (h.dash && src[p] === '\t') p = next(p + 1);
    for (let k = 0; k < h.delim.length; k++) {
      p = next(p);
      if (src[p++] !== h.delim[k]) return false;
    }
    return p <= line.paren;
  };
  const endInside = (h, at) => {
    i = src.indexOf(h.delim[0], at) + h.delim.length;
    edits.push([at, i, h.as + '\n']);
    moved = true;
    return true;
  };
  const readTexts = () => {
    for (const h of pending) {
      h.bodyStart = i;
      const first = edits.length;
      let ended = false;
      const mid = inSub && how === 'bash 5' && h.delim;
      while (i < n && !ended) {
        const at = i;
        const mark = edits.length;
        if (mid && endsInside(h)) { ended = endInside(h, at); break; }
        const typed = textLine(h);
        const line = h.dash ? typed.replace(/^\t+/, '') : typed;
        ended = line === h.delim || (how !== 'zsh' && typed === h.delim);
        if (ended && h.as !== h.delim) {
          edits.length = mark;
          edits.push([at, at + typed.length, h.as]);
        } else if (!ended && mid && line.startsWith(h.delim) && line.includes(')', h.delim.length)) {
          edits.length = mark;
          shared.set(h.quoted, { end: i, paren: src.lastIndexOf(')', i - 1) });
          ended = endInside(h, at);
        }
      }
      if (!ended && !h.early) unended.push(h);
      // At the ) that closes the $( ), with no line break between.
      if (ended && i === n && n < src.length && src[n - 1] !== '\n') { edits.push([n, n, '\n']); moved = true; }
      if (h.early) {
        // readShell looks for the text at the first line break, so it goes there.
        const own = edits.splice(first);
        const text = spell(src.slice(0, i), own, h.bodyStart);
        const tail = !ended ? endLines(text, [h]) : text.endsWith('\n') ? '' : '\n';
        edits.push([h.early, h.early, text + tail], [h.bodyStart, i, '']);
        moved = true;
      }
    }
    pending = [];
  };
  // The heredocs that wait outside the next $( ), and the place that the text of each gets. All get one
  // at the same time, so behind the newest that has one, every other has one as well.
  const outside = () => (pending.length ? { list: pending, rest: waiting } : waiting);
  const place = (list, at) => {
    for (let w = list; w; w = w.rest) {
      for (let k = w.list.length - 1; k >= 0; k--) {
        if (w.list[k].early) return;
        w.list[k].early = at;
      }
    }
  };
  // A $( ), <( ) or ` ` in the word that starts at begin; its text starts at i.
  const readSub = (close, kind, depth, begin, quoted) => {
    const from = i;
    if (outer + depth >= MAX_DEPTH) { tooDeep = true; lost(begin); return; }
    if (close === '`') {
      // Every shell ends this at the first ` without a \, before it reads the text.
      while (i < n && src[i] !== '`') i += src[i] === '\\' ? 2 : 1;
      if (i >= n) { lost(begin); return; }
      const text = src.slice(from, i++);
      // A comment or a heredoc needs a line break before the ), and readShell looks for the
      // text of a heredoc that waits outside at the first line break.
      const lines = /[\n#]|<</.test(text);
      const held = lines && outside();
      const waits = held && !held.list[held.list.length - 1].early;
      if (src[from - 2] === '$' && src[from - 3] !== '\\') edits.push([from - 2, from - 2, '\\']); // not $$ and a (
      edits.push([from - 1, from - 1, waits ? '$(\n' : '$(']);
      if (waits) place(held, from - 1);
      const inner = respell(text.replace(quoted ? /\\([$`"\\\n])/g : /\\([$`\\\n])/g, (m, c) => (c === '\n' ? '' : c)), how, outer + depth + 1);
      edits.push([from - 1, i, inner.text + (lines ? '\n)' : ')')]);
      moved = moved || inner.moved || /\\[$`\\]/.test(text); // \$( ) is $( ) once it is out of the ` `
      tooDeep = tooDeep || inner.tooDeep;
      return;
    }
    const held = pending;
    if (!scans) {
      const before = waiting;
      waiting = outside();
      pending = [];
      inSub++;
      const { shut } = parseFrame(kind, close, depth + 1, null);
      inSub--;
      waiting = before;
      if (!shut) { lost(begin); return; }
      // A heredoc that starts inside and has no line there: only bash 5.2 looks for its text after the ).
      if (how === 'bash 5') {
        for (const h of pending) held.push(h);
        pending = held;
        return;
      }
      if (pending.length) { edits.push([i - 1, i - 1, endLines(src.slice(from, i - 1), pending)]); moved = true; }
      pending = held;
      return;
    }
    // In "...", bash 3 has found the end of the quotes by now and looks again, with an eye for comments.
    const again = quoted && how === 'bash 3';
    const deep = again || how === 'bash 4';
    let stop = gaveUp ? -1 : pairEnd(i, ')', { notes: deep || kind === 'subst', deep, joins: !again });
    if (stop < 0) {
      // Here the shell gives up on the text it reads, so how it would look for a later ) in it is no matter.
      // Each such look goes to the end of the text.
      gaveUp = true;
      stop = pairEnd(i, ')');
    }
    if (stop < 0) { lost(begin); return; }
    const around = [n, broken, unended, inSub, waiting, gaveUp];
    const first = edits.length;
    [n, broken, unended, inSub, waiting, gaveUp, pending] = [stop, -1, [], 1, outside(), false, []];
    const { open } = parseFrame(kind, '', depth + 1, null);
    if (open >= 0 && (broken < 0 || open < broken)) broken = open;
    if (broken >= 0) edits.push([broken, stop, '']);
    readTexts();
    const [h] = unended;
    if (quoted && broken < 0 && unended.length === 1 && (h.quoted || !/[$`\\]/.test(src.slice(h.bodyStart, stop))) && /^[ \t]*cat[ \t]*$/.test(src.slice(from, h.opAt)) && /^[ \t]*\n$/.test(src.slice(h.wordEnd, h.bodyStart))) {
      // This cat prints its text up to here, so the word holds that text. Typed out, it is judged
      // as any other message.
      const text = spell(src.slice(0, stop), edits.splice(first), h.bodyStart);
      let end = text.length;
      while (text[end - 1] === '\n') end--;
      edits.push([from - 2, stop + 1, text.slice(0, end).replace(/[\\"$`]/g, '\\$&')]);
      moved = true;
    } else if (broken >= 0 || unended.length) {
      edits.push([stop, stop, endLines(src.slice(from, stop), unended)]);
      moved = true;
    }
    [n, broken, unended, inSub, waiting, gaveUp] = around;
    pending = held;
    i = stop + 1;
  };

  const readBodies = () => {
    if (how) { readTexts(); return; }
    for (const h of pending) {
      h.bodyStart = i;
      h.bodyEnd = -1;
      while (i < n) {
        const eol = src.indexOf('\n', i);
        const next = eol === -1 ? n : eol + 1;
        let line = src.slice(i, eol === -1 ? n : eol);
        if (h.dash) line = line.replace(/^\t+/, '');
        if (line === h.delim) { h.bodyEnd = i; i = next; break; }
        i = next;
      }
      if (h.bodyEnd < 0) { h.bodyEnd = n; sure = false; }
    }
    pending = [];
  };

  // The raw text of a balanced ${...} or $((...)).
  const balanced = (open, close, begin) => {
    const start = i;
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === open) depth++;
      else if (c === close && --depth === 0) return src.slice(start, ++i);
      i++;
    }
    lost(begin);
    return src.slice(start, n);
  };

  function readWord(depth, cmd, tick) {
    const w = { start: i, value: '', lead: '', parts: [], spans: [], dynamic: false, frames: [], live: [] };
    const push = (s) => {
      if (typeof w.parts[w.parts.length - 1] === 'string') w.parts[w.parts.length - 1] += s;
      else w.parts.push(s);
    };
    const text = (s, quoted) => {
      if (!quoted && !w.spans.length && !w.dynamic) w.lead += s;
      if (quoted && /\s/.test(s)) w.prose = true;
      w.value += s;
      push(quoted ? s.replace(/[\s;&|<>()'"`\\#$]/g, '_') : s);
    };
    const raw = (s) => { w.value += s; push(s); w.dynamic = true; w.live.push([i - s.length, i]); };
    const nested = (close, kind, open, quoted) => {
      w.dynamic = true;
      if (how) {
        const at = i - open.length;
        readSub(close, kind, depth, w.start, quoted);
        w.value += src.slice(at, i);
        return;
      }
      if (depth >= MAX_DEPTH) { sure = false; raw(open + src.slice(i)); i = n; return; }
      const from = i;
      const f = parseFrame(kind, close, depth + 1, { cmd, word: w });
      w.value += open + src.slice(from, Math.max(from, i - 1)) + close;
      w.parts.push({ frame: f, open, close, from, to: Math.max(from, i - 1) });
      w.live.push([from - open.length, i]);
      w.frames.push(f);
    };
    const dollar = (quoted) => {
      const c = src[i + 1];
      if (c === '(' && src[i + 2] === '(') { i++; raw('$' + balanced('(', ')', w.start)); return; }
      if (c === '(') { i += 2; nested(')', 'subst', '$(', quoted); return; }
      if (c === '{') { i++; raw('$' + balanced('{', '}', w.start)); return; }
      const m = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(src.slice(i, i + 64));
      if (m) { i += m[0].length; raw(m[0]); return; }
      i++;
      text('$', quoted);
    };
    while (i < n) {
      const c = src[i];
      if ((c === '<' || c === '>') && src[i + 1] === '(' && !w.parts.length) { i += 2; nested(')', 'proc', c + '('); continue; }
      if (/[ \t\r\n;&|<>()]/.test(c) || (tick && c === '`')) break;
      if (c === '\\') {
        if (src[i + 1] === '\n') { i += 2; continue; }
        if (i + 1 < n) { const e = src[i + 1]; w.spans.push({ start: i, end: i + 2, kind: 'esc' }); i += 2; text(e, !/[\w.\/~:@%+,=-]/.test(e)); continue; }
        i++;
        continue;
      }
      if (c === "'") {
        const e = src.indexOf("'", i + 1);
        const end = e < 0 ? n : e;
        if ((e < 0 || e >= n) && lost(w.start)) break;
        w.spans.push({ start: i + 1, end, kind: 'sq' });
        text(src.slice(i + 1, end), true);
        i = end + 1;
        continue;
      }
      if (c === '$' && src[i + 1] === "'") {
        let j = i + 2;
        let s = '';
        while (j < n && src[j] !== "'") {
          if (src[j] === '\\' && j + 1 < n) {
            const e = src[j + 1];
            const num = /^(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3}))/.exec(src.slice(j + 1, j + 10));
            if (num) {
              const code = num[4] !== undefined ? parseInt(num[4], 8) : parseInt(num[1] || num[2] || num[3], 16);
              if (code <= 0x10ffff) s += String.fromCodePoint(code);
              j += 1 + num[0].length;
            } else if (e === 'c' && j + 2 < n) { s += String.fromCharCode(src.charCodeAt(j + 2) & 31); j += 3; }
            else { s += ANSI[e] || e; j += 2; }
            continue;
          }
          s += src[j++];
        }
        if (j >= n && lost(w.start)) break;
        w.spans.push({ start: i + 2, end: j, kind: 'ansi' });
        text(s, true);
        i = j + 1;
        continue;
      }
      if (c === '"' || (c === '$' && src[i + 1] === '"')) {
        i += c === '$' ? 2 : 1;
        const span = { start: i, end: n, kind: 'dq', exp: false };
        w.spans.push(span);
        const whole = n;
        if (scans) {
          const end = pairEnd(i, '"', { deep: how === 'bash 4' });
          if (end < 0) { lost(w.start); break; }
          n = end;
        }
        const before = gaveUp;
        gaveUp = false;
        while (i < n && (src[i] !== '"' || n !== whole)) {
          const d = src[i];
          // The shell took this " for a part of a $( ) that ended before it.
          if (d === '"') { edits.push([i, ++i, '']); moved = true; continue; }
          if (d === '\\' && i + 1 < n && '$`"\\\n'.includes(src[i + 1])) {
            if (src[i + 1] !== '\n') text(src[i + 1], true);
            i += 2;
            continue;
          }
          if (d === '$' && /[({A-Za-z_0-9@*#?$!-]/.test(src[i + 1] || '')) { span.exp = true; dollar(true); continue; }
          if (d === '`') { span.exp = true; i++; nested('`', 'subst', '`', true); continue; }
          text(d, true);
          i++;
        }
        if (n !== whole) {
          const end = n;
          n = whole;
          i = broken < 0 ? end : n;
        }
        gaveUp = before;
        if (i >= n && lost(w.start)) break;
        span.end = i++;
        continue;
      }
      if (c === '$') { dollar(false); continue; }
      if (c === '`') { i++; nested('`', 'subst', '`'); continue; }
      text(c, false);
      i++;
    }
    w.end = i;
    return w;
  }

  function parseFrame(kind, close, depth, parent) {
    const frame = { kind, parent, cmds: [] };
    frames.push(frame);
    let cmd = null;
    let group = 0;
    let groupAt = -1;
    let head = true;
    const start = () => cmd || (cmd = { words: [], op: '', group, frame, index: frame.cmds.length });
    const end = (op) => {
      head = true;
      if (cmd) { cmd.op = op; frame.cmds.push(cmd); cmd = null; } else if (op && op !== '\n') sure = false;
    };
    const op = (t) => start().words.push({ op: t, value: t, lead: t, parts: [t], spans: [], frames: [] });
    while (i < n) {
      const c = src[i];
      if (close && c === close && (close === '`' || group === 0)) { i++; end(''); frame.shut = true; return frame; }
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') {
        i++;
        end('\n');
        place(waiting, i);
        waiting = null;
        if (pending.length) readBodies();
        if (!depth && !group) unit = i;
        continue;
      }
      if (c === '#') {
        const from = i;
        while (i < n && src[i] !== '\n') i++;
        comments.push([from, i]);
        continue;
      }
      if (c === ';') { const t = /^;(?:;&|;|&)?/.exec(src.slice(i, i + 3))[0]; i += t.length; end(t); continue; }
      if (c === '|') { const t = /^\|[|&]?/.exec(src.slice(i, i + 2))[0]; i += t.length; end(t); continue; }
      if (c === '&' && src[i + 1] !== '>') { const t = src[i + 1] === '&' ? '&&' : '&'; i += t.length; end(t); continue; }
      const stray = scans && ((c === '(' && cmd && !cmd.words[cmd.words.length - 1].op && bracketIsError(cmd, src[i - 1])) || (c === ')' && !group && !hasCase));
      if (stray || (c === ')' && scans && depth > 0 && group === 0)) { lost(i); break; }
      if (c === '(') {
        if (!head) sure = false;
        if (!group++) groupAt = i;
        i++;
        op('(');
        start().group = group;
        continue;
      }
      if (c === ')') { i++; if (group > 0) group--; else sure = false; op(')'); continue; }
      const redirect = src[i + 1] === '(' ? null : REDIRECT.exec(src.slice(i, i + 8));
      if (redirect && (c !== '&' || src[i + 1] === '>')) {
        const opAt = i;
        i += redirect[0].length;
        const cur = start();
        const t = redirect[0].replace(/^\d+/, '');
        op(t);
        while (src[i] === ' ' || src[i] === '\t') i++;
        if (i >= n || /[;&|<>()\n]/.test(src[i])) continue;
        const mark = edits.length;
        const target = readWord(depth, cur, close === '`');
        target.target = t;
        if (/^<<-?$/.test(t)) edits.length = mark; // a delimiter is plain text
        cur.words.push(target);
        if (t === '<<' || t === '<<-') {
          const h = { cmd: cur, frame, dash: t === '<<-', delim: target.value, quoted: target.spans.length > 0 };
          h.opAt = opAt;
          h.wordEnd = i;
          if (how) shellDelimiter(h, target, depth, cur, close === '`');
          h.as = h.as || h.delim;
          heredocs.push(h);
          pending.push(h);
        }
        continue;
      }
      const cur = start();
      const w = readWord(depth, cur, close === '`');
      if (w.start === w.end) {
        sure = false;
        i = n;
        break;
      }
      cur.words.push(w);
      if (scans) noteWord(cur, w);
      if (head && !w.spans.length && !w.dynamic) {
        if (OPENERS.has(w.value)) { if (!group) groupAt = w.start; cur.group = ++group; }
        else if (CLOSERS.has(w.value) && group > 0) group--;
      }
      head = head && !w.spans.length && KEYWORDS.has(w.value);
    }
    if (close) sure = false;
    end('');
    frame.open = group > 0 ? groupAt : -1;
    return frame;
  }

  const top = parseFrame('top', '', 0, null);
  if (pending.length) sure = false;
  if (how) readTexts();
  return { top, frames, heredocs, comments, sure, edits, moved, broken, unended, unit, tooDeep };
}

// src from at on, with the edits made.
function spell(src, edits, at = 0) {
  let text = '';
  for (const [from, to, put] of edits.sort((a, b) => a[0] - b[0] || (a[1] > a[0]) - (b[1] > b[0]))) {
    if (from < at) continue;
    text += src.slice(at, from) + put;
    at = to;
  }
  return text + src.slice(at);
}

// src spelled so that readShell finds in it what this shell finds in src: with an end
// line where the shell ends a text early, and $( ) for ` `. outer is how many $( ) src
// is in. Inside one, a part that the shell cannot read goes, or it would hide the ).
// At the top, bash runs nothing from a command with an error on, so that goes too.
// Text nested deeper than readShell follows is spelled so that nothing in it is hidden.
function respell(src, how, outer = 0) {
  const read = readShell(src, how, outer);
  const { edits, broken, unended, top, tooDeep } = read;
  let { moved } = read;
  if (tooDeep) return { text: src.replace(/<</g, '  '), moved: true, tooDeep };
  if (outer) {
    const from = [broken, top.open].filter((x) => x >= 0);
    if (from.length) { edits.push([Math.min(...from), src.length, '']); moved = true; }
  }
  // The same for a $( ) that never closes, because the text in it never meets the delimiter as this
  // shell reads it.
  if (!outer && broken >= 0 && (/^bash [34]$/.test(how) || unended.some((h) => h.as !== h.delim))) {
    const before = edits.filter(([, to]) => to <= read.unit);
    return { text: before.length ? spell(src, before.concat([[read.unit, src.length, '']])) : src, moved };
  }
  if (unended.length) edits.push([src.length, src.length, endLines(src, unended)]);
  return { text: spell(src, edits), moved };
}

// A word that stands before the command word: a keyword, a bracket or an assignment.
const leads = (w) => (!w.spans.length && KEYWORDS.has(w.value)) || /^[A-Za-z_]\w*\+?=/.test(w.lead || '');
// To bash, a ( after the words of a command is an error: git commit -m "a" (b). A list (a=(b c)), a
// pattern and the words that take a bracket are left out. Notes of cmd what is needed to say so.
const TAKES_BRACKET = /^(?:for|case|in|select|function|coproc|\[\[)$/;
function noteWord(cmd, w) {
  if (cmd.named) cmd.more = true;
  else cmd.named = !leads(w);
  if (TAKES_BRACKET.test(w.value)) cmd.brackets = true;
}
const bracketIsError = (cmd, before) => !!cmd.more && !cmd.brackets && !/[=?*+@!]/.test(before);

const base = (s) => s.slice(s.lastIndexOf('/') + 1);
const argv = (cmd) => cmd.words.filter(w => !w.op && !w.target);

// The command word: past keywords, grouping and assignments.
function commandIndex(words) {
  let k = 0;
  while (k < words.length && leads(words[k])) k++;
  return k;
}

// Index of the first argument whose quoted text is a message, or -1.
function textArgsFrom(cmd) {
  const words = argv(cmd);
  const k = commandIndex(words);
  const w = words[k];
  if (!w || w.dynamic) return -1;
  if (w.value === 'echo') return k + 1;
  if (w.value === 'printf') return words.some(x => /^-v/.test(x.value)) ? -1 : k + 1;
  if (w.value === 'gh') return /^(?:pr|issue)$/.test(words[k + 1]?.value) && /^(?:create|edit|comment)$/.test(words[k + 2]?.value) ? k + 3 : -1;
  if (w.value !== 'git') return -1;
  let j = k + 1;
  while (j < words.length && words[j].value.startsWith('-')) j += GIT_VALUE_OPTS.has(words[j].value) ? 2 : 1;
  return words[j]?.value === 'commit' ? j + 1 : -1;
}

function readsAsData(cmd) {
  const words = argv(cmd);
  const w = words[commandIndex(words)];
  return !!w && !w.dynamic && (DATA_READERS.has(w.value) || textArgsFrom(cmd) >= 0);
}

// Every later stage of this command's pipeline only reads data. Kept on each command, so that a long
// pipeline is walked once.
function pipesToData(cmd) {
  const cmds = cmd.frame.cmds;
  let k = cmd.index;
  let answer = true;
  for (; cmds[k] && (cmds[k].op === '|' || cmds[k].op === '|&'); k++) {
    if (cmds[k].toData !== undefined) { answer = cmds[k].toData; break; }
    if (!cmds[k + 1] || cmds[k + 1].group || !readsAsData(cmds[k + 1])) { answer = false; break; }
  }
  for (k = Math.min(k, cmds.length - 1); k >= cmd.index; k--) cmds[k].toData = answer;
  return answer;
}

// Output of this frame ends up as data: the top level, or a substitution that
// is an argument of a message command whose own output is data.
function frameIsData(frame) {
  for (let f = frame; f.parent; f = f.parent.cmd.frame) {
    const { cmd, word } = f.parent;
    if (f.kind !== 'subst' || cmd.group) return false;
    // Kept on the command, which may have many substitutions.
    if (!cmd.given) cmd.given = new Set(textArgsFrom(cmd) < 0 || !pipesToData(cmd) ? [] : argv(cmd).slice(commandIndex(argv(cmd)) + 1));
    if (!cmd.given.has(word)) return false;
  }
  return true;
}

const scriptPath = (v) => SCRIPT_FILE.test(v.replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/'));

// { runs, writes, git } for one command; runs is true unless it is one of the
// commands above.
function effects(cmd) {
  const words = argv(cmd);
  const k = commandIndex(words);
  const writes = cmd.words.some(w => w.target && WRITE_REDIRECT.has(w.target) && !SAFE_TARGET.test(w.value));
  const ran = { runs: true, writes, git: false };
  if (words.slice(0, k).some(w => /^[A-Za-z_]\w*\+?=/.test(w.lead))) return ran;
  const w = words[k];
  if (!w) return { runs: false, writes, git: false };
  if (w.dynamic || w.spans.length) return ran;
  if (INERT.has(w.value) || DATA_READERS.has(w.value)) return { runs: false, writes: writes || w.value === 'tee', git: false };
  if (WRITERS.has(w.value)) return { runs: false, writes: true, git: false };
  if (w.value === 'gh') return /^(?:pr|issue|api)$/.test(words[k + 1]?.value || '') ? { runs: false, writes, git: words[k + 1].value === 'pr' } : ran;
  if (w.value !== 'git') return ran;
  let j = k + 1;
  while (j < words.length && words[j].value.startsWith('-')) {
    if (!GIT_INERT_GLOBALS.has(words[j].value)) return ran;
    j += words[j].value === '-C' ? 2 : 1;
  }
  if (!GIT_INERT.test(words[j]?.value || '') || words.slice(j + 1).some(x => GIT_RUNS.test(x.value))) return ran;
  return { runs: false, writes, git: true };
}

function lineIsPlain(read) {
  if (!read.sure) return false;
  let writes = false;
  let git = false;
  let moves = false;
  for (const f of read.frames) {
    if (f.kind === 'proc') return false;
    for (const cmd of f.cmds) {
      const e = effects(cmd);
      if (e.runs || (e.writes && cmd.words.some(w => scriptPath(w.value)))) return false;
      const words = argv(cmd);
      moves = moves || /^(?:cd|pushd|popd)$/.test(words[commandIndex(words)]?.value || '');
      writes = writes || e.writes;
      git = git || e.git;
    }
  }
  return !(writes && (git || moves));
}

// The same question for a line of otherReadings, where said holds the words of every message. The text
// has left its heredoc, so ordinary words stand as commands there ("a; b"). Only a command that could get
// the message back and run it counts: a shell or an interpreter, a git call that is not inert, a name
// that is expanded. No command may write a file, but for a redirect of git or gh.
const RUNS_TEXT = /^(?:eval|source|\.|exec|xargs|parallel|make|ssh|osascript|[gmn]?awk|node|deno|bun|php|perl|ruby|python[\d.]*)$/;
function messagesStayText(read, said) {
  if (!read.sure) return false;
  for (const f of read.frames) {
    if (f.kind === 'proc') return false;
    for (const cmd of f.cmds) {
      const words = argv(cmd);
      const w = words[commandIndex(words)];
      if (!w) continue;
      const e = effects(cmd);
      const own = /^(?:git|gh)$/.test(w.value);
      if (w.dynamic || (own && e.runs) || (e.writes && (!own || cmd.words.some((x) => scriptPath(x.value))))) return false;
      if (words.some((x) => !said.has(x) && (SHELL_NAME.test(base(x.value)) || RUNS_TEXT.test(base(x.value))))) return false;
    }
  }
  return true;
}

// The words of this command that are the text of a message. apart: see dropMentions.
function messageWords(cmd, apart = false) {
  const from = textArgsFrom(cmd);
  if (from < 0 || cmd.group || !pipesToData(cmd)) return [];
  const words = argv(cmd);
  const name = words[commandIndex(words)].value;
  const piped = cmd.op === '|' || cmd.op === '|&';
  if ((name === 'echo' || name === 'printf') && ((piped && !apart) || cmd.words.some(w => w.target && !SAFE_TARGET.test(w.value)))) return [];
  return words.slice(from);
}

// The parts of a message word that the shell hands on as typed. The name of an option stays, and so
// does a word without spaces after one: it can name a file.
function lettersOf(src, w, before) {
  if (!w.prose && before && src[before.start] === '-' && !before.prose && !before.lead.includes('=')) return [];
  const cuts = [];
  let at = w.start + (src[w.start] === '-' ? w.lead.length : 0);
  let next = 0; // the expansions come in order, and so do the calls below
  const letters = (from, to) => {
    let p = from;
    for (; next < w.live.length && w.live[next][1] <= to; next++) {
      const [a, b] = w.live[next];
      if (a < from) continue;
      cuts.push([p, a]);
      // In ${NAME:-text} the text is letters too, unless it expands.
      const name = /^\$\{\w+(?=[^\w}][^$`]*\}$)/.exec(src.slice(a, b));
      if (name) cuts.push([a + name[0].length, b - 1]);
      p = b;
    }
    cuts.push([p, to]);
  };
  for (const s of w.spans) {
    if (s.kind === 'esc') continue;
    const open = s.kind === 'ansi' || (s.kind === 'dq' && src[s.start - 2] === '$' && s.start - 2 >= at) ? 2 : 1;
    letters(at, s.start - open);
    letters(s.start, s.end);
    at = s.end + 1;
  }
  letters(at, w.end);
  return cuts.filter(([from, to]) => from < to);
}

// The command with text that only mentions commands taken out: the body of a
// heredoc fed to a reader that never runs it, and the quoted text of echo,
// printf, git commit and gh pr/issue create|edit|comment, on a line where no
// command can make them run (see INERT). A pipe into a program, echo into a
// file and a substitution used as the command keep their text too.
//
// apart is for otherReadings. A shell that ends a heredoc early finds a message with
// expansions where the rest of the text is: "1 say $NAME and `date`". What it expands
// or runs there stays. The letters around that and the comments are left out.
function dropMentions(cmd, read = readShell(cmd), apart = false) {
  const said = new Set(apart ? read.frames.filter(frameIsData).flatMap((f) => f.cmds.flatMap((c) => messageWords(c, true))) : []);
  if (!(apart ? messagesStayText(read, said) : lineIsPlain(read))) return cmd;
  const cuts = apart ? [...read.comments] : [];
  const asData = new Map(); // one command may have many heredocs
  for (const h of read.heredocs) {
    if (!h.quoted && /[$`\\]/.test(cmd.slice(h.bodyStart, h.bodyEnd))) continue;
    if (!asData.has(h.cmd)) asData.set(h.cmd, !h.cmd.group && readsAsData(h.cmd) && pipesToData(h.cmd) && frameIsData(h.frame));
    if (asData.get(h.cmd)) cuts.push([h.bodyStart, h.bodyEnd]);
  }
  for (const f of read.frames) {
    if (!frameIsData(f)) continue;
    for (const c of f.cmds) {
      if (apart) {
        messageWords(c, true).forEach((w, k, all) => { for (const cut of lettersOf(cmd, w, all[k - 1])) cuts.push(cut); });
        continue;
      }
      if (c.words.some(w => w.frames.length)) continue;
      for (const w of messageWords(c)) {
        for (const s of w.spans) if (s.kind !== 'esc' && !s.exp) cuts.push([s.start, s.end]);
      }
    }
  }
  if (!cuts.length) return cmd;
  cuts.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [s, e] of cuts) if (s >= at) { out += cmd.slice(at, s); at = e; }
  return out + cmd.slice(at);
}

// The programs that sh -c and eval get from these words.
function programsIn(words) {
  const programs = [];
  for (let j = 0; j < words.length; j++) {
    if (!SHELL_NAME.test(base(words[j].value))) continue;
    let m = j + 1;
    while (m < words.length && /^[-+][A-Za-z]+$/.test(words[m].value) && !words[m].value.includes('c')) m++;
    if (/^-[abd-zA-Z]*c[A-Za-z]*$/.test(words[m]?.value || '') && words[m + 1]) programs.push(words[m + 1].value);
  }
  const k = commandIndex(words);
  if (words[k]?.value === 'eval') programs.push(words.slice(k + 1).map(w => w.value).join(' '));
  return programs;
}
// False when the line ends before the text of h can start. Then the whole line stands for that text, once
// for all such heredocs.
const hasText = (h) => h.bodyStart !== undefined;
// A shell reads the text of h as its program. Kept on the command, which may have many heredocs.
function feedsShell({ cmd }) {
  if (cmd.isShell === undefined) {
    const words = argv(cmd);
    cmd.isShell = SHELL_NAME.test(base(words[commandIndex(words)]?.value || ''));
  }
  return cmd.isShell;
}

// Shells do not agree on where the text of a heredoc ends, and readShell without how
// is none of them exactly: a guard has joined every \ and line break before it reads.
//   bash 3 is /bin/bash on every Mac. It ends "$( at the first ) that is in no quotes
//     or brackets, also when that ) is in the text of a heredoc.
//   bash 4 stands for 4.0 to 5.0. Inside $( ), a line that only starts with the
//     delimiter ends the text.
//   bash 5 stands for 5.1 and later.
//   dash is /bin/sh on Debian and Ubuntu. It differs from zsh only in the delimiter $'EOF'.
const SHELLS = ['bash 3', 'bash 4', 'bash 5', 'zsh', 'dash'];

// The other command lines that a shell may find in typed, where it ends the text of
// a heredoc earlier or later than in cmd, the line as the rules read it. Empty for
// nearly every line. A guard judges each of them too: text that is a message to one
// shell is a command to another, and the line does not say which shell will run it.
// The programs that the line gives to a shell are read the same way, two deep.
function otherReadings(typed, cmd = typed.replace(/\\\r?\n/g, ''), depth = 0) {
  if (room === null) return withRoom(typed, () => otherReadings(typed, cmd, depth));
  if (!typed.includes('<<') || !/\\\r?\n|\r|[$<>]\(|`|<<-?[ \t]*(?:\$['"]|['"]\t)/.test(typed)) return [];
  const plain = (text) => text.replace(/[\\\s]+/g, '');
  const texts = (line) => {
    const { heredocs } = readShell(line);
    const all = heredocs.map((h) => (hasText(h) ? plain(line.slice(h.bodyStart, h.bodyEnd)) : ' ')).join('\n');
    return heredocs.every(hasText) ? all : all + plain(line);
  };
  const usual = texts(cmd);
  const lines = new Set();
  for (const how of SHELLS) {
    const { text, moved, tooDeep } = respell(typed, how);
    if (text !== typed && (moved || texts(text) !== usual)) lines.add(takeRoom(tooDeep ? text : dropMentions(text, undefined, true)));
  }
  if (depth < 2) {
    const read = readShell(typed);
    const programs = new Set(read.frames.flatMap((f) => f.cmds.flatMap((c) => programsIn(argv(c)))));
    for (const h of read.heredocs) if (feedsShell(h)) programs.add(hasText(h) ? typed.slice(h.bodyStart, h.bodyEnd) : typed);
    for (const p of programs) for (const line of otherReadings(p, undefined, depth + 1)) lines.add(line);
  }
  return [...lines];
}
const OTHER_READING_NOTE = "Shells do not agree on where the text of this line's heredoc ends, and one of them runs the text after that point. Put the text in a file, or give a commit message with git commit -F - <<'EOF'";

// The text that renderShell writes for one line can be far longer than the line: each a=$a$a doubles what
// $a stands for, as it does in a shell. So all the readings of a line share this much room. A line that
// needs more is refused as a whole, since a part of its text would not show what it runs.
const ROOM = 65536;
const ROOM_PER_CHARACTER = 64;
const TOO_MUCH_TEXT = { level: 'critical', id: 'too-much-text', neverAsk: true, reason: 'This line expands to more text than the guard follows, so it cannot tell what the line runs. Split it into shorter commands, or write out what its variables stand for' };
class TooMuchText extends Error {
  constructor() { super(TOO_MUCH_TEXT.reason); }
}
let room = null; // what is left of it, while a line is judged
// Asked before the text is added to another one.
function takeRoom(text) {
  room -= text.length;
  if (room < 0) throw new TooMuchText();
  return text;
}
// Runs work for a line. refused gives the answer when the room runs out; without it work throws.
function withRoom(line, work, refused) {
  if (room !== null) return work();
  room = ROOM + ROOM_PER_CHARACTER * line.length;
  try { return work(); } catch (e) {
    if (refused && e instanceof TooMuchText) return refused();
    throw e;
  } finally { room = null; }
}

// The words as bash will see them: quotes removed ("push", r''m, .e"nv",
// $'\x72m'), $name replaced by a value assigned earlier in the line, each
// substitution (in a word or an unquoted heredoc body) on a line of its own
// with $() left in its place, and the program given to sh -c, eval or a heredoc fed to a shell read
// the same way. A word whose quotes hold
// a space is prose (a prompt, a message) and stays as typed, so the patterns
// treat it as they always have.
function renderShell(src, depth = 0) {
  const read = readShell(src);
  const vars = new Map();
  const programs = [];
  const sub = (s) => s.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, name) => (vars.has(name) ? takeRoom(vars.get(name)) : m));
  const word = (w) => {
    if (!w.prose) return w.parts.map(p => (typeof p === 'string' ? sub(p) : p.open + p.close)).join('');
    let out = '';
    let at = w.start;
    for (const p of w.parts) if (p.frame) { out += src.slice(at, p.from); at = p.to; }
    return out + src.slice(at, w.end);
  };
  function frame(f) {
    let out = '';
    for (const cmd of f.cmds) {
      const words = argv(cmd);
      const k = commandIndex(words);
      for (const w of words.slice(0, k)) {
        const m = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(w.value);
        if (m) vars.set(m[1], sub(m[2]));
      }
      out += takeRoom(cmd.words.map(word).join(' ') + (cmd.op && cmd.op !== '\n' ? ' ' + cmd.op + ' ' : '\n'));
      if (depth < 2) for (const p of programsIn(words)) programs.push(p);
    }
    return out;
  }
  let out = '';
  for (const f of read.frames) out += frame(f);
  const program = (body) => programs.push(body);
  // An unquoted body expands like a double-quoted string, so its $(...) runs.
  const string = (body) => { if (/[$`]/.test(body)) programs.push('"' + body.replace(/"/g, '\\"') + '"'); };
  const whole = new Set();
  for (const h of depth < 2 ? read.heredocs : []) {
    const add = feedsShell(h) ? program : h.quoted ? null : string;
    if (add && hasText(h)) add(src.slice(h.bodyStart, h.bodyEnd));
    else if (add && !whole.has(add) && whole.add(add)) add(src);
  }
  for (const p of programs) out += renderShell(p, depth + 1);
  return out;
}

// What the patterns read: the command with mentions dropped, plus, when it has
// quotes, escapes or expansions, the same command as bash will split it. Each
// view carries a masked copy for segment-scoped patterns.
function shellViews(cmd) {
  if (room === null) return withRoom(cmd, () => shellViews(cmd));
  if (!/['"\\$`]|<</.test(cmd)) return [{ text: cmd, masked: maskQuotedSeparators(cmd) }];
  const text = dropMentions(cmd);
  const views = [{ text, masked: maskQuotedSeparators(text) }];
  if (/['"\\$`]/.test(text)) {
    const words = renderShell(text);
    if (words.trim() !== text.trim()) views.push({ text: words, masked: maskQuotedSeparators(words) });
  }
  return views;
}
// <<< shell-reading

// >>> search-text: kept identical in block-dangerous-commands and git-safety;
// tests/search-text.test.js pins the two copies.

// A search command only looks for the quoted text it gets. A line that a rule refuses is judged once
// more with '' in place of that text, when the whole line is understood: every word is typed out,
// every command is one of those below, with only the options listed, and nothing but /dev/null is
// written. No command on such a line runs text or starts a program that an option names.
const SEARCH_MAX_LENGTH = 4096;
// In double quotes, a $ only at the end or after a backslash, where every shell reads it as a character.
const QUOTED_PART = /'[^'\x00-\x1f\x7f]*'|"(?:[^"$`\\!\x00-\x1f\x7f]|\\[^\x00-\x1f\x7f]|\$(?="))*"/g;
// The * in --include=*.js is not quoted, but whatever it expands to starts with the option's name.
const SEARCH_WORD = '--(?:include|exclude|exclude-dir)=[\\w.*-]+|(?:~(?=[\\/ \\t\\n;&|]|$)|[\\w.\\/:@+,-]|' + QUOTED_PART.source + ')(?:[\\w.\\/:@+,=-]|' + QUOTED_PART.source + ')*';
const SEARCH_LINE_TOKEN = new RegExp('[ \\t]+|(2>&1|[12]?>[ \\t]?\\/dev\\/null)(?=[ \\t\\n;&|]|$)|(&&|\\|\\||[;|\\n])|(' + SEARCH_WORD + ')(?=[ \\t\\n;&|]|$)', 'y');

// Every word of a search command that starts with - must be one of these, wherever it stands. All its
// quoted text is search text, so which word is the value of which option makes no difference.
const SEARCH_OPTION = new RegExp('^(?:-|--|-\\d+|-e[^]*|-[ABCEFGHILNPRSTUWabcdefghijlmnopqrstuvwxy]+\\d*|--(?:' + [
  'after-context', 'before-context', 'context', 'max-count', 'max-depth', 'max-columns', 'regexp', 'include', 'exclude', 'exclude-dir', 'glob', 'iglob', 'type', 'type-not', 'binary-files', 'sort', 'colou?r',
].join('|') + ')(?:=[^]*)?|--(?:' + [
  'no-color', 'files-with-matches', 'files-without-match', 'files', 'name-only', 'count', 'count-matches', 'line-number', 'no-line-number', 'column', 'ignore-case', 'smart-case', 'case-sensitive',
  'fixed-strings', 'basic-regexp', 'extended-regexp', 'perl-regexp', 'pcre2', 'word-regexp', 'line-regexp', 'invert-match', 'only-matching', 'with-filename', 'no-filename', 'heading', 'no-heading',
  'no-messages', 'quiet', 'silent', 'recursive', 'dereference-recursive', 'follow', 'text', 'null', 'hidden', 'no-ignore', 'no-ignore-vcs', 'trim', 'stats', 'json', 'vimgrep', 'multiline', 'multiline-dotall',
  'cached', 'untracked', 'no-index', 'and', 'or', 'not', 'all-match', 'function-context', 'show-function', 'break', 'line-buffered',
].join('|') + '))$');
// In git log, show and diff only some text is a pattern, so no word may depend on the word before it. An
// option that takes a value is here only with the value in the same word; without it, git takes the next
// word. One that may go without a value (--pretty, --stat) never takes the next word.
const GIT_READ_OPTION = new RegExp('^(?:--|-n?\\d+|-[bipsuEFP]|-sb|-[SG][^]+|--grep=[^]+|--(?:' + [
  'max-count', 'since', 'after', 'until', 'before', 'author', 'committer', 'date', 'format',
].join('|') + ')=[^]*|--(?:' + [
  'pretty', 'branches', 'tags', 'remotes', 'decorate', 'stat', 'porcelain',
].join('|') + ')(?:=[^]*)?|--(?:' + [
  'all-match', 'invert-grep', 'regexp-ignore-case', 'extended-regexp', 'fixed-strings', 'perl-regexp', 'pickaxe-regex', 'oneline', 'all', 'graph', 'no-merges', 'merges', 'first-parent', 'reverse', 'follow',
  'patch', 'no-patch', 'shortstat', 'numstat', 'name-only', 'name-status', 'abbrev-commit', 'no-color', 'cached', 'staged', 'short', 'branch',
].join('|') + '))$');
const GIT_PATTERN = /^(?:--grep=|-[SG])/;
const isOption = (w) => w.value.startsWith('-');
const optionsIn = (words, known) => words.every((w) => !isOption(w) || known.test(w.value));
const SEARCHES = /^(?:grep|egrep|fgrep|rg)$/;
// These run nothing and write no file, whatever their words are.
const READS_ONLY = /^(?:cat|cut|echo|head|ls|nl|pwd|tail|tr|true|wc)$/;
// sort -o and the second operand of uniq name a file to write.
const FILTER_OPTIONS = { sort: /^-[bdfghnruV]*(?:k\d[\d.,bdfgnr]*)?$/, uniq: /^-[cdiu]+$/ };

// The words of one command whose quoted text is a search pattern, or null when the command is not
// one of those known here.
function searchPatterns(words) {
  const typed = (i) => (words[i] && words[i].text === words[i].value ? words[i].text : '');
  const program = typed(0);
  let k = 1;
  if (READS_ONLY.test(program)) return [];
  if (program === 'cd') return words.length <= 2 ? [] : null;
  if (Object.prototype.hasOwnProperty.call(FILTER_OPTIONS, program)) return words.slice(1).every((w) => FILTER_OPTIONS[program].test(w.value)) ? [] : null;
  if (program === 'git') {
    for (; /^(?:-C|-P|--no-pager)$/.test(typed(k)); k++) if (typed(k) === '-C' && (!words[++k] || isOption(words[k]))) return null;
    const sub = typed(k++);
    if (/^(?:log|show|diff|status)$/.test(sub)) {
      const args = words.slice(k);
      if (!optionsIn(args, GIT_READ_OPTION)) return null;
      // After -- every word is a file name, and git status searches for nothing.
      const end = args.findIndex((w) => w.value === '--');
      return sub === 'status' ? [] : args.slice(0, end < 0 ? args.length : end).filter((w) => GIT_PATTERN.test(w.value));
    }
    if (sub !== 'grep') return null;
  } else if (!SEARCHES.test(program)) return null;
  const args = words.slice(k);
  return optionsIn(args, SEARCH_OPTION) ? args : null;
}

// The line with '' in place of the quoted text of every search pattern, or null when the line is not
// understood to its end or holds no such text. Text next to the quotes stays, and still counts.
function withoutSearchText(line) {
  if (line.length > SEARCH_MAX_LENGTH) return null;
  const commands = [];
  let words = [];
  let separator = '\n';
  SEARCH_LINE_TOKEN.lastIndex = 0;
  while (SEARCH_LINE_TOKEN.lastIndex < line.length) {
    const from = SEARCH_LINE_TOKEN.lastIndex;
    const token = SEARCH_LINE_TOKEN.exec(line);
    if (!token) return null;
    const [text, , sep, word] = token;
    if (word) words.push({ text, value: text.replace(QUOTED_PART, (q) => q.slice(1, -1)), from });
    if (!sep) continue;
    if (words.length) {
      commands.push(words);
      words = [];
      separator = sep;
    } else if (sep !== '\n') return null;
  }
  if (words.length) commands.push(words);
  else if (separator !== ';' && separator !== '\n') return null;
  let out = '';
  let at = 0;
  for (const command of commands) {
    const patterns = searchPatterns(command);
    if (!patterns) return null;
    for (const { text, from } of patterns) {
      out += line.slice(at, from) + text.replace(QUOTED_PART, "''");
      at = from + text.length;
    }
  }
  out += line.slice(at);
  return out === line ? null : out;
}
// <<< search-text

// The allowances for a call that ends a merge or a rebase and for merge-base, merge-tree and
// commit-graph hold only when the line is that one call: git as the first word, no global option
// but -C, -P or --no-pager, and one of these subcommands, all typed out.
const GIT_ALONE = /^(?:merge|rebase|merge-base|merge-tree|commit-graph)$/;
function oneGitCall(read) {
  if (!read.sure || read.frames.length !== 1 || read.frames[0].cmds.length !== 1) return false;
  const cmd = read.frames[0].cmds[0];
  const words = argv(cmd);
  if (cmd.group || words.length !== cmd.words.length || words.some(x => x.dynamic || x.spans.length)) return false;
  if (!words[0] || words[0].value !== 'git') return false;
  let j = 1;
  while (j < words.length && words[j].value.startsWith('-')) {
    if (!GIT_INERT_GLOBALS.has(words[j].value)) return false;
    j += words[j].value === '-C' ? 2 : 1;
  }
  return !!words[j] && GIT_ALONE.test(words[j].value) && !words.slice(j + 1).some(x => GIT_RUNS.test(x.value));
}

// One more line is allowed on a protected branch: a commit on a branch the line itself creates, with
// its message in a quoted heredoc.
//
//   git checkout -b new && git commit -m "$(cat <<'EOF' ... EOF
//   )"
//   git switch -c new && git commit -F - <<'EOF' ... EOF
//
// Outside the message the line is plain words joined by &&, and every command is one of: cd as the
// first, git add, git status, git log, the one switch and, after it, the one commit. A line with
// anything else on it is judged without this.
const NAME = /^\w[\w.\/-]*$/;
const FILE = /^[\w.\/][\w.\/@+,-]*$/;
const CALL_WORDS = {
  add: (w) => /^(?:-A|--all|-u|--update|-v|--verbose|--)$/.test(w) || FILE.test(w),
  status: (w) => /^(?:-s|-b|-sb|--short|--branch|--porcelain)$/.test(w),
  log: (w) => /^(?:--oneline|--stat|-\d+)$/.test(w),
};
const COMMIT_FLAG = /^(?:-[aqs]+|--all|--quiet|--signoff|--allow-empty)$/;

// With cat, the message sits inside "$( )", and shells do not agree on how to read every text there. So
// it is allowed only when it is short and made of characters that every shell the tests know hands to
// cat unchanged, with one of a few delimiters that are not the name of a command. No quote, bracket ( ),
// backslash, backtick, $ or << is among them. A message read from standard input needs none of this.
const CAT_TEXT = /^(?!.*<<)[A-Za-z0-9 \n.,:;\/_+=@#%&*?![\]<>-]{0,4000}$/s;
const CAT_DELIMITER = /^(?:EOF|EOT|EOM|END|MSG|COMMIT_MSG)$/;

// false, or { onStdin, flag } for a line of the form above. onStdin is empty when the line is allowed.
// When the cat form is refused for its message or delimiter alone, it is the same line with the message
// on standard input, which the refusal can suggest. flag is the option that carries the message, -m or
// a cluster such as -asm.
function commitsOnNewBranch(typed) {
  const open = /^([\w \t\n\\.\/@+,&-]+)("\$\(cat[ \t]+)?<<[ \t]*(['"])([A-Za-z_]\w*)\3([^\n]*)\n/.exec(typed);
  if (!open || /[\x00-\x08\x0b-\x1f\x7f]/.test(typed)) return false;
  const [all, before, cat, , delim, rest] = open;
  const lines = typed.slice(all.length).split('\n');
  // A line that only starts with the delimiter is refused too: it leaves the end of the message in doubt.
  const end = lines.findIndex((l) => l.trimStart().startsWith(delim));
  if (end < 0 || lines[end] !== delim) return false;
  const after = lines.slice(end + 1).join('\n');
  const message = lines.slice(0, end).join('\n');
  let onStdin = '';
  let flag = '';
  // The line with " or < where the message was: neither can be typed in the rest of it.
  let line;
  if (cat) {
    const close = /^[ \t]*\)"([\w \t\n\\.\/@+,&-]*)$/.exec(after);
    if (!close || /[^ \t]/.test(rest)) return false;
    line = before + '"' + close[1];
    if (!CAT_TEXT.test(message) || !CAT_DELIMITER.test(delim)) onStdin = `${before.replace(/m[ \t]*$/, 'F -')} <<'EOF'${close[1].trimEnd()}\n${message}\nEOF`;
  } else {
    if (/[^ \t\n]/.test(after) || !/^(?:[ \t&]|$)/.test(rest) || !/^[\w \t.\/&-]*$/.test(rest)) return false;
    line = before + ' <' + rest;
  }
  const value = cat ? [/^-[aqs]*m$/, '"'] : [/^-[aqs]*F$/, '-', '<'];
  let created = false;
  let committed = false;
  // A line may break after &&, with or without a backslash. Any other line break stays in its word,
  // which then is none of the words known here.
  const calls = line.trim().split('&&').map((c, i) => (i ? c.replace(/^[ \t]*\\?\n/, '') : c).split(/[ \t]+/).filter(Boolean));
  for (const [i, [program, sub, ...args]] of calls.entries()) {
    if (program === 'cd' && i === 0) {
      if (args.length || !FILE.test(sub || '')) return false;
    } else if (program !== 'git') {
      return false;
    } else if (sub === 'checkout' || sub === 'switch') {
      const [flag, name, start] = args;
      if (created || args.length > 3 || !(sub === 'checkout' ? /^-b$/ : /^(?:-c|--create)$/).test(flag || '')) return false;
      if (!NAME.test(name || '') || PROTECTED_BRANCHES.includes(name.toLowerCase()) || (start !== undefined && !NAME.test(start))) return false;
      created = true;
    } else if (sub === 'commit') {
      const given = args.splice(-value.length);
      if (!created || committed || given.length !== value.length || !given.every((w, k) => (k ? w === value[k] : value[0].test(w)))) return false;
      if (!args.every((w) => COMMIT_FLAG.test(w))) return false;
      flag = given[0];
      committed = true;
    } else if (!Object.hasOwn(CALL_WORDS, sub || '') || !args.every(CALL_WORDS[sub])) {
      return false;
    }
  }
  return committed && { onStdin, flag };
}

const BRANCH_RULES = { commit: 'commit-on-protected', merge: 'merge-on-protected', rebase: 'rebase-on-protected', reset: 'reset-on-protected', push: 'push-on-protected', 'cherry-pick': 'cherry-pick-on-protected', revert: 'revert-on-protected', am: 'am-on-protected', pull: 'pull-merge-on-protected' };

// cherry-pick or revert with -n/--no-commit only stages the change, and
// --abort or --quit (also for am and merge) ends the operation: none writes a
// commit. For rebase only --quit counts. A stopped rebase of main has HEAD
// detached, so its --abort is allowed without this. With HEAD back on main,
// --abort returns main to where the rebase began and drops any later commit.
// An option value (-m 1, -X theirs) is skipped, and any other long option,
// a -- or an expansion keeps the call a commit: git accepts abbreviations,
// so --main is --mainline and takes the next word as its value.
const NO_COMMIT = { 'cherry-pick': /^(?:-n|--no-commit|--abort|--quit)$/, revert: /^(?:-n|--no-commit|--abort|--quit)$/, am: /^(?:--abort|--quit|--show-current-patch(?:=[a-z]+)?)$/, merge: /^--(?:abort|quit)$/, rebase: /^--quit$/ };
// Long options that take no separate value and keep a no-commit call free.
const PICK_FLAGS = /^--(?:no-)?(?:edit|signoff|rerere-autoupdate|gpg-sign)$|^--(?:allow-empty|keep-redundant-commits|reference)$/;
const SHORT_VALUE = { 'cherry-pick': /^-[A-Za-z]*[mX]$/, revert: /^-[A-Za-z]*[mX]$/, am: /^-[A-Za-z]*[Cp]$/ };
function commitFree(sub, words) {
  if (!NO_COMMIT[sub]) return false;
  // git merge and git rebase take these options only on their own, and only a plain line is trusted.
  if (sub === 'merge' || sub === 'rebase') return plain && words.length === 1 && !words[0].dynamic && NO_COMMIT[sub].test(words[0].value);
  let free = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.dynamic) return false;
    if (NO_COMMIT[sub].test(w.value)) { free = true; continue; }
    if (sub !== 'am' && PICK_FLAGS.test(w.value)) continue;
    if (w.value.startsWith('--')) return false;
    if (SHORT_VALUE[sub].test(w.value)) i++;
  }
  return free;
}

// A pull that merges or rebases into the branch: --rebase (any value but
// false), -r, --no-ff, or a branch other than main or master named after the
// remote whose source is not the branch the pull lands on (on main,
// git pull origin feature, origin master or origin HEAD). A word git gets only
// when the shell runs (an expansion, a glob or a brace list) may be any branch
// or option, so it counts as one. --dry-run changes nothing. A plain pull,
// git pull origin main, --ff-only, --no-rebase and --rebase=false stay allowed.
// Only options that always take a separate value skip one: reading a flag as
// valued would shift the branch into the remote's place.
const PULL_VALUE = /^(?:-[A-Za-z]*[sXjo]|--(?:depth|deepen|shallow-since|shallow-exclude|upload-pack|strategy|strategy-option|jobs|negotiation-tip|server-option|refmap))$/;
function pullMerges(words, branch) {
  const pos = [];
  let merges = false;
  let dry = false;
  for (let i = 0; i < words.length; i++) {
    const a = words[i].value;
    if (words[i].dynamic || /[*?[]|\{[^{}]*(?:,|\.\.)/.test(a)) return true;
    if (a === '--') { pos.push(...words.slice(i + 1)); break; }
    if (a === '--dry-run') dry = true;
    else if (/^(?:--no-ff|--rebase(?:=(?!false$).*)?|-[qvnfkpt46ae]*r[qvnfkpt46ae]*)$/.test(a)) merges = true;
    else if (PULL_VALUE.test(a)) i++;
    else if (!a.startsWith('-')) pos.push(words[i]);
  }
  for (const w of pos.slice(1)) {
    const m = /^\+?(?:refs\/heads\/|heads\/)?([^:]*)(?::.*)?$/.exec(w.value);
    if (!m || !branch || m[1] !== branch) merges = true;
  }
  return merges && !dry;
}

// The words after the subcommand of every git <sub> call in the views, and
// whether every mention of <sub> was read as one of those calls. others counts
// the calls of another command with a similar name (OTHER), on a plain line
// and only when the name is typed out and ends at a blank, an operator or the
// end: text that only spells such a name (echo git merge-base) is a mention.
function gitCalls(views, sub, mention = sub + '(?![\\w-])') {
  const calls = [];
  let sure = true;
  let others = 0;
  for (const v of views) {
    const read = readShell(v.text);
    let found = 0;
    sure = sure && read.sure;
    for (const f of read.frames) for (const c of f.cmds) {
      const words = argv(c);
      const k = commandIndex(words);
      if (!words[k] || words[k].dynamic || base(words[k].value) !== 'git') continue;
      let j = k + 1;
      while (j < words.length && words[j].value.startsWith('-')) j += GIT_VALUE_OPTS.has(words[j].value) || words[j].value === '--attr-source' ? 2 : 1;
      const w = words[j];
      if (w && w.value === sub) { calls.push(words.slice(j + 1)); found++; }
      else if (plain && w && !w.dynamic && (OTHER[sub] || []).includes(w.value) && v.text.slice(w.start, w.end) === w.value
        && /^(?:|[ \t\n;&|)])$/.test(v.text.slice(w.end, w.end + 1))) { others++; found++; }
    }
    const mentions = v.text.match(new RegExp('(?<![\\w-])' + mention, 'g')) || [];
    if (mentions.length !== found) sure = false;
  }
  return { calls, sure, others };
}

// After its pattern matched: false when the call writes no commit after all.
// Only a call read with certainty can be cleared: a wrapped git (env git,
// sudo git) or a mention that is not a plain git call keeps the refusal.
function writesCommit(p, views, branch) {
  if (!p.sub) return true;
  // commit, merge and rebase count every word their pattern can match (merge-file, rebase-x), so
  // one call that writes no commit never clears another command on the line.
  const { calls, sure, others } = gitCalls(views, p.sub, p.mention);
  if (!sure) return true;
  // Only calls of another command, such as git merge-base.
  if (!calls.length) return !others;
  return p.sub === 'pull' ? calls.some(w => pullMerges(w, branch)) : !calls.every(w => commitFree(p.sub, w));
}

// What the disk answered for the line that is judged. A call to the file system is made once, and the same
// call, with the very same path, gets the same answer for the rest of the line, an error included. So the
// line is judged as if every call were made, and no call is made that would not be. checkCommand drops it
// all with the line: the disk can change before the next one.
//
// starts, above and names hold what follows from such answers alone. left is how much text may still be
// kept. What does not fit is read again each time, so it changes the work and never an answer.
let disk = null;
const newDisk = () => ({ stats: new Map(), texts: new Map(), left: 1 << 24, starts: new Map(), above: new Map(), names: new Map() });
function kept(known, key, work) {
  if (!known.has(key)) known.set(key, work(key));
  return known.get(key);
}
function answerTo(call, file) {
  try { return { value: call(file) }; } catch (error) { return { error }; }
}
function given({ value, error }) {
  if (error) throw error;
  return value;
}
const statOnce = (file) => given(kept(disk.stats, file, () => answerTo((f) => fs.statSync(f), file)));
const fits = (text) => text.length <= disk.left && (disk.left -= text.length) >= 0;
function readOnce(file) {
  if (disk.texts.has(file)) return given(disk.texts.get(file));
  const read = answerTo((f) => fs.readFileSync(f, 'utf8'), file);
  if (read.error || fits(read.value)) disk.texts.set(file, read);
  return given(read);
}

// Another repository the command names is not trusted yet (its config can name
// programs git runs), so its branch is read from files and nothing is run there.
// Only small regular files are read: a FIFO or device would hang the hook.
function readSmall(file, max = 4096) {
  try {
    const st = statOnce(file);
    return st.isFile() && st.size <= max ? readOnce(file) : null;
  } catch {
    return null;
  }
}

// The git dir that serves a work directory: a .git directory, or the gitdir:
// line of a .git file (a linked worktree), in it or the nearest parent.
const findGitDir = (start) => kept(disk.starts, start, () => {
  try { if (!statOnce(start).isDirectory()) return null; } catch { return null; }
  const passed = [];
  let found = null;
  for (let d = start; ; d = path.dirname(d)) {
    if (disk.above.has(d)) { found = disk.above.get(d); break; }
    passed.push(d);
    const dotgit = path.join(d, '.git');
    let st = null;
    try { st = statOnce(dotgit); } catch {}
    if (st && st.isDirectory()) { found = dotgit; break; }
    if (st && st.isFile()) {
      const m = /^gitdir: *(.+?)\s*$/m.exec(readSmall(dotgit) || '');
      found = m ? path.resolve(d, m[1]) : null;
      break;
    }
    if (path.dirname(d) === d) break;
  }
  for (const d of passed) disk.above.set(d, found);
  return found;
});

// The branch HEAD names, or '' when it is detached or cannot be read.
function headBranch(gitDir) {
  const m = gitDir ? /^ref: refs\/heads\/(.+?)\s*$/.exec(readSmall(path.join(gitDir, 'HEAD')) || '') : null;
  return m ? m[1] : '';
}

// A local branch of that name exists: a loose ref or a packed-refs line, in
// the git dir or, for a linked worktree, its common dir.
function hasBranch(gitDir, name) {
  if (!gitDir || !/^[\w./-]+$/.test(name) || /(?:^|\/)\.|\/$/.test(name)) return false;
  const common = (readSmall(path.join(gitDir, 'commondir')) || '').trim();
  for (const d of new Set([gitDir, common ? path.resolve(gitDir, common) : gitDir])) {
    try { if (statOnce(path.join(d, 'refs', 'heads', name)).isFile()) return true; } catch {}
    const packed = readSmall(path.join(d, 'packed-refs'), 1 << 20) || '';
    if (namesIn(packed).has(' refs/heads/' + name)) return true;
  }
  return false;
}

// The end of each line of a packed-refs, from its last space on.
function namesIn(packed) {
  if (disk.names.has(packed)) return disk.names.get(packed);
  const names = new Set(packed.split('\n').map((l) => l.slice(l.lastIndexOf(' '))));
  if (fits(packed)) disk.names.set(packed, names);
  return names;
}

// What each of these folders, taken one after the other, leads to from dir, as path.resolve gives it.
// dir is such an answer itself. Only what changes is read, so many short steps in a long folder stay cheap.
function folderFrom(dir, steps) {
  if (path.sep !== '/') return steps.reduce((from, step) => path.resolve(from, step), dir);
  let up = 0;
  let names = [];
  for (const step of steps) {
    if (step[0] === '/') { dir = '/'; up = 0; names = []; }
    for (const name of step.split('/')) {
      if (name === '' || name === '.') continue;
      if (name !== '..') names.push(name);
      else if (names.length) names.pop();
      else up++;
    }
  }
  for (; up > 0 && dir !== '/'; up--) dir = path.dirname(dir);
  return names.length ? (dir === '/' ? '' : dir) + '/' + names.join('/') : dir;
}

// A checkout that leaves the branch as it was, or moves only to a branch that
// is not protected: git checkout -- file, git checkout main -- file, or a name
// that may be a file, a tag or a new tracking branch.
const KEEP = Symbol('keep');
// git checkout - and @{-1}: back to the branch before the last switch.
const BACK = Symbol('back');

// The branch the target of a checkout or switch leaves checked out: the new
// branch of -b/-c, '' for --detach, KEEP, BACK, or null for an older @{-N}.
// A protected name in any letter case counts as protected: on a
// case-insensitive disk, MAIN and main are one ref file.
function switchTarget(sub, args, isBranch) {
  const norm = (t) => (typeof t === 'string' && PROTECTED_BRANCHES.includes(t.toLowerCase()) ? t.toLowerCase() : t);
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // checkout -- names files; switch -- only ends the options before the branch.
    if (a === '--') {
      if (sub === 'checkout' && i < args.length - 1) return KEEP;
      if (sub === 'switch') pos.push(...args.slice(i + 1));
      break;
    }
    const m = /^(?:-[bBcC]|--(?:create|force-create|orphan))(?:=(.*))?$/.exec(a);
    if (m) return norm(m[1] !== undefined ? m[1] : (args[i + 1] ?? KEEP));
    if (a === '--detach' || (sub === 'switch' && a === '-d')) return '';
    if (sub === 'checkout' && /^(?:-p|--patch|--pathspec-from-file(?:=.*)?)$/.test(a)) return KEEP;
    if (a === '-' || !a.startsWith('-')) pos.push(a);
  }
  // Paths only, several names or none: git restores files, or fails, and stays put.
  if (pos.length !== 1) return KEEP;
  if (pos[0] === '-' || pos[0] === '@{-1}') return BACK;
  if (/^@\{-\d+\}$/.test(pos[0])) return null;
  // --track origin/main creates and checks out the local branch main.
  if (args.some(a => /^(?:--track(?:=.*)?|-[A-Za-su-z]*t[A-Za-z]*)$/.test(a))) return norm(pos[0].replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//, ''));
  const t = norm(pos[0]);
  return sub === 'switch' || PROTECTED_BRANCHES.includes(t) || isBranch(t) ? t : KEEP;
}

// Commands a line may hold and still have its target branch known for
// certain: they run nothing else and cannot move HEAD.
const STEADY = new Set([...INERT, ...DATA_READERS].filter(c => c !== 'tee'));
const STEADY_GIT = /^(?:add|status|diff|log|show|commit|merge|reset|push|fetch|pull|restore|rm|mv|tag|stash|cherry-pick|revert|am|checkout|switch|rebase)$/;
const LIST_END = new Set([';', '\n']);
const PLAIN_GIT = /^(?:git|\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\/git)$/;
const WRAPPERS = new Set(['env', 'sudo', 'doas', 'nice', 'nohup', 'timeout', 'command', 'exec', 'stdbuf', 'ionice', 'xargs', 'caffeinate']);

// Commit, merge, rebase, reset and push reach the branch of the repository the
// command runs in, not always the session's. Walk each command list in order:
// cd and pushd move the directory, git -C, --git-dir and --work-tree name
// another repository, and an earlier checkout or switch changes the branch.
// A cd ends with a ( ) subshell; { }, if and loop bodies run in the current
// shell, so a cd there stays. A checkout changes the repository and outlives
// any group. Returns every branch-rule call with the branch it reaches, and
// known: false when anything in the line could run git out of sight, move
// HEAD another way or name a directory that cannot be read.
function resolveBranches(cmd, sessionBranch, cwd) {
  const out = { ops: [], known: false, pulls: 0 };
  if (!/\bgit\b/.test(cmd)) return out;
  const read = readShell(cmd);
  const session = cwd ? path.resolve(cwd) : process.cwd();
  let known = read.sure && read.frames.length === 1 && !read.heredocs.length && !/\$\(|`|[<>]\(/.test(cmd);
  for (const f of read.frames) {
    let dir = session;
    const groups = [];
    const switched = new Map();
    const before = new Map();
    // A switch counts as made for a later call only when an && chain joins
    // them and no || or pipe earlier in the same list can skip the switch.
    let listClean = true;
    let lastBreak = -1;
    const close = (sub) => {
      const top = groups[groups.length - 1];
      if (!top || top.sub !== sub) return;
      groups.pop();
      if (sub) dir = top.dir;
    };
    const visit = (c, n) => {
      if (c.op === '&' || c.words.some(x => x.target && WRITE_REDIRECT.has(x.target) && !SAFE_TARGET.test(x.value))) known = false;
      const words = argv(c);
      const k = commandIndex(words);
      if (words.slice(0, k).some(x => /^[A-Za-z_]\w*\+?=/.test(x.lead || ''))) known = false;
      const w = words[k];
      if (!w) return;
      if (w.dynamic || w.spans.length) { known = false; return; }
      if (w.value === 'cd' || w.value === 'pushd' || w.value === 'popd') {
        const t = words.slice(k + 1).find(x => !x.value.startsWith('-'));
        dir = w.value !== 'popd' && dir && t && !t.dynamic && t.value !== '-' && !t.value.startsWith('~') ? folderFrom(dir, [t.value]) : null;
        // Past any real path length the directory is unknown, which keeps a long cd run linear.
        if (dir && dir.length > 4096) dir = null;
        return;
      }
      // Only plain git moves the branch. A wrapper that runs its arguments
      // (env, sudo, nice, timeout) or another program named git still counts
      // for the refusals, but its checkout or switch never moves the branch off
      // main: the guard cannot be sure what it ran. Words handed to any other
      // program (logger git switch x) are text, not a call.
      let g = k;
      let wrapped = false;
      if (w.value !== 'git') {
        if (STEADY.has(w.value)) return;
        known = false;
        if (!PLAIN_GIT.test(w.value)) {
          if (base(w.value) !== 'git' && !WRAPPERS.has(w.value)) return;
          wrapped = true;
          if (base(w.value) !== 'git') {
            g = words.findIndex((x, i) => i > k && !x.dynamic && base(x.value) === 'git');
            if (g < 0) return;
          }
        }
      }
      if (!dir) { known = false; return; }
      let where = dir;
      const steps = [];
      let gitDirArg = null;
      let j = g + 1;
      for (; j < words.length && words[j].value.startsWith('-'); j++) {
        const v = words[j].value;
        const m = /^--(git-dir|work-tree)(?:=([\s\S]*))?$/.exec(v);
        if (v === '-C' || m) {
          const val = m && m[2] !== undefined ? words[j] : words[++j];
          if (!val || val.dynamic) { where = null; break; }
          const value = m && m[2] !== undefined ? m[2] : val.value;
          if (v === '-C') steps.push(value);
          else if (m[1] === 'git-dir') gitDirArg = value;
        } else if (/^(?:-c|--(?:namespace|super-prefix|config-env|attr-source))$/.test(v)) { j++; known = false; }
        else if (/^--(?:namespace|super-prefix|config-env|attr-source)=|^-c./.test(v)) known = false;
      }
      const sub = words[j];
      if (!where || !sub || sub.dynamic) { known = false; return; }
      where = folderFrom(where, steps);
      const args = words.slice(j + 1).map(x => x.value);
      if (!STEADY_GIT.test(sub.value) || (sub.value === 'rebase' && (args.filter(a => !a.startsWith('-')).length > 1 || args.some(a => /^(?:-x|--exec|--onto|--root)/.test(a))))) known = false;
      // git resolves --git-dir against the directory every -C leads to.
      const own = where === session && gitDirArg === null;
      const gitDir = gitDirArg !== null ? path.resolve(where, gitDirArg) : findGitDir(where);
      const repo = gitDir || where;
      // A switch is made for this call when an && chain joins them and nothing
      // earlier in its list can skip it. One away from a protected branch that
      // may not have run (a ; or || before this call, a switch that can fail)
      // leaves the call on that protected branch.
      const made = (rec) => rec.at >= 0 && lastBreak < rec.at;
      const effective = (rec) => {
        if (rec && rec.from && !made(rec)) return rec.from;
        return rec && rec.branch !== null ? rec.branch : own ? sessionBranch() : headBranch(gitDir);
      };
      if (sub.value === 'checkout' || sub.value === 'switch') {
        const now = effective(switched.get(repo));
        const from = isProtectedBranch(now) ? now : null;
        const at = listClean && !c.words.some(x => !x.op && !x.spans.length && x.value === '!') ? n : -1;
        // An expansion, glob, brace list or ~ in any operand is known only when
        // the shell runs, so the branch may become anything, main included: a
        // protected branch already reached stays, and nothing counts as certain.
        const unresolved = words.slice(j + 1).some(x => x.dynamic || /[*?[~]|\{[^{}]*(?:,|\.\.)/.test(x.value));
        if (wrapped || unresolved) {
          // A wrapped switch may still reach a protected branch it names.
          let maybe = unresolved ? null : switchTarget(sub.value, args, (name) => hasBranch(gitDir, name));
          if (maybe === BACK) maybe = before.get(repo);
          const onto = from || (typeof maybe === 'string' && PROTECTED_BRANCHES.includes(maybe) ? maybe : null);
          if (onto) switched.set(repo, { branch: onto, at: -1, from: null });
          else switched.delete(repo);
          before.set(repo, now);
          known = false;
          return;
        }
        let t = switchTarget(sub.value, args, (name) => hasBranch(gitDir, name));
        if (t === KEEP) return;
        if (t === BACK) t = before.has(repo) ? before.get(repo) : null;
        switched.set(repo, { branch: t, at, from });
        before.set(repo, now);
        return;
      }
      const id = BRANCH_RULES[sub.value];
      if (!id) return;
      if (sub.value === 'pull') out.pulls++;
      const rest = words.slice(j + 1);
      // A merge or rebase that writes no commit is listed too, as free: it is no
      // reason to refuse, and a switch before it can still clear a line that
      // names merge again (git switch feat && git merge --abort && echo merge).
      const free = commitFree(sub.value, rest);
      if (sub.value === 'pull' ? !pullMerges(rest, effective(switched.get(repo))) : free && sub.value !== 'merge' && sub.value !== 'rebase') return;
      const rec = switched.get(repo);
      out.ops.push({ id, branch: effective(rec), certain: !!rec && rec.branch !== null && made(rec), free });
    };
    f.cmds.forEach((c, n) => {
      let h = 0;
      for (; h < c.words.length; h++) {
        const x = c.words[h];
        if (x.op === '(') groups.push({ sub: true, dir });
        else if (!x.op && !x.target && !x.spans.length && !x.dynamic && KEYWORDS.has(x.value)) {
          if (OPENERS.has(x.value)) groups.push({ sub: false });
          else if (CLOSERS.has(x.value)) close(false);
        } else break;
      }
      visit(c, n);
      for (; h < c.words.length; h++) if (c.words[h].op === ')') close(true);
      if (c.op !== '&&') lastBreak = n;
      if (LIST_END.has(c.op)) listClean = true;
      else if (c.op !== '&&') listClean = false;
    });
  }
  out.known = known;
  return out;
}

// From a session on a protected branch, one commit that git runs in another folder gets the verdict of
// the branch it lands on. The line must be exactly
//
//   git -C '<folder>' commit ...
//
// with the folder in one pair of quotes, single or double, and every other word typed out. A shell can
// rewrite a word without quotes before git sees it, and then git is in another folder than the one asked.
// Any other line, and any branch in doubt, is judged without this. A cd is not here: where it leads
// depends on CDPATH, links and the shell's own idea of its folder. Nor is a push: which branch it
// updates depends on the configuration there.
//
// One word: plain characters, or a quoted string with at most plain characters before it. Outside
// quotes that leaves out every character a shell could act on, and = at the start (zsh reads =git
// as a path). Inside double quotes it leaves out $, ` and backslash. No line break or control character.
const LITERAL_WORD = /[ \t]*(?=\S)([\w.\/:@%+,-][\w.\/:@%+,=-]*)?(?:'([^'\x00-\x1f\x7f]*)'|"([^"$`\\\x00-\x1f\x7f]*)")?(?=[ \t]|$)/y;
const QUIET_END = /^(?:[ \t]+(?:2>&1|[12]?>\/dev\/null|>&2))*[ \t]*$/;
function literalWords(text) {
  const words = [];
  let end = 0;
  LITERAL_WORD.lastIndex = 0;
  for (let m; (m = LITERAL_WORD.exec(text)); end = LITERAL_WORD.lastIndex) {
    const quoted = m[2] ?? m[3];
    words.push({ value: (m[1] || '') + (quoted ?? ''), typed: quoted === undefined, inQuotes: quoted !== undefined && m[1] === undefined, start: end });
  }
  return { words, rest: text.slice(end) };
}

// { folder, call } for a line of the form above, or null. call is the git call without -C <folder>.
function commitInFolder(typed) {
  const is = (w, name) => !!w && w.typed && w.value === name;
  const { words, rest } = literalWords(typed);
  const [git, dashC, folder, sub] = words;
  if (!is(git, 'git') || !is(dashC, '-C') || !folder?.inQuotes || !is(sub, 'commit') || !QUIET_END.test(rest)) return null;
  if (!folder.value || folder.value.startsWith('-') || folder.value.length > 4096) return null;
  return { folder: folder.value, call: 'git' + typed.slice(sub.start) };
}

// Names one place, whatever folder it is read from. On Windows that takes a drive letter and a separator,
// or a network share: \work is on the drive of the folder it is read from, though path.isAbsolute takes it.
const onWindows = () => process.platform === 'win32';
const isFullPath = (p) => (onWindows() ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\/?.])/.test(p) : path.isAbsolute(p));

// The folders judged on Windows: a full path, or one relative to the session's folder, made of ASCII names
// that end in neither a dot nor a space. Others can reach git as another folder than the guard asks about:
// Git Bash turns /c/work into C:/work, a backslash at the end can take the closing quote with it, and
// C:work and \work depend on more than the folder they are read from.
const WINDOWS_FOLDER = /^(?:[A-Za-z]:[\\/]|\\\\\w[\w.-]*\\\w[\w$.-]*\\)?(?:\.\.?|(?! )[\w .+-]*[\w+-])(?:[\\/](?:\.\.?|(?! )[\w .+-]*[\w+-]))*\/?$/;

// Where the file system says a path leads. `path.join`, `path.resolve` and plain
// `fs.realpathSync` drop `link/..` as text, which can name a different file.
const realPath = fs.realpathSync.native;

function isProgram(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// The git this guard starts for such a line. A relative entry of PATH could name a program inside a
// folder the command names. findRuff in format-code looks its program up the same way.
function findGit() {
  const name = onWindows() ? 'git.exe' : 'git';
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(isFullPath)) {
    try {
      const program = path.join(realPath(dir), name);
      if (isProgram(program)) return program;
    } catch {}
  }
  return null;
}

// The branch a commit in the folder lands on, or '' when it is in doubt. git answers it, asked from the
// same folder and with the same words as the call itself, so it finds the repository the call will find.
// It follows a symbolic ref to the end, and fails on a detached HEAD. The full ref name is read, because
// --short prints heads/main when a tag is named main too. A name that only ends in main or master, or
// has other letter case, is left in doubt: a link or the disk can make it the same ref file.
const ASK_LIMIT_MS = 3000;
function branchInFolder(folder, cwd) {
  const git = findGit();
  if (!git) return '';
  let ref;
  try {
    ref = execFileSync(git, ['-C', folder, 'symbolic-ref', '--quiet', 'HEAD'], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: ASK_LIMIT_MS, killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true });
  } catch {
    return '';
  }
  const branch = (/^refs\/heads\/([\x21-\x7e]+)\r?\n$/.exec(ref) || [])[1] || '';
  return PROTECTED_BRANCHES.includes(branch) || !/(?:^|\/)(?:main|master)$/i.test(branch) ? branch : '';
}

// Codex reports the session's folder, and a command can run in another one, so there only a full path
// says which folder a line reaches. codex.js runs this guard alone, --host codex runs it in guard-pack.
const ON_CODEX = path.basename(process.argv[1] || '') === 'codex.js' || /(?:^| )--host[ =]codex(?: |$)/.test(process.argv.slice(2).join(' '));

// git has to be asked about the folder exactly as typed, and the guard vouches for that only when the
// name is in printable ASCII.
const isAscii = (name) => /^[\x20-\x7e]+$/.test(name);

// The verdict for such a line, or null when it is not one or its branch is in doubt.
const GIT_ELSEWHERE = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_REFERENCE_BACKEND'];
function verdictInFolder(typed, safetyLevel, cwd) {
  if (!cwd || !isFullPath(cwd) || GIT_ELSEWHERE.some((k) => process.env[k] !== undefined)) return null;
  const line = commitInFolder(typed);
  if (!line || (onWindows() && !WINDOWS_FOLDER.test(line.folder)) || (ON_CODEX && !isFullPath(line.folder))) return null;
  if (!isAscii(line.folder) || (!isFullPath(line.folder) && !isAscii(cwd))) return null;
  const branch = branchInFolder(line.folder, cwd);
  if (!branch) return null;
  const outer = plain;
  const verdict = checkCommand(line.call, branch, safetyLevel, cwd);
  plain = outer;
  return verdict;
}

// Inside quotes, ( ) < > are part of the ref, not shell operators: git accepts
// 'main)fix' and 'master<preview' as branch names, so they cannot end a ref.
// Only the push rules read this copy, and each also runs without the paren and
// redirect boundary on the unmasked copy, so a quote this reader pairs
// differently from bash ($'\'', an apostrophe in a heredoc) cannot hide a push.
const REF_RULES = new Set(['force-push', 'push-main', 'push-master']);
const unbounded = (re) => re && new RuleRegExp(re.source.split(')<>]').join(']'));
for (const p of PATTERNS) if (REF_RULES.has(p.id)) { p.plain = unbounded(p.regex); p.plainFlags = unbounded(p.flags); }
function maskQuotedOperators(s) {
  let out = '';
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && q !== "'" && i + 1 < s.length) { out += ch + s[++i]; continue; }
    if (q) {
      if (ch === q) q = '';
      else if (/[()<>]/.test(ch)) { out += '_'; continue; }
    } else if (ch === '"' || ch === "'") q = ch;
    out += ch;
  }
  return out;
}

const PUSH_FLAGS = new Set(['--verbose', '--quiet', '--dry-run', '--porcelain', '--all', '--branches', '--mirror', '--tags', '--follow-tags', '--no-follow-tags', '--atomic', '--no-atomic', '--verify', '--no-verify', '--set-upstream', '--thin', '--no-thin', '--progress', '--no-progress', '--prune', '--no-prune', '--force', '--force-with-lease', '--no-force-with-lease', '--force-if-includes', '--no-force-if-includes', '--delete', '--ipv4', '--ipv6', '--signed', '--no-signed', '--no-recurse-submodules']);
const PUSH_VALUE_OPTS = new Set(['--repo', '--receive-pack', '--exec', '--recurse-submodules']);

// git push -o +build: every + word is the value of -o or --push-option, so no
// refspec forces anything. Read only a plain line (no quotes, escapes,
// expansions, groups, redirects, comments or newlines), whose words are
// exactly what git gets, and parse each push once, one value per option. Any
// other git call, global option, unknown long option or + word keeps the refusal.
function plusIsPushOption(cmd) {
  if (/['"\\$`<>(){}\n\r#*?[~]/.test(cmd)) return false;
  for (const seg of cmd.split(/[;&|]+/)) {
    const words = seg.trim().split(/[ \t]+/);
    if (!/\bgit\b/.test(seg)) continue;
    if (words[0] !== 'git' || words.slice(1).includes('git') || (words[1] || '').startsWith('-')) return false;
    if (words[1] !== 'push') continue;
    for (let i = 2; i < words.length; i++) {
      const a = words[i];
      if (a === '--') { if (words.slice(i + 1).some(x => x.startsWith('+'))) return false; break; }
      if (a.startsWith('+')) return false;
      if (a === '--push-option' || /^-[vqnfdu46]*o$/.test(a)) { i++; continue; }
      if (/^--[\w-]+=/.test(a) || /^-[vqnfdu46]*o./.test(a)) continue;
      if (PUSH_VALUE_OPTS.has(a)) { if ((words[i + 1] || '').startsWith('+')) return false; i++; continue; }
      if (a.startsWith('--')) { if (!PUSH_FLAGS.has(a)) return false; continue; }
      if (a.startsWith('-') && !/^-[vqnfdu46]+$/.test(a)) return false;
    }
  }
  return true;
}

// One line may name main or master beside a push: a commit id read from it, pushed to another branch.
//
//   S=$(git rev-parse main) && git push origin ${S}:refs/heads/rel
//
// The push rules read the variable as the text of its command, where main is a word. This is the whole
// line, with nothing before, between or after the two commands, and the branch is typed out in full.
// A push with nothing in front of the : deletes the branch, so the variable must not be empty: && stops
// the line when the lookup fails, and a rev-parse that succeeds prints one word. git log can succeed and
// print nothing (a tag named main on a tree, a folder named main), so it is not part of this. Any other
// line is judged without it.
const SOURCE_PUSH = /^[ \t\n]*(?<name>[A-Za-z]\w*)=(?<open>"?)\$\(git[ \t]+rev-parse[ \t]+(?:(?:refs\/)?heads\/)?(?:main|master)\)\k<open>[ \t]*&&[ \t\n]*git[ \t]+push[ \t]+(?<remote>\w[\w.-]*)[ \t]+(?<q1>"?)\$(?:\{\k<name>\}|\k<name>)(?<q2>"?):refs\/heads\/(?<branch>[\w.\/-]+)(?<q3>"?)[ \t\n]*$/;
// A single letter, or a name that ends the way names for a commit do. No shell or git variable is
// spelled like this once GIT is left out, so the variable holds what the line put in it.
const COMMIT_NAME = /^(?!git)(?:[a-z]|\w*(?:sha|commit|hash|rev|oid|tip|head|base|ref))\d*$/i;
const PUSH_NAMES = new Set(['push-main', 'push-master']);
function pushesIdToSideBranch(typed) {
  const m = SOURCE_PUSH.exec(typed);
  if (!m) return false;
  const { name, remote, q1, q2, q3, branch } = m.groups;
  if (!COMMIT_NAME.test(name) || q1 !== q2 + q3) return false;
  const isProtected = (w) => PROTECTED_BRANCHES.includes(w.toLowerCase());
  return !isProtected(remote) && branch.split('/').every((part) => /^(?!.*\.lock$)\w(?:[\w.-]*\w)?$/.test(part) && !isProtected(part));
}

// cwd is the folder the command runs in (the payload's cwd); branches are read
// there and cd or -C in the command resolve from it.
function checkCommand(cmd, branch = null, safetyLevel = SAFETY_LEVEL, cwd = undefined) {
  const outer = disk;
  disk ??= newDisk();
  try {
    return withRoom(String(cmd), () => checkReadings(cmd, branch, safetyLevel, cwd), () => ({ blocked: true, pattern: TOO_MUCH_TEXT, reason: TOO_MUCH_TEXT.reason }));
  } finally { disk = outer; }
}

function checkReadings(cmd, branch, safetyLevel, cwd) {
  const verdict = checkReading(cmd, branch, safetyLevel, cwd);
  if (verdict.blocked) return verdict;
  for (const line of otherReadings(String(cmd))) {
    const other = checkReading(line, branch, safetyLevel, cwd);
    if (other.blocked) return { ...other, reason: `${other.reason}. ${OTHER_READING_NOTE}` };
  }
  return verdict;
}

function checkReading(cmd, branch, safetyLevel, cwd) {
  const verdict = checkLine(cmd, branch, safetyLevel, cwd);
  if (!verdict.blocked) return verdict;
  const searched = withoutSearchText(String(cmd));
  return searched !== null && !checkLine(searched, branch, safetyLevel, cwd).blocked ? { blocked: false } : verdict;
}

function checkLine(cmd, branch, safetyLevel, cwd) {
  const threshold = LEVELS[safetyLevel] || LEVELS.high;
  const typed = String(cmd).replace(QUIET, '$1');
  plain = isPlain(cmd) && oneGitCall(readShell(typed));
  const asTyped = String(cmd);
  // bash removes a backslash-newline outright, joining the two lines.
  cmd = cmd.replace(/\\\r?\n/g, '');
  const views = shellViews(cmd).map(v => ({ ...v, ref: maskQuotedOperators(v.masked) }));
  const sessionBranch = () => (branch === null ? (branch = getCurrentBranch(cwd)) : branch);
  let resolved = null;
  const resolve = () => resolved || (resolved = resolveBranches(cmd, sessionBranch, cwd));
  for (const p of PATTERNS) {
    if (LEVELS[p.level] > threshold) continue;
    const view = (v) => (!p.segment ? v.text : REF_RULES.has(p.id) ? v.ref : v.masked);
    if (!views.some(v => p.regex.test(view(v)) || (p.plain && p.plain.test(v.masked)))) continue;
    if (PUSH_NAMES.has(p.id) && pushesIdToSideBranch(asTyped)) continue;
    if (p.flags && !views.some(v => p.flags.test(view(v)) || p.plainFlags.test(v.masked)) && plusIsPushOption(cmd)) continue;

    let heredoc = false;
    if (p.branchOnly) {
      if (!branch) branch = getCurrentBranch(cwd);
      if (!isProtectedBranch(branch)) continue;
      if (!writesCommit(p, views, branch)) continue;
      heredoc = p.sub === 'commit' && commitsOnNewBranch(asTyped);
      if (heredoc && !heredoc.onStdin) continue;
      // The session is on a protected branch, but every such call in the line
      // runs only after a switch to a branch that is not protected.
      const r = resolve();
      const mine = r.ops.filter(o => o.id === p.id);
      if (r.known && mine.length && mine.every(o => o.certain && !isProtectedBranch(o.branch))) continue;
      // A pull judged by the branch it reaches (git switch master && git pull
      // origin master): the line was read with certainty, every mention of pull
      // is a plain git pull the reader judged, and none merges there.
      if (p.sub === 'pull' && r.known && !mine.length && r.pulls && r.pulls === (cmd.match(/(?<![\w-])pull(?![\w-])/g) || []).length) continue;
      const there = p.sub === 'commit' && PROTECTED_BRANCHES.includes(branch) && verdictInFolder(asTyped, safetyLevel, cwd);
      if (there && there.blocked) return there;
      if (there) continue;
    }

    const reason = p.reason.replace('{branch}', branch || '');
    const hint = heredoc && !checkLine(heredoc.onStdin, branch, safetyLevel, cwd).blocked
      ? `. The same commit works with ${heredoc.flag.replace(/m$/, 'F')} - <<'EOF' in place of ${heredoc.flag} and its value; keep the other options` : '';
    return { blocked: true, pattern: p, reason: reason + hint };
  }

  if (LEVELS.high <= threshold) {
    const hit = resolve().ops.find(o => !o.free && isProtectedBranch(o.branch));
    if (hit) {
      const p = PATTERNS.find(x => x.id === hit.id);
      return { blocked: true, pattern: p, reason: p.reason.replace('{branch}', hit.branch) };
    }
  }

  return { blocked: false };
}

// A check that throws must not read as an allow, so the call is denied.
// HOOK_FAIL_OPEN=true restores the old allow-on-error behaviour.
function guardError(e) {
  if (process.env.HOOK_FAIL_OPEN === 'true') return '{}';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🚨 [guard-error] git-safety could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
    },
  });
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
    const { tool_name, tool_input, session_id, cwd, permission_mode } = data;
    if (tool_name !== 'Bash') return console.log('{}');

    const cmd = tool_input?.command || '';
    const result = checkCommand(cmd, null, SAFETY_LEVEL, cwd);

    if (result.blocked) {
      const p = result.pattern;
      log({ level: 'BLOCKED', id: p.id, priority: p.level, cmd, session_id, cwd, permission_mode });
      return console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `${EMOJIS[p.level]} [${p.id}] ${result.reason}`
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
  module.exports = { PATTERNS, PROTECTED_BRANCHES, LEVELS, SAFETY_LEVEL, checkCommand, shellViews, otherReadings };
}
