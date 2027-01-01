# protect-secrets

> Secrets firewall: stops Claude from reading, modifying, or exfiltrating sensitive files (.env, SSH keys, cloud credentials) before the tool call runs.

A `PreToolUse` hook fires before every `Read`, `Edit`, `Write`, `Bash`, and `Grep` call. File tools and searches are checked against sensitive-path patterns (.env and .envrc, SSH private keys and authorized_keys, AWS/kube/gcloud/azure/docker credentials, .netrc/.npmrc/.pypirc, PEM/key/PKCS12 files, keystores, vault tokens); Bash commands are checked against secret-exposing patterns (cat/less/head on secrets, `printenv` and bare `env`, `export -p`, `declare -p` or `set` dumps anywhere in the line, `echo $SECRET_KEY`-style variable prints, including names with digits such as `$S3_SECRET_KEY` and the short forms `$DB_PASS`, `$GH_PAT` and `$MYSQL_PWD`, and `cat <<< "$SECRET_KEY"` herestrings into a reader, sourcing .env, `/proc/*/environ` at any depth, such as `/proc/self/task/1/environ`, or after a `cd` into `/proc`) and exfiltration patterns (curl/wget uploads, scp/rsync/nc of secrets, plus cp/mv/rm/truncate on them). Every file the file tools refuse is refused to the shell too, at the same level: a command that reads it (cat, sed, sort, nl, strings, xxd, base64, `dd if=` and the other text and byte readers), sources it, takes it through `<` or writes it through `>`, `>>`, tee or sponge, downloads into it (curl `-o`, `--output`, `--output-dir`, or `-O` saving its URL's last name, each `-o` or `-O` paired with its own URL including `--url`; wget `-O`, `-P`, or by default the URL's last name), puts it into an archive, compares it with one (tar `-d`), or compresses it (tar, zip, 7z, gzip and the other compressors), extracts an archive into it (tar `-x` with `-C`, unzip `-d`, 7z `-o` and its members, zip `-O`), copies, moves, links, deletes or truncates it, or sends it with scp, rsync, or a curl or wget upload argument (`-T`, `-d @`, `--json @`, `--data-urlencode name@`, `-F name=@` or `name=<`, `--post-file`, `--body-file`) is denied. So are `cp`, `mv`, `rm`, scp and rsync of a whole `~/.ssh`, `~/.aws` or `~/.kube` directory, and a dotfile glob such as `.e*` that can match a secret. So is a git command that prints such a file from the repository's objects: `git show HEAD:.env`, `git cat-file -p` or `blob`, `git blame`, `git grep` or `git archive` on it, and `git diff`, `git show` or `git log -p` limited to it. So is interpreter code given on the command line or in a heredoc (`python3 -c "print(open('.env').read())"`, `node -e`, `ruby -e`, `perl -e`, `php -r`) that can open a file and names such a file in a string literal (also as adjacent or joined literals and Ruby's or Perl's `%q()` and `q()` forms) or takes one as an argument and reads or evaluates it, PowerShell file cmdlets and aliases given one as a bare path (`pwsh -c "Get-Content .env"`, `gc`, `cat`, `type`), and `perl` or `ruby` with `-n` or `-p` over such a file. Code that only prints or formats the name, such as `python3 -c "print('.env')"`, is allowed. A match returns `permissionDecision: "deny"` (or `"ask"`, see below) with the pattern id and reason, so you always know exactly which rule fired. A code search that only looks for the text `.env` (`grep -rn "process.env" src`, `ls -la | grep .env`) is allowed for grep, egrep, fgrep, rg and ag when the line is that one search: alone, after an `ls` whose names it filters, or piped into `head`, `tail` or `wc`. Its options must be plain ones written before the pattern, its files typed out without wildcards, and a name filter such as `--include` or `-g` (in quotes) may only keep source files (`'*.ts'`, `'*.{js,jsx}'`). With a variable, a substitution, a redirect, a protected file, a wildcard, an option after the pattern, any other command on the line, or `/.env` in the pattern, it stays refused, and so does awk, whose first operand is a program. Template files like `.env.example`, `.env.sample`, `.env.template`, and `.env.dist` are explicitly allowlisted, and so are templates for one environment, such as `.env.local.example`. In a Bash command the allowlist applies to each path on its own, so a template name elsewhere in the command (`cat .env # .env.example`) does not clear the real file. Path matching is separator-agnostic, so a Windows `C:\Users\me\project\.env` is treated exactly like `/home/me/project/.env`.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install protect-secrets@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install protect-secrets@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add protect-secrets@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| PreToolUse (`Read\|Edit\|Write\|Bash\|Grep`) | sync (must decide before the tool runs) | Matches the file path (Read/Edit/Write), the search target (Grep) or the command (Bash) against tiered sensitive patterns; on a hit, denies or asks with the pattern id and reason. Everything else passes through untouched. |

