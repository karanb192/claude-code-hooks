# pr-provenance-stamp

> Stamps a provenance receipt (prompts, estimated spend, tests run with exit codes, and the lines tracked as agent edits) into your PR body on `gh pr create`.

A PostToolUse hook keeps a per-session ledger: tool-call count, the lines in Claude's Edit and Write calls, and every test/typecheck/lint command with whether it passed. A command that exits non-zero is recorded as failed with the exit code Claude Code reports, and one that exits zero is a pass; [the exceptions](#how-a-test-result-is-decided) are a runner that reports failures anyway and a command line that hides the exit status (`pytest | tail -3`). When Claude runs `gh pr create` (or `glab mr create`), a PreToolUse (Bash) hook reads the session transcript for the real prompt count, estimated token/dollar spend, and models, asks git how many lines the proposed commits add, then appends a receipt to the PR `--body`. The hook never approves the command itself: it returns `ask`, so Claude Code shows you the rewritten command, receipt included, and you approve it. This means a stamped `gh pr create` prompts even when a permission rule would have allowed it. In an unattended run (`claude -p` with nothing set up to answer permission prompts) Claude Code refuses the stamped command, even when a permission rule or mode would have allowed the original, and the reason Claude reads says that the command did not run. A command the hook leaves untouched is not affected. If the command builds its body with a heredoc, `$(...)`, backticks, or process substitution, the hook defers and leaves the command untouched rather than risk corrupting it.

## Install

Claude Code only. It reads the transcript Claude Code writes and counts lines from Claude Code's edit events. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install pr-provenance-stamp@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install pr-provenance-stamp@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Edit\|MultiEdit\|Write\|Bash`) | async (zero added latency) | Appends to the session ledger: tool-call count, the non-blank lines in an Edit or Write call, and each test/typecheck command that exited zero, checked against the runner's own summary. |
| PostToolUseFailure (`Bash`) | async (zero added latency) | Records a test/typecheck command that exited non-zero as failed, with the exit code Claude Code reports. |
| PreToolUse (`Bash`) | sync | On `gh pr create` / `glab mr create`, rewrites the `--body` to append the receipt (prompt count, est. spend, test tally, lines tracked as agent edits) and asks for approval; an unattended run with nothing to answer the prompt is refused with a reason that says so. Defers on unsafe shell constructs. |

`/pr-provenance-stamp:provenance` previews the current session's receipt without creating a pull request. It shows the test runs and tracked lines so far, and the branch count a plain `gh pr create` in the current folder would get. Prompt count, spend and models are added only when the receipt is stamped. On a Claude Code version that does not tell commands which session they run in (`CLAUDE_CODE_SESSION_ID`), it shows the newest ledger on the machine and says which session that is.

## What the line counts mean

```
| Tracked as agent edits | 10 non-blank lines in the Edit and Write calls of this session, committed or not |
| Added by the branch | 40 committed lines compared with main, whoever wrote them |
```

These two counts measure different things, so do not set one against the other. The receipt gives no percentage and does not say who wrote the other lines, because the hook cannot know.

**Tracked as agent edits** counts the non-blank lines of text in each Edit, MultiEdit and Write call of the current session. It misses files Claude wrote through a Bash command and anything from an earlier session. It counts a line again each time it is rewritten, along with unchanged lines an edit repeats, files outside the branch and work that is not committed. So it can be lower or higher than the lines that end up in the pull request.

**Added by the branch** is what the pull request will contain: the lines `git diff` reports between the commit being proposed and the point where it left the base branch, as last fetched. Work that is not committed is not in it. Blank lines are. The base is the one `gh` uses: `--base`, then the branch's `gh-merge-base` setting, then the repository's default branch.

The receipt says `not known` instead of a number when the hook cannot tell what the command proposes, or git cannot give the count:

- another command runs first, such as `cd`, `git commit` or `git checkout` (one plain `git push ... &&` is fine)
- the command names a repository with `--repo`, `-R` or `GH_REPO`
- `--head` names a branch that is not the current one, or one whose last known state on the remote is not the current commit
- the repository has several remotes and none is marked as the default. `gh repo set-default` marks one
- the default branch or the base branch has not been fetched, HEAD is detached, the clone is shallow, or a git command fails
- an argument contains something the shell expands outside quotes, or a flag the hook does not know
- the command is `glab mr create`

