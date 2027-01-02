#!/usr/bin/env node
/**
 * Case-Insensitive Filesystem Guard - PreToolUse Hook for Bash
 * On case-insensitive filesystems (APFS default, exFAT, NTFS), `Content` and
 * `content` are the same path: so `rm -rf content` silently destroys
 * `Content` (see anthropics/claude-code#37875). This hook resolves the real
 * target directory of destructive commands and denies the ones that would hit
 * a case-variant of what was typed. Logs to: ~/.claude/hooks-logs/
 *
 * Idea credit: @yurukusa (https://github.com/karanb192/claude-code-hooks/pull/8)
 *
 * Covered commands: rm, rmdir, mv, mkdir, touch, `find <path> … -delete`
 * (also `find … -exec rm/unlink/rmdir`, by any path), and `xargs` fed by a
 * literal `echo` or by `find` (`find content -type f | xargs rm`). Every
 * component of a typed path is compared with the disk, so a miscased parent
 * (`content/sub` for `Content/sub`) counts too. Also covered: a file that is
 * overwritten or replaced through a miscased name, by a redirect (`> readme.md`)
 * or by a program in WRITERS (`cp`, `ln -sf`, `tee`, `dd of=`, `curl -o`, …),
 * the file a `cp` or `mv` into a folder lands on included. There only the name of
 * the file itself is compared. Directory context is modeled
 * as a set of candidate cwds plus the last command's exit status: `cd`/`pushd`
 * move it
 * (honoring whether the target directory exists: including directories a
 * `mkdir` earlier in the same command line would create), `popd` restores the
 * matching `pushd`'s directory, a subshell `( … )` restores the outer cwd at
 * `)`, and connectors gate execution (`&&` runs only after success, `||` only
 * after failure, `;`/newline/`|`/`&` regardless: with `cd` in a background
 * (`&`) or pipeline (`|`) position not moving the parent shell). Heredoc
 * bodies, `#` comments and backslash-newline continuations are handled before
 * analysis, brace lists (`{a,b}`) are expanded, and
 * wrapper prefixes (`sudo`, `doas`, `env`, `exec`, `nohup`, `nice`, `timeout`,
 * `stdbuf`, `ionice`, `xargs`, …) are peeled off together with their options
 * (`sudo -u root`, `timeout 30`; `env -C DIR` moves the command's cwd).
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default 'high')
 *   critical - recursive `rm -r/-rf` (and `find -delete`) onto a case-variant
 *   high     - + non-recursive deletes that really remove something
 *              (`rm` of a case-variant FILE, `rm -d`/`rmdir` of a case-variant
 *              dir, a case-variant FILE that is overwritten or replaced)
 *   strict   - + mkdir/touch onto an existing case-variant (usually a no-op,
 *              but often a sign the agent has the wrong name in mind)
 * Override via HOOK_SAFETY_LEVEL=critical|high|strict: prefer the env var over
 * editing this file (plugin updates overwrite it). Anything else falls back to
 * the default.
 *
 * Ask mode (opt-in, per level): set HOOK_ASK_CRITICAL / HOOK_ASK_HIGH /
 * HOOK_ASK_STRICT to the literal string "true" to prompt instead of deny.
 *
 * Design notes (what is deliberately NOT flagged):
 * - Glob targets (`rm -rf Cont*`): the shell expands globs against real
 *   directory entries with case-SENSITIVE matching (bash default), so a
 *   miscased glob matches nothing and cannot case-collide. (Limitation:
 *   `shopt -s nocaseglob` defeats this; not modeled.)
 * - `$VAR`, `$(…)`, backticks: not statically resolvable → conservatively
 *   allowed rather than guessed at. Literal targets beside them are checked, and
 *   `$'readme.md'` is a literal.
 * - Writes that lose nothing: `>>`, `tee -a`, `cp -n`, `ln` without `-f`.
 * - A write to a name that the line itself has just freed or given that spelling
 *   (`rm README.md && cp a.md readme.md`), or in a folder it has just made.
 * - The session cwd as reported, and the home dir, are trusted as spelled:
 *   only path components beyond them are compared with the disk.
 * - Exact-case targets: `rm -rf Content` when `Content` exists as typed is an
 *   intentional delete, not a collision.
 * - A case-only rename (`mv readme.md README.md`) is the CANONICAL fix for a
 *   miscapitalized name: allowed, not blocked. `mv -t DIR`/`--target-directory`
 *   moves INTO a directory (contents preserved): allowed.
 * - The same rename through a temporary name (`mv 'README.md' 'tmp.md' && mv
 *   'tmp.md' 'readme.md'`) is allowed when it is the whole line and every name is
 *   in single quotes: see twoStepRename.
 * - Plain `rm` (no -r/-d) of a case-variant DIRECTORY: `rm` refuses to remove
 *   a directory, so nothing is destroyed → allowed.
 * - Heredoc bodies (`cat <<EOF … EOF`) are document text, not commands.
 * - Quoted `~` is a literal path character to the shell, so it is not
 *   tilde-expanded here either.
 * - When the semantics leave the run-directory ambiguous, every candidate
 *   directory is checked (fail-closed): a rare over-block is preferred to a
 *   silent data-loss miss.
 * - No probe files: case-insensitivity is proven by the collision itself -
 *   the typed name is absent from readdir() yet the path still exists.
 *
 * Install as a plugin (registration is automatic):
 *   /plugin install case-insensitive-guard@claude-code-hooks
 *
 * Or the classic way: copy the script and register it in .claude/settings.json:
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Bash",
 *       "hooks": [{ "type": "command", "command": "node /path/to/case-insensitive-guard.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Default 'high'. HOOK_SAFETY_LEVEL overrides it without editing this file
// (plugin updates overwrite installed files; env survives them). Invalid
// values fall back to the default.
const DEFAULT_SAFETY_LEVEL = 'high';
const SAFETY_LEVEL = ['critical', 'high', 'strict'].includes(process.env.HOOK_SAFETY_LEVEL)
  ? process.env.HOOK_SAFETY_LEVEL
  : DEFAULT_SAFETY_LEVEL;

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🚨', high: '⛔', strict: '⚠️' };

// Ask mode per level: if true, prompts the user instead of blocking outright.
// Env overrides: HOOK_ASK_CRITICAL, HOOK_ASK_HIGH, HOOK_ASK_STRICT
const envBool = (key, fallback) => key in process.env ? process.env[key] === 'true' : fallback;
const ASK = {
  critical: envBool('HOOK_ASK_CRITICAL', false),
  high:     envBool('HOOK_ASK_HIGH', false),
  strict:   envBool('HOOK_ASK_STRICT', false),
};

const LOG_DIR = path.join(process.env.HOME || os.homedir(), '.claude', 'hooks-logs');

function log(entry) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'case-insensitive-guard', ...entry }) + '\n');
  } catch { /* logging must never break the hook */ }
}

// ─── shell-aware parsing ─────────────────────────────────────────────────────

// Index just past a span the shell reads as one unit, starting at i: '…',
// "…", $'…', $(…), ${…}, `…`, <(…), >(…). -1 when none starts there. An
// unterminated span runs to the end (the shell rejects the line anyway).
function spanEnd(s, i) {
  const c = s[i], n = s[i + 1];
  if (c === "'") { const e = s.indexOf("'", i + 1); return e === -1 ? s.length : e + 1; }
  let j, close, open = null, nests;
  if (c === '"') { j = i + 1; close = '"'; nests = 'subst'; }
  else if (c === '`') { j = i + 1; close = '`'; nests = 'none'; }
  else if (c === '$' && n === "'") { j = i + 2; close = "'"; nests = 'none'; }
  else if ((c === '$' || c === '<' || c === '>') && n === '(') { j = i + 2; open = '('; close = ')'; nests = 'all'; }
  else if (c === '$' && n === '{') { j = i + 2; open = '{'; close = '}'; nests = 'all'; }
  else return -1;
  let depth = 0;
  while (j < s.length) {
    const d = s[j];
    if (d === '\\') { j += 2; continue; }
    if (depth === 0 && d === close) return j + 1;
    // Inside "…" only $(…), ${…} and `…` nest: a ' there is a literal character.
    if (nests === 'all' || (nests === 'subst' && (d === '`' || (d === '$' && (s[j + 1] === '(' || s[j + 1] === '{'))))) {
      const e = spanEnd(s, j);
      if (e !== -1) { j = e; continue; }
    }
    if (d === open) depth++;
    else if (d === close) depth--;
    j++;
  }
  return s.length;
}

// Prepare a command line for segmenting: join backslash-newline
// continuations, drop `#` comments, and remove heredoc bodies (`<<EOF … EOF`)
// so document text is never analyzed as commands. Honors quoted delimiters
// (spaces included), `<<-` tab stripping, and several heredocs queued on one
// line. A purely numeric "delimiter" is arithmetic (`((1<<2))`), not a heredoc.
function preprocess(command) {
  let out = '', i = 0, wordStart = true;
  const pending = []; // delimiters whose bodies start at the next newline
  while (i < command.length) {
    const c = command[i];
    if (c === '\\') {
      if (command[i + 1] !== '\n') { out += command.slice(i, i + 2); wordStart = false; }
      i += 2; continue;
    }
    const e = spanEnd(command, i);
    if (e !== -1) { out += command.slice(i, e); i = e; wordStart = false; continue; }
    // `#` opens a comment only at the start of a word (not `a#b`, `$#`, `\ #`).
    if (c === '#' && wordStart) {
      while (i < command.length && command[i] !== '\n') i++;
      continue;
    }
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<' && command[i - 1] !== '<') {
      let j = i + 2;
      if (command[j] === '-') j++;
      while (command[j] === ' ' || command[j] === '\t') j++;
      let delim = '';
      while (j < command.length && !/[\s;&|()<>]/.test(command[j])) {
        const d = command[j];
        if (d === "'" || d === '"') {
          let q = command.indexOf(d, j + 1);
          if (q === -1) q = command.length;
          delim += command.slice(j + 1, q); j = q + 1; continue;
        }
        if (d === '\\') { delim += command[j + 1] || ''; j += 2; continue; }
        delim += d; j++;
      }
      if (delim && !/^\d+$/.test(delim)) { pending.push(delim); out += ' '; i = j; continue; }
      out += c; i++; continue;
    }
    if (c === '\n' && pending.length) {
      out += '\n'; i++; wordStart = true;
      while (pending.length && i < command.length) {
        let eol = command.indexOf('\n', i);
        if (eol === -1) eol = command.length;
        if (command.slice(i, eol).replace(/^\t+/, '') === pending[0]) pending.shift();
        i = eol + 1;
      }
      continue;
    }
    out += c; i++;
    wordStart = /[\s;&|()<>]/.test(c);
  }
  return out;
}

// Split a command line into { text, connector } segments, where connector is
// the operator that PRECEDES the segment (null for the first). Operators inside
// quotes, substitutions or after a backslash are ignored. A single `&`
// (background) is a separator too: the command after it still runs; `&>`,
// `>&`, `<&` and `>|` redirects are not. `joined` is set when a line break
// follows an operator: the shell still reads that operator. With `plain`, `>|`
// does split (see collisions).
function splitSegments(command, plain = false) {
  const segments = [];
  let cur = '', connector = null;
  let joined = null;
  const push = (nextConnector) => {
    const text = cur.trim();
    if (text) segments.push(joined ? { text, connector, joined } : { text, connector });
    joined = text || nextConnector !== '\n' ? null : joined || (/^(&&|\|\|?)$/.test(connector) ? connector : null);
    cur = '';
    connector = nextConnector;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\') { cur += command.slice(i, i + 2); i++; continue; }
    const e = spanEnd(command, i);
    if (e !== -1) { cur += command.slice(i, e); i = e - 1; continue; }
    if (c === '&' && command[i + 1] === '&') { push('&&'); i++; continue; }
    if (c === '&' && command[i + 1] !== '>' && command[i - 1] !== '>' && command[i - 1] !== '<') { push('&'); continue; }
    if (c === '|' && command[i + 1] === '|') { push('||'); i++; continue; }
    if (c === ';') { push(';'); continue; }
    if (c === '|' && !plain && command[i - 1] === '>' && command[i - 2] !== '\\') { cur += c; continue; }
    if (c === '|') { push('|'); continue; }
    if (c === '\n') { push('\n'); continue; }
    cur += c;
  }
  push(null);
  return segments;
}

