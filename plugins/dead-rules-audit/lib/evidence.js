/**
 * Whether an edit added what a rule forbids.
 *
 * "violated" needs proof: the whole file before and after the edit, a language read
 * here, and one more use of the forbidden code after it than before. The file is read
 * as tokens, so spacing and line breaks are not seen, and a use counts only in a form
 * that can mean nothing else in that language. Whatever needs a real parser to tell
 * apart gives null, and the rule is then not judged for that edit:
 *   - a name that the file may have given another meaning;
 *   - files with markup, where text and code look alike;
 *   - a "/" that may open a regular expression, and a string without an end.
 * Add a form here only if no reading of the language makes it anything else.
 */

const path = require('path');

const MAX_TEXT = 1024 * 1024;

const LANGUAGE = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.py': 'py',
};

// Names that mean one thing in every file that does not redefine them.
const words = (s) => new Set(s.split(' '));
const JS_FUNCTIONS = words('eval fetch alert confirm prompt require setTimeout setInterval setImmediate queueMicrotask structuredClone '
  + 'parseInt parseFloat isNaN isFinite escape unescape');
const PY_FUNCTIONS = words('print eval exec compile open input globals locals vars exit quit breakpoint getattr setattr delattr isinstance');
const JS_OBJECTS = words('console process document window globalThis navigator localStorage sessionStorage Math JSON Date Object Array '
  + 'Number String Promise Reflect Symbol Buffer');
const JS_CLASSES = words('Date Function Array Object Promise Buffer XMLHttpRequest String Number Boolean RegExp Proxy');

const is = (t, ...values) => !!t && t.type !== 'string' && values.includes(t.value);

// ── Tokens ──────────────────────────────────────────────────────────────────

const NAME = /[#\p{L}_$][\p{L}\p{N}_$]*/uy;
const NUMBER = /\d[\w.]*/y;
const MARK = /===|!==|==|!=|=>|->|\?\.(?!\d)|\+\+|--|\.\.\.|\+=|[^]/uy;
// Words after which an expression starts.
const BEFORE_VALUE = words('return await typeof void throw yield in of case else do new delete instanceof not and or if elif while assert is');

// The tokens of a text, or null when strings and code cannot be told apart for certain.
// `nl`: a line break stands before the token. `plain`: a string that is what it says,
// without escapes or parts to fill in.
function tokenize(text, language) {
  const python = language === 'py';
  const out = [];
  const templates = []; // brace depth inside each open ${ }
  let i = 0;
  let nl = false;
  const push = (type, value, plain) => { out.push({ type, value, nl, plain }); nl = false; };
  const match = (re) => { re.lastIndex = i; const m = re.exec(text); return m && m[0]; };

  // From inside a template: to its end, or into the next ${ }.
  const template = () => {
    let at = i;
    while (at < text.length && text[at] !== '`' && !(text[at] === '$' && text[at + 1] === '{')) at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) return false;
    push('string', '', false);
    if (text[at] === '`') { i = at + 1; return true; }
    push('mark', '(');
    templates.push(0);
    i = at + 2;
    return true;
  };

  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { nl = true; i += 1; continue; }
    if (/\s/.test(c)) { i += 1; continue; }
    if (python && c === '\\' && /^\\\r?\n/.test(text.slice(i, i + 3))) { i = text.indexOf('\n', i) + 1; continue; }
    if (python ? c === '#' : text.startsWith('//', i) || (i === 0 && text.startsWith('#!'))) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (!python && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      if (text.slice(i, end).includes('\n')) nl = true;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const last = out[out.length - 1];
      const prefix = python && last && last.type === 'name' && last.end === i && /^(?:[rbuft]|[rbft]{2})$/i.test(last.value) ? out.pop() : null;
      if (prefix) nl = prefix.nl;
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let end = i + quote.length;
      while (end < text.length && !text.startsWith(quote, end) && (quote.length === 3 || text[end] !== '\n')) end += text[end] === '\\' ? 2 : 1;
      if (!text.startsWith(quote, end)) return null;
      const value = text.slice(i + quote.length, end);
      // f"{x["key"]}": the string goes on after the inner quote.
      if (prefix && /[ft]/i.test(prefix.value) && value.split('{').length !== value.split('}').length) return null;
      push('string', value, !prefix && !value.includes('\\'));
      i = end + quote.length;
      continue;
    }
    if (!python && c === '`') { i += 1; if (!template()) return null; continue; }
    // A regular expression ends on its line. A "/" with another one after it may open
    // one, and only a parser knows. A single one divides.
    if (!python && c === '/') {
      const end = text.indexOf('\n', i);
      if (text.slice(i + 1, end < 0 ? text.length : end).includes('/')) return null;
    }
    const name = match(NAME);
    if (name && !(python && c === '#')) {
      push('name', name);
      i += name.length;
      out[out.length - 1].end = i;
      continue;
    }
    const number = match(NUMBER);
    if (number) { push('number', number); i += number.length; continue; }
    if (c === '\\') return null;
    if (templates.length && (c === '{' || c === '}')) {
      const depth = templates.length - 1;
      if (c === '}' && templates[depth] === 0) {
        templates.pop();
        push('mark', ')');
        i += 1;
        if (!template()) return null;
        continue;
      }
      templates[depth] += c === '{' ? 1 : -1;
    }
    const mark = match(MARK);
    push('mark', mark);
    i += mark.length;
  }
  return templates.length ? null : nest(out);
}

