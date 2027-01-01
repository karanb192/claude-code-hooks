# config-guard

> Blocks writes to the configuration files that register guardrails, including the hook scripts and the installed Claude Code and Codex plugins.

A `PreToolUse` hook fires before every `Bash`, `Edit`, `MultiEdit`, and `Write` call and denies any mutation of the files that wire your guardrails: settings files that register hooks and permissions, the hook scripts themselves, `hooks.json` manifests, the installed plugin code under `~/.claude/plugins/`, `.mcp.json` and `~/.claude.json`, plugin config, and the subagent spawn cap's ledger. Reads always pass (agents legitimately read settings); only writes, in-place edits, moves, copies onto, symlink swaps, and deletes are stopped, plus the `claude config set`, `claude mcp add`, and `claude plugin install` CLI forms (with their `plugins`, `i`, `remove` and `rm` aliases and any global options before the subcommand) that rewrite agent config without naming a settings path. Creating a protected file that does not exist yet also counts as mutation: that was the CVE-2026-25725 persistence vector, and the Aug 2026 CHAINDROP npm worm hid its payload in `.claude/settings.json` the same way. Edit/MultiEdit/Write paths are resolved through symlinks before checking, so a write through `ln -s ~/.claude /tmp/x` is still caught.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install config-guard@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install config-guard@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add config-guard@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Event | Matcher | What happens |
|-------|---------|--------------|
| PreToolUse | `Bash\|Edit\|MultiEdit\|Write` | Checks the target path (Edit/MultiEdit/Write) or command string (Bash) against the protected set for the active safety level; returns `permissionDecision: "deny"` (or `"ask"` in ask mode) with the pattern id and reason, `{}` otherwise. |

Three safety levels, each including the previous. Native file paths are normalized and resolved; shell paths use text matching with the limits below.

| Level | Protects |
|-------|----------|
| `critical` | The enforcement chain: `.claude/settings.json`, `.claude/settings.local.json`, `managed-settings.json`, anything under `.claude/hooks/`, any script that the user, project or managed settings register as a hook command (wherever it lives), `hooks.json` manifests, installed Claude Code plugins under `~/.claude/plugins/` (the plugin cache, marketplace clones, `installed_plugins.json`, `known_marketplaces.json`) or under a custom `CLAUDE_CONFIG_DIR`, the spawn cap ledger under `~/.claude/subagent-spawn-cap/`, `.codex/config.toml`, `.codex/plugins/` and the corresponding paths under a custom `CODEX_HOME`. Deleting or moving the Claude config dir (`~/.claude`, `$HOME/.claude`, `$CLAUDE_CONFIG_DIR`) or the Codex home itself also counts. |
| `high` (default) | Plus the config supply chain: `.mcp.json`, `~/.claude.json` (where `claude mcp add` writes user and local MCP servers), `.claude-plugin/`, `.codex-plugin/`, Claude config/mcp/plugin write commands, and `codex plugin add\|remove`, `codex plugin marketplace add\|remove\|upgrade`, `codex mcp add\|remove`, `codex features enable\|disable`. List/get forms stay allowed. |
| `strict` | Plus instruction files that steer the agent: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md`, `.claude/rules/`, `.claude/agents/`, `.claude/commands/`. |

## Configuration

All optional, set via environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`. Env-only on purpose: plugin updates overwrite installed files, so never edit the script. |
| `CONFIG_GUARD_ALLOW` | unset | Escape hatch for an intentional, human-approved config change: the literal string `true` lets every call through (anything else still denies). Set it for the one launch that needs it, in front of the command that starts Claude Code or Codex, and it lasts until that session ends. Do not `export` it: an exported value stays in that shell, and every later session started from it runs without this guard. The guard gets its environment from there, before a command runs, so setting the variable inside the refused command changes nothing. |
| `HOOK_ASK_CRITICAL` | unset | `true` prompts the user instead of denying for `critical`-level matches. |
| `HOOK_ASK_HIGH` | unset | `true` prompts instead of denying for `high`-level matches. |
| `HOOK_ASK_STRICT` | unset | `true` prompts instead of denying for `strict`-level matches. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

