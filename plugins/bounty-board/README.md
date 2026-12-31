# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and pays out the bounties whose markers are gone.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook re-checks touched files after each edit and pays out bounties whose markers are gone (rewording transfers the bounty instead of paying; see [What pays](#what-pays)). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, ~1.8s total) so it stays cheap on large repos.

## Install

Claude Code only. It relies on Claude Code's edit and Bash events to check and pay out bounties. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install bounty-board@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install bounty-board@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
| --- | --- | --- |
| SessionStart | sync | Scans tracked files, prices each TODO/FIXME/HACK/skip/lint-suppression as an aging bounty, and gives Claude the board with the top 3 as side quests via `additionalContext` (the model reads it; it is not printed on your screen). Re-fires on resume/compact without resetting earnings. |
| PostToolUse (`Edit\|MultiEdit\|Write\|NotebookEdit\|Bash`) | sync | After a file is touched, re-checks that file's bounties and pays out any whose marker is gone from it. Sync because it returns an `additionalContext` payout message. |
| SessionEnd | sync | Builds the payout card (XP earned this session, bounties cleared, the remaining board burn-down) and logs the totals to `~/.claude/hooks-logs/`. Claude Code discards a hook's output at SessionEnd, so the payout card is not shown. During the session Claude is told of each payout through `additionalContext`, and `/bounty-board:board` shows you the open board. |

`/bounty-board:board` renders the current bounty board on demand and calls out the fattest open bounties.

## What pays

After a Bash command, a marker that is gone from its file can be paid, whatever took it away. So `git switch` to a branch without the marker, `git stash` of a marker that was not committed, and `mv` of a file to a new name can all pay.

When a whole file is gone, a marker is paid only if `git grep`, run in the folder where the session last scanned the board, does not find its text in a tracked file. So `git mv` normally pays nothing, and it can pay when the file moves out of that folder. Up to eight such searches run per event. A marker beyond the eighth, and one whose search fails or takes too long, leaves the board without XP.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per session); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