// Adds to each token the index of the bracket around it, and to each bracket the index
// of its other end. Null when the brackets do not match.
function nest(tokens) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const open = [];
  for (const [i, t] of tokens.entries()) {
    if (t.type === 'mark' && pairs[t.value]) {
      const start = open.pop();
      if (start === undefined || tokens[start].value !== pairs[t.value]) return null;
      tokens[start].close = i;
      t.open = start;
    }
    t.parent = open.length ? open[open.length - 1] : -1;
    if (t.type === 'mark' && '([{'.includes(t.value)) open.push(i);
  }
  return open.length ? null : tokens;
}

// ── What can be known about a token ──────────────────────────────────────────

const isMember = (tokens, i) => is(tokens[i - 1], '.', '?.');
const isName = (t) => !!t && t.type === 'name';

// The places where a name stands for itself, not as a property of something.
function bare(tokens, name) {
  const at = [];
  for (let i = 0; i < tokens.length; i += 1) if (tokens[i].type === 'name' && tokens[i].value === name && !isMember(tokens, i)) at.push(i);
  return at;
}

// Whether the name is also a property or a whole string in the file: `window.fetch = mine`
// and `global['fetch'] = mine` give `fetch` another meaning.
const isAlsoProperty = (tokens, name) => tokens.some((t, i) => t.value === name && (t.type === 'string' || (t.type === 'name' && isMember(tokens, i))));

// Whether an expression can start at i. After another name on the same line it is
// that name's declaration: `function eval`, `def print`, `static fetch`.
function startsValue(tokens, i) {
  const p = tokens[i - 1];
  if (!p) return true;
  if (p.type === 'name') return BEFORE_VALUE.has(p.value) || (tokens[i].nl && !/^(?:get|set|static|async|function|def|class)$/.test(p.value));
  if (p.type !== 'mark') return tokens[i].nl;
  return !['.', '?.', '@', '->'].includes(p.value);
}

// Whether the braces around i are certain to hold statements. In a class, an interface
// or a type of TypeScript, `eval(x);` declares a method, after "=>" as well.
function amongStatements(tokens, i) {
  const open = tokens[i].parent;
  if (open < 0 || tokens[open].value !== '{') return true;
  const p = tokens[open - 1];
  if (is(p, 'else', 'try', 'finally', 'do')) return true;
  if (!is(p, ')')) return false;
  const [name, prev] = [tokens[p.open - 1], tokens[p.open - 2]];
  return is(name, 'if', 'for', 'while', 'switch', 'catch', 'function') || (isName(name) && is(prev, 'function'));
}

