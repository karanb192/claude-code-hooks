# case-insensitive-guard

> Stops `rm -rf content` silently destroying `Content` on case-insensitive filesystems (APFS default, exFAT, NTFS).

On a case-insensitive volume, `Content` and `content` are the same path, so a miscased delete lands on the real directory anyway (see [anthropics/claude-code#37875](https://github.com/anthropics/claude-code/issues/37875)). A `PreToolUse` hook on `Bash` resolves the real target of destructive commands (`rm`, `rmdir`, `mv`, `mkdir`, `touch`, `find -delete`, `find -exec rm/unlink/rmdir`, and `xargs rm` fed by `echo`, or by `find` printing the matched paths; xargs records split as its `-I`, `-0` or `-d` mode does) and denies the ones that would hit a differently-cased entry of what was typed. Every component of the path counts, so `rm -rf content/sub` is caught when the folder is `Content`. A file that is overwritten or replaced through a miscased name counts as well (see [Overwrites](#overwrites)). Directory context is modeled properly: `cd`/`pushd`/`popd` chains, `&&`/`||`/`;`/`|`/`&` connectors gated by exit status, subshell scoping, heredoc stripping, `#` comments, line continuations, brace lists, redirects, quotes and escapes, and wrapper prefixes with their options (`sudo -u root`, `env -u NAME`, `doas`, `nohup`, `nice -n 5`, `timeout 30`, `stdbuf`, `ionice`, `xargs`, ...). `env -C DIR` and `sudo -D DIR` move the command's working directory. No probe files: case-insensitivity is proven by the collision itself (the typed name is absent from `readdir()` yet the path still exists).

Idea credit: [@yurukusa](https://github.com/karanb192/claude-code-hooks/pull/8).

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install case-insensitive-guard@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install case-insensitive-guard@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add case-insensitive-guard@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PreToolUse (`Bash`) | sync (it must answer before the command runs) | Parses the command, resolves every destructive target against the real filesystem, and returns `permissionDecision: "deny"` (or `"ask"`, see below) with both names in the reason when a case-variant would be hit. When the miscased name is a folder on the way to the target, the reason says so (see below). Safe commands pass through untouched. |

What it deliberately does NOT flag: glob targets (shell glob matching is case-sensitive), `$VAR`/`$( )`/backtick targets (not statically resolvable, conservatively allowed; literal targets beside them are still checked, and `$'readme.md'` is a literal), `xargs` input from anything but a literal `echo` or `find`, a brace list that would expand past 64 words (treated like `$VAR`; other targets on the line are still checked), `find -exec rm` that is not handed `{}`, path components of the session's own working directory or home directory (the cwd can be spelled in another case than the disk, and that is not the agent's typo), exact-case deletes (intentional), a case-only rename like `mv readme.md README.md` (the canonical fix), the same rename through a temporary name (see below), a move into a directory where the name is free, plain `rm` of a case-variant directory (`rm` refuses directories, nothing is destroyed; a link to a directory it does delete), and heredoc bodies (document text, not commands). On a case-sensitive volume it never fires: the miscased command fails harmlessly on its own.

A miscased parent folder is refused at the same level as a miscased target, but the reason is worded for it. With `Content/sub` on disk, `rm -rf content/sub` and `cd content && rm -rf sub` both get:

```
[case-collision] rm -r acts on a path under the folder 'content', which is spelled 'Content' on disk: this directory is case-insensitive, so both names are the same folder
```

In this text a character that does not show, such as a tab, is written as an escape (`\t`), and a backslash in a name is doubled, so different names give different text.

A `..` after a link is followed the way the system does it: with `link` pointing into another folder, `rm link/../readme.md` deletes the file beside that other folder, so the name is compared there too.

The whole line is judged. A `mkdir` or `touch` that only the `strict` level refuses does not end the check, so `mkdir -p content; rm -rf content` gets the verdict of its `rm`.

### Overwrites

With `README.md` on disk, each of these overwrites or replaces it, and each is refused at `high`, the level of `mv other.md readme.md`:

| Form | Examples |
|------|----------|
| A redirect | `echo x > readme.md`, also `>\|`, `&>`, `2>` |
| A copy, a link or a move | `cp other.md readme.md`, `ln -sf other.md readme.md`, `install`, `ditto`, `rsync`, `scp`, `git mv -f` |
| The same into a folder that has the file | `cp docs/readme.md .`, `mv -t . docs/readme.md` |
| A program that writes to a file you name | `tee`, `truncate`, `shred`, `unlink`, `sponge`, `dd of=`, `sort -o`, `curl -o`, `curl -O`, `wget -O`, `find -fprint` |

`rsync --delete src/ content/` onto a folder `Content` empties it of everything `src` does not have, so it is refused at `critical`, like `rm -r`.

Only the name of the file itself is compared here, not the folders on the way to it. What loses nothing passes: `>>`, `tee -a`, `cp -n`, `ln` without `-f`, `cp README.md readme.md` (one file, so `cp` refuses). So does a write to a name that the line itself has just freed (`rm README.md && cp other.md readme.md`), has just given that spelling (`mv README.md readme.md && echo x > readme.md`), or that is in a folder it has just made (`mkdir sub && cd sub && echo x > readme.md`).

### Lines it does not follow to the end

A few limits keep the time for a line in step with its length. Past one of them the answer is a refusal, never a pass:

- A line that stands for far more text than it holds is refused with a `[too-much-text]` reason at every level, and stays denied with any `HOOK_ASK_*` setting. That is `xargs -I` or `-J` when the items that are used again come to more than 65,536 characters (each further word counts for 32), and a word with more than 1,000 brace lists.
- A line that runs `xargs` may take a fixed amount of work in all: about 1,600 file names of 30 characters in `echo … | xargs rm`, and more for most other commands. Past that it is refused in the same way, with the same reason. Pass fewer names at a time. A line that only has the word in it, in a file name or a text, has no such limit.
- After more changes of folder than it follows, a relative name could be in any of them, so the command is refused at its own level: a delete past 256 folders the line may be in, a write past 64. The same goes for a folder that is not there and has a path of more than 1,024 characters. A full path, or a command of its own, is judged as always.

### Renames in two steps

A case-only rename in two steps passes when every name is in single quotes:

```sh
mv 'README.md' 'tmp.md' && mv 'tmp.md' 'readme.md'
```

It must be the whole command: two plain `mv` calls joined by `&&`, no options, all names in one folder, the first name spelled as it is on disk, and nothing at the temporary name yet. Still refused:

- **The same line without the single quotes.** A shell can rewrite a bare word before `mv` sees it (a zsh global alias does), and history expansion can rewrite a word in double quotes, so the guard cannot know which file moves. The refusal says to quote the names.
- **Any other form,** for example with `;` between the two, with options, or with a further command on the line.

## Configuration

All optional, set via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`. Prefer this over editing the script (plugin updates overwrite installed files). |
| `HOOK_ASK_CRITICAL` | unset (deny) | Literal string `true`: `critical`-level hits prompt for approval instead of denying. |
| `HOOK_ASK_HIGH` | unset (deny) | Literal string `true`: `high`-level hits prompt instead of denying. |
| `HOOK_ASK_STRICT` | unset (deny) | Literal string `true`: `strict`-level hits prompt instead of denying. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

Safety levels are cumulative:

| Level | Blocks |
|-------|--------|
| `critical` | Recursive `rm -r/-rf` (and `find -delete`, `rsync --delete`) onto a case-variant |
| `high` | + non-recursive deletes that really remove something: `rm` of a case-variant FILE, `rm -d`/`rmdir` of a case-variant dir, a case-variant FILE that is overwritten or replaced (`mv`, `cp`, `>` and the other [forms](#overwrites)) |
| `strict` | + `mkdir`/`touch` onto an existing case-variant (usually a no-op, but often a sign the agent has the wrong name in mind) |

Set them in the `env` block of `settings.json`, or export them in your shell profile. Do not add them to the installed plugin's hook command: a plugin update replaces that file. Both places set the variables for every guard that reads them, not only this one, so the example below also makes the other guards strict and turns their strict refusals into prompts.

```json
{
  "env": {
    "HOOK_SAFETY_LEVEL": "strict",
    "HOOK_ASK_STRICT": "true"
  }
}
```

## When the guard fails

From 1.2.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

## Data & privacy

Blocked/asked commands are logged to `~/.claude/hooks-logs/<date>.jsonl` (command, typed vs actual name, session id). It makes no network calls (the script only uses `fs`, `path`, and `os`), so everything stays on your local machine.

## Uninstall

```
/plugin uninstall case-insensitive-guard@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks): production-ready Claude Code hooks, each installable on its own as a plugin.
