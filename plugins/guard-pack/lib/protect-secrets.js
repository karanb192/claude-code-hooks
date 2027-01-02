#!/usr/bin/env node
/**
 * Protect Secrets - PreToolUse Hook for Read|Edit|Write|Bash|Grep
 * Prevents reading, modifying, or exfiltrating sensitive files.
 * Logs to: ~/.claude/hooks-logs/
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default: 'high')
 *   critical - SSH keys, AWS creds, .env files only
 *   high     - + secrets files, env dumps, exfiltration attempts
 *   strict   - + database configs, any config that might contain secrets
 * Override via HOOK_SAFETY_LEVEL instead of editing this file (plugin updates
 * overwrite installed files). Invalid values fall back to 'high'.
 *
 * Ask mode (opt-in, per level): set HOOK_ASK_CRITICAL / HOOK_ASK_HIGH /
 * HOOK_ASK_STRICT to the literal string "true" in the hook command to have
 * that level prompt the user ("ask") instead of blocking outright ("deny").
 * e.g. "command": "HOOK_ASK_STRICT=true node /path/to/protect-secrets.js"
 *
 * Setup (plugin, recommended):
 *   /plugin marketplace add karanb192/claude-code-hooks   # once per machine
 *   /plugin install protect-secrets@claude-code-hooks
 * The plugin registers this hook automatically; restart Claude Code after install.
 *
 * Classic setup (copy this script somewhere stable) still works, via
 * .claude/settings.json:
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Read|Edit|Write|Bash|Grep",
 *       "hooks": [{ "type": "command", "command": "node /path/to/protect-secrets.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// A handled tool missing from hooks.json never reaches this guard.
const HANDLED_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Grep'];

// Safety level: override via HOOK_SAFETY_LEVEL ('critical' | 'high' | 'strict').
// Anything else (or unset) falls back to the default so a typo can never
// silently disable the guard.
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

// Reads a text for several rules at once and can go on from any point of it, so that what many texts
// begin with is read once. A point holds the states the rules can be in there, and points with the same
// states are one. Only for rules without a \b or a look ahead or behind.
const TEXT_ENDS = -1; // no character has this code
class SharedStart {
  #starts;
  #points = new Map();
  #ids = new Map();
  constructor(rules) {
    this.#starts = rules.map((rule, k) => ({ rule: k, state: buildRule(parseRule(rule.source), rule.flags).start }));
    this.begin = this.#point([], new Set(), true);
  }
  #id(state) {
    if (!this.#ids.has(state)) this.#ids.set(state, this.#ids.size);
    return this.#ids.get(state);
  }
  #point(states, matched, first = false) {
    const key = `${first} ${states.map(({ state }) => this.#id(state)).sort((a, b) => a - b)} ${[...matched].sort((a, b) => a - b)}`;
    if (!this.#points.has(key)) this.#points.set(key, { states, matched, first, next: new Map(), ends: null });
    return this.#points.get(key);
  }
  // The point after the character c, or the rules that match when the text ends here (c is TEXT_ENDS).
  #follow({ states, matched, first }, c) {
    const after = new Map();
    const done = new Set(matched);
    const seen = new Set();
    const go = (rule, state) => {
      if (done.has(rule) || seen.has(state)) return;
      seen.add(state);
      if (state.op === MATCH) done.add(rule);
      else if (state.op === BRANCH) for (const out of state.outs) go(rule, out);
      else if (state.op === CHAR) { if (c !== TEXT_ENDS && state.takes(c)) after.set(state.next, { rule, state: state.next }); }
      else if (state.op === ASSERT && state.kind !== 'b') { if (state.kind === '^' ? first : c === TEXT_ENDS) go(rule, state.next); }
      else throw new Error('SharedStart does not read a rule with a \\b or a look ahead or behind');
    };
    for (const { rule, state } of [...states, ...this.#starts]) go(rule, state);
    return c === TEXT_ENDS ? done : this.#point([...after.values()].filter(({ rule }) => !done.has(rule)), done);
  }
  read(text, point = this.begin) {
    for (let p = 0; p < text.length; p++) {
      const c = text.charCodeAt(p);
      if (!point.next.has(c)) point.next.set(c, this.#follow(point, c));
      point = point.next.get(c);
    }
    return point;
  }
  // The positions in rules of those that match the text up to this point.
  matchedAt(point) { return (point.ends ??= this.#follow(point, TEXT_ENDS)); }
}

// Files explicitly safe to access (templates, examples)
const ALLOWLIST = [
  /\.env\.example$/i, /\.env\.sample$/i, /\.env\.template$/i,
  /\.env\.schema$/i, /\.env\.defaults$/i, /env\.example$/i, /example\.env$/i,
  // .env.dist, and one template per environment: .env.local.example, .env.production.dist.
  // These count only when the file name starts with .env, so id_demo.env.dist is not one.
  /(?:^|[\\/:])\.env(?:\.[\w-]+)*\.(?:example|sample|template|schema|defaults|dist)$/i,
];

// Sensitive file patterns for Read, Edit, Write tools
const SENSITIVE_FILES = [
  // CRITICAL
  { level: 'critical', id: 'env-file',           regex: /(?:^|\/)\.env(?:\.[^/]*)?$/,                    reason: '.env file contains secrets' },
  { level: 'critical', id: 'envrc',              regex: /(?:^|\/)\.envrc$/,                              reason: '.envrc (direnv) contains secrets' },
  { level: 'critical', id: 'ssh-private-key',    regex: /(?:^|\/)\.ssh\/id_[^/]+$/,                      reason: 'SSH private key' },
  { level: 'critical', id: 'ssh-private-key-2',  regex: /(?:^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)$/,  reason: 'SSH private key' },
  { level: 'critical', id: 'ssh-authorized',     regex: /(?:^|\/)\.ssh\/authorized_keys$/,               reason: 'SSH authorized_keys' },
  { level: 'critical', id: 'aws-credentials',    regex: /(?:^|\/)\.aws\/credentials$/,                   reason: 'AWS credentials file' },
  { level: 'critical', id: 'aws-config',         regex: /(?:^|\/)\.aws\/config$/,                        reason: 'AWS config may contain secrets' },
  { level: 'critical', id: 'kube-config',        regex: /(?:^|\/)\.kube\/config$/,                       reason: 'Kubernetes config contains credentials' },
  { level: 'critical', id: 'pem-key',            regex: /\.pem$/i,                                       reason: 'PEM key file' },
  { level: 'critical', id: 'key-file',           regex: /\.key$/i,                                       reason: 'Key file' },
  { level: 'critical', id: 'p12-key',            regex: /\.(p12|pfx)$/i,                                 reason: 'PKCS12 key file' },

  // HIGH
  { level: 'high', id: 'credentials-json',       regex: /(?:^|\/)credentials\.json$/i,                   reason: 'Credentials file' },
  { level: 'high', id: 'secrets-file',           regex: /(?:^|\/)(secrets?|credentials?)\.(json|ya?ml|toml)$/i, reason: 'Secrets configuration file' },
  { level: 'high', id: 'service-account',        regex: new RuleRegExp(/service[_-]?account.*\.json$/i), reason: 'GCP service account key' },
  { level: 'high', id: 'gcloud-creds',           regex: new RuleRegExp(/(?:^|\/)\.config\/gcloud\/.*(credentials|tokens)/i), reason: 'GCloud credentials' },
  { level: 'high', id: 'azure-creds',            regex: /(?:^|\/)\.azure\/(credentials|accessTokens)/i,  reason: 'Azure credentials' },
  { level: 'high', id: 'docker-config',          regex: /(?:^|\/)\.docker\/config\.json$/,               reason: 'Docker config may contain registry auth' },
  { level: 'high', id: 'netrc',                  regex: /(?:^|\/)\.netrc$/,                              reason: '.netrc contains credentials' },
  { level: 'high', id: 'git-credentials',        regex: /(?:^|\/)\.git-credentials$/,                    reason: '.git-credentials stores plaintext tokens' },
  { level: 'high', id: 'npmrc',                  regex: /(?:^|\/)\.npmrc$/,                              reason: '.npmrc may contain auth tokens' },
  { level: 'high', id: 'pypirc',                 regex: /(?:^|\/)\.pypirc$/,                             reason: '.pypirc contains PyPI credentials' },
  { level: 'high', id: 'gem-creds',              regex: /(?:^|\/)\.gem\/credentials$/,                   reason: 'RubyGems credentials' },
  { level: 'high', id: 'vault-token',            regex: /(?:^|\/)(\.vault-token|vault-token)$/,          reason: 'Vault token file' },
  { level: 'high', id: 'keystore',               regex: /\.(keystore|jks)$/i,                            reason: 'Java keystore' },
  { level: 'high', id: 'htpasswd',               regex: /(?:^|\/)\.?htpasswd$/,                          reason: 'htpasswd contains hashed passwords' },
  { level: 'high', id: 'pgpass',                 regex: /(?:^|\/)\.pgpass$/,                             reason: 'PostgreSQL password file' },
  { level: 'high', id: 'my-cnf',                 regex: /(?:^|\/)\.my\.cnf$/,                            reason: 'MySQL config may contain password' },

  // STRICT
  { level: 'strict', id: 'database-config',      regex: /(?:^|\/)(?:config\/)?database\.(json|ya?ml)$/i, reason: 'Database config may contain passwords' },
  { level: 'strict', id: 'ssh-known-hosts',      regex: /(?:^|\/)\.ssh\/known_hosts$/,                   reason: 'SSH known_hosts reveals infrastructure' },
  { level: 'strict', id: 'gitconfig',            regex: /(?:^|\/)\.gitconfig$/,                          reason: '.gitconfig may contain credentials' },
  { level: 'strict', id: 'curlrc',               regex: /(?:^|\/)\.curlrc$/,                             reason: '.curlrc may contain auth' },
];

// Delegation sinks: file contents or secret env vars fed to an external model CLI or API host.
const SINK_CLI = '(?:gemini(?:-cli)?|codex|llm|sgpt|aichat|openai|mods|fabric)';
// A sink CLI behind env assignments, wrappers (sudo, npx, env, timeout, xargs ...), a path or an npm scope.
// One lazy run after the first wrapper already spans any later wrappers and
// assignments; repeating it made `| sudo -n sudo -n ...` exponential.
const SINK_PREFIX = '(?:^|[|;&(`"\'!\\n]|\\b(?:do|then|else)\\b)\\s*'
  + '(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*'
  + '(?:(?:sudo|npx|uvx|bunx|pnpm\\s+dlx|command|time|exec|nice|nohup|env|timeout|xargs)\\b[^;|&\\n]*?\\s+)?'
  + '(?:[^\\s"\';|&]*\\/)?';
const SINK_END = '(?=[\\s<]|$)';
// /dev/null is the one input that is always empty; /dev/shm and /dev/fd hold real data.
const NOT_DEV_NULL = '(?![\'"]?\\/dev\\/null[\'"]?(?![^\\s;|&<>()]))';
// An input redirect written before the command: <file gemini.
const LEAD_REDIRECT = '(?:^|[;&|({\\n])\\s*(?<!<)<(?![<(])\\s*' + NOT_DEV_NULL + '[^\\s;|&<>()]+\\s+(?:[^\\s"\';|&]*\\/)?';
const SINK_CMD = SINK_PREFIX + SINK_CLI + SINK_END;
const sinkCmd = (cli) => SINK_PREFIX + cli + SINK_END;
// A segment with balanced quotes as opaque units: a name inside a quoted prompt is prose, not an operand.
const SEG_QA = '(?:[^;|&\\n"\']|"[^"]*"|\'[^\']*\')*?';
// Commands whose stdout is the file they are given (ssh -i and kubectl --kubeconfig are not).
const CONTENT_CMD = '\\b(?:cat|tac|head|tail|bat|more|less|sops|gpg|age|base64|xxd|od|rev|sed|awk|grep|jq|yq|strings|openssl\\s+enc|python3?|node|ruby|perl)\\b';
const SINK_HOST = '(?:generativelanguage\\.googleapis\\.com|aiplatform\\.googleapis\\.com|api\\.openai\\.com|[\\w.-]+\\.openai\\.azure\\.com|api\\.anthropic\\.com|openrouter\\.ai|api\\.mistral\\.ai|api\\.groq\\.com|api\\.together\\.xyz|api\\.deepseek\\.com|api\\.x\\.ai|api\\.cohere\\.com|api\\.perplexity\\.ai|api\\.fireworks\\.ai|api\\.cerebras\\.ai|router\\.huggingface\\.co|bedrock-runtime(?:-fips)?\\.[\\w-]+\\.amazonaws\\.com|integrate\\.api\\.nvidia\\.com|api\\.deepinfra\\.com)';
// HTTP clients as a command word, never the https inside a URL.
const HTTP_CMD = '(?<![\\w:/.-])(?:curl|curlie|wget|https?|xh)(?=\\s)';
const HTTPIE_CMD = '(?<![\\w:/.-])(?:https?|xh)(?=\\s)';

// Secret file names come from the critical and high SENSITIVE_FILES entries; .env swaps in a template-excluding variant.
const FILE_DIR = '["\']?(?:[^\\s"\';|&<>()]*\\/)?';
const FILE_ANY = '["\']?[^\\s"\';|&<>()]*?';
const ENV_FILE_NAME = '\\.env(?!\\.(?:example|sample|template|schema|defaults)\\b)(?:\\.[^/\\s"\']*)?(?![\\w.])';
const PATH_ANCHOR = '(?:^|\\/)';
function fileNameSource(p) {
  if (p.id === 'env-file') return ENV_FILE_NAME;
  return p.regex.source
    .replace(/^\(\?:\^\|\\\/\)/, '')
    .replace(/\$$/, '')
    .replace(/\((?!\?)/g, '(?:')
    .replace(/\[\^\/\]/g, '[^/\\s"\']')
    .replace(/\.\*/g, '[^\\s"\']*');
}
const secretFiles = SENSITIVE_FILES.filter(p => p.level !== 'strict');
const anchoredNames = secretFiles.filter(p => p.regex.source.startsWith(PATH_ANCHOR)).map(fileNameSource);
const floatingNames = secretFiles.filter(p => !p.regex.source.startsWith(PATH_ANCHOR)).map(fileNameSource);
const SECRET_GLOB = '(?:\\.[A-Za-z]{0,3}[*?]|\\.(?:ssh|aws|kube|gnupg|azure|docker|config\\/gcloud)\\/[^\\s"\']*[*?])';
const SECRET_NAME = '(?:' + FILE_DIR + '(?:' + anchoredNames.join('|') + '|' + SECRET_GLOB + ')|' + FILE_ANY + '(?:' + floatingNames.join('|') + '))(?![A-Za-z0-9])';
const SECRET_FILE = '(?:^|[\\s"\'=<@(])\\s*' + SECRET_NAME;
// The whole operand: a backup copy (.npmrc.bak) still counts, a different file (.npmrc.md) does not.
const SECRET_OPERAND = SECRET_FILE + '(?:\\.(?:bak|backup|old|orig|save|tmp)|~)?(?![^\\s"\'`;|&<>()])';
const SECRET_WORD = '(?:SECRETS?|KEY|TOKEN|PASSWORD|PASSWD|PASSW|PASSPHRASE|PASS|CREDENTIALS?|API_KEY|APIKEY|PAT)';
// Whole name segments, so $AUTHOR and $TOKENS_USED stay clean; AUTH and PRIVATE only as the last segment.
const SECRET_TAIL = '(?:_(?:ID|FILE|PATH|VALUE|VAL|STR|STRING|B64|BASE64|JSON|PEM|DATA|CONTENT|TEXT|RAW|HEX|PROD|PRODUCTION|DEV|STAGING|TEST|OLD|NEW|[0-9]+))*';
// PWD only after a prefix (MYSQL_PWD): a bare $PWD is the working directory.
const SECRET_VAR = '\\$\\{?!?(?:(?:[A-Z0-9]+_)*' + SECRET_WORD + SECRET_TAIL + '|(?:[A-Z0-9]+_)*(?:AUTH|PRIVATE)|(?:[A-Z0-9]+_)+PWD)\\}?(?![A-Za-z0-9_])';
// One grep's words: & only inside a redirection such as 2>&1 or &>, so && and a newline end it.
const GREP_ANY = '(?:[^|;&\\n]|(?<=[<>])&|&(?=>))';
// The same, stopping at a -- after which every word is an operand.
const GREP_ARGS = '(?:(?!\\s--(?:\\s|$))' + GREP_ANY + ')';
const GREP_TERM = '(?:password|secret|api.?key|token|credential)';
// Not a heredoc, herestring, process substitution or /dev/null.
const REDIRECT_IN = '(?<!<)<(?![<(])\\s*' + NOT_DEV_NULL;
// -T as a whole flag: the patterns run case-insensitive, so a bare -T also matches --max-time.
const UPLOAD_FLAG = '(?:(?<![\\w-])-[A-Za-z]*T(?![A-Za-z0-9-])\\s*|--(?:upload|post|body)-file[=\\s]+)';
const FILE_BODY = '(?:@|' + REDIRECT_IN + '|\\$\\(\\s*(?:cat|head|tail|<)\\s+|`\\s*(?:cat|head|tail)\\s+|' + UPLOAD_FLAG + ')';
const SUBST_FILE = '(?:\\$\\(\\s*(?:(?:cat|head|tail)\\s+|<\\s*)|`\\s*(?:cat|head|tail)\\s+)["\']?[^\\s"\';|&<>()-]';
const BODY_FLAG = '(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|--json|-F|--form(?:-string)?)';
const API_BODY = '(?:' + BODY_FLAG + '\\s*=?\\s*["\']?(?:[\\w-]+=?)?(?:@|\\$\\(\\s*(?:cat|head|tail|<)\\s+|`\\s*cat\\s+)|' + REDIRECT_IN + '|' + UPLOAD_FLAG + ')';
const HTTPIE_FILE_ITEM = '\\s(?:[\\w-]+:?=?)?@';
const HTTPIE_FIELD = '\\s[\\w-]+:?=';
// Stops at the first $ inside double quotes; a var in a later -H header sits outside the token.
const BODY_TOKEN = '(?:"[^"$]*|\'[^\']*\'|[^\\s"\'$])*"?';
// Per CLI: gemini -i is --prompt-interactive and mods -f is --format, so neither is a file flag.
const CLI_FILE_FLAGS = {
  llm: '-a|--attachment|-f|--fragment|--sf|--system-fragment',
  aichat: '-f|--file',
  codex: '-i|--image',
  fabric: '-a|--attachment',
  openai: '--file',
};
const FLAG_ARG = '[\\s=]+["\']?[^\\s"\'-]';
const FILE_TOKEN = '["\']?[^\\s"\';|&<>()-]';
const AT_PATH = '(?<![\\w.])@(?=[\\w.~\\/])';
const SINK_FILE_FLAG = Object.entries(CLI_FILE_FLAGS)
  .map(([cli, flags]) => sinkCmd(cli) + SEG_QA + '\\s(?:' + flags + ')' + FLAG_ARG)
  .concat([sinkCmd('(?:gemini(?:-cli)?|openai)') + '[^;|&\\n]*' + AT_PATH])
  .join('|');