function isCall(tokens, i, language) {
  const [p, open] = [tokens[i - 1], tokens[i + 1]];
  if (!is(open, '(') || !startsValue(tokens, i) || (language === 'py' && is(p, 'case'))) return false;
  const next = tokens[open.close + 1];
  if (is(next, '{', '=>', '->', '=') || (language !== 'py' && is(next, ':') && !is(p, '?'))) return false;
  if (isName(next) && !next.nl && !/^(?:in|of|instanceof|as|and|or|if|else|is|not|for|satisfies)$/.test(next.value)) return false;
  return language !== 'ts' || !(!p || is(p, '{', '}', ';', ',') || tokens[i].nl) || amongStatements(tokens, i);
}

// ── One function for each kind of forbidden code: how often it is used, or null ──

const LANGUAGES_OF = {
  call: ['js', 'ts', 'py'], path: ['js', 'ts', 'py'], method: ['js', 'ts'], module: ['js', 'ts', 'py'], star: ['js', 'ts', 'py'],
  keyword: ['js', 'ts'], operator: ['js', 'ts'], new: ['js', 'ts'], default: ['js', 'ts'], type: ['ts'],
};

const COUNT = {
  // A built-in function. One place where the name is anything but a call, and the
  // file may have a parameter, an import or a variable of that name.
  call(tokens, { name }, language) {
    const at = bare(tokens, name);
    if (!at.length) return 0;
    if (!(language === 'py' ? PY_FUNCTIONS : JS_FUNCTIONS).has(name) || hasStarImport(tokens, language) || isAlsoProperty(tokens, name)) return null;
    return at.every(i => isCall(tokens, i, language)) ? at.length : null;
  },
  // `console.log`: the first name is a built-in object of JavaScript, or a module that
  // a Python file imports under its own name, and is nothing else in the file.
  path(tokens, { parts, called }, language) {
    const [root, ...rest] = parts;
    const at = bare(tokens, root);
    if (!at.length) return 0;
    const imports = language === 'py' ? at.filter(i => isPlainImport(tokens, i)) : [];
    if (language === 'py' ? !imports.length || hasStarImport(tokens, language) : !JS_OBJECTS.has(root)) return null;
    if (isAlsoProperty(tokens, root)) return null;
    let uses = 0;
    for (const i of at) {
      if (imports.includes(i)) continue;
      if (!is(tokens[i + 1], '.', '?.') || !startsValue(tokens, i)) return null;
      let end = i;
      if (!rest.every(part => { end += 2; return is(tokens[end - 1], '.', '?.') && isName(tokens[end]) && tokens[end].value === part; })) continue;
      // `console.log = mine` changes what every other use in the file means.
      if (is(tokens[end + 1], '=')) return null;
      if (called ? is(tokens[end + 1], '(') : !is(tokens[i - 1], 'typeof')) uses += 1;
    }
    return uses;
  },
  // `value.then(`. A call through brackets, `value[key](`, may be of any method.
  method(tokens, { name }) {
    if (tokens.some((t, i) => is(t, ']') && is(tokens[i + 1], '(', '?.'))) return null;
    return tokens.filter((t, i) => isOthersMember(tokens, i, name) && is(tokens[i + 1], '(')).length;
  },
  // The source of an import, never the names that it brings in.
  module(tokens, { name }, language) {
    if (language === 'py') {
      return tokens.filter((t, i) => isName(t) && t.value === name && startsImport(tokens, i - 1, 'import', 'from')
        && (is(tokens[i + 1], 'import', 'as', ',', ';') || !tokens[i + 1] || tokens[i + 1].nl)).length;
    }
    // Every import of the file has to name its module in one plain string. One that is put
    // together may be any module, so the count would depend on the spelling.
    if (!bare(tokens, 'require').every(i => isCall(tokens, i, language))) return null;
    let uses = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      if (!is(tokens[i], 'from', 'import', 'require') || isMember(tokens, i)) continue;
      const call = !is(tokens[i], 'from') && is(tokens[i + 1], '(');
      const source = tokens[call ? i + 2 : i + 1];
      if (call ? !source.plain || tokens[i + 1].close !== i + 3 : source && source.type === 'string' && !source.plain) return null;
      if (source && source.type === 'string' && source.value === name) uses += 1;
    }
    return uses;
  },
  keyword(tokens, { name }) {
    return tokens.filter((t, i) => {
      if (!isName(t) || t.value !== name || isMember(tokens, i) || is(tokens[i - 1], 'as', '<', ',', '@')) return false;
      const next = tokens[i + 1];
      if (!next || next.type === 'string') return false;
      if (['var', 'let', 'const'].includes(name)) {
        return is(next, '{') || (name !== 'let' && is(next, '[')) || (isName(next) && !is(next, 'as', 'in', 'of', 'instanceof', 'enum'));
      }
      return isName(next) && is(tokens[i + 2], '{', 'extends', 'implements', '<');
    }).length;
  },
  operator: (tokens, { name }) => tokens.filter(t => t.type === 'mark' && t.value === name).length,
  new(tokens, { name, empty }) {
    const at = bare(tokens, name);
    if (isAlsoProperty(tokens, name) || at.some(i => !is(tokens[i - 1], 'new') && !is(tokens[i + 1], '.'))) return null;
    return at.filter(i => is(tokens[i - 1], 'new') && (!empty || (is(tokens[i + 1], '(') && tokens[i + 1].close === i + 2))).length;
  },
  default: (tokens) => tokens.filter((t, i) => is(t, 'default') && is(tokens[i - 1], 'export')).length,
  star(tokens, ban, language) {
    if (language === 'py') return tokens.filter((t, i) => is(t, '*') && is(tokens[i - 1], 'import')).length;
    return tokens.filter((t, i) => is(t, '*') && is(tokens[i + 1], 'as') && (is(tokens[i - 1], 'import')
      || (is(tokens[i - 1], 'type') && is(tokens[i - 2], 'import')))).length;
  },
  type: (tokens, { name, cast }) => tokens.filter((t, i) => isName(t) && t.value === name && !isMember(tokens, i) && isTypeAt(tokens, i, cast)).length,
};

