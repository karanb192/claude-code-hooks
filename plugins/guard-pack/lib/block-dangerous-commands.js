#!/usr/bin/env node
/**
 * Block Dangerous Commands - PreToolUse Hook for Bash
 * Blocks dangerous patterns before execution. Logs to: ~/.claude/hooks-logs/
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default: 'high')
 *   critical - Only catastrophic: rm -rf ~, dd to disk, fork bombs
 *   high     - + risky: force push main, secrets exposure, git reset --hard
 *   strict   - + cautionary: any force push, sudo rm, docker prune
 * Override via HOOK_SAFETY_LEVEL in the hook command; invalid values fall
 * back to the default (don't edit this file: plugin updates overwrite it).
 *
 * Ask mode (opt-in, per level): set HOOK_ASK_CRITICAL / HOOK_ASK_HIGH /
 * HOOK_ASK_STRICT to the literal string "true" in the hook command to have
 * that level prompt the user ("ask") instead of blocking outright ("deny").
 * e.g. "command": "HOOK_ASK_STRICT=true node /path/to/block-dangerous-commands.js"
 *
 * Install as a plugin (recommended):
 *   /plugin install block-dangerous-commands@claude-code-hooks
 * This auto-wires the PreToolUse hook on Bash; configure via the env vars above.
 *
 * Or wire it up the classic way (copy the script, then in .claude/settings.json):
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Bash",
 *       "hooks": [{ "type": "command", "command": "node /path/to/block-dangerous-commands.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');

// Safety level, env-overridable via HOOK_SAFETY_LEVEL. Invalid or unset values
// fall back to the default.
const DEFAULT_SAFETY_LEVEL = 'high';
const SAFETY_LEVEL = ['critical', 'high', 'strict'].includes(process.env.HOOK_SAFETY_LEVEL)
  ? process.env.HOOK_SAFETY_LEVEL
  : DEFAULT_SAFETY_LEVEL;

// Ask mode per level: if true, prompts the user instead of blocking outright.
// When ask=true, the hook returns decision "ask" so Claude Code shows the
// reason and lets the user decide. When ask=false (default), the hook denies.
// Env overrides: HOOK_ASK_CRITICAL, HOOK_ASK_HIGH, HOOK_ASK_STRICT
const envBool = (key, fallback) => key in process.env ? process.env[key] === 'true' : fallback;
const ASK = {
  critical: envBool('HOOK_ASK_CRITICAL', false),
  high:     envBool('HOOK_ASK_HIGH', false),
  strict:   envBool('HOOK_ASK_STRICT', false),
};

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
// The alternatives never match the same text, so a long option run stays linear.
// A value may mix quoted and plain parts (core.editor="code --wait") and
// escaped spaces (my\ repo).
const GIT_VAL = '(?:[^\\s"\'\\\\]|\\\\[\\s\\S]|"[^"]*"|\'[^\']*\')+';
const GIT_LONG_VAL = '(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env)';
const GIT = '\\bgit(?:\\s+(?:-[Cc]\\s*' + GIT_VAL + '|--' + GIT_LONG_VAL + '(?:=|\\s+)' + GIT_VAL + '|--(?!' + GIT_LONG_VAL + '\\b)[\\w-]+(?:=\\S+)?|-(?![Cc])[A-Za-z]))*\\s+';
const MAIN_REF = '(?:[\\s:"\']|refs\\/heads\\/)(?:main|master)(?=$|[\\s;&|)<>"\'])';
// A shell word, not the "sh" in a *.sh file name; optional path (/bin/bash).
// It starts only at the start of a word, so a long run of path characters is
// scanned once, not once per position.
const SHELL = '(?<![^\\s|;&()<>"\'`$])(?:[^\\s|;&()<>"\'`$]*\\/)?(?:ba|z|da|k)?sh(?![\\w.-])';
const FETCH = '(?:[^\\s|;&(]*\\/)?(?:curl|wget)\\b';
const FETCH_NAME = /(?:curl|wget)\b/;
// Shell options before -c or a script argument; never a word with c in it, so
// a run of them stays linear before the -c check.
const SHELL_FLAGS = '(?:\\s+[-+][abd-zA-Z]+)*';
const SUBST = '(?:\\$\\(|`)\\s*';
// docker with global options before the subcommand (docker --context prod volume rm).
// An option that takes a value never matches the plain-flag branch, so a long
// option run stays linear. A value is one shell word: quoted parts and escapes
// are part of it (--config "/my dir"), a short option may carry it attached
// (-Htcp://h), and any long option may carry =value (--debug=true). A double
// quoted part may hold escaped quotes ("/my \"x dir"), and a quote that never
// closes runs to the next space, as a plain word does. In a short cluster the
// first option that takes a value takes the rest of the word (-papp) or, at the
// end of the cluster, the next word (-Dc prod).
const SHELL_WORD = '(?:[^\\s"\'\\\\]|\\\\[\\s\\S]|"(?:[^"\\\\]|\\\\[\\s\\S])*"|\'[^\']*\'|"(?![^"]*")\\S*|\'(?![^\']*\')\\S*)+';
const DOCKER_VALUE = '(?:-[cHl]|--(?:context|host|config|log-level|tlscacert|tlscert|tlskey))';
const DOCKER = '\\bdocker(?:\\s+(?:--(?:context|host|config|log-level|tlscacert|tlscert|tlskey)(?:=|\\s+)' + SHELL_WORD + '|-[A-GI-Za-bd-km-z]*[cHl](?:=|\\s+)' + SHELL_WORD + '|--(?!(?:context|host|config|log-level|tlscacert|tlscert|tlskey)(?:[=\\s]|$))[\\w-]+(?:=' + SHELL_WORD + ')?|-(?![A-GI-Za-bd-km-z]*[cHl](?:[=\\s]|$))[A-Za-z](?:' + SHELL_WORD + ')?))*\\s+';
// docker compose with its own options before the subcommand, so down is the
// subcommand and not a service name (docker compose run down ls -v). docker's
// own global options may come before compose (docker --context prod compose).
const COMPOSE_VALUE = '(?:file|project-name|project-directory|env-file|profile|ansi|progress|parallel|context|host|log-level|tlscacert|tlscert|tlskey)';
const COMPOSE = '(?:\\bdocker-compose|' + DOCKER + 'compose)(?:\\s+(?:--' + COMPOSE_VALUE + '(?:=|\\s+)' + SHELL_WORD + '|-[A-GI-Za-bd-eg-oq-z]*[fpcH](?:=|\\s+)' + SHELL_WORD + '|--(?!' + COMPOSE_VALUE + '(?:[=\\s]|$))[\\w-]+(?:=' + SHELL_WORD + ')?|-(?![A-GI-Za-bd-eg-oq-z]*[fpcH](?:[=\\s]|$))[A-Za-z](?:' + SHELL_WORD + ')?))*\\s+';
// The same fragments without short clusters that take a value, and with each
// value read as a plain run of non-spaces: docker-vol-rm matches any of the three
// readings, so a line an earlier reading refused stays refused.
const DOCKER_FLAT = '\\bdocker(?:\\s+(?:' + DOCKER_VALUE + '(?:=|\\s+)' + SHELL_WORD + '|--(?!(?:context|host|config|log-level|tlscacert|tlscert|tlskey)(?:[=\\s]|$))[\\w-]+(?:=' + SHELL_WORD + ')?|-(?![cHl](?:[=\\s]|$))[A-Za-z](?:' + SHELL_WORD + ')?))*\\s+';
const COMPOSE_FLAT = '(?:\\bdocker-compose|' + DOCKER_FLAT + 'compose)(?:\\s+(?:(?:-[fpcH]|--' + COMPOSE_VALUE + ')(?:=|\\s+)' + SHELL_WORD + '|--(?!' + COMPOSE_VALUE + '(?:[=\\s]|$))[\\w-]+(?:=' + SHELL_WORD + ')?|-(?![fpcH](?:[=\\s]|$))[A-Za-z](?:' + SHELL_WORD + ')?))*\\s+';
// The same fragments with each value read as a plain run of non-spaces, kept
// beside the shell-word reading so a line either one refuses stays refused.
const DOCKER_PLAIN = '\\bdocker(?:\\s+(?:' + DOCKER_VALUE + '(?:=|\\s+)\\S+|--(?!(?:context|host|config|log-level|tlscacert|tlscert|tlskey)(?:[=\\s]|$))[\\w-]+|-(?![cHl](?:[=\\s]|$))[A-Za-z][\\w-]*))*\\s+';
const COMPOSE_PLAIN = '(?:\\bdocker-compose|' + DOCKER_PLAIN + 'compose)(?:\\s+(?:(?:-[fpcH]|--' + COMPOSE_VALUE + ')(?:=|\\s+)\\S+|--(?!' + COMPOSE_VALUE + '(?:[=\\s]|$))[\\w-]+(?:=\\S*)?|-(?![fpcH](?:[=\\s]|$))[A-Za-z]\\S*))*\\s+';
// docker volume rm|remove|prune, system prune --volumes, or compose down with -v.
const volumeRemoval = (docker, compose) => docker + '(?:volume\\s+(?:rm|remove|prune)\\b|system\\s+prune\\b[^;&|\\n]*\\s--volumes(?![\\w-]))|' + compose + 'down(?![\\w-])(?=[^;&|\\n]*\\s(?:-[A-Za-z]*v[A-Za-z]*|--volumes)(?![\\w-]))';
// chmod with its own options before the mode, so a file named 0777 is not the mode.
const CHMOD = '\\bchmod(?:\\s+(?:-[RfvchHLP]+|--(?:recursive|verbose|changes|silent|quiet|dereference|no-dereference|preserve-root|no-preserve-root)?)(?=\\s))*\\s+';
// -f alone or in a short-flag cluster (-fu, -uf, -vf). -o takes the rest of
// its word as a value, so an f after it is not a flag.
// Whole disks and partitions, including SD cards and by-id or mapper links.
const DISK = '\\/dev\\/(?:sd[a-z]|nvme|hd[a-z]|x?vd[a-z]|r?disk\\d|mmcblk\\d|disk\\/|mapper\\/)';
const FORCE_FLAG = '\\s["\']?(?:--force|-[A-Za-np-z0-9]*f[A-Za-z0-9]*)["\']?(?=\\s|$|[;&|)<>"\'])';

const SUBST_SH = new RuleRegExp('(?:' + SHELL + SHELL_FLAGS + '|(?<![\\w.\\/-])source|(?:^|[;&|(]\\s*)\\.)\\s+(?:<\\s*)?<\\(\\s*' + FETCH + '|' + SHELL + SHELL_FLAGS + '\\s+<<<\\s*["\']?' + SUBST + FETCH + '|(?:' + SHELL + SHELL_FLAGS + '\\s+-[A-Za-z]*c[A-Za-z]*|(?<![\\w.\\/-])eval)\\s+["\']?' + SUBST + FETCH);

const PATTERNS = [
  // CRITICAL - Catastrophic, unrecoverable
  // A trailing /. or /.. (~/., /Users/alice/..) still names the home directory or above;
  // a /* (~/*) or a doubled slash (~//) still deletes everything in it, and a dot glob
  // made only of wildcards (~/.*, ~/.???*, ~/.[!.]*) deletes its hidden entries.
  { level: 'critical', id: 'rm-home',          regex: /\brm\s+(?:-.+\s|(?:[^\s;&|#][^\s;&|]*[ \t]+)+)?["']?~(\/(\.{1,2}|\*+|\.(?:\?|\*|\[(?:\[:[a-z]+:\]|[^\]\s\/])*\])+)?)*["']?(\s|$|[;&|)<>])/,             reason: 'rm targeting home directory' },
  { level: 'critical', id: 'rm-home-var',      regex: /\brm\s+(?:-.+\s|(?:[^\s;&|#][^\s;&|]*[ \t]+)+)?["']?\$(HOME|\{HOME\})(\/(\.{1,2}|\*+|\.(?:\?|\*|\[(?:\[:[a-z]+:\]|[^\]\s\/])*\])+)?)*["']?(\s|$|[;&|)<>])/, reason: 'rm targeting $HOME' },
  { level: 'critical', id: 'rm-home-trailing', regex: /\brm\s.*\s["']?(~|\$(HOME|\{HOME\}))(\/(\.{1,2}|\*+|\.(?:\?|\*|\[(?:\[:[a-z]+:\]|[^\]\s\/])*\])+)?)*["']?(\s*$|[;&|)<>])/, reason: 'rm with trailing ~/ or $HOME' },
  { level: 'critical', id: 'rm-home-abs',      regex: /\brm\s+(?:-.+\s|(?:[^\s;&|#][^\s;&|]*[ \t]+)+)?["']?\/(home|Users)(\/[^\/\s"';&|]+)?(\/(\.{1,2}|\*+|\.(?:\?|\*|\[(?:\[:[a-z]+:\]|[^\]\s\/])*\])+)?)*["']?(\s|$|[;&|)<>])/, reason: 'rm targeting a home directory by absolute path' },
  { level: 'critical', id: 'rm-root',          regex: /\brm\s+(?:-.+\s)?\/+(\*|\s|$|[;&|)<>])/,                               reason: 'rm targeting root filesystem' },
  { level: 'critical', id: 'rm-system',        regex: /\brm\s+(?:-.+\s)?\/(etc|usr|var|bin|sbin|lib|boot|dev|proc|sys)(\/|\s|$|[;&|)<>])/, reason: 'rm targeting system directory' },
  // Only a glob that matches every name: stars with at most one ? (*, **, ?*, *?). ??* skips one-letter names.
  // A dot glob made only of wildcards (.*, .??*, .???*, .[!.]*) matches every hidden entry,
  // or nearly every one, and with a trailing / every hidden directory; one with a literal
  // character after the dot (.*.swp, .cache*) does not. The home rules and this one read a target after
  // other operands in the same command, with or without flags (rm a b .*). Those
  // operands are whole words that do not start a comment (#), so a long run of
  // spaces after rm is read once. Any run of ./ before the glob is the cwd too (././.*).
  { level: 'critical', id: 'rm-cwd',           regex: /\brm\s+(?:-.+\s|(?:[^\s;&|#][^\s;&|]*[ \t]+)+)?((?:\.\/+)*\.\/?|(?:\.\/+)*(?:\*+(?:\?\**)?|\?\*+|\.(?:\?|\*|\[(?:\[:[a-z]+:\]|[^\]\s\/])*\])+\/?))(\s|$|[;&|)<>])/,          reason: 'rm deleting current directory contents' },
  { level: 'critical', id: 'rm-parent',        regex: /\brm\s+(?:-.+\s)?["']?([^\s"';&|]*\/)?\.\.(\/\.{1,2})*\/?(\*)?["']?(\s|$|[;&|)<>])/, reason: 'rm of a path ending in .. deletes a parent directory' },
  { level: 'critical', id: 'dd-disk',          regex: new RegExp('\\bdd\\b.+of=' + DISK),                                                     reason: 'dd writing to disk device' },
  { level: 'critical', id: 'mkfs',             regex: new RegExp('\\bmkfs(?:\\.\\w+)?\\b(?:[^;&|\\n<>]|[<>]&?|&>)*\\s' + DISK), confirm: mkfsWrites,          reason: 'mkfs formatting disk' },
  // A function of any name that pipes itself into itself in the background. The regex finds a
  // function; forkBomb reads its body.
  { level: 'critical', id: 'fork-bomb',        regex: /\(\)\s*\{/, confirm: (t) => forkBomb(t), reason: 'fork bomb detected' },

  // HIGH - Significant risk, data loss, security
  // The regex finds a fetch; fetchThenPipe finds a pipe after it on the same
  // line, then pipesToShell walks the stages for a shell and pipesToInterpreter
  // for an interpreter. A path before curl never changes whether a line
  // matches, so the rule starts at the name and stays linear.
  { level: 'high', id: 'curl-pipe-sh',   regex: FETCH_NAME, confirm: (t, line) => fetchThenPipe(t) && (pipesToShell(t) || pipesToInterpreter(t) || pipesToInterpreter(line)), reason: 'piping URL to shell (RCE risk)' },
  // Shell flags may come first (bash -x <(curl ...), bash -lc "$(curl ...)"); the
  // download may arrive as a file, on stdin (< <(...), <<< "$(...)") or as -c
  // text, in $(...) or backticks.
  // The words are also read with the shell reader (downloadRunsAsCode), so a quoted or
  // escaped program or downloader name ("bash" <(curl ...), \\bash <(cu''rl ...)) is the same
  // program; the rule's prefilter is any substitution.
  { level: 'high', id: 'curl-subst-sh',  regex: /\$\(|`|<\(/, confirm: (t) => SUBST_SH.test(t) || downloadRunsAsCode(t), reason: 'running a downloaded script through process or command substitution (RCE risk)' },
  // Flag and branch in either order, within one command segment; +main is a force refspec.
  // A bare --force-with-lease never matches the (?=\s|...) after --force, so it needs no exception.
  { level: 'high', id: 'git-force-main', segment: true, regex: new RegExp(GIT + 'push\\b(?=[^;&|\\n]*' + FORCE_FLAG + ')(?=[^;&|\\n]*' + MAIN_REF + ')|' + GIT + 'push\\b[^;&|\\n]*\\s["\']?\\+(?:[^\\s:]*:)?(?:refs\\/heads\\/)?(?:main|master)(?=$|[\\s;&|)<>"\'])'), reason: 'force push to main/master' },
  { level: 'high', id: 'git-reset-hard', regex: new RegExp(GIT + 'reset\\b[^;&|\\n]*\\s--h(?:a(?:rd?)?)?(?![\\w-])'),     reason: 'git reset --hard loses uncommitted work' },
  { level: 'high', id: 'git-clean-f',    regex: new RegExp(GIT + 'clean\\s+(-\\w*f|-f)|' + GIT + 'clean\\b(?:[^;&|\\n<>]|[<>]&?|&>)*\\s["\']?(?:--f(?:o(?:r(?:ce?)?)?)?(?![\\w-])|-[A-Za-df-z]*f)'), confirm: (t, line, typed) => cleanForces(t) && !cleansAreDryRuns(typed), reason: 'git clean -f deletes untracked files' },
  // 777 with a leading 0 or a special bit (0777, 1777), or rwx for everyone spelled symbolically (a+rwx), as the mode.
  { level: 'high', id: 'chmod-777',      regex: new RegExp('\\bchmod\\b.+\\b777\\b|' + CHMOD + '["\']?(?:0*[1-7]?777|(?:a|ugo|uog|gou|guo|ogu|oug)[+=](?=[rwxXst]*r)(?=[rwxXst]*w)(?=[rwxXst]*x)[rwxXst]+)["\']?(?=\\s|$|[;&|)<>])'), confirm: (t, line, typed) => !chmodSparesAll(typed), reason: 'chmod 777 is a security risk' },
  // docker volume rm|remove|prune after global options, compose down -v, system prune --volumes.
  { level: 'high', id: 'docker-vol-rm',  regex: new RegExp(volumeRemoval(DOCKER, COMPOSE) + '|' + volumeRemoval(DOCKER_FLAT, COMPOSE_FLAT) + '|' + volumeRemoval(DOCKER_PLAIN, COMPOSE_PLAIN)), reason: 'docker volume deletion loses data' },

  // STRICT - Cautionary, context-dependent
  // A +ref refspec force-pushes that ref like --force does; pushForces reads
  // the push options so the value of -o or --push-option (-o +build) is not a refspec.
  { level: 'strict', id: 'git-force-any',    segment: true, regex: new RegExp(GIT + 'push\\b(?=[^;&|\\n]*' + FORCE_FLAG + ')|' + GIT + 'push\\b[^;&|\\n]*\\s["\']?\\+[^\\s;&|]'), confirm: (t) => pushForces(t), reason: 'force push (use --force-with-lease)' },
  { level: 'strict', id: 'git-checkout-dot', regex: new RegExp(GIT + 'checkout\\s+\\.'),                                     reason: 'git checkout . discards changes' },
  { level: 'strict', id: 'sudo-rm',          regex: /\bsudo\s+rm\b|\bsudo\b(?:[^;&|\n<>]|[<>]&?|&>)*\brm\b/, confirm: (t) => /\bsudo\s+rm\b/.test(t) || sudoRunsRm(t), reason: 'sudo rm has elevated privileges' },
  { level: 'strict', id: 'docker-prune',     regex: /\bdocker\s+(system|image|container|builder|buildx|network)\s+prune/,      reason: 'docker prune removes unused images, containers, networks or build cache' },
  { level: 'strict', id: 'crontab-r',        regex: /\bcrontab\s+-r/,                                                      reason: 'removes all cron jobs' },
];

// Whether a function on the line calls itself as name | name &. Quoted text and comments in the body are
// skipped whole, so a message or a note that spells the name (echo ' build | build &') is not a call. The
// classic :(){ ... } spelling is refused wherever the call stands after it.
const FORK_START = /(?<![^\s;&|({])([^\s;&|(){}<>]+)\s*\(\)\s*\{/g;
const FORK_CALL = /(?<![^\s;&|{])([^\s;&|(){}<>]+)\s*\|\s*\1\s*&/g;
const FORK_CLASSIC = new RuleRegExp(/:\(\)\s*\{.*:\s*\|\s*:.*&/);
function forkBomb(text) {
  if (FORK_CLASSIC.test(text)) return true;
  const calls = new Map();
  for (const m of text.matchAll(FORK_CALL)) calls.set(m.index, m[1]);
  if (!calls.size) return false;
  // The names of the functions whose body is read on from a place. Two bodies that come to one place are
  // read as one from there, so each place is read once.
  const reading = new Map();
  const goOn = (at, names) => {
    const there = reading.get(at);
    if (!there) { reading.set(at, names); return; }
    const [few, many] = names.size < there.size ? [names, there] : [there, names];
    for (const name of few) many.add(name);
    reading.set(at, many);
  };
  for (const m of text.matchAll(FORK_START)) goOn(m.index + m[0].length, new Set([m[1]]));
  const ends = { quote: nextOf(text, "'"), line: nextOf(text, '\n') };
  for (let at = 0; at < text.length; at++) {
    const names = reading.get(at);
    if (!names) continue;
    if (names.has(calls.get(at))) return true;
    const next = afterBodyPart(text, at, ends);
    if (next > 0) goOn(next, names);
  }
  return false;
}

// The next place of a character, or the length of the text, asked for places that only go up. Many places
// can share one answer, so it is looked for once.
function nextOf(text, ch) {
  let found = -1;
  return (at) => {
    if (found < at) { found = text.indexOf(ch, at); if (found < 0) found = text.length; }
    return found;
  };
}

// Where the body of a function goes on after the character, quoted text or comment at this place, or -1.
function afterBodyPart(text, at, ends) {
  const ch = text[at];
  if (ch === '{' || ch === '}') return -1;
  if (ch === '\\') return at + 1 < text.length ? at + 2 : -1;
  if (ch === "'") { const end = ends.quote(at + 1); return end < text.length ? end + 1 : -1; }
  if (ch === '"') {
    for (let i = at + 1; i < text.length; i++) if (text[i] === '\\') i++; else if (text[i] === '"') return i + 1;
    return -1;
  }
  if (ch === '#' && (at === 0 || /[\s;&|{(]/.test(text[at - 1]))) return ends.line(at);
  return at + 1;
}

// The glob forms of the rm rules (~/*, ?*) read a * or ? as a glob, but one
// that rm gets inside quotes or after a backslash is a literal character:
// rm -f '??*' and rm -rf "$HOME/*" each name one file. The rendered view drops
// quotes, so a line with such a character is judged twice: the glob forms on a
// copy with it blanked, and the forms without a glob on the views as read.
const HOME_GLOBS = '|\\*+|\\.(?:\\?|\\*|\\[(?:\\[:[a-z]+:\\]|[^\\]\\s\\/])*\\])+)';
for (const p of PATTERNS) {
  if (p.regex.source.includes(HOME_GLOBS)) p.plain = new RegExp(p.regex.source.replace(HOME_GLOBS, ')'), p.regex.flags);
}
PATTERNS.find((p) => p.id === 'rm-cwd').plain = /\brm\s+(?:-.+\s)?(\.\/?|\*|\.\/\*)(\s|$|[;&|)<>])/;

// A ) < or > after a target is an operator only outside quotes: rm -f '$HOME>bak'
// names one file, and so does rm -f "$b" when b holds that text. On a line with
// quotes or escapes every view reads the target as ending only at a space,
// ; & | or the end; the rendered view of that line sets every real operator
// apart with spaces, so a quoted target before a real ) or > is still caught.
for (const p of PATTERNS) {
  if (!/^(?:rm-|git-force-)/.test(p.id)) continue;
  if (p.regex.source.includes(')<>')) p.quoted = new RegExp(p.regex.source.split(')<>').join(''), p.regex.flags);
  if (p.plain && p.plain.source.includes(')<>')) p.plainQuoted = new RegExp(p.plain.source.split(')<>').join(''), p.plain.flags);
}

// A name that a rule starts from can stand on a line many times. The regex of the rules left out only
// looks for a word, and code does the rest.
for (const p of PATTERNS) {
  if (['fork-bomb', 'curl-pipe-sh', 'curl-subst-sh'].includes(p.id)) continue;
  for (const key of ['regex', 'plain', 'quoted', 'plainQuoted']) if (p[key]) p[key] = new RuleRegExp(p[key]);
}

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🚨', high: '⛔', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'block-dangerous-commands', ...data }) + '\n');
  } catch {}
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

// Shells that run a script read on stdin. Wider than SHELL_NAME in the shared
// reader, which only decides which -c programs it reads.
const PIPE_SHELL = /^(?:ba|z|da|k|mk|a|c|tc|fi|y)?sh$/;

// Wrappers that run the next command, with the short and long flags that take
// a value. Walking words instead of matching one regex keeps this linear and
// lets any depth of wrappers (sudo env FOO=1 nice -n 5 bash) reach the shell.
const WRAPPERS = {
  sudo: ['ugCDhprtUT', ['user', 'group', 'chdir', 'prompt', 'close-from', 'role', 'type', 'other-user', 'host', 'command-timeout']],
  doas: ['uC', []],
  env: ['uCS', ['unset', 'chdir', 'split-string']],
  command: ['', []],
  exec: ['a', []],
  nohup: ['', []],
  nice: ['n', ['adjustment']],
  time: ['', []],
  timeout: ['sk', ['signal', 'kill-after']],
  stdbuf: ['ioe', ['input', 'output', 'error']],
  setsid: ['', []],
  unbuffer: ['', []],
  busybox: ['', []],
};
// Shell words with quotes removed: "type your password" is one word.
function shellWords(text) {
  const words = [];
  let word = null;
  let q = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!q && /\s/.test(ch)) { if (word !== null) words.push(word); word = null; continue; }
    if (word === null) word = '';
    if (ch === '\\' && q !== "'" && i + 1 < text.length) { word += text[++i]; continue; }
    if (q) { if (ch === q) q = ''; else word += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    word += ch;
  }
  if (word !== null) words.push(word);
  return words;
}

// The first command of a pipe stage ends at an unquoted separator or redirect.
function firstCommand(stage) {
  let q = '';
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (ch === '\\' && q !== "'") { i++; continue; }
    if (q) { if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (/[<>]/.test(ch)) return stage.slice(0, i).replace(/(^|\s)\d+$/, '$1');
    else if (/[;&()\n]/.test(ch)) return stage.slice(0, i);
  }
  return stage;
}

const COMPOUND = /^(?:[({!]|(?:if|while|until|for|select|case)(?=\s|$))/;

// The commands of one pipe stage that read the pipe: the first one, or every
// command of a compound stage ({ ...; }, ( ... ), if, while) up to the close
// that ends it. A command after that close (curl x | (cat) && bash y) runs
// after the pipeline and does not read it. Each opener waits for its own
// closer ({ if ...; fi; bash; } still reads the pipe at bash), and in a case
// body ) ends a pattern. A closer that matches nothing leaves the stage open
// to its end, so every later command still counts.
const OPENERS_OF = { '}': ['{'], fi: ['if'], done: ['while', 'until', 'for', 'select'], esac: ['case'] };
const STAGE_OPENER = /^(?:\{|if|while|until|for|select|case)$/;
const STAGE_PREFIX = /^(?:then|do|else|elif|!|time)$/;
function stageCommands(stage) {
  const head = stage.replace(/^[\s&]+/, '');
  if (!COMPOUND.test(head)) return [firstCommand(head)];
  const out = [];
  const open = [];
  let lost = false;
  let q = '';
  let start = 0;
  for (let i = 0; i <= head.length; i++) {
    const ch = head[i];
    if (i < head.length) {
      if (ch === '\\' && q !== "'") { i++; continue; }
      if (q) { if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (!/[;&()\n]/.test(ch)) continue;
    }
    const segment = head.slice(start, i);
    for (const word of segment.trim().split(/\s+/)) {
      if (STAGE_OPENER.test(word)) open.push(word);
      else if (Object.prototype.hasOwnProperty.call(OPENERS_OF, word)) {
        if (OPENERS_OF[word].includes(open[open.length - 1])) open.pop();
        else lost = true;
      } else if (!STAGE_PREFIX.test(word)) break;
    }
    out.push(firstCommand(segment));
    if (ch === '(') open.push('(');
    else if (ch === ')' && open[open.length - 1] !== 'case') {
      if (open[open.length - 1] === '(') open.pop();
      else lost = true;
    }
    start = i + 1;
    if (!open.length && !lost) break;
  }
  return out;
}

// Interpreters that run a program read on stdin when they get no script and
// no code option (python3, perl, node, curl ... | python3 -). Per interpreter:
// short options that carry the program (code), ones that only print or check
// and exit (exit; perl -c is not one, since it runs BEGIN blocks), ones that
// take a value in the rest of their word or the next word (value), ones that
// take only the rest of their word (attached), and long options of each kind.
// node's long options that take a separate value (node --max-http-header-size 16384 app.js).
const NODE_VALUE = ['require', 'import', 'loader', 'experimental-loader', 'input-type', 'conditions', 'env-file', 'env-file-if-exists', 'title',
  'max-http-header-size', 'max-old-space-size', 'max-semi-space-size', 'stack-size', 'stack-trace-limit', 'inspect-port', 'debug-port',
  'icu-data-dir', 'openssl-config', 'tls-cipher-list', 'tls-keylog', 'diagnostic-dir', 'report-dir', 'report-directory',
  'report-filename', 'report-signal', 'heapsnapshot-signal', 'heapsnapshot-near-heap-limit', 'secure-heap', 'secure-heap-min',
  'unhandled-rejections', 'dns-result-order', 'disable-proto', 'disable-warning', 'redirect-warnings', 'trace-event-categories',
  'trace-event-file-pattern', 'cpu-prof-dir', 'cpu-prof-name', 'cpu-prof-interval', 'heap-prof-dir', 'heap-prof-name', 'heap-prof-interval',
  'policy-integrity', 'experimental-policy', 'experimental-sea-config', 'experimental-default-type', 'watch-path', 'test-name-pattern',
  'test-skip-pattern', 'test-reporter', 'test-reporter-destination', 'test-shard', 'test-timeout', 'test-concurrency',
  'test-coverage-include', 'test-coverage-exclude', 'test-coverage-branches', 'test-coverage-functions', 'test-coverage-lines',
  'snapshot-blob', 'localstorage-file', 'use-largepages', 'network-family-autoselection-attempt-timeout', 'experimental-config-file'];
const INTERPRETERS = [
  [/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/, { code: 'cm', exit: 'hV', value: 'WX', attached: '', longCode: ['help', 'help-all', 'help-env', 'help-xoptions', 'version'], longValue: ['check-hash-based-pycs'] }],
  [/^(?:node|nodejs)$/, { code: 'ep', exit: 'hvc', value: 'rC', attached: '', longCode: ['eval', 'print', 'run', 'help', 'version', 'check', 'v8-options'], longValue: NODE_VALUE }],
  [/^perl(?:\d+(?:\.\d+)*)?$/, { code: 'eE', exit: 'hvV', value: 'I', attached: 'MmxlC0idD', longCode: ['help', 'version'], longValue: [] }],
  [/^ruby(?:\d+(?:\.\d+)*)?$/, { code: 'e', exit: 'hvc', value: 'rICE', attached: 'xF0KTW', longCode: ['help', 'version'], longValue: [] }],
  [/^irb$/, { code: '', exit: 'v', value: 'rI', attached: '', longCode: ['help', 'version'], longValue: [] }],
  [/^php(?:\d+(?:\.\d+)*)?(?:-cli)?$/, { code: 'rRBEFf', exit: 'hvilms', value: 'cdzt', attached: '', longCode: ['help', 'version'], longValue: [] }],
  [/^(?:lua(?:\d+(?:\.\d+)*)?|luajit)$/, { code: 'e', exit: 'v', value: 'lj', attached: 'O', longCode: [], longValue: [] }],
  [/^tclsh(?:\d+(?:\.\d+)*)?$/, { code: '', exit: '', value: '', attached: '', longCode: [], longValue: [], word: ['-encoding'] }],
  [/^osascript$/, { code: 'e', exit: '', value: 'ls', attached: '', longCode: [], longValue: [] }],
];

// The interpreter's own words: true when it gets neither a script nor a code
// or exit option, or names stdin as its script (-, /dev/stdin, /dev/fd/0,
// /proc/self/fd/0).
const STDIN_NAME = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/[^/]+\/fd\/0)$/;
function readsCodeFromStdin(spec, words) {
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (STDIN_NAME.test(w)) return true;
    if (w === '--') return k + 1 >= words.length || STDIN_NAME.test(words[k + 1]);
    if ((spec.word || []).includes(w)) { k++; continue; }
    if (w.startsWith('--')) {
      const name = w.slice(2).split('=')[0];
      if (spec.longCode.includes(name)) return false;
      if (spec.longValue.includes(name) && !w.includes('=')) k++;
      continue;
    }
    if (w.startsWith('-')) {
      for (let j = 1; j < w.length; j++) {
        if (spec.code.includes(w[j]) || spec.exit.includes(w[j])) return false;
        if (spec.attached.includes(w[j])) break;
        if (spec.value.includes(w[j])) { if (j === w.length - 1) k++; break; }
      }
      continue;
    }
    return false;
  }
  return true;
}

// The program one pipe stage runs, past assignments, keywords and wrappers:
// { shell: true } for a shell, { interpreter, rest } for an interpreter and the
// words after it, or null.
function stageProgram(command) {
  // `bash; echo`, `bash>out`, `|& bash`, `(bash)`; a quoted `FOO="a;b"` does not end it.
  // Words sit on a stack (next word on top), so expanding env -S is O(words), not a splice.
  const stack = shellWords(command).reverse();
  const expand = (text) => { const more = shellWords(text); for (let k = more.length - 1; k >= 0; k--) stack.push(more[k]); };
  while (stack.length) {
    const word = stack.pop();
    // VAR=x sh -, { bash; }, if ...; then bash; fi. A for, select or case word list is not a command.
    if (/^(?:for|select|case)$/.test(word)) return null;
    if (KEYWORDS.has(word) || /^[A-Za-z_]\w*\+?=/.test(word)) continue;
    const name = word.slice(word.lastIndexOf('/') + 1);
    if (PIPE_SHELL.test(name)) return { shell: true };
    const interpreter = INTERPRETERS.find(([re]) => re.test(name));
    if (interpreter) return { interpreter: interpreter[1], rest: stack.slice().reverse() };
    const wrapper = Object.prototype.hasOwnProperty.call(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (!wrapper) return null;
    const [shortValue, longValue] = wrapper;
    while (stack.length) {
      const w = stack[stack.length - 1];
      if (w === '--') { stack.pop(); break; }
      if (name === 'env' && /^[A-Za-z_]\w*=/.test(w)) { stack.pop(); continue; }
      // env -S / --split-string splits its value into more env arguments, so
      // its words are walked like the rest: env -S PATH=1 bash runs bash.
      if (name === 'env' && (w === '-S' || w === '--split-string')) {
        stack.pop();
        if (stack.length) expand(stack.pop());
        continue;
      }
      if (name === 'env' && /^--split-string=|^-S./.test(w)) {
        stack.pop();
        expand(w.slice(w.startsWith('--') ? w.indexOf('=') + 1 : 2));
        continue;
      }
      if (name === 'timeout' && /^\d/.test(w)) { stack.pop(); break; }
      if (!w.startsWith('-') || w === '-') break;
      stack.pop();
      if (w.startsWith('--')) {
        if (!w.includes('=') && longValue.includes(w.slice(2))) stack.pop();
        continue;
      }
      // A value flag at the end of a cluster takes the next word; -uroot carries its own.
      const letters = w.slice(1);
      if ([...letters].findIndex(c => shortValue.includes(c)) === letters.length - 1) stack.pop();
    }
  }
  return null;
}

// A fetch with a | after it on the same line. Each line is scanned once.
function fetchThenPipe(cmd) {
  for (const line of cmd.split(/[\n\r\u2028\u2029]/)) {
    const m = FETCH_NAME.exec(line);
    if (m && line.indexOf('|', m.index + m[0].length) >= 0) return true;
  }
  return false;
}

// The pipe stages after the first fetch on the line, read as text.
function fetchStages(cmd) {
  const fetch = FETCH_NAME.exec(cmd);
  return fetch ? cmd.slice(fetch.index).split('|').slice(1).flatMap(stageCommands) : [];
}

function pipesToShell(cmd) {
  return fetchStages(cmd).some((command) => { const r = stageProgram(command); return !!(r && r.shell); });
}

const runsFromStdin = (r) => !!(r && r.interpreter && readsCodeFromStdin(r.interpreter, r.rest));

// Programs that only print or search the words they get, so curl among their
// arguments (printf curl, grep wget log) is a name, not a download.
const PRINTERS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'wc', 'ls', 'which', 'test', '[', 'true', 'false', 'man']);

// A curl or wget whose stdout is piped into an interpreter that reads its
// program from stdin. The line is read with the shell reader: the pipeline
// starts at a top-level command whose program is curl or wget and runs only
// through its own | stages, a stage whose stdin is a regular file
// (python3 < local.py) does not read the download, and a redirect between
// options and the script (python3 2>/dev/null x.py) is set apart. The line is
// walked as text instead, as before, when the reader is not sure of it, when a
// stage opens a compound command ((...), { }, if, while, until, for, select,
// case), or when curl or wget appears anywhere else: inside a group or a
// substitution, behind env -S or xargs, or after any program but a printer.
// The rule asks this of each view and of the line as typed, since a rendered
// view drops a redirect's descriptor number (3< reads as <).
const PIPE_OP = /^\|&?$/;
const FETCHER = /^(?:curl|wget)$/;
function pipesToInterpreter(src) {
  const read = readShell(src);
  const asText = () => fetchStages(src).some((command) => runsFromStdin(stageProgram(command)));
  if (!read.sure) return asText();
  const mention = /(?:curl|wget)\b/;
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const words = argv(c);
      if (!words.some((w) => mention.test(w.value) || mention.test(src.slice(w.start, w.end)))) continue;
      const p = programWord(words);
      const name = p && !p.dynamic ? base(p.value) : null;
      const producer = name && FETCHER.test(name) && f.kind === 'top' && !c.group;
      if (!producer && !(name && PRINTERS.has(name))) return asText();
    }
  }
  const stage = (c) => {
    if (c.words.some((w) => w.target && /^(?:<|<>)$/.test(w.target) && ['', '0'].includes(redirectFd(src, w)) && !w.dynamic && regularPath(w.value))) return false;
    return runsFromStdin(stageProgram(argv(c).map((w) => src.slice(w.start, w.end)).join(' ')));
  };
  const compound = (c) => { const w = c.words[0]; return !!w && (w.op === '(' || (!w.op && !w.spans.length && OPENERS.has(w.value))); };
  for (const { cmds } of read.frames) {
    // A download early in a pipeline has gone through every stage that a later one reaches.
    let readTo = 0;
    for (let i = 0; i < cmds.length; i++) {
      const p = programWord(argv(cmds[i]));
      if (!p || p.dynamic || !FETCHER.test(base(p.value)) || !PIPE_OP.test(cmds[i].op)) continue;
      for (let j = Math.max(i + 1, readTo); j < cmds.length && PIPE_OP.test(cmds[j - 1].op); j++) {
        if (compound(cmds[j])) return asText();
        if (stage(cmds[j])) return true;
        readTo = j + 1;
      }
    }
  }
  return false;
}

// mkfs writes unless the selected program is asked for a dry run: -n for the
// ext family (mkfs.ext4, or mkfs with -t ext4 or no type, which defaults to
// ext2) and -N for xfs. Each letter that takes a value ends its cluster, so the
// -n of mkfs.xfs (naming options) and of mkfs.fat (a volume label) is a value,
// not a dry run. A device right after mkfs is refused as it always was. The
// arguments come from the shell reader, which sets redirects and their targets
// apart (mkfs.ext4 2>/dev/null /dev/sdb1 still names the device). A line the
// reader is not sure of, or a mkfs it does not find as a command, is refused.
const MKFS_FIRST = /\bmkfs(\.\w+)?\s+\/dev\/(sd[a-z]|nvme|hd[a-z]|vd[a-z]|r?disk\d)/;
const MKFS_DRY = {
  ext: { dry: 'n', value: 'bdegilmorstCEGIJLMNORTUz' },
  xfs: { dry: 'N', value: 'bdilLmnprs' },
};
const DISK_WORD = new RegExp('^' + DISK);
const MKFS_NAME = /^mkfs(?:\.(\w+))?$/;
function mkfsWrites(cmd) {
  if (MKFS_FIRST.test(cmd)) return true;
  const read = readShell(cmd);
  if (!read.sure) return true;
  let found = 0;
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const all = argv(c);
      const at = all.findIndex((w) => MKFS_NAME.test(base(w.value)));
      if (at < 0) continue;
      found++;
      if (mkfsArgsWrite(MKFS_NAME.exec(base(all[at].value))[1], all.slice(at + 1).map((w) => w.value))) return true;
    }
  }
  return found < (cmd.match(/\bmkfs(?:\.\w+)?\b/g) || []).length;
}

function mkfsArgsWrite(suffix, words) {
  let type = suffix;
  if (!type) {
    const t = words.findIndex((w) => w === '-t' || w === '--type' || w.startsWith('--type='));
    type = t < 0 ? 'ext2' : words[t].startsWith('--type=') ? words[t].slice(7) : words[t + 1] || '';
  }
  const opts = /^ext[234]$/.test(type) ? MKFS_DRY.ext : type === 'xfs' ? MKFS_DRY.xfs : null;
  let dry = false;
  for (let k = 0; opts && k < words.length; k++) {
    const w = words[k];
    if (w === '--') break;
    if (!/^-[A-Za-z]/.test(w)) continue;
    for (let j = 1; j < w.length; j++) {
      if (w[j] === opts.dry) dry = true;
      if (opts.value.includes(w[j])) { if (j === w.length - 1) k++; break; }
    }
  }
  return !dry && words.some((w) => DISK_WORD.test(w));
}

// The program a command runs: past assignments, keywords and wrappers (sudo,
// env, nice ...) with their options and option values. A wrapper option this
// does not know ends the walk on a word that is not rm, which keeps the glob.
function programWord(words) {
  let k = commandIndex(words);
  while (k < words.length && !words[k].dynamic && Object.prototype.hasOwnProperty.call(WRAPPERS, base(words[k].value))) {
    const name = base(words[k].value);
    const [shortValue, longValue] = WRAPPERS[name];
    k++;
    while (k < words.length) {
      const w = words[k].value;
      if (w === '--') { k++; break; }
      if (name === 'env' && /^[A-Za-z_]\w*=/.test(w)) { k++; continue; }
      if (name === 'timeout' && /^\d/.test(w)) { k++; break; }
      if (!w.startsWith('-') || w === '-') break;
      k++;
      if (w.startsWith('--')) { if (!w.includes('=') && longValue.includes(w.slice(2))) k++; continue; }
      const letters = w.slice(1);
      if ([...letters].findIndex((c) => shortValue.includes(c)) === letters.length - 1) k++;
    }
  }
  return words[k];
}

const DOWNLOADER = /^(?:curl|wget)$/;
const SUBSTITUTION = /\$\(|`|<\(/;

// How a shell (or source, .) is run, reading its options once: -o, -O,
// --rcfile and --init-file take a value, a cluster with c makes the first
// operand the program text, one with s reads commands from stdin, and -- or -
// ends the options. The first operand is otherwise the script. rc holds the
// --rcfile and --init-file values, files the shell also runs as code.
function shellInvocation(words, from, shell) {
  let dashC = false;
  let dashS = false;
  const rc = new Set();
  let k = from + 1;
  for (; k < words.length; k++) {
    const w = words[k].value;
    if (w === '--' || w === '-') { k++; break; }
    if (!/^[-+]./.test(w)) break;
    if (!shell) continue;
    if (/^--(?:rcfile|init-file)$/.test(w)) { k++; if (words[k]) rc.add(words[k]); continue; }
    if (/^[-+][A-Za-z]+$/.test(w)) {
      if (w[0] === '-' && w.includes('c')) dashC = true;
      if (w[0] === '-' && w.includes('s')) dashS = true;
      if (/[oO]$/.test(w)) k++;
    }
  }
  const operand = k < words.length ? words[k] : null;
  return {
    code: dashC ? operand : null,
    script: !dashC && !dashS ? operand : null,
    readsStdin: !dashC && (dashS || !operand),
    rc,
  };
}

// The file descriptor a redirect right before this word acts on ('' is the
// default), read from the source text, since the reader keeps only the operator.
function redirectFd(src, word) {
  const m = /(\d*)(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<>|<&|<|>)\s*$/.exec(src.slice(Math.max(0, word.start - 64), word.start));
  return m ? m[1] : null;
}

// A literal path that names a regular file: not -, not under /dev or /proc
// (/dev/stdout, /dev/fd/1, /proc/self/fd/1), and not built from an expansion.
const regularPath = (v) => !!v && v !== '-' && !/^\/(?:dev|proc)\//.test(v) && !/[$`]/.test(v);

// stdout of this command goes to a regular file (> f, >> f, &> f). A copy of a
// descriptor (>&1, >&2), a device and an expansion do not count, so the
// download still counts as reaching the output.
function stdoutRedirected(src, cmd) {
  return cmd.words.some((w) => w.target && /^(?:>|>>|>\||&>|&>>)$/.test(w.target) && (w.target[0] === '&' || ['', '1'].includes(redirectFd(src, w))) && !w.dynamic && regularPath(w.value));
}

const CURL_SHORT_VALUE = 'AbcCdDeEFHKmPQrTuUwxXyYzt';
// Whether curl or wget writes the download to stdout. wget saves to a file
// unless -O names anything but a regular file. curl writes each URL to stdout
// unless an -o naming a regular file or an -O claims it; a word whose role is
// unclear counts as a URL, so the doubt falls on the side of stdout.
function downloadToStdout(name, values) {
  if (name === 'wget') {
    for (let k = 0; k < values.length; k++) {
      const w = values[k];
      if (w === '--') break;
      let v = null;
      if (w.startsWith('--output-document')) v = w.includes('=') ? w.slice(w.indexOf('=') + 1) : values[k + 1];
      else if (/^-[^-]/.test(w) && w.indexOf('O') > 0) v = w.indexOf('O') < w.length - 1 ? w.slice(w.indexOf('O') + 1) : values[k + 1];
      if (v !== null && !regularPath(v)) return true;
    }
    return false;
  }
  let urls = 0;
  let files = 0;
  for (let k = 0; k < values.length; k++) {
    const w = values[k];
    if (w === '--') { urls += values.length - k - 1; break; }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const opt = eq < 0 ? w.slice(2) : w.slice(2, eq);
      if (opt === 'config') return true;
      if (opt === 'remote-name-all') return false;
      if (opt === 'remote-name') files++;
      else if (opt === 'output') { const v = eq < 0 ? values[++k] : w.slice(eq + 1); if (regularPath(v)) files++; }
      else if (opt === 'url') { urls++; if (eq < 0) k++; }
      continue;
    }
    if (/^-./.test(w)) {
      for (let j = 1; j < w.length; j++) {
        if (w[j] === 'K') return true;
        if (w[j] === 'O') { files++; continue; }
        if (w[j] === 'o') { const v = j < w.length - 1 ? w.slice(j + 1) : values[++k]; if (regularPath(v)) files++; break; }
        if (CURL_SHORT_VALUE.includes(w[j])) { if (j === w.length - 1) k++; break; }
      }
      continue;
    }
    urls++;
  }
  return urls > files;
}

// A curl or wget whose output the command around it runs as code, in
// <(...), $(...) or backticks, directly or inside another substitution:
// - a shell, source or . given it as the script;
// - a shell given it on stdin (fd 0 of < <(...) or <<<) with no script and no -c;
// - a shell given it anywhere in its -c text, unquoted or in double quotes: the
//   outer shell expands it first, so the shell parses the downloaded text;
// - eval given it in any argument;
// - a shell given it as a startup file: --rcfile or --init-file, or BASH_ENV=
//   or ENV= on its command line.
// A substitution carries the download only when the downloader's stdout
// reaches its output (not with curl -o, wget without -O -, or > file).
// The text of a -c program or of eval is read again the same way, so a single
// quoted program that itself runs a download (bash -c 'eval "$(curl ...)"') is
// caught too, while one that only prints it (bash -c 'echo $(curl ...)') is not.
// The line is read with the shell reader, so quotes and escapes in a program
// or downloader name do not hide it, and the program is found past wrappers.
function downloadRunsAsCode(cmd, depth = 0) {
  const read = readShell(cmd);
  const emits = (c) => {
    const words = argv(c);
    const program = programWord(words);
    if (!program || program.dynamic || !DOWNLOADER.test(base(program.value))) return false;
    return downloadToStdout(base(program.value), words.slice(words.indexOf(program) + 1).map((w) => w.value)) && !stdoutRedirected(cmd, c);
  };
  // A frame is created before the frames inside it, so one pass from the last
  // frame to the first settles which ones carry a download.
  const redirected = new Map();
  const quiet = (c) => { if (!redirected.has(c)) redirected.set(c, stdoutRedirected(cmd, c)); return redirected.get(c); };
  const carries = new Set();
  for (let i = read.frames.length - 1; i >= 0; i--) {
    const f = read.frames[i];
    if (!carries.has(f) && f.cmds.some(emits)) carries.add(f);
    if (carries.has(f) && f.parent && !quiet(f.parent.cmd)) carries.add(f.parent.cmd.frame);
  }
  // Words right after a < operator (< <(...)): input, not arguments.
  const inputs = new Set();
  for (const f of read.frames) {
    for (const c of f.cmds) c.words.forEach((w, k) => { if (k > 0 && c.words[k - 1].op === '<') inputs.add(w); });
  }
  // Each command around a substitution is read once, however many it holds.
  const seen = new Map();
  const outerOf = (outer) => {
    if (seen.has(outer)) return seen.get(outer);
    const words = argv(outer).filter((w) => !inputs.has(w));
    const program = programWord(words);
    let info = null;
    if (program && !program.dynamic) {
      const name = base(program.value);
      const shell = PIPE_SHELL.test(name);
      const from = words.indexOf(program);
      const index = new Map(words.map((w, k) => [w, k]));
      info = { name, shell, from, index, run: shell || name === 'source' || name === '.' ? shellInvocation(words, from, shell) : null };
    }
    seen.set(outer, info);
    return info;
  };
  // <(...) as the value of BASH_ENV= or ENV= on a shell's command line: the
  // shell runs that file as code before anything else.
  // Per command, once: the words that are such a value, and whether the program
  // left after taking out every such pair is a shell.
  const startup = new Map();
  const startupFile = (outer, word) => {
    if (!startup.has(outer)) {
      const values = new Set();
      const pairs = new Set();
      outer.words.forEach((w, k) => {
        const prev = k > 0 ? outer.words[k - 1] : null;
        if (prev && !prev.op && /^(?:BASH_ENV|ENV)=$/.test(prev.value) && prev.end === w.start && w.parts.some((x) => x.frame && x.open === '<(')) {
          values.add(w);
          pairs.add(w).add(prev);
        }
      });
      const program = values.size ? programWord(argv(outer).filter((w) => !pairs.has(w) && !inputs.has(w))) : null;
      // Only an assignment before the program reaches its environment; one after it is an argument.
      for (const w of values) if (!program || w.start > program.start) values.delete(w);
      startup.set(outer, { values, shell: !!program && !program.dynamic && PIPE_SHELL.test(base(program.value)) });
    }
    const info = startup.get(outer);
    return info.shell && info.values.has(word);
  };
  const partsOfWord = new Map();
  const partOf = (word, f) => {
    if (!partsOfWord.has(word)) partsOfWord.set(word, new Map(word.parts.map((x) => [x.frame, x])));
    return partsOfWord.get(word).get(f);
  };
  for (const f of read.frames) {
    if ((f.kind !== 'proc' && f.kind !== 'subst') || !f.parent || !carries.has(f)) continue;
    const { cmd: outer, word } = f.parent;
    if (f.kind === 'proc' && startupFile(outer, word)) return true;
    const info = outerOf(outer);
    if (!info) continue;
    const { name, shell, from, index, run } = info;
    if (name === 'eval') { if ((index.has(word) ? index.get(word) : -1) > from) return true; continue; }
    if (!run) continue;
    const part = partOf(word, f);
    const stdinFd = ['', '0'].includes(redirectFd(cmd, word));
    if (part && part.open === '<(' && inputs.has(word)) { if (shell && run.readsStdin && stdinFd) return true; continue; }
    if (word.target === '<<<') { if (shell && run.readsStdin && stdinFd) return true; continue; }
    if (part && part.open === '<(' && (word === run.script || run.rc.has(word))) return true;
    if (shell && word === run.code) return true;
  }
  if (depth >= 3) return false;
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const words = argv(c);
      const program = programWord(words);
      if (!program || program.dynamic) continue;
      const name = base(program.value);
      const from = words.indexOf(program);
      let text = null;
      if (name === 'eval') text = words.slice(from + 1).map((w) => w.value).join(' ');
      else if (PIPE_SHELL.test(name)) { const code = shellInvocation(words, from, true).code; text = code && code.value; }
      if (text && SUBSTITUTION.test(text) && downloadRunsAsCode(text, depth + 1)) return true;
    }
  }
  return false;
}

// The line with each * ? [ or ] that an rm argument holds inside quotes or after a
// backslash replaced by _, for a command whose program is rm itself, so a file
// named sh or eval is just a name. A shell or eval that runs text (sh -c
// 'rm -rf ~/*'), an assigned value, which globs where it is expanded, and a
// $(...) inside double quotes, whose words are read on their own, keep theirs.
function quotedGlobsBlanked(cmd) {
  if (!/[*?[\]]/.test(cmd) || !/['"\\]/.test(cmd)) return cmd;
  const read = readShell(cmd);
  const at = [];
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const words = argv(c);
      const program = programWord(words);
      if (!program || program.dynamic || base(program.value) !== 'rm') continue;
      for (const w of words) {
        if (/^[A-Za-z_]\w*\+?=/.test(w.lead)) continue;
        const nested = w.parts.filter((p) => p.frame);
        let j = 0;
        for (const s of w.spans) {
          for (let i = s.start; i < s.end; i++) {
            while (j < nested.length && nested[j].to <= i) j++;
            if (j < nested.length && i >= nested[j].from) { i = nested[j].to - 1; continue; }
            if (cmd[i] === '*' || cmd[i] === '?' || cmd[i] === '[' || cmd[i] === ']') at.push(i);
          }
        }
      }
    }
  }
  if (!at.length) return cmd;
  const chars = cmd.split('');
  for (const i of at) chars[i] = '_';
  return chars.join('');
}

// sudo's own options (-n, -u root, --) and a path to rm still run rm, and sudo
// named by its path (/usr/bin/sudo) is still sudo. The words are read twice:
// as text up to the next separator, and with the shell reader, which sets a
// redirect and its target apart, so sudo 2>/dev/null rm x and
// sudo -n >/dev/null rm x still run rm. A line the reader is not sure of is refused.
// wordAt(k) gives the word at a place and the place after it, or null at the end. seen holds the places read
// for an earlier sudo that came to nothing, so many sudo on one line read each word once.
function sudoWordsRunRm(wordAt, k, seen) {
  const [shortValue, longValue] = WRAPPERS.sudo;
  const skip = () => { k = wordAt(k)?.next ?? k; };
  for (let at; !seen.has(k) && (at = wordAt(k)); ) {
    seen.add(k);
    const { word: w, next } = at;
    if (w === '--' || (!/^[A-Za-z_]\w*=/.test(w) && (!w.startsWith('-') || w === '-'))) {
      const program = w === '--' ? wordAt(next)?.word : w;
      return program !== undefined && base(program) === 'rm';
    }
    k = next;
    if (!w.startsWith('-')) continue;
    if (w.startsWith('--')) { if (!w.includes('=') && longValue.includes(w.slice(2))) skip(); continue; }
    const letters = w.slice(1);
    if ([...letters].findIndex(c => shortValue.includes(c)) === letters.length - 1) skip();
  }
  return false;
}

// The word of a text that starts at or after a place, as shellWords reads it, and the place after it, or
// null when an unquoted separator, a redirect or the end comes first. The number of a redirect is no word.
function typedWord(text, k) {
  while (k < text.length && /\s/.test(text[k]) && text[k] !== '\n') k++;
  let word = null;
  let q = '';
  const from = k;
  for (; k < text.length; k++) {
    const ch = text[k];
    if (!q && /[\s;&()<>]/.test(ch)) break;
    word ??= '';
    if (ch === '\\' && q !== "'" && k + 1 < text.length) word += text[++k];
    else if (q) { if (ch === q) q = ''; else word += ch; }
    else if (ch === '"' || ch === "'") q = ch;
    else word += ch;
  }
  return word === null || (/[<>]/.test(text[k]) && /^\d+$/.test(text.slice(from, k))) ? null : { word, next: k };
}

function sudoRunsRm(cmd) {
  for (const stage of cmd.split('|')) {
    const seen = new Set();
    for (const m of stage.matchAll(/(?<![\w.-])sudo(?=\s)/g)) if (sudoWordsRunRm((k) => typedWord(stage, k), m.index + 4, seen)) return true;
  }
  const read = readShell(cmd);
  if (!read.sure) return true;
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const words = argv(c).map((w) => w.value);
      const seen = new Set();
      const wordAt = (k) => (k < words.length ? { word: words[k], next: k + 1 } : null);
      if (words.some((w, j) => base(w) === 'sudo' && sudoWordsRunRm(wordAt, j + 1, seen))) return true;
    }
  }
  return false;
}

// The arguments after <sub> of each git command the shell reader finds, with
// redirects and their targets set apart; each list's .early counts the
// arguments before the first redirect. null, so the caller refuses, when the
// reader is not sure of the line or finds fewer such commands than the text names.
function gitArgs(cmd, sub, source) {
  const read = readShell(cmd);
  if (!read.sure) return null;
  const lists = [];
  for (const f of read.frames) {
    for (const c of f.cmds) {
      const words = argv(c).map((w) => w.value);
      const g = words.findIndex((w) => base(w) === 'git');
      const s = g < 0 ? -1 : words.indexOf(sub, g + 1);
      if (s < 0) continue;
      const redirect = c.words.findIndex((w) => w.op && w.op !== '(' && w.op !== ')');
      const list = words.slice(s + 1);
      list.early = redirect < 0 ? list.length : Math.max(0, c.words.slice(0, redirect).filter((w) => !w.op && !w.target).length - s - 1);
      lists.push(list);
    }
  }
  return lists.length < countMatches(source, cmd) ? null : lists;
}

// How many matches of a rule a text holds, each after the end of the one before.
const counted = new Map();
function countMatches(source, text) {
  if (!counted.has(source)) counted.set(source, buildRule(parseRule(source), ''));
  const { start, opening } = counted.get(source);
  let count = 0;
  for (let at = 0; ; ) {
    opening.lastIndex = at;
    const begin = opening.exec(text);
    if (!begin) break;
    const end = runRule(start, text, begin.index, false, false);
    if (end >= 0) count++;
    at = Math.max(end, begin.index + 1);
  }
  for (const s of inUse) s.seen = null;
  inUse.length = 0;
  return count;
}

// git clean deletes only with a force flag and no dry run. The value of -e or
// --exclude is a pattern (-e -foo), not a flag. A force flag in the first word
// after clean (-f, -nf, -fn, -efoo) counts on its own here, and a force flag
// after a redirect counts too; a dry run after a redirect is not read.
// cleansAreDryRuns lets -nf and -f -n through on a line it understands whole.
const GIT_CLEAN = GIT + 'clean\\b';
const GIT_CLEAN_FIRST = new RuleRegExp(GIT + 'clean\\s+(-\\w*f|-f)');
function cleanForces(cmd) {
  if (GIT_CLEAN_FIRST.test(cmd)) return true;
  const lists = gitArgs(cmd, 'clean', GIT_CLEAN);
  return !lists || lists.some((words) => {
    let force = false;
    let dry = false;
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      if (w === '--') break;
      if (w.startsWith('--')) {
        const neg = w.startsWith('--no-');
        const name = w.slice(neg ? 5 : 2);
        if (!neg && /^e(?:x(?:c(?:l(?:u(?:de?)?)?)?)?)?$/.test(name)) k++;
        else if (/^f(?:o(?:r(?:ce?)?)?)?$/.test(name)) force = !neg;
        else if (/^d(?:r(?:y(?:-(?:r(?:un?)?)?)?)?)?$/.test(name)) dry = (!neg && k < words.early) || (neg ? false : dry);
        continue;
      }
      if (!w.startsWith('-')) continue;
      for (let j = 1; j < w.length; j++) {
        if (w[j] === 'e') { if (j === w.length - 1) k++; break; }
        if (w[j] === 'f') force = true;
        if (w[j] === 'n' && k < words.early) dry = true;
      }
    }
    return force && !dry;
  });
}

// chmod-777 and git-clean-f refuse a whole line for one match in it. Each lets a
// harmless form through only on a line that is understood to its end: the
// commands below joined by ; & && || or a line break, every word typed out with
// letters, digits and . / : @ = ~ , + - only. A quote, a backslash, a variable, a
// glob, a pipe or a redirect to a file leaves the line to the rule, because the
// text can then reach a program that turns it into another command. Quiet
// redirects may end a command.
const QUIET_END = /(?<=[\w.\/:@=~,+-])(?:[ \t]+(?:2>&1|1?>&2|[12]?>[ \t]?\/dev\/null)){1,3}(?=[ \t]*(?:$|[;&|\n]))/g;
const PLAIN_LINE = /^[\w \t\n.\/:@=~,+;&|-]*$/;
const JOINS = new Set(['', '\n', ';', '&', '&&', '||']);
// Run nothing they are handed and change no file.
const CALM = new Set(['cd', 'ls', 'pwd', 'echo']);
// No + or , and no = but in --name=value, so never a symbolic mode.
const PLAIN_ARG = /^(?:--[\w-]+=)?(?:~\/)?[\w.\/:@-]+$/;
const plainName = (w) => PLAIN_ARG.test(w) && !w.startsWith('-');

// The words of each command on such a line, or null.
function plainCommands(typed) {
  const line = typed.replace(QUIET_END, '');
  if (!PLAIN_LINE.test(line)) return null;
  const read = readShell(line);
  if (!read.sure || read.frames.length !== 1) return null;
  const cmds = read.top.cmds;
  if (cmds.some((c) => c.group || !JOINS.has(c.op) || c.words.some((w) => w.op || w.dynamic || w.spans.length))) return null;
  return cmds.map((c) => c.words.map((w) => w.value));
}

// True when 777 on the line is only a file name or a port. Every chmod is the
// program itself with a mode that gives others no write access. Beside it stand
// ls, pwd and echo, and at most one other program: ./ and the exact characters
// of a bare file name that an earlier chmod with no options was given
// (chmod +x run.sh && ./run.sh --port 777). No path is compared in any other
// spelling, and cd leaves the line to the rule, since text cannot tell whether
// two spellings name one file. One program, because a shell with autocd set
// enters a folder that is run; no options, because BSD chmod -R passes over a
// link that running the name follows.
const CHMOD_FLAG = /^(?:-[Rvfc]+|--(?:recursive|verbose|changes|silent|quiet))$/;
const CHMOD_MODE = new RuleRegExp(/^(?:0?[0-7]{2}[0145]|(?:[ugoa]*[+=][rxX]+|[ugoa]+=|[ug]+[+=][rwxX]+|[ugoa]+-[rwxX]+)(?:,(?:[ugoa]*[+=][rxX]+|[ugoa]+=|[ug]+[+=][rwxX]+|[ugoa]+-[rwxX]+))*)$/);
const bareName = (w) => /^\w[\w.-]*$/.test(w) && !w.includes('..');
function chmodSparesAll(typed) {
  const cmds = plainCommands(typed);
  if (!cmds) return false;
  const runnable = new Set();
  let ran = false;
  return cmds.every(([program, ...args]) => {
    if (args.some((w) => /chmod/i.test(w))) return false;
    if (program === 'chmod') {
      const k = args.findIndex((w) => !CHMOD_FLAG.test(w));
      const files = args.slice(k + 1);
      if (k < 0 || !CHMOD_MODE.test(args[k]) || !files.length || !files.every(plainName)) return false;
      if (k === 0) for (const w of files) if (bareName(w)) runnable.add('./' + w);
      return true;
    }
    if (runnable.has(program) && !ran) ran = true;
    else if (program === 'cd' || !CALM.has(program)) return false;
    return args.every((w, i) => PLAIN_ARG.test(w) && (!w.includes('777') || w === '--port=777' || (w === '777' && args[i - 1] === '--port') || (plainName(w) && /\D/.test(w))));
  });
}

// True when every git call on the line is a clean that only lists files. In git a
// dry run wins over any force flag, in any order and with any
// clean.requireForce; only a later --no-dry-run undoes it, and an n that belongs
// to -e (-fden, -fd -e -n) is a pattern. So every option is one of these, -e is a
// word of its own before a plain pattern, and -- and -i stay with the rule.
const CLEAN_FLAG = /^(?:-[dfnqxX]+|--(?:dry-run|force|quiet))$/;
function cleansAreDryRuns(typed) {
  const cmds = plainCommands(typed);
  return !!cmds && cmds.every(([program, ...args]) => {
    if (CALM.has(program)) return args.every((w) => PLAIN_ARG.test(w) && w !== 'clean');
    if (program !== 'git') return false;
    let k = 0;
    while (GIT_INERT_GLOBALS.has(args[k])) {
      if (args[k] === '-C' && !plainName(args[++k] || '')) return false;
      k++;
    }
    if (args[k] !== 'clean') return false;
    let dry = false;
    for (k++; k < args.length; k++) {
      const w = args[k];
      if (CLEAN_FLAG.test(w)) dry = dry || w === '--dry-run' || /^-\w*n/.test(w);
      else if (w === '-e') { if (!plainName(args[++k] || '')) return false; }
      else if (!plainName(w) && !(w.startsWith('--exclude=') && PLAIN_ARG.test(w))) return false;
    }
    return dry;
  });
}

// A force flag, or a +ref refspec once each option has taken exactly its own
// value: -o and --push-option take one word (-o +build), an attached value
// (-ofoo, -oo) takes none, so -oo +topic and -o -o +x still push +refs.
const GIT_PUSH = GIT + 'push\\b';
const PUSH_FORCE_FLAG = new RuleRegExp(GIT + 'push\\b(?=[^;&|\\n]*' + FORCE_FLAG + ')');
const PUSH_VALUE = new Set(['-o', '--push-option']);
function pushForces(cmd) {
  if (PUSH_FORCE_FLAG.test(maskQuotedSeparators(cmd))) return true;
  const lists = gitArgs(cmd, 'push', GIT_PUSH);
  return !lists || lists.some((words) => {
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      if (w === '--') return words.slice(k + 1).some((x) => x.startsWith('+'));
      if (PUSH_VALUE.has(w)) { k++; continue; }
      if (w.startsWith('--')) continue;
      if (/^-./.test(w)) { if (w.indexOf('o') === w.length - 1) k++; continue; }
      if (w.startsWith('+')) return true;
    }
    return false;
  });
}

// An absolute or home path spelled with . or .. components or repeated /
// (/./etc, //etc, /tmp/../etc, of=//dev/sda, ~/x/../..) names the same path as
// its plain spelling. The rules that judge a path operand also read each view
// with such paths reduced lexically, beside the text as written, so a spelling
// can only add a refusal. .. at the root stays at the root; after ~ or $HOME it
// is kept, since it leaves the home directory.
const PATH_RULES = new Set(['rm-home', 'rm-home-var', 'rm-home-trailing', 'rm-home-abs', 'rm-root', 'rm-system', 'rm-cwd', 'rm-parent', 'dd-disk', 'mkfs']);
const PATH_TOKEN = /(^|[\s"'=(<>])((?:~|\$HOME|\$\{HOME\})?\/[^\s;&|<>()"'`]*)/g;
function reducePath(token) {
  const m = /^(~|\$HOME|\$\{HOME\})?(\/.*)$/.exec(token);
  const [, home = '', rest] = m;
  const out = [];
  for (const part of rest.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (home) out.push('..');
      continue;
    }
    out.push(part);
  }
  return home + '/' + out.join('/') + (out.length && /\/\.?$/.test(rest) ? '/' : '');
}
function reducedPaths(text) {
  if (!/\/\.|\/\//.test(text)) return text;
  return text.replace(PATH_TOKEN, (all, before, token) => before + reducePath(token));
}

// The rm rules read the whole line, so the path they name may be an argument of
// another command on it. The reason says so when the line has a separator. It
// states the cause and gives no advice: what is safe to retry depends on the
// shell's control flow, which a sentence cannot carry. No verdict depends on it.
const WHOLE_LINE_NOTE = 'This rule reads the whole line, so a path that belongs to another command on the line can trigger it.';
function withWholeLineNote(p, cmd) {
  return p.id.startsWith('rm-') && /[;&|\n]/.test(cmd) ? { ...p, reason: `${p.reason}. ${WHOLE_LINE_NOTE}` } : p;
}

// The rm rules read a line as text, so a path in one command is taken for the
// target of an rm in another. A literal line is judged once more in parts: every
// word typed out, no redirect but the quiet ones, only ; && || between commands,
// and beside the rm only the programs below. A command may be piped into filters
// that name no file; it is judged with them, as one command.
const MAX_LITERAL_LENGTH = 4096;
const LITERAL_TOKEN = /[ \t]+|(2>&1|[12]?>[ \t]*\/dev\/null)(?=[ \t;&|]|$)|(&&|\|\||[;|])|(?:((?!\d+>)(?:~(?=[\/ \t;&|>]|$)|[\w.\/:@+,-])[\w.\/:@+,=-]*)|'([^'$`\\\x00-\x1f\x7f]*)'|"([^"$`\\!\x00-\x1f\x7f]*)")(?=[ \t;&|>]|$)/y;

// What may stand beside an rm: the first word typed exactly so, and for git and
// the package managers the second word too. With PLAIN_WORDS every further word
// is a plain name, since an option of theirs can name a command to run or a file
// to write. A cd may end the line, where it has no later command to move.
const ANY_WORDS = /^/;
const PLAIN_WORDS = /^(?!.*(?:\.\.|::))\w[\w.\/:@-]*$/;
const BESIDE_RM = new Map([
  ...['rm', 'ls', 'du', 'pwd', 'echo', 'cat', 'grep', 'true', 'mkdir', 'touch', 'cp', 'git add', 'git commit', 'git status'].map((name) => [name, ANY_WORDS]),
  ...['git diff', 'git log', 'git fetch', 'git pull', 'git push', 'npm ci', 'npm install', 'npm run', 'npm test', 'pnpm install', 'yarn install'].map((name) => [name, PLAIN_WORDS]),
]);
function mayStandBesideRm({ words, at, text, piped }, isLast) {
  const typed = (i) => (words[i] !== undefined && at[i].to - at[i].from === words[i].length ? text.slice(at[i].from, at[i].to) : '');
  if (typed(0) === 'cd') return isLast && !piped && words.length <= 2;
  const n = BESIDE_RM.has(typed(0)) ? 1 : 2;
  const rest = BESIDE_RM.get(n === 1 ? typed(0) : `${typed(0)} ${typed(1)}`);
  return rest !== undefined && words.slice(n).every((w) => rest.test(w));
}

function isFilter([program, ...args]) {
  if (program === 'cat') return !args.length;
  if (program === 'wc') return args.every((a) => /^-[clmw]+$/.test(a));
  if (program === 'head' || program === 'tail') return /^(?:-\d+|-[cn] ?[+-]?\d+)?$/.test(args.join(' '));
  if (program !== 'grep') return false;
  const pattern = args.pop();
  return pattern !== undefined && !pattern.startsWith('-') && args.every((a) => /^-[EFchinoqvwx]+$/.test(a));
}

// The commands of a literal line, each { text, words, at } with at the place of
// every word in text, or null when the line is not literal.
function literalCommands(line) {
  const commands = [];
  let command = null;
  let separator = '';
  const finish = (end) => {
    if (!command || !command.words.length) return false;
    if (separator === '|') {
      if (!isFilter(command.words)) return false;
      const piped = commands[commands.length - 1];
      piped.text = line.slice(piped.start, end);
      piped.piped = true;
    } else commands.push({ ...command, text: line.slice(command.start, end) });
    command = null;
    return true;
  };
  LITERAL_TOKEN.lastIndex = 0;
  while (LITERAL_TOKEN.lastIndex < line.length) {
    const from = LITERAL_TOKEN.lastIndex;
    const token = LITERAL_TOKEN.exec(line);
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
      command.at.push({ from: from - command.start, to: from - command.start + text.length });
    }
  }
  return (command ? finish(line.length) : separator === ';') ? commands : null;
}

// docker run --rm removes the container it started. The flag is cut only where
// nothing before it but docker run and options that take no value can make it
// anything else. What follows is one command of literal words. A "$NAME" may
// stand only in the value of -v, -w or -e, before anything that could be the
// image, and inside double quotes, so it cannot become a second word.
const DOCKER_CHAR = "[\\w.\\/:@+,=~-]|'[^'`$\\x00-\\x1f\\x7f]*'";
const DOCKER_WORD = '(?!\\d+>)(?:' + DOCKER_CHAR + '|"[^"$`\\\\!\\x00-\\x1f\\x7f]*")+';
const DOCKER_VAR_WORD = '(?:' + DOCKER_CHAR + '|"(?:[^"$`\\\\!\\x00-\\x1f\\x7f]|\\$(?=[A-Za-z_])|\\$\\{[A-Za-z_]\\w*\\})*")+';
const DOCKER_SWITCH = '-[dit]+|--(?:detach|init|interactive|tty)';
const DOCKER_RUN_RM = new RegExp('^([ \\t]*docker[ \\t]+run(?:[ \\t]+(?:' + DOCKER_SWITCH + '))*[ \\t]+)--rm(' +
  '(?:[ \\t]+(?:' + DOCKER_SWITCH + '|(?:-[vwe][ \\t]+|--(?:volume|workdir|env)(?:=|[ \\t]+))' + DOCKER_VAR_WORD + '|--(?!(?:volume|workdir|env)=)[\\w-]+=' + DOCKER_WORD + ')(?=[ \\t]|$))*' +
  '(?:[ \\t]+(?:2>&1|[12]?>[ \\t]*\\/dev\\/null|' + DOCKER_WORD + ')(?=[ \\t]|$))+[ \\t]*)$');
const DOCKER_RUN_RM_RULE = new RuleRegExp(DOCKER_RUN_RM);

// git rm --cached takes paths out of the index and leaves the files.
function unstagesOnly([program, sub, ...args]) {
  if (program !== 'git' || sub !== 'rm') return false;
  let k = 0;
  while (/^(?:--cached|-r|-q|-rq|-qr)$/.test(args[k] || '')) k++;
  if (!args.slice(0, k).includes('--cached')) return false;
  const dashes = args[k] === '--';
  const paths = args.slice(dashes ? k + 1 : k);
  return paths.length > 0 && (dashes || paths.every((w) => !w.startsWith('-')));
}

// One command in which rm deletes no file of the user's, with the word taken
// out, or null.
function withoutMention(line, commands) {
  const docker = DOCKER_RUN_RM_RULE.test(line) ? DOCKER_RUN_RM.exec(line) : null;
  if (docker) return judgedWhole([docker[2]]) ? null : docker[1] + docker[2];
  if (!commands || commands.length !== 1 || commands[0].piped || !unstagesOnly(commands[0].words)) return null;
  const [{ text, at }] = commands;
  return text.slice(0, at[1].from) + 'x' + text.slice(at[1].to);
}

// A named entry in a temp folder is no system folder, so an rm of one is judged as
// if the folder were /tmp. This goes by the text of the path alone: one of these
// folders and one plain name. Nothing may follow the name, not even a slash: the
// entry can be a link, and rm then deletes in the folder it points to. The folder
// under /var/folders is the one mktemp uses on macOS.
const TEMP_FOLDER = '\\/(?:var\\/tmp|dev\\/shm|var\\/folders\\/[\\w+-]+\\/[\\w+-]+\\/T)';
const TEMP_NAME = '\\/(?!\\.$)[\\w .,:@%#=+()-]+$';
const TEMP_FOLDER_AHEAD = new RegExp(TEMP_FOLDER + '(?=\\/)');
const TEMP_ENTRY = new RegExp('^' + TEMP_FOLDER + TEMP_NAME);
const TMP_ENTRY = new RegExp('^\\/tmp' + TEMP_NAME);
const isRm = ({ words }) => words[0] === 'rm';
const deletesTempEntry = (c) => isRm(c) && c.words.some((w) => TEMP_ENTRY.test(w));
const plainTargets = ({ words }) => words.every((w) => !w.includes('..') && (!/^~|\//.test(w) || TEMP_ENTRY.test(w) || TMP_ENTRY.test(w)));
function spelledUnderTmp({ words, at, text }) {
  let out = '';
  let done = 0;
  words.forEach((w, i) => {
    if (!TEMP_ENTRY.test(w)) return;
    out += text.slice(done, at[i].from) + text.slice(at[i].from, at[i].to).replace(TEMP_FOLDER_AHEAD, '/tmp');
    done = at[i].to;
  });
  return out + text.slice(done);
}

const RM_NAMED = /\b[gs]?rm\b/i;
const OTHER_RULES = PATTERNS.filter((p) => !p.id.startsWith('rm-'));

// A line that holds one of these words as a name is judged as a whole, in every
// exception. It counts by its path and in quoted text (alpine sh -c "mv a b").
const WHOLE_LINE_PROGRAM = /^g?(?:find|rsync|mv|shred|truncate|dd|xargs)(?:\.exe)?$/i;
const WHOLE_LINE_GIT = /^(?:checkout|restore|clean|reset|stash|switch)$/;
const holdsWholeLineGit = (words) => {
  const git = words.findIndex((w) => /^git(?:\.exe)?$/i.test(base(w)));
  return git >= 0 && words.slice(git + 1).some((w) => WHOLE_LINE_GIT.test(w));
};
function judgedWhole(words) {
  return holdsWholeLineGit(words) || words.some((w) => [w, w.replace(/\$\{\w+\}|\$\w+|["'\\]/g, '')].some((text) => {
    const names = text.split(/[^\w.\/+-]+/);
    return names.some((n) => WHOLE_LINE_PROGRAM.test(base(n))) || holdsWholeLineGit(names);
  }));
}

// True when a line that an rm rule refused passes in parts: no other rule
// refuses the line, only the programs of BESIDE_RM stand beside the rm, and
// every command passes every rule when it is sent alone.
// A command that names rm anywhere is also read as the operands of an rm, so a
// path after operands without a flag before them still counts.
// A line whose rm deletes a temp entry gets a second reading, as if the entry were
// under /tmp. In that one every word of every rm on the line is such an entry, one
// directly in /tmp, or holds no slash, no .. and no ~ at the start.
function passesInParts(line, safetyLevel) {
  if (line.length > MAX_LITERAL_LENGTH || checkAsText(line, safetyLevel, OTHER_RULES).blocked) return false;
  const passes = (text) => !checkAsText(text, safetyLevel).blocked && !(RM_NAMED.test(text) && checkAsText('rm -r ' + text, safetyLevel).blocked);
  const commands = literalCommands(line);
  const rest = withoutMention(line, commands);
  if (rest !== null) return passes(rest);
  if (commands === null) return false;
  const eachPasses = (read) => commands.every((c, i) => mayStandBesideRm(c, i === commands.length - 1) && !judgedWhole(c.words) && passes(read(c)));
  if (commands.length > 1 && eachPasses((c) => c.text)) return true;
  return commands.some(deletesTempEntry) && commands.filter(isRm).every(plainTargets) && eachPasses((c) => (isRm(c) ? spelledUnderTmp(c) : c.text));
}

// The rules above find a name at a place in the text. What follows finds the programs a line
// runs, so a program has one name however it is typed, and every operand of an rm is judged as
// the shell hands it over. Both can only add a refusal to what the rules find.

// A disk that ignores case runs RM and GIT as rm and git, Homebrew installs the GNU tools with a g in
// front (grm), and Git for Windows adds .exe.
const PROGRAM_NAMES = new Set(['rm', 'git', 'chmod', 'curl', 'wget', 'docker', 'docker-compose', 'crontab', 'sh', 'bash', 'zsh', 'dash', 'ksh',
  'sudo', 'doas', 'env', 'nohup', 'nice', 'time', 'timeout', 'stdbuf', 'setsid', 'busybox', 'toybox', 'xargs', 'find', 'ssh', 'su']);
const GNU_NAMES = new Set(['rm', 'chmod', 'env', 'nohup', 'nice', 'timeout', 'stdbuf', 'xargs', 'find']);
function programName(words, k, end) {
  const typed = base(words[k].value);
  const name = typed.replace(/^=/, '').toLowerCase().replace(/\.exe$/, '');
  if (PROGRAM_NAMES.has(name)) return name;
  if (name[0] !== 'g' || !GNU_NAMES.has(name.slice(1))) return typed;
  // A common alias makes grm "git rm". Only that one has --cached, which leaves the files.
  for (let i = k + 1; name === 'grm' && i < end; i++) if (words[i].value === '--cached') return typed;
  return name.slice(1);
}

// Programs that run the command after their own options: WRAPPERS, and these. The number is how
// many operands of their own come first (the host of ssh, the lock file of flock).
const RUNNERS = {
  ...WRAPPERS,
  timeout: [...WRAPPERS.timeout, 1],
  xargs: ['aEIJLnPRSsd', ['arg-file', 'delimiter', 'max-args', 'max-procs', 'max-chars']],
  parallel: ['jNnLIPaS', ['jobs', 'arg-file', 'sshlogin', 'max-args']],
  watch: ['n', ['interval']],
  flock: ['wE', ['timeout', 'wait', 'conflict-exit-code'], 1],
  ssh: ['BbcDEeFIiJLlmOoPpQRSWw', [], 1],
  chroot: ['', [], 1],
  ionice: ['cn', ['class', 'classdata']],
  taskset: ['', [], 1],
  caffeinate: ['tw', []],
  arch: ['', []],
  toybox: ['', []],
  builtin: ['', []],
  noglob: ['', []],
  nocorrect: ['', []],
  coproc: ['', []],
  eval: ['', []],
  script: ['tT', [], 1],
  strace: ['abeoOpPsSuUXEI', []],
  unshare: ['', []],
  nsenter: ['tSG', ['target']],
  pkexec: ['', ['user']],
  'systemd-run': ['pEtu', ['unit', 'property', 'slice', 'uid', 'gid', 'working-directory', 'setenv', 'description']],
};
// docker exec web rm x, docker compose run web rm x, kubectl exec pod -- rm x: the container or the
// image comes first.
const CONTAINERS = new Set(['docker', 'docker-compose', 'podman', 'nerdctl', 'kubectl', 'oc']);
const IN_CONTAINER = ['acehlmnpuvw', ['add-host', 'container', 'context', 'cpus', 'device', 'entrypoint', 'env', 'env-file', 'gpus', 'hostname', 'label', 'memory', 'mount', 'name',
  'namespace', 'network', 'platform', 'publish', 'restart', 'ulimit', 'user', 'volume', 'workdir'], 1];
// command -v rm and command -V rm only look the program up. This is the one mode of a wrapper that is
// told apart. A wrong guess here would let a delete through, so the other check-only modes
// (sudo -l, bash -n) are read like a run.
const LOOKUP = /^-p*[vV][pvV]*$/;
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/;

// Each program one simple command runs, itself and through wrappers, as { name, at, end }: its place
// in words and the end of its arguments.
function programsRun(words) {
  const found = [];
  const walk = (k, end, depth) => {
    while (k < end && depth <= MAX_DEPTH) {
      if (words[k].value === 'function') { k += 2; continue; }
      if ((!words[k].spans.length && KEYWORDS.has(words[k].value) && words[k].value !== 'time') || ASSIGNMENT.test(words[k].lead)) { k++; continue; }
      if (words[k].dynamic) {
        // $SUDO rm x: a wrapper in a variable, often an empty one.
        if (words[k].value[0] !== '$' || k + 1 >= end || programName(words, k + 1, end) !== 'rm') return;
        k++;
      }
      const name = programName(words, k, end);
      found.push({ name, at: k, end });
      if (name === 'find') {
        for (let i = k + 1; i < end; i++) {
          if (!FIND_EXEC.test(words[i].value)) continue;
          const from = ++i;
          while (i < end && !/^[;_+]$/.test(words[i].value)) i++;
          walk(from, i, depth + 1);
        }
        return;
      }
      let spec = Object.prototype.hasOwnProperty.call(RUNNERS, name) ? RUNNERS[name] : null;
      if (CONTAINERS.has(name)) {
        while (++k < end && !/^(?:exec|run)$/.test(words[k].value));
        spec = IN_CONTAINER;
      }
      if (!spec) return;
      const [shortValue, longValue, operands = 0] = spec;
      let own = operands;
      for (k++; k < end; k++) {
        const w = words[k].value;
        if (name === 'command') {
          if (LOOKUP.test(w)) return;
          if (w === '--') { k++; break; }
        }
        if (w === '--' || ASSIGNMENT.test(w)) continue;
        if (!w.startsWith('-') || w === '-') { if (own-- > 0) continue; break; }
        if (w.startsWith('--')) { if (!w.includes('=') && longValue.includes(w.slice(2))) k++; continue; }
        const letters = w.slice(1);
        if ([...letters].findIndex((c) => shortValue.includes(c)) === letters.length - 1) k++;
      }
    }
  };
  walk(0, words.length, 0);
  return found;
}

// What is asked of a command more than once is worked out once: one command can hold many heredocs,
// -exec parts and wrappers.
const once = (work) => {
  const known = new WeakMap();
  return (cmd) => { if (!known.has(cmd)) known.set(cmd, work(cmd)); return known.get(cmd); };
};

// The simple commands in one command of the reader, as { cmd, words, programs }: a parenthesis starts a
// new one, and redirects are left out.
const partsOf = once((cmd) => {
  const lists = [[]];
  for (const w of cmd.words) {
    if (w.op === '(' || w.op === ')') lists.push([]);
    else if (!w.op && !w.target) lists[lists.length - 1].push(w);
  }
  return lists.filter((words) => words.length).map((words) => ({ cmd, words, programs: programsRun(words) }));
});
const simpleCommands = (read) => read.frames.flatMap((f) => f.cmds.flatMap(partsOf));

const shellsOf = once((cmd) => partsOf(cmd).flatMap(({ words, programs }) => programs.filter(({ name }) => PIPE_SHELL.test(name)).map(({ at }) => shellInvocation(words, at, true))));
const readsProgram = (cmd) => shellsOf(cmd).some(({ readsStdin }) => readsStdin);
const MAX_STAGES = 32;
const pipesIntoShell = once((cmd) => {
  const { cmds } = cmd.frame;
  for (let k = cmd.index; k < cmd.index + MAX_STAGES && cmds[k + 1] && /^\|&?$/.test(cmds[k].op); k++) if (readsProgram(cmds[k + 1])) return true;
  return false;
});

// The words of a line that are a program in themselves: the text of sh -c, eval, trap, alias, su -c,
// env -S, a remote or repeated command in one quoted word, and text handed to a shell on stdin.
const RUNS_QUOTED_TEXT = new Set(['alias', 'eval', 'trap', 'su', 'ssh', 'watch', 'parallel', 'script']);
function programTexts(read) {
  const texts = [];
  for (const { cmd, words, programs } of simpleCommands(read)) {
    for (const { name, at, end } of programs) {
      if (RUNS_QUOTED_TEXT.has(name) || ((name === 'echo' || name === 'printf') && pipesIntoShell(cmd))) {
        for (const w of words.slice(at + 1, end)) if (/\s/.test(w.value)) texts.push(w);
        break;
      }
      for (let i = at + 1; name === 'env' && i < end && words[i].value.startsWith('-'); i++) {
        if (/^(?:-S|--split-string)$/.test(words[i].value) && i + 1 < end) texts.push(words[i + 1]);
      }
    }
  }
  for (const f of read.frames) {
    for (const cmd of f.cmds) {
      for (const { code } of shellsOf(cmd)) if (code) texts.push(code);
      if (readsProgram(cmd)) for (const w of cmd.words) if (w.target === '<<<') texts.push(w);
    }
  }
  return texts;
}

// The heredoc bodies a shell reads as its program.
const shellReads = (h) => shellsOf(h.cmd).length > 0 || pipesIntoShell(h.cmd);
function shellBodies(read) {
  return read.heredocs
    .filter((h) => hasText(h) && shellReads(h))
    .map((h) => ({ from: h.bodyStart, to: h.bodyEnd }));
}

// The line with each program under the name the rules know: RM -rf x and grm -rf x as rm -rf x. A
// folder in front of the name stays.
function plainNames(src, depth = 0) {
  const edits = [];
  const read = readShell(src);
  if (depth < 3) for (const { from, to } of shellBodies(read)) edits.push([from, to, plainNames(src.slice(from, to), depth + 1)]);
  for (const { words, programs } of simpleCommands(read)) {
    for (const { name, at } of programs) {
      const w = words[at];
      if (name !== base(w.value)) edits.push([w.start, w.end, /^[\w.\/:-]*$/.test(w.value) ? w.value.slice(0, w.value.lastIndexOf('/') + 1) + name : name]);
    }
  }
  if (depth < 3) {
    for (const w of programTexts(read)) {
      for (const s of w.spans) {
        const text = src.slice(s.start, s.end);
        const plain = plainNames(text, depth + 1);
        if (plain !== text) edits.push([s.start, s.end, plain]);
      }
    }
  }
  if (!edits.length) return src;
  edits.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [from, to, text] of edits) if (from >= at) { out += src.slice(at, from) + text; at = to; }
  return out + src.slice(at);
}

// Inside quotes or after a backslash, a glob, a brace, a ~ and a space are characters of a file
// name. Each becomes _ in the operands of an rm, so what is left is what the shell expands. In a
// quoted value a redirect or a parenthesis is a character too, and becomes _ before $name is read.
const LITERAL_IN_OPERAND = /[*?[\]{}\s]/;
const LITERAL_IN_VALUE = /[<>()]/;
function literalCharsBlanked(src, depth = 0) {
  const chars = src.split('');
  const nestedText = (from, to) => { for (const ch of literalCharsBlanked(src.slice(from, to), depth + 1).split('')) chars[from++] = ch; };
  const blank = (w, literal, tilde) => {
    const nested = w.parts.filter((p) => p.frame);
    let j = 0;
    for (const s of w.spans) {
      for (let i = s.start; i < s.end; i++) {
        while (j < nested.length && nested[j].to <= i) j++;
        if (j < nested.length && i >= nested[j].from) { i = nested[j].to - 1; continue; }
        if (s.kind === 'dq' && src[i] === '$' && src[i + 1] === '{') { while (i < s.end && src[i] !== '}') i++; continue; }
        if (!literal.test(src[i]) && !(tilde && src[i] === '~' && i <= w.start + 1)) continue;
        chars[i] = '_';
        if (s.kind === 'esc') chars[s.start] = '_';
      }
    }
  };
  const read = readShell(src);
  if (depth < 3) for (const { from, to } of shellBodies(read)) nestedText(from, to);
  if (depth < 3) for (const w of programTexts(read)) for (const s of w.spans) nestedText(s.start, s.end);
  for (const { words, programs } of simpleCommands(read)) {
    for (const w of words) if (ASSIGNMENT.test(w.lead)) blank(w, LITERAL_IN_VALUE, false);
    for (const { name, at, end } of programs) {
      if (name === 'rm') for (const w of words.slice(at + 1, end)) blank(w, LITERAL_IN_OPERAND, true);
    }
  }
  return chars.join('');
}

// {a,b} as the words it stands for. The budget is for the whole line: once it is spent, the rest stays
// as typed.
const braceBudget = () => ({ words: 4096, chars: 1 << 20 });
function braceWords(word, budget) {
  const done = [];
  const todo = [word];
  while (todo.length) {
    const w = todo.pop();
    const list = budget.words > 0 && budget.chars > 0 ? firstBraceList(w) : null;
    const chars = list ? w.length + list.items.length * (list.from + w.length - list.to) : 0;
    if (!list || list.items.length > budget.words || chars > budget.chars) { done.push(w); continue; }
    budget.words -= list.items.length;
    budget.chars -= chars;
    for (const item of list.items) todo.push(w.slice(0, list.from) + item + w.slice(list.to));
  }
  return done;
}
function firstBraceList(w) {
  const open = [];
  for (let i = 0; i < w.length; i++) {
    if (w[i] === '$' && w[i + 1] === '{') { i = w.indexOf('}', i); if (i < 0) return null; continue; }
    if (w[i] === '{') open.push({ from: i, commas: [] });
    else if (w[i] === ',' && open.length) open[open.length - 1].commas.push(i);
    else if (w[i] === '}' && open.length) {
      const { from, commas } = open.pop();
      if (!commas.length) continue;
      const ends = [...commas, i];
      return { from, to: i + 1, items: ends.map((end, n) => w.slice((n ? ends[n - 1] : from) + 1, end)) };
    }
  }
  return null;
}

// One [...] of a glob as a regex. A class the shell does not know matches nothing, as there.
const CLASSES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', word: '\\w', xdigit: '0-9A-Fa-f', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~', cntrl: '\\x00-\\x1f\\x7f', graph: '!-~', print: ' -~', ascii: '\\x00-\\x7f' };
const NOTHING = /[^]^/;
function bracketRegex(token) {
  const negated = /^\[[!^]/.test(token);
  const body = token.slice(negated ? 2 : 1, -1).replace(/\[:([a-z]+):\]|[\\\]^[]/g, (c, name) => (name ? (Object.prototype.hasOwnProperty.call(CLASSES, name) ? CLASSES[name] : '') : '\\' + c));
  try { return new RegExp(`^[${negated ? '^' : ''}${body}]$`); } catch { return NOTHING; }
}

// Whether a name typed in a path can be this folder. A plain name is compared as a disk that
// ignores case does; a glob is matched against the folder's own spelling, as the shell does.
const MAX_NAME = 255;
function canName(typed, folder) {
  if (typed.length > MAX_NAME) return false;
  if (!/[*?[]/.test(typed)) return typed.toLowerCase() === folder.toLowerCase();
  const tokens = typed.match(/\*+|\[[!^]?\]?(?:\[:[a-z]+:\]|[^\]])*\]|[^]/g);
  const one = (token, ch) => token === '?' || (token.length < 3 ? token === ch : bracketRegex(token).test(ch));
  let t = 0;
  let i = 0;
  let star = -1;
  let from = 0;
  while (i < folder.length) {
    if (t < tokens.length && tokens[t][0] === '*') { star = t++; from = i; }
    else if (t < tokens.length && one(tokens[t], folder[i])) { t++; i++; }
    else if (star >= 0) { t = star + 1; i = ++from; }
    else return false;
  }
  while (t < tokens.length && tokens[t][0] === '*') t++;
  return t === tokens.length;
}

// Refused with everything below them. An rm of one entry in a temp folder is the exception.
const SYSTEM_TREES = ['etc', 'usr', 'var', 'bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32', 'boot', 'dev', 'proc', 'sys', 'System'];
// Refused as a whole, by name or by a glob of everything in them. People install, build and clean
// up below these, so a path below one is an ordinary path.
const SYSTEM_FOLDERS = ['opt', 'private', 'Library', 'Applications', 'Volumes'];
const TEMP_ENTRY_ANY_CASE = new RegExp(TEMP_ENTRY.source, 'i');
// What macOS prints as the full path of a temp folder (pwd -P, realpath) starts with /private. A path
// below an entry in it is the working folder of many a tool, and stays an ordinary path.
const BELOW_TEMP_ENTRY = new RegExp('^' + TEMP_FOLDER + TEMP_NAME.replace(/\$$/, '(?:\\/|$)'), 'i');
// A glob stands for a whole folder only when it covers all names in it.
const EVERY_NAME = /^(?:\*+(?:\?\**)?|\?\*+|\[[!^]\.\]\*+)$/;
// In a home folder and the current one, a glob of the hidden names counts too, as rm-home and rm-cwd
// have it (.*, .[!.]*, .??*). Without a * it selects names of one length only.
const HIDDEN_NAMES = /^\.(?=[^*]*\*)(?:\?|\*|\[[!^]\.\])+$/;
const isEveryName = (n) => n.length <= MAX_NAME && EVERY_NAME.test(n);
const isEveryOrHidden = (n) => isEveryName(n) || (n.length <= MAX_NAME && HIDDEN_NAMES.test(n));
// The home folder stands for /home/<someone>, so one reading serves ~, $HOME and ~/../x.
const HOME_VAR = /^\/*\$(?:HOME(?!\w)|\{HOME(?::?[-=?][^{}]*|%%?\/)?\})/;
const HOME_TILDE = /^~([A-Za-z][\w-]*)?(?=\/|$)/;
const CWD_NAME = /^(?:\$PWD|\$\{PWD\}|~\+)(?=\/|$)/;

// The id of the rule that protects the place an operand names, or null.
function protectedPlace(operand) {
  if (!operand) return null;
  let homeRule = 'rm-home-abs';
  let path = operand;
  if (HOME_VAR.test(path)) { homeRule = 'rm-home-var'; path = path.replace(HOME_VAR, '/home/me'); }
  else if (HOME_TILDE.test(path)) { homeRule = 'rm-home'; path = path.replace(HOME_TILDE, (all, user) => (user === 'root' ? '/root' : '/home/me')); }
  else path = path.replace(CWD_NAME, '.');

  const typed = path.replace(/\*{3,}/g, '**').split('/').filter((p) => p !== '' && p !== '.');
  const names = [];
  for (const name of typed) {
    if (name !== '..') names.push(name);
    else if (names.length && names[names.length - 1] !== '..') names.pop();
    else if (path[0] !== '/') names.push('..');
  }
  const slash = /\/\.?$/.test(path);
  const ends = typed[typed.length - 1] === '..' ? 'rm-parent' : null;
  return path[0] === '/' ? protectedFromRoot(names, slash, homeRule) || ends : ends || protectedFromHere(names, slash);
}

function protectedFromHere(names, slash) {
  if (names[0] === '..') return names.every((n) => n === '..' || n === '.*' || isEveryName(n)) ? 'rm-parent' : null;
  // **/* is every name here and below.
  const rest = names.filter((n, i) => n !== '**' || i === names.length - 1);
  if (!rest.length) return 'rm-cwd';
  return rest.length === 1 && (slash ? HIDDEN_NAMES.test(rest[0]) : isEveryOrHidden(rest[0])) ? 'rm-cwd' : null;
}

