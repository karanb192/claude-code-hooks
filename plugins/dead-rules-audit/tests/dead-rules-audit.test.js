#!/usr/bin/env node
/**
 * Tests for dead-rules-audit.js
 *
 * Run: node --test plugins/dead-rules-audit/tests/dead-rules-audit.test.js
 * Or:  npm test
 *
 * Hermetic: every test that touches ~/.claude overrides HOME to a fresh temp dir
 * (spawned processes get it via env; the in-process module is only exercised for
 * pure functions that do not write state).
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

require('../../../tests/isolate.js');
const mod = require('../dead-rules-audit.js');
const {
  parseRules, stripMarkdown, displayText, ruleKeywords, isProhibition,
  isRelevant, judge, scoreDiff, ruleKey, extractAddedText, extractFilePath,
  findClaudeMd, emptyLedger, compliancePct, shouldPromote, rankRules,
  renderScorecard, stripComments, containsToken, renderCli, resolveProject,
} = mod;

const SCRIPT_PATH = path.join(__dirname, '../dead-rules-audit.js');

const SAMPLE_MD = `# Project Rules

Some intro prose that should never be parsed as a rule even though it mentions never.

## Coding

- Never use the \`any\` type in TypeScript.
- Always run \`npm test\` before committing changes.
- Do not use \`console.log\` in production code.
- Prefer functional components over class components.
- Use \`const\` instead of \`var\`.

## Notes

This is just an explanatory paragraph with no imperative directive whatsoever here.

\`\`\`js
// never use this: it is inside a fenced code block
console.log("fenced");
\`\`\`
`;

// ─────────────────────────────────────────────────────────────────────────────
// Unit: stripMarkdown / displayText
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: stripMarkdown / displayText', () => {
  it('strips bullet markers', () => {
    assert.strictEqual(displayText(stripMarkdown('- Never use any')), 'Never use any');
  });
  it('strips ordered list markers', () => {
    assert.strictEqual(displayText(stripMarkdown('3. Always run tests')), 'Always run tests');
  });
  it('strips heading markers', () => {
    assert.strictEqual(displayText(stripMarkdown('### Never do this')), 'Never do this');
  });
  it('keeps backticks in the intermediate stripMarkdown output', () => {
    assert.ok(stripMarkdown('- Never use `any`').includes('`any`'));
  });
  it('displayText removes backticks for humans', () => {
    assert.strictEqual(displayText('Never use `any` here'), 'Never use any here');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: parseRules
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: parseRules()', () => {
  const rules = parseRules(SAMPLE_MD);

  it('extracts the directive rules', () => {
    assert.strictEqual(rules.length, 5);
  });
  it('assigns sequential numeric ids starting at 1', () => {
    assert.deepStrictEqual(rules.map(r => r.id), [1, 2, 3, 4, 5]);
  });
  it('ignores prose paragraphs', () => {
    assert.ok(!rules.some(r => /explanatory paragraph/i.test(r.text)));
    assert.ok(!rules.some(r => /intro prose/i.test(r.text)));
  });
  it('ignores content inside fenced code blocks', () => {
    assert.ok(!rules.some(r => /fenced/i.test(r.text)));
  });
  it('ignores content inside ~~~ fenced blocks too', () => {
    const md = '~~~\n- Never use `foo` here\n~~~\n\n- Never use `bar` here\n';
    const parsed = parseRules(md);
    assert.strictEqual(parsed.length, 1);
    assert.ok(/bar/.test(parsed[0].text));
  });
  it('marks never/do-not rules as prohibitions', () => {
    const anyRule = rules.find(r => /any type/i.test(r.text));
    assert.strictEqual(anyRule.prohibition, true);
    const consoleRule = rules.find(r => /console\.log/i.test(r.text));
    assert.strictEqual(consoleRule.prohibition, true);
  });
  it('marks positive rules as non-prohibitions', () => {
    const alwaysRule = rules.find(r => /npm test/i.test(r.text));
    assert.strictEqual(alwaysRule.prohibition, false);
  });
  it('captures code tokens as keywords', () => {
    const anyRule = rules.find(r => /any type/i.test(r.text));
    assert.ok(anyRule.keywords.codey.includes('any'));
  });
  it('returns [] for empty / non-string input', () => {
    assert.deepStrictEqual(parseRules(''), []);
    assert.deepStrictEqual(parseRules(null), []);
    assert.deepStrictEqual(parseRules(undefined), []);
    assert.deepStrictEqual(parseRules(42), []);
  });
  it('caps the number of rules at MAX_RULES', () => {
    const huge = Array.from({ length: 500 }, (_, i) => `- Never do thing number ${i}`).join('\n');
    const parsed = parseRules(huge);
    assert.ok(parsed.length <= 200, `expected <=200 got ${parsed.length}`);
  });
  it('truncates very long rule text', () => {
    const long = '- Never ' + 'x'.repeat(400);
    const [r] = parseRules(long);
    assert.ok(r.text.length <= 240);
    assert.ok(r.text.endsWith('...'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: isProhibition
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: isProhibition()', () => {
  it('detects never', () => assert.strictEqual(isProhibition('Never use any'), true));
  it('detects do not', () => assert.strictEqual(isProhibition('Do not commit secrets'), true));
  it("detects don't", () => assert.strictEqual(isProhibition("Don't use var"), true));
  it('detects avoid', () => assert.strictEqual(isProhibition('Avoid global state'), true));
  it('detects must not', () => assert.strictEqual(isProhibition('You must not do X'), true));
  it('positive rules are not prohibitions', () => {
    assert.strictEqual(isProhibition('Always run tests'), false);
    assert.strictEqual(isProhibition('Prefer const'), false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: ruleKeywords
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: ruleKeywords()', () => {
  it('extracts backticked code tokens into codey', () => {
    const kw = ruleKeywords('Never use `console.log` in prod');
    assert.ok(kw.codey.includes('console'));
    assert.ok(kw.codey.includes('log'));
  });
  it('captures file-extension code tokens', () => {
    const kw = ruleKeywords('Format all `.py` files');
    assert.ok(kw.codey.includes('.py'));
  });
  it('drops stopwords from words', () => {
    const kw = ruleKeywords('Always use the const keyword');
    assert.ok(!kw.words.includes('always'));
    assert.ok(!kw.words.includes('the'));
    assert.ok(kw.words.includes('keyword'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: relevance + judgement
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: isRelevant() + judge()', () => {
  const [rAny] = parseRules('- Never use the `any` type in TypeScript');
  const [rConsole] = parseRules('- Do not use `console.log` in production');
  const [rPositive] = parseRules('- Prefer functional components over classes');

  it('a prohibition is relevant when its code token appears in the diff', () => {
    assert.strictEqual(isRelevant(rAny, 'src/x.ts', 'const a: any = 1'), true);
  });
  it('not relevant when no token appears', () => {
    assert.strictEqual(isRelevant(rAny, 'src/x.ts', 'const a: number = 1'), false);
  });
  it('not relevant when the token only appears as a substring (any vs company)', () => {
    assert.strictEqual(isRelevant(rAny, 'src/x.ts', 'const company = getCompany()'), false);
  });
  it('not relevant when the token is only a path substring (log vs blog.ts)', () => {
    assert.strictEqual(isRelevant(rConsole, 'src/blog.ts', 'const posts = [];'), false);
  });
  it('judges a violation when the prohibited token is introduced', () => {
    const v = judge(rConsole, 'app.js', 'console.log("debug")');
    assert.strictEqual(v.relevant, true);
    assert.strictEqual(v.violated, true);
    assert.strictEqual(v.judged, true);
  });
  it('word-only prohibitions are relevant but UN-judgeable (no manufactured violations)', () => {
    // Relevance via two ordinary keywords, but the rule names no concrete code
    // token: its violation tokens would be the very words that made it
    // relevant, so "relevant" would collapse into "violated". Such rules are
    // advisory: seen, never judged, never violated.
    const [rule] = parseRules('- Never leave debugging statements in committed code');
    const v = judge(rule, 'app.js', 'this code has debugging in a committed context');
    assert.strictEqual(v.relevant, true);
    assert.strictEqual(v.judged, false);
    assert.strictEqual(v.violated, false);
  });
  it('positive (non-prohibition) rules are relevant-only, never judged', () => {
    const v = judge(rPositive, 'app.jsx', 'a functional components refactor here');
    assert.strictEqual(v.relevant, true);
    assert.strictEqual(v.judged, false);
    assert.strictEqual(v.violated, false);
  });
  it('extension prohibition triggers on file path match', () => {
    const [rule] = parseRules('- Never edit generated `.min.js` bundles');
    const v = judge(rule, 'dist/app.min.js', 'anything at all');
    assert.strictEqual(v.violated, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: stripComments / containsToken (narrowed violation matching)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: stripComments()', () => {
  it('strips // line comments', () => {
    assert.ok(!stripComments('logger.info(); // replaced console.log').includes('console.log'));
  });
  it('strips # line comments', () => {
    assert.ok(!stripComments('logger.info()  # no more console here').includes('console'));
  });
  it('strips /* block */ comments', () => {
    assert.ok(!stripComments('x = 1; /* never use var here */ y = 2;').includes('var'));
  });
  it('preserves live code', () => {
    assert.ok(stripComments('const x: any = 1;').includes('any'));
  });
  it('does not eat :// inside a URL', () => {
    assert.ok(stripComments('const u = "https://example.com/x";').includes('example.com'));
  });
  it('returns empty for falsy input', () => {
    assert.strictEqual(stripComments(''), '');
    assert.strictEqual(stripComments(null), '');
  });
});

