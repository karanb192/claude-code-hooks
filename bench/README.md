# Hook latency bench

Measures what a user actually pays per tool call: the full lifecycle of one hook invocation. Each sample spawns a fresh Node process, writes a realistic benign event JSON to stdin (shaped like the hook's own test fixtures), and reads the verdict from stdout. Per hook: 1 discarded warm-up, then N timed samples (default 20). Beside every sample the same Node is timed with an empty script, so each row also says what the hook adds to Node's own start.

## Run

```bash
node bench/run.mjs            # print markdown table
node bench/run.mjs --n=50     # more samples
node bench/run.mjs --write    # also update bench/RESULTS.md
```

No dependencies. HOME is pointed at a throwaway temp dir during the run, so hook logs never touch your real `~/.claude`. Variables of yours that start with `GIT_`, `HOOK_`, `CONFIG_GUARD_`, `SPAWN_CAP_`, `FORMAT_CODE_`, `CLAUDE_` or `CODEX_` are left out of the environment the hooks get, because they can change the work that is timed: with `FORMAT_CODE_STAGE=off` the formatter skips two git calls. `auto-stage` gets a temp git repo with a tracked file, so it exercises its real path up to `git add`.

## Reading the results

- Median is the headline number; min/max show spread.
- Numbers are dominated by Node interpreter startup, not hook logic. The first row, Node alone, is that startup on the machine of the run: about 30 ms on an M3 Pro in August 2026, 58 ms on an M5 Pro in December 2026. No hook is in that row, so the difference says nothing about the hooks. "Above Node alone" is the hook's own share, and the column to compare between machines and versions.
- The medians are what a call typically cost on that machine, not a limit and not a cross-machine latency ladder.
- `auto-stage` is slower because it starts several git subprocesses per call. That is its real cost, not harness overhead.
- `format-code` runs `ruff format` on the touched file, one more subprocess on top of Node startup. The harness verifies ruff really reformatted the sample file and aborts if it did not, so a machine without the formatters can never report a meaningless fast number.

## Scope

Covers the eleven PreToolUse/PostToolUse hook plugins in `plugins/`: block-dangerous-commands, case-insensitive-guard, git-safety, protect-secrets, protect-tests, config-guard, instructions-audit (its PreToolUse enforcement arm, measured with no lockdown flag set), guard-pack (all seven guards in one process, driven with a Bash payload so it exercises the six pattern guards; the other rows have payloads of their own and each ran alone, so they do not add up to what the separate plugins cost on that call), subagent-spawn-cap (an `Agent` payload with the caps raised far above the sample count, so every sample takes the real read-and-append path and none returns a verdict), auto-stage, format-code. The format-code payload writes a small unformatted Python file, so `ruff` must be on PATH (CI installs it); without it the run aborts instead of reporting a no-op.

Excluded:

- `plugins/notify-permission`: a Notification hook, not on the tool-call path, and its real cost is a Slack webhook network call that a hermetic benchmark cannot represent honestly.
- `plugins/session-logger`: runs at session start and end, never per tool call.
- `utils/event-logger.py` and the remaining plugins: out of scope for this harness.

Committed numbers: [RESULTS.md](RESULTS.md).

## Read-gate replay

A second, unrelated measurement lives in [`read-replay/`](read-replay/): it replays your own Claude Code transcripts and reports how many Read calls a Spotify-shunt-style 350-line gate would have caught, and what share of your context tokens they were. Run `node bench/read-replay/replay.mjs`; presets built on the native knobs are in [docs/token-diet.md](../docs/token-diet.md).

## Codex live check

[`codex-live/`](codex-live/) runs guard-pack inside real Codex CLI sessions and checks the disk afterwards. It spends model turns, so it is run by hand: `node bench/codex-live/run.mjs`. Results: [codex-live/RESULTS.md](codex-live/RESULTS.md).
