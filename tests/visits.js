/**
 * Counts the work a guard does, the same on every machine:
 *
 *   const { visitsOf } = require('./visits.js');
 *   const count = visitsOf(SCRIPT, { from: '// >>> shell-reading', to: '// <<< shell-reading' });
 *   count((guard) => guard.shellViews(command));
 *
 * A visit is one run of a block of code between from and to, as V8 counts them for test coverage, or
 * one character or item that a built-in such as indexOf, a regex or slice goes through on its behalf.
 * The script itself holds nothing for this. Joining strings with + is not counted, so a test also
 * looks at the size of what comes out.
 */
const fs = require('node:fs');
const inspector = require('node:inspector');

let counting = false;
let walked = 0;

// cost(result, this, arguments) is how far the built-in went.
function countCalls(owner, name, cost) {
  const original = owner[name];
  Object.defineProperty(owner, name, {
    configurable: true,
    writable: true,
    value(...args) {
      if (!counting) return Reflect.apply(original, this, args);
      // A built-in that uses another one is counted once.
      counting = false;
      try {
        const at = this instanceof RegExp && (this.global || this.sticky) ? this.lastIndex : 0;
        const result = Reflect.apply(original, this, args);
        walked += cost(result, this, args, at);
        return result;
      } finally { counting = true; }
    },
  });
  return () => Object.defineProperty(owner, name, { configurable: true, writable: true, value: original });
}

const whole = (result, self) => self.length;
const upTo = (result, self, [, from = 0]) => (result < 0 ? self.length - from : result - from) + 1;
// How far a regex looks before it fails cannot be seen. One that must match where it starts is taken to
// fail at once, and any other at the end.
const tried = (found, regex, [text], at) => (found ? found.index + found[0].length - at : regex.sticky ? 1 : String(text).length - at) + 1;

function patch() {
  const undo = [
    countCalls(String.prototype, 'indexOf', upTo),
    countCalls(String.prototype, 'lastIndexOf', (result, self, [, from = self.length]) => Math.min(from, self.length) - Math.max(result, 0) + 1),
    countCalls(String.prototype, 'includes', (found, self, [what, from = 0]) => { const k = found ? self.indexOf(what, from) : -1; return upTo(k, self, [what, from]); }),
    ...['replace', 'match', 'matchAll', 'split', 'trim'].map((name) => countCalls(String.prototype, name, whole)),
    ...['startsWith', 'endsWith'].map((name) => countCalls(String.prototype, name, (r, self, [what]) => what.length)),
    countCalls(RegExp.prototype, 'exec', tried),
    ...['slice', 'concat'].map((name) => countCalls(Array.prototype, name, (result) => result.length)),
    ...['join', 'includes', 'indexOf', 'sort'].map((name) => countCalls(Array.prototype, name, whole)),
    countCalls(Array.prototype, 'splice', (gone, self, [from]) => gone.length + Math.max(0, self.length - from)),
  ];
  const { test } = RegExp.prototype;
  // test() says only yes or no, so it is asked through exec.
  Object.defineProperty(RegExp.prototype, 'test', { configurable: true, writable: true, value(text) { return counting ? this.exec(text) !== null : Reflect.apply(test, this, [text]); } });
  return () => { undo.forEach((back) => back()); Object.defineProperty(RegExp.prototype, 'test', { configurable: true, writable: true, value: test }); };
}

function visitsOf(script, { from, to }) {
  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => {
    let answer;
    session.post(method, params, (error, result) => { if (error) throw new Error(`${method}: ${error.message}`); answer = result; });
    return answer;
  };
  post('Profiler.enable');
  post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  delete require.cache[require.resolve(script)];
  const guard = require(script);
  const source = fs.readFileSync(script, 'utf8');
  const first = source.indexOf(from);
  const last = source.indexOf(to);
  if (first < 0 || last < first) throw new Error(`${script} has no part from ${from} to ${to}`);
  const taken = () => post('Profiler.takePreciseCoverage').result;
  return (work) => {
    taken();
    walked = 0;
    const back = patch();
    counting = true;
    let result;
    try { result = work(guard); } finally { counting = false; back(); }
    let visits = walked;
    for (const { url, functions } of taken()) {
      if (!url.endsWith(script.replace(/\\/g, '/'))) continue;
      for (const { ranges } of functions) {
        for (const { startOffset, count } of ranges) if (startOffset >= first && startOffset < last) visits += count;
      }
    }
    return { visits, result };
  };
}

module.exports = { visitsOf };