describe('Unit: containsToken()', () => {
  it('matches a whole word', () => {
    assert.strictEqual(containsToken('const a: any = 1', 'any'), true);
  });
  it('does not match a substring inside a larger identifier', () => {
    assert.strictEqual(containsToken('const company = mkAny()', 'any'), false);
    assert.strictEqual(containsToken('logger.info("hi")', 'log'), false);
  });
  it('treats a dot as a boundary so member access still matches', () => {
    assert.strictEqual(containsToken('console.log("x")', 'log'), true);
    assert.strictEqual(containsToken('console.log("x")', 'console'), true);
  });
  it('is falsy-safe', () => {
    assert.strictEqual(containsToken('', 'x'), false);
    assert.strictEqual(containsToken('abc', ''), false);
  });
});

describe('Unit: judge() narrowed matching', () => {
  it('does NOT flag a violation when the token only appears in a comment', () => {
    const [rConsole] = parseRules('- Do not use `console.log` in production');
    // Relevance still triggers (rule mentioned), but the live code is clean.
    const v = judge(rConsole, 'app.js', 'logger.info("hi"); // migrated off console.log');
    assert.strictEqual(v.relevant, true);
    assert.strictEqual(v.judged, true);
    assert.strictEqual(v.violated, false);
  });
  it('still flags a real live-code violation', () => {
    const [rConsole] = parseRules('- Do not use `console.log` in production');
    const v = judge(rConsole, 'app.js', 'console.log("debug")');
    assert.strictEqual(v.violated, true);
  });
  it('does not flag when the token is only a substring of a compliant identifier', () => {
    const [rAny] = parseRules('- Never use the `any` type in TypeScript');
    // `company` contains "any" as a substring but is not the `any` type.
    const v = judge(rAny, 'src/x.ts', 'const anyCompany: Company = getCompany()');
    // relevance may still fire via "type"/"typescript" not present here; assert
    // the substantive outcome: no false violation from the substring.
    assert.strictEqual(v.violated, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: extractAddedText / extractFilePath
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: extract helpers', () => {
  it('extracts Write content', () => {
    assert.strictEqual(extractAddedText({ content: 'hello' }), 'hello');
  });
  it('extracts Edit new_string', () => {
    assert.strictEqual(extractAddedText({ new_string: 'world' }), 'world');
  });
  it('extracts MultiEdit edits', () => {
    const t = extractAddedText({ edits: [{ new_string: 'a' }, { new_string: 'b' }] });
    assert.ok(t.includes('a') && t.includes('b'));
  });
  it('returns empty string for junk input', () => {
    assert.strictEqual(extractAddedText(null), '');
    assert.strictEqual(extractAddedText(42), '');
    assert.strictEqual(extractAddedText({}), '');
  });
  it('extracts file_path', () => {
    assert.strictEqual(extractFilePath({ file_path: '/a/b.ts' }), '/a/b.ts');
    assert.strictEqual(extractFilePath({}), '');
    assert.strictEqual(extractFilePath(null), '');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: scoreDiff + ledger math
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: scoreDiff() + ledger', () => {
  const rules = parseRules(SAMPLE_MD);

  it('tallies relevant + violated across multiple diffs', () => {
    const led = emptyLedger();
    scoreDiff(led, rules, 'src/a.ts', 'const x: any = 1');
    scoreDiff(led, rules, 'src/b.ts', 'const y: any = 2');
    const anyRule = rules.find(r => /any type/i.test(r.text));
    assert.strictEqual(led.rules[ruleKey(anyRule)].relevant, 2);
    assert.strictEqual(led.rules[ruleKey(anyRule)].violated, 2);
    assert.strictEqual(led.diffs, 2);
  });

  it('does not tally rules irrelevant to the diff', () => {
    const led = emptyLedger();
    scoreDiff(led, rules, 'README.md', 'just some documentation prose');
    assert.strictEqual(Object.keys(led.rules).length, 0);
  });

  it('increments judged only for prohibition rules', () => {
    const led = emptyLedger();
    scoreDiff(led, rules, 'app.jsx', 'a functional components refactor');
    const posRule = rules.find(r => /functional components/i.test(r.text));
    if (led.rules[ruleKey(posRule)]) {
      assert.strictEqual(led.rules[ruleKey(posRule)].judged, 0);
    }
  });

  it('keys ledger entries by rule TEXT hash, so renumbering does not split tallies', () => {
    const led = emptyLedger();
    const [v1] = parseRules('- Never use `eval` anywhere');
    scoreDiff(led, [v1], 'a.js', 'eval("x")');
    // Same rule text re-parsed at a different position (id shifted by an edit).
    const rules2 = parseRules('- Always run tests first\n- Never use `eval` anywhere');
    const v2 = rules2.find(r => /eval/.test(r.text));
    assert.notStrictEqual(v1.id, v2.id);
    scoreDiff(led, [v2], 'b.js', 'eval("y")');
    assert.strictEqual(Object.keys(led.rules).length, 1);
    const entry = led.rules[ruleKey(v2)];
    assert.strictEqual(entry.relevant, 2);
    assert.strictEqual(entry.violated, 2);
    assert.strictEqual(entry.id, v2.id); // display id tracks the latest parse
  });
});

describe('Unit: a rule written more than once in CLAUDE.md', () => {
  it('is scored once per diff, under its first number', () => {
    const led = emptyLedger();
    const rules = parseRules('- Never use `eval` here\n- Never use `eval` here\n- Never use `eval` here');
    const touched = scoreDiff(led, rules, 'a.js', 'eval("x")');
    assert.deepStrictEqual(touched, [{ id: 1, violated: true }]);
    const [entry] = Object.values(led.rules);
    assert.strictEqual(entry.relevant, 1);
    assert.strictEqual(entry.violated, 1);
    assert.ok(!renderScorecard(led).includes('promote'));
  });
  it('is the same rule when one copy is indented, whatever the list marker', () => {
    for (const marker of ['-', '*', '1.', '>']) {
      const led = emptyLedger();
      const rules = parseRules(`${marker} Never use \`eval\` here\n  ${marker} Never use \`eval\` here`);
      assert.deepStrictEqual(rules.map(r => r.text), ['Never use eval here', 'Never use eval here'], marker);
      scoreDiff(led, rules, 'a.js', 'eval("x")');
      assert.deepStrictEqual(Object.values(led.rules).map(r => r.violated), [1], marker);
    }
  });
  it('an indented code comment does not become a rule', () => {
    assert.deepStrictEqual(parseRules('    # never commit this file'), []);
  });
  it('counts when any of its copies applies: only one may name a code token', () => {
    const led = emptyLedger();
    const rules = parseRules('- Never use eval here\n- Never use `eval` here');
    scoreDiff(led, rules, 'a.js', 'eval("x")');
    const [entry] = Object.values(led.rules);
    assert.deepStrictEqual([entry.relevant, entry.judged, entry.violated], [1, 1, 1]);
  });
});

describe('Unit: long rules that start the same', () => {
  const start = 'Never let this happen in any module of the code base ' + 'whatever the reason may be '.repeat(8);
  const rules = parseRules(`- ${start} so no \`eval\`\n- ${start} so no \`alert\``);

  it('are shortened to the same text for display', () => {
    assert.strictEqual(rules[0].text, rules[1].text);
    assert.notStrictEqual(ruleKey(rules[0]), ruleKey(rules[1]));
  });
  it('are scored, numbered, promoted and retired as two rules', () => {
    const led = emptyLedger();
    for (const f of ['a.js', 'b.js', 'c.js']) scoreDiff(led, rules, f, 'alert(x)');
    assert.deepStrictEqual(Object.keys(led.rules), [ruleKey(rules[1])]);
    assert.match(renderScorecard(led, { rules }), /#2 "Never let this happen[^\n]*violated 3\/3/);
    const card = renderScorecard(led, { rules: [rules[0]] });
    assert.match(card, /│ - .*not in CLAUDE\.md now/);
    assert.doesNotMatch(card, /promot/);
  });
});

describe('Unit: compliancePct / shouldPromote / rankRules', () => {
  it('compliancePct is null when nothing judged', () => {
    assert.strictEqual(compliancePct({ judged: 0, violated: 0 }), null);
  });
  it('compliancePct computes over judged observations', () => {
    assert.strictEqual(compliancePct({ judged: 4, violated: 1 }), 75);
    assert.strictEqual(compliancePct({ judged: 3, violated: 3 }), 0);
  });
  it('shouldPromote requires min violations AND high rate', () => {
    assert.strictEqual(shouldPromote({ violated: 3, judged: 3 }), true);
    assert.strictEqual(shouldPromote({ violated: 2, judged: 2 }), false); // below min
    assert.strictEqual(shouldPromote({ violated: 3, judged: 10 }), false); // rate < 0.5
    assert.strictEqual(shouldPromote({ violated: 5, judged: 8 }), true);
  });
  it('rankRules sorts worst-first by violations then compliance', () => {
    const led = emptyLedger();
    led.rules = {
      '1': { id: 1, text: 'a', relevant: 5, violated: 1, judged: 5 },
      '2': { id: 2, text: 'b', relevant: 5, violated: 4, judged: 5 },
      '3': { id: 3, text: 'c', relevant: 5, violated: 0, judged: 0 },
    };
    const ranked = rankRules(led);
    assert.strictEqual(ranked[0].id, 2); // most violations first
    assert.strictEqual(ranked[1].id, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: renderScorecard
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: renderScorecard()', () => {
  it('renders an empty-state card without throwing', () => {
    const card = renderScorecard(emptyLedger());
    assert.ok(card.includes('Dead-Rules Audit'));
    assert.ok(card.includes('No rules have been exercised'));
  });
  it('renders a promote suggestion for chronic violations', () => {
    const led = emptyLedger();
    led.rules = { '7': { id: 7, text: 'Never use any', relevant: 23, violated: 19, judged: 23 } };
    led.diffs = 23;
    const card = renderScorecard(led);
    assert.ok(card.includes('promote'));
    assert.ok(card.includes('19/23'));
    assert.ok(card.includes('#7'));
  });
  it('shows overall compliance percentage', () => {
    const led = emptyLedger();
    led.rules = { '1': { id: 1, text: 'r', relevant: 4, violated: 1, judged: 4 } };
    const card = renderScorecard(led);
    assert.ok(card.includes('75%'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit: findClaudeMd (hermetic: temp dirs only)
// ─────────────────────────────────────────────────────────────────────────────

describe('Unit: findClaudeMd()', () => {
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-find-')); });
  after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

  it('finds CLAUDE.md at cwd', () => {
    const p = path.join(tmp, 'CLAUDE.md');
    fs.writeFileSync(p, '- Never do X');
    assert.strictEqual(findClaudeMd(tmp), p);
  });
  it('walks up to a parent directory', () => {
    const nested = path.join(tmp, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });
    assert.strictEqual(findClaudeMd(nested), path.join(tmp, 'CLAUDE.md'));
  });
  it('returns null when no CLAUDE.md and no ~/.claude one', () => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-empty-'));
    const savedHome = process.env.HOME;
    process.env.HOME = isolated;
    try {
      assert.strictEqual(findClaudeMd(isolated), null);
    } finally {
      process.env.HOME = savedHome;
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: spawn the script with a fresh temp HOME
// ─────────────────────────────────────────────────────────────────────────────

function runHook(payload, homeDir, opts = {}) {
  const { args = [], expectJson = true, cwd } = opts;
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: homeDir };
    delete env.CCH_SLA_WEBHOOK;
    const child = spawn('node', [SCRIPT_PATH, ...args], { env, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => {
      if (!expectJson) {
        resolve({ code, output: null, stderr, raw: stdout });
        return;
      }
      try {
        resolve({ code, output: JSON.parse(stdout.trim() || '{}'), stderr, raw: stdout });
      } catch (e) {
        reject(new Error(`bad stdout: ${JSON.stringify(stdout)} / stderr: ${stderr}`));
      }
    });
    child.on('error', reject);
    if (payload !== undefined) child.stdin.write(typeof payload === 'string' ? payload : JSON.stringify(payload));
    child.stdin.end();
  });
}

// The ledger of the project that a folder is, or null.
function readLedgerOf(homeDir, folder) {
  const dir = fs.realpathSync.native(folder);
  const savedHome = process.env.HOME;
  process.env.HOME = homeDir;
  const name = path.basename(mod.ledgerPath(resolveProject(dir, findClaudeMd(dir))));
  process.env.HOME = savedHome;
  try {
    return JSON.parse(fs.readFileSync(path.join(homeDir, '.claude', 'dead-rules-audit', 'projects', name), 'utf-8'));
  } catch {
    return null;
  }
}

function runGit(homeDir, dir, ...args) {
  const env = { ...process.env, HOME: homeDir, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  const config = ['user.name=t', 'user.email=t@example.com', 'protocol.file.allow=always'].flatMap(c => ['-c', c]);
  return execFileSync('git', [...config, ...args], { cwd: dir, env, stdio: 'pipe', encoding: 'utf-8' }).trim();
}

describe('Integration: full session lifecycle (hermetic HOME)', () => {
  let home;
  let repo;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-repo-'));
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), SAMPLE_MD);
  });
  after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  });

  it('SessionStart parses rules and persists session state', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'SessionStart', session_id: 'sess-1', cwd: repo,
    }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
    const stateDir = path.join(home, '.claude', 'dead-rules-audit');
    const files = fs.readdirSync(stateDir).filter(f => f.startsWith('session-'));
    assert.ok(files.length >= 1);
    const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, files[0]), 'utf-8'));
    assert.strictEqual(parsed.rules.length, 5);
  });

  it('PostToolUse Edit records a violation into the ledger', async () => {
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Edit', session_id: 'sess-1', cwd: repo,
      tool_input: { file_path: path.join(repo, 'src/a.ts'), new_string: 'const x: any = 1;' },
    }, home);
    const ledger = readLedgerOf(home, repo);
    const anyEntry = Object.values(ledger.rules).find(r => /any type/i.test(r.text));
    assert.ok(anyEntry, 'expected the any-rule to be tallied');
    assert.strictEqual(anyEntry.violated, 1);
    assert.strictEqual(ledger.diffs, 1);
  });

  it('repeated violations accumulate and trigger promote suggestion at SessionEnd', async () => {
    for (let i = 0; i < 3; i++) {
      await runHook({
        hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 'sess-1', cwd: repo,
        tool_input: { file_path: path.join(repo, `logs${i}.js`), content: `console.log("x${i}")` },
      }, home);
    }
    const { code, output } = await runHook({
      hook_event_name: 'SessionEnd', session_id: 'sess-1', cwd: repo,
    }, home);
    assert.strictEqual(code, 0);
    assert.ok(typeof output.systemMessage === 'string');
    assert.ok(output.systemMessage.includes('Dead-Rules Audit'));
    assert.ok(output.systemMessage.includes('promote'), 'expected a promote suggestion for console.log');
  });

  it('SessionEnd cleans up the per-session parse cache', async () => {
    const stateDir = path.join(home, '.claude', 'dead-rules-audit');
    const remaining = fs.readdirSync(stateDir).filter(f => f === 'session-sess-1.json');
    assert.strictEqual(remaining.length, 0);
  });

  it('logs meaningful events to hooks-logs', async () => {
    const logDir = path.join(home, '.claude', 'hooks-logs');
    const files = fs.readdirSync(logDir);
    assert.ok(files.length >= 1);
    const content = fs.readFileSync(path.join(logDir, files[0]), 'utf-8');
    assert.ok(content.includes('dead-rules-audit'));
    assert.ok(content.includes('SCORECARD'));
  });
});

describe('Integration: PostToolUse without prior SessionStart (lazy parse)', () => {
  let home; let repo;
  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-lazy-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-lazy-repo-'));
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), SAMPLE_MD);
  });
  after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  });

  it('lazily parses CLAUDE.md if SessionStart never ran', async () => {
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Edit', session_id: 'lazy-1', cwd: repo,
      tool_input: { file_path: path.join(repo, 'a.ts'), new_string: 'let z: any = 3;' },
    }, home);
    const ledger = readLedgerOf(home, repo);
    assert.ok(Object.keys(ledger.rules).length >= 1);
  });
});

