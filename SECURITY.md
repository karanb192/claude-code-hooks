# Security Policy

## Reporting a vulnerability

If you find a security issue in any hook or plugin, report it privately rather than opening a public issue. That includes a bypass of a guard hook (a dangerous command or secret access that should be blocked but isn't), a way for hook input to trigger unintended command execution, and secrets leaking into logs:

- **GitHub**: use [private vulnerability reporting](https://github.com/karanb192/claude-code-hooks/security/advisories/new) on this repository.

You'll get a response within a few days. Once fixed, reporters are credited in the published advisory unless they prefer otherwise.

## Scope and threat model

These hooks are **guardrails, not a sandbox**. They pattern-match tool calls Claude Code is about to make and block the obviously dangerous ones. A determined adversary (or a sufficiently creative agent) can construct commands that evade any regex; that is a known limitation of the approach. Where to send a report follows one rule: anything a guard should refuse but does not is reported privately, as above, however contrived the command; a harmless command that a guard refuses is a regular public issue or PR.

When a guard itself fails (its check throws, it runs past its timeout, or it cannot start), it refuses the call rather than allowing it, within the limits of each host: Claude Code before v2.1.295 still lets a timed-out or unstartable hook through, and Codex CLI lets a timed-out hook through. `HOOK_FAIL_OPEN=true` turns this off for thrown errors. A way to make a guard allow a call by making it fail, on a host and version where the README says it should block, is in scope.

Bypasses of `protect-secrets` that leak credentials through a *documented, blocked* channel, and any case where a hook itself executes untrusted input, are always in scope.

## Supported versions

The `main` branch and the latest published plugin versions in the marketplace are supported. Older plugin versions in the install cache are not patched retroactively: reinstall to get fixes.
