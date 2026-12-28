# dead-rules-audit

> A CLAUDE.md compliance scorecard that tallies which rules Claude actually follows vs ignores as you edit, and flags chronically-ignored rules to promote into a deterministic hook.

At SessionStart it finds the nearest CLAUDE.md and parses it into numbered atomic rules, snapshotting which loaded this session. On every Edit/MultiEdit/Write a PostToolUse hook scores the change against each rule and tallies, per rule, how often it was relevant and whether it was followed or violated, in a local ledger kept for that project alone. The judgement is a deterministic keyword/pattern heuristic: no model call, no network. At SessionEnd it renders the project's worst-first compliance scorecard (rule text, times relevant, times violated, compliance %, and a `⚠ promote→hook` flag for chronically-ignored rules) and persists it. You can also re-render on demand.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install dead-rules-audit@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install dead-rules-audit@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| SessionStart | sync | Parse CLAUDE.md into numbered atomic rules; snapshot which rules loaded this session. |
| PostToolUse (`Edit\|MultiEdit\|Write`) | async (zero added latency) | Score the change against each rule; update per-rule relevant/followed/violated tallies in the project's ledger. |
| SessionEnd | sync | Render the worst-first compliance scorecard and persist it. Claude Code discards a hook's output at SessionEnd, so it is not shown then: run `/dead-rules-audit:scorecard` to see it. |

`/dead-rules-audit:scorecard` renders the current project's worst-first compliance scorecard on demand, highlighting the worst offenders and any `promote→hook` rules.

## One scorecard per project

Rules, totals and `promote→hook` flags on a card come from one project only. The same rule text in two projects is two rules, each with its own counts.

| You work in | The project is |
|-------------|----------------|
| A git repository | The repository. All its worktrees share one scorecard. A submodule, or a repository inside another folder or repository, is a project of its own. |
| A folder inside a repository that has its own CLAUDE.md | That folder, with its own scorecard. |
| A folder that is not in a git repository | The folder that holds the nearest CLAUDE.md. |
| The same, with no CLAUDE.md except your personal `~/.claude/CLAUDE.md` | The folder you are in, so run the scorecard from there and not from a subfolder. |

- **Rules from outside the project.** When a project has no CLAUDE.md, the nearest one above it is used, then `~/.claude/CLAUDE.md`. Those rules are counted separately in each project that uses them.
- **Edits.** An edit counts for the project the session started in when the file belongs to that project. A link counts as the file it points to. If the session has since moved to another project, an edit to a file there counts for the new one. Edits to any other file are not counted.
- **Rules you removed or reworded.** They stay on the card and in the totals, marked `not in CLAUDE.md now`, with `-` for a number and no `promote→hook` flag.
- **When a new scorecard starts.** A project is known by where its repository is and its folder in it, or by its path outside git. A project that is moved or renamed, or a folder that becomes a git repository, starts a new one. Two clones of a repository are two projects.
- **Worktrees without the file.** A folder with its own CLAUDE.md is a project only in the worktrees that have that file. In a worktree without it, edits there count for the repository.

### History from before 1.0.5

Versions up to 1.0.4 kept all projects in one file, `~/.claude/dead-rules-audit/ledger.json`, without saying which project a record came from. That cannot be worked out afterwards, so those records count for no project and every project's card starts from zero. The file is kept as it was, and each card has a line saying how many rules, diffs and sessions are in it. To see it:

```
node ~/.claude/plugins/marketplaces/claude-code-hooks/plugins/dead-rules-audit/dead-rules-audit.js --render --unattributed
```

Delete the file when you no longer want it, and the line goes away.

## Configuration

No configuration needed. There are no environment variables or settings. Tuning thresholds are hard-coded constants at the top of `dead-rules-audit.js`: the `promote→hook` flag fires at `PROMOTE_MIN_VIOLATIONS = 3` violations and `PROMOTE_RATE = 0.5` violation rate, with `MAX_CLAUDE_MD_BYTES = 256 * 1024` and `MAX_RULES = 200` guards. Tally state is stored in `~/.claude/dead-rules-audit/projects/`, one file per project (scorecard entries are also logged to `~/.claude/hooks-logs/<date>.jsonl`).

## Data & privacy

It records your CLAUDE.md rule text, per-rule relevant/followed/violated tallies, and the paths of the project folder and the edited files. Everything stays on the local machine: the source requires only `fs`, `path`, `os`, and `crypto`, makes zero network calls, and is fully deterministic.

## Uninstall

```
/plugin uninstall dead-rules-audit@claude-code-hooks
```
