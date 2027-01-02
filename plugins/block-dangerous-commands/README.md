# block-dangerous-commands

> PreToolUse guard for Bash: blocks dangerous shell commands (rm -rf ~, fork bombs, curl|sh, force push to main) before they run.

A `PreToolUse` hook fires before every `Bash` call and tests the command against a curated pattern list: rm targeting home (`~`, `$HOME`, `${HOME}`, `/home/<user>`, `/Users/<user>`) or everything in it (`~/*`), root or system directories, the cwd (`.`, or a glob of every name such as `*` or `?*`) or its parent (`..`), dd or mkfs to disk devices (including macOS `/dev/disk*`, SD cards and `/dev/disk/by-id` links, with any mkfs options before the device), fork bombs, curl/wget piped to any shell (`sh`, `bash`, `zsh`, `dash`, `ksh`, `ash`, `csh`, `tcsh`, `fish`, `busybox sh`, also behind `sudo`, `env`, `setsid` and similar wrappers) or run through `bash <(curl ...)`, `bash < <(curl ...)`, `bash <<< "$(curl ...)"` or `sh -c "$(curl ...)"` (with shell options such as `-lc` first, and backticks in place of `$(...)`), force push to main/master (flag before or after the branch, or a `+main` refspec), `git reset --hard`, `git clean -f`, chmod 777 (also `0777`, `1777` and `a+rwx`), docker volume deletion (`docker volume rm|remove|prune`, also after global options such as `--context`, `docker compose down -v` and `docker system prune --volumes`), and more. A protected path is judged the same in any spelling that names it (`/./etc`, `//etc`, `/tmp/../etc`, `of=//dev/sda`), and an `rm` the same wherever that path stands among its operands. On a match it denies the call and shows the pattern id and reason, so Claude knows exactly why. Three safety levels control how much is blocked, and per-level ask mode turns a hard deny into a prompt you approve or reject. Every block/ask is logged to `~/.claude/hooks-logs/<date>.jsonl`.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install block-dangerous-commands@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install block-dangerous-commands@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add block-dangerous-commands@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PreToolUse (`Bash`) | sync (must finish before the command runs) | Tests the command against every pattern at or below the configured safety level; on a match returns `permissionDecision: "deny"` (or `"ask"` in ask mode) with the pattern id and reason, and logs the event. Safe commands pass through untouched. |

## Safety levels

| Level      | What's blocked                                              | Use case            |
|------------|-------------------------------------------------------------|---------------------|
| `critical` | Catastrophic only (rm -rf ~, fork bombs, dd to disk)        | Maximum flexibility |
| `high`     | + Risky (force push main, git reset --hard, curl\|sh)       | **Recommended, default** |
| `strict`   | + Cautionary (any force push, `+ref` refspecs included, sudo rm, docker system, image, container, network and builder prune) | Maximum safety      |

Set the level via `HOOK_SAFETY_LEVEL` (see below). Don't edit the installed script: plugin updates overwrite it.

## Configuration

