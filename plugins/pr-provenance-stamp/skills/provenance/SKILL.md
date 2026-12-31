---
name: provenance
description: Preview the provenance receipt (prompts, est. spend, tests run, lines tracked as agent edits) for the current session
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render)
---

# Provenance receipt

!`node "${CLAUDE_PLUGIN_ROOT}/pr-provenance-stamp.js" --render`

The output above previews the provenance receipt that `gh pr create` would add to the PR
body, built from the ledger the `pr-provenance-stamp` hook records (test/typecheck
commands with their results, and the lines in Edit and Write calls). The lines before the
receipt say what the preview cannot show. If they say it is the newest ledger and not
known to be the current session, tell the user so first, with its session id.

Briefly summarize the receipt for the user: how many tests ran and whether they are
green, and how many lines were tracked as agent edits. Do not turn that count into a
percentage or say who wrote any other lines. Keep it to a sentence or two and do not
re-run any commands.
