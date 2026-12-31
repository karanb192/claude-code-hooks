# format-code

> Auto-formats Python (ruff) and JS/TS/HTML/JSON/MD/YAML (prettier) the moment Claude edits them.

A `PostToolUse` hook fires after every `Write` and `Edit` call, resolves the file path (relative paths resolve against the session cwd), picks a formatter by extension, and formats the file in place: `ruff format` for `.py`, `npx --yes prettier --write` for `.js`, `.ts`, `.json`, `.md`, `.yaml`, `.yml`, and `.html`. File paths are passed as argv, never through a shell, so filenames with shell metacharacters cannot inject commands. It formats the file you edited, found at its real path; a linked file or one with several names is left alone. Those, folders, missing files and unsupported extensions are skipped silently, a formatter failure never blocks the session, and every outcome is logged: FORMATTED, UNCHANGED (the formatter ran and the file is the same), SKIP or ERROR.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install format-code@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install format-code@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PostToolUse (`Write\|Edit`) | sync | Formats the touched file in place with ruff (Python) or prettier (JS/TS/JSON/MD/YAML/HTML), then returns `{}` so the session continues either way. |

If a formatter is missing or fails, the hook logs which one and its exit code, leaves the file as it is and moves on without blocking. What a formatter prints is not logged, because it quotes lines of the file; run it on the file yourself to see its message.