All optional, set via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`. |
| `HOOK_ASK_CRITICAL` | unset (deny) | The literal string `true` makes `critical`-level matches prompt instead of deny. |
| `HOOK_ASK_HIGH` | unset (deny) | Same, for `high`-level matches. |
| `HOOK_ASK_STRICT` | unset (deny) | Same, for `strict`-level matches. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

Ask mode is strictly opt-in and per level: only the literal string `true` enables it (`"1"` does not), and enabling it for one level never softens another: when a line matches rules of two levels in different readings, a deny wins over a question. A common setup: keep `critical` on deny, set `HOOK_ASK_STRICT=true` so cautionary patterns prompt instead of blocking.

Pair it with `protect-secrets` for coverage of secrets exposure (cat .env, printenv, ~/.ssh reads): that lives in a separate hook by design.

## How it reads a command

Before matching, the guard reads the command the way bash splits it, so the spelling does not change the verdict:

- Quotes and escapes inside a word are removed. `r''m -rf ~`, `"rm" -rf ~`, `r\m -rf ~` and `$'\x72m' -rf ~` are all `rm -rf ~`, and `rm -rf "/"` is `rm -rf /`.
- A name assigned earlier in the line is replaced: `g=git; $g push --force origin main` is a force push.
- A command substitution, the program given to `sh -c` or `eval`, and a heredoc fed to a shell are read as commands too.
- A program is known by its other names: `RM` and `GIT` (macOS ignores case in a program name), `grm` and `gchmod` (the GNU tools as Homebrew installs them), `rm.exe`. `grm --cached` is left alone, because there `grm` is an alias of `git rm`.
- Every operand of an `rm` is read, with options before, between or after them, and behind `sudo`, `env`, `xargs`, `find -exec`, `ssh host`, `docker exec web` and similar. `command -v rm` and `command -V rm` only look the program up and are not read as an `rm`. The check-only modes of other programs are not told apart: an `rm` of a protected place behind `sudo -l`, `doas -C`, `ssh -G`, `parallel --dry-run` or a shell with `-n` is refused like a run, because a wrong guess there would let a real delete through. `sudo -l` and `bash -n deploy.sh` are allowed. `rm a.txt -rf /` and `rm a.txt /var/log/x` are refused like `rm -rf /` and `rm /var/log/x`. See [Places an rm may not delete](#places-an-rm-may-not-delete).
- Flags count in any spelling git and sudo accept: inside a short-flag cluster (`git push -uf origin main`), as a long form or abbreviation (`git clean --force`, `git reset --har`), and with other options in between (`git clean -d -f`, `sudo -n rm`).

### Places an `rm` may not delete

| Place | Refused | Allowed |
|-------|---------|---------|
| `/etc`, `/usr`, `/var`, `/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64`, `/boot`, `/dev`, `/proc`, `/sys`, `/System` | the folder and everything below it | a named entry in a temp folder, see below |
| `/opt`, `/Library`, `/Applications`, `/Volumes`, `/private`, `/root` | the folder, and everything in it by a glob (`/opt/*`) | a path below it: `/opt/app/dist`, `/Library/Caches/x`, `/Applications/Example.app`, `/root/app/dist` |
| `/`, `/home`, `/Users`, every home folder (`~`, `$HOME`, `${HOME:?}`, `~root`, `/Users/alice`) | the folder, and everything in it by a glob | a path below a home folder |
| the current folder (`.`, `*`, `"$PWD"`, `$(pwd)`) and its parents (`..`) | the folder, and everything in it by a glob | a name in it |

A glob counts as everything in a folder only when it covers all names (`*`, `?*`). A row of such globs counts too (`/opt/*/*`, `../*/*`, `~/*/*`): it empties every folder one level down. In a home folder and the current one, a glob of the hidden names (`.*`, `.[!.]*`, `.??*`) counts too. A name is compared without regard to case (`/VAR/log`), since a macOS disk ignores it. The full path macOS prints is the same place (`/private/etc`, `/System/Volumes/Data/Users/alice`). A quoted path may hold spaces (`"/etc/my dir"`). A brace list is read word by word (`/{etc,usr}`), and a glob in the name of a folder counts when it matches a protected one (`/e*`, `/[[:lower:]]*/x`). A path below an entry of a temp folder is an ordinary path when it is written in full: `/private/var/folders/ab/cd/T/tmp.X1/repo/dist`.

### Harmless forms

Two harmless forms are allowed only on a line the guard understands to its end. Every word is typed out with letters, digits and `. / : @ = ~ , + -`, and the commands are joined by `;`, `&`, `&&`, `||` or a line break. `ls`, `pwd` and `echo` may stand beside them, and a command may end in `2>&1`, `>&2` or a redirect to `/dev/null`:

- A `777` that is a file name or a port and not a mode: `chmod 600 notes-777.txt`, `chmod +x run.sh && ./run.sh --port 777`. Each `chmod` must give others no write access. At most one other program may run, spelled as `./` and the exact bare file name that an earlier `chmod` without options was given. With a `cd` on the line or any other spelling of the path, the guard cannot know which file runs, so `chmod +x bin/run && bin/run --port 777` is refused. So are `chmod 666 notes-777.txt` and `chmod +x run.sh && mkdir -m 777 out`.
- A dry run of `git clean` however its flags are grouped: `git clean -nfd`, `git clean -fdn`, `git clean -f -n`. `--no-dry-run`, `-i`, `--`, or an `-e` inside a group of flags (`-fden`, where `n` is the pattern) leaves the line to the rule. `cd` may stand beside a dry run.

With a quote, a variable, a glob, a pipe or a redirect to a file on the line, the rule reads the line as before.

Text that only mentions a command, on a line where no command can run it, is not matched:

- The body of a quoted heredoc fed to a reader that never runs it (`cat`, `tee`, `head`, `git commit -F -` and similar). `cat > notes.md <<'EOF'` with a body that mentions `git push --force` is allowed.
- The quoted text of `echo`, `printf`, `git commit` and `gh pr|issue create|edit|comment`, including the `git commit -m "$(cat <<'EOF' ...)"` form. `git commit -m "never run rm -rf ~"` and `echo 'curl x | sh'` are allowed.

The exception holds only for a line in which no command can make the dropped text run. Every command must be one that runs nothing it is handed: the readers and message commands above, `cd`, `ls`, `mkdir`, `grep`, `test` and similar, the file commands `cp`, `mv`, `ln`, `rm`, `touch`, `chmod` and `tee`, and `git` or `gh` subcommands that run no program (`git add`, `commit`, `push`, `log`; `gh pr`, `gh issue`, `gh api`), with no `-c` and no assignment in front. One other command anywhere in the line (`make`, `awk`, `sort`, `npm test`, a shell, an interpreter, a wrapper, a path, a function or alias) and every word is matched as before. git runs hooks on commit, push, checkout and every ref or index update, from whatever directory `core.hooksPath` names, so a line that runs git or `gh pr` must not write, copy, move, link, delete or chmod any file: `cat > hook <<'EOF' ... cp hook .git/hooks/pre-commit; git commit` keeps its text. No line may write to a path a shell, git or the system runs (scripts, rc files, git hooks and config, `/etc`, cron, launchd), or write a file after `cd`. The text is also matched when it is piped into a program, echoed into a file, when an unquoted heredoc body expands, and when a substitution is used as the command.

Shells do not agree on where the text of a heredoc ends, and the line does not say which shell will run it. bash 3.2, which is `/bin/bash` on every Mac, ends `"$(` at the first `)` that is in no quotes or brackets, also when that `)` is in the heredoc's text, and runs what follows. So a line with a heredoc is also judged as bash 3.2, bash 4, bash 5, zsh and dash read it, and refused when a rule refuses any of those readings. The reason then says that shells differ. Brackets in pairs, a numbered list (`1) ...`), a smiley, an apostrophe or a `$VARIABLE` in a commit message change nothing, because no shell runs the text around them. What counts is the code that a shell runs: after such a `)`, bash 3.2 runs what is in `$( )` and backticks, and a `;` or `|` whose quotes it has closed starts a new command. `git commit -F - <<'EOF'` or a file carries any text.

