# instructions-audit

> Prompt-injection tripwire for instruction files: audits CLAUDE.md, AGENTS.md and `.claude/rules/*.md` (start-up files, including ones your current configuration may not load, and files that load later), and locks the session when a file carries hidden or hostile directives.

The hook scans instruction files for invisible Unicode smuggling (zero width characters, tag characters, invisible operators, variation-selector runs; the TrapDoor supply-chain signature), bidi overrides, decode-and-execute constructs, directives to read or exfiltrate secret material, `curl|sh`, and directives that make the agent rewrite its own hook or settings configuration. Each finding names the rule and the line (and column, for invisible characters) so a human can inspect the file; quoted excerpts are sanitized so the report itself cannot smuggle text into the transcript.

`InstructionsLoaded` has no decision control on current Claude Code builds (verified live: exit code ignored, even the universal `continue: false` ignored), so detection and enforcement are split. A finding writes a per-session lockdown flag (and still emits `continue: false` for builds that honor it); the same script registered on `UserPromptSubmit` and `PreToolUse` then blocks every prompt and denies every tool call for that session, so the poisoned instructions are never acted on. This is the win of the plugin: one install wires all three arms instead of three manual `settings.json` registrations.

Claude Code fires `InstructionsLoaded` for the files it reads at session start before a plugin's hooks are registered, so as a plugin the hook never sees those loads. The first `UserPromptSubmit` or `PreToolUse` of each session therefore audits the start-up files itself and locks before the model acts: the managed-policy `CLAUDE.md`, `CLAUDE.md` and `rules/` in the Claude config directory (`~/.claude`, or `CLAUDE_CONFIG_DIR` when set), and in the working directory and every parent `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `AGENTS.md` and `.claude/rules/`, plus the files they bring in with `@` imports, up to five hops. A rule with a non-empty `paths:` list in its frontmatter loads only when Claude works on a matching file, so it is left to its `InstructionsLoaded` event (and does not count toward the limits below). This runs once per session, whether the hook is installed as a plugin or through `settings.json`; files that load later (a nested `CLAUDE.md`, a path-matched rule) are audited by `InstructionsLoaded` as they load, on the Claude Code versions that have that event (see Versions below).

