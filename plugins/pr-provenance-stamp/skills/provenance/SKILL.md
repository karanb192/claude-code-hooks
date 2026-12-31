---
name: provenance
description: Preview the provenance receipt (prompts, est. spend, tests run, lines tracked as agent edits) for the current session
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render)
---

# Provenance receipt

!`node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render`

The block above previews the provenance receipt that a plain `gh pr create` in this
folder would add to the PR body, built from the ledger the `pr-provenance-stamp` hook
records (test/typecheck commands with their results, and the lines in Edit and Write
calls). Prompt, spend and model figures come from the transcript at PR-create time, so
they are not in this preview. If a line above the receipt says it is the newest ledger
and not known to be the current session, tell the user so first, with its session id.

Briefly summarize the receipt for the user: how many tests ran and whether they are
green, how many lines were tracked as agent edits, and how many committed lines the
branch adds, or that this is not known. These counts measure different things: do not
turn them into a percentage or say who wrote the other lines. Keep it to a sentence or
two and do not re-run any commands.
