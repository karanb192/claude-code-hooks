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

When this very edit was staged before the hook ran, as `auto-stage` does, the formatted version is staged in its place. Otherwise the Git index stays as it is, see [below](#the-git-index-and-auto-stage). In Codex CLI the hook never touches the index.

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

Any other value counts as `off`. Set it where Claude Code starts, or under [`env` in its settings](https://code.claude.com/docs/en/settings-reference#env). In Codex CLI it changes nothing.

## The Git index and auto-stage

This section is about Claude Code. For Codex CLI see [there](#codex-cli).

[`auto-stage`](../auto-stage/README.md) runs `git add` on each file that Claude edits. Both hooks react to the same edit, and either can be first. When `auto-stage` is first, it stages the file before it is formatted. So after this hook has changed a file, it runs `git add` on it when all of these hold:

1. The index and the file have exactly what the edit wrote.
2. The file held something else before the edit.
3. That text is staged: it differs from the last commit, or the last commit does not have the file.

What the edit wrote, and what the file held before, come from the hook event. The hook compares the file and the index with that, so a file that something else changed in between is left alone. Matching text alone does not prove that the edit was staged. An edit can also bring back a text that was in the index all along. When that is the committed text, nothing is staged, and point 3 keeps it so. In a repository without a commit, or when Git cannot read the last commit, point 3 cannot be checked, and the formatting stays an unstaged change. When it is a text that was staged earlier, the hook cannot tell. So without `auto-stage` or another tool that stages edits, there is **one case** in which it stages something: you, or a git command such as a merge or `git reset --soft`, had staged a text that differs from the last commit, the file has changed since or was deleted, and the edit makes it exactly the staged text again. For example, you staged `x=1`, changed the file to `x=2` without staging that, and Claude's edit puts `x=1` back. The formatted version of that text, `x = 1`, is then staged. `FORMAT_CODE_STAGE=off` prevents it.

- **Any other version in the index stays as it is**, so [a file with unstaged changes of yours](../auto-stage/README.md#what-is-staged-and-what-is-not) is not staged. Right before `git add` the index must still have the entry that was compared, and the file must be a regular file with the bytes that were read after formatting. If a check fails or cannot be made, the index is left alone. The log has a `STAGED` line, or a `SKIP` line with the reason.
- **When the event does not prove it**, the formatted version is not staged. The formatting is then an unstaged change, and `auto-stage` skips later edits of the file until you run `git add` on it. That is so for an edit that brings back the committed text, for a file written again with the same text, for a file that Git stores with CRLF line endings, because the event leaves them out, for a file written over that starts with a byte order mark, and for an edit in which Claude Code kept typographic quotes of the file that the event gives as plain ones.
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

**With `auto-stage` in Codex, run `git add` on formatted files yourself.** This hook never reads or writes the index in Codex. The event has the patch, but not whether an added file replaced one, and not the lines of an updated file that the patch does not show. So it does not prove that the staged version is this edit and nothing else. Codex starts both hooks at the same time, so the result can differ from edit to edit. When `auto-stage` has staged the file before the formatter is done, you see this:

- For a new file, `git status --short` says `AM`. The version that Codex wrote is staged, and the formatting is an unstaged change. For an updated file it says `MM`.
- `auto-stage` skips later edits of that file, and its log says `the file had unstaged changes before this edit`.
- `git add <file>` settles it: the formatted version is staged, and `auto-stage` stages the next edit again.

When the formatter changes nothing, none of this happens. When it is done first, a new file is staged as formatted (`A`), and an updated file can be [left unstaged](../auto-stage/README.md#codex-cli). Remove with `codex plugin remove format-code@claude-code-hooks`. See the [native patch event contract](https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/core/src/tools/handlers/apply_patch.rs) and [live checks](../../bench/codex-live/RESULTS.md).

## Uninstall from Claude Code

```
/plugin uninstall format-code@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks), a collection of production-ready Claude Code hooks, each installable on its own as a plugin.
