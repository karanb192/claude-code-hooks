# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and verifies + pays out the bounties you genuinely clear.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook re-checks touched files after each edit and pays out bounties whose markers verifiably disappear (rewording transfers the bounty instead of paying; see also [What pays differently](#what-pays-differently)). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, ~1.8s total) so it stays cheap on large repos.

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
| PostToolUse (`Edit\|MultiEdit\|Write\|NotebookEdit\|Bash`) | sync | After a file is touched, re-checks that file's bounties and pays out any whose marker verifiably disappeared (verify-then-reward). Sync because it returns an `additionalContext` payout message. |
| SessionEnd | sync | Builds the payout card (XP earned this session, bounties cleared, the remaining board burn-down) and logs the totals to `~/.claude/hooks-logs/`. Claude Code discards a hook's output at SessionEnd, so the payout card is not shown. During the session Claude is told of each payout through `additionalContext`, and `/bounty-board:board` shows you the open board. |

`/bounty-board:board` renders the current bounty board on demand and calls out the fattest open bounties.

## What pays differently

XP is for fixes made by the session's own edits and commands. Two kinds of command take markers out of files without fixing them. What the hook can show they took away pays nothing:

| The whole command is | How the hook knows |
| --- | --- |
| `git switch <branch>` or `git checkout <branch>`, also with `-q` | Git's own record says HEAD just moved to that branch from another one. Unpaid are the lines that differ between the two commits |
| `mv ...` or `git mv ...`, with no options but `-f -i -k -n -v` | The file is gone, and the marker is in the file it was moved to |

Those bounties leave the board without XP, and a later command does not collect them. A marker that is back in a tracked file is a new bounty at the next session start, which includes a resume and a compact. Until then a fix of it pays nothing either.

This is also so when you switch to a branch where an earlier commit really fixed the marker: the switch pays nothing. A file that was deleted without a commit, before the hook saw it, counts as taken by the switch too.

Everything else pays for every marker that went away. That includes `git stash`, because git keeps no record that tells a stash that was just made from an older one, `git checkout` with paths, any other option, a longer line such as `git switch main && npm test`, a command in another repository, and a marker in a line of 160 characters or more. The hook gives git one second for this check; past that, the marker is paid.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per repo); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
