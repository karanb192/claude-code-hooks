# standup-autopilot

> Writes your daily standup from what your agents actually did across your repos: tasks, tests, PRs, and blockers pulled from session transcripts, not commits or tickets.

On every `Stop` and `SessionEnd`, it parses the session transcript and snapshots the outcome (task summary, git branch and diffstat, test commands with exit codes, opened PRs, and unresolved blockers) to a per-day JSONL ledger. Both events run the same idempotent upsert keyed by `session_id`, so whichever fires last wins. On `SessionStart` (startup), it re-injects the previous ledger day's open blockers into the agent via `additionalContext` and, on the first session of the day, shows you a standup-ready card in the terminal. Credential-shaped strings (`ghp_`/`sk-`/`xox` tokens, AWS keys, JWTs, `Authorization` headers, `--password`-style flags, `key=value` secrets) are redacted before anything is written to disk, and again when a ledger is shown.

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

### What counts as a failing test or a blocker

The card reports what the session shows at its end. Every failure belongs to the whole command line that failed. It goes away only when the same line succeeds later and is known to have run in the same place. When in doubt, it stays.

- **A line's state is its latest conclusive run in one place.** A test that failed and then passed there counts once, as passed, and leaves no blocker. A test that still fails at its last run is a blocker, also when another test passes.
- **A test** is a test runner that Claude Code's shell tool (`Bash` or `PowerShell`) runs as a command. The name of a runner among the arguments of another command (`grep pytest`, `echo npm test`, a commit message) is none, and neither is a `command` given to another tool.
- **The same line** means the same text. Only spacing, comments, `2>&1` and a leading `cd` into the directory of the run make no difference. `npm test` passing clears neither a failed `npm test -- login.test.js` nor a failed `npm test && npm run build`, because the build can be what failed, and it does not clear a failed `npm test | tail -5` either.
- **The same place** means the same directory, repository and branch.
  - **Directory:** the one the transcript names for the call, or the target of a leading `cd` that is known to have worked. After `cd web && npm test`, success or test output shows that. After `cd web; npm test` only the transcript can show it.
  - **Branch:** read from git's own log of checkouts, which also holds what a script, an alias or another terminal did. Where that log is missing, the branch is followed through the `git switch` and `git checkout` commands of the session. Any other command that can switch it then leaves the branch unknown.
  - **A branch made for the fix** (`git switch -c fix`, `git checkout -b fix`) carries on the work of the branch it was made from. A test that failed on `main` and then passes on `fix` is fixed. A pass on another existing branch, or on one made from another starting point, settles nothing.
- **An unknown place settles nothing.** The place is known only when every other command in front of the test is a known one that leaves the directory alone. A success after `pushd`, `cd $DIR`, a shell function, a `( ... )` group or an `if`, and one in a container, over `ssh` or in `bash -c "..."`, therefore leaves the earlier failure. So does a test that is given a path in another repository. With the `PowerShell` tool, only a call that holds nothing but the test is read. A test that failed in an unknown place stays a blocker for the day.
- **A success** needs an exit status that covers the whole line and output that shows no failure. That is the case for one command, or several joined with `&&`. After `;`, a line break, `||`, `&` or `!` it is not, so `npm test; echo $?` and `npm test || true` prove nothing.
- **A pipe** hides the exit status. A single test piped only to `tail`, `cat` or `tee` counts as passed when the output shows passed tests and no word of trouble. A pipe to anything that can read or drop something else, as in `npm test | tail -5 last-run.log` or `npm test | grep passing`, proves nothing.
- **A run that was refused, interrupted or sent to the background** proves no success. Failures in the output of a background run are reported.
- **Sessions of one day** share a test's state only when directory and branch are the same, because two sessions on two branches are two pieces of work.
- **Any other command that failed** is a blocker by the same rule. An edit that failed is settled by a later edit of the same file, and a call of another tool by one with the same input, when the result shows no error.
- **An error of a look-up** (`grep`, `ls`, `cat`, reading a file), and of a call that was refused, is a blocker only until the next result without an error. If the look-up names a test runner, as in `cat jest.log`, its error or the failures it shows stay.

A session stores every failing test and up to five other errors.

### Which PRs are listed

A PR is listed when this session created it and the output of that call proves it: `gh pr create` (or `gh pr new`) succeeded and printed the address of the new PR. Only `cd` and git commands such as `git push` may run before it in the same call. With anything else in the call, such as `gh pr create || gh pr view` or `gh pr create | tail -1`, the address could be that of another PR, so none is listed. A PR that was read, listed or mentioned is not listed, nor is a failed or `--dry-run` attempt.

The `create_pull_request` tool of an MCP server counts when the server has "github" in its name and the address it returns is in the repository the call asked for. Under any other name its PRs are not recorded. Merge requests created with `glab` and PRs created with `gh api` or in the browser are not recorded either.

### Ledgers of earlier versions

Ledgers written before 1.0.5 list every test run and every PR number that came up. When they are shown, no PRs are listed, because those numbers do not prove that a PR was created. They do not say where a test ran, so all their failures and error lines are shown, also those that were fixed later in that session. No ledger is ever changed or deleted.

## Configuration

No configuration needed. State lives in `~/.claude/standup/<YYYY-MM-DD>.jsonl` (append-only per-day ledgers, deduped on read by `session_id`), with an empty `<YYYY-MM-DD>.card` file next to them for each day whose card has been shown. If that file cannot be created (the folder is read-only, for example), the card shows on every start instead of once, and the failure is logged. Hook run logs go to `~/.claude/hooks-logs/<YYYY-MM-DD>.jsonl`.

## Data & privacy

Recorded: task summaries, git branch/diffstat, test commands and exit codes with the time of the last run and a hash of the directory, branch and command, PR references, and blocker snippets, all derived from your local session transcripts, with credential-shaped strings redacted before write and again on display. Everything stays on your machine; the plugin makes no network calls, ever.

## Uninstall

```
/plugin uninstall standup-autopilot@claude-code-hooks
```
