# auto-stage

> Runs `git add` on each file Claude edits or writes, so its changes are normally in the index when you review.

A `PostToolUse` hook fires after every `Edit` and `Write` call, resolves the modified file's path (relative paths are resolved against the session's cwd), checks that it lives inside a git repo, and runs `git add` on it. The hook runs once per edit and is not a guarantee: for an ignored file, a file outside a git repo, or an index that stays locked for more than 2 seconds, that edit is not staged, and the log says so. `git add` stages the whole file, so the staged set can also hold more than Claude's change (see [What ends up staged](#what-ends-up-staged)). The hook stays synchronous on purpose: staging must complete before any later `git commit` in the same turn sees the index.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install auto-stage@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install auto-stage@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Edit\|Write`) | sync | Resolves the file path, skips files outside a git repo, runs `git add -- <file>` in the file's directory, logs the outcome. |

Every outcome (`STAGED`, `SKIP`, `ERROR`) is appended to `~/.claude/hooks-logs/<date>.jsonl`. The hook always exits 0 and prints `{}`; it never blocks the tool call, even on malformed input.

### When another process holds the index

Git lets one process write the index at a time. Two sessions in one checkout, or a commit running beside an edit, can hold `.git/index.lock` at the moment a file should be staged. The hook then tries again, with short random pauses, for up to 2 seconds. Other failures, such as an ignored file, a denied permission or a failing clean filter, are not retried.

Each try starts from scratch and keeps nothing from the one before, so it does what the hook would do if it started at that moment. A path that has become a folder is not staged. In Codex CLI, a file that has gained a Git filter or now lies outside the session's repository is not staged either.

If the lock is still there after 2 seconds, this edit is not staged (a version staged earlier stays in the index) and the log gets one `ERROR` line for it. `attempts` in the log says how often `git add` ran. The hook never removes the lock. A lock left behind by a crashed git therefore delays every edit by about 2 seconds until you remove it.

## What ends up staged

- **The whole file, not only Claude's lines.** If the file already held edits of your own that you had not staged, they are staged together with Claude's change. A selection you made by hand in that file, for example with `git add -p`, is replaced by the whole file. Review `git diff --cached` before you commit.
- **With `format-code` installed, possibly the version from before formatting.** Both plugins react to the same edit, and Claude Code [runs matching hooks in parallel](https://code.claude.com/docs/en/hooks), so the order is not guaranteed. When git reads the file before the formatter has finished with it, the index holds the unformatted version and the formatting is left as an unstaged change. Look at `git diff --cached` and `git diff` for the file, then run `git add` on it again; that stages the whole file too.

## Configuration

None. The hook has no tunables, no safety levels, and no ask mode. The only environment variable it reads is `HOME`, to place its log under `~/.claude/hooks-logs/`.

## Safety notes

- **.gitignore is your guard, for files git does not track yet.** Ignored untracked files (`.env`, keys, etc.) fail `git add` and the failure is logged; nothing is ever force-added. A file that is already tracked is staged even when an ignore rule matches it, as with `git add` by hand.
- **Shell-free staging.** The path is passed as an argv element via `execFileSync`, so quotes, `$()`, and backticks in a filename cannot break out, and `--` stops a leading dash from being read as a git option.
- **No network calls.** The script only uses `fs`, `path`, and `child_process` (for git), so everything stays on your local machine.

## Codex CLI

Version 1.1.0 also supports Codex CLI 0.169.0. Install from a shell:

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add auto-stage@claude-code-hooks
```

Open `/hooks` in Codex and approve the plugin, including after updates. Its synchronous `PostToolUse` hook stages each path in a successful native `apply_patch` call. Added and updated files, deletions, and both sides of renames are included. Relative paths use the event's working directory. Git receives literal paths as arguments, never shell text or wildcard pathspecs. Ignored files are never force-added.

This stages the **whole file**, including any edits already present in it. Review `git diff --cached` before committing. Shell writes, shell-invoked patches, MCP tools and remote environments are outside this port's scope. Failed native patches do not emit the successful post-tool event; partially applied failures need manual review and staging.

Codex runs approved hooks outside its sandbox. This adapter requires a trusted Git executable and stages only within the session cwd's repository: nested repositories, submodules, bare repositories and other repositories are skipped. It disables Git's filesystem monitor and hooks for its commands, and skips files with a Git filter attribute (including LFS files) so their clean/process commands cannot run through this hook. Configured filter commands are also disabled during staging. Stage filtered files yourself through a normal sandboxed command. Your installed Git, Git configuration and plugin installation must remain trusted; this adapter does not sandbox Git itself. See Git's [configuration reference](https://git-scm.com/docs/git-config) and [index-change hook](https://git-scm.com/docs/githooks#_post_index_change).

When installed alongside `format-code`, hook execution order is not guaranteed. Run `git add` after reviewing the formatted result if you need the index to contain it. Neither plugin commits anything. A locked index is retried [as in Claude Code](#when-another-process-holds-the-index), with one 2 second allowance for all files of a patch. Errors are logged and do not block Codex. Diagnostics go to `$CODEX_HOME/hooks-logs` (default `~/.codex/hooks-logs`). Remove with `codex plugin remove auto-stage@claude-code-hooks`.

The event contract is checked against [Codex 0.169.0's native patch handler](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/tools/handlers/apply_patch.rs). [Live checks](../../bench/codex-live/RESULTS.md) record the tested host and limits.

## Uninstall from Claude Code

```
/plugin uninstall auto-stage@claude-code-hooks
```

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