// A reader with a file operand, so `ps aux | head | llm` is a filter, not a read.
// sed, awk, jq and grep take a script or pattern first, so they need a second operand.
const OPERAND = '(?:\'[^\']*\'|"[^"]*"|[^\\s|;&<>\'"-])';
// Short options whose value is the next word (sort -k 3, cut -d , -f 1), so the value is not read as a
// file. The patterns match case-insensitively, so a letter is left out when its other case is a flag
// without a value (sort -s, xxd -C, od -a). cat, head, tail and the other readers the rule read before
// keep their earlier reading, so head -n 5 in a pipe still counts as reading a file.
const READER_VALUE_OPTS = {
  'cat|bat|more|less|rev|tac|head|tail': '', sort: 'kot', cut: 'bcdf', fold: 'w',
  uniq: 'fsw', nl: 'bdfhilnsvw', paste: 'd', column: 'cos', strings: 'ent', xxd: 'glos', od: 'jnt',
  hexdump: 'ens', base64: 'bw',
};
const LONG_VALUE_OPT = '--(?:key|lines|bytes|delimiter|fields|characters|field-separator|width|output|separator)';
// A value is never another reader's name, so one reader's options cannot run on through the next.
const OPT_VALUE = '(?!(?:' + Object.keys(READER_VALUE_OPTS).join('|') + ')(?:\\s|$))(?:\'[^\']*\'|"[^"]*"|[^\\s|;&<>\'"][^\\s|;&<>]*)';
const readerOptions = (letters) => '(?:\\s+(?:'
  + (letters ? '-[A-Za-z]*[' + letters + ']\\s+' + OPT_VALUE + '|' : '')
  + LONG_VALUE_OPT + '\\s+' + OPT_VALUE
  + '|-(?!-(?:key|lines|bytes|delimiter|fields|characters|field-separator|width|output|separator)(?:\\s|$))'
  + (letters ? '(?![A-Za-z]*[' + letters + '](?:\\s|$))' : '') + '\\S+))*';
const READER_CMD = '(?:' + Object.entries(READER_VALUE_OPTS)
  .map(([cmds, letters]) => '\\b(?:' + cmds + ')\\b' + readerOptions(letters) + '\\s+' + OPERAND).join('|')
  + '|\\b(?:sed|awk|gawk|jq|yq|grep|rg)\\b(?:\\s+-\\S+)*\\s+' + OPERAND + '\\S*(?:\\s+-\\S+)*\\s+' + OPERAND
  + '|\\bdd\\b[^;|&\\n]*\\bif=|\\bgit\\s+(?:diff|show|blame|cat-file(?!\\s+-[est](?:\\s|$))|log\\b[^;|&\\n]*\\s(?:-p|--patch)\\b))';
// curl and wget read a pipe only through a - or /dev/stdin argument (-d @-, -T -, -K -, -i -) or a
// substitution that can read it. A - that is the value of an output or header option (-o -, -c -,
// -w -, --stderr -) or sits inside a longer word ('X-Label: -') is not request input. The rules match
// case-insensitively, so -D - stays counted: its letter is also -d.
// HTTPie, xh and curlie send a piped stdin as the body by default.
const OUTPUT_OPT = '(?:-[A-Za-z]*[ohcw]|--(?:output|dump-header|header|cookie-jar|stderr|write-out|output-document))';
const STDIN_ARG = '(?:[@<]["\']?-["\']?(?=[\\s;|&)]|$)|(?<!(?:^|\\s)' + OUTPUT_OPT + ')[\\s=](?:"-"|\'-\'|-)(?=[\\s;|&)]|$)'
  + '|(?<![\\w-])-(?![A-Za-z]*[ohcw]["\']?-)[A-Za-z]+["\']?-["\']?(?=[\\s;|&)]|$)'
  + '|(?<![\\w-])-[A-Za-z]*T\\s*["\']?\\.["\']?(?=\\s|$)|--upload-file[=\\s]+["\']?\\.["\']?(?=\\s|$)|\\/dev\\/(?:stdin|fd\\/0)(?![\\w\\/])|\\/proc\\/self\\/fd\\/0(?![\\w\\/])|\\$\\(|`|<\\()';
// The readers the rule read before still count with any HTTP command after them.
const OLD_READER = '(?:\\b(?:cat|head|tail|bat|tac|more|less)\\b(?:\\s+-\\S+)*\\s+[^\\s|;&<>-]|\\bgit\\s+(?:diff|show)\\b)';
const PIPE_HTTP = '(?:(?<=\\|\\s*)(?:curl|wget)(?=\\s)(?=[^;|&\\n]*' + STDIN_ARG + ')|(?<!\\|\\s*)' + HTTP_CMD + '|(?<=\\|\\s*)' + HTTPIE_CMD + '|(?<=\\|\\s*)curlie(?=\\s))';
// Every branch of the rules with pre names a sink CLI or a model API host. Testing for that name first
// spares a command without one the work of building these large rules.
const SINK_NAME = new RegExp(SINK_CLI, 'i');
// One character in front of .openai is enough to know that a name is there.
const SINK_HOST_NAME = new RegExp(SINK_HOST.replace('[\\w.-]+', '[\\w.-]'), 'i');

// What precedes a secret variable fed to a reader by <<<. Escapes are read as pairs, so a \\$ never
// starts a variable. A ; | & < > or paren glued to the word ends the herestring, but the next command
// can still run or print the variable, so the scan goes on, except through a command that is only an
// assignment, such as ;label=$TOKEN, which prints nothing; (?=(...))\\k<asg> takes it whole.
const HS_QUOTED = '"(?:[^"\\\\\\n]|\\\\[\\s\\S])*"|\'[^\']*\'';
const HS_CHAR = '[^\\s\'"\\\\;|&<>()]|\\\\[\\s\\S]';
const HS_ASSIGN = '\\s*[A-Za-z_]\\w*=(?:' + HS_QUOTED + '|' + HS_CHAR + ')*(?=\\s*(?:[;|&\\n]|$))';
const HERESTRING_LEAD = '(?:' + HS_QUOTED + '|' + HS_CHAR
  + '|(?=(?<asg>[;|&]' + HS_ASSIGN + '))\\k<asg>'
  + '|[;|&](?!' + HS_ASSIGN + ')|[<>()])*?(?:"(?:[^"\\\\\\n]|\\\\[\\s\\S])*?)?';

