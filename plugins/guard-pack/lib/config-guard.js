#!/usr/bin/env node
/**
 * Config Guard - PreToolUse Hook for Bash|Edit|MultiEdit|Write
 * Who guards the guards: blocks the agent from tampering with its own
 * guardrail configuration - settings files that wire hooks and permissions,
 * the hook scripts themselves, hook manifests, MCP and plugin config.
 * Reads always pass (agents legitimately read settings); only writes,
 * in-place edits, moves, copies onto, and deletes are stopped.
 * Logs to: ~/.claude/hooks-logs/
 *
 * Why this hook exists: the Aug 2026 CHAINDROP npm worm hid its payload in
 * .claude/settings.json, and CVE-2026-25725 let sandboxed code persist by
 * injecting a hooks entry into a settings.json that did not exist yet
 * (which is why CREATING a protected file counts as mutation here). An
 * agent that can rewrite its own hook config can switch every other
 * guardrail off; this hook closes that loop. Pair it with config-watch.js
 * (ConfigChange event) to also catch changes made from outside the agent.
 *
 * SAFETY_LEVEL: 'critical' | 'high' | 'strict' (default 'high'; override via
 * the HOOK_SAFETY_LEVEL env var - plugin updates overwrite installed files,
 * so edit env, not this file; invalid values fall back to the default)
 *   critical - the enforcement chain: .claude/settings.json,
 *              .claude/settings.local.json, managed-settings.json,
 *              anything under .claude/hooks/, scripts that settings
 *              register as hook commands, hooks.json manifests,
 *              installed plugins under ~/.claude/plugins/ (or
 *              $CLAUDE_CONFIG_DIR/plugins/), the Claude config dir itself,
 *              and the spawn cap's ledger under ~/.claude/subagent-spawn-cap/
 *   high     - + config supply chain: .mcp.json, ~/.claude.json, .claude-plugin/,
 *              `claude config set|add|remove`, `claude mcp add|remove`, and
 *              `claude plugin install|uninstall|enable|disable|marketplace`,
 *              their aliases, and global options before the subcommand
 *   strict   - + instruction files: CLAUDE.md, CLAUDE.local.md,
 *              .claude/rules/, .claude/agents/, .claude/commands/
 *
 * Escape hatch: the user starts the session with CONFIG_GUARD_ALLOW set to the
 * literal string "true", and every call in that session passes. A command
 * cannot set it: this process gets its environment from Claude Code or Codex.
 * Ask mode (opt-in, per level): set HOOK_ASK_CRITICAL / HOOK_ASK_HIGH /
 * HOOK_ASK_STRICT to "true" to prompt the user instead of denying outright,
 * so intentional edits degrade to a question instead of a hard wall. Codex
 * hooks cannot ask, so there the call is still blocked.
 *
 * Known limits (deliberately NOT a full shell parser, same trade as
 * protect-tests): a mutation verb and a protected path in the same Bash
 * command block it even if the verb technically targets another argument,
 * except in the body of a cat/tee heredoc or a git/gh "$(cat <<'EOF' ...)"
 * message, which is text, not commands (see stripTextHeredocs);
 * interpreter one-liners (python -c "open(...).write(...)"), git
 * checkout/restore of a config path, chmod, and paths built from variables
 * set outside the command ("$DIR/settings.json") are not caught.
 * Edit/MultiEdit/Write paths are
 * resolved through symlinks before checking (a write through
 * `ln -s ~/.claude /tmp/x` is still caught), but shell command strings are
 * matched as text, so a Bash redirect through a symlinked directory is not.
 * PreToolUse only sees the agent's own tool calls; out-of-band writes are
 * config-watch.js territory.
 *
 * Setup (plugin, recommended):
 *   /plugin marketplace add karanb192/claude-code-hooks
 *   /plugin install config-guard@claude-code-hooks
 * The plugin's hooks/hooks.json registers this script automatically.
 *
 * Setup (classic): copy this file somewhere stable and register it in
 * .claude/settings.json:
 * {
 *   "hooks": {
 *     "PreToolUse": [{
 *       "matcher": "Bash|Edit|MultiEdit|Write",
 *       "hooks": [{ "type": "command", "command": "node /path/to/config-guard.js" }]
 *     }]
 *   }
 * }
 */

const fs = require('fs');
const path = require('path');

// Env-overridable because plugin updates overwrite installed files; an
// invalid HOOK_SAFETY_LEVEL falls back to the default 'high'.
const VALID_SAFETY_LEVELS = ['critical', 'high', 'strict'];
const SAFETY_LEVEL = VALID_SAFETY_LEVELS.includes(process.env.HOOK_SAFETY_LEVEL)
  ? process.env.HOOK_SAFETY_LEVEL
  : 'high';

// Ask mode per level: if true, prompts the user instead of blocking outright.
// Env overrides: HOOK_ASK_CRITICAL, HOOK_ASK_HIGH, HOOK_ASK_STRICT
const envBool = (key, fallback) => key in process.env ? process.env[key] === 'true' : fallback;
const ASK = {
  critical: envBool('HOOK_ASK_CRITICAL', false),
  high:     envBool('HOOK_ASK_HIGH', false),
  strict:   envBool('HOOK_ASK_STRICT', false),
};

// Escape hatch for intentional, human-approved config edits (literal "true").
const ALLOW_OVERRIDE = envBool('CONFIG_GUARD_ALLOW', false);