## How it reads a Bash command

It shares its command reader with [block-dangerous-commands](../block-dangerous-commands#how-it-reads-a-command). Quotes and escapes do not change the verdict: `cat ./.e"nv"`, `c''at .env` and `cat .\env` are refused like `cat .env`, as is a read inside a substitution such as `echo "$(c'a't .env)"`. Quoted `echo`, `printf`, commit and heredoc text that only mentions a secret file is not matched on a line where no command can run it, so `echo 'never cat .env'` is allowed. Two kinds of text are still checked: `echo` or `printf` text that goes into a file or a pipe, and heredoc text [written to a script file](#text-written-to-a-script-file). A double-quoted string that expands is not a message: `echo "$API_KEY"` is still refused. A `;`, `|`, `&` or newline inside quotes does not end a command, so `echo "user=$USER; token=$GITHUB_TOKEN"` and a multi-line `gemini -p` prompt that names `$OPENAI_API_KEY` are refused too. Such a separator still ends a variable name, so `echo "$USER;TOKEN"` prints `$USER` and the word `TOKEN` and is allowed.

A word whose quotes hold a space keeps its quotes for the patterns, but the file check reads each operand as bash passes it, so `cat "my dir/.e"nv` is refused as a read of `.env`.

## Text written to a script file

`cat > deploy.sh <<'EOF'` with `source .env` in its text is refused, also when no command on the line runs `deploy.sh`. A later call can run the script, so its text is checked when it is written. Heredoc text written to a script, a shell profile, a git hook or git's config, or a cron, launchd, systemd or `/etc` file is checked like a command. The rules for `cat` read the whole line as text, so after `cat >` a comment that names `.env` is refused too.

When the line would pass without that text, the reason says that the script is the cause. For the example above:

```
🔐 [cat-env] Cannot execute: The text of the script this command writes holds a name this rule covers: Reading .env file exposes secrets. Text written to a script, hook, shell profile or system file is checked, because it can run later.
```

It says "matched this rule" instead when the text matches that rule on its own, as `cat .env` does. The words after the colon always belong to the rule whose id is shown, also when the text matches other rules. If the guard cannot tell what in the text made that rule match, the reason stays as it is for any other command.

The reason names the script for `cat > file`, `tee file` and `cat | tee file` with a quoted heredoc, or one that holds no `$`, backtick or backslash, on a command of at most 8,192 characters. A redirect with a number, such as `2>/dev/null` or `2>&1`, on one of these commands keeps the rule's own reason. The pattern id, the level and the verdict do not depend on it.

## Variable names in `echo` and `printf`

The rules for `echo` and `printf` look for a secret word anywhere in a variable's name, so `$AUTHOR` (AUTH) and `$monkey` (KEY) match too. Such a refusal is lifted, at every level, when the whole line is one `echo` or `printf` and every expansion on it is one of these:

- A name made only of ordinary words: `$AUTHOR`, `$GIT_AUTHOR_NAME`, `$KEYWORDS`, `$monkey`, or `TOKENS` beside a counting word, as in `$TOKENS_USED` and `$MAX_TOKENS`. The words are a short fixed list in the script.
- `${API_KEY:+yes}` or `${API_KEY+yes}` with a typed word, which prints the word or nothing, and never the value. `:+` prints the word when the variable is set and not empty, `+` also when it is set but empty. `${API_KEY:-none}` and `${API_KEY:+$API_KEY}` print the value and stay refused.

A `printf` format must be quoted text with no conversion but `%s`. A second command, a pipe, a redirect, an assignment, a loop, a substitution, a glob or any other variable on the line keeps the refusal, and so does a line over 4,096 characters. A name in which a secret word stands as a part of its own (`$key`, `$CACHE_KEY`, `$AUTH_HEADER`) or is joined to a word that is not on the list (`$GITHUBTOKEN`, `$apiKey`) stays refused. That includes the variable of a loop over typed words, `for key in a b; do echo "$key"; done`: what it holds also depends on how the shell declared it earlier, which the line does not show.

## `xargs` and `find -exec`

The guard does not see which files `git ls-files | xargs cat` or `find src -name '*.ts' -exec cat {} +` will print, and one may be a secret file, so both are refused at `high`, and the reason says so. The same rules refuse any line with `cat` after `xargs` or `find -exec` (or `less` after `find -exec`), unless the guard understands the whole line and no listed file can reach that `cat`:

- `cat` is part of another word: `git ls-files | xargs grep -l category`.
- `cat` is a later command that reads a file the line names: `git diff --name-only | xargs wc -l && cat README.md`.

Understood means that the list comes from `ls`, `git ls-files`, `git diff --name-only` or `find`, and that `xargs` or `find -exec` runs `wc`, `ls`, `rm` or `grep` with plain options. `grep` must print only names or counts (`-l`, `-L`, `-c`, `-q`): a search that prints lines, such as `xargs grep -n category`, may print a secret file's lines and is refused. A variable, a substitution, `cd`, a redirect to a file, a subshell, another program or a name that may be a secret anywhere on the line keeps the refusal.

The later `cat` is judged as if it were sent alone, and by the path it reaches from the folder of the call with links followed, so `cat config` inside `~/.aws` is refused. When the folder is not known, a later `cat` of a relative name stays refused. That is always so on Codex, which reports the folder of the session and not the folder of the command.

## `.env` and key names beside `cat` and `rm`

The rules for `cat` (and `head`, `tail`, `less`) and `rm` read a line as text, so a name in a later command can look like a file they were given. Such a refusal is lifted, at every level, for a plain line of several commands that each pass on their own, at `strict` whatever your level is: `cat package.json && jq ".key" data.json`, `rm -rf dist && node -e "console.log(process.env.HOME)"`.

- Every command is `cat`, `head`, `tail`, `wc`, `ls`, `mkdir`, `rm`, `echo`, `pwd`, `true`, `jq` with a path as its filter (`.a.key`, `.list[0]`), or `node` with `-e`, `--eval`, `-p` or `--print` and code that only prints one variable (`console.log(process.env.HOME)`). These act on the files the line names and start no other program. A line with any other program, such as `find`, `git`, `cp`, `grep` or `npm`, is judged as a whole.
- Only `;`, `&&` and `||` stand between commands, or a pipe into `head`, `tail`, `wc`, `sort`, `uniq` or `cat` that names no file. A line with any other pipe is judged as a whole.
- A file that is printed, given to `jq` or counted is also judged by the path it reaches from the folder of the call, links followed, and may have no second hard link. As above, a relative name stays refused when the folder is not known, which is always so on Codex.
- A plain line has at most 4,096 characters and no variable, substitution, glob, group, backslash, line break or `=`, and no `&` that puts a command in the background. Its only redirects are `>/dev/null`, `1>/dev/null`, `2>/dev/null`, and those that send output 1 or 2 to output 1 or 2: `2>&1`, `1>&2`, `>&2`, and also `1>&1`, `>&1` and `2>&2`. A redirect stands after the name of the program it belongs to. Put a space before it: written straight after a word that ends in a digit it can keep the refusal, as `cat notes3>/dev/null && jq ".key" data.json` does, while `cat notes3 >/dev/null && jq ".key" data.json` passes. In front of that name, as in `2>/dev/null cat package.json && jq ".key" data.json`, it keeps the refusal.

The guard does not decide what a file is or holds from its name or mode. So a longer name that holds `.key` or `.env` (`cat src/user.key.ts`, `rm -f dist/app.env.js`) and a public key (`~/.ssh/id_ed25519.pub`) stay refused.

## An address with `secrets` or `credentials` in it

The upload rules for `curl` read a line as text, so a word in the address can look like a file that is sent. Such a refusal is lifted for one plain `curl` when every rule, at `strict` as well as at your level, allows the same line with that part of the address replaced by an ordinary word: `curl -X POST http://localhost:3000/api/secrets -d "{}"`, `curl -d @payload.json http://localhost/credentials/verify`.

- Only a part of the path that is exactly `secrets` or `credentials` is replaced. The word in a host name (`http://secrets.example.com/v1`, `http://credentials:8080/v1`) or inside a longer name (`/app-secrets`, `/secrets.json`) still counts, and so does the word anywhere else on the line. The order of the options does not matter.
- The line has one address. It starts with `http://` or `https://` and holds only a host, a port and a path of letters, digits, `_`, `.` and `-`: no user, query string, fragment, escape or glob, and no quote inside it.
- The options are `-X` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), `-d`, `--data`, `--data-raw`, `--data-binary`, `--data-ascii`, `--json`, a `Content-Type` or `Accept` header, `--url`, `-o /dev/null`, `-w "%{http_code}"`, and `-s`, `-S`, `-f`, `-i`, `-k`, `-L`, `--compressed` with their long names. Any other option, such as `-F`, `-T`, `-K`, `-u`, `-b` or an `Authorization` header, keeps the refusal.
- A body is text typed on the line that names no protected file, or `@` and a file. The file must exist and be a regular file, not a link, a named pipe or a folder, with no second hard link. It is judged by its name and by the path it has from the folder of the call. A relative name stays refused when the folder is not known, which is always so on Codex.
- The line has at most 1,024 characters. A variable, a substitution, an unquoted glob, a backslash, a line break, `~`, a second command, a pipe, a wrapper such as `sudo` or `env`, or a redirect other than `2>&1`, `>/dev/null`, `1>/dev/null` and `2>/dev/null` keeps the refusal. So does `wget`, and a model API host.

