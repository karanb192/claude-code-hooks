---
name: standup
description: Render today's standup card from what your agents actually did across repos
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/standup-autopilot.js" --render)
---

# Standup card

!`node "${CLAUDE_PLUGIN_ROOT}/standup-autopilot.js" --render`

The card above is your standup for the most recent day with recorded sessions,
today included: one line per repo (what got done, tests run, PRs, diffstat), with
each session's task under it when the repo had several, plus any unresolved
blockers. It is produced by the `standup-autopilot` hook, which snapshots each
session's outcome (task, git state, tests, PRs, blockers) to a local per-day
ledger as you work.

Briefly restate it as a ready-to-paste standup: the card's own day
heading ("Today", "Yesterday" or the date), a short line per repo that covers all
of its tasks, and a "Blocked on" list (or note there are no blockers). Keep it
tight; do not re-run any commands.