// Bash patterns that expose or exfiltrate secrets
const BASH_PATTERNS = [
  // CRITICAL
  // A word is a run of pieces (quoted span, escape, plain char). Each kind starts with a
  // different character, so a non-match stays linear, and `-F'='` or `".env"` still match.
  { level: 'critical', id: 'grep-env',           regex: /\b(grep|rg|egrep|fgrep|ag|awk|gawk)\b(?:\s+(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s|;&"'\\])+)*\s+(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s|;&"'\\])*?(?:'[^']*|"[^"]*)?\.env\b/i, reason: 'Reading .env via text tools exposes secrets' },
  { level: 'critical', id: 'cat-env',            regex: /\b(cat|less|head|tail|more|bat|view)\s+[^|;]*\.env\b/i,           reason: 'Reading .env file exposes secrets' },
  { level: 'critical', id: 'cat-ssh-key',        regex: /\b(cat|less|head|tail|more|bat)\s+[^|;]*(id_rsa|id_ed25519|id_ecdsa|id_dsa|\.pem|\.key)\b/i, reason: 'Reading private key' },
  { level: 'critical', id: 'cat-aws-creds',      regex: /\b(cat|less|head|tail|more)\s+[^|;]*\.aws\/credentials/i,         reason: 'Reading AWS credentials' },

  // HIGH - Environment exposure
  { level: 'high', id: 'env-dump',               regex: /\bprintenv\b|(?:^|[;&|(]\s*)(?:env|set|export|declare\s+-x)\s*(?:$|[;&|)])/, reason: 'Environment dump may expose secrets' },
  // The keyword anywhere in a letters-only name, or a whole-segment SECRET_VAR (S3_SECRET_KEY, DB_PASS, GH_PAT).
  { level: 'high', id: 'echo-secret-var',        regex: new RegExp('\\becho\\b[^;|&]*(?:\\$\\{?[A-Za-z_]*(?:SECRET|KEY|TOKEN|PASSWORD|PASSW|CREDENTIAL|API_KEY|AUTH|PRIVATE)[A-Za-z_]*\\}?|' + SECRET_VAR + ')', 'i'), spaced: true, reason: 'Echoing secret variable' },
  { level: 'high', id: 'printf-secret-var',      regex: new RegExp('\\bprintf\\b[^;|&]*(?:\\$\\{?[A-Za-z_]*(?:SECRET|KEY|TOKEN|PASSWORD|PASSW|CREDENTIAL|API_KEY|AUTH|PRIVATE)[A-Za-z_]*\\}?|' + SECRET_VAR + ')', 'i'), spaced: true, reason: 'Printing secret variable' },
  { level: 'high', id: 'cat-secrets-file',       regex: /\b(cat|less|head|tail|more)\s+[^|;]*(credentials?|secrets?)\.(json|ya?ml|toml)/i, reason: 'Reading secrets file' },
  { level: 'high', id: 'cat-netrc',              regex: /\b(cat|less|head|tail|more)\s+[^|;]*\.netrc/i,                    reason: 'Reading .netrc credentials' },
  { level: 'high', id: 'source-env',             regex: /\bsource\s+[^|;]*\.env\b|(?:^|[;&|]\s*)\.\s+[^|;]*\.env\b|^\.\s+[^|;]*\.env\b/i, reason: 'Sourcing .env loads secrets' },
  { level: 'high', id: 'export-cat-env',         regex: /export\s+.*\$\(cat\s+[^)]*\.env/i,                                reason: 'Exporting secrets from .env' },
  { level: 'high', id: 'herestring-secret-var',  regex: new RegExp('\\b(?:cat|tac|tee|head|tail|nl|rev|base64|base32|xxd|od|hexdump|sed|awk|tr|cut|sort|uniq|fold|jq)\\b[^;|&\\n]*<<<\\s*' + HERESTRING_LEAD + SECRET_VAR, 'i'), reason: 'Printing secret variable' },

  // HIGH - Exfiltration
  { level: 'high', id: 'curl-upload-env',        regex: /\bcurl\b[^;|&]*(-d\s*@|-F\s*[^=]+=@|--data[^=]*=@|--data[-a-z]*\s+@|(?<![\w-])-T(?![A-Za-z0-9-])\s*|--upload-file[=\s]+)[^;|&]*(\.env|credentials|secrets|id_rsa|\.pem|\.key)/i, reason: 'Uploading secrets via curl' },
  { level: 'high', id: 'curl-post-secrets',      regex: /\bcurl\b[^;|&]*-X\s*POST[^;|&]*[^;|&]*(\.env|credentials|secrets)/i, reason: 'POSTing secrets via curl' },
  { level: 'high', id: 'wget-post-secrets',      regex: /\bwget\b[^;|&]*--post-file[^;|&]*(\.env|credentials|secrets)/i,  reason: 'POSTing secrets via wget' },
  { level: 'high', id: 'scp-secrets',            regex: /\bscp\b[^;|&]*(\.env|credentials|secrets|id_rsa|\.pem|\.key)[^;|&]+:/i, reason: 'Copying secrets via scp' },
  { level: 'high', id: 'rsync-secrets',          regex: /\brsync\b[^;|&]*(\.env|credentials|secrets|id_rsa)[^;|&]+:/i,    reason: 'Syncing secrets via rsync' },
  { level: 'high', id: 'nc-secrets',             regex: /\bnc\b[^;|&]*<[^;|&]*(\.env|credentials|secrets|id_rsa)/i,       reason: 'Exfiltrating secrets via netcat' },

  // HIGH - Delegation sinks (secret material into an external model)
  { level: 'high', id: 'model-cli-secret-file',   regex: new RegExp(SINK_CMD + SEG_QA + '[\\s<@=(]\\s*' + SECRET_NAME + '|' + SINK_CMD + '[^;|&\\n]*(?:\\$\\(|`)[^`\\n]*?[\\s"\'=<@(]\\s*' + SECRET_NAME + '|' + CONTENT_CMD + '[^;|&\\n]*' + SECRET_FILE + '[^;&\\n]*' + SINK_CMD, 'i'), pre: SINK_NAME, reason: 'Feeding a secrets file to an external model CLI' },
  { level: 'high', id: 'model-cli-secret-var',    regex: new RegExp(SINK_CMD + '[^;|&\\n]*' + SECRET_VAR, 'i'), pre: SINK_NAME, reason: 'Passing a secret variable to an external model CLI' },
  { level: 'high', id: 'model-api-secret-body',   regex: new RegExp(HTTP_CMD + '(?=[^;|&\\n]*' + SINK_HOST + ')' + SEG_QA + '(?:' + API_BODY + SECRET_NAME + '|' + BODY_FLAG + '\\s*=?\\s*' + BODY_TOKEN + SECRET_VAR + ')|' + HTTPIE_CMD + '(?=[^;|&\\n]*' + SINK_HOST + ')' + SEG_QA + '(?:' + HTTPIE_FILE_ITEM + SECRET_NAME + '|' + HTTPIE_FIELD + BODY_TOKEN + SECRET_VAR + ')', 'i'), pre: SINK_HOST_NAME, reason: 'Sending secrets to a model API endpoint' },

  // HIGH - Copy/move/delete secrets
  { level: 'high', id: 'cp-env',                 regex: /\bcp\b[^;|&]*\.env\b/i,                                           reason: 'Copying .env file' },
  { level: 'high', id: 'cp-ssh-key',             regex: /\bcp\b[^;|&]*(id_rsa|id_ed25519|\.pem|\.key)\b/i,                 reason: 'Copying private key' },
  { level: 'high', id: 'mv-env',                 regex: /\bmv\b[^;|&]*\.env\b/i,                                           reason: 'Moving .env file' },
  { level: 'high', id: 'rm-ssh-key',             regex: /\brm\b[^;|&]*(id_rsa|id_ed25519|id_ecdsa|authorized_keys)/i,     reason: 'Deleting SSH key' },
  { level: 'high', id: 'rm-env',                 regex: /\brm\b.*\.env\b/i,                                                 reason: 'Deleting .env file' },
  { level: 'high', id: 'rm-aws-creds',           regex: /\brm\b[^;|&]*\.aws\/credentials/i,                                reason: 'Deleting AWS credentials' },
  { level: 'high', id: 'truncate-secrets',       regex: /\btruncate\b.*\.(env|pem|key)\b|(?:^|[;&|]\s*)>\s*\.env\b/i,      reason: 'Truncating secrets file' },

  // HIGH - Process environ
  // A relative environ read after cd or pushd into /proc is judged by procEnvironRead, which tracks the
  // directory per shell scope.
  { level: 'high', id: 'proc-environ',           regex: /\/proc\/+(?:[^/\s]+\/+)*environ\b/, also: procEnvironRead, reason: 'Reading process environment' },
  { level: 'high', id: 'xargs-cat-env',          regex: /xargs.*cat|\.env.*xargs/i,                                         reason: 'Reading .env via xargs', unseen: 'xargs with cat on the same line. The guard cannot see which files the list holds, and one may be a secret file, so name the files instead' },
  { level: 'high', id: 'find-exec-cat-env',      regex: /find\b.*\.env.*-exec|find\b.*-exec.*(cat|less)/i,                 reason: 'Finding and reading .env files', unseen: 'find -exec with cat or less on the same line. The guard cannot see which files find will match, and one may be a secret file, so name the files instead' },

  // STRICT
  // The recursive flag may come after the pattern or the path, or sit in a cluster (-rn, -iR).
  // It must belong to the same grep (no && or newline in between) and come before a -- that ends the options.
  // quoted: also read the copy where a quoted & or newline is blanked, so grep -r "a&token" still counts.
  // (?=(...))\1 takes the first flag or term and never retries a later one, which keeps the match linear.
  { level: 'strict', id: 'grep-password',        regex: new RegExp('\\bgrep\\b(?=(' + GREP_ARGS + '*?(?:-r|--recursive|\\s-[A-Za-z]*r)))\\1' + GREP_ANY + '*?' + GREP_TERM + '|\\bgrep\\b(?=(' + GREP_ARGS + '*?' + GREP_TERM + '))\\2' + GREP_ARGS + '*?\\s(?:-[A-Za-z]*r[A-Za-z]*|--(?:dereference-)?recursive)(?![\\w-])', 'i'), quoted: true, reason: 'Grep for secrets may expose them' },
  { level: 'strict', id: 'base64-secrets',       regex: new RegExp('\\bbase64\\b[^|;]*(?:\\.env|credentials|secrets|id_rsa|\\.pem|' + SECRET_OPERAND + ')', 'i'), also: base64ReadsSecret, reason: 'Base64 encoding secrets' },

  // STRICT - Delegation sinks (any file contents into an external model)
  { level: 'strict', id: 'model-cli-file-input',  regex: new RegExp(READER_CMD + '[^;&\\n]*' + SINK_CMD + '|' + SINK_CMD + SEG_QA + REDIRECT_IN + FILE_TOKEN + '|' + SINK_CMD + '[^;|&\\n]*' + SUBST_FILE + '|' + SINK_CMD + '[^;|&\\n]*(?:\\$\\(|`)\\s*' + READER_CMD + '|' + LEAD_REDIRECT + SINK_CLI + SINK_END + '|' + SINK_FILE_FLAG, 'i'), pre: SINK_NAME, stdinGrep: true, also: (t) => recursiveGrepMatch('model-cli-file-input', t), reason: 'Piping file contents to an external model CLI' },
  { level: 'strict', id: 'model-api-file-body',   regex: new RegExp(HTTP_CMD + '(?=[^;|&\\n]*' + SINK_HOST + ')' + SEG_QA + API_BODY + FILE_TOKEN + '|' + HTTPIE_CMD + '(?=[^;|&\\n]*' + SINK_HOST + ')' + SEG_QA + HTTPIE_FILE_ITEM + '[\\w.~\\/]|' + OLD_READER + '[^;&\\n]*' + HTTP_CMD + '(?=[^;|&\\n]*' + SINK_HOST + ')|' + READER_CMD + '[^;&\\n]*' + PIPE_HTTP + '(?=[^;|&\\n]*' + SINK_HOST + ')', 'i'), pre: SINK_HOST_NAME, stdinGrep: true, also: (t) => recursiveGrepMatch('model-api-file-body', t), reason: 'Sending file contents to a model API endpoint' },
];

// Every rule, so that a new one cannot be slow on a long line.
for (const p of BASH_PATTERNS) p.regex = new RuleRegExp(p.regex);

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🔐', high: '🛡️', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'protect-secrets', ...data }) + '\n');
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

// Several checks of one command ask about the same few texts. What they get is never changed.
const lastRead = new Map();
function readOnce(text) {
  if (!lastRead.has(text)) {
    if (lastRead.size > 7) lastRead.clear();
    lastRead.set(text, readShell(text));
  }
  return lastRead.get(text);
}

// Normalize tool paths only; backslashes in Bash commands can be shell escapes.
function toPosixPath(filePath) {
  return typeof filePath === 'string' ? filePath.replace(/\\/g, '/') : filePath;
}

function withoutEndSlashes(dir) {
  let end = dir.length;
  while (dir[end - 1] === '/') end--;
  return dir.slice(0, end);
}

function isAllowlisted(filePath) {
  const target = toPosixPath(filePath);
  return target && ALLOWLIST.some(p => p.test(target));
}

function checkFilePath(filePath, safetyLevel = SAFETY_LEVEL) {
  const target = toPosixPath(filePath);
  if (!target || isAllowlisted(target)) return { blocked: false, pattern: null };
  const pattern = sensitiveFile((regex) => regex.test(target), safetyLevel);
  return { blocked: !!pattern, pattern };
}
function sensitiveFile(matches, safetyLevel) {
  const threshold = LEVELS[safetyLevel] || 2;
  return SENSITIVE_FILES.find((p) => LEVELS[p.level] <= threshold && matches(p.regex)) || null;
}

// The shared mask writes _ for a quoted ; | or &, which can join two words into a
// variable name the shell never expands: "$USER;KEY" is $USER, not $USER_KEY.
// A control character keeps the words apart without ending the segment.
function maskSeparatorsApart(text) {
  return maskQuotedSeparators(text.replace(/_/g, '\u0002')).replace(/_/g, '\u0001').replace(/\u0002/g, '_');
}

// The strict file rules read grep with its first two words as a pattern and a file, but grep -A 3 foo
// gives -A the value 3 and reads stdin. stdinGrep: when a grep in the command is shown to read only
// stdin, the rule must still match with that grep set aside. Shown means every option is one this
// list knows, spelled in full and with a literal value, nothing recurses, and every operand after the
// pattern is -. Anything else keeps the grep counted as a reader. Case is kept, since -a takes no
// value where -A does.
const GREP_FAMILY = new Set(['grep', 'egrep', 'fgrep', 'zgrep']);
const GREP_SHORT_FLAG = 'EFGPiyvwxcLloqsbHhnTZzUaIu';
const GREP_SHORT_VALUE = 'ABCmdDe';
const GREP_LONG_FLAG = new Set(['--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--ignore-case',
  '--no-ignore-case', '--invert-match', '--word-regexp', '--line-regexp', '--count', '--color', '--colour',
  '--files-with-matches', '--files-without-match', '--only-matching', '--quiet', '--silent', '--no-messages',
  '--byte-offset', '--with-filename', '--no-filename', '--line-number', '--initial-tab', '--null', '--null-data',
  '--text', '--binary', '--line-buffered']);
const GREP_LONG_VALUE = new Set(['--after-context', '--before-context', '--context', '--max-count', '--regexp', '--label',
  '--devices', '--directories', '--binary-files', '--color', '--colour']);
// -d and -D change what grep does with a directory or device operand; only read and skip are plain.
const grepPlainValue = (letter, v) => !/^(?:d|D|--devices|--directories)$/.test(letter) || /^(?:read|skip)$/.test(v);
function grepStdinOnly(ops) {
  let patternGiven = false;
  const operands = [];
  let options = true;
  for (let j = 0; j < ops.length; j++) {
    const w = ops[j];
    const v = w.value;
    if (w.dynamic) return false;
    if (options && v === '--') { options = false; continue; }
    if (options && /^--./.test(v)) {
      const eq = v.indexOf('=');
      const name = eq < 0 ? v : v.slice(0, eq);
      if (eq < 0 && GREP_LONG_FLAG.has(name)) continue;
      if (!GREP_LONG_VALUE.has(name)) return false;
      let value;
      if (eq >= 0) value = v.slice(eq + 1);
      else { const next = ops[++j]; if (!next || next.dynamic) return false; value = next.value; }
      if (!grepPlainValue(name, value)) return false;
      if (name === '--regexp') patternGiven = true;
      continue;
    }
    if (options && /^-./.test(v)) {
      for (let c = 1; c < v.length; c++) {
        if (GREP_SHORT_FLAG.includes(v[c])) continue;
        if (/[0-9]/.test(v[c])) continue;
        if (!GREP_SHORT_VALUE.includes(v[c])) return false;
        let value;
        if (c + 1 < v.length) value = v.slice(c + 1);
        else { const next = ops[++j]; if (!next || next.dynamic) return false; value = next.value; }
        if (!grepPlainValue(v[c], value)) return false;
        if (v[c] === 'e') patternGiven = true;
        break;
      }
      continue;
    }
    operands.push(v);
  }
  const files = operands.slice(patternGiven ? 0 : 1);
  return files.every(f => f === '-');
}
// The grep word of a command, past an env wrapper that only sets or clears variables.
function grepWordIndex(words) {
  let k = commandIndex(words);
  if (k < 0 || !words[k] || words[k].dynamic) return -1;
  if (base(words[k].value) === 'env' && !words[k].spans.length) {
    for (k++; k < words.length; k++) {
      const v = words[k].value;
      if (words[k].dynamic) return -1;
      if (v === '-i' || v === '-' || v === '--ignore-environment' || /^[A-Za-z_]\w*=/.test(v)) continue;
      if (v === '-u' || v === '--unset') { k++; continue; }
      if (/^--unset=/.test(v)) continue;
      break;
    }
  }
  return k < words.length ? k : -1;
}
// Whether one of these characters stands in a word outside the given ranges, each [start, end).
function standsOutside(word, src, characters, ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let k = 0;
  for (let p = word.start; p < word.end; p++) {
    if (!characters.includes(src[p])) continue;
    for (; k < ranges.length && ranges[k][0] <= p; k++) covered = Math.max(covered, ranges[k][1]);
    if (p >= covered) return true;
  }
  return false;
}
const spansOf = (word) => word.spans.map(s => [s.start, s.end]);
const expandsToMany = (word, src) => standsOutside(word, src, '*?[{', spansOf(word));
function replaceSpots(text, spots, word) {
  let out = '';
  let at = 0;
  for (const [a, b] of spots.sort((x, y) => x[0] - y[0])) { out += text.slice(at, a) + word; at = b; }
  return out + text.slice(at);
}
function setAsideStdinGrep(text) {
  if (!/grep/.test(text)) return text;
  const spots = [];
  for (const f of readOnce(text).frames) {
    for (const cmd of f.cmds) {
      const words = argv(cmd);
      const k = grepWordIndex(words);
      const w = words[k];
      if (!w || w.dynamic || w.spans.length || !GREP_FAMILY.has(base(w.value))) continue;
      // An input redirect makes stdin a file, so such a grep still reads one.
      if (cmd.words.some(x => x.target && /^<(?:&|>)?$/.test(x.target))) continue;
      // A glob or brace the shell expands can turn one word into several file operands.
      if (words.some(x => expandsToMany(x, text))) continue;
      if (grepStdinOnly(words.slice(k + 1))) spots.push([w.start, w.end]);
    }
  }
  return replaceSpots(text, spots, 'stdin_filter');
}
// A recursive grep with no file operand searches the working directory, so it reads files: grep -r,
// -R or a cluster holding either, any abbreviation of --recursive or --dereference-recursive,
// -d recurse or --directories=recurse, and rgrep. Such a grep is read as cat for the strict rules.
function grepRecurses(ops) {
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    if (v === '--') return false;
    if (/^--./.test(v)) {
      const name = v.replace(/=[\s\S]*$/, '');
      if (name.length >= 3 && ('--recursive'.startsWith(name) || '--dereference-recursive'.startsWith(name))) return true;
      if (name.length >= 4 && '--directories'.startsWith(name)) {
        const value = v.includes('=') ? v.slice(v.indexOf('=') + 1) : ops[++j]?.value;
        if (/^recurse$/.test(value || '')) return true;
      }
      continue;
    }
    if (!/^-./.test(v)) continue;
    for (let c = 1; c < v.length; c++) {
      if (v[c] === 'r' || v[c] === 'R') return true;
      if (!'ABCmdDef'.includes(v[c])) continue;
      const value = c + 1 < v.length ? v.slice(c + 1) : ops[++j]?.value;
      if ((v[c] === 'd' || v[c] === 'D') && /^recurse$/.test(value || '')) return true;
      break;
    }
  }
  return false;
}
function recursiveGrepAsReader(text) {
  if (!/grep/.test(text)) return text;
  const spots = [];
  for (const f of readOnce(text).frames) {
    for (const cmd of f.cmds) {
      const words = argv(cmd);
      const k = grepWordIndex(words);
      const w = words[k];
      if (!w || w.dynamic || w.spans.length) continue;
      const name = base(w.value);
      if (name === 'rgrep' || (GREP_FAMILY.has(name) && grepRecurses(words.slice(k + 1)))) spots.push([w.start, w.end]);
    }
  }
  return replaceSpots(text, spots, 'cat');
}
// Each text as it is and with its quoted separators masked, which is often the same text.
const bothViews = (texts) => [...new Set(texts.flatMap(t => [maskTemplates(t), maskTemplates(maskSeparatorsApart(t))]))];
function recursiveGrepMatch(id, text) {
  const p = BASH_PATTERNS.find(x => x.id === id);
  // The rule needs a sink name, so a command without one is not parsed again.
  if (p.pre && !p.pre.test(text)) return false;
  const t = recursiveGrepAsReader(text);
  if (t === text) return false;
  return bothViews([t]).some(v => (!p.pre || p.pre.test(v)) && p.regex.test(v));
}

function stdinGrepMatch(p, texts) {
  const aside = texts.map(setAsideStdinGrep);
  if (aside.every((t, i) => t === texts[i])) return true;
  return bothViews(aside).some(v => (!p.pre || p.pre.test(v)) && p.regex.test(v));
}

// The bash-split view writes a quoted ; | or & as _, so "$USER;TOKEN" reads as $USER_TOKEN although
// the shell expands only $USER. spaced: the print rules must also match the command with each quoted
// separator written as a space, which keeps the words apart.
function spaceQuotedSeparators(cmd) {
  let out = '';
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '\\' && q !== "'" && i + 1 < cmd.length) { out += ch + cmd[++i]; continue; }
    if (q) { if (ch === q) q = ''; else if (/[;|&]/.test(ch)) { out += ' '; continue; } }
    else if (ch === '"' || ch === "'") q = ch;
    out += ch;
  }
  return out;
}
function spacedMatch(p, cmd) {
  const spaced = spaceQuotedSeparators(cmd);
  if (spaced === cmd) return true;
  return shellViews(spaced).some(v => p.regex.test(maskTemplates(v.text)) || p.regex.test(maskTemplates(maskSeparatorsApart(v.text))));
}

// The xargs and find -exec rules refuse any line with cat after them, whatever the cat is. That refusal
// is lifted only for a plain line taken apart at ; && and ||, when every part passes on its own:
// - a list of file names that xargs or find -exec hands to a program that prints none of their text;
// - a cat of files the line names, which must also pass checkBashCommand's rules as if sent alone.
// One word this cannot place, and the refusal stands.
const LIST_LINE = /^(?:[\w ./*'"|&;<>{}+~-]|\\[;()])+$/;
const LIST_NAME = '(?:\\.{1,2}|\\w[\\w.-]*(?:~\\d*)?|\\*{1,2}|\\*(?:\\.\\w+)+)';
// No name that starts with a dot, and * only as a whole name or before an extension.
const LIST_PATH = new RegExp('^/?' + LIST_NAME + '(?:/' + LIST_NAME + ')*/?$');
const LIST_SECRET = /env|id_|\.(?:pem|key|p12|pfx|jks|keystore)|secret|credential|token|passw|vault/i;
const LIST_SECRET_DIR = /(?:^|\/)\.(?:ssh|aws|kube|azure|docker|gnupg|gem|config\/gcloud)(?:\/|$)/i;
const LONE_CAT = /(?<!\w)(?:cat|less)(?!\w)/i;
// Every mix of these letters that holds l, L, c or q was run on BSD and GNU grep: it prints names,
// counts or nothing. An option outside this list may print lines.
const GREP_OPTION = /^(?:-[lLcqiswxnHhEF]+|--(?:files-with-matches|files-without-match|count|quiet|silent|ignore-case|word-regexp))$/;
const GREP_NO_TEXT = /^(?:-\w*[lLcq]|--(?:files|count|quiet|silent))/;
const LIST_PROGRAMS = { grep: GREP_OPTION, egrep: GREP_OPTION, fgrep: GREP_OPTION, wc: /^-[lwcm]+$/, ls: /^-[A-Za-z0-9]+$/, rm: /^-[rRfiv]+$/ };
const LIST_GIT = {
  'ls-files': /^(?:-[zcmo]|--(?:cached|modified|others|exclude-standard))$/,
  diff: /^(?:-z|--(?:name-only|cached|staged))$/,
};
// Filters read the pipe: none of these forms can name a file.
const LIST_FILTER = /^(?:(?:head|tail)(?: -(?:\d+|n ?\d+))?|sort(?: -[nru]+)?|uniq(?: -[cdu]+)?|wc(?: -[lwcm]+)?)$/;
// find's tests, with the form of the value each one takes.
const FIND_NUMBER = /^[+-]?\d+[A-Za-z]?$/;
const FIND_TESTS = {
  '-name': LIST_PATH, '-iname': LIST_PATH, '-path': LIST_PATH, '-type': /^[fdl]$/, '-maxdepth': /^\d+$/, '-mindepth': /^\d+$/,
  '-mtime': FIND_NUMBER, '-mmin': FIND_NUMBER, '-size': FIND_NUMBER,
  '-not': null, '-o': null, '-print': null, '-print0': null, '(': null, ')': null,
};

const bareWord = (w) => (w && !w.spans.length ? w.value : '');
const valuesOf = (words) => words.map(w => w.value);

// A command's words, or null when one is not plain text, may name a secret file or is a cat other than
// the command itself, or when a redirect is more than 2>&1 or one to /dev/null.
function listWords(cmd) {
  if (cmd.group || cmd.words[0].op) return null;
  const words = [];
  for (let i = 0; i < cmd.words.length; i++) {
    const w = cmd.words[i];
    if (w.op) {
      const to = cmd.words[++i];
      if (!to || !((w.op === '>' && to.value === '/dev/null') || (w.op === '>&' && /^[12]$/.test(to.value)))) return null;
      continue;
    }
    if (w.dynamic || LIST_SECRET.test(w.value) || checkFilePath(w.value, 'strict').blocked) return null;
    if (LONE_CAT.test(w.value) && (words.length || w.value !== 'cat')) return null;
    words.push(w);
  }
  return words;
}

// The program xargs or find -exec runs prints names, counts or sizes and no text of the files it is
// given. hole: it ends with {}, where the file goes.
function showsNoFileText(words, hole) {
  const name = bareWord(words[0]);
  if (!Object.hasOwn(LIST_PROGRAMS, name)) return false;
  const ops = valuesOf(words.slice(1));
  if (hole && ops.pop() !== '{}') return false;
  if (LIST_PROGRAMS[name] === GREP_OPTION && (!/^\w[\w -]*$/.test(ops.pop() || '') || !ops.some(o => GREP_NO_TEXT.test(o)))) return false;
  return ops.every(o => LIST_PROGRAMS[name].test(o));
}

function xargsShowsNoFileText(words) {
  let hole = false;
  let j = 1;
  for (; words[j] && words[j].value.startsWith('-'); j++) {
    const v = words[j].value;
    const next = words[j + 1]?.value;
    if (/^-(?:[0r]+|[nPL]\d+)$/.test(v)) continue;
    if (v === '-I{}') hole = true;
    else if (v === '-I' && next === '{}') { hole = true; j++; }
    else if (/^-[nPL]$/.test(v) && /^\d+$/.test(next)) j++;
    else return false;
  }
  return showsNoFileText(words.slice(j), hole);
}

// 'list' for a find that only prints names, 'done' for one whose -exec shows no file text, else null.
function findOutput(words) {
  // An unquoted * is the shell's to expand, and could turn into anything.
  const fits = (w, form) => !!w && form.test(w.value) && (!w.value.includes('*') || w.spans.some(s => s.start === w.start + 1 && s.end === w.end - 1));
  let j = 1;
  while (fits(words[j], LIST_PATH)) j++;
  for (; j < words.length; j++) {
    const v = words[j].value;
    if (v === '-exec') return /^[;+]$/.test(words[words.length - 1].value) && showsNoFileText(words.slice(j + 1, -1), true) ? 'done' : null;
    if (!Object.hasOwn(FIND_TESTS, v)) return null;
    if (FIND_TESTS[v] && !fits(words[++j], FIND_TESTS[v])) return null;
  }
  return 'list';
}

function listOutput(words) {
  const name = bareWord(words[0]);
  if (name === 'find') return findOutput(words);
  const values = valuesOf(words.slice(1));
  if (name === 'ls') return values.every(v => LIST_PROGRAMS.ls.test(v) || LIST_PATH.test(v)) ? 'list' : null;
  if (name !== 'git' || !Object.hasOwn(LIST_GIT, values[0] || '')) return null;
  const [sub, ...rest] = values;
  if (sub === 'diff' && !rest.slice(0, rest.concat('--').indexOf('--')).includes('--name-only')) return null;
  return rest.every(v => v === '--' || LIST_GIT[sub].test(v) || LIST_PATH.test(v)) ? 'list' : null;
}

// The path a file operand reaches from the folder the command runs in, links followed, is not one the
// file tools refuse and not in a folder of keys. An unknown folder counts as secret, and so does .. after
// a name, which leaves a linked folder by its real parent. Reading the disk here is safe: no command this
// exception accepts can create a file or a link.
function opensNoSecret(file, cwd) {
  if (!path.isAbsolute(file) && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return false;
  if (/(?:^|\/)(?!\.{1,2}\/)[^/]+\/\.\.(?:\/|$)/.test(file)) return false;
  // A path that is not there yet is judged by its name.
  const real = (p) => { try { return fs.realpathSync.native(p); } catch (e) { if (e.code === 'ENOENT') return path.resolve(p); throw e; } };
  let paths;
  try { paths = path.isAbsolute(file) ? [file, real(file)] : [path.resolve(cwd, file), real(real(cwd) + '/' + file)]; } catch { return false; }
  return paths.map(toPosixPath).every(p => !checkFilePath(p, 'strict').blocked && !LIST_SECRET_DIR.test(p) && !/^\./.test(base(p)) && !LIST_SECRET.test(base(p)));
}

// One part of the line: the words of each command of its pipeline.
function partIsHarmless(stages, text, safetyLevel, cwd) {
  const [first, ...rest] = stages;
  if (bareWord(first[0]) === 'cat') {
    const files = valuesOf(first.slice(1)).filter(v => !/^-[benstuv]+$/.test(v));
    if (!files.length || !files.every(f => LIST_PATH.test(f) && !f.includes('*') && opensNoSecret(f, cwd)) || judgeBashCommand(text, safetyLevel).blocked) return false;
  } else {
    const out = listOutput(first);
    if (!out) return false;
    if (out === 'list' && rest.length && bareWord(rest[0][0]) === 'xargs' && !xargsShowsNoFileText(rest.shift())) return false;
  }
  return rest.every(words => bareWord(words[0]) && LIST_FILTER.test(valuesOf(words).join(' ')));
}

function listReachesNoCat(cmd, safetyLevel, cwd) {
  if (!LIST_LINE.test(cmd)) return false;
  const read = readOnce(cmd);
  if (!read.sure || read.frames.length !== 1) return false;
  // Another rule that wants the line keeps it, and with it the level of the first rule.
  if (judgeBashCommand(cmd, safetyLevel, BASH_PATTERNS.filter(p => !p.unseen)).blocked) return false;
  let stages = [];
  let start = 0;
  for (const c of read.top.cmds) {
    const words = listWords(c);
    if (!words) return false;
    if (!stages.length) start = c.words[0].start;
    stages.push(words);
    if (c.op === '|') continue;
    if (!['&&', '||', ';', ''].includes(c.op) || !partIsHarmless(stages, cmd.slice(start, c.words[c.words.length - 1].end), safetyLevel, cwd)) return false;
    stages = [];
  }
  return !stages.length;
}

// cat-env, cat-ssh-key and rm-env read a line as text, so a name in a later command is taken for an
// operand of the cat or rm. Such a refusal is lifted only for a plain line of several commands that each
// pass on their own. One word this cannot place, and the refusal stands.
const NAME_RULES = new Set(['cat-env', 'cat-ssh-key', 'rm-env']);
const MAX_PLAIN_LENGTH = 4096;
const PLAIN_LINE = /^[\w ./:@+,~|&;>()[\]'"-]+$/;
// bash and zsh read 10> differently, and a plain line needs no descriptor but 1 and 2.
const OTHER_DESCRIPTOR = /(?:[03-9]|\d\d)>/;

// A command's words, or null when the shell would expand one or a redirect is more than 2>&1 or one to
// /dev/null.
function plainWords(cmd, line) {
  if (cmd.group || cmd.words[0].op) return null;
  const words = [];
  for (let i = 0; i < cmd.words.length; i++) {
    const w = cmd.words[i];
    if (w.op) {
      const to = cmd.words[++i];
      if (!to || !((w.op === '>' && to.value === '/dev/null') || (w.op === '>&' && /^[12]$/.test(to.value)))) return null;
    } else if (w.dynamic || expandsToMany(w, line)) return null;
    else words.push(w);
  }
  return words;
}

// The parts of a plain line between ; && and ||, each { text, stages } with the words of every command of
// its pipeline, or null when the line is not plain.
function plainParts(line, characters = PLAIN_LINE) {
  if (line.length > MAX_PLAIN_LENGTH || !characters.test(line) || OTHER_DESCRIPTOR.test(line)) return null;
  const read = readOnce(line);
  if (!read.sure || read.frames.length !== 1) return null;
  const parts = [];
  let stages = [];
  let start = 0;
  let op = '';
  for (const c of read.top.cmds) {
    const words = plainWords(c, line);
    if (!words) return null;
    if (!stages.length) start = c.words[0].start;
    stages.push(words);
    op = c.op;
    if (op === '|') continue;
    if (!['&&', '||', ';', ''].includes(op)) return null;
    parts.push({ text: line.slice(start, c.words[c.words.length - 1].end), stages });
    stages = [];
  }
  return op === '' || op === ';' ? parts : null;
}

// A second hard link may be another name of a secret file, and only a missing file has no names to count.
function hasOneName(file, cwd) {
  try {
    const stat = fs.statSync(path.isAbsolute(file) ? file : cwd + '/' + file);
    return !stat.isFile() || stat.nlink === 1;
  } catch (e) { return e.code === 'ENOENT'; }
}
const opensPlainFile = (cwd) => (v) => LIST_PATH.test(v) && opensNoSecret(v, cwd) && hasOneName(v, cwd);
const printsFiles = (option) => (args, cwd) => {
  const files = args.filter(v => !option.test(v));
  return files.length > 0 && files.every(opensPlainFile(cwd));
};
const withoutCount = (args) => (args[0] === '-n' && /^\d+$/.test(args[1] || '') ? args.slice(2) : args);
const headOrTail = (args, cwd) => printsFiles(/^-n?\d+$/)(withoutCount(args), cwd);
const REMOVED_PATH = /^\/?(?:\.\/)?(?!\.{1,2}(?:\/|$))[\w.@+][\w.@+-]*(?:\/(?!\.{1,2}(?:\/|$))[\w.@+-]+)*\/?$/;
const JQ_PATH = /^\.(?:[A-Za-z_]\w*)?(?:\.[A-Za-z_]\w*|\[\d*\])*$/;
const NODE_PRINTS_VARIABLE = /^(?:console\.log\(process\.env\.([A-Za-z_]\w*)\)|process\.env\.([A-Za-z_]\w*));?$/;
// The programs a line of several commands may hold. Each one acts only on the files it names and starts no
// other program. A program that is not here could read or copy files the line does not name.
const PART_PROGRAMS = {
  cat: printsFiles(/^-[benstuv]+$/),
  head: headOrTail,
  tail: headOrTail,
  wc: printsFiles(/^-[clmw]+$/),
  ls: (args) => args.every(v => LIST_PROGRAMS.ls.test(v) || LIST_PATH.test(v)),
  mkdir: (args) => args.every(v => v === '-p' || LIST_PATH.test(v)),
  rm: (args) => args.every(v => LIST_PROGRAMS.rm.test(v) || (REMOVED_PATH.test(v) && !LIST_SECRET.test(v) && !LIST_SECRET_DIR.test(v))),
  echo: () => true,
  pwd: (args) => !args.length,
  true: (args) => !args.length,
  jq: (args, cwd) => {
    const filter = args.findIndex(v => !/^-[CMSacejrs]+$/.test(v));
    const files = args.slice(filter + 1);
    return filter >= 0 && JQ_PATH.test(args[filter]) && files.length > 0 && files.every(opensPlainFile(cwd));
  },
  // Only the code that prints one variable, and not one that echo may not print either.
  node: ([flag, code, ...more]) => {
    const m = NODE_PRINTS_VARIABLE.exec(code || '');
    return !!m && !more.length && /^(?:-e|-p|--eval|--print)$/.test(flag) && !judgeBashCommand(`echo $${m[1] || m[2]}`, 'strict').blocked;
  },
};

// Only filters whose reading depends on nothing but the line, so grep is not one of them.
const filtersPipe = (words) => !!bareWord(words[0]) && (LIST_FILTER.test(valuesOf(words).join(' ')) || (words.length === 1 && words[0].value === 'cat'));

// The text check decides, at strict whatever the level is. The look at the disk for a file a command prints
// can only keep the refusal, and no program above can create a file or a link for a later command.
function partPasses({ text, stages: [first, ...rest] }, cwd) {
  const name = bareWord(first[0]);
  return Object.hasOwn(PART_PROGRAMS, name) && PART_PROGRAMS[name](valuesOf(first.slice(1)), cwd)
    && rest.every(filtersPipe) && !judgeBashCommand(text, 'strict').blocked;
}

function passesInParts(line, cwd) {
  const parts = plainParts(line);
  if (!parts || parts.length < 2) return false;
  // Another rule that wants the line keeps it.
  return !judgeBashCommand(line, 'strict', BASH_PATTERNS.filter(p => !NAME_RULES.has(p.id))).blocked && parts.every(p => partPasses(p, cwd));
}

// echo-secret-var and printf-secret-var look for a secret word anywhere in a variable's name, so AUTHOR and
// monkey count. Such a refusal is lifted only when the whole line is one echo or printf in the closed
// form below, and every expansion on it is one of these:
// - ${NAME:+word}, which prints the typed word and never the value;
// - a name made only of the ordinary words below.
// One character this cannot place, and the refusal stands. No loop fits: what its variable
// holds also depends on how the shell declared it earlier, which the line does not show.
const PRINT_RULES = new Set(['echo-secret-var', 'printf-secret-var']);
const TYPED_WORD = '[\\w .,-]+';
// zsh reads [ and most : after a bare $NAME as part of the expansion.
const PRINTED_EXPANSION = '\\$(?:[A-Za-z_]\\w*(?![\\w[]|:[^ $"])|\\{[A-Za-z_]\\w*(?::?[+-]' + TYPED_WORD + ')?\\})';
const PRINTED_WORD = '(?:[\\w.,:/@%+-]|' + PRINTED_EXPANSION + '|"(?:[\\w .,:/@%+=()#?\'-]|' + PRINTED_EXPANSION + ')*"|\'[\\w .,:/@%+=()#?-]*\')+';
// %s only: zsh reads the argument of a number format as arithmetic, which can name another variable.
const PRINTF_TEXT = '(?!-)(?:[\\w .,:/@+=()#?-]|%[s%]|\\\\[nt])*';
const PRINT_COMMAND = '(?:echo|printf +(?:"' + PRINTF_TEXT + '"|\'' + PRINTF_TEXT + '\'))(?: +' + PRINTED_WORD + ')+';
const PRINT_LINE = new RegExp('^ *' + PRINT_COMMAND + ' *$');
const EXPANSIONS = new RegExp(PRINTED_EXPANSION, 'g');
const ORDINARY_WORDS = new Set(['AUTHOR', 'AUTHORS', 'MONKEY', 'MONKEYS', 'DONKEY', 'TURKEY', 'KEYBOARD', 'KEYWORD', 'KEYWORDS', 'GIT', 'NAME', 'NAMES', 'EMAIL', 'DATE', 'COUNT', 'TOTAL']);
// TOKENS alone, or after the name of a service, can be a list of secrets. Beside only these it is a number.
const COUNT_WORDS = new Set(['USED', 'LEFT', 'REMAINING', 'COUNT', 'TOTAL', 'MAX', 'LIMIT']);

function isOrdinaryName(name) {
  const parts = name.split('_');
  // One case per part, so a camel case name is not taken for one word.
  if (!parts.every(s => /^(?:[A-Z]+|[A-Z]?[a-z]+)$/.test(s))) return false;
  const words = parts.map(s => s.toUpperCase());
  const rest = words.filter(w => w !== 'TOKENS');
  return rest.length > 0 && rest.every(w => (rest.length < words.length ? COUNT_WORDS : ORDINARY_WORDS).has(w));
}

function printsNoSecret(line) {
  if (line.length > MAX_PLAIN_LENGTH || !PRINT_LINE.test(line)) return false;
  // Another rule that wants the line keeps it.
  if (judgeBashCommand(line, 'strict', BASH_PATTERNS.filter(p => !PRINT_RULES.has(p.id))).blocked) return false;
  return line.match(EXPANSIONS).every(e => {
    const [, name, op] = /^\$\{?(\w+)(?::?([+-]))?/.exec(e);
    return op === '+' || isOrdinaryName(name);
  });
}

// The two curl rules read a line as text, so secrets or credentials in the address is taken for a file that
// is sent. Such a refusal is lifted only for a line that is one plain curl in the closed form below, and the
// rules above decide it: they must allow the same line with each part of the address's path that is exactly
// one of these two words replaced by an ordinary one. Nothing else on the line is set aside.
const CURL_RULES = new Set(['curl-upload-env', 'curl-post-secrets']);
const MAX_CURL_LENGTH = 1024;
const PLAIN_CURL = /^[\w ./:@+,|&;()[\]{}=%'"-]+$/;
const QUIET_REDIRECT = /(?<= )(?:2>&1|[12]?> *\/dev\/null)(?= |$)/g;
// The scheme is required: without one, a proto-default in a .curlrc can make the address a local file.
const CURL_ADDRESS = /^https?:\/\/[A-Za-z0-9][\w.-]*(?::\d{1,5})?(?:\/[\w.-]+)*\/?$/;
const CURL_SWITCH = new Set(['--silent', '--show-error', '--fail', '--include', '--insecure', '--location', '--compressed']);
const CURL_LONG = { '--request': 'X', '--data': 'd', '--data-raw': 'd', '--data-binary': 'd', '--data-ascii': 'd', '--json': 'd', '--header': 'H', '--output': 'o', '--write-out': 'w', '--url': 'url' };
const CURL_SHORT = /^-(?=.)([sSfikL]*)(?:([XdHow])(.*))?$/;
const CURL_VALUE = {
  X: /^(?:GET|POST|PUT|PATCH|DELETE)$/,
  d: /^(?![-<=])/,
  H: /^(?:content-type|accept): ?[\w.+-]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/i,
  o: /^\/dev\/null$/,
  w: /^%\{http_code\}$/,
  url: CURL_ADDRESS,
};
const SECRET_FOLDER = /(?:^|\/)\.?(?:secrets?|credentials?)(?:\.\w+)?\//i;

// The rules read the name of a body file and never the disk. This looks at the file: an existing regular
// file with one name, not a link, whose real path does not look secret.
function isPlainBodyFile(file, cwd) {
  if (LIST_SECRET.test(file) || !opensPlainFile(cwd)(file)) return false;
  try {
    const typed = path.resolve(fs.realpathSync.native(path.isAbsolute(file) ? '/' : cwd), file);
    const stat = fs.lstatSync(typed);
    const real = fs.realpathSync.native(typed);
    return stat.isFile() && stat.nlink === 1 && (real === typed || !LIST_SECRET.test(real))
      && ![typed, real].map(toPosixPath).some(p => SECRET_FOLDER.test(p) || /^\/(?:dev|proc)\//.test(p));
  } catch { return false; }
}

// The values a plain curl is given, each { kind, value, word }, or null when one is not of the closed form.
function curlValues(words) {
  const out = [];
  for (let j = 1; j < words.length; j++) {
    let word = words[j];
    let { value } = word;
    let kind = 'url';
    if (value.startsWith('-')) {
      if (CURL_SWITCH.has(value)) continue;
      const short = CURL_SHORT.exec(value);
      if (short && !short[2]) continue;
      kind = short ? short[2] : Object.hasOwn(CURL_LONG, value) ? CURL_LONG[value] : '';
      if (!kind) return null;
      if (short && short[3]) value = short[3];
      else if ((word = words[++j])) ({ value } = word);
      else return null;
    }
    if (!CURL_VALUE[kind].test(value)) return null;
    out.push({ kind, value, word });
  }
  return out;
}

// The file tools' own check, on every path that starts and ends at a name in the text.
function namesProtectedFile(text) {
  const names = text.replace(/[^\w.-]+/g, '/');
  for (let i = 1; i <= names.length; i++) {
    if ((i === names.length || names[i] === '/') && secretPath(names.slice(0, i), null, { safetyLevel: 'strict' }, true)) return true;
  }
  return false;
}

function onlyAddressMatches(line, safetyLevel, cwd) {
  if (line.length > MAX_CURL_LENGTH) return false;
  const bare = line.replace(QUIET_REDIRECT, m => ' '.repeat(m.length));
  const parts = plainParts(bare, PLAIN_CURL);
  if (!parts || parts.length !== 1 || parts[0].stages.length !== 1) return false;
  const [words] = parts[0].stages;
  // Inside quotes that text is no redirect.
  if (words.some(w => line.slice(w.start, w.end) !== bare.slice(w.start, w.end))) return false;
  const values = bareWord(words[0]) === 'curl' && curlValues(words);
  const addresses = values && values.filter(v => v.kind === 'url');
  if (!addresses || addresses.length !== 1) return false;
  const [{ value: address, word: { start, end } }] = addresses;
  const typed = line.slice(start, end);
  if (![address, `"${address}"`, `'${address}'`].includes(typed)) return false;
  const neutral = address.split('/').map((s, i) => (i > 2 && /^(?:secrets|credentials)$/.test(s) ? 'items' : s)).join('/');
  const neutralLine = line.slice(0, start) + typed.replace(address, neutral) + line.slice(end);
  if ([safetyLevel, 'strict'].some(l => judgeBashCommand(neutralLine, l).blocked)) return false;
  // The curl rules see a word only behind an upload option or -X POST. Asked again with every value behind
  // both, they give one answer for every order of the options.
  const behind = values.map(v => ` '${(v.kind === 'url' ? neutral : v.value).replace(/'/g, '_')}'`).join('');
  if (judgeBashCommand(`curl -X POST -d @body${behind}`, 'strict').blocked) return false;
  // They do not read a typed body or an address for the names of protected files.
  if (namesProtectedFile(values.map(v => v.value).join('/'))) return false;
  // A .curlrc can save the reply under the address's last name.
  if (checkFilePath(`${cwd}/${remoteName(address)}`, 'strict').blocked) return false;
  return values.every(v => v.kind !== 'd' || !v.value.startsWith('@') || isPlainBodyFile(v.value.slice(1), cwd));
}

// Text a heredoc writes to a script stays on the line for the rules, because a later call can run the script
// and no rule sees its text again. The patterns then name what the text does as if this command did it. The
// functions below change the reason of such a refusal and nothing else: never the verdict, id or level.
const SCRIPT_NAME = /\.(?:sh|bash|zsh|ksh|command)$/;
// The cost of the rules grows faster than the text, and a reason is not worth a guard that runs out of time.
const MAX_SCRIPT_LENGTH = 8192;
const OTHER_NUMBER = /(?:^|\s)\d+[<>]+[|&-]?\s*$/;
// Each of these matches from a cat, or a program like it, to the name of a file.
const FILE_NAME_RULES = new Set(['cat-env', 'cat-ssh-key', 'cat-aws-creds', 'cat-secrets-file', 'cat-netrc']);

// The path a heredoc's text is written to by cat > file, tee file or cat | tee file, when it is one that
// lineIsPlain calls a script. '' in every other form, and when the shell expands the text as it is written.
function writtenScript(h, src) {
  if (h.frame.parent || (!h.quoted && /[$`\\]/.test(src.slice(h.bodyStart, h.bodyEnd)))) return '';
  for (let cmd = h.cmd; cmd; cmd = cmd.op === '|' ? h.frame.cmds[cmd.index + 1] : null) {
    const targets = cmd.words.filter(w => w.target);
    const inputs = targets.filter(w => !WRITE_REDIRECT.has(w.target));
    if (cmd.group || inputs.length !== (cmd === h.cmd ? 1 : 0) || targets.some(w => OTHER_NUMBER.test(src.slice(cmd.words[0].start, w.start)))) return '';
    const args = argv(cmd).slice(1);
    const name = bareWord(cmd.words[0]);
    const outputs = targets.filter(w => WRITE_REDIRECT.has(w.target));
    if (name === 'tee') return args.map(w => w.value).find(v => !v.startsWith('-') && scriptPath(v)) || '';
    if (name !== 'cat' || args.length || outputs.length > 1) return '';
    if (outputs.length) return /^>[>|]?$/.test(outputs[0].target) && scriptPath(outputs[0].value) ? outputs[0].value : '';
  }
  return '';
}

// The verdict with a reason that names the text of the script, when the same line without that text passes.
// Only the rule that decided the verdict is asked about the text, so the reason is never that of another one.
function namesScriptText(cmd, safetyLevel, verdict) {
  const rule = BASH_PATTERNS.find(p => p.id === verdict.pattern.id);
  if (!rule || cmd.length > MAX_SCRIPT_LENGTH) return verdict;
  const read = readOnce(cmd);
  if (!read.sure) return verdict;
  const scripts = [];
  let rest = '';
  let at = 0;
  for (const h of read.heredocs) {
    const file = writtenScript(h, cmd);
    if (!file) continue;
    rest += cmd.slice(at, h.bodyStart);
    at = h.bodyEnd;
    scripts.push({ file, text: cmd.slice(h.bodyStart, at), before: rest, delim: h.delim });
  }
  if (!scripts.length || judgeBashCommand(rest + cmd.slice(at), safetyLevel).blocked) return verdict;
  const matches = (text) => judgeBashCommand(text, safetyLevel, [rule]).pattern?.id === rule.id;
  let matched = '';
  if (scripts.some(s => matches(s.text))) matched = 'matched this rule';
  // The line passes without the text and matches when it ends with it, so the name is in the text.
  else if (FILE_NAME_RULES.has(rule.id) && scripts.some(s => matches(s.before + s.text + s.delim))) matched = 'holds a name this rule covers';
  if (!matched) return verdict;
  const kind = scripts.every(s => SCRIPT_NAME.test(s.file)) ? 'script' : 'file';
  return { blocked: true, pattern: { ...verdict.pattern, reason: `The text of the ${kind} this command writes ${matched}: ${verdict.pattern.reason}. Text written to a script, hook, shell profile or system file is checked, because it can run later.` } };
}

// The line as the rules have always read it is judged first. A question about one reading gives way to
// a denial of another, so an ask set for one level never softens a denial.
const asks = (pattern) => ASK[pattern.level] === true && !pattern.neverAsk;
const isDenied = ({ blocked, pattern }) => blocked && !asks(pattern);

// cwd: the folder the command runs in, when the caller knows it.
function checkBashCommand(cmd, safetyLevel = SAFETY_LEVEL, cwd = undefined) {
  lastRead.clear();
  return withRoom(cmd || '', () => checkReadings(cmd, safetyLevel, cwd), () => ({ blocked: true, pattern: TOO_MUCH_TEXT }));
}

function checkReadings(cmd, safetyLevel, cwd) {
  let verdict = checkReading(cmd, safetyLevel, cwd);
  if (isDenied(verdict) || !cmd) return verdict;
  for (const line of otherReadings(cmd, cmd.replace(/\\\r?\n\s*/g, ' '))) {
    const other = checkReading(line, safetyLevel, cwd);
    if (!other.blocked || (verdict.blocked && !isDenied(other))) continue;
    verdict = { blocked: true, pattern: { ...other.pattern, reason: `${other.pattern.reason}. ${OTHER_READING_NOTE}` } };
    if (isDenied(verdict)) break;
  }
  return verdict;
}

function checkReading(cmd, safetyLevel, cwd) {
  const verdict = judgeBashCommand(cmd, safetyLevel);
  if (!verdict.blocked) return verdict;
  const { id, unseen } = verdict.pattern;
  const lifted = unseen ? listReachesNoCat(cmd, safetyLevel, cwd)
    : PRINT_RULES.has(id) ? printsNoSecret(cmd)
      : CURL_RULES.has(id) ? onlyAddressMatches(cmd, safetyLevel, cwd) : NAME_RULES.has(id) && passesInParts(cmd, cwd);
  return lifted ? { blocked: false, pattern: null } : namesScriptText(cmd, safetyLevel, verdict);
}

function judgeBashCommand(cmd, safetyLevel, rules = BASH_PATTERNS) {
  if (!cmd) return { blocked: false, pattern: null };
  cmd = cmd.replace(/\\\r?\n\s*/g, ' ');
  const threshold = LEVELS[safetyLevel] || 2;
  const read = shellViews(cmd);
  const texts = read.map(v => v.text);
  // Each view is read as is and with a ; | & or newline inside quotes blanked, so quoted text before a
  // secret variable does not end a match early. quoted: the rule also reads the shared masked copy.
  // also: a check in code.
  const views = bothViews(texts);
  const quoted = [...new Set([...views, ...read.map(v => maskTemplates(v.masked))])];
  let rule = rules.find(p => LEVELS[p.level] <= threshold
    && ((p.quoted ? quoted : views).some(v => (!p.pre || p.pre.test(v)) && p.regex.test(v)) || (p.also && texts.some(t => p.also(t))))
    && (!p.stdinGrep || stdinGrepMatch(p, texts))
    && (!p.spaced || spacedMatch(p, cmd)));
  if (rule && rule.unseen && !views.some(v => /\.env/i.test(v))) rule = { ...rule, reason: rule.unseen };
  // env-dump also reads each command in code, so a dump anywhere in the line counts.
  const dump = BASH_PATTERNS.find(p => p.id === 'env-dump');
  if (!rule && LEVELS[dump.level] <= threshold && texts.some(dumpsEnvironment)) rule = dump;
  const quotedGlobs = literalGlobs(texts[0]);
  let hit = null;
  texts.forEach((text, i) => { hit = stronger(hit, secretFileAccess(text, safetyLevel, i ? quotedGlobs : null)); });
  if (!rule) return hit ? { blocked: true, pattern: hit } : { blocked: false, pattern: null };
  // The rule keeps its id, but a more severe file in the same command sets the level, so an ask
  // configured for one level never softens the denial another level calls for.
  if (hit && LEVELS[hit.level] < LEVELS[rule.level]) return { blocked: true, pattern: { ...rule, level: hit.level, reason: `${rule.reason}; ${hit.reason}` } };
  return { blocked: true, pattern: rule };
}

// The more severe of two hits; the earlier one on a tie.
function stronger(a, b) {
  return !a || (b && LEVELS[b.level] < LEVELS[a.level]) ? b || a : a;
}

// The shell route to a file the file tools guard: each command's file
// operands, redirect targets and upload arguments are checked against
// SENSITIVE_FILES, so a shell command reaches no file that Read or Write refuses.
const FILE_ACCESS = {
  read:   { id: 'read-secret-file',   reason: 'Reading a secret file' },
  write:  { id: 'write-secret-file',  reason: 'Writing to a secret file' },
  source: { id: 'source-secret-file', reason: 'Loading a secret file into the shell' },
  copy:   { id: 'copy-secret-file',   reason: 'Copying, moving or deleting a secret file' },
  send:   { id: 'send-secret-file',   reason: 'Sending a secret file off the machine' },
};
// Commands that print or decode the files they are given.
const FILE_READERS = new Set(['cat', 'tac', 'nl', 'head', 'tail', 'less', 'more', 'most', 'bat', 'batcat', 'view',
  'sed', 'awk', 'gawk', 'mawk', 'nawk', 'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'jq', 'yq', 'gojq',
  'sort', 'uniq', 'cut', 'paste', 'fold', 'fmt', 'column', 'rev', 'pr', 'expand', 'unexpand', 'iconv',
  'strings', 'od', 'xxd', 'hexdump', 'hd', 'base64', 'base32', 'basenc', 'uuencode', 'dd', 'diff', 'sdiff', 'comm', 'join']);
// The first operand is a pattern, script or filter unless a flag supplies one.
const PATTERN_FIRST = /^(?:grep|egrep|fgrep|zgrep|rg|ag|ack|sed|awk|gawk|mawk|nawk|jq|yq|gojq)$/;
const PATTERN_FLAG = /^(?:-[ef]|--(?:regexp|file|expression|from-file)\b)/;
// -e and -f read as getopt does: the value is the rest of the word, or the next word when the letter
// ends the word. -e's value is the pattern or script and names no file; -f's value is a file that is
// read. sed's -i takes only an attached suffix, so it ends the word.
const CLUSTER_VALUES = { grep: 'ef', egrep: 'ef', fgrep: 'ef', zgrep: 'ef', rg: 'ef', sed: 'ef' };
const PATTERN_LONG = /^--(?:regexp|expression)$/;
const FILE_LONG = /^--file$/;
const FILE_COPIERS = new Set(['cp', 'mv', 'rm', 'ln', 'unlink', 'install', 'truncate', 'shred']);
// Commands that write the files they are given, like tee.
const FILE_WRITERS = new Set(['tee', 'sponge']);
const FILE_SENDERS = new Set(['scp', 'rsync', 'sftp']);
// Options whose next word is a value (an identity file is used, not sent).
const OPTION_VALUE = { scp: /^-[iFoPclSJD]$/, sftp: /^-[iFoPclSJDBRs]$/, rsync: /^-[eT]$/, truncate: /^-[sr]$/ };
// Wrappers that run the command after them, with their options that take a value.
const WRAPPERS = {
  sudo: /^-[ugpCDhrRtTU]$/, doas: /^-[uC]$/, env: /^-[uCS]$/, nice: /^-n$/, ionice: /^-[cnpP]$/,
  stdbuf: /^-[ioe]$/, timeout: /^-[sk]$/, exec: /^-a$/, time: /^-[fo]$/, command: null, builtin: null, nohup: null,
};
const CURL_SHORT_VALUE = 'AbcCdDeEFHKmoPQrtTuUwxXyYz';
// --data-raw sends its value as typed: an @ there names no file.
const CURL_UPLOAD_LONG = /^--(?:data(?:-binary|-ascii|-urlencode)?|json|form|upload-file|url-query)$/;
const CURL_LITERAL_LONG = /^--data-raw$/;
const WGET_UPLOAD_LONG = /^--(?:post|body)-file$/;
const GLOB_SECRET = new RuleRegExp('(?:^|\\/)' + SECRET_GLOB);
const SECRET_DIRS = [
  { level: 'critical', regex: /(?:^|\/)\.(?:ssh|aws|kube)\/?$/, reason: 'Directory of keys and credentials' },
  { level: 'high', regex: /(?:^|\/)\.(?:azure|docker|config\/gcloud)\/?$/, reason: 'Directory of credentials' },
];

function unwrapCommand(words, k) {
  while (k < words.length && !words[k].dynamic && Object.hasOwn(WRAPPERS, base(words[k].value))) {
    const name = base(words[k].value);
    const takesValue = WRAPPERS[name];
    for (k++; k < words.length && /^-./.test(words[k].value); k++) {
      if (words[k].value === '--') { k++; break; }
      if (takesValue && takesValue.test(words[k].value)) k++;
    }
    if (name === 'env') while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k].value)) k++;
    if (name === 'timeout') k++;
  }
  return k;
}

// A * or ? that the shell expands: outside quotes, escapes and substitutions.
const activeGlob = (word, src) => standsOutside(word, src, '*?',
  spansOf(word).concat(word.parts.filter(x => typeof x !== 'string').map(x => [x.from, x.to + 1])));

// Glob-shaped words of the typed command whose * or ? is quoted or escaped, by
// value and count. The bash-split view drops those quotes, so it must not
// expand them again; a program run by sh -c or eval adds words of its own.
function literalGlobs(text) {
  const out = new Map();
  const read = readOnce(text);
  for (const f of read.frames) for (const cmd of f.cmds) for (const w of cmd.words) {
    if (!w.op && /[*?]/.test(w.value) && GLOB_SECRET.test(w.value) && !activeGlob(w, text)) out.set(w.value, (out.get(w.value) || 0) + 1);
  }
  return out;
}

function secretPath(value, word, ctx, dirs) {
  if (!value) return null;
  const file = checkFilePath(value, ctx.safetyLevel);
  return file.blocked ? file.pattern : secretFolder(value, word && /[*?]/.test(value) ? word : null, ctx, dirs, (regex) => regex.test(value));
}
function secretFolder(value, word, ctx, dirs, matches) {
  const threshold = LEVELS[ctx.safetyLevel] || 2;
  if (word && matches(GLOB_SECRET) && activeGlob(word, ctx.src) && !(ctx.literal.size && ctx.literal.has(value))) {
    return { level: 'critical', reason: 'A glob that can match a secret file' };
  }
  if (dirs) return SECRET_DIRS.find(d => LEVELS[d.level] <= threshold && matches(d.regex)) || null;
  return null;
}

// secretPath for the names in one folder. A command can name one long folder and many files in it, so a
// long folder is read once and each name goes on from its end. tidy: /. parts and slashes at the end of a
// path go, and a name with ~ is not in the folder.
const LONG_FOLDER = 256; // a shorter one costs less to read again than the rules cost to prepare
let fileRules = null;
let folderRules = null;
function inFolder(dir, tidy = false) {
  const plain = (path) => (tidy ? path.replace(/\/\.(?=\/|$)/g, '') : path);
  const folder = dir ? plain(withoutEndSlashes(dir)) : '';
  let ends = null; // where the rules are after the folder
  return (name, word, ctx, dirs) => {
    if (!dir || name.startsWith('/') || (tidy && name.startsWith('~'))) return secretPath(tidy ? withoutEndSlashes(plain(name)) || name : name, word, ctx, dirs);
    const rest = tidy ? withoutEndSlashes(plain(`/${name}`)) : `/${name}`;
    if (folder.length <= LONG_FOLDER) return secretPath((rest ? folder + rest : withoutEndSlashes(folder)) || name, word, ctx, dirs);
    if (!ends) {
      fileRules ??= { rules: [...ALLOWLIST, ...SENSITIVE_FILES.map((p) => p.regex)] };
      folderRules ??= { rules: [GLOB_SECRET, ...SECRET_DIRS.map((d) => d.regex)] };
      for (const of of [fileRules, folderRules]) of.start ??= new SharedStart(of.rules);
      ends = { file: fileRules.start.read(toPosixPath(folder)), folder: folderRules.start.read(folder) };
    }
    // The folder itself, which no more than one answer is needed for.
    if (!rest) return (ends.itself ??= { is: secretPath(withoutEndSlashes(folder) || name, word, ctx, dirs) }).is;
    const at = ({ start, rules }, point, text) => {
      const matched = start.matchedAt(start.read(text, point));
      return (regex) => matched.has(rules.indexOf(regex));
    };
    const isFile = at(fileRules, ends.file, toPosixPath(rest));
    const file = ALLOWLIST.some(isFile) ? null : sensitiveFile(isFile, ctx.safetyLevel);
    return file || secretFolder(folder + rest, word, ctx, dirs, at(folderRules, ends.folder, rest));
  };
}

// The file named by a curl or wget upload argument: -T file, -d @file,
// --data-urlencode name@file, -F name=@file or name=<file.
function uploadedFile(value, kind) {
  if (kind === 'T') return value;
  const at = /^(?:[^@<=]*=)?[@<]([^;]+)/.exec(value) || (kind === 'urlencode' && /^[^@=]*@([^;]+)/.exec(value));
  return at && at[1] !== '-' ? at[1] : null;
}

function uploadArgs(name, ops) {
  const out = [];
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    const long = /^(--[\w-]+)(?:=([\s\S]*))?$/.exec(v);
    if (long) {
      const upload = name === 'wget' ? WGET_UPLOAD_LONG.test(long[1]) : CURL_UPLOAD_LONG.test(long[1]);
      if (!upload) {
        if (name === 'curl' && CURL_LITERAL_LONG.test(long[1]) && long[2] === undefined) j++;
        continue;
      }
      const value = long[2] !== undefined ? long[2] : ops[++j]?.value;
      const kind = name === 'wget' || long[1] === '--upload-file' ? 'T' : long[1] === '--data-urlencode' ? 'urlencode' : 'body';
      out.push({ value, kind, word: ops[j] });
      continue;
    }
    if (name !== 'curl' || !/^-[A-Za-z]/.test(v)) continue;
    for (let c = 1; c < v.length; c++) {
      if (!CURL_SHORT_VALUE.includes(v[c])) continue;
      const value = c + 1 < v.length ? v.slice(c + 1) : ops[++j]?.value;
      if ('dFT'.includes(v[c])) out.push({ value, kind: v[c] === 'T' ? 'T' : 'body', word: ops[j] });
      break;
    }
  }
  return out.map(u => ({ value: u.value && uploadedFile(u.value, u.kind), word: u.kind === 'T' ? u.word : null }));
}

// Code given to an interpreter on the command line (python -c, node -e, ruby -e, perl -e, php -r)
// or in a heredoc opens a file by naming it in a string literal: open('.env'), File.read(".env").
// Literals are read with the forms these languages use for a constant: quotes, Python's adjacent
// literals and + joins ('.e' 'nv'), and Ruby's and Perl's %q(), %Q{}, q() and qq{}. A literal counts
// only when the code can reach a file or another program; code that only prints or formats a string
// such as print('.env') opens nothing. With such code, a protected file named as an argument counts.
const INTERPRETER = /^(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|bun|deno|ruby|perl|php|lua[0-9.]*|luajit|Rscript|osascript|julia|pwsh|powershell)(?:\.exe)?$/i;
// Bounded lengths keep the scan linear on a long run of unclosed openers.
const CODE_QUOTED = /(['"`])((?:\\[\s\S]|(?!\1)[^\\\n]){0,512})\1|%[qQ]?([(\[{<])([^)\]}>]{0,512})[)\]}>]|\bq{1,2}([(\[{<])([^)\]}>]{0,512})[)\]}>]/g;
const CODE_FILE_API = /\b(?:open\w*|read\w*|load\w*|Path|path\w*|File\w*|fs|require|import|__import__|IO|io|stream\w*|cat|copy\w*|move|exec\w*|system|subprocess|spawn\w*|popen\w*|eval|getattr|compile|os|sys|shutil|pathlib|glob\w*|fopen|file\w*|slurp|include\w*|source|dofile|loadfile|Deno|Bun|fetch|http\w*|url\w*|socket|send|write\w*|ARGV|ARGF|argv|STDIN|stdin|qx|Kernel|public_send|method|instance_eval|class_eval|binding|globals|vars|builtins|ctypes|mmap|codecs|pickle|marshal|dotenv|environ|getenv|ENV|curl|Get-Content|gc|type|do)\b|`|<\w*>|%x/;
// PowerShell cmdlet and alias names are case-insensitive.
const CODE_FILE_API_PWSH = /\b(?:get-content|set-content|add-content|out-file|copy-item|move-item|invoke-expression|iex|start-process|invoke-webrequest|iwr|invoke-restmethod|irm|import-module|select-string|gc|type|cat)\b|\[(?:system\.)?io\.file\]/i;
function codeLiterals(code) {
  const parts = [];
  for (const m of code.matchAll(CODE_QUOTED)) parts.push({ v: m[2] ?? m[4] ?? m[6] ?? '', from: m.index, to: m.index + m[0].length });
  const out = parts.map(p => p.v);
  out.parts = parts.length;
  // Adjacent literals, or literals joined by +, make one string.
  for (let i = 0; i < parts.length; i++) {
    let joined = parts[i].v;
    for (let j = i + 1; j < parts.length && j < i + 16; j++) {
      if (!/^\s*(?:\+\s*)?$/.test(code.slice(parts[j - 1].to, parts[j].from))) break;
      joined += parts[j].v;
      out.push(joined);
    }
  }
  return out;
}
// A string the code evaluates (Python exec, eval, compile; JavaScript eval, Function, vm.runIn*;
// Ruby eval and instance_eval; Perl eval; PHP eval) is code too, so the literals inside it count.
const CODE_EVAL = /\b(?:exec|eval|compile|Function|runIn\w*Context|runInThisContext|instance_eval|class_eval|module_eval)\b/;
function codeReads(code, take, ctx) {
  if (!CODE_FILE_API.test(code) && !CODE_FILE_API_PWSH.test(code) && !CODE_EVAL.test(code)) return false;
  const evaluates = CODE_EVAL.test(code);
  const seen = new Set();
  const check = (text, depth) => {
    const lits = codeLiterals(text);
    lits.forEach((lit, i) => {
      if (seen.has(lit)) return;
      seen.add(lit);
      const v = lit.replace(/^[+<>]+\s*/, '').trim();
      if (v && v.length < 512) take('read', secretPath(v, null, ctx));
      // A single literal that can hold another literal is read again as code.
      if (evaluates && depth < 2 && i < lits.parts && /['"`%q]/.test(lit)) check(lit.replace(/\\(['"`\\])/g, '$1'), depth + 1);
    });
  };
  check(code, 0);
  return true;
}
// The operations that open or run something named by the program's own arguments.
const CODE_OPENS = /\b(?:open\w*|read\w*|load\w*|Path|File\w*|fs|IO|stream\w*|cat|copy\w*|move|exec\w*|system|subprocess|spawn\w*|popen\w*|eval|fopen|file\w*|slurp|include\w*|source|dofile|loadfile|ARGF|Get-Content|gc|type)\b|`|<\w*>|%x/i;

// The words an interpreter runs as code: python -c, node -e/-p/--eval/--print, ruby -e, perl -e/-E
// (also in a cluster such as -ne), php -r, lua, Rscript, osascript and julia -e, pwsh -c or -Command,
// deno eval. Each interpreter's options that take a value consume it first (python -W once, -Wonce,
// -X; perl -I, -M; node -r ...), so a letter inside a value is never read as a flag. pwsh parameters
// are case-insensitive and may be abbreviated.
const INTERP_OPTIONS = [
  [/^(?:python|pypy)/, { code: 'c', value: 'WXQm' }],
  [/^(?:node|nodejs|bun)$/, { code: 'ep', value: 'rC', long: /^--(?:require|import|loader|experimental-loader|conditions|input-type|title|env-file)$/ }],
  [/^ruby$/, { code: 'e', value: 'IrCEFx' }],
  [/^perl$/, { code: 'eE', value: 'IMmxil0CdD' }],
  [/^php$/, { code: 'r', value: 'cdfzt' }],
  [/^(?:lua|luajit)/, { code: 'e', value: 'l' }],
  [/^osascript$/, { code: 'e', value: 'ls' }],
  [/^julia$/, { code: 'eE', value: 'LJCpt' }],
  [/./, { code: 'e', value: '' }],
];
// PowerShell takes paths as bare words: Get-Content .env, gc .env, (cat ~/.ssh/id_rsa). Every word
// after a file cmdlet or alias in the same statement, other than a -Parameter, is checked as a path.
const PWSH_FILE_CMDLET = /^(?:get-content|gc|cat|type|select-string|sls|copy-item|copy|cp|cpi|move-item|move|mv|mi|get-item|gi|set-content|sc|add-content|ac|out-file|import-csv|ipcsv|import-clixml|get-filehash|format-hex|fhx|remove-item|rm|del|erase|ri|invoke-item|ii|import-module|ipmo)$/i;
function pwshBarewords(code, take, ctx) {
  for (const statement of code.split(/[;|\n(){}]+/)) {
    let after = false;
    for (const token of statement.trim().split(/\s+/)) {
      if (!token) continue;
      if (!after) { if (PWSH_FILE_CMDLET.test(token)) after = true; continue; }
      if (/^-[A-Za-z]/.test(token)) continue;
      const v = token.replace(/^['"]|['"],?$/g, '');
      if (v) take('read', secretPath(v, null, ctx));
    }
  }
}

function codeWords(name, ops) {
  const code = new Set();
  name = name.toLowerCase().replace(/\.exe$/, '');
  if (name === 'powershell') name = 'pwsh';
  const spec = INTERP_OPTIONS.find(([re]) => re.test(name))[1];
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    if (name === 'deno') { if (v === 'eval' && ops[j + 1]) code.add(j + 1); continue; }
    if (name === 'pwsh') {
      if (/^-(?:c|com|comm|comma|comman|command)$/i.test(v)) { if (ops[j + 1]) code.add(++j); }
      continue;
    }
    if (/^--(?:eval|print|expr)$/.test(v)) { if (ops[j + 1]) code.add(++j); continue; }
    if (/^--(?:eval|print|expr)=/.test(v)) { code.add(j); continue; }
    if (spec.long && spec.long.test(v)) { j++; continue; }
    if (/^--/.test(v)) continue;
    // A script name ends the interpreter's options; what follows is the script's argv.
    if (!/^-[A-Za-z0-9]/.test(v)) { if (code.size || /^(?:python|pypy|node|nodejs|bun|ruby|perl|php)/.test(name)) break; continue; }
    let stop = false;
    for (let c = 1; c < v.length; c++) {
      if (spec.stop && spec.stop.includes(v[c])) { stop = true; break; }
      if (spec.code.includes(v[c])) { if (c + 1 < v.length) code.add(j); else if (ops[j + 1]) code.add(++j); break; }
      if (spec.value.includes(v[c])) { if (c + 1 === v.length) j++; break; }
    }
    if (stop) break;
    // python -c ends option parsing: what follows is the program's argv.
    if (/^(?:python|pypy)/.test(name) && code.size) break;
  }
  return code;
}

// git prints a file's contents from its objects: show REV:path, cat-file -p or blob, blame, grep,
// archive, and diff, show or log with a patch. Both REV:path and a path after the revision count.
const GIT_GLOBAL_VALUE = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix|--list-cmds)$/;
// A patch is printed by default for diff and show, and with -p for log. A later -s or --no-patch
// turns it off and a later patch flag back on; --quiet prints nothing; a stat or name list alone
// replaces the patch, but not next to a patch flag.
const GIT_FORMAT = /^(?:--stat|--numstat|--shortstat|--name-only|--name-status|--summary|--raw|--dirstat|--compact-summary)(?:=|$)/;
const GIT_PATCH = /^(?:-p|-u|--patch|-U\d*|--unified(?:=\d+)?|--word-diff(?:=\w+)?|--full-diff|--patch-with-stat|--patch-with-raw|--cc|-c)$/;
// Options that take the next word as their value, so a search text or author is not read as a path.
// Options whose value is optional or must follow = (--pretty, --format, --color-moved) take nothing.
// log takes search and author text; diff and show take a pickaxe text, an order file and a filter;
// grep takes its patterns and pattern files. A count or filter must look like one to be consumed.
const GIT_LOG_VALUE = /^(?:-n|-S|-G|-O|--author|--committer|--grep|--max-count|--skip|--since|--until|--before|--after|--diff-filter)$/;
const GIT_LOG_ATTACHED = /^-([nSGO])(.+)$/;
const GIT_DIFF_VALUE = /^(?:-S|-G|-O|--diff-filter)$/;
const GIT_DIFF_ATTACHED = /^-([SGO])(.+)$/;
const GIT_GREP_VALUE = /^(?:-e|-f|--regexp|--file)$/;
const GIT_GREP_ATTACHED = /^-([ef])(.+)$/;
const gitValueFits = (flag, v) => (/^(?:-n|--max-count|--skip)$/.test(flag) ? /^\d+$/.test(v) : flag === '--diff-filter' ? /^[ACDMRTUXB*]+$/i.test(v) : true);
function gitObjectPath(v) {
  const m = /^(?:[^:]*:)([0-3]:)?(.+)$/.exec(v);
  return m && !/^[a-z][\w+.-]*:\/\//i.test(v) ? m[2] : null;
}
function gitFileAccess(ops, take, ctx) {
  let k = 0;
  while (k < ops.length && /^-/.test(ops[k].value)) {
    if (GIT_GLOBAL_VALUE.test(ops[k].value)) k++;
    k++;
  }
  const sub = ops[k]?.value;
  const args = ops.slice(k + 1);
  const logLike = sub === 'log' || sub === 'whatchanged';
  const valueOpt = sub === 'grep' ? GIT_GREP_VALUE : logLike ? GIT_LOG_VALUE : GIT_DIFF_VALUE;
  const attachedOpt = sub === 'grep' ? GIT_GREP_ATTACHED : logLike ? GIT_LOG_ATTACHED : GIT_DIFF_ATTACHED;
  const words = [];
  const flags = [];
  const values = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const v = args[i].value;
    if (options && v === '--') { options = false; continue; }
    if (options && /^-./.test(v)) {
      flags.push(v);
      const attached = attachedOpt.exec(v);
      if (attached) values.push({ flag: `-${attached[1]}`, word: { value: attached[2], spans: [], parts: [], start: 0, end: 0 }, attached: true });
      else if (valueOpt.test(v) && args[i + 1] && gitValueFits(v, args[i + 1].value)) values.push({ flag: v, word: args[++i] });
      continue;
    }
    words.push(args[i]);
  }
  const read = (v, w) => take('read', secretPath(v, w, ctx));
  const objects = () => { for (const w of words) { const p = gitObjectPath(w.value); if (p) read(p, null); } };
  const paths = (from) => { for (const w of words.slice(from)) if (!gitObjectPath(w.value)) read(w.value, w); };
  // -O names an order file that git reads.
  if (sub !== 'grep') for (const x of values) if (x.flag === '-O') { read(x.word.value, x.attached ? null : x.word); const p = gitObjectPath(x.word.value); if (p) read(p, null); }
  let patchOn = null;
  let format = false;
  let quiet = false;
  for (const f of flags) {
    if (GIT_PATCH.test(f)) patchOn = true;
    else if (f === '-s' || f === '--no-patch') patchOn = false;
    else if (GIT_FORMAT.test(f)) format = true;
    else if (f === '--quiet') quiet = true;
  }
  const patch = !quiet && patchOn === true;
  const content = !quiet && (patchOn === true || (patchOn === null && !format));
  if (sub === 'show') {
    objects();
    if (content) paths(0);
  } else if (sub === 'cat-file') {
    if (!flags.some(f => /^-[tse]$/.test(f) || /^--batch/.test(f))) objects();
  } else if (sub === 'diff' || sub === 'difftool') {
    if (content) { objects(); paths(0); }
  } else if (sub === 'log' || sub === 'whatchanged') {
    for (let i = 0; i < args.length; i++) {
      const v = args[i].value;
      if (v === '-L') { const p = gitObjectPath(args[i + 1]?.value || ''); if (p) read(p, null); i++; }
      else if (/^-L./.test(v)) { const p = gitObjectPath(v.slice(2)); if (p) read(p, null); }
    }
    if (patch) { objects(); paths(0); }
  } else if (sub === 'blame' || sub === 'annotate' || sub === 'archive') {
    objects();
    paths(0);
  } else if (sub === 'grep') {
    objects();
    // A pattern file is read; a pattern given with -e leaves every word a revision or path.
    for (const x of values) if (/^(?:-f|--file)$/.test(x.flag)) { read(x.word.value, x.attached ? null : x.word); const p = gitObjectPath(x.word.value); if (p) read(p, null); }
    for (const f of flags) if (/^--file=/.test(f)) read(f.slice(7), null);
    const given = values.some(x => /^(?:-e|-f|--regexp|--file)$/.test(x.flag)) || flags.some(f => /^(?:--regexp|--file)=/.test(f));
    paths(given ? 0 : 1);
  }
}

// Where curl and wget write what they fetch, and the other files they write: -o, -D, -c, --output,
// --output-dir and the trace files for curl; -O, -o, -a, -P and --save-cookies for wget.
const CURL_WRITE_SHORT = 'oDc';
const CURL_WRITE_LONG = /^--(?:output|dump-header|cookie-jar|trace|trace-ascii|stderr|etag-save|libcurl)$/;
const WGET_SHORT_VALUE = 'OoaPiBetTwQUYDIXlAR';
const WGET_WRITE_LONG = /^--(?:output-document|output-file|append-output|save-cookies)$/;
// The file a download is saved as when no output name is given: the last component of the URL path,
// for curl -O or --remote-name and for wget by default.
function remoteName(url) {
  const path = url.replace(/[?#][\s\S]*$/, '').replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '');
  let last = path.slice(path.lastIndexOf('/') + 1);
  try { last = decodeURIComponent(last); } catch {}
  return last && !last.includes('/') ? last : null;
}
function downloadTargets(name, ops) {
  const out = [];
  let dir = null;
  const urls = [];
  // curl pairs its -o and -O options with its URLs in order; wget's -O names one file for them all.
  const outputs = [];
  let remoteAll = false;
  let document = null;
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    const long = /^(--[\w-]+)(?:=([\s\S]*))?$/.exec(v);
    if (long) {
      const attached = long[2] !== undefined;
      if (name === 'curl' && long[1] === '--url') { const u = attached ? long[2] : ops[++j]?.value; if (u) urls.push(u); continue; }
      if (name === 'curl' && long[1] === '--remote-name') { outputs.push({ remote: true }); continue; }
      if (name === 'curl' && long[1] === '--remote-name-all') { remoteAll = true; continue; }
      const isDir = long[1] === (name === 'curl' ? '--output-dir' : '--directory-prefix');
      const isFile = name === 'curl' ? CURL_WRITE_LONG.test(long[1]) : WGET_WRITE_LONG.test(long[1]);
      if (!isDir && !isFile) continue;
      const value = attached ? long[2] : ops[++j]?.value;
      out.push({ value, word: attached ? null : ops[j], dir: isDir });
      if (isDir) dir = value;
      else if (name === 'curl' && long[1] === '--output') outputs.push({ name: value });
      else if (name === 'wget' && long[1] === '--output-document') document = value;
      continue;
    }
    if (!/^-[A-Za-z]/.test(v)) { if (!/^-/.test(v)) urls.push(v); continue; }
    const values = name === 'curl' ? CURL_SHORT_VALUE : WGET_SHORT_VALUE;
    for (let c = 1; c < v.length; c++) {
      if (name === 'curl' && v[c] === 'O') outputs.push({ remote: true });
      if (!values.includes(v[c])) continue;
      const attached = c + 1 < v.length;
      const value = attached ? v.slice(c + 1) : ops[++j]?.value;
      const isDir = name === 'wget' && v[c] === 'P';
      const isFile = name === 'curl' ? CURL_WRITE_SHORT.includes(v[c]) : 'Ooa'.includes(v[c]);
      if (isDir || isFile) {
        out.push({ value, word: attached ? null : ops[j], dir: isDir });
        if (isDir) dir = value;
        else if (name === 'curl' && v[c] === 'o') outputs.push({ name: value });
        else if (name === 'wget' && v[c] === 'O') document = value;
      }
      break;
    }
  }
  const names = [];
  if (name === 'curl') {
    urls.forEach((u, i) => {
      const o = outputs[i];
      if (o && o.name !== undefined) names.push(o.name);
      else if ((o && o.remote) || remoteAll) { const n = remoteName(u); if (n) names.push(n); }
    });
  } else if (document === null) {
    // Without -O, wget saves each URL under its last name; -o only names the log.
    for (const u of urls) { const n = remoteName(u); if (n) names.push(n); }
  }
  const saved = [];
  for (const n of names) {
    if (!n || n === '-') continue;
    saved.push(n);
  }
  return { named: out.filter(t => t.value && t.value !== '-'), saved, dir };
}

// Archivers: what goes into an archive is copied, the archive written, and an extraction writes its
// members into its directory. tar and bsdtar take a mode letter (c, r, u, x ...), a bundle without a
// dash, short clusters whose value letters take the rest of the word or the next word, and long
// options. -C changes the directory for the names after it.
const TAR_SHORT_VALUE = 'fCTXbKNLgVHIF';
const TAR_LONG_VALUE = /^--(?:file|directory|files-from|exclude-from|exclude|transform|xform|owner|group|mode|mtime|newer|newer-mtime|after-date|label|use-compress-program|format|blocking-factor|record-size|suffix|to-command|checkpoint-action|index-file|listed-incremental|volno-file|info-script|new-volume-script|rmt-command|rsh-command|strip-components|tape-length|starting-file)$/;
const TAR_LONG_MODE = { '--create': 'c', '--append': 'r', '--update': 'u', '--concatenate': 'A', '--catenate': 'A', '--extract': 'x', '--get': 'x', '--list': 't', '--diff': 'd', '--compare': 'd', '--delete': 'D' };
const COMPRESSORS = new Set(['gzip', 'gunzip', 'pigz', 'bzip2', 'bunzip2', 'pbzip2', 'xz', 'unxz', 'lzma', 'unlzma', 'zstd', 'unzstd', 'lz4', 'lzip', 'compress']);
function archiveAccess(name, ops, take, ctx) {
  if (name === 'tar' || name === 'bsdtar') {
    let mode = null;
    let check = inFolder(null, true);
    let archive = null;
    const operands = [];
    const dirs = [];
    const value = (letter, v, word) => {
      if (letter === 'f') archive = { v, word };
      else if (letter === 'C') { check = inFolder(v, true); dirs.push({ v, word }); }
      else if (letter === 'T' || letter === 'X') take('read', secretPath(v, word, ctx));
    };
    let j = 0;
    if (ops[0] && /^[A-Za-z]+$/.test(ops[0].value)) {
      const pending = [];
      for (const ch of ops[0].value) {
        if ('crutxdA'.includes(ch)) mode = mode || ch;
        if (TAR_SHORT_VALUE.includes(ch)) pending.push(ch);
      }
      j = 1;
      for (const ch of pending) { const w = ops[j++]; if (w) value(ch, w.value, w); }
    }
    let options = true;
    for (; j < ops.length; j++) {
      const v = ops[j].value;
      if (options && v === '--') { options = false; continue; }
      if (options && /^--[\w-]/.test(v)) {
        const long = /^(--[\w-]+)(?:=([\s\S]*))?$/.exec(v);
        if (!long) continue;
        if (TAR_LONG_MODE[long[1]]) { mode = mode || TAR_LONG_MODE[long[1]]; continue; }
        if (!TAR_LONG_VALUE.test(long[1])) continue;
        const attached = long[2] !== undefined;
        const val = attached ? long[2] : ops[++j]?.value;
        const letter = { '--file': 'f', '--directory': 'C', '--files-from': 'T', '--exclude-from': 'X' }[long[1]];
        if (letter && val !== undefined) value(letter, val, attached ? null : ops[j]);
        continue;
      }
      if (options && /^-[A-Za-z]/.test(v)) {
        for (let c = 1; c < v.length; c++) {
          if ('crutxdA'.includes(v[c])) mode = mode || v[c];
          if (!TAR_SHORT_VALUE.includes(v[c])) continue;
          const attached = c + 1 < v.length;
          const val = attached ? v.slice(c + 1) : ops[++j]?.value;
          if (val !== undefined) value(v[c], val, attached ? null : ops[j]);
          break;
        }
        continue;
      }
      operands.push({ v, word: ops[j], check });
    }
    const extracting = mode === 'x';
    // -C is where an extraction writes, where a new archive reads from, and where a compare reads the
    // local files; a listing touches nothing there.
    if (mode !== 't') for (const d of dirs) take(extracting || !mode ? 'write' : mode === 'd' ? 'read' : 'copy', secretPath(d.v, d.word, ctx, true));
    if (archive && archive.v !== '-') take(extracting || mode === 't' || mode === 'd' ? 'read' : 'write', secretPath(archive.v, archive.word, ctx));
    if (mode === 't') return;
    // A compare reads each named local file to set it against the archived copy.
    for (const o of operands) take(extracting ? 'write' : mode === 'd' ? 'read' : 'copy', o.check(o.v, o.word, ctx, true));
    return;
  }
  if (name === 'zip') {
    let archive = null;
    let lists = false;
    // zip -d names members to delete from the archive, not files on disk. It counts only as an option
    // word of its own, before --, and not as the value of an option such as -P.
    let deleting = false;
    for (let j = 0; j < ops.length; j++) {
      const v = ops[j].value;
      if (v === '--') break;
      if (/^-[bnOtPZsI]$|^--(?:temp-path|suffixes|output-file|password|compression-method|split-size|from-date|before-date)$/.test(v)) { j++; continue; }
      if (v === '-d' || v === '--delete') deleting = true;
    }
    let dataOnly = false;
    for (let j = 0; j < ops.length; j++) {
      const v = ops[j].value;
      if (!dataOnly && v === '--') { dataOnly = true; continue; }
      if (dataOnly) {
        if (archive === null) { archive = v; take('write', secretPath(v, ops[j], ctx)); continue; }
        if (!deleting) take('copy', secretPath(v, ops[j], ctx, true));
        continue;
      }
      if (v === '-O' || v === '--output-file') { const w = ops[++j]; if (w) take('write', secretPath(w.value, w, ctx)); continue; }
      if (/^--output-file=/.test(v)) { take('write', secretPath(v.slice(v.indexOf('=') + 1), null, ctx)); continue; }
      if (/^-[xi]$/.test(v) || /^--(?:exclude|include)$/.test(v)) { lists = true; continue; }
      if (/^-[bnOtPZsI]$/.test(v) || /^--(?:temp-path|suffixes|output-file|password|compression-method|split-size|from-date|before-date)$/.test(v)) { j++; continue; }
      if (/^-/.test(v)) continue;
      if (lists) continue;
      if (archive === null) { archive = v; take('write', secretPath(v, ops[j], ctx)); continue; }
      if (!deleting) take('copy', secretPath(v, ops[j], ctx, true));
    }
    return;
  }
  if (name === 'unzip') {
    let dir = null;
    let archive = null;
    let writes = true;
    const members = [];
    for (let j = 0; j < ops.length; j++) {
      const v = ops[j].value;
      if (v === '-d') { dir = ops[++j]?.value; if (dir) take('write', secretPath(dir, ops[j], ctx, true)); continue; }
      if (/^-d./.test(v)) { dir = v.slice(2); take('write', secretPath(dir, null, ctx, true)); continue; }
      if (v === '-x') { j = ops.length; continue; }
      if (/^-[A-Za-z]*[lptvzZ]/.test(v)) writes = false;
      if (/^-/.test(v)) continue;
      if (archive === null) { archive = v; take('read', secretPath(v, ops[j], ctx)); continue; }
      members.push(v);
    }
    const check = inFolder(dir, true);
    if (writes) for (const m of members) take('write', check(m, null, ctx));
    return;
  }
  if (/^7z[ar]?$|^7zz$/.test(name)) {
    const command = ops[0]?.value;
    let archive = null;
    let out = null;
    const members = [];
    for (let j = 1; j < ops.length; j++) {
      const v = ops[j].value;
      if (/^-o./.test(v)) { out = v.slice(2); take('write', secretPath(out, null, ctx, true)); continue; }
      if (/^-/.test(v)) continue;
      if (archive === null) { archive = v; take(/^[au]$/.test(command) ? 'write' : 'read', secretPath(v, ops[j], ctx)); continue; }
      if (/^[au]$/.test(command)) take('copy', secretPath(v, ops[j], ctx, true));
      else members.push(v);
    }
    // x keeps a member's folders, e writes it by its last name; both write into -o or here.
    const check = inFolder(out, true);
    if (/^[ex]$/.test(command)) for (const m of members) take('write', check(command === 'e' ? base(m) : m, null, ctx));
    return;
  }
  // A compressor replaces the file it is given, or prints it with -c.
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    if (v === '-S' || v === '--suffix' || (name === 'zstd' && v === '-D')) { j++; continue; }
    if (name === 'zstd' && v === '-o') { const w = ops[++j]; if (w) take('write', secretPath(w.value, w, ctx)); continue; }
    if (/^-/.test(v)) continue;
    take('copy', secretPath(v, ops[j], ctx));
  }
}
const ARCHIVERS = /^(?:tar|bsdtar|zip|unzip|7z|7za|7zr|7zz)$/;

function heredocsByCommand(read) {
  const of = new Map();
  for (const h of read.heredocs) { if (!of.has(h.cmd)) of.set(h.cmd, []); of.get(h.cmd).push(h); }
  return of;
}

// Every heredoc whose text is not on the line stands for the whole line, so each stretch is judged once.
function oncePerText(judge) {
  const known = new Map();
  return ({ bodyStart, bodyEnd }) => {
    const key = `${bodyStart} ${bodyEnd}`;
    if (!known.has(key)) known.set(key, judge(bodyStart, bodyEnd));
    return known.get(key);
  };
}

function commandFileAccess(cmd, ctx) {
  const found = (kind, file) => file && { id: FILE_ACCESS[kind].id, level: file.level, reason: `${FILE_ACCESS[kind].reason} (${file.reason})` };
  // Every operand is checked and the most severe file wins, so operand order never lowers the level.
  let best = null;
  const take = (kind, file) => { best = stronger(best, found(kind, file)); };
  for (const w of cmd.words) {
    if (!w.target || w.target === '<&') continue;
    const kind = w.target === '<' ? 'read' : WRITE_REDIRECT.has(w.target) ? 'write' : null;
    if (kind) take(kind, secretPath(w.value, w, ctx));
  }
  const words = argv(cmd);
  const k = unwrapCommand(words, commandIndex(words));
  if (!words[k] || words[k].dynamic) return best;
  const name = base(words[k].value);
  const ops = words.slice(k + 1);
  if (name === 'curl' || name === 'wget') {
    for (const u of uploadArgs(name, ops)) take('send', secretPath(u.value, u.word, ctx));
    const { named, saved, dir } = downloadTargets(name, ops);
    for (const t of named) take('write', secretPath(t.value, t.word, ctx, t.dir));
    const check = inFolder(dir);
    for (const n of saved) take('write', check(n, null, ctx, false));
    return best;
  }
  if (ARCHIVERS.test(name) || COMPRESSORS.has(name)) {
    archiveAccess(name, ops, take, ctx);
    return best;
  }
  if (name === 'git') {
    gitFileAccess(ops, take, ctx);
    return best;
  }
  if (INTERPRETER.test(name)) {
    const code = codeWords(name, ops);
    const pwsh = /^(?:pwsh|powershell)/i.test(name);
    let opens = false;
    let evaluates = false;
    for (const j of code) {
      const v = ops[j].value;
      const text = /^-[A-Za-z]|^--[\w-]+=/.test(v) ? v.replace(/^--[\w-]+=|^-[A-Za-z]*?[cepr]/i, '') : v;
      if (codeReads(text, take, ctx)) opens = true;
      if (CODE_EVAL.test(text)) evaluates = true;
      if (pwsh) pwshBarewords(text, take, ctx);
    }
    // Code that evaluates a string may evaluate its own arguments: exec(sys.argv[1]).
    if (evaluates) ops.forEach((w, j) => { if (!code.has(j)) codeReads(w.value, take, ctx); });
    for (const h of ctx.heredocs.get(cmd) || []) {
      const { reads, file } = ctx.heredocCode(h);
      take('read', file);
      if (reads) opens = true;
    }
    // Code that opens, runs or reads a file may take the name as an argument.
    if (opens && [...code].some(j => CODE_OPENS.test(ops[j].value))) ops.forEach((w, j) => { if (!code.has(j) && !/^-/.test(w.value)) take('read', secretPath(w.value, w, ctx)); });
    // perl -n or -p and ruby -n or -p read their file operands line by line, like sed.
    if (/^(?:perl|ruby)$/.test(name) && ops.some(w => /^-[A-Za-z]*[np]/.test(w.value))) {
      for (const w of ops) if (!/^-/.test(w.value)) take('read', secretPath(w.value, w, ctx));
    }
  }
  if (name === 'source' || name === '.') {
    if (ops[0]) take('source', secretPath(ops[0].value, ops[0], ctx));
    return best;
  }
  const kind = FILE_READERS.has(name) ? 'read' : FILE_WRITERS.has(name) ? 'write' : FILE_COPIERS.has(name) ? 'copy' : FILE_SENDERS.has(name) ? 'send' : null;
  if (!kind) return best;
  let skipPattern = PATTERN_FIRST.test(name) && !ops.some(o => PATTERN_FLAG.test(o.value));
  const cluster = Object.hasOwn(CLUSTER_VALUES, name) ? CLUSTER_VALUES[name] : null;
  let options = true;
  for (let j = 0; j < ops.length; j++) {
    const v = ops[j].value;
    if (options && v === '--') { options = false; continue; }
    if (options && /^-./.test(v)) {
      const long = /^(--[\w-]+)(?:=([\s\S]*))?$/.exec(v);
      if (cluster && long && (PATTERN_LONG.test(long[1]) || FILE_LONG.test(long[1]))) {
        const value = long[2] !== undefined ? long[2] : ops[++j]?.value;
        skipPattern = false;
        if (FILE_LONG.test(long[1])) take(kind, secretPath(value, long[2] !== undefined ? null : ops[j], ctx));
      } else if (cluster && !long) {
        for (let c = 1; c < v.length; c++) {
          if (name === 'sed' && v[c] === 'i') break;
          if (!cluster.includes(v[c])) continue;
          const attached = c + 1 < v.length;
          const value = attached ? v.slice(c + 1) : ops[++j]?.value;
          if (v[c] === 'e' || v[c] === 'f') skipPattern = false;
          if (v[c] === 'f') take(kind, secretPath(value, attached ? null : ops[j], ctx));
          break;
        }
      } else if (OPTION_VALUE[name] && OPTION_VALUE[name].test(v)) j++;
      else if (kind === 'read' && v.includes('=')) take(kind, secretPath(v.slice(v.indexOf('=') + 1), null, ctx));
      continue;
    }
    if (skipPattern) { skipPattern = false; continue; }
    const value = name === 'dd' ? v.replace(/^(?:if|of)=/, '') : v;
    take(kind, secretPath(value, ops[j], ctx, kind === 'copy' || kind === 'send'));
  }
  return best;
}

// literal: the typed command's quoted glob words; a view that has no more
// words of that value than the typed command has quoted ones does not expand them.
function secretFileAccess(text, safetyLevel, literal) {
  const read = readOnce(text);
  const skip = new Set();
  if (literal && literal.size) {
    const seen = new Map();
    for (const f of read.frames) for (const cmd of f.cmds) for (const w of cmd.words) {
      if (literal.has(w.value)) seen.set(w.value, (seen.get(w.value) || 0) + 1);
    }
    for (const [value, count] of literal) if ((seen.get(value) || 0) <= count) skip.add(value);
  }
  const ctx = { safetyLevel, src: text, literal: skip, heredocs: heredocsByCommand(read) };
  ctx.heredocCode = oncePerText((start, end) => {
    let file = null;
    const reads = codeReads(text.slice(start, end), (kind, found) => { file = stronger(file, found); }, ctx);
    return { reads, file };
  });
  let best = null;
  for (const frame of read.frames) {
    for (const cmd of frame.cmds) best = stronger(best, commandFileAccess(cmd, ctx));
  }
  return best;
}

// base64 given a file the file tools refuse, judged on the whole name as they judge it, so a name the
// pattern's word list does not spell out (.azure/accessTokens.json) still counts. A backup suffix
// (.bak, .backup, .old, .orig, .save, .tmp, ~) is the same file.
const BACKUP_SUFFIX = /(?:\.(?:bak|backup|old|orig|save|tmp)|~)$/i;
function base64ReadsSecret(text) {
  const named = (v) => {
    const parts = [v, ...v.split(/[=@<(]/).slice(1)];
    if (/^-[A-Za-z]./.test(v)) parts.push(v.slice(2));
    return parts.some(p => p && (checkFilePath(p, 'high').blocked || checkFilePath(p.replace(BACKUP_SUFFIX, ''), 'high').blocked));
  };
  if (!/base64/.test(text)) return false;
  for (const f of readOnce(text).frames) {
    for (const cmd of f.cmds) {
      const at = cmd.words.findIndex(w => !w.op && !w.target && base(w.value) === 'base64');
      if (at < 0) continue;
      if (cmd.words.slice(at + 1).some(w => !w.op && named(w.value))) return true;
      if (cmd.words.some(w => w.target && named(w.value))) return true;
    }
  }
  return false;
}

// Reading /proc/<pid>/environ by a relative name after cd or pushd into /proc. The directory is
// tracked per shell scope: a cd inside ( ... ) does not change the parent's directory. echo, printf
// and test only name the file. A cd to an unknown place ($DIR) keeps the last known directory.
const PROC_NAMES_ONLY = new Set(['echo', 'printf', 'test', '[', '[[']);
// A directory is kept as its first component and its depth, which is all that decides whether a
// relative name lands under /proc; this keeps long chains of cd linear.
function resolveDir(dir, to) {
  let { head, len } = to.startsWith('/') || !dir ? { head: null, len: 0 } : dir;
  for (const part of to.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (len > 0) len--; if (len === 0) head = null; }
    else { if (len === 0) head = part; len++; }
  }
  return { head, len };
}
const inProc = (dir) => !!dir && dir.head === 'proc';
const NAMES_ENVIRON = new RuleRegExp(/(?<![\w.\/-])(?:[^\s\/'"`]+\/+)*environ(?![\w.-])/);
function procEnvironRead(text) {
  if (!/environ/.test(text)) return false;
  const read = readOnce(text);
  const heredocs = heredocsByCommand(read);
  // stack: the directories pushd left, each { dir, rest }, so a scope is copied without copying them.
  let state = { dir: null, prev: null, stack: null };
  const saved = [];
  const names = (w) => !w.dynamic && /(?:^|\/)environ$/.test(w.value) && !w.value.startsWith('/');
  // A word of code (python3 -c, node -e) or an expanding heredoc body that names environ may open it.
  const mentions = (t) => NAMES_ENVIRON.test(t);
  const mentionedIn = oncePerText((start, end) => /[$`]/.test(text.slice(start, end)) && mentions(text.slice(start, end)));
  const hits = (st, w) => names(w) && inProc(st.dir) && inProc(resolveDir(st.dir, w.value));
  const visit = (cmd, st) => {
    for (const w of cmd.words) for (const f of w.frames || []) for (const c of f.cmds) if (visit(c, { ...st })) return true;
    if (cmd.words.some(w => w.target === '<' && hits(st, w))) return true;
    const words = argv(cmd);
    let k = commandIndex(words);
    for (const w of words.slice(0, k < 0 ? words.length : k)) {
      const m = /^[A-Za-z_]\w*\+?=([\s\S]*)$/.exec(w.value);
      if (m && !w.dynamic && hits(st, { value: m[1], dynamic: false })) return true;
    }
    while (k >= 0 && words[k] && !words[k].dynamic && /^(?:builtin|command)$/.test(words[k].value) && words[k + 1] && !/^-/.test(words[k + 1].value)) k++;
    // A command word that is not plain text may be any reader.
    if (k < 0 || !words[k] || words[k].dynamic) return words.some(w => hits(st, w));
    const name = base(words[k].value);
    const ops = words.slice(k + 1).filter(w => !/^-./.test(w.value));
    if (name === 'cd' || name === 'pushd') {
      const to = ops[0];
      const from = st.dir;
      const { stack } = st;
      if (name === 'pushd') st.stack = { dir: from, rest: stack };
      if (!to) { if (name === 'cd') st.dir = null; else if (stack) { st.dir = stack.dir; st.stack = { dir: from, rest: stack.rest }; } }
      else if (to.dynamic) { /* unknown target: keep the last known directory */ }
      // cd - returns to a directory this line may not show; keep the current one when it is unknown.
      else if (to.value === '-') st.dir = st.prev !== null ? st.prev : st.dir;
      else if (to.value.startsWith('~')) st.dir = null;
      else if (to.value.startsWith('/')) { const d = resolveDir(null, to.value); st.dir = inProc(d) ? d : null; }
      else if (st.dir !== null) { const d = resolveDir(st.dir, to.value); st.dir = inProc(d) ? d : null; }
      st.prev = from;
      return false;
    }
    if (name === 'popd') { st.prev = st.dir; st.dir = st.stack ? st.stack.dir : null; st.stack = st.stack && st.stack.rest; return false; }
    if (PROC_NAMES_ONLY.has(name)) return false;
    if (inProc(st.dir) && words.slice(k + 1).some(w => mentions(w.value))) return true;
    if (inProc(st.dir) && (heredocs.get(cmd) || []).some(h => !h.quoted && mentionedIn(h))) return true;
    return words.slice(k + 1).some(w => hits(st, w) || hits(st, { value: w.value.replace(/^[^=]*=/, ''), dynamic: w.dynamic }));
  };
  for (const cmd of read.top.cmds) {
    for (const w of cmd.words) if (w.op === '(') saved.push({ ...state });
    if (visit(cmd, state)) return true;
    for (const w of cmd.words) if (w.op === ')' && saved.length) state = saved.pop();
  }
  return false;
}

// A command that prints the whole environment, wherever it sits in the line:
// after a newline, a keyword or a brace, behind a wrapper or a path, with its
// output redirected or inside a substitution.
const DECLARATIONS = new Set(['export', 'declare', 'typeset', 'readonly', 'local']);
// Wrappers that run the command after them, with the options whose value is the next word.
const DUMP_WRAPPERS = {
  sudo: /^(?:-[ugpCDhrRtTU]|--(?:user|group|other-user|prompt|close-from|chdir|role|type|host))$/,
  doas: /^-[uC]$/, nice: /^(?:-n|--adjustment)$/, ionice: /^(?:-[cnpP]|--(?:class|classdata|pid|pgid|uid))$/,
  stdbuf: /^(?:-[ioe]|--(?:input|output|error))$/, timeout: /^(?:-[sk]|--(?:signal|kill-after))$/,
  exec: /^-a$/, time: /^(?:-[fo]|--(?:format|output))$/, command: null, builtin: null, nohup: null,
};
// env options that take a value; -S runs the command in its value, so it is no dump.
const ENV_VALUE_OPT = /^(?:-[uC]|--(?:unset|chdir))$/;

function commandDumpsEnvironment(cmd) {
  const words = argv(cmd);
  let k = 0;
  while (k < words.length && !words[k].spans.length
    && ((KEYWORDS.has(words[k].value) && !DECLARATIONS.has(words[k].value)) || /^[A-Za-z_]\w*\+?=/.test(words[k].lead || ''))) k++;
  // The time keyword's -p only changes the timing format.
  if (k > 0 && words[k - 1].value === 'time') while (words[k] && words[k].value === '-p') k++;
  for (;;) {
    while (k < words.length && !words[k].dynamic && Object.hasOwn(DUMP_WRAPPERS, base(words[k].value))) {
      const wrapper = base(words[k].value);
      const takesValue = DUMP_WRAPPERS[wrapper];
      for (k++; k < words.length && /^-./.test(words[k].value); k++) {
        if (words[k].value === '--') { k++; break; }
        // command -v and -V look the name up without running it.
        if (wrapper === 'command' && /^-[A-Za-z]*[vV]/.test(words[k].value)) return false;
        if (takesValue && takesValue.test(words[k].value)) k++;
      }
      if (wrapper === 'timeout') k++;
    }
    const w = words[k];
    if (!w || w.dynamic) return false;
    const name = base(w.value);
    if (name === 'env') {
      for (k++; k < words.length && /^-/.test(words[k].value); k++) {
        const option = words[k].value;
        if (/^(?:-S|--split-string)/.test(option)) return false;
        // An emptied environment, help or version text prints none of the caller's variables.
        if (/^(?:-[0v]*i[0iv]*|-|--ignore-environment|--help|--version)$/.test(option)) return false;
        if (ENV_VALUE_OPT.test(option)) k++;
      }
      while (k < words.length && /^[A-Za-z_]\w*=/.test(words[k].value)) k++;
      // env runs the next word as a command, which may itself print the environment.
      if (k >= words.length) return true;
      continue;
    }
    const ops = words.slice(k + 1).map(o => o.value);
    if (name === 'export') return ops.every(o => o === '-p');
    if (name === 'declare' || name === 'typeset') return ops.every(o => /^[-+][a-eg-zA-EG-Z]+$/.test(o));
    if (name === 'set') return ops.length === 0;
    return false;
  }
}

function dumpsEnvironment(text) {
  return readOnce(text).frames.some(f => f.cmds.some(commandDumpsEnvironment));
}

// Mask each allowlisted file name on its own; matching the allowlist against
// the whole string let `cat .env # .env.example` through. The directory is
// kept, so $SECRET_KEY/.env.example is still seen, except that a plain
// segment's `.env` (my.env/) is defused; a $ in the name is not a template.
function maskTemplates(cmd) {
  return cmd.replace(/[^\s"'`=@<>;|&()]+/g, token => {
    // An scp remote with no slash (host:.env.example) keeps its colon in the directory part.
    const dir = token.slice(0, Math.max(token.lastIndexOf('/'), token.lastIndexOf(':')) + 1);
    if (token.slice(dir.length).includes('$') || !isAllowlisted(token)) return token;
    // Only `.env` in a plain segment is defused; hosts (api.openai.com/), scp
    // remotes (host:) and variables stay visible to the other rules.
    return dir.split('/').map(seg => seg.includes('$') ? seg : seg.replace(/\.env/gi, '_env')).join('/') + 'allowlisted-template';
  });
}

// The log names the program a refused command runs and nothing of its arguments, the same record
// guard-pack writes: a token, password or header value typed inline never reaches the log file.
// A declaration builtin (export, readonly, declare, typeset, local) is logged as itself, since the
// word after it is an argument. When the program is not plain text, no name is logged.
const LOG_PASS = new Set(['!', '{', '(', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time']);
const LOG_DECLARATIONS = new Set(['export', 'readonly', 'declare', 'typeset', 'local']);
function commandName(command) {
  if (typeof command !== 'string' || !command.trim()) return undefined;
  const cmd = readOnce(command).top.cmds[0];
  if (!cmd) return undefined;
  for (const w of argv(cmd)) {
    if (w.dynamic || w.spans.length) return undefined;
    if (LOG_DECLARATIONS.has(w.value)) return w.value;
    if (LOG_PASS.has(w.value) || /^-p$/.test(w.value) || /^[A-Za-z_]\w*\+?=/.test(w.value)) continue;
    if (KEYWORDS.has(w.value)) return undefined;
    const name = base(w.value);
    return /^[\w.+-]{1,40}$/.test(name) ? name : undefined;
  }
  return undefined;
}

function check(toolName, toolInput, safetyLevel = SAFETY_LEVEL, cwd = undefined) {
  if (toolName === 'Grep') {
    const searchPath = typeof toolInput?.path === 'string' ? toPosixPath(toolInput.path) : '';
    const filters = [toolInput?.glob, toolInput?.include]
      .filter(value => typeof value === 'string' && value.length > 0)
      .map(toPosixPath);
    // A directory and filter can form a sensitive path, such as .aws + credentials.
    const candidates = [searchPath, ...filters, ...filters.map(filter => withoutEndSlashes(searchPath) + '/' + filter)];
    const matches = candidates.map(candidate => checkFilePath(candidate, safetyLevel))
      .filter(result => result.blocked);
    matches.sort((a, b) => LEVELS[a.pattern.level] - LEVELS[b.pattern.level]);
    return matches[0] || { blocked: false, pattern: null };
  }
  if (['Read', 'Edit', 'Write'].includes(toolName)) {
    return checkFilePath(toolInput?.file_path, safetyLevel);
  }
  if (toolName === 'Bash') {
    return checkBashCommand(toolInput?.command, safetyLevel, cwd);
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
      permissionDecisionReason: `🚨 [guard-error] protect-secrets could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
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

    if (!HANDLED_TOOLS.includes(tool_name)) {
      return console.log('{}');
    }

    const result = check(tool_name, tool_input, SAFETY_LEVEL, cwd);

    if (result.blocked) {
      const p = result.pattern;
      const shouldAsk = asks(p);
      const decision = shouldAsk ? 'ask' : 'deny';
      const target = tool_input?.file_path || undefined;
      const program = tool_name === 'Bash' ? commandName(tool_input?.command) : undefined;
      log({ level: shouldAsk ? 'ASK' : 'BLOCKED', id: p.id, priority: p.level, decision, tool: tool_name, target, command: program, session_id, cwd, permission_mode });

      const action = { Read: 'read', Edit: 'modify', Write: 'write to', Bash: 'execute', Grep: 'search' }[tool_name];
      return console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: `${EMOJIS[p.level]} [${p.id}] Cannot ${action}: ${p.reason}`
        }
      }));
    }
    console.log('{}');
  } catch (e) {
    // A parse error message quotes the input, so the log keeps a fixed description instead.
    log({ level: 'ERROR', error: data === undefined ? 'hook input is not valid JSON' : `check failed (${e && e.name})` });
    console.log(data !== null && typeof data === 'object' ? guardError(e) : '{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    SENSITIVE_FILES, BASH_PATTERNS, ALLOWLIST, LEVELS, SAFETY_LEVEL, ASK,
    HANDLED_TOOLS,
    check, checkFilePath, checkBashCommand, isAllowlisted, toPosixPath, shellViews, otherReadings, commandName,
  };
}
