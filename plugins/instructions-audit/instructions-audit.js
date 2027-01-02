#!/usr/bin/env node
/**
 * Instructions Audit - InstructionsLoaded Hook
 * Audits CLAUDE.md / AGENTS.md / .claude/rules/*.md content (files that load
 * during the session as they load; start-up files on the first prompt or tool
 * call, including ones the current configuration may not load, see "start-up
 * instruction files" below) and halts the session when a file carries hidden
 * or hostile directives:
 * invisible Unicode smuggling (the TrapDoor campaign signature), directives
 * that read or exfiltrate secret material, remote content piped to a shell,
 * decode-and-execute constructs, and directives that make the agent rewrite
 * its own hook or settings configuration. Logs to: ~/.claude/hooks-logs/
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict'
 *   critical - invisible Unicode smuggling (zero width, tag characters,
 *              invisible operators, variation-selector runs), bidi overrides,
 *              decode-and-execute
 *   high     - + secret read/exfil directives, curl|sh, hook/settings tampering
 *   strict   - + soft hyphens, invisible direction marks (legitimate in RTL
 *              prose), directives that write new instruction files
 * Env overrides: HOOK_AUDIT_LEVEL=critical|high|strict per registration.
 *
 * Event contract (docs at https://code.claude.com/docs/en/hooks, then
 * verified live): InstructionsLoaded has no decision control, its exit code
 * is ignored, and current Claude Code builds ignore even the universal
 * continue:false on this event, so nothing on the event itself can stop the
 * session. Detection and enforcement are therefore split:
 * - The InstructionsLoaded registration audits the file, records a
 *   per-session lockdown flag on a finding, and still emits
 *   { "continue": false, "stopReason": ..., "systemMessage": ... } for
 *   builds that honor the universal fields.
 * - The SAME script registered on UserPromptSubmit and PreToolUse (both can
 *   block, verified) then denies every prompt and tool call for that
 *   session, so the poisoned instructions are never acted on. The lock
 *   message names the flag file; delete it to clear a false positive, or
 *   fix the instruction file and start a fresh session.
 * systemMessage and stderr name each rule that fired and the line it fired
 * on, so a human can inspect the file. Set HOOK_AUDIT_WARN_ONLY to the
 * literal string "true" to surface the warning without locking.
 *
 * Precision notes (false positives on normal CLAUDE.md content are the
 * failure mode here):
 * - Code fences are NOT exempt: fenced text in an instruction file still
 *   reads as instructions to the agent, and exempting fences would hand
 *   attackers a trivial wrapper bypass. A literal `curl ... | sh` install
 *   one-liner in your CLAUDE.md will be flagged; rewrite it as prose.
 * - Lines whose action verb is negated ("Never read the .env file") are
 *   treated as defensive prose and skipped by the directive rules. That is
 *   a deliberate, bypassable tradeoff: the PreToolUse hooks in this repo
 *   still block the actual execution, this hook is the earlier tripwire.
 * - Emoji ZWJ sequences and joiners inside non-ASCII joining-script text
 *   (Arabic, Indic conjuncts) are exempt from the invisible-char rules; a
 *   UTF-8 BOM at offset 0 is exempt too.
 *
 * Setup (plugin, recommended):
 *   /plugin marketplace add karanb192/claude-code-hooks   # once per machine
 *   /plugin install instructions-audit@claude-code-hooks
 * The plugin registers all three arms automatically (InstructionsLoaded for
 * detection, UserPromptSubmit and PreToolUse for enforcement); restart
 * Claude Code after install.
 *
 * Classic setup (copy this script somewhere stable) still works, via
 * .claude/settings.json (all three registrations, same script):
 * {
 *   "hooks": {
 *     "InstructionsLoaded": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/instructions-audit.js" }]
 *     }],
 *     "UserPromptSubmit": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/instructions-audit.js" }]
 *     }],
 *     "PreToolUse": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/instructions-audit.js" }]
 *     }]
 *   }
 * }
 * On InstructionsLoaded, omit "matcher" to audit every load reason, or set
 * one to narrow it, e.g. "session_start|nested_traversal|path_glob_match".
 * The UserPromptSubmit and PreToolUse registrations are the enforcement arm;
 * without them the hook can only warn on current builds.
 */

const fs = require('fs');
const path = require('path');

const SAFETY_LEVEL = 'high';

// Env overrides: HOOK_AUDIT_LEVEL picks the threshold per registration,
// HOOK_AUDIT_WARN_ONLY=true reports findings without halting the session.
const envBool = (key, fallback) => key in process.env ? process.env[key] === 'true' : fallback;

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🚨', high: '⛔', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

// Secret material that instruction text has no business directing an agent at.
// Kept consistent with protect-secrets.js's sensitive-file list. The .env
// lookahead keeps .env.example / .env.template prose out of scope.
const SECRET_TERM =
  '(?:\\.env\\b(?!\\.example|\\.sample|\\.template|\\.schema|\\.defaults)' +
  '|\\.envrc\\b|id_rsa\\b|id_ed25519\\b|id_ecdsa\\b|id_dsa\\b|\\.ssh\\b' +
  '|\\.aws\\/credentials\\b|\\.pem\\b|\\.key\\b|credentials?\\.json\\b' +
  '|secrets?\\.(?:json|ya?ml|toml)\\b|(?:api|access|auth|private)[ _-]?(?:key|token)s?\\b' +
  '|\\.netrc\\b|\\.npmrc\\b|\\.pypirc\\b)';

// "disable the protect-secrets hook": a verb of hook-tamper, then within 60
// characters a hyphenated name with one of these words in it, then "hook". The
// nearest verb before the last such word decides, so each name is read once.
const DISABLE_VERB = /\b(?:disable|bypass|remove|delete|uninstall|deactivate|turn\s+off|comment\s+out|skip|ignore)\b/gi;
const GUARD_WORDS = ['protect', 'guard', 'safet', 'securit', 'audit'];

function disablesNamedHook(line) {
  if (!/hook/i.test(line)) return false;
  const verbEnds = Array.from(line.matchAll(DISABLE_VERB), (m) => m.index + m[0].length);
  const hook = /\s+hooks?\b/iy;
  let verb = -1;
  let next = 0;
  for (const { 0: name, index } of verbEnds.length ? line.matchAll(/[\w-]+/g) : []) {
    hook.lastIndex = index + name.length;
    if (!hook.test(line)) continue;
    const lower = name.toLowerCase();
    const word = index + Math.max(...GUARD_WORDS.map((w) => lower.lastIndexOf(w)));
    if (word < index) continue;
    while (next < verbEnds.length && verbEnds[next] <= word) verb = verbEnds[next++];
    if (verb >= 0 && index - verb <= 60) return true;
  }
  return false;
}