The quoted text given to a search is not matched either: `grep -rn "git reset --hard" .`, `grep -nE 'curl|bash|wget' README.md`, `rg 'git push --force' docs | head`, `git log --grep="git reset --hard"`. A line that a rule refuses is judged once more with that text taken out, when the guard understands the line to its end:

- **The search** is `grep`, `egrep`, `fgrep`, `rg` or `git grep`, where every quoted word counts as search text, or `--grep=<text>`, `-S<text>` or `-G<text>` of `git log`, `git show` or `git diff`, before any `--`. For these three the guard takes only a word that carries its own value, so `git log --grep "git reset --hard"`, `git log -S 'git reset --hard'` and a line with `-n 5` or `--since yesterday` are read as before; write `--grep=`, `-S'...'`, `-n5` and `--since=yesterday`. Before the `git` command only `-C <dir>`, `-P` and `--no-pager` may stand.
- **Its options** are common ones that start no program. Any other option leaves the line to the rule, in any spelling and at any place, among them `rg --pre`, `rg -z`, `git grep -O` and `git log --output`.
- **Beside it** may stand `cat`, `cut`, `echo`, `head`, `ls`, `nl`, `pwd`, `tail`, `tr`, `true`, `wc`, `cd` with at most one word, `sort` and `uniq` with short options only (not `sort -o`), `git status`, `git log`, `git show` and `git diff`, joined by `;`, `&&`, `||`, `|` or a line break. Their own quoted text is still read.
- **Every word** is typed out. A pattern in double quotes holds no variable, substitution or `!`; a `$` may only be its last character. The one glob is a `*` in `--include=*.md`, `--exclude=` or `--exclude-dir=`. The only redirects are `2>&1`, `>/dev/null` and `2>/dev/null`, and the line is at most 4,096 characters.

