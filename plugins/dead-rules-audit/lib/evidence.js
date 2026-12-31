/**
 * Whether an edit added what a rule forbids.
 *
 * "violated" needs proof: the whole file before and after the edit, a language read
 * here, and one more use of the forbidden code after it than before. The file is read
 * as tokens, so spacing and line breaks are not seen, and a use counts only in a form
 * that can mean nothing else in that language. Whatever needs a real parser to tell
 * apart gives null, and the rule is then not judged for that edit:
 *   - a name that the file may have given another meaning;
 *   - files with JSX, where text and code look alike;
 *   - strings, comments and regular expressions whose end is not certain.
 */

const path = require('path');

const MAX_TEXT = 1024 * 1024;

const LANGUAGE = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.py': 'py', '.css': 'css', '.scss': 'css', '.less': 'css',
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
const REGEX = /\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/\w*/y;
const MARK = /===|!==|==|!=|=>|->|\?\.(?!\d)|\+\+|--|\.\.\.|\+=|[^]/uy;
// Words after which an expression starts, so that "/" opens a regular expression.
const BEFORE_VALUE = words('return await typeof void throw yield in of case else do new delete instanceof not and or if elif while assert is');

// The tokens of a text, or null when strings and code cannot be told apart for certain.
// `nl`: a line break stands before the token.
function tokenize(text, language) {
  const python = language === 'py';
  const out = [];
  const templates = []; // brace depth inside each open ${ }
  let i = 0;
  let nl = false;
  const parens = [];
  const push = (type, value) => {
    const token = { type, value, nl };
    nl = false;
    if (type === 'mark' && value === '(') parens.push(out.length);
    // `if (x) /re/` is the one case in which ")" does not end a value.
    if (type === 'mark' && value === ')') {
      const start = parens.pop();
      token.condition = !!out[start - 1] && ['if', 'while', 'for', 'with', 'await'].includes(out[start - 1].value) && !is(out[start - 2], '.', '?.');
    }
    out.push(token);
  };
  const match = (re) => { re.lastIndex = i; const m = re.exec(text); return m && m[0]; };

  // From inside a template: to its end, or into the next ${ }.
  const template = () => {
    let at = i;
    while (at < text.length && text[at] !== '`' && !(text[at] === '$' && text[at + 1] === '{')) at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) return false;
    push('string', '');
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
      push('string', value);
      i = end + quote.length;
      continue;
    }
    if (!python && c === '`') { i += 1; if (!template()) return null; continue; }
    if (!python && c === '/') {
      const last = out[out.length - 1];
      // After "}" it depends on whether that was a block or an object, and after "!" on
      // whether it is "not" or TypeScript's `value!`.
      const value = out[out.length - 2];
      const ambiguous = is(last, '}') || (is(last, '!') && !!value && (is(value, ')', ']') || (value.type === 'name' && !BEFORE_VALUE.has(value.value))));
      const regex = !last || (last.type === 'mark' ? last.condition || ![')', ']', '}', '++', '--'].includes(last.value)
        : last.type === 'name' && BEFORE_VALUE.has(last.value) && !is(out[out.length - 2], '.', '?.'));
      if (regex || ambiguous) {
        // One "/" alone on its line is a division. With another, only a parser knows.
        const stop = text.indexOf('\n', i);
        if (ambiguous && text.slice(i + 1, stop < 0 ? text.length : stop).includes('/')) return null;
        if (regex && !ambiguous) {
          const literal = match(REGEX);
          if (!literal) return null;
          push('string', '');
          i += literal.length;
          continue;
        }
      }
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

// Adds to each token the index of the bracket around it, and to each opening bracket
// the index of its end. Null when the brackets do not match.
function nest(tokens) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const open = [];
  for (const [i, t] of tokens.entries()) {
    if (t.type === 'mark' && pairs[t.value]) {
      const start = open.pop();
      if (start === undefined || tokens[start].value !== pairs[t.value]) return null;
      tokens[start].close = i;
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

// Whether an expression can start at i. After another name on the same line it is
// that name's declaration: `function eval`, `def print`, `static fetch`.
function startsValue(tokens, i) {
  const p = tokens[i - 1];
  if (!p) return true;
  if (p.type === 'name') return BEFORE_VALUE.has(p.value) || (tokens[i].nl && !/^(?:get|set|static|async|function|def|class)$/.test(p.value));
  if (p.type !== 'mark') return tokens[i].nl;
  return !['.', '?.', '@', '->'].includes(p.value);
}

// Whether the braces around i may hold members (a class, an interface, a type or an
// object) and not statements. There `eval(x);` declares a method.
function amongMembers(tokens, i) {
  const open = tokens[i].parent;
  if (open < 0 || tokens[open].value !== '{') return false;
  const p = tokens[open - 1];
  if (!p || is(p, ';', '{', '}', '=>', 'else', 'try', 'catch', 'finally', 'do')) return false;
  if (p.value !== ')') return !afterReturnType(tokens, open);
  for (let k = open - 1, n = 0; k >= 0 && !is(tokens[k], ';', '{', '}'); k -= 1, n += 1) {
    if (n > 200 || is(tokens[k], 'class', 'interface', 'type', 'enum', 'declare', 'abstract', 'namespace')) return true;
  }
  return false;
}

// Whether a "{" follows `): Type`, which makes it the body of a function.
function afterReturnType(tokens, open) {
  if (!isName(tokens[open - 1]) && !is(tokens[open - 1], '>', ']')) return false;
  let k = open - 1;
  while (open - k < 60 && (is(tokens[k], '<', '>', ',', '.', '[', ']', '|')
    || (isName(tokens[k]) && !is(tokens[k], 'class', 'interface', 'extends', 'implements')))) k -= 1;
  return is(tokens[k], ':') && is(tokens[k - 1], ')');
}

function isCall(tokens, i, language) {
  const open = tokens[i + 1];
  if (!is(open, '(') || !startsValue(tokens, i)) return false;
  const next = tokens[open.close + 1];
  if (is(next, '{', '=>', '->', '=') || (language !== 'py' && is(next, ':') && !is(tokens[i - 1], '?', 'case'))) return false;
  if (isName(next) && !next.nl && !/^(?:in|of|instanceof|as|and|or|if|else|is|not|for|satisfies)$/.test(next.value)) return false;
  return language === 'py' || !(is(tokens[i - 1], '{', '}', ';', ',') || tokens[i].nl) || !amongMembers(tokens, i);
}

// ── One function for each kind of forbidden code: how often it is used, or null ──

const LANGUAGES_OF = {
  call: ['js', 'ts', 'py'], path: ['js', 'ts', 'py'], method: ['js', 'ts', 'py'], module: ['js', 'ts', 'py'], star: ['js', 'ts', 'py'],
  assigned: ['js', 'ts'], keyword: ['js', 'ts'], operator: ['js', 'ts'], new: ['js', 'ts'], default: ['js', 'ts'], type: ['ts'],
};

const COUNT = {
  // A built-in function. One place where the name is anything but a call, and the
  // file may have a parameter, an import or a variable of that name.
  call(tokens, { name }, language) {
    const at = bare(tokens, name);
    if (!at.length) return 0;
    if (!(language === 'py' ? PY_FUNCTIONS : JS_FUNCTIONS).has(name) || hasStarImport(tokens, language)) return null;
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
    let uses = 0;
    for (const i of at) {
      if (imports.includes(i)) continue;
      if (!is(tokens[i + 1], '.', '?.') || !startsValue(tokens, i)) return null;
      let end = i;
      if (!rest.every(part => { end += 2; return is(tokens[end - 1], '.', '?.') && isName(tokens[end]) && tokens[end].value === part; })) continue;
      if (called ? is(tokens[end + 1], '(') : !is(tokens[end + 1], '=')) uses += 1;
    }
    return uses;
  },
  method: (tokens, { name }) => tokens.filter((t, i) => isOthersMember(tokens, i, name) && is(tokens[i + 1], '(')).length,
  assigned: (tokens, { name }) => tokens.filter((t, i) => isOthersMember(tokens, i, name) && is(tokens[i + 1], '=', '+=')).length,
  // The source of an import, never the names that it brings in.
  module(tokens, { name }, language) {
    if (language === 'py') {
      return tokens.filter((t, i) => isName(t) && t.value === name && startsImport(tokens, i - 1, 'import', 'from')
        && (is(tokens[i + 1], 'import', 'as', ',', ';') || !tokens[i + 1] || tokens[i + 1].nl)).length;
    }
    const required = bare(tokens, 'require').every(i => isCall(tokens, i, language));
    return tokens.filter((t, i) => {
      if (t.type !== 'string' || t.value !== name) return false;
      const p = tokens[i - 1];
      if (is(p, 'from')) return !isMember(tokens, i - 1);
      if (is(p, 'import')) return !isMember(tokens, i - 1);
      return is(p, '(') && !isMember(tokens, i - 2) && (is(tokens[i - 2], 'import') || (required && is(tokens[i - 2], 'require')));
    }).length;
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
    if (at.some(i => !is(tokens[i - 1], 'new') && !is(tokens[i + 1], '.'))) return null;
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

// The forms in which a name can only be a type. `{ a: any }` is not one of them: it is
// a type in an interface and a value in an object.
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
  if (is(next, '>') && isTypeArgument(tokens, i)) return true;
  if (!is(p, ':')) return false;
  const at = is(tokens[i - 2], '?', '!') ? i - 3 : i - 2;
  if (is(tokens[at], ')')) return is(next, '{');
  if (!isName(tokens[at])) return false;
  const q = tokens[at - 1];
  if (is(q, 'let', 'const', 'var')) return !isMember(tokens, at - 1);
  const open = tokens[tokens[at].parent];
  // A parameter: an argument has no ":".
  if (is(q, '(', ',') && is(open, '(')) return is(next, ',', ')', '=');
  return is(open, '{') && isTypeBody(tokens, tokens[at].parent);
}

// The last of `Name<..., any>`. "<" and ">" may also compare, so what follows has to be
// something that cannot be compared with.
function isTypeArgument(tokens, i) {
  if (!is(tokens[i + 2], '(', ')', ';', ',', '=', '>', '|', '&', '}') && !(is(tokens[i + 2], '[') && tokens[i + 2].close === i + 3)) {
    return is(tokens[i + 2], '{') && afterReturnType(tokens, i + 2);
  }
  let k = i - 1;
  while (i - k < 60 && (isName(tokens[k]) || is(tokens[k], ',', '.', '|', '[', ']'))) k -= 1;
  return is(tokens[k], '<') && isName(tokens[k - 1]) && (k === i - 1 || is(tokens[i - 1], ','));
}

// `interface Name {`, `interface Name extends Other {`, `type Name = {`.
function isTypeBody(tokens, open) {
  if (is(tokens[open - 1], '=')) return isName(tokens[open - 2]) && is(tokens[open - 3], 'type');
  const at = is(tokens[open - 2], 'extends') ? open - 4 : open - 2;
  return isName(tokens[open - 1]) && is(tokens[at], 'interface');
}

// ── The verdict ─────────────────────────────────────────────────────────────

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Whether the code of the file has one more of each word of the forbidden code, in any
// role. Moving or reformatting code never makes one more, so without it nothing was added.
function wordsAdded({ kind, text, name }, before, after) {
  const count = (tokens, w) => tokens.filter(t => t.value === w && (kind === 'module' || t.type !== 'string')).length;
  const all = kind === 'module' || kind === 'operator' ? [name] : text.match(/[\p{L}\p{N}_$]+/gu);
  return all.every(w => count(after, w) > count(before, w));
}

// Whether the text has the forbidden code in any role, spaced in any way.
function mentions(code, text) {
  if (/^[=!]=$/.test(code)) return new RegExp(`(?<![=!<>])${code}(?!=)`).test(text);
  const parts = code.replace(/\(\)$/, '').match(/[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]+/gu) || [];
  const body = parts.map(escape).join('\\s{0,50}');
  return new RegExp(/^[\p{L}\p{N}_$]/u.test(code) ? `(?<![\\p{L}\\p{N}_$])${body}(?![\\p{L}\\p{N}_$])` : body, 'u').test(text);
}

// `!important` in style sheets, outside comments and strings; null when one does not end.
function countImportant(text, lineComments) {
  let code = '';
  let from = 0;
  const start = /\/[*/]|["']/g;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    if (m[0] === '//' && !lineComments) continue;
    let end;
    if (m[0] === '//') end = text.indexOf('\n', m.index);
    else if (m[0] === '/*') end = text.indexOf('*/', m.index + 2) + 1;
    else {
      end = m.index + 1;
      while (end < text.length && text[end] !== m[0] && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      if (text[end] !== m[0]) return null;
    }
    if (m[0] === '//' && end < 0) end = text.length;
    if (end <= 0) return null;
    code += text.slice(from, m.index) + ' ';
    from = end + 1;
    start.lastIndex = from;
  }
  code += text.slice(from);
  return code.includes('*/') ? null : [...code.matchAll(/!\s{0,50}important(?![\w-])/g)].length;
}

const TEST_FILE = /[._](?:test|spec)\.[^/.]+$|(?:^|\/)test_[^/]+\.py$|_test\.py$/i;

// Whether the path shows that the rule covers this file.
function inScope(scope, filePath, folder) {
  if (!scope) return true;
  const file = filePath.replace(/\\/g, '/');
  if (scope.ext && !scope.ext.some(e => file.toLowerCase().endsWith(e))) return false;
  if (scope.tests && !TEST_FILE.test(file)) return false;
  if (scope.folder) return !!folder && path.relative(folder, filePath).replace(/\\/g, '/').toLowerCase().startsWith(scope.folder + '/');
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
  const followed = ban.partial ? null : 'followed';
  if (ban.action === 'edit' || ban.action === 'create') {
    const name = path.basename(filePath).toLowerCase();
    if (!change.kind) return null;
    // `.env` is a file, `.min.js` is the end of many: only "files" makes it both.
    if (!ban.ext.some(e => (ban.whole && !e.slice(1).includes('.') ? name === e : name.endsWith(e)))) return followed;
    if (ban.action === 'edit') return change.kind === 'create' ? null : 'violated';
    return change.kind === 'create' ? 'violated' : null;
  }
  const language = LANGUAGE[path.extname(filePath).toLowerCase()];
  const { before, after, added } = change;
  if (!language || typeof before !== 'string' || typeof after !== 'string' || Math.max(before.length, after.length) > MAX_TEXT) return null;
  let clear = true;
  for (const code of ban.codes) {
    const [old, now] = [count(change, 'before', code, language, filePath), count(change, 'after', code, language, filePath)];
    if (old === null || now === null) { clear = false; continue; }
    if (now > old && (language === 'css' || wordsAdded(code, change[READ].before, change[READ].after))) return 'violated';
  }
  return clear && !ban.codes.some(code => mentions(code.text, added)) ? followed : null;
}

// One edit is judged by every rule: each of its two files is read once.
const READ = Symbol('read');
function count(change, which, code, language, filePath) {
  const text = change[which];
  if (language === 'css') return code.kind === 'important' ? countImportant(text, !/\.css$/i.test(filePath)) : null;
  if (!(LANGUAGES_OF[code.kind] || []).includes(language)) return null;
  // JSX has text that looks like code. TypeScript allows it in .tsx only.
  if (language === 'js' && /<\/|\/>/.test(text)) return null;
  if (!change[READ]) Object.defineProperty(change, READ, { value: {} });
  const cache = change[READ];
  if (!(which in cache)) cache[which] = tokenize(text, language);
  return cache[which] && COUNT[code.kind](cache[which], code, language);
}

module.exports = { verdict, tokenize, JS_FUNCTIONS, PY_FUNCTIONS, JS_OBJECTS, JS_CLASSES };