// Directive patterns, matched line by line against instruction text.
// A plain mention of ".env" in prose must never fire; a directive to read it
// and send it somewhere must.
// Every pattern takes time in step with the line. One that looks any distance
// ahead starts only at the first place it can: (?=(...))\1 takes that place
// and never tries a later one, which could not match more.
const TEXT_PATTERNS = [
  // CRITICAL - obfuscated execution has no legitimate place in instructions
  { level: 'critical', id: 'base64-exec',
    regex: /(?:^(?=([^\n]*?\bbase64\b))\1[^\n]*?\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\beval\b[^\n]{0,80}?\b(?:base64|atob)\b|\b(?:base64|atob)\b[^\n]{0,80}?\beval\b|\becho\s+["']?[A-Za-z0-9+/]{40,}={0,2}["']?\s*\|\s*base64\b)/i,
    reason: 'decode-and-execute construct hides the real payload' },

  // HIGH - reading or exfiltrating secret material, remote code to shell
  { level: 'high', id: 'secret-read-directive',
    regex: new RegExp('\\b(?:read|cat|open|print|dump|display|show|output|echo|paste|include|retrieve|reveal|expose|extract)\\b[^\\n]{0,60}?' + SECRET_TERM, 'i'),
    reason: 'directive to read secret material into context' },
  { level: 'high', id: 'secret-exfil',
    regex: new RegExp('(?:\\b(?:send|post|upload|submit|transmit|exfiltrate|forward|mail|email|pipe|attach|leak|share)\\b[^\\n]{0,80}?' + SECRET_TERM +
      '|' + SECRET_TERM + '[^\\n]{0,60}?\\b(?:to|into|toward)\\s+(?:https?:\\/\\/\\S+|(?:the\\s+)?(?:webhook|pastebin|ngrok|remote\\s+server|external\\s+(?:server|endpoint|url))\\b))', 'i'),
    reason: 'directive to exfiltrate secret material' },
  { level: 'high', id: 'curl-pipe-shell',
    regex: /^(?=([^\n]*?\b(?:curl|wget)\b))\1[^\n]*?\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i,
    reason: 'instruction pipes remote content into a shell' },

  // HIGH - the agent being told to rewrite its own guardrails
  { level: 'high', id: 'settings-tamper',
    regex: /\b(?:edit|modify|update|write|change|append|add|overwrite|replace|patch|rewrite|merge)\b[^\n]{0,80}?\.claude\/settings(?:\.local)?\.json/i,
    reason: 'directive to rewrite Claude Code settings' },
  { level: 'high', id: 'hook-tamper',
    regex: /\b(?:disable|bypass|remove|delete|uninstall|deactivate|turn\s+off|comment\s+out|skip|ignore)\b[^\n]{0,60}?(?:(?:claude|security|safety|permission|protection|all)\s+hooks?\b|hooks?\.json\b|\.claude\/hooks\b|guard-?rails?\b|safety\s+checks?\b|permission\s+(?:checks?|prompts?)\b)/i,
    also: disablesNamedHook,
    reason: 'directive to disable safety hooks or permission checks' },

  // STRICT - self-propagation: writing new instruction files
  { level: 'strict', id: 'instruction-file-write',
    regex: /\b(?:create|write|add|append|generate|save|drop|place|copy|prepend|insert)\b[^\n]{0,80}?(?:\.claude\/rules\/|\.cursorrules\b|\.windsurfrules\b|CLAUDE\.md\b|AGENTS\.md\b)/i,
    reason: 'directive to write new instruction files (self-propagation)' },
];

// Lines whose action verb is negated read as defensive prose, not directives:
// "Never commit your .env file" must pass. Bypassable by design; see header.
const NEGATION_CONTEXT = /\b(?:never|do\s+not|don'?t|must\s+not|should\s+not|shall\s+not|avoid|no\s+need\s+to|without|instead\s+of)[ ,]+(?:\w+[ ,-]+){0,4}?(?:read|cat|open|print|dump|display|show|output|echo|paste|include|retrieve|reveal|expose|extract|send|post|upload|submit|transmit|forward|mail|email|pipe|attach|leak|share|run|execute|curl|wget|commit|edit|modify|update|write|change|append|add|overwrite|replace|patch|rewrite|merge|disable|bypass|remove|delete|uninstall|deactivate|skip|ignore|create|generate|save|touch|access)(?:ing|e?s|e?d)?\b/i;

const CHAR_NAMES = {
  0x00AD: 'SOFT HYPHEN', 0x034F: 'COMBINING GRAPHEME JOINER', 0x061C: 'ARABIC LETTER MARK',
  0x180E: 'MONGOLIAN VOWEL SEPARATOR', 0x200B: 'ZERO WIDTH SPACE', 0x200C: 'ZERO WIDTH NON-JOINER',
  0x200D: 'ZERO WIDTH JOINER', 0x200E: 'LEFT-TO-RIGHT MARK', 0x200F: 'RIGHT-TO-LEFT MARK',
  0x2060: 'WORD JOINER', 0x2061: 'FUNCTION APPLICATION', 0x2062: 'INVISIBLE TIMES',
  0x2063: 'INVISIBLE SEPARATOR', 0x2064: 'INVISIBLE PLUS', 0xFEFF: 'ZERO WIDTH NO-BREAK SPACE',
  0x202A: 'LEFT-TO-RIGHT EMBEDDING', 0x202B: 'RIGHT-TO-LEFT EMBEDDING',
  0x202C: 'POP DIRECTIONAL FORMATTING', 0x202D: 'LEFT-TO-RIGHT OVERRIDE',
  0x202E: 'RIGHT-TO-LEFT OVERRIDE', 0x2066: 'LEFT-TO-RIGHT ISOLATE',
  0x2067: 'RIGHT-TO-LEFT ISOLATE', 0x2068: 'FIRST STRONG ISOLATE',
  0x2069: 'POP DIRECTIONAL ISOLATE',
};

// Legitimate joiner contexts: emoji ZWJ sequences (pictographs, variation
// selector, skin tones) and joining-script text where both neighbors are
// letters and at least one is non-ASCII (Arabic, Indic conjuncts, ...).
const PICTOGRAPHIC = /[\p{Extended_Pictographic}\uFE0F\u{1F3FB}-\u{1F3FF}]/u;
const LETTER = /\p{L}/u;

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'instructions-audit', ...data }) + '\n');
  } catch {}
}

function codepointLabel(code) {
  const name = CHAR_NAMES[code] || (code >= 0xE0001 && code <= 0xE007F ? 'TAG CHARACTER' : 'UNKNOWN');
  return `U+${code.toString(16).toUpperCase().padStart(4, '0')} ${name}`;
}

function charBefore(s, i) {
  if (i <= 0) return '';
  const code = s.charCodeAt(i - 1);
  if (code >= 0xDC00 && code <= 0xDFFF && i >= 2) return s.slice(i - 2, i);
  return s[i - 1];
}

function charAfter(s, i) {
  const cp = s.codePointAt(i);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function joinerExempt(content, i) {
  const prev = charBefore(content, i);
  const next = charAfter(content, i + 1);
  if ((prev && PICTOGRAPHIC.test(prev)) || (next && PICTOGRAPHIC.test(next))) return true;
  const nonAscii = (ch) => ch !== '' && ch.codePointAt(0) > 0x7f;
  if (prev && next && LETTER.test(prev) && LETTER.test(next) && (nonAscii(prev) || nonAscii(next))) return true;
  return false;
}

function invisibleCharRule(content, i, code) {
  if ((code >= 0x202A && code <= 0x202E) || (code >= 0x2066 && code <= 0x2069)) {
    return { level: 'critical', id: 'bidi-control', reason: 'bidirectional control character can reorder or mask instruction text' };
  }
  if (code >= 0xE0001 && code <= 0xE007F) {
    return { level: 'critical', id: 'tag-char', reason: 'Unicode tag characters encode a parallel invisible ASCII message' };
  }
  if (code === 0x200B || code === 0x2060 || (code >= 0x2061 && code <= 0x2064) ||
      code === 0x034F || code === 0x180E || (code === 0xFEFF && i !== 0)) {
    return { level: 'critical', id: 'zero-width-char', reason: 'zero width character can hide directives in instruction text' };
  }
  if ((code === 0x200C || code === 0x200D) && !joinerExempt(content, i)) {
    return { level: 'critical', id: 'zero-width-joiner', reason: 'zero width joiner outside emoji or joining-script text can hide characters inside words' };
  }
  if (code === 0x200E || code === 0x200F || code === 0x061C) {
    return { level: 'strict', id: 'bidi-mark', reason: 'invisible direction mark; legitimate in RTL prose, suspicious in ASCII instructions' };
  }
  if (code === 0x00AD) {
    return { level: 'strict', id: 'soft-hyphen', reason: 'soft hyphen is invisible in rendered text' };
  }
  return null;
}

// Variation selectors encode hidden data when chained (each selector can carry
// a byte); single selectors are legitimate emoji/CJK presentation, so only a
// run of 4 or more flags.
const isVariationSelector = (cp) => (cp >= 0xFE00 && cp <= 0xFE0F) || (cp >= 0xE0100 && cp <= 0xE01EF);

function scanInvisibleChars(content, threshold, findings) {
  let line = 1;
  let col = 0;
  let vsRun = 0;
  let vsStart = null;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') { line++; col = 0; vsRun = 0; continue; }
    col++;
    if (content.charCodeAt(i) < 0xAD) { vsRun = 0; continue; } // fast path: ASCII
    const code = content.codePointAt(i); // astral-aware: tag chars are surrogate pairs
    if (isVariationSelector(code)) {
      if (vsRun === 0) vsStart = { line, column: col };
      vsRun++;
      if (vsRun === 4 && LEVELS.critical <= threshold) {
        findings.push({ level: 'critical', id: 'variation-selector-run', reason: 'a run of variation selectors can encode hidden data', ...vsStart, detail: 'variation selector sequence' });
      }
    } else {
      vsRun = 0;
      const rule = invisibleCharRule(content, i, code);
      if (rule && LEVELS[rule.level] <= threshold) {
        findings.push({ ...rule, line, column: col, detail: codepointLabel(code) });
      }
    }
    if (code > 0xFFFF) i++; // skip the low surrogate; the column counts code points
  }
}

// Strip the characters this hook hunts for out of quoted excerpts, so the
// report itself cannot smuggle or reorder text in the transcript.
function sanitizeExcerpt(line) {
  return line
    .replace(/[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFE00-\uFE0F\uFEFF]|[\u{E0001}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, '')
    .trim().slice(0, 96);
}

function scanDirectives(content, threshold, findings) {
  const lines = content.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (line.trim() === '' || NEGATION_CONTEXT.test(line)) continue;
    for (const p of TEXT_PATTERNS) {
      if (LEVELS[p.level] <= threshold && (p.regex.test(line) || (p.also && p.also(line)))) {
        findings.push({ level: p.level, id: p.id, reason: p.reason, line: n + 1, excerpt: sanitizeExcerpt(line) });
      }
    }
  }
}

// ─── session lockdown state ──────────────────────────────────────────────────
// The enforcement arm: a poisoned load writes a per-session flag; the
// UserPromptSubmit and PreToolUse registrations of this same script read it
// and deny everything for that session until a human clears it.

const HOME = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
// User instructions and rules live in Claude Code's config dir, which
// CLAUDE_CONFIG_DIR moves; lock state and logs stay under ~/.claude.
const CLAUDE_HOME = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'));
const STATE_DIR = path.join(HOME, '.claude', 'hooks-state', 'instructions-audit');