The hook log gives the reason as `branchUnknown`.

## How a test result is decided

Claude Code tells a hook the exit code only when a command fails, so the receipt reads each run this way:

| What happened | Receipt line |
|---|---|
| The command exited non-zero, or timed out | `exit N ✗`, with the code Claude Code reports |
| The command exited zero | `exit 0 ✓`, whatever words its output contains |
| The command exited zero but the runner's own summary reports failures (a script that swallows the status, such as `eslint . \|\| true`) | `failures in its output ✗` |
| The command line can hide the runner's status (a pipe, `;`, `\|\|`, `&`, a second line, a substitution or `!`, also inside a quoted script such as `sh -c 'npm test \|\| true'`) | Decided by the output: `failures in its output ✗`, `passed per its output ✓` when the runner's passing summary is there, otherwise `result not captured` |
| The command ran in the background, so no result reached the hook | `result not captured` |

A run whose result was not captured counts as neither green nor failing: `tests 3/3 green, 1 not captured`.

The summaries recognised are those of pytest, unittest, jest, vitest, mocha, `node --test`, `go test`, `cargo test`, rspec, eslint, tsc and Maven, matched only at the start of a line. A line the runner marked as passed is never read as a failure, so a passing test named "handles BUILD FAILURE" stays green. When the status is hidden, a failure is also read from words such as `FAILED` or `error:` on any other line. The check sees only what the pipe let through: `npm test | head -5` usually cuts the summary off and reads as not captured. Prefer `npm test 2>&1 | tail -20`, or no pipe at all.

## How spend is estimated

The figure is what the main conversation's tokens cost at Claude API list prices. Each assistant message in the transcript is counted once, and its input, five-minute cache writes, one-hour cache writes, cache reads and output are each charged at that model version's own rate. Claude Haiku 5.5 costs more when a request's prompt is over 100,000 tokens, so its rate is picked per request.

The prices are in `PRICES` near the top of `pr-provenance-stamp.js`, read from the [Claude pricing page](https://platform.claude.com/docs/en/about-claude/pricing) on 2026-12-27. A later price change reaches the stamp with a plugin update.

When any of the usage has no known list price, the receipt keeps the token count and shows no dollar figure, because a partial sum would read as the total:

```
| Spend (est.) | not estimated: some usage has no known list price (201.5K tokens) |
```

That happens for a model id the script does not list, for any speed, service tier or inference region other than the standard ones (fast mode and US-only inference, for example, are billed above the listed rates), and for token counts that cannot be right: a count that is not a non-negative number, cache writes whose recorded lifetimes are missing or do not add up to the recorded total, or rows of one message that disagree on its model or input. The token count then uses the recorded cache-write total, and the largest input among the rows.

Not in the figure: subagents, which Claude Code records in transcripts of their own, and per-use charges such as web search. The Bedrock and Google Cloud ids in the script are priced at the same Claude API rates, which may differ from the provider's bill. From the 4.5 models on, Bedrock's regional ids, such as `us.anthropic.claude-opus-5-6`, get no dollar figure because regional endpoints cost more. On a subscription the figure is what the same tokens would cost on the API. A transcript over 16 MB is not read, so its receipt has no prompt count, spend or models.

## Configuration

No configuration needed. State is stored per session at `~/.claude/pr-provenance-stamp/<session_id>.jsonl`, one appended line per hook event, so hooks that run in parallel cannot overwrite each other (hook logs at `~/.claude/hooks-logs/`). A `<session_id>.json` ledger left by 1.0.x is still read.

## Data & privacy

Records tool-call counts, test commands with exit codes, counts of lines in Edit and Write calls, and transcript-derived prompt/spend estimates. Everything is read and computed on your machine: the hook makes no network calls of its own; it only shells out to `git` for the line diff. It does rewrite the `--body` of your `gh pr create` command, so the receipt text becomes part of the public PR description that gets published to GitHub.

## Uninstall

```
/plugin uninstall pr-provenance-stamp@claude-code-hooks
```