// `value.name`, but not `this.name`: a class can have a member of its own by that name.
const isOthersMember = (tokens, i, name) => isName(tokens[i]) && tokens[i].value === name && isMember(tokens, i)
  && !is(tokens[i - 2], 'this', 'self', 'super');
const startsImport = (tokens, i, ...kinds) => is(tokens[i], ...kinds) && (i === 0 || tokens[i].nl || is(tokens[i - 1], ';', ':'));

// `import os` alone on its line.
function isPlainImport(tokens, i) {
  const next = tokens[i + 1];
  return startsImport(tokens, i - 1, 'import') && (!next || next.nl || is(next, '.', ';'));
}

const hasStarImport = (tokens, language) => language === 'py' && COUNT.star(tokens, null, language) > 0;

// The forms in which a name can only be a type: `x as any`, `any[]`, and the annotation
// of a variable or a parameter. `{ a: any }` may be a value, `a < b, any > c` a comparison.
function isTypeAt(tokens, i, castOnly) {
  const [p, next] = [tokens[i - 1], tokens[i + 1]];
  if (is(p, 'as')) {
    const value = tokens[i - 2];
    if (!value || (value.type === 'mark' && !is(value, ')', ']', '}'))) return false;
    // `import { some as any }` and `export { some as any }`.
    const alias = is(tokens[tokens[i].parent], '{') && is(tokens[i - 3], '{', ',', 'type');
    return !alias && !is(value, 'import', 'export');
  }
  if (castOnly) return false;
  if (is(next, '[') && next.close === i + 2) return true;
  const at = is(tokens[i - 2], '?', '!') ? i - 3 : i - 2;
  if (!is(p, ':') || !isName(tokens[at])) return false;
  const q = tokens[at - 1];
  if (is(q, 'let', 'const', 'var')) return !isMember(tokens, at - 1);
  // An argument has no ":".
  return is(q, '(', ',') && is(tokens[tokens[at].parent], '(') && is(next, ',', ')', '=');
}

