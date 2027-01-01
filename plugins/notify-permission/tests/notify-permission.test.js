#!/usr/bin/env node
/**
 * Tests for notify-permission.js
 *
 * Run: node --test plugins/notify-permission/tests/notify-permission.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { after, describe, it } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const dns = require('node:dns');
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
const PLAIN_FETCH_PATH = path.join(__dirname, 'fixtures', 'plain-fetch.js');
const COUNT_LOOKUPS_PATH = path.join(__dirname, 'fixtures', 'count-lookups.js');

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
function runScript(input, env = {}, args = [SCRIPT_PATH], onOutput = () => {}) {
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
    child.stdout.once('data', onOutput);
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

    // A process can end before it has read its input, for one when Node refuses an option.
    // Writing to it then fails here; the exit code in the result says what happened.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

describe('Test helper: runScript()', () => {
  it('returns the exit code of a process that ends without reading its input', async () => {
    // More than a pipe holds, so the write is still going on when the process ends.
    const run = await runScript('x'.repeat(4 * 1024 * 1024), {}, ['--no-such-option']);
    assert.strictEqual(run.code, 9);
    assert.match(run.stderr, /bad option/);
    assert.deepStrictEqual(run.log, []);
  });
});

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
const SECRET = 'T000/B000/made-up-secret-token-0123456789abcdef';
const NOTIFICATION = {
  hook_event_name: 'Notification',
  notification_type: 'permission_prompt',
  message: 'Claude needs your permission to use Bash',
  session_id: 'abc123def',
  cwd: '/tmp/my-project',
};

async function listen(server, host = '127.0.0.1', port = 0) {
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, resolve);
  });
  // A test that fails before it closes the server must not keep the run from ending.
  server.unref();
  return server.address().port;
}

// Answers like Slack and keeps what it was sent.
function recordingServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => { requests.push({ method: req.method, url: req.url, login: req.headers['proxy-authorization'], body }); res.end('ok'); });
  });
  server.on('connect', (req, socket) => { requests.push({ method: req.method, url: req.url, login: req.headers['proxy-authorization'] }); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  return { server, requests };
}

// Resolves once every client has disconnected, which includes a process left behind.
const closed = (server) => new Promise((resolve) => server.close(resolve));

// Every address of this machine that a request to localhost can reach. A machine without an
// IPv6 loopback has no ::1, so nothing can listen there either.
const loopback = (async () => {
  const found = await dns.promises.lookup('localhost', { all: true });
  const usable = [];
  for (const address of new Set(['127.0.0.1', '::1', ...found.map((f) => f.address)])) {
    const probe = net.createServer();
    try {
      await listen(probe, address);
    } catch (e) {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(e.code)) throw e;
      continue;
    }
    await closed(probe);
    usable.push(address);
  }
  return usable;
})();

// One server per loopback address, all on the same port. With only one of them, a request to
// localhost could end at another program that listens on that port at another address.
async function listenOnLoopback(createServer) {
  for (;;) {
    const servers = {};
    let port = 0;
    try {
      for (const address of await loopback) {
        const server = createServer();
        port = await listen(server, address, port);
        servers[address] = server;
      }
      return { port, closed: () => Promise.all(Object.values(servers).map(closed)) };
    } catch (e) {
      await Promise.all(Object.values(servers).map(closed));
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
}

// A killed process can stay visible for a moment. One that is still there after the time in
// which a hook counts as hung is stopped here, so that it does not outlive the test.
async function ends(pid) {
  for (const startedAt = Date.now(); Date.now() - startedAt < HUNG_AFTER_MS;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.kill(pid, 'SIGKILL');
  return false;
}

// atStart: code that the hook's process runs before the hook, and no other process.
async function notify(webhook, deadline, { env, fields, args, onCommandLine, onOutput, nodeOptions = '', atStart = '', ...conditions } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-conditions-'));
  const preload = path.join(dir, 'preload.js');
  const record = path.join(dir, 'processes.jsonl');
  const connections = path.join(dir, 'connections');
  fs.writeFileSync(connections, '');
  fs.writeFileSync(preload, `require(${JSON.stringify(CONDITIONS_PATH)})(${JSON.stringify({ deadline, record, connections, ...conditions })}, __filename);
if (!process.argv.includes('--lookup')) { ${atStart} }`);
  try {
    const run = await runScript(JSON.stringify({ ...NOTIFICATION, ...fields }), {
      CCH_SLA_WEBHOOK: webhook,
      OTHER_CREDENTIAL: 'made-up-credential',
      ...(onCommandLine ? {} : { NODE_OPTIONS: `--require ${JSON.stringify(preload)} ${nodeOptions}` }),
      ...env,
    }, onCommandLine ? ['--require', preload, SCRIPT_PATH] : args, onOutput);
    // Missing when the process ended before it loaded the conditions.
    const recorded = fs.existsSync(record) ? fs.readFileSync(record, 'utf8') : '';
    const processes = recorded.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return {
      ...run,
      processes,
      lookups: processes.filter((p) => p.argv.includes('--lookup')),
      connections: fs.readFileSync(connections, 'utf8').split('\n').length - 1,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ADDRESS_MARKERS = ['made-up-secret', 'secret-token', 'T000', '127.0.0.1', 'localhost', 'hooks.example'];
const MARKERS = [...ADDRESS_MARKERS, 'made-up-credential'];

// The address belongs in the request and nowhere else.
function assertNothingLeaked(run) {
  // The process that looks up a name has the environment of the hook, without the address.
  const places = [
    ['stdout', run.stdout, MARKERS],
    ['stderr', run.stderr, MARKERS],
    ['log', run.logText, MARKERS],
    ['the lookup process', JSON.stringify(run.lookups || []), ADDRESS_MARKERS],
  ];
  for (const [place, text, markers] of places) {
    for (const marker of markers) {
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

// For an address whose port no test owns: nothing may even try to reach it.
function assertNoConnection(run) {
  assert.ok(run.processes.length > 0, 'the connections were not counted');
  assert.strictEqual(run.connections, 0);
}

const TIMED_OUT = `no answer within ${WEBHOOK_DEADLINE_MS / 1000} s`;

describe('Webhook: every outcome ends the hook and is logged as what it was', () => {
  it('logs SENT when the server accepts the alert', async () => {
    const { server, requests } = recordingServer();
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS);
    await closed(server);

    assertOutcome(run, 'SENT');
    // Shows that a connection is counted, for the tests that want none.
    assert.strictEqual(run.connections, 1);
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

  // A port that refuses connections is one that nobody listens on, so any program could take
  // it. The code of the refusal comes from the lookup instead, before there is a connection.
  it('logs a refused connection', async () => {
    const run = await notify(`http://hooks.example/${SECRET}`, LONG_DEADLINE_MS, { failedLookup: 'ECONNREFUSED' });
    assertOutcome(run, 'NONE', 'connection refused');
    assertNoConnection(run);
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

  async function withFifo(use) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-fifo-'));
    const fifo = path.join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    try {
      await use(fifo);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Not blocking: when no lookup is waiting, opening it would block this process for good.
  function letReturn(fifo) {
    try {
      fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
    } catch (e) {
      if (e.code !== 'ENXIO') throw e;
    }
  }
  const needsFifo = { skip: process.platform === 'win32' && 'needs mkfifo' };

  it("gives up on a name lookup that never returns: Node's own lookup", needsFifo, () => withFifo(async (fifo) => {
    const run = await notify(`http://hooks.example/${SECRET}`, SHORT_DEADLINE_MS, { stuckLookup: fifo });
    assertOutcome(run, 'NONE', TIMED_OUT);
    assertNoConnection(run);
    assert.strictEqual(run.lookups.length, 1);
    assert.ok(await ends(run.lookups[0].pid), 'the lookup process was left behind');
  }));

  for (const onCommandLine of [false, true]) {
    it(`logs and answers at the deadline while a replaced lookup is stuck, preloaded from ${onCommandLine ? 'the command line' : 'NODE_OPTIONS'}`, needsFifo, () => withFifo(async (fifo) => {
      const run = await notify(`http://hooks.example/${SECRET}`, SHORT_DEADLINE_MS, {
        stuckLookup: fifo,
        replaced: true,
        onCommandLine,
        // The hook cannot end before the lookup does. It ends here only because its answer
        // came first and lets the lookup return.
        onOutput: () => letReturn(fifo),
      });
      assertOutcome(run, 'NONE', TIMED_OUT);
      assertNoConnection(run);
      assert.strictEqual(run.lookups.length, 0);
    }));
  }

  for (const [what, atStart, expected] of [
    ['as Node was started', '', 'ipv6first'],
    ['when NODE_OPTIONS is changed for other processes', "process.env.NODE_OPTIONS = '--dns-result-order=ipv4first';", 'ipv6first'],
    ['when NODE_OPTIONS is removed for other processes', 'delete process.env.NODE_OPTIONS;', 'ipv6first'],
    ['when code sets another order', "require('dns').setDefaultResultOrder('ipv4first');", 'ipv4first'],
  ]) {
    it(`looks up a name with the order of addresses in effect in the hook: ${what}`, async () => {
      const run = await notify(`http://hooks.example/${SECRET}`, LONG_DEADLINE_MS, {
        failedLookup: 'ENOTFOUND', nodeOptions: '--dns-result-order=ipv6first', atStart,
      });
      assertOutcome(run, 'NONE', 'request failed (ENOTFOUND)');
      assertNoConnection(run);
      assert.deepStrictEqual(run.lookups.map((p) => p.order), [expected]);
    });
  }

  for (const onCommandLine of [false, true]) {
    const where = onCommandLine ? 'the command line' : 'NODE_OPTIONS';

    it(`finds a name as code preloaded from ${where} finds it`, async () => {
      const { server, requests } = recordingServer();
      const port = await listen(server);
      const run = await notify(`http://hooks.example:${port}/${SECRET}`, LONG_DEADLINE_MS, { names: ['hooks.example'], onCommandLine });
      await closed(server);
      assertOutcome(run, 'SENT');
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(run.lookups.length, 0);
    });
  }

  it('logs a failure when a replacement for the lookup throws', async () => {
    const run = await notify(`http://hooks.example/${SECRET}`, LONG_DEADLINE_MS, {
      atStart: "require('dns').lookup = (name) => { throw new Error(name); };",
    });
    assertOutcome(run, 'NONE', 'request failed');
    assertNoConnection(run);
  });

  it('looks up a name with the resolver of the machine', async () => {
    const receivers = [];
    const target = await listenOnLoopback(() => {
      receivers.push(recordingServer());
      return receivers[receivers.length - 1].server;
    });
    const run = await notify(`http://localhost:${target.port}/${SECRET}`, LONG_DEADLINE_MS);
    await target.closed();
    assertOutcome(run, 'SENT');
    assert.strictEqual(receivers.flatMap((receiver) => receiver.requests).length, 1);
    assert.strictEqual(run.lookups.length, 1);
  });

  for (const replaced of [false, true]) {
    it(`logs the code of a name lookup that fails: ${replaced ? 'a replacement' : "Node's own lookup"}`, async () => {
      const run = await notify(`http://hooks.example/${SECRET}`, LONG_DEADLINE_MS, { failedLookup: 'ENOTFOUND', replaced });
      assertOutcome(run, 'NONE', 'request failed (ENOTFOUND)');
      assertNoConnection(run);
    });
  }

  for (const [what, address] of [
    ['cannot be parsed', `hooks.example/${SECRET}`],
    ['has an invalid port', `https://hooks.example:port/${SECRET}`],
    ['is not http or https', `ftp://hooks.example/${SECRET}`],
    ['carries a user name and password', `https://user:made-up-secret@hooks.example/${SECRET}`],
  ]) {
    it(`logs a bad address, and not the address, when it ${what}`, async () => {
      const run = await notify(address, LONG_DEADLINE_MS);
      assertOutcome(run, 'NONE', 'bad webhook address');
      assertNoConnection(run);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// The webhook address appears in the request and nowhere else
// ─────────────────────────────────────────────────────────────────────────────
describe('Webhook: the address stays out of output, log and process descriptions', () => {
  const DEBUG_SETTINGS = {
    'NODE_DEBUG=child_process': { NODE_DEBUG: 'child_process' },
    'every NODE_DEBUG section': { NODE_DEBUG: '*', NODE_DEBUG_NATIVE: 'SPAWNSYNC,PROCESSWRAP,PIPEWRAP,STREAM' },
  };
  const CASES = {
    accepted: { level: 'SENT', server: () => http.createServer((req, res) => { req.resume(); res.end('ok'); }) },
    refused: { level: 'NONE', failure: 'HTTP 404', server: () => http.createServer((req, res) => { req.resume(); res.statusCode = 404; res.end(); }) },
    'connection refused': { level: 'NONE', failure: 'connection refused', address: `http://hooks.example/${SECRET}`, conditions: { failedLookup: 'ECONNREFUSED' } },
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
    // Without this, silence in the cases below could mean that Node printed nothing at all.
    it(`with ${setting}, Node does print what the hook has to hold back`, async () => {
      const program = "require('child_process').spawn(process.execPath, ['--version'], { stdio: 'ignore' })";
      const run = await runScript('', { ...env, OTHER_CREDENTIAL: 'made-up-credential' }, ['-e', program]);
      assert.match(run.stderr, /made-up-credential/);
    });

    for (const [name, { level, failure, server, address, conditions, deadline = LONG_DEADLINE_MS }] of Object.entries(CASES)) {
      it(`with ${setting}, alert: ${name}`, async () => {
        const target = server && await listenOnLoopback(server);
        // By name, so that the hook starts a process that Node could describe.
        const run = await notify(address || `http://localhost:${target.port}/${SECRET}`, deadline, { env, ...conditions });
        if (target) await target.closed();
        else assertNoConnection(run);
        if (failure !== 'bad webhook address') assert.ok(run.lookups.length > 0, 'no lookup process was started');
        assertOutcome(run, level, failure);
      });
    }
  }

  it('a program that imports the hook runs once and gets the outcome', async () => {
    const server = http.createServer((req, res) => { req.resume(); res.end('ok'); });
    const port = await listen(server);
    const program = `require(${JSON.stringify(SCRIPT_PATH)}).sendSlack({ message: 'x' }, 'permission_prompt').then((r) => console.log(JSON.stringify(r)))`;
    const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS, { args: ['-e', program] });
    await closed(server);
    assert.strictEqual(run.stdout, '{"channel":"slack","sent":true}');
    assert.strictEqual(run.processes.length, 1);
  });

  for (const [what, quote, shown = '[webhook]'] of [
    ['whole', (address) => address, 'http://[webhook]'],
    ['cut off', (address) => address.slice(0, -8), 'http://[webhook]'],
    ['in capitals', (address) => address.toUpperCase(), 'HTTP://[webhook]'],
    ['as its path', () => `/${SECRET}`],
    ['as its token', () => SECRET.split('/')[2]],
    ['as 20 characters from inside the token', () => SECRET.slice(-30, -10)],
    ['as 20 characters from inside the path', () => SECRET.slice(2, 22)],
  ]) {
    it(`a notification that quotes the address ${what} is logged and posted without it`, async () => {
      const { server, requests } = recordingServer();
      const port = await listen(server);
      const quoted = quote(`http://127.0.0.1:${port}/${SECRET}`);
      const run = await notify(`http://127.0.0.1:${port}/${SECRET}`, LONG_DEADLINE_MS, {
        fields: { message: `Run curl ${quoted} now?`, cwd: `/tmp/${quoted}`, session_id: quoted },
      });
      await closed(server);
      assertOutcome(run, 'SENT');
      assert.strictEqual(run.log[0].message, `Run curl ${shown} now?`);
      assert.strictEqual(requests.length, 1);
      const card = requests[0].body;
      for (const text of [run.logText, card]) {
        for (const marker of [...MARKERS, quoted]) {
          assert.ok(!text.toLowerCase().includes(marker.toLowerCase()), `${marker} appears in: ${text}`);
        }
      }
      assert.ok(card.includes(`Run curl ${shown} now?`), card);
    });
  }

  it('an address at the point where the message is cut leaves no part of itself in the alert', async () => {
    const { server, requests } = recordingServer();
    const port = await listen(server);
    const address = `http://127.0.0.1:${port}/${SECRET}`;
    const run = await notify(address, LONG_DEADLINE_MS, { fields: { message: `${'x'.repeat(170)} ${address}` } });
    await closed(server);
    assertOutcome(run, 'SENT');
    assert.ok(requests[0].body.includes('[webhook]'), requests[0].body);
    assert.ok(!requests[0].body.includes('127.0.0.1'), requests[0].body);
  });

  it('a short webhook path does not change ordinary text in the alert', async () => {
    const { server, requests } = recordingServer();
    const port = await listen(server);
    const run = await notify(`http://127.0.0.1:${port}/api`, LONG_DEADLINE_MS, { fields: { message: 'Read /src/api/index.js', cwd: '/src/api' } });
    await closed(server);
    assertOutcome(run, 'SENT');
    assert.ok(!requests[0].body.includes('[webhook]'), requests[0].body);
  });

  for (const [address, quoted, shown] of [
    [`hooks.example/${SECRET}`, `see hooks.example/${SECRET}`, 'see [webhook]'],
    ['https://user:made-up-secret@hooks.example/a', 'see https://user:made-up-secret@hooks.example/a', 'see https://[webhook]'],
  ]) {
    it(`a notification that quotes an address the hook cannot use is logged without it: ${shown}`, async () => {
      const run = await notify(address, LONG_DEADLINE_MS, { fields: { message: quoted } });
      assertOutcome(run, 'NONE', 'bad webhook address');
      assertNoConnection(run);
      assert.strictEqual(run.log[0].message, shown);
    });
  }

  it('input that is not JSON is not quoted in the log', async () => {
    const { server, requests } = recordingServer();
    const run = await runScript(`made-up-secret-token`, { CCH_SLA_WEBHOOK: `http://127.0.0.1:${await listen(server)}/${SECRET}` });
    await closed(server);
    assert.deepStrictEqual(requests, []);
    assert.strictEqual(run.stdout, '{}');
    assert.deepStrictEqual(run.log.map((l) => [l.level, l.error]), [['ERROR', 'input is not valid JSON']]);
    assert.ok(!run.logText.includes('made-up'), run.logText);
  });

  it('a notification of the wrong shape is not quoted in the log', async () => {
    const { server, requests } = recordingServer();
    const run = await runScript(JSON.stringify({ ...NOTIFICATION, cwd: { path: 'made-up-secret-token' }, message: { text: 'made-up-secret-token' } }), {
      CCH_SLA_WEBHOOK: `http://127.0.0.1:${await listen(server)}/${SECRET}`,
    });
    await closed(server);
    assert.deepStrictEqual(requests, []);
    assert.strictEqual(run.stdout, '{}');
    assert.strictEqual(run.log[run.log.length - 1].level, 'ERROR');
    assert.ok(!run.logText.includes('made-up'), run.logText);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The request goes where Node sends it, whatever the settings are
// ─────────────────────────────────────────────────────────────────────────────
describe('Webhook: the alert takes the route of a plain fetch', () => {
  const ON = '--use-env-proxy';
  const OFF = '--no-use-env-proxy';
  const ENV_FILE = '--env-file';
  const CONFIG_FILE = '--experimental-config-file';
  const help = execFileSync(process.execPath, ['--help'], { encoding: 'utf8' });
  const isKnown = (option) => new RegExp(`^ +${option}\\b`, 'm').test(help);
  const knowsProxyOption = isKnown(ON);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-routes-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const preload = (name, code) => `--require=${file(name, code)}`;

  async function routeOf(script, { env = {}, args = [] }, login) {
    const target = recordingServer();
    const proxy = recordingServer();
    const webhook = `http://127.0.0.1:${await listen(target.server)}/${SECRET}`;
    const proxyAddress = `http://${login}127.0.0.1:${await listen(proxy.server)}`;
    const fill = (text) => text.replaceAll('PROXY_ADDRESS', proxyAddress);
    const run = await runScript(
      JSON.stringify(NOTIFICATION),
      { CCH_SLA_WEBHOOK: webhook, ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, fill(value)])) },
      [...args.map(fill), script],
    );
    await Promise.all([closed(target.server), closed(proxy.server)]);
    return {
      run,
      route: { code: run.code, direct: target.requests.length, proxied: proxy.requests.map((r) => [r.method, r.login]) },
    };
  }

  const HTTP_PROXY = 'PROXY_ADDRESS';
  const options = (NODE_OPTIONS) => ({ env: { NODE_OPTIONS, HTTP_PROXY }, uses: [ON] });
  const commandLine = (...args) => ({ env: { HTTP_PROXY }, args, uses: [ON] });
  const preloaded = (NODE_OPTIONS) => ({ env: { NODE_OPTIONS, HTTP_PROXY } });

  // uses: the options that a Node has to know. One that does not know them all refuses to
  // start, so no hook runs.
  // expected: where a Node that knows the proxy option sends it. Every Node is compared with
  // plain fetch; this makes sure that both routes occur in that comparison.
  const CASES = [
    ['no proxy setting', {}, 'direct'],
    ['a proxy that Node was not told to use', { env: { HTTP_PROXY } }, 'direct'],
    ['NODE_USE_ENV_PROXY=1', { env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY } }, 'proxied'],
    ['NODE_USE_ENV_PROXY=1 and http_proxy', { env: { NODE_USE_ENV_PROXY: '1', http_proxy: HTTP_PROXY } }, 'proxied'],
    ['NODE_USE_ENV_PROXY=0', { env: { NODE_USE_ENV_PROXY: '0', HTTP_PROXY } }, 'direct'],
    ['NODE_USE_ENV_PROXY=1 and NO_PROXY', { env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY, NO_PROXY: '127.0.0.1' } }, 'direct'],
    ['NODE_OPTIONS on', options(ON), 'proxied'],
    ['NODE_OPTIONS on, with underscores', options('--use_env_proxy'), 'proxied'],
    ['NODE_OPTIONS on, quoted', options(`"${ON}"`), 'proxied'],
    ['NODE_OPTIONS on, partly quoted', options('--use-env-"proxy"'), 'proxied'],
    ['NODE_OPTIONS on, escaped inside quotes', options('"--use-env\\-proxy"'), 'proxied'],
    ['NODE_OPTIONS on, among others', options(`--no-warnings "${ON}" --max-old-space-size=200`), 'proxied'],
    ['NODE_OPTIONS on, twice', options(`${ON} ${ON}`), 'proxied'],
    ['NODE_OPTIONS off', options(OFF), 'direct'],
    ['NODE_OPTIONS on, then off', options(`${ON} ${OFF}`), 'direct'],
    ['NODE_OPTIONS off, then on', options(`${OFF} ${ON}`), 'proxied'],
    ['command line on', commandLine(ON), 'proxied'],
    ['command line off', commandLine(OFF), 'direct'],
    ['command line on, then off', commandLine(ON, OFF), 'direct'],
    ['command line off, then on', commandLine(OFF, ON), 'proxied'],
    ['command line off, NODE_OPTIONS on', { ...options(ON), args: [OFF] }, 'direct'],
    ['command line on, NODE_OPTIONS off', { ...options(OFF), args: [ON] }, 'proxied'],
    ['command line off, NODE_USE_ENV_PROXY=1', { env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY }, args: [OFF], uses: [ON] }],
    ['NODE_OPTIONS off, NODE_USE_ENV_PROXY=1', { env: { NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: OFF, HTTP_PROXY }, uses: [ON] }],
    ['an env file', { env: { HTTP_PROXY }, args: [`${ENV_FILE}=${file('proxy.env', `NODE_OPTIONS=${ON}\n`)}`], uses: [ENV_FILE, ON] }],
    ['an env file with NODE_USE_ENV_PROXY', { env: { HTTP_PROXY }, args: [`${ENV_FILE}=${file('use.env', 'NODE_USE_ENV_PROXY=1\n')}`], uses: [ENV_FILE] }],
    ['a configuration file', { ...commandLine(`${CONFIG_FILE}=${file('node.config.json', '{"nodeOptions":{"use-env-proxy":true}}')}`), uses: [CONFIG_FILE, ON] }],
    ['preloaded code that sets the variables too late', preloaded(preload('late.js', "process.env.NODE_USE_ENV_PROXY = '1';")), 'direct'],
    ['preloaded code that removes the variables too late', {
      env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY, NODE_OPTIONS: preload('remove.js', 'delete process.env.NODE_USE_ENV_PROXY; delete process.env.HTTP_PROXY;') },
    }],
    ...['NODE_OPTIONS', 'the command line'].map((where) => {
      const code = 'const { fetch } = globalThis; globalThis.fetch = (address, init) => fetch(new URL(process.env.OWN_PROXY).origin, init);';
      const option = preload('own-proxy.js', code);
      const env = { OWN_PROXY: 'PROXY_ADDRESS' };
      return [`preloaded code with its own proxy, from ${where}`, where === 'NODE_OPTIONS' ? { env: { ...env, NODE_OPTIONS: option } } : { env, args: [option] }, 'proxied'];
    }),
  ];

  for (const [login, kind] of [['', 'a proxy'], ['user:made-up-credential@', 'a proxy with a password']]) {
    for (const [name, settings, expected] of CASES) {
      it(`${kind}: ${name}`, async () => {
        const plain = await routeOf(PLAIN_FETCH_PATH, settings, login);
        const hook = await routeOf(SCRIPT_PATH, settings, login);
        assert.deepStrictEqual(hook.route, plain.route);

        if ((settings.uses || []).some((option) => !isKnown(option))) {
          assert.deepStrictEqual(hook.route, { code: 9, direct: 0, proxied: [] });
          assert.match(hook.run.stderr, /bad option|is not allowed in NODE_OPTIONS/);
          return;
        }
        assert.strictEqual(hook.run.code, 0);
        assert.strictEqual(hook.run.stdout, '{}');
        assertNothingLeaked(hook.run);
        if (expected && knowsProxyOption) {
          assert.deepStrictEqual([hook.route.direct, hook.route.proxied.length], expected === 'direct' ? [1, 0] : [0, 1]);
        }
      });
    }
  }

  it('a proxy with a password gets the password', { skip: !knowsProxyOption && 'this Node cannot take its proxy from the environment' }, async () => {
    const { route } = await routeOf(SCRIPT_PATH, { env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY } }, 'user:made-up-credential@');
    assert.deepStrictEqual(route.proxied.map(([, login]) => login), [`Basic ${Buffer.from('user:made-up-credential').toString('base64')}`]);
  });

  // One receiver per address family on the same port: which one gets the request shows which
  // address the name led to. The questions count too, because a resolver can answer the
  // second one differently, and one that is meant for other processes must get none.
  describe('a host name', () => {
    const order = (value) => `--dns-result-order=${value}`;
    const forFamily = (family) => `const dns = require('dns'); const { lookup } = dns; dns.lookup = (name, options, callback) => lookup(name, { ...options, family: ${family} }, callback);`;
    const forOthers = (value) => `process.env.NODE_OPTIONS = ${JSON.stringify(value)};`;
    // Answers by itself: each question gets the next of the addresses.
    const resolver = (who, ...addresses) => `
      const fs = require('fs');
      require('dns').lookup = (name, options, callback) => {
        const asked = fs.readFileSync(process.env.QUESTIONS, 'utf8').split('\\n').length - 1;
        fs.appendFileSync(process.env.QUESTIONS, ${JSON.stringify(who)} + '\\n');
        const address = ${JSON.stringify(addresses)}[asked % ${addresses.length}];
        const family = address.includes(':') ? 6 : 4;
        process.nextTick(() => (options.all ? callback(null, [{ address, family }]) : callback(null, address, family)));
      };`;
    const forOthersOnly = forOthers(preload('resolver-for-others.js', resolver('question to the resolver for other processes', '::1')));
    const started = (nodeOptions, name, code) => ({ env: { NODE_OPTIONS: `${nodeOptions} ${preload(name, code)}` } });

    // Node tries the other address when the first does not connect in time. Both receivers
    // are up, so on a busy machine that would only make the outcome depend on the load.
    const PATIENCE = '--network-family-autoselection-attempt-timeout';
    const patient = isKnown(PATIENCE) ? [`${PATIENCE}=${HUNG_AFTER_MS}`] : [];

    const missing = (async () => {
      if (!(await loopback).includes('::1')) return 'this machine has no IPv6 loopback';
      const found = await dns.promises.lookup('localhost', { all: true, hints: dns.ADDRCONFIG });
      return ['127.0.0.1', '::1'].every((address) => found.some((f) => f.address === address))
        ? null
        : `localhost is only ${found.map((f) => f.address).join(', ')} on this machine`;
    })();

    async function ask(script, { env = {}, args = [] }) {
      const questions = path.join(fs.mkdtempSync(path.join(dir, 'questions-')), 'questions');
      fs.writeFileSync(questions, '');
      const requests = [];
      const target = await listenOnLoopback(() => http.createServer((req, res) => {
        requests.push(req.socket.localAddress);
        req.resume();
        res.end('ok');
      }));
      const run = await runScript(
        JSON.stringify(NOTIFICATION),
        { CCH_SLA_WEBHOOK: `http://localhost:${target.port}/${SECRET}`, QUESTIONS: questions, ...env },
        ['--require', COUNT_LOOKUPS_PATH, ...patient, ...args, script],
      );
      await target.closed();
      return { run, received: { code: run.code, questions: fs.readFileSync(questions, 'utf8').split('\n').filter(Boolean), requests } };
    }

    // expected: given where every Node agrees, so that both receivers occur.
    for (const [name, settings, expected] of [
      ['no setting', {}],
      ...['ipv4first', 'ipv6first', 'verbatim'].flatMap((value) => [
        [`NODE_OPTIONS ${value}`, { env: { NODE_OPTIONS: order(value) } }, value === 'ipv4first' && '127.0.0.1'],
        [`command line ${value}`, { args: [order(value)] }, value === 'ipv4first' && '127.0.0.1'],
      ]),
      ['ipv6first, and code that sets ipv4first for other processes', started(order('ipv6first'), 'to4.js', forOthers(order('ipv4first')))],
      ['ipv4first, and code that sets ipv6first for other processes', started(order('ipv4first'), 'to6.js', forOthers(order('ipv6first'))), '127.0.0.1'],
      ['ipv4first, and code that removes NODE_OPTIONS for other processes', started(order('ipv4first'), 'clear.js', 'delete process.env.NODE_OPTIONS;'), '127.0.0.1'],
      ['command line ipv4first, and code that sets ipv6first for other processes', { ...started('', 'to6-again.js', forOthers(order('ipv6first'))), args: [order('ipv4first')] }, '127.0.0.1'],
      ['ipv4first, and code that replaces the lookup in other processes', started(order('ipv4first'), 'others6.js', forOthers(preload('six.js', forFamily(6)))), '127.0.0.1'],
      ['code that sets the order', started('', 'set4.js', "require('dns').setDefaultResultOrder('ipv4first');"), '127.0.0.1'],
      ['code that replaces the lookup, IPv4', started('', 'only4.js', forFamily(4)), '127.0.0.1'],
      ['code that replaces the lookup, IPv6', started('', 'only6.js', forFamily(6)), '::1'],
      ['code that replaces the lookup and removes NODE_OPTIONS, IPv4', started('', 'hidden4.js', `${forFamily(4)} delete process.env.NODE_OPTIONS;`), '127.0.0.1'],
      ['code that replaces the lookup and removes NODE_OPTIONS, IPv6', started('', 'hidden6.js', `${forFamily(6)} delete process.env.NODE_OPTIONS;`), '::1'],
      ['a resolver that answers IPv4, then IPv6', started('', 'four-six.js', resolver('question', '127.0.0.1', '::1')), '127.0.0.1'],
      ['a resolver that answers IPv6, then IPv4', started('', 'six-four.js', resolver('question', '::1', '127.0.0.1')), '::1'],
      ['ipv4first, and a resolver for other processes only', started(order('ipv4first'), 'others.js', forOthersOnly), '127.0.0.1'],
      ['a resolver, and another one for other processes', started('', 'both.js', `${resolver('question', '127.0.0.1')} ${forOthersOnly}`), '127.0.0.1'],
    ]) {
      // Wherever the name leads, so that it also runs where localhost has one address.
      it(`is asked for once: ${name}`, async () => {
        assert.deepStrictEqual((await ask(PLAIN_FETCH_PATH, settings)).received.questions, ['question']);
        assert.deepStrictEqual((await ask(SCRIPT_PATH, settings)).received.questions, ['question']);
      });

      it(`leads to the same receiver, IPv4 or IPv6: ${name}`, async (t) => {
        const reason = await missing;
        if (reason) return t.skip(reason);
        const plain = await ask(PLAIN_FETCH_PATH, settings);
        const hook = await ask(SCRIPT_PATH, settings);
        assert.deepStrictEqual(hook.received, plain.received);
        assert.deepStrictEqual(hook.received.questions, ['question']);
        assertOutcome(hook.run, 'SENT');
        assert.strictEqual(hook.received.requests.length, 1);
        if (expected) assert.deepStrictEqual(hook.received.requests, [expected]);
      });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The alert for a permission prompt names the tool
// ─────────────────────────────────────────────────────────────────────────────
describe('Permission prompts: one alert each, and it names the tool', () => {
  // As sent by Claude Code 2.1.358.
  const WAITING = { hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission', session_id: 'abc123def', cwd: '/tmp/my-project' };
  const TITLE = { Bash: '🔐 Claude needs permission (Bash)', Write: '🔐 Claude needs permission (Write)', unknown: '🔐 Claude needs your attention' };

  // One home for several runs of the hook, and a server that keeps the alerts.
  async function withSession(use) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-permission-session-'));
    const { server, requests } = recordingServer();
    const port = await listen(server);
    const folder = path.join(home, '.claude', 'notify-permission');
    const run = async (input, env) => {
      const result = await runScript(JSON.stringify(input), { HOME: home, USERPROFILE: home, CCH_SLA_WEBHOOK: `http://127.0.0.1:${port}/${SECRET}`, ...env });
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, '{}');
    };
    const session = {
      home,
      folder,
      address: `http://127.0.0.1:${port}/${SECRET}`,
      otherAddress: `http://127.0.0.1:${port}/T111/B111/another-made-up-token-0123456789`,
      notes: () => (fs.existsSync(folder) ? fs.readdirSync(folder) : []),
      titles: () => requests.map(({ body }) => JSON.parse(body).blocks[0].text.text),
      requests,
      logText() {
        const logs = path.join(home, '.claude', 'hooks-logs');
        return fs.existsSync(logs) ? fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('') : '';
      },
      // A request for permission, as if it had been made so many seconds ago.
      async ask(tool, secondsAgo = 6, { env, ...fields } = {}) {
        const before = session.notes();
        await run({ hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: { command: 'deploy --token made-up-input-secret' }, session_id: WAITING.session_id, cwd: WAITING.cwd, ...fields }, env);
        for (const note of session.notes().filter((name) => !before.includes(name))) {
          fs.renameSync(path.join(folder, note), path.join(folder, note.replace(/\.\d+\./, `.${Date.now() - secondsAgo * 1000}.`)));
        }
      },
      alert: (fields, env) => run({ ...WAITING, ...fields }, env),
      // Code that runs in the hook's process before the hook.
      preload(code) {
        const file = path.join(home, 'preload.js');
        fs.writeFileSync(file, code);
        return { NODE_OPTIONS: `--require ${JSON.stringify(file)}` };
      },
    };
    try {
      await use(session);
    } finally {
      await closed(server);
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  it('the example of issue 220: a Bash prompt that is left open', () => withSession(async (session) => {
    await session.ask('Bash');
    assert.deepStrictEqual(session.titles(), [], 'the request itself must not send an alert');
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.Bash]);
    // The same prompt does not name its tool in the alert for something else.
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.Bash, TITLE.unknown]);
  }));

  it('without the PermissionRequest event there is still one alert', () => withSession(async (session) => {
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
  }));

  for (const [message, title] of [
    ['Claude needs your permission to use Bash', TITLE.Bash],
    ['Claude needs your permission to use WebFetch', '🔐 Claude needs permission (WebFetch)'],
    ['Claude needs your permission to use mcp__notes__read_page', '🔐 Claude needs permission (mcp__notes__read_page)'],
    ['A sandboxed command needs network access', '🔐 Claude needs permission (network access)'],
  ]) {
    it(`a message that says what is needed is taken at its word: ${message}`, () => withSession(async (session) => {
      await session.ask('Write');
      await session.alert({ message });
      assert.deepStrictEqual(session.titles(), [title]);
    }));
  }

  it('nothing from the input of the tool is sent, logged or noted', () => withSession(async (session) => {
    await session.ask('Bash');
    const [note] = session.notes();
    assert.match(note, /^[0-9a-f]{16}\.\d+\.\d+\.Bash$/);
    assert.strictEqual(fs.readFileSync(path.join(session.home, '.claude', 'notify-permission', note), 'utf8'), '');
    await session.alert();
    const logText = session.logText();
    assert.match(logText, /"level":"SENT","type":"permission_prompt","tool":"Bash"/);
    for (const text of [logText, session.requests[0].body]) assert.ok(!/made-up-input-secret|deploy/.test(text), text);
  }));

  it('prompts at the same time give one alert each, for each tool once', () => withSession(async (session) => {
    await session.ask('Bash');
    await session.ask('Write');
    await session.ask('Read');
    await Promise.all([session.alert(), session.alert(), session.alert()]);
    assert.deepStrictEqual(session.titles().sort(), [TITLE.Bash, '🔐 Claude needs permission (Read)', TITLE.Write]);
  }));

  it('an earlier prompt that was answered is not named', () => withSession(async (session) => {
    await session.ask('Bash', 9);
    await session.ask('Write', 6);
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.Write]);
  }));

  it('a prompt whose own alert is still to come is not named', () => withSession(async (session) => {
    await session.ask('Bash', 6);
    await session.ask('Write', 1);
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.Bash]);
  }));

  it('a note is out of date after 2 minutes and goes at the next prompt', () => withSession(async (session) => {
    await session.ask('Bash', 130);
    const [old] = session.notes();
    fs.writeFileSync(path.join(session.home, '.claude', 'notify-permission', `taken.${old}`), '');
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    await session.ask('Write', 6);
    assert.deepStrictEqual(session.notes().map((name) => name.split('.').pop()), ['Write']);
  }));

  for (const [other, session_id] of [['another-session', WAITING.session_id], ['session-\ud800', 'session-\udbff']]) {
    it(`the prompt of another session is not named: ${JSON.stringify(other)}`, () => withSession(async (session) => {
      await session.ask('Bash', 6, { session_id: other });
      await session.alert({ session_id });
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
      assert.strictEqual(session.notes().length, 1);
    }));
  }

  for (const name of ['../../outside', 'Bash.orig', 'two words', 'x'.repeat(200), undefined]) {
    it(`a tool name that cannot be noted gives the general title, not an older name: ${String(name).slice(0, 20)}`, () => withSession(async (session) => {
      await session.ask('Bash', 9);
      await session.ask(name, 6);
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    }));
  }

  describe('when it is not certain which prompt waits, the title is the general one', () => {
    const NAME = (secondsAgo, tool = 'Bash') => `0123456789abcdef.${Date.now() - secondsAgo * 1000}.4242.${tool}`;

    // Copies as sync and backup programs make them.
    for (const [what, rename, text] of [
      ['a copy with more at the end, and text in it', (note) => `${note}.sync-conflict-20261231-170000`, 'other text'],
      ['a copy with more at the end, empty', (note) => `${note}.orig`, ''],
      ['a copy with a word in the middle', (note) => note.replace(/\.(\w+)$/, '-LAPTOP.$1'), ''],
      ['a time that the hook does not write', (note) => note.replace(/\.\d+\./, (time) => `.0${time.slice(1)}`), ''],
      ['the name of a note, but with text in it', (note) => note, 'other text'],
    ]) {
      it(`a file that the hook did not write is no note and stays: ${what}`, () => withSession(async (session) => {
        await session.ask('Bash');
        const [note] = session.notes();
        const file = path.join(session.folder, rename(note));
        fs.renameSync(path.join(session.folder, note), file);
        fs.writeFileSync(file, text);
        await session.alert();
        assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
        assert.deepStrictEqual(session.notes(), [path.basename(file)]);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
      }));
    }

    it('a link or a folder with the name of a note is no note', () => withSession(async (session) => {
      await session.ask('Bash');
      const note = path.join(session.folder, session.notes()[0]);
      const empty = path.join(session.home, 'empty');
      fs.renameSync(note, empty);
      fs.symlinkSync(empty, note);
      await session.alert();
      fs.unlinkSync(note);
      fs.mkdirSync(note);
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown, TITLE.unknown]);
    }));

    it('a file with a second name (hard link) is no note', () => withSession(async (session) => {
      await session.ask('Bash');
      fs.linkSync(path.join(session.folder, session.notes()[0]), path.join(session.home, 'second-name'));
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
      assert.strictEqual(session.notes().length, 1);
    }));

    it('a mark with a second name (hard link) is no mark: an older note is not named instead', () => withSession(async (session) => {
      await session.ask('Bash', 9);
      await session.ask('Write', 6);
      const other = path.join(session.home, 'empty');
      fs.writeFileSync(other, '');
      fs.linkSync(other, path.join(session.folder, `taken.${session.notes().find((name) => name.endsWith('.Write'))}`));
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    }));

    it('the newest note is not what the hook wrote: an older one is not named instead', () => withSession(async (session) => {
      await session.ask('Bash', 9);
      await session.ask('Write', 6);
      const newest = session.notes().find((name) => name.endsWith('.Write'));
      fs.writeFileSync(path.join(session.folder, newest), 'other text');
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    }));

    it('only out-of-date files that the hook wrote are removed', () => withSession(async (session) => {
      fs.mkdirSync(session.folder, { recursive: true });
      const put = (name, text = '') => { fs.writeFileSync(path.join(session.folder, name), text); return name; };
      put(NAME(130));
      put(`taken.${NAME(130)}`);
      const link = NAME(131);
      fs.symlinkSync(path.join(session.home, 'nowhere'), path.join(session.folder, link));
      const folder = NAME(132);
      fs.mkdirSync(path.join(session.folder, folder));
      const linked = [NAME(137), `taken.${NAME(138)}`];
      for (const [i, name] of linked.entries()) {
        fs.writeFileSync(path.join(session.home, `linked-${i}`), '');
        fs.linkSync(path.join(session.home, `linked-${i}`), path.join(session.folder, name));
      }
      const others = [
        link,
        folder,
        ...linked,
        put('0123456789abcdef.0000000000000.4242.Bash'),
        put('notes.txt'),
        put(NAME(133), 'other text'),
        put(`taken.${NAME(134)}`, 'other text'),
        put(`${NAME(135)}.orig`),
        put(`${NAME(136)}.sync-conflict-1`, 'other text'),
      ];
      await session.ask('Write');
      assert.deepStrictEqual(session.notes().filter((name) => !name.endsWith('.Write')).sort(), others.sort());
    }));

    it('a note is never written into a file that is already there', () => withSession(async (session) => {
      const victim = path.join(session.home, 'victim');
      fs.writeFileSync(victim, 'other text');
      const env = session.preload(`
        const fs = require('fs');
        const { writeFileSync } = fs;
        fs.writeFileSync = (file, ...rest) => {
          if (file.endsWith('.Bash')) fs.symlinkSync(${JSON.stringify(victim)}, file);
          return writeFileSync(file, ...rest);
        };`);
      await session.ask('Bash', 6, { env });
      assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'other text');
    }));

    for (const [what, session_id] of [['none', undefined], ['null', null], ['empty', ''], ['not a text', 7]]) {
      it(`without a session id no note is written and none is taken: ${what}`, () => withSession(async (session) => {
        await session.ask('Bash', 6, { session_id, cwd: '/tmp/another-project' });
        assert.deepStrictEqual(session.notes(), []);
        await session.ask('Write');
        await session.alert({ session_id });
        assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
        assert.strictEqual(session.notes().length, 1);
      }));
    }

    it('the newest note cannot be taken: an older one is not named instead', () => withSession(async (session) => {
      await session.ask('Bash', 9);
      await session.ask('Write', 6);
      await session.alert({}, session.preload(`
        const fs = require('fs');
        const { writeFileSync } = fs;
        fs.writeFileSync = (file, ...rest) => {
          if (/taken\\..*Write$/.test(file)) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
          return writeFileSync(file, ...rest);
        };`));
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    }));

    it('something else is in the way of the mark: an older note is not named instead', () => withSession(async (session) => {
      await session.ask('Bash', 9);
      await session.ask('Write', 6);
      fs.mkdirSync(path.join(session.folder, `taken.${session.notes().find((name) => name.endsWith('.Write'))}`));
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    }));
  });

  it('a question from Claude is announced as a choice', () => withSession(async (session) => {
    await session.ask('AskUserQuestion');
    await session.alert();
    assert.deepStrictEqual(session.titles(), ['🔐 Claude needs your choice']);
  }));

  it('a long name does not make the header longer than Slack accepts', () => withSession(async (session) => {
    await session.ask(`mcp__${'x'.repeat(120)}`);
    await session.alert();
    await session.alert({ message: `Claude needs your permission to use ${'y'.repeat(400)}` });
    assert.match(session.titles()[0], /mcp__x+\)$/);
    assert.match(session.titles()[1], /yyy\)$/);
    for (const title of session.titles()) assert.ok(title.length <= 150, `${title.length} characters`);
  }));

  it('the webhook address does not get into the title', () => withSession(async (session) => {
    await session.alert({ message: `Claude needs your permission to use ${SECRET}` });
    assert.deepStrictEqual(session.titles(), ['🔐 Claude needs permission ([webhook])']);
  }));

  it('a note made for one webhook does not name its tool to another', () => withSession(async (session) => {
    await session.ask('mcp__teamA__submit_record');
    const before = session.notes();
    await session.alert({}, { CCH_SLA_WEBHOOK: '' });
    await session.alert({}, { CCH_SLA_WEBHOOK: session.otherAddress });
    assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
    assert.deepStrictEqual(session.notes(), before);
    await session.alert();
    assert.deepStrictEqual(session.titles(), [TITLE.unknown, '🔐 Claude needs permission (mcp__teamA__submit_record)']);
  }));

  it('the name of a note has no plain hash of the webhook address or the session id', () => withSession(async (session) => {
    await session.ask('Bash');
    const [note] = session.notes();
    for (const text of [session.address, WAITING.session_id, session.address + WAITING.session_id, WAITING.session_id + session.address]) {
      for (const encoding of ['utf8', 'utf16le']) {
        const digest = crypto.createHash('sha256').update(text, encoding).digest('hex');
        assert.ok(!note.startsWith(digest.slice(0, 16)), `hash of ${text}`);
      }
    }
  }));

  it('sessions stay apart when their input arrives in pieces', () => withSession(async (session) => {
    const env = session.preload(`
      const { stdin } = process;
      async function* bytes() { for await (const chunk of stdin) for (const byte of chunk) yield Buffer.of(byte); }
      Object.defineProperty(process, 'stdin', { value: require('stream').Readable.from(bytes(), { objectMode: false, highWaterMark: 1 }) });`);
    await session.ask('Bash', 6, { session_id: 'session-\u{1F600}', env });
    await session.alert({ session_id: 'session-\u{1F601}' }, env);
    await session.alert({ session_id: 'session-\u{1F600}' }, env);
    assert.deepStrictEqual(session.titles(), [TITLE.unknown, TITLE.Bash]);
  }));

  for (const [what, address] of [['no webhook is set', ''], ['the webhook address cannot be used', `ftp://hooks.example/${SECRET}`]]) {
    it(`no note is written while ${what}`, () => withSession(async (session) => {
      await session.ask('Bash', 6, { env: { CCH_SLA_WEBHOOK: address } });
      assert.deepStrictEqual(session.notes(), []);
    }));

    it(`a note is left for a later alert while ${what}`, () => withSession(async (session) => {
      await session.ask('Bash');
      const before = session.notes();
      await session.alert({}, { CCH_SLA_WEBHOOK: address });
      assert.deepStrictEqual(session.notes(), before);
      assert.ok(!session.logText().includes('Bash'), session.logText());
      await session.alert();
      assert.deepStrictEqual(session.titles(), [TITLE.Bash]);
    }));
  }

  for (const [what, fields] of [
    ['the name of the tool', { tool: `mcp__${SECRET.split('/')[2]}` }],
    ['a piece of it in the name of the tool, in capitals', { tool: `mcp__${SECRET.slice(-20).toUpperCase()}__x` }],
    ['the session id', { tool: 'Write', session_id: `http://127.0.0.1/${SECRET}` }],
  ]) {
    it(`nothing of the webhook address gets into the name of a note or the log: ${what}`, () => withSession(async (session) => {
      const { tool, ...rest } = fields;
      const { session_id = WAITING.session_id } = rest;
      await session.ask('Bash', 9);
      await session.ask(tool, 6, rest);
      const digest = crypto.createHash('sha256').update(`http://127.0.0.1/${SECRET}`, 'utf16le').digest('hex').slice(0, 16);
      const check = () => {
        for (const text of [...session.notes(), session.logText()]) {
          for (const marker of [...ADDRESS_MARKERS, SECRET.slice(-20), digest]) assert.ok(!text.toLowerCase().includes(marker.toLowerCase()), `${marker} appears in ${text}`);
        }
      };
      check();
      await session.alert({ session_id });
      assert.deepStrictEqual(session.titles(), [TITLE.unknown]);
      check();
      // Without the address, the hook could not recognise a piece of it any more.
      if (session_id === WAITING.session_id) await session.alert({}, { CCH_SLA_WEBHOOK: '' });
      check();
    }));
  }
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

  // Claude Code 2.0.44 and older ignore a whole hooks file that has an event they do not
  // know. With PermissionRequest in hooks.json, they would send no alert at all.
  it('the event that sends the alert is in a hooks file of its own', () => {
    const root = path.join(__dirname, '..');
    const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const { hooks: alerts } = read('hooks/hooks.json');
    const { hooks: requests } = read(read('.claude-plugin/plugin.json').hooks);
    assert.deepStrictEqual(Object.keys(alerts), ['Notification']);
    assert.deepStrictEqual(Object.keys(requests), ['PermissionRequest']);

    const [{ matcher, hooks: [recorder] }] = requests.PermissionRequest;
    assert.strictEqual(matcher, undefined, 'every tool can ask for permission');
    assert.strictEqual(recorder.async, true, 'the recorder must not delay or decide a permission');
    assert.strictEqual(recorder.command, alerts.Notification[0].hooks[0].command);
  });

  it('SLACK_WEBHOOK is string', () => {
    assert.strictEqual(typeof SLACK_WEBHOOK, 'string');
  });

  it('SLACK_WEBHOOK defaults to empty string when env not set', () => {
    // Since tests run without CCH_SLA_WEBHOOK set, it should be empty
    assert.strictEqual(SLACK_WEBHOOK, '');
  });
});
