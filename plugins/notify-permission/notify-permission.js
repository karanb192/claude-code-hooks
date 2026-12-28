#!/usr/bin/env node
/**
 * Notification Hook - Sends Slack alerts when Claude needs user input.
 * Logs to: ~/.claude/hooks-logs/YYYY-MM-DD.jsonl
 *
 * Install as a plugin: /plugin install notify-permission@claude-code-hooks
 *
 * Or wire it up the classic way (copy the script somewhere, then in
 * .claude/settings.json):
 * {
 *   "hooks": {
 *     "Notification": [{
 *       "matcher": "permission_prompt|idle_prompt|elicitation_dialog",
 *       "hooks": [{ "type": "command", "command": "node /path/to/notify-permission.js", "timeout": 10 }]
 *     }]
 *   }
 * }
 *
 * Environment: CCH_SLA_WEBHOOK (Slack webhook URL)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Channel webhooks (Discord/Telegram coming soon)
const SLACK_WEBHOOK = process.env.CCH_SLA_WEBHOOK || '';

// Covers everything between handing over the alert and knowing its outcome. Keep it
// below the timeout in hooks/hooks.json, or the host stops the hook before it can log.
const WEBHOOK_DEADLINE_MS = 5000;
const TIMED_OUT = `no answer within ${WEBHOOK_DEADLINE_MS / 1000} s`;

const LOG_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude', 'hooks-logs');

function log(data) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), hook: 'notify-permission', ...data }) + '\n');
  } catch {}
}

function getNotificationType(data) {
  if (data.notification_type) return data.notification_type;
  const msg = (data.message || '').toLowerCase();
  if (msg.includes('permission') || msg.includes('approve')) return 'permission_prompt';
  if (msg.includes('idle') || msg.includes('waiting')) return 'idle_prompt';
  if (msg.includes('elicitation') || msg.includes('mcp')) return 'elicitation_dialog';
  return 'notification';
}

function getProjectName(cwd) {
  return cwd ? path.basename(cwd) : 'unknown';
}

function getShortSessionId(sessionId) {
  return sessionId ? sessionId.slice(0, 6) : '????';
}

function getEmoji(type) {
  return { permission_prompt: '🔐', idle_prompt: '💤', elicitation_dialog: '🔧' }[type] || '🔔';
}

function getTitle(type, message) {
  const msg = (message || '').toLowerCase();

  if (type === 'elicitation_dialog' || msg.includes('select') || msg.includes('choose') || msg.includes('which')) {
    return 'Claude needs your choice';
  }
  if (type === 'permission_prompt') {
    if (msg.includes('bash') || msg.includes('command')) return 'Claude needs permission (Bash)';
    if (msg.includes('write') || msg.includes('create file')) return 'Claude needs permission (Write)';
    if (msg.includes('edit') || msg.includes('modify')) return 'Claude needs permission (Edit)';
    if (msg.includes('read')) return 'Claude needs permission (Read)';
    return 'Claude needs your attention';
  }
  if (type === 'idle_prompt') return 'Claude is waiting for you';
  return 'Claude notification';
}

function formatMessage(message) {
  if (!message) return '_No details provided_';
  return message.length > 200 ? message.slice(0, 200) + '...' : message;
}

function isWebhookAddress(address) {
  try {
    const url = new URL(address);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

// The webhook address is a secret and Node puts it, or its host name, in error
// messages. Only the error code, a fixed word such as ENOTFOUND, is safe to log.
function describeFailure(error) {
  if (error.name === 'TimeoutError') return TIMED_OUT;
  const code = String(error.cause?.code || error.code || '');
  if (code === 'ECONNREFUSED') return 'connection refused';
  return /^[A-Z0-9_]+$/.test(code) ? `request failed (${code})` : 'request failed';
}

async function readStdin() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

// Runs in the process that postWithDeadline starts: posts stdin, prints the outcome.
async function postStdin() {
  const body = await readStdin();
  let outcome;
  try {
    const res = await fetch(SLACK_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      // Ends this process too when the hook that started it was killed.
      signal: AbortSignal.timeout(WEBHOOK_DEADLINE_MS),
    });
    outcome = res.ok ? { sent: true } : { sent: false, error: `HTTP ${res.status}` };
  } catch (e) {
    outcome = { sent: false, error: describeFailure(e) };
  }
  // The status is the server's answer. Exiting drops a body that may never end.
  process.stdout.write(JSON.stringify(outcome), () => process.exit(0));
}

// A separate process because an abort signal is not enough: Node cannot cancel a name
// lookup, and even process.exit() waits for one that is stuck. Killing a process works.
function postWithDeadline(payload) {
  const run = spawnSync(process.execPath, [...process.execArgv, __filename, '--post'], {
    input: JSON.stringify(payload),
    stdio: ['pipe', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: WEBHOOK_DEADLINE_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (run.stdout) return JSON.parse(run.stdout);
  return { sent: false, error: run.error?.code === 'ETIMEDOUT' ? TIMED_OUT : 'could not run the sender' };
}

async function sendSlack(data, type) {
  if (!SLACK_WEBHOOK) return { channel: 'slack', sent: false, reason: 'no webhook' };
  if (!isWebhookAddress(SLACK_WEBHOOK)) return { channel: 'slack', sent: false, error: 'bad webhook address' };

  const payload = {
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${getEmoji(type)} ${getTitle(type, data.message)}`, emoji: true },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Project:*\n\`${getProjectName(data.cwd)}\`` },
          { type: 'mrkdwn', text: `*Session:*\n\`${getShortSessionId(data.session_id)}\`` },
        ],
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Details:*\n${formatMessage(data.message)}` },
      },
      {
        type: 'context',
        elements: [
          { type: 'mrkdwn', text: `📁 \`${data.cwd || 'unknown'}\`` },
          { type: 'mrkdwn', text: `🕐 ${new Date().toLocaleTimeString()}` },
        ],
      },
    ],
  };

  return { channel: 'slack', ...postWithDeadline(payload) };
}

async function sendAll(data, type) {
  return Promise.all([sendSlack(data, type)]);
}

async function main() {
  const input = await readStdin();

  try {
    const data = JSON.parse(input);
    if (data.hook_event_name !== 'Notification') return console.log('{}');

    log({ level: 'INPUT', notification_type: data.notification_type, message: data.message, session_id: data.session_id });

    const type = getNotificationType(data);
    const results = await sendAll(data, type);

    const sent = results.filter(r => r.sent).map(r => r.channel);
    const failed = results.filter(r => !r.sent && r.error);

    log({ level: sent.length ? 'SENT' : 'NONE', type, sent, failed, session_id: data.session_id });
    console.log('{}');
  } catch (e) {
    log({ level: 'ERROR', error: e.message });
    console.log('{}');
  }
}

if (require.main === module) {
  if (process.argv.includes('--post')) postStdin();
  else main();
} else {
  module.exports = {
    SLACK_WEBHOOK,
    WEBHOOK_DEADLINE_MS,
    getNotificationType,
    getProjectName,
    getShortSessionId,
    getEmoji,
    getTitle,
    formatMessage,
    sendSlack,
    sendAll,
  };
}