## Search and Windows coverage

`Grep` checks `path`, `glob`, and the legacy `include` field, plus each filter joined to the search directory. For example, `path: C:\Users\me\.aws` with `glob: credentials` is blocked. Every candidate is checked at the configured safety level; an allowed template or an inactive rule cannot hide another sensitive target. When several targets match, the most severe rule wins.

The guard normalizes backslashes in file and search targets, including relative paths, UNC paths, and mixed separators. Except where the sections above say so, it does not resolve symlinks, expand globs, or change filename case rules. Bash command strings keep their existing checks because backslashes there can be shell escapes. `PowerShell` calls are outside this plugin's matcher.

**Broad searches can still expose secrets.** A directory-only search, a pattern-only search, or a glob such as `*` need not name a sensitive file. This hook does not enumerate the files a search will read or filter its output. Use the [native permissions and sandbox controls](#native-pairing) alongside it.

## Safety levels

Patterns are tiered; each level includes everything below it:

| Level | Blocks | Use case |
|-------|--------|----------|
| `critical` | SSH keys, AWS creds, .env files, PEM/key/PKCS12 files | Maximum flexibility |
| `high` (default) | + secrets/credentials files, env dumps, secret-variable echoes, exfiltration, copy/move/delete of secrets, secrets fed to an external model CLI or model API ([delegation sinks](#delegation-sinks)) | Recommended |
| `strict` | + database configs, known_hosts, .gitconfig, recursive greps for passwords, any file contents fed to an external model | Maximum safety |

## Configuration

All optional, set via environment variables (in the `env` block of `settings.json`, or exported where Claude Code runs; either way every guard that reads a variable sees it):

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Invalid values fall back to `high`, so a typo can never silently disable the guard. |
| `HOOK_ASK_CRITICAL` | unset (deny) | Literal string `true` makes `critical`-level matches prompt you instead of blocking. |
| `HOOK_ASK_HIGH` | unset (deny) | Same, for `high`-level matches. |
| `HOOK_ASK_STRICT` | unset (deny) | Same, for `strict`-level matches. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

Ask mode is strictly opt-in and per level: only the literal string `true` enables it, and enabling it for one level never softens another. A common setup: keep `critical` on deny, set `HOOK_ASK_STRICT=true` so cautionary patterns prompt instead of blocking.

## Delegation sinks

Token-saver plugins such as Spotify's [shunt](https://github.com/spotify/portal-ai-plugins/tree/main/plugins/shunt) route file contents to a worker model from a Bash call with no redaction ([write-up](https://engineering.atspotify.com/2026/9/portal-by-spotify-cut-my-claude-code-token-usage-by-90)). On Google's unpaid tier the [Gemini API terms](https://ai.google.dev/gemini-api/terms) let that content be used to "provide, improve, and develop Google products and services" and be read by human reviewers. These patterns keep secrets, and at `strict` any file, away from such a sink.

| Level | Pattern id | Catches | Example |
|-------|-----------|---------|---------|
| `high` | `model-cli-secret-file` | A secret file (the `critical` and `high` names above) reaching a model CLI via `<`, `$(...)`, a file flag, or a pipe from a reader | `gemini -p "review" < .env` |
| `high` | `model-cli-secret-var` | A secret-named variable (`$OPENAI_API_KEY`, `$GH_PAT`; `$AUTHOR` and `$KEYWORDS` are prose) passed to a model CLI | `gemini -p "$GEMINI_API_KEY"` |
| `high` | `model-api-secret-body` | A request to a model API host with a secret file or secret var in its body (`-d @`, `-F x=@`, `-T`, `< file`, httpie `x=@`) | `curl https://api.openai.com/v1/chat/completions -d "prompt=$OPENAI_API_KEY"` |
| `strict` | `model-cli-file-input` | Any file contents reaching a model CLI (a pipe from a reader such as cat, sed, sort, awk, jq or `git log -p`, where an option value such as `sort -k 3` or `grep -A 3` is not a file a grep whose options show it reads only stdin is not a reader, and a recursive grep or rgrep with no file operand reads the working directory, `<` before or after the command, `$(cat ...)`, `$(<file)` or another reader in `$(...)`, per-CLI file flags, gemini `@path`; a multi-line prompt does not hide the redirect) | `cat src/*.ts \| gemini -p "summarize"` |
| `strict` | `model-api-file-body` | Any file body sent to a model API host, including `-T` inside a flag cluster such as `-sT` and a body piped from a reader (from cat, head or tail into any request; from the newer readers such as sort or jq into a request that reads its stdin: `-d @-`, `-T -`, httpie) | `curl https://api.openai.com/v1/chat/completions -d @body.json` |

Strict is opt-in: many people pipe code to a second model on purpose, so the default only fires when secret material is on the wire. An older pattern wins when it matches first (`cat .env | gemini` is `cat-env`). Not caught by design: `gemini --version`, `curl https://api.openai.com/v1/models`, a key in an `Authorization` header with an inline body, heredocs and herestrings, prose that names a secret file inside a quoted prompt, a secret used by an earlier command in the pipeline, local models such as `ollama`. Out of reach for a regex on the command string: variable indirection (`K=$KEY; gemini "$K"`), credential emitters (`$(gh auth token)`), scripts that open the connection themselves, file names outside the list above.

Sinks: [gemini](https://github.com/google-gemini/gemini-cli), [codex](https://github.com/openai/codex), [llm](https://github.com/simonw/llm), [sgpt](https://github.com/TheR1D/shell_gpt), [aichat](https://github.com/sigoden/aichat), [openai](https://github.com/openai/openai-cli), [mods](https://github.com/charmbracelet/mods) (archived upstream), [fabric](https://github.com/danielmiessler/Fabric); matched behind env assignments, `sudo`, `npx`, `uvx`, `bunx`, `pnpm dlx`, `env`, `timeout`, `nice`, `nohup`, `exec`, `command`, `time`, `xargs`, a path or an npm scope. API hosts in `curl`, `curlie`, `wget`, `http`, `https`, `xh`: `generativelanguage.googleapis.com`, `aiplatform.googleapis.com`, `api.openai.com`, `*.openai.azure.com`, `api.anthropic.com`, `openrouter.ai`, `api.mistral.ai`, `api.groq.com`, `api.together.xyz`, `api.deepseek.com`, `api.x.ai`, `api.cohere.com`, `api.perplexity.ai`, `api.fireworks.ai`, `api.cerebras.ai`, `router.huggingface.co`, `bedrock-runtime.<region>.amazonaws.com`, `integrate.api.nvidia.com`, `api.deepinfra.com`.

To allow one flow, set `HOOK_ASK_HIGH=true` (or `HOOK_ASK_STRICT=true`): the match becomes a prompt that names the pattern id. Known false positives: `llm keys set openai --value "$OPENAI_API_KEY"` at high; `codex -i image.png` and `fabric -a image.png` at strict.

### Native pairing

This hook sees the command string only, so a script that opens files itself is opaque to it. Two native controls close that gap: `Read` deny rules in `permissions.deny` also apply to Bash `cat`, reader commands and `< file` redirects (the redirect half since [2.1.257](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md), see the [permissions docs](https://code.claude.com/docs/en/permissions#read-and-edit)), and the sandbox network allowlist (`sandbox.network.allowedDomains` with `strictAllowlist`, see the [sandboxing docs](https://code.claude.com/docs/en/sandboxing#network-isolation)) makes an unlisted model host unreachable whatever the command looks like.

```json
{
  "permissions": { "deny": ["Read(.env)", "Read(.env.*)", "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(**/*.pem)"] },
  "sandbox": { "enabled": true, "network": { "allowedDomains": ["github.com", "registry.npmjs.org"], "strictAllowlist": true } }
}
```

## When the guard fails

From 1.3.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

## Data & privacy

Logs each deny/ask decision to `~/.claude/hooks-logs/<date>.jsonl`: pattern id, level, tool, target (the file path for a file tool; for a Bash command only the name of the program it runs, or of a declaration builtin such as `export`, never its arguments, so a token or password typed inline is never logged; input that is not valid JSON is logged with a fixed description), session id, and cwd. Grep decisions record the rule and tool, without a target field. The home directory comes from `HOME`, then `USERPROFILE`, then the operating system. It makes no network calls, so everything stays on your local machine.

## Uninstall

```
/plugin uninstall protect-secrets@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks); pairs well with `block-dangerous-commands` for comprehensive safety.