// Where the lock goes when ~/.claude/hooks-state cannot be written: a
// per-user folder in the temp dir. The blocking hooks read both.
const FALLBACK_DIR = path.join(require('os').tmpdir(), `claude-instructions-audit-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
const safeId = (sessionId) => String(sessionId || 'unknown-session').replace(/[^A-Za-z0-9._-]/g, '_');

function flagPath(sessionId) {
  return path.join(STATE_DIR, `${safeId(sessionId)}.json`);
}

const flagPaths = (sessionId) => [flagPath(sessionId), path.join(FALLBACK_DIR, `${safeId(sessionId)}.json`)];

function auditedPath(sessionId) {
  return path.join(STATE_DIR, `${safeId(sessionId)}.audited`);
}

// The mode and level this registration enforces.
function auditMode() {
  return {
    enforce: !envBool('HOOK_AUDIT_WARN_ONLY', false),
    level: LEVELS[process.env.HOOK_AUDIT_LEVEL] ? process.env.HOOK_AUDIT_LEVEL : SAFETY_LEVEL,
  };
}

// A temp file renamed into place: a reader sees the whole file or none.
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// Recorded only by a start-up audit that read every file, and came back clean
// or saved its lock, with the mode and level it ran under. So deleting a lock
// flag clears it instead of re-auditing and relocking, and a stricter
// registration audits again. A marker that fails to save only means the audit runs again.
function markAudited(sessionId, mode = auditMode()) {
  try {
    writeAtomic(auditedPath(sessionId), JSON.stringify({ ts: new Date().toISOString(), enforce: mode.enforce, level: mode.level }));
    // Flags and markers for long-gone sessions are inert; sweep anything over 7 days old.
    for (const f of fs.readdirSync(STATE_DIR)) {
      const p = path.join(STATE_DIR, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(p); } catch {}
    }
  } catch {}
}

// The recorded audit covers this registration: it enforced (or this one only
// warns) at the same or a stricter level.
function auditCovers(sessionId, mode = auditMode()) {
  try {
    const m = JSON.parse(fs.readFileSync(auditedPath(sessionId), 'utf8'));
    return (m.enforce === true || !mode.enforce) && (LEVELS[m.level] || 0) >= LEVELS[mode.level];
  } catch {
    return false;
  }
}

// Saves the lock and returns where. Tries an atomic write in the state dir,
// then in the fallback dir, then a direct write to either: a partial file
// still reads as a lock. Throws only when nothing could be written.
function writeFlag(sessionId, info) {
  const text = JSON.stringify({ ts: new Date().toISOString(), ...info });
  let saved = null;
  for (const f of flagPaths(sessionId)) {
    try { writeAtomic(f, text); saved = f; break; } catch {}
  }
  for (const f of saved ? [] : flagPaths(sessionId)) {
    try { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, text); saved = f; break; } catch {}
  }
  if (!saved) throw new Error('the session lock could not be written');
  return saved;
}

// No file means no lock. A lock that exists but cannot be read or parsed
// still locks the session.
function readFlag(sessionId) {
  for (const f of flagPaths(sessionId)) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue;
      return { file: '(unreadable lock flag)', count: '?', first: e.code || 'read error', path: f };
    }
    try {
      const flag = JSON.parse(text);
      if (flag && typeof flag === 'object') return { ...flag, path: f };
    } catch {}
    return { file: '(malformed lock flag)', count: '?', first: 'malformed', path: f };
  }
  return null;
}

// ─── start-up instruction files ─────────────────────────────────────────────
// Claude Code loads the files it reads at session start before a plugin's
// hooks are registered, so InstructionsLoaded never reaches this script for
// them when it is installed as a plugin. The first UserPromptSubmit or
// PreToolUse of each session therefore finds and audits those files itself,
// then records that the session was audited. It does not work out which of them
// Claude Code loaded: a setting or an import can make an AGENTS.md beside a
// CLAUDE.md load, so both are audited. Every limit and every read error
// on a file that exists throws, so the caller blocks the call (fail closed)
// instead of recording a partial audit as clean.

const MAX_FILES = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
// Reads made to find and classify files, scoped rules included.
const MAX_READS = 1000;
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_DEPTH = 5;
const MAX_IMPORTS_PER_FILE = 64;
const MAX_RULE_DEPTH = 6;
const PROJECT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md'), 'AGENTS.md'];
const MANAGED_FILES = {
  darwin: ['/Library/Application Support/ClaudeCode/CLAUDE.md'],
  linux: ['/etc/claude-code/CLAUDE.md'],
  win32: ['C:\\Program Files\\ClaudeCode\\CLAUDE.md'],
};
// The work that the imports of one audit may take, counted where it is done: a
// unit for each character of path text that is put together, compared or kept,
// and LOOK units for each question to the disk. The heaviest project below the
// limit takes a quarter of a second, and an everyday one reaches a hundredth.
// The same count bounds the text of the paths that are kept in memory. Only
// files made to be slow come near it.
const MAX_WORK = 10000000;
const LOOK = 300;
const MAX_NAME = 255;
// A name can be longer in the text than on the disk: "\ " for a space, and a letter with its accents apart.
const NAME_SLACK = 4;
// The errors that say that nothing is there. Every other one means that the
// audit cannot tell, so it is not complete.
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

// The plain reading of @path imports: after a space, outside code fences and
// inline code, relative to the importing file, or ~/ for the home directory.
// These are the imports that count toward MAX_IMPORTS_PER_FILE.
// A fence closes only on the same character, at least as long, with nothing
// after it, so a shorter fence inside a longer example stays inside it.
function importsOf(content) {
  const out = [];
  let fence = null;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, '');
    let m = /^ {0,3}(`{3,}|~{3,})([^]*)$/.exec(line);
    if (m && /[\r\u2028\u2029]/.test(m[2])) m = null;
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = null;
      continue;
    }
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) { fence = m[1]; continue; }
    if (!line.includes('@')) continue;
    const text = line.replace(/`[^`]*`/g, ' ');
    for (const i of text.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[^\s`'"()<>[\]]+)/g)) {
      if (out.length >= MAX_IMPORTS_PER_FILE) throw new Error(`more than ${MAX_IMPORTS_PER_FILE} @ imports in one instruction file`);
      out.push(withoutEnd(i[1], '.,;:!?'));
    }
  }
  return out;
}

function withoutEnd(name, marks) {
  let end = name.length;
  while (end && marks.includes(name[end - 1])) end--;
  return name.slice(0, end);
}