// Other spellings of the root on macOS. /etc, /var and /tmp are links into /private there.
const ROOT_LINKS = [['System', 'Volumes', 'Data'], ['Volumes', 'Macintosh HD'], ['Volumes', 'Macintosh_HD']];
function protectedFromRoot(names, slash, homeRule, tempEntry = TEMP_ENTRY_ANY_CASE) {
  const within = (k, folders) => names.length > k && folders.some((f) => canName(names[k], f));
  const everyNameFrom = (k, covers = isEveryName) => names.slice(k).every(covers);
  if (everyNameFrom(0)) return 'rm-root';
  let links = 0;
  for (let found = true; found; ) {
    const link = ROOT_LINKS.find((folders) => folders.every((folder, k) => names[links + k]?.toLowerCase() === folder.toLowerCase()));
    found = link !== undefined;
    if (found) links += link.length;
  }
  if (links) return protectedFromRoot(names.slice(links), slash, homeRule);
  if (within(0, SYSTEM_TREES) && !tempEntry.test('/' + names.join('/') + (slash ? '/' : ''))) return 'rm-system';
  if (within(0, SYSTEM_FOLDERS) && everyNameFrom(1)) return 'rm-system';
  if (within(0, ['root']) && everyNameFrom(1, isEveryOrHidden)) return 'rm-home-abs';
  if (within(0, ['home', 'Users']) && everyNameFrom(2, isEveryOrHidden)) return homeRule;
  return within(0, ['private']) && within(1, ['etc', 'var', 'tmp']) ? protectedFromRoot(names.slice(1), slash, homeRule, BELOW_TEMP_ENTRY) : null;
}

