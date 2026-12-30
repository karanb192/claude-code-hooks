# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and verifies + pays out the bounties you genuinely clear.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook reads the patch of each edit Claude makes and pays out the bounties whose markers it removes (see [What pays](#what-pays); rewording transfers the bounty instead of paying, and a rename never pays). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, 400 characters/line, 50 markers/file, 1,000 bounties, ~1.8s total) so it stays cheap on large repos. When a limit is reached, or a tracked file cannot be read, the board says the scan was partial, and a bounty whose age could not be worked out in time reads "age unknown" and is priced at base XP.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install bounty-board@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install bounty-board@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
| --- | --- | --- |
| SessionStart | sync | Scans tracked files, prices each TODO/FIXME/HACK/skip/lint-suppression as an aging bounty, and gives Claude the board with the top 3 as side quests via `additionalContext` (the model reads it; it is not printed on your screen). Re-fires on resume/compact without resetting earnings. |
| PostToolUse (`Edit\|MultiEdit\|Write\|NotebookEdit`) | sync | Reads the patch the edit tool reports and pays out each bounty whose marker the patch removes (verify-then-reward). It does not run after Bash. Sync because it returns an `additionalContext` payout message. |
| SessionEnd | sync | Builds the payout card (XP earned this session, bounties cleared, the remaining board burn-down) and logs the totals to `~/.claude/hooks-logs/`. Claude Code discards a hook's output at SessionEnd, so the payout card is not shown. During the session Claude is told of each payout through `additionalContext`, and `/bounty-board:board` shows you the open board. |

`/bounty-board:board` renders the current bounty board on demand and calls out the fattest open bounties.

## What pays

Each bounty is one record, known by its file and its whole line, with its own XP. An edit by Claude pays it when the patch removes that line from that file and does not put the marker back. Nothing else does: a marker that is merely gone may be on another branch, in a stash or in a renamed file.

The file is the one the operating system opens for the path the edit reports, with links followed. It must be a regular file of up to 2MB inside the repository that was scanned; a folder with its own `.git` is another repository. Anything else (a pipe, a device, a file that may not be read) is not read and pays nothing. If the file still has as many copies of the line as the board lists there, that pays nothing either.

| What happened | Result |
| --- | --- |
| Claude's edit fixes or deletes the marker | Paid |
| Claude's edit rewords the marker | Not paid; the bounty and its XP go to the new text |
| Claude moves the marker to another file with two edits, in either order | Not in the total; the bounty and its XP go to the new place |
| A shell command removes it: `git switch`, `git stash`, `mv`, but also `sed` or `rm` | Not paid |
| You remove it in your own editor | Not paid |
| The marker is back in the file it was cleared from | Off the total for as long as it is there |
| The file it was cleared from is deleted | Stays paid |
| The file it was cleared from can no longer be checked: a link, a pipe or a folder in its place, over 2MB, or not readable | Off the total until it can be |

The board is what a scan finds, at session start, on resume or compaction, and in `/bounty-board:board`. A marker that was renamed, stashed or left on another branch is on the board again when a scan sees it.

Limits: an edit that adds a line identical to one cleared earlier in the session counts as moving it, so that payout goes off the total. Because the total follows the files on disk, a fix committed on one branch is off the total while a branch without the fix is checked out.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per session); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
