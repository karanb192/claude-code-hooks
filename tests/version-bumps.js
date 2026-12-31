#!/usr/bin/env node
/**
 * A plugin whose shipped files change must also move its version forward:
 * Claude Code caches an installed plugin by version, so under an unchanged
 * number the new files never reach anyone who already has the plugin.
 *
 * A plugin is its folder, plugins/<name>. That holds only while the marketplace
 * and the manifests use the same name, so any other layout fails: a move or a
 * rename is for a maintainer to compare, not for this script to follow.
 *
 * Run: node tests/version-bumps.js [base]
 *
 * Compares the last commit with the base, by default origin/main. CI runs it
 * once per pull request. Without a base argument and without an origin/main to
 * compare with, it says that it did not run and exits 0. Any base that is there
 * or was named but cannot be compared is an error, so CI cannot pass by
 * checking nothing.
 */
const { spawnSync } = require('node:child_process');

// Its versions are released by version-only pull requests, so its files may
// change without one. Its version still never moves back.
const RELEASED_SEPARATELY = new Set(['cache-tax']);

// Everything in the plugin's folder counts, so a new kind of file is covered
// from the day it is added. These two do not need a release of their own.
const NOT_SHIPPED = /^plugins\/[^/]+\/(README\.md$|tests\/)/;

const MARKETPLACE = '.claude-plugin/marketplace.json';
const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

function tryGit(...args) {
  // git's messages are matched below, so they must not be translated.
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, LC_ALL: 'C' } });
  if (r.error) throw r.error;
  return r;
}
function git(...args) {
  const r = tryGit(...args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
}

const inPlugins = (output) => output.split('\0').filter((f) => /^plugins\/[^/]+\//.test(f));
const pluginOf = (file) => file.split('/')[1];
const unique = (list) => [...new Set(list)].sort();

function snapshot(commit) {
  const files = inPlugins(git('ls-tree', '-r', '-z', '--full-tree', '--name-only', commit));
  const manifests = (name) => MANIFESTS.map((m) => `plugins/${name}/${m}`).filter((f) => files.includes(f));
  // A file that is missing or broken has no fields, and every caller refuses that.
  const read = (file) => {
    try {
      return JSON.parse(git('cat-file', 'blob', `${commit}:${file}`)) || {};
    } catch {
      return {};
    }
  };
  const version = (file) => {
    const { version: v } = read(file);
    return typeof v === 'string' && /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(v) ? v : null;
  };
  return { plugins: unique(files.map(pluginOf)), manifests, read, versions: (name) => manifests(name).map(version) };
}

// What keeps a folder from being the plugin that people install by that name.
function layoutProblems({ plugins, manifests, read }) {
  const { plugins: entries, renames } = read(MARKETPLACE);
  if (!Array.isArray(entries)) return [`${MARKETPLACE} has no readable list of plugins`];
  const problems = renames === undefined ? [] : [`${MARKETPLACE} has a "renames" map`];
  for (const name of unique([...plugins, ...entries.map((e) => e?.name)])) {
    if (!plugins.includes(name)) {
      problems.push(`${MARKETPLACE} lists ${JSON.stringify(name)}, which has no folder plugins/${name}`);
      continue;
    }
    const source = `./plugins/${name}`;
    const sources = entries.filter((e) => e?.name === name).map((e) => e.source);
    if (sources.length !== 1 || sources[0] !== source) {
      problems.push(`${MARKETPLACE} should list "${name}" once, with the source "${source}"; it has ${sources.map((s) => JSON.stringify(s)).join(' and ') || 'no entry'}`);
    }
    for (const file of unique([`plugins/${name}/${MANIFESTS[0]}`, ...manifests(name)])) {
      const { name: own } = read(file);
      if (own !== name) problems.push(`${file} should have the name "${name}"; it has ${JSON.stringify(own) || 'none'}`);
    }
  }
  return problems;
}

function isHigher(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(BigInt));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}
// null when there is no version, or one that cannot be read.
const highest = (versions) => (versions.length && !versions.includes(null) ? versions.reduce((a, b) => (isHigher(b, a) ? b : a)) : null);

function check(base, fork) {
  const next = snapshot('HEAD');
  const problems = layoutProblems(next);
  if (problems.length) {
    throw new Error(`it knows a plugin by its folder and cannot follow this layout.\n${problems.map((p) => `    ${p}`).join('\n')}\n  If a plugin was moved or renamed on purpose, a maintainer has to look and compare its version by hand.`);
  }

  const [before, current] = [fork, base].map(snapshot);
  const changed = inPlugins(git('diff-tree', '-r', '-z', '--no-renames', '--name-only', fork, 'HEAD')).filter((f) => !NOT_SHIPPED.test(f));
  const passed = [];
  const failed = [];
  for (const name of unique(changed.map(pluginOf))) {
    if (!next.plugins.includes(name)) {
      passed.push(`${name}: removed`);
      continue;
    }
    const versions = next.versions(name);
    const [to, now, was] = [versions[0], highest(current.versions(name)), highest(before.versions(name))];
    const manifests = next.manifests(name).join(' and ');
    const files = changed.filter((f) => pluginOf(f) === name);
    const fail = (problem, fix) => failed.push([`${name}: ${problem}`, ...files.map((f) => `    ${f}`), `  ${fix}`].join('\n'));

    if (versions.some((v) => !v || v !== to)) {
      fail('its manifests do not carry one version of the form 1.2.3', `Set the same "version" in ${manifests}, a string such as "1.0.0".`);
    } else if (!current.plugins.includes(name)) {
      passed.push(`${name}: ${to}, no earlier version on the base`);
    } else if (!now) {
      fail('its version on the base cannot be read, so nothing shows that this one is higher', 'A maintainer has to compare it with the last version released.');
    } else if (to === was && RELEASED_SEPARATELY.has(name)) {
      passed.push(`${name}: changed, still ${to}; its versions are released in their own pull requests`);
    } else if (isHigher(to, now)) {
      passed.push(`${name}: ${now} to ${to}`);
    } else {
      fail(
        to === now ? `shipped files changed, but the version is ${to}, the same as on the base` : `version ${to} is lower than ${now}, the version on the base`,
        `Set "version" to a number above ${now} in ${manifests}.`,
      );
    }
  }
  return { passed, failed };
}

// Why there is no base to compare with, or null when there is one.
function missing(base) {
  const r = tryGit('rev-parse', '--verify', '--quiet', base);
  if (r.status === 0) return null;
  if (r.status === 1 && !r.stderr) return `there is no ${base} here to compare with`;
  if (/not a git repository/.test(r.stderr)) return 'this is not a git repository';
  throw new Error(`${base}: ${r.stderr.trim()}`);
}

function main() {
  const named = process.argv[2];
  const base = named || 'origin/main';
  const reason = named ? null : missing(base);
  if (reason) {
    console.log(`Plugin version check did not run: ${reason}. Name a base commit: node tests/version-bumps.js <base>`);
    return;
  }
  // By hand the base may have moved on since the branch was cut, and its newer
  // commits are not this branch's changes.
  const common = tryGit('merge-base', base, 'HEAD');
  if (common.status !== 0) throw new Error(common.stderr.trim() || `${base} and HEAD have no common commit in this checkout`);

  const { passed, failed } = check(base, common.stdout.trim());
  for (const line of passed) console.log(line);
  if (git('--no-optional-locks', 'status', '--porcelain', '--', ':/plugins', ':/.claude-plugin')) {
    console.log('Uncommitted changes under plugins/ and .claude-plugin/ were not checked.');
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