Ask mode is strictly per level and opt-in: everything defaults to deny. Codex hooks cannot ask, so on Codex a match in ask mode is still blocked, and the reason says so.

## Installing and updating plugins

The guard sees only the agent's own tool calls. Installing, updating or removing a plugin yourself, through `/plugin` or `claude plugin ...` in your own terminal, is untouched. Reads of the installed plugin files (`Read`, `cat`, `grep`, `ls`, `diff`, running a hook script with `node`) always pass. When the agent itself should change something there, set `CONFIG_GUARD_ALLOW=true` for that session or use ask mode.

## Known limits

Deliberately not a full shell parser: a mutation verb and a protected path in the same Bash command block it even if the verb technically targets another argument. That includes copying a protected file out (`cp ~/.claude/plugins/.../x.js /tmp/`) and an unrelated delete chained after a listing (`ls ~/.claude && rm /tmp/x`).

The path ends where the shell ends it. `rm -rf .claude/hooks; ls`, `rm -rf .claude/hooks&&ls`, `(rm -rf .claude/hooks)` and `rm -rf .claude/hooks>/dev/null` get the verdict of `rm -rf .claude/hooks`, and so does every other protected path. An expansion that can leave the name unchanged does not hide it (`.claude/hooks*`, `.claude/hooks$X`, `.claude/hooks{,.bak}`), while literal text after it makes another name, so `rm -rf .claude/hooks.bak` passes. The path also counts when it reaches the change through a pipe (`echo .claude/hooks|xargs rm -rf`), a variable, loop or `set --` on the same line, a file written and read back on the line, or the text given to `sh -c`, `eval` or a shell's heredoc.

When only such an ending separates the path from the rest of the line, each command is judged on its own: `ls .claude/hooks; rm -rf dist`, `grep -rn rm .claude/hooks; ls`, `git ls-files .claude/hooks|xargs grep "rm -rf"`, `git diff -- .claude/hooks|sed -n "/rm /p"` and `git commit -m "rm (.claude/hooks)"` pass. A line the guard cannot split with certainty, such as one that defines a function or leaves a quote open, is judged whole.

The words `install`, `cp`, `mv`, `ln`, `rsync` and `ditto` are the exception when they are not a program on the line: a search term, part of a file name, or the `install` of `npm`, `pnpm`, `yarn` or `bun`. So `grep -rn install ~/.claude/plugins`, `cat .claude/hooks/pre-install.sh` and `npm install && cat .claude/settings.json` pass. This holds only when the whole line has this form:

- Every command is `cat`, `diff`, `egrep`, `fgrep`, `grep`, `head`, `ls`, `tail` or `wc`, or a bare `npm install`, `pnpm install`, `yarn install` or `bun install`. The commands are joined by `&&`, `||`, `;`, `|` or a newline.
- The bare install names no package and may carry only `--silent`, `--no-audit`, `--no-fund`, `--legacy-peer-deps`, `--ignore-scripts` and `--frozen-lockfile`.
- Every word is made of ASCII letters, digits and `_ . / + @ : , = -`, and does not start with `=`. A word may start with `~/`, and then holds no `=`. A word wholly inside one pair of single or double quotes may also hold spaces and `~`. So `grep -E "install.+" .claude/settings.json` passes, and `grep "install.*" .claude/settings.json` is refused.
- The only redirects are `2>&1`, `>&2`, `>/dev/null` and `2>/dev/null`, each with a space in front.

Any other line that has one of these words and a protected path is refused, `npm install lodash && cat .claude/settings.json` included: the guard cannot tell a registry name from a local file.

Text in a heredoc is not read as a command when the whole command has one of two shapes: `cat` or `tee` writing a heredoc (`cat > report.md <<'EOF' ... EOF`), or a `git`/`gh` message passed as `"$(cat <<'EOF'`, the text, then `EOF` and `)"` on their own lines. A report or commit message that names a protected path next to a word such as `install` or `rm` therefore passes. Everything else on those lines is still checked, and the exemption drops when the delimiter is unquoted and the body has `$` or a backtick, or when anything else follows the heredoc. Mentions outside a heredoc, as in `echo` or `git commit -m "..."`, are still refused when the command also contains a mutation verb.

