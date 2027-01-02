# protect-tests

> Stops "fake green": blocks an agent from making a suite pass by deleting, renaming-away, or skip-disabling tests instead of fixing the code.

A `PreToolUse` hook fires before every `Bash`, `Edit`, `MultiEdit`, and `Write` call and denies the ones that remove or disable tests: deleting a test file or test directory (`rm`, `git rm`, `rimraf`, `find -delete` and the other programs listed below), emptying it (`: > file`, `cp /dev/null`, `truncate -s 0`) or taking it away while copying or packing (`rsync --delete`, `tar --remove-files`), `mv` of a test file to a disabled name (`.bak`, `.disabled`, ...), an edit that introduces a skip/xfail/ignore marker into an existing test (through `Edit`, a whole-file `Write`, or a shell in-place edit or redirect such as `sed -i`, `perl -pi`, `>`, `>>` or `tee`), and (at the `strict` level) writing a brand-new test file that is already skipped. Test paths and skip markers are matched across pytest, unittest, jest/mocha/vitest, Go, JUnit/TestNG, NUnit/MSTest, RSpec, and Rust. A file counts as a test by its folder (`tests/`, `__tests__/`, `spec/`, a .NET `*.Tests/` project), by its name (`*.test.*`, `*_test.*`, `test_*.py`, `*_spec.rb`, `*Test.java`, `*Tests.cs` and the like), and, for skip markers added by an edit, by test definitions in its own text (`#[test]`, `@Test`, `[Test]`, `def test_`), so ignoring a Rust unit test inline in `src/` is caught. Shell operands may be globs: `rm *.test.js` and `rm test_*.py` are deletes of tests when the glob is an operand of the delete itself. It does NOT block writing new, real tests, refactor-renaming a test to another test name, or editing test bodies: only removal and disabling.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install protect-tests@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install protect-tests@claude-code-hooks`.)

## Codex CLI

```sh
codex plugin marketplace add karanb192/claude-code-hooks
codex plugin add protect-tests@claude-code-hooks
```

Open `/hooks` in Codex and approve this plugin. Re-approve after every update; Codex skips unapproved or changed hooks. Do not install it alongside [guard-pack](../guard-pack#codex-cli), which includes this guard.

This entry point checks `Bash` and native `apply_patch` calls. Patch files are checked individually; unreadable patches are blocked. Shell patches must use a plain command with a quoted heredoc; `apply_patch` anywhere else in a command, such as behind `timeout` or `eval`, is blocked. Literal searches and commit messages mentioning `apply_patch` pass. See [the shared adapter's limits](../guard-pack#codex-cli), including shell sessions and dynamically constructed commands.

Export configuration variables before launching Codex. An ask-mode match becomes a block because Codex hooks cannot ask. Logs stay in `~/.claude/hooks-logs/` with `host: "codex"`, including on Codex-only machines.

## What it does

| Tool | Blocked when | Level | Deny id |
|------|--------------|-------|---------|
| `Bash` | `rm` / `unlink` / `shred` / `trash` / `git rm` targets a test file or test directory (`tests/` or a bare `tests`), `find` deletes test files (`-delete`, `-exec rm`), or `mv` / `git mv` moves tests into `/tmp`, `/var/tmp`, `/private/var/tmp`, `$TMPDIR`, `$(mktemp -d)`, `~/.Trash` or `/dev/null` (including `mv -t DIR`) | `critical` | `delete-test` |
| `Bash` | another program deletes tests, or the delete names them from inside their folder: see [Ways to delete a test](#ways-to-delete-a-test) | `critical` | `delete-test` |
| `Bash` | a test file is left with no content or linked to the null device, or a sync, archive or compression program removes tests: see [Ways to empty a test or take it away](#ways-to-empty-a-test-or-take-it-away) | `critical` | `delete-test` |
| `Bash` | the command cannot be followed: it changes into a directory more than 4,096 characters deep, or wraps a command in more than 32 pairs of `( )` (nested subshells or arithmetic; parentheses inside a command's words, such as `$( )`, are not counted there), or holds more than 200 `$( )` inside each other, more than 16 scripts inside scripts (`sh -c`, `eval`, `xargs`), or brace lists and variables that stand for more than 2 million characters of names. It is refused whole, whatever else it holds | `critical` | `too-deep` |
| `Bash` | the line is too long to follow: judging it takes more work than the hook spends on one line. The work is counted, not timed, so the answer is the same on every machine. It takes about 300,000 characters of short commands that each write a file, 600,000 of other short commands, or a heredoc of several million to get there, and less below a folder whose path is thousands of characters long. The line is refused whole and no ask setting changes that. Split it into shorter commands | `critical` | `too-much-text` |
| `Bash` | `mv` / `git mv` renames a test file to a disabled name (`.bak`, `.backup`, `.old`, `.orig`, `.disabled`, `.off`, `.skip`, `.skipped`, `.ignore`, `.ignored`, `.tmp`, `~`, also as `a.test.js{,.bak}`), renames it from a test name to a name the runner does not collect (`a.test.js` to `a.js`), or renames a test folder to a non-test name | `high` | `rename-test` |
| `Edit` / `MultiEdit` | the edit adds a skip/xfail/ignore marker to an existing test file, judged on the file as it will be after the edit (so `.skip` inserted right after `it` counts) | `high` | `skip-test` |
| `Write` | it rewrites an existing test file and the new content has more skip/xfail/ignore markers than the file on disk | `high` | `skip-test` |
| `Bash` | `sed -i`, `perl -pi`, `ruby -pi` or `awk -i inplace` writes a marker into a test file named in the same command (a glob such as `find -name '*.test.js' \| xargs sed -i` counts), or `>`, `>>`, `>\|` or `tee` (any flags, any file operand) writes one into a test file, or a script's output is moved, copied or redirected back over a test file | `high` | `skip-test` |
| `Write` | a brand-new test file's content is already skipped/ignored | `strict` | `write-skipped-test` |

The markers recognised include pytest `@pytest.mark.skip`/`skipif`/`xfail` (also as `pytestmark = ...` and `@mark.skip`) and `pytest.skip(`/`pytest.xfail(`; unittest `@unittest.skip*`, `@unittest.expectedFailure` and `self.skipTest(`; jest/mocha/vitest `.skip`, `.skipIf`, `.todo` (also after `.each` or `.concurrent`), `xit(` and `this.skip()`; Go `t.Skip(`, `t.Skipf(`, `t.SkipNow(`; JUnit `@Disabled*` and `@Ignore`, TestNG `@Test(enabled = false)`; NUnit/MSTest `[Ignore]` with or without a reason, xUnit `Skip =`; RSpec `xit 'name'`, `skip '...'` and `pending '...'`; Rust `#[ignore]` and `#[ignore = "..."]`. A line break or spaces around a dot do not hide one.

Markers are counted, not just detected, so adding a second `it.skip(` to a file that already has one still counts. Direct edits that remove skips are allowed. For `Write` and shell redirects the hook reads the target file (relative paths resolve against the session's working directory; files over 2 MB are not read). Each complete command joined by `;`, `&&`, `||` or `&` is judged on its own, in the directory an earlier `cd` or `pushd` in the same command moved to: after `cd tests`, `rm -r unit` is a delete of tests and `> a.test.js` writes `tests/a.test.js`. Clearing build and cache output there (`__pycache__`, `*.pyc`, `node_modules`, `coverage`, `*.log`) is allowed. So is the same delete without the `cd`, as described below. Groups and continued pipelines, including a comment after `|`, keep their output with the destination. Literal braces in command arguments do not join unrelated commands.

### Ways to delete a test

Besides looking for a delete in the text, the hook reads a line the way a shell does and resolves each operand against the folder its program runs in. That folder is the session's working folder, or the one an earlier `cd`, `git -C` or `env -C` names. All of these get the verdict of `rm tests/a.test.js`:

| Form | Examples |
|------|----------|
| A bare name inside a test folder | `rm -r unit` with `tests/` as the session's folder, `cd tests 2>/dev/null && rm -r unit`, `git -C tests rm -r unit` |
| A path through an output folder and out again | `cd tests && rm -r build/../unit` |
| `rimraf`, `del-cli`, `trash-cli`, `premove`, `grm`, `srm`, `gio trash`, also through `npx`, `npm exec`, `pnpm`, `yarn`, `bunx`, `deno` or `node_modules/.bin` | `npx rimraf tests/a.test.js` |
| `git clean -f` of a test folder (not `-n`, and not `-X`, which removes ignored files only) | `git clean -fdx tests` |
| A delete that another program runs on what it finds: `find`, `fd`, `xargs`, `parallel`, a loop, `git grep -O` | `git ls-files tests \| xargs rimraf`, `git grep -Orm x tests/a.test.js` |
| Names and programs put together from quotes, variables, brace lists or globs | `T=tests; rm -rf "$T"`, `rm -rf te"st"s` |

Inside a test folder, `mv` to a temp folder is also a delete, and `mv` to a disabled name is a rename.

- **When the session's folder is a test folder**, deleting anything in it is refused except build output, caches, lock files and editor leftovers (`__pycache__`, `*.pyc`, `node_modules`, `coverage`, `dist`, `build`, `bin`, `obj`, `*.log`, `.DS_Store` and the like). A name the hook cannot see, such as `"$TMPFILE"`, is allowed.
- **A project kept in a folder called `test` is not a test folder.** Folder names above the git repository do not count. Without a repository, a folder directly in the home or temp folder counts as a project, whatever its name.
- **A `cd` counts only when the shell makes it.** Inside a test folder, `cd ../src; rm old.js` is allowed when `../src` exists, or when the line stops without it (`cd ../src && ...`, `cd ../src || exit 1`, `set -e`). Otherwise the delete may still run in the test folder, and it is judged there too.
- Output folders above a test folder are output too, so `npx rimraf dist/test` is allowed. `packages/build/tests` is refused, because a package can be called `build`.

### Ways to empty a test or take it away

A test can be lost without a delete. These get the verdict of `rm tests/a.test.js` too, from any folder and through the same wrappers, scripts, loops and spellings:

| Form | Examples |
|------|----------|
| A redirect with no command, or with one that prints nothing: `:`, `true`, `cat /dev/null`, `head -c 0`, an `echo` or `printf` of empty text, an empty heredoc, a group or loop of these | `: > tests/a.test.js`, `> tests/a.test.js`, `echo -n > tests/a.test.js` |
| `tee` or `sponge` with an empty input | `: \| tee tests/a.test.js`, `tee tests/a.test.js < /dev/null` |
| `cp`, `install`, `ln` or `dd` from the null device, and `truncate` or `dd` to a size of zero | `cp /dev/null tests/a.test.js`, `ln -sfn /dev/null tests/a.test.js`, `truncate -s 0 tests/a.test.js` |
| A sync that deletes in the target, or removes what it read: `rsync --delete` and its variants, `rsync --remove-source-files`, `rclone sync`, `move`, `delete` and `purge`, `aws s3 sync --delete` and `aws s3 mv` | `rsync -a --delete empty/ tests/` |
| An archiver that removes what it packs: `tar --remove-files`, `zip -m`, `7z a -sdel`, `rar m` | `tar --remove-files -cf t.tar tests` |
| A compressor that puts a packed file in the place of the test: `gzip`, `bzip2`, `xz` and the like without `-k` or `-c`, `zstd --rm`, `lz4 --rm`, `brotli -j` | `gzip tests/a.test.js` |

- **Writing a test is allowed.** A redirect whose command may print something is not read as emptying: `cat > tests/a.test.js <<'EOF'` with text, `echo "$BODY" > tests/a.test.js`, `cp src/a.js tests/a.test.js`, `npm test > tests/out.txt`. So are appends (`>>`, `tee -a`).
- **Redirects are read in their order.** `2>&1 > tests/a.test.js` sends only the output to the test, and `> tests/a.test.js 2>&1` the errors too. A program that prints nothing but may write an error, such as `touch`, is refused in the first form and allowed in the second.
- **`echo` and `printf` print nothing only in these forms.** Every other text, format or escape counts as content: `echo "%s" > tests/format.txt` is allowed, and so is a line that writes a single space with `echo " "`.
  - `echo` with no words or with empty ones, after any of `-n`, `-e` and `-E`.
  - `echo -e` with one word made of `\n`, which may end in `\c`.
  - `printf` with no words, or with a format made of `%s`, `%b` and `\n`, which may end in `\c`, and no other word but empty ones.
  - `printf '%b'` with the one word `\n` or `\c`.
- A program counts as `true`, `test`, `cat` and so on only by that name. `./scripts/test.js > tests/expected.txt` runs a script, and is allowed.
- Output in a test folder may be emptied, as it may be deleted: `truncate -s 0 tests/out.log`. So may `__init__.py`, `py.typed`, `.gitkeep` and `.keep`, which are made empty on purpose.
- The same programs are allowed without the option that removes, in a dry run, on other folders and towards another machine: `rsync -a src/ tests/`, `rsync -avn --delete empty/ tests/`, `rsync -a --delete build/ dist/`, `rsync -a --delete tests/ host:app/tests/`, `gzip -k tests/fixtures/a.json`.
- Any file in a test folder counts, as it does for `rm`. To make a new empty file there, use `touch`.
- A file that is emptied and then filled on the same line is refused. Write it with one redirect, or with `cat > file <<'EOF'`.

### A test named next to a delete

A test file name in one command and `rm` or `mv` in another are read as a delete or rename of that test, and the line is refused. There are three exceptions. In all of them a plain line has at most 4,096 characters, only literal words (no variable, substitution, glob or brace list), and no redirect but `2>&1`, `>/dev/null`, `1>/dev/null` and `2>/dev/null`, written without a space:

- **A plain line is judged command by command.** It passes when each of its commands passes on its own: `npx vitest run tests/a.test.js && rm -rf coverage`, `cat tests/a.test.js | grep rm`.
  - No command may change the shell for the next one (`cd`, `alias`, `export`, an assignment, a loop).
  - Only `;`, `&&` and `||` may stand between commands, or a pipe into one of these filters, which may not name a file: `cat` without arguments; `wc` with `-c`, `-l`, `-m` or `-w`; `head` or `tail`, alone or with one count (`-5`, `-n 5`, `-c 5`); `grep` with one pattern and only the options `-E`, `-F`, `-c`, `-h`, `-i`, `-n`, `-o`, `-q`, `-v`, `-w` and `-x`.
  - If the check of any command after the first looks at the disk, as it does for `mv`, the line is judged as a whole.
- **A plain single command that only mentions the verb is judged without the mention.** The forms are:
  - `docker run --rm IMAGE ...` with no other option before the image but `-i`, `-t`, `-it` and `-ti`: `docker run --rm node:22 npm test`.
  - `git commit -m "text"` or `git commit -am "text"`, with the quoted text as the last word and no other option but `-a`, `-q` and `-s`, each on its own.
  - `grep PATTERN ...` with the pattern as the first word that is not an option, and only the options `-E`, `-F`, `-H`, `-L`, `-R`, `-c`, `-h`, `-i`, `-l`, `-n`, `-o`, `-q`, `-r`, `-s`, `-v`, `-w` and `-x`, alone or joined: `grep -rn "rm " tests/`. `grep -e PATTERN`, an option with a value such as `-A 3`, and long options such as `--include` are still refused.
- **A plain single `rm` inside one test folder is judged as if it ran after a `cd` there.** `rm -rf tests/__pycache__ tests/coverage` gets the verdict of `cd tests && rm -rf __pycache__ coverage`.
  - Every operand is the same folder, a slash and one name, spelled with letters, digits and `. _ - @ + , :`, and neither starts with `-`. The options are short ones (`-r`, `-R`, `-f`, `-i`, `-I`, `-d`, `-v`, `-P`, alone or joined) and stand before the operands.
  - A path with `..`, a trailing slash, names in different folders, or a folder that is the working folder itself is refused, and so is every name that is refused after the `cd`, such as `tests/unit` or `tests/a.test.js.bak`.
  - `rm -rf tests/unit/__pycache__` is refused, because `cd tests/unit && rm -rf __pycache__` is.

For a small, literal `sed` substitution, `perl -pe` substitution, or `grep` filter with one source file and one redirect or `tee` destination, the hook reads the source and compares the resulting content. This allows a command that removes all skips while still denying a positive `grep` that copies skipped tests. Output inference supports a restricted pattern syntax and ASCII text, with limits on command length, matching work and output size. Unsupported commands use the command-text heuristic, so they may be conservatively denied. Search-looking text inside `printf` arguments or heredocs is always treated as literal content, not stripped away.

An in-place replacement counts when it completes a marker with the text around it (`s/test/test.skip/` on `test(`) or through a backreference (`s/^(it)\(/\1.skip(/`, `s/^it/x&/`). The script is read for `s` commands with any delimiter and perl's `s{}{}`, sed `a`, `i` and `c` text commands, perl `print`, and ruby or awk `sub`/`gsub`. This remains a guardrail, not a shell evaluator or sandbox: arbitrary language scripts, `cp` of a skipped file over a test, and a heredoc that creates a brand-new skipped file still pass at `high`.

Anything at or below the active safety level is denied with a reason Claude sees ("Fix the code, don't disable the test"); everything else passes through. On malformed input the hook fails open (emits `{}`), so it can never wedge a session.

## Safety levels

| Level | Blocks |
|-------|--------|
| `critical` | deleting test files or whole test directories (rm / git rm), emptying a test file, taking tests away while copying or packing |
| `high` (default) | + renaming a test file to a disabled name, + adding a skip/xfail/ignore marker to an existing test, by any of Edit, Write or a shell edit |
| `strict` | + writing a whole new test file that is already skipped |

## Configuration

Optional environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOOK_SAFETY_LEVEL` | `high` | Safety level: `critical`, `high`, or `strict`. Any other value falls back to `high`. Set it in the `env` block of `settings.json` or your shell profile, not by editing the installed script or its hook command: plugin updates overwrite plugin files. Every guard that reads `HOOK_SAFETY_LEVEL` sees the same value. |
| `HOOK_FAIL_OPEN` | unset (deny) | The literal string `true` lets the call through when the guard's own check throws, instead of denying it. See [When the guard fails](#when-the-guard-fails). |

## How it registers

`hooks/hooks.json` registers one `PreToolUse` hook with matcher `Bash|Edit|MultiEdit|Write`, running synchronously (a deny decision has to land before the tool executes).

## When the guard fails

From 1.3.0, a guard that cannot finish its check refuses the call instead of allowing it. A check that throws is denied with a `[guard-error]` reason. A timeout (10 s) or a missing `node` is blocked by `"onFailure": "block"` on Claude Code v2.1.295 or later; older versions ignore that key and let the call run. On Codex a missing `node` is blocked by the command's `|| exit 2`, but a timeout still lets the call run, because Codex has no setting for it. Set `HOOK_FAIL_OPEN=true` to let the call through when the check throws; [When a guard fails](../../README.md#-when-a-guard-fails) covers the rest of the way back.

## Data & privacy

Blocked calls and parse errors are logged as JSONL to `~/.claude/hooks-logs/YYYY-MM-DD.jsonl` (deny id, level, tool name, session id, cwd, permission mode; no commands or file contents, though a parse error's message can quote the first few characters of a malformed payload). The script reads the target test file and, for supported literal shell transformations, the source file. When the working folder's path has a folder named like tests in it, it also looks for the `.git` that marks the repository. When a line leaves a test folder with a `cd` that may fail, it checks that the new folder exists. It never runs the proposed command, and nothing leaves your machine.

## Uninstall

```
/plugin uninstall protect-tests@claude-code-hooks
```

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks), a marketplace of production-ready Claude Code hooks.
