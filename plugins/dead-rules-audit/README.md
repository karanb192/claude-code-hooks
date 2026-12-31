# dead-rules-audit

> A CLAUDE.md compliance scorecard that tallies which rules Claude actually follows vs ignores as you edit, and flags chronically-ignored rules to promote into a deterministic hook.

At SessionStart it finds the nearest CLAUDE.md, parses it into numbered atomic rules and remembers which project the session started in. On every Edit/MultiEdit/Write a PostToolUse hook scores the change against each rule of the project that has the file and tallies, per rule, how often it was relevant and, where the edit can show it, whether it was followed or violated, in a local ledger kept for that project alone. The judgement is a deterministic keyword/pattern heuristic: no model call, no network. At SessionEnd it renders the worst-first compliance scorecard of the project the session started in (rule text, times relevant, times violated, compliance %, and a `⚠ promote→hook` flag for chronically-ignored rules) and persists it. You can also re-render on demand. Rules in files that CLAUDE.md imports are [listed, not judged](#rules-in-imported-files).

## Install

Claude Code only. It scores Claude Code's `Edit`, `MultiEdit` and `Write` events against your CLAUDE.md. Codex CLI will install this plugin, but it is not supported there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install dead-rules-audit@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install dead-rules-audit@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| SessionStart | sync | Parse CLAUDE.md into numbered atomic rules; remember which project the session started in. |
| PostToolUse (`Edit\|MultiEdit\|Write`) | async (zero added latency) | Score the change against each rule of the project that has the file; update per-rule relevant/followed/violated tallies in that project's ledger. |
| SessionEnd | sync | Render the worst-first compliance scorecard and persist it. Claude Code discards a hook's output at SessionEnd, so it is not shown then: run `/dead-rules-audit:scorecard` to see it. |

`/dead-rules-audit:scorecard` renders the current project's worst-first compliance scorecard on demand, highlighting the worst offenders and any `promote→hook` rules.

## Rules in imported files

Only rules written in CLAUDE.md itself are judged. Rules in files that it imports with `@path` are listed on a second card below, marked `@` and `imported`:

```
┌─ Rules from imported files ─────────────────────────────────────────
│ 2 rules, listed and not judged · 1 diffs observed
│ @   Never use eval in handlers         1    -     -     · imported
│ @   Never use any in types             1    -     -     · imported
└────────────────────────────────────────────────────────────────────
```

`rel` says how many edits had to do with the rule. There is no violation, no compliance and no `promote→hook` flag for an imported rule. Whether it holds for an edit can depend on the words around the import and on other files, and the plugin does not work that out. To have a rule judged, write it in CLAUDE.md. A rule that is in both is a rule of CLAUDE.md. Imports change nothing about how the rules of CLAUDE.md are judged or counted: that work is done and saved first, and what goes wrong with imports afterwards costs only their list. The second card then says "The list could not be updated", and counting starts again with the next edit that works. The plugin changes or removes only files that it recognises as its own from the first to the last character. Anything else in their place, such as a link or a damaged file, is left alone. The card then names it, and the list comes back when you move it away.

The work on imports has limits, for each edit and each card: it stops after 500 ms, looks at the first 2,000 characters of a line and the first 256 KB of an edit, and leaves out keywords of more than 100 characters and more than 50 of a kind in one rule.

Imports are found as [Claude Code documents them](https://code.claude.com/docs/en/memory#import-additional-files): relative to the file that has the import, with `~/` for the home folder and `\ ` for a space, followed for four hops, and not in code spans, code blocks or comments. In an imported file, comments, code blocks and the path of an import are no rules.

These imports are not read, and the card names them:

| Import | Why |
|--------|-----|
| A file outside the project: outside the git repository, or outside the folder of the CLAUDE.md when there is none. `@~/...` in a project's CLAUDE.md is one. | Claude Code loads it only after you approve it, and does not document how a hook could know that. Your personal `~/.claude/CLAUDE.md` needs no approval, so its imports are read from anywhere. |
| What goes over 256 KB for CLAUDE.md and its imports together, over 100 imports, or over four hops | The first two keep every edit fast. Claude Code stops at four hops too. |
| A file that is missing, cannot be opened or is not text | There is nothing to list. |

A file with another ending than `.md`, `.markdown`, `.mdx` or `.txt`, such as `@package.json`, is not read and not named. Neither is a name without an ending, such as `@someone`, unless it is written as a path (`@../NOTES`).

**A card without rules says why:** there is no CLAUDE.md, the nearest one is empty, larger than 256 KB or cannot be read, or it has no rules of its own. `AGENTS.md` is read only when a CLAUDE.md imports it. `CLAUDE.local.md` and `.claude/rules/` are not read.

## Which rules it judges

It judges few rules, and only when the edit proves that the forbidden code itself was added. All other rules are counted as relevant (`rel`) and not judged: they show `n/a` and `· advisory`, and `viol` and `comp` do not change. So it misses real violations, on purpose.

**The rule** says never, do not or avoid, with use, add, write, introduce, call, import, edit or create, and names one of these in backticks:

| In the rule | Violated by | In |
|-------------|-------------|----|
| `var`, `let`, `const`, `class`, `enum`, `interface`, `namespace` | a declaration with it | JavaScript, TypeScript |
| `==`, `!=`, `export default`, `import *` | the same | JavaScript, TypeScript; `import *` also in Python |
| `any`, `unknown`, `as any` | `let v: any`, `(v: any)`, `x as any`, `any[]` | TypeScript |
| a built-in function or object: `eval`, `fetch`, `alert`, `console.log`, `process.env`, `Date.now()`, `new Date()` | a use of it | JavaScript, TypeScript |
| `print`, `eval`, `open` and other built-in functions, or `os.system` with `import os` in the file | a use of it | Python |
| a method with its dot and brackets: `.then()` | `x.then(...)` | JavaScript, TypeScript |
| a package: after `import`, with the word "library" or "package", a name like `date-fns`, or a well-known one such as `moment` | an import from it | JavaScript, TypeScript, Python |
| the ending of file names: `.min.js` | an edit of such a file, or a new one for "never add" | all files |

The rule may add a replacement ("use `const` instead"), a short reason ("it is unsafe"), and a place that the path proves: a language, `.ts` files, or a folder of the project such as `src/ui`, spelled exactly like the path.

**The rest of CLAUDE.md** must not limit it. A rule is not judged

- with any other words in it, on the next lines, or in the items under it: "unless", "directly", "in tests", "in production";
- under a title or lead-in that may be a place or a topic, such as `Backend` or `Logging`. Titles such as `Code style` or `TypeScript conventions` are fine, and so is the project's own name as the title of the file;
- in a section, or under a title, with other text than rules. The sentence that Claude Code writes at the top of a new CLAUDE.md is fine;
- when another line allows the code, or speaks of exceptions or of "these rules".

**The edit** must leave no doubt. Nothing is judged

- when Claude Code does not send the file as it was before. Only code that is there more often afterwards counts, not code that was moved, laid out anew or spelled another way;
- in files with JSX or other markup, and in other languages, style sheets, shell scripts, data and documents;
- in a JavaScript or TypeScript file with two `/` on a line of code, because they may be a regular expression;
- when the file may give the name another meaning, as a parameter, variable, import or property, or puts the name of an imported module together from parts.

A change to a rule, or to what limits it, makes it a new rule with its own counts. A sentence elsewhere in CLAUDE.md that limits a rule in other words than these can still be missed.

## One scorecard per project

Rules, totals and `promote→hook` flags on a card come from one project only. The same rule text in two projects is two rules, each with its own counts.

| The file is in | The project is |
|-------------|----------------|
| A git repository | The repository. All its worktrees share one scorecard. A submodule, or a repository inside another folder or repository, is a project of its own. |
| A folder inside a repository that has its own CLAUDE.md | That folder, with its own scorecard. |
| A folder that is not in a git repository | The folder that holds the nearest CLAUDE.md. |
| The same, with no CLAUDE.md except your personal `~/.claude/CLAUDE.md` | None. Nothing says where a project begins there, so all such folders share one scorecard, called `folders outside any project`. |

- **Rules from outside the project.** When a project has no CLAUDE.md, the nearest one above it is used, then `~/.claude/CLAUDE.md`. Those rules are counted separately in each project that uses them.
- **Edits.** An edit counts for the project that has the file, and is judged by that project's rules, wherever the session started or moved. A link counts as the file it points to. This includes files of another project whose CLAUDE.md Claude may not have read in that session.
- **One CLAUDE.md per file.** A file is judged by the nearest CLAUDE.md only. In a folder that has its own, the rules of the repository's CLAUDE.md are not counted.
- **Sessions.** A session is counted once, for the project it started in.
- **Rules you removed or reworded.** They stay on the card and in the totals, marked `not in CLAUDE.md now`, with `-` for a number and no `promote→hook` flag.
- **When a new scorecard starts.** A project is known by where its repository is and its folder in it, or by its path outside git. A project that is moved or renamed, or a folder that becomes a git repository, starts a new one. Two clones of a repository are two projects.
- **Worktrees without the file.** A folder with its own CLAUDE.md is a project only in the worktrees that have that file. In a worktree without it, edits there count for the repository.

### History from before 1.0.5

Versions up to 1.0.4 kept all projects in one file, `~/.claude/dead-rules-audit/ledger.json`, without saying which project a record came from. That cannot be worked out afterwards, so those records count for no project and every project's card starts from zero. The file is kept as it was, and each card has a line saying how many rules, diffs and sessions are in it. To see it:

```
node ~/.claude/plugins/marketplaces/claude-code-hooks/plugins/dead-rules-audit/dead-rules-audit.js --render --unattributed
```

Delete the file when you no longer want it, and the line goes away.

### Counts from before 1.0.6

Versions up to 1.0.5 could count a rule as violated when its replacement was added. Those counts cannot be judged again, so each rule starts from zero. Diffs and sessions go on. The old counts stay in the project's ledger file, under `earlier`.

## Configuration

No configuration needed. There are no environment variables or settings. Tuning thresholds are hard-coded constants at the top of `dead-rules-audit.js`: the `promote→hook` flag fires at `PROMOTE_MIN_VIOLATIONS = 3` violations and `PROMOTE_RATE = 0.5` violation rate, with `MAX_CLAUDE_MD_BYTES = 256 * 1024` and `MAX_RULES = 200` guards (as many again for imported rules). Tally state is stored in `~/.claude/dead-rules-audit/projects/`, one file per project, and how often imported rules came up in `~/.claude/dead-rules-audit/imports-*.counts` (scorecard entries are also logged to `~/.claude/hooks-logs/<date>.jsonl`).

## Data & privacy

It records the rule text of your CLAUDE.md and its imports, per-rule relevant/followed/violated tallies, and the paths of the project folder and the edited files. Everything stays on the local machine: the source requires only `fs`, `path`, `os`, and `crypto`, makes zero network calls, and is fully deterministic.

## Uninstall

```
/plugin uninstall dead-rules-audit@claude-code-hooks
```
