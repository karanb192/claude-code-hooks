# notify-permission

> Sends Slack alerts when Claude needs your input, so you stop babysitting the terminal.

A `Notification` hook fires on `permission_prompt`, `idle_prompt`, and `elicitation_dialog`, classifies the notification (from `notification_type` when the payload carries it, otherwise from keywords in the message), and posts a Slack Block Kit card to your webhook: an emoji plus a specific title (which tool needs permission: Bash, Write, Edit, or Read; Claude waiting; or a choice to make), the project name, a short session id, the message truncated to 200 chars, the full cwd, and a timestamp. Kick off a long task, walk away, and Slack pings you the moment Claude is blocked on you.

## Install

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install notify-permission@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install notify-permission@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| Notification (`permission_prompt\|idle_prompt\|elicitation_dialog`) | sync | Classifies the notification, posts a Slack card to `CCH_SLA_WEBHOOK`, logs the outcome. |

Every input, send, and failure is appended to `~/.claude/hooks-logs/<date>.jsonl`. The hook always exits 0 and prints `{}`; it never blocks your session, even on malformed input or a dead webhook. The webhook gets 5 seconds, name lookup included; after that the hook gives up and ends.

What the log says about each alert:

| Log entry | Meaning |
|-----------|---------|
| `SENT` | The server answered with a 2xx status. The status is enough; the hook does not wait for the rest of the response. |
| `NONE`, `HTTP <status>` | The server answered with any other status. |
| `NONE`, `no answer within 5 s` | No status arrived in time. The server may still have received the alert. |
| `NONE`, `connection refused` | Nothing is listening at that address. |
| `NONE`, `request failed (<code>)` | Another network error, for example `ENOTFOUND` for an unknown host name. |
| `NONE`, `bad webhook address` | `CCH_SLA_WEBHOOK` is not a usable `http` or `https` URL, or it carries a user name and password. Nothing was sent. |
| `NONE`, `could not run the sender` | The hook posts from a second Node process, and that process did not start or crashed. |
| `NONE`, no failure | `CCH_SLA_WEBHOOK` is not set. |

The hook does not write the webhook address to the log or to its output. When the text of a notification contains it, the log shows `[webhook]` in its place: any URL on the webhook's host, the path, and any part of the address of 16 characters or more. An address that is encoded or otherwise rewritten in the text is not recognised.

## Configuration

One environment variable:

| Variable | Default | Purpose |
|----------|---------|---------|
| `CCH_SLA_WEBHOOK` | unset | Slack Incoming Webhook URL the alert card is posted to. Unset means the hook sends nothing and logs a `NONE` entry (nothing sent, no error). |

No safety levels, no ask mode; this is a notifier, not a guard. Discord and Telegram channels are planned but not wired up yet: today the hook sends to Slack only.

## Limits

- **Redirects are followed.** When the webhook answers with a 307 or 308, the whole alert is sent again to the address it points to, which can be another server. After a 301, 302 or 303 the hook asks for the new address without the alert, and a 200 from there is still logged as `SENT`.
- **A proxy address with a user name or password in it is not used.** The other proxy and certificate settings that Node reads from the environment, `NODE_OPTIONS` included, still apply. Options given to `node` on the hook's own command line do not reach the request.

## Data & privacy

The only network call is the POST to the webhook you configure, and only when `CCH_SLA_WEBHOOK` is set. The card carries the notification message (truncated to 200 chars), the project directory path, and a 6-char session id prefix; everything else stays in the local log.

## Uninstall

```
/plugin uninstall notify-permission@claude-code-hooks
```

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