// A line can stand for far more text than it holds. What would be built is counted
// first, and past a limit the line is refused as a whole, at every level: a part of it
// would not show what the rest hits, so no ask setting softens the answer.
const TOO_MUCH_TEXT = { level: 'critical', id: 'too-much-text', neverAsk: true };
class TooMuchText extends Error {}

// Expand unquoted brace lists (`{a,b}`, `x{,-old}`) the way the shell does
// before the command sees them. Sequences (`{1..3}`) are left literal. Returns
// null past BRACE_LIMIT words: a partial list would leave the rest unchecked.
// The words are counted before any is made.
const BRACE_LIMIT = 64, MOST_LISTS = 1000;
function expandBraces(word) {
  const lists = new Map(), open = []; // lists: where one starts -> where its commas and its end are
  let words = 1, found = 0, end = word.length; // from an open brace without an end the word is literal
  for (let i = 0; i < word.length; i++) {
    const top = open[open.length - 1];
    if (word[i] === '{') open.push({ at: i, cuts: [], sum: 0, words: 1 });
    else if (word[i] === ',' && top) { top.cuts.push(i); top.sum += top.words; top.words = 1; }
    else if (word[i] === '}' && top) {
      open.pop();
      if (top.cuts.length) { lists.set(top.at, [...top.cuts, i]); found++; }
      const made = top.sum + top.words, outer = open[open.length - 1];
      if (outer) outer.words = Math.min(outer.words * made, BRACE_LIMIT + 1); else words = Math.min(words * made, BRACE_LIMIT + 1);
    }
  }
  if (open.length) end = open[0].at;
  if (found > MOST_LISTS) throw new TooMuchText();
  if (words > BRACE_LIMIT) return null;
  const expand = (from, to) => {
    let made = [''], start = from;
    for (let i = from; i < to; i++) {
      const cuts = i < end && lists.get(i);
      if (!cuts) continue;
      const before = word.slice(start, i), choices = [];
      let at = i + 1;
      for (const cut of cuts) { for (const choice of expand(at, cut)) choices.push(choice); at = cut + 1; }
      made = made.flatMap((m) => choices.map((choice) => m + before + choice));
      i = cuts[cuts.length - 1];
      start = i + 1;
    }
    return made.map((m) => m + word.slice(start, to));
  };
  return lists.size ? expand(0, word.length) : [word];
}

// Does a `$` or a backtick in this text start an expansion? A lone `$`
// (`price$.md`) does not.
const EXPANSION = /`|\$[\w{([@*#?!$'"+~=^:-]/;

// The characters that `$'…'` stands for. Bash ends the text at a NUL.
const ANSI_C = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11 };
function ansiCText(body) {
  const parts = [];
  for (const m of body.matchAll(/\\(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|(?:u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))|c([\s\S])|([\s\S]))|[^\\]+|\\$/g)) {
    const [all, oct, hex, u4, u8, ctrl, ch] = m;
    const byte = oct ? parseInt(oct, 8) & 255 : hex ? parseInt(hex, 16) : ctrl ? ctrl.charCodeAt(0) & 31 : ANSI_C[ch];
    const code = u4 || u8 ? parseInt(u4 || u8, 16) : null;
    if (byte === 0 || code === 0) break;
    if (byte !== undefined) parts.push(Buffer.from([byte]));
    else if (code !== null) parts.push(Buffer.from(String.fromCodePoint(Math.min(code, 0x10ffff))));
    else parts.push(Buffer.from(ch && /[\\'"?]/.test(ch) ? ch : all));
  }
  return Buffer.concat(parts).toString('utf8');
}

// Tokenize one segment into words, respecting quotes, escapes and
// substitutions. Each token records whether any part was quoted or escaped
// (quoted globs and `~` are literal to the shell). A word the text cannot settle
// has `unresolvable: true`: it holds an expansion, which stays raw, or a brace
// list too large to expand. `$'…'` and `$"…"` are text, and so is a `$` in single
// quotes or after a backslash; with `plain` they count as unresolvable too.
// Unquoted `(` / `)` are shell operators and become standalone tokens even
// unspaced. Redirections (`>out`, `2>&1`, `<<<word`) and their targets are not
// arguments: dropped. The files that a redirect writes are added to `redirects`,
// with `at` the number of tokens before them and `appends` for `>>`.
function tokenize(segment, { plain = false, redirects = [] } = {}) {
  const tokens = [];
  let text = '', quoted = false, started = false, expands = false, redirect = null, bang = false;
  const push = () => {
    if (started) {
      const single = quoted || (plain ? /[$`]/.test(text) : expands);
      const words = (single ? [text] : expandBraces(text) || [null]).map((t) => {
        const unresolvable = t === null || (plain ? /[$`]|^[<>]\(/.test(t) : expands);
        return { text: t ?? text, quoted, ...(unresolvable && { unresolvable }) };
      });
      const appends = /^>>/.test(redirect);
      const empties = /^>(?!>)/.test(redirect);
      if (bang || ((empties || appends) && !(redirect.includes('&') && /^(\d*-?)$/.test(text)))) {
        for (const w of words) redirects.push({ ...w, at: tokens.length, ...(appends && { appends }) });
      }
      // zsh reads `>! file` as `> file`; to bash the file is `!`.
      bang = empties && !quoted && text === '!';
      if (empties && !quoted && /^!./.test(text)) redirects.push({ text: text.slice(1), quoted, at: tokens.length });
      if (redirect === null) tokens.push(...words);
      redirect = null;
    }
    text = ''; quoted = false; started = false; expands = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c === '\\') {
      if (i + 1 < segment.length) { text += segment[i + 1]; quoted = true; started = true; i++; }
      continue;
    }
    const e = spanEnd(segment, i);
    if (e !== -1) {
      const ansi = c === '$' && segment[i + 1] === "'" && !plain;
      const closed = ansi ? e - 1 > i + 1 && segment[e - 1] === "'" : e - 1 > i && segment[e - 1] === c;
      const body = segment.slice(i + (ansi ? 2 : 1), closed ? e - 1 : e);
      if (c === "'") text += body;
      else if (ansi) text += ansiCText(body);
      else if (c === '"') {
        text += body.replace(/\\([$`"\\\n])/g, (m, ch) => ch === '\n' ? '' : ch);
        if (EXPANSION.test(body.replace(/\\[\s\S]/g, ' '))) expands = true;
      } else { text += segment.slice(i, e); expands = true; }
      if (c === "'" || c === '"' || ansi) quoted = true;
      started = true; i = e - 1; continue;
    }
    if (c === '<' || c === '>') {
      if (!quoted && /^(\d+|&)$/.test(text)) { text = ''; started = false; } else push();
      const from = i;
      while (/[<>&|]/.test(segment[i + 1] || '')) i++;
      redirect = segment.slice(from, i + 1);
      continue;
    }
    if (c === '(' || c === ')') { push(); tokens.push({ text: c, quoted: false }); continue; }
    if (/\s/.test(c)) { push(); continue; }
    if (c === '$' && !plain) {
      if (segment[i + 1] === '"') continue; // bash reads $"…" as "…"
      if (EXPANSION.test(segment.slice(i, i + 2))) expands = true;
    }
    text += c; started = true;
  }
  push();
  return tokens;
}

const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', '{', '}']);

// Wrappers that run their argument as the real command. `arg`: short options
// that take a value (so the value is not mistaken for the command); `long`:
// long options that take one as the next word; `skip`: positionals before the
// command (timeout's duration); `chdir`: options that set the command's cwd.
const TIMEOUT_OPTS = { arg: 'sk', long: ['signal', 'kill-after'], skip: 1 };
const WRAPPERS = {
  command: {}, builtin: {}, nohup: {},
  exec: { arg: 'a' },
  time: { arg: 'fo', long: ['format', 'output'] },
  env: { arg: 'uCSP', long: ['unset', 'chdir', 'split-string'], chdir: ['-C', '--chdir'] },
  sudo: { arg: 'ugpChrtTUDR', long: ['user', 'group', 'prompt', 'close-from', 'host', 'role', 'type', 'command-timeout', 'other-user', 'chdir', 'chroot'], chdir: ['-D', '--chdir'] },
  doas: { arg: 'uC' },
  nice: { arg: 'n', long: ['adjustment'] },
  timeout: TIMEOUT_OPTS, gtimeout: TIMEOUT_OPTS,
  stdbuf: { arg: 'ioe', long: ['input', 'output', 'error'] },
  ionice: { arg: 'cnp', long: ['class', 'classdata', 'pid'] },
  caffeinate: { arg: 'tw' },
  xargs: { arg: 'IJELnPsdaRS', long: ['arg-file', 'delimiter', 'max-args', 'max-procs', 'max-chars', 'process-slot-var'] },
};
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// The program a word runs. The disk that ignores case in `readme.md` ignores it in
// `/bin/CP` too; `gcp` is how Homebrew names the GNU `cp`.
const GNU_NAME = /^g(rm|rmdir|unlink|mv|cp|ln|install|mkdir|touch|find|tee|truncate|shred|dd|sort|echo|env|nice|nohup|stdbuf|xargs)$/;
function programName(word) {
  return path.basename(word).toLowerCase().replace(/\.exe$/, '').replace(GNU_NAME, '$1');
}

