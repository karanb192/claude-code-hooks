/**
 * The rules of files that a CLAUDE.md imports: listed, never judged.
 *
 * The list is made anew for each card and nothing of it is kept: this file only reads. It
 * never throws. When the imports cannot be read or the time is up, the card says so.
 *
 * The text comes from files that anybody may have written, so everything is bounded, and
 * no pattern is built from it.
 */

const path = require('path');
const { readImports, proseLines } = require('./imports.js');

// For all work on imports in one card. It is looked at between steps, and every step is
// small by the limits below.
const MAX_MS = 500;
const MAX_LINE = 2000; // characters of a line that are looked at for a rule
const SHOWN = 20;
const WIDTH = 51; // of a rule on the card

function timer() {
  const end = performance.now() + MAX_MS;
  return () => { if (performance.now() > end) throw new Error('out of time'); };
}

const shorten = (text, max) => (text.length > max ? text.slice(0, max - 3) + '...' : text);
const cut = (text) => text.slice(0, MAX_LINE);

// A name, a path or a rule is the project's own text, on a card that goes to the terminal
// and to the model.
const printable = (text) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '');

// The imported rules, each text once, and the imports that were not read. A rule that
// CLAUDE.md has too is a rule of CLAUDE.md.
function findRules({ source, text, rules, home, root, isSameRoot, ruleLine, maxRules }, check) {
  const { files, unread } = readImports(source, text, { root, isSameRoot, home: home(), check });
  const seen = new Set();
  // `rules` has only the start of a long text, so the whole of it is taken from the line.
  const own = new Set(rules.map(r => r.text));
  for (const line of own.size ? text.split(/\r?\n/) : []) {
    check();
    const rule = ruleLine(cut(line));
    if (rule && own.has(shorten(rule.display, 240))) seen.add(rule.display);
  }
  const found = [];
  for (const content of files) {
    for (const line of proseLines(content, check)) {
      if (found.length === maxRules) return { found, unread };
      // Its own words have to make it a rule, not those of a path: "- @docs/never.md".
      if (!ruleLine(cut(line).replace(/(^|[\s([<"'`])@[^\s`]+/g, '$1'))) continue;
      const rule = ruleLine(cut(line));
      if (!rule || seen.has(rule.display)) continue;
      seen.add(rule.display);
      found.push(printable(rule.display));
    }
  }
  return { found, unread };
}

// The list as a card of its own, or '' when nothing is imported.
function importedCard(context) {
  const lines = [];
  try {
    const { found, unread } = findRules(context, timer());
    if (found.length) {
      lines.push(`│ ${found.length} rules, listed and not judged. Only rules in CLAUDE.md itself are.`);
      for (const text of found.slice(0, SHOWN)) lines.push(`│ @   ${shorten(text, WIDTH).padEnd(WIDTH)} · imported`);
      if (found.length > SHOWN) lines.push(`│     and ${found.length - SHOWN} more`);
      if (found.length === context.maxRules) lines.push(`│ Only the first ${context.maxRules} rules are listed.`);
    }
    if (unread.length) {
      const shown = unread.slice(0, 3).map(({ target, why }) => `@${shorten(printable(target), 60)} (${why})`);
      if (unread.length > 3) shown.push(`${unread.length - 3} more`);
      lines.push(`│ Imports not read, their rules are not listed: ${shown.join(', ')}`);
    }
  } catch (e) {
    const why = printable(String(e && e.message)).replaceAll(`${context.root}${path.sep}`, '');
    lines.splice(0, lines.length, `│ The list is not available this time: ${shorten(why, 160)}`);
  }
  return lines.length ? ['┌─ Rules from imported files ' + '─'.repeat(41), ...lines, '└' + '─'.repeat(68), ''].join('\n') : '';
}

module.exports = { importedCard, printable };