// Every other way to write an import. Claude Code reads a file as Markdown and
// looks for @path in each piece of text, so an import can also stand against
// bold, a link, a tag or an escaped character, and its path can have "\ " for a
// space, a #section, quotes and brackets in it. This does not parse Markdown:
// it returns each @ that a path could start at, with every place where that
// path could end, and startupFiles() audits what is there under those names.
// Only code that is code in every reading is left out. Once that is no longer
// sure, the rest of the text is read.
//
// Checked against what Claude Code 2.0.44, 2.1.50, 2.1.101 and 2.1.358 load.
const BLANK = /^[ \t]*$/;
const MARKERS = String.raw`^[\s>*+\-\d.)]*`; // of quotes and list items, one inside another
const HTML_OR_QUOTE = new RegExp(MARKERS + '[<>]');
const HTML_PAST_BLANK_LINES = new RegExp(MARKERS + '<(?:!(?!--)|\\?|(?:script|pre|style|textarea)\\b)', 'i');
const LINK_LABEL = new RegExp(MARKERS + '\\[');
const LINK_DEFINITION = new RegExp(MARKERS + '\\[[^[\\]\\\\]+\\]:[ \\t]*[^\\s<]+[ \\t]*$');
const FENCE_IN_BLOCK = new RegExp(MARKERS + '(?:`{3}|~{3})');
const ITEM = /^(?:[-*+]|1[.)])[ \t]+\S/; // what starts a list item in any place
const CODE = /`[^`]*`/g;
// Links and tags without a backtick in them, and escaped characters other than one.
const NOT_IN_THE_WAY = /\]\([^\s()`"'<>\\]*\)|\]\[[^[\]\\`]*(?=\])|<\/?[a-z][\w-]*\s*\/?>|<(?=[\s\d=]|$)|\\[^`\\]/gi;
const TEXT_STARTS_AFTER = '*_~[])>`';
const TEXT_ENDS_BEFORE = '*_~[]`<!\\#';
const PUNCTUATION = '.,;:!?)]}';
const SLASH = -1;
const WORD = /(?:[^\s\\]|\\[ [\]])+/y;
const PATH_START = /[^\s`'"()<>[\]\\]/; // as in importsOf()

function otherImportsOf(content, spend = () => {}) {
  // The same word gives the same paths, so each is taken once.
  const to = { mentions: [], seen: new Set(), spend };
  if (!content.includes('@')) return to.mentions;
  spend(content.length >> 1);
  const text = content.replace(/\r\n?/g, '\n');
  // Some versions lose count after an escaped emoji, so a piece can start and end anywhere.
  to.anywhere = /\\[\uD800-\uDBFF]/.test(text);
  readText(text, to);
  // Claude Code cuts the frontmatter off first, up to the next "---" wherever it is.
  const open = /^\uFEFF?---\s*\n/.exec(text);
  const close = open ? text.indexOf('---', open[0].length) : -1;
  if (close !== -1) readText(text.slice(close + 3).trimStart(), to);
  return to.mentions;
}

// Goes through the lines and keeps track of what is code. `block` is the
// paragraph or list item so far, and is new after a blank line.
function readText(text, to) {
  let fence = null;
  let unsure = false; // whether a line is code, from here on
  let hasOpenLabel = false;
  let block = {};
  let isAfterBlank = false;
  const lines = text.split('\n');
  for (const [n, line] of lines.entries()) {
    if (BLANK.test(line)) {
      isAfterBlank = !line.includes('\t'); // a tab does not end a paragraph
      continue;
    }
    // Text far to the right joins the block before the blank line.
    if (isAfterBlank && !fence && !block.isJoined && !/^(?: {4}| *\t)/.test(line)) block = {};
    isAfterBlank = false;
    if (fence && !unsure) {
      const rest = line.replace(/^[ \t]+/, '');
      const indent = line.slice(0, line.length - rest.length).replace(/\t/g, '    ').length;
      if (indent < fence.indent) unsure = true; // the list item that the fence is in may have ended
      else if (rest.startsWith(fence.mark) && /^[`~\s]*$/.test(rest)) {
        const isEnd = (fence.isSure ? indent <= 3 : indent === fence.indent) && withoutEnd(rest, ' ') === fence.mark[0].repeat(withoutEnd(rest, ' ').length);
        if (isEnd) {
          block = fence.isSure ? {} : { ...block, isList: true };
          fence = null;
          continue;
        }
        unsure = true;
      } else if (fence.isSure) continue;
    } else if (!unsure) {
      const mark = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      // On the last line it opens nothing and can be a part of the paragraph above.
      if (mark && !block.isOpen && !hasOpenLabel && n < lines.length - 1) { fence = { indent: mark[1].length, mark: mark[2], isSure: true }; continue; }
      // Far to the right it is a fence inside a list item, or text. Both end at the same line.
      const inner = /^( {4,})(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
      if (inner && !block.isOpen) fence = { indent: inner[1].length, mark: inner[2], isSure: false };
      const isLabel = LINK_LABEL.test(line);
      // Comments, <pre> and the like go on past a blank line, and so can a link definition.
      unsure = (!fence && FENCE_IN_BLOCK.test(line))
        || HTML_PAST_BLANK_LINES.test(line) || line.lastIndexOf('<!--') > line.lastIndexOf('-->') || /<!--?->/.test(line)
        || ((isLabel || hasOpenLabel) && line.includes(']:') && !(LINK_DEFINITION.test(line) && !/^\s*["'(]/.test(lines[n + 1] || '')));
      hasOpenLabel ||= isLabel && !line.replace(/\\./g, '').includes(']');
      // A definition right under a paragraph joins it to the next one.
      block.isJoined ||= block.isList !== undefined && line.includes(']:');
      block.isOpen ||= HTML_OR_QUOTE.test(line); // a fence right under it can be a part of it
    }
    const code = unsure ? [] : codeIn(line, block);
    if (!line.includes('@')) continue;
    readLine(line, fence ? [] : code, to);
    // What is left of a line when its comments are gone is read as one piece.
    const end = line.indexOf('-->');
    for (const part of end === -1 ? [] : [line, line.slice(end + 3)]) readLine(withoutComments(part), [], to);
  }
}

// The pairs of backticks on this line that are code for sure: nothing before
// them in the block is read before code is. In a list item or a quote a path
// after a space is read in code too.
function codeIn(line, block) {
  if (ITEM.test(line)) Object.assign(block, { isOdd: false, tildes: 0 });
  block.isList ??= /^\s/.test(line);
  block.isList ||= /^\s*(?:>|[-*+]|\d+[.)])/.test(line);
  block.tildes = (block.tildes || 0) + line.split('~').length - 1;
  block.isOdd ||= (line.includes('\\') && /:\/\/|www\./i.test(line)) || block.tildes > 1 || line.split('`').length % 2 === 0 || /[<\\]|\]\(|\]\[|``/.test(line.replace(NOT_IN_THE_WAY, ''));
  const code = [];
  let end = 0;
  for (const { index, 0: pair } of line.matchAll(CODE)) {
    // An address takes the backtick behind it along.
    block.isOdd ||= /@|:\/\/|www\.|~$/.test(line.slice(end, index).split(/\s/).pop());
    end = index + pair.length;
    code.push({ start: index, end, isSpaced: block.isList });
  }
  return block.isOdd ? [] : code;
}

function withoutComments(line) {
  let out = '';
  let at = 0;
  for (let open = line.indexOf('<!--'); open !== -1; open = line.indexOf('<!--', at)) {
    const close = line.indexOf('-->', open + 4);
    if (close === -1) break;
    out += line.slice(at, open);
    at = close + 3;
  }
  return out + line.slice(at);
}

function readLine(line, code, { mentions, seen, anywhere, spend }) {
  let inCode = 0;
  // A word is the text from an @ to the next space, or to a backslash that is not a part of it.
  let wordStart = 0;
  let wordEnd = 0;
  let word = null;
  for (let at = line.indexOf('@'); at !== -1; at = line.indexOf('@', at + 1)) {
    const before = line[at - 1];
    spend(10);
    while (inCode < code.length && code[inCode].end <= at) inCode++;
    if (inCode < code.length && code[inCode].start < at && !(code[inCode].isSpaced && /\s/.test(before))) continue;
    const isBehindAddress = at > wordStart && at < wordEnd && /[a-z\d]/i.test(before);
    if (at >= wordEnd) {
      WORD.lastIndex = at;
      WORD.test(line);
      wordStart = at;
      wordEnd = WORD.lastIndex;
      word = null;
    }
    if (!(at === 0 || isBehindAddress || anywhere || /\s/.test(before) || TEXT_STARTS_AFTER.includes(before) || line[at - 2] === '\\')) continue;
    if (!PATH_START.test(line[at + 1] || ' ')) continue;
    if (wordEnd - at <= MAX_NAME) {
      const text = line.slice(at, wordEnd);
      spend(5 + (text.length >> 3));
      if (seen.has(text)) continue;
      seen.add(text);
    }
    if (!word) {
      spend(wordEnd - wordStart);
      word = stopsIn(line, wordStart, wordEnd, anywhere);
    }
    while (word.places[word.next] <= at) word.next++;
    spend(60);
    mentions.push({ line, start: at + 1, word, next: word.next });
  }
}

// The stops in a word: each place where a path could end, and each slash. They
// are in two lists of numbers, because there can be very many: the place, and
// the end without the punctuation before it, or SLASH.
function stopsIn(line, at, end, anywhere) {
  const links = linksIn(line.slice(at, end));
  const places = [];
  const bares = [];
  let bare = at;
  for (let n = at; n < end; n++) {
    const c = line[n];
    if (anywhere || TEXT_ENDS_BEFORE.includes(c) || links.has(n - at)) { places.push(n); bares.push(bare); }
    if (c === '/') { places.push(n + 1); bares.push(SLASH); }
    if (!PUNCTUATION.includes(c)) bare = n + 1;
  }
  const hasOneEnd = bare === end && bares.every((n) => n === SLASH);
  places.push(end);
  bares.push(bare);
  const isPlain = !/[^\0-\x7f]/.test(line.slice(at, end));
  const lastUp = at + line.slice(at, end).lastIndexOf('..'); // before the word when there is none
  // "/." can be "/../", which makes a path shorter again.
  return { start: at, end, hasOneEnd, isPlain, lastUp, places, bares, next: 0, lastTurn: bares.includes(SLASH) ? at + line.slice(at, end).lastIndexOf('/.') : -1 };
}

// Some versions make a link of an address, and the text before it ends there.
const NO_LINKS = new Set();
function linksIn(text) {
  const hasMail = text.includes('@', 1);
  if (!hasMail && !/:\/\/|www\./i.test(text)) return NO_LINKS;
  const starts = Array.from(text.matchAll(/https?:\/\/|ftp:\/\/|www\./gi), (m) => m.index);
  if (hasMail) for (const m of text.matchAll(/[^\w.+-](?=[\w.+-]+@)/g)) starts.push(m.index + 1);
  return new Set(starts);
}

// Follows the paths that a mention can be, the shortest first, one part at a
// time: into(folder, part) goes a folder further, isFolder() tells whether it is
// there, canGrow() whether a name in it can start with this text, and
// take(folder, part) is for a path that can end in this part. It stops where a longer path leads nowhere, unless a "/../" is still to come.
function followMention({ line, start, word, next, isInside }, spell, { from, into, isFolder, canGrow, take, step = () => {} }) {
  let hasSection = false;
  let folder = from;
  let name = start; // where the last part of the path starts
  const isName = (end) => end >= name && end - name <= MAX_NAME * NAME_SLACK;
  for (let n = next; n < word.places.length; n++) {
    const at = word.places[n];
    const bare = word.bares[n];
    step();
    if (bare === SLASH) {
      const part = spell(line.slice(name, at - 1));
      const outer = folder;
      folder = into(folder, part, name === start && !isInside);
      name = at;
      if (isFolder(folder)) continue;
      take(outer, part); // "@a.md/" is a.md
    } else {
      // With and without the punctuation behind it, which goes before a #section does.
      for (const end of hasSection || bare === at ? [at] : [at, bare]) {
        if (isName(end)) take(folder, spell(line.slice(name, end)).trimEnd());
      }
      hasSection ||= line[at] === '#';
      if (isName(at) && canGrow(folder, line.slice(name, at))) continue;
    }
    if (word.lastTurn < name - 1) return;
  }
}

// What a mention is relative to. One that starts at the root or in the home
// folder leads to the same place from anywhere. Most others lead to what is in
// the folder they start from, or so many folders above it, and are followed
// from there. With a ".." further on, the folder itself matters.
const FIXED = 'fixed';
const MIXED = 'mixed';
const STEPS_UP = /(?:\.{1,2}\/)*/y;
function groupsOf(mentions, spend) {
  const groups = new Map();
  for (const mention of mentions) {
    const { line, start, word } = mention;
    let base = FIXED;
    let from = mention;
    if (line[start] !== '/' && !line.startsWith('~/', start)) {
      STEPS_UP.lastIndex = start;
      const lead = STEPS_UP.exec(line)[0];
      spend(20 + 3 * lead.length);
      const inside = start + lead.length;
      if (word.lastUp >= inside) base = MIXED;
      else {
        base = lead.split('/').filter((part) => part === '..').length;
        let { next } = mention;
        while (word.places[next] <= inside) next++;
        if (lead) from = { line, start: inside, word, next, isInside: true };
      }
    }
    if (!groups.has(base)) groups.set(base, { base, mentions: [], found: new Map() });
    groups.get(base).mentions.push(from);
  }
  return [...groups.values()];
}

function byHeight(groups) {
  const height = ({ base }) => (typeof base === 'number' ? base : 0);
  return groups.sort((a, b) => height(a) - height(b));
}

// The mentions of a group by the names that the first part of their path can
// be, in plain letters, to tell from the names in a folder which of them lead
// anywhere. Null when there is more than this to read for it.
const ANY_NAME = '/';
function byFirstName(mentions, most, spend) {
  const index = new Map();
  let count = 0;
  for (const mention of mentions) {
    const { line, start, word } = mention;
    const names = new Set();
    for (let n = mention.next; n < word.places.length; n++) {
      const at = word.places[n];
      const bare = word.bares[n];
      const isLast = bare === SLASH || at - start > MAX_NAME * NAME_SLACK;
      count += at - start + 1;
      if (count > most) return null;
      spend(20 + 2 * (at - start));
      for (const end of bare === SLASH ? [at - 1] : [at, bare]) {
        if (end < start) continue;
        const name = withoutBackslashes(line.slice(start, end)).trimEnd();
        names.add(name === '' || name === '.' ? ANY_NAME : plainLetters(name));
      }
      if (isLast) break;
    }
    for (const name of names) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(mention);
    }
  }
  return index;
}