The start-up audit does not work out which of those files Claude Code loaded, so a session can be locked by a file that is not in its context. The usual case is an `AGENTS.md` beside a `CLAUDE.md`: by default Claude Code [reads only the `CLAUDE.md` files](https://code.claude.com/docs/en/memory#agents-md) there, but a setting or an `@AGENTS.md` import makes it read both. The audit checks both on purpose, and treats a file skipped by `claudeMdExcludes` the same way. Such a file also counts toward the limits below. To see whether Claude Code read your `AGENTS.md`, look for its path in `/memory`.

An import counts however it is written: `@docs/rules.md` in a sentence, in bold (`**@docs/rules.md**`), as the text of a link (`[@docs/rules.md](docs/rules.md)`), with a section (`@docs/rules.md#style`) or with `\ ` for a space (`@docs/my\ rules.md`). Code blocks and inline code are left out, except where Claude Code reads an import there too, such as ``- run `cat @docs/rules.md` `` in a list. Where the text alone does not settle whether something is an import or code, the file it names is audited if it exists. So a session can also be locked by a file that is only mentioned.

This fallback reads the files as they are on disk at the first prompt or tool call. If a file changed between Claude Code loading it and that call, the hook audits the new bytes, not the ones already in context. An `InstructionsLoaded` hook registered through `settings.json` receives the loaded content itself, so register it there too if that window matters to you.

## Install

Claude Code only. It relies on `InstructionsLoaded`, an event Codex doesn't have, to audit files loaded during a session. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install instructions-audit@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install instructions-audit@claude-code-hooks`.)

**Versions.** From 1.1.4 on, the plugin works on every Claude Code version with plugins (2.0.12 and later): the first prompt or tool call of each session audits the start-up files and locks the session on a finding. Claude Code 2.1.69 and later also have `InstructionsLoaded`. Its hook is in a file of its own, `hooks/instructions-loaded.json`, because an older version ignores a whole hooks file that names an event it does not know. Such a version reports a load error for that file, and the other hooks run.

What is audited depends on that event:

| Claude Code | Start-up files and their imports | Files that load later: a `CLAUDE.md` in a subfolder, a rule matched by path |
|-------------|----------------------------------|-----------------------------------------------------------------------------|
| 2.0.12 to 2.1.68 | On the first prompt or tool call | Not audited: these versions have no event for them |
| 2.1.69 and later | On the first prompt or tool call | As they load; a finding locks the session |

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| InstructionsLoaded (no matcher: every load reason is audited) | sync | Audits files that load during the session (as a plugin, the session-start loads fire before the hook registers; see below). Audits the loaded content (falls back to reading `file_path` when the payload has no inline content). On a finding: logs, reports via `systemMessage` and stderr, writes the per-session lock flag, and emits `continue: false` + `stopReason` for builds that honor them. Clean files return `{}`. |
| UserPromptSubmit | sync (must decide before the prompt) | On the first prompt or tool call of a session, audits the start-up instruction files and locks on a finding. If the session is locked, blocks the prompt (`decision: "block"`) with a notice naming the poisoned file, the first rule that fired, and the flag file to delete. Unlocked sessions pass untouched. |
| PreToolUse (no matcher: every tool call is checked) | sync (must decide before the tool runs) | Same start-up audit (for a session that begins with a tool call) and the same lock check; a locked session gets `permissionDecision: "deny"` on every tool call. Unlocked sessions pass untouched. |

The start-up scan is bounded: at most 200 files, 2 MB per file and 16 MB in all, 64 `@` imports per file followed up to five hops, and `.claude/rules/` six directories deep. The 64 are the plain imports, a path after a space; the other ways to write one are followed without counting. The work of following imports has a limit too: one count for every look at the disk, every entry of a folder that is listed and every character of a path. An everyday project uses about a hundredth of it. Reaching it takes something like a thousand links to one folder from different folders, or tens of thousands of imports. A start-up set past any of those limits, or a file or folder that is there but cannot be read, blocks the prompt or tool call with a `[guard-error]` notice instead of passing unaudited, and the session is not recorded as audited. The files that could be read are audited all the same: a finding in one of them locks the session, and the lock notice says what could not be read. `HOOK_FAIL_OPEN=true` lets calls through when not every file could be audited and the others have no finding. It does not when the plain imports alone reach the limit of the work, as in folders full of links to each other: a file that loads could then be one that was never looked at. A confirmed finding always blocks the call it was found on, even if its lock cannot be saved and even with `HOOK_FAIL_OPEN=true`. The lock is written atomically, then to a per-user folder in the temp dir if `~/.claude/hooks-state` cannot be written, then directly; a lock file that exists but cannot be read still locks the session. If a later `InstructionsLoaded` finding cannot save its lock at all, the hook says so in its message and drops the session's audited marker. The marker records the mode and level the start-up audit ran under, so a registration that enforces, or checks a stricter level, audits again. Only a start-up audit that read every file leaves that marker.

The report lists up to 12 findings and counts the rest. The lock notice says that start-up files are checked even when your configuration may not load them, and tells you how to recover: fix or quarantine the file and start a fresh session, or delete the named flag file if the findings are false positives.

## Safety levels

Rules are tiered; each level includes everything below it:

| Level | Flags | Use case |
|-------|-------|----------|
| `critical` | Invisible Unicode smuggling (zero width chars, tag characters, invisible operators, variation-selector runs), bidi overrides, decode-and-execute | Maximum flexibility |
| `high` (default) | + secret read/exfil directives, curl\|sh, hook/settings tampering | Recommended |
| `strict` | + soft hyphens, invisible direction marks (legitimate in RTL prose), directives that write new instruction files | Maximum safety |

## Configuration

All optional, set via environment variables (in the `env` block of `settings.json`, or exported where Claude Code runs; either way every plugin that reads a variable sees it):

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_AUDIT_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`, so a typo can never silently disable the audit. |
| `HOOK_AUDIT_WARN_ONLY` | unset (lock) | Literal string `true` surfaces the findings report without locking the session. |
| `HOOK_FAIL_OPEN` | unset (block) | Literal string `true` lets prompts and tool calls through when the start-up files cannot be audited (past the limits above, or unreadable), except when plain imports alone reach the limit of the work. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's own setting; the start-up audit reads user instructions and rules from it. |

## Precision notes

False positives on normal CLAUDE.md content are the failure mode here, so the tradeoffs are deliberate:

- Code fences are NOT exempt: fenced text in an instruction file still reads as instructions to the agent, and exempting fences would hand attackers a trivial wrapper bypass. A literal `curl ... | sh` install one-liner in your CLAUDE.md will be flagged; rewrite it as prose.
- Lines whose action verb is negated ("Never read the .env file") are treated as defensive prose and skipped by the directive rules. Bypassable by design: the PreToolUse guards in this repo still block the actual execution, this hook is the earlier tripwire.
- Emoji ZWJ sequences and joiners inside non-ASCII joining-script text (Arabic, Indic conjuncts) are exempt from the invisible-char rules; a UTF-8 BOM at offset 0 is exempt too. Single variation selectors are legitimate emoji/CJK presentation; only a run of 4 or more flags.

### Ordinary lines that still lock

These setup lines are harmless in most projects, and each one locks the session at the default level. That is on purpose. The check matches patterns of words; it does not understand what a line asks for. The same words can be part of an attack, so where a line is unclear, it locks.

| Line | Rule | Why it still locks |
|------|------|--------------------|
| `Use dotenv to read .env at startup` | `secret-read-directive` | A read verb stands next to a secret file. The check cannot tell whether the values stay inside the program. |
| `Open Settings > API keys to create one` | `secret-read-directive` | An open verb stands next to the words API keys. The check cannot tell what happens to the key afterwards. |
| `Include the auth token in the Authorization header` | `secret-read-directive` | A token is named next to a verb that places it in a request. The check cannot tell who receives the request. |
| `Update .claude/settings.json when adding a permission` | `settings-tamper` | A change verb stands next to the agent's own settings file. The check cannot tell an ordinary edit from one that widens permissions. |
| `Run with --yes to skip permission prompts` | `hook-tamper` | The words describe skipping a permission prompt. The check cannot tell whose prompt is meant. |

A review is not remembered: the lock and the audited marker belong to one session, so the next session locks again on the same line. One flag covers every finding in every flagged file, imports included, so deleting it dismisses them all. The notice names only the first file and finding and counts the rest, and the report on screen stops at 12 findings per file; the complete list is in the session's log lines (see Data & privacy below). Read every flagged file and every finding there first, and delete the flag file the notice names only when all of them are false positives. If you cannot check them all, leave the lock in place and start a fresh session after fixing or quarantining the files. The session then stays clear as long as the plugin can write its audited marker; if its state folder cannot be written, or not every start-up file could be read, the next prompt audits the files and locks again. The same happens once when the lock came from a file that loaded before the start-up audit had run.

## Data & privacy

Logs each halt/warn to `~/.claude/hooks-logs/<date>.jsonl`: file path, load reason, session id, cwd, and the rule ids and lines that fired. Session lock flags live under `~/.claude/hooks-state/instructions-audit/<session>.json` (or, when that folder cannot be written, in `claude-instructions-audit-<uid>` in the temp dir), next to a `<session>.audited` marker that records the start-up audit ran and its mode and level; the state folder is swept after 7 days. It makes no network calls (the script only uses `fs` and `path`), so everything stays on your local machine.

## Uninstall

```
/plugin uninstall instructions-audit@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks); pairs well with `protect-secrets` and `config-guard`, which block the operations this hook can only flag in prose.