// Peel env assignments, shell keywords, `!` and wrapper prefixes (with their
// options) off a token list. Reports a wrapper's working-directory option and,
// for xargs, its replacement string, since both change what the command hits.
// Also reports `inShell`, whether a builtin behind the wrappers is the shell's own
// (`command cd` is, `env cd` is not); `plainRun`, whether no option can keep the
// command from running; and `inert`, when one does (`command -v rm`). With `plain`
// a wrapper counts only in lower case.
function peelWrappers(tokens, plain = false) {
  let chdir = null, xargs = null, negated = false, inShell = true, plainRun = true, inert = false;
  let at = 0; // the first word that is not peeled off yet
  for (let guard = 0; guard < 1000 && at < tokens.length; guard++) {
    while (at < tokens.length && ENV_ASSIGN.test(tokens[at].text)) at++;
    if (at === tokens.length) break;
    const first = tokens[at], t = first.text;
    if (SHELL_KEYWORDS.has(t) || t === '!') {
      if (t === '!') negated = true;
      at++;
      continue;
    }
    const name = plain || WRAPPERS[path.basename(t)] ? path.basename(t) : programName(t);
    const w = WRAPPERS[name];
    if (!w) break;
    const opts = [];
    let i = at + 1;
    while (i < tokens.length) {
      const a = tokens[i].text;
      if (a === '--') { i++; break; }
      if (!a.startsWith('-') || a === '-') break;
      i++;
      if (a.startsWith('--')) {
        const eq = a.indexOf('=');
        const nm = a.slice(0, eq === -1 ? undefined : eq);
        if (eq !== -1) opts.push([nm, a.slice(eq + 1), tokens[i - 1]]);
        else if ((w.long || []).includes(nm.slice(2))) { opts.push([nm, tokens[i]?.text, tokens[i]]); i++; }
        else opts.push([nm, null]);
        continue;
      }
      if (name === 'xargs' && /^-[iel]/.test(a)) { opts.push([a.slice(0, 2), a.slice(2)]); continue; }
      for (let k = 1; k < a.length; k++) {
        if (!(w.arg || '').includes(a[k])) { opts.push(['-' + a[k], null]); continue; }
        if (k + 1 < a.length) opts.push(['-' + a[k], a.slice(k + 1), tokens[i - 1]]);
        else { opts.push(['-' + a[k], tokens[i]?.text, tokens[i]]); i++; }
        break;
      }
    }
    if (opts.some(([f]) => f !== '-p') || (opts.length && !/^(command|time)$/.test(name))) plainRun = false;
    if (!/^(command|builtin|time)$/.test(t) || !plainRun || (t === 'time' && first.quoted)) inShell = false;
    const asks = { command: ['-v', '-V'], sudo: ['-l', '-v', '-K', '-V', '--list', '--validate', '--version'] }[name];
    if (asks && opts.some(([f]) => asks.includes(f))) inert = true;
    for (let s = 0; s < (w.skip || 0) && i < tokens.length; s++) i++;
    for (const [f, v, from] of opts) if ((w.chdir || []).includes(f) && v) chdir = { text: v, quoted: false, unresolvable: from.unresolvable };
    if (name === 'xargs') {
      // How input splits into arguments: on blanks by default (-L and -J
      // too), whole lines for -I/-i/--replace, NULs for -0, a given -d char.
      xargs = { repl: null, split: 'blank', delim: null };
      for (const [f, v] of opts) {
        if ((f === '-I' || f === '-i' || f === '--replace') && (v || f !== '-I')) { xargs.repl = v || '{}'; xargs.split = 'line'; }
        else if (f === '-J' && v) xargs.repl = v;
        else if (f === '-0' || f === '--null') xargs.split = 'nul';
        else if ((f === '-d' || f === '--delimiter') && v) { xargs.split = 'delim'; xargs.delim = v === '\\n' ? '\n' : v === '\\t' ? '\t' : v[0]; }
      }
    }
    at = i;
  }
  return { tokens: tokens.slice(at), chdir, xargs, negated, inShell, plainRun, inert };
}

