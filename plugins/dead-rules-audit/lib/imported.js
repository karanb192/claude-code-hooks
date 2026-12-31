/**
 * The rules of files that a CLAUDE.md imports: listed, counted, never judged.
 *
 * This is an extra. It runs when the work on the rules of CLAUDE.md itself is finished
 * and written, keeps its counts in files of its own, and never throws: what goes wrong
 * here costs the list, and the list then says so instead of showing old numbers.
 *
 * The text comes from files that anybody may have written, so everything is bounded. No
 * pattern is built from it, and the work stops when the time is up.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readImports } = require('./imports.js');

// For all work on imports in one edit or one card. It is looked at between steps, and
// every step is small by the limits below.
const MAX_MS = 500;
const MAX_LINE = 2000;          // characters of a line that are looked at
const MAX_TOKEN = 100;          // characters of a keyword, longer ones are left out
const MAX_TOKENS = 50;          // keywords of a rule
const MAX_EDIT = 256 * 1024;    // characters of an edit that are searched
const MAX_COUNTS_BYTES = 1024 * 1024;
const SHOWN = 20;

function timer() {
  const end = performance.now() + MAX_MS;
  return () => { if (performance.now() > end) throw new Error('out of time'); };
}

const sha = (text) => crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
const shorten = (text, max) => (text.length > max ? text.slice(0, max - 3) + '...' : text);
const cut = (text) => text.slice(0, MAX_LINE);

// A path or a rule is the project's own text, on a card that the model reads.
const printable = (text) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '');

// The imported rules, each text once, and the imports that were not read. A rule that
// CLAUDE.md has too is a rule of CLAUDE.md.
function findRules({ source, text, rules, home, root, ruleLine, ruleKeywords, maxBytes, maxRules }, check) {
  const { files, unread } = readImports(source, text, { root: root(), home: home(), maxBytes, check });
  const seen = new Set();
  // `rules` has only the start of a long text, so the whole of it is taken from the line.
  const own = new Set(rules.map(r => r.text));
  for (const line of own.size ? text.split(/\r?\n/) : []) {
    check();
    const rule = ruleLine(cut(line));
    if (rule && own.has(shorten(rule.display, 240))) seen.add(rule.display);
  }
  const found = [];
  for (const line of files.flat()) {
    check();
    // Its own words have to make it a rule, not those of a path: "- @docs/never.md".
    if (!ruleLine(cut(line.own).replace(/(^|[\s([<"'`])@[^\s`]+/g, '$1'))) continue;
    const rule = ruleLine(cut(line.text));
    if (!rule || seen.has(rule.display)) continue;
    seen.add(rule.display);
    const { words, codey } = ruleKeywords(rule.cleaned);
    const usable = (tokens) => tokens.filter(t => t.length <= MAX_TOKEN).slice(0, MAX_TOKENS);
    found.push({ key: sha(rule.display), text: shorten(printable(rule.display), 240), words: usable(words), codey: usable(codey) });
    if (found.length === maxRules) break;
  }
  return { found, unread };
}

const isWordChar = (c) => c !== undefined && /[a-z0-9_$]/.test(c);

// Whether a token stands in a text as a word of its own. Both are in small letters.
function hasToken(text, token) {
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + token.length])) return true;
  }
  return false;
}

// The same question as isRelevant() for the rules of CLAUDE.md: a piece of code, a file
// ending or two words of the rule are in the edit or in the path.
function comesUp({ words, codey }, file, added, check) {
  const has = (token) => { check(); return hasToken(added, token) || hasToken(file, token); };
  if (codey.some(c => (c.startsWith('.') && file.endsWith(c)) || has(c))) return true;
  let hits = 0;
  return words.some(w => has(w) && (hits += 1) === 2);
}

// The files of this module. Those of the ledger end in .json, .jsonl or .json.<pid>.tmp,
// so none of these is one of them, also when folders are links to each other or a volume
// takes capitals and small letters for the same. No folder but the plugin's own is made.
const countsFile = ({ stateDir, name }) => path.join(stateDir, `imports-${name}.counts`);
const newFile = (context) => `${countsFile(context)}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
// Says that an edit was not counted. The second place is for when the first is closed.
const failedFiles = ({ stateDir, name }) => [stateDir, path.join(stateDir, 'projects')].map(dir => path.join(dir, `imports-${name}.failed`));

// What is at a path of this module is only replaced or removed when this module wrote it.
const FORMAT = 'dead-rules-audit imports 1';

// The text of a file of this module, or null when nothing is there. Throws for a link or
// anything else that is no ordinary small file.
function readOwn(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (!st.isFile() || st.size > MAX_COUNTS_BYTES) throw new Error('not a file of this module');
  return fs.readFileSync(file, 'utf-8');
}

// The counts of a project, or null when there are none yet. Throws when something else is there.
function readCounts(context) {
  const text = readOwn(countsFile(context));
  if (text === null) return null;
  const { format, rules, diffs } = JSON.parse(text);
  const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
  if (format !== FORMAT || !isCount(diffs) || !rules || typeof rules !== 'object' || !Object.values(rules).every(isCount)) throw new Error('not counts');
  return { rules, diffs };
}

function saveCounts(context, counts) {
  fs.mkdirSync(context.stateDir, { recursive: true });
  const file = newFile(context);
  // "wx": never through a link, never into a file that is there.
  fs.closeSync(fs.openSync(file, 'wx'));
  try {
    fs.writeFileSync(file, JSON.stringify({ format: FORMAT, ...counts }));
    fs.renameSync(file, countsFile(context));
  } catch (e) {
    try { fs.unlinkSync(file); } catch {}
    throw e;
  }
}

// The marks of a failure that are there. Throws when one is not of this module.
function failures(context) {
  return failedFiles(context).filter((file) => {
    let text;
    try { text = readOwn(file); } catch (e) {
      if (e.code === 'ENOTDIR') return false; // no such folder
      throw e;
    }
    // On a full disk only a part of it may have been written.
    if (text !== null && !FORMAT.startsWith(text)) throw new Error('not a mark');
    return text !== null;
  });
}

function markFailure(context) {
  try { fs.mkdirSync(context.stateDir, { recursive: true }); } catch {}
  for (const file of failedFiles(context)) {
    try { fs.writeFileSync(file, FORMAT, { flag: 'wx' }); return; } catch (e) {
      if (e.code === 'EEXIST') return;
    }
  }
  // No counts are better than counts that miss an edit.
  try { if (readCounts(context)) fs.unlinkSync(countsFile(context)); } catch {}
}

// Counts for which imported rules an edit came up.
function countEdit(context, filePath, addedText) {
  try {
    const check = timer();
    const { found } = findRules(context, check);
    if (!found.length) return;
    // After a failure the old numbers miss an edit, so counting starts again.
    const failed = failures(context);
    const last = readCounts(context);
    const old = failed.length ? null : last;
    const file = (filePath || '').toLowerCase();
    const added = (addedText || '').slice(0, MAX_EDIT).toLowerCase();
    const counts = { diffs: (old ? old.diffs : 0) + 1, rules: {} };
    for (const rule of found) {
      const before = (old && old.rules[rule.key]) || 0;
      const now = before + (comesUp(rule, file, added, check) ? 1 : 0);
      if (now) counts.rules[rule.key] = now;
    }
    saveCounts(context, counts);
    for (const file of failed) fs.unlinkSync(file);
  } catch {
    markFailure(context);
  }
}

// Throws when an edit could not be counted now: then earlier ones may be missing too.
function checkFolder(context) {
  let folder = context.stateDir;
  while (!fs.existsSync(folder) && path.dirname(folder) !== folder) folder = path.dirname(folder);
  if (!fs.statSync(folder).isDirectory()) throw new Error('not a folder');
  fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
}

// The list as a card of its own, or '' when nothing is imported.
function importedCard(context) {
  const lines = [];
  try {
    const { found, unread } = findRules(context, timer());
    if (found.length) {
      if (failures(context).length) throw new Error('an edit was not counted');
      checkFolder(context);
      const { rules, diffs } = readCounts(context) || { rules: {}, diffs: 0 };
      const count = (rule) => rules[rule.key] || 0;
      const col = (s, n) => String(s).slice(0, n).padEnd(n);
      lines.push(`│ ${found.length} rules, listed and not judged · ${diffs} diffs observed`);
      for (const rule of [...found].sort((a, b) => count(b) - count(a)).slice(0, SHOWN)) {
        lines.push(`│ ${col('@', 3)} ${col(rule.text, 34)} ${col(count(rule), 4)} ${col('-', 5)} ${col('-', 5)} · imported`);
      }
      if (found.length > SHOWN) lines.push(`│     and ${found.length - SHOWN} more`);
      if (found.length === context.maxRules) lines.push(`│ Only the first ${context.maxRules} rules are listed.`);
    }
    if (unread.length) {
      const shown = unread.slice(0, 3).map(({ target, why }) => (target ? `@${shorten(printable(target), 60)} (${why})` : why));
      if (unread.length > 3) shown.push(`${unread.length - 3} more`);
      lines.push(`│ Imports not read, their rules are not listed: ${shown.join(', ')}`);
    }
  } catch {
    lines.splice(0, lines.length, '│ The list could not be updated, so it is not shown.');
  }
  return lines.length ? ['┌─ Rules from imported files ' + '─'.repeat(41), ...lines, '└' + '─'.repeat(68), ''].join('\n') : '';
}

module.exports = { countEdit, importedCard };
