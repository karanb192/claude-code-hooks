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
| `NONE`, `proxy with credentials is not supported` | Node was told to use a proxy that has a user name or password. Nothing was sent, see [Limits](#limits). |
| `NONE`, `could not run the sender` | The hook posts from a second Node process, and that process did not start or crashed. |
| `NONE`, no failure | `CCH_SLA_WEBHOOK` is not set. |

The hook does not write the webhook address to the log, to its output or into the alert. When a notification contains it, `[webhook]` stands in its place. That covers:

- a URL on the webhook's host, with everything up to the next space or quote, and the host name on its own (a one-word host such as `localhost` only inside a URL)
- any run of 16 or more characters taken from the path or query of the address

Shorter pieces of the path, and an address that is encoded or otherwise rewritten, are not recognised.

## Configuration

One environment variable:

| Variable | Default | Purpose |
|----------|---------|---------|
| `CCH_SLA_WEBHOOK` | unset | Slack Incoming Webhook URL the alert card is posted to. Unset means the hook sends nothing and logs a `NONE` entry (nothing sent, no error). |

No safety levels, no ask mode; this is a notifier, not a guard. Discord and Telegram channels are planned but not wired up yet: today the hook sends to Slack only.

## Limits

- **Redirects are followed.** When the webhook answers with a 307 or 308, the whole alert is sent again to the address it points to, which can be another server. After a 301, 302 or 303 the hook asks for the new address without the alert, and a 200 from there is still logged as `SENT`.
- **A proxy with a user name or password is not supported.** The hook does not go around it: when Node is told to take its proxy from the environment (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`), or `NODE_OPTIONS` loads other code, and any proxy variable carries a user name or password, nothing is sent and the log says so. This holds even when `NO_PROXY` lists the webhook's host. A proxy without a password is used when your Node version supports it; older versions ignore the setting and connect directly. A proxy variable that Node was not told to use is ignored, as Node itself does.
- **Options given to `node` on the hook's own command line do not reach the request**, except `--use-env-proxy`. `NODE_OPTIONS` and the certificate settings that Node reads from the environment do.

## Data & privacy

The only network call is the POST to the webhook you configure, and only when `CCH_SLA_WEBHOOK` is set. The card carries the notification message (truncated to 200 chars), the project directory path, and a 6-char session id prefix; everything else stays in the local log.

## Uninstall

```
/plugin uninstall notify-permission@claude-code-hooks
```

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
