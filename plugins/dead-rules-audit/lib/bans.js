/**
 * What a rule forbids, read from its text.
 *
 * A scorecard that calls a followed rule "ignored" is worse than one that stays
 * silent, so this is a small grammar and not a keyword search: every word of the
 * rule has to be understood. A rule with an exception, a condition, a place that a
 * file path cannot confirm, or any wording not listed here gives null, and the
 * scorecard then counts it as relevant without judging it.
 */

const CODE = '\x01(\\d+)\x02';
const ONE = '\x01\\d+\x02';

const LANGUAGES = {
  typescript: ['.ts', '.tsx', '.mts', '.cts'], ts: ['.ts', '.tsx', '.mts', '.cts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'], js: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py'], go: ['.go'], golang: ['.go'], rust: ['.rs'], java: ['.java'], kotlin: ['.kt', '.kts'],
  swift: ['.swift'], css: ['.css'], scss: ['.scss'], less: ['.less'],
};
const LANGUAGE = Object.keys(LANGUAGES).join('|');

// Actions whose result an edit shows. "Commit", "push", "run", "log" or "delete"
// are not here: the text of an edit cannot show that they happened.
const VERBS = {
  use: 'code', introduce: 'code', write: 'code', add: 'code',
  call: 'call', import: 'module', 'import from': 'module',
  edit: 'edit', modify: 'edit', change: 'edit', touch: 'edit', create: 'create',
};
const GERUNDS = {
  using: 'use', introducing: 'introduce', writing: 'write', adding: 'add', calling: 'call', importing: 'import',
  'importing from': 'import from', editing: 'edit', modifying: 'modify', changing: 'change', touching: 'touch', creating: 'create',
};
const VERB = [...Object.keys(VERBS), ...Object.keys(GERUNDS)].sort((a, b) => b.length - a.length).join('|');

// What the noun after a code token says about the token.
const NOUNS = {
  type: 'type', types: 'type',
  library: 'module', package: 'module', module: 'module', dependency: 'module',
  function: 'call', functions: 'call', method: 'call', methods: 'call', call: 'call', calls: 'call', hook: 'call', hooks: 'call', macro: 'call',
  tag: 'tag', tags: 'tag', element: 'tag', elements: 'tag', component: 'tag', components: 'tag',
  keyword: 'keyword', keywords: 'keyword', statement: 'keyword', statements: 'keyword', declaration: 'keyword', declarations: 'keyword',
  cast: 'cast', casts: 'cast', operator: 'operator', operators: 'operator',
  file: 'file', files: 'file', bundle: 'file', bundles: 'file',
};

const NOT = "never|do not|don't|dont|must not|should not|shouldn't|cannot|can't|no longer|avoid";
const LIST = `${ONE}(?:(?:, ?(?:or |nor )?| or | nor | ?/ ?)(?:the |a |an )?${ONE})*`;
const BAN_RE = new RegExp(
  `^(?:(?:please|you|we|must|should|also|and|code) )*(${NOT})(?: ever)? (?:(${VERB}) )?((?:(?:the|a|an|any|raw|plain|new|generated|minified|compiled) )*)(${LIST})(?: (${Object.keys(NOUNS).join('|')})\\b)?(.*)$`);
const LEAD_RE = new RegExp(`^(.*?)(?:[,;] ?(?:and |but |so )?| and | but )(?=(?:(?:you|we|must|should) )*(?:${NOT}) )(.*)$`);

const EVERYWHERE_RE = /^(?:anywhere|ever|at all|here|again|for any reason|under any circumstances?|in (?:(?:any|all|our|the|this|new) )*(?:code|codebase|code base|repo|repository|project|source code|source))\b/;
const PRODUCTION_RE = /^in (?:the )?prod(?:uction)?(?: code)?\b/;
const LANGUAGE_RE = new RegExp(`^in (${LANGUAGE})(?: code| files| modules)?(?![\\w+#-])`);
const FILES_RE = new RegExp(`^in (?:any |all |the )?(${ONE}(?:(?:, ?(?:and |or )?| and | or | ?/ ?)${ONE})*) files?\\b`);
const FOLDER_RE = new RegExp(`^in (?:the )?(?:${CODE}|([a-z0-9_.-]+/[a-z0-9_./-]*|src|lib|app))(?: folder| directory)?(?![\\w/])`);
const TESTS_RE = /^in (?:unit )?tests?(?: files?| code)?\b/;

