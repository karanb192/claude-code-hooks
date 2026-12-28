#!/usr/bin/env node
/**
 * A plugin whose shipped files change must also move its version forward:
 * Claude Code caches an installed plugin by version, so under an unchanged
 * number the new files never reach anyone who already has the plugin.
 *
 * Run: node tests/version-bumps.js [base]
 *
 * Compares the last commit with the base, by default origin/main. CI runs it
 * once per pull request. Without a base argument and without an origin/main to
 * compare with, it says that it did not run and exits 0. A base that was named
 * but cannot be read is an error, so CI cannot pass by checking nothing.
 */
const { spawnSync } = require('node:child_process');

// Its versions are released by version-only pull requests, so its files may
// change without one. Its version still never moves back.
const RELEASED_SEPARATELY = new Set(['cache-tax']);

// Everything in the plugin's folder counts, so a new kind of file is covered
// from the day it is added. These two do not need a release of their own.
const NOT_SHIPPED = /^plugins\/[^/]+\/(README\.md$|tests\/)/;

const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

function git(...args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
}

const pluginOf = (file) => file.split('/')[1];
const shipped = (output) => output.split('\0').filter((f) => /^plugins\/[^/]+\//.test(f) && !NOT_SHIPPED.test(f));

function snapshot(commit) {
  const files = new Set(shipped(git('ls-tree', '-r', '-z', '--full-tree', '--name-only', commit)));
  return {
    has: (name) => [...files].some((f) => pluginOf(f) === name),
    manifests: (name) => MANIFESTS.map((m) => `plugins/${name}/${m}`).filter((f) => files.has(f)),
    version(name) {
      const file = `plugins/${name}/${MANIFESTS[0]}`;
      if (!files.has(file)) return null;
      const text = git('cat-file', 'blob', `${commit}:${file}`);
      try {
        const { version } = JSON.parse(text);
        return /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ? version : null;
      } catch {
        return null;
      }
    },
  };
}

function isHigher(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

function check(base, fork) {
  const changed = shipped(git('diff-tree', '-r', '-z', '--no-renames', '--name-only', fork, 'HEAD'));
  const [before, current, next] = [fork, base, 'HEAD'].map(snapshot);
  const passed = [];
  const failed = [];

  for (const name of [...new Set(changed.map(pluginOf))].sort()) {
    if (!next.has(name)) {
      passed.push(`${name}: removed`);
      continue;
    }
    const [was, now, to] = [before, current, next].map((s) => s.version(name));
    const files = changed.filter((f) => pluginOf(f) === name);
    const fail = (problem, fix) => failed.push([`${name}: ${problem}`, ...files.map((f) => `    ${f}`), `  ${fix}`].join('\n'));

    if (!to) {
      fail('its manifest has no version of the form 1.2.3', `Set "version" in plugins/${name}/${MANIFESTS[0]}.`);
    } else if (!now) {
      passed.push(`${name}: ${to}, no earlier version on the base`);
    } else if (to === was && RELEASED_SEPARATELY.has(name)) {
      passed.push(`${name}: changed, still ${to}; its versions are released in their own pull requests`);
    } else if (isHigher(to, now)) {
      passed.push(`${name}: ${now} to ${to}`);
    } else {
      fail(
        to === now ? `shipped files changed, but the version is ${to}, the same as on the base` : `version ${to} is lower than ${now}, the version on the base`,
        `Set "version" to a number above ${now} in ${next.manifests(name).join(' and ')}.`,
      );
    }
  }
  return { passed, failed };
}

function main() {
  const named = process.argv[2];
  const base = named || 'origin/main';
  let fork;
  try {
    // By hand the base may have moved on since the branch was cut, and its
    // newer commits are not this branch's changes.
    fork = git('merge-base', base, 'HEAD').trim();
  } catch (e) {
    if (named) throw e;
    console.log(`Plugin version check did not run: there is no ${base} here to compare with. Name a base commit: node tests/version-bumps.js <base>`);
    return;
  }

  const { passed, failed } = check(base, fork);
  for (const line of passed) console.log(line);
  if (git('--no-optional-locks', 'status', '--porcelain', '--', ':/plugins')) {
    console.log('Uncommitted changes under plugins/ were not checked.');
  }
  if (failed.length) {
    console.log(`\n${failed.join('\n\n')}\n\nInstalled copies are cached by version, so without a new number nobody who has the plugin gets the change.\nIf you did raise it, another pull request has used that number since: take the next one. See "Versioning" in CONTRIBUTING.md.`);
    process.exitCode = 1;
  } else {
    console.log(`Plugin version check passed against ${base} (${passed.length} changed).`);
  }
}

try {
  main();
} catch (e) {
  console.error(`Plugin version check could not compare: ${e.message}`);
  process.exitCode = 1;
}
