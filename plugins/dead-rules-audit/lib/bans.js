/**
 * What a rule forbids, read from its text.
 *
 * A scorecard that calls a followed rule "ignored" is worse than one that stays
 * silent, so this is a small grammar and not a keyword search: every word of the
 * rule has to be understood. A rule with an exception, a condition, a place that a
 * file path cannot confirm, or any wording not listed here gives null, and the
 * scorecard then counts it as relevant without judging it.
 */

const { JS_FUNCTIONS, PY_FUNCTIONS, JS_OBJECTS, JS_CLASSES } = require('./evidence.js');

const CODE = '\x01(\\d+)\x02';
const ONE = '\x01\\d+\x02';

const LANGUAGES = {
  typescript: ['.ts', '.tsx', '.mts', '.cts'], ts: ['.ts', '.tsx', '.mts', '.cts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'], js: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py'],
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
  function: 'call', functions: 'call', method: 'call', methods: 'call', call: 'call', calls: 'call',
  keyword: 'keyword', keywords: 'keyword', statement: 'keyword', statements: 'keyword', declaration: 'keyword', declarations: 'keyword',
  operator: 'operator', operators: 'operator',
  file: 'file', files: 'file', bundle: 'file', bundles: 'file',
};

const NOT = "never|do not|don't|dont|must not|should not|shouldn't|cannot|can't|no longer|avoid";
const LIST = `${ONE}(?:(?:, ?(?:or |nor )?| or | nor | ?/ ?)(?:the |a |an )?${ONE})*`;
const BAN_RE = new RegExp(
  `^(?:(?:please|you|we|must|should|also|and|code) )*(${NOT})(?: ever)? (?:(${VERB}) )?((?:(?:the|a|an|any|raw|plain|new|generated|minified|compiled) )*)(${LIST})(?: (${Object.keys(NOUNS).join('|')})\\b)?(.*)$`);
const LEAD_RE = new RegExp(`^(.*?)(?:[,;] ?(?:and |but |so )?| and | but )(?=(?:(?:you|we|must|should) )*(?:${NOT}) )(.*)$`);

const EVERYWHERE_RE = /^(?:anywhere|ever|at all|here|again|for any reason|under any circumstances?|in (?:(?:any|all|our|the|this|new) )*(?:code|codebase|code base|repo|repository|project|source code|source))\b/;
const LANGUAGE_RE = new RegExp(`^in (${LANGUAGE})(?: code| files| modules)?(?![\\w+#-])`);
const FILES_RE = new RegExp(`^in (?:any |all |the )?(${ONE}(?:(?:, ?(?:and |or )?| and | or | ?/ ?)${ONE})*) files?\\b`);
const FOLDER_RE = new RegExp(`^in (?:the )?(?:${CODE}|([a-z0-9_.-]+/[a-z0-9_./-]*|src|lib|app))(?: folder| directory)?(?![\\w/])`);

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

// Words of titles and lead-ins that leave the rules under them as they are. A topic
// such as "Logging" or "Tests" is not here: it may be all that the rules are about.
const NEUTRAL = new Set(('a an and & of the our in on with for all code coding style styles styling rule rules guideline guidelines '
  + "convention conventions standard standards general important critical quality best practice practices project do don't dont "
  + "don'ts donts dos not never always must hard strict language syntax instructions instruction notes note formatting format lint "
  + 'linting avoid prohibited forbidden banned claude md following these follow things to what we you use using').split(' '));
// "Never do" says what is under it. "Do not follow these rules" takes it back.
const NEGATIONS = new Set("not never don't dont don'ts donts avoid prohibited forbidden banned".split(' '));
const SUBJECTS = new Set(('follow following these it rule rules guideline guidelines convention conventions standard standards practice practices '
  + 'instruction instructions note notes style styles styling use using').split(' '));
// What Claude Code writes at the top of a new CLAUDE.md.
const INTRO_RE = /^This file provides guidance to Claude Code \(claude\.ai\/code\) when working with code in this repository\.$/;
const AGENTS_TITLE_RE = /^AGENTS\.md$/i;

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
  return { spans, written: marked, sentence: trimEnd(sentence) };
}

