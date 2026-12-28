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
const { spawn } = require('child_process');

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

// Long enough not to occur in ordinary text, short enough that what is left of a cut
// off token is of no use.
const FRAGMENT = 16;

// Only A to Z: toLowerCase() can change the length of other text, and positions in the
// result have to match the original.
const lowerCase = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function describeWebhook(address) {
  const [, authority, tail] = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)(.*)$/s.exec(lowerCase(address.trim()));
  const fragments = new Set();
  for (let i = 0; i + FRAGMENT <= tail.length; i++) fragments.add(tail.slice(i, i + FRAGMENT));
  return { host: authority.slice(authority.lastIndexOf('@') + 1).replace(/:[^:\]]*$/, ''), fragments };
}

const WEBHOOK = describeWebhook(SLACK_WEBHOOK);

function hostSpans(text, host) {
  const spans = [];
  let previousEnd = 0;
  for (let at = text.indexOf(host); host && at !== -1; at = text.indexOf(host, at + host.length)) {
    let start = at;
    let end = at + host.length;
    // A one-word host such as "localhost" or "chat" can also be a word or a folder name.
    if (!/[.:]/.test(host) && !/(?:\/\/|@)$/.test(text.slice(Math.max(0, at - 2), at))) continue;
    if (/[:/?#]/.test(text.charAt(end))) {
      while (end < text.length && !/[\s"'<>]/.test(text[end])) end++;
    } else if (/[\w-]/.test(text.charAt(end)) || /[\w.-]/.test(text.charAt(at - 1))) {
      continue;
    }
    if (text[at - 1] === '@') {
      while (start > previousEnd && !/[\s/]/.test(text[start - 1])) start--;
    }
    spans.push([start, end]);
    previousEnd = end;
    at = end - host.length;
  }
  return spans;
}

// For every value that comes from the notification: a notification can quote the webhook
// address, which must not reach the log or the alert.
function redact(value) {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') return `[${typeof value}]`;

  const text = lowerCase(value);
  const spans = hostSpans(text, WEBHOOK.host);
  for (let i = 0; WEBHOOK.fragments.size && i + FRAGMENT <= text.length; i++) {
    if (WEBHOOK.fragments.has(text.slice(i, i + FRAGMENT))) spans.push([i, i + FRAGMENT]);
  }
  spans.sort((a, b) => a[0] - b[0]);

  let result = '';
  let done = 0;
  for (const [start, end] of spans) {
    if (start >= done) result += `${value.slice(done, start)}[webhook]`;
    done = Math.max(done, end);
  }
  return result + value.slice(done);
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

// Runs in the process that postWithDeadline starts: posts what stdin asks for and
// prints the outcome.
async function postStdin() {
  let outcome;
  try {
    const { webhook, payload } = JSON.parse(await readStdin());
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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

// What decides whether and how Node reaches a server. The rest of the environment can
// hold credentials, and Node prints a child's whole environment under NODE_DEBUG.
const SENDER_ENV = [
  'HOME', 'USERPROFILE', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF',
];
const isProxySetting = (name) => /proxy$/i.test(name);
// An '@' in a proxy address means it carries a user name or password.
const hasCredentials = (name) => isProxySetting(name) && process.env[name].includes('@');

const USE_ENV_PROXY = /^--use[-_]env[-_]proxy$/;
const nodeOptions = () => (process.env.NODE_OPTIONS || '').split(/\s+/);
const usesEnvProxy = () => process.env.NODE_USE_ENV_PROXY === '1'
  || [...process.execArgv, ...nodeOptions()].some((option) => USE_ENV_PROXY.test(option));
// Code loaded this way can route requests through a proxy that it reads from the environment.
const preloadsCode = () => nodeOptions().some((option) => /^(?:-r|--require|--import)(?:=|$)/.test(option));

// The sender would not see such a proxy and would go around it.
function needsProxyCredentials() {
  return (usesEnvProxy() || preloadsCode()) && Object.keys(process.env).some(hasCredentials);
}

function senderEnv() {
  const names = Object.keys(process.env).filter((name) => SENDER_ENV.includes(name) || (isProxySetting(name) && !hasCredentials(name)));
  const env = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  // The option may have been given on the command line, which the sender does not get.
  return usesEnvProxy() ? { ...env, NODE_USE_ENV_PROXY: '1' } : env;
}

// A separate process because an abort signal is not enough: Node cannot cancel a name
// lookup, and even process.exit() waits for one that is stuck. Killing a process works.
// The address travels through the pipe only. Arguments, environment and spawnSync's
// input option are all things Node prints when it describes a child.
function postWithDeadline(payload) {
  return new Promise((resolve) => {
    const notRun = { sent: false, error: 'could not run the sender' };
    const child = spawn(process.execPath, [__filename, '--post'], {
      env: senderEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: WEBHOOK_DEADLINE_MS,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolve(notRun));
    child.on('close', () => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(child.killed ? { sent: false, error: TIMED_OUT } : notRun);
      }
    });
    // Writing to a sender that already ended fails here; 'close' reports the outcome.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ webhook: SLACK_WEBHOOK, payload }));
  });
}

async function sendSlack(data, type) {
  if (!SLACK_WEBHOOK) return { channel: 'slack', sent: false, reason: 'no webhook' };
  if (!isWebhookAddress(SLACK_WEBHOOK)) return { channel: 'slack', sent: false, error: 'bad webhook address' };
  if (needsProxyCredentials()) return { channel: 'slack', sent: false, error: 'proxy with credentials is not supported' };

  // Before anything is cut to length, so that no part of an address is left at the cut.
  const message = redact(data.message);
  const cwd = redact(data.cwd);
  const sessionId = redact(data.session_id);

  const payload = {
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${getEmoji(type)} ${getTitle(type, data.message)}`, emoji: true },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Project:*\n\`${getProjectName(cwd)}\`` },
          { type: 'mrkdwn', text: `*Session:*\n\`${getShortSessionId(sessionId)}\`` },
        ],
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Details:*\n${formatMessage(message)}` },
      },
      {
        type: 'context',
        elements: [
          { type: 'mrkdwn', text: `📁 \`${cwd || 'unknown'}\`` },
          { type: 'mrkdwn', text: `🕐 ${new Date().toLocaleTimeString()}` },
        ],
      },
    ],
  };

  return { channel: 'slack', ...(await postWithDeadline(payload)) };
}

async function sendAll(data, type) {
  return Promise.all([sendSlack(data, type)]);
}

async function main() {
  const input = await readStdin();

  try {
    const data = JSON.parse(input);
    if (data.hook_event_name !== 'Notification') return console.log('{}');

    const session_id = redact(data.session_id);
    log({ level: 'INPUT', notification_type: redact(data.notification_type), message: redact(data.message), session_id });

    const type = getNotificationType(data);
    const results = await sendAll(data, type);

    const sent = results.filter(r => r.sent).map(r => r.channel);
    const failed = results.filter(r => !r.sent && r.error);

    log({ level: sent.length ? 'SENT' : 'NONE', type: redact(type), sent, failed, session_id });
    console.log('{}');
  } catch (e) {
    // The message of an error can quote the input, so only its kind is logged.
    log({ level: 'ERROR', error: e instanceof SyntaxError ? 'input is not valid JSON' : `could not handle the notification (${e.name})` });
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
