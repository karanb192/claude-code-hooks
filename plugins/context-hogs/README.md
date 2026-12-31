# context-hogs

> Per-file context-cost leaderboard: attributes every tool result's tokens to the files it loaded, so you know which files cost you the most.

A `PostToolUse` hook fires after every `Read`, `Grep`, `Glob`, and `Bash` call, measures the tool result, resolves the file path(s) that result belongs to, and appends a ledger row. Hooks don't receive real token counts, so text tokens are estimated from bytes (~4 bytes/token), [image tokens from width and height](#images), and dollars from a configurable input-token rate. At `SessionEnd`, or on demand via the skill, it aggregates the ledger into a leaderboard of your repo's most token-expensive files: read count, cumulative tokens, estimated cost, plus repeat-offender flags for lockfiles, generated code, and giant utils. [You see the card](#when-you-see-the-card) when your next session in the project starts.

## Install

Claude Code only. It measures the results of Claude Code's `Read`, `Grep`, `Glob` and `Bash` tools, and Codex has no Read or Grep tool. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install context-hogs@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install context-hogs@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Read\|Grep\|Glob\|Bash`) | async (zero added latency) | Measures the tool result (text in bytes, images by width and height), resolves the file path(s) it belongs to, appends a ledger row. |
| SessionEnd | sync | Aggregates the ledger rows it has kept, leaves a waiting card for the next session if this one read something, and writes a suggested CLAUDE.md ignore block when files qualify. |
| SessionStart (`startup\|resume\|clear`) | sync | Shows the leaderboard on your screen, once, for the sessions of this project that ended since the last card. |

`/context-hogs:leaderboard` renders this repo's context-cost leaderboard on demand.

## When you see the card

Claude Code discards what a hook returns when a session ends, so the card is shown when the next one starts: right after `/clear`, or when you next start or resume a session in the same project folder. It looks like this:

```
SessionStart:startup says: context-hogs: card from session 5f0c2c1e-8f0e-4c55-9d7a-3f6f3f0a7b11 in shop, ended 2026-12-31 11:50
Totals as of now:
🐷 Context Hogs: most expensive files · shop
   2 files · 3 reads · ~24.0K tokens · ~$0.07 est
```

- **Current.** The totals are read from the ledger when the card is shown, so they include everything recorded by then. Reads recorded before 1.0.7 are left out, because those rows do not say which folder they are from; the card says so, and `/context-hogs:leaderboard` has them.
- **Once.** A card is removed when it has been shown. If the answer cannot be written, it stays for the next start. If the hook was killed while showing it, the card waits at least ten minutes. When two sessions start at the same moment, at most one shows it. `/context-hogs:leaderboard` shows the current numbers at any time.
- **No tokens.** The card is a `systemMessage`: it is on your screen and is not sent to the model. Claude cannot see it, so run the slash command when you want to discuss it.
- **Several sessions.** When several sessions ended since the last card, you get one leaderboard, with the newest session on the first line and up to five earlier ones named below it.
- **No card** for a session that read nothing since it started or last ended, so resuming a session and leaving it again does not repeat its card. And none for a session nobody is watching, such as `claude -p`, which does not display it. Such a session does not use up a waiting card either. What it read is in the totals.
- **Folders.** A card is shown only in the project it is from: the folder the session started in. If another folder has taken its place since, or a folder that was read in, the card is not shown. If you never start a session there again, for example in a deleted worktree, it is not shown. Each folder Claude worked in has its own leaderboard. The card prints those of the project's folders the session read in, at most three, and names the rest. Folders outside the project are left out.

At most 20 cards wait per project; beyond that the oldest is dropped. Its reads stay in the totals.

Installed by copying the script instead of as a plugin? Add the `SessionStart` entry from the top of `context-hogs.js` to your `settings.json`, or no card is shown.

## Images

Claude counts an image by its width and height, not its file size: [one token per 28x28-pixel patch](https://platform.claude.com/docs/en/build-with-claude/vision), so a 700x700 screenshot is 25 x 25 = 625 tokens however many bytes it takes. The hook uses the size Claude Code reports for the image it sent, or reads it from the image header (PNG, JPEG, GIF, WebP). Images in a `Read`, in `Bash` output, in a notebook or in extracted PDF pages are counted this way, and text next to them is still counted as text.

| On the card | Meaning |
|-------------|---------|
| `~625 tok` | The image fits the model's limits, so its patches are counted as they are. |
| `up to ~1.6K tok` | The image is over the model's limits (1,568 px and 1,568 tokens; 2,576 px and 4,784 tokens from Claude 4.7 on), or over the smaller limits when the model id is not one the plugin knows (the larger limits then apply). The API shrinks a larger image before counting it, so this is the most it can cost, rounded up. |
| `image cost unknown in 1 read` | The width and height could not be found. The image adds nothing to the totals, so a figure next to this text covers only what could be measured. The image is not suggested for an ignore rule because of its cost. The totals line says `in 1 result`: a result shared by several files counts once there. |

**Upgrading from 1.0.5 or earlier.** Those versions counted an image's encoded file as text, which could be hundreds of times too high. The width and height were not recorded, so the old count cannot be corrected: `Read` rows for `.png`, `.jpg`, `.jpeg`, `.gif` and `.webp` files now show as `image cost unknown`, and the ignore block rebuilt at the next SessionEnd no longer lists them because of that count. Old rows for images in notebooks, PDF pages or `Bash` output look like any other row and keep their old count. To drop them too, delete the repo's `ledger.jsonl` (path below); that clears the whole leaderboard for the repo.

A whole PDF read in one go is still counted as text from its encoded bytes, so do not rely on that number.

## Configuration

All optional, set via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `CONTEXT_HOGS_BYTES_PER_TOKEN` | `4` | Bytes-per-token ratio used to estimate text tokens. Images do not use it. |
| `CONTEXT_HOGS_USD_PER_MTOK` | `3.0` | Input $/1M tokens used to estimate cost. Set to your model's current input rate. |
| `CONTEXT_HOGS_TOP_N` | `10` | Number of files shown on the leaderboard. |
| `CONTEXT_HOGS_LEDGER_CAP` | `50000` | Max ledger rows kept; older rows are compacted at SessionEnd. |

State is stored under `~/.claude/context-hogs/`: each folder's ledger in `<repo-key>/ledger.jsonl`; under `projects/<hash of the project folder>/`, cards not shown yet in `waiting-cards/` and the folders each running session has read in, in `active/`. Files of other origin in `waiting-cards/` are left alone.

## Data & privacy

Records file paths, read counts, and byte/token estimates per repo. Each row also holds the session id and a hash of the folder. A waiting card holds the session id, the project's folder name, the folders read in and the time the session ended. It makes no network calls (the script only uses `fs`, `path`, `os` and `crypto`, the last for hashes and random file names), so everything stays on your local machine.

## Uninstall

```
/plugin uninstall context-hogs@claude-code-hooks
```
