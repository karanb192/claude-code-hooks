/**
 * Whether an edit added what a rule forbids.
 *
 * The answer is "violated" only when the forbidden thing itself, in the place where
 * code uses it, is there more often after the edit than before. "followed" means that
 * its name is not in what was added. Everything between the two is null: a name in a
 * string, a property or a function of the same name, a language not listed here.
 */

const path = require('path');

const MAX_TEXT = 1024 * 1024;

const JS = {
  slash: true, block: true, quotes: `"'`, template: true, js: true,
};
const LANGS = {
  js: JS,
  jsx: { ...JS, tags: true },
  ts: { ...JS, types: true },
  tsx: { ...JS, types: true, tags: true },
  py: { hash: true, quotes: `"'`, triple: ['"""', "'''"], python: true },
  go: { slash: true, block: true, quotes: '"', char: true, raw: true },
  java: { slash: true, block: true, quotes: '"', char: true, triple: ['"""'] },
  // `unclear`: string forms whose end is not worked out here. A file with one in it
  // gives no evidence at all.
  kt: { slash: true, block: true, quotes: '"', char: true, triple: ['"""'], unclear: /\$\{[^}\n"]{0,200}"/ },
  swift: { slash: true, block: true, quotes: '"', triple: ['"""'], unclear: /#"|\\\([^)\n"]{0,200}"/ },
  rs: { slash: true, block: true, quotes: '"', char: true, unclear: /\br#{0,9}"/ },
  c: { slash: true, block: true, quotes: '"', char: true, pointers: true, unclear: /R"/ },
  cs: { slash: true, block: true, quotes: '"', char: true, unclear: /@"|\$"|"""/ },
  css: { block: true, quotes: `"'`, css: true },
  scss: { slash: true, block: true, quotes: `"'`, css: true },
};
const EXTENSIONS = {
  '.js': 'jsx', '.jsx': 'jsx', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx',
  '.py': 'py', '.go': 'go', '.java': 'java', '.kt': 'kt', '.kts': 'kt', '.swift': 'swift', '.rs': 'rs',
  '.c': 'c', '.h': 'c', '.cc': 'c', '.cpp': 'c', '.cxx': 'c', '.hpp': 'c', '.cs': 'cs',
  '.css': 'css', '.scss': 'scss', '.less': 'scss',
};

function languageOf(filePath) {
  return LANGS[EXTENSIONS[path.extname(filePath || '').toLowerCase()]] || null;
}

const blank = (s) => s.replace(/[^\n]/g, ' ');
const isWord = (c) => c !== undefined && /[\p{L}\p{N}_$]/u.test(c);

// Two copies of the text, of the same length: `code` has neither comments nor the
// inside of strings, `live` only lacks the comments. `unclear` when strings and code
// cannot be told apart, which happens when an edit starts or ends inside a string.
function read(text, lang) {
  const n = text.length;
  const code = [];
  const live = [];
  const templates = []; // brace depth of each open ${ }
  let unclear = !!(lang.unclear && lang.unclear.test(text));
  let i = 0;
  let from = 0;
  let deadUntil = 0;
  let last = ''; // the last character that was code
  let fresh = true; // only spaces so far on this line

  const take = (to, how) => {
    const plain = text.slice(from, i);
    const part = text.slice(i, to);
    code.push(plain, blank(part));
    live.push(plain, how === 'comment' ? blank(part) : part);
    from = i = to;
  };
  const lineEnd = (at) => {
    const end = text.indexOf('\n', at);
    return end < 0 ? n : end;
  };
  // The inside of a string goes, its quotes stay.
  const string = (end, open, close) => {
    i += open;
    take(end, 'string');
    i += close;
    last = '"';
    fresh = false;
  };
  const template = () => {
    let at = i;
    while (at < n && text[at] !== '`' && !(text[at] === '$' && text[at + 1] === '{')) at += text[at] === '\\' ? 2 : 1;
    if (at >= n) { unclear = true; take(n, 'string'); return; }
    take(at, 'string');
    if (text[at] === '`') { i += 1; last = '"'; return; }
    i += 2;
    templates.push(0);
    last = '{';
  };

  while (i < n) {
    const c = text[i];
    if (c === '\n') { fresh = true; i += 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i += 1; continue; }
    const two = text.slice(i, i + 2);
    if (lang.slash && two === '//') {
      // `https://` outside a string is prose, not a comment.
      take(lineEnd(i), text[i - 1] === ':' ? 'string' : 'comment');
      continue;
    }
    if (lang.hash && c === '#') { take(lineEnd(i), 'comment'); continue; }
    if (lang.block && two === '/*') {
      const end = text.indexOf('*/', i + 2);
      take(end < 0 ? n : end + 2, 'comment');
      continue;
    }
    // The edit began inside a comment.
    if (lang.block && two === '*/') { i += 2; deadUntil = i; continue; }
    if (lang.block && !lang.css && fresh && c === '*' && /^(?:\s|$)/.test(text.slice(i + 1, i + 2))) {
      take(lineEnd(i), 'comment');
      continue;
    }
    const triple = lang.triple && lang.triple.find(t => text.startsWith(t, i));
    if (triple) {
      const end = text.indexOf(triple, i + 3);
      if (end < 0) { unclear = true; take(n, 'string'); continue; }
      string(end, 3, 3);
      continue;
    }
    if (lang.template && c === '`') { i += 1; template(); fresh = false; continue; }
    if (lang.raw && c === '`') {
      const end = text.indexOf('`', i + 1);
      if (end < 0) { unclear = true; take(n, 'string'); continue; }
      string(end, 1, 1);
      continue;
    }
    if (lang.quotes.includes(c)) {
      // An apostrophe in the text of a page.
      if (c === "'" && lang.js && isWord(text[i - 1])) { take(lineEnd(i), 'string'); continue; }
      let end = i + 1;
      while (end < n && text[end] !== c && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      end = Math.min(end, n);
      string(end, 1, text[end] === c ? 1 : 0);
      continue;
    }
    if (lang.char && c === "'") {
      const m = /^'(?:\\[^\n]{1,10}?|[^'\\\n])'/.exec(text.slice(i, i + 14));
      if (m) { string(i + m[0].length - 1, 1, 1); continue; }
    }
    if (lang.js && c === '/' && startsRegex(text, i, last)) {
      let end = i + 1;
      let inClass = false;
      while (end < n && text[end] !== '\n' && (inClass || text[end] !== '/')) {
        if (text[end] === '[') inClass = true;
        else if (text[end] === ']') inClass = false;
        end += text[end] === '\\' ? 2 : 1;
      }
      take(Math.min(end < n && text[end] === '/' ? end + 1 : end, n), 'string');
      last = '"';
      fresh = false;
      continue;
    }
    if (templates.length) {
      if (c === '{') templates[templates.length - 1] += 1;
      else if (c === '}') {
        if (templates[templates.length - 1] === 0) { templates.pop(); i += 1; template(); fresh = false; continue; }
        templates[templates.length - 1] -= 1;
      }
    }
    last = c;
    fresh = false;
    i += 1;
  }
  if (templates.length) unclear = true;
  i = n;
  take(n, 'comment');
  const finish = (parts) => {
    const all = parts.join('');
    return blank(all.slice(0, deadUntil)) + all.slice(deadUntil);
  };
  const view = { lang, unclear, code: finish(code), live: finish(live) };
  view.closing = matchBrackets(view.code);
  view.imports = readImports(view);
  return view;
}

function startsRegex(text, i, last) {
  if (last === '' || '(,=:[!&|?{;+-*%~^>'.includes(last)) return true;
  return /(?:^|[^\w$.])(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield)\s*$/.test(text.slice(Math.max(0, i - 12), i));
}

function matchBrackets(code) {
  const closing = new Map();
  const open = [];
  const pair = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') open.push(i);
    else if (pair[c]) {
      if (open.length && code[open[open.length - 1]] === pair[c]) closing.set(open.pop(), i);
      else open.length = 0;
    }
  }
  return closing;
}

const LOCAL_MODULE = /^(?:[./~#]|@\/|src\/)/;

function readImports({ lang, code, live }) {
  const out = [];
  if (lang.js) {
    for (const m of code.matchAll(/\bimport\s([^'"();]{1,2000}?)\bfrom\s{0,20}(['"])/g)) {
      const start = m.index + m[0].length;
      const end = live.indexOf(m[2], start);
      out.push({ start: m.index, end: start, local: end < 0 || LOCAL_MODULE.test(live.slice(start, end)) });
    }
  } else if (lang.python) {
    for (const m of code.matchAll(/^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+)?import[ \t(][^\n]*/gm)) {
      out.push({ start: m.index, end: m.index + m[0].length, local: !!m[1] && m[1].startsWith('.') });
    }
  }
  return out;
}

// ── Names ───────────────────────────────────────────────────────────────────

const EXPRESSION_WORDS = new Set(('return await typeof void throw yield new in of case else do not and or if elif while assert is '
  + 'delete instanceof defer go lambda with except when unless move unsafe try print').split(' '));
const DECLARING_WORDS = new Set(('function const let var val def class fn func fun interface type enum struct trait import as get set '
  + 'static async namespace').split(' '));
const FOLLOWING_WORDS = new Set(['and', 'or', 'if', 'else', 'as', 'instanceof', 'for']);
// Names a language already has. An import under one of them brings in something else.
const BUILTINS = new Set(('eval fetch alert confirm prompt print open input exec compile require setTimeout setInterval setImmediate '
  + 'console process window document global globalThis').split(' '));
const GLOBAL_OBJECTS = /(?:^|[^\p{L}\p{N}_$.])(?:window|globalThis|self|global)\??\.$/u;
// Names that code only uses as a property, written in rules without the dot.
const PROPERTIES = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'forEach', 'unwrap']);
// Words of the language that say nothing by being there.
const SYNTAX = new Set(('null undefined this async await function return else switch if for while do with try catch finally throw new '
  + 'delete typeof instanceof in of static public private protected true false default None True False self super pass lambda global '
  + 'nil case break continue yield export extends implements final abstract void int string bool boolean number float double long '
  + 'char object list dict').split(' '));
const FILE_NAME = /\.(?:[jt]sx?|[mc][jt]s|json|ya?ml|toml|md|mdx|txt|py|go|rs|java|kts?|swift|c|h|cc|cpp|cs|php|rb|sh|css|scss|less|html?|vue|svelte|xml|csv|ini|cfg)$/i;
// Endings that are as common for a property: `console.log` is one, `.log` may be either.
const FILE_OR_PROPERTY = /^\.(?:lock|env|sql|conf|log|map)$/i;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const bounded = (body, flags = 'gu') => new RegExp(`(?<![\\p{L}\\p{N}_$])${body}(?![\\p{L}\\p{N}_$])`, flags);

function skipBack(code, i, spaces = /\s/) {
  while (i >= 0 && spaces.test(code[i])) i -= 1;
  return i;
}
// Where the dot of `value.name` is, also when the name is on the next line; -1 without one.
function dotBefore(code, index) {
  const at = skipBack(code, index - 1);
  return code[at] === '.' && code[at - 1] !== '.' ? at : -1;
}
function skipOn(code, i) {
  while (i < code.length && /\s/.test(code[i])) i += 1;
  return i;
}
function wordBefore(code, end) {
  let start = end;
  while (start >= 0 && end - start < 40 && isWord(code[start])) start -= 1;
  return code.slice(start + 1, end + 1);
}

// What stands before a name, on its line: `ok` when an expression can start there.
function before(view, index) {
  const { code, lang } = view;
  const at = skipBack(code, index - 1, /[ \t\r]/);
  if (at < 0 || code[at] === '\n') return { char: '', ok: true, starts: true };
  const char = code[at];
  if (isWord(char)) {
    const word = wordBefore(code, at);
    return { char, word, ok: EXPRESSION_WORDS.has(word) };
  }
  if (char === '>') return { char, ok: code[at - 1] === '=' };
  if ('*&'.includes(char) && lang.pointers) return { char, ok: false };
  return { char, ok: '(,=:[!&|?{};+-*/%~)}<^'.includes(char), starts: ';{}'.includes(char) };
}

// Whether what follows a finished expression goes on as code. A word there means
// that the "expression" is part of a sentence.
function endsWell(view, index) {
  const { code, lang } = view;
  const at = skipOn(code, index);
  if (at >= code.length) return true;
  const c = code[at];
  if (c === '{') return false;
  if (code.slice(index, at).includes('\n')) return true;
  if (c === '=') return code[at + 1] === '=';
  if (c === '-') return code[at + 1] !== '>';
  if (c === ':') return !!lang.python;
  if (c === '<') return false;
  if (isWord(c)) return FOLLOWING_WORDS.has(/^[\p{L}\p{N}_$]{0,20}/u.exec(code.slice(at, at + 20))[0]);
  return true;
}

// A call at the "(" after a name: 'use', 'definition' or null.
function callAt(view, index, end) {
  const { code, closing } = view;
  let open = end;
  if (code.startsWith('?.(', open)) open += 2;
  else if (code[open] === '<') {
    const generic = /^<[^()\n;]{0,200}>(?=\()/.exec(code.slice(open, open + 210));
    if (generic) open += generic[0].length;
  }
  if (code[open] !== '(' && !(code[end - 1] === '!' && '[{'.includes(code[open]))) return null;
  const close = closing.get(open);
  const prev = before(view, index);
  if (close === undefined) return null;
  if (DECLARING_WORDS.has(prev.word)) return 'definition';
  if (!endsWell(view, close + 1)) return prev.word && !prev.ok ? null : 'definition';
  return prev.ok ? 'use' : null;
}

// Whether the file gives the name a meaning of its own, or may do so.
function isRedefined(view, name) {
  const { code, imports } = view;
  for (const m of code.matchAll(bounded(escape(name)))) {
    const end = m.index + name.length;
    if (dotBefore(code, m.index) >= 0) continue;
    const prev = before(view, m.index);
    const source = imports.find(s => m.index >= s.start && m.index < s.end);
    if (source) {
      if (source.local || BUILTINS.has(name) || prev.word === 'as') return true;
      continue;
    }
    if (DECLARING_WORDS.has(prev.word)) return true;
    if (callAt(view, m.index, end) === 'definition') return true;
    const next = skipOn(code, end);
    if (code[next] === '=' && code[next + 1] !== '=') {
      // `name={value}` is an attribute, `name = value` is not.
      if (!(view.lang.tags && /^=[{"]/.test(code.slice(end, end + 2)))) return true;
    }
    if ('{(,['.includes(prev.char || ' ') && ',})]'.includes(code[next] || ' ')) return true;
  }
  return false;
}

// ── Evidence, by the shape of the forbidden code ─────────────────────────────

function countCalls(view, name) {
  if (view.lang.css || isRedefined(view, name)) return 0;
  const { code } = view;
  const property = PROPERTIES.has(name);
  let uses = 0;
  const body = escape(name);
  const re = name.endsWith('!') ? new RegExp(`(?<![\\p{L}\\p{N}_$])${body}`, 'gu') : bounded(body);
  for (const m of code.matchAll(re)) {
    const end = m.index + name.length;
    const dot = dotBefore(code, m.index);
    if (dot >= 0) {
      const global = dot === m.index - 1 && GLOBAL_OBJECTS.exec(code.slice(Math.max(0, m.index - 14), m.index));
      if (global && callAt(view, m.index - global[0].trim().length + (/^[\p{L}]/u.test(global[0]) ? 0 : 1), end) === 'use') uses += 1;
      else if (property) uses += isPropertyUse(view, dot, end, name === 'unwrap');
      continue;
    }
    if (callAt(view, m.index, end) === 'use') uses += 1;
    else if (view.lang.tags && !BUILTINS.has(name) && /\s/.test(code[m.index - 1] || '') && /^=[{"]/.test(code.slice(end, end + 2))
      && !DECLARING_WORDS.has(before(view, m.index).word)) uses += 1;
  }
  return uses;
}

// `value.name(...)` or `value.name = ...`, from the dot on.
function isPropertyUse(view, dot, end, called) {
  const { code } = view;
  const owner = code[dot - 1] === '?' ? dot - 2 : dot - 1;
  if (!(isWord(code[owner]) || ')]}"\''.includes(code[owner] || ' ') || /\s/.test(code[owner] || ' '))) return 0;
  if (code[end] === '(' || code.startsWith('?.(', end)) {
    const close = view.closing.get(code[end] === '(' ? end : end + 2);
    return close !== undefined && endsWell(view, close + 1) ? 1 : 0;
  }
  if (called) return 0;
  return /^\s{0,20}\+?=(?![=>])/.test(code.slice(end, end + 24)) ? 1 : 0;
}

function countPath(view, name, called) {
  if (view.lang.css) return 0;
  const { code } = view;
  const root = /^[\w$]+/.exec(name)[0];
  if (isRedefined(view, root)) return 0;
  let uses = 0;
  for (const m of code.matchAll(bounded(escape(name)))) {
    const end = m.index + name.length;
    let start = m.index;
    if (/\s/.test(code[start - 1] || '') && dotBefore(code, start) >= 0) continue;
    if (/[.:>]/.test(code[start - 1] || '') && !/[\s(]:$/.test(code.slice(Math.max(0, start - 2), start))) {
      const global = GLOBAL_OBJECTS.exec(code.slice(Math.max(0, start - 14), start));
      if (global) start -= global[0].length - (/^[\p{L}]/u.test(global[0]) ? 0 : 1);
      else if (code[start - 1] === '.' || code[start - 2] === ':' || code[start - 2] === '-') continue;
    }
    if (code[end] === '(' || code[end] === '<' || code.startsWith('?.(', end)) {
      const call = callAt(view, start, end);
      if (call === 'use') { uses += 1; continue; }
      if (code[end] !== '<') continue;
    }
    if (called) continue;
    // Passed on, read from, or used as a type: `then(console.log)`, `= process.env.X`.
    const prev = before(view, start);
    if (!prev.ok || (prev.starts && !prev.word)) continue;
    const chain = /^(?:\??\.[\w$]{1,80}){0,8}/.exec(code.slice(end, end + 700))[0].length;
    const after = skipOn(code, end + chain);
    if (code[after] === '=' && code[after + 1] !== '=') continue;
    if (isWord(code[after]) && !code.slice(end, after).includes('\n') && !FOLLOWING_WORDS.has(/^[\w$]{0,20}/.exec(code.slice(after, after + 20))[0])) continue;
    uses += 1;
  }
  return uses;
}

function countModules(view, name) {
  const { code, live, lang } = view;
  let uses = 0;
  if (lang.js) {
    for (const m of code.matchAll(/(?:\bfrom|\bimport|\brequire\s{0,20}\(|\bimport\s{0,20}\()\s{0,20}(['"])/g)) {
      const start = m.index + m[0].length;
      if (live.startsWith(name + m[1], start)) uses += 1;
    }
  } else if (lang.python && /^\w+$/.test(name)) {
    for (const m of code.matchAll(/^[ \t]*(?:import|from)[ \t]+(\w+)(?=[ \t,]|\r?$)/gm)) if (m[1] === name) uses += 1;
  }
  return uses;
}

function countImported(view, name) {
  let uses = countModules(view, name);
  if (!/^[\w$]+$/.test(name)) return uses;
  for (const s of view.imports) {
    if (s.local) continue;
    const text = view.code.slice(s.start, s.end);
    for (const m of text.matchAll(bounded(escape(name)))) {
      // `import fs from 'fs/promises'` names its own variable, `{ exec }` names what it takes.
      if (view.lang.js && !text.slice(0, m.index).includes('{')) continue;
      if (!['as', 'from'].includes(before(view, s.start + m.index).word)) uses += 1;
    }
  }
  return uses;
}

function countTypes(view, name) {
  const { code } = view;
  if (!view.lang.types || new RegExp(`\\b(?:const|let|var|function|class|type|interface|enum)\\s{1,20}${escape(name)}(?![\\w$])`).test(code)) return 0;
  let uses = 0;
  for (const m of code.matchAll(bounded(escape(name)))) {
    const at = skipBack(code, m.index - 1);
    const next = skipOn(code, m.index + name.length);
    const after = code[next];
    const list = code.slice(next, next + 2) === '[]';
    const broken = code.slice(m.index + name.length, next).includes('\n');
    const closed = list || after === undefined || broken || '>;,)=|&{}]'.includes(after);
    if (at < 0 || !closed) continue;
    const p = code[at];
    if (isWord(p)) {
      const word = wordBefore(code, at);
      if (word === 'as') uses += countCast(code, at - 1, next, broken) ? 1 : 0;
      else if (word === 'extends') uses += 1;
    } else if (p === ':') {
      if (/[\p{L}\p{N}_$)\]?}]/u.test(code[at - 1] || '')) uses += 1;
    } else if (p === '|' || p === '&') {
      if (code[at - 1] !== p && !(after === p && code[next + 1] === p)) uses += 1;
    } else if (p === '<') {
      if (isWord(code[at - 1]) && (list || '>,|&'.includes(after || ' '))) uses += 1;
    } else if (p === ',') {
      if (list || after === '>') uses += 1;
    } else if (p === '=') {
      if (/\btype\s+[\w$]+(?:<[^=\n]{0,200}>)?\s*=$/.test(code.slice(Math.max(0, at - 300), at + 1))) uses += 1;
    }
  }
  return uses;
}

// `value as any`, told from the words "as any" in a sentence by what is around them.
function countCast(code, asStart, next, broken) {
  const value = skipBack(code, asStart - 1);
  if (value < 0 || !(isWord(code[value]) || ')]}"\''.includes(code[value]))) return false;
  if (code[next] !== undefined && !broken && ')];}[|&>'.includes(code[next])) return true;
  const line = /[^\n]*$/.exec(code.slice(Math.max(0, value - 500), value))[0];
  if (code[next] === ',' && !broken) return /[([{=]/.test(line);
  return (broken || code[next] === undefined) && /=|\breturn\b/.test(line);
}

const STATEMENT_WORDS = new Set(['export', 'static', 'private', 'public', 'protected', 'final', 'declare', 'default', 'internal', 'const', 'abstract', 'sealed']);

// `var x = ...`, `enum Name {`, `goto label;`
function countStatements(view, name) {
  const { code, lang } = view;
  if (lang.css) return 0;
  const variable = ['var', 'let', 'const'].includes(name);
  const shape = variable ? /^\s{1,20}(?:[[{]|[\p{L}_$][\p{L}\p{N}_$]{0,80}\s{0,20}(?:=(?!=)|;|:))/u
    : name === 'goto' ? /^[ \t]{1,20}\w{1,80}\s{0,20};/
      : lang.python ? /^[ \t]{1,20}\w{1,80}[^\n]{0,200}:/ : /^\s{1,20}[\w$.]{1,80}[^\n;{}()=]{0,200}\{/;
  let uses = 0;
  for (const m of code.matchAll(bounded(escape(name)))) {
    const prev = before(view, m.index);
    const rest = code.slice(m.index + name.length, m.index + name.length + 420);
    const inLoop = variable && prev.char === '(' && /\bfor\s*(?:await\s*)?\($/.test(code.slice(Math.max(0, m.index - 20), m.index).trimEnd());
    if (inLoop ? /^\s{1,20}(?:[[{]|[\p{L}_$][\p{L}\p{N}_$]{0,80}\s)/u.test(rest) || shape.test(rest)
      : (prev.starts || STATEMENT_WORDS.has(prev.word) || (name === 'goto' && prev.char === ')')) && shape.test(rest)) uses += 1;
  }
  return uses;
}

const countMatches = (text, re) => { let n = 0; for (const m of text.matchAll(re)) n += m ? 1 : 0; return n; };

// How to look for a piece of forbidden code, or null when this file cannot tell.
// `trace` is what must not be in an edit that followed the rule.
function shapeOf(text, role, action) {
  let m;
  const only = (...roles) => role === null || roles.includes(role);
  if (/^(?:==|!=|\+\+|--)$/.test(text) && only('operator') && action === 'code') {
    const mark = '[-=!<>&|+*/%?:^~]';
    const re = new RegExp(`(?<!${mark})${escape(text)}(?!${mark})`, 'g');
    return { trace: re, count: v => (v.lang.js ? countMatches(v.code, re) : 0) };
  }
  if (/^as (?:any|unknown|never)$/.test(text) && only('cast') && action === 'code') {
    const name = text.slice(3);
    return {
      trace: new RegExp(`\\bas\\s+${name}\\b`),
      count: (v) => {
        if (!v.lang.types) return 0;
        let n = 0;
        for (const c of v.code.matchAll(new RegExp(`\\bas\\s{1,20}${name}(?![\\w$])`, 'g'))) {
          const end = c.index + c[0].length;
          const next = skipOn(v.code, end);
          if (countCast(v.code, c.index, next, v.code.slice(end, next).includes('\n'))) n += 1;
        }
        return n;
      },
    };
  }
  if (text === 'export default' && only('keyword') && action === 'code') {
    return { trace: /\bexport\s+default\b/, count: v => (v.lang.js ? countMatches(v.code, /^[ \t]*export[ \t]+default\b/gm) : 0) };
  }
  if (/^import \*( as)?$/.test(text) && only('keyword') && action === 'code') {
    return {
      trace: /\bimport\s*(?:type\s+)?\*/,
      count: v => (v.lang.js ? countMatches(v.code, /^[ \t]*import[ \t]+(?:type[ \t]+)?\*[ \t]*as\b/gm)
        : v.lang.python ? countMatches(v.code, /^[ \t]*from[ \t]+[\w.]+[ \t]+import[ \t]*\*/gm) : 0),
    };
  }
  if ((m = /^<([A-Za-z][\w.-]*)\s*\/?>?$/.exec(text)) || (role === 'tag' && (m = /^([A-Za-z][\w.-]*)$/.exec(text)))) {
    if (!only('tag') || action !== 'code') return null;
    const re = new RegExp(`(?<![\\w$>)\\]])<${escape(m[1])}(?=[\\s/>])`, 'g');
    return { trace: bounded(escape(m[1]), 'u'), count: v => (v.lang.tags ? countMatches(v.code, re) : 0) };
  }
  if (text === '!important' && role === null && action === 'code') {
    return { trace: /!\s*important/, count: v => (v.lang.css ? countMatches(v.code, /!important(?![\w-])/g) : 0) };
  }
  if ((m = /^@([A-Za-z_]\w*(?:\.\w+)*)(?:\(\))?$/.exec(text)) && role === null && action === 'code') {
    const re = new RegExp(`^[ \\t]*@${escape(m[1])}(?![\\w$.-])`, 'gm');
    return { trace: new RegExp(`@${escape(m[1])}`), raw: true, count: v => countMatches(v.code, re) };
  }
  if ((m = /^new ([A-Z]\w*)(?:\(\))?$/.exec(text)) && action === 'code' && role === null) {
    const [, name] = m;
    return {
      trace: new RegExp(`\\bnew\\s+${name}\\b`),
      count: (v) => {
        if (isRedefined(v, name)) return 0;
        let n = 0;
        for (const c of v.code.matchAll(bounded(name))) {
          if (before(v, c.index).word === 'new' && callAt(v, c.index, c.index + name.length) === 'use') n += 1;
        }
        return n;
      },
    };
  }
  if ((m = /^(\.[A-Za-z_]\w*)(\(\))?$/.exec(text)) && !FILE_NAME.test(text) && (m[2] || !FILE_OR_PROPERTY.test(text)) && only('call') && action !== 'module') {
    const [, name, called] = m;
    const re = new RegExp(`${escape(name)}(?![\\w$])`, 'g');
    return {
      trace: re,
      count: (v) => {
        if (v.lang.css) return 0;
        let n = 0;
        for (const c of v.code.matchAll(re)) n += isPropertyUse(v, c.index, c.index + name.length, !!called || action === 'call' || role === 'call');
        return n;
      },
    };
  }
  if (action === 'module' || role === 'module') {
    if (!/^@?[\w$][\w$./-]*$/.test(text) || (role !== null && role !== 'module')) return null;
    return {
      trace: new RegExp(`(?<![\\w$])${escape(text)}(?![\\w$])`),
      count: v => (action === 'module' && role === null ? countImported(v, text) : countModules(v, text)),
    };
  }
  if ((m = /^([A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)+)(\(\))?$/.exec(text)) && !FILE_NAME.test(m[1])) {
    if (!only('call', 'type')) return null;
    const called = !!m[2] || action === 'call' || role === 'call';
    return { trace: bounded(escape(m[1]), 'u'), count: v => countPath(v, m[1], called) };
  }
  if ((m = /^([A-Za-z_$][\w$]*!?)(\(\))?$/.exec(text))) {
    const [, name, called] = m;
    const trace = name.endsWith('!') ? new RegExp(`(?<![\\w$])${escape(name)}`) : bounded(escape(name), 'u');
    if (!called && role !== 'call' && action === 'code') {
      if (role === 'type' || name === 'any' || name === 'unknown') return only('type') ? { trace, count: v => countTypes(v, name) } : null;
      if (/^(?:var|let|const|enum|class|interface|namespace|struct|goto)$/.test(name)) {
        return only('keyword') ? { trace, count: v => countStatements(v, name) } : null;
      }
    }
    // Names like TODO live in comments, and words of the language in every file.
    if (SYNTAX.has(name) || /^[A-Z]{3,}$/.test(name) || !only('call')) return null;
    return { trace, count: v => countCalls(v, name) + (called || action === 'call' || role === 'call' ? 0 : countModules(v, name)) };
  }
  if (/^(?:@[\w.-]+\/)?[a-z0-9][\w.-]*[/-]?[\w./-]*$/.test(text) && /[/-]/.test(text) && role === null && action === 'code' && !FILE_NAME.test(text)) {
    return { trace: new RegExp(`(?<![\\w$])${escape(text)}(?![\\w$])`), raw: true, count: v => countModules(v, text) };
  }
  return null;
}

// ── The verdict ─────────────────────────────────────────────────────────────

// Files that production code leaves out, or may leave out.
const NOT_PRODUCTION = new RegExp('(?:^|/)(?:__\\w+__|tests?|testing|specs?|e2e|integration|cypress|playwright|scripts?|tools?|tooling|examples?|demos?|samples?'
  + '|docs?|bench|benchmarks?|fixtures?|stories|mocks?|dev|debug|sandbox|playground|migrations?|seeds?|cli|bin|hack|ci|config|build|\\.[^/]+)/'
  + '|[._-](?:tests?|specs?|stories|story|bench|mocks?|config|dev|e2e|debug|setup)\\.[^/]*$|(?:^|/)(?:tests?|specs?)[_-][^/]*$|(?:^|/)(?:conftest|setup|manage|gulpfile|Gruntfile|Makefile)\\b[^/]*$', 'i');
const TEST_FILE = /[._](?:test|spec)\.[^/.]+$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/i;

// Whether the rule covers this file. When the path cannot confirm it, it does not.
function inScope(scope, filePath, folder) {
  if (!scope) return true;
  const file = filePath.replace(/\\/g, '/');
  const absolute = path.isAbsolute(filePath);
  const inside = folder ? path.relative(folder, filePath).replace(/\\/g, '/') : absolute ? null : file;
  if (scope.ext) return scope.ext.some(e => file.toLowerCase().endsWith(e));
  if (scope.tests) return TEST_FILE.test(file);
  if (scope.production) return !NOT_PRODUCTION.test(inside === null ? file : inside);
  if (scope.folder) return inside !== null && inside.toLowerCase().startsWith(scope.folder + '/');
  return false;
}

/**
 * 'violated', 'followed', or null when the edit is no evidence for either.
 *
 * change.added   the text that the edit put in
 * change.before  the file before the edit, or the replaced text when the file is not known
 * change.after   the same after the edit
 *                (null for both: what was there before is not known)
 * change.kind    'edit', 'create', 'overwrite', or undefined when not known
 * change.folder  the folder that the CLAUDE.md speaks for
 */
function verdict(ban, filePath, change) {
  if (!ban || !filePath || !inScope(ban.scope, filePath, change.folder)) return null;
  const followed = ban.partial ? null : 'followed';
  if (ban.action === 'edit' || ban.action === 'create') {
    const name = path.basename(filePath).toLowerCase();
    // `.env` is a file, `.min.js` is the end of many: only "files" makes it both.
    const hit = ban.ext.some(e => (ban.whole && !e.slice(1).includes('.') ? name === e : name.endsWith(e)));
    if (!hit) return followed;
    if (ban.action === 'edit') return change.kind === 'edit' || change.kind === 'overwrite' ? 'violated' : null;
    return change.kind === 'create' ? 'violated' : null;
  }
  const lang = languageOf(filePath);
  if (!lang) return null;
  const tooLong = [change.added, change.before, change.after].some(t => t && t.length > MAX_TEXT);
  if (tooLong) return null;
  const shapes = ban.tokens.map(t => ({ text: t, shape: shapeOf(t, ban.role, ban.action) }));
  if (change.before !== null && shapes.some(s => s.shape)) {
    const after = view(change, 'after', lang);
    const old = view(change, 'before', lang);
    if (!after.unclear && !old.unclear
      && shapes.some(({ shape }) => shape && shape.count(after) > shape.count(old))) return 'violated';
  }
  const added = view(change, 'added', lang);
  const clean = shapes.every(({ text, shape }) => {
    if (!shape || shape.raw) return !change.added.toLowerCase().includes(text.toLowerCase());
    shape.trace.lastIndex = 0;
    return !shape.trace.test(added.live);
  });
  return clean ? followed : null;
}

// One edit is judged by every rule: read each of its texts once.
const READ = Symbol('read');
function view(change, which, lang) {
  if (!change[READ]) Object.defineProperty(change, READ, { value: new Map() });
  const cache = change[READ];
  const text = change[which] || '';
  if (!cache.has(text)) cache.set(text, read(text, lang));
  return cache.get(text);
}

module.exports = { verdict, read, languageOf, shapeOf, inScope };