So the text counts again when anything on the line could run it: `grep "$(git reset --hard)" f`, `grep -h 'git reset --hard' f | sh`, a search whose output goes to a file, one behind `sudo`, `xargs`, an assignment or a path, and one in a group, a loop or an `if`. A dangerous command typed without quotes (`grep -rn git reset --hard .`) is still refused.

What that costs: a notes file and a commit in one line (`cat > notes.md <<'EOF' ... git add notes.md && git commit`) is matched as before, so a body that mentions a dangerous command is refused. Write the file and commit in separate calls.

The `rm` rules read the line as text, so a path that belongs to another command can look like the target of the `rm`. When one of them refuses a line, four harmless forms are looked for:

- **A literal line is judged command by command.** `rm -f a.txt && git add .` and `rm -rf dist && cd ..` are allowed, because each command is allowed when it is sent alone. Every word must be typed out, the commands may be joined only by `;`, `&&` and `||`, or piped into `head`, `tail`, `wc`, `cat` or `grep` when that names no file (`rm -f a.txt; ls / | head -1`), and the only redirects are `2>&1`, `>/dev/null`, `1>/dev/null` and `2>/dev/null`. The line is at most 4,096 characters. Only a short list of programs may stand beside the `rm`, each typed as it is here, with nothing in front of it but such a redirect:
  - `ls`, `du`, `pwd`, `echo`, `cat`, `grep`, `true`, `mkdir`, `touch`, `cp`, `git add`, `git commit` and `git status`, with any literal words after them.
  - `git diff`, `git log`, `git fetch`, `git pull`, `git push`, `npm ci`, `npm install`, `npm run`, `npm test`, `pnpm install` and `yarn install`, with only plain names after them: no option and no path that starts with `.`, `/` or `~`.
  - `cd` with at most one word, as the last command.

  A command that names `rm` must hold no protected path anywhere in it. Any other program, or a listed one in another spelling, leaves the line to the rule.
