# standup-autopilot

> Writes your daily standup from what your agents actually did across your repos: tasks, tests, PRs, and blockers pulled from session transcripts, not commits or tickets.

On every `Stop` and `SessionEnd`, it parses the session transcript and snapshots the outcome (task summary, git branch and diffstat, test commands with exit codes, opened PRs, and unresolved blockers) to a per-day JSONL ledger. Both events run the same idempotent upsert keyed by `session_id`, so whichever fires last wins. On `SessionStart` (startup), it re-injects the previous ledger day's open blockers into the agent via `additionalContext` and, on the first session of the day, shows you a standup-ready card in the terminal. Credential-shaped strings (`ghp_`/`sk-`/`xox` tokens, AWS keys, JWTs, `Authorization` headers, `--password`-style flags, `key=value` secrets) are redacted before anything is written to disk, and again when a ledger is shown.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install standup-autopilot@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install standup-autopilot@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
| --- | --- | --- |
| `SessionStart` (matcher: `startup`) | sync | Re-injects the previous ledger day's unresolved blockers via `additionalContext`; on the first session of the day, shows you a standup card via `systemMessage`, with or without blockers. |
| `Stop` | async (zero added latency) | Snapshots the session's outcome (task, branch + diffstat, tests + exit codes, PRs, blockers) to the day's ledger. |
| `SessionEnd` | sync | Runs the same idempotent upsert as `Stop`, capturing the session's final state. |

The card appears once per local calendar day, the first time a session starts that day, and covers the most recent of the previous seven days that has a ledger. Every new session counts, so a `claude -p` run in the early morning uses up that day's card; `/standup-autopilot:standup` shows it again at any time. A ledger that cannot be read does not use up the day.

`/standup-autopilot:standup` renders today's standup card: one line per repo (what got done, tests run, PRs, diffstat) plus any unresolved blockers, restated as a ready-to-paste update.

### What counts as a failing test or a blocker

The card reports what the session shows at its end.

- **A test command's state is its latest conclusive run.** A test that failed and then passed counts once, as passed, and leaves no blocker. A test that still fails at its last run is a blocker, also when another test command passes.
- **Two runs are the same test** when the directory and the command line are the same. How the output is shown (`2>&1`, `| tail -5`, `> out.log`, `; echo $?`) and a leading `cd` into that directory make no difference. Other arguments do: `npm test` passing does not clear a failed `npm test -- login.test.js`.
- **A run is conclusive** when its exit status or its output says how it ended. A run that was refused, interrupted, sent to the background, or cut off before its result proves nothing, and neither does `npm test | grep passing`.
- **Sessions on the same day** share a test's state when they ran it in the same directory and on the same branch.
- **Any other error** is a blocker until the same command succeeds or a later tool result is clean. A passing test does not clear it.

### Which PRs are listed

A PR is listed when this session created it and the output of that call proves it: `gh pr create` (or `gh pr new`) ran, did not fail, and printed the address of the new PR, or a GitHub MCP server's `create_pull_request` tool returned it. A PR that was read, listed or mentioned is not listed, nor is a failed or `--dry-run` attempt. When one call leaves doubt, for example `gh pr create || gh pr view`, the PR is left out. Merge requests created with `glab` and PRs created with `gh api` or in the browser are not recorded.

### Ledgers of earlier versions

Ledgers written before 1.0.5 list every test run and every PR number that came up. When they are shown, no PRs are listed, because those numbers do not prove that a PR was created. Only the last run of each command counts, and if a failed test passed later, the record's other error lines are left out too, because they may be that test's output. No ledger is ever changed or deleted.

## Configuration

No configuration needed. State lives in `~/.claude/standup/<YYYY-MM-DD>.jsonl` (append-only per-day ledgers, deduped on read by `session_id`), with an empty `<YYYY-MM-DD>.card` file next to them for each day whose card has been shown. If that file cannot be created (the folder is read-only, for example), the card shows on every start instead of once, and the failure is logged. Hook run logs go to `~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl`.

## Data & privacy

Recorded: task summaries, git branch/diffstat, test commands and exit codes with the time of the last run and a hash of the directory and command line, PR references, and blocker snippets, all derived from your local session transcripts, with credential-shaped strings redacted before write and again on display. Everything stays on your machine; the plugin makes no network calls, ever.

## Uninstall

```
/plugin uninstall standup-autopilot@claude-code-hooks
```
