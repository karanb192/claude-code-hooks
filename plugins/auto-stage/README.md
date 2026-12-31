# auto-stage

> Stages each edit Claude makes, so its changes are normally in the index when you review. Your own unfinished edits are never staged.

A `PostToolUse` hook fires after every `Edit` and `Write` call. It applies that edit to the version in the index and stages the result, but only when the result is what is now on disk. When it is not, the file held changes of yours that you had not staged, and the hook leaves the index as it is and says so in its log (see [What is staged, and what is not](#what-is-staged-and-what-is-not)). The hook stays synchronous on purpose: staging must complete before any later `git commit` in the same turn sees the index.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install auto-stage@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install auto-stage@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Edit\|Write`) | sync | Resolves the file path, skips files outside a git repo, works out what the edit makes of the staged version, stages that if it is what is on disk, logs the outcome. |

Every outcome (`STAGED`, `SKIP`, `ERROR`) is appended to `~/.claude/hooks-logs/<date>.jsonl`. The hook always exits 0 and prints `{}`; it never blocks the tool call, even on malformed input.

### When another process holds the index

Git lets one process write the index at a time. Two sessions in one checkout, or a commit running beside an edit, can hold `.git/index.lock` at the moment a file should be staged. The hook then tries again, with short random pauses, for up to 2 seconds. Other failures, such as a denied permission or a failing clean filter, are not retried.

Each try starts from scratch and keeps nothing from the one before, so it does what the hook would do if it started at that moment. In Codex CLI, a file that has gained a Git filter or now lies outside the session's repository is not staged either.

If the lock is still there after 2 seconds, this edit is not staged (a version staged earlier stays in the index) and the log gets one `ERROR` line for it. `attempts` in the log says how often it tried to write the index. The hook never removes the lock. A lock left behind by a crashed git therefore delays every edit by about 2 seconds until you remove it.

## What is staged, and what is not

The hook changes the index entry of the edited file and nothing else. It never unstages, resets, stashes or checks out anything, and it never writes to your files.

**It stages an edit** when the file had no unstaged changes before it. That includes a file in which you had staged a part and left nothing out: your staged lines stay as they are and the edit is added next to them.

**It leaves the file alone**, with one `SKIP` line and the reason in the log for each such edit, when:

| State | Why |
|-------|-----|
| The file had changes you had not staged | The whole file would be your work and Claude's together. That includes a selection made with `git add -p`: it stays exactly as you made it |
| The file was there before the edit and Git does not track it | All of it is yours |
| The edit changes lines you staged yourself and have not committed | The index is the only place that has them. For a file that is new to Git, or that you renamed with `git mv`, that is every line |
| You staged the deletion of the path | The edit would undo it |
| The file has a merge conflict | Staging it would mark the conflict as resolved |
| You told Git to ignore changes in it (`assume-unchanged`, `skip-worktree`) | You asked for that |
| Git ignores the file, or it is a link, or it lies outside a repository | As with `git add` |
| Something else changed the file between the edit and the hook, such as your editor or another formatter | The hook cannot tell whose change it is. `format-code` is the exception, see below |
| Git stores the file through a filter in a way the hook cannot reproduce, or the hook event does not say what a rewritten file held before | The hook cannot tell |

A file that is left alone once stays so for later edits, because it still has unstaged changes. Run `git add` on it, or commit it, and the next edit is staged again. The same goes for changes Claude makes with shell commands: the hook does not see them, so they count as unstaged changes of yours. A change of the executable bit is not staged.

### With `format-code`

Both plugins react to the same edit, and Claude Code [runs matching hooks in parallel](https://code.claude.com/docs/en/hooks), so either can be first. From `auto-stage` 1.2.0 and `format-code` 1.2.0 on, the formatted version is staged in either order. Each writes down what it did, and the one that comes second completes the job. The version `format-code` stages is what the formatter makes of the edit alone. If you save the file while the formatter runs, the formatted version is not staged.

- If the formatter is missing or fails, the edit is staged as Claude wrote it.
- If the formatter changes lines that you had staged yourself, the edit is staged unformatted, your lines stay as they were, and the log says so.
- On the first edit after you install both, or after a week without edits, `format-code` can finish before it knows of `auto-stage`. That file is then left unstaged, and the log says so.

Another formatter that runs as a hook, or your editor's format on save, is not known to `auto-stage`. The files it changes are left alone from then on, as in the table.

## Configuration

None. The hook has no tunables, no safety levels, and no ask mode. The only environment variable it reads is `HOME`, to place its log under `~/.claude/hooks-logs/` and its state under `~/.claude/auto-stage/`.

The state is one small file for each file it staged, with its path and hashes, never its content. It tells the hook which staged lines are its own. Files older than 30 days are removed. Without the state the hook takes its earlier staging for yours, and then leaves edits of those lines unstaged until you commit.

## Safety notes

- **.gitignore is your guard, for files git does not track yet.** Ignored untracked files (`.env`, keys, etc.) are left alone and logged; nothing is ever force-added. A file that is already tracked is staged even when an ignore rule matches it, as with `git add` by hand.
- **Shell-free staging.** The path is passed as an argv element via `execFileSync`, so quotes, `$()`, and backticks in a filename cannot break out, and `--` stops a leading dash from being read as a git option.
- **No network calls.** The script only uses `fs`, `path`, and `child_process` (for git), so everything stays on your local machine.

## Codex CLI

Version 1.1.0 also supports Codex CLI 0.169.0. Install from a shell:

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add auto-stage@claude-code-hooks
```

Open `/hooks` in Codex and approve the plugin, including after updates. Its synchronous `PostToolUse` hook stages each path in a successful native `apply_patch` call. Added and updated files, deletions, and both sides of renames are included. Relative paths use the event's working directory. Git receives literal paths as arguments, never shell text or wildcard pathspecs. Ignored files are never force-added.

[What is staged, and what is not](#what-is-staged-and-what-is-not) holds here too: the patch is applied to the staged version, and only a file that had no unstaged changes before is staged. The event after a patch does not say what an added or deleted file held before, so from version 1.2.0 a `PreToolUse` hook on the same tool notes a hash of each file in the patch. It never blocks a patch. If it did not run, additions, deletions and renames are left alone. A deletion is also left alone when you had staged changes in the file yourself, and so is a file that one patch names twice, or whose context lines match only loosely. Shell writes, shell-invoked patches, MCP tools and remote environments are outside this port's scope. Failed native patches do not emit the successful post-tool event; partially applied failures need manual review and staging.

Codex runs approved hooks outside its sandbox. This adapter requires a trusted Git executable and stages only within the session cwd's repository: nested repositories, submodules, bare repositories and other repositories are skipped. It disables Git's filesystem monitor and hooks for its commands, and skips files with a Git filter attribute (including LFS files) so their clean/process commands cannot run through this hook. Configured filter commands are also disabled during staging. Stage filtered files yourself through a normal sandboxed command. Your installed Git, Git configuration and plugin installation must remain trusted; this adapter does not sandbox Git itself. See Git's [configuration reference](https://git-scm.com/docs/git-config) and [index-change hook](https://git-scm.com/docs/githooks#_post_index_change).

Installed alongside `format-code`, the formatted version is staged [as in Claude Code](#with-format-code); Codex [starts matching hooks at the same time](https://developers.openai.com/codex/hooks). Neither plugin commits anything. A locked index is retried [as in Claude Code](#when-another-process-holds-the-index), with one 2 second allowance for all files of a patch. Errors are logged and do not block Codex. Diagnostics go to `$CODEX_HOME/hooks-logs` (default `~/.codex/hooks-logs`), state to `$CODEX_HOME/auto-stage`. Remove with `codex plugin remove auto-stage@claude-code-hooks`.

The event contract is checked against [Codex 0.169.0's native patch handler](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/tools/handlers/apply_patch.rs). [Live checks](../../bench/codex-live/RESULTS.md) record the tested host and limits.

## Uninstall from Claude Code

```
/plugin uninstall auto-stage@claude-code-hooks
```

You can then delete `~/.claude/auto-stage`. Until that folder is a week old, `format-code` formats each file a second time for a version to stage.

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