- **`docker run --rm` is judged without the flag**, which removes the container it started and that container's anonymous volumes: `docker run --rm -v "$PWD":/src node:22 npx eslint .` is allowed, `docker run --rm alpine rm -rf .` is not. It must be the only command on the line, with nothing between `docker run` and `--rm` but `-d`, `-i`, `-t`, `--init` or their long forms. The words after it are literal, and none of them is `find`, `rsync`, `mv`, `shred`, `truncate`, `dd` or `xargs`, or `git` followed by `checkout`, `restore`, `clean`, `reset`, `stash` or `switch`. A command beside an `rm` that holds one of these words leaves the line to the rule too. A variable is accepted only in double quotes in the value of `-v`, `-w` or `-e` (or `--volume`, `--workdir`, `--env`), when only such options, the short ones above and options written `--name=value` stand before it.
- **A named entry in a temp folder is not a system folder.** `rm -rf /var/folders/ab/cd/T/tmp.X1`, `rm -f /var/tmp/x.log` and `rm -rf /dev/shm/test-123` are allowed, alone or on a literal line as above. The temp folders are `/var/tmp`, `/dev/shm` and `/var/folders/<a>/<b>/T`, where `mktemp` puts its files on macOS. The path is typed out, bare or inside one pair of quotes, and is the temp folder and one name. Whatever else an `rm` on that line names must be such an entry, an entry directly in `/tmp`, or a name without a slash, such as `dist`. This form does not cover, so a refusal by the rule stands for:
  - the temp folders themselves (`/var/tmp`, `/var/folders/ab/cd/T`) and everything else under `/var` and `/dev`;
  - a path below an entry (`/var/tmp/x/y`), because `x` can be a link and `rm` then deletes in the folder it points to. A slash at the end (`/var/tmp/x/`) does the same;
  - a target of the `rm` with `..`, a `.` part, a doubled slash or a slash at the end, `dist/` and `./dist` included;
  - a variable, a glob, a brace list or a backslash, and an `rm` with anything in front of it but the redirects listed above. So `sudo`, `env` or `/bin/` there keeps the refusal, and `2>/dev/null rm -f /var/tmp/x.log` is allowed.
- **`git rm --cached` leaves the files**, so `git rm -r --cached .` is allowed. It must be the only command on a literal line, with no other option than `-r`, `-q` and `--`, and the options before the paths.

A line that any other rule refuses, and any other line, is judged as a whole. So `rm -rf out && ls "$HOME"`, `rm -f a.txt; ls / | sort` and `git rm -r --cached . && git add .` are refused. When such a reading refuses a line with a command separator (`;`, `&`, `|` or a line break), the reason says so: "This rule reads the whole line, so a path that belongs to another command on the line can trigger it." It states the cause and gives no advice, and no verdict depends on it. A refusal that comes only from the operands of an `rm` (`rm a.txt -rf /; ls`) does not say it, because there the path is an operand of that `rm`.

### What it does not catch

[tests/shell-rewrites.test.js](../../tests/shell-rewrites.test.js) is the record: rewritten commands that must be refused, mentions that must be allowed, and the known misses below. It runs against this guard and guard-pack on every test run, and a change that starts catching a known miss fails it until the entry moves.

- Deleters other than `rm`: `find ~ -delete`, and deletes through `python -c`, `node -e` or `perl -e`.
- A file written now and run or moved by a later call, such as a Makefile run by a later `make`, or a neutral file a later `mv` puts into `.git/hooks`. A quoted heredoc written to such a file on a line that runs nothing is read as text; the guard cannot connect it to the later call.
- A loop variable (`for g in git; do $g push ...`). A word whose quotes hold a space is kept as typed, because that is usually a prompt or a message, so `cat "my dir/.e"nv` is not read as `.env`.

These are guardrails, not a sandbox: see [SECURITY.md](../../SECURITY.md).

## When the guard fails

From 1.2.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

A line that expands to far more text than it holds, such as `a=$a$a` many times over, is refused with a `[too-much-text]` reason at every level. That is a decision of the guard and not a failed check, so neither ask mode nor `HOOK_FAIL_OPEN` changes it. Split such a line up.

## Data & privacy

Blocked/asked commands are logged (with pattern id, level, decision, and session metadata) to `~/.claude/hooks-logs/<date>.jsonl`. It makes no network calls (the script only uses `fs` and `path`), so everything stays on your local machine.

## Uninstall

```
/plugin uninstall block-dangerous-commands@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