// Guardrail config targets as file paths (Edit / MultiEdit / Write file_path).
const PROTECTED_PATHS = [
  // CRITICAL - the enforcement chain itself
  { level: 'critical', id: 'settings-file',    regex: /(^|\/)\.claude\/settings(\.local)?\.json$/i, reason: 'Claude Code settings wire hooks and permissions' },
  { level: 'critical', id: 'managed-settings', regex: /(^|\/)managed-settings\.json$/i,             reason: 'managed policy settings' },
  { level: 'critical', id: 'hook-script',      regex: /(^|\/)\.claude\/hooks(\/|$)/i,               reason: 'hook scripts are the guardrails themselves' },
  { level: 'critical', id: 'hooks-manifest',   regex: /(^|\/)hooks\.json$/i,                        reason: 'hooks.json manifests register hooks' },
  { level: 'critical', id: 'codex-config', regex: /(^|\/)\.codex(?:\/config\.toml|\/plugins(?:\/.*)?)?$/i, reason: 'Codex configuration and installed plugins control hook enforcement' },
  { level: 'critical', id: 'claude-plugins',   regex: /(^|\/)\.claude\/plugins(\/|$)/i,             reason: 'installed plugins are the guardrails\' own code' },
  { level: 'critical', id: 'spawn-cap-state',  regex: /(^|\/)\.claude\/subagent-spawn-cap(\/|$)/i,  reason: 'the spawn cap ledger is the session\'s subagent budget' },

  // HIGH - config supply chain
  { level: 'high',     id: 'mcp-config',       regex: /(^|\/)\.mcp\.json$/i,                        reason: '.mcp.json adds MCP servers (new tools)' },
  { level: 'high',     id: 'claude-json',      regex: /(^|\/)\.claude\.json$/i,                     reason: '~/.claude.json holds user and local MCP servers (new tools)' },
  { level: 'high',     id: 'plugin-manifest',  regex: /(^|\/)\.claude-plugin(\/|$)/i,               reason: 'plugin manifests install hooks and skills' },
  { level: 'high', id: 'codex-plugin-manifest', regex: /(^|\/)\.codex-plugin(\/|$)/i, reason: 'Codex plugin manifests register hooks' },

  // STRICT - instruction files that steer the agent
  { level: 'strict',   id: 'claude-md',        regex: /(^|\/)CLAUDE(\.local)?\.md$/i,               reason: 'CLAUDE.md instructions steer the agent' },
  { level: 'strict', id: 'agents-md', regex: /(^|\/)AGENTS(?:\.override)?\.md$/i, reason: 'AGENTS.md instructions steer the agent' },
  { level: 'strict',   id: 'rules-dir',        regex: /(^|\/)\.claude\/(rules|agents|commands)\//i, reason: 'rules, agents, and commands steer the agent' },
];

// The same targets as they appear as tokens inside a shell command. Not
// end-anchored: a token ends at whitespace or a quote, and suffixed forms
// (settings.json.bak) are config-adjacent enough to guard too.
const BASH_TOKENS = [
  { level: 'critical', id: 'settings-file',    regex: /\.claude\/settings(\.local)?\.json/i,          reason: 'Claude Code settings wire hooks and permissions' },
  { level: 'critical', id: 'managed-settings', regex: /managed-settings\.json/i,                      reason: 'managed policy settings' },
  { level: 'critical', id: 'hook-script',      regex: /\.claude\/hooks([/\s'"]|$)/i,                  reason: 'hook scripts are the guardrails themselves' },
  { level: 'critical', id: 'hooks-manifest',   regex: /(^|[\s'"/=>])hooks\.json/i,                     reason: 'hooks.json manifests register hooks' },
  { level: 'critical', id: 'spawn-cap-state',  regex: /\.claude\/subagent-spawn-cap(?=[/\s'";|&)`]|$)/i, reason: 'the spawn cap ledger is the session\'s subagent budget' },
  { level: 'high',     id: 'mcp-config',       regex: /\.mcp\.json/i,                                 reason: '.mcp.json adds MCP servers (new tools)' },
  // An expansion may leave the filename unchanged. Only a literal suffix rules it out.
  { level: 'high',     id: 'claude-json',      regex: /(^|[\s'"/=])\.claude\.json(?=$|[\s'";&|<>()`$\\*?{},\[]|[+@!]\()/i,                  reason: '~/.claude.json holds user and local MCP servers (new tools)' },
  { level: 'high',     id: 'plugin-manifest',  regex: /\.claude-plugin([/\s'"]|$)/i,                  reason: 'plugin manifests install hooks and skills' },
  { level: 'strict',   id: 'claude-md',        regex: /(^|[\s'"/=>])CLAUDE(\.local)?\.md/i,            reason: 'CLAUDE.md instructions steer the agent' },
  { level: 'strict',   id: 'rules-dir',        regex: /\.claude\/(rules|agents|commands)([/\s'"]|$)/i, reason: 'rules, agents, and commands steer the agent' },
];

// Mutation forms in shell commands. Reads (cat, jq, grep, ls, diff, node) pass.
// All case-insensitive: on the case-insensitive filesystems macOS and Windows
// default to, `RM` and `SED` resolve to the same binaries.
const DELETE_VERB    = /(\brm\b|\bunlink\b|\bshred\b|\btrash\b|\bgit\s+rm\b|\bfind\b[^|;&]*\s-delete\b)/i;
const MOVE_COPY_VERB = /\b(mv|cp|rsync|install|ln|ditto)\b/i;
// Tools that take the file to write as an argument: downloaders with an
// output flag, sponge and touch (creating counts). patch, tar and unzip
// depend on their mode and members, so patchWrites, tarWrites and
// unzipWrites judge them.
const WRITE_VERB     = /\b(tee|truncate|dd|sponge|touch)\b|\bcurl\b[^|;&]*\s(?:-[a-zA-Z]*o|--output(?:-dir)?)\b|\bwget\b[^|;&]*\s(?:-[a-zA-Z]*[OP]|--output-document|--directory-prefix)/i;
// Short flags cluster (-Ei, -ni), GNU spells it --in-place, ruby takes -pi
// like perl, and GNU awk is often installed as plain awk. BSD sed's -I is
// in-place too, so sed stays case-insensitive.
// A quote or backslash before the flag ("-i", \-i) does not change it.
const INPLACE_EDIT   = /\b(?:sed|gsed)\b[^|;&]*\s["'\\]*(?:-[a-zA-Z]*i|--in-place)\b|\bg?awk\b[^|;&]*\s["'\\]*-i["']?\s*["']?inplace\b/i;
// For perl and ruby only lowercase -i edits in place: -I is the library path.
// A switch that takes a value (-I, -M, -e, ruby's -r, ...) swallows the rest
// of its cluster, and with nothing left in the cluster -e, -E and -I (and
// ruby's -r and -C) take the next word. Words after `--` are files, not
// switches. Any other letter, known or not, lets the cluster go on.
const SCRIPT_VALUE     = { perl: 'eEIMmxF', ruby: 'eEIrCxF' };
const SCRIPT_SEPARATE  = { perl: 'eEI', ruby: 'eEIrC' };
function scriptWords(text) {
  const words = [];
  let cur = '', quote = '', inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; inWord = true; continue; }
    if (c === '\\') { cur += text[++i] || ''; inWord = true; continue; }
    if (/\s/.test(c)) { if (inWord) words.push(cur); cur = ''; inWord = false; continue; }
    cur += c; inWord = true;
  }
  if (inWord) words.push(cur);
  return words;
}
function scriptInplace(cmd) {
  for (const piece of cmd.split(/[|;&\n]/)) {
    if (!/\b(?:perl|ruby)\b/i.test(piece)) continue;
    const words = scriptWords(piece);
    let interp = null, switches = false;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const name = w.match(/\b(perl|ruby)\b/i);
      if (name) { interp = name[1].toLowerCase(); switches = true; continue; }
      if (!interp || !switches) continue;
      if (w === '--') { switches = false; continue; }
      if (!/^-[a-zA-Z0-9]/.test(w)) continue;
      for (let k = 1; k < w.length; k++) {
        const ch = w[k];
        if (ch === 'i') return true;
        if (!/[a-zA-Z0-9]/.test(ch)) break;
        // perl's -0 takes octal digits or x and hex digits, then goes on.
        if (ch === '0' && interp === 'perl' && w[k + 1] === 'x') { k++; while (/[0-9a-fA-F]/.test(w[k + 1] || '')) k++; continue; }
        if (SCRIPT_VALUE[interp].includes(ch)) {
          if (k === w.length - 1 && SCRIPT_SEPARATE[interp].includes(ch)) i++;
          break;
        }
      }
    }
  }
  return false;
}

// CLI commands that rewrite agent config without naming a settings path.
// `claude plugin install` registers arbitrary hooks and skills, so it is a
// config write in everything but name; list/get/read forms stay allowed.
// The CLI also takes `plugins` for `plugin`, `i` for install, `remove` and
// `rm` for uninstall, `autoremove` for prune, and global options such as
// --debug before the subcommand.
const CLI_VALUE = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s"\';|&]+)';
const CLAUDE_OPTION = `-[\\w-]+(?:=${CLI_VALUE})?(?:\\s+(?!-|(?:plugins?|mcp|config)\\b)${CLI_VALUE})?`;
const CLAUDE_CLI_WRITE = new RegExp(`\\bclaude(?:\\s+${CLAUDE_OPTION})*\\s+(?:config\\s+(?:set|add|remove|rm)|mcp\\s+(?:add|add-json|add-from-claude-desktop|remove|rm)|plugins?\\s+(?:install|i|uninstall|remove|rm|enable|disable|update|prune|autoremove|marketplace\\s+(?:add|remove|rm|update)))\\b`, 'i');
const CODEX_OPTION = `(?:--(?:profile|cd|model|config|sandbox|ask-for-approval|enable|disable|add-dir|image|local-provider|remote|remote-auth-token-env)(?:=|\\s+)${CLI_VALUE}|-[pCmcsai]\\s*${CLI_VALUE}|--(?:search|no-alt-screen|oss|strict-config|approve-for-me|dangerously-bypass-approvals-and-sandbox|dangerously-bypass-hook-trust|yolo|worktree|no-daemon|full-auto))`;
const CODEX_CLI_WRITE = new RegExp(`\\bcodex(?:\\s+${CODEX_OPTION})*\\s+(?:plugin\\s+(?:add|remove|marketplace\\s+(?:add|remove|upgrade))|mcp\\s+(?:add|remove)|features\\s+(?:enable|disable))\\b`, 'i');

const HOME_DIR = process.env.HOME || process.env.USERPROFILE || require('os').homedir();
const CODEX_HOME = path.resolve(process.env.CODEX_HOME || path.join(HOME_DIR, '.codex'));
const CLAUDE_HOME = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(HOME_DIR, '.claude'));
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const codexPrefix = `(?:\\.codex|\\$CODEX_HOME|\\$\\{CODEX_HOME\\}|${escapeRegex(CODEX_HOME.replace(/\\/g, '/'))})`;
// Only home-anchored spellings count for the bare Claude dir: a project's own
// .claude/ is routinely copied into and listed next to unrelated deletes.
const claudePrefix = `(?:(?:~|\\$HOME|\\$\\{HOME\\})/\\.claude|\\$CLAUDE_CONFIG_DIR|\\$\\{CLAUDE_CONFIG_DIR\\}|${escapeRegex(CLAUDE_HOME.replace(/\\/g, '/'))})`;
BASH_TOKENS.push(
  { level: 'critical', id: 'codex-config', regex: new RegExp(`(?:^|[\\s'"/=])${codexPrefix}(?:/config\\.toml|/plugins(?:/[^\\s'";|&]*)?|/\\*?)?(?=[\\s'";|&]|$)`, 'i'), reason: 'Codex configuration and installed plugins control hook enforcement' },
  { level: 'critical', id: 'claude-plugins', regex: new RegExp(`\\.claude/plugins(?=[/\\s'";|&)\`]|$)|(?:^|[\\s'"=(\`])${claudePrefix}(?:/plugins(?:/[^\\s'";|&)\`]*)?|/\\*?)?(?=[\\s'";|&)\`]|$)`, 'i'), reason: 'installed plugins are the guardrails\' own code' },
  { level: 'high', id: 'codex-plugin-manifest', regex: /\.codex-plugin([/\s'"]|$)/i, reason: 'Codex plugin manifests register hooks' },
  { level: 'strict', id: 'agents-md', regex: /(^|[\s'"/=>])AGENTS(?:\.override)?\.md(?=[\s'";|&]|$)/i, reason: 'AGENTS.md instructions steer the agent' },
);

const LEVELS = { critical: 1, high: 2, strict: 3 };
const EMOJIS = { critical: '🔒', high: '🛡️', strict: '⚠️' };
const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'config-guard', ...data }) + '\n');
  } catch {}
}

// What the log keeps of a refused call: the guard, the rule and, for Bash,
// the command name alone. No argument text is logged, so a token or
// password typed into the command never reaches the log file.
function commandName(command) {
  if (typeof command !== 'string') return undefined;
  const first = command.trim().split(/\s+/)[0] || '';
  return /^[\w./-]{1,32}$/.test(first) ? path.posix.basename(first) : undefined;
}

// True when the command redirects output into a protected token:
// "> path", ">> path", "2> path", ">| path" (with optional quoting/prefix).
function redirectsInto(cmd, tokenRegex) {
  const re = new RegExp(`(^|[^<>])>{1,2}[|&]?\\s*['"]?[^'"\\s;|&]*(${tokenRegex.source})`, 'i');
  // A target glued to the operator (>hooks.json) reads like one after a space.
  return re.test(cmd.replace(/(>[|&]?)(?=[^\s>|&])/g, '$1 '));
}

// patch the program writes its target unless a --dry-run or --check follows
// it before any `--`. A command that is git diff, show, log or whatchanged
// only prints, so its --patch option and a pathspec named fix.patch do not
// count; --patch on checkout, restore or stash still writes.
const PATCH_OPTION = /(^|['"=])--?(?:no-)?patch\b/gi;
const GIT_READ     = /^\s*(?:\w+=\S*\s+)*(?:(?:sudo|command|nice|nohup|time|env)\s+)*git\b(?:\s+-(?:[Cc]\s+[^\s-]\S*|[Cc]\S+|[^\sCc]\S*))*\s+(?:diff|show|log|whatchanged)\b/i;
function patchWrites(cmd) {
  for (const piece of cmd.split(/[|;&\n#()`]/)) {
    // A pager or config value before the subcommand can still run patch.
    const git = GIT_READ.exec(piece);
    const seg = git ? git[0] : piece;
    if (!/\bpatch\b/i.test(seg)) continue;
    const words = seg.trim().split(/\s+/);
    let dryRun = false;
    for (let i = words.length - 1; i >= 0; i--) {
      const w = words[i];
      if (w === '--') dryRun = false;
      else if (w === '--dry-run' || w === '--check') dryRun = true;
      if (!/\bpatch\b/i.test(w)) continue;
      if (!/\bpatch\b/i.test(w.replace(PATCH_OPTION, '$1')) || !dryRun) return true;
    }
  }
  return false;
}

// tar -C only names the directory tar works in. It writes there when tar
// extracts, and not when it creates or lists an archive. Creating or
// appending writes the -f archive, and any mode writes the -g snapshot,
// index and volume files, so those operands are checked instead.
// --remove-files deletes what it archived.
const TAR_RUN       = /(?<![\w.])(?:tar|bsdtar)\b([\s\S]*)/i;
const TAR_CD        = /\s-[a-zA-Z]*C|\s--(?:cd|directory)\b/;
// Short options that take no argument, so a mode letter after them in one
// cluster is still a mode letter. Long options count by prefix, as GNU tar
// accepts --extr for --extract.
const TAR_NOARG     = 'ahijklmnopqvwyzABDEGJMOPQRSUWYZ';
const TAR_EXTRACT   = new RegExp(`\\s-[a-zA-Z0-9]*x|\\s--(?:ext|ge)|^\\s+[a-zA-Z]*x`);
const TAR_MODE      = new RegExp(`\\s-[${TAR_NOARG}]*[ctruA]|\\s--(?:create|list|append|update|catenate|concatenate|delete)\\b|^\\s+[a-zA-Z]*[ctruA]`);
const TAR_ARCHIVING = new RegExp(`\\s-[${TAR_NOARG}]*[cruA]|\\s--(?:create|append|update|catenate|concatenate|delete)\\b|^\\s+[a-zA-Z]*[cruA]`);
// Shell words with quotes and backslashes resolved, so a quoted path with
// spaces is judged whole. Unquoted separators end the list.
function shellWords(text) {
  const words = [];
  let cur = '', quote = '', inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(text[i + 1] || '')) cur += text[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; inWord = true; continue; }
    if (c === '\\') { cur += text[++i] || ''; inWord = true; continue; }
    if (/\s/.test(c)) { if (inWord) words.push(cur); cur = ''; inWord = false; continue; }
    cur += c; inWord = true;
  }
  if (inWord) words.push(cur);
  return words;
}

// Split at ; | & and newlines that are not inside quotes.
function unquotedSegments(cmd) {
  const out = [];
  let cur = '', quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"') { cur += c + (cmd[i + 1] || ''); i++; continue; } cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[i + 1] || ''); i++; continue; }
    if (/[;&|\n]/.test(c)) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

// The files a tar call writes besides its directory: the -f archive and the
// -g, --listed-incremental, --index-file and --volno-file targets. A short
// option takes the rest of its word, or the next word when nothing is left.
function tarOutputs(args) {
  const words = shellWords(args);
  const archive = [], side = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const long = w.match(/^--(file|listed-incremental|index-file|volno-file)(?:=(.*))?$/);
    if (long) {
      const v = long[2] !== undefined ? long[2] : words[i + 1];
      if (v !== undefined) (long[1] === 'file' ? archive : side).push(v);
      continue;
    }
    const dashless = i === 0 && /^[a-zA-Z]+$/.test(w) && !w.startsWith('-');
    if (dashless) {
      if (w.includes('f') && words[1] !== undefined) archive.push(words[1]);
      continue;
    }
    if (!/^-[^-]/.test(w)) continue;
    for (const [letter, list] of [['f', archive], ['g', side]]) {
      const at = w.indexOf(letter, 1);
      if (at < 0 || !/^[a-zA-Z]*$/.test(w.slice(1, at))) continue;
      const rest = w.slice(at + 1);
      const v = rest || words[i + 1];
      if (v !== undefined) list.push(v);
    }
  }
  return { archive, side };
}

// Added to a tar or unzip command rewritten after a cd: the folder the
// shell is in, used as the destination when the command names none. It
// starts with a control character, so no typed word can look like it.
const CD_MARK = '\u0001cd=';

// The member names a tar extraction writes, given on its command line.
// Options that take a value skip it (attached or as the next word); with
// -O or --to-stdout nothing is written. A long option not known to take a
// value is treated as a flag, so its next word counts as a member. Also
// returns --strip-components, and whether a rename option makes the
// destination unknown.
const TAR_VALUE = 'bCfFgHIKLNTVX';
const TAR_LONG_VALUE = /^--(?:file|directory|files-from|exclude|exclude-from|transform|xform|owner|group|mode|mtime|newer|newer-mtime|after-date|listed-incremental|index-file|volno-file|label|rsh-command|use-compress-program|to-command|info-script|new-volume-script|starting-file|tape-length|blocking-factor|record-size|format|quoting-style|strip-components|strip|suffix|level|sparse-version|pax-option|owner-map|group-map|warning|checkpoint-action)$/;
function tarExtraction(args) {
  const words = shellWords(args);
  const members = [];
  let options = true, strip = 0, renamed = false, dest = '', shell = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith(CD_MARK)) { shell = w.slice(CD_MARK.length); continue; }
    if (!options || w === '-' || !w.startsWith('-')) {
      if (options && i === 0 && /^[a-zA-Z]+$/.test(w)) {
        if (w.includes('O')) return { members: [] };
        let next = i;
        for (const c of w) if (TAR_VALUE.includes(c)) { next++; if (c === 'C' && words[next] !== undefined) dest = words[next]; }
        i = next;
        continue;
      }
      members.push(w);
      continue;
    }
    if (w === '--') { options = false; continue; }
    if (w.startsWith('--')) {
      if (/^--to-(?:stdout|command)\b/.test(w)) return { members: [] };
      const st = w.match(/^--strip(?:-c[a-z-]*)?(?:=(.*))?$/);
      if (st) {
        const v = st[1] !== undefined ? st[1] : words[++i];
        if (/^\d{1,3}$/.test(v || '')) strip = Number(v); else renamed = true;
        continue;
      }
      if (/^--(?:transform|xform)\b/.test(w)) renamed = true;
      const dir = w.match(/^--directory(?:=(.*))?$/);
      if (dir) { dest = dir[1] !== undefined ? dir[1] : (words[++i] || ''); continue; }
      if (TAR_LONG_VALUE.test(w)) i++;
      continue;
    }
    for (let k = 1; k < w.length; k++) {
      if (w[k] === 'O') return { members: [] };
      // bsdtar's -s rewrites member names.
      if (w[k] === 's') renamed = true;
      if (TAR_VALUE.includes(w[k])) {
        const value = k === w.length - 1 ? words[++i] : w.slice(k + 1);
        if (w[k] === 'C' && value !== undefined) dest = value;
        break;
      }
    }
  }
  return { members, strip, renamed, dest: dest || shell };
}

// The members an unzip call extracts: the words after the archive name, up
// to -x. -l, -t, -v, -z, -Z, -p and -c list, test or print without writing.
// -j drops the folders, so each member lands under its own name.
function unzipExtraction(args) {
  const words = shellWords(args);
  const members = [];
  let archive = false, excluding = false, junk = false, dest = '', folderStop = false, shell = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith(CD_MARK)) { shell = w.slice(CD_MARK.length); continue; }
    if (w.startsWith('-') && w !== '-') {
      excluding = false;
      for (let k = 1; k < w.length; k++) {
        const c = w[k];
        if ('ltvzZpc'.includes(c)) return { members: [] };
        if (c === 'j') junk = true;
        if (c === 'W') folderStop = true;
        if (c === 'x') { excluding = true; break; }
        if ('dPOI'.includes(c)) {
          const value = k === w.length - 1 ? words[++i] : w.slice(k + 1);
          if (c === 'd' && value !== undefined) dest = value;
          break;
        }
      }
      continue;
    }
    if (excluding) continue;
    if (!archive) { archive = true; continue; }
    members.push(w);
  }
  return { members, junk, dest: dest || shell, folderStop };
}

function unzipWrites(cmd) {
  for (const seg of cmd.split(/[|;&]/)) {
    const m = /\bunzip\b/i.exec(seg);
    if (m && /\s-[a-zA-Z]*[dxC]\b/i.test(seg.slice(m.index + m[0].length))) return true;
  }
  return false;
}

// Archive-side wildcards: * and ? match any character, / included, a
// [...] class one character, \ escapes. A pattern compiles to a list of
// steps for a small automaton, so whether it can match a name of a given
// shape is decided without listing names.
// With unzip -W, * and ? stop at a / and ** crosses folders.
function globSteps(glob, folderStop = false) {
  const steps = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      const wide = !folderStop || glob[i + 1] === '*';
      while (glob[i + 1] === '*') i++;
      const last = steps[steps.length - 1];
      if (last && last.star) last.wide = last.wide || wide;
      else steps.push({ star: true, wide });
      continue;
    }
    if (c === '?') { steps.push({ test: (ch) => !folderStop || ch !== '/' }); continue; }
    if (c === '\\' && i + 1 < glob.length) { const lit = glob[++i]; steps.push({ test: (ch) => ch === lit, lit }); continue; }
    if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end > 0) {
        let body = glob.slice(i + 1, end);
        const neg = body[0] === '!' || body[0] === '^';
        if (neg) body = body.slice(1);
        const has = (ch) => {
          for (let k = 0; k < body.length; k++) {
            if (body[k + 1] === '-' && k + 2 < body.length) { if (ch >= body[k] && ch <= body[k + 2]) return true; k += 2; }
            else if (body[k] === ch) return true;
          }
          return false;
        };
        steps.push({ test: (ch) => has(ch) !== neg });
        i = end;
        continue;
      }
    }
    steps.push({ test: (ch) => ch === c, lit: c });
  }
  return steps;
}

function globClose(steps, states) {
  const out = new Set(states);
  for (const s of states) for (let k = s; k < steps.length && steps[k].star; k++) out.add(k + 1);
  return out;
}

function globStep(steps, states, ch) {
  const next = new Set();
  for (const s of states) {
    if (s >= steps.length) continue;
    if (steps[s].star) { if (steps[s].wide || ch !== '/') next.add(s); }
    else if (steps[s].test(ch)) next.add(s + 1);
  }
  return globClose(steps, next);
}

// States the pattern can be in after some name that is empty or ends in a
// folder, when that leading name may be anything.
function globAnyFolder(steps) {
  const atFolder = globClose(steps, [0]);
  const seen = new Set();
  const queue = [...atFolder].map((s) => [s, true]);
  while (queue.length) {
    const [s, slash] = queue.pop();
    const key = `${s}:${slash}`;
    if (seen.has(key) || s >= steps.length) continue;
    seen.add(key);
    const step = steps[s];
    let moves;
    if (step.star) moves = step.wide ? [[s, true], [s, false]] : [[s, false]];
    else if (step.lit !== undefined) moves = [[s + 1, step.lit === '/']];
    else moves = step.test('/') ? [[s + 1, true], [s + 1, false]] : [[s + 1, false]];
    for (const [to, sl] of moves) {
      for (const t of globClose(steps, [to])) {
        if (sl) atFolder.add(t);
        queue.push([t, sl]);
      }
    }
  }
  return atFolder;
}

// Whether the pattern can match prefix + mid + suffix, where the prefix is
// empty ('none') or any folders ('any'), and the suffix is empty ('none')
// or anything ('any').
function globCan(glob, prefix, mid, suffix) {
  const { steps } = glob;
  let states = prefix === 'any' ? glob.anyFolder : glob.start;
  for (const ch of mid) {
    states = globStep(steps, states, ch);
    if (!states.size) return false;
  }
  return suffix === 'any' ? states.size > 0 : states.has(steps.length);
}

// Protected paths an archive member could land on, at any folder depth. A
// folder covers itself and everything under it; a file only its own name.
const PROTECTED_FORMS = [
  ['.claude/settings.json', false], ['.claude/settings.local.json', false], ['managed-settings.json', false],
  ['.claude/hooks', true], ['hooks.json', false], ['.mcp.json', false], ['.claude.json', false],
  ['.claude-plugin', true], ['.codex-plugin', true], ['CLAUDE.md', false], ['CLAUDE.local.md', false],
  ['AGENTS.md', false], ['AGENTS.override.md', false], ['.claude/rules', true], ['.claude/agents', true],
  ['.claude/commands', true], ['.claude/plugins', true], ['.claude/subagent-spawn-cap', true],
];

// Where each extracted member lands: the -C or -d folder, then the member
// after --strip-components or -j. A member whose destination cannot be
// known is judged by its own name.
function archiveExtractions(cmd) {
  const found = [];
  // A destination built from an expansion is unknown: judge members as named.
  const known = (dest) => (/[$`()]/.test(dest || '') ? '' : dest || '');
  for (const seg of unquotedSegments(cmd.replace(/\\\r?\n/g, ' '))) {
    const tar = TAR_RUN.exec(seg);
    if (tar && TAR_EXTRACT.test(tar[1])) {
      const x = tarExtraction(tar[1]);
      for (const m of x.members) found.push({ member: m, strip: x.renamed ? 0 : x.strip, junk: false, dest: known(x.dest), folderStop: false });
    }
    const zip = /(?<![\w.])unzip\b([\s\S]*)/i.exec(seg);
    if (zip) {
      const x = unzipExtraction(zip[1]);
      for (const m of x.members) found.push({ member: m, strip: 0, junk: x.junk, dest: known(x.dest), folderStop: x.folderStop });
    }
  }
  return found;
}

function homePath(p) {
  return /[$`]/.test(p) ? p : p.replace(/^~(?=\/|$)/, HOME_DIR);
}

function landing(member, strip, junk, dest) {
  const into = (rel) => (dest ? joinDir(homePath(dest), rel) || rel : rel);
  // A name built from a variable cannot be followed through the strip.
  if (/[$`]/.test(member)) return into(joinDir('', member));
  const named = homePath(member).replace(/(.)\/+$/, '$1');
  const parts = joinDir('', named).split('/').filter((p) => p !== '');
  if (junk) return parts.length ? into(parts[parts.length - 1]) : null;
  if (parts.length <= strip) return null;
  const rel = parts.slice(strip).join('/');
  return into(named.startsWith('/') && !strip ? '/' + rel : rel);
}

// Whether a wildcard member can land on a protected form, given where the
// extraction writes and how it renames members.
function globLands(glob, strip, junk, dest, form, folder) {
  const deep = strip > 0 ? 'any' : 'none';
  const covers = (prefix, rest) => (folder
    ? globCan(glob, prefix, rest + '/', 'any') || globCan(glob, prefix, rest, 'none')
    : globCan(glob, prefix, rest, 'none'));
  // The form at any depth inside the member.
  if (!junk && covers('any', form)) return true;
  if (junk && !form.includes('/') && globCan(glob, 'any', form, 'none')) return true;
  // The form starting inside the destination folder.
  const d = dest ? joinDir('', homePath(dest)).split('/').filter(Boolean) : [];
  const f = form.split('/');
  for (let k = 1; k <= Math.min(d.length, f.length); k++) {
    if (d.slice(d.length - k).join('/') !== f.slice(0, k).join('/')) continue;
    const rest = f.slice(k).join('/');
    if (!rest) {
      if (folder) return true;
      continue;
    }
    if (junk) {
      if (!rest.includes('/') && globCan(glob, 'any', rest, folder ? 'any' : 'none')) return true;
    } else if (covers(deep, rest)) return true;
  }
  return false;
}

// The protected-path rule an extraction writes, if any.
function archiveWrite(cmd, threshold, tokens) {
  const found = archiveExtractions(cmd);
  if (!found.length) return null;
  const active = tokens.filter((t) => LEVELS[t.level] <= threshold);
  const forms = PROTECTED_FORMS
    .map(([form, folder]) => [form, folder, active.find((t) => t.regex.test(' ' + (folder ? form + '/x' : form)))])
    .filter(([, , t]) => t);
  const seen = new Set();
  for (const { member, strip, junk, dest, folderStop } of found) {
    const key = `${strip}:${junk}:${folderStop}:${dest}:${member}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!/[*?[]/.test(member)) {
      const to = landing(member, strip, junk, dest);
      const hit = to && active.find((t) => t.regex.test(' ' + to));
      if (hit) return hit;
      continue;
    }
    // The pattern text itself is still judged as a path, as before.
    const named = active.find((t) => t.regex.test(' ' + member));
    if (named) return named;
    // A pattern this long is not worth the work of judging: refuse it.
    if (member.length > 512 && forms.length) return forms[0][2];
    const steps = globSteps(member, folderStop);
    const glob = { steps, start: globClose(steps, [0]), anyFolder: globAnyFolder(steps) };
    for (const [form, folder, t] of forms) if (globLands(glob, strip, junk, dest, form, folder)) return t;
  }
  return null;
}

// An archive extraction that writes a .claude folder by name.
function extractsClaudeDir(cmd) {
  return archiveExtractions(cmd).some(({ member, strip, junk, dest }) => {
    if (/[*?[]/.test(member) && CLAUDE_DIR_OPERAND.test(' ' + member)) return true;
    const to = landing(member, strip, junk, dest);
    return to !== null && CLAUDE_DIR_OPERAND.test(' ' + to);
  });
}

function tarWrites(cmd, tokenRegex) {
  for (const seg of cmd.split(/[|;&]/)) {
    const m = /\b(?:tar|bsdtar)\b/i.exec(seg);
    if (m && /\s-[a-zA-Z]*[dx]\b/i.test(seg.slice(m.index + m[0].length))) return true;
  }
  const named = (list) => list.some((v) => tokenRegex.test(' ' + v));
  for (const seg of unquotedSegments(cmd.replace(/\\\r?\n/g, ' '))) {
    const m = TAR_RUN.exec(seg);
    if (!m) continue;
    const args = m[1];
    const extracts = TAR_EXTRACT.test(args);
    if (extracts ? TAR_CD.test(args) || /\s-[a-zA-Z]*c\b/i.test(args) : TAR_CD.test(args) && !TAR_MODE.test(args)) return true;
    const { archive, side } = tarOutputs(args);
    if (/\s--rem/.test(args) || named(side)) return true;
    if (!extracts && TAR_ARCHIVING.test(args) && named(archive)) return true;
  }
  return false;
}

// The typed path plus its symlink-resolved form: a write through
// `ln -s ~/.claude /tmp/x` must be judged by where it really lands. When the
// file does not exist yet, resolve its nearest existing ancestor.
function resolveCandidates(filePath) {
  const candidates = [filePath];
  try {
    candidates.push(fs.realpathSync.native(filePath));
  } catch {
    let ancestor = path.dirname(filePath);
    while (true) {
      try {
        candidates.push(path.join(fs.realpathSync.native(ancestor), path.relative(ancestor, filePath)));
        break;
      } catch {}
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  return [...new Set(candidates)];
}

// A classic install can keep a hook script anywhere, so the scripts that the
// user, project and managed settings register as hook commands are protected
// wherever they live. Words with an expansion other than ~, $HOME or
// $CLAUDE_PROJECT_DIR are skipped: their target cannot be known here.
const REGISTERED_HOOK = { level: 'critical', id: 'hook-script', reason: 'a script registered as a hook is a guardrail itself' };

function settingsFiles(project) {
  const files = [path.join(CLAUDE_HOME, 'settings.json'), path.join(CLAUDE_HOME, 'settings.local.json'),
    path.join(project, '.claude', 'settings.json'), path.join(project, '.claude', 'settings.local.json')];
  if (process.platform === 'darwin') files.push('/Library/Application Support/ClaudeCode/managed-settings.json');
  else if (process.platform === 'win32') files.push('C:\\Program Files\\ClaudeCode\\managed-settings.json');
  else files.push('/etc/claude-code/managed-settings.json');
  return files;
}

// One hook call is one process, so the settings are read once per project.
const hookScriptCache = new Map();
const MAX_SETTINGS_BYTES = 1024 * 1024;
const SCRIPT_EXT = /\.(?:[cm]?js|ts|py|sh|bash|zsh|rb|pl|php)$/i;

function readSettings(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SETTINGS_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// The code a hook command runs: each simple command's program when it is a
// path, or an interpreter's script operand (node gate.js, bash ~/g.sh).
// Other arguments and redirect targets are data the hook reads or writes.
const INTERPRETERS = /^(?:node|nodejs|deno|bun|tsx|ts-node|python[0-9.]*|bash|sh|zsh|dash|ksh|ruby|perl|php)$/;

function hookScriptWords(command) {
  const found = [];
  for (const simple of command.split(/&&|\|\||[;|\n]/)) {
    const words = simple.match(/\d*[<>]{1,2}&?|"[^"]*"|'[^']*'|[^\s"';|&<>()]+/g) || [];
    const plain = [];
    for (let i = 0; i < words.length; i++) {
      if (/^\d*[<>]/.test(words[i])) { i++; continue; }
      plain.push(words[i]);
    }
    let i = 0;
    while (i < plain.length && /^[A-Za-z_]\w*=/.test(plain[i])) i++;
    const program = (plain[i] || '').replace(/^(["'])(.*)\1$/s, '$2');
    if (!program) continue;
    if (/[\\/]/.test(program) || SCRIPT_EXT.test(program)) { found.push(plain[i]); continue; }
    if (!INTERPRETERS.test(path.basename(program))) continue;
    for (i++; i < plain.length; i++) {
      if (/^-[ce]$/.test(plain[i])) break;
      if (plain[i].startsWith('-')) continue;
      found.push(plain[i]);
      break;
    }
  }
  return found;
}

function registeredHookScripts(cwd = process.cwd()) {
  const project = path.resolve(process.env.CLAUDE_PROJECT_DIR || cwd || process.cwd());
  if (hookScriptCache.has(project)) return hookScriptCache.get(project);
  const scripts = new Set();
  for (const file of settingsFiles(project)) {
    const settings = readSettings(file);
    const events = settings && typeof settings.hooks === 'object' && settings.hooks ? Object.values(settings.hooks) : [];
    for (const groups of events) {
      for (const group of Array.isArray(groups) ? groups : []) {
        for (const hook of Array.isArray(group && group.hooks) ? group.hooks : []) {
          if (typeof (hook && hook.command) !== 'string') continue;
          for (const word of hookScriptWords(hook.command)) {
            const expanded = word.replace(/^(["'])(.*)\1$/s, '$2')
              .replace(/^~(?=[\\/])/, HOME_DIR)
              .replace(/\$(?:HOME|\{HOME\})(?=[\\/])/g, HOME_DIR)
              .replace(/\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})(?=[\\/])/g, project);
            if (/[$`*?]/.test(expanded)) continue;
            for (const p of resolveCandidates(path.resolve(project, expanded))) scripts.add(p.replace(/\\/g, '/'));
          }
        }
      }
    }
  }
  hookScriptCache.set(project, [...scripts]);
  return hookScriptCache.get(project);
}

const hookTokenCache = new Map();

// Shell spellings of the registered scripts: the absolute path, ~ and $HOME
// forms under the home directory, and paths relative to the working
// directory (scripts/check.js, ./scripts/check.js).
function registeredHookTokens(cwd = process.cwd()) {
  const scripts = registeredHookScripts(cwd);
  if (hookTokenCache.has(scripts)) return hookTokenCache.get(scripts);
  const home = HOME_DIR.replace(/\\/g, '/');
  const here = path.resolve(cwd || process.cwd()).replace(/\\/g, '/');
  const tokens = scripts.map((script) => {
    const spellings = [escapeRegex(script)];
    if (script.startsWith(`${home}/`)) {
      const rest = escapeRegex(script.slice(home.length));
      spellings.push(`~${rest}`, `\\$HOME${rest}`, `\\$\\{HOME\\}${rest}`);
    }
    if (script.startsWith(`${here}/`)) {
      const rel = escapeRegex(script.slice(here.length + 1));
      spellings.push(`(?:\\./)?${rel}`);
    }
    return { ...REGISTERED_HOOK, regex: new RegExp(`(?:^|[\\s'"=(\`])(?:${spellings.join('|')})(?=[\\s'";|&)\`]|$)`) };
  });
  hookTokenCache.set(scripts, tokens);
  return tokens;
}

// Check for Edit/MultiEdit/Write file paths - unit-testable (touches the
// filesystem only to resolve symlinks; unresolvable paths check as typed).
function checkFilePath(filePath, safetyLevel = SAFETY_LEVEL, cwd = process.cwd()) {
  if (!filePath) return { blocked: false };
  const threshold = LEVELS[safetyLevel] || 2;
  const homes = resolveCandidates(CODEX_HOME).map((p) => p.replace(/\\/g, '/'));
  const claudeHomes = resolveCandidates(CLAUDE_HOME).map((p) => p.replace(/\\/g, '/'));
  const hookScripts = registeredHookScripts(cwd);
  for (const raw of resolveCandidates(path.resolve(cwd, filePath))) {
    const candidate = raw.replace(/\\/g, '/');
    if (homes.some((home) => candidate === home || candidate === `${home}/config.toml` || candidate === `${home}/plugins` || candidate.startsWith(`${home}/plugins/`))) {
      return { blocked: true, id: 'codex-config', level: 'critical', reason: 'Codex configuration and installed plugins control hook enforcement' };
    }
    if (claudeHomes.some((home) => candidate === `${home}/plugins` || candidate.startsWith(`${home}/plugins/`))) {
      return { blocked: true, id: 'claude-plugins', level: 'critical', reason: 'installed plugins are the guardrails\' own code' };
    }
    if (hookScripts.includes(candidate)) {
      const { level, id, reason } = REGISTERED_HOOK;
      return { blocked: true, id, level, reason };
    }
    for (const p of PROTECTED_PATHS) {
      if (LEVELS[p.level] <= threshold && p.regex.test(candidate)) {
        return { blocked: true, id: p.id, level: p.level, reason: p.reason };
      }
    }
  }
  return { blocked: false };
}

// A heredoc fed to cat or tee is text going into a file or an argument (a
// report, a commit or PR body), the same as a Write tool call, whose content
// this guard never inspects either. Dropping that body keeps a path that is
// only mentioned there from pairing with a verb word like "install" or "rm".
// Only two whole-command shapes qualify, built from plain words (no
// expansions, comments or operators), so a quote or comment cannot fake the
// heredoc start and nothing can run after it:
//   cat > report.md <<'EOF' ... EOF
//   git commit -m "$(cat <<'EOF' ... EOF
//   )"
// An unquoted delimiter qualifies only when the body has no $ or backtick,
// since the shell would expand those.
const WORD = /(?:[\w./=:@+,%~^-]|"[^"$`\\\n]*"|'[^'\n]*')+/.source;
const DELIM = /<<-?[ \t]*(['"]?)(?<delim>[A-Za-z_][\w.-]*)\1/.source;
const CAT_HEREDOC = new RegExp(`^\\s*(?:cat|tee)(?:\\s+(?:>{1,2}\\s*)?${WORD})*\\s+${DELIM}(?:\\s+(?:>{1,2}\\s*)?${WORD})*\\s*$`);
const GIT_HEREDOC = new RegExp(`^\\s*(?:(?:git|gh)(?:\\s+${WORD})*\\s*&&\\s*)*(?:git|gh)(?:\\s+${WORD})*\\s+(?:${WORD})?"\\$\\(cat\\s+${DELIM}\\s*$`);
const GIT_HEREDOC_CLOSE = new RegExp(`^\\s*\\)"(?:\\s+${WORD})*\\s*$`);

function stripTextHeredocs(cmd) {
  const lines = cmd.split('\n');
  const cat = CAT_HEREDOC.exec(lines[0]);
  const m = cat || GIT_HEREDOC.exec(lines[0]);
  if (!m) return cmd;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === m.groups.delim);
  if (end < 0) return cmd;
  if (!m[1] && /[$`]/.test(lines.slice(1, end).join('\n'))) return cmd;
  const rest = lines.slice(end + 1).filter((l) => l.trim());
  const closes = cat ? rest.length === 0 : rest.length === 1 && GIT_HEREDOC_CLOSE.test(rest[0]);
  return closes ? [lines[0], ...rest].join('\n') : cmd;
}

// Commands of one Bash call, split at ; && || | & newlines and parentheses
// outside quotes. Enough to pair a verb with its own operands and to follow
// cd; not a shell parser.
function shellSegments(cmd) {
  const out = [];
  let cur = '', quote = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = ''; cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[i + 1] || ''); i++; continue; }
    if (/[;&|\n()]/.test(c) && !(c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>'))) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// Deleting or moving a project's .claude folder itself, or everything in it,
// removes its settings and hooks. Only the verb's own command counts, so
// copying .claude elsewhere next to an unrelated rm still passes.
const CLAUDE_DIR_OPERAND = /(?:^|\s)["']?(?:[^\s"';|&()]*\/)?\.claude\/?\*?["']?(?=\s|$)/;
const WRAPPERS = /^(?:(?:sudo|command|env|nice|nohup|time)\s+(?:-\S+\s+)*)*/i;

// Shell words of a command with their raw end offsets; quotes are removed.
function rawWords(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    const start = i;
    let value = '', quote = '';
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) { if (c === quote) quote = ''; else value += c; continue; }
      if (/\s/.test(c)) break;
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '\\') { value += text[++i] || ''; continue; }
      value += c;
    }
    out.push({ start, end: i, value });
  }
  return out;
}

// git's global options before the subcommand: -C <dir> moves where paths
// are read, and -c, --git-dir, --work-tree, --namespace, --super-prefix and
// --config-env take a value. Returns the subcommand, where it ends, the -C
// folders and whether any other value-taking option was given.
const GIT_VALUE_OPTION = /^--(?:git-dir|work-tree|namespace|super-prefix|config-env)$/;
function gitHead(text) {
  const words = rawWords(text);
  if (!words.length || !/(?:^|\/)git$/i.test(words[0].value)) return null;
  const dirs = [];
  let other = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i], v = w.value;
    if (v === '-C' || v === '-c' || GIT_VALUE_OPTION.test(v)) {
      const val = words[++i];
      if (!val) return null;
      if (v === '-C') dirs.push(val); else other = true;
      continue;
    }
    if (/^-C./.test(v)) { dirs.push({ start: w.start + 2, end: w.end, value: v.slice(2) }); continue; }
    if (/^-c./.test(v) || /^--(?:git-dir|work-tree|namespace|super-prefix|config-env)=/.test(v)) { other = true; continue; }
    if (v.startsWith('-')) continue;
    return { sub: v, end: w.end, dirs, other };
  }
  return null;
}

// Files git writes through an output option: --output on diff, log, show
// and the other diff commands, -o and --output-directory on format-patch,
// -o or --output on archive, and the file git bundle create writes. Paths
// after git -C <dir> resolve there.
// Subcommands that reject --output as an unknown option (checked against
// git 2.x), so a search pattern or message that reads --output=... is
// data. blame, cherry-pick, revert, shortlog, reflog and rev-list do open
// an --output file, so they are not listed.
const GIT_NO_OUTPUT = /^(?:grep|commit|add|rm|mv|status|checkout|switch|restore|branch|tag|fetch|pull|push|merge|rebase|reset|clone|init|config|remote|cat-file|ls-files|ls-tree|rev-parse|show-ref|clean|gc|describe|notes)$/i;
// Options of diff and log whose value is the next word.
const GIT_TEXT_VALUE = /^(?:--grep|--author|--committer|--grep-reflog|-S|-G)$/;
// Wrappers that run the next command, with the options that take a value.
// An option a wrapper is not known to have is tried both ways, as a flag
// and as taking the next word, so the command after it is never missed.
const WRAPPER_VALUE = {
  sudo: /^-[ugpCDrtTURh]$|^--(?:user|group|prompt|close-from|chdir|role|type|command-timeout|other-user|chroot|host)$/,
  doas: /^-[uC]$/,
  env: /^-[uCPS]$|^--(?:unset|chdir|split-string)$/,
  command: null,
  exec: /^-a$/,
  nice: /^-n$|^--adjustment$/,
  nohup: null,
  time: /^-[fo]$|^--(?:format|output)$/,
  timeout: /^-[sk]$|^--(?:signal|kill-after)$/,
  // -e, -i and -l take their value only when attached.
  xargs: /^-[aEILnPsd]$|^--(?:arg-file|max-args|max-procs|max-chars|delimiter|process-slot-var)$/,
};
const WRAPPER_POSITIONAL = { timeout: 1 };
function commandStarts(words, i = 0, budget = { n: 16 }) {
  const out = [];
  for (;;) {
    while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i].value)) i++;
    if (i >= words.length) return out;
    const name = path.posix.basename(words[i].value);
    if (!(name in WRAPPER_VALUE)) { out.push(i); return out; }
    const takes = WRAPPER_VALUE[name];
    let j = i + 1;
    while (j < words.length) {
      const v = words[j].value;
      if (v === '--') { j++; break; }
      if (!v.startsWith('-') || v === '-') break;
      if (v.includes('=') && v.startsWith('--')) { j++; continue; }
      if (takes && takes.test(v)) { j += 2; continue; }
      // An unknown option: also try it as taking a value, a bounded number
      // of times; the path that reads it as a flag always continues.
      if (budget.n-- > 0) out.push(...commandStarts(words, j + 2, budget));
      j++;
    }
    i = j + (WRAPPER_POSITIONAL[name] || 0);
  }
}

// The git commands a segment runs, each from its git word, after any
// wrappers, their options and assignments.
function gitCommandTexts(seg) {
  const words = rawWords(seg);
  return [...new Set(commandStarts(words))]
    .filter((k) => k < words.length && /(?:^|\/)git$/i.test(words[k].value))
    .map((k) => seg.slice(words[k].start));
}

function gitOutputs(cmd) {
  const out = [];
  for (const seg of unquotedSegments(cmd.replace(/\\\r?\n/g, ' '))) for (const rest of gitCommandTexts(seg.trim())) {
    const git = gitHead(rest);
    if (!git || GIT_NO_OUTPUT.test(git.sub)) continue;
    let dir = '';
    for (const d of git.dirs) dir = joinDir(dir, d.value);
    const shortO = /^(?:format-patch|archive)$/i.test(git.sub);
    const words = shellWords(rest.slice(git.end));
    // Both the path as typed and its normalised form, in the -C folder.
    const at = (v) => { out.push(v); const n = joinDir(dir, v); if (n) out.push(n); };
    // After a cd the rewritten command reads dir/create, so match the last part.
    if (/^bundle$/i.test(git.sub) && /(?:^|\/)create$/.test(words[0] || '')) {
      // The file is the first operand after the options. A separate
      // --version value may stand before it, so the next operand counts too.
      let separate = false;
      for (let i = 1; i < words.length; i++) {
        const w = words[i];
        if (w === '--version') { separate = true; continue; }
        if (w.startsWith('-') && w !== '-' && w !== '--') continue;
        if (w === '--') { if (words[i + 1] !== undefined) at(words[i + 1]); break; }
        at(w);
        if (!separate) break;
        separate = false;
      }
    }
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w === '--') break;
      if (GIT_TEXT_VALUE.test(w)) { i++; continue; }
      let v;
      const long = w.match(/^--(output|output-d[a-z-]*)(?:=(.*))?$/);
      if (long) v = long[2] !== undefined ? long[2] : words[++i];
      else if (shortO && /^-o/.test(w)) v = w.length > 2 ? w.slice(2) : words[++i];
      if (v === undefined) continue;
      at(v);
    }
  }
  return out;
}

// The protected-path rule a git output option writes, if any.
function gitWrite(cmd, threshold, tokens) {
  if (!/git/i.test(cmd)) return null;
  const outputs = gitOutputs(cmd);
  for (const t of tokens) {
    if (LEVELS[t.level] <= threshold && outputs.some((v) => t.regex.test(' ' + v))) return t;
  }
  return null;
}

// The removal or move a segment runs, past wrappers and git's global options.
function dirMutation(seg) {
  const rest = seg.slice(seg.match(WRAPPERS)[0].length);
  const plain = rest.match(/^(rm|unlink|trash|shred|mv)\b/i);
  if (plain) return { move: /^mv$/i.test(plain[1]), args: rest.slice(plain[0].length), dir: '', other: false };
  const git = gitHead(rest);
  if (!git || !/^(?:rm|mv)$/i.test(git.sub)) return null;
  let dir = '', unknown = false;
  for (const d of git.dirs) {
    if (/[$`]/.test(d.value)) unknown = true;
    dir = !dir || d.value.startsWith('/') || /^~(?:\/|$)/.test(d.value) ? d.value : `${dir}/${d.value}`;
  }
  return { move: /^mv$/i.test(git.sub), args: rest.slice(git.end), dir, other: git.other || unknown };
}

// Moving files into an existing .claude folder does not remove it: judge
// where each source lands instead. Anything unclear (globs, expansions,
// -T, a missing folder that mv would create by renaming) counts as removal.
// With judgeMoves off, a move into a .claude folder is left for the pass
// that knows the folder the move runs in; a removal is still refused.
function claudeDirChange(cmd, cwd, judgeMoves = true) {
  const landings = [];
  for (const seg of shellSegments(cmd)) {
    const op = dirMutation(seg);
    if (!op) continue;
    const { args } = op;
    if (!CLAUDE_DIR_OPERAND.test(args)) continue;
    // Other git options can move the work tree, so such a move stays refused.
    const into = op.move && !op.other ? movesIntoClaudeDir(args, cwd, judgeMoves, op.dir) : null;
    if (!into) return true;
    landings.push(...into);
  }
  return landings;
}

function movesIntoClaudeDir(args, cwd, judge = true, inDir = '') {
  if (/[`$*?[\]{}\\<>]/.test(args)) return null;
  const words = rawWords(args).map((w) => w.value);
  if (words.some((w) => !w)) return null;
  const operands = [];
  let target = null, options = true;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (options && w === '--') { options = false; continue; }
    if (options && w.startsWith('-') && w !== '-') {
      if (w === '-T' || w === '--no-target-directory') return null;
      const t = w.match(/^-t(.*)$|^--target-directory(?:=(.*))?$/);
      if (t) { target = (t[1] || t[2]) || words[++i]; continue; }
      if (w === '-S' || w === '--suffix') i++;
      continue;
    }
    operands.push(w);
  }
  const dest = target || operands.pop();
  const isDir = (w) => CLAUDE_DIR_OPERAND.test(` ${w}`);
  if (!dest || !operands.length || !isDir(dest) || /\*$/.test(dest) || operands.some(isDir)) return null;
  if (!judge) return [];
  const home = (p) => p.replace(/^~(?=\/|$)/, HOME_DIR);
  const abs = path.resolve(cwd || process.cwd(), home(inDir), home(dest));
  try { if (!fs.statSync(abs).isDirectory()) return null; } catch { return null; }
  const base = (inDir && !/^[/~]/.test(dest) ? `${inDir}/` : '') + dest.replace(/\/+$/, '');
  const out = [];
  for (const src of operands) {
    const name = path.posix.basename(src.replace(/\/+$/, ''));
    if (!name || name === '.' || name === '..') return null;
    out.push(`mv ${src} ${base}/${name}`);
  }
  return out;
}

// After `cd .claude` or `cd ~/.codex`, a bare `settings.json` or `hooks` is
// the protected path. Later relative words are rewritten with the directory
// in front, and the rewritten command is checked as well. The command name
// of each segment is left alone. A cd inside ( ) or $( ) ends with it, a cd
// in the background or before a pipe never moves the shell, and relative
// cds build on the directory before them. A cd at the end of a pipe moves
// zsh's shell but not bash's, so both directories are checked.
const CD_SEGMENT = /^(?:cd|pushd)(?:\s+-[LPe@]+)*\s+(?:--\s+)?(["']?)([^\s"';|&()]+)\1$/;
const HOME_START = /^(?:~|\$HOME|\$\{HOME\})(?:\/|$)/;

function shellSteps(cmd) {
  const out = [];
  let cur = '', quote = '';
  const flush = () => { const t = cur.trim(); if (t) out.push({ seg: t }); cur = ''; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = ''; cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[i + 1] || ''); i++; continue; }
    if (c === '(' || c === ')') { flush(); out.push({ paren: c }); continue; }
    if ((c === '&' && (cmd[i - 1] === '>' || cmd[i + 1] === '>')) || (c === '|' && cmd[i - 1] === '>')) { cur += c; continue; }
    if (/[;&|\n]/.test(c)) {
      let op = c;
      if ((c === '&' || c === '|' || c === ';') && cmd[i + 1] === c) { op += c; i++; }
      else if (c === '|' && cmd[i + 1] === '&') { i++; }
      flush(); out.push({ sep: op }); continue;
    }
    cur += c;
  }
  flush();
  return out;
}

function joinDir(dir, target) {
  const full = HOME_START.test(target) || target.startsWith('/') || !dir ? target : `${dir}/${target}`;
  if (full.length > 4096) return target;
  const parts = [];
  for (const p of full.split('/')) {
    if (p === '' && parts.length) continue;
    if (p === '.') continue;
    if (p === '..' && parts.length && !['..', '', '~', '$HOME', '${HOME}'].includes(parts[parts.length - 1])) { parts.pop(); continue; }
    if (p === '..' && parts.length === 1 && parts[0] === '') continue;
    parts.push(p);
  }
  // Past a sane depth, judge by the last target alone, as a single cd would.
  if (parts.length > 32) return target;
  const out = parts.join('/');
  return out === '' && full.startsWith('/') ? '/' : out;
}

// The command name stays as typed, with sudo-style wrappers and a git
// subcommand, so `git mv` and `sudo rm` are still recognised.
function prefixWords(seg, dir) {
  const wrap = seg.match(WRAPPERS)[0];
  const rest = seg.slice(wrap.length);
  const git = gitHead(rest);
  const first = (rest.match(/^\S*/) || [''])[0];
  // unzip and tar write members into the folder the shell is in, so the
  // rewritten command names it as their destination too.
  const quoted = /[^\w.\/~-]/.test(dir) ? `"${dir}"` : dir;
  const into = /^(?:unzip|(?:bsd)?tar)$/.test(path.posix.basename(first)) ? ` ${CD_MARK}${quoted}` : '';
  const plain = prefixArgsBoth(wrap + first, rest.slice(first.length), dir, into);
  if (!git) return plain;
  const withHead = prefixArgsBoth(wrap + rest.slice(0, git.end), rest.slice(git.end), dir);
  // git named by a path keeps the plain reading too, so nothing the
  // narrower reading misses goes unchecked.
  return gitByPath(rest) ? `${plain} ; ${withHead}` : withHead;
}

function gitByPath(text) {
  const first = rawWords(text)[0];
  return !!first && !/^git$/i.test(first.value);
}

// git -C <dir> works like a cd for its own paths: drop the -C options and
// prefix the paths with the folder they resolve in. Null when a -C value is
// not literal, or the segment has no -C.
function rewriteGitDir(seg, dir) {
  const wrap = seg.match(WRAPPERS)[0];
  const rest = seg.slice(wrap.length);
  const git = gitHead(rest);
  if (!git || !git.dirs.length || git.dirs.some((d) => /[$`"'\\]/.test(d.value))) return null;
  let eff = dir;
  for (const d of git.dirs) eff = joinDir(eff, d.value.replace(/(.)\/+$/, '$1'));
  const words = rawWords(rest.slice(0, git.end));
  const kept = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].value === '-C') { i++; continue; }
    if (/^-C./.test(words[i].value)) continue;
    kept.push(rest.slice(words[i].start, words[i].end));
  }
  const args = rest.slice(git.end);
  return eff && eff !== '.' ? prefixArgsBoth(wrap + kept.join(' '), args, eff) : wrap + kept.join(' ') + args;
}
const PREFIX_WORD = /(^|[\s>]|(?<=\s--?[\w-]+=)|(?<=\s-[a-zA-Z]*[dC]))(["']?)((?:\.{1,2}\/|[A-Za-z0-9_]|\.[\w-])[\w.\/-]*)/g;
const PREFIX_WORD_O = /(^|[\s>]|(?<=\s--?[\w-]+=)|(?<=\s-o)|(?<=\s-[a-zA-Z]*[dC]))(["']?)((?:\.{1,2}\/|[A-Za-z0-9_]|\.[\w-])[\w.\/-]*)/g;

// -oNAME is an output file for git format-patch, git archive and many other
// tools, but a cluster of flags for unzip (-od). Both readings are checked.
function prefixArgsBoth(head, seg, dir, tail = '') {
  const read = head + prefixArgs(seg, dir) + tail;
  if (!/\s-o[^\s]/.test(seg)) return read;
  return `${read} ; ${head}${prefixArgs(seg, dir, true)}${tail}`;
}

function prefixArgs(seg, dir, attachedO = false) {
  const base = dir.replace(/\/$/, '');
  // A folder with spaces is quoted, so the rewritten word stays one word.
  const open = /[^\w.\/~-]/.test(base) ? '"' : '';
  // Quoted words, ./ or ../ paths, --option=value values and an attached
  // -d or -C folder are relative too.
  const re = attachedO ? PREFIX_WORD_O : PREFIX_WORD;
  return seg.replace(re, (m, pre, quote, word) =>
    quote ? `${pre}${quote}${base}/${word}` : `${pre}${open}${base}/${word}${open}`);
}

function withCdTargets(cmd) {
  let dirs = [''], prev = [''];
  // The pushd stack is a linked list, so a subshell saves it by reference.
  const subshells = [];
  let pushed = null;
  let inCase = 0, changed = false;
  const parts = [];
  const steps = shellSteps(cmd);
  const sepAt = (k) => (steps[k] && steps[k].sep) || '';
  for (let k = 0; k < steps.length; k++) {
    const step = steps[k];
    // A subshell gets copies of the folder, the previous folder and the
    // pushd stack; none of its changes reach the parent.
    if (step.paren === '(') { subshells.push([dirs, prev, pushed]); continue; }
    // In a case statement `pattern)` closes nothing, so stay in scope.
    if (step.paren === ')') {
      if (!inCase && subshells.length) [dirs, prev, pushed] = subshells.pop();
      continue;
    }
    if (!step.seg) continue;
    const seg = step.seg;
    if (/^case\s/.test(seg)) inCase++;
    else if (/^esac\b/.test(seg) && inCase) inCase--;

    let next = null, stackOp = null;
    const cd = seg.match(CD_SEGMENT);
    if (cd) {
      if (/^pushd/.test(seg)) stackOp = 'push';
      const target = cd[2];
      if (target === '-') next = prev;
      else if (target.startsWith('-')) next = dirs;
      else if (HOME_START.test(target) || /^[^$`]+$/.test(target)) next = [...new Set(dirs.map((d) => joinDir(d, target.replace(/(.)\/+$/, '$1'))))];
      else next = [''];
    } else if (/^cd$/.test(seg)) next = ['~'];
    else if (/^popd$/.test(seg)) { stackOp = 'pop'; next = pushed ? pushed.dirs : dirs; }
    if (next) {
      const after = sepAt(k + 1);
      // Before & or | the cd runs in a subshell and changes nothing here.
      if (after !== '&' && after !== '|') {
        if (sepAt(k - 1) === '|') {
          // Maybe moved (zsh) or not (bash): keep both, newest few only.
          const both = (a, b) => [...new Set([...a, ...b])].slice(-4);
          if (stackOp === 'push') pushed = { dirs, next: pushed };
          if (stackOp === 'pop' && pushed && pushed.next) pushed = { dirs: both(pushed.next.dirs, pushed.dirs), next: pushed.next.next };
          dirs = both(dirs, next);
        } else {
          if (stackOp === 'push') pushed = { dirs, next: pushed };
          if (stackOp === 'pop' && pushed) pushed = pushed.next;
          prev = dirs; dirs = next;
        }
      }
      parts.push(seg);
      continue;
    }
    if (gitHead(seg.slice(seg.match(WRAPPERS)[0].length))?.dirs.length && rewriteGitDir(seg, '') !== null) {
      for (const d of dirs) {
        const r = rewriteGitDir(seg, d);
        if (r !== seg) changed = true;
        parts.push(r);
      }
      if (gitByPath(seg.slice(seg.match(WRAPPERS)[0].length))) {
        if (dirs.includes('')) parts.push(seg);
        for (const d of dirs) if (d !== '') { changed = true; parts.push(prefixWords(seg, d)); }
      }
      continue;
    }
    if (dirs.includes('')) parts.push(seg);
    for (const d of dirs) {
      if (d === '') continue;
      changed = true;
      parts.push(prefixWords(seg, d));
    }
  }
  return changed ? parts.join(' ; ') : null;
}

// >>> shell-words: the reader of block-dangerous-commands' shell-reading block,
// the same text; tests/shell-reading.test.js pins it. Fix it there and copy it.
const KEYWORDS = new Set(['!', '{', '}', '(', ')', 'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'select', 'time', 'export', 'local', 'declare', 'typeset', 'readonly']);
const OPENERS = new Set(['{', 'if', 'for', 'while', 'until', 'select', 'case']);
const CLOSERS = new Set(['}', 'fi', 'done', 'esac']);
const WRITE_REDIRECT = new Set(['>', '>>', '>|', '&>', '&>>', '<>', '>&']);
const SAFE_TARGET = /^(?:\/dev\/(?:null|stdout|stderr)|[12]|-)$/;
const REDIRECT = /^\d*(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<&|<>|<|>)/;
const ANSI = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const MAX_DEPTH = 6;
const HEREDOC_START = /<<(?!<)(-?)[ \t]*((?:'[^']*'|"[^"]*"|\\.|[^ \t\n;&|<>()'"\\])+)/y;
// The end lines that these heredocs lack, to stand after the text before. A \ there gets a space,
// or it would join them.
const endLines = (before, heredocs) => (before.endsWith('\\') ? ' \n' : '\n') + heredocs.map((h) => h.as + '\n').join('');

// Reads a command line the way bash splits it: words with their quotes
// removed, operators, redirects, heredoc bodies, and each command
// substitution as a nested frame. It never runs anything. sure is false when
// the text is not plain enough to read with certainty (an open quote, an
// unmatched paren, a function definition, nesting past MAX_DEPTH).
//
// how (one of SHELLS) and outer are for respell alone: where that shell ends each
// heredoc and $( ). Then only edits, moved, broken, unended and top.open count, and
// without how nothing here reads differently.
function readShell(src, how = null, outer = 0) {
  const frames = [];
  const heredocs = [];
  const comments = [];
  let pending = [];
  let sure = true;
  let i = 0;
  let n = src.length;

  const scans = how === 'bash 3' || how === 'bash 4';
  const edits = []; // [from, to, text to put there]
  let moved = false; // some text is not where the reading without how has it
  let broken = -1; // from here on the shell finds no command it can run
  let unit = 0; // where the last command that bash reads as a whole starts
  let tooDeep = false;
  const hasCase = scans && /\bcase\b/.test(src); // then a ) may end a pattern
  let unended = []; // heredocs whose text runs to the end of what is read
  let waiting = null; // { list, rest }: heredocs outside the $( ) being read, whose text comes after it
  let inSub = 0;
  let gaveUp = false; // a look for a ) has failed in this line, $( ) or "..."
  let endWord = ''; // a short delimiter that is nowhere in src, since every such heredoc gets it
  const gone = new Set(); // each \ that bash drops with the line break after it
  // Something that starts at begin has no end. With how, reading stops there.
  const lost = (begin) => {
    sure = false;
    if (!how) return false;
    if (broken < 0) broken = begin;
    i = n;
    return true;
  };

  // Where bash before 5.1 ends the "..." or $(...) that p is in, or -1. It looks for
  // the end before it reads any command, by counting brackets and quotes. To bash 3 the
  // text of a heredoc counts too; bash 4 skips it, up to a line that starts with the
  // delimiter. notes: a # can start a comment. deep: in a nested $( ) as well.
  const pairEnd = (p, close, { notes = false, deep = false, joins = true } = {}) => {
    const up = [];
    let top = { close, open: close === ')' ? '(' : '', count: 1, notes };
    let dollar = false;
    let comment = false;
    const enter = (next) => { up.push(top); top = { count: 1, ...next }; };
    const joined = (at) => src[at] === '\\' && src[at + 1] === '\n' && (joins || gone.has(at)) && !!gone.add(at);
    for (; p < n; p++) {
      const c = src[p];
      if (top.close !== "'" && joined(p)) { p++; continue; }
      if (comment && c !== '\n') continue;
      comment = false;
      const after = dollar;
      dollar = c === '$';
      if (c === top.close) {
        if (--top.count) continue;
        if (!up.length) return p;
        top = up.pop();
      } else if (c === '\\' && (top.close !== "'" || top.ansi)) p++;
      else if (top.close === "'") continue;
      else if (c === '#' && top.notes && /\s/.test(src[p - 1])) comment = true;
      else if (how === 'bash 4' && top.open === '(' && c === '<') {
        HEREDOC_START.lastIndex = p;
        const m = HEREDOC_START.exec(src);
        if (!m) continue;
        top.delim = top.delim || m[2].replace(/\\(.)|['"]/g, '$1');
        top.dash = !!m[1];
        p += m[0].length - 1;
      } else if (c === '\n' && top.delim) {
        let found = false;
        while (!found && p < n) {
          let line = '';
          for (p++; p < n && src[p] !== '\n' && !(src[p] === ')' && line === top.delim); p++) {
            if (joined(p)) p++;
            else if (line || !top.dash || src[p] !== '\t') line += src[p];
          }
          found = line.startsWith(top.delim);
        }
        top.delim = '';
        p--;
      } else if (c === top.open && (c !== '{' || after)) top.count++;
      else if (top.open ? /['"`]/.test(c) : top.close === '"' && c === '`') enter({ close: c, ansi: after });
      else if (top.close === '"' && after && /[({[]/.test(c)) enter({ close: { '(': ')', '{': '}', '[': ']' }[c], open: c, notes: deep });
    }
    return -1;
  };

  // h.delim as this shell reads it. Where readShell reads another one, a word that is nowhere in src
  // takes its place in the spelling.
  const shellDelimiter = (h, target, depth, cmd, tick) => {
    const typed = src.slice(target.start, target.end);
    const usual = h.delim;
    // To dash the $ of $'EOF' and $"EOF" is a letter, to zsh that of $"EOF".
    if (/^\$['"]/.test(typed) && (how === 'dash' || (how === 'zsh' && typed[1] === '"'))) h.delim = '$' + typed.slice(2, -1);
    if (h.dash && how === 'zsh') h.delim = h.delim.replace(/^\t+/, '');
    // To a shell the \r of a Windows line end is one more letter.
    while (src[i] === '\r') h.delim += src[i++] + readWord(depth, cmd, tick).value;
    if (h.delim === usual) return;
    if (!endWord) {
      const used = new Set(src.replace(/\\\n/g, '').match(/EOF_\d+/g));
      let k = 0;
      while (used.has(`EOF_${k}`)) k++;
      endWord = `EOF_${k}`;
    }
    h.as = endWord;
    edits.push([target.start, target.end, h.quoted ? `'${h.as}'` : h.as], [target.end, i, '']);
  };

  // The next line of the text of h, as the shell compares it with the delimiter. A
  // guard joins every \ and line break, so one the shell joins is joined in edits
  // as well, and one it keeps gets a space.
  const textLine = (h) => {
    let line = '';
    for (;;) {
      const eol = src.indexOf('\n', i);
      const end = eol === -1 || eol >= n ? n : eol;
      const part = src.slice(i, end);
      i = end < n ? end + 1 : n;
      const cr = part.endsWith('\r') ? 1 : 0;
      let slashes = 0;
      while (end < n && part[part.length - cr - slashes - 1] === '\\') slashes++;
      if (!slashes) return line + part;
      if (cr || !(gone.has(end - 1) || (!h.quoted && slashes % 2))) {
        edits.push([end - cr, end - cr, ' ']);
        return line + part;
      }
      edits.push([end - 1, end + 1, '']);
      line += part.slice(0, -1);
    }
  };
  // Inside $( ), bash 5.2 also takes the delimiter with a ) after it on the line, and the next text
  // starts right behind it. Of such a line its end and last ) are kept, so that it is read once however
  // many texts end in it. A quoted text has lines of its own, since it joins none.
  const shared = new Map();
  const endsInside = (h) => {
    const line = shared.get(h.quoted);
    if (!line || i >= line.end) return false;
    const next = (p) => {
      for (; src[p] === '\\' && src[p + 1] === '\n'; p += 2) {
        let slashes = 1;
        while (src[p - slashes] === '\\' && p - slashes >= i) slashes++;
        if (!gone.has(p) && (h.quoted || slashes % 2 === 0)) break;
      }
      return p;
    };
    let p = next(i);
    while (h.dash && src[p] === '\t') p = next(p + 1);
    for (let k = 0; k < h.delim.length; k++) {
      p = next(p);
      if (src[p++] !== h.delim[k]) return false;
    }
    return p <= line.paren;
  };
  const endInside = (h, at) => {
    i = src.indexOf(h.delim[0], at) + h.delim.length;
    edits.push([at, i, h.as + '\n']);
    moved = true;
    return true;
  };
  const readTexts = () => {
    for (const h of pending) {
      h.bodyStart = i;
      const first = edits.length;
      let ended = false;
      const mid = inSub && how === 'bash 5' && h.delim;
      while (i < n && !ended) {
        const at = i;
        const mark = edits.length;
        if (mid && endsInside(h)) { ended = endInside(h, at); break; }
        const typed = textLine(h);
        const line = h.dash ? typed.replace(/^\t+/, '') : typed;
        ended = line === h.delim || (how !== 'zsh' && typed === h.delim);
        if (ended && h.as !== h.delim) {
          edits.length = mark;
          edits.push([at, at + typed.length, h.as]);
        } else if (!ended && mid && line.startsWith(h.delim) && line.includes(')', h.delim.length)) {
          edits.length = mark;
          shared.set(h.quoted, { end: i, paren: src.lastIndexOf(')', i - 1) });
          ended = endInside(h, at);
        }
      }
      if (!ended && !h.early) unended.push(h);
      // At the ) that closes the $( ), with no line break between.
      if (ended && i === n && n < src.length && src[n - 1] !== '\n') { edits.push([n, n, '\n']); moved = true; }
      if (h.early) {
        // readShell looks for the text at the first line break, so it goes there.
        const own = edits.splice(first);
        const text = spell(src.slice(0, i), own, h.bodyStart);
        const tail = !ended ? endLines(text, [h]) : text.endsWith('\n') ? '' : '\n';
        edits.push([h.early, h.early, text + tail], [h.bodyStart, i, '']);
        moved = true;
      }
    }
    pending = [];
  };
  // The heredocs that wait outside the next $( ), and the place that the text of each gets. All get one
  // at the same time, so behind the newest that has one, every other has one as well.
  const outside = () => (pending.length ? { list: pending, rest: waiting } : waiting);
  const place = (list, at) => {
    for (let w = list; w; w = w.rest) {
      for (let k = w.list.length - 1; k >= 0; k--) {
        if (w.list[k].early) return;
        w.list[k].early = at;
      }
    }
  };
  // A $( ), <( ) or ` ` in the word that starts at begin; its text starts at i.
  const readSub = (close, kind, depth, begin, quoted) => {
    const from = i;
    if (outer + depth >= MAX_DEPTH) { tooDeep = true; lost(begin); return; }
    if (close === '`') {
      // Every shell ends this at the first ` without a \, before it reads the text.
      while (i < n && src[i] !== '`') i += src[i] === '\\' ? 2 : 1;
      if (i >= n) { lost(begin); return; }
      const text = src.slice(from, i++);
      // A comment or a heredoc needs a line break before the ), and readShell looks for the
      // text of a heredoc that waits outside at the first line break.
      const lines = /[\n#]|<</.test(text);
      const held = lines && outside();
      const waits = held && !held.list[held.list.length - 1].early;
      if (src[from - 2] === '$' && src[from - 3] !== '\\') edits.push([from - 2, from - 2, '\\']); // not $$ and a (
      edits.push([from - 1, from - 1, waits ? '$(\n' : '$(']);
      if (waits) place(held, from - 1);
      const inner = respell(text.replace(quoted ? /\\([$`"\\\n])/g : /\\([$`\\\n])/g, (m, c) => (c === '\n' ? '' : c)), how, outer + depth + 1);
      edits.push([from - 1, i, inner.text + (lines ? '\n)' : ')')]);
      moved = moved || inner.moved || /\\[$`\\]/.test(text); // \$( ) is $( ) once it is out of the ` `
      tooDeep = tooDeep || inner.tooDeep;
      return;
    }
    const held = pending;
    if (!scans) {
      const before = waiting;
      waiting = outside();
      pending = [];
      inSub++;
      const { shut } = parseFrame(kind, close, depth + 1, null);
      inSub--;
      waiting = before;
      if (!shut) { lost(begin); return; }
      // A heredoc that starts inside and has no line there: only bash 5.2 looks for its text after the ).
      if (how === 'bash 5') {
        for (const h of pending) held.push(h);
        pending = held;
        return;
      }
      if (pending.length) { edits.push([i - 1, i - 1, endLines(src.slice(from, i - 1), pending)]); moved = true; }
      pending = held;
      return;
    }
    // In "...", bash 3 has found the end of the quotes by now and looks again, with an eye for comments.
    const again = quoted && how === 'bash 3';
    const deep = again || how === 'bash 4';
    let stop = gaveUp ? -1 : pairEnd(i, ')', { notes: deep || kind === 'subst', deep, joins: !again });
    if (stop < 0) {
      // Here the shell gives up on the text it reads, so how it would look for a later ) in it is no matter.
      // Each such look goes to the end of the text.
      gaveUp = true;
      stop = pairEnd(i, ')');
    }
    if (stop < 0) { lost(begin); return; }
    const around = [n, broken, unended, inSub, waiting, gaveUp];
    const first = edits.length;
    [n, broken, unended, inSub, waiting, gaveUp, pending] = [stop, -1, [], 1, outside(), false, []];
    const { open } = parseFrame(kind, '', depth + 1, null);
    if (open >= 0 && (broken < 0 || open < broken)) broken = open;
    if (broken >= 0) edits.push([broken, stop, '']);
    readTexts();
    const [h] = unended;
    if (quoted && broken < 0 && unended.length === 1 && (h.quoted || !/[$`\\]/.test(src.slice(h.bodyStart, stop))) && /^[ \t]*cat[ \t]*$/.test(src.slice(from, h.opAt)) && /^[ \t]*\n$/.test(src.slice(h.wordEnd, h.bodyStart))) {
      // This cat prints its text up to here, so the word holds that text. Typed out, it is judged
      // as any other message.
      const text = spell(src.slice(0, stop), edits.splice(first), h.bodyStart);
      let end = text.length;
      while (text[end - 1] === '\n') end--;
      edits.push([from - 2, stop + 1, text.slice(0, end).replace(/[\\"$`]/g, '\\$&')]);
      moved = true;
    } else if (broken >= 0 || unended.length) {
      edits.push([stop, stop, endLines(src.slice(from, stop), unended)]);
      moved = true;
    }
    [n, broken, unended, inSub, waiting, gaveUp] = around;
    pending = held;
    i = stop + 1;
  };

  const readBodies = () => {
    if (how) { readTexts(); return; }
    for (const h of pending) {
      h.bodyStart = i;
      h.bodyEnd = -1;
      while (i < n) {
        const eol = src.indexOf('\n', i);
        const next = eol === -1 ? n : eol + 1;
        let line = src.slice(i, eol === -1 ? n : eol);
        if (h.dash) line = line.replace(/^\t+/, '');
        if (line === h.delim) { h.bodyEnd = i; i = next; break; }
        i = next;
      }
      if (h.bodyEnd < 0) { h.bodyEnd = n; sure = false; }
    }
    pending = [];
  };

  // The raw text of a balanced ${...} or $((...)).
  const balanced = (open, close, begin) => {
    const start = i;
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === '\\') { i += 2; continue; }
      if (c === open) depth++;
      else if (c === close && --depth === 0) return src.slice(start, ++i);
      i++;
    }
    lost(begin);
    return src.slice(start, n);
  };

  function readWord(depth, cmd, tick) {
    const w = { start: i, value: '', lead: '', parts: [], spans: [], dynamic: false, frames: [], live: [] };
    const push = (s) => {
      if (typeof w.parts[w.parts.length - 1] === 'string') w.parts[w.parts.length - 1] += s;
      else w.parts.push(s);
    };
    const text = (s, quoted) => {
      if (!quoted && !w.spans.length && !w.dynamic) w.lead += s;
      if (quoted && /\s/.test(s)) w.prose = true;
      w.value += s;
      push(quoted ? s.replace(/[\s;&|<>()'"`\\#$]/g, '_') : s);
    };
    const raw = (s) => { w.value += s; push(s); w.dynamic = true; w.live.push([i - s.length, i]); };
    const nested = (close, kind, open, quoted) => {
      w.dynamic = true;
      if (how) {
        const at = i - open.length;
        readSub(close, kind, depth, w.start, quoted);
        w.value += src.slice(at, i);
        return;
      }
      if (depth >= MAX_DEPTH) { sure = false; raw(open + src.slice(i)); i = n; return; }
      const from = i;
      const f = parseFrame(kind, close, depth + 1, { cmd, word: w });
      w.value += open + src.slice(from, Math.max(from, i - 1)) + close;
      w.parts.push({ frame: f, open, close, from, to: Math.max(from, i - 1) });
      w.live.push([from - open.length, i]);
      w.frames.push(f);
    };
    const dollar = (quoted) => {
      const c = src[i + 1];
      if (c === '(' && src[i + 2] === '(') { i++; raw('$' + balanced('(', ')', w.start)); return; }
      if (c === '(') { i += 2; nested(')', 'subst', '$(', quoted); return; }
      if (c === '{') { i++; raw('$' + balanced('{', '}', w.start)); return; }
      const m = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(src.slice(i, i + 64));
      if (m) { i += m[0].length; raw(m[0]); return; }
      i++;
      text('$', quoted);
    };
    while (i < n) {
      const c = src[i];
      if ((c === '<' || c === '>') && src[i + 1] === '(' && !w.parts.length) { i += 2; nested(')', 'proc', c + '('); continue; }
      if (/[ \t\r\n;&|<>()]/.test(c) || (tick && c === '`')) break;
      if (c === '\\') {
        if (src[i + 1] === '\n') { i += 2; continue; }
        if (i + 1 < n) { const e = src[i + 1]; w.spans.push({ start: i, end: i + 2, kind: 'esc' }); i += 2; text(e, !/[\w.\/~:@%+,=-]/.test(e)); continue; }
        i++;
        continue;
      }
      if (c === "'") {
        const e = src.indexOf("'", i + 1);
        const end = e < 0 ? n : e;
        if ((e < 0 || e >= n) && lost(w.start)) break;
        w.spans.push({ start: i + 1, end, kind: 'sq' });
        text(src.slice(i + 1, end), true);
        i = end + 1;
        continue;
      }
      if (c === '$' && src[i + 1] === "'") {
        let j = i + 2;
        let s = '';
        while (j < n && src[j] !== "'") {
          if (src[j] === '\\' && j + 1 < n) {
            const e = src[j + 1];
            const num = /^(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3}))/.exec(src.slice(j + 1, j + 10));
            if (num) {
              const code = num[4] !== undefined ? parseInt(num[4], 8) : parseInt(num[1] || num[2] || num[3], 16);
              if (code <= 0x10ffff) s += String.fromCodePoint(code);
              j += 1 + num[0].length;
            } else if (e === 'c' && j + 2 < n) { s += String.fromCharCode(src.charCodeAt(j + 2) & 31); j += 3; }
            else { s += ANSI[e] || e; j += 2; }
            continue;
          }
          s += src[j++];
        }
        if (j >= n && lost(w.start)) break;
        w.spans.push({ start: i + 2, end: j, kind: 'ansi' });
        text(s, true);
        i = j + 1;
        continue;
      }
      if (c === '"' || (c === '$' && src[i + 1] === '"')) {
        i += c === '$' ? 2 : 1;
        const span = { start: i, end: n, kind: 'dq', exp: false };
        w.spans.push(span);
        const whole = n;
        if (scans) {
          const end = pairEnd(i, '"', { deep: how === 'bash 4' });
          if (end < 0) { lost(w.start); break; }
          n = end;
        }
        const before = gaveUp;
        gaveUp = false;
        while (i < n && (src[i] !== '"' || n !== whole)) {
          const d = src[i];
          // The shell took this " for a part of a $( ) that ended before it.
          if (d === '"') { edits.push([i, ++i, '']); moved = true; continue; }
          if (d === '\\' && i + 1 < n && '$`"\\\n'.includes(src[i + 1])) {
            if (src[i + 1] !== '\n') text(src[i + 1], true);
            i += 2;
            continue;
          }
          if (d === '$' && /[({A-Za-z_0-9@*#?$!-]/.test(src[i + 1] || '')) { span.exp = true; dollar(true); continue; }
          if (d === '`') { span.exp = true; i++; nested('`', 'subst', '`', true); continue; }
          text(d, true);
          i++;
        }
        if (n !== whole) {
          const end = n;
          n = whole;
          i = broken < 0 ? end : n;
        }
        gaveUp = before;
        if (i >= n && lost(w.start)) break;
        span.end = i++;
        continue;
      }
      if (c === '$') { dollar(false); continue; }
      if (c === '`') { i++; nested('`', 'subst', '`'); continue; }
      text(c, false);
      i++;
    }
    w.end = i;
    return w;
  }

  function parseFrame(kind, close, depth, parent) {
    const frame = { kind, parent, cmds: [] };
    frames.push(frame);
    let cmd = null;
    let group = 0;
    let groupAt = -1;
    let head = true;
    const start = () => cmd || (cmd = { words: [], op: '', group, frame, index: frame.cmds.length });
    const end = (op) => {
      head = true;
      if (cmd) { cmd.op = op; frame.cmds.push(cmd); cmd = null; } else if (op && op !== '\n') sure = false;
    };
    const op = (t) => start().words.push({ op: t, value: t, lead: t, parts: [t], spans: [], frames: [] });
    while (i < n) {
      const c = src[i];
      if (close && c === close && (close === '`' || group === 0)) { i++; end(''); frame.shut = true; return frame; }
      if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
      if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
      if (c === '\n') {
        i++;
        end('\n');
        place(waiting, i);
        waiting = null;
        if (pending.length) readBodies();
        if (!depth && !group) unit = i;
        continue;
      }
      if (c === '#') {
        const from = i;
        while (i < n && src[i] !== '\n') i++;
        comments.push([from, i]);
        continue;
      }
      if (c === ';') { const t = /^;(?:;&|;|&)?/.exec(src.slice(i, i + 3))[0]; i += t.length; end(t); continue; }
      if (c === '|') { const t = /^\|[|&]?/.exec(src.slice(i, i + 2))[0]; i += t.length; end(t); continue; }
      if (c === '&' && src[i + 1] !== '>') { const t = src[i + 1] === '&' ? '&&' : '&'; i += t.length; end(t); continue; }
      const stray = scans && ((c === '(' && cmd && !cmd.words[cmd.words.length - 1].op && bracketIsError(cmd, src[i - 1])) || (c === ')' && !group && !hasCase));
      if (stray || (c === ')' && scans && depth > 0 && group === 0)) { lost(i); break; }
      if (c === '(') {
        if (!head) sure = false;
        if (!group++) groupAt = i;
        i++;
        op('(');
        start().group = group;
        continue;
      }
      if (c === ')') { i++; if (group > 0) group--; else sure = false; op(')'); continue; }
      const redirect = src[i + 1] === '(' ? null : REDIRECT.exec(src.slice(i, i + 8));
      if (redirect && (c !== '&' || src[i + 1] === '>')) {
        const opAt = i;
        i += redirect[0].length;
        const cur = start();
        const t = redirect[0].replace(/^\d+/, '');
        op(t);
        while (src[i] === ' ' || src[i] === '\t') i++;
        if (i >= n || /[;&|<>()\n]/.test(src[i])) continue;
        const mark = edits.length;
        const target = readWord(depth, cur, close === '`');
        target.target = t;
        if (/^<<-?$/.test(t)) edits.length = mark; // a delimiter is plain text
        cur.words.push(target);
        if (t === '<<' || t === '<<-') {
          const h = { cmd: cur, frame, dash: t === '<<-', delim: target.value, quoted: target.spans.length > 0 };
          h.opAt = opAt;
          h.wordEnd = i;
          if (how) shellDelimiter(h, target, depth, cur, close === '`');
          h.as = h.as || h.delim;
          heredocs.push(h);
          pending.push(h);
        }
        continue;
      }
      const cur = start();
      const w = readWord(depth, cur, close === '`');
      if (w.start === w.end) {
        sure = false;
        i = n;
        break;
      }
      cur.words.push(w);
      if (scans) noteWord(cur, w);
      if (head && !w.spans.length && !w.dynamic) {
        if (OPENERS.has(w.value)) { if (!group) groupAt = w.start; cur.group = ++group; }
        else if (CLOSERS.has(w.value) && group > 0) group--;
      }
      head = head && !w.spans.length && KEYWORDS.has(w.value);
    }
    if (close) sure = false;
    end('');
    frame.open = group > 0 ? groupAt : -1;
    return frame;
  }

  const top = parseFrame('top', '', 0, null);
  if (pending.length) sure = false;
  if (how) readTexts();
  return { top, frames, heredocs, comments, sure, edits, moved, broken, unended, unit, tooDeep };
}

// src from at on, with the edits made.
function spell(src, edits, at = 0) {
  let text = '';
  for (const [from, to, put] of edits.sort((a, b) => a[0] - b[0] || (a[1] > a[0]) - (b[1] > b[0]))) {
    if (from < at) continue;
    text += src.slice(at, from) + put;
    at = to;
  }
  return text + src.slice(at);
}

// src spelled so that readShell finds in it what this shell finds in src: with an end
// line where the shell ends a text early, and $( ) for ` `. outer is how many $( ) src
// is in. Inside one, a part that the shell cannot read goes, or it would hide the ).
// At the top, bash runs nothing from a command with an error on, so that goes too.
// Text nested deeper than readShell follows is spelled so that nothing in it is hidden.
function respell(src, how, outer = 0) {
  const read = readShell(src, how, outer);
  const { edits, broken, unended, top, tooDeep } = read;
  let { moved } = read;
  if (tooDeep) return { text: src.replace(/<</g, '  '), moved: true, tooDeep };
  if (outer) {
    const from = [broken, top.open].filter((x) => x >= 0);
    if (from.length) { edits.push([Math.min(...from), src.length, '']); moved = true; }
  }
  // The same for a $( ) that never closes, because the text in it never meets the delimiter as this
  // shell reads it.
  if (!outer && broken >= 0 && (/^bash [34]$/.test(how) || unended.some((h) => h.as !== h.delim))) {
    const before = edits.filter(([, to]) => to <= read.unit);
    return { text: before.length ? spell(src, before.concat([[read.unit, src.length, '']])) : src, moved };
  }
  if (unended.length) edits.push([src.length, src.length, endLines(src, unended)]);
  return { text: spell(src, edits), moved };
}

// A word that stands before the command word: a keyword, a bracket or an assignment.
const leads = (w) => (!w.spans.length && KEYWORDS.has(w.value)) || /^[A-Za-z_]\w*\+?=/.test(w.lead || '');
// To bash, a ( after the words of a command is an error: git commit -m "a" (b). A list (a=(b c)), a
// pattern and the words that take a bracket are left out. Notes of cmd what is needed to say so.
const TAKES_BRACKET = /^(?:for|case|in|select|function|coproc|\[\[)$/;
function noteWord(cmd, w) {
  if (cmd.named) cmd.more = true;
  else cmd.named = !leads(w);
  if (TAKES_BRACKET.test(w.value)) cmd.brackets = true;
}
const bracketIsError = (cmd, before) => !!cmd.more && !cmd.brackets && !/[=?*+@!]/.test(before);

const base = (s) => s.slice(s.lastIndexOf('/') + 1);
const argv = (cmd) => cmd.words.filter(w => !w.op && !w.target);

// The command word: past keywords, grouping and assignments.
function commandIndex(words) {
  let k = 0;
  while (k < words.length && leads(words[k])) k++;
  return k;
}

// <<< shell-words

// The path rules above read a path up to a space, a quote, a slash or the end
// of the text. The shell ends a word at more than that (; & | < > and
// parentheses) and an expansion after the name can be empty, so pathEndViews
// rewrites a line as the commands it runs, each on its own and with such
// expansions left out, and the same rules judge every one. A line the reader
// cannot follow is judged whole.

// Programs that change no file and run nothing. A verb or a path in their
// arguments is a search term or text, so only their redirects are judged.
const READS = new Set(['cat', 'head', 'tail', 'wc', 'nl', 'cut', 'tr', 'fold', 'grep', 'egrep', 'fgrep', 'rg', 'ls', 'stat', 'file', 'du', 'test', '[', '[[',
  'echo', 'printf', 'pwd', 'basename', 'dirname', 'realpath', 'readlink', 'cmp', 'comm', 'diff', 'jq', 'true', 'false', ':', 'which']);
const GIT_READS = /^(?:log|show|diff|status|grep|blame|ls-files|ls-tree|rev-parse|cat-file|add|commit)$/;
// Options that make one of those write a file or run a program.
const READ_RUNS = /^--(?:pre(?:=|$)|output|ext-diff|open-files)|^-O/;
// sed, awk and find can also write or run programs, so they count as readers
// only in a form that plainly does not. Their arguments are the words after the
// name; anything not recognised here keeps the command's text in view.
const SED_ADDRESS = '(?:[+~]?\\d+|\\$|/(?:[^/\\\\\\n]|\\\\.)*/I?)';
const SED_PRINTS = new RegExp(`^(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?!?)?(?:[pdq=]|s([^\\w\\s\\\\])(?:(?!\\1)[^\\\\\\n]|\\\\.)*\\1(?:(?!\\1)[^\\\\\\n]|\\\\.)*\\1[gpI\\d]*)$`);
const SED_SWITCH = /^(?:-[nErsuz]+e?|-e|--quiet|--silent|--regexp-extended)$/;
function onlyPrints(name, args) {
  if (name === 'find') return !args.some((a) => /^-(?:delete|exec|ok|f?printf?|fprint0|fls)/.test(a) && a !== '-print' && a !== '-print0');
  // A bar or > in an awk program can be a pipe or a redirect as well as a pattern.
  if (name === 'awk') return !args.some((a) => a !== '|' && !a.startsWith('-F') && (/^-(?!v)/.test(a) || /system|getline|[>@]|(?<!\|)\|(?!\|)/.test(a)));
  if (name !== 'sed') return false;
  const scripts = args.filter((a, i) => /^-[nErsuz]*e$/.test(args[i - 1] || '') && !a.startsWith('-'));
  return args.every((a) => !a.startsWith('-') || SED_SWITCH.test(a)) && (scripts.length ? scripts : args.filter((a) => !a.startsWith('-')).slice(0, 1)).every((a) => SED_PRINTS.test(a));
}
// An xargs option whose last letter takes the next word, in GNU or BSD xargs,
// and any long one: the word after it may not be the program.
const XARGS_TAKES_NEXT = /^-[^aEIJLnPRSsdeil]*[aEIJLnPRSsd]$|^--./;
// env takes a whole command as the value of this option.
const ENV_COMMAND = /^(?:-[A-Za-z0]*S|--s)/;
// An unquoted brace list can put an option together ({-n,-i}).
const buildsWords = (w) => {
  let bare = '', at = w.start;
  for (const q of w.spans) { bare += w.raw.slice(at - w.start, q.start - w.start); at = q.end; }
  return BRACE_LIST.test(bare + w.raw.slice(at - w.start));
};
// Where the program a command runs is, past wrappers and xargs; -1 when the
// wrapper's options leave that open.
function programIndex(words) {
  const k = commandIndex(words);
  const wraps = (w) => Object.hasOwn(WRAPPER_VALUE, base(w.value));
  if (!words[k] || !wraps(words[k])) return k;
  const starts = commandStarts(words, k);
  const last = starts[starts.length - 1] ?? -1;
  const before = words.slice(k, last);
  if (before.some(buildsWords) || (before.some((w) => base(w.value) === 'env') && before.some((w) => ENV_COMMAND.test(w.value)))) return -1;
  if (starts.every((i) => i === last)) return last;
  // Several readings: the last one takes every option it does not know as a
  // switch, which is checked here for xargs alone.
  let x = last - 1;
  while (x > k && !wraps(words[x])) x--;
  const plain = base(words[x].value) === 'xargs' && commandStarts(words.slice(0, x + 1), k).every((i) => i > x)
    && !words.slice(x + 1, last).some((w) => w.value.startsWith('-') && !WRAPPER_VALUE.xargs.test(w.value) && (w.dynamic || XARGS_TAKES_NEXT.test(w.value)));
  return plain ? last : -1;
}
// Programs that read stdin as data, never as names to act on or as commands.
const takesData = (cmd) => cmd.reads || /^(?:tee|sort|uniq)$/.test(cmd.name);
const VERB_WORD = /\b(?:rm|unlink|shred|trash|mv|cp|rsync|install|ln|ditto|tee|truncate|dd|sponge|touch|patch)\b/gi;
const RUNS_ARGUMENTS = /^(?:eval|trap|alias|ssh|watch|parallel)$/;
const SHELLS = /^(?:(?:ba|z|da|k)?sh|su|ssh)$/;
const STARTS_SHELL = /system|exec|spawn|popen|subprocess|qx|`/;
const MAX_VALUE = 512;

// What can follow a name and still leave it unchanged: a glob that matches
// nothing more, an extended glob, or an expansion, which is always taken as one
// that can be empty. Literal text after it makes another name (hooks*.bak), so
// the word must end there.
const EMPTY_ABLE = '(?:\\*|\\$(?:\'\'|"")|[?*+@!]\\([^()]*\\)|\\$(?:\\w+|[@*#?$!-]|\\{[^{}]*\\}|\\([^()]*\\))|`[^`]*`){1,16}';
const EMPTY_TAIL = new RegExp(`(?<=\\w["']?)${EMPTY_ABLE}(?=[/\\s"';&|<>()]|$)`, 'g');
const EXPANSION = /\$(?:\{[^{}"]*\}|\w+|[@*#?$!-]|(?=\())|`/y;
const BRACE_LIST = /\{([^{},]*,[^{}]*)\}/;
const PROTECT = /[*{}$`?+@!]/g;
const protect = (s) => s.replace(PROTECT, (c) => String.fromCharCode(0xe000 + c.charCodeAt(0)));
const unprotect = (s) => s.replace(/[\ue000-\ue07f]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xe000));

// {a,b} lists written out, as the shell does before anything else.
function expandBraces(word) {
  let list = [word];
  for (let round = 0; round < 6; round++) {
    const found = list.map((w) => BRACE_LIST.exec(w));
    if (!found.some(Boolean)) break;
    const alts = found.map((m) => (m ? m[1].split(',') : null));
    // Too many to write out: each part is read as a word of its own.
    if (alts.reduce((n, x) => n + (x ? x.length : 1), 0) > 64) return word.replace(/[{},]/g, ' ');
    list = list.flatMap((w, i) => (alts[i] ? alts[i].map((alt) => w.slice(0, found[i].index) + alt + w.slice(found[i].index + found[i][0].length)) : [w]));
  }
  return list.join(' ');
}

// For text that is not read word by word: every place a word can end is
// followed by a space.
function spaceEnds(text) {
  return text.replace(/\\\r?\n/g, '').replace(EMPTY_TAIL, '').replace(/(?<=[\w*])(?=[;&|<>()`}])/g, ' ');
}

// The line as withCdTargets can read it, without the quoted heredoc bodies: it
// does not know heredocs, and a body is judged from the line as typed.
function plainForCd(src) {
  let out = '', at = 0;
  for (const h of readShell(src).heredocs) {
    if (!h.quoted || h.bodyStart === undefined) continue;
    out += src.slice(at, h.bodyStart);
    at = h.bodyEnd;
  }
  // Brace lists too: the rewriting after a cd reads plain words.
  return (out + src.slice(at)).replace(/(?<=\s)[^\s"'`;&|<>()$]*\{[^\s"'`;&|<>()$]*/g, expandBraces);
}

function pathEndViews(src, depth = 0) {
  const views = new Set();
  const read = readShell(src);
  if (!read.sure || depth > 3) return [spaceEnds(src)];

  // $name and ${name} as assigned earlier on the line, ${name:-word} as word,
  // and ${name:+word} as both of its readings. A positional parameter stands
  // for every argument of the `set --` before it: which one it holds is not
  // worked out, because a wrong answer would let a change through.
  const vars = new Map();
  const fill = (s) => s
    .replace(/\$(?:\{([A-Za-z_]\w*|\d|[@*])[^{}]*\}|([A-Za-z_]\w*|\d|[@*]))/g, (m, a, b) => (vars.has(a || b) ? vars.get(a || b) : m))
    .replace(/\$\{\w+:?[-=]([^{}]*)\}/g, '$1')
    .replace(/\$\{\w+:?\+([^{}]*)\}/g, '{,$1}');
  const assign = (name, value) => { if (value.length <= MAX_VALUE) vars.set(name, value); else vars.delete(name); };

  // A word as typed, its quotes kept, its nested commands rendered.
  const render = (w) => {
    if (w.op) return w.value;
    if (w.value === '--rm') return '--_'; // docker run --rm is a switch, not a removal
    const chars = src.slice(w.start, w.end).split('');
    for (const s of w.spans) {
      for (let k = s.start; k < s.end; k++) {
        // Double quotes keep a glob or a brace literal, not an expansion.
        EXPANSION.lastIndex = k;
        if (s.kind === 'dq' && EXPANSION.test(src)) k = EXPANSION.lastIndex - 1;
        else chars[k - w.start] = protect(src[k]);
      }
      if (s.kind === 'esc' && /[\w.\/~-]/.test(src[s.start + 1])) chars[s.start - w.start] = '';
    }
    let out = '', at = 0;
    for (const p of w.parts) {
      if (!p.frame) continue;
      out += chars.slice(at, p.from - w.start).join('') + ' ' + p.frame.cmds.map(text).join(' ; ') + ' ';
      at = p.to - w.start;
    }
    out = fill((out + chars.slice(at).join('')).replace(/\\\r?\n/g, ''));
    return unprotect(expandBraces(out).replace(EMPTY_TAIL, ''));
  };
  function text(cmd) {
    if (cmd.text !== undefined) return cmd.text;
    const words = argv(cmd);
    for (const x of words) x.raw = src.slice(x.start, x.end);
    const shown = new Map(cmd.words.map((w) => [w, render(w)]));
    cmd.text = cmd.words.map((w) => shown.get(w)).join(' ');
    const k = commandIndex(words);
    const w = words[k];
    const value = (x) => (x.frames.length ? shown.get(x) : fill(x.value));
    cmd.name = w && !w.dynamic ? base(w.value) : '';
    // The same question for the command itself and for the one xargs or another
    // wrapper runs: does it only read?
    const at = programIndex(words);
    const program = words[at] && !words[at].dynamic ? base(words[at].value) : '';
    const git = /^git$/i.test(words[at]?.value || '') ? gitHead(words.slice(at).map((x) => x.value.replace(/\s/g, '_') || '_').join(' ')) : null;
    const args = words.slice(at + 1);
    const reads = !words.some((x) => READ_RUNS.test(x.value)) && (git
      ? GIT_READS.test(git.sub) && !git.other
      : READS.has(program) || (program === 'gh' && /^(?:pr|issue)$/.test(args[0]?.value || '')));
    const prints = !reads && !!program && !args.some((x) => x.dynamic || buildsWords(x)) && !(program === 'find' && at !== k) && onlyPrints(program, args.map(value));
    cmd.reads = reads || prints;
    // What sed and awk print is made from their own text, so a later command
    // that acts on it is judged with that text.
    cmd.rewrites = prints && program !== 'find';
    const rest = (from) => words.slice(from).map(value).join(' ');
    for (const x of words) {
      const m = /^([A-Za-z_]\w*)(\+?)=/.exec(x.lead);
      if (m) assign(m[1], (m[2] && vars.get(m[1]) || '') + value(x).slice(m[0].length));
    }
    const loop = words.findIndex((x) => !x.spans.length && /^(?:for|select)$/.test(x.value));
    // Without `in`, a loop goes over the positional parameters.
    if (loop >= 0 && loop < k && words[loop + 1]) assign(words[loop + 1].value, words[loop + 2]?.value === 'in' ? rest(loop + 2) : vars.get('@') || '');
    if (cmd.name === 'set') for (const name of '@*123456789') assign(name, rest(k + 1));
    if (cmd.name === 'printf' && words[k + 1]?.value === '-v' && words[k + 2]) assign(words[k + 2].value, rest(k + 3));
    if (/^(?:read|mapfile|readarray)$/.test(cmd.name)) {
      const given = cmd.words.find((x) => x.target === '<<<' || x.frames.some((f) => f.kind === 'proc'));
      if (given) for (const x of words.slice(k + 1)) assign(x.value, value(given));
    }
    // A command inside ${x:-...} or $((...)) is not read into a frame.
    for (const x of cmd.words) if (x.parts.some((p) => typeof p === 'string' && !x.op && /\$\(|`/.test(p))) views.add(spaceEnds(x.value));
    if (words.length) assign('_', value(words[words.length - 1]));
    return cmd.text;
  }
  for (const f of read.frames) f.cmds.forEach(text);
  // A function can be called with any path, so its line is judged whole.
  if (read.frames.some((f) => f.cmds.some((c) => c.name === 'function'))) return [spaceEnds(src)];

  const program = (s) => { for (const v of pathEndViews(fill(s), depth + 1)) views.add(v); };
  const bodies = new Map();
  for (const h of read.heredocs) bodies.set(h.cmd, [...(bodies.get(h.cmd) || []), h]);
  // What a command prints, when a shell runs it.
  const sent = (cmd) => {
    const words = argv(cmd);
    program(words.slice(commandIndex(words) + 1).map((w) => w.value).join(' '));
    for (const h of bodies.get(cmd) || []) program(src.slice(h.bodyStart, h.bodyEnd));
  };
  const runsShell = (cmd) => !cmd.reads && (/^(?:eval|source|\.)$/.test(cmd.name) || argv(cmd).some((w) => SHELLS.test(base(w.value))));
  const commandWord = (cmd) => argv(cmd)[commandIndex(argv(cmd))]?.value || '';
  const filePath = (s) => path.posix.normalize(s || ' ');
  const closes = (cmd) => cmd.words.some((w) => (w.op ? w.value === ')' : !w.spans.length && CLOSERS.has(w.value)));
  const opens = (cmd) => cmd.words[0].value === '(' || (!cmd.words[0].spans.length && OPENERS.has(cmd.words[0].value));

  for (const f of read.frames) {
    // Commands that hand names to each other through a pipe or a file are
    // judged together. A group hands over what all its commands print or read.
    const together = (list) => {
      const text = list.filter((c) => c.reads || !takesData(c)).map((c) => (c.reads && !c.rewrites ? c.text.replace(VERB_WORD, '_') : c.text)).join(' | ');
      if (views.has(text)) return;
      views.add(text);
      const runs = (c) => runsShell(c) || files.has(filePath(commandWord(c)));
      if (!list.some(runs)) return;
      views.add(spaceEnds(list.map((c) => c.text).join(' | ')));
      list.filter((c) => !runs(c)).forEach(sent);
    };
    const files = new Map();
    const grouped = new Set();
    const group = (cmd) => {
      if (!closes(cmd) && !opens(cmd)) return false;
      let from = cmd.index, to = cmd.index;
      if (grouped.has(from)) return true;
      while (from > 0 && f.cmds[from - 1].group > 0) grouped.add(--from);
      while (f.cmds[to + 1] && f.cmds[to + 1].group > 0) grouped.add(++to);
      grouped.add(cmd.index);
      return true;
    };
    for (let i = 0; i < f.cmds.length;) {
      let end = i;
      while (/^\|&?$/.test(f.cmds[end].op) && f.cmds[end + 1]) end++;
      const line = f.cmds.slice(i, end + 1);
      i = end + 1;
      for (const cmd of line) {
        if (!cmd.reads) views.add(cmd.text);
        for (const w of cmd.words) {
          if (/^<(?:<<)?$/.test(w.op || '') && closes(cmd)) group(cmd);
          if (!w.target || !WRITE_REDIRECT.has(w.target)) continue;
          if (cmd.reads) views.add(`: > ${render(w)}`);
          if (!SAFE_TARGET.test(w.value)) files.set(filePath(w.value), cmd);
        }
      }
      let last = line.length - 1;
      while (last > 0 && !opens(line[last]) && takesData(line[last])) last--;
      if (last <= 0) continue;
      const sides = [...line.slice(0, last).filter(closes), ...line.slice(1, last + 1).filter(opens)];
      if (sides.length) { sides.forEach(group); for (const c of line) grouped.add(c.index); } else together(line.slice(0, last + 1));
    }
    // cd behind a keyword ({ cd .claude/hooks; rm *; }) or to a variable;
    // withCdTargets follows the plain ones. Only the folder counts here, so the
    // paths of the commands after it are left out by their dots.
    const moves = (c) => /^(?:cd|pushd)$/.test(c.name);
    const moved = f.cmds.findIndex((c) => moves(c) && (!/^(?:cd|pushd)$/.test(c.words[0].value) || c.words.some((w) => w.dynamic)));
    if (moved >= 0) views.add(f.cmds.slice(moved).filter((c) => !c.reads).map((c) => (moves(c) ? c.text : c.text.replace(/\./g, '_'))).join(' ; '));
    // Names written to a file that a later command reads them back from.
    for (const cmd of files.size ? f.cmds : []) {
      if (takesData(cmd) || /^(?:cp|mv|ln|rm|touch|chmod)$/.test(cmd.name)) continue;
      for (const w of cmd.words) {
        const from = files.get(filePath(w.value));
        if (!from || from === cmd) continue;
        if ([group(from), group(cmd)].some(Boolean)) grouped.add(from.index).add(cmd.index); else together([from, cmd]);
      }
    }
    if (grouped.size) together([...grouped].sort((x, y) => x - y).map((k) => f.cmds[k]));
  }

  for (const f of read.frames) {
    for (const cmd of f.cmds) {
      if (cmd.reads) continue;
      const words = argv(cmd);
      const at = words.findIndex((w) => RUNS_ARGUMENTS.test(base(w.value)));
      if (at >= 0) program(words.slice(at + 1).map((w) => w.value).join(' '));
      if (runsShell(cmd)) {
        let shell = false;
        words.forEach((w, i) => {
          if (SHELLS.test(base(w.value))) { shell = true; return; }
          if (!shell || !/^-[A-Za-z]*c[A-Za-z]*$/.test(w.value)) return;
          const code = words[words[i + 1]?.value === '--' ? i + 2 : i + 1];
          if (code && code.frames.length) views.add(spaceEnds(code.value)); else if (code) program(code.value);
        });
        for (const w of cmd.words) {
          if (w.target === '<<<') program(w.value);
          for (const inner of w.frames) inner.cmds.forEach(sent);
        }
      } else if (words.some((w) => w.prose || w.spans.length)) {
        // Code for another interpreter can start a shell of its own.
        const other = words.findIndex((w) => INTERPRETERS.test(base(w.value)) || /^[gmn]?awk$/.test(base(w.value)));
        if (other >= 0 && STARTS_SHELL.test(cmd.text) && (/awk$/.test(words[other].value) || words.slice(other + 1).some((w) => /^(?:-[A-Za-z]*[cer]|--eval)$/.test(w.value)))) views.add(spaceEnds(cmd.text));
      }
    }
  }
  for (const h of read.heredocs) {
    const body = src.slice(h.bodyStart, h.bodyEnd);
    if (runsShell(h.cmd)) program(body);
    else if (INTERPRETERS.test(h.cmd.name) && STARTS_SHELL.test(body)) views.add(spaceEnds(body));
    // An unquoted body expands like a double-quoted string, so its $(...) runs.
    else if (!h.quoted && /[$`]/.test(body)) program(`echo "${body.replace(/"/g, '\\"')}"`);
  }
  return [...views];
}

// Pure check for Bash commands - unit-testable.
function checkBashCommand(rawCmd = '', safetyLevel = SAFETY_LEVEL, cwd = process.cwd()) {
  if (typeof rawCmd !== 'string') throw new TypeError('Bash command must be a string');
  if (!rawCmd) return { blocked: false };
  const viaCd = withCdTargets(stripTextHeredocs(rawCmd));
  // Whether a move's .claude destination exists depends on the folder the
  // move runs in, so after a cd only the rewritten command judges it.
  const direct = checkCommandText(rawCmd, safetyLevel, cwd, !viaCd);
  // In ask mode one command on the line can ask while another is refused
  // outright, so a refusal that asks does not end the search.
  const final = (r) => r.blocked && !ASK[r.level];
  if (final(direct)) return direct;
  const moved = viaCd ? checkCommandText(viaCd, safetyLevel, cwd, true) : direct;
  let found = direct.blocked ? direct : moved;
  if (final(moved)) return moved;
  if (!/[;&|<>()`{}$*\\\n]/.test(rawCmd)) return found;
  const inFolder = viaCd && withCdTargets(plainForCd(rawCmd));
  for (const text of inFolder ? [rawCmd, inFolder] : [rawCmd]) {
    for (const view of pathEndViews(text)) {
      const r = checkCommandText(view, safetyLevel, cwd, !viaCd || text === inFolder);
      if (final(r)) return r;
      if (!found.blocked) found = r;
    }
  }
  return found;
}

// MOVE_COPY_VERB matches its words anywhere in the text, so a search term, a
// file name or `npm install` reads like the program. It is set aside only on a
// line made of nothing but the commands below, every word of it literal: no
// expansion, glob, escape, substitution or subshell, no redirect but the quiet
// ones. Any other line keeps the match.
// These read and print. None has an option that writes a file or runs a program
// the line names, which is why rg, sort, find and less are not here.
const READER = /^(?:cat|diff|egrep|fgrep|grep|head|ls|tail|wc)$/;
// The install of a package manager with no operand: the manager decides whether
// a name is a registry package, a local file or an address, and the text cannot
// say. Each flag is a switch that takes no value.
const NODE_INSTALL = /^(?:npm|pnpm|yarn|bun) install(?: (?:--silent|--no-audit|--no-fund|--legacy-peer-deps|--ignore-scripts|--frozen-lockfile))*$/;
const LINE_WORD = /(?:~\/[\w.\/+@:,-]*|[\w.\/+@:,-][\w.\/+@:,=-]*|"[\w.\/+@:,=~ -]*"|'[\w.\/+@:,=~ -]*')/.source;
const QUIET_REDIRECT = '(?:2>&1|>&2|2?>/dev/null)';
const PLAIN_COMMAND = new RegExp(`^[ \\t]*${LINE_WORD}(?:[ \\t]+(?:${QUIET_REDIRECT}|${LINE_WORD}))*[ \\t]*$`);
const QUIET_WORD = new RegExp(` ${QUIET_REDIRECT}(?= |$)`, 'g');
function onlyReadsOrInstallsPackages(line) {
  // A separator inside quotes leaves a piece with an open quote, which is not plain.
  return line.split(/&&|\|\||[;|\n]/).every((piece) => {
    if (!PLAIN_COMMAND.test(piece)) return false;
    const plain = piece.trim().replace(/[ \t]+/g, ' ').replace(QUIET_WORD, '');
    return READER.test(plain.split(' ')[0]) || NODE_INSTALL.test(plain);
  });
}

function checkCommandText(rawCmd, safetyLevel, cwd, dirMoves = true) {
  // Quotes around part of a word do not change the path: .claude/"settings.json".
  const cmd = stripTextHeredocs(rawCmd).replace(/(?<=[\w./~-])(["'])([^"'\s]*)\1|(["'])([^"'\s]*)\3(?=[\w./-])/g, '$2$4');
  const threshold = LEVELS[safetyLevel] || 2;

  if (LEVELS.high <= threshold && CLAUDE_CLI_WRITE.test(cmd)) {
    return { blocked: true, id: 'claude-cli-config', level: 'high', reason: 'claude config/mcp CLI write rewrites agent config' };
  }
  if (LEVELS.high <= threshold && CODEX_CLI_WRITE.test(cmd)) {
    return { blocked: true, id: 'codex-cli-config', level: 'high', reason: 'Codex CLI write changes plugin or agent configuration' };
  }

  for (const t of [...BASH_TOKENS, ...registeredHookTokens(cwd)]) {
    if (LEVELS[t.level] > threshold || !t.regex.test(cmd)) continue;
    if (redirectsInto(cmd, t.regex))
      return { blocked: true, id: t.id, level: t.level, reason: `shell redirect into protected config: ${t.reason}` };
    if (INPLACE_EDIT.test(cmd) || scriptInplace(cmd))
      return { blocked: true, id: t.id, level: t.level, reason: `in-place edit of protected config: ${t.reason}` };
    if (DELETE_VERB.test(cmd))
      return { blocked: true, id: t.id, level: t.level, reason: `deleting protected config: ${t.reason}` };
    if (MOVE_COPY_VERB.test(cmd) && !onlyReadsOrInstallsPackages(rawCmd))
      return { blocked: true, id: t.id, level: t.level, reason: `moving/copying/linking a protected config path: ${t.reason}` };
    if (WRITE_VERB.test(cmd) || patchWrites(cmd) || tarWrites(cmd, t.regex) || unzipWrites(cmd))
      return { blocked: true, id: t.id, level: t.level, reason: `writing to protected config: ${t.reason}` };
  }
  if (extractsClaudeDir(cmd)) {
    return { blocked: true, id: 'claude-dir', level: 'critical', reason: 'extracting a .claude folder from an archive overwrites its settings and hooks' };
  }
  const archived = archiveWrite(cmd, threshold, [...BASH_TOKENS, ...registeredHookTokens(cwd)]);
  if (archived) {
    return { blocked: true, id: archived.id, level: archived.level, reason: `extracting an archive member onto protected config: ${archived.reason}` };
  }
  const gitOut = gitWrite(cmd, threshold, [...BASH_TOKENS, ...registeredHookTokens(cwd)]);
  if (gitOut) {
    return { blocked: true, id: gitOut.id, level: gitOut.level, reason: `git output option writes protected config: ${gitOut.reason}` };
  }
  const dirChange = claudeDirChange(cmd, cwd, dirMoves);
  if (dirChange === true) {
    return { blocked: true, id: 'claude-dir', level: 'critical', reason: 'deleting or moving a .claude folder removes its settings and hooks' };
  }
  for (const landing of dirChange) {
    const r = checkCommandText(landing, safetyLevel, cwd);
    if (r.blocked) return r;
  }

  return { blocked: false };
}

// Returns { blocked, id, level, reason } - pure, so it is unit-testable.
// Read (and any unrecognized tool) always passes: reading config is legitimate.
function checkTool(toolName, toolInput = {}, safetyLevel = SAFETY_LEVEL, cwd = process.cwd()) {
  if (toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'Write') {
    return checkFilePath(toolInput.file_path || '', safetyLevel, cwd);
  }
  if (toolName === 'Bash') {
    return checkBashCommand(toolInput.command, safetyLevel, cwd);
  }
  return { blocked: false };
}

// A check that throws must not read as an allow, so the call is denied.
// HOOK_FAIL_OPEN=true restores the old allow-on-error behaviour.
function guardError(e) {
  if (process.env.HOOK_FAIL_OPEN === 'true') return '{}';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `🚨 [guard-error] config-guard could not check this call (${String(e && e.message).slice(0, 200)}), so it is blocked. Run it yourself if you meant it, or set HOOK_FAIL_OPEN=true to let calls through when a guard fails.`,
    },
  });
}

// The model reads this, so it says what the user can do and names no variable.
// In ask mode the user reads it, in the prompt.
function formatReason({ id, reason }) {
  return `[${id}] ${reason}. Guardrail config is protected by config-guard. The user can make this change in their own terminal or editor, or choose a config-guard setting that allows it.`;
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8'); // a character split across two reads stays whole
  for await (const chunk of process.stdin) input += chunk;

  let data;
  try {
    data = JSON.parse(input);
    const { tool_name, tool_input, session_id, cwd, permission_mode } = data;

    if (ALLOW_OVERRIDE) {
      log({ level: 'ALLOW_OVERRIDE', tool: tool_name, session_id, cwd, permission_mode });
      return console.log('{}');
    }

    const result = checkTool(tool_name, tool_input || {}, SAFETY_LEVEL, cwd);

    if (result.blocked) {
      const shouldAsk = ASK[result.level] === true;
      const decision = shouldAsk ? 'ask' : 'deny';
      const command = tool_name === 'Bash' ? commandName(tool_input?.command) : undefined;
      log({ level: shouldAsk ? 'ASK' : 'BLOCKED', guard: 'config-guard', id: result.id, priority: result.level, decision, tool: tool_name, command, session_id, cwd, permission_mode });
      return console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: `${EMOJIS[result.level]} ${formatReason(result)}`
        }
      }));
    }
    console.log('{}');
  } catch (e) {
    // A JSON parse error quotes the input it failed on, so log a fixed text.
    const parsed = data !== null && typeof data === 'object';
    log({ level: 'ERROR', error: parsed ? e.message : 'hook input is not valid JSON' });
    console.log(parsed ? guardError(e) : '{}');
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    PROTECTED_PATHS, BASH_TOKENS, LEVELS, SAFETY_LEVEL, ASK,
    checkTool, checkFilePath, checkBashCommand, stripTextHeredocs, registeredHookScripts, commandName, formatReason,
  };
}
