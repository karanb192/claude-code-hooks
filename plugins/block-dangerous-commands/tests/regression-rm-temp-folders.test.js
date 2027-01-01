#!/usr/bin/env node
/**
 * Regression tests for block-dangerous-commands: a named entry in a temp folder
 * under /var or /dev is no system folder, and everything around it still is
 *
 * Run: node --test plugins/block-dangerous-commands/tests/regression-rm-temp-folders.test.js
 * Or:  npm test
 */

require('../../../tests/isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT_PATH = path.join(__dirname, '../block-dangerous-commands.js');
const COPY_PATH = path.join(__dirname, '../../guard-pack/lib/block-dangerous-commands.js');
const PACK_PATH = path.join(__dirname, '../../guard-pack/guard-pack.js');
const { checkCommand } = require(SCRIPT_PATH);
const copy = require(COPY_PATH);

const FOLDERS = ['/var/tmp', '/dev/shm', '/var/folders/ab/cd/T', '/var/folders/zz/zyx_v+p-x0000gn/T'];
const under = (...tails) => FOLDERS.flatMap((folder) => tails.map((tail) => folder + tail));
const verdict = (command, level, check = checkCommand) => {
  const { blocked, pattern } = check(command, level);
  return blocked ? pattern.id : 'allow';
};
function each(commands, expected) {
  for (const level of ['critical', 'high', 'strict']) for (const command of commands) {
    assert.strictEqual(verdict(command, level), expected, `${level}: ${JSON.stringify(command)}`);
    assert.strictEqual(verdict(command, level, copy.checkCommand), expected, `guard-pack, ${level}: ${JSON.stringify(command)}`);
  }
}
function hook(script, command) {
  const { stdout } = spawnSync(process.execPath, [script], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
  return JSON.parse(stdout).hookSpecificOutput?.permissionDecisionReason ?? 'allow';
}

describe('a named entry in a temp folder', () => {
  it('can be deleted', () => {
    each(['rm -rf /var/folders/ab/cd/T/tmp.X1', 'rm -f /var/tmp/x.log', 'rm -rf /dev/shm/test-123'], 'allow');
    each(under('/x', '/.hidden', '/a,b=c:d@e+f').flatMap((p) => [`rm ${p}`, `rm -rf ${p}`, `rm -rf -- ${p}`, `rm ${p} -rf`, `rm -rf ${p} 2>/dev/null`, `rm -rf ${p};`]), 'allow');
  });
  it('can be quoted as a whole', () => {
    each(under('/x', '/my dir', '/a (1).pdf').flatMap((p) => [`rm -rf "${p}"`, `rm -rf '${p}'`]), 'allow');
  });
  it('can stand beside other operands that are plain names or temp entries', () => {
    each(under('/x').flatMap((p) => [`rm -rf dist ${p}`, `rm -rf ${p} a.txt dist`, `rm -rf ${p} /var/tmp/y /tmp/z`]), 'allow');
  });
  it('can be deleted on a line that is judged command by command', () => {
    each(under('/x').flatMap((p) => [`rm -rf ${p} && git add .`, `ls /etc; rm -rf ${p}`, `mkdir -p ${p} && cp -r a ${p} && rm -rf ${p}`, `rm -rf dist && rm -rf ${p} && cd ..`, `rm -rf ${p} | head -1`]), 'allow');
  });
  it('is allowed by the hook itself', () => {
    for (const script of [SCRIPT_PATH, PACK_PATH]) {
      assert.strictEqual(hook(script, 'rm -rf /var/folders/ab/cd/T/tmp.X1'), 'allow');
      assert.match(hook(script, 'rm -rf /var/folders/ab/cd/T'), /\[rm-system\]/);
    }
  });
});

describe('a path below an entry of a temp folder', () => {
  const nested = under('/demo/data', '/demo/data/a.txt', '/demo/.x');
  it('is refused, since the entry can be a link to any folder', () => {
    each(nested.flatMap((p) => [`rm -rf ${p}`, `rm ${p}`, `rm -rf "${p}"`, `rm -rf '${p}'`]), 'rm-system');
  });
  it('is refused beside another operand', () => {
    each(nested.flatMap((p) => [`rm -rf ${p} dist`, `rm -rf dist ${p}`, `rm -rf ${p} /var/tmp/x`, `rm -rf /var/tmp/x ${p}`, `rm -rf /tmp/x ${p}`]), 'rm-system');
  });
  it('is refused on a line that is judged command by command', () => {
    each(nested.flatMap((p) => [`rm -rf ${p} && git add .`, `ls; rm -rf ${p}`, `rm -rf ${p} | head -1`, `rm -rf /var/tmp/x && rm -rf ${p}`]), 'rm-system');
  });
  it('is refused by the hook itself', () => {
    for (const script of [SCRIPT_PATH, PACK_PATH]) assert.match(hook(script, 'rm -rf /var/tmp/demo/data'), /\[rm-system\]/);
  });
  it('is where rm reaches through a link, and the entry itself is not', { skip: process.platform === 'win32' }, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-temp-folders-'));
    try {
      const kept = path.join(base, 'kept', 'data');
      const entry = path.join(base, 'temp', 'demo');
      const rm = (target) => {
        fs.mkdirSync(kept, { recursive: true });
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        if (!fs.existsSync(entry)) fs.symlinkSync(path.dirname(kept), entry);
        assert.strictEqual(spawnSync('rm', ['-rf', target]).status, 0);
        return fs.existsSync(kept);
      };
      assert.strictEqual(rm(entry + '/data'), false);
      assert.strictEqual(rm(entry), true);
      assert.strictEqual(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined, 'the link itself is gone');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('still a system folder', () => {
  it('is a temp folder itself and every folder above it', () => {
    each(['/var', '/dev', '/var/folders', '/var/folders/ab', '/var/folders/ab/cd', ...FOLDERS].flatMap((p) => [`rm -rf ${p}`, `rm -rf ${p}/`, `rm -rf "${p}"`, `rm -rf /var/tmp/x ${p}`]), 'rm-system');
  });
  it('is the rest of /var and /dev', () => {
    each(['/var/log', '/var/log/x', '/dev/sda', '/dev/shmX', '/dev/shmX/x', '/var/tmpX/x', '/var/TMP/x', '/dev/SHM/x', '/var/foldersX/ab/cd/T/x', '/var/Folders/ab/cd/T/x', '/var/folders/ab/cd/C/x', '/var/folders/ab/cd/t/x', '/var/folders/ab/cd/T2/x', '/var/folders/ab/T/x', '/var/folders/ab/cd/ef/T/x',
      '/var/folders/a.b/cd/T/x', '/var/log/var/tmp/x', '/usr/tmp/x', '/etc/var/tmp/x'].map((p) => `rm -rf ${p}`), 'rm-system');
    each(['rm -rf "/var/tm\u0440/x"', 'rm -rf /var/tm\u0440/x', 'rm -rf /var/tmp\u200b/x'], 'rm-system');
  });
  it('is a path with .., a . part, a doubled slash or a slash at the end', () => {
    each(under('/x/', '/x/y/', '/.', '/./x', '/x/.', '/x/./y', '//x', '/x//y', '/x/../y', '/a..b', '/x/..y').flatMap((p) => [`rm -rf ${p}`, `rm -rf "${p}"`, `rm -rf ${p} && git add .`]), 'rm-system');
    each(['/var/tmp/../log', '/var/tmp/x/../../log', '/var/folders/../log', '/var/folders/../tmp/x', '/var/../var/tmp/x', '/dev/shm/../sda', '/var/folders/ab/cd/T/../C/x', '/var/folders/./cd/T/x', '/var/folders//cd/T/x', '/var//tmp/x', '//var/tmp/x', '/./var/tmp/x'].map((p) => `rm -rf ${p}`), 'rm-system');
    for (const p of under('/..', '/x/..', '/../../etc', '/x/../../../../../../../etc')) each([`rm -rf ${p}`], 'rm-system');
  });
  it('is a path that is not typed out', () => {
    each(under('/*', '/x*', '/?', '/[ab]', '/{a,b}', '/$X', '/${X}', '/$(date)', '/`date`', '/x\\ y', '/\\..').map((p) => `rm -rf ${p}`), 'rm-system');
    each(under('/*', '/[ab]', '/{a,b}', '/é').flatMap((p) => [`rm -rf "${p}"`, `rm -rf '${p}'`]), 'rm-system');
    each(['rm -rf /var/{tmp,log}/x', 'rm -rf /var/t*/x', 'rm -rf /var/\\tmp/x', 'rm -rf /var/$X/x', 'rm -rf /var/tmp/"x"', 'rm -rf "/var/tmp"/x', "rm -rf /var/t''mp/x", 'rm -rf /var/tmp/x""'], 'rm-system');
  });
});

describe('another path on the line', () => {
  it('keeps the refusal when an rm names it', () => {
    each(['/etc', '/var/log/x', '/etc/', '"/etc"', '/var/tmp/../log', '/opt/x', '/tmp', '/tmp/', '/tmp/a/', '~/x', '../x', 'a/../b', '--x=/etc', '/tmp/a/b', '/var/tmp/a/b', 'dist/', './dist', 'a/b', 'tmp//file'].flatMap((p) => under('/x').flatMap((e) => [`rm -rf ${e} ${p}`, `rm -rf ${p} ${e}`, `rm ${e} -rf ${p}`, `rm -rf ${e} && rm -rf ${p}`, `rm -rf ${p}; rm -rf ${e}`])), 'rm-system');
  });
  it('keeps the refusal of its own rule', () => {
    each(['rm -rf . /var/tmp/x && ls', 'rm -rf /var/tmp/x .'], 'rm-system');
    each(['rm -rf /var/tmp/x ~'], 'rm-home');
    each(['rm -rf /var/tmp/x /'], 'rm-root');
  });
});

describe('a line that is not understood to its end', () => {
  it('keeps the refusal', () => {
    each(under('/x').flatMap((p) => [`rm -rf ${p} &`, `rm -rf ${p}\nls`, `(rm -rf ${p})`, `{ rm -rf ${p}; }`, `$(rm -rf ${p})`, `sh -c 'rm -rf ${p}'`, `X=1; rm -rf ${p}`, `if true; then rm -rf ${p}; fi`, `rm -rf ${p} > out.txt`, `rm -rf ${p} # done`, `rm -rf ${p} | tee log`, `rm -rf ${p} | xargs rm`,
      `rm -rf ${p}; make`, `ln -s / ${p} && rm -rf ${p}`, `mv a ${p} && rm -rf ${p}`, `cd / && rm -rf ${p}`, `rm -rf ${p} && find . -delete`]), 'rm-system');
  });
  it('is one with anything in front of the rm, or the rm in another spelling', () => {
    each(under('/x').flatMap((p) => ['env', 'A=1', 'command', 'exec', 'nohup', 'xargs', 'echo', 'timeout 5', 'sudo'].map((w) => `${w} rm -rf ${p}`)), 'rm-system');
    each(under('/x').flatMap((p) => ['"rm"', '\\rm', "r''m", '/bin/rm', './rm'].map((rm) => `${rm} -rf ${p}`)), 'rm-system');
  });
});
