# git-safety

> Branch-aware git guardrails plus destructive gh CLI protection: denies the operations that rewrite shared history or close things you didn't mean to close.

A `PreToolUse` hook fires before every `Bash` call and checks the command against a tiered pattern list. On a match it returns `permissionDecision: "deny"` with the pattern id and reason, so Claude sees exactly why the command was refused. Branch-aware rules (`git commit`, `merge`, `rebase`, `reset`, `push` while on a protected branch) resolve the branch at check time in the repository the command reaches (`git branch --show-current` for the session's repository, the `HEAD` file for any other, and git itself for a [commit in another folder](#commit-in-another-folder)); everything else matches on the command text alone. The session's repository is the folder the command runs in, taken from the payload's `cwd` (the hook's own folder only when the payload has none), and `cd` or `-C` in the command resolve from it. A `cwd` whose branch cannot be read (a missing folder, git failing) refuses the branch rules; a folder outside any git repository has no branch to protect. Protected branches are `main` and `master`.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install git-safety@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install git-safety@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add git-safety@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PreToolUse (`Bash`) | sync | Checks the command against the active safety level's patterns; on a match, denies with the pattern id and reason, and appends a log row. Non-matching commands pass through untouched (`{}`). |

Blocked at the default `high` level:

- `git push` naming `main` or `master` as a ref (`origin main`, `HEAD:main`, `+main`, `refs/heads/main`, `heads/main`; any flags; also inside a subshell, as in `(cd repo && git push origin main)`, or right before a redirect). A branch that only contains the word, such as `my-main-feature`, is not blocked. A commit id read from `main` and pushed to another branch is allowed as one exact line; see [Pushing a commit read from main](#pushing-a-commit-read-from-main)
- `git branch -d` / `-D` / `--delete` on `main` or `master`, with any other flags or branch names in the same call (`-d -f main`, `-Dq main`, `-D old main`)
- `git commit`, `git merge`, `git rebase`, `git reset`, `git push`, `git cherry-pick`, `git revert`, `git am`, and a `git pull` that merges or rebases (`--rebase`, `-r`, `--no-ff`, or another branch such as `git pull origin feature`) while the current branch **is** `main` or `master`. A pull of another source includes `git pull origin master` or `origin HEAD` on `main`, and a branch from an expansion. A plain `git pull`, `git pull origin main`, `--ff-only` or `--dry-run` stays allowed, and so do `cherry-pick -n`/`--no-commit`, `revert -n`, `am --show-current-patch`, `rebase --quit`, and `--abort`/`--quit` for `merge`, `cherry-pick`, `revert` and `am`, which write no commit. That is the branch the call reaches: after `git checkout main` or `git switch main` earlier in the same command, and in another repository named by `cd`, `pushd`, `git -C`, `--git-dir` or `--work-tree`. A checkout that only restores files (`git checkout -- file`) keeps the branch, and a `cd` inside `{ }` or an `if` body stays in effect after it. From a session on `main`, a call joined by `&&` to an earlier switch to another branch (`git checkout -b`, `git switch -c`, or an existing local branch) is allowed when nothing else in the line can run git or move `HEAD`. A commit message in a quoted heredoc (`-m "$(cat <<'EOF' ...)"` or `-F - <<'EOF'`) is allowed there too when the line creates the branch; see [Heredoc commit messages](#heredoc-commit-messages). A line that is one commit in a folder on another branch, with the folder in quotes (`git -C '../feature' commit -m x`), is allowed too; see [Commit in another folder](#commit-in-another-folder). `git rebase --abort` is allowed while a rebase of `main` is stopped, because `HEAD` is detached then, and refused when `main` is checked out, because it can return `main` to where the rebase began. `git merge-base`, `git merge-tree` and `git commit-graph` are different commands and are allowed. These three commands, `merge --abort`, `merge --quit` and `rebase --quit` are allowed only when the call is the whole line: `git`, optionally `-C <dir>`, `-P` or `--no-pager`, the command and its arguments, written without quotes, variables, substitutions, pipes or a second command (the redirects `2>&1`, `>/dev/null`, `2>/dev/null` and `>&2` may follow). Inside a longer line, such as `git diff $(git merge-base main HEAD)` or `git merge --abort && git status`, they are refused as before, because the guard does not judge what the rest of the line does with them; run the call on its own
- `gh pr merge`, `gh pr close`, `gh issue close`, `gh release delete`, `gh repo delete`, also with flags such as `-R owner/repo` between the two words

`strict` adds any force-push (`--force`, `-f` alone or clustered as in `-fu`, or a `+` refspec such as `origin +feature`; `--force-with-lease` stays allowed). `critical` applies no git-safety rules at all, deferring entirely to `block-dangerous-commands`.

**Composition with `block-dangerous-commands`:** that hook already blocks force-push (any, and to main/master) and `git reset --hard` on any branch, so at `high` the two don't overlap. Run git-safety at `strict` if you use it on its own.

## How it reads a command

It shares its command reader with [block-dangerous-commands](../block-dangerous-commands#how-it-reads-a-command), so quotes, escapes and variables do not change the verdict. `git 'push' origin main` and `g=git; $g push origin main` are refused, and so is `git "push" origin HEAD` while on main. Global options before the subcommand do not hide it either, including values with quotes or escapes inside the word: `git -c user.name="Ada Lovelace" commit`, `git -C my\ repo commit` and `git --attr-source HEAD commit` are read as commits. Quoted commit messages, PR bodies and heredoc text that only mention a command are not matched, so `git commit -m "run gh pr merge after review"` is allowed on a feature branch.

Shells do not agree on where the text of a heredoc ends, so a line with one is also judged [as each shell reads it](../block-dangerous-commands#how-it-reads-a-command). In `git commit -m "$(cat <<'EOF' ...)"`, bash 3.2 (`/bin/bash` on a Mac) can take a `)` in the message for the end of the substitution and run what follows it, so a `git push origin main` in that place is refused. `git commit -F - <<'EOF'` carries any message.

The quoted text given to a search is not matched: `rg 'gh pr merge' .github`, `grep -rn "git commit" docs | head` and `git log --grep="git reset"` are allowed, on `main` too. This holds for `grep`, `egrep`, `fgrep`, `rg`, `git grep`, and for `--grep=<text>`, `-S<text>` and `-G<text>` of `git log`, `git show` and `git diff` with the text in the same word, on a line where nothing can run the text: every word is typed out, the options start no program, and only commands that read stand beside the search. `grep "$(gh pr merge 12)" f`, `grep -h 'gh pr merge 12' f | sh` and `rg --pre sh 'gh pr merge' .` are refused as before, and so is `git log --grep "git reset"`, with the text in a word of its own. [block-dangerous-commands](../block-dangerous-commands#how-it-reads-a-command) has the full list.

### Heredoc commit messages

On `main`, this line is allowed, and so is the same line with `git commit -F - <<'EOF'`:

```sh
git checkout -b new && git add -A && git commit -m "$(cat <<'EOF'
Add a thing
EOF
)"
```

- The branch is new and typed out: `git checkout -b <name>`, `git switch -c <name>` or `git switch --create <name>`, with an optional start point.
- Every command is joined by `&&` and written in plain words: `cd <dir>` as the first, `git add`, `git status`, `git log`, the switch, and one commit after it.
- The delimiter is quoted (`'EOF'` or `"EOF"`), and the substitution runs `cat` and nothing else.
- With `cat`, the message is at most 4000 characters: letters, digits, spaces, line breaks and `. , : ; / _ + = @ # % & * ? ! [ ] < > -`, without `<<`. The delimiter is `EOF`, `EOT`, `EOM`, `END`, `MSG` or `COMMIT_MSG`. Shells do not agree on how to read other text there, so a message with a quote, a parenthesis or a backtick, for example, is refused, and the refusal says how to use the other form.
- `git commit -F - <<'EOF'` takes any text without control characters.
- In both forms, no line of the message may start with the delimiter. Leading whitespace is ignored, so an indented `EOF` counts too.

Any other line with a heredoc commit is refused on `main`, including one with a `git push` after the commit. Create the branch in one call, then commit in the next.

### Commit in another folder

From a session on `main`, a commit that git runs in a linked worktree or another repository is judged by the branch it lands on. On a feature branch there, this is allowed:

```sh
git -C '../feature' commit -m "Add a thing"
```

- The folder is in one pair of quotes, single or double. The same line without them, `git -C ../feature commit -m x`, stays refused, because the shell can rewrite an unquoted word before git sees it.
- The line is exactly `git -C '<folder>' commit ...`. No other command, option before `commit`, variable, substitution, unquoted glob or `~`, line break, or redirect other than `2>&1`, `>&2` and those to `/dev/null`. On Codex the folder is a full path, because Codex reports the folder of the session and a command can run in another one.
- The folder is written in printable ASCII, and so is the session's folder when the folder is relative to it. Any other character keeps the refusal, such as the `é` in `'../café'`: git has to be asked about the folder exactly as typed, and the guard vouches for that only with plain ASCII names.
- On Windows a full path starts with a drive letter and a separator (`C:/work`, `C:\work`) or with a network share (`\\server\share\work`). `\work`, `/work`, `/c/work` and `C:work` stay refused, also outside Codex, and so does a folder with a name that ends in a dot or a space, a backslash at the end, or characters other than ASCII letters, digits, spaces and `_ . + -`. These rules were checked with Node's Windows path rules, not on a Windows machine.
- For this one form the guard starts git once in the folder the command names: `git -C <folder> symbolic-ref --quiet HEAD`, which only reads, with a limit of 3 seconds. It uses the first `git` in an absolute entry of `PATH`, with links in the entry followed on disk.
- The refusal stays when git gives no branch or no answer in time: a folder that is missing or not a repository, a detached `HEAD`, a repository git refuses to read. It also stays for a branch such as `feature/main` or `Main`, whose name ends in `main` or `master` but is not exactly that.

These stay refused from a session on `main`:

- `cd ../feature && git commit ...`, because where a `cd` leads depends on `CDPATH`, links and the shell. Use `git -C '../feature' commit ...`.
- A push in another folder, because where a push lands depends on configuration the guard does not work out.
- Every other subcommand (`merge`, `rebase`, `reset` and so on), and a longer line, such as `git -C '../feature' add -A && git -C '../feature' commit -m x`. Run the calls one at a time.

### Pushing a commit read from main

This line is allowed on a feature branch, although the first command names `main`:

```sh
S=$(git rev-parse main) && git push origin ${S}:refs/heads/rel
```

- The two commands are the whole line, joined by `&&`. With `;` or a line break it is refused: a failed lookup can leave the source empty, and a push with an empty source deletes the branch. An option on the push, a redirect, a pipe or a third command keeps the refusal too.
- The first is `git rev-parse` with one name and nothing else: `main`, `heads/main`, `refs/heads/main`, or the same three for `master`. When it succeeds it prints something, so the source is not empty. That need not be a commit id: where no branch or tag is called `main` but a file is, it prints `main`, and the push then fails because git finds no such ref. `git log main --format=%h -1` stays refused, because it can succeed and print nothing. Other commands with the plain name stay refused as well, such as `git branch --list main`.
- The variable is a single letter or has a name that ends in `sha`, `commit`, `hash`, `rev`, `oid`, `tip`, `head`, `base` or `ref`, such as `MAIN_SHA`. Names that start with `GIT` stay refused.
- The branch is typed out after `refs/heads/`, and no part of it is `main` or `master`.

Write `${S}:refs/...` with the braces in zsh. Without them zsh reads the `:r` as a modifier, and git refuses the ref it gets.

### What it does not catch

- A loop variable: `for g in git; do $g push origin main; done`.

[tests/shell-rewrites.test.js](../../tests/shell-rewrites.test.js) lists these with the rest of the record and fails when one starts being caught.

## Configuration

Optional, set via environment variable:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

| Level | What's blocked |
|-------|----------------|
| `critical` | Nothing from this hook (defer entirely to `block-dangerous-commands`) |
| `high` | Branch-aware guardrails, protected-branch deletion, pushes to main/master by name, destructive gh CLI operations |
| `strict` | All of `high` plus any force-push, so the hook is self-sufficient standalone |

The `SAFETY_LEVEL` constant in the script still exists, but prefer the env var: plugin updates overwrite installed files, so edits don't survive. This hook always denies; it has no ask mode.

## When the guard fails

From 1.2.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

A line that expands to far more text than it holds, such as `a=$a$a` many times over, is refused with a `[too-much-text]` reason at every level. That is a decision of the guard and not a failed check, so neither ask mode nor `HOOK_FAIL_OPEN` changes it. Split such a line up.

## Data & privacy

Blocked commands are logged (with timestamp, pattern id, session id, cwd, and permission mode) to `~/.claude/hooks-logs/<date>.jsonl`. It runs `git branch --show-current`, locally, in the folder the command runs in. For another repository the command names it runs nothing and reads that repository's `HEAD` and ref files, with one exception: from a session on `main`, for a line that is one [commit in another folder](#commit-in-another-folder), it starts `git -C <folder> symbolic-ref --quiet HEAD` once, which only reads, with a limit of 3 seconds. It makes no network calls.

## Uninstall

```
/plugin uninstall git-safety@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