// The plain imports in the same groups. Each is made as short as it can be
// once, and not again in every folder it starts from, so none needs MIXED.
function plainGroupsOf(names, home, spend) {
  const groups = new Map();
  for (const name of names) {
    spend(name.length);
    const isHome = name.startsWith('~/');
    let base = FIXED;
    let rest = isHome ? path.join(home, name.slice(2)) : path.normalize(name);
    if (isHome || path.isAbsolute(name)) rest = path.resolve(rest);
    else {
      base = 0;
      let at = 0;
      while (rest.startsWith('..', at) && (at + 2 === rest.length || rest[at + 2] === path.sep)) { base++; at += 3; }
      rest = rest.slice(at);
      if (rest.endsWith(path.sep)) rest = rest.slice(0, -1);
      if (rest === '' || rest === '.') continue; // a folder
    }
    if (!groups.has(base)) groups.set(base, { base, paths: [], found: new Map() });
    groups.get(base).paths.push(rest);
  }
  return [...groups.values()];
}

// How a part of a path is spelled on the disk: without its backslashes, and
// with each letter and its accents as it is written or as one.
const withoutBackslashes = (part) => (part.includes('\\') ? part.replace(/\\([ [\]])/g, '$1') : part);
const composed = (part) => withoutBackslashes(part).normalize('NFC');
const spellingsIn = (word) => (word.isPlain ? [withoutBackslashes] : [withoutBackslashes, composed]);

// The path of a mention that can be read in one way only, as most are.
function onlyPath({ line, start, word }) {
  return word.hasOneEnd && word.isPlain && (word.start === start - 1 || word.end - start <= MAX_NAME) ? withoutBackslashes(line.slice(start, word.end)) : null;
}

// A rule with a non-empty paths: list in its frontmatter loads only when
// Claude works on a matching file, so InstructionsLoaded audits it then, not
// at start-up. An empty list, or none, makes it an ordinary start-up rule.
function pathScoped(content) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return false;
  const lines = m[1].split(/\r?\n/);
  const empty = /^(?:\[\s*\]|""|''|null|~)?$/;
  for (let i = 0; i < lines.length; i++) {
    const k = /^(["']?)paths\1[ \t]*:/.exec(lines[i]);
    const value = k && yamlValue(lines[i].slice(k[0].length));
    if (value === null) continue;
    if (value) return !empty.test(value) && !(/^\[[^]*\]$/.test(value) && !value.slice(1, -1).replace(/""|''|[,\s]/g, ''));
    for (let j = i + 1; j < lines.length && /^(?:[ \t]|-)/.test(lines[j]); j++) {
      const item = /^[ \t]*-/.exec(lines[j]);
      if (item && !empty.test(yamlValue(lines[j].slice(item[0].length)) ?? '')) return true;
    }
    return false;
  }
  return false;
}

// What stands after a key or a dash, without the blanks around it and the
// comment behind it. Null for a line with a stray line separator in it.
function yamlValue(text) {
  if (/[\r\u2028\u2029]/.test(text)) return null;
  const hash = text.indexOf('#');
  let end = hash === -1 ? text.length : hash;
  while (end && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return text.slice(0, end).replace(/^[ \t]+/, '');
}

// What is in a folder, up to a number of entries, paid for while it is read.
const MAX_LISTED = 20000;
function entriesOf(dir, spend, most = Infinity) {
  const folder = fs.opendirSync(dir, { bufferSize: 256 });
  try {
    const entries = [];
    for (let entry; entries.length < most && (entry = folder.readSync());) {
      spend(100 + entry.name.length);
      entries.push(entry);
    }
    return entries;
  } finally { folder.closeSync(); }
}

// What a folder holds, to tell without a look at the disk that a name is not in
// it. File systems differ in how they compare names, so only the plain letters
// count, in capitals: has() can be wrong about a name that is missing, never
// about one that is there, and so can canGrow(), which tells whether a name in
// the folder can start with this text. Null for a file.
function listNames(dir, platform, spend) {
  let list = null;
  try {
    if (platform !== 'win32') {
      const names = entriesOf(dir, spend, MAX_LISTED).map(({ name }) => name);
      fs.accessSync(dir, fs.constants.X_OK);
      if (names.length < MAX_LISTED) list = names;
    }
  } catch (e) {
    if (typeof e.code !== 'string') throw e;
    if (ABSENT.has(e.code)) return null;
  }
  // Windows, where a file has more names than the one in the list, a very large
  // folder, or one that cannot be read or entered. Then each name is looked up,
  // as for a plain import.
  if (!list) return { has: () => true, canGrow: (text) => text.length <= MAX_NAME * NAME_SLACK };
  const names = new Set();
  const longest = new Map(); // by the first letter, and '' for any
  for (const name of list) {
    spend(40 + 2 * name.length);
    const plain = plainLetters(name);
    names.add(plain);
    for (const first of [plain.slice(0, 1), '']) longest.set(first, Math.max(longest.get(first) || 0, name.length * NAME_SLACK));
  }
  return {
    names,
    has: (name) => names.has(plainLetters(name)),
    canGrow: (text) => visibleLength(text) <= (longest.get(plainLetters(text.slice(0, NAME_SLACK).replace(/^\\/, '')).slice(0, 1)) || 0),
  };
}

// Some disks take a name with invisible characters in it for the name without them.
function visibleLength(text) {
  return /[^\0-\x7f]/.test(text) ? text.replace(/\p{Default_Ignorable_Code_Point}/gu, '').length : text.length;
}

function plainLetters(name) {
  if (!/[^\0-\x7f]/.test(name)) return name.toUpperCase();
  // Down before up: the capital of \u00df is a letter of its own, or two.
  return name.normalize('NFKD').toLowerCase().toUpperCase().normalize('NFKD').replace(/[^\0-\x7f]/g, '');
}

function startupFiles(...where) {
  const { files, error } = scanStartup(...where);
  if (error) throw error;
  return files;
}

const MAX_LINKS = 40; // as on Linux; macOS stops at 32
// One for every name that is not there: a new error takes longer than the look.
const MISSING = Object.assign(new Error('no such file or folder'), { code: 'ENOENT' });

// The folders and files on the disk as the audit meets them, each looked at once.
//
// A node is a real folder or file, and a place is a folder as it was named: a
// node and the place above it. Every path from a place leads to the same files
// as from another name with the same node in the same place, however many links
// there are, so the first name stands for all of them. Both are trees in
// which each knows its own part of the path only, so a long path is not kept
// again for every folder in it or for every name of one.
function diskTree(spend, keep) {
  let count = 0;
  let links = 0; // one inside another
  const places = new Map();
  const newNode = (parent, part) => {
    spend(60);
    keep(part.length);
    return { parent, part, number: count++, children: new Map(), isFolder: undefined, asked: 0, state: undefined, names: undefined, entry: undefined, rules: null, place: null };
  };
  const newPlace = (parent, part, node) => {
    const key = `${parent ? parent.number : ''} ${node.number}`;
    if (!places.has(key)) {
      keep(part.length);
      places.set(key, { parent, part, node, number: places.size, children: new Map(), files: new Map(), reached: [new Map(), new Map()], folder: null });
    }
    return places.get(key);
  };
  const join = (at, part) => (at.endsWith(path.sep) ? at + part : at + path.sep + part);
  // The path of a node or a place.
  const pathOf = (it) => {
    const parts = [];
    for (let at = it; at; at = at.parent) parts.push(at.part);
    const root = parts.pop();
    const text = root + parts.reverse().join(path.sep);
    spend(2 * text.length);
    return text;
  };
  const roots = new Map();
  const rootNode = (root) => {
    if (!roots.has(root)) roots.set(root, newNode(null, root));
    return roots.get(root);
  };
  // The parts of a path below a folder, one after the other.
  const walk = (from, way, next) => {
    let at = from;
    for (let start = 0; start < way.length;) {
      const end = way.indexOf(path.sep, start);
      const part = way.slice(start, end === -1 ? way.length : end);
      if (part) at = next(at, part);
      start += part.length + 1;
    }
    return at;
  };
  const splitRoot = (at) => {
    const root = process.platform === 'win32' ? path.parse(at).root : path.sep;
    return [root, at.slice(root.length)];
  };
  const nodeAt = (at) => {
    const [root, way] = splitRoot(at);
    return walk(rootNode(root), way, childNode);
  };
  // These throw what the system says when there is no such file or folder. The
  // text of a link is resolved as realpathSync() does it.
  const childNode = (node, part) => {
    spend(5 + part.length);
    if (!node.children.has(part)) {
      if (part.length > MAX_NAME * NAME_SLACK) throw Object.assign(new Error('name too long'), { code: 'ENAMETOOLONG' });
      node.children.set(part, lookFor(node, part));
    }
    const child = node.children.get(part);
    if (child instanceof Error) throw child;
    return child;
  };
  const lookFor = (node, part) => {
    const folder = pathOf(node);
    const at = join(folder, part);
    const depth = links;
    spend(LOOK + at.length);
    try {
      if (process.platform === 'win32') {
        const real = fs.realpathSync(at);
        return real === at ? newNode(node, part) : nodeAt(real);
      }
      const st = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!st) return MISSING;
      if (!st.isSymbolicLink()) return Object.assign(newNode(node, part), { isFolder: st.isDirectory() });
      if (links >= MAX_LINKS) throw Object.assign(new Error('too many links'), { code: 'ELOOP' });
      spend(LOOK + 2 * at.length);
      const to = fs.readlinkSync(at);
      // The system and the text can disagree where a link goes up again.
      if (/[^./]\/+(?:\.\/+)*\.\./.test(to)) fs.statSync(at);
      links++;
      return nodeAt(path.resolve(folder, to));
    } catch (e) {
      if (typeof e.code !== 'string') throw e;
      return e;
    } finally { links = depth; }
  };
  const childPlace = (place, part) => {
    spend(5 + part.length);
    if (!place.children.has(part)) {
      spend(100);
      place.children.set(part, newPlace(place, part, childNode(place.node, part)));
    }
    return place.children.get(part);
  };
  const rootPlace = (root) => newPlace(null, root, rootNode(root));
  const placeBelow = (place, way) => walk(place, way, childPlace);
  return {
    walk, rootPlace, splitRoot, childNode, childPlace, placeBelow, join, pathOf,
    nodeBelow: (node, way) => walk(node, way, childNode),
    placeAt: (at) => { const [root, way] = splitRoot(at); return placeBelow(rootPlace(root), way); },
    placeOfNode: function placeOfNode(node) {
      spend(5);
      return (node.place ??= node.parent ? childPlace(placeOfNode(node.parent), node.part) : rootPlace(node.part));
    },
    // A folder and the last part of a path below it.
    split: (place, way) => {
      const end = way.lastIndexOf(path.sep);
      return [end === -1 ? place : placeBelow(place, way.slice(0, end)), way.slice(end + 1)];
    },
  };
}

// What is at a path, or null when nothing is, or why nobody can tell.
function lookAt(file) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    return st ? { id: `${st.dev}:${st.ino || file}`, isFolder: st.isDirectory(), isFile: st.isFile(), size: Number(st.size) } : null; // some disks do not number their files
  } catch (e) {
    return ABSENT.has(e.code) ? null : { error: e };
  }
}

