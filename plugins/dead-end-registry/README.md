# dead-end-registry

> Remembers approaches you tried and reverted (with reason and estimated token cost) and warns before you retry them.

On `Stop`, `SubagentStop`, and `PreCompact` the hook mines the session transcript for approaches you TRIED and then REVERTED or ruled out, recording each with its reason, date, and an estimated token cost of the detour into a per-repo registry. On `UserPromptSubmit` it keyword-matches the new prompt against that registry and injects a "DEAD END: you already tried this" card via `additionalContext`. On `PreToolUse` (Edit|Write) it returns an `ask` decision when the pending diff would reintroduce a previously-reverted hunk. Extraction is deterministic (see [What counts as a dead end](#what-counts-as-a-dead-end)); an optional model pass is never required and never runs in tests.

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

## What counts as a dead end

A sentence that says, from its first word to its last, that one approach was walked back. When the evidence is missing or can be read two ways, the plugin does the harmless thing: it stores nothing, warns about nothing and asks about nothing.

| Stored | Not stored |
|--------|------------|
| "I reverted the worker threads change because it leaked memory." | "Add an undo button to the toolbar." |
| "I tried the worker threads image pipeline, but reverted it." | "I reverted the cache change, not the worker threads pipeline." |
| "I ruled out the worker threads image approach." | "I ruled out a network problem." |
| "Reverting the retry backoff change." | "Reverting the retry backoff change would break the build." |

- **The forms:** "I reverted / rolled back / backed out / undid / abandoned / scrapped / gave up on X", the same with "I am ...ing", "I had to ..." or no "I", "I ruled out the X approach", and "I tried the X approach, but it didn't work". A reason may follow after "because" or "since". No edit is needed.
- **What is read:** only the opening paragraphs of a message. Reading ends at the first quotation mark, code block, list, heading or table, and after a paragraph that does not end like a sentence, because what follows may be somebody else's words.
- **Your own request** counts only when the whole message points back at the edit just made ("undo that", "revert the last change") and that edit is then reversed. A request with a subject of its own never counts.
- **The later warning** goes by the words of X. When X is short and its edit is known, the words that introduced the edit are added. With fewer than three words in total, nothing is stored.
- **A code snapshot**, which is what makes the plugin ask before an edit, needs proof from the transcript: the edit finished, and after that a later edit put the old text back, or `git restore <path>` or `git checkout -- <path>` restored that exact file. If a later turn of the same session shows the code was put back in, the snapshot goes again.

### Limits

- **Most dead ends are missed.** Anything worded another way is not stored: "It got slower, so I reverted X", "The X change was reverted", "Let me revert X". The forms are English only.
- If another session holds the registry for more than two seconds, nothing is written. The next Stop of the session tries again.
- A revert that is itself undone in a later message is still stored.

### Entries stored by 1.0.3 or earlier

They no longer warn or ask, because nothing in them shows who said what or which edit was undone. No entry is deleted for what it says: they stay in the file, and `/dead-end-registry:dead-ends` lists them as "no longer warns". The limits below still apply to every entry: those older than 60 days are ignored, and when a file grows past 500 entries it is cut back to the newest 500 that are not older than that.

To clear entries, delete their lines from the project's file under `~/.claude/dead-end-registry/`, or delete the file to clear them all.

## Configuration

No environment variables. Behavior is governed by in-source constants with these defaults:

- `MAX_AGE_DAYS` = 60: entries older than this are ignored on read and dropped at compaction.
- `MAX_CARD_ENTRIES` = 3: entries shown in an injected card.
- `MAX_REGISTRY_ENTRIES` = 500: entries scanned on prompt-submit, and the size a larger file is cut back to.
- `MAX_CODE_LINES` = 80 / `MAX_CODE_CHARS` = 4000: truncation caps on stored code snapshots.
- `USD_PER_TOKEN` = 0.000009: rough blended rate for the headline cost figure.

State is stored per-project (keyed by a hash of the repo path) under `~/.claude/dead-end-registry/<repo>.jsonl`, outside the repo so nothing is accidentally committed.

## Data & privacy

Recorded: short summaries and truncated code snapshots of reverted approaches, plus reason, date, and an estimated token cost, all mined from your local transcripts. Everything stays on your machine: the hook makes no network calls.

## Uninstall

```
/plugin uninstall dead-end-registry@claude-code-hooks
```