function trimEnd(s) {
  let n = s.length;
  while (n && ' ;,'.includes(s[n - 1])) n -= 1;
  return s.slice(0, n);
}

const numbers = (text) => [...text.matchAll(/\x01(\d+)\x02/g)].map(m => Number(m[1]));

// "in TypeScript", "in `.ts` files", "in src": a place that a file path can confirm.
function parsePlace(text, { spans, written }) {
  let m;
  if ((m = EVERYWHERE_RE.exec(text))) return { scope: null, length: m[0].length };
  if ((m = LANGUAGE_RE.exec(text))) return { scope: { ext: LANGUAGES[m[1]] }, length: m[0].length };
  if ((m = FILES_RE.exec(text))) {
    const ext = numbers(m[1]).map(n => spans[n].replace(/^\*+/, ''));
    return ext.every(e => /^(?:\.[A-Za-z0-9]+)+$/.test(e)) ? { scope: { ext }, length: m[0].length } : null;
  }
  if ((m = FOLDER_RE.exec(text))) {
    const folder = (m[1] === undefined ? m[2] : spans[Number(m[1])]).replace(/^\.\//, '');
    // The sentence is in small letters here. "in SRC" may be another folder than src.
    if (m[1] === undefined && !written.includes(folder)) return null;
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
  const read = readBan(text);
  return read && read.ban;
}

// The ban of one line, and the rest of the line: all of it but the forbidden code.
function readBan(text) {
  const encoded = encode(text);
  if (!encoded || !encoded.spans.length) return null;
  const { spans } = encoded;
  let { sentence } = encoded;
  let scope = null;
  let led = false;
  let partial = false;
  let before = '';

  let m = BAN_RE.exec(sentence);
  if (!m) {
    // "In TypeScript, never use `any`" and "Use `const`, never `var`".
    const lead = LEAD_RE.exec(sentence);
    if (!lead) return null;
    const place = parsePlace(lead[1], encoded);
    if (place && place.length === lead[1].length) scope = place.scope;
    else {
      const replacement = parseReplacement(lead[1]);
      if (!replacement) return null;
      partial = replacement.negated;
      led = true;
    }
    before = lead[1];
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
    place = parsePlace(rest, encoded);
    if (!place) return null;
    if (place.scope && scope) return null;
    scope = scope || place.scope;
    rest = rest.slice(place.length).trim();
  }
  const tail = parseTail(rest, partial);
  if (!tail) return null;

  const found = (ban) => ({ ban, rest: `${before} ${after}`.replace(/\x01(\d+)\x02/g, (mark, n) => spans[n]) });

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
    const ext = names.map(n => n.replace(/^\*/, ''));
    if (action === 'edit') {
      // Only some extensions say by themselves that a file is generated.
      if (how.length && !ext.every(e => /^\.(?:min|pb|g|gen|generated|bundle)\.[a-z0-9]+$|^\.map$/.test(e))) return null;
      return found({ action: 'edit', ext, whole: role !== 'file', scope, partial: tail.partial });
    }
    if (role !== 'file' || (action !== 'create' && !/^(?:add|writ|creat)/.test(verb || '')) || how.some(h => h !== 'new')) return null;
    return found({ action: 'create', ext, scope, partial: tail.partial });
  }
  if (how.length) return null;
  const codes = names.map(n => evidenceFor(n, role, action));
  return codes.every(Boolean) ? found({ action, codes, scope, partial: tail.partial }) : null;
}

// Packages whose name is hardly used for anything else, so that "never use" needs no
// "library" after it. `config`, `path` or `url` could be a variable or a word.
const PACKAGES = new Set(('moment lodash axios jquery underscore bluebird enzyme dayjs luxon ramda rxjs requests urllib3 simplejson '
  + 'numpy pandas optparse argparse').split(' '));

// How lib/evidence.js finds a piece of forbidden code, or null when an edit cannot
// prove its use: a function of the project, a component, a comment.
function evidenceFor(text, role, action) {
  const is = (...roles) => role === null || roles.includes(role);
  const code = action === 'code';
  const called = action === 'call' || role === 'call' || text.endsWith('()');
  const name = text.replace(/\(\)$/, '');
  let m;
  if (action === 'module' || role === 'module') {
    return is('module') && action !== 'call' && /^@?[\w$][\w$./-]*$/.test(text) ? { kind: 'module', text, name } : null;
  }
  if (code && is('operator') && /^[=!]=$/.test(text)) return { kind: 'operator', text, name };
  if (code && is('type') && (m = /^(as )?(any|unknown)$/.exec(text))) return { kind: 'type', text, name: m[2], cast: !!m[1] };
  if (code && is('keyword') && /^(?:var|let|const|enum|class|interface|namespace)$/.test(text)) return { kind: 'keyword', text, name };
  if (code && is('keyword') && text === 'export default') return { kind: 'default', text };
  if (code && is('keyword') && /^import \*(?: as)?$/.test(text)) return { kind: 'star', text: 'import *' };
  if (code && role === null && (m = /^new (\w+)(\(\))?$/.exec(text)) && JS_CLASSES.has(m[1])) return { kind: 'new', text: `new ${m[1]}`, name: m[1], empty: !!m[2] };
  if (!is('call')) return null;
  if ((m = /^\.([A-Za-z_$][\w$]*)$/.exec(name))) return called ? { kind: 'method', text: name, name: m[1] } : null;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(name)) {
    const parts = name.split('.');
    // A name in small letters may be a Python module: the file has to import it.
    return JS_OBJECTS.has(parts[0]) || /^[a-z_]\w*$/.test(parts[0]) ? { kind: 'path', text: name, parts, called } : null;
  }
  if (JS_FUNCTIONS.has(name) || PY_FUNCTIONS.has(name)) return { kind: 'call', text: name, name };
  if (code && role === null && !called && (PACKAGES.has(name) || /^@[\w.-]+\/[\w./-]+$|^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(name))) return { kind: 'module', text, name };
  return null;
}

