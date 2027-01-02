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
// Looks at paths and folders for the imports in one audit, and steps from one
// part of a path to the next for each text, besides two for each character.
// Only files made to be slow come near either.
const MAX_LOOKUPS = 30000;
const SPARE_STEPS = 10000;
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

function otherImportsOf(content) {
  // The same word gives the same paths, so each is taken once.
  const to = { mentions: [], seen: new Set() };
  if (!content.includes('@')) return to.mentions;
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

function readLine(line, code, { mentions, seen, anywhere }) {
  let inCode = 0;
  // A word is the text from an @ to the next space, or to a backslash that is not a part of it.
  let wordStart = 0;
  let wordEnd = 0;
  let word = null;
  for (let at = line.indexOf('@'); at !== -1; at = line.indexOf('@', at + 1)) {
    const before = line[at - 1];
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
      if (seen.has(text)) continue;
      seen.add(text);
    }
    word ||= stopsIn(line, wordStart, wordEnd, anywhere);
    while (word.places[word.next] <= at) word.next++;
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
  return { end, hasOneEnd, isPlain, lastUp, places, bares, next: 0, lastTurn: bares.includes(SLASH) ? at + line.slice(at, end).lastIndexOf('/.') : -1 };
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
// time: into(folder, part) goes a folder further, namesIn() tells what is there
// or null, and take(folder, part) is for a path that can end in this part. It
// stops where a longer path leads nowhere, unless a "/../" is still to come.
function followMention({ line, start, word, next, isInside }, spell, { from, into, namesIn, take }) {
  let hasSection = false;
  let folder = from;
  let name = start; // where the last part of the path starts
  const isName = (end) => end >= name && end - name <= MAX_NAME * NAME_SLACK;
  for (let n = next; n < word.places.length; n++) {
    const at = word.places[n];
    const bare = word.bares[n];
    if (bare === SLASH) {
      const part = spell(line.slice(name, at - 1));
      const outer = folder;
      folder = into(folder, part, name === start && !isInside);
      name = at;
      if (namesIn(folder)) continue;
      take(outer, part); // "@a.md/" is a.md
    } else {
      // With and without the punctuation behind it, which goes before a #section does.
      for (const end of hasSection || bare === at ? [at] : [at, bare]) {
        if (isName(end)) take(folder, spell(line.slice(name, end)).trimEnd());
      }
      hasSection ||= line[at] === '#';
      if (isName(at) && namesIn(folder)?.canGrow(line.slice(name, at))) continue;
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
function groupsOf(mentions) {
  const groups = new Map();
  for (const mention of mentions) {
    const { line, start, word } = mention;
    let base = FIXED;
    let from = mention;
    if (line[start] !== '/' && !line.startsWith('~/', start)) {
      STEPS_UP.lastIndex = start;
      const lead = STEPS_UP.exec(line)[0];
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
  const height = ({ base }) => (typeof base === 'number' ? base : 0);
  return [...groups.values()].sort((a, b) => height(a) - height(b));
}

// The mentions of a group by the names that the first part of their path can
// be, in plain letters, to tell from the names in a folder which of them lead
// anywhere. Null when there is more than this to read for it.
const ANY_NAME = '/';
function byFirstName(mentions, most) {
  const index = new Map();
  let count = 0;
  for (const mention of mentions) {
    const { line, start, word } = mention;
    const names = new Set();
    for (let n = mention.next; n < word.places.length; n++) {
      const at = word.places[n];
      const bare = word.bares[n];
      const isLast = bare === SLASH || at - start > MAX_NAME * NAME_SLACK;
      for (const end of bare === SLASH ? [at - 1] : [at, bare]) {
        if (end < start) continue;
        const name = withoutBackslashes(line.slice(start, end)).trimEnd();
        names.add(name === '' || name === '.' ? ANY_NAME : plainLetters(name));
      }
      count += at - start + 1;
      if (count > most) return null;
      if (isLast) break;
    }
    for (const name of names) {
      if (!index.has(name)) index.set(name, []);
      index.get(name).push(mention);
    }
  }
  return index;
}

// How a part of a path is spelled on the disk: without its backslashes, and
// with each letter and its accents as it is written or as one.
const withoutBackslashes = (part) => (part.includes('\\') ? part.replace(/\\([ [\]])/g, '$1') : part);
const composed = (part) => withoutBackslashes(part).normalize('NFC');
const spellingsIn = (word) => (word.isPlain ? [withoutBackslashes] : [withoutBackslashes, composed]);

// The path of a mention that can be read in one way only, as most are.
function onlyPath({ line, start, word }) {
  return word.hasOneEnd && word.isPlain && word.end - start <= MAX_NAME ? withoutBackslashes(line.slice(start, word.end)) : null;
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

// The real path of a folder that is there. Every folder is looked at once,
// however many files are in it.
function realFolders() {
  const known = new Map();
  return function realFolder(dir) {
    if (!known.has(dir)) known.set(dir, path.dirname(dir) === dir ? fs.realpathSync(dir) : realFile(dir, realFolder));
    return known.get(dir);
  };
}

function realFile(file, realFolder) {
  const at = path.join(realFolder(path.dirname(file)), path.basename(file));
  if (process.platform === 'win32') return fs.realpathSync(at);
  if (!fs.lstatSync(at).isSymbolicLink()) return at;
  // As realpathSync() does it, but that looks at every folder on the way again for each link.
  fs.statSync(at); // throws when it leads nowhere or around in a circle
  return realFile(path.resolve(path.dirname(at), fs.readlinkSync(at)), realFolder);
}

// Which file is at a path: an id, or null when nothing is there, or the error.
function lookAt(file) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    return { id: st ? `${st.dev}:${st.ino || file}` : null }; // some disks do not number their files
  } catch (e) {
    return ABSENT.has(e.code) ? { id: null } : { id: null, error: `cannot read ${file} (${e.code || e.message})` };
  }
}

// What a folder holds, to tell without a look at the disk that a name is not in
// it. File systems differ in how they compare names, so only the plain letters
// count, in capitals: has() can be wrong about a name that is missing, never
// about one that is there, and so can canGrow(), which tells whether a name in
// the folder can start with this text. Null for a file.
function listNames(dir, platform) {
  let list;
  try {
    if (platform !== 'win32') {
      const names = fs.readdirSync(dir);
      fs.accessSync(dir, fs.constants.X_OK);
      list = names;
    }
  } catch (e) {
    if (ABSENT.has(e.code)) return null;
  }
  // Windows, where a file has more names than the one in the list, or a folder
  // that cannot be read or entered. Then each name is looked up, as for a plain import.
  if (!list) return { has: () => true, canGrow: (text) => text.length <= MAX_NAME * NAME_SLACK };
  const names = new Set();
  const longest = new Map(); // by the first letter, and '' for any
  for (const name of list) {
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

// Returns the files, and the first error when they are not all there are. A
// file or folder that cannot be audited does not keep the others from it, and
// neither does a limit for the scan as a whole: then the files found with the
// plain imports are added. When even those lead to more paths than are looked
// up, a file can be left out that loads for sure, and the error is final.
function scanStartup(cwd, home = HOME, platform = process.platform, configDir = CLAUDE_HOME) {
  const all = scanFiles(cwd, home, platform, configDir, false);
  if (!all.isCut) return all;
  const known = new Set(all.files.map(({ real }) => real));
  const plain = scanFiles(cwd, home, platform, configDir, true);
  if (plain.isLost) all.error.isFinal = true;
  return { files: [...all.files, ...plain.files.filter(({ real }) => !known.has(real))], error: all.error };
}

function scanFiles(cwd, home, platform, configDir, plainOnly) {
  // File contents are read once per real path. A path-scoped rule is read to
  // classify it but not admitted, so it counts only against the discovery
  // budget. Import expansion is tracked per place, since two symlinks to one
  // file resolve relative imports in different places, and a file reached
  // again by a shorter chain is expanded again from there.
  const entries = new Map();
  const files = [];
  let error = null;
  const fail = (message) => { error ||= new Error(message); };
  let reads = 0;
  let readBytes = 0;
  let total = 0;
  let lookups = 0;
  let isLost = false;
  let steps = 0;
  let maxSteps = 0;
  const step = (count) => {
    steps += count;
    if (steps > maxSteps) throw new Error('the @ imports can be read in too many ways');
  };
  // Each path is looked up once. One that is there costs more looks after that,
  // and links can give one file any number of paths.
  const states = new Map();
  const idOf = (at) => {
    if (!states.has(at)) {
      const { id, error: message } = lookAt(at);
      if (message) fail(message);
      states.set(at, id);
      look(id === null ? 1 : 5);
    }
    return states.get(at);
  };
  const look = (count) => {
    lookups += count;
    isLost = lookups > MAX_LOOKUPS;
    if (isLost) throw new Error(`more than ${MAX_LOOKUPS} lookups for @ imports`);
  };
  const realFolder = realFolders();
  // A folder as it was named. Every path from it leads to the same files as
  // from another name with the same real folder in the same place, however many
  // links there are, so the first name stands for all of them.
  const named = new Map();
  const places = new Map();
  const placeOf = (dir) => {
    if (!named.has(dir)) {
      const up = path.dirname(dir);
      const parent = up === dir ? null : placeOf(up);
      const real = realFolder(dir);
      const key = `${parent ? parent.number : ''}\0${real}`;
      if (!places.has(key)) places.set(key, { at: dir, real, parent, number: places.size });
      named.set(dir, places.get(key));
    }
    return named.get(dir);
  };
  const listings = new Map();
  const folders = new Map();
  const folderAt = (at) => {
    if (!folders.has(at)) folders.set(at, { at, names: undefined, parts: new Map(), found: new Map() });
    return folders.get(at);
  };
  const namesIn = (folder) => {
    if (folder.names === undefined) {
      folder.names = null;
      if (idOf(folder.at) === null) step(folder.at.length >> 6);
      else {
        // Also once for all the ways to write its name on a disk that does not tell them apart.
        const real = realFolder(folder.at);
        const key = `${idOf(folder.at)} ${plainLetters(real)}`;
        if (!listings.has(key)) listings.set(key, listNames(real, platform));
        folder.names = listings.get(key);
      }
    }
    return folder.names;
  };
  const into = (folder, part, isFirst) => {
    step(1);
    if (isFirst && part === '~') return folderAt(home);
    if (isFirst && part === '') return folderAt(path.parse(folder.at).root);
    if (!folder.parts.has(part)) folder.parts.set(part, folderAt(path.resolve(folder.at, part ? part + path.sep : '.')));
    return folder.parts.get(part);
  };
  // Returns what is known of the file, or nothing when it cannot be audited.
  const add = (file, depth = 0, rule = false) => {
    let real;
    let st;
    try {
      if (!fs.statSync(file, { throwIfNoEntry: false })) return;
      real = realFile(file, realFolder);
      st = fs.statSync(real);
    } catch (e) {
      if (!ABSENT.has(e.code)) fail(`cannot read ${file} (${e.code || e.message})`);
      return;
    }
    if (st.isDirectory()) return;
    // A FIFO or device would hang the hook; Claude Code cannot load one as text either.
    if (!st.isFile()) return fail(`${file} is not a regular file`);
    let entry = entries.get(real);
    if (!entry) {
      if (st.size > MAX_FILE_BYTES) return fail(`${file} is larger than ${MAX_FILE_BYTES} bytes`);
      if (++reads > MAX_READS) throw new Error(`more than ${MAX_READS} instruction files to classify`);
      readBytes += st.size;
      if (readBytes > MAX_READ_BYTES) throw new Error(`instruction files to classify exceed ${MAX_READ_BYTES} bytes`);
      let content;
      try { content = fs.readFileSync(real, 'utf8'); } catch (e) { return fail(`cannot read ${file} (${e.code || e.message})`); }
      entry = { content, admitted: false, expanded: new Map() };
      entries.set(real, entry);
    }
    if (rule && !entry.admitted && (entry.scoped ??= pathScoped(entry.content))) return entry;
    if (!entry.admitted) {
      if (files.length >= MAX_FILES) throw new Error(`more than ${MAX_FILES} start-up instruction files`);
      total += Buffer.byteLength(entry.content);
      if (total > MAX_TOTAL_BYTES) throw new Error(`start-up instruction files exceed ${MAX_TOTAL_BYTES} bytes`);
      entry.admitted = true;
      files.push({ file, real, content: entry.content });
    }
    if (depth >= MAX_IMPORT_DEPTH) return entry;
    if (!entry.imports) {
      try { entry.imports = new Set(importsOf(entry.content)); } catch (e) { fail(e.message); entry.imports = new Set(); }
      entry.groups = plainOnly ? [] : groupsOf(otherImportsOf(entry.content).filter((mention) => !entry.imports.has(onlyPath(mention))));
    }
    if (!entry.imports.size && !entry.groups.length) return entry;
    // Claude Code takes the real folder of the file. The one it was named in is audited too.
    for (const place of new Set([placeOf(path.dirname(file)), placeOf(path.dirname(real))])) {
      if (entry.expanded.get(place) <= depth) continue;
      if (!entry.expanded.has(place) && entry.expanded.size < 2) maxSteps += 2 * entry.content.length + SPARE_STEPS;
      entry.expanded.set(place, depth);
      const targets = targetsOf(entry, place);
      for (const name of entry.imports) reach(path.resolve(place.at, name.startsWith('~/') ? path.join(home, name.slice(2)) : name), depth + 1);
      for (const target of targets) reach(target, depth + 1);
    }
    return entry;
  };
  // The files that the other imports of a file lead to from a place. Each group
  // is followed once from each folder it starts in. After the first two places
  // that counts toward the lookups: links can name one file in any number of folders.
  const targetsOf = (entry, place) => {
    const targets = [];
    const isExtra = entry.expanded.size > 2;
    let from = place;
    let height = 0;
    for (const group of entry.groups) {
      const { base, mentions, found } = group;
      for (; height < base && from.parent; height++) from = from.parent;
      const isBelow = base !== FIXED && base !== MIXED;
      const start = isBelow ? from : place;
      const key = isBelow ? start.real : base === MIXED && place;
      const below = isBelow ? start.at + (start.at.endsWith(path.sep) ? '' : path.sep) : '';
      if (isExtra) look(1);
      if (!found.has(key)) {
        let toFollow = mentions;
        if (isExtra) {
          toFollow = isBelow ? leadingInto(group, folderAt(start.at), 4 * entry.content.length + SPARE_STEPS) : mentions;
          look(toFollow.length);
          maxSteps += 10 * toFollow.length;
        }
        const names = new Set();
        let tries = 0;
        const take = (folder, part) => {
          tries++;
          const target = targetIn(folder, part);
          if (target?.startsWith(below)) names.add(target.slice(below.length));
        };
        for (const mention of toFollow) {
          for (const spell of spellingsIn(mention.word)) followMention(mention, spell, { from: folderAt(start.at), into, namesIn, take });
        }
        found.set(key, names);
        if (isExtra) look(tries >> 3);
      }
      for (const name of found.get(key)) targets.push(below + name);
    }
    return targets;
  };
  // The mentions of a group that can lead to something in this folder.
  const leadingInto = (group, folder, most) => {
    const names = namesIn(folder)?.names;
    if (group.index === undefined) group.index = byFirstName(group.mentions, most);
    const { index } = group;
    if (!names || !index) return group.mentions;
    const [few, many] = names.size < index.size ? [names, index] : [index.keys(), names];
    const leading = new Set(index.get(ANY_NAME));
    for (const name of few) if (many.has(name)) for (const mention of index.get(name)) leading.add(mention);
    return [...leading];
  };
  // The file that a path can end in, or null.
  const targetIn = (folder, part) => {
    if (!folder.found.has(part)) folder.found.set(part, findIn(folder, part));
    return folder.found.get(part);
  };
  const sameFile = new Map();
  const findIn = (folder, part) => {
    if (part === '..') return null;
    const isItself = part === '' || part === '.';
    if (isItself ? namesIn(folder) : !namesIn(folder)?.has(part)) return null;
    const target = isItself ? folder.at : path.join(folder.at, part);
    const id = idOf(target);
    if (id === null) return null;
    // Two spellings of a name can be one file, and then the first stands for both.
    let parent;
    try { parent = path.dirname(realFile(target, realFolder)); } catch { return target; } // add() tells why
    const key = JSON.stringify([id, plainLetters(part), folder.at, parent]);
    if (!sameFile.has(key)) sameFile.set(key, target);
    return sameFile.get(key);
  };
  const reached = new Map();
  const reach = (at, depth) => {
    if (reached.get(at) <= depth || idOf(at) === null) return;
    reached.set(at, depth);
    add(at, depth);
  };
  // A rules folder is listed once. Under another name only the rules with
  // imports matter again, because those start from there.
  const ruleFolders = new Map();
  const rules = (dir) => {
    let real;
    try { real = realFolder(dir); } catch (e) {
      if (!ABSENT.has(e.code)) fail(`cannot read ${dir} (${e.code || e.message})`);
      return;
    }
    const known = ruleFolders.get(real);
    if (!known) {
      ruleFolders.set(real, []);
      listRules(dir, '', 0, ruleFolders.get(real));
    } else for (const { name, entry } of known) {
      if (!entry.admitted || (entry.imports && !entry.imports.size && !entry.groups.length)) continue;
      look(1);
      add(path.join(dir, name), 0, true);
    }
  };
  const listRules = (top, below, depth, known) => {
    const dir = path.join(top, below);
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
      if (!ABSENT.has(e.code)) fail(`cannot read ${dir} (${e.code || e.message})`);
      return;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of list) {
      const name = path.join(below, e.name);
      if (e.isDirectory()) {
        if (depth >= MAX_RULE_DEPTH) fail(`${path.join(top, name)} is more than ${MAX_RULE_DEPTH} directories deep in a rules folder`);
        else listRules(top, name, depth + 1, known);
      } else if (e.name.endsWith('.md')) {
        const entry = add(path.join(top, name), 0, true);
        if (entry) known.push({ name, entry });
      }
    }
  };
  let isCut = false;
  try {
    for (const f of MANAGED_FILES[platform] || []) add(f);
    add(path.join(configDir, 'CLAUDE.md'));
    rules(path.join(configDir, 'rules'));
    // The project files in the working directory and every parent up to, but
    // not including, the filesystem root.
    for (const d of foldersTo(path.resolve(cwd))) {
      for (const f of PROJECT_FILES) add(path.join(d, f));
      rules(path.join(d, '.claude', 'rules'));
    }
  } catch (e) {
    fail(e.message);
    isCut = true;
  }
  return { files, error, isCut, isLost };
}

// The folders on the way to cwd that are there, the deepest first. It starts at
// the root, because nothing is in a folder that is missing.
function foldersTo(cwd) {
  const { root } = path.parse(cwd);
  const folders = [];
  for (let end = root.length; end < cwd.length;) {
    const next = cwd.indexOf(path.sep, end + 1);
    const folder = cwd.slice(0, next === -1 ? cwd.length : next);
    try { if (!fs.statSync(folder, { throwIfNoEntry: false })) break; } catch (e) { if (ABSENT.has(e.code)) break; }
    folders.push(folder);
    end = folder.length;
  }
  return folders.reverse();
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
    importsOf, otherImportsOf, followMention, spellingsIn, startupFiles, auditStartup, auditedPath, readFlag, writeFlag, pathScoped,
    MAX_FILES, MAX_FILE_BYTES, MAX_IMPORT_DEPTH, MAX_IMPORTS_PER_FILE, MAX_RULE_DEPTH,
  };
}