// ── The verdict ─────────────────────────────────────────────────────────────

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Whether the file has one more of each word of the forbidden code, both as code and in
// its whole text with split strings joined. Moving code, laying it out anew or spelling a
// string another way never makes one more, so without it nothing was added.
function wordsAdded({ kind, text, name }, change) {
  const all = kind === 'operator' ? [name] : text.match(/[\p{L}\p{N}_$]+/gu);
  const joined = (s) => s.replace(/["'`]\s{0,99}\+?\s{0,99}[rbuft]{0,2}["'`]/gi, '');
  const [oldText, newText] = [joined(change.before), joined(change.after)];
  return all.every((w) => {
    const inText = kind === 'operator' ? new RegExp(`(?<![=!<>])${w}(?!=)`, 'g') : new RegExp(`(?<![\\p{L}\\p{N}_$])${escape(w)}(?![\\p{L}\\p{N}_$])`, 'gu');
    const asCode = (tokens) => tokens.filter(t => (t.type === 'string' ? kind === 'module' && t.value.includes(w) : t.value === w)).length;
    return [...newText.matchAll(inText)].length > [...oldText.matchAll(inText)].length && asCode(change[READ].after) > asCode(change[READ].before);
  });
}

// Whether the text has the forbidden code in any role, spaced in any way.
function mentions(code, text) {
  if (/^[=!]=$/.test(code)) return new RegExp(`(?<![=!<>])${code}(?!=)`).test(text);
  const parts = code.replace(/\(\)$/, '').match(/[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]+/gu) || [];
  const body = parts.map(escape).join('\\s{0,50}');
  return new RegExp(/^[\p{L}\p{N}_$]/u.test(code) ? `(?<![\\p{L}\\p{N}_$])${body}(?![\\p{L}\\p{N}_$])` : body, 'u').test(text);
}

// Whether the path shows that the rule covers this file. Names that differ in case only
// may be two folders.
function inScope(scope, filePath, folder) {
  if (!scope) return true;
  if (scope.ext && !scope.ext.some(e => filePath.endsWith(e))) return false;
  if (scope.folder) return !!folder && path.relative(folder, filePath).split(path.sep).join('/').startsWith(scope.folder + '/');
  return true;
}

/**
 * 'violated', 'followed', or null when the edit is no evidence for either.
 *
 * change.added          the text that the edit put in
 * change.before, after  the whole file before and after it; null when not known
 * change.kind           'edit', 'create', 'overwrite', or null when not known
 * change.folder         the folder that the CLAUDE.md speaks for
 */
function verdict(ban, filePath, change) {
  if (!ban || !filePath || !inScope(ban.scope, filePath, change.folder)) return null;
  if (typeof change.after === 'string' && change.before === change.after) return null;
  const followed = ban.partial ? null : 'followed';
  if (ban.action === 'edit' || ban.action === 'create') {
    const name = path.basename(filePath);
    if (!change.kind) return null;
    // `.env` is a file, `.min.js` is the end of many: only "files" makes it both.
    if (!ban.ext.some(e => (ban.whole && !e.slice(1).includes('.') ? name === e : name.endsWith(e)))) return followed;
    if (ban.action === 'edit') return change.kind === 'create' ? null : 'violated';
    return change.kind === 'create' ? 'violated' : null;
  }
  const language = LANGUAGE[path.extname(filePath)];
  const { before, after, added } = change;
  if (!language || typeof before !== 'string' || typeof after !== 'string' || Math.max(before.length, after.length) > MAX_TEXT) return null;
  let clear = true;
  for (const code of ban.codes) {
    const [old, now] = [count(change, 'before', code, language), count(change, 'after', code, language)];
    if (old === null || now === null) { clear = false; continue; }
    if (now > old && wordsAdded(code, change)) return 'violated';
  }
  return clear && !ban.codes.some(code => mentions(code.text, added)) ? followed : null;
}

// One edit is judged by every rule: each of its two files is read once.
const READ = Symbol('read');
function count(change, which, code, language) {
  const text = change[which];
  if (!(LANGUAGES_OF[code.kind] || []).includes(language)) return null;
  // JSX has text that looks like code, and `<!--` begins a comment in a script.
  if (language !== 'py' && /<\/|\/>|<!--|-->/.test(text)) return null;
  if (!change[READ]) Object.defineProperty(change, READ, { value: {} });
  const cache = change[READ];
  if (!(which in cache)) cache[which] = tokenize(text, language);
  return cache[which] && COUNT[code.kind](cache[which], code, language);
}

module.exports = { verdict, tokenize, JS_FUNCTIONS, PY_FUNCTIONS, JS_OBJECTS, JS_CLASSES };
