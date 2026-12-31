---
name: scorecard
description: Show the CLAUDE.md compliance scorecard: which rules Claude actually follows vs ignores
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dead-rules-audit.js" --render)
---

# CLAUDE.md compliance scorecard

!`node "${CLAUDE_PLUGIN_ROOT}/dead-rules-audit.js" --render`

The card above is a worst-first audit of the CLAUDE.md rules of the project it
names, aggregated across that project's sessions: how often each rule was relevant
to an edit, how often it was violated, its heuristic compliance %, and a
`⚠ promote→hook` flag for rules Claude chronically ignores. A violation is counted
only when the forbidden code itself was added. `n/a` and `· advisory` mean that the
rule came up but no edit could show whether it was followed: say nothing about how
well Claude follows it. A rule marked
`not in CLAUDE.md now` was removed or reworded since. It is produced by the
`dead-rules-audit` hook, which records as you work.

A second card has the rules of files that CLAUDE.md imports, marked `@`. They are
listed and not judged: say nothing about how well Claude follows them, and do not
suggest a hook for them. Moving a rule into CLAUDE.md itself gets it judged.

Briefly call out the 1-3 worst offenders and, for any rule flagged
`promote→hook`, suggest making it deterministic (a PreToolUse/PostToolUse hook or
a lint rule) instead of relying on Claude to remember it. Keep it short; do not
re-run any commands. If the card says that older records are not counted, why
there are no rules, that imports were not read or that their list could not be
updated, mention it in one line.