// Whether a title, a lead-in or a paragraph leaves the rules around it as they are. A
// language name limits them. The title of the file may also begin with the project's name.
function readContext(text, project) {
  if (INTRO_RE.test(text) || AGENTS_TITLE_RE.test(text)) return { ext: null };
  const all = text.toLowerCase().replace(/\u2019/g, "'").split(/[^a-z0-9'&]+/).filter(Boolean);
  let named = 0;
  if (project) for (let n = 1, name = ''; n <= all.length && name.length < project.length; n += 1) if ((name += all[n - 1]) === project) named = n;
  if (all.some(w => NEGATIONS.has(w)) && all.some(w => SUBJECTS.has(w))) return null;
  let ext = null;
  for (const [i, w] of all.entries()) {
    if (Object.prototype.hasOwnProperty.call(LANGUAGES, w)) {
      if (ext && ext !== LANGUAGES[w]) return null;
      ext = LANGUAGES[w];
    } else if (i >= named && !NEUTRAL.has(w)) return null;
  }
  return { ext };
}

const ITEM_RE = /^(\s*)(?:[-*+]|\d+[.)])\s+/;
const QUOTE_RE = /^\s*>\s?/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const DIRECTIVE_START_RE = /^(?:always|never|do not|don'?t|must|should|prefer|avoid|use|ensure|require|no |only |keep|make sure|write|run)\b/i;

// List marks and emphasis go, code spans stay as written: `snake_case`, `import *`.
function stripMarkdown(line, kept = /(`[^`]*`)|[*_]/g) {
  return line.replace(/^\s*[-*+]\s+/, '').replace(/^\s*\d+[.)]\s+/, '').replace(/^#{1,6}\s+/, '').replace(/^\s*>\s?/, '')
    .replace(kept, (m, code) => code || '').trim();
}
// The same with os.path_sep and import * left whole outside code spans too.
const plainText = (line) => stripMarkdown(line, /(`[^`]*`|(?<=\w)_(?=\w)|(?<=\s)\*(?=[\s.,;:!?)"'|]|\*\*|$))|[*_]/g);

// A line that may take back rules elsewhere without naming what they forbid. No list of
// such phrases is complete: a permission that names the code is found by the name.
const LIMITS_RE = new RegExp([
  '\\bexempt', '^except\\b', '^exceptions?\\b', '\\ban exception\\b', '\\bexceptions? (?:to|for|are|is)\\b', '\\b(?:above|below)\\b', '\\b(?:only|just|solely|exclusively) (?:for|in|to|on|during|when|if)\\b', '\\bout of scope\\b', '\\bunrestricted\\b',
  '\\b(?:the|these|those|this|all|any|other|above|style|following) (?:\\w+ )?(?:rules?|conventions?|guidelines?|standards?)\\b',
  '\\b(?:judge?ment|common sense|whatever|however|(?:any|every)thing goes|freely|free|fine|ok|okay|allowed|permitted|permissible|acceptable|tolerated)\\b', '\\byou (?:like|want|please)\\b',
  '\\bnot (?:covered|affected|subject|bound|binding|enforced)\\b', '\\b(?:bans?|prohibitions?|restrictions?|waived?|lifted)\\b',
  "(?:\\bnot|n't|\\bnever|\\bno longer|\\bonly) appl(?:y|ies)\\b", '\\bappl(?:y|ies) only\\b',
  '\\b(?:may|can|could|might) (?:\\w+ )?(?:use|call|import|add|keep|ignore|skip|break|do) (?:it|them|this|these|those|that)\\b',
  '\\b(?:ignore|disregard|skip|forget|enforce|relax|suspend|disable|drop|follow|obey|apply) (?:\\w+ ){0,3}(?:it|them|this|these|those|that|above|everything|anything|rest)\\b',
].join('|'), 'i');
// In the section of a rule, an instruction that looks back or ahead may be about it.
const POINTS_RE = new RegExp('\\b(?:(?:this|these|those)(?! (?:project|repo|repository|codebase|code base|package|monorepo)\\b)|it|them|above|below|next|previous|preceding|earlier|rest|opposite|contrary'
  + '|follow\\w*|obey\\w*|appl(?:y|ies|ied)|respect\\w*|heed|honou?r\\w*|rules?|allow\\w*|permit\\w*|enforce\\w*|relax\\w*)\\b', 'i');

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length;

// For each line of a CLAUDE.md that may be a rule: its text with the lines it runs on
// to, what stands above it, the list items under it, and the other text of its section.
// All of these can change what the rule says: "- Never use `x`" may go on with "unless"
// on the next line, or after an empty one.
//
// `imports` has the "@path" marks of lib/imports.js. Each gets the entry it stands in. A
// file is read `under` that entry, in the sections open there.
//
// `lines` is what lib/markdown.js returns. A code block that is only indented and a
// comment that Claude reads are text here: they give no rule, but may limit one.
function readLines(lines, { imports = [], under = null } = {}) {
  const out = new Map();
  const headings = under && under.sections ? [...under.sections] : [{ level: 0, text: '', prose: [] }];
  const outer = headings.length;
  const marks = new Map();
  for (const i of imports) {
    if (marks.has(i.line)) marks.get(i.line).push(i);
    else marks.set(i.line, [i]);
  }
  const parents = [];
  let leadIn = null;
  let open = null;    // the entry that an unmarked line would continue
  let gap = false;    // an empty line since then: only an indented line continues it
  let paragraph = ''; // the last line of the paragraph above, '' after a break
  lines.forEach(({ text: line, own, fenced }, n) => {
    if (fenced) {
      gap = true; paragraph = '';
      out.set(n, { text: line.trim(), plain: line.trim(), quiet: true });
      return;
    }
    if (!line.trim()) { gap = true; paragraph = ''; return; }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (headings.length > outer && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ level, text: heading[2], prose: [] });
      const entry = { text: heading[2], plain: plainText(heading[2]), quiet: true };
      out.set(n, entry);
      for (const i of marks.get(n) || []) i.entry = entry;
      parents.length = 0; leadIn = null; open = null; paragraph = '';
      return;
    }
    const item = ITEM_RE.exec(line);
    const quoted = !item && QUOTE_RE.test(line);
    const text = stripMarkdown(line);
    const here = marks.get(n) || [];
    const plain = here.length ? withoutImports(line, here) : plainText(line);
    // A line with nothing but imports goes on with an item only when it is indented like it.
    const alone = here.length > 0 && !plain && !(open && open.item && indentOf(line) > open.indent);
    const starts = DIRECTIVE_START_RE.test(text.replace(/`/g, ''));
    if (!item && open && gap && !(open.item && indentOf(line) > open.indent)) open = null;
    if (!item && open && !alone && !(starts && (quoted || !open.item))) {
      open.text += (gap ? '; ' : ' ') + text;
      open.plain += (gap ? '; ' : ' ') + plain;
      if (open.item) {
        for (const i of here) i.entry = open;
        open.imports = open.imports || here.length > 0;
        return;
      }
    }
    gap = false;
    const entry = { text, plain, under, quiet: !own.trim(), imports: here.length > 0, item: !!item, indent: indentOf(line), sections: [...headings], above: [], below: [], parents: [], within: '' };
    if (item) {
      while (parents.length && parents[parents.length - 1].indent >= entry.indent) parents.pop();
      for (const p of parents) p.below.push(entry);
      entry.parents = [...parents];
      parents.push(entry);
      paragraph = '';
    } else {
      parents.length = 0;
      // A line inside a paragraph may be the end of a sentence that began above it.
      if (paragraph && !/[.!:]$/.test(paragraph) && (alone || !DIRECTIVE_START_RE.test(paragraph))) entry.within = paragraph;
      paragraph = plain;
    }
    if (leadIn) entry.above.push(leadIn);
    if (!item && !alone) leadIn = /[:,]$/.test(text) || /^\s*(?:\*\*|__).*(?:\*\*|__)\s*$/.test(line) ? plain : null;
    for (const i of here) i.entry = entry;
    open = entry;
    headings[headings.length - 1].prose.push(entry);
    out.set(n, entry);
  });
  return out;
}

// The words around imports, '' when a line has none.
function withoutImports(line, imports) {
  let out = '';
  let from = 0;
  for (const { start, end } of imports) { out += line.slice(from, start); from = end; }
  const words = plainText(out + line.slice(from));
  return /[\p{L}\p{N}]/u.test(words) ? words : '';
}

/**
 * What banOf() has to know of all files that are read together.
 *
 *   entries   the entries of all files
 *   project   what titles may call the project
 *   unknown   Claude may have read something that is not in `entries`
 */
function survey(entries, project, unknown) {
  const open = unknown || entries.some(e => LIMITS_RE.test(e.text) && !readContext(e.plain, project));
  return { entries, project, open };
}

// The ban of one line, or null when the line, or anything else that Claude reads, leaves
// a doubt about it.
function banOf(entry, { entries, project, open }) {
  if (open || !entry || entry.quiet) return null;
  let ban = parseBan(entry.text);
  const around = ban && surroundings(entry, project);
  if (!around) return null;
  for (const context of around) limit(ban, context);
  const names = (ban.codes || ban.ext.map(text => ({ kind: 'file', text }))).map(mentionOf);
  for (const other of entries) {
    if (other !== entry && names.some(name => name.test(other.plain) && !alsoBans(other, name, project))) return null;
  }
  for (const child of entry.below) {
    if (parseBan(child.text)) continue;
    const joined = parseBan(`${entry.text}; ${child.text}`);
    if (!joined) return null;
    ban = { ...ban, partial: ban.partial || joined.partial };
  }
  return ban;
}

// Whether a line that has a forbidden name is a ban itself, stands where it can be judged,
// and has the name only among what it forbids: "Never use `let`, use `var`" bans no `var`.
function alsoBans(entry, name, project) {
  if (entry.quiet || !surroundings(entry, project)) return false;
  if (entry.read === undefined) entry.read = readBan(entry.text);
  // The same ban may be written without code marks.
  const read = entry.read || (!entry.text.includes('`') && readBan(entry.text.replace(name.exact, '`$&`')));
  return !!read && !name.test(read.rest);
}

// The contexts that limit what stands at an entry, or null when one of them is not clear.
function surroundings(entry, project) {
  if (entry.around !== undefined) return entry.around;
  const contexts = entry.above.map(title => readContext(title));
  // A parent that is a full rule of its own does not limit this one.
  for (const parent of entry.parents) if (!parseBan(parent.text)) contexts.push(readContext(parent.plain));
  for (const section of entry.sections) contexts.push(...sectionContexts(section, project));
  const { under } = entry;
  if (under) {
    // Rules come with an import as they are only when its line has nothing else.
    if (!under.sections || under.plain) contexts.push(null);
    else {
      contexts.push(...(surroundings(under, project) || [null]));
      for (const e of under.below) if (!parseBan(e.text)) contexts.push(readContext(e.plain));
    }
  }
  entry.around = entry.within || contexts.includes(null) ? null : contexts.filter(c => c.ext);
  return entry.around;
}

// The title of a section and its text. Text other than rules has to be nothing that could
// be about them.
function sectionContexts(section, project) {
  if (!section.contexts) {
    section.contexts = [readContext(section.text, section.level === 1 && project)];
    for (const e of section.prose) {
      const instruction = DIRECTIVE_START_RE.test(e.text.replace(/`/g, '')) && !e.imports && !POINTS_RE.test(e.text);
      if (!instruction && !parseBan(e.text)) section.contexts.push(readContext(e.plain));
    }
    section.contexts = section.contexts.includes(null) ? [null] : section.contexts.filter(c => c.ext);
  }
  return section.contexts;
}

// Finds the name of forbidden code in a text, in code marks or not: the name itself, or
// for a longer one the word of it that people use, such as "console" for `console.log`.
// It may be an ordinary word there ("any change"). That is not told apart: a rule that is
// not judged costs less than one that is called broken where it was not.
function mentionOf({ kind, text, name, parts }) {
  const words = [text];
  if (kind === 'operator') words.push(/equal\w*/, /compar\w*/);
  else if (kind === 'default') words.push(/exports?/);
  else if (kind === 'star') words.push(/imports?/, /importing/);
  else if (kind === 'path') words.push(parts[0]);
  else if (kind === 'file') words.push(/^\W*(\w+)/.exec(text)[1], /(?:generated|minified|compiled|bundled?|vendor\w*)/);
  else if (kind === 'module') words.push(...name.split('/').slice(0, 1).map(w => w.replace(/^@/, '')));
  else if (name) words.push(name);
  const pattern = new RegExp(words.map(w => asPattern(w)).join('|'), 'i');
  return { test: t => pattern.test(t), exact: new RegExp(asPattern(text), 'gi') };
}

// A name on its own: not the "==" in "===", nor the "var" in "variable".
function asPattern(name) {
  if (name instanceof RegExp) return `(?<![\\w$])(?:${name.source})(?![\\w$])`;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+').replace(/-/g, '[- ]');
  if (/^[=!]=$/.test(name)) return `(?<![=!<>])${esc}(?!=)`;
  return `${/^[\w$]/.test(name) ? '(?<![\\w$])' : ''}${esc}${/[\w$]$/.test(name) ? "(?:'?s)?(?![\\w$])" : ''}`;
}

function limit(ban, context) {
  if (!context) return false;
  if (!context.ext) return true;
  const ext = ban.scope && ban.scope.ext ? ban.scope.ext.filter(e => context.ext.includes(e)) : context.ext;
  ban.scope = { ...ban.scope, ext };
  return true;
}

module.exports = { parseBan, readLines, survey, banOf, stripMarkdown, readContext };
