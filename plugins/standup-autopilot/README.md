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

The card reports what the session shows at its end. Every failure belongs to the test, command or file whose call failed, and only a later call for the same one changes its state.

- **A test's state is its latest conclusive run.** A test that failed and then passed counts once, as passed, and leaves no blocker. A test that still fails at its last run is a blocker, also when another test passes.
- **A test** is a test runner that Claude Code's shell tool (`Bash` or `PowerShell`) runs as a command. The name of a runner among the arguments of another command (`grep pytest`, `echo npm test`, a commit message) is none, and neither is a `command` given to another tool.
- **The same test** means the same test command with the same arguments, in the same directory. A leading `cd` into that directory, a build step before it (`npm run build && npm test`) and the way its output is shown (`2>&1`, `| tail -5`, `> out.log`) make no difference. `npm test` passing does not clear a failed `npm test -- login.test.js`.
- **A `cd` in the call** counts when it is known to have worked. After `cd web && npm test`, success or test output shows that. After `cd web; npm test` only the transcript can show it, and only when the call succeeded; otherwise the call proves nothing about the test in `web`.
- **The branch does not matter within a session.** A test that fails on `main` and passes on the branch made to fix it is fixed. This also means that a pass after switching to another existing branch clears the earlier failure.
- **A run is conclusive** when its own exit status or the runner's own summary says how it ended. A run that was refused, interrupted, sent to the background or cut off proves nothing. Neither does a pass in a call where something else follows, as in `npm test; echo $?`, `npm test || true` or `npm test | grep passing`.
- **Sessions of one day** share a test's state only when directory and branch are the same, because two sessions on two branches are two pieces of work. The branch is kept per repository. Where it is not certain, for example right after a `cd` into another repository, the later run does not count for the earlier session.
- **Any other command, edit or tool call that failed** is a blocker until the very same one succeeds in that session. For a command that means the same command line and directory, for an edit the same file.
- **No blockers:** a look-up that found nothing (`grep`, `ls`, `cat`, reading a file) and a call that never ran, such as the rest of `cd missing && make`.

A session stores up to five blocker lines: failing tests first, then the latest errors.

### Which PRs are listed

A PR is listed when this session created it and the output of that call proves it: `gh pr create` (or `gh pr new`) succeeded and printed the address of the new PR. Only `cd` and git commands such as `git push` may run before it in the same call. With anything else in the call, such as `gh pr create || gh pr view` or `gh pr create | tail -1`, the address could be that of another PR, so none is listed. A PR that was read, listed or mentioned is not listed, nor is a failed or `--dry-run` attempt.

The `create_pull_request` tool of an MCP server counts when the server has "github" in its name and the address it returns is in the repository the call asked for. Under any other name its PRs are not recorded. Merge requests created with `glab` and PRs created with `gh api` or in the browser are not recorded either.

### Ledgers of earlier versions

Ledgers written before 1.0.5 list every test run and every PR number that came up. When they are shown, no PRs are listed, because those numbers do not prove that a PR was created. Each test counts with its last run, and its blocker is left out when the same command passed later in that session. Their other error lines do not say which command they came from, so they all stay, also when the error was fixed. No ledger is ever changed or deleted.

## Configuration

No configuration needed. State lives in `~/.claude/standup/<YYYY-MM-DD>.jsonl` (append-only per-day ledgers, deduped on read by `session_id`), with an empty `<YYYY-MM-DD>.card` file next to them for each day whose card has been shown. If that file cannot be created (the folder is read-only, for example), the card shows on every start instead of once, and the failure is logged. Hook run logs go to `~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl`.

## Data & privacy

Recorded: task summaries, git branch/diffstat, test commands and exit codes with the time of the last run and a hash of the directory, branch and command, PR references, and blocker snippets, all derived from your local session transcripts, with credential-shaped strings redacted before write and again on display. Everything stays on your machine; the plugin makes no network calls, ever.

## Uninstall

```
/plugin uninstall standup-autopilot@claude-code-hooks
```
