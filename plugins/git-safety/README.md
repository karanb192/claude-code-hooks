# git-safety

> Branch-aware git guardrails plus destructive gh CLI protection: denies the operations that rewrite shared history or close things you didn't mean to close.

A `PreToolUse` hook fires before every `Bash` call and checks the command against a tiered pattern list. On a match it returns `permissionDecision: "deny"` with the pattern id and reason, so Claude sees exactly why the command was refused. Branch-aware rules (`git commit`, `merge`, `rebase`, `reset`, `push` while on a protected branch) resolve the branch at check time in the repository the command reaches (`git branch --show-current` for the session's repository, the `HEAD` file for any other); everything else matches on the command text alone. The session's repository is the folder the command runs in, taken from the payload's `cwd` (the hook's own folder only when the payload has none), and `cd` or `-C` in the command resolve from it. A `cwd` whose branch cannot be read (a missing folder, git failing) refuses the branch rules; a folder outside any git repository has no branch to protect. Protected branches are `main` and `master`.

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

- `git push` naming `main` or `master` as a ref (`origin main`, `HEAD:main`, `+main`, `refs/heads/main`, `heads/main`; any flags; also inside a subshell, as in `(cd repo && git push origin main)`, or right before a redirect). A branch that only contains the word, such as `my-main-feature`, is not blocked
- `git branch -d` / `-D` / `--delete` on `main` or `master`, with any other flags or branch names in the same call (`-d -f main`, `-Dq main`, `-D old main`)
- `git commit`, `git merge`, `git rebase`, `git reset`, `git push`, `git cherry-pick`, `git revert`, `git am`, and a `git pull` that merges or rebases (`--rebase`, `-r`, `--no-ff`, or another branch such as `git pull origin feature`) while the current branch **is** `main` or `master`. A pull of another source includes `git pull origin master` or `origin HEAD` on `main`, and a branch from an expansion. A plain `git pull`, `git pull origin main`, `--ff-only` or `--dry-run` stays allowed, and so do `cherry-pick -n`/`--no-commit`, `revert -n`, `--abort`/`--quit` and `am --show-current-patch`, which write no commit. That is the branch the call reaches: after `git checkout main` or `git switch main` earlier in the same command, and in another repository named by `cd`, `pushd`, `git -C`, `--git-dir` or `--work-tree`. A checkout that only restores files (`git checkout -- file`) keeps the branch, and a `cd` inside `{ }` or an `if` body stays in effect after it. From a session on `main`, a call joined by `&&` to an earlier switch to another branch (`git checkout -b`, `git switch -c`, or an existing local branch) is allowed when nothing else in the line can run git or move `HEAD`
- `gh pr merge`, `gh pr close`, `gh issue close`, `gh release delete`, `gh repo delete`, also with flags such as `-R owner/repo` between the two words

`strict` adds any force-push (`--force`, `-f` alone or clustered as in `-fu`, or a `+` refspec such as `origin +feature`; `--force-with-lease` stays allowed). `critical` applies no git-safety rules at all, deferring entirely to `block-dangerous-commands`.

From a session on `main`, a call that runs in another folder is allowed when that folder's repository has a branch other than `main` or `master` checked out: `git -C <folder> push`, or `cd <folder> && git commit` with `cd` or `pushd` joined to the call by `&&`. It stays refused when the folder or its branch is not certain:

- a `;`, a new line, `||` or a pipe between the `cd` and the call, since the `cd` may have failed
- a folder that does not exist yet, that comes from a variable, `~` or a wildcard, or that `cd` names without `/`, `./` or `../` in front (`CDPATH` can send it elsewhere)
- a detached `HEAD`, refs stored as a reftable or outside the repository, a branch that is a symbolic ref or a link, or a rebase that was stopped before a checkout, since `git rebase --abort` goes back to the branch it began on
- `--git-dir`, `--work-tree`, or `GIT_DIR` in the environment
- a loop in the line, or something that can move `HEAD`, write to any file or set a variable such as `HOME`: `git stash branch`, `git log --output`, `uniq`, `printf`, `${HOME:=x}`, or a checkout or switch, unless the call follows a switch as described above
- a push that can reach `main` without naming it: `--all`, `--mirror`, `:`, a wildcard, a variable, or a name other than the branch checked out there (`git push origin x:x` is allowed)
- a pull or fetch that names the branch it writes to (`topic:main`), and `git rebase --update-refs`
- a push, pull, fetch or rebase that a setting can send to another branch: a mirror remote, a `push` or `fetch` mapping of a remote to branches, `push.default` `matching` or `upstream`, `push.pushOption`, `push.recurseSubmodules`, `rebase.updateRefs` or `submodule.recurse`. All four stay refused in a repository whose own config includes another file, since the line can change that file, and a pull or fetch in one with an initialized submodule, which has settings of its own

**Composition with `block-dangerous-commands`:** that hook already blocks force-push (any, and to main/master) and `git reset --hard` on any branch, so at `high` the two don't overlap. Run git-safety at `strict` if you use it on its own.

## How it reads a command

It shares its command reader with [block-dangerous-commands](../block-dangerous-commands#how-it-reads-a-command), so quotes, escapes and variables do not change the verdict. `git 'push' origin main` and `g=git; $g push origin main` are refused, and so is `git "push" origin HEAD` while on main. Global options before the subcommand do not hide it either, including values with quotes or escapes inside the word: `git -c user.name="Ada Lovelace" commit`, `git -C my\ repo commit` and `git --attr-source HEAD commit` are read as commits. Quoted commit messages, PR bodies and heredoc text that only mention a command are not matched, so `git commit -m "run gh pr merge after review"` is allowed on a feature branch.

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

## Data & privacy

Blocked commands are logged (with timestamp, pattern id, session id, cwd, and permission mode) to `~/.claude/hooks-logs/<date>.jsonl`. It runs `git branch --show-current`, locally, in the folder the command runs in. For another repository the command names it reads `HEAD` and the ref files itself. When a session on `main` pushes, pulls, fetches or rebases there, it also lists the settings of that repository with `git config --list`, which runs none of the programs they name; nothing of that list is logged. It makes no network calls.

## Uninstall

```
/plugin uninstall git-safety@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
