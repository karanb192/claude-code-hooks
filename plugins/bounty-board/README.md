# bounty-board

> Prices your repo's TODO/FIXME/HACK debt as aging XP bounties, injects the top 3 as opportunistic side quests, and verifies + pays out the bounties you genuinely clear.

On SessionStart it scans your git-tracked files, matches comment markers (TODO/FIXME/HACK/XXX/BUG), skipped tests, and lint suppressions, and prices each as a "wanted poster" bounty whose XP scales with git-blame age and severity: older debt pays more. It renders the board as a card and injects the top 3 as side quests via `additionalContext`. A PostToolUse hook re-checks touched files after each edit and pays out bounties whose markers verifiably disappear (rewording transfers the bounty instead of paying; a rename never pays; see [When a payout is held back](#when-a-payout-is-held-back)). SessionEnd builds a payout card (XP earned, bounties cleared, and the remaining burn-down) and logs the totals; Claude Code does not display it (see the table). Scanning is cost-bounded (400 files, 256KB/file, ~1.8s total) so it stays cheap on large repos.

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

## When a payout is held back

A marker can leave its file without the debt being cleared. The payout is then held back, and the bounty stays open:

| Where the marker is now | Example |
| --- | --- |
| On the local branch that was left | `git switch main` |
| In a new, untracked file, when its own file is gone | `mv new.js renamed.js` |
| In a stash made during the session | `git stash` of a marker that was not committed |
| Still in its file: on a line over 400 characters, below 50 other markers, or with the same words under another keyword | `// FIXME x` becomes `// TODO x` |
| Unknown, because its file cannot be checked | A link to nowhere in its place |

Once the marker is gone from there too, the bounty is paid at the same price. A bounty that was held back is on the board again when a scan finds its marker in the same file. A fix that is committed before you leave the branch is paid as usual.

## Configuration

No configuration needed. State is stored under `~/.claude/bounty-board/` (one JSON ledger per repo); hook logs go to `~/.claude/hooks-logs/`.

## Data & privacy

For each bounty it records the marker text, file path, line, git-blame age, and XP in a local JSON ledger. Everything stays on your machine: the hook makes no network calls (Node built-ins only, zero dependencies).

## Uninstall

```
/plugin uninstall bounty-board@claude-code-hooks
```