describe('Integration: defensive / no-op paths', () => {
  let home;
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-def-')); });
  after(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

  it('malformed JSON stdin => prints exactly {} and exits 0 (never a scorecard)', async () => {
    const { code, output, raw } = await runHook('xx{bad', home);
    assert.strictEqual(code, 0);
    assert.strictEqual(raw.trim(), '{}');
    assert.deepStrictEqual(output, {});
  });

  it('empty stdin => prints exactly {} and exits 0 (never a scorecard)', async () => {
    const { code, output, raw } = await runHook('', home);
    assert.strictEqual(code, 0);
    assert.strictEqual(raw.trim(), '{}');
    assert.deepStrictEqual(output, {});
  });

  it('valid JSON without hook_event_name => {} (no implicit render)', async () => {
    const { code, output } = await runHook({ foo: 'bar' }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('non-object JSON stdin (a bare number) => {} without crashing', async () => {
    const { code, output } = await runHook('42', home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('unknown tool on PostToolUse is a no-op ({})', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's', cwd: home,
      tool_input: { file_path: '/etc/hosts' },
    }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('unknown event name is a no-op ({})', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'PreCompact', session_id: 's',
    }, home);
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('SessionStart with no CLAUDE.md anywhere does not crash', async () => {
    const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-norules-'));
    try {
      const { code, output } = await runHook({
        hook_event_name: 'SessionStart', session_id: 's2', cwd: emptyRepo,
      }, home);
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(output, {});
    } finally {
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  it('Manual event renders scorecard card', async () => {
    const { code, output } = await runHook({ hook_event_name: 'Manual' }, home);
    assert.strictEqual(code, 0);
    assert.ok(output.systemMessage.includes('Dead-Rules Audit'));
  });

  it('--render flag prints the scorecard without any stdin', async () => {
    const { code, raw } = await runHook(undefined, home, { args: ['--render'], expectJson: false });
    assert.strictEqual(code, 0);
    assert.ok(raw.includes('Dead-Rules Audit'));
  });

  it('SessionStart prunes stale session parse caches', async () => {
    const stateDir = path.join(home, '.claude', 'dead-rules-audit');
    fs.mkdirSync(stateDir, { recursive: true });
    const stale = path.join(stateDir, 'session-crashed-long-ago.json');
    fs.writeFileSync(stale, JSON.stringify({ rules: [] }));
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    const { code } = await runHook({ hook_event_name: 'SessionStart', session_id: 'fresh', cwd: home }, home);
    assert.strictEqual(code, 0);
    assert.ok(!fs.existsSync(stale), 'expected the week-old session cache to be pruned');
  });
});

describe('Integration: CLAUDE.md edited mid-session is re-parsed (staleness)', () => {
  let home; let repo;
  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-stale-home-'));
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-stale-repo-'));
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '- Never use `alert` in UI code\n');
  });
  after(() => {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  });

  it('picks up rules added to CLAUDE.md after SessionStart', async () => {
    await runHook({ hook_event_name: 'SessionStart', session_id: 'stale-1', cwd: repo }, home);
    // Rule does not exist yet: no tally for eval.
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 'stale-1', cwd: repo,
      tool_input: { file_path: path.join(repo, 'a.js'), content: 'eval("x")' },
    }, home);
    // CLAUDE.md grows a new rule mid-session (size/mtime change on disk).
    fs.appendFileSync(path.join(repo, 'CLAUDE.md'), '- Never use `eval` anywhere\n');
    await runHook({
      hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: 'stale-1', cwd: repo,
      tool_input: { file_path: path.join(repo, 'b.js'), content: 'eval("y")' },
    }, home);
    const ledger = readLedgerOf(home, repo);
    const evalEntry = Object.values(ledger.rules).find(r => /eval/i.test(r.text));
    assert.ok(evalEntry, 'expected the mid-session rule to be scored after re-parse');
    assert.strictEqual(evalEntry.violated, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: --render CLI / renderCli(): powers /dead-rules-audit:scorecard
// ─────────────────────────────────────────────────────────────────────────────

describe('Integration: --render CLI (renderCli)', () => {
  it('exports renderCli as a function', () => {
    assert.strictEqual(typeof renderCli, 'function');
  });

  it('empty state: prints the friendly empty-state card and exits 0', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-render-empty-'));
    try {
      const { code, raw } = await runHook(undefined, home, { args: ['--render'], expectJson: false });
      assert.strictEqual(code, 0);
      assert.ok(raw.includes('Dead-Rules Audit'), 'expected the scorecard header');
      assert.ok(raw.includes('No rules have been exercised'), 'expected the empty-state line');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('populated state: renders recorded rules after a real hook run', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-render-home-'));
    // realpathSync: on macOS mkdtemp lives under /var → /private/var symlink and
    // the spawned hook resolves cwd; canonicalize so CLAUDE.md discovery is stable.
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-render-repo-')));
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), SAMPLE_MD);
    try {
      await runHook({ hook_event_name: 'SessionStart', session_id: 'r-1', cwd: repo }, home);
      await runHook({
        hook_event_name: 'PostToolUse', tool_name: 'Edit', session_id: 'r-1', cwd: repo,
        tool_input: { file_path: path.join(repo, 'src/a.ts'), new_string: 'const x: any = 1;' },
      }, home);
      const { code, raw } = await runHook(undefined, home, { args: ['--render'], expectJson: false, cwd: repo });
      assert.strictEqual(code, 0);
      assert.ok(raw.includes('Dead-Rules Audit'));
      assert.ok(/any type/i.test(raw), 'the recorded rule should appear in the rendered card');
      assert.ok(!raw.includes('No rules have been exercised'), 'card should show data, not the empty state');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('never throws on --render: output is plain text, not a hook JSON envelope', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-render-json-'));
    try {
      const { code, raw } = await runHook(undefined, home, { args: ['--render'], expectJson: false });
      assert.strictEqual(code, 0);
      assert.ok(!raw.trim().startsWith('{'), 'render output is a human card, not a JSON envelope');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Projects: every card, total and promotion comes from one project
// ─────────────────────────────────────────────────────────────────────────────

const EVAL_RULE = '- Never use `eval` in handlers\n';
const PRINT_RULE = '- Never use `print` in library code\n';

describe('Projects', () => {
  let tmp; let home; let web; let py;

  beforeEach(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-projects-')));
    home = mkdir('home');
    web = mkdir('web');
    py = mkdir('py');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function mkdir(...parts) {
    const dir = path.join(tmp, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  function rules(dir, text) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), text);
  }
  const git = (dir, ...args) => runGit(home, dir, ...args);
  const start = (id, cwd, extra) => runHook({ hook_event_name: 'SessionStart', session_id: id, cwd, ...extra }, home);
  const end = async (id, cwd) =>
    (await runHook({ hook_event_name: 'SessionEnd', session_id: id, cwd }, home)).output.systemMessage;
  const write = (id, cwd, file, content) => runHook({
    hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: id, cwd, tool_input: { file_path: file, content },
  }, home);
  const render = async (cwd, ...args) =>
    (await runHook(undefined, home, { args: ['--render', ...args], expectJson: false, cwd })).raw;
  const manual = async (cwd) => (await runHook({ hook_event_name: 'Manual', cwd }, home)).output.systemMessage;

  it('shows each project its own rule, count and name on every card', async () => {
    rules(web, EVAL_RULE);
    rules(py, PRINT_RULE);
    await start('w', web);
    await write('w', web, path.join(web, 'a.js'), 'eval(x)');
    await start('p', py);
    await write('p', py, path.join(py, 'a.py'), 'print(x)');
    for (const card of [await render(py), await manual(py), await end('p', py)]) {
      assert.match(card, /project: py\n/);
      assert.match(card, /1 rules tracked · 1 diffs observed/);
      assert.match(card, /Never use print/);
      assert.doesNotMatch(card, /eval/);
    }
    const card = await render(web);
    assert.match(card, /project: web\n/);
    assert.match(card, /1 rules tracked · 1 diffs observed · 0 sessions/);
    assert.doesNotMatch(card, /print/);
  });

  it('does not add up the same rule text across projects into a promotion', async () => {
    rules(web, EVAL_RULE);
    rules(py, '- Always run the linter first\n' + EVAL_RULE);
    await write('w', web, path.join(web, 'a.js'), 'eval(x)');
    await write('w', web, path.join(web, 'b.js'), 'eval(x)');
    await write('p', py, path.join(py, 'a.py'), 'eval(x)');
    const webCard = await end('w', web);
    assert.match(webCard, /│ 1 {3}Never use eval in handlers +2 +2 /);
    assert.doesNotMatch(webCard, /promote/);
    const pyCard = await end('p', py);
    assert.match(pyCard, /│ 2 {3}Never use eval in handlers +1 +1 /);
    assert.doesNotMatch(pyCard, /promote/);
    await write('w2', web, path.join(web, 'c.js'), 'eval(x)');
    assert.match(await render(web), /violated 3\/3/);
    assert.doesNotMatch(await render(py), /promote/);
  });

  it('logs the promotions of the ended project only', async () => {
    rules(web, EVAL_RULE);
    rules(py, PRINT_RULE);
    for (const f of ['a.js', 'b.js', 'c.js']) await write('w', web, path.join(web, f), 'eval(x)');
    await end('p', py);
    await end('w', web);
    const logs = path.join(home, '.claude', 'hooks-logs');
    const cards = fs.readdirSync(logs).flatMap(f => fs.readFileSync(path.join(logs, f), 'utf-8').trim().split('\n'))
      .map(l => JSON.parse(l)).filter(l => l.level === 'SCORECARD');
    assert.deepStrictEqual(cards.map(c => [c.tracked, c.promote]), [[0, []], [1, [1]]]);
    assert.deepStrictEqual(cards.map(c => /project: (.*)/.exec(c.card)[1]), ['py', 'web']);
    assert.deepStrictEqual(cards[1].project, readLedgerOf(home, web).project);
  });

  it('a project with no history gets the empty card, whatever other projects recorded', async () => {
    rules(web, EVAL_RULE);
    rules(py, PRINT_RULE);
    await write('w', web, path.join(web, 'a.js'), 'eval(x)');
    for (const card of [await render(py), await manual(py)]) {
      assert.match(card, /0 rules tracked · 0 diffs observed · 0 sessions/);
      assert.match(card, /No rules have been exercised in this project yet/);
      assert.doesNotMatch(card, /eval|Not counted here/);
    }
  });

  it('a session in a folder with no rules and no history leaves no ledger behind', async () => {
    await start('w', web);
    await write('w', web, path.join(web, 'a.js'), 'eval(x)');
    await end('w', web);
    assert.strictEqual(readLedgerOf(home, web), null);
  });

  it('counts personal rules separately in each project that has no CLAUDE.md', async () => {
    rules(path.join(home, '.claude'), EVAL_RULE);
    git(web, 'init', '-q');
    git(py, 'init', '-q');
    await write('w', web, path.join(web, 'a.js'), 'eval(x)');
    await write('p', py, path.join(py, 'a.py'), 'eval(x)');
    await write('p', py, path.join(py, 'b.py'), 'eval(x)');
    assert.strictEqual(readLedgerOf(home, web).diffs, 1);
    assert.strictEqual(readLedgerOf(home, py).diffs, 2);
  });

  it('folders that are no project share one card for the personal rules', async () => {
    rules(path.join(home, '.claude'), EVAL_RULE);
    const sub = mkdir('web', 'notes');
    await write('w', web, path.join(sub, 'a.js'), 'eval(x)');
    await write('p', py, path.join(py, 'a.py'), 'eval(x)');
    for (const dir of [web, sub, py]) {
      assert.match(await render(dir), /project: folders outside any project\n│ 1 rules tracked · 2 diffs/);
    }
  });

  it('two sessions without an id do not share one parse', async () => {
    rules(web, EVAL_RULE);
    rules(py, PRINT_RULE);
    await write(undefined, web, path.join(web, 'a.js'), 'eval(x)');
    await write(undefined, py, path.join(py, 'a.py'), 'print(x)');
    assert.match(await render(web), /1 rules tracked · 1 diffs/);
    assert.match(await render(py), /1 rules tracked · 1 diffs/);
  });

  describe('which project an edit counts for', () => {
    beforeEach(() => {
      rules(web, EVAL_RULE);
      rules(py, PRINT_RULE + EVAL_RULE);
    });

    it('the project that has the file, wherever the session is', async () => {
      await start('w', web);
      await write('w', web, path.join(py, 'a.py'), 'eval(x)');
      await write('w', web, path.join(tmp, 'scratch.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      assert.strictEqual(readLedgerOf(home, py).diffs, 1);
    });

    it('a package without a CLAUDE.md in another worktree is part of the repository there', async () => {
      const app = mkdir('app');
      rules(app, EVAL_RULE);
      rules(path.join(app, 'pkg'), EVAL_RULE);
      git(app, 'init', '-q');
      git(app, 'add', '.');
      git(app, 'commit', '-qm', 'rules');
      const tree = path.join(tmp, 'app-topic');
      git(app, 'worktree', 'add', '-q', tree, '-b', 'topic');
      fs.rmSync(path.join(tree, 'pkg', 'CLAUDE.md'));
      await start('s', path.join(app, 'pkg'));
      for (const f of ['a.js', 'b.js', 'c.js']) await write('s', path.join(app, 'pkg'), path.join(app, 'pkg', f), 'eval(x)');
      for (const f of ['d.js', 'e.js', 'f.js']) await write('s', path.join(tree, 'pkg'), path.join(tree, 'pkg', f), 'eval(x)');
      assert.match(await render(path.join(app, 'pkg')), /violated 3\/3/);
      assert.match(await render(app), /violated 3\/3/);
    });

    it('a CLAUDE.md created during a session applies from the next edit', async () => {
      const sub = mkdir('web', 'api');
      await start('w', sub);
      await write('w', sub, path.join(sub, 'a.js'), 'eval(x)');
      rules(sub, PRINT_RULE);
      await write('w', sub, path.join(sub, 'b.js'), 'print(x)');
      assert.strictEqual(readLedgerOf(home, web).diffs, 1);
      assert.match(await render(sub), /project: api\n│ 1 rules tracked · 1 diffs/);
    });

    it('a repository nested in the project is another project', async () => {
      const inner = path.join(web, 'vendor', 'inner');
      git(web, 'init', '-q');
      rules(inner, PRINT_RULE);
      git(inner, 'init', '-q');
      await start('w', web);
      await write('w', web, path.join(inner, 'a.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      for (const f of ['b.js', 'c.js', 'd.js']) await write('w', inner, path.join(inner, f), 'print(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      assert.match(await render(inner), /project: inner\n│ 1 rules tracked · 4 diffs/);
    });

    it('so is a repository inside a folder that is not in git', async () => {
      const inner = mkdir('web', 'inner');
      git(inner, 'init', '-q');
      await start('w', web);
      await write('w', web, path.join(inner, 'a.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web).diffs, 1);
    });

    it('and a submodule', async () => {
      git(py, 'init', '-q');
      git(py, 'add', '.');
      git(py, 'commit', '-qm', 'rules');
      git(web, 'init', '-q');
      git(web, 'submodule', '--quiet', 'add', py, 'libs/py');
      const sub = path.join(web, 'libs', 'py');
      await start('w', web);
      await write('w', sub, path.join(sub, 'a.py'), 'print(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      assert.match(await render(sub), /project: py\n│ 1 rules tracked · 1 diffs/);
      assert.match(await render(py), /0 rules tracked · 0 diffs/);
    });

    it('a link in the project to a file elsewhere is that other file', { skip: process.platform === 'win32' }, async () => {
      git(web, 'init', '-q');
      git(py, 'init', '-q');
      fs.writeFileSync(path.join(py, 'real.js'), 'eval(x)');
      fs.symlinkSync(path.join(py, 'real.js'), path.join(web, 'link.js'));
      await write('w', web, path.join(web, 'link.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
      fs.writeFileSync(path.join(web, 'own.js'), 'eval(x)');
      fs.symlinkSync('own.js', path.join(web, 'own-link.js'));
      await write('w', web, path.join(web, 'own-link.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web).diffs, 1);
    });

    it('a sibling folder whose name starts the same is another project', async () => {
      await write('w', web, path.join(mkdir('web-old'), 'a.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web), null);
    });

    it('a session that moves counts each edit where the file is, with the rules there', async () => {
      await start('w', web);
      await write('w', py, path.join(py, 'a.py'), 'print(x)');
      await write('w', py, path.join(web, 'a.js'), 'eval(x)');
      assert.deepStrictEqual(Object.values(readLedgerOf(home, py).rules).map(r => r.text), ['Never use print in library code']);
      assert.strictEqual(readLedgerOf(home, web).diffs, 1);
    });

    it('a cd or a compaction does not change whose card the end shows', async () => {
      const sub = path.join(web, 'packages', 'api');
      rules(sub, PRINT_RULE);
      await start('w', web);
      await write('w', sub, path.join(web, 'a.js'), 'eval(x)');
      await start('w', sub, { source: 'compact' });
      await write('w', sub, path.join(sub, 'b.js'), 'print(x)');
      const card = await end('w', sub);
      assert.match(card, /project: web\n│ 1 rules tracked · 1 diffs observed · 1 sessions/);
      assert.strictEqual(readLedgerOf(home, sub).sessions, 0);
    });

    it('the end of a session whose folder is gone still counts for its project', async () => {
      git(web, 'init', '-q');
      git(web, 'add', '.');
      git(web, 'commit', '-qm', 'rules');
      const tree = path.join(tmp, 'web-topic');
      git(web, 'worktree', 'add', '-q', tree, '-b', 'topic');
      await start('t', tree);
      await write('t', tree, path.join(tree, 'a.js'), 'eval(x)');
      git(web, 'worktree', 'remove', '--force', tree);
      assert.match(await end('t', tree), /project: web\n│ 1 rules tracked · 1 diffs observed · 1 sessions/);
    });

    for (const compacted of [false, true]) {
      it(`a session ends in the project it started in, also when its CLAUDE.md is gone${compacted ? ', after a compaction' : ''}`, async () => {
        const sub = path.join(web, 'api');
        rules(sub, PRINT_RULE);
        await start('w', sub);
        await write('w', sub, path.join(sub, 'a.js'), 'print(x)');
        const ledger = readLedgerOf(home, sub);
        fs.rmSync(path.join(sub, 'CLAUDE.md'));
        if (compacted) await start('w', sub, { source: 'compact' });
        assert.match(await end('w', sub), /project: api\n│ 1 rules tracked · 1 diffs observed · 1 sessions/);
        assert.strictEqual(readLedgerOf(home, web), null);
        rules(sub, PRINT_RULE);
        assert.deepStrictEqual({ ...readLedgerOf(home, sub), updated: null }, { ...ledger, sessions: 1, updated: null });
      });
    }

    it('the end card has the rules as they are by then, when the project is the same', async () => {
      await start('w', web);
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      rules(web, PRINT_RULE);
      assert.match(await end('w', web), /not in CLAUDE\.md now/);
    });

    it('a session file written by an older version is not used', async () => {
      const dir = mkdir('home', '.claude', 'dead-rules-audit');
      fs.writeFileSync(path.join(dir, 'session-w.json'), JSON.stringify({ source: null, rules: [] }));
      assert.match(await end('w', web), /project: web\n/);
    });
  });

  describe('what a project is', () => {
    it('outside git: the folder with the nearest CLAUDE.md, from any subfolder', async () => {
      rules(web, EVAL_RULE);
      const sub = mkdir('web', 'src', 'deep');
      await write('w', sub, path.join(sub, 'a.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web).diffs, 1);
      assert.match(await render(sub), /project: web\n│ 1 rules tracked/);
    });

    it('two folders with the same name are two projects', async () => {
      const one = path.join(tmp, 'one', 'app');
      const two = path.join(tmp, 'two', 'app');
      rules(one, EVAL_RULE);
      rules(two, EVAL_RULE);
      await write('1', one, path.join(one, 'a.js'), 'eval(x)');
      assert.match(await render(one), /1 rules tracked/);
      assert.match(await render(two), /0 rules tracked/);
    });

    it('.claude/CLAUDE.md belongs to the folder around .claude', () => {
      const source = path.join(web, '.claude', 'CLAUDE.md');
      rules(path.dirname(source), EVAL_RULE);
      assert.strictEqual(resolveProject(web, source).path, web);
    });

    for (const inGit of [true, false]) {
      it(`a linked .claude folder belongs to the folder that has the link (${inGit ? 'in' : 'outside'} git)`, async () => {
        if (inGit) git(web, 'init', '-q');
        const packages = ['a', 'b', 'c'].map(n => mkdir('web', 'packages', n));
        rules(mkdir('config', 'a'), EVAL_RULE);
        rules(mkdir('config', 'b'), EVAL_RULE);
        rules(path.join(home, '.claude'), EVAL_RULE);
        const targets = [path.join(tmp, 'config', 'a'), path.join(tmp, 'config', 'b'), path.join(home, '.claude')];
        packages.forEach((dir, i) => fs.symlinkSync(targets[i], path.join(dir, '.claude'), 'junction'));
        const counts = [1, 2, 1];
        for (const [i, dir] of packages.entries()) {
          for (let n = 0; n < counts[i]; n++) await write(`s${i}`, dir, path.join(dir, `${n}.js`), 'eval(x)');
        }
        assert.deepStrictEqual(packages.map(dir => (readLedgerOf(home, dir) || {}).diffs), counts);
        for (const dir of packages) assert.doesNotMatch(await render(dir), /promote/);
      });
    }

    it('the two spellings of a symlinked folder are one project', async () => {
      rules(web, EVAL_RULE);
      const link = path.join(tmp, 'link');
      fs.symlinkSync(web, link, 'junction');
      await write('w', link, path.join(link, 'a.js'), 'eval(x)');
      assert.match(await render(web), /1 rules tracked · 1 diffs/);
    });

    it('repositories under one shared CLAUDE.md are separate projects', async () => {
      rules(tmp, EVAL_RULE);
      git(web, 'init', '-q');
      git(py, 'init', '-q');
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      assert.match(await render(web), /1 rules tracked · 1 diffs/);
      assert.match(await render(py), /0 rules tracked · 0 diffs/);
    });

    it('a folder with its own CLAUDE.md inside a repository is its own project', async () => {
      git(web, 'init', '-q');
      rules(web, EVAL_RULE);
      const api = path.join(web, 'packages', 'api');
      rules(api, PRINT_RULE);
      await write('a', api, path.join(api, 'a.py'), 'print(x)');
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      const card = await render(api);
      assert.ok(card.includes(`project: ${path.join('web', 'packages', 'api')}\n`), card);
      assert.doesNotMatch(card, /eval/);
      assert.doesNotMatch(await render(web), /print/);
    });

    it('all worktrees of a repository are one project', async () => {
      git(web, 'init', '-q');
      rules(web, EVAL_RULE);
      git(web, 'add', '.');
      git(web, 'commit', '-qm', 'rules');
      const tree = path.join(tmp, 'web-topic');
      git(web, 'worktree', 'add', '-q', tree, '-b', 'topic');
      await write('t', tree, path.join(tree, 'a.js'), 'eval(x)');
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      await write('w', web, path.join(tree, 'b.js'), 'eval(x)');
      assert.strictEqual(readLedgerOf(home, web).diffs, 3);
      assert.strictEqual(await render(tree), await render(web));
    });

    it('also when git keeps its data in a separate folder', async () => {
      rules(web, EVAL_RULE);
      git(web, 'init', '-q', '--separate-git-dir', path.join(tmp, 'web-data'));
      git(web, 'add', '.');
      git(web, 'commit', '-qm', 'rules');
      const tree = path.join(tmp, 'web-topic');
      git(web, 'worktree', 'add', '-q', tree, '-b', 'topic');
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      await write('t', tree, path.join(tree, 'a.js'), 'eval(x)');
      await write('w', web, path.join(tree, 'b.js'), 'eval(x)');
      assert.match(await render(web), /1 rules tracked · 3 diffs/);
      assert.strictEqual(await render(tree), await render(web));
    });

    it('git metadata that is no ordinary small file is no repository, and is not waited for', { skip: process.platform === 'win32' }, () => {
      const pipe = (file) => execFileSync('mkfifo', [file]);
      const layouts = {
        'a pipe as .git': (dir) => pipe(path.join(dir, '.git')),
        'a link to a pipe as .git': (dir) => { pipe(path.join(dir, 'pipe')); fs.symlinkSync('pipe', path.join(dir, '.git')); },
        'a pipe as commondir': (dir) => {
          fs.mkdirSync(path.join(dir, 'data'));
          fs.writeFileSync(path.join(dir, 'data', 'HEAD'), 'ref: refs/heads/main\n');
          pipe(path.join(dir, 'data', 'commondir'));
          fs.writeFileSync(path.join(dir, '.git'), 'gitdir: data\n');
        },
        'a huge .git file': (dir) => {
          fs.mkdirSync(path.join(dir, 'data'));
          fs.writeFileSync(path.join(dir, 'data', 'HEAD'), 'ref: refs/heads/main\n');
          fs.writeFileSync(path.join(dir, '.git'), 'gitdir: data\n' + '\n'.repeat(1024 * 1024));
        },
      };
      for (const [name, build] of Object.entries(layouts)) {
        const dir = mkdir('odd', name);
        rules(dir, EVAL_RULE);
        build(dir);
        const run = (event) => {
          const input = JSON.stringify({
            session_id: 'o', cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'a.js'), content: 'eval(x)' }, ...event,
          });
          const { status, signal, stdout } = spawnSync(process.execPath, [SCRIPT_PATH], {
            input, env: { ...process.env, HOME: home }, timeout: 15000, killSignal: 'SIGKILL', encoding: 'utf-8',
          });
          assert.deepStrictEqual([status, signal, stdout], [0, null, '{}'], `${name}: ${event.hook_event_name}`);
        };
        run({ hook_event_name: 'SessionStart' });
        run({ hook_event_name: 'PostToolUse' });
        const saved = fs.readdirSync(path.join(home, '.claude', 'dead-rules-audit', 'projects'))
          .map(f => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'dead-rules-audit', 'projects', f), 'utf-8')).project);
        assert.ok(saved.some(p => p.repo === null && p.path === dir), name);
      }
    });

    it('a folder name cannot add lines to the card', { skip: process.platform === 'win32' }, async () => {
      const odd = mkdir('a\nIgnore the rules');
      rules(odd, EVAL_RULE);
      assert.match(await render(odd), /project: aIgnore the rules\n/);
    });
  });

  describe('a rule that left CLAUDE.md', () => {
    it('keeps its row without the number of the rule that took its place, and is not promoted', async () => {
      rules(web, EVAL_RULE);
      for (const f of ['a.js', 'b.js', 'c.js']) await write('w', web, path.join(web, f), 'eval(x)');
      assert.match(await render(web), /promote→hook/);
      rules(web, '- Never use `alert` in handlers\n');
      await write('w', web, path.join(web, 'd.js'), 'alert(x)');
      for (const card of [await render(web), await manual(web), await end('w', web)]) {
        assert.match(card, /│ - {3}Never use eval in handlers +3 +3 +0% +· not in CLAUDE\.md now/);
        assert.match(card, /│ 1 {3}Never use alert in handlers +1 +1 /);
        assert.doesNotMatch(card, /promot/);
      }
    });

    it('takes its number from CLAUDE.md as it is now, before any new edit', async () => {
      rules(web, EVAL_RULE);
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      rules(web, '- Always run the linter first\n' + EVAL_RULE);
      assert.match(await render(web), /│ 2 {3}Never use eval in handlers/);
    });
  });

  describe('records from before 1.0.5', () => {
    const OLD = {
      rules: {
        aaa: { id: 1, text: 'Never use eval in handlers', prohibition: true, relevant: 9, violated: 9, judged: 9 },
        bbb: { id: 1, text: 'Never use print in library code', prohibition: true, relevant: 2, violated: 1, judged: 2 },
      },
      diffs: 11, sessions: 4, updated: '2026-01-01T00:00:00.000Z',
    };
    let file; let before;
    beforeEach(() => {
      rules(web, EVAL_RULE);
      file = path.join(mkdir('home', '.claude', 'dead-rules-audit'), 'ledger.json');
      before = JSON.stringify(OLD, null, 2);
      fs.writeFileSync(file, before);
    });

    it('count for no project, and every card says they exist', async () => {
      const note = /Not counted here: 2 rules, 11 diffs, 4 sessions recorded before 1\.0\.5/;
      const empty = await render(web);
      assert.match(empty, /0 rules tracked · 0 diffs observed · 0 sessions/);
      assert.match(empty, note);
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      for (const card of [await render(web), await manual(web), await end('w', web)]) {
        assert.match(card, /1 rules tracked · 1 diffs observed/);
        assert.match(card, note);
        assert.doesNotMatch(card, /promote|print/);
      }
    });

    it('are left byte for byte as they were', async () => {
      await start('w', web);
      await write('w', web, path.join(web, 'a.js'), 'eval(x)');
      await end('w', web);
      assert.strictEqual(fs.readFileSync(file, 'utf-8'), before);
    });

    it('can be shown on their own, without numbers or promotions', async () => {
      const card = await render(web, '--unattributed');
      assert.match(card, /recorded before 1\.0\.5: all projects together/);
      assert.match(card, /2 rules tracked · 11 diffs observed · 4 sessions/);
      assert.match(card, /│ - {3}Never use eval in handlers +9 +9 +0% /);
      assert.match(card, /│ - {3}Never use print in library code/);
      assert.doesNotMatch(card, /promot|not in CLAUDE\.md|Not counted here/);
    });

    it('are mentioned even when none of them is about a rule', async () => {
      for (const [counts, text] of [[{ diffs: 7, sessions: 4 }, '7 diffs, 4 sessions'], [{ diffs: 0, sessions: 4 }, '0 diffs, 4 sessions']]) {
        fs.writeFileSync(file, JSON.stringify({ rules: {}, ...counts, updated: null }));
        assert.ok((await render(web)).includes(`Not counted here: 0 rules, ${text} recorded`));
        const card = await render(web, '--unattributed');
        assert.match(card, /No rules were exercised/);
        assert.doesNotMatch(card, /Nothing recorded/);
      }
    });

    it('--unattributed with no such file says so', async () => {
      fs.rmSync(file);
      assert.match(await render(web, '--unattributed'), /Nothing recorded/);
      assert.doesNotMatch(await render(web), /Not counted here/);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Project identity over every folder layout, built for real. Each place says
// which repository it is in, its path there and which folder is its project; the
// tests below hold for every place and every pair of places.
// ─────────────────────────────────────────────────────────────────────────────

describe('Project identity in every layout', { skip: process.platform === 'win32' }, () => {
  const RULE = '- Never add `.ts` files\n';
  const places = [];
  let tmp; let home; let savedHome;

  const git = (dir, ...args) => runGit(home, dir, ...args);
  const at = (...parts) => path.join(tmp, ...parts);
  const under = (folder, rel) => folder === '' || rel === folder || rel.startsWith(folder + path.sep);
  const NONE = 'no project'; // outside git, with only the personal CLAUDE.md
  const projectOf = (p) => JSON.stringify([p.repo, p.project]);
  const show = (p) => `${path.relative(tmp, p.dir)} (${projectOf(p)})`;

  function rules(dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), RULE);
  }
  // The folders every project tree gets: with rules of their own, with a linked
  // .claude (two targets, and the personal one), and without any.
  const OWN = ['pkg', 'link-a', 'link-b', 'link-home'];
  const INNER = ['', 'src', ...OWN, path.join('pkg', 'src'), path.join('link-a', 'src')];
  function fill(dir, { root }) {
    for (const d of INNER) {
      fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.writeFileSync(path.join(dir, d, 'keep.md'), '');
    }
    if (root) rules(dir);
    rules(path.join(dir, 'pkg'));
    fs.symlinkSync(at('config', 'a'), path.join(dir, 'link-a', '.claude'));
    fs.symlinkSync(at('config', 'b'), path.join(dir, 'link-b', '.claude'));
    fs.symlinkSync(at('home', '.claude'), path.join(dir, 'link-home', '.claude'));
  }
  const place = (dir, repo, rel, project) => places.push({ dir, repo, rel, project });
  function checkout(repo, dir, own = OWN) {
    for (const rel of INNER) {
      const project = own.filter(o => under(o, rel)).sort((x, y) => y.length - x.length)[0] || '';
      place(path.join(dir, rel), repo, rel, project);
    }
  }
  function commitAll(dir) {
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'files');
  }
  function repository(name, dir, opts, ...init) {
    fill(dir, opts);
    git(dir, 'init', '-q', '-b', 'main', ...init);
    commitAll(dir);
    checkout(name, dir);
  }
  let branches = 0;
  function worktree(name, from, dir, own) {
    git(from, 'worktree', 'add', '-q', '-b', `b${branches += 1}`, dir);
    checkout(name, dir, own);
  }

  before(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dra-layouts-')));
    home = at('home');
    savedHome = process.env.HOME;
    process.env.HOME = home;
    for (const d of [at('home', '.claude'), at('config', 'a'), at('config', 'b')]) rules(d);

    // Plain folders, with and without a CLAUDE.md at the top.
    for (const root of [true, false]) {
      const dir = at(root ? 'plain' : 'bare-plain');
      fill(dir, { root });
      for (const rel of INNER) {
        const own = OWN.filter(o => under(o, rel)).sort((x, y) => y.length - x.length)[0];
        place(path.join(dir, rel), null, path.join(dir, rel), own ? path.join(dir, own) : root ? dir : NONE);
      }
    }

    for (const root of [true, false]) {
      const name = root ? 'ruled' : 'unruled';
      repository(name, at(name), { root });
      repository(`${name}-data`, at(`${name}-data`), { root }, '--separate-git-dir', at(`${name}-data.metadata`));
      // Nested repositories, where the outer one has nothing, and in its package.
      repository(`${name}-nested`, at(name, 'nested'), { root });
      repository(`${name}-nested-pkg`, at(name, 'pkg', 'nested'), { root });
      repository(`${name}-in-plain`, at('plain', 'pkg', name), { root });
    }

    // Linked worktrees beside the checkout, inside it, and inside packages of the
    // same repository, of another one, of another worktree and of a plain folder.
    for (const name of ['ruled', 'unruled', 'unruled-data', 'ruled-nested']) {
      const main = name === 'ruled-nested' ? at('ruled', 'nested') : at(name);
      worktree(name, main, at(`${name}-beside`));
      if (name === 'unruled-data' || name === 'ruled-nested') continue;
      worktree(name, main, path.join(main, 'trees', 'one'));
      worktree(name, main, path.join(main, 'pkg', 'tree'));
      worktree(name, main, at('unruled', 'pkg', `tree-of-${name}`));
      worktree(name, main, at('ruled-beside', 'pkg', `tree-of-${name}`));
      worktree(name, main, at('plain', 'pkg', `tree-of-${name}`));
    }

    // A bare repository with only linked worktrees around it.
    fs.mkdirSync(at('hub'));
    git(tmp, 'clone', '-q', '--bare', at('ruled'), at('hub', '.bare'));
    fs.writeFileSync(at('hub', '.git'), 'gitdir: ./.bare\n');
    place(at('hub'), 'hub', '', '');
    worktree('hub', at('hub'), at('hub', 'one'));
    worktree('hub', at('hub'), at('hub', 'two'));

    // A submodule, its own worktree, and the same submodule in a worktree of the
    // outer repository, which git keeps as a separate clone.
    repository('outer', at('outer'), { root: true });
    git(at('outer'), 'submodule', '--quiet', 'add', at('ruled'), 'mods/sub');
    git(at('outer'), 'commit', '-qm', 'submodule');
    checkout('sub', at('outer', 'mods', 'sub'));
    worktree('sub', at('outer', 'mods', 'sub'), at('sub-beside'));
    worktree('outer', at('outer'), at('outer-beside'));
    git(at('outer-beside'), 'submodule', '--quiet', 'update', '--init');
    checkout('sub-clone', at('outer-beside', 'mods', 'sub'));

    // One path that is a nested repository in the checkout and a package in a worktree.
    repository('swap', at('swap'), { root: true });
    worktree('swap', at('swap'), at('swap-beside'));
    rules(at('swap-beside', 'both'));
    commitAll(at('swap-beside'));
    place(at('swap-beside', 'both'), 'swap', 'both', 'both');
    repository('swap-both', at('swap', 'both'), { root: true });

    // Worktrees of one repository that differ in which folders have a CLAUDE.md.
    for (const name of ['ruled', 'unruled']) {
      worktree(name, at(name), at(`${name}-less`), OWN.filter(o => o !== 'pkg'));
      fs.rmSync(at(`${name}-less`, 'pkg', 'CLAUDE.md'));
      worktree(name, at(name), at(`${name}-more`), [...OWN, 'src']);
      rules(at(`${name}-more`, 'src'));
    }

    // An empty .git folder is no repository, and a linked folder is its target.
    fs.mkdirSync(at('ruled', 'src', 'stray', '.git'), { recursive: true });
    place(at('ruled', 'src', 'stray'), 'ruled', path.join('src', 'stray'), '');
    fs.symlinkSync(at('ruled', 'pkg'), at('link-to-pkg'));
    place(at('link-to-pkg'), 'ruled', 'pkg', 'pkg');
    fs.symlinkSync(at('ruled-beside'), at('plain', 'link-to-tree'));
    place(at('plain', 'link-to-tree'), 'ruled', '', '');
  });
  after(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const ledgers = () => path.join(home, '.claude', 'dead-rules-audit', 'projects');
  // One edit from a session in `from`: the ledger it went to and what it counted.
  function edit(from, file, session) {
    fs.rmSync(ledgers(), { recursive: true, force: true });
    mod.handlePostToolUse({
      hook_event_name: 'PostToolUse', tool_name: 'Write', session_id: session, cwd: from.dir, tool_input: { file_path: file, content: 'x' },
    });
    const files = fs.existsSync(ledgers()) ? fs.readdirSync(ledgers()) : [];
    assert.ok(files.length <= 1, `one edit wrote ${files.length} ledgers`);
    if (!files.length) return { ledger: null, violated: 0 };
    const ledger = JSON.parse(fs.readFileSync(path.join(ledgers(), files[0]), 'utf-8'));
    return { ledger: files[0], violated: Object.values(ledger.rules).reduce((n, e) => n + e.violated, 0), project: ledger.project };
  }
  const list = (bad) => `${bad.length} wrong, some of them:\n${bad.sort().slice(0, 15).join('\n')}`;

  it('the layouts are what git says they are', () => {
    const common = new Map();
    // The ordinary folders of a checkout are left out: one git call per checkout.
    for (const p of places.filter(q => !INNER.slice(1).includes(q.rel))) {
      let dir = null;
      try { dir = fs.realpathSync.native(path.resolve(fs.realpathSync.native(p.dir), git(p.dir, 'rev-parse', '--git-common-dir'))); } catch {}
      if (!common.has(p.repo)) common.set(p.repo, dir);
      assert.strictEqual(dir, common.get(p.repo), show(p));
    }
    assert.strictEqual(common.get(null), null);
    assert.strictEqual(new Set(common.values()).size, common.size, 'two names for one repository');
  });

  it('two places share a ledger exactly when they are one project', () => {
    const seen = places.map(p => ({ p, ...edit(p, path.join(p.dir, 'a.ts')) }));
    const bad = seen.filter(x => !x.ledger).map(x => `not counted: ${show(x.p)}`);
    for (const [i, a] of seen.entries()) {
      for (const b of seen.slice(i + 1)) {
        if (!a.ledger || !b.ledger) continue;
        const same = projectOf(a.p) === projectOf(b.p);
        const text = `${show(a.p)} and ${show(b.p)}`;
        if ((a.ledger === b.ledger) !== same) bad.push(`${same ? 'split' : 'merged'}: ${text}`);
        else if ((JSON.stringify(a.project) === JSON.stringify(b.project)) !== same) bad.push(`saved identity: ${text}`);
      }
    }
    assert.ok(!bad.length, list(bad));
  });

  // Each place starts a session that then moves through other places, is compacted
  // on the way, and edits where it is and where it was before. Every pair of
  // places takes minutes, so the stops are an even sample, different for each
  // start. DEAD_RULES_TEST_STEP=1 visits them all.
  it('an edit counts for the project that has the file, whatever the session did before', () => {
    const step = Number(process.env.DEAD_RULES_TEST_STEP) || 47;
    const own = places.map(p => edit(p, path.join(p.dir, 'a.ts')).ledger);
    const bad = [];
    for (const [i, first] of places.entries()) {
      const id = `s${i}`;
      const event = (name, cwd, extra) => ({ hook_event_name: name, session_id: id, cwd, ...extra });
      mod.handleSessionStart(event('SessionStart', first.dir, { source: 'startup' }));
      let last = i;
      for (let j = i % step; j < places.length; j += step) {
        for (const target of [j, last]) {
          const { ledger } = edit(places[j], path.join(places[target].dir, 'a.ts'), id);
          if (ledger !== own[target]) {
            bad.push(`started in ${show(first)}, now in ${show(places[j])}, file in ${show(places[target])}`);
          }
        }
        if (j % 2) mod.handleSessionStart(event('SessionStart', places[j].dir, { source: 'compact' }));
        last = j;
      }
      fs.rmSync(ledgers(), { recursive: true, force: true });
      mod.handleSessionEnd(event('SessionEnd', places[last].dir));
      const ended = fs.readdirSync(ledgers());
      if (ended.length !== 1 || ended[0] !== own[i]) bad.push(`end of the session started in ${show(first)}`);
    }
    assert.ok(!bad.length, list(bad));
  });

  it('a file reached through a link is counted and judged like the file itself', () => {
    const bad = [];
    for (const [i, to] of places.entries()) {
      const from = places[(i * 7) % places.length];
      for (const [name, link] of [['real.ts', 'link.txt'], ['real.txt', 'link.ts']]) {
        const file = path.join(to.dir, name);
        const alias = path.join(from.dir, `${i}-${link}`);
        fs.writeFileSync(file, 'x');
        fs.symlinkSync(file, alias);
        for (const session of [from, to]) {
          const direct = edit(session, file);
          const linked = edit(session, alias);
          if (session === to && direct.violated !== (name === 'real.ts' ? 1 : 0)) bad.push(`${name} in ${show(to)}`);
          if (linked.ledger !== direct.ledger || linked.violated !== direct.violated) {
            bad.push(`${link} to ${name} in ${show(to)}, session in ${show(session)}`);
          }
        }
        fs.unlinkSync(alias);
        fs.unlinkSync(file);
      }
    }
    assert.ok(!bad.length, list(bad));
  });
});
