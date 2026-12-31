# dead-rules-audit

> A CLAUDE.md compliance scorecard that tallies which rules Claude actually follows vs ignores as you edit, and flags chronically-ignored rules to promote into a deterministic hook.

At SessionStart it finds the nearest CLAUDE.md, parses it into numbered atomic rules and remembers which project the session started in. On every Edit/MultiEdit/Write a PostToolUse hook scores the change against each rule of the project that has the file and tallies, per rule, how often it was relevant and, where the edit can show it, whether it was followed or violated, in a local ledger kept for that project alone. The judgement is a deterministic keyword/pattern heuristic: no model call, no network. At SessionEnd it renders the worst-first compliance scorecard of the project the session started in (rule text, times relevant, times violated, compliance %, and a `⚠ promote→hook` flag for chronically-ignored rules) and persists it. You can also re-render on demand.

## Install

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

## When a rule counts as violated

A rule is counted as violated only when the edit proves that the very code it forbids was added. When anything is in doubt, the rule is counted as relevant (`rel`) and not judged: `viol` and `comp` do not change. So real violations are missed, on purpose. A rule that was never judged shows `n/a` and `· advisory`.

| Rule | Violated by | Not judged, or followed |
|------|-------------|-------------------------|
| ``Never use `var`, use `const` instead`` | `var x = 1` | `const x = 1` |
| ``Never use `console.log` in src`` | `console.log(x)` in a file under `src/` | `console.error(x)`, a file elsewhere, a parameter named `console` |
| ``Never use `any` `` | `let v: any`, `x as any`, `any[]` | `{ a: any }`, `import { x as any }`, `z.any()` |
| ``Never import from `fs` `` | `import { a } from 'fs'` | `import { fs } from 'memfs'` |
| ``Never edit `.min.js` files`` | an edit of `app.min.js` | code that names the file |

**What an edit has to show**

- **One more use than before.** The file before the edit is compared with the file after it. Code that was there, was moved or was only reformatted does not count. When Claude Code does not send the earlier file, nothing is judged.
- **In a file that can be read for certain:** JavaScript, TypeScript, Python, CSS, SCSS or Less. Files with JSX are not judged, because page text can look like code there. Neither are documents, data, shell scripts and other languages.
- **In a form that means one thing.** Strings, comments and regular expressions do not count. A name does not count when the file may give it a meaning of its own, as a parameter, a variable or an import.

**What a rule has to say.** Never, do not or avoid, with use, add, write, introduce, call, import, edit or create, and in backticks one of these:

- a built-in function or object: `eval`, `fetch`, `print`, `console.log`, `process.env`, `Date.now()`, `new Date()`; in Python also a function of an imported module, such as `os.system`
- a method written with its dot and brackets, such as `.then()`, or `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `forEach`
- `var`, `let`, `const`, `enum`, `class`, `interface`, `namespace`, `any`, `unknown`, `as any`, `==`, `!=`, `export default`, `import *`, `!important`
- a package: with `import`, with the word "library" or "package", with a name like `date-fns`, or a well-known one such as `moment`
- the ending of file names, such as `.min.js`

It may add a replacement, a short reason, and a place that the path proves: a language, `.ts` files, `src` or another folder, or tests.

**Rules that are not judged**

- Rules that forbid nothing, such as ``Prefer `const` over `let` ``, and rules without code in backticks.
- Rules about an action that an edit does not show: ``Never commit to `main` ``, ``Never run `npm install` ``.
- Rules about a function, type or component of your own or of a package: the plugin cannot know which one the rule means.
- Rules with a condition, an exception, or a place that the path does not prove: `unless`, `directly`, `in production`, `in unit tests`. This includes text on the next lines, items under the rule, a section title such as `Backend`, and other lines of the file that allow the code or limit the section.
- Rules that forbid a combination (``Never use `a` and `b` ``), or whose replacement contains the forbidden code.

A change to a rule, to its exceptions or to a section title that limits it makes it a new rule with its own counts. An exception that CLAUDE.md states in words the plugin does not know can still be missed.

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

No configuration needed. There are no environment variables or settings. Tuning thresholds are hard-coded constants at the top of `dead-rules-audit.js`: the `promote→hook` flag fires at `PROMOTE_MIN_VIOLATIONS = 3` violations and `PROMOTE_RATE = 0.5` violation rate, with `MAX_CLAUDE_MD_BYTES = 256 * 1024` and `MAX_RULES = 200` guards. Tally state is stored in `~/.claude/dead-rules-audit/projects/`, one file per project (scorecard entries are also logged to `~/.claude/hooks-logs/<date>.jsonl`).

## Data & privacy

It records your CLAUDE.md rule text, per-rule relevant/followed/violated tallies, and the paths of the project folder and the edited files. Everything stays on the local machine: the source requires only `fs`, `path`, `os`, and `crypto`, makes zero network calls, and is fully deterministic.

## Uninstall

```
/plugin uninstall dead-rules-audit@claude-code-hooks
```