const REPLACE_RE = /^(?:(?:and|but|so|please|instead|always|just) )*(?:use|prefer|choose|switch to|import|call) (.+)$/;
// Words that can make a replacement a condition or an exception to the ban.
const CONDITION = new Set(('in on for at during if when whenever unless except excluding excluded exempt but only where while until '
  + 'without outside inside within it its them they this that these those one ones both either is are may can could '
  + 'allowed ok okay fine acceptable permitted possible needed necessary required appropriate sparingly carefully rarely caution '
  + 'judgement judgment sense discretion care test tests testing spec specs script scripts legacy existing old already current '
  + 'wherever whereas whilst after before once under over across throughout between beyond per because since although though however '
  + 'yet still despite besides long mostly usually normally generally typically mainly primarily preferably often sometimes default '
  + 'file files folder folders directory module modules here there then else otherwise first last').split(' '));
const REASON_RE = /^(?:(?:because|since|as) )?(?:it|they|this|these|that)(?: is|'s| are|'re) ([a-z -]+)$/;
const REASON = new Set(('a an the and too very not type-safe typesafe safe unsafe insecure slow slower dangerous deprecated banned forbidden '
  + 'prohibited bad harmful evil unreliable error-prone unmaintained obsolete outdated security performance risk hazard '
  + 'problem function-scoped hoisted hard to read debug unreadable confusing synchronous blocking').split(' '));

// Section titles and lead-ins that say what the rules are about, not where they apply.
const TOPIC = new Set(('a an and & of the our in on with for all code coding style styles styling rule rules guideline guidelines '
  + 'convention conventions standard standards general important critical quality best practice practices project '
  + "do don't dont don'ts donts dos not never always must hard strict key core basic basics common global language languages syntax "
  + 'instructions instruction notes note development engineering security performance naming formatting format lint linting '
  + 'logging errors error handling types type typing typings safety imports import exports export modules variables functions '
  + 'comments patterns anti-patterns antipatterns dependencies libraries library packages tooling tools avoid prohibited forbidden '
  + 'banned claude agent agents ai behavior behaviour requirements constraints principles overview cleanliness hygiene readability '
  + 'following these follow things to what we you use using').split(' '));

function containsWord(text, word) {
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const left = /^[\w$]/.test(word) ? '(?<![\\w$-])' : '';
  const right = /[\w$]$/.test(word) ? '(?![\\w$-])' : '';
  return new RegExp(left + esc + right, 'i').test(text);
}

// Code spans become numbered marks, so that their punctuation is not the sentence's.
// Every mark that ends or interrupts a sentence becomes ";".
function encode(text) {
  const spans = [];
  const marked = text.replace(/[\x01\x02]/g, ' ').replace(/`([^`]+)`/g, (m, code) => {
    spans.push(code.trim());
    return `\x01${spans.length - 1}\x02`;
  });
  if (marked.includes('`')) return null;
  const sentence = marked.toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]|(?<=\s)--?(?=\s)|[()]/g, ' ; ')
    .replace(/[.:!;]+(?=\s|$)/g, ' ; ')
    .replace(/\s+/g, ' ')
    .replace(/ ([,;])/g, '$1')
    .replace(/;[ ;,]*;/g, ';')
    .replace(/^[ ;,]+/, '')
    .trim();
  return { spans, sentence: trimEnd(sentence) };
}

function trimEnd(s) {
  let n = s.length;
  while (n && ' ;,'.includes(s[n - 1])) n -= 1;
  return s.slice(0, n);
}

const numbers = (text) => [...text.matchAll(/\x01(\d+)\x02/g)].map(m => Number(m[1]));

