#!/usr/bin/env node
/**
 * `npm test`: runs the given test files with `node --test`, then fails if any
 * of them wrote to the home folder it was started with.
 *
 * That folder is a new, empty one, so a test file that forgets isolate.js is
 * caught here and still cannot reach the contributor's own home.
 *
 * More options or files can follow: npm test -- --test-name-pattern ledger
 */
require('./isolate.js');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// npm adds the caller's arguments after the files, and node reads an option only
// before them. The arguments move as one block, so an option keeps its value.
const args = process.argv.slice(2);
const firstOption = args.findIndex((arg) => arg.startsWith('-'));
const files = firstOption < 0 ? args : args.slice(0, firstOption);
const run = spawnSync(process.execPath, ['--test', ...args.slice(files.length), ...files], { stdio: 'inherit' });
if (run.error) throw run.error;

function contents(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return [path.relative(process.env.HOME, full), ...(entry.isDirectory() ? contents(full) : [])];
  });
}

const written = contents(process.env.HOME);
if (written.length) {
  console.error(`\nThe tests wrote to the home folder:\n  ${written.join('\n  ')}\n`
    + 'Load tests/isolate.js at the top of the test file that did it (see CONTRIBUTING.md, "Tests").');
}
// status is null when a signal ended the run.
process.exitCode = (run.status ?? 1) || (written.length ? 1 : 0);
