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

The card appears once per local calendar day, the first time a session starts that day, and covers the most recent of the previous seven days that has a ledger, even when sessions were only opened and closed that day. Every new session counts, so a `claude -p` run in the early morning uses up that day's card. To see the card of any day again, run the script by hand with its date: `node standup-autopilot.js --render 2026-12-24`. The card lists up to eight blockers; add `--slack` for a plain text version that lists all of them. A ledger that cannot be read does not use up the day.

`/standup-autopilot:standup` renders the standup card for the most recent day with recorded sessions, today included: one line per repo (what got done, tests run, PRs, diffstat) plus any unresolved blockers, restated as a ready-to-paste update. A repo with several sessions that day gets a line for each session's task under it, for the latest eight, and a count of the earlier ones. The heading is "Today", "Yesterday" or the date. Unlike the card at a session start, the command passes over days on which sessions were only opened and closed when an earlier day has work. It moves on to today once a session with work of today has been recorded, and the session you run it in counts as one.

### What counts as one repo

A session counts for the git repo it ended in, whichever subfolder or linked worktree that was. A submodule is a repo of its own. A session that ended in a folder outside git counts for the folder it started in. If your home folder is itself kept in git, the folders in it do not count for it. Two repos with the same folder name get a line each, with the folders above them in the name: `work/api` and `oss/api`. The repo is found by reading git's files.

Versions before 1.0.7 recorded the last folder of a session as its repo. When such a day is shown, the repo is worked out again from the recorded path. If that path is gone, or was never in a repo, the recorded name stays.

### Which PRs are listed

A PR is listed when the session created it. The list relies on the record of a created pull request that Claude Code writes to the session, when there is one. Without that record, a PR is listed only when a single plain `gh pr create` or `gh pr new` command succeeded and printed its address, or when a GitHub MCP server's `create_pull_request` tool returned it. PRs that were only listed, viewed or mentioned are left out.

### A failed test that was fixed

A test that failed is shown as a blocker even when a later run in the same session passed, because the transcript gives no dependable sign that the later run was clean.

## Configuration

No configuration needed. State lives in `~/.claude/standup/<YYYY-MM-DD>.jsonl` (append-only per-day ledgers, deduped on read by `session_id`), with an empty `<YYYY-MM-DD>.card` file next to them for each day whose card has been shown. If that file cannot be created (the folder is read-only, for example), the card shows on every start instead of once, and the failure is logged. Hook run logs go to `~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl`.

## Data & privacy

Recorded: task summaries, git branch/diffstat, test commands and exit codes, PR references, and blocker snippets, all derived from your local session transcripts, with credential-shaped strings redacted before write and again on display. Everything stays on your machine; the plugin makes no network calls, ever.

## Uninstall

```
/plugin uninstall standup-autopilot@claude-code-hooks
```