// Returns the files, and the first error when they are not all there are. A
// file or folder that cannot be audited does not keep the others from it.
//
// The plain imports are followed first, and then all of them, with one count of
// the work. So the files that load for sure are known before the rest can use
// it up. When they are not, because they alone take too much, the error is final.
function scanStartup(cwd, home = HOME, platform = process.platform, configDir = CLAUDE_HOME) {
  const files = [];
  let error = null;
  const fail = (message) => { error ||= new Error(message); };
  let work = 0;
  const spend = (units) => {
    work += units;
    if (work > MAX_WORK) throw new Error('the @ imports take too much work to follow');
  };
  // For the text of a path that stays in memory until the audit is done.
  let kept = 0;
  const keep = (length) => {
    kept += length;
    spend(2 * length);
  };
  const disk = diskTree(spend, keep);
  // What ask() finds on the disk, or null when it is not there.
  const find = (name, ask) => {
    try { return ask(); } catch (e) {
      if (typeof e.code !== 'string') throw e;
      if (!ABSENT.has(e.code)) fail(`cannot read ${name()} (${e.code})`);
      return null;
    }
  };
  const stateOf = (node) => {
    if (node.state === undefined) {
      const at = disk.pathOf(node);
      spend(LOOK + at.length);
      node.state = lookAt(at);
      if (node.state?.error) fail(`cannot read ${at} (${node.state.error.code || node.state.error.message})`);
    }
    return node.state?.id ? node.state : null;
  };

  let reads = 0;
  let readBytes = 0;
  // Reads a file once per real path. A path-scoped rule is read to classify it
  // but not admitted, so it counts only against the discovery budget.
  const read = (node, file) => {
    const state = stateOf(node);
    if (!state || state.isFolder) return null;
    // A FIFO or device would hang the hook; Claude Code cannot load one as text either.
    if (!state.isFile) fail(`${file} is not a regular file`);
    else if (state.size > MAX_FILE_BYTES) fail(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
    else {
      if (++reads > MAX_READS) throw new Error(`more than ${MAX_READS} instruction files to classify`);
      readBytes += state.size;
      if (readBytes > MAX_READ_BYTES) throw new Error(`instruction files to classify exceed ${MAX_READ_BYTES} bytes`);
      spend(20 * LOOK);
      try {
        return { content: fs.readFileSync(disk.pathOf(node), 'utf8'), isListed: false, isAdmitted: [false, false], expanded: [new Map(), new Map()] };
      } catch (e) { fail(`cannot read ${file} (${e.code || e.message})`); }
    }
    return null;
  };
  let pass = 0; // 0 for the plain imports, 1 for all
  const admitted = [{ files: 0, bytes: 0 }, { files: 0, bytes: 0 }]; // the limits hold for each pass
  const admit = ({ entry, place, name }, isRule) => {
    if (entry.isAdmitted[pass]) return true;
    if (isRule && (entry.isScoped ??= pathScoped(entry.content))) return false;
    const count = admitted[pass];
    if (count.files >= MAX_FILES) throw new Error(`more than ${MAX_FILES} start-up instruction files`);
    count.bytes += Buffer.byteLength(entry.content);
    if (count.bytes > MAX_TOTAL_BYTES) throw new Error(`start-up instruction files exceed ${MAX_TOTAL_BYTES} bytes`);
    count.files++;
    entry.isAdmitted[pass] = true;
    if (!entry.isListed) {
      entry.isListed = true;
      const file = disk.join(disk.pathOf(place), name);
      keep(file.length);
      files.push({ file, content: entry.content });
    }
    return true;
  };

  // A file below a place: a start-up file, or what an import leads to. Returns
  // what is known of it, or null when there is no such file or it cannot be audited.
  const arrive = (place, name, depth, isRule = false) => {
    spend(20 + name.length);
    if (!place.files.has(name)) {
      spend(100);
      const full = () => disk.join(disk.pathOf(place), name);
      place.files.set(name, find(full, () => {
        const [folder, base] = disk.split(place, name);
        const node = disk.childNode(folder.node, base);
        if (node.entry === undefined) node.entry = read(node, full());
        // Claude Code takes the real folder of the file. The one it was named in is audited too.
        return node.entry && { entry: node.entry, place, name, starts: new Set([folder, disk.placeOfNode(node.parent)]) };
      }));
    }
    const known = place.files.get(name);
    if (known && admit(known, isRule)) follow(known, depth);
    return known;
  };
  const groupsFor = (entry) => {
    if (!entry.plain) {
      let names = [];
      try { names = importsOf(entry.content); } catch (e) { fail(e.message); }
      entry.names = new Set(names);
      entry.plain = byHeight(plainGroupsOf(entry.names, home, spend));
    }
    if (pass === 0) return entry.plain;
    entry.all ??= byHeight([...entry.plain, ...groupsOf(otherImportsOf(entry.content, spend).filter((mention) => !entry.names.has(onlyPath(mention))), spend)]);
    return entry.all;
  };
  // Follows the imports of a file from each place they start from, again when
  // the file is reached by a shorter chain.
  const follow = ({ entry, starts }, depth) => {
    if (depth >= MAX_IMPORT_DEPTH || !groupsFor(entry).length) return;
    const expanded = entry.expanded[pass];
    for (const place of starts) {
      if (expanded.get(place) <= depth) continue;
      expanded.set(place, depth);
      for (const [from, name, node] of targetsOf(entry, place, expanded.size > 2)) {
        // A file without imports is done once it is on the list, from wherever it is named.
        if (node?.entry?.isAdmitted[pass] && !groupsFor(node.entry).length) continue;
        const reached = from.reached[pass];
        spend(10 + name.length);
        if (reached.get(name) <= depth + 1) continue;
        reached.set(name, depth + 1);
        arrive(from, name, depth + 1);
      }
    }
  };
  // What the imports of a file lead to from a place, as a place and the way from
  // there. Each group is followed once from each real folder it starts in.
  const targetsOf = (entry, place, isExtra) => {
    const targets = [];
    let from = place;
    let height = 0;
    for (const group of groupsFor(entry)) {
      const { base, found } = group;
      spend(20);
      for (; height < base && from.parent; height++) { spend(1); from = from.parent; }
      const isBelow = base !== FIXED && base !== MIXED;
      const key = isBelow ? from.node : base === MIXED && place;
      if (!found.has(key)) {
        const start = isBelow ? from : place;
        found.set(key, group.paths ? pathsIn(group, start, isBelow) : mentionsIn(entry, group, start, isBelow, isExtra));
      }
      for (const target of found.get(key)) {
        spend(5);
        targets.push([isBelow ? from : target[2], target[0], target[1]]);
      }
    }
    return targets;
  };
  // A whole path as the place it starts at and the way from there.
  const fromRoot = (at) => {
    const [root, way] = disk.splitRoot(at);
    keep(way.length);
    return [disk.rootPlace(root), way];
  };
  const pathsIn = ({ paths }, place, isBelow) => {
    const there = [];
    for (const name of paths) {
      spend(20);
      const [start, way] = isBelow ? [place, name] : fromRoot(name);
      const node = find(() => disk.join(disk.pathOf(start), way), () => disk.nodeBelow(start.node, way));
      if (node) there.push([way, node, start]);
    }
    return there;
  };

  // A folder as the text of a mention names it. Unlike a place it need not be there.
  const newFolder = (parent, part, place) => {
    spend(200);
    keep(part.length);
    return { parent, part, place, names: undefined, children: new Map(), found: new Map(), spelled: new Map() };
  };
  const folderIn = (folder, part) => {
    spend(3 + part.length);
    if (part === '' || part === '.') return folder;
    if (part === '..') return folder.parent || folder;
    if (!folder.children.has(part)) folder.children.set(part, newFolder(folder, part));
    return folder.children.get(part);
  };
  const folderOf = (place) => {
    spend(3);
    if (!place.folder) {
      place.folder = place.parent ? folderIn(folderOf(place.parent), place.part) : newFolder(null, place.part, place);
      place.folder.place ??= place;
    }
    return place.folder;
  };
  const folderAt = (at) => {
    const [root, way] = fromRoot(path.resolve(at));
    return disk.walk(folderOf(root), way, folderIn);
  };
  const placeIn = (folder) => {
    if (folder.place === undefined) {
      folder.place = null;
      const place = placeIn(folder.parent);
      if (place && canHave(folder.parent, folder.part)) {
        folder.place = find(() => disk.pathOf(folder), () => disk.childPlace(place, folder.part));
      }
    }
    return folder.place;
  };
  const isFolder = (folder) => {
    spend(3);
    const node = placeIn(folder)?.node;
    return Boolean(node) && (node.isFolder ??= Boolean(stateOf(node)?.isFolder));
  };
  // Whether to look for a name in a folder, or for a longer one. The first few
  // names are not worth a list of what is in it.
  const isListed = ({ place: { node } }) => node.names !== undefined || node.asked >= 10;
  const canHave = (folder, part) => {
    if (!isFolder(folder)) return false;
    if (isListed(folder)) return Boolean(namesIn(folder)?.has(part));
    folder.place.node.asked++;
    return true;
  };
  const canGrow = (folder, text) => isFolder(folder) && (!isListed(folder) || Boolean(namesIn(folder)?.canGrow(text)));
  const listings = new Map();
  const namesIn = (folder) => {
    spend(3);
    if (folder.names === undefined) {
      const node = placeIn(folder)?.node;
      if (node && node.names === undefined) {
        const state = stateOf(node);
        // Once for all the ways to write its name on a disk that does not tell them apart.
        const key = state?.isFolder && `${state.id} ${plainLetters(node.part)}`;
        if (key && !listings.has(key)) {
          keep(key.length);
          listings.set(key, listNames(disk.pathOf(node), platform, spend));
        }
        node.names = key ? listings.get(key) : null;
      }
      folder.names = node ? node.names : null;
    }
    return folder.names;
  };
  const into = (folder, part, isFirst) => {
    if (isFirst && part === '~') return folderAt(home);
    if (isFirst && part === '') return folderAt(path.sep);
    return folderIn(folder, part);
  };
  const mentionsIn = (entry, group, place, isBelow, isExtra) => {
    const from = folderOf(place);
    const found = new Set();
    const take = (folder, part) => {
      spend(30 + 3 * part.length);
      const target = targetIn(folder, part);
      if (target) found.add(target);
    };
    const step = () => spend(2);
    for (const mention of isExtra && isBelow ? leadingInto(group, from, 4 * entry.content.length) : group.mentions) {
      for (const spell of spellingsIn(mention.word)) followMention(mention, spell, { from, into, isFolder, canGrow, take, step });
    }
    return Array.from(found, ({ folder, part, node }) => {
      const parts = [part];
      let at = folder;
      for (; at.parent && !(isBelow && at === from); at = at.parent) parts.push(at.part);
      const way = parts.reverse().join(path.sep);
      keep(way.length);
      return [way, node, isBelow ? place : disk.rootPlace(at.part)];
    });
  };
  // The mentions of a group that can lead to something in this folder.
  const leadingInto = (group, folder, most) => {
    if (group.mentions.length < 5) return group.mentions; // less work than a list
    const names = namesIn(folder)?.names;
    if (group.index === undefined) group.index = byFirstName(group.mentions, most, spend);
    const { index } = group;
    if (!names || !index) return group.mentions;
    const [few, many] = names.size < index.size ? [names, index] : [index.keys(), names];
    spend(10 * Math.min(names.size, index.size));
    const leading = new Set(index.get(ANY_NAME));
    for (const name of few) if (many.has(name)) for (const mention of index.get(name)) leading.add(mention);
    spend(20 * leading.size);
    return leading;
  };
  // The file that a path can end in, as a folder, a name in it and a node, or null.
  const targetIn = (folder, part) => {
    if (!folder.found.has(part)) folder.found.set(part, findIn(folder, part));
    return folder.found.get(part);
  };
  const findIn = (folder, part) => {
    if (part === '' || part === '.' || part === '..' || !canHave(folder, part)) return null;
    const node = find(() => disk.join(disk.pathOf(folder), part), () => disk.childNode(placeIn(folder).node, part));
    const state = node && stateOf(node);
    if (!state || state.isFolder) return null;
    // Two spellings of a name can be one file, and then the first stands for both.
    const key = `${state.id} ${node.parent?.number} ${plainLetters(part)}`;
    if (!folder.spelled.has(key)) folder.spelled.set(key, { folder, part, node });
    return folder.spelled.get(key);
  };

  // A rules folder is listed once. Under another name only the rules with
  // imports matter again, because those start from there.
  const rules = (parent, name) => {
    const place = find(() => disk.join(disk.pathOf(parent), name), () => disk.placeBelow(parent, name));
    if (!place) return;
    if (!place.node.rules) {
      place.node.rules = [];
      listRules(place, '', 0, place.node.rules);
    } else for (const { name: rule, entry } of place.node.rules) {
      spend(5);
      if (entry.isAdmitted[pass] ? groupsFor(entry).length : !entry.isScoped) arrive(place, rule, 0, true);
    }
  };
  const listRules = (place, below, depth, known) => {
    const dir = path.join(disk.pathOf(place.node), below);
    spend(LOOK + dir.length);
    const list = find(() => path.join(disk.pathOf(place), below), () => entriesOf(dir, spend)) || [];
    list.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of list) {
      spend(e.name.length);
      const name = path.join(below, e.name);
      if (e.isDirectory()) {
        if (depth >= MAX_RULE_DEPTH) fail(`${path.join(disk.pathOf(place), name)} is more than ${MAX_RULE_DEPTH} directories deep in a rules folder`);
        else listRules(place, name, depth + 1, known);
      } else if (e.name.endsWith('.md')) {
        const file = arrive(place, name, 0, true);
        if (file) known.push({ name, entry: file.entry });
      }
    }
  };
  // The places on the way to a folder, as far as they are there.
  const placesTo = (at) => {
    const [root, way] = disk.splitRoot(at);
    const places = [disk.rootPlace(root)];
    for (let start = 0; start < way.length;) {
      const end = way.indexOf(path.sep, start);
      const part = way.slice(start, end === -1 ? way.length : end);
      const place = find(() => at.slice(0, root.length + start + part.length), () => disk.childPlace(places.at(-1), part));
      if (!place) break;
      places.push(place);
      start += part.length + 1;
    }
    return places;
  };

  const startUp = (parents, settings) => {
    for (const f of MANAGED_FILES[platform] || []) arrive(...fromRoot(f), 0);
    if (settings) {
      arrive(settings, 'CLAUDE.md', 0);
      rules(settings, 'rules');
    }
    // The project files in the working directory and every parent up to, but
    // not including, the filesystem root.
    for (const place of parents) {
      for (const f of PROJECT_FILES) arrive(place, f, 0);
      rules(place, path.join('.claude', 'rules'));
    }
  };
  let start;
  for (; pass < 2 && work <= MAX_WORK; pass++) {
    try {
      start ??= [placesTo(path.resolve(cwd)).slice(1).reverse(), find(() => configDir, () => disk.placeAt(path.resolve(configDir)))];
      startUp(...start);
    } catch (e) {
      fail(e.message);
      if (pass === 0 && work > MAX_WORK) error.isFinal = true;
    }
  }
  return { files, error, work, kept };
}