// The ids of the rules that protect an operand of any rm the line runs.
const PWD_CALL = /\$\([ \t]*(?:\/bin\/)?pwd(?:[ \t]+-[LP])?[ \t]*\)|`[ \t]*(?:\/bin\/)?pwd(?:[ \t]+-[LP])?[ \t]*`/g;
function rmTargets(cmd, depth = 0, budget = braceBudget()) {
  const ids = new Set();
  cmd = cmd.replace(/\\\r?\n/g, '');
  if (!/rm/i.test(cmd) && !/["'\\$`]/.test(cmd)) return ids;
  const src = literalCharsBlanked(cmd.replace(PWD_CALL, '$PWD'));
  // renderShell writes the body of a heredoc as lines of its own, so its << reads nothing any more.
  const read = readShell(/["'\\$`]|<</.test(src) ? renderShell(src).replace(/(^|[^<])<<-? /g, '$1< ') : src);
  for (const { words, programs } of simpleCommands(read)) {
    for (const { name, at, end } of programs) {
      if (name !== 'rm') continue;
      for (const w of words.slice(at + 1, end)) for (const operand of braceWords(w.value, budget)) ids.add(protectedPlace(operand));
    }
  }
  if (depth < 3) for (const w of programTexts(read)) for (const id of rmTargets(w.value.replace(ASSIGNMENT, ''), depth + 1, budget)) ids.add(id);
  if (depth < 3 && src.includes('<<')) {
    const again = readShell(src);
    for (const { from, to } of shellBodies(again)) for (const id of rmTargets(src.slice(from, to), depth + 1, budget)) ids.add(id);
    // The whole line stands for the text of each heredoc that has none. It is read once, and its text counts
    // against the room of the line for each of them.
    const without = again.heredocs.filter((h) => !hasText(h) && shellReads(h)).length;
    if (without) {
      const before = room;
      for (const id of rmTargets(src, depth + 1, budget)) ids.add(id);
      if (room !== null) room -= (before - room) * (without - 1);
      if (room < 0) throw new TooMuchText();
    }
  }
  ids.delete(null);
  return ids;
}

const asks = (pattern) => ASK[pattern.level] === true && !pattern.neverAsk;
const isDenied = ({ blocked, pattern }) => blocked && !asks(pattern);

// One reading of a line can match in three ways: the rules on the text as typed, the places its rm operands
// name, and the other rules on the plain names. The first match that denies decides, since a level
// can be set to ask: a later match never turns a deny into a question.
function checkReading(cmd, safetyLevel) {
  const typed = judge(cmd, safetyLevel);
  if (isDenied(typed)) return typed;
  const ids = rmTargets(cmd);
  const pattern = PATTERNS.find((p) => ids.has(p.id)) || null;
  const named = plainNames(cmd);
  const verdicts = [typed, { blocked: pattern !== null, pattern }];
  if (named !== cmd) verdicts.push(judge(named, safetyLevel, OTHER_RULES));
  return verdicts.find(isDenied) || verdicts.find((verdict) => verdict.blocked) || typed;
}

// The line as the rules have always read it is judged first. A question about one reading gives way to
// a denial of another, so an ask set for one level never softens a denial.
function checkCommand(cmd, safetyLevel = SAFETY_LEVEL) {
  return withRoom(cmd, () => checkReadings(cmd, safetyLevel), () => ({ blocked: true, pattern: TOO_MUCH_TEXT }));
}

function checkReadings(cmd, safetyLevel) {
  let verdict = checkReading(cmd, safetyLevel);
  if (isDenied(verdict)) return verdict;
  for (const line of otherReadings(cmd)) {
    const other = checkReading(line, safetyLevel);
    if (!other.blocked || (verdict.blocked && !isDenied(other))) continue;
    verdict = { blocked: true, pattern: { ...other.pattern, reason: `${other.pattern.reason}. ${OTHER_READING_NOTE}` } };
    if (isDenied(verdict)) break;
  }
  return verdict;
}

function judge(cmd, safetyLevel, rules = PATTERNS) {
  const verdict = checkAsText(cmd, safetyLevel, rules);
  if (!verdict.blocked) return verdict;
  const searched = withoutSearchText(cmd);
  if (searched !== null && !checkAsText(searched, safetyLevel, rules).blocked) return { blocked: false, pattern: null };
  if (!verdict.pattern.id.startsWith('rm-')) return verdict;
  return passesInParts(cmd, safetyLevel) ? { blocked: false, pattern: null } : verdict;
}

function checkAsText(cmd, safetyLevel, rules = PATTERNS) {
  const threshold = LEVELS[safetyLevel] || 2;
  const typed = cmd;
  // bash removes a backslash-newline outright, joining the two lines.
  cmd = cmd.replace(/\\\r?\n/g, '');
  const views = shellViews(cmd);
  const quoted = /["'\\]/.test(cmd);
  const blanked = quotedGlobsBlanked(cmd);
  const globViews = blanked === cmd ? null : shellViews(blanked);
  const hit = (p, regex, vs) => vs.some((v) => regex.test(p.segment ? v.masked : v.text) && (!p.confirm || p.confirm(v.text, cmd, typed)));
  const reduce = (vs) => {
    if (!vs) return null;
    const out = vs.map((v) => { const text = reducedPaths(v.text); return text === v.text ? null : { text, masked: maskQuotedSeparators(text) }; }).filter(Boolean);
    return out.length ? out : null;
  };
  let reduced;
  for (const p of rules) {
    if (LEVELS[p.level] > threshold) continue;
    const full = quoted && p.quoted ? p.quoted : p.regex;
    const plain = p.plain && (quoted && p.plainQuoted ? p.plainQuoted : p.plain);
    const judge = (vs, gvs) => (plain && gvs ? hit(p, plain, vs) || hit(p, full, gvs) : hit(p, full, vs));
    let found = judge(views, globViews);
    if (!found && PATH_RULES.has(p.id)) {
      if (reduced === undefined) reduced = { views: reduce(views), globViews: reduce(globViews) };
      if (reduced.views) found = judge(reduced.views, globViews ? reduced.globViews || globViews : null);
    }
    if (found) return { blocked: true, pattern: withWholeLineNote(p, cmd) };
  }
  return { blocked: false, pattern: null };
}

// A check that throws must not read as an allow, so the call is denied.
// HOOK_FAIL_OPEN=true restores the old allow-on-error behaviour.
function guardError(e) {
  if (process.env.HOOK_FAIL_OPEN === 'true') return '{}';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🚨 [guard-error] block-dangerous-commands could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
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
    const result = checkCommand(cmd);

    if (result.blocked) {
      const p = result.pattern;
      const shouldAsk = asks(p);
      const decision = shouldAsk ? 'ask' : 'deny';
      log({ level: shouldAsk ? 'ASK' : 'BLOCKED', id: p.id, priority: p.level, decision, cmd, session_id, cwd, permission_mode });
      return console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: `${EMOJIS[p.level]} [${p.id}] ${p.reason}`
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
  module.exports = { PATTERNS, LEVELS, SAFETY_LEVEL, ASK, checkCommand, shellViews, otherReadings };
}
