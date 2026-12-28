# dead-end-registry

> Remembers approaches you tried and reverted (with reason and estimated token cost) and warns before you retry them.

On `Stop`, `SubagentStop`, and `PreCompact` the hook mines the session transcript for approaches you TRIED and then REVERTED or ruled out, recording each with its reason, date, and an estimated token cost of the detour into a per-repo registry. On `UserPromptSubmit` it keyword-matches the new prompt against that registry and injects a "DEAD END: you already tried this" card via `additionalContext`. On `PreToolUse` (Edit|Write) it returns an `ask` decision when the pending diff would reintroduce a previously-reverted hunk. Extraction is deterministic (see [What counts as a dead end](#what-counts-as-a-dead-end)); an optional model pass is never required and never runs in tests.

## Install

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

## What counts as a dead end

A sentence must report, in one of a few fixed forms, that an approach was walked back. When the evidence is not there, the plugin does the harmless thing: it stores nothing.

| Stored | Not stored |
|--------|------------|
| "I reverted the worker threads change because it leaked memory." | "Add an undo button to the toolbar." |
| "The benchmark got slower, so I reverted the worker pool change." | "If it gets slower, I'll revert the worker pool change." |
| "I ruled out the worker threads image approach." | "I ruled out a network problem." |
| "The worker threads pipeline didn't work, switching to a queue." (Claude only) | "The login button didn't work because the handler was missing." |

- **No edit is needed.** An approach that was only discussed and then dropped is stored too.
- **Not read as a report:** questions, conditions, denials, somebody else's words, quoted text, code, and a line or list that a line ending in a colon introduces.
- **A request from you** ("revert that") is worded like a feature request ("undo the last stroke"), so it counts only when an edit made before it is reversed after it.
- **The later warning goes by the words of that sentence**, not by what else the session was about. A sentence with fewer than three telling words borrows from the edit it abandoned or from the sentence before it on the same subject. One that is still too short is not stored.
- **A code snapshot is stored only with proof.** The edit's result shows it went through, and a later edit or a plain `git restore <file>` or `git checkout -- <file>` put the file back. "I am reverting X" is also enough for an edit that the sentence names. Without a snapshot the entry can still warn on a prompt, but never asks about an edit.
- The forms are English and deliberately few. Other wordings of a real dead end are missed.

### Entries stored by 1.0.3 or earlier

Nothing is deleted. Each old entry is read by the same rules:

- If its text reports a walk-back, it keeps warning on prompts, by the words of that text. Its code snapshot is no longer used, because nothing in the entry shows that the saved edit was the reverted one.
- If not, it no longer warns. `/dead-end-registry:dead-ends` still lists it, marked "no longer warns".

To clear entries, delete their lines from the project's file under `~/.claude/dead-end-registry/`, or delete the file to clear them all. Entries older than 60 days are ignored as before.

## Configuration

No environment variables. Behavior is governed by in-source constants with these defaults:

- `MAX_AGE_DAYS` = 60: entries older than this are ignored on read and dropped at compaction.
- `MAX_CARD_ENTRIES` = 3: entries shown in an injected card.
- `MAX_REGISTRY_ENTRIES` = 500: entries scanned on prompt-submit.
- `MAX_CODE_LINES` = 80 / `MAX_CODE_CHARS` = 4000: truncation caps on stored code snapshots.
- `USD_PER_TOKEN` = 0.000009: rough blended rate for the headline cost figure.

State is stored per-project (keyed by a hash of the repo path) under `~/.claude/dead-end-registry/<repo>.jsonl`, outside the repo so nothing is accidentally committed.

## Data & privacy

Recorded: short summaries and truncated code snapshots of reverted approaches, plus reason, date, and an estimated token cost, all mined from your local transcripts. Everything stays on your machine: the hook makes no network calls.

## Uninstall

```
/plugin uninstall dead-end-registry@claude-code-hooks
```
