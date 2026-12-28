# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and verifies + pays out the bounties you genuinely clear.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook re-checks touched files after each edit and pays out the bounties it can show were cleared (see [What pays](#what-pays); rewording, moving or renaming transfers the bounty instead of paying). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, 50 markers/file, 1,000 bounties, ~1.8s total) so it stays cheap on large repos. When a limit is reached the board says the scan was partial, and a bounty whose age could not be worked out in time reads "age unknown" and is priced at base XP.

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
| PostToolUse (`Edit\|MultiEdit\|Write\|NotebookEdit\|Bash`) | sync | After a file is touched, re-checks that file's bounties (after a Bash command, every open bounty) and pays out any whose marker was shown to be cleared (verify-then-reward). When a marker is gone and nothing shows a fix, it says so once and pays nothing. Sync because it returns an `additionalContext` message. |
| SessionEnd | sync | Builds the payout card (XP earned this session, bounties cleared, the remaining board burn-down) and logs the totals to `~/.claude/hooks-logs/`. Claude Code discards a hook's output at SessionEnd, so the payout card is not shown. During the session Claude is told of each payout through `additionalContext`, and `/bounty-board:board` shows you the open board. |

`/bounty-board:board` renders the current bounty board on demand and calls out the fattest open bounties.

## What pays

A marker that is missing from its file is not enough. The bounty is paid when one of these shows the removal:

- The current commit, or the index, still has the marker and your working tree does not.
- A commit made in this checkout during the session took it out.
- The edit tool that just ran took it out.
- It was never committed, and a command rewrote its file with content that is new to git.

| What happened | Result |
| --- | --- |
| The marker is fixed or deleted, or its file is deleted | Paid |
| The marker is reworded, moved to another file, or its file is renamed (with or without `git mv`) | Not paid; the bounty follows the marker and keeps its XP |
| A marker is cut in one edit and pasted elsewhere by a later one | The payout is taken back and the bounty returns |
| It left with a branch switch, a stash, a reset, a pull or a merge | Not paid; it waits off the board and returns with its XP if the marker does |
| git could not answer in time, or the file cannot be read | Not paid |

Limits: a file moved out of the repository, or into an ignored dependency or build folder (`node_modules`, `dist`, `.venv` and similar), looks deleted and pays. So does `git checkout <branch> -- <file>` when it brings back a version without the marker, because your next commit would remove it. For a marker that was never committed, a command that leaves the file exactly as git already has it, or stages the result with `git add`, does not pay: a stash or a restore looks the same.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per repo); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