When this very edit was staged before the hook ran, as `auto-stage` does, the formatted version is staged in its place. Otherwise the Git index stays as it is, see [below](#the-git-index-and-auto-stage).

### Python

Python formatting needs `ruff` on your PATH. Install it yourself, for example with `uv tool install ruff` or `pipx install ruff`; the hook never downloads it. It runs one command, from the edited file's directory:

```
ruff format --no-cache <file>
```

It only formats. It runs no lint fixes, so it never deletes an import that the next edit is about to use, and it does not sort imports. Up to version 1.1.2 it also ran `ruff check --fix`. If you relied on that, run `ruff check --fix` yourself or in a pre-commit hook, once the code is complete. Your ruff settings apply, such as quote style and line length.

**Which ruff runs.** The first `ruff` on the PATH that Claude Code was started with, and no other. A project's `.venv` is not searched. To format with the version a project pins, activate its environment before you start Claude Code. Relative PATH entries are skipped, because they would point into the edited file's folder.

**Limits.** Ruff's exclusions and git ignore rules do not apply to an edited file: it is formatted even where `ruff format .` would skip it. If your ruff settings have `force-exclude = true`, ruff applies its exclusions itself and the log says UNCHANGED.

### Everything else

The other file types need `npx` (Node). `npx --yes` fetches prettier on first use if it is not already installed.

Prettier runs from the edited file's directory and uses the nearest `.prettierignore` in that directory or its parents, up to and including the repository root. Outside a Git repository the search continues to the filesystem root. Prettier 3 also reads the edited file's local `.gitignore`.

### Files with more than one name

For every file type, the hook leaves these alone and logs SKIP, because formatting them would change something you did not edit:

- A path that ends in a link. A link among the folders on the way is followed, and the file is formatted at its real path, with the settings that apply there.
- A file with more than one hard link.

## Configuration

No configuration needed. Logs go to `~/.claude/hooks-logs/`.

| Variable | Values | What it does |
|----------|--------|--------------|
| `FORMAT_CODE_STAGE` | unset or `auto` | Stages the formatted version when the edit itself was staged before the hook ran, by the rule below |
| | `off` | Never reads or writes the index, and starts no git command |

Any other value counts as `off`. Set it where the host starts, or for Claude Code under [`env` in its settings](https://code.claude.com/docs/en/settings-reference#env).

## The Git index and auto-stage

[`auto-stage`](../auto-stage/README.md) runs `git add` on each file that Claude edits. Both hooks react to the same edit, and either can be first. When `auto-stage` is first, it stages the file before it is formatted. So after this hook has changed a file, it runs `git add` on it when both of these hold:

1. The index has exactly what the edit left on disk.
2. The index did not have that before the edit, because the file held something else then.

Together they mean that something staged this edit after it was made. The hook does not look at which plugins you have. Without `auto-stage` or another tool that stages edits, there is **one case** in which it stages something: you had staged a text, the file has changed since or was deleted, and the edit makes it exactly the staged text again. For example, you staged `x=1`, changed the file to `x=2` without staging that, and Claude's edit puts `x=1` back. The formatted version of that text, `x = 1`, is then staged. `FORMAT_CODE_STAGE=off` prevents it.

- **Any other version in the index stays as it is**, so [a file with unstaged changes of yours](../auto-stage/README.md#what-is-staged-and-what-is-not) is not staged. Right before `git add` the index must still have the entry that was compared, and the file must be a regular file with the bytes that were read after formatting. If a check fails or cannot be made, the index is left alone. The log has a `STAGED` line, or a `SKIP` line with the reason.
- **An edit that changes nothing**, such as a file written again with the same text, is no evidence. If the formatter then changes the file, that stays an unstaged change.
- **A file with a Git filter**, such as Git LFS or one that hides values before they are stored, is never put in the index by this hook, because formatting can change what the filter does to it. The filter is not run either. If `auto-stage` had staged such a file as new, the formatting stays an unstaged change.
- **If you save the file yourself while the formatter runs**, usually for less than a second, that change can be staged with an edit that `auto-stage` has staged, also when the formatter itself changes nothing. The hook sees the file before and after the formatter, not who wrote it. `auto-stage` stages a save between the edit and its `git add` as well, and did so before version 1.2.0.
- **A locked index.** The hook waits, for up to 2 seconds, until no other git command holds `index.lock`. If the lock stays, the index is left alone and the log has a `SKIP` line. The lock is never removed.

## Data & privacy

Rewrites the edited file in place and records file paths, formatter outcomes, and session ids in the local log. After a change it asks git, on your machine, whether the edit was staged before it was formatted, and runs `git add` on that file if so. For Python the hook otherwise starts only `ruff format`, which changes nothing else: no virtualenv, no lock file, no cache folder, no installed dependencies and no network calls. The one network exception is `npx --yes prettier`, which downloads prettier from the npm registry the first time if it is not installed locally.

## Codex CLI

Version 1.1.0 also supports Codex CLI 0.169.0. Install from a shell:

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add format-code@claude-code-hooks
```

Open `/hooks` in Codex and approve the plugin, including after updates. Install `ruff` and **Prettier 3** yourself and put those trusted installations on the hook process's `PATH`. The Codex adapter calls those executables directly. It never runs `uv` or `npx` and never downloads a formatter. It does not select the project's pinned version, so review differences against the formatter your project normally uses.

After a successful native `apply_patch`, it formats added and updated files and rename destinations. It skips deleted paths, symlinks, missing files and unsupported extensions. Python runs only `ruff format --isolated --no-cache --quiet`, with no lint autofixes or import removal. JS/TS/HTML/JSON/MD/YAML runs `prettier --no-config --no-editorconfig --write`. Prettier versions outside major 3 are skipped. Each subprocess has a ten-second timeout and runs from the installed plugin's directory. The hook has a thirty-second budget, so large patches may not finish every file.

**Configured files are left unchanged.** Before launching a formatter, the adapter looks from the file's directory up through the nearest repository root (a `.git` directory or file). Without a repository boundary, it continues to the filesystem root. Prettier is skipped for `.prettierrc*`, `prettier.config.*`, `.editorconfig`, `.prettierignore`, or a `prettier` key in `package.json`. Ruff is skipped for `ruff.toml`, `.ruff.toml`, or any `pyproject.toml`. The last rule is deliberately conservative: even a project file without Ruff settings opts Python out, so the hook does not need a partial TOML parser. Package metadata is read only as JSON; executable configuration is never loaded. Unreadable or invalid package metadata leaves the target unchanged and logs an error. A skip logs the file, the settings path and the reason. Run the project's formatter as an ordinary sandboxed tool command instead.

**Hooks run outside Codex's agent sandbox.** Only files without the settings above use default formatting. The adapter never loads project configuration or plugins. Executable Prettier configs can run arbitrary code; [Prettier's `--no-config` option](https://prettier.io/docs/cli#--no-config) disables them, and [Prettier 3 removed automatic plugin discovery](https://prettier.io/blog/2023/07/05/3.0.0#plugin-search-feature-has-been-removed-14759-by-fisker). Do not put workspace-owned formatter wrappers on the hook process's `PATH`.

Formatting rewrites the whole file, including pre-existing edits. Shell writes, shell-invoked patches, MCP tools and remote environments are outside this port's scope. Missing formatters and formatting failures are logged without blocking Codex. Diagnostics go to `$CODEX_HOME/hooks-logs` (default `~/.codex/hooks-logs`).

When `auto-stage` 1.2.0 or later has staged a file before it is formatted, [the formatted version is staged](#the-git-index-and-auto-stage) as in Claude Code, except for files with a Git filter and files outside the session's repository. Codex does not report what a file held before the patch, so the hook works it out:

- **An updated file:** it undoes the patch on the file. That gives an answer when each new block of lines is in the file exactly once, which is the usual case, and `auto-stage` stages only such updates.
- **An added file, or the new name of a moved one:** it held nothing before when the file is as new as the patch. A file that was there and was overwritten keeps its age.

When there is no answer, the formatted version is not staged and the log says `it is not known what the file held before this edit`. The formatting is then an unstaged change, so `auto-stage` skips later edits of the file until you run `git add` on it. This happens when `auto-stage` stages a file that Codex added over an untracked one, and for a patch that only changes blank lines, spaces around lines, or typographic quotes and dashes, because Codex applies such a patch also where it changes nothing. When the formatter is done before `auto-stage` looks at an updated file, that file is [left unstaged](../auto-stage/README.md#codex-cli) too. Remove with `codex plugin remove format-code@claude-code-hooks`. See the [native patch event contract](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/tools/handlers/apply_patch.rs) and [live checks](../../bench/codex-live/RESULTS.md).

## Uninstall from Claude Code

```
/plugin uninstall format-code@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks), a collection of production-ready Claude Code hooks, each installable on its own as a plugin.
