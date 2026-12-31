# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and verifies + pays out the bounties you genuinely clear.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook reads the patch of each edit Claude makes and pays out the bounties whose markers are gone from the repository because of it (see [What pays](#what-pays); rewording or moving a marker does not pay, and a rename never does). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, 400 characters/line, 50 markers/file, 1,000 bounties, ~1.8s total) so it stays cheap on large repos. When a limit is reached, or a tracked file cannot be read, the board says the scan was partial, and a bounty whose age could not be worked out in time reads "age unknown" and is priced at base XP.

## Install

Claude Code only. It relies on Claude Code's edit and Bash events to verify and pay out bounties. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install bounty-board@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install bounty-board@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
| --- | --- | --- |
| SessionStart | sync | Scans tracked files, prices each TODO/FIXME/HACK/skip/lint-suppression as an aging bounty, and gives Claude the board with the top 3 as side quests via `additionalContext` (the model reads it; it is not printed on your screen). Re-fires on resume/compact without resetting earnings. |
| PostToolUse (`Edit\|MultiEdit\|Write\|NotebookEdit`) | sync | Reads the patch the edit tool reports and checks the edited files, and pays out each bounty whose marker the edits removed for good (verify-then-reward). It does not run after Bash. Sync because it returns an `additionalContext` payout message. |
| SessionEnd | sync | Builds the payout card (XP earned this session, bounties cleared, the remaining board burn-down) and logs the totals to `~/.claude/hooks-logs/`. Claude Code discards a hook's output at SessionEnd, so the payout card is not shown. During the session Claude is told of each payout through `additionalContext`, and `/bounty-board:board` shows you the open board. |

`/bounty-board:board` renders the current bounty board on demand and calls out the fattest open bounties.

## What pays

A bounty is paid when edits by Claude removed its marker and the marker is gone from the repository. The total is worked out from the board that was scanned and from what the edited files hold now, so it depends on the result and not on the steps: one edit or five, the same final files earn the same XP.

A marker is its type and its own text, whatever code stands before it. When a type has new markers, each one stands for a cleared bounty of that type, which is then not paid: first the dearest one of the same file, else one with the same text in another file, else the dearest one anywhere. If the new marker is cleared too, the bounty is paid after all.

| What happened | Result |
| --- | --- |
| Claude's edits fix or delete the marker | Paid |
| Claude rewords the marker, or moves it, in any number of edits | Not paid; the bounty and its XP stay with the marker |
| Claude writes another marker of the same type | It takes the place of a cleared bounty, as above |
| A shell command removes it: `git switch`, `git stash`, `mv`, but also `sed` or `rm` | Not paid: it may be on another branch, in a stash or in a renamed file |
| You remove it in your own editor | Not paid |
| The marker is back in the file it was cleared from | Off the total for as long as it is there |
| The file it was cleared from is deleted | Stays paid |
| That file can no longer be checked: a link, a pipe or a folder in its place, over 2MB, or not readable | Off the total until it can be |
| Claude adds a marker and removes it again | Nothing: a marker from this session has no price |

The file is the one the operating system opens for the path the edit reports, with links followed. It must be a regular file inside the repository that was scanned; a folder with its own `.git` is another repository. Files over 2MB, pipes and devices are not read.

The board is what a scan finds, at session start, on resume or compaction, and in `/bounty-board:board`. A bounty keeps the price of the first scan in the session. A marker that was renamed, stashed or left on another branch is on the board again when a scan sees it. What an earlier version paid in a running session stays paid, once.

Because the total follows the files on disk, a fix committed on one branch is off the total while a branch without the fix is checked out.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per session); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
