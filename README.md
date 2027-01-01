# claude-code-hooks

🪝 Guardrails for Claude Code and Codex CLI. Browse the 22-plugin marketplace and check [host compatibility](#-using-codex).

[![GitHub stars](https://img.shields.io/github/stars/karanb192/claude-code-hooks?style=social)](https://github.com/karanb192/claude-code-hooks)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/karanb192/claude-code-hooks/actions/workflows/test.yml/badge.svg)](https://github.com/karanb192/claude-code-hooks/actions/workflows/test.yml)

**🌐 [Live site & catalog](https://hooks.karanbansal.in/)**

Before an agent runs a shell command or edits a file, these hooks check the action against rules outside the model. The [guard pack](plugins/guard-pack) blocks matched secret reads, dangerous commands, test disabling and destructive Git operations. A blocked call returns a reason to the agent. The [coverage limits](plugins/guard-pack#codex-cli) matter: hooks only see the events their host sends, and pattern checks are not a sandbox. The [rewrite record](tests/shell-rewrites.test.js) lists the command spellings the shell guards must refuse, the mentions they must allow, and the ones they still miss. The catalog also includes Claude Code automation, notifications and observability, with an [OWASP mapping](docs/owasp-llm-top-10-2026.md).

**Start with guard-pack. Choose your agent:**

Every plugin here runs on Node, so the agent needs Node 18 or later on its `PATH` (`node --version` should work in the shell you start it from). Without it guard-pack cannot start, and current Claude Code and Codex then refuse the tool calls it covers until the agent can find `node`.

Claude Code, inside a session:

```text
/plugin marketplace add karanb192/claude-code-hooks
/plugin install guard-pack@claude-code-hooks
```

Restart Claude Code after installing.

Codex CLI, from a shell:

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add guard-pack@claude-code-hooks
```

Open `/hooks` in Codex and approve the pack. Approve it again after updates; Codex skips unapproved or changed hooks. Do not install the pack alongside its individual guards. See the [Codex compatibility table](#-using-codex) before choosing other plugins.

### 🎬 Quick Demo

<table>
  <tr>
    <th align="center">Protecting Secrets</th>
    <th align="center">Blocking Dangerous Commands</th>
  </tr>
  <tr>
    <td valign="bottom" align="center"><img src="assets/block-secrets.png" alt="Hook blocking .env read" width="400"></td>
    <td valign="bottom" align="center"><img src="assets/block-dangerous-commands.png" alt="Hook blocking dangerous commands" width="400"></td>
  </tr>
</table>

A growing collection of tested, documented hooks. Every one installs as a one-command Claude Code plugin: run `/plugin marketplace add karanb192/claude-code-hooks`, then `/plugin install <name>@claude-code-hooks`; see [Install as a plugin](#-install-as-a-plugin) for the 22-plugin catalog. Prefer to own the file? Every plugin's script except those of guard-pack and dead-rules-audit also works standalone: copy `plugins/<name>/<name>.js` and wire it into `settings.json` yourself ([Quick Start](#-quick-start)).

---

## 📑 Table of Contents

- [Hooks](#-hooks)
- [Install as a plugin](#-install-as-a-plugin)
- [Using Codex?](#-using-codex)
- [Quick Start](#-quick-start)
- [Safety Levels](#-safety-levels)
- [Testing](#-testing)
- [Token Diet](#-token-diet)
- [Configuration Reference](#-configuration-reference)
- [Looking for mods?](#-looking-for-mods)
- [Contributing](#-contributing)
- [License](#-license)

---

## 🪝 Hooks

Every hook below is an installable plugin; each link goes to the plugin's directory, which holds the script, its tests, and a README. They're grouped by the event that fires them, because the event model is the thing worth learning.

### Session Lifecycle

Runs at session boundaries: inject context at **SessionStart** and capture outcomes at **Stop / SessionEnd**.

| Hook | Events | Description |
|------|---------|-------------|
| [session-logger](plugins/session-logger) | `SessionStart` + `PostToolUse` + `SessionEnd` | Writes a durable markdown log of every session (cwd, git repo, files touched, bash commands). `PostToolUse` registers with `"async": true` so logging never blocks Claude; concurrent writes are serialized with a file lock. Bash commands get best-effort secret redaction. Drop-in for Obsidian vaults via `CC_SESSION_LOG_DIR`. |
| [standup-autopilot](plugins/standup-autopilot) | `SessionStart` (`startup`) + `Stop` + `SessionEnd` | Writes your daily standup from what your agents actually did across repos: captures tasks, tests, PRs, and blockers from session transcripts and re-injects yesterday's open blockers next session |
| [nerf-receipts](plugins/nerf-receipts) | `SessionStart` + `PostToolUse` + `PostToolUseFailure` + `Stop` + `SubagentStop` + `SessionEnd` | Personal flight recorder: records your own failure rate, edit churn & tokens/task by model version, and flags real shifts when a model changes |
| [bounty-board](plugins/bounty-board) | `SessionStart` + `PostToolUse` + `SessionEnd` | Prices your repo's TODO/FIXME/HACK/skip debt as aging XP bounties, injects the top 3 as opportunistic side quests, and pays a bounty when it finds the marker gone |

### Instructions-Loaded

Fires when a CLAUDE.md or `.claude/rules/*.md` file is loaded into context. The event has no decision control, its exit code is ignored, and current Claude Code builds ignore even the universal `continue: false` on it (verified live), so detection and enforcement are split: the InstructionsLoaded registration records a per-session lock on a finding (and still emits `continue: false` for builds that honor it), and the same script registered on UserPromptSubmit and PreToolUse blocks every prompt and tool call for that session until a human fixes the file or deletes the named lock file. The plugin wires all three arms in one install.

| Hook | Matcher | Description |
|------|---------|-------------|
| [instructions-audit](plugins/instructions-audit) | all load reasons (narrow with `session_start\|nested_traversal\|path_glob_match\|include\|compact`) | Locks the session when an instruction file carries hidden directives (start-up files, including ones your configuration may not load, such as an AGENTS.md beside a CLAUDE.md, are audited on the first prompt or tool call, since plugin hooks register too late to see them load; later loads as they load): invisible-Unicode smuggling (zero-width, tag characters, variation-selector runs; the TrapDoor supply-chain signature), bidi overrides, directives to read or exfiltrate secrets, curl\|sh, decode-and-execute, and hook/settings tampering. Names the rule and line number so you can inspect the file; one install wires the detection arm plus both enforcement arms; `HOOK_AUDIT_LEVEL` tunes critical/high/strict, `HOOK_AUDIT_WARN_ONLY=true` warns without locking. |

### User-Prompt-Submit

Runs when the user submits a prompt, before Claude processes it. Can inject context or block the prompt.

| Hook | Events | Description |
|------|---------|-------------|
| [dead-end-registry](plugins/dead-end-registry) | `UserPromptSubmit` + `PreToolUse` (`Edit\|Write`) + `Stop` + `SubagentStop` + `PreCompact` | Remembers approaches you tried and reverted (reason + estimated token cost) and warns before you retry them: a prompt-submit card plus an ask-before-edit guard |
| [cache-tax](plugins/cache-tax) | `UserPromptSubmit` + `SessionStart` (`resume\|fork`) | Shows what your next message costs when the prompt cache has lapsed, before you pay it, and prices a cold `--resume`. `CACHE_TAX_BLOCK=1` refuses the message once instead of warning |

### Pre-Tool-Use

Runs **before** Claude executes a tool. Can block or modify the operation.

| Hook                                                          | Matcher                   | Description                                                      |
| ------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| [block-dangerous-commands](plugins/block-dangerous-commands)  | `Bash`                    | Blocks dangerous shell commands (rm -rf ~, fork bombs, curl\|sh, force push to main) before they run |
| [protect-secrets](plugins/protect-secrets)                    | `Read\|Edit\|Write\|Bash\|Grep` | Prevents reading/modifying/exfiltrating sensitive files          |
| [git-safety](plugins/git-safety)                              | `Bash`                    | Branch-aware git guardrails + destructive gh CLI protection      |
| [protect-tests](plugins/protect-tests)                        | `Bash\|Edit\|MultiEdit\|Write` | Stops "fake green": blocks deleting, renaming-away, or skip/xfail-disabling tests |
| [case-insensitive-guard](plugins/case-insensitive-guard)      | `Bash`                    | Stops `rm -rf content` destroying `Content` on case-insensitive filesystems (APFS/exFAT/NTFS): resolves real targets through `cd` chains and quotes |
| [config-guard](plugins/config-guard)                          | `Bash\|Edit\|MultiEdit\|Write` | Who guards the guards: blocks the agent from tampering with its own guardrail config (settings.json, `.claude/hooks/`, hooks.json, installed plugins under `~/.claude/plugins/`, `.mcp.json`, `~/.claude.json`, plugin manifests). Reads always pass. See [Config-Change](#config-change) for why and for its out-of-band sibling. |
| [subagent-spawn-cap](plugins/subagent-spawn-cap)              | `Agent\|Task`            | Per-session subagent spawn budget: asks at spawn 20 and every 10 after, denies at 60, nested fan-outs included. The total cap Claude Code 2.1.224 removed, back under your control. |
| [guard-pack](plugins/guard-pack)                              | `Bash\|Read\|Edit\|MultiEdit\|Write\|Agent\|Task\|Grep` | The seven guards above in one Node process. Install the pack or the individual guards, not both |

### Post-Tool-Use

Runs **after** Claude executes a tool. Can react to results.

| Hook                                                     | Matcher       | Description                                                                   |
| -------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------- |
| [auto-stage](plugins/auto-stage)                         | `Edit\|Write` | Runs `git add` after each edit, unless the file had unstaged changes          |
| [format-code](plugins/format-code)                       | `Write\|Edit` | Auto-formats Python (ruff) and JS/TS/HTML/JSON/MD/YAML (prettier) after edits |
| [context-hogs](plugins/context-hogs)                     | `Read\|Grep\|Glob\|Bash` (async) + `SessionEnd` + `SessionStart` | Per-file context-cost leaderboard: attributes each tool result's tokens to the files it loaded, so you see which files cost you the most |
| [pr-provenance-stamp](plugins/pr-provenance-stamp)       | `Edit\|MultiEdit\|Write\|Bash` (async) + `PostToolUseFailure` on `Bash` (async) + `PreToolUse` on `Bash` | Stamps a provenance receipt (prompts, est. spend, tests run, lines tracked as agent edits) into your PR body when Claude runs `gh pr create` |
| [dead-rules-audit](plugins/dead-rules-audit)             | `Edit\|MultiEdit\|Write` (async) + `SessionStart` + `SessionEnd` | CLAUDE.md compliance scorecard: tallies which rules Claude follows vs ignores as you edit, and flags chronically-ignored rules to promote into a deterministic hook |

### Notification

Fires when Claude needs user attention.

| Hook                                                                | Matcher                          | Description                                |
| ------------------------------------------------------------------- | -------------------------------- | ------------------------------------------ |
| [notify-permission](plugins/notify-permission) | `permission_prompt\|idle_prompt\|elicitation_dialog` + `PermissionRequest` (async) | Sends Slack alerts when Claude needs input |

### Config-Change

Fires when a configuration file changes during a session. Can block the change (exit 2), except for `policy_settings`.

| Hook                                                            | Matcher                                                                    | Description                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------ |
| [config-watch](plugins/config-watch)      | `user_settings\|project_settings\|local_settings\|policy_settings\|skills` | Makes every mid-session config change loudly visible (default), or blocks it outright with `CONFIG_WATCH_BLOCK=true`. Note: the docs guarantee ConfigChange can block via exit 2 but do not document its payload schema, so the hook parses defensively and logs the raw payload. |

**Why config-guard + config-watch exist:** the Aug 2026 [CHAINDROP npm worm](https://www.elastic.co/security-labs/shai-hulud-chaindrop-npm-supply-chain) hid its payload in `.claude/settings.json`, turning the agent's own config into its persistence mechanism. And [CVE-2026-25725](https://advisories.gitlab.com/pkg/npm/@anthropic-ai/claude-code/CVE-2026-25725) let sandboxed code escape by injecting hooks into a `settings.json` that did not exist yet, which is why `config-guard` treats creating a protected file as mutation. `config-guard` (PreToolUse) blocks the agent itself from rewriting its guardrails before damage happens; `config-watch` (ConfigChange) covers changes made by anything else while a session runs. For intentional config edits, make the change yourself, start the session with `CONFIG_GUARD_ALLOW=true`, or, on Claude Code, use [ask mode](#-ask-mode-prompt-instead-of-block) to get a prompt instead of a hard wall.

Install them as a pair:

```
/plugin install config-guard@claude-code-hooks
/plugin install config-watch@claude-code-hooks
```

> ⚠️ **Heads-up:** once `config-guard` is active it also blocks `claude plugin install/uninstall/disable` at its default `high` level (the plugin manager rewrites config too, including config-guard's own manifest). Run those commands in your own terminal, which the guard does not see, or start the session with `CONFIG_GUARD_ALLOW=true`.

### Utils

Tools to help you build and debug hooks.

| Tool                                               | Language | Description                                        |
| -------------------------------------------------- | -------- | -------------------------------------------------- |
| [event-logger](utils/event-logger.py) | Python   | Logs all hook events to inspect payload structures |

> 💡 **Building a new hook?** Use `event-logger.py` to discover what data Claude Code provides for each event before writing your own hooks.

---

## 🔌 Install as a plugin

This repo is a **Claude Code plugin marketplace**, so you can install a single hook: no copying scripts, no editing `settings.json` by hand.

The agent needs Node 18 or later on its `PATH`: every plugin's hook is a Node script.

**1. Add the marketplace (once):**

```
/plugin marketplace add karanb192/claude-code-hooks
```

**2. Install just the hook you want:**

```
/plugin install context-hogs@claude-code-hooks
```

**3. Restart Claude Code**: the hook is active.

| Plugin                               | What it does                                                                                                                              | Command / config                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| [context-hogs](plugins/context-hogs) | Per-file context-cost leaderboard: attributes each tool result's tokens to the files it loaded, so you see which files cost you the most | `/context-hogs:leaderboard` renders the board on demand |
| [cache-tax](plugins/cache-tax) | The comeback price of a cold prompt cache, before you pay it: warns (or refuses once) when your next message re-writes a lapsed 1-hour cache at up to 80x the read rate, prices a stale `--resume`, and doubles as a status line segment with minutes left and the cold cost. A Mod form with keep-warm lives in [its own repository](https://github.com/karanb192/cache-tax) | `/cache-tax:status` renders the card; `CACHE_TAX_BLOCK=1` refuses instead of warning; `cache-tax.js --statusline` for the segment |
| [nerf-receipts](plugins/nerf-receipts) | Personal flight recorder: records your own failure rate, edit churn & tokens/task by model version, and flags real shifts when a model changes | `/nerf-receipts:receipts` renders the trend card on demand |
| [dead-rules-audit](plugins/dead-rules-audit) | CLAUDE.md compliance scorecard: tallies which rules Claude follows vs ignores as you edit (SessionStart + PostToolUse + SessionEnd), and flags chronically-ignored rules to promote into a deterministic hook | `/dead-rules-audit:scorecard` renders the scorecard on demand |
| [pr-provenance-stamp](plugins/pr-provenance-stamp) | Stamps a provenance receipt (prompts, est. spend, tests run, lines tracked as agent edits) into your PR body when Claude runs `gh pr create` | `/pr-provenance-stamp:provenance` renders the receipt on demand |
| [standup-autopilot](plugins/standup-autopilot) | Writes your daily standup from what your agents actually did across repos: captures tasks, tests, PRs, and blockers from session transcripts and re-injects yesterday's open blockers next session | `/standup-autopilot:standup` renders today's card on demand |
| [dead-end-registry](plugins/dead-end-registry) | Remembers approaches you tried and reverted (reason + estimated token cost) and warns before you retry them: a prompt-submit card plus an ask-before-edit guard | `/dead-end-registry:dead-ends` renders the registry on demand |
| [bounty-board](plugins/bounty-board) | Prices your repo's TODO/FIXME/HACK/skip debt as aging XP bounties, injects the top 3 as opportunistic side quests, and pays a bounty when it finds the marker gone | `/bounty-board:board` renders the board on demand |
| [guard-pack](plugins/guard-pack) | **The seven guards below in one Node process** per matching tool call, where the separate plugins start one for every guard that matches (six for a Bash call). It does not include config-watch or instructions-audit. The first deny wins and a later deny outranks an earlier ask, in that guard's own format. Do not install alongside the individual guards. Also runs in Codex CLI from 1.3.0, edits included; see [its README](plugins/guard-pack#codex-cli). | `HOOK_SAFETY_LEVEL` applies to the six pattern guards uniformly; `HOOK_ASK_*`, `CONFIG_GUARD_ALLOW`, and `SPAWN_CAP_*` pass through |
| [block-dangerous-commands](plugins/block-dangerous-commands) | Blocks dangerous shell commands (rm -rf ~, fork bombs, curl\|sh, force push to main) before they run | `HOOK_SAFETY_LEVEL` picks critical/high/strict (default high); `HOOK_ASK_*` prompts instead of denying |
| [protect-secrets](plugins/protect-secrets) | Prevents reading, modifying, or exfiltrating sensitive files (.env, SSH keys, cloud creds, keystores), including feeding them to an external model CLI or model API, by denying or asking before the tool call runs | `HOOK_SAFETY_LEVEL` (critical/high/strict, default high), `HOOK_ASK_CRITICAL/HIGH/STRICT` ask mode; `/plugin install protect-secrets@claude-code-hooks` |
| [git-safety](plugins/git-safety) | Branch-aware git guardrails + destructive gh CLI protection: blocks pushes to main/master, protected-branch deletion, direct changes on a protected branch, and gh pr merge/close, issue close, release/repo delete | `HOOK_SAFETY_LEVEL` = `critical`/`high`/`strict` (default `high`); `/plugin install git-safety@claude-code-hooks` |
| [protect-tests](plugins/protect-tests) | Stops "fake green": blocks deleting, renaming-away, or skip/xfail-disabling tests instead of fixing the code (PreToolUse on `Bash\|Edit\|MultiEdit\|Write`) | `HOOK_SAFETY_LEVEL=critical\|high\|strict` (default `high`); `/plugin install protect-tests@claude-code-hooks` |
| [case-insensitive-guard](plugins/case-insensitive-guard) | Stops `rm -rf content` destroying `Content` on case-insensitive filesystems (APFS/exFAT/NTFS): resolves real targets through `cd` chains, quotes, and subshells | `HOOK_SAFETY_LEVEL=critical\|high\|strict` (default `high`); ask mode via `HOOK_ASK_CRITICAL/HIGH/STRICT=true` |
| [config-guard](plugins/config-guard) | Who guards the guards: blocks the agent from tampering with its own guardrail config (settings files, `.claude/hooks/`, hooks.json, installed plugins under `~/.claude/plugins/`, `.mcp.json`, `~/.claude.json`, plugin manifests, `claude config/mcp/plugin` CLI writes); reads always pass, creating a protected file counts as mutation. | `HOOK_SAFETY_LEVEL` (critical/high/strict, default high), `CONFIG_GUARD_ALLOW=true` escape hatch, `HOOK_ASK_*` ask mode |
| [subagent-spawn-cap](plugins/subagent-spawn-cap) | Per-session subagent spawn budget: counts every `Agent` call (nested spawns included) in an append-only ledger, asks at 20, 30, 40, 50 and denies at 60. The total cap Claude Code 2.1.224 removed, back under your control; the native concurrency and depth caps bound the rate, not the total. | `SPAWN_CAP_ASK` (default 20), `SPAWN_CAP_ASK_STEP` (default 10), `SPAWN_CAP_DENY` (default 60), `SPAWN_CAP_ALLOW=true` bypass while set; unattended runs: set ASK equal to DENY |
| [config-watch](plugins/config-watch) | Makes every mid-session config change loudly visible (default) or blocks it outright, catching out-of-band settings.json writes like the CHAINDROP worm's persistence trick. | `CONFIG_WATCH_BLOCK=true` to block (exit 2); `policy_settings` always warns; or `/plugin install config-watch@claude-code-hooks` |
| [auto-stage](plugins/auto-stage) | Runs `git add` on each file Claude edits or writes. A file that had unstaged changes before the edit is left alone, and the log says so | No config needed; `/plugin install auto-stage@claude-code-hooks`; logs to `~/.claude/hooks-logs/` |
| [format-code](plugins/format-code) | Auto-formats Python (ruff) and JS/TS/HTML/JSON/MD/YAML (prettier) after every Write/Edit. With `auto-stage` [installed too](plugins/format-code#the-git-index-and-auto-stage), the formatted version is staged (Claude Code only) | `/plugin install format-code@claude-code-hooks`; needs `ruff` on PATH for Python and `npx` for the rest; `FORMAT_CODE_STAGE=off` keeps it away from the index |
| [session-logger](plugins/session-logger) | Writes a durable markdown log of every session (cwd, git repo/branch, files touched, bash commands with best-effort secret redaction); `PostToolUse` runs async so logging never blocks Claude, and concurrent writes are serialized with a file lock. | `CC_SESSION_LOG_DIR` (point at an Obsidian vault for sync), `CC_SESSION_BASH_TRUNCATE`; `/plugin install session-logger@claude-code-hooks` |
| [instructions-audit](plugins/instructions-audit) | Audits CLAUDE.md / AGENTS.md / `.claude/rules/*.md` (start-up files on the first prompt or tool call, including ones your configuration may not load; later files as they load) and locks the session on hidden or hostile directives (invisible-Unicode smuggling, secret read/exfil, curl\|sh, decode-and-execute, hook/settings tampering); one install wires the detection arm plus both enforcement arms | `HOOK_AUDIT_LEVEL` tunes critical/high/strict; `HOOK_AUDIT_WARN_ONLY=true` warns without locking |
| [notify-permission](plugins/notify-permission) | Sends Slack alerts when Claude needs input (permission, idle, or choice prompts): a card with the project, the session, the notification's message and, for a permission prompt, the tool's name | Requires `CCH_SLA_WEBHOOK` (Slack webhook URL); or `/plugin install notify-permission@claude-code-hooks` |

> ⚡ The pure recorder events in these plugins run **async**: they record in the background and add **~zero latency** to a tool call. Guard hooks stay synchronous on purpose: a deny has to land before the tool runs. Plugins with a card render it on demand via their own command (e.g. `/context-hogs:leaderboard`). `context-hogs`, `nerf-receipts`, `dead-rules-audit` and `bounty-board` also show theirs each time a session starts, and `bounty-board` shows its payout card each time a bounty is paid. Some plugins build a card at SessionEnd, but Claude Code discards what a hook returns there, so that one is not displayed.

Prefer the classic route? Every plugin's script except those of guard-pack and dead-rules-audit is self-contained: copy `plugins/<name>/<name>.js` and register it in `settings.json` yourself. Those two also need their `lib/` directory next to the script, and cache-tax by default reads its prices from the `prices.json` beside it (`CACHE_TAX_PRICES_FILE` or `CACHE_TAX_PRICES` can supply them instead); see [Quick Start](#-quick-start).

### Migrating from hook-scripts/

Earlier versions shipped the standalone scripts under `hook-scripts/`; that directory is gone and every script now lives in its plugin dir as `plugins/<name>/<name>.js`. Two situations need action:

- **Your `settings.json` points into a clone of this repo** (for example `node ~/repos/claude-code-hooks/hook-scripts/pre-tool-use/block-dangerous-commands.js`). After you pull, that path no longer exists, and Claude Code treats a failing hook command as a non-blocking error: the guard stops enforcing without any visible sign. Fix it now, not later: install the plugin, or repoint the command at `plugins/<name>/<name>.js`.
- **You copied a script to a stable location** (like `~/.claude/hooks/`). Your copy keeps working untouched. If you install the plugin version, remove the manual `settings.json` registration first, or the hook runs twice on every matching event: double latency, double log entries, double denials.

---

## 🤖 Using Codex?

These plugins were written for Claude Code. Codex CLI reads the same marketplace, so they install there too, but most of them only partly work. Unless a plugin's own README says it supports Codex, expect the behaviour below. It was measured live on Codex CLI 0.167.1 for block-dangerous-commands, protect-secrets and protect-tests, and the other rows follow from what each plugin reads. The Codex side was rechecked against the 0.169.0 source.

```
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add <name>@claude-code-hooks
```

Codex needs Node 18 or later on its `PATH` as well.

Then open `/hooks` in Codex and approve the plugin's hooks. Codex skips any hook you have not approved, and it stops running them again whenever the plugin's files change, so approve again after each update.

| On Codex | Plugins | Why |
| --- | --- | --- |
| Native support | [guard-pack](plugins/guard-pack#codex-cli) from 1.4.0 and all seven current standalone guards | Shell and native patch checks; asks become blocks. The pack also includes Codex config protection and a deny-only, per-thread spawn budget. Install the pack or individual guards, not both |
| Native workflow support | [auto-stage](plugins/auto-stage#codex-cli), [format-code](plugins/format-code#codex-cli) and [session-logger](plugins/session-logger#codex-cli), each from 1.1.0 | Stage or format successful native patches; record lifecycle, patch paths and shell commands. Formatting skips project settings and ignore files; unconfigured files use installed Ruff/Prettier 3 defaults without lint autofixes. Shell-edited paths are not tracked. From auto-stage 1.2.0, a file with unstaged changes is not staged, and that includes formatting: [run `git add` on formatted files](plugins/format-code#codex-cli) |
| Older versions | guard-pack 1.3.x | Shell and native patches, without the Codex spawn cap or full config-path coverage. Older standalone guards have no native patch adapter and do not safely support ask mode |
| Claude Code only for now | Every other plugin | They rely on Claude Code transcripts, its edit events, or events Codex doesn't have (`Notification`, `ConfigChange`, `InstructionsLoaded`, the status line) |

Codex workflow diagnostics are in `$CODEX_HOME/hooks-logs` (default `~/.codex/hooks-logs`). Guard diagnostics remain in `~/.claude/hooks-logs` with `host: "codex"`. Session notes use `$CODEX_HOME/session-notes`, or `CC_SESSION_LOG_DIR` when set.

Two more things change under Codex.

- **Ask becomes block.** The current pack and standalone guards convert ask-mode matches into blocks. The spawn cap ignores ask settings and uses `SPAWN_CAP_DENY`; see [its Codex policy](plugins/subagent-spawn-cap#codex-cli).
- **Reads are shell commands.** Codex has no Read or Grep tool. It reads files with `cat`, `rg` and the like, so protect-secrets catches a read only when the command names the file.

---

## 🚀 Quick Start

The agent needs Node 18 or later on its `PATH`.

**1. Add the marketplace and install a hook:**

```
/plugin marketplace add karanb192/claude-code-hooks
/plugin install block-dangerous-commands@claude-code-hooks
```

**2. Restart Claude Code**: the hook is now active.

### The classic way (copy the script)

Every plugin's script except those of guard-pack and dead-rules-audit works standalone, so you can skip the marketplace and own the file:

**1. Clone this repo and copy the hook script:**

```bash
git clone https://github.com/karanb192/claude-code-hooks.git
cd claude-code-hooks
mkdir -p ~/.claude/hooks
cp plugins/block-dangerous-commands/block-dangerous-commands.js ~/.claude/hooks/
```

guard-pack loads its guards from `lib/`, so give it a directory of its own and copy both:

```bash
mkdir -p ~/.claude/hooks/guard-pack
cp -R plugins/guard-pack/guard-pack.js plugins/guard-pack/lib ~/.claude/hooks/guard-pack/
```

Register `~/.claude/hooks/guard-pack/guard-pack.js` with the matcher from [its hooks.json](plugins/guard-pack/hooks/hooks.json). dead-rules-audit loads two files from its own `lib/`, so copy it the same way, into a directory of its own.

**2. Go to your own project, not the clone, and add this to its `.claude/settings.json`** (or to `~/.claude/settings.json`, for every project):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/hooks/block-dangerous-commands.js",
            "timeout": 10,
            "onFailure": "block"
          }
        ]
      }
    ]
  }
}
```

**3. Restart Claude Code in that project and open `/hooks`**: the command must be listed under `PreToolUse`. That shows it is registered.

To see the script refuse, hand it a sample call. This runs nothing, and it does not show that the hook is registered:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git reset --hard"}}' | node ~/.claude/hooks/block-dangerous-commands.js
```

It prints a JSON answer with `"permissionDecision":"deny"` and exits 0.

`"onFailure": "block"` makes Claude Code (v2.1.295 or later) refuse the call when the guard times out or cannot start. Leave it out to let the call through instead; see [When a guard fails](#-when-a-guard-fails).

> 💡 **Tip:** Use multiple hooks together. Combine `block-dangerous-commands` + `protect-secrets` for comprehensive safety.

---

## 🛡️ Safety Levels

Security hooks support configurable safety levels:

| Level      | What's Blocked                                                | Use Case            |
| ---------- | ------------------------------------------------------------- | ------------------- |
| `critical` | Catastrophic only (rm -rf ~, fork bombs, dd to disk)          | Maximum flexibility |
| `high`     | + Risky (force push main, secrets exposure, git reset --hard) | **Recommended**     |
| `strict`   | + Cautionary (any force push, sudo rm, docker prune)          | Maximum safety      |

**To change:** set the `HOOK_SAFETY_LEVEL` environment variable to `critical`, `high`, or `strict` (anything else falls back to `high`). All six pattern guards read it: `block-dangerous-commands`, `protect-secrets`, `git-safety`, `protect-tests`, `case-insensitive-guard`, and `config-guard`. (`instructions-audit` uses `HOOK_AUDIT_LEVEL` for the same three levels; `subagent-spawn-cap` is a budget, not a pattern set, so it has its own `SPAWN_CAP_ASK` / `SPAWN_CAP_DENY`.) The `env` block in `settings.json` applies it to every session:

```json
{
  "env": {
    "HOOK_SAFETY_LEVEL": "strict"
  }
}
```

Running a copied script the classic way? You can still edit the `SAFETY_LEVEL` default at the top of the hook instead; for installed plugins prefer the env var, since plugin updates overwrite edited files.

```javascript
const SAFETY_LEVEL = "strict"; // or 'critical', 'high'
```

### 🙋 Ask mode (prompt instead of block)

`block-dangerous-commands`, `protect-secrets`, `case-insensitive-guard`, and `config-guard` can **ask** instead of denying outright. When ask mode is on for a level, matching operations return `permissionDecision: "ask"`; Claude Code shows the reason and lets you approve or reject, instead of hard-blocking.

Enable per level via environment variables (the literal string `true`; anything else means deny):

| Variable            | Affects                                        |
| ------------------- | ---------------------------------------------- |
| `HOOK_ASK_CRITICAL` | `critical`-level patterns (rm -rf ~, .env, …)  |
| `HOOK_ASK_HIGH`     | `high`-level patterns (git reset --hard, …)    |
| `HOOK_ASK_STRICT`   | `strict`-level patterns (any force push, …)    |

Set them in the `env` block of `settings.json` (works for plugins and classic copies alike):

```json
{
  "env": {
    "HOOK_ASK_STRICT": "true"
  }
}
```

Classic copies can also take them inline in the hook command: `"command": "HOOK_ASK_STRICT=true node ~/.claude/hooks/block-dangerous-commands.js"`.

Everything defaults to **deny**: ask mode is strictly opt-in. A common setup: keep `critical` on deny, set `HOOK_ASK_STRICT=true` so cautionary patterns prompt instead of blocking.

### 🧯 When a guard fails

A guard that cannot finish its check refuses the call it was guarding. This covers the seven guards and guard-pack (guard-pack 1.5.0 and the standalone guards released with it); the workflow and observability plugins still let the call through.

| The guard... | Claude Code | Codex CLI |
| --- | --- | --- |
| throws inside its check | Denied with a `[guard-error]` reason naming the guard and the error | Blocked (exit 2), same reason |
| runs past its 10 s timeout | Blocked by `"onFailure": "block"` on v2.1.295 or later; older versions ignore the key and let the call run | Runs: Codex has no setting that blocks on a timeout |
| cannot start (`node` missing from PATH) | Blocked on v2.1.295 or later, as above | Blocked: the hook command ends in `\|\| exit 2` |

Input that is not JSON still passes, because the host never sends it and there is no call to check.

**To get the old allow-on-failure behaviour back,** set `HOOK_FAIL_OPEN=true` in the `env` block of `settings.json` (or export it before launching Codex). A guard that throws then lets the call through, as before. The block on a timeout or a missing `node` comes from the plugin's hook registration, which plugin updates overwrite; to drop it too, uninstall the plugin and register the script yourself without `onFailure` (and, on Codex, without `|| exit 2`), as in [The classic way](#the-classic-way-copy-the-script).

---

## 🗺️ OWASP mapping

[docs/owasp-llm-top-10-2026.md](docs/owasp-llm-top-10-2026.md) maps selected hooks in this repo against the [OWASP LLM Top 10 2026](https://genai.owasp.org/resource/owasp-genai-llm-top-10-2026/), risk by risk.
The verdicts are honest: risks a runtime hook genuinely covers are marked covered, risks it cannot touch are marked N/A, and the gaps (rate limiting, output scanning, dependency validation) are listed as wanted contributions.
It also points agent-specific risks at the OWASP Top 10 for Agentic Applications and names the four ASI risks these hooks land on.

---

## 🧪 Testing

Requires **Node ≥ 18** (no npm dependencies). The `format-code` tests exercise the real formatters, so install Prettier 3 (`npm install -g prettier@3`) and `ruff` to run them all; a test whose formatter is missing is skipped and names it. CI installs both and skips none. All hooks include comprehensive tests, run in CI on Node 18, 20, and 22:

```bash
# Run all tests
npm test

# Run a single plugin's tests
node --test plugins/block-dangerous-commands/tests/block-dangerous-commands.test.js
```

**Test coverage:**

- ✅ Unit tests for core functions
- ✅ Integration tests for stdin/stdout flow
- ✅ Config validation tests

---

## ⚡ Performance

A synchronous hook adds its full runtime to every matching tool call. Most of that is Node starting, which no hook can avoid and which differs a lot between machines and Node builds, so [`bench/`](bench/) times Node alone beside every hook. In the committed results (Apple M5 Pro, Node v26.13, 2026-12-31) Node alone takes about 58 ms. A single guard adds 4 to 11 ms to that, and guard-pack adds 43 ms with all seven guards loaded in one process, 102 ms in all for a Bash call. Installed separately, the six guards that act on a Bash call each start a process of their own; the bench times each alone and not the six side by side. The two PostToolUse hooks start real subprocesses and cost more: auto-stage 117 ms with its git calls, format-code 90 ms with one `ruff format`. [`bench/RESULTS.md`](bench/RESULTS.md) has every row; reproduce with `node bench/run.mjs`.

---

## 🍃 Token Diet

Not every context problem needs a hook. [docs/token-diet.md](docs/token-diet.md) is three presets (light, lean, strict) built from settings Claude Code already ships: the per-Read token cap, the subagent model and concurrency knobs, the auto-compact window, and `bashOutputMaxChars`, each linked to where it is documented, with a table of what they replace from [Spotify's shunt](https://github.com/spotify/portal-ai-plugins/tree/main/plugins/shunt) plugin.
Measure before you change anything: [`bench/read-replay`](bench/read-replay/) replays your own transcripts and prints how many Read calls a 350-line gate would have caught and what share of your context tokens they were. One command, nothing leaves your machine.

---

## 📖 Configuration Reference

See the [official Claude Code hooks documentation](https://code.claude.com/docs/en/hooks) for:

- All hook events and their lifecycles
- Input/output JSON formats
- Matcher patterns
- Environment variables

---

## 🧩 Looking for mods?

The hooks here are scripts that run on Claude Code's hook events. Mods are the newer plugin form: JavaScript or TypeScript functions that can also change the interface, from Claude Code 2.1.287.

[Awesome Claude Code Mods](https://github.com/karanb192/awesome-claude-code-mods) catalogues thousands of them and records what each one can read, write, run or send over the network. Browse it at [mods.aidojo.si](https://mods.aidojo.si/). The mod form of cache-tax lives at [karanb192/cache-tax](https://github.com/karanb192/cache-tax).

---

## 🤝 Contributing

Contributions welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

**Ideas for new hooks:**

| Hook               | Event            | Description                                     |
| ------------------ | ---------------- | ----------------------------------------------- |
| `context-snapshot` | PreCompact       | Preserve context before compaction              |
| `ntfy-notify`      | Notification     | Free mobile push via [ntfy.sh](https://ntfy.sh) |
| `discord-notify`   | Notification     | Discord webhook alerts                          |
| `tts-alerts`       | Notification     | Voice notifications via say/espeak              |
| `rules-injector`   | UserPromptSubmit | Auto-inject CLAUDE.md rules                     |
| `rate-limiter`     | PreToolUse       | Limit tool calls per minute                     |
| `context-injector` | SessionStart     | Inject project context on session start         |

---

## 👤 Author

Built by [Karan Bansal](https://karanbansal.in), Head of AI at ArmorCode. These hooks are the basis of my OWASP GenAI Summit talk, [Hardening AI Coding Agents with Hooks](https://karanbansal.in/talks/) (slides and recording there).

I write about Claude Code, MCP, and production agentic AI at [karanbansal.in/blog](https://karanbansal.in/blog/).

---

## 📄 License

MIT © [karanb192](https://github.com/karanb192)
