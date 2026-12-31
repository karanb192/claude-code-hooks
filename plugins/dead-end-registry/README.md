# dead-end-registry

> Remembers approaches you tried and reverted (with reason and estimated token cost) and warns before you retry them.

On `Stop`, `SubagentStop`, and `PreCompact` the hook mines the session transcript for approaches you TRIED and then REVERTED or ruled out, recording each with its reason, date, and an estimated token cost of the detour into a per-repo registry. On `UserPromptSubmit` it keyword-matches the new prompt against that registry and injects a "DEAD END: you already tried this" card via `additionalContext`. On `PreToolUse` (Edit|Write) it returns an `ask` decision when the pending diff would reintroduce a previously-reverted hunk. Extraction is deterministic (revert-signal heuristics plus tool-result scanning); an optional model pass is never required and never runs in tests.

## Install

Claude Code only. It mines the transcript Claude Code writes and checks Claude Code's edit events. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install dead-end-registry@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install dead-end-registry@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| UserPromptSubmit | sync | Matches the prompt against the registry; injects a "you already tried this" warning card when it hits a recorded dead end. |
| PreToolUse (Edit\|Write) | sync | Returns permission decision `ask` when the diff would reintroduce a previously-reverted hunk. |
| Stop | async (zero added latency) | Mines the transcript for abandoned approaches into the per-repo registry. |
| SubagentStop | async (zero added latency) | Same mining, at subagent stop. |
| PreCompact | async (zero added latency) | Same mining, before context is compacted away. |

`/dead-end-registry:dead-ends` renders this repo's recorded dead ends, newest first, each with the date tried, why it was walked back, and the estimated token cost of the detour.

## Configuration

No environment variables. Behavior is governed by in-source constants with these defaults:

- `MAX_AGE_DAYS` = 60: entries older than this are ignored on read and dropped at compaction.
- `MAX_CARD_ENTRIES` = 3: entries shown in an injected card.
- `MAX_REGISTRY_ENTRIES` = 500: entries scanned on prompt-submit.
- `MAX_CODE_LINES` = 80 / `MAX_CODE_CHARS` = 4000: truncation caps on stored code snapshots.
- `USD_PER_TOKEN` = 0.000009: rough blended rate for the headline cost figure.

State is stored per-project (keyed by a hash of the repo path) under `~/.claude/dead-end-registry/<repo>.jsonl`, outside the repo so nothing is accidentally committed.

### What counts as one project

- A git repo is one project: its subfolders and its linked worktrees share one registry, wherever a session starts or moves. A submodule, or another repo inside this one, has its own.
- A folder in no git repo counts for the folder the session started in. If your home folder is itself kept in git, the folders in it do not count for it.
- The repo is found by reading git's files. The plugin never runs git.

**Upgrading from 1.0.3 or earlier.** Those versions kept a registry for every folder Claude was in. The registries of a repo's folders and worktrees are now read together, and a dead end that is in several of them counts once. Nothing on disk is moved or changed, so to clear a repo's dead ends delete the files of its subfolders too. A file's name does not fully tell which folder it was for, so the repo's folders are tried against it. That search leaves out `node_modules`, and it stops after 5,000 folders or 0.2 seconds; `/dead-end-registry:dead-ends` then says that older records may be missing. The registry of a subfolder that no longer exists is not found. Outside git, older registries stay with their own folder.

## Data & privacy

Recorded: short summaries and truncated code snapshots of reverted approaches, plus reason, date, and an estimated token cost, all mined from your local transcripts. Everything stays on your machine: the hook makes no network calls.

## Uninstall

```
/plugin uninstall dead-end-registry@claude-code-hooks
```
