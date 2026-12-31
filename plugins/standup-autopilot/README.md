# standup-autopilot

> Writes your daily standup from what your agents actually did across your repos: tasks, tests, PRs, and blockers pulled from session transcripts, not commits or tickets.

On every `Stop` and `SessionEnd`, it parses the session transcript and snapshots the outcome (task summary, git branch and diffstat, test commands with exit codes, PRs it created, and unresolved blockers) to a per-day JSONL ledger. Both events run the same idempotent upsert keyed by `session_id`, so whichever fires last wins. On `SessionStart` (startup), it re-injects the previous ledger day's open blockers into the agent via `additionalContext` and, on the first session of the day, shows you a standup-ready card in the terminal. Credential-shaped strings (`ghp_`/`sk-`/`xox` tokens, AWS keys, JWTs, `Authorization` headers, `--password`-style flags, `key=value` secrets) are redacted before anything is written to disk, and again when a ledger is shown.

## Install

Claude Code only. It builds the standup from the transcript Claude Code writes. Codex CLI will install this plugin, but it is not supported there.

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

### When a failed test stops being a blocker

A failed test run is dropped, from the blockers and from the test totals, once the same command passes later in the same session. The card then reads as if only the passing run had happened. All of this must hold, and in any other case the blocker stays:

- The command is the same, character for character, and Claude Code recorded the same folder for both runs, before and after each one.
- The later run finished with exit status zero, and its output has a pass count the plugin can read.
- That output is complete in the transcript and shows no sign of a failure anywhere: no `FAIL`, `failed`, `error`, `not ok`, `panic`, `exit status` or similar, not even in a test name or in `0 failed` (which `cargo test` always prints).

Git branches are not compared: the same command that passes after a branch switch counts as fixed.

### Which PRs are listed

A PR is listed when a command that starts with `gh pr create` or `gh pr new` succeeded and printed it, or when a GitHub MCP server's `create_pull_request` tool returned it. For a PR created further along a command line, as in `cd app && gh pr create`, the list relies on the record of a created pull request that Claude Code writes to the session, when there is one. PRs that were only listed, viewed or mentioned are left out.

## Configuration

No configuration needed. State lives in `~/.claude/standup/<YYYY-MM-DD>.jsonl` (append-only per-day ledgers, deduped on read by `session_id`), with an empty `<YYYY-MM-DD>.card` file next to them for each day whose card has been shown. If that file cannot be created (the folder is read-only, for example), the card shows on every start instead of once, and the failure is logged. Hook run logs go to `~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl`.

## Data & privacy

Recorded: task summaries, git branch/diffstat, test commands and exit codes, PR references, and blocker snippets, all derived from your local session transcripts, with credential-shaped strings redacted before write and again on display. Everything stays on your machine; the plugin makes no network calls, ever.

## Uninstall

```
/plugin uninstall standup-autopilot@claude-code-hooks
```
