# auto-stage

> Runs `git add` on each file Claude edits or writes, so its changes are normally in the index when you review. A file with unstaged changes of yours is left alone.

A `PostToolUse` hook fires after every `Edit` and `Write` call, resolves the modified file's path (relative paths are resolved against the session's cwd), checks that it lives inside a git repo and that it had no unstaged changes before the edit, and runs `git add` on it. The hook runs once per edit and is not a guarantee: in the cases [below](#what-is-staged-and-what-is-not), for an ignored file, a file outside a git repo, or an index that stays locked for more than 2 seconds, that edit is not staged, and the log says so. The hook stays synchronous on purpose: staging must complete before any later `git commit` in the same turn sees the index.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install auto-stage@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install auto-stage@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Edit\|Write`) | sync | Resolves the file path, skips files outside a git repo and files that had unstaged changes before the edit, runs `git add -- <file>` in the file's directory, logs the outcome. |

Every outcome (`STAGED`, `SKIP`, `ERROR`) is appended to `~/.claude/hooks-logs/<date>.jsonl`. The hook always exits 0 and prints `{}`; it never blocks the tool call, even on malformed input.

### When another process holds the index

Git lets one process write the index at a time. Two sessions in one checkout, or a commit running beside an edit, can hold `.git/index.lock` at the moment a file should be staged. The hook then tries again, with short random pauses, for up to 2 seconds. Other failures, such as a denied permission or a failing clean filter, are not retried.

Each try starts from scratch and keeps nothing from the one before, so it does what the hook would do if it started at that moment. A path that has become a folder is not staged. In Codex CLI, a file that has gained a Git filter or now lies outside the session's repository is not staged either.

If the lock is still there after 2 seconds, this edit is not staged (a version staged earlier stays in the index) and the log gets one `ERROR` line for it. `attempts` in the log says how often `git add` ran. The hook never removes the lock. A lock left behind by a crashed git therefore delays every edit by about 2 seconds until you remove it.

## What is staged, and what is not

`git add` stages the whole file. So the hook runs it only when the file, as it was just before the edit, was exactly the version in the index. It takes the text from before the edit out of the hook event, lets Git convert it the way it would for this file, and compares the result and the executable bit with the index. When they differ, or when it cannot tell, the index stays as it is and the log gets a `SKIP` line with the reason. It keeps no records of its own.

| State before the edit | Result |
|-----------------------|--------|
| No unstaged changes in the file, also when you had staged changes in it | Staged |
| The edit created the file | Staged |
| Changes you had not staged, also next to a selection made with `git add -p` | Left alone: `the file had unstaged changes before this edit` |
| Changed line endings that Git would store, or a changed executable bit | Left alone, for the same reason |
| The file was there and Git did not track it (Codex: updated by the patch) | Left alone |
| The file was in the index but not on disk | Left alone |
| A tracked file that became a folder, for each file in that folder | Left alone: staging the new file would drop the old one from the index |
| A merge conflict, a file in place of a tracked folder, a link, mixed line endings, or text that is not UTF-8 | Left alone |
| A Git filter on a tracked file, such as Git LFS or one that hides values | Left alone. A filter can turn different texts into one, so the index does not show what the file held. A new file is staged as `git add` would, filter included; in Codex no filter runs, so it is left alone too |
| The event does not say what a file in the index held before | Left alone |
| Codex: a file the patch adds | Staged when the index has no file at that path. All of its text is Codex's, also when it replaced an untracked file |
| Codex: a file the patch deletes | Staged when the index has the version of the last commit. Left alone when it has anything else, or when there is no commit yet |
| Codex: a file the patch moves | Both paths are staged in one step, when the old one had no changes since the last commit and the index has no file at the new one. Otherwise both are left alone, also when Git filters or ignores one of them |

- **A check that fails.** `git add` runs only after every check has passed. When one of them cannot be made, for example because a Git command fails, the index stays as it is and the log says so. Right before `git add` the hook looks once more whether the path is still a regular file.
- **What the log has.** File paths, fixed sentences and exit codes. What Git, a filter or anything else prints is never logged, because it can hold text of the file.
- **After a skip.** The file keeps its unstaged changes, so later edits of it are skipped too. Run `git add` on it, or commit it, and the next edit is staged again. Changes that Claude makes with a shell command, or that another formatter makes, count as unstaged changes as well.
- **Lines you staged yourself.** In a file without unstaged changes they stay staged, unless the edit changes them. Then the index gets the edited version, as the file has.
- **If you save the file yourself** between the edit and `git add`, that change is staged with it. The hook runs right after the edit. While a formatter of `format-code` is at work, usually for less than a second, [the same holds for that hook](../format-code/README.md#with-auto-stage).

### With `format-code`

Both plugins react to the same edit, and Claude Code [runs matching hooks in parallel](https://code.claude.com/docs/en/hooks), so either can be first. With `format-code` 1.2.0 or later the formatted version is staged both ways. When `format-code` is first, this hook stages the formatted file. When this hook is first, `format-code` runs `git add` once more, and only if the index still holds exactly what was on disk before formatting.

`format-code` does that only when it finds that this plugin is in use, from the files in which the host keeps its plugins. It finds it when both were installed from the same marketplace on GitHub. **Set `FORMAT_CODE_STAGE=on`** in the environment of the host if you copied the two scripts and set them up by hand, use `--plugin-dir` or a marketplace in a local folder, or have [another setup in which it is not found](../format-code/README.md#when-auto-stage-is-not-found). Without it, when this hook is first, the unformatted version is staged and the formatting stays an unstaged change. This hook then skips later edits of that file, with `the file had unstaged changes before this edit` in the log, until you run `git add` on it.

## Configuration

None of its own (`FORMAT_CODE_STAGE` [belongs to `format-code`](#with-format-code)). The hook has no tunables, no safety levels, and no ask mode. The only environment variable it reads is `HOME`, to place its log under `~/.claude/hooks-logs/`.

## Safety notes

- **.gitignore is your guard, for files git does not track yet.** Ignored untracked files (`.env`, keys, etc.) are left alone, with a `SKIP` line; nothing is ever force-added. A file that is already tracked is staged even when an ignore rule matches it, as with `git add` by hand.
- **Shell-free staging.** The path is passed as an argv element via `execFileSync`, so quotes, `$()`, and backticks in a filename cannot break out, and `--` stops a leading dash from being read as a git option.
- **No network calls.** The script only uses `fs`, `path`, and `child_process` (for git), so everything stays on your local machine.

## Codex CLI

Version 1.1.0 also supports Codex CLI 0.169.0. Install from a shell:

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add auto-stage@claude-code-hooks
```

Open `/hooks` in Codex and approve the plugin, including after updates. Its synchronous `PostToolUse` hook stages each path in a successful native `apply_patch` call. Added and updated files, deletions, and both sides of renames are included. Relative paths use the event's working directory. Git receives literal paths as arguments, never shell text or wildcard pathspecs. Ignored files are never force-added.

[What is staged, and what is not](#what-is-staged-and-what-is-not) holds here too. The event has the patch but not what a file held before, so the hook undoes the patch on the file to find out. It can do that when each new block of lines is in the file exactly once. Otherwise the update is left alone, for example when a patch only removes lines and shows none around them. The same goes for a file that one patch names twice, and for a long file with so many repeated lines that the search would take too long (`the patch is too large to undo exactly`). Shell writes, shell-invoked patches, MCP tools and remote environments are outside this port's scope. Failed native patches do not emit the successful post-tool event; partially applied failures need manual review and staging.

Codex runs approved hooks outside its sandbox. This adapter requires a trusted Git executable and stages only within the session cwd's repository: nested repositories, submodules, bare repositories and other repositories are skipped. It disables Git's filesystem monitor and hooks for its commands, and skips files with a Git filter attribute (including LFS files) so their clean/process commands cannot run through this hook. Configured filter commands are also disabled during staging. While the configuration has a filter with `=` in its name, which cannot be disabled that way, nothing is staged. Stage filtered files yourself through a normal sandboxed command. Your installed Git, Git configuration and plugin installation must remain trusted; this adapter does not sandbox Git itself. See Git's [configuration reference](https://git-scm.com/docs/git-config) and [index-change hook](https://git-scm.com/docs/githooks#_post_index_change).

Alongside `format-code` ([when it finds this plugin](#with-format-code)), the formatted version is staged when this hook is first, and an added file in either order. When the formatter is done before this hook looks at an updated file, the patch can no longer be undone and the update is left unstaged, with a log line. Later edits of that file are then skipped too, until you run `git add` on it. Codex starts both hooks at the same time. Neither plugin commits anything. A locked index is retried [as in Claude Code](#when-another-process-holds-the-index), with one 2 second allowance for all files of a patch. Errors are logged and do not block Codex. Diagnostics go to `$CODEX_HOME/hooks-logs` (default `~/.codex/hooks-logs`). Remove with `codex plugin remove auto-stage@claude-code-hooks`.

The event contract is checked against [Codex 0.169.0's native patch handler](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/tools/handlers/apply_patch.rs). [Live checks](../../bench/codex-live/RESULTS.md) record the tested host and limits.

## Uninstall from Claude Code

```
/plugin uninstall auto-stage@claude-code-hooks
```

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
