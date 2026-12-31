# nerf-receipts

> A personal flight recorder for Claude Code quality: records your own per-session failure rate, edit churn, and tokens/task by model version, and flags real shifts when a model changes.

nerf-receipts registers on six hook events. As you work, `PostToolUse` and `PostToolUseFailure` count every tool call, its failures, and same-file edit churn; `Stop` and `SubagentStop` count turn-end events, all async, so they add no latency. At `SessionEnd` it parses token usage from the session transcript, finalizes four per-session signals (tool-failure rate, edit churn, turn-end count, tokens-per-completed-task), and appends one record to a JSONL ledger. It then builds a trend card (a sparkline per metric), [which you see](#when-you-see-the-card) when your next session starts. The card flags meaningful shifts (>=25% relative change in the mean) that coincide with a model change. A shift needs at least 3 sessions on each side that measured that metric, and `n` is how many did across both. The warning names both models in full:

```
│ ⚠ retry/failure rate +80% (5.0% → 9.0%) vs claude-opus-5-5   │
│   since claude-opus-5-6, n=6                                 │
```

The same card is available on demand via `/nerf-receipts:receipts`.

## Install

Claude Code only. It reads the transcript Claude Code writes and counts Claude Code's edit events. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install nerf-receipts@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install nerf-receipts@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
| ----- | ---- | ------------ |
| `PostToolUse` | async (zero added latency) | Counts every tool call and same-file edit churn; see below for the results that count as failures |
| `PostToolUseFailure` | async (zero added latency) | Counts the call as failed, and its edit churn |
| `Stop` | async (zero added latency) | Counts turn-end events |
| `SubagentStop` | async (zero added latency) | Counts subagent turn-end events |
| `SessionEnd` | sync | Parses transcript tokens, finalizes the session, appends the record to the ledger, leaves a waiting card for the next session |
| `SessionStart` | sync | Shows the trend card on your screen, once, for the sessions of this project that ended since the last card |

`/nerf-receipts:receipts` renders the model-quality trend card on demand (failure rate, edit churn, tokens/task by model version, each with a sparkline).

### When you see the card

Claude Code discards what a hook returns when a session ends, so the card is shown when the next one starts: right after `/clear`, or when you next start or resume a session in the same project folder. Its first lines say where it comes from:

```
SessionStart:startup says: nerf-receipts: card from session 5f0c2c1e-8f0e-4c55-9d7a-3f6f3f0a7b11 in shop, ended 2026-12-31 11:50
Totals as of now:
```

- **From the sixth measured session on.** Until then there is no card.
- **Current.** The card is built from the ledger when it is shown. It covers your sessions in all projects.
- **Once.** A card is removed when it has been shown. If the answer cannot be written, it stays for the next start. If the hook was killed while showing it, the card waits at least ten minutes. When two sessions start at the same moment, at most one shows it. `/nerf-receipts:receipts` shows the current numbers at any time.
- **No tokens.** The card is a `systemMessage`: it is on your screen and is not sent to the model. Claude cannot see it, so run the slash command when you want to discuss it. Versions up to 1.0.5 did the opposite: they put the card into Claude's context at every session start and showed you nothing.
- **Project.** A card is shown only in the project it is from. If another folder has taken the project's place since, it is not shown.
- **Several sessions.** When several sessions of the project ended since the last card, you get one card, with the newest session on the first line and up to five earlier ones named below it.
- **No card** for a session that measured nothing, or that was resumed and left again without doing anything. And none for a session nobody is watching, such as `claude -p`, which does not display it. Such a session does not use up a waiting card either. What it measured is in the ledger.

At most 20 cards wait per project; beyond that the oldest is dropped. What it measured stays in the ledger.

### What counts as a failed tool call

- Every `PostToolUseFailure` event. Claude Code sends it when a tool throws (a non-zero Bash exit, a file that does not exist) and when an MCP tool returns an error result.
- A `PostToolUse` result in which a built-in tool itself reports a refusal: `success: false` (`SendMessage`, `TaskUpdate`), an `error` string (`NotebookEdit`, `Workflow`), an `is_error` flag, or a non-zero `exit_code` from a shell tool.

The wording of a result is never read, so output such as "0 failed, no error found" is a success. Neither are the fields of an MCP tool's own data: `{"status": 500}` from an MCP tool that ran fine is a success. A call Claude Code rejects before running it (an `Edit` whose old string is not in the file, a denied permission) sends neither event, so it is not counted at all.

### What counts as a prompt

Tokens per task is the session's tokens divided by its prompts. A prompt is a message you sent: typed, queued while Claude was working, passed to `claude -p`, arriving on a channel, or a custom slash command. These are not prompts: tool results, subagent and other agents' messages, background-task notices, compaction summaries, built-in commands such as `/compact`, `!` shell commands, interrupt markers, empty messages, and transcript rows that only repeat what was sent to the API. A message that quotes such text next to your own words is a prompt.

A session without a prompt or without token data has no tokens-per-task figure, and one without tool calls has no failure rate or edit churn. Neither enters that metric's average. Each average needs 6 sessions that measured it; until then the card says there is not enough data for it. It says the same when a model change has too few measured sessions to compare. A session that measured nothing takes no place on the card, which says how many it left out.

### Sessions recorded before 1.0.5

Versions up to 1.0.4 counted some successful calls as failures and some transcript rows as prompts, so their failure rate and edit churn can be too high and their tokens per task too low. The error differs per session and cannot be worked out from the ledger. Comparing those sessions with newer ones could show a shift no model caused, so the trend card leaves them out and says how many. The records stay in the ledger. After an update the card returns once 6 new sessions have measured the same signal. If the earlier version had already counted tool calls in a session that was still open during the update, that session keeps its token figures and its failure rate and edit churn are left blank. Any other open session is measured in full.

## Configuration

No environment variables. Tuning constants live at the top of `nerf-receipts.js`:

- `MIN_SESSIONS_FOR_TREND` = 6: sessions that must have measured a signal before its trend is reported
- `TREND_WINDOW` = 200: most recent sessions the trend card considers
- `MAX_TRANSCRIPT_LINES` = 20000 and `MAX_TRANSCRIPT_BYTES` = 16 MiB: caps on transcript parsing

State is stored as a JSONL ledger under `~/.claude/nerf-receipts/` (per-session in-flight logs under `sessions/`, cards not shown yet under `projects/<hash of the project folder>/waiting-cards/`, where files of other origin are left alone); event logs go to `~/.claude/hooks-logs/<date>.jsonl`.

## Data & privacy

Only counts, tool call ids, edited file paths and, for a waiting card, the session id, folder name and end time are recorded: tool inputs, commands, and transcript text are never persisted, so secrets in commands cannot land in the ledger. The script makes no network calls (it requires only `fs`, `path`, `os` and `crypto`, the last for hashes and random file names); everything stays on your local machine.

## Uninstall

```
/plugin uninstall nerf-receipts@claude-code-hooks
```