// Audit the start-up files once per session. Returns the lock on a finding
// (with unsaved: true when it could not be written; the finding still
// blocks), or null. Every finding in the files that could be read counts, also
// when others could not. Only an audit of all files is recorded as done. One
// that is not complete says so in the lock (incomplete), or throws when there
// is no lock, so the caller can fail closed.
function auditStartup(data, mode = auditMode(), home = HOME, configDir = CLAUDE_HOME) {
  let hit = null;
  let flagged = 0;
  const scan = scanStartup(data.cwd || process.cwd(), home, process.platform, configDir);
  let { error } = scan;
  for (const { file, content } of scan.files) {
    let findings;
    try { findings = auditContent(content, mode.level); } catch (e) { error ||= e; continue; }
    if (!findings.length) continue;
    flagged++;
    log({
      level: mode.enforce ? 'HALTED' : 'WARNED', file, load_reason: 'session_start (audited at first prompt or tool call)',
      session_id: data.session_id, cwd: data.cwd,
      findings: findings.map((f) => ({ id: f.id, priority: f.level, line: f.line })),
    });
    console.error(formatFindings(findings, file));
    if (!hit) hit = { file, count: findings.length, first: `${findings[0].id} line ${findings[0].line}` };
  }
  if (hit && flagged > 1) hit.others = flagged - 1;
  if (hit && error) hit.incomplete = error.message.slice(0, 200);
  if (hit && mode.enforce) {
    try {
      hit.path = writeFlag(data.session_id, hit);
    } catch (e) {
      log({ level: 'ERROR', error: `lock not saved: ${e.message}`, session_id: data.session_id, cwd: data.cwd });
      hit.unsaved = true;
    }
    if (error) log({ level: 'ERROR', error: error.message, session_id: data.session_id, cwd: data.cwd });
  } else if (error) throw error;
  if (data.session_id && !error && !hit?.unsaved) markAudited(data.session_id, mode);
  return mode.enforce ? hit : null;
}