// `find [-H|-L|-P|-E|-X|-s|-x|-d|-D opts|-O<n>|-f path]… <paths…> <expression>`:
// leading options come before the paths, which run to the first predicate,
// `(` or `!`.
function findArgs(rest) {
  const paths = [];
  let i = 0;
  while (i < rest.length) {
    const t = rest[i].text;
    if (/^-[HLPEXsxd]+$/.test(t) || /^-O\d*$/.test(t)) { i++; continue; }
    if (t === '-D') { i += 2; continue; }
    if (t === '-f') { if (rest[i + 1]) paths.push(rest[i + 1]); i += 2; continue; }
    break;
  }
  while (i < rest.length && !/^[-(!]/.test(rest[i].text)) paths.push(rest[i++]);
  return { paths, expr: rest.slice(i) };
}

const DELETERS = /^(rm|unlink|rmdir)$/;
const FIND_EXEC = /^-(exec|execdir|ok|okdir)$/;

// The -exec/-ok clauses of a find expression: { at, cmd, args } up to `;`/`+`.
function findExecs(expr) {
  const out = [];
  for (let i = 0; i < expr.length; i++) {
    if (!FIND_EXEC.test(expr[i].text)) continue;
    let j = i + 1;
    while (j < expr.length && expr[j].text !== ';' && expr[j].text !== '+') j++;
    out.push({ at: i, end: j, cmd: programName(expr[i + 1]?.text || ''), args: expr.slice(i + 2, j) });
    i = j;
  }
  return out;
}

// Does find write the matched paths to stdout? -print, -print0, a -printf
// with %p/%P, an -exec/-ok that passes {} on, or no action at all (the
// implicit -print). A fixed -printf or -fprint string is not a matched path.
function findPrintsPaths(expr) {
  const execs = findExecs(expr);
  if (execs.some(e => e.args.some(a => a.text.includes('{}')))) return true;
  const clauseAt = new Map(execs.map(e => [e.at, e]));
  let action = execs.length > 0;
  for (let i = 0; i < expr.length; i++) {
    const t = expr[i].text;
    const ex = clauseAt.get(i);
    if (ex) { i = ex.end; continue; }
    if (t === '-print' || t === '-print0') return true;
    if (t === '-printf' && /%[pP]/.test(expr[i + 1]?.text || '')) return true;
    if (/^-(printf|fprint0?|fprintf|ls|fls|delete|quit)$/.test(t)) action = true;
    if (/^-(printf|fprint0?|fls)$/.test(t)) i++;
    else if (t === '-fprintf') i += 2;
  }
  return !action;
}

// What `echo ARGS` writes, split the way xargs reads it. Records the shell
// output cannot pin down (globbed args, backslashes that some echos expand,
// quotes xargs would reinterpret) are left out.
// `work` is told of every text before it is read, see MOST_WORK.
function xargsItems(echoArgs, mode, work) {
  let k = 0, newline = true;
  while (k < echoArgs.length && /^-[neE]+$/.test(echoArgs[k].text)) { if (echoArgs[k].text.includes('n')) newline = false; k++; }
  let args = echoArgs.slice(k);
  for (const { text } of args) work(text.length + WORD_COST);
  if (args.some(hasGlob)) {
    if (mode.split !== 'blank') return [];
    args = args.filter(t => !hasGlob(t));
  }
  const output = args.map(t => t.text).join(' ') + (newline ? '\n' : '');
  let records;
  if (mode.split === 'nul') records = output.split('\0');
  else if (mode.split === 'delim') records = output.split(mode.delim);
  else if (mode.split === 'line') records = output.split('\n').flatMap(l => [l.replace(/^[ \t]+/, ''), l.trim()]);
  else records = output.split(/[ \t\n]+/);
  const literal = mode.split === 'nul' || mode.split === 'delim';
  const expands = args.some(t => t.unresolvable);
  for (const record of records) work(record.length + WORD_COST);
  return [...new Set(records)]
    .filter(r => r && !r.includes('\\') && (literal || !/['"]/.test(r)))
    // xargs never globs or expands ~
    .map(text => ({ text, quoted: true, ...(expands && /[$`]|^[<>]\(/.test(text) && { unresolvable: true }) }));
}

function hasGlob(tok) { return !tok.quoted && /[*?[]/.test(tok.text); }

function resolveTarget(text, cwd, quoted = false) {
  // A quoted ~ is a literal character to the shell.
  const t = !quoted && /^~(\/|$)/.test(text) ? os.homedir() + text.slice(1) : text;
  if (path.isAbsolute(t)) return path.resolve(t);
  return cwd ? path.resolve(`${cwd}/${t}`) : null;
}

// ─── collision analysis ──────────────────────────────────────────────────────

// Real filesystem operations, injectable for hermetic cross-platform tests.
const realFsx = {
  listDir(dir) { try { return fs.readdirSync(dir); } catch { return null; } },
  pathExists(p) { try { return fs.existsSync(p); } catch { return false; } },
  // Not by an error for a path that is missing: making one takes longer than the question.
  isDirectory(p) { try { return !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(); } catch { return false; } },
  // Is the name free? A dangling link takes it, and so does anything unreadable.
  nameIsFree(p) { try { fs.lstatSync(p); return false; } catch (e) { return e.code === 'ENOENT'; } },
  isLink(p) { try { return !!fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(); } catch { return false; } },
  // With every link followed and every name spelled as on disk; null when missing.
  realPath(p) { try { return fs.existsSync(p) ? fs.realpathSync.native(p) : null; } catch { return null; } },
};

// The paths of one command line, as a tree of places. A folder that many names share
// is resolved, looked up and listed once, and each name in it costs no more than the
// name, however long the path of the folder is. The disk does not change meanwhile.
const SEPARATOR = path.sep === '/' ? '/' : /[\\/]/;
class Place {
  constructor(tree, up, name) {
    this.tree = tree; this.up = up; this.name = name;
    this.length = up ? up.length + (up.up ? 1 : 0) + name.length : name.length;
    this.text = up ? undefined : name;
    this.isShared = false;
    this.below = this.clash = this.listing = this.isReal = this.isThere = this.isFolder = this.isOnWay = undefined;
  }
  sub(name) {
    this.below ??= new Map();
    let place = this.below.get(name);
    if (!place) this.below.set(name, place = new Place(this.tree, this, name));
    return place;
  }
  // Where a relative path leads by its text alone.
  down(text) {
    let at = this;
    for (const part of text.split(SEPARATOR)) if (part === '..') at = at.up ?? at; else if (part && part !== '.') at = at.sub(part);
    return at;
  }
  get path() {
    const { up } = this;
    if (this.text !== undefined) return this.text;
    // Kept for a folder that a second name asks for, and not for each name.
    if (up.isShared) up.text ??= up.spell();
    up.isShared = true;
    return this.spell();
  }
  spell() {
    const names = [];
    let at = this;
    for (; at.text === undefined; at = at.up) names.push(at.name);
    return at.text + (at.up && names.length ? path.sep : '') + names.reverse().join(path.sep);
  }
  get isDirectory() { return this.isFolder ??= this.tree.askDisk().isDirectory(this.path); }
  get exists() { return this.isThere ??= this.tree.askDisk().pathExists(this.path); }
  // Is it there, with every folder on the way to it?
  get isReached() {
    const way = [];
    for (let at = this; at.isOnWay === undefined; at = at.up) { if (!at.up) { at.isOnWay = true; break; } way.push(at); }
    while (way.length) { const at = way.pop(); at.isOnWay = at.up.isOnWay && at.exists; }
    return this.isOnWay;
  }
  get isLink() { return !!this.tree.fsx.isLink?.(this.path); }
  // The place with every link followed and every name spelled as on disk; null when missing.
  get real() {
    if (this.isReal === undefined) {
      const real = this.tree.fsx.realPath ? this.tree.askDisk().realPath(this.path) : this.path;
      this.isReal = real ? this.tree.at(real) : null;
    }
    return this.isReal;
  }
  get entries() { // null when it cannot be listed
    if (this.listing === undefined) {
      const names = this.tree.askDisk().listDir(this.path);
      this.tree.spend(names ? names.length : 0);
      this.listing = names ? { names, asked: 0, exact: null, folded: null } : null;
    }
    return this.listing;
  }
  // How the folder spells this name: the same, in another case, or undefined. Only for
  // a folder that can be listed. The first names are looked for in the list as it is: an
  // index of a large folder takes longer to make.
  spelling(name) {
    const list = this.entries;
    if (!list.exact && ++list.asked > 2) {
      list.exact = new Set(list.names);
      list.folded = new Map();
      for (const e of list.names) if (!list.folded.has(e.toLowerCase())) list.folded.set(e.toLowerCase(), e);
    }
    if (this.has(name)) return name;
    const low = name.toLowerCase();
    return list.exact ? list.folded.get(low) : list.names.find(e => e.toLowerCase() === low);
  }
  has(name) {
    const { exact, names } = this.entries;
    return exact ? exact.has(name) : names.includes(name);
  }
}

class Places {
  constructor(fsx, cwd) {
    this.fsx = fsx;
    this.roots = new Map();
    this.last = null;
    this.work = 0; // counted for every line
    this.followsXargs = false; // and bounded once the reader has an xargs command to follow
    const home = os.homedir();
    for (const root of [cwd, home]) if (root && path.isAbsolute(root)) this.trust(root);
    this.home = path.isAbsolute(home) ? this.at(path.resolve(home)) : null;
    this.lost = new Place(this, this.root(path.sep), '\0'); // stands for a folder that is not followed any more
  }
  spend(characters) {
    this.work += characters;
    if (this.followsXargs && this.work > MOST_WORK) throw new TooMuchText();
  }
  // What was read before this point is in the count already.
  followXargs() {
    this.followsXargs = true;
    this.spend(0);
  }
  askDisk() { this.spend(DISK_COST); return this.fsx; }
  spendOn(tok) { this.spend(tok.text.length + WORD_COST); }
  root(name) {
    if (!this.roots.has(name)) { this.roots.set(name, new Place(this, null, name)); this.roots.get(name).clash = null; }
    return this.roots.get(name);
  }
  at(full) { // a full path, as path.resolve gives it
    // Most paths lie in the same folder as the one before.
    if (full.slice(0, this.last?.path.length) !== this.last?.path) {
      const { root } = path.parse(full);
      this.last = { folder: this.root(root), path: root };
    }
    const place = this.last.folder.down(full.slice(this.last.path.length));
    const folder = place.up ?? place;
    if (folder !== this.last.folder) this.last = { folder, path: folder.up ? folder.path + path.sep : folder.path };
    return place;
  }
  // The names on the way to the folder of the session and the home folder are not
  // judged: that folder can itself be spelled in another case than the disk
  // (`cd ~/github` into `GitHub`), and that is not the agent's typo.
  trust(folder) {
    const { root } = path.parse(folder);
    let at = this.root(root);
    for (const part of folder.slice(root.length).split(path.sep).filter(Boolean)) {
      if (part === '.' || part === '..') break;
      at = at.sub(part);
      at.clash = null;
    }
  }
  inHome(tok) { return !tok.quoted && /^~(\/|$)/.test(tok.text); }
  // The place a token names from a folder, by its text; null when that is not known.
  resolve(tok, from) {
    this.spendOn(tok);
    if (this.inHome(tok)) return this.home ? this.home.down(tok.text.slice(1)) : from && from.down(os.homedir() + tok.text.slice(1));
    return path.isAbsolute(tok.text) ? this.at(path.resolve(tok.text)) : from && from.down(tok.text);
  }
  // The place the system opens when the text has `..` in it: it follows a link
  // before it goes up, so `link/../a` is beside the folder that `link` points to.
  // null without a `..`, or when a folder on the way is missing (the call fails).
  throughLinks(tok, from) {
    this.spendOn(tok);
    let { text } = tok;
    if (!this.fsx.realPath || !/(^|\/)\.\.(\/|$)/.test(text)) return null;
    let at = from;
    if (this.inHome(tok)) { at = this.home; text = text.slice(1); }
    else if (path.isAbsolute(text)) { const { root } = path.parse(text); at = this.root(path.resolve(root)); text = text.slice(root.length); }
    for (const part of at ? text.split('/') : []) {
      if (part !== '..') { at = at.down(part); continue; }
      if (!at.real) return null;
      at = at.real.up ?? at.real;
    }
    return at;
  }
  // A collision exists when some component of the typed path is NOT an on-disk
  // entry of its parent, yet a differently-cased entry is: and the typed path
  // still exists (proving the volume folds case, no probe file needed). A
  // miscased parent (`content/sub` for `Content/sub`) counts as much as a
  // miscased leaf. `clash` is kept on each place for all that lies below it: null
  // while every name is spelled as on disk, false from a name that is not there,
  // or the first name that is there in another case.
  collision(place) {
    const way = [];
    for (let at = place; at.clash === undefined; at = at.up) way.push(at);
    while (way.length) {
      const at = way.pop(), { up, name } = at;
      if (up.clash !== null) { at.clash = up.clash; continue; }
      const actual = up.entries ? up.spelling(name) : at.exists ? name : undefined;
      at.clash = actual === name ? null : actual !== undefined && { at, actual };
    }
    const { clash } = place;
    if (!clash || !place.exists) return null; // not there, or a case-sensitive volume: harmless miss
    return { typed: clash.at.name, actual: clash.actual, parent: clash.at.up.path, actualIsDir: place.isDirectory, isParent: clash.at !== place };
  }
}

// The parts of a text around each place of `marker`, as text.split(marker) gives them, in
// one pass: split can compare a long marker again at every step. `back[i]` is how much of
// the start of the marker also ends at its character i.
function splitterAt(marker) {
  const back = new Int32Array(marker.length);
  const next = (code, k) => {
    while (k && code !== marker.charCodeAt(k)) k = back[k - 1];
    return code === marker.charCodeAt(k) ? k + 1 : 0;
  };
  for (let i = 1; i < marker.length; i++) back[i] = next(marker.charCodeAt(i), back[i - 1]);
  return (text) => {
    const parts = [];
    let from = 0, k = 0;
    for (let i = 0; i < text.length; i++) {
      k = next(text.charCodeAt(i), k);
      if (k < marker.length) continue;
      parts.push(text.slice(from, i + 1 - k));
      from = i + 1;
      k = 0;
    }
    parts.push(text.slice(from));
    return parts;
  };
}

// xargs -I and -J put every item into every place of every word that has the string.
// `templates` are the words, each split at the string once, for all items. How much text
// do they make, beyond using each item once? Counted, not made.
function repeatedText(templates, items, repl) {
  const length = items.reduce((n, item) => n + item.text.length, 0);
  let made = 0, used = 0;
  for (const { word, parts } of templates) {
    const places = parts.length - 1;
    if (!places) continue;
    made += items.length * (word.text.length - places * repl.length + (used++ ? WORD_COST : 0)) + places * length;
  }
  return used ? made - length : 0;
}

// Following xargs is the one thing here whose work can grow with the product of two or
// more parts of a line: its items, the words and places they go into, the string that
// marks the places, and the folders the names may be in. So all work is counted, where it
// happens and before it is done, and in a line where the reader follows an xargs the count
// has a bound. It adds up the characters that are looked at or written, WORD_COST for each
// word, DISK_COST for each question to the disk, and the folders a step adds up. Past the
// bound the line is refused. The dearest lines under it take about 170 ms with Node 18 on
// a laptop; everyday lines need a few thousand.
const WORD_COST = 32; // what one more word counts for, in characters
const MOST_WORK = 1 << 21;
const TIMES_READ = 3; // the line itself: without comments, as commands, as words
const DISK_COST = 128; // what a question to the disk counts for

// Programs that empty, replace or delete a file named on their command line.
// `arg` and `long`: options that take a value, as in WRAPPERS. `out`: options whose
// value is a file the program writes; `download`: the ones that hold what was
// fetched. `exact`: long names are not shortened.
const COPY = { arg: 'St', long: ['suffix', 'target-directory'] };
const WRITERS = {
  mv: COPY, cp: COPY, ln: COPY,
  install: { arg: 'gmotB', long: ['group', 'mode', 'owner', 'suffix', 'target-directory'] },
  rsync: { exact: true, arg: 'efBTM@', long: ['exclude', 'include', 'filter', 'exclude-from', 'include-from', 'files-from', 'rsh', 'rsync-path', 'log-file', 'chmod', 'chown', 'bwlimit', 'timeout', 'port', 'suffix', 'backup-dir', 'temp-dir', 'partial-dir', 'link-dest', 'copy-dest', 'compare-dest', 'max-size', 'min-size', 'max-delete', 'out-format', 'info', 'password-file'] },
  scp: { exact: true, arg: 'cDFiJloPSX' },
  ditto: { exact: true, long: ['arch', 'bom', 'lang', 'sequesterRsrc'] },
  tee: {}, unlink: {}, sponge: {},
  truncate: { arg: 'sr', long: ['size', 'reference'] },
  shred: { arg: 'ns', long: ['iterations', 'size', 'random-source'] },
  dd: {},
  sort: { arg: 'koStT', long: ['key', 'output', 'buffer-size', 'field-separator', 'temporary-directory', 'parallel', 'batch-size', 'compress-program', 'files0-from'], out: ['-o', '--output'] },
  curl: { exact: true, arg: 'AbcCdDeEFHKmoPQrtTuUwxXyYz', long: ['output', 'output-dir', 'cookie-jar', 'dump-header', 'header', 'data', 'data-raw', 'data-binary', 'data-urlencode', 'json', 'form', 'request', 'user', 'user-agent', 'url', 'cookie', 'referer', 'proxy', 'cacert', 'cert', 'key', 'write-out', 'upload-file', 'connect-timeout', 'max-time', 'retry', 'retry-delay', 'retry-max-time', 'resolve', 'range', 'continue-at', 'config', 'max-redirs', 'limit-rate'], out: ['-o', '--output', '-c', '--cookie-jar', '-D', '--dump-header'], download: ['-o', '--output'] },
  wget: { exact: true, arg: 'aoeiBtOTwQPUlARDIX', long: ['output-document', 'output-file', 'append-output', 'input-file', 'tries', 'timeout', 'wait', 'user-agent', 'header', 'directory-prefix', 'level', 'post-data', 'user', 'password'], out: ['-O', '--output-document', '-o', '--output-file'], download: ['-O', '--output-document'] },
};

// Split arguments into options, as [name, value token or null], and operands.
function readOptions(args, { arg = '', long = [], exact = false }) {
  const opts = [], operands = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i], t = tok.text;
    if (t === '--') { for (const after of args.slice(i + 1)) operands.push(after); break; }
    if (!t.startsWith('-') || t === '-') { operands.push(tok); continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq !== -1) opts.push([t.slice(0, eq), { ...tok, text: t.slice(eq + 1) }]);
      else opts.push([t, long.some(l => exact ? t === `--${l}` : isOption(t, `--${l}`)) ? args[++i] || null : null]);
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      if (!arg.includes(t[k])) { opts.push([`-${t[k]}`, null]); continue; }
      opts.push([`-${t[k]}`, k + 1 < t.length ? { ...tok, text: t.slice(k + 1) } : args[++i] || null]);
      break;
    }
  }
  return { opts, operands };
}

// Is the option one of these names? GNU programs accept a shortened long name.
function isOption(name, ...names) {
  return names.some(n => n === name || (name.startsWith('--') && name.length > 4 && n.startsWith(name)));
}

// The last part of a source's path: the name it gets in a target folder. null when
// the text does not settle it. It can, even when the folder is a variable.
function sourceName(tok) {
  const name = tok.text.slice(tok.text.lastIndexOf('/') + 1);
  if (['', '.', '..'].includes(name) || (!tok.quoted && /[*?[]/.test(name))) return null;
  return tok.unresolvable && /[$`{}()[\]]/.test(name) ? null : name;
}

// What a program does to the files it names. Each entry has `tok`, the name as
// typed, and one of:
//   sources   they are copied, moved or linked to `tok`, or into it when it is a
//             folder (`into`: always; `direct`: never; `nofollow`: not when it is
//             a link); with `links`, also when source and target are one file;
//             with `swaps`, a link to a folder is replaced and not written through
//   removes   the entry is deleted, so a link counts even when it leads to a folder
//   empties   the folder loses what the source does not have
//   files     the files written, each named from the folder `tok`
//   (none)    the file is emptied and written again
// `appended`: xargs adds names that are not known after these arguments.
function fileWrites(cmd, args, appended) {
  const writer = Object.hasOwn(WRITERS, cmd) ? WRITERS[cmd] : null;
  if (!writer) return [];
  const { opts, operands } = readOptions(args, writer);
  const is = (f, names) => writer.exact ? names.includes(f) : isOption(f, ...names);
  const has = (...names) => opts.some(([f]) => is(f, names));
  const valueOf = (...names) => opts.filter(([f, v]) => v && is(f, names)).map(([, v]) => v);
  if (has('--help', '--version')) return [];
  if (cmd === 'tee' || cmd === 'sponge') return has('-a', '--append') ? [] : operands.map(tok => ({ tok }));
  if (cmd === 'unlink') return operands.map(tok => ({ tok, removes: true }));
  // A size after `+` or `>` only makes the file longer.
  if (cmd === 'truncate' && valueOf('-s', '--size').some(v => /^[+>]/.test(v.text))) return [];
  if (cmd === 'truncate' || cmd === 'shred') return operands.map(tok => ({ tok }));
  if (cmd === 'dd' && [/^oflag=\S*append/, /^conv=\S*notrunc/].every(f => operands.some(t => f.test(t.text)))) return [];
  if (cmd === 'dd') return operands.filter(t => t.text.startsWith('of=')).map(t => ({ tok: { ...t, text: t.text.slice(3) } }));
  if (writer.out) {
    // These keep a downloaded file that is there, or add to it. The other files the
    // options name, such as a log or the cookies, are written all the same.
    const kept = cmd === 'curl' ? has('--no-clobber', '-C', '--continue-at') : cmd === 'wget' && has('-c', '--continue', '--no-clobber');
    const names = kept ? writer.out.filter(f => !writer.download.includes(f)) : writer.out;
    const out = valueOf(...names).filter(t => t.text !== '-');
    // `sort -o a a` sorts a file in place.
    if (cmd === 'sort') return out.slice(-1).map(tok => ({ tok, sources: operands, direct: true }));
    const dir = cmd === 'curl' ? valueOf('--output-dir').pop() : null;
    const remote = cmd === 'curl' && !kept && has('-O', '--remote-name', '--remote-name-all')
      ? operands.map(t => ({ ...t, text: t.text.split(/[?#]/, 1)[0] })).filter(t => /^(\w+:\/\/)?[^/]+\/./.test(t.text) || t.unresolvable).map(t => sourceName(t)).filter(Boolean)
      : [];
    const files = [...out, ...remote.map(text => ({ text, quoted: true }))];
    return dir && files.length ? [{ tok: dir, files }] : files.map(tok => ({ tok }));
  }

  if (cmd === 'ln' && !has('-f', '-F', '-b', '-i', '--force', '--backup', '--interactive')) return []; // fails when the name is taken
  if (cmd === 'install' && has('-d', '--directory')) return [];
  if (cmd === 'rsync' && has('-n', '--dry-run', '--list-only')) return [];
  if (cmd === 'cp' || cmd === 'mv') {
    // The last of -f, -i and -n decides.
    const last = opts.map(([f]) => f).filter(f => isOption(f, '-f', '-i', '-n', '--force', '--interactive', '--no-clobber')).pop();
    if (last && isOption(last, '-n', '--no-clobber')) return [];
    if (valueOf('--update').some(v => v.text.startsWith('none')) || has('--attributes-only')) return [];
  }
  const shared = { links: cmd === 'ln', swaps: cmd === 'ln' || cmd === 'mv', direct: has('-T', '--no-target-directory'), nofollow: cmd === 'ln' ? has('-h', '-n', '--no-dereference') : cmd === 'mv' && has('-h') };
  const folder = cmd === 'rsync' || cmd === 'scp' || cmd === 'ditto' ? null : valueOf('-t', '--target-directory').pop();
  if (folder) return [{ tok: folder, sources: operands, into: true, ...shared }];
  if (appended) return []; // the target is among the names xargs adds
  if (cmd === 'ln' && operands.length === 1) return [{ tok: { text: '.', quoted: true }, sources: operands, into: true, ...shared }];
  if (operands.length < 2) return [];
  const tok = operands[operands.length - 1];
  let sources = operands.slice(0, -1);
  if (cmd === 'rsync' || cmd === 'scp') {
    if (/^[^/]*:/.test(tok.text)) return []; // on another machine
    sources = sources.map(t => ({ ...t, text: t.text.replace(/^[^/]*:/, '') }));
  }
  const writes = cmd === 'rsync' && has('--ignore-existing') ? [] : [{ tok, sources, ...shared }];
  // With a slash after the source, its contents become the contents of the target.
  if (cmd === 'rsync' && opts.some(([f]) => /^--del(ete.*)?$/.test(f)) && sources.some(t => /(^|\/)\.?$/.test(t.text))) writes.push({ tok, empties: true });
  return writes;
}

// Blank the `>` inside `(( … ))` and the old `$[ … ]`, where it compares two numbers.
function blankArithmetic(command) {
  if (!/\(\(|\$\[/.test(command)) return command;
  const open = [], marks = new Map(), squares = [];
  for (let i = 0; i < command.length; i++) {
    if (command[i] === '\\') { i++; continue; }
    const e = spanEnd(command, i);
    if (e !== -1) { i = e - 1; continue; }
    if (command[i] === '[' && (squares.length || command[i - 1] === '$')) squares.push(i);
    else if (command[i] === ']' && squares.length) {
      const from = squares.pop();
      marks.set(from, (marks.get(from) || 0) + 1);
      marks.set(i, (marks.get(i) || 0) - 1);
    } else if (command[i] === '(') open.push(i);
    else if (command[i] === ')' && open.length) {
      const from = open.pop();
      if (command[i + 1] === ')' && open.length && open[open.length - 1] === from - 1) {
        marks.set(from, (marks.get(from) || 0) + 1);
        marks.set(i, (marks.get(i) || 0) - 1);
      }
    }
  }
  let depth = 0, out = '';
  for (let i = 0; i < command.length; i++) {
    depth += marks.get(i) || 0;
    out += depth > 0 && command[i] === '>' ? ' ' : command[i];
  }
  return out;
}

const RECURSIVE_FLAG = (f) => /^-[A-Za-z]*[rR]/.test(f) || f === '--recursive';
const DIR_FLAG = (f) => /^-[A-Za-z]*d/.test(f) || f === '--dir';

// Split flags from operands for a token list (POSIX `--` ends option parsing).
// Quoting does not matter here: the command still sees `"-rf"` as a flag.
function splitArgs(tokens) {
  const flags = [], operands = [];
  let sawDoubleDash = false;
  for (const t of tokens) {
    if (!sawDoubleDash && t.text === '--') { sawDoubleDash = true; continue; }
    if (!sawDoubleDash && t.text.startsWith('-') && t.text !== '-') { flags.push(t.text); continue; }
    operands.push(t);
  }
  return { flags, operands };
}

// The whole line `mv A B && mv B C`. A name is bare or in one pair of quotes, with
// no character that a shell expands.
const NAME = `([\\w./@%+,-]+|'[\\w./@%+, -]+'|"[\\w./@%+, -]+")`;
const TWO_MOVES = new RegExp(`^[ \\t]*mv[ \\t]+${NAME}[ \\t]+${NAME}[ \\t]*&&[ \\t]*mv[ \\t]+${NAME}[ \\t]+${NAME}[ \\t\\n]*$`);

// Is the line (`m`: its TWO_MOVES match) a case-only rename through a temporary name, with `hit` the entry
// the first mv moves away? 'literal' when every name is in single quotes,
// 'rewritable' when one is not: a zsh global alias can turn a bare word into
// another name before mv sees it, and history expansion reaches into double
// quotes. All names must be in one folder. The temporary name must be free:
// `mv -n` and `mv -i` (often an alias) can leave A in place and still exit 0 when
// it is taken, and the second mv would then overwrite A.
function twoStepRename(m, cwd, hit, fsx) {
  if (!m) return null;
  const typed = m.slice(1);
  const words = typed.map(w => w.replace(/^['"]|['"]$/g, ''));
  if (words.some(w => w.startsWith('-') || w.split('/').includes('..'))) return null;
  const [from, temp, again, to] = words;
  const dirOf = (w) => w.slice(0, w.lastIndexOf('/') + 1);
  const nameOf = (w) => w.slice(w.lastIndexOf('/') + 1);
  if (temp !== again || dirOf(from) !== dirOf(temp) || dirOf(temp) !== dirOf(to)) return null;
  const target = resolveTarget(to, cwd, true), free = resolveTarget(temp, cwd, true);
  const renames = !!target && !!nameOf(temp) && nameOf(from) === hit.actual && nameOf(to) === hit.typed
    && path.dirname(target) === hit.parent && fsx.nameIsFree(free);
  if (!renames) return null;
  return typed.every(w => w.startsWith("'")) ? 'literal' : 'rewritable';
}

// Does the first substitution in this word run mktemp? Then it leads to a new folder.
function makesFolder(text) {
  const at = text.search(/\$\(|`/), inner = text.slice(at + (text[at] === '`' ? 1 : 2), spanEnd(text, at) - 1);
  return splitSegments(inner).some((part) => programName(peelWrappers(tokenize(part.text)).tokens[0]?.text || '') === 'mktemp');
}

// Commands that do not put a file back under a name the line has freed.
const LEAVES_NAMES = new Set(['echo', 'printf', 'cat', 'true', ':', 'test', '[', 'ls', 'pwd', 'sleep', 'grep', 'sed', 'awk', 'sort', 'head', 'tail', 'tr', 'cut', 'jq', 'wc']);

// Every destructive collision of one command string, in the order of the line:
// { level, cmd, typed, actual, parent }.
//
// State model: `shell` is the set of candidate cwds the shell could be in
// (null = unknown), `lastStatus` is the last command's exit status
// ('ok' | 'fail' | 'unknown') and gates `&&` / `||` segments. `dirStack`
// mirrors pushd/popd; `subStack` snapshots the cwd at `(` and restores it at
// `)`; `createdDirs` remembers `mkdir` targets from earlier in the same line
// so a following `cd` into a not-yet-existing directory is still tracked.
//
// Files that a command writes are judged from `near`, a second set of cwds. It
// takes a `mkdir` that can work, and a `cd` before `&&`, at their word: people
// make a folder and write files there in one line all day, and the same name one
// folder up is not what such a line hits. `ifSkipped` holds the cwds that count
// again once the `&&` chain is over. `names` holds what the line itself did to a
// name before the write: null when it is free, or its new spelling.
// `onlyInChain` lists what holds only while every command before `&&` worked.
// A step counts only when its text shows that it happens: not a dry run, a removal
// that may ask, or a command in the background.
//
// With `plain` the line is read as it was before writes were judged: a word with
// `$` is unknown and names of programs count only in lower case.
const MOST_DIRS = 64, MOST_SHELL_DIRS = 256;
const MOST_REPEATED = 65536; // characters that xargs -I or -J adds by using its items again
const LONGEST_MISSING = 1024; // characters of a folder that is not on the disk
function walk(command, cwd, tree, plain) {
  const { fsx } = tree, LOST = [tree.lost];
  const hits = [];
  const add = (level, cmd, hit, more) => { hits.push({ level, cmd, ...hit, ...more }); };
  let shell = cwd && path.isAbsolute(cwd) ? [tree.at(path.resolve(cwd))] : null;
  let lastStatus = 'ok';
  let dirStack = null, nearStack = null; // the last pushd: { shell or near, below }, see allOf
  let twoMoves = null; // the line as two moves, read once when it is needed
  const subStack = [], createdDirs = new Set();
  let madeSomewhere = false; // a mkdir in a folder that is not followed: any path may be the one it made
  let near = shell, nearOk = true, ifSkipped = [], inTest = false;
  const madeDirs = new Set();
  // What the line did to an entry of a folder is kept in a tree of its own, by real path
  // and without case: two paths to one file lead to one entry. `now` is the spelling the
  // line gave it, or null when it is free; `gone` when it may have been deleted or moved.
  const entries = new Map();
  const entryIn = (folder, name) => {
    const low = name.toLowerCase();
    folder.below ??= new Map();
    if (!folder.below.has(low)) folder.below.set(low, { up: folder, below: null, now: undefined, gone: false });
    return folder.below.get(low);
  };
  const entryAt = (place) => {
    const way = [];
    let at = place;
    for (; !entries.has(at) && at.up; at = at.up) way.push(at);
    if (!entries.has(at)) entries.set(at, { up: null, below: null, now: undefined, gone: false });
    let entry = entries.get(at);
    while (way.length) { at = way.pop(); entry = entryIn(entry, at.name); entries.set(at, entry); }
    return entry;
  };
  const inFolders = new Map(); // folder: its entry, at its real path
  const entryOf = (place) => {
    if (!place.up) return entryAt(place);
    if (!inFolders.has(place.up)) inFolders.set(place.up, entryAt(place.up.real ?? place.up));
    return entryIn(inFolders.get(place.up), place.name);
  };
  const names = {
    touched: [],
    set(entry, now) { if (entry.now === undefined) this.touched.push(entry); entry.now = now; },
    delete(entry) { entry.now = undefined; },
    clear() { for (const entry of this.touched) entry.now = undefined; this.touched = []; },
  };
  let anyGone = false;
  let stackUnsure = false; // a pushd that may have failed
  let lastNear = null; // where `cd -` goes
  const groups = []; // what `{ … }` restores when it runs in a subshell
  let onlyInChain = [];
  const note = (sure, kept, ...entry) => { // entry: what Set.add or Map.set takes
    if (kept === names) names.set(...entry); else kept.add(...entry);
    if (!sure) onlyInChain.push([kept, entry[0]]);
  };
  // Every folder of the stack from this node down. Kept on the nodes, so a stack that
  // a subshell gives back is not read again.
  const allOf = (node) => {
    const todo = [];
    for (let at = node; at && at.all === undefined; at = at.below) todo.push(at);
    while (todo.length) { const at = todo.pop(); at.all = few(union(at.near, at.below ? at.below.all : null)); }
    return node.all;
  };
  let branches = 0; // open `if`, loops and functions: what is in them may not run

  // Merge candidate sets; null means "no further information", so the known
  // side wins (its candidates still get checked: fail-closed).
  const union = (a, b) => {
    if (a === null || a === b) return b;
    if (b === null) return a;
    if (a === LOST || b === LOST) return LOST;
    tree.spend(WORD_COST + a.length + b.length);
    return [...new Set([...a, ...b])];
  };
  // Past this many folders, or in a long one that is not there, the folder is no
  // longer followed: what acts on a relative name is refused from there on, until a
  // `cd` to a full path.
  const few = (dirs, most = MOST_DIRS) => !dirs || dirs === LOST ? dirs
    : dirs.length > most || dirs.some(d => d?.length > LONGEST_MISSING && !d.isDirectory) ? LOST : dirs;
  const fewShell = (dirs) => few(dirs, MOST_SHELL_DIRS);

  // The place a token names for the system, from folder d.
  const isRelative = (tok) => !path.isAbsolute(tok.text) && !tree.inHome(tok);
  const spendOnAll = (toks) => { for (const tok of toks) tree.spendOn(tok); };
  // The command behind its wrappers. Only here does a word turn out to be an xargs,
  // however it is spelled, so only here does the bound on the work begin.
  const peel = (toks, asBefore) => {
    const peeled = peelWrappers(toks, asBefore);
    if (peeled.xargs) tree.followXargs();
    return peeled;
  };
  const place = (tok, d) => tok.unresolvable || hasGlob(tok) ? null
    : d === tree.lost && isRelative(tok) ? d.sub(path.basename(tok.text))
    : tree.throughLinks(tok, d) ?? tree.resolve(tok, d);
  const isLost = (place) => place === tree.lost || place.up === tree.lost;
  const onDisk = (d) => d.isDirectory || !!d.entries;
  // Folder d is not on the disk and the name does not lead out of it, so there is
  // nothing it can hit.
  const nowhere = (tok, d) => {
    tree.spendOn(tok);
    return !!d && !isLost(d) && !onDisk(d) && isRelative(tok) && !/(^|\/)\.\.(\/|$)/.test(tok.text);
  };
  const placesIn = (tok, dirs) => (dirs || [null]).map(d => [place(tok, d), d]).filter(([p]) => p);
  // The same, where what the command does to the name matters to a later step.
  const placesHeld = (tok, dirs) => placesIn(tok, (dirs || [null]).filter(d => madeDirs.has(d) || !nowhere(tok, d)));
  const inFolder = (tok, from) => { // where `env -C DIR` / `sudo -D DIR` run the command
    if (from === LOST && !tok.unresolvable && isRelative(tok)) return LOST;
    const dirs = (from || [null]).flatMap(d => tok.unresolvable ? [] : [tree.resolve(tok, d), tree.throughLinks(tok, d)]).filter(Boolean);
    return dirs.length ? [...new Set(dirs)] : [null];
  };
  const lineName = (place) => { // undefined when the line has not touched the name
    if (!names.touched.length) return undefined;
    const entry = entryOf(place);
    if (entry.now !== undefined) return entry.now;
    for (let up = entry.up; up?.up; up = up.up) if (up.now === null) return place.exists ? null : undefined;
    return undefined;
  };
  const markGone = (place) => { entryOf(place).gone = anyGone = true; };
  // Is the folder, or one above it, marked? With `back`, take the marks away.
  const mayBeGone = (place, back = false) => {
    if (!anyGone) return false;
    const entry = entryOf(place);
    for (let at = entry; at && (at.up || at === entry); at = at.up) if (back) at.gone = false; else if (at.gone) return true;
    return false;
  };
  // Did the line free or delete the place, or a folder above it?
  const isTouched = (place) => {
    if (!anyGone && !names.touched.length) return false;
    for (let at = entryOf(place); at; at = at.up) if (at.gone || at.now === null) return true;
    return false;
  };
  const isFolder = (place) => (madeDirs.has(place) || place.isDirectory) && !mayBeGone(place);
  // Does the last part of this path name an entry that is spelled in another case?
  // Folders on the way there are not judged here.
  const entryCollision = (place) => isLost(place) ? { typed: place.name, unknown: true, actualIsDir: false, isParent: false }
    : place.up ? childCollision(place) : null;
  const childCollision = (place) => {
    const folder = place.up.real, typed = place.name;
    if (!folder?.entries) return null;
    const now = lineName(place);
    const actual = now !== undefined ? now : folder.spelling(typed);
    if (!actual || actual === typed) return null;
    // One of the two spellings is not in the folder, and yet it opens a file: this
    // disk ignores case. Otherwise they are two files.
    if (![typed, actual].some(n => !folder.has(n) && folder.sub(n).exists)) return null;
    return { typed, actual, parent: folder.path, actualIsDir: folder.sub(typed).isDirectory, isParent: false };
  };
  // A name that was free is taken by what is written to it.
  const fill = (place) => { if (names.touched.length && entryOf(place).now === null) names.set(entryOf(place), place.name); };
  const judgeWrites = (cmd, args, dirs, appended) => {
    spendOnAll(args);
    const writes = fileWrites(cmd, args, appended);
    // Is every written name on the line? `cp -n` and `tee -a` overwrite nothing, but
    // they do fill a name that is free.
    let known = writes.length > 0 && !appended && !/^(rsync|scp|ditto|curl|wget)$/.test(cmd);
    for (const w of writes) {
      if (w.tok.unresolvable || hasGlob(w.tok)) { known = false; continue; }
      for (const [at, d] of placesIn(w.tok, (dirs || [null]).filter(d => !nowhere(w.tok, d)))) {
        const replacesLink = w.removes || (w.swaps && (w.direct || (w.nofollow && at.isLink)));
        const judge = (hit, file = at) => {
          if (hit && w.empties && (hit.actualIsDir || hit.unknown)) add('critical', `${cmd} --delete`, hit);
          else if (hit && !w.empties && (!hit.actualIsDir || (replacesLink && file.isLink))) add('high', cmd, hit);
        };
        if (w.files) {
          // In a folder that is not there, only a name that leads out of it can hit a
          // file. curl may make the folder first, and then which file is not known.
          const from = at.isDirectory ? at : tree.lost;
          for (const f of w.files) {
            const file = nowhere(f, at) ? null : place(f, from);
            if (file) judge(entryCollision(file), file);
          }
          continue;
        }
        const sources = (w.sources || []).map(s => ({ name: sourceName(s), p: place(s, d) }));
        // Source and target are one file: a case-only rename, or an error.
        const isFile = (s, target) => !w.links && !!s.p && s.p.name.toLowerCase() === target.name.toLowerCase() && entryOf(s.p) === entryOf(target);
        const inside = w.sources && lineName(at) !== null && (w.into || (!w.direct && !replacesLink && at.isDirectory));
        if (!inside) {
          // A write cannot replace a folder, so a name that opens one is not compared.
          const spared = !w.empties && at.isDirectory && !(replacesLink && at.isLink);
          const hit = spared ? null : entryCollision(at);
          if (hit && !sources.some(s => isFile(s, at))) judge(hit);
          if (!w.removes) fill(at);
        } else if (isLost(at)) judge(entryCollision(at));
        else if (at.real?.entries) {
          for (const s of sources) {
            if (!s.name) continue;
            const target = at.sub(s.name), hit = childCollision(target);
            if (hit && !isFile(s, target)) judge(hit, target);
            fill(target);
          }
        }
        known &&= !names.touched.length || sources.every(s => s.p && s.name && !s.p.isDirectory);
      }
    }
    if (!known) names.clear();
  };
  // A rename frees the old name, when the new one was not taken. Options other than
  // -f and -v can make it a dry run, or leave the file where it is.
  const noteRename = (args, dirs, sure, happens) => {
    spendOnAll(args);
    const { opts, operands } = readOptions(args, COPY);
    const into = opts.some(([f]) => isOption(f, '-t', '--target-directory'));
    for (const t of into ? operands : operands.slice(0, -1)) for (const [p] of placesHeld(t, dirs)) markGone(p);
    if (!happens || opts.some(([f]) => !/^(-f|-v|--force|--verbose)$/.test(f))) return;
    if (operands.length !== 2 || dirs?.length !== 1 || dirs[0] === tree.lost) return;
    const [from, to] = operands.map(t => place(t, dirs[0]));
    if (!from || !to) return;
    const old = entryOf(from);
    const dest = entryOf(to) !== old && to.isDirectory && from.up ? to.sub(from.name) : to;
    fill(dest);
    if (entryOf(dest) === old) note(sure, names, old, dest.name);
    else if (fsx.nameIsFree?.(dest.path)) note(false, names, old, null);
  };

  const segs = splitSegments(plain ? preprocess(command) : blankArithmetic(preprocess(command)), plain);
  for (const { text } of segs) tree.spend(TIMES_READ * text.length + WORD_COST);
  let pipeSrc = null; // the previous segment's command, read by a piped xargs
  let piped = new Set(); // the words of the pipeline so far
  for (let si = 0; si < segs.length; si++) {
    const { text, connector } = segs[si];
    const nextConn = si + 1 < segs.length ? segs[si + 1].connector : null;
    const src = connector === '|' ? pipeSrc : null;
    pipeSrc = null;

    const link = segs[si].joined || connector; // the operator before this command
    if (link && link !== '&&' && link !== '|') {
      if (ifSkipped.length) near = few(union(near, ifSkipped));
      ifSkipped = [];
      for (const [kept, key] of onlyInChain) kept.delete(key);
      onlyInChain = [];
    }
    const before = nearOk;
    nearOk = false;

    const runs = connector === '&&' ? (lastStatus === 'ok' ? true : lastStatus === 'fail' ? false : 'maybe')
               : connector === '||' ? (lastStatus === 'fail' ? true : lastStatus === 'ok' ? false : 'maybe')
               : true;
    if (runs === false) continue; // this segment cannot execute

    const redirects = [];
    const raw = tokenize(text, { plain, redirects });
    let lo = 0, hi = raw.length;
    while (lo < hi && raw[lo].text === '(') { subStack.push({ shell, near, ifSkipped, lastNear, dirStack, nearStack }); lo++; }
    let closers = 0;
    while (hi > lo && raw[hi - 1].text === ')') { closers++; hi--; }
    const closeSubshells = () => {
      while (closers-- > 0) {
        const pushed = dirStack;
        if (subStack.length) ({ shell, near, ifSkipped, lastNear, dirStack, nearStack } = subStack.pop()); // `( … )` never moves the parent
        if (plain) dirStack = pushed;
        lastStatus = 'unknown'; nearOk = false;
      }
    };

    for (let i = lo; i < hi && !raw[i].quoted && SHELL_KEYWORDS.has(raw[i].text); i++) {
      if (/^(if|for|while|until|case|function)$/.test(raw[i].text)) branches++;
      else if (/^(fi|done|esac)$/.test(raw[i].text) && branches) branches--;
      else if (raw[i].text === '{') groups.push({ near, lastNear, dirStack, nearStack });
      else if (raw[i].text === '}' && groups.length) {
        // `{ … } | x` and `{ … } &` run in a subshell too.
        const outside = groups.pop();
        if (nextConn === '|' || nextConn === '&') { ({ near, lastNear, nearStack } = outside); if (!plain) ({ dirStack } = outside); madeDirs.clear(); }
      }
    }
    if (raw[lo + 1]?.text === '(' && raw[lo + 2]?.text === ')') branches++; // name() { … }
    const inBody = lo < hi && !raw[lo].quoted && /^(then|else|elif|do)$/.test(raw[lo].text);
    const sure = !branches && !inBody && (link === '&&' || link === '|' ? before : link !== '||');
    if (raw.some(t => t.unresolvable && /[(`]/.test(t.text))) names.clear();

    if (!plain) {
      // Inside `[[ … ]]` a `>` compares two texts. Such a test can go on past `&&`.
      let from = lo;
      while (from < hi && !raw[from].quoted && (SHELL_KEYWORDS.has(raw[from].text) || raw[from].text === '!')) from++;
      const begins = raw[from]?.text === '[[' && !raw[from].quoted;
      const wasInTest = inTest && /^(&&|\|\|?|\n)$/.test(link || '');
      const end = begins || wasInTest ? raw.findIndex((t, i) => i >= (begins ? from : 0) && t.text === ']]' && !t.quoted) : -1;
      inTest = (begins || wasInTest) && end === -1;
      for (const r of redirects) {
        if (inTest ? !begins || r.at > from : r.at <= end) continue;
        // A redirect after `)` is opened by the shell outside those brackets.
        const closed = Math.min(r.at - hi, subStack.length);
        const openedIn = closed > 0 ? subStack[subStack.length - closed].near : near;
        for (const [p] of placesIn(r, (openedIn || [null]).filter(d => !nowhere(r, d)))) {
          const hit = r.appends || p.isDirectory ? null : entryCollision(p);
          if (hit) add('high', "a '>' redirect", hit);
          fill(p);
        }
      }
    }

    const peeled = peel(raw.slice(lo, hi).filter(t => t.quoted || (t.text !== '(' && t.text !== ')')), plain);
    let tokens = peeled.tokens;
    const negated = peeled.negated;
    if (!tokens.length) { closeSubshells(); continue; }
    // Only the shell itself can change its folder, and it knows its builtins in lower
    // case alone: `CD`, `/usr/bin/cd` and `env cd` start a program that changes nothing.
    const moves = /^(cd|pushd|popd)$/.test(plain ? path.basename(tokens[0].text) : peeled.inShell ? tokens[0].text : '');
    const cmd = plain ? path.basename(tokens[0].text) : moves ? tokens[0].text : programName(tokens[0].text);
    pipeSrc = { cmd, args: tokens.slice(1) };
    if (connector !== '|') piped = new Set();
    // `sort a | sponge a` changes a file in place.
    const inPlace = cmd === 'sponge' && tokens.some(t => piped.has(t.text));
    for (let i = 1; i < tokens.length; i++) piped.add(tokens[i].text);

    // A `cd` followed by `&` (background) or `|` (pipeline) runs in a subshell
    // and never moves the parent: keep the old cwd, add the new fail-closed.
    const detached = nextConn === '&' || nextConn === '|';
    const happens = !detached && !negated && peeled.plainRun && !peeled.xargs;

    if (moves && cmd !== 'popd') {
      let operand = 1;
      if (!plain && cmd === 'cd') {
        while (/^-[LPe@]+$/.test(tokens[operand]?.text)) operand++;
        if (tokens[operand]?.text === '--') operand++;
      }
      const target = tokens[operand];
      if (cmd === 'pushd' && /^[-+]/.test(target?.text)) stackUnsure = true;
      // `cd "$(git rev-parse --show-toplevel)"` usually lands where we already
      // are, so keep checking the current cwd rather than forgetting it.
      if (target?.unresolvable && /\$\(|`/.test(target.text)) {
        tree.spendOn(target);
        if (makesFolder(target.text)) near = null;
        lastStatus = 'unknown'; closeSubshells(); continue;
      }
      const landsIn = (before) => { // null when the text does not say
        if (cmd === 'cd' && !target) return tree.home && [tree.home];
        if (!target || target.unresolvable || target.text === '-') return null;
        if (before === LOST && isRelative(target)) return LOST;
        const starts = before && isRelative(target) ? before : [before ? before[0] : null]; // a full path is the same from everywhere
        const afters = [...new Set(starts.map(d => tree.resolve(target, d)).filter(Boolean))];
        return afters.length ? afters : null;
      };
      if (cmd === 'pushd') { dirStack = { shell, below: dirStack }; nearStack = { near, below: nearStack }; }
      const afters = fewShell(landsIn(shell)), newNear = cmd === 'cd' && target?.text === '-' ? lastNear : few(landsIn(near));
      const before = near;
      let newShell = afters, newStatus = 'unknown';
      if (afters) {
        const ex = afters === LOST ? [undefined] : afters.map(a => a.isDirectory ? true : madeSomewhere || createdDirs.has(a) ? undefined : false);
        if (ex.every(v => v === true)) newStatus = 'ok';
        else if (ex.every(v => v === false)) { newShell = shell; newStatus = 'fail'; }
        else newShell = fewShell(union(shell, afters));
      }
      if (detached) { shell = fewShell(union(shell, newShell)); lastStatus = 'ok'; near = few(union(near, newNear)); }
      else {
        if (runs === 'maybe') { shell = fewShell(union(shell, newShell)); lastStatus = 'unknown'; }
        else { shell = newShell; lastStatus = negated ? 'unknown' : newStatus; }
        nearOk = sure && !negated && !!newNear?.every(isFolder);
        if (newNear && !nearOk) ifSkipped = few(union(ifSkipped, near)) || [];
        near = negated ? few(union(near, newNear)) : newNear;
        if (cmd === 'pushd' && !nearOk) stackUnsure = true;
        lastNear = nearOk ? before : few(union(lastNear, before));
      }
      closeSubshells();
      continue;
    }
    if (moves) { // popd
      if (dirStack) {
        const popped = dirStack, before = near, certain = runs === true && !detached;
        dirStack = popped.below;
        shell = certain ? popped.shell : fewShell(union(popped.shell, shell));
        // After a pushd that may have failed, popd can lead to any folder of the stack.
        const back = !nearStack ? null : stackUnsure ? allOf(nearStack) : nearStack.near;
        if (nearStack && (certain || !stackUnsure)) nearStack = nearStack.below;
        near = !stackUnsure && certain && tokens.length === 1 ? back : few(union(back, near));
        if (!detached) lastNear = certain && !stackUnsure ? before : few(union(lastNear, before));
      } // popd on an empty stack fails: cwd unchanged
      lastStatus = 'unknown';
      closeSubshells();
      continue;
    }

    const judged = ['rm', 'rmdir', 'mv', 'mkdir', 'touch', 'find'].includes(cmd);
    if (!judged && (plain || !Object.hasOwn(WRITERS, cmd))) {
      if (cmd === 'git' && tokens[1]?.text === 'mv') {
        // Without -f, git refuses a name that is taken; -n only says what it would do.
        const { flags } = splitArgs(tokens.slice(2));
        const given = (re, long) => flags.some(f => re.test(f) || f === long);
        if (!plain && given(/^-\w*f/, '--force') && !given(/^-\w*n/, '--dry-run')) judgeWrites('mv', tokens.slice(2), near, false);
        if (!given(/^-\w*n/, '--dry-run') && !peeled.inert) noteRename(tokens.slice(2), near, sure && peeled.inShell, happens);
      } else if (!LEAVES_NAMES.has(cmd)) names.clear();
      lastStatus = 'unknown';
      closeSubshells();
      continue;
    }

    const dirs = peeled.chdir ? fewShell(inFolder(peeled.chdir, shell)) : shell || [null];
    // Where that folder is missing, the command does not start.
    const starts = (d) => d === null || d === tree.lost || madeDirs.has(d) || onDisk(d);
    const nearDirs = peeled.chdir ? few(inFolder(peeled.chdir, near).filter(starts)) : near;
    const check = (tok) => {
      if (tok.unresolvable || hasGlob(tok)) return null;
      if (dirs === LOST && isRelative(tok)) return entryCollision(place(tok, tree.lost));
      for (const d of dirs) {
        if (nowhere(tok, d)) continue;
        for (const named of [tree.resolve(tok, d), tree.throughLinks(tok, d)]) {
          const hit = named && tree.collision(named);
          if (hit) return hit;
        }
      }
      return null;
    };
    const firstHit = (toks) => { for (const tok of toks) { const hit = check(tok); if (hit) return hit; } return null; };

    // xargs appends what the pipe feeds it, or substitutes it for -I's string.
    // Only literal feeds are modeled: `echo WORDS`, and `find PATHS …`, whose
    // output lies under PATHS, so deleting it is a delete under those paths.
    let appended = !!peeled.xargs && !peeled.xargs.repl;
    if (peeled.xargs && src) {
      const found = src.cmd === 'find' ? findArgs(src.args) : null;
      if (found && DELETERS.test(cmd) && findPrintsPaths(found.expr)) {
        const hit = firstHit(found.paths);
        if (hit) add('critical', `find | xargs ${cmd}`, hit);
      } else if (src.cmd === 'echo') {
        const items = xargsItems(src.args, peeled.xargs, (n) => tree.spend(n));
        const repl = peeled.xargs.repl;
        appended = false;
        if (repl) {
          tree.spend(repl.length);
          const split = splitterAt(repl);
          const templates = tokens.slice(1).map((word) => {
            tree.spendOn(word);
            return { word, parts: split(word.text) };
          });
          if (repeatedText(templates, items, repl) > MOST_REPEATED) throw new TooMuchText();
          const filled = ({ word, parts }) => items.map((item) => {
            tree.spend(word.text.length + (parts.length - 1) * (item.text.length + 1 - repl.length) + WORD_COST);
            return { text: parts.join(item.text), quoted: word.quoted || item.quoted, unresolvable: word.unresolvable || item.unresolvable };
          });
          tokens = [tokens[0], ...templates.flatMap((template) => template.parts.length > 1 ? filled(template) : [template.word])];
        } else tokens = [...tokens, ...items];
      }
    }
    spendOnAll(tokens);

    const args = tokens.slice(1);
    const { flags, operands } = splitArgs(args);

    if (cmd === 'rm') {
      const recursive = flags.some(RECURSIVE_FLAG);
      const removesDirs = recursive || flags.some(DIR_FLAG);
      for (const tok of operands) {
        const hit = check(tok);
        if (!hit) continue;
        // Plain rm cannot remove a directory, so a dir-only collision is a no-op.
        // A link to a directory it does remove.
        const isLink = () => !hit.isParent && !tok.text.endsWith('/') && fsx.isLink?.(path.join(hit.parent, hit.typed));
        if (hit.actualIsDir && !removesDirs && !isLink()) continue;
        add(recursive ? 'critical' : 'high', recursive ? 'rm -r' : 'rm', hit);
        break;
      }
      // -i and -I can leave the file where it is, and -d a folder that is not empty.
      const removes = happens && link !== '||' && nearDirs?.length === 1 && nearDirs[0] !== tree.lost && flags.every(f => /^(-[rRfvd]+|--recursive|--force|--dir|--verbose)$/.test(f));
      for (const tok of operands) {
        for (const [p] of placesHeld(tok, nearDirs)) {
          if (removesDirs && !peeled.inert) markGone(p);
          if (removes && (recursive || !p.isDirectory)) note(sure && peeled.inShell, names, entryOf(p), null);
        }
      }
    } else if (cmd === 'rmdir') {
      for (const tok of peeled.inert ? [] : operands) for (const [p] of placesHeld(tok, nearDirs)) markGone(p);
      const hit = firstHit(operands);
      if (hit) add('high', 'rmdir', hit);
    } else if (cmd === 'mv' && operands.length >= 2) {
      // `mv -t DIR` / `--target-directory=DIR` moves INTO a directory
      // (contents preserved) and its last operand is a SOURCE: skip.
      const intoDir = flags.some(f => /^-[A-Za-z]*t$/.test(f) || f.startsWith('--target-directory'));
      if (!intoDir) {
        const dest = operands[operands.length - 1];
        // A case-only self-rename (source folds to dest) is the intended fix.
        const selfRename = () => {
          const goals = dirs.map(d => [d, tree.resolve(dest, d)]).filter(([, t]) => t);
          return operands.slice(0, -1).some((from) => !from.unresolvable && goals.some(([d, t]) => {
            const s = tree.resolve(from, d);
            return s && s.up === t.up && s.name.toLowerCase() === t.name.toLowerCase();
          }));
        };
        const hit = check(dest);
        // Overwriting a case-variant FILE clobbers data; moving INTO a
        // case-variant directory preserves contents.
        if (hit && !hit.actualIsDir && !selfRename()) {
          twoMoves ??= [TWO_MOVES.exec(command)];
          const rename = twoStepRename(twoMoves[0], cwd, hit, fsx);
          if (rename !== 'literal') add('high', 'mv', hit, { quoteNames: rename === 'rewritable' });
        }
      }
    } else if (cmd === 'mkdir' || cmd === 'touch') {
      const hit = firstHit(operands);
      if (hit) add('strict', cmd, hit);
      if (cmd === 'mkdir') {
        // Remember what this line creates so a later `cd` into it is tracked.
        if (dirs === LOST && operands.some(isRelative)) madeSomewhere = true;
        for (const tok of operands) for (const d of dirs) {
          const r = tok.unresolvable ? null : tree.resolve(tok, d);
          if (r) createdDirs.add(r);
        }
        const parents = flags.some(f => /^-[A-Za-z]*p/.test(f) || f === '--parents');
        const targets = operands.flatMap(tok => placesIn(tok, nearDirs).map(([p]) => p));
        const taken = (p) => p.exists && lineName(p) !== null;
        const starting = new Map(); // place: itself when it and all above it are there, or the last one that is
        const works = (p) => {
          if (!parents) return !taken(p) && isFolder(p.up ?? p);
          // Down from the root to the last folder that is there: mkdir starts from it.
          const way = [];
          for (let at = p; at && !starting.has(at); at = at.up) {
            if (at.isReached && !isTouched(at)) { starting.set(at, at); break; }
            way.push(at);
          }
          while (way.length) {
            const at = way.pop(), above = at.up && starting.get(at.up);
            starting.set(at, !at.up || (above === at.up && (taken(at) || isFolder(at))) ? at : above);
          }
          const last = starting.get(p);
          return last.isDirectory || isFolder(last);
        };
        const usual = happens && flags.every(f => /^(-[pvm]+|--parents|--verbose|--mode(=.*)?)$/.test(f));
        for (const p of usual ? targets.filter(works) : []) {
          note(sure && peeled.inShell, madeDirs, p);
          if (sure && peeled.inShell) mayBeGone(p, true);
        }
        nearOk = sure && peeled.inShell && operands.length > 0 && targets.length >= operands.length && targets.every(p => madeDirs.has(p));
      }
    } else if (cmd === 'find') {
      // Only destructive if the expression deletes: -delete, or -exec /
      // -execdir / -ok / -okdir running rm, unlink or rmdir (any path to them)
      // with {} among its arguments; without {} it never sees a matched path.
      spendOnAll(args);
      const { paths, expr } = findArgs(args);
      const deletes = expr.some(t => t.text === '-delete') ||
        findExecs(expr).some(e => DELETERS.test(e.cmd) && e.args.some(a => a.text.includes('{}')));
      if (deletes) {
        const hit = firstHit(paths);
        if (hit) add('critical', 'find -delete', hit);
      }
      if (!plain) {
        const execs = findExecs(expr);
        for (const e of execs) {
          const inner = peel(expr.slice(e.at + 1, e.end)).tokens;
          // -execdir and -okdir run in the folder of each match.
          const from = /dir$/.test(expr[e.at].text) ? null : nearDirs;
          const name = inner.length ? programName(inner[0].text) : '';
          judgeWrites(name, inner.slice(1), from, false);
          if (name === 'rm' || name === 'rmdir') { // names typed beside {}
            const rm = splitArgs(inner.slice(1)), recursive = rm.flags.some(RECURSIVE_FLAG);
            const hit = rm.operands.flatMap(tok => placesIn(tok, from)).map(([p]) => entryCollision(p))
              .find(h => h && (!h.actualIsDir || recursive || name === 'rmdir'));
            if (hit) add(recursive ? 'critical' : 'high', recursive ? 'rm -r' : name, hit);
          }
          names.clear();
        }
        for (let i = 0, k = 0; i < expr.length; i++) {
          if (i === execs[k]?.at) { i = execs[k++].end; continue; } // arguments of the program, not of find
          if (/^-f(print0?|printf|ls)$/.test(expr[i].text) && expr[i + 1]) judgeWrites('tee', [expr[i + 1]], nearDirs, false);
        }
      }
    }
    if (!plain && Object.hasOwn(WRITERS, cmd) && !peeled.inert) {
      if (!inPlace) judgeWrites(cmd, args, nearDirs, appended);
      if (cmd === 'mv') noteRename(args, nearDirs, sure && peeled.inShell, happens);
    }
    lastStatus = 'unknown';
    closeSubshells();
  }
  return hits;
}

function collisions(command, cwd, fsx = realFsx, places = new Places(fsx, cwd)) {
  if (typeof command !== 'string' || !command.trim()) return [];
  try {
    // Each line is read twice. The plain reading keeps every refusal that the closer
    // one would lose, where a shell or a program reads the line in another way.
    return [...walk(command, cwd, places, false), ...walk(command, cwd, places, true)];
  } catch (e) {
    if (e instanceof TooMuchText) return [TOO_MUCH_TEXT];
    throw e;
  }
}

// The first of the hits that `rank` puts lowest.
const firstBy = (hits, rank) => hits.reduce((best, hit) => best && rank(best) <= rank(hit) ? best : hit, null);

// The most severe collision of a command string, or null when nothing provable.
function analyzeCommand(command, cwd, fsx = realFsx) {
  return firstBy(collisions(command, cwd, fsx), h => LEVELS[h.level]);
}

const asks = (hit) => ASK[hit.level] === true && !hit.neverAsk;

// A collision that the active level leaves alone does not speak for the rest of
// the line, and one that only asks does not speak for one that is denied.
function checkCommand(command, cwd, safetyLevel = SAFETY_LEVEL, fsx = realFsx) {
  const hits = collisions(command, cwd, fsx).filter(h => LEVELS[h.level] <= LEVELS[safetyLevel]);
  const hit = firstBy(hits, h => LEVELS[h.level] + (asks(h) ? 10 : 0));
  return hit ? { blocked: true, hit } : { blocked: false };
}

// A name with every character that does not show, or that can reorder the text,
// written as an escape. A backslash is doubled, so different names give different text.
const ESCAPES = { '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' };
function visible(name) {
  return name.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => {
    const code = ch.codePointAt(0), hex = code.toString(16);
    return ESCAPES[ch] ?? (code < 0x100 ? `\\x${hex.padStart(2, '0')}` : `\\u{${hex}}`);
  });
}

// The refusal without its emoji. The shared dispatcher uses it too.
function formatReason(hit) {
  if (hit.id === TOO_MUCH_TEXT.id) {
    return '[too-much-text] This line expands to more text than the guard follows, so it cannot tell which files it names. Split it into shorter commands, or pass fewer names to xargs at a time';
  }
  if (hit.unknown) {
    return `[case-collision] ${hit.cmd} acts on '${visible(hit.typed)}' after more changes of folder than this guard follows, so it cannot tell which file that is. Use a full path, or run it as a command of its own`;
  }
  if (hit.isParent) {
    return `[case-collision] ${hit.cmd} acts on a path under the folder '${visible(hit.typed)}', which is spelled '${visible(hit.actual)}' on disk: this directory is case-insensitive, so both names are the same folder`;
  }
  const quote = hit.quoteNames ? '. To change only the case, write the same two commands with each name in single quotes.' : '';
  return `[case-collision] ${hit.cmd} targets '${hit.typed}' but this case-insensitive directory contains '${hit.actual}': same path on disk, so the differently-cased entry would be hit${quote}`;
}

// ─── hook entrypoint ─────────────────────────────────────────────────────────

// A check that throws must not read as an allow, so the call is denied.
// HOOK_FAIL_OPEN=true restores the old allow-on-error behaviour.
function guardError(e) {
  if (process.env.HOOK_FAIL_OPEN === 'true') return '{}';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🚨 [guard-error] case-insensitive-guard could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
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
  } catch {
    return console.log('{}');
  }
  if (data === null || typeof data !== 'object') data = {};

  const { tool_name, tool_input, session_id, cwd, permission_mode } = data;
  if (tool_name !== 'Bash' || !tool_input?.command) return console.log('{}');

  const result = checkCommand(tool_input.command, cwd);
  if (!result.blocked) return console.log('{}');

  const { hit } = result;
  const shouldAsk = asks(hit);
  const decision = shouldAsk ? 'ask' : 'deny';
  log({ level: shouldAsk ? 'ASK' : 'BLOCKED', id: hit.id || 'case-collision', priority: hit.level, decision, cmd: tool_input.command, typed: hit.typed, actual: hit.actual, session_id, cwd, permission_mode });
  return console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: `${EMOJIS[hit.level]} ${formatReason(hit)}`,
    },
  }));
}

if (require.main === module) {
  main().catch((e) => {
    log({ level: 'ERROR', error: e.message });
    console.log(guardError(e));
  });
} else {
  module.exports = { SAFETY_LEVEL, LEVELS, ASK, preprocess, splitSegments, tokenize, peelWrappers, resolveTarget, Places, collisions, analyzeCommand, checkCommand, formatReason, realFsx };
}
