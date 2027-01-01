# notify-permission

> Sends Slack alerts when Claude needs your input, so you stop babysitting the terminal.

A `Notification` hook fires on `permission_prompt`, `idle_prompt`, and `elicitation_dialog`, classifies the notification (from `notification_type` when the payload carries it, otherwise from keywords in the message), and posts a Slack Block Kit card to your webhook: an emoji plus a title (Claude needs permission and for which tool, Claude is waiting, or there is a choice to make), the project name, a short session id, the message truncated to 200 chars, the full cwd, and a timestamp. Kick off a long task, walk away, and Slack pings you the moment Claude is blocked on you.

For a permission prompt the title names the tool, for example "Claude needs permission (Bash)" or "Claude needs permission (mcp__github__create_issue)". The hook does not read what the tool was given, so it adds no command or file of its own: that text can hold a secret, and the alert leaves your machine. The card still carries the notification message as Claude Code wrote it, and that message can name a file or a command. Other titles for a permission prompt:

| Title | When |
|-------|------|
| Claude needs your choice | Claude asks you a question. |
| Claude needs permission (network access) | A sandboxed command wants to reach a host. |
| Claude needs your attention | The hook does not know the tool, see [Limits](#limits). |

You get one alert for each prompt that waits for about 6 seconds, and none for a prompt you answer sooner. Typing in the terminal delays it.

## Install

Claude Code only. The alert is sent on `Notification`, an event Codex doesn't have. Codex CLI will install this plugin and list its `PermissionRequest` hook, but no alert is ever sent there.

```
/plugin marketplace add karanb192/claude-code-hooks   # once per machine
/plugin install notify-permission@claude-code-hooks
```

Restart Claude Code, done. (Or from a shell: `claude plugin install notify-permission@claude-code-hooks`.)

## What it does

| Event | Runs | What happens |
|-------|------|--------------|
| Notification (`permission_prompt\|idle_prompt\|elicitation_dialog`) | sync | Classifies the notification, posts a Slack card to `CCH_SLA_WEBHOOK`, logs the outcome. |
| PermissionRequest | async | Notes the tool's name for the alert that may follow. It sends nothing and has no say in the permission. Does nothing when `CCH_SLA_WEBHOOK` is not set or not usable. |

Claude Code sends only "Claude needs your permission" with the notification, so the name has to come from the second event. The note is an empty file in `~/.claude/notify-permission/`. Its name holds a digest of the session id with the webhook address as the key, the time, a process id and the tool's name. A note made for one webhook is therefore not used in an alert to another, and its name does not contain the address or a plain hash of it. The alert that uses a note adds a second empty file, `taken.` and the same name, so that no other alert uses it. Both are removed at the first permission prompt after 2 minutes. A file in that folder counts as a note only when it is empty, is no link, has no second name (hard link) and is named exactly like that; the hook does not use or remove any other. Without a session id, or with one that quotes the webhook address, no note is written or used. A tool name with a piece of the address in it is not noted, and the alert gets the general title. Versions of Claude Code before 2.0.45 don't have this event; they name the tool in the notification itself.

Every notification, send, and failure is appended to `~/.claude/hooks-logs/<date>.jsonl`. The hook always exits 0 and prints `{}`; it never blocks your session, even on malformed input or a dead webhook. The webhook gets 5 seconds, name lookup included; after that the hook gives up and ends.

What the log says about each alert:

| Log entry | Meaning |
|-----------|---------|
| `SENT` | The server answered with a 2xx status. The status is enough; the hook does not wait for the rest of the response. |
| `NONE`, `HTTP <status>` | The server answered with any other status. |
| `NONE`, `no answer within 5 s` | No status arrived in time. The server may still have received the alert. |
| `NONE`, `connection refused` | Nothing is listening at that address. |
| `NONE`, `request failed (<code>)` | Another network error, for example `ENOTFOUND` for an unknown host name. |
| `NONE`, `bad webhook address` | `CCH_SLA_WEBHOOK` is not a usable `http` or `https` URL, or it carries a user name and password. Nothing was sent. |
| `NONE`, `could not run the name lookup` | The process that looks up the host name did not start or crashed. Nothing was sent, see [Limits](#limits). |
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

- **The tool is matched by time.** Nothing in a notification says which prompt it is about. The alert takes the newest note of the session that is between 4 seconds and 2 minutes old. When several prompts wait at once, each alert names one of them, not always in the order they are shown. The name can be that of another recent request when a second `PermissionRequest` hook of yours answers one of several prompts, when the note for the prompt could not be written, or when two terminals have the same session open. The title is "Claude needs your attention" when there is no such note, for example because typing delayed the alert for more than 2 minutes, and when the newest note cannot be read or marked as used.
- **Other wording is guessed from.** When a permission notification has a text the hook does not know, the title's tool (Bash, Write, Edit or Read) is a guess from keywords in it, and the guess can be wrong.
- **Redirects are followed.** When the webhook answers with a 307 or 308, the whole alert is sent again to the address it points to, which can be another server. After a 301, 302 or 303 the hook asks for the new address without the alert, and a 200 from there is still logged as `SENT`.
- **Proxies are up to Node.** The hook sends the alert with Node's own `fetch`, from the process Claude Code starts, so `NODE_USE_ENV_PROXY`, `--use-env-proxy`, `NO_PROXY`, a user name and password in the proxy address, `NODE_OPTIONS` and options on the command line work as they do for any other script in your Node version. A version without proxy support ignores the setting and connects directly.
- **The host name is looked up in a second Node process**, because Node cannot give up on a lookup that is stuck and a process can be stopped. It gets the exact question and the order of addresses in effect in the hook, never the webhook address. The name is asked for once. Where the hook may not start a process, for example under `node --permission`, an address with a host name fails with `could not run the name lookup`.
- **A replaced lookup can hold the hook for longer than 5 seconds.** When code loaded with `--require` or `--import` has replaced Node's `dns.lookup`, the hook leaves it in place and uses it in its own process, where it cannot be stopped. If it gets stuck, the hook still logs `no answer within 5 s` and prints `{}` on time, but its process may not end until the lookup does, or until Claude Code stops it at the 10 second timeout. The same goes for Node versions without `dns.getDefaultResultOrder()` (such as 18.16 and older).
- **`node --trace-tls` prints the webhook's host name**, though not the rest of the address.

## Data & privacy

The only network call is the POST to the webhook you configure, and only when `CCH_SLA_WEBHOOK` is set. The card carries the notification message (truncated to 200 chars), the name of the tool that needs permission, the project directory path, and a 6-char session id prefix; everything else stays in the local log. The hook does not read the input of the tool, so it sends, logs and notes none of it; the notification message is passed on as Claude Code wrote it and can name a file or a command.

## Uninstall

```
/plugin uninstall notify-permission@claude-code-hooks
```

A few empty files can stay behind in `~/.claude/notify-permission/`; the folder can be deleted.

---

Part of [claude-code-hooks](https://github.com/karanb192/claude-code-hooks).