// "in TypeScript", "in `.ts` files", "in src": a place that a file path can confirm.
function parsePlace(text, spans) {
  let m;
  if ((m = EVERYWHERE_RE.exec(text))) return { scope: null, length: m[0].length };
  if ((m = PRODUCTION_RE.exec(text))) return { scope: { production: true }, length: m[0].length };
  if ((m = TESTS_RE.exec(text))) return { scope: { tests: true }, length: m[0].length };
  if ((m = LANGUAGE_RE.exec(text))) return { scope: { ext: LANGUAGES[m[1]] }, length: m[0].length };
  if ((m = FILES_RE.exec(text))) {
    const ext = numbers(m[1]).map(n => spans[n].replace(/^\*+/, '').toLowerCase());
    return ext.every(e => /^(?:\.[a-z0-9]+)+$/.test(e)) ? { scope: { ext }, length: m[0].length } : null;
  }
  if ((m = FOLDER_RE.exec(text))) {
    const folder = (m[1] === undefined ? m[2] : spans[Number(m[1])]).toLowerCase().replace(/^\.\//, '');
    if (!/^(?:src|lib|app)$|^[\w.-]+\/[\w./-]*$/.test(folder)) return null;
    return { scope: { folder: trimSlash(folder) }, length: m[0].length };
  }
  return null;
}

const trimSlash = (s) => (s.endsWith('/') ? s.slice(0, -1) : s);

// "use `const` or `let` instead": null when it might be more than a replacement.
function parseReplacement(clause) {
  const m = REPLACE_RE.exec(clause);
  if (!m) return null;
  const [first, ...more] = m[1].split(/, ?/);
  const words = first.split(' ');
  if (words.length > 12) return null;
  for (const w of words) {
    if (/^\x01\d+\x02$/.test(w)) continue;
    if (!/^[a-z][a-z'-]*$/.test(w) || CONDITION.has(w)) return null;
  }
  const also = new RegExp(`^(?:(?:or|and|not|never|nor) )*(?:(?:the|a|an) )?${ONE}(?: instead)?$`);
  if (!more.every(part => also.test(part) || part === 'instead' || part === 'please')) return null;
  return { negated: /(?:^|[ ,])(?:not|never|nor|no)(?= )/.test(m[1]) };
}

function isReason(clause) {
  const m = REASON_RE.exec(clause);
  return !!m && m[1].split(' ').every(w => REASON.has(w));
}

// Everything after the ban itself. `partial`: the text forbids more than was read.
function parseTail(tail, partial = false) {
  let clauses = tail.split(';').map(c => c.trim()).filter(Boolean);
  // ", use X" and ", because it is slow" follow a comma as often as a full stop.
  clauses = clauses.map(c => c.replace(/^,\s*/, ''));
  for (const clause of clauses) {
    const replacement = parseReplacement(clause);
    if (replacement) partial = partial || replacement.negated;
    else if (!isReason(clause)) return null;
  }
  return { partial };
}

function parseBan(text) {
  const encoded = encode(text);
  if (!encoded || !encoded.spans.length) return null;
  const { spans } = encoded;
  let { sentence } = encoded;
  let scope = null;
  let led = false;
  let partial = false;

  let m = BAN_RE.exec(sentence);
  if (!m) {
    // "In TypeScript, never use `any`" and "Use `const`, never `var`".
    const lead = LEAD_RE.exec(sentence);
    if (!lead) return null;
    const place = parsePlace(lead[1], spans);
    if (place && place.length === lead[1].length) scope = place.scope;
    else {
      const replacement = parseReplacement(lead[1]);
      if (!replacement) return null;
      partial = replacement.negated;
      led = true;
    }
    sentence = lead[2];
    m = BAN_RE.exec(sentence);
    if (!m) return null;
  }

  const [, not, verb, adjectives, list, noun, after] = m;
  // "Never `git push`" uses the code itself as the verb.
  if (!verb && not !== 'avoid' && !(led && not === 'never')) return null;
  const banned = numbers(list);
  // "`a` and `b`" may forbid only the two together, and "`a`, `b`" may be a
  // replacement: a list has to say "or".
  if (banned.length > 1 && !/ or | nor |, ?(?:or|nor) /.test(list) && list.includes(',')) return null;

  let rest = after.trim();
  let place;
  while (rest && !/^[,;]/.test(rest)) {
    place = parsePlace(rest, spans);
    if (!place) return null;
    if (place.scope && scope) return null;
    scope = scope || place.scope;
    rest = rest.slice(place.length).trim();
  }
  const tail = parseTail(rest, partial);
  if (!tail) return null;

  const action = VERBS[GERUNDS[verb] || verb] || 'code';
  // "Never use `fs`, use `fs/promises`": adding the replacement adds the banned text too.
  const names = banned.map(n => spans[n]);
  const others = spans.filter((s, n) => !banned.includes(n));
  for (const name of names) {
    const core = name.replace(/\(\)$/, '');
    // An import names its module in full, so only the same name can be confused there.
    if (others.some(o => (action !== 'module' && /[\w$]/.test(core) ? containsWord(o, core) : o === core))) return null;
  }
  const how = adjectives.trim().split(' ').filter(a => /^(?:new|generated|minified|compiled)$/.test(a));
  const role = noun ? NOUNS[noun] : null;
  const files = names.every(n => /^\*?(?:\.[a-z0-9]+)+$/i.test(n));
  if (action === 'edit' || action === 'create' || role === 'file') {
    // Other verbs say nothing about files, and other names may be a file, a class or a folder.
    if (!files || (role && role !== 'file')) return null;
    const ext = names.map(n => n.replace(/^\*/, '').toLowerCase());
    if (action === 'edit') {
      // Only some extensions say by themselves that a file is generated.
      if (how.length && !ext.every(e => /^\.(?:min|pb|g|gen|generated|bundle)\.[a-z0-9]+$|^\.map$/.test(e))) return null;
      return { action: 'edit', ext, whole: role !== 'file', scope, partial: tail.partial };
    }
    if (role !== 'file' || (action !== 'create' && !/^(?:add|writ|creat)/.test(verb || '')) || how.some(h => h !== 'new')) return null;
    return { action: 'create', ext, scope, partial: tail.partial };
  }
  if (how.length) return null;
  return { action, tokens: names, role, scope, partial: tail.partial };
}

// Whether a title or lead-in leaves the rules under it as they are. A language
// name limits them, and anything else may be a place: "Tests", "Backend".
function readContext(text) {
  const words = text.toLowerCase().replace(/[`*_#:.,!/()"\u2018\u2019]/g, c => (c === '\u2019' ? "'" : ' '))
    .split(/\s+/).filter(w => /[a-z]/.test(w));
  let ext = null;
  for (const w of words) {
    if (Object.prototype.hasOwnProperty.call(LANGUAGES, w) && w !== 'go') {
      if (ext && ext !== LANGUAGES[w]) return null;
      ext = LANGUAGES[w];
    } else if (!TOPIC.has(w)) return null;
  }
  return { ext };
}

const ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^\s*>\s?/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const DIRECTIVE_START_RE = /^(?:always|never|do not|don'?t|must|should|prefer|avoid|use|ensure|require|no |only |keep|make sure|write|run)\b/i;

// List marks and emphasis go, code spans stay as written: `snake_case`, `import *`.
function plainText(line) {
  return line.replace(/^\s*[-*+]\s+/, '').replace(/^\s*\d+[.)]\s+/, '').replace(/^\s*#{1,6}\s+/, '').replace(/^\s*>\s?/, '')
    .replace(/(`[^`]*`)|[*_]/g, (m, code) => code || '').trim();
}

// For each line of a CLAUDE.md that may be a rule: its text with the lines it runs on
// to, what stands above it, and the list items under it. All three can change what
// the rule says: "- Never use `x`" may go on with "unless" on the next line.
function readLines(lines) {
  const out = new Map();
  const headings = [];
  const parents = [];
  let leadIn = null;
  let open = null;    // the entry that an unmarked line would continue
  let paragraph = ''; // the last line of the paragraph above, '' after a break
  let inFence = false;
  lines.forEach((line, n) => {
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; open = null; paragraph = ''; return; }
    if (inFence) return;
    if (!line.trim()) { open = null; paragraph = ''; return; }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ level, text: heading[2] });
      parents.length = 0; leadIn = null; open = null; paragraph = '';
      return;
    }
    const item = ITEM_RE.exec(line);
    const quoted = !item && QUOTE_RE.test(line);
    const text = plainText(line);
    const starts = DIRECTIVE_START_RE.test(text.replace(/`/g, ''));
    if (!item && open && !(starts && (quoted || !open.item))) {
      open.text += ' ' + text;
      if (open.item) return;
    }
    // The first heading is the name of the file. The rest are sections.
    const above = headings.filter(h => h.level > 1).map(h => h.text);
    const entry = { text, item: !!item, above, below: [], within: '' };
    if (item) {
      const indent = item[1].replace(/\t/g, '    ').length;
      while (parents.length && parents[parents.length - 1].indent >= indent) parents.pop();
      for (const p of parents) p.entry.below.push(entry);
      entry.parents = parents.map(p => p.entry);
      if (leadIn) above.push(leadIn);
      parents.push({ indent, entry });
      open = entry;
      paragraph = '';
    } else {
      parents.length = 0;
      // A line inside a paragraph may be the end of a sentence that began above it.
      if (paragraph && !/[.!:]$/.test(paragraph) && !DIRECTIVE_START_RE.test(paragraph)) entry.within = paragraph;
      if (leadIn) above.push(leadIn);
      open = entry;
      paragraph = text;
      leadIn = /:$/.test(text) || /^\s*(?:\*\*|__).*(?:\*\*|__)\s*$/.test(line) ? text : null;
    }
    out.set(n, entry);
  });
  return out;
}

// The ban of one line, or null when the line, or what surrounds it, is not clear.
function banOf(entry) {
  if (!entry || entry.within) return null;
  let ban = parseBan(entry.text);
  if (!ban) return null;
  for (const parent of entry.parents || []) {
    // A parent that is a full rule of its own does not limit this one.
    if (!parseBan(parent.text) && !limit(ban, readContext(parent.text))) return null;
  }
  for (const title of entry.above) {
    if (!limit(ban, readContext(title))) return null;
  }
  for (const child of entry.below) {
    if (parseBan(child.text)) continue;
    const joined = parseBan(`${entry.text}; ${child.text}`);
    if (!joined) return null;
    ban = { ...ban, partial: ban.partial || joined.partial };
  }
  return ban;
}

function limit(ban, context) {
  if (!context) return false;
  if (!context.ext) return true;
  if (!ban.scope) ban.scope = { ext: context.ext };
  else if (!ban.scope.ext) return false;
  else ban.scope = { ext: ban.scope.ext.filter(e => context.ext.includes(e)) };
  return true;
}

module.exports = { parseBan, readLines, banOf, plainText, readContext };
