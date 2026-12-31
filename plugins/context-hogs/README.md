# context-hogs

> Per-file context-cost leaderboard: attributes every tool result's tokens to the files it loaded, so you know which files cost you the most.

A `PostToolUse` hook fires after every `Read`, `Grep`, `Glob`, and `Bash` call, measures the tool result, resolves the file path(s) that result belongs to, and appends a ledger row. Hooks don't receive real token counts, so text tokens are estimated from bytes (~4 bytes/token), [image tokens from width and height](#images), and dollars from a configurable input-token rate. At `SessionEnd`, or on demand via the skill, it aggregates the ledger into your repo's most token-expensive files (read count, cumulative tokens, estimated cost, plus repeat-offender flags for lockfiles, generated code, and giant utils) and renders that leaderboard.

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
| SessionEnd | sync | Aggregates the ledger rows it has kept, builds the leaderboard card, and writes a suggested CLAUDE.md ignore block when files qualify. Claude Code discards a hook's output at SessionEnd, so the card is not shown then. |
| SessionStart (`startup\|resume\|clear`) | sync | Shows the leaderboard on your screen. |

`/context-hogs:leaderboard` renders this repo's context-cost leaderboard on demand.

## When you see the card

Each time a session starts, resumes or is cleared, you see what `/context-hogs:leaderboard` prints for this repo:

```
SessionStart:startup says: 🐷 Context Hogs: most expensive files · shop
   2 files · 3 reads · ~24.0K tokens · ~$0.07 est
```

- The totals are for everything recorded in the repo. If nothing was recorded since the last session, you see the same totals again.
- The card is on your screen and is not sent to the model, so it costs no tokens. Claude cannot see it: run the slash command when you want to discuss it.
- Each repo has its own ledger, [wherever in it Claude is working](#one-ledger-per-repo). What Claude read after it moved to another repo is on the card, and on the leaderboard, of that repo.
- `claude -p` does not display the card.
- Showing it writes nothing.

There is no setting that turns only the card off. If you copied the script instead of installing the plugin, the card comes from the `SessionStart` entry in your `settings.json`: add it from the top of `context-hogs.js` to see the card, leave it out if you do not want it.

## One ledger per repo

- A session that starts in a subfolder or moves to one, and a session in a linked worktree, all count for the same repo. The card carries the repo's name and file paths are from its top folder. A submodule, or another repo inside this one, is a repo of its own.
- A folder in no git repo counts for the folder the session started in. If your home folder is itself kept in git, the folders in it do not count for it.
- For `Bash`, a relative path is looked for in the folder the command ended in and then in the folders above it. A command that reads a file and then changes to a folder elsewhere can still be put under the wrong folder.
- The repo is found by reading git's files. The plugin never runs git.

**Upgrading from 1.0.7 or earlier.** Those versions kept a ledger for every folder Claude was in. The ledgers of a repo's folders and worktrees are now read together, each row once, and nothing on disk is moved or changed. A ledger's name does not tell which folder it was for, so the repo's folders are tried against it. That search leaves out `node_modules`, and it stops after 5,000 folders or 0.2 seconds; the card then says that older records may be missing. The ledger of a subfolder that no longer exists is not found. Outside git, older ledgers stay with their own folder.

## Images

Claude counts an image by its width and height, not its file size: [one token per 28x28-pixel patch](https://platform.claude.com/docs/en/build-with-claude/vision), so a 700x700 screenshot is 25 x 25 = 625 tokens however many bytes it takes. The hook uses the size Claude Code reports for the image it sent, or reads it from the image header (PNG, JPEG, GIF, WebP). Images in a `Read`, in `Bash` output, in a notebook or in extracted PDF pages are counted this way, and text next to them is still counted as text.

| On the card | Meaning |
|-------------|---------|
| `~625 tok` | The image fits the model's limits, so its patches are counted as they are. |
| `up to ~1.6K tok` | The image is over the model's limits (1,568 px and 1,568 tokens; 2,576 px and 4,784 tokens from Claude 4.7 on), or over the smaller limits when the model id is not one the plugin knows (the larger limits then apply). The API shrinks a larger image before counting it, so this is the most it can cost, rounded up. |
| `image cost unknown in 1 read` | The width and height could not be found. The image adds nothing to the totals, so a figure next to this text covers only what could be measured. The image is not suggested for an ignore rule because of its cost. The totals line says `in 1 result`: a result shared by several files counts once there. |

**Upgrading from 1.0.5 or earlier.** Those versions counted an image's encoded file as text, which could be hundreds of times too high. The width and height were not recorded, so the old count cannot be corrected: `Read` rows for `.png`, `.jpg`, `.jpeg`, `.gif` and `.webp` files now show as `image cost unknown`, and the ignore block rebuilt at the next SessionEnd no longer lists them because of that count. Old rows for images in notebooks, PDF pages or `Bash` output look like any other row and keep their old count. To drop them too, delete the repo's `ledger.jsonl` (path below); that clears the leaderboard for the repo. Ledgers that 1.0.7 or earlier kept for its subfolders are in folders named after those.

A whole PDF read in one go is still counted as text from its encoded bytes, so do not rely on that number.

## Configuration

All optional, set via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `CONTEXT_HOGS_BYTES_PER_TOKEN` | `4` | Bytes-per-token ratio used to estimate text tokens. Images do not use it. |
| `CONTEXT_HOGS_USD_PER_MTOK` | `3.0` | Input $/1M tokens used to estimate cost. Set to your model's current input rate. |
| `CONTEXT_HOGS_TOP_N` | `10` | Number of files shown on the leaderboard. |
| `CONTEXT_HOGS_LEDGER_CAP` | `50000` | Max ledger rows kept; older rows are compacted at SessionEnd. |

State is stored under `~/.claude/context-hogs/<repo-key>/ledger.jsonl`. `folder.txt` next to it holds the path of the folder it is for.

## Data & privacy

Records file paths, read counts, and byte/token estimates per repo. It makes no network calls (the script only uses `fs`, `path`, and `os`), so everything stays on your local machine.

## Uninstall

```
/plugin uninstall context-hogs@claude-code-hooks
```