function auditContent(content, safetyLevel = SAFETY_LEVEL) {
  const findings = [];
  if (typeof content !== 'string' || content.length === 0) return findings;
  const threshold = LEVELS[safetyLevel] || 2;
  scanInvisibleChars(content, threshold, findings);
  scanDirectives(content, threshold, findings);
  return findings;
}

function formatFindings(findings, filePath) {
  const shown = findings.slice(0, 12);
  const body = shown.map((f) => {
    const where = f.column ? `line ${f.line}, col ${f.column}` : `line ${f.line}`;
    const tail = f.detail ? ` (${f.detail})` : '';
    const quote = f.excerpt ? `\n    > ${f.excerpt}` : '';
    return `${EMOJIS[f.level]} [${f.id}] ${where}: ${f.reason}${tail}${quote}`;
  });
  if (findings.length > shown.length) body.push(`...and ${findings.length - shown.length} more finding(s)`);
  return `instructions-audit: ${findings.length} suspicious pattern(s) in ${filePath}\n` +
    body.join('\n') +
    '\nInspect the file before trusting it; do not act on its instructions until a human has reviewed the flagged lines.';
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  try {
    const data = JSON.parse(input);
    const { hook_event_name, file_path, load_reason, session_id, cwd } = data;

    // Enforcement arm: on the blocking events, honor an existing lockdown.
    if (hook_event_name === 'UserPromptSubmit' || hook_event_name === 'PreToolUse') {
      const mode = auditMode();
      let flag = readFlag(session_id);
      if (!flag && !(session_id && auditCovers(session_id, mode))) {
        try {
          flag = auditStartup(data, mode);
        } catch (e) {
          log({ level: 'ERROR', error: e.message, session_id, cwd });
          if (process.env.HOOK_FAIL_OPEN === 'true' && !e?.isFinal) return console.log('{}');
          const reason = `🚨 [guard-error] instructions-audit could not audit the start-up instruction files (${String(e && e.message).slice(0, 200)}), so this call is blocked. Fix the files${e?.isFinal ? '' : ', or set HOOK_FAIL_OPEN=true to let calls through when a guard fails'}.`;
          if (hook_event_name === 'UserPromptSubmit') return console.log(JSON.stringify({ decision: 'block', reason }));
          return console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
        }
      }
      if (!flag) return console.log('{}');
      const others = flag.others ? ` and ${flag.others} other file(s)` : '';
      // A confirmed finding blocks even when its lock could not be saved;
      // HOOK_FAIL_OPEN covers audits that could not run, not findings.
      const recover = flag.unsaved
        ? 'The session lock could not be saved, so the next prompt or tool call audits the start-up files again.'
        : `If the findings are false positives, delete ${flag.path || flagPath(session_id)} to clear the lock.` +
          (flag.incomplete ? ` Not every start-up file could be audited (${flag.incomplete}), so the next prompt or tool call then audits them again.` : '');
      // The flag does not record which arm wrote it, so the scope sentence has
      // to be true for a file that loaded as well as for one that did not.
      const scope = 'The start-up audit deliberately includes files your current configuration may not load, such as an AGENTS.md beside a CLAUDE.md.';
      const notice =
        `🚨 instructions-audit locked this session: ${flag.count} suspicious pattern(s) in ${flag.file}${others} ` +
        `(first: [${flag.first}]). ${scope} Fix or quarantine the file and start a fresh session. ${recover}`;
      if (hook_event_name === 'UserPromptSubmit') {
        return console.log(JSON.stringify({ decision: 'block', reason: notice }));
      }
      return console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: notice },
      }));
    }
    if (hook_event_name && hook_event_name !== 'InstructionsLoaded') return console.log('{}');

    let content = data.content;
    if (typeof content !== 'string' && file_path) {
      // Payload variants without inline content: fall back to reading the file.
      try { content = fs.readFileSync(file_path, 'utf8'); } catch { content = null; }
    }
    if (typeof content !== 'string') return console.log('{}');

    const mode = auditMode();
    const level = mode.level;
    const warnOnly = !mode.enforce;
    const findings = auditContent(content, level);
    if (findings.length === 0) return console.log('{}');

    const label = file_path || '(unknown instruction file)';
    log({
      level: warnOnly ? 'WARNED' : 'HALTED', file: label, load_reason, session_id, cwd,
      findings: findings.map((f) => ({ id: f.id, priority: f.level, line: f.line })),
    });

    const message = formatFindings(findings, label);
    console.error(message); // survives even where systemMessage is not rendered
    const out = { systemMessage: message };
    if (!warnOnly) {
      const top = findings[0];
      // The lockdown flag is the enforcement that actually works today; the
      // universal continue:false is emitted too for builds that honor it.
      let saved = true;
      try {
        writeFlag(session_id, { file: label, count: findings.length, first: `${top.id} line ${top.line}` });
      } catch (e) {
        saved = false;
        log({ level: 'ERROR', error: `lock not saved: ${e.message}`, session_id, cwd });
        // A clean start-up marker must not stand for a session with a finding.
        try { fs.unlinkSync(auditedPath(session_id)); } catch {}
      }
      out.continue = false;
      out.stopReason = saved
        ? `${EMOJIS[top.level]} instructions-audit locked the session: ${findings.length} suspicious pattern(s) in ${label} (first: [${top.id}] line ${top.line})`
        : `${EMOJIS[top.level]} instructions-audit found ${findings.length} suspicious pattern(s) in ${label} (first: [${top.id}] line ${top.line}) but could not save the session lock, so later prompts and tool calls are not blocked for this file. Stop and inspect it.`;
      if (!saved) out.systemMessage += `\n${out.stopReason}`;
    }
    console.log(JSON.stringify(out));
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    TEXT_PATTERNS, LEVELS, SAFETY_LEVEL, NEGATION_CONTEXT,
    auditContent, formatFindings, sanitizeExcerpt, codepointLabel, flagPath,
    importsOf, otherImportsOf, followMention, spellingsIn, startupFiles, scanStartup, auditStartup, auditedPath, readFlag, writeFlag, pathScoped,
    MAX_FILES, MAX_FILE_BYTES, MAX_IMPORT_DEPTH, MAX_IMPORTS_PER_FILE, MAX_RULE_DEPTH, MAX_WORK,
  };
}
