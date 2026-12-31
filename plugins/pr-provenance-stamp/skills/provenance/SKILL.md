---
name: provenance
description: Preview the provenance receipt (prompts, est. spend, tests run, lines tracked as agent edits) for the current session ledger
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render)
---

# Provenance receipt

!`node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render`

The block above is the provenance receipt exactly as it would be stamped into a PR
body when you run `gh pr create`, built from the most recent session ledger the
`pr-provenance-stamp` hook has been recording (tool calls, test/typecheck commands
with their results, and the lines in Edit and Write calls). Prompt and spend
figures come from the transcript at PR-create time, so they may be absent in this
preview.

Briefly summarize the receipt for the user: how many tests ran and whether they are
green, how many lines were tracked as agent edits, and how many the branch adds. These
are separate counts: do not turn them into a percentage or say who wrote the other
lines. Keep it to a sentence or two and do not re-run any commands.
