#!/usr/bin/env node
/**
 * Tests for notify-permission.js
 *
 * Run: node --test plugins/notify-permission/tests/notify-permission.test.js
 * Or:  npm test
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

// Hermetic: never inherit a real webhook from the developer's shell. The hook
// module reads CCH_SLA_WEBHOOK at require time, so scrub it before requiring.
delete process.env.CCH_SLA_WEBHOOK;

const {
  SLACK_WEBHOOK,
  WEBHOOK_DEADLINE_MS,
  getNotificationType,
  getProjectName,
  getShortSessionId,
  getEmoji,
  getTitle,
  formatMessage,
  sendSlack,
} = require('../notify-permission.js');

const SCRIPT_PATH = path.join(__dirname, '../notify-permission.js');
const CONDITIONS_PATH = path.join(__dirname, 'fixtures', 'webhook-conditions.js');

// ─────────────────────────────────────────────────────────────────────────────
// Test helpers
// ─────────────────────────────────────────────────────────────────────────────
// Only decides when a hook that hangs is declared hung. No test expects a run to
// finish near it, so a busy machine does not turn it into a failure.
const HUNG_AFTER_MS = 30000;
const LONG_DEADLINE_MS = 25000;
const SHORT_DEADLINE_MS = 1000;

// The environment is built from nothing: a real webhook, a proxy or NODE_OPTIONS in
// the developer's shell must not reach the hook.
function runScript(input, env = {}, args = [SCRIPT_PATH]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-'));
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env },
    });
    let stdout = '';
    let stderr = '';
    let hung = false;
    const watchdog = setTimeout(() => { hung = true; child.kill('SIGKILL'); }, HUNG_AFTER_MS);

    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(watchdog);
      const logDir = path.join(home, '.claude', 'hooks-logs');
      const logText = fs.existsSync(logDir)
        ? fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('')
        : '';
      fs.rmSync(home, { recursive: true, force: true });
      resolve({ code, hung, elapsed: Date.now() - startedAt, stdout: stdout.trim(), stderr, logText, log: logText.split('\n').filter(Boolean).map((l) => JSON.parse(l)) });
    });

    child.stdin.end(input);
  });
}

async function runHook(hookData) {
  const run = await runScript(JSON.stringify(hookData));
  return { ...run, output: JSON.parse(run.stdout || '{}') };
}

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - getNotificationType
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: getNotificationType()', () => {
  it('uses notification_type from hook data when available', () => {
    assert.strictEqual(getNotificationType({ notification_type: 'permission_prompt' }), 'permission_prompt');
    assert.strictEqual(getNotificationType({ notification_type: 'idle_prompt' }), 'idle_prompt');
    assert.strictEqual(getNotificationType({ notification_type: 'elicitation_dialog' }), 'elicitation_dialog');
  });

  it('detects permission_prompt from message', () => {
    assert.strictEqual(getNotificationType({ message: 'Permission needed' }), 'permission_prompt');
    assert.strictEqual(getNotificationType({ message: 'Please approve' }), 'permission_prompt');
  });

  it('detects idle_prompt from message', () => {
    assert.strictEqual(getNotificationType({ message: 'Claude idle' }), 'idle_prompt');
    assert.strictEqual(getNotificationType({ message: 'Waiting for input' }), 'idle_prompt');
  });

  it('detects elicitation_dialog from message', () => {
    assert.strictEqual(getNotificationType({ message: 'elicitation required' }), 'elicitation_dialog');
    assert.strictEqual(getNotificationType({ message: 'MCP tool needs input' }), 'elicitation_dialog');
  });

  it('returns notification for unknown', () => {
    assert.strictEqual(getNotificationType({ message: 'Hello' }), 'notification');
    assert.strictEqual(getNotificationType({}), 'notification');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - getProjectName
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: getProjectName()', () => {
  it('extracts project name from path', () => {
    assert.strictEqual(getProjectName('/Users/dev/projects/my-app'), 'my-app');
    assert.strictEqual(getProjectName('/home/user/code/api-server'), 'api-server');
  });

  it('handles root path', () => {
    assert.strictEqual(getProjectName('/'), '');
  });

  it('handles null/undefined', () => {
    assert.strictEqual(getProjectName(null), 'unknown');
    assert.strictEqual(getProjectName(undefined), 'unknown');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - getShortSessionId
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: getShortSessionId()', () => {
  it('returns first 6 chars', () => {
    assert.strictEqual(getShortSessionId('a1b2c3d4e5f6'), 'a1b2c3');
    assert.strictEqual(getShortSessionId('123456789'), '123456');
  });

  it('handles short session IDs', () => {
    assert.strictEqual(getShortSessionId('abc'), 'abc');
  });

  it('handles null/undefined', () => {
    assert.strictEqual(getShortSessionId(null), '????');
    assert.strictEqual(getShortSessionId(undefined), '????');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - getEmoji
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: getEmoji()', () => {
  it('returns correct emoji for each type', () => {
    assert.strictEqual(getEmoji('permission_prompt'), '🔐');
    assert.strictEqual(getEmoji('idle_prompt'), '💤');
    assert.strictEqual(getEmoji('elicitation_dialog'), '🔧');
  });

  it('returns default for unknown type', () => {
    assert.strictEqual(getEmoji('unknown'), '🔔');
    assert.strictEqual(getEmoji('notification'), '🔔');
    assert.strictEqual(getEmoji(null), '🔔');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - getTitle
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: getTitle()', () => {
  it('returns choice title for elicitation_dialog', () => {
    assert.strictEqual(getTitle('elicitation_dialog', 'anything'), 'Claude needs your choice');
  });

  it('infers choice from message content', () => {
    assert.strictEqual(getTitle('permission_prompt', 'Please select an option'), 'Claude needs your choice');
    assert.strictEqual(getTitle('permission_prompt', 'Choose which one'), 'Claude needs your choice');
    assert.strictEqual(getTitle('permission_prompt', 'Which library?'), 'Claude needs your choice');
  });

  it('returns tool-specific permission titles', () => {
    assert.strictEqual(getTitle('permission_prompt', 'Run bash command'), 'Claude needs permission (Bash)');
    assert.strictEqual(getTitle('permission_prompt', 'Write to file'), 'Claude needs permission (Write)');
    assert.strictEqual(getTitle('permission_prompt', 'Edit the code'), 'Claude needs permission (Edit)');
    assert.strictEqual(getTitle('permission_prompt', 'Read config'), 'Claude needs permission (Read)');
  });

  it('returns generic attention title for unknown permission_prompt', () => {
    assert.strictEqual(getTitle('permission_prompt', 'Do something'), 'Claude needs your attention');
    assert.strictEqual(getTitle('permission_prompt', 'Claude Code needs your attention'), 'Claude needs your attention');
  });

  it('returns idle title', () => {
    assert.strictEqual(getTitle('idle_prompt', 'anything'), 'Claude is waiting for you');
  });

  it('returns default for unknown type', () => {
    assert.strictEqual(getTitle('unknown', 'anything'), 'Claude notification');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - formatMessage
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: formatMessage()', () => {
  it('returns message as-is if short', () => {
    assert.strictEqual(formatMessage('Hello world'), 'Hello world');
  });

  it('truncates long messages', () => {
    const longMsg = 'x'.repeat(250);
    const result = formatMessage(longMsg);
    assert.ok(result.length <= 203); // 200 + '...'
    assert.ok(result.endsWith('...'));
  });

  it('handles null/undefined', () => {
    assert.strictEqual(formatMessage(null), '_No details provided_');
    assert.strictEqual(formatMessage(undefined), '_No details provided_');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unit Tests - sendSlack
// ─────────────────────────────────────────────────────────────────────────────
describe('Unit: sendSlack()', () => {
  it('returns no webhook when CCH_SLA_WEBHOOK not set', async () => {
    // SLACK_WEBHOOK is empty string when env var not set
    const result = await sendSlack({ message: 'test' }, 'permission_prompt');
    assert.strictEqual(result.sent, false);
    assert.strictEqual(result.reason, 'no webhook');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration Tests
// ─────────────────────────────────────────────────────────────────────────────
describe('Integration: stdin/stdout hook flow', () => {
  it('returns {} for Notification event', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'Notification',
      message: 'Permission needed',
      session_id: 'abc123',
      cwd: '/tmp/my-project',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for non-Notification event', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('returns {} for any notification type (filtering via matchers)', async () => {
    const { code, output } = await runHook({
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      message: 'Claude needs permission',
    });
    assert.strictEqual(code, 0);
    assert.deepStrictEqual(output, {});
  });

  it('handles malformed JSON gracefully', async () => {
    const { code, stdout } = await runScript('not json');
    assert.strictEqual(code, 0);
    assert.strictEqual(stdout, '{}');
  });

  it('logs NONE without a failure when no webhook is set', async () => {
    const { log } = await runHook({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'x' });
    const outcome = log[log.length - 1];
    assert.strictEqual(outcome.level, 'NONE');
    assert.deepStrictEqual(outcome.failed, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Webhook delivery, against servers on 127.0.0.1
// ─────────────────────────────────────────────────────────────────────────────
const SECRET = 'T000/B000/made-up-secret-token';
const NOTIFICATION = {
  hook_event_name: 'Notification',
  notification_type: 'permission_prompt',
  message: 'Claude needs your permission to use Bash',
  session_id: 'abc123def',
  cwd: '/tmp/my-project',
};

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

// Resolves once every client has disconnected, which includes a process left behind.
const closed = (server) => new Promise((resolve) => server.close(resolve));

async function notify(webhook, deadline, { env, message, stuckLookup, args } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-conditions-'));
  const preload = path.join(dir, 'preload.js');
  const record = path.join(dir, 'processes.jsonl');
  fs.writeFileSync(preload, `require(${JSON.stringify(CONDITIONS_PATH)})(${JSON.stringify({ deadline, stuckLookup, record })});`);
  try {
    const run = await runScript(JSON.stringify({ ...NOTIFICATION, ...(message && { message }) }), {
      CCH_SLA_WEBHOOK: webhook,
      OTHER_CREDENTIAL: 'made-up-credential',
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      ...env,
    }, args);
    const processes = fs.readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { ...run, senders: processes.filter((p) => p.argv.includes('--post')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MARKERS = ['made-up-secret', 'made-up-credential', 'T000', '127.0.0.1', 'localhost', 'hooks.example'];

// The address belongs in the request and nowhere else.
function assertNothingLeaked(run) {
  const places = { stdout: run.stdout, stderr: run.stderr, log: run.logText, sender: JSON.stringify(run.senders) };
  for (const [place, text] of Object.entries(places)) {
    for (const marker of MARKERS) {
      const at = text.indexOf(marker);
      assert.ok(at === -1, `${marker} appears in ${place}: ${text.slice(Math.max(0, at - 80), at + 80)}`);
    }
  }
}

function assertOutcome(run, level, failure) {
  assert.ok(!run.hung, 'the hook was still running and had to be killed');
  assert.strictEqual(run.code, 0);
  assert.strictEqual(run.stdout, '{}');

  const outcome = run.log[run.log.length - 1];
  assert.strictEqual(outcome.level, level);
  assert.deepStrictEqual(outcome.sent, level === 'SENT' ? ['slack'] : []);
  assert.deepStrictEqual(outcome.failed.map((f) => f.error), failure ? [failure] : []);
  assertNothingLeaked(run);
}

const TIMED_OUT = `no answer within ${WEBHOOK_DEADLINE_MS / 1000} s`;

describe('Webhook: every outcome ends the hook and is logged as what it was', { timeout: 10 * HUNG_AFTER_MS }, () => {
  it('logs SENT when the server accepts the alert', async () => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { requests.push({ method: req.method, url: req.url, body }); res.end('ok'); });
    });
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS);
    await closed(server);

    assertOutcome(run, 'SENT');
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0].method, 'POST');
    assert.strictEqual(requests[0].url, `/${SECRET}`);
    assert.match(JSON.stringify(JSON.parse(requests[0].body).blocks), /Claude needs your permission to use Bash/);
  });

  it('logs the status when the server refuses the alert', async () => {
    const server = http.createServer((req, res) => { res.statusCode = 404; res.end('no_service'); });
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS);
    await closed(server);
    assertOutcome(run, 'NONE', 'HTTP 404');
  });

  it('logs a refused connection', async () => {
    const server = net.createServer();
    const port = await listen(server);
    await closed(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS);
    assertOutcome(run, 'NONE', 'connection refused');
  });

  it('gives up on a server that accepts the connection and never answers', async () => {
    const server = net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); });
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, SHORT_DEADLINE_MS);
    await closed(server);
    assertOutcome(run, 'NONE', TIMED_OUT);
  });

  for (const [status, level, failure] of [[200, 'SENT'], [500, 'NONE', 'HTTP 500']]) {
    it(`takes the ${status} status as the answer when the response body never ends`, async () => {
      const server = http.createServer((req, res) => {
        req.resume();
        res.writeHead(status, { 'Content-Length': '100' });
        res.write('partial');
      });
      const port = await listen(server);
      const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS);
      await closed(server);
      assertOutcome(run, level, failure);
      assert.ok(run.elapsed < LONG_DEADLINE_MS, 'the hook waited for the body until its deadline');
    });
  }

  it('gives up on a name lookup that never returns', { skip: process.platform === 'win32' && 'needs mkfifo' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-fifo-'));
    const fifo = path.join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    try {
      const run = await notify(`http://localhost:49151/${SECRET}`, SHORT_DEADLINE_MS, { stuckLookup: fifo });
      assertOutcome(run, 'NONE', TIMED_OUT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const [what, address] of [
    ['cannot be parsed', `hooks.example/${SECRET}`],
    ['has an invalid port', `https://hooks.example:port/${SECRET}`],
    ['is not http or https', `ftp://hooks.example/${SECRET}`],
    ['carries a user name and password', `https://user:made-up-secret@hooks.example/${SECRET}`],
  ]) {
    it(`logs a bad address, and not the address, when it ${what}`, async () => {
      assertOutcome(await notify(address, LONG_DEADLINE_MS), 'NONE', 'bad webhook address');
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The webhook address appears in the request and nowhere else
// ─────────────────────────────────────────────────────────────────────────────
describe('Webhook: the address stays out of output, log and process descriptions', { timeout: 20 * HUNG_AFTER_MS }, () => {
  const DEBUG_SETTINGS = {
    'NODE_DEBUG=child_process': { NODE_DEBUG: 'child_process' },
    'every NODE_DEBUG section': { NODE_DEBUG: '*', NODE_DEBUG_NATIVE: 'SPAWNSYNC,PROCESSWRAP,PIPEWRAP,STREAM' },
  };
  const CASES = {
    accepted: { level: 'SENT', server: () => http.createServer((req, res) => { req.resume(); res.end('ok'); }) },
    refused: { level: 'NONE', failure: 'HTTP 404', server: () => http.createServer((req, res) => { req.resume(); res.statusCode = 404; res.end(); }) },
    'connection refused': { level: 'NONE', failure: 'connection refused' },
    'never answered': {
      level: 'NONE',
      failure: TIMED_OUT,
      deadline: SHORT_DEADLINE_MS,
      server: () => net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); }),
    },
    'answered without an end': {
      level: 'SENT',
      server: () => http.createServer((req, res) => { req.resume(); res.writeHead(200, { 'Content-Length': '100' }); res.write('partial'); }),
    },
    'a bad address': { level: 'NONE', failure: 'bad webhook address', address: `hooks.example/${SECRET}` },
  };

  for (const [setting, env] of Object.entries(DEBUG_SETTINGS)) {
    for (const [name, { level, failure, server, address, deadline = LONG_DEADLINE_MS }] of Object.entries(CASES)) {
      it(`with ${setting}, alert: ${name}`, async () => {
        const target = server ? server() : net.createServer();
        const port = await listen(target);
        if (!server) await closed(target);
        const run = await notify(address || `http://127.0.0.1:${port}/${SECRET}`, deadline, { env });
        if (server) await closed(target);
        // Proves that Node did describe the child, so that the absence below means something.
        if (!address) assert.match(run.stderr, /CHILD_PROCESS/);
        assertOutcome(run, level, failure);
      });
    }
  }

  it('the posting process gets proxy settings, but not a proxy password', async () => {
    const server = http.createServer((req, res) => { req.resume(); res.end('ok'); });
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS, {
      env: { HTTPS_PROXY: 'http://proxy.example:8080', https_proxy: 'http://user:made-up-credential@proxy.example:8080' },
    });
    await closed(server);
    assertOutcome(run, 'SENT');
    assert.strictEqual(run.senders.length, 1);
    assert.strictEqual(run.senders[0].env.HTTPS_PROXY, 'http://proxy.example:8080');
    assert.strictEqual(run.senders[0].env.https_proxy, undefined);
  });

  it('a program that imports the hook is not run again by the posting process', async () => {
    const server = http.createServer((req, res) => { req.resume(); res.end('ok'); });
    const port = await listen(server);
    const program = `require(${JSON.stringify(SCRIPT_PATH)}).sendSlack({ message: 'x' }, 'permission_prompt').then((r) => console.log(JSON.stringify(r)))`;
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS, { args: ['-e', program] });
    await closed(server);
    assert.strictEqual(run.stdout, '{"channel":"slack","sent":true}');
    assert.deepStrictEqual(run.senders.map((p) => [p.execArgv, p.argv.slice(1)]), [[[], [SCRIPT_PATH, '--post']]]);
  });

  for (const [what, quote] of [
    ['whole', (address) => address],
    ['cut off', (address) => address.slice(0, -8)],
    ['in capitals', (address) => address.toUpperCase()],
    ['as its path', () => `/${SECRET}`],
    ['as its token', () => 'made-up-secret-token'],
  ]) {
    it(`a notification that quotes the address ${what} is logged without it`, async () => {
      const server = http.createServer((req, res) => { req.resume(); res.end('ok'); });
      const port = await listen(server);
      const address = `http://127.0.0.1:${port}/${SECRET}`;
      const run = await notify(address, LONG_DEADLINE_MS, { message: `Run curl ${quote(address)} now?` });
      await closed(server);
      assertOutcome(run, 'SENT');
      assert.ok(!run.logText.toLowerCase().includes('made-up'), run.logText);
      assert.match(run.log[0].message, /^Run curl (http:\/\/)?\[webhook\] now\?$/i);
    });
  }

  it('a notification that quotes an address the hook cannot use is logged without it', async () => {
    const run = await notify(`hooks.example/${SECRET}`, LONG_DEADLINE_MS, { message: `see hooks.example/${SECRET}` });
    assertOutcome(run, 'NONE', 'bad webhook address');
    assert.strictEqual(run.log[0].message, 'see [webhook]');
  });

  it('input that is not JSON is not quoted in the log', async () => {
    const run = await runScript(`made-up-secret-token`, { CCH_SLA_WEBHOOK: `http://127.0.0.1:49151/${SECRET}` });
    assert.strictEqual(run.stdout, '{}');
    assert.deepStrictEqual(run.log.map((l) => [l.level, l.error]), [['ERROR', 'input is not valid JSON']]);
    assert.ok(!run.logText.includes('made-up'), run.logText);
  });

  it('a notification of the wrong shape is not quoted in the log', async () => {
    const run = await runScript(JSON.stringify({ ...NOTIFICATION, cwd: { path: 'made-up-secret-token' }, message: { text: 'made-up-secret-token' } }), {
      CCH_SLA_WEBHOOK: `http://127.0.0.1:49151/${SECRET}`,
    });
    assert.strictEqual(run.stdout, '{}');
    assert.strictEqual(run.log[run.log.length - 1].level, 'ERROR');
    assert.ok(!run.logText.includes('made-up'), run.logText);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Config Tests
// ─────────────────────────────────────────────────────────────────────────────
describe('Config: Structure validation', () => {
  it('hooks.json gives the hook longer than its own deadline', () => {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, '../hooks/hooks.json'), 'utf8'));
    const [{ hooks: [{ timeout }] }] = config.hooks.Notification;
    assert.ok(timeout * 1000 > WEBHOOK_DEADLINE_MS, `timeout ${timeout} s, deadline ${WEBHOOK_DEADLINE_MS} ms`);
  });

  it('SLACK_WEBHOOK is string', () => {
    assert.strictEqual(typeof SLACK_WEBHOOK, 'string');
  });

  it('SLACK_WEBHOOK defaults to empty string when env not set', () => {
    // Since tests run without CCH_SLA_WEBHOOK set, it should be empty
    assert.strictEqual(SLACK_WEBHOOK, '');
  });
});
