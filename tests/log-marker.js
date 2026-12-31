/**
 * A text that the fixtures put into file content and into what stand-in programs
 * print, and that no log line may ever have. A test file calls noMarkerInLogs in
 * its last `after`, with the folder that holds all its homes.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'MARKER-ONLY-IN-CONTENT';

function logFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '.git' ? [] : logFiles(file);
    return path.basename(dir) === 'hooks-logs' && entry.isFile() ? [file] : [];
  });
}

const logLines = (dir) => logFiles(dir).flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean));

function noMarkerInLogs(...dirs) {
  const lines = dirs.flatMap(logLines);
  assert.ok(lines.length > 0, 'no log lines found');
  assert.deepStrictEqual(lines.filter((line) => line.includes(MARKER)), []);
}

module.exports = { MARKER, logLines, noMarkerInLogs };