Deleting or moving a `.claude` folder itself, the project's or the home one, is refused when `rm`, `mv`, `trash` or `git rm` names it as an operand, also behind git's global options such as `-C <dir>`, `-c`, `--git-dir` or `--work-tree`; copying it elsewhere is not. Moving files into an existing `.claude` folder is judged by where each file lands, so `mv notes.txt .claude` passes and `mv settings.json .claude` does not. After a `cd` or `pushd` into a folder such as `.claude`, `~/.claude` or `~/.codex` in the same command, later relative paths are judged as inside that folder, and `git -C <dir>` is read the same way for its own paths. A `cd` inside `( )` or `$( )` ends with it, one in the background does not move the shell, and a `popd` returns to the folder before the matching `pushd`. Running Claude Code with `--plugin-dir` loads plugin code from that folder, which is not protected.

Extracting an archive member that lands on a protected path, such as `tar -xf a.tar .claude/settings.json` or `unzip a.zip .claude/settings.json`, is refused, and so is extracting a `.claude` folder by name. The landing path accounts for the folder the extraction writes to (`-C`, `-d` or a `cd`), `--strip-components` and `unzip -j`, and a wildcard member is refused when it can select a protected file or anything under a protected folder (`".claude/settings.*"`, `".claude/hooks/*.js"`, `"*.sh"`). An archive `*` crosses folders, so a narrower pattern needs `?`, a class, or `unzip -W`. Listing or printing members (`tar -t`, `tar -xO`, `unzip -l`, `unzip -p`) passes.

A git output option that names a protected path is refused: `--output` on `git diff`, `log` and `show`, `-o` or `--output-directory` on `git format-patch`, `-o` or `--output` on `git archive`, and the file `git bundle create` writes, also after `git -C <dir>` or a `cd`, with git run by path or behind a wrapper such as `sudo -u <user>`, `env` with its options, `timeout`, `nice` or `xargs`, or an assignment, and with the path normalised (`.claude/./settings.json`). Output to any other path passes, and so does text that reads `--output=` as a `git grep` pattern, a `--grep` or `--author` value, or a commit message, or as an argument to another program (`env printf git ...`).

Interpreter one-liners (`python -c "open(...).write(...)"`), `git checkout/restore` of a config path, `chmod`, and paths built from variables set outside the command (`"$DIR/settings.json"`) are not caught. Shell command strings are matched as text, so a Bash redirect through a symlinked directory is not resolved. PreToolUse only sees the agent's own tool calls; out-of-band changes are covered by its sibling [config-watch](https://github.com/karanb192/claude-code-hooks) (ConfigChange event) in the root repo.

Starting a child agent with per-run config overrides, such as `codex exec -c features.hooks=false`, `codex --disable hooks exec`, or `claude --settings`, is not blocked by the CLI-write patterns. Keep the agent's sandbox and permission controls in place; this hook is not a boundary against arbitrary code execution.

The protected Codex set is listed above. Other files, including `.codex/rules/*.rules` and additional profile configuration files, are not included. Shell deletion forms such as `find ... -delete` are also outside the mutation patterns.

Shell paths must use conventional spellings. Home-directory deletion with a trailing `/` or `/*` is checked, and brace lists are written out (`~/.codex/{config.toml,x}`), but partial globs, repeated slashes and dot segments are not normalized: `~/.codex/plugin*`, `~/.codex/conf*.toml`, `~/.codex/./plugins` and `~/.codex//config.toml` can pass. Native patch paths are normalized separately and do not have this shell-spelling limitation.

CLI-write checks recognize the documented Codex 0.169.0 global options and its `--yolo` alias. They do not parse quoted command/subcommand words or unknown future flags. Because they scan command text, literal searches, printed text and commit messages that contain `codex plugin add` or a similar write command can be refused, unless the text sits in one of the heredoc shapes above. The Claude CLI patterns have the same text-matching limits.

## When the guard fails

From 1.2.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

## Data & privacy

Logs decisions (guard, pattern id, level, tool, session id and, for Bash, the command name) to `~/.claude/hooks-logs/`. No path or argument text is logged, so an inline token or password never reaches the log. No network calls; everything stays on your local machine.

## Uninstall

```
/plugin uninstall config-guard@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
