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
 *     }],
 *     "PermissionRequest": [{
 *       "hooks": [{ "type": "command", "command": "node /path/to/notify-permission.js", "timeout": 10, "async": true }]
 *     }]
 *   }
 * }
 *
 * Only Notification sends an alert. Without PermissionRequest the alert for a permission
 * prompt cannot name the tool. Leave PermissionRequest out before Claude Code 2.0.45: a
 * version that does not know it ignores the whole settings file.
 *
 * Environment: CCH_SLA_WEBHOOK (Slack webhook URL)
 */

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Channel webhooks (Discord/Telegram coming soon)
const SLACK_WEBHOOK = process.env.CCH_SLA_WEBHOOK || '';

// Covers everything from the name lookup to the status of the answer. Keep it below the
// timeout in hooks/hooks.json, or the host stops the hook before it can log.
const WEBHOOK_DEADLINE_MS = 5000;
const TIMED_OUT = `no answer within ${WEBHOOK_DEADLINE_MS / 1000} s`;

const CLAUDE_DIR = path.join(process.env.HOME || process.env.USERPROFILE || require('os').homedir(), '.claude');
const LOG_DIR = path.join(CLAUDE_DIR, 'hooks-logs');

// PermissionRequest knows the tool, but it also runs for calls that never leave a prompt
// waiting. So it only writes a note, and the Notification that follows about 6 seconds later
// takes the note and sends the one alert.
const NOTE_DIR = path.join(CLAUDE_DIR, 'notify-permission');
// The alert for a younger note is still to come.
const NOTE_MIN_AGE_MS = 4000;
// Typing in the terminal delays the alert. After this long, a note more likely belongs to a
// prompt that was answered.
const NOTE_MAX_AGE_MS = 2 * 60 * 1000;
const UNNAMED = '-';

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

// The name of a note is all it says, so it is written in one step. Only the tool's name goes
// in: its input can hold a secret. A tool's name has no dot, so a copy with an ending of its
// own, as sync programs make them, does not fit.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const NOTE_NAME = /^(taken\.)?([0-9a-f]{16})\.([1-9]\d{12})\.[1-9]\d{0,9}\.([A-Za-z0-9_-]{1,128})$/;

// A note outlives the setting of the webhook. Without that, the hook cannot recognise a piece
// of the address in a note any more, so none may get in, not even as a hash.
const quotesWebhook = (text) => redact(text) !== text;

// A note is for one session and one webhook: what was noted for one destination is not sent to
// another. The address is the key of the digest, so there is no key to store, and the name of
// a note does not give the address away.
// Without a session id, a note of one project could name the tool in the alert of another.
function noteOwner(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || quotesWebhook(sessionId)) return undefined;
  // As UTF-8, ids that differ only in half a character would be the same.
  return crypto.createHmac('sha256', SLACK_WEBHOOK).update(sessionId, 'utf16le').digest('hex').slice(0, 16);
}

function createEmpty(file) {
  fs.writeFileSync(path.join(NOTE_DIR, file), '', { flag: 'wx' });
}

// The name alone does not make a file a note: the hook writes nothing but empty files, each
// with one name. A file with a second name (hard link) belongs to something else.
function isOwnFile(file) {
  const stats = fs.lstatSync(path.join(NOTE_DIR, file));
  return stats.isFile() && stats.size === 0 && stats.nlink === 1;
}

function listNotes() {
  const notes = [];
  for (const file of fs.readdirSync(NOTE_DIR)) {
    const [, mark, owner, askedAt, tool] = NOTE_NAME.exec(file) || [];
    if (owner) notes.push({ file, isMark: Boolean(mark), owner, age: Date.now() - askedAt, tool });
  }
  return notes;
}

function writeNote(data) {
  const owner = noteOwner(data.session_id);
  if (!owner) return;
  // An unusable name still needs a note, or the alert would take an older one.
  const name = data.tool_name;
  const tool = typeof name === 'string' && TOOL_NAME.test(name) && !quotesWebhook(name) ? name : UNNAMED;
  const askedAt = Math.round(Date.now() - process.uptime() * 1000);
  fs.mkdirSync(NOTE_DIR, { recursive: true });
  createEmpty(`${owner}.${askedAt}.${process.pid}.${tool}`);

  for (const { file, age } of listNotes()) {
    if (Math.abs(age) <= NOTE_MAX_AGE_MS) continue;
    try {
      if (isOwnFile(file)) fs.unlinkSync(path.join(NOTE_DIR, file));
    } catch {
      // Another prompt removed it, or the next one tries again.
    }
  }
}

// Two alerts can want the same note at the same moment. Only one of them can create the mark.
// Removing the note would not decide it: on macOS both removals can succeed.
// Returns false only when another alert has the note, and throws on every other failure.
function claim({ file }) {
  const mark = `taken.${file}`;
  if (!isOwnFile(file)) throw new Error('not a note');
  try {
    createEmpty(mark);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST' && isOwnFile(mark)) return false;
    throw e;
  }
}

// Prompts are shown in the order they were asked, so while any of them waits, the newest one
// does. Each note serves one alert: two prompts at once give two alerts with one tool each.
// An older note counts only when another alert has the newer ones. After any other failure
// it is not certain which prompt waits, and then the alert names no tool.
function takeNote(sessionId) {
  const owner = noteOwner(sessionId);
  if (!owner) return undefined;
  try {
    const taken = listNotes()
      .filter((note) => !note.isMark && note.owner === owner && note.age >= NOTE_MIN_AGE_MS && note.age <= NOTE_MAX_AGE_MS)
      .sort((a, b) => a.age - b.age)
      .find(claim);
    return taken && taken.tool !== UNNAMED ? taken.tool : undefined;
  } catch {
    return undefined;
  }
}

function getTool(data, type) {
  if (type !== 'permission_prompt' || typeof data.message !== 'string') return undefined;
  // Older versions of Claude Code name the tool here.
  const [, named] = /^Claude needs your permission to use (.+)$/.exec(data.message) || [];
  if (named) return named;
  // Any other text is about something that has no note, such as a sandboxed command that
  // wants network access.
  // An alert that cannot be sent leaves the note to the next one.
  return data.message === 'Claude needs your permission' && isWebhookAddress(SLACK_WEBHOOK) ? takeNote(data.session_id) : undefined;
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

function getTitle(type, message, tool) {
  const msg = (message || '').toLowerCase();

  if (tool === 'AskUserQuestion') return 'Claude needs your choice';
  // Slack refuses a header of more than 150 characters, and with it the alert.
  if (tool) return `Claude needs permission (${[...tool].slice(0, 100).join('')})`;

  if (type === 'elicitation_dialog' || msg.includes('select') || msg.includes('choose') || msg.includes('which')) {
    return 'Claude needs your choice';
  }
  if (type === 'permission_prompt') {
    if (msg.includes('network access')) return 'Claude needs permission (network access)';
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

const LOOKUP_NOT_RUN = 'LOOKUP_NOT_RUN';

// The webhook address is a secret and Node puts it, or its host name, in error
// messages. Only the error code, a fixed word such as ENOTFOUND, is safe to log.
function describeFailure(error) {
  if (error.name === 'TimeoutError') return TIMED_OUT;
  const code = String(error.cause?.code || error.code || '');
  if (code === 'ECONNREFUSED') return 'connection refused';
  if (code === LOOKUP_NOT_RUN) return 'could not run the name lookup';
  return /^[A-Z0-9_]+$/.test(code) ? `request failed (${code})` : 'request failed';
}

async function readStdin() {
  let input = '';
  process.stdin.setEncoding('utf8'); // don't split multibyte chars across chunks
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

// Node cannot cancel a name lookup, and even process.exit() waits for one that is stuck.
// Killing a process works, so Node's own lookup runs in one. The answer depends on the
// arguments and on the order of addresses in effect here. The other process gets both, and no
// further option: it must not work them out from the environment, which code can change after
// Node has read it.
function lookupInOwnProcess(hostname, options, callback) {
  if (typeof options === 'function') return lookupInOwnProcess(hostname, {}, options);

  let child;
  let stdout = '';
  const kill = () => child?.kill('SIGKILL');
  const finish = () => {
    process.off('exit', kill);
    let answer;
    try {
      answer = JSON.parse(stdout);
    } catch {
      answer = { code: LOOKUP_NOT_RUN };
    }
    if (answer.code) callback(Object.assign(new Error('name lookup failed'), { code: answer.code }));
    else callback(null, ...answer.result);
  };

  const { CCH_SLA_WEBHOOK, ...env } = process.env;
  try {
    child = spawn(process.execPath, [`--dns-result-order=${dns.getDefaultResultOrder()}`, __filename, '--lookup'], {
      env: { ...env, NODE_OPTIONS: '' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child.on('error', () => {});
    // Writing to a process that already ended fails here; 'close' reports the outcome.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ hostname, options }));
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('close', finish);
    process.on('exit', kill);
  } catch {
    process.nextTick(finish);
  }
}

// Runs in the process that lookupInOwnProcess starts.
async function answerLookup() {
  const { hostname, options } = JSON.parse(await readStdin());
  dns.lookup(hostname, options, (error, ...result) => {
    const answer = JSON.stringify(error ? { code: error.code || LOOKUP_NOT_RUN } : { result });
    process.stdout.write(answer, () => process.exit(0));
  });
}

// Code loaded at start can replace the lookup, and only this process has that code. It stays
// in place and is asked once: a check in another process first would be a second question,
// and a resolver may answer that one differently. Such a lookup cannot be stopped.
function canRunInOwnProcess(lookup) {
  // Node's lookup uses this internal class, which other code cannot reach.
  const isNodesOwn = /\bGetAddrInfoReqWrap\b/.test(Function.prototype.toString.call(lookup));
  return isNodesOwn && typeof dns.getDefaultResultOrder === 'function';
}

// The request is made in this process and by plain fetch, so Node alone decides whether it
// goes through a proxy, from the command line, NODE_OPTIONS and the environment. Do not move
// it to another process or work out the proxy here: both can differ from what Node does.
async function post(payload) {
  try {
    const signal = AbortSignal.timeout(WEBHOOK_DEADLINE_MS);
    // Preloaded code can replace fetch with one that ignores the signal.
    const deadline = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const res = await Promise.race([deadline, fetch(SLACK_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })]);
    return res.ok ? { sent: true } : { sent: false, error: `HTTP ${res.status}` };
  } catch (e) {
    return { sent: false, error: describeFailure(e) };
  }
}

async function sendSlack(data, type, tool) {
  if (!SLACK_WEBHOOK) return { channel: 'slack', sent: false, reason: 'no webhook' };
  if (!isWebhookAddress(SLACK_WEBHOOK)) return { channel: 'slack', sent: false, error: 'bad webhook address' };

  // Before anything is cut to length, so that no part of an address is left at the cut.
  const message = redact(data.message);
  const cwd = redact(data.cwd);
  const sessionId = redact(data.session_id);

  const payload = {
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${getEmoji(type)} ${getTitle(type, data.message, redact(tool))}`, emoji: true },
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

  return { channel: 'slack', ...(await post(payload)) };
}

async function sendAll(data, type, tool) {
  return Promise.all([sendSlack(data, type, tool)]);
}

async function main() {
  // Under NODE_DEBUG, Node prints request addresses and the environment of child processes.
  process.stderr.write = () => true;
  if (canRunInOwnProcess(dns.lookup)) dns.lookup = lookupInOwnProcess;

  const input = await readStdin();

  try {
    const data = JSON.parse(input);
    if (data.hook_event_name === 'PermissionRequest' && isWebhookAddress(SLACK_WEBHOOK)) writeNote(data);
    if (data.hook_event_name !== 'Notification') return console.log('{}');

    const session_id = redact(data.session_id);
    log({ level: 'INPUT', notification_type: redact(data.notification_type), message: redact(data.message), session_id });

    const type = getNotificationType(data);
    const tool = getTool(data, type);
    const results = await sendAll(data, type, tool);

    const sent = results.filter(r => r.sent).map(r => r.channel);
    const failed = results.filter(r => !r.sent && r.error);

    log({ level: sent.length ? 'SENT' : 'NONE', type: redact(type), tool: redact(tool), sent, failed, session_id });
    console.log('{}');
  } catch (e) {
    // The message of an error can quote the input, so only its kind is logged.
    log({ level: 'ERROR', error: e instanceof SyntaxError ? 'input is not valid JSON' : `could not handle the notification (${e.name})` });
    console.log('{}');
  }
}

if (require.main === module) {
  if (process.argv.includes('--lookup')) answerLookup();
  // The status is the server's answer. Exiting drops a body that may never end.
  else main().then(() => process.stdout.write('', () => process.exit(0)));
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
