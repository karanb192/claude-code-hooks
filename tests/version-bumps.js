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
 * compare with, it says that it did not run and exits 0. Any base that is there
 * or was named but cannot be compared is an error, so CI cannot pass by
 * checking nothing.
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path').posix;

// Its versions are released by version-only pull requests, so its files may
// change without one. Its version still never moves back.
const RELEASED_SEPARATELY = new Set(['cache-tax']);

// Everything in the plugin's folder counts, so a new kind of file is covered
// from the day it is added. These two do not need a release of their own.
const NOT_SHIPPED = /^(README\.md$|tests\/)/;

const MARKETPLACE = '.claude-plugin/marketplace.json';
const MANIFEST = '.claude-plugin/plugin.json';
const CODEX_MANIFEST = '.codex-plugin/plugin.json';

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

/**
 * The plugins of one commit by the name people install them under, which is
 * the name of the marketplace entry. The folder is only where that entry points
 * today: keyed by folder, a moved plugin would look like a new one and could
 * restart its version.
 */
function snapshot(commit) {
  const blobs = new Map();
  for (const line of git('ls-tree', '-r', '-z', '--full-tree', commit).split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    blobs.set(line.slice(tab + 1), line.slice(0, tab));
  }
  function manifest(file) {
    if (!blobs.has(file)) return {};
    try {
      return JSON.parse(git('cat-file', 'blob', `${commit}:${file}`)) || {};
    } catch (e) {
      if (e instanceof SyntaxError) return {};
      throw e;
    }
  }

  const folders = new Map();
  const renames = new Map();
  if (blobs.has(MARKETPLACE)) {
    const { plugins, renames: renamed } = manifest(MARKETPLACE);
    for (const [from, to] of Object.entries(renamed || {})) renames.set(from, to);
    if (!Array.isArray(plugins)) throw new Error(`${MARKETPLACE} of ${commit} has no readable list of plugins`);
    for (const { name, source } of plugins) {
      const local = typeof source === 'string' && source.startsWith('./') && !folders.has(name);
      folders.set(name, local ? path.join(source, '.') : null);
    }
  }
  // A plugin that is not listed, or not listed any more, goes by its manifest.
  for (const file of blobs.keys()) {
    const [, folder, dir] = file.match(/^(plugins\/([^/]+))\/\.claude-plugin\/plugin\.json$/) || [];
    if (!folder || [...folders.values()].includes(folder)) continue;
    const { name } = manifest(file);
    const known = typeof name === 'string' ? name : dir;
    if (!folders.has(known)) folders.set(known, folder);
  }

  return {
    names: [...folders.keys()],
    has: (name) => folders.has(name),
    // Claude Code moves installs along this map, so a renamed plugin is still
    // the one people have.
    successor(name) {
      const seen = new Set();
      while (!folders.has(name) && renames.has(name) && !seen.has(name)) {
        seen.add(name);
        name = renames.get(name);
      }
      return folders.has(name) ? name : null;
    },
    folder: (name) => folders.get(name),
    shipped(name) {
      const folder = folders.get(name);
      const files = new Map();
      if (!folder) return files;
      for (const [file, blob] of blobs) {
        const inside = file.startsWith(`${folder}/`) && file.slice(folder.length + 1);
        if (inside && !NOT_SHIPPED.test(inside)) files.set(inside, blob);
      }
      return files;
    },
    manifest: (name, file) => manifest(`${folders.get(name)}/${file}`),
    version(name, file = MANIFEST) {
      const { version } = manifest(`${folders.get(name)}/${file}`);
      return typeof version === 'string' && /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version) ? version : null;
    },
  };
}

function isHigher(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(BigInt));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

function check(base, fork) {
  const [before, current, next] = [fork, base, 'HEAD'].map(snapshot);
  const passed = [];
  const failed = [];

  for (const name of [...new Set([...before.names, ...next.names])].sort()) {
    if (!next.has(name)) {
      const successor = next.successor(name);
      passed.push(successor ? `${name}: renamed to ${successor}` : `${name}: removed`);
      continue;
    }
    const [old, shipped] = [before, next].map((s) => s.shipped(name));
    const files = [...new Set([...old.keys(), ...shipped.keys()])].filter((f) => old.get(f) !== shipped.get(f)).sort();
    const folder = next.folder(name);
    if (before.has(name) && before.folder(name) === folder && !files.length) continue;

    const [was, to] = [before, next].map((s) => s.version(name));
    const earlier = current.names.filter((n) => next.successor(n) === name).map((n) => current.version(n));
    const now = earlier.reduce((a, b) => (a && b && isHigher(b, a) ? b : a && b && a), earlier[0]);
    const manifests = [MANIFEST, CODEX_MANIFEST].filter((f) => shipped.has(f)).map((f) => `${folder}/${f}`).join(' and ');
    const fail = (problem, fix) => failed.push([
      `${name}: ${problem}`,
      ...files.map((f) => `    ${shipped.has(f) ? folder : before.folder(name)}/${f}`),
      `  ${fix}`,
    ].join('\n'));

    if (!folder) {
      fail('the marketplace does not list it once, with a folder of this repository', `Give it one entry in ${MARKETPLACE} with a "source" such as "./plugins/${name}".`);
    } else if (!to) {
      fail('its manifest has no version of the form 1.2.3', `Set "version" in ${folder}/${MANIFEST} to a string such as "1.0.0".`);
    } else if (next.manifest(name, MANIFEST).name !== name) {
      fail('its manifest and the marketplace give it different names', `Set "name" to "${name}" in ${folder}/${MANIFEST}, or list the plugin under the manifest's name.`);
    } else if (shipped.has(CODEX_MANIFEST) && next.version(name, CODEX_MANIFEST) !== to) {
      fail(`its two manifests do not carry the same version, ${to}`, `Set the same "version" in ${manifests}.`);
    } else if (!earlier.length) {
      passed.push(`${name}: ${to}, no earlier version on the base`);
    } else if (!now) {
      fail('its version on the base cannot be read, so nothing shows that this one is higher', 'Compare it with the last version released and say so in the pull request.');
    } else if (to === was && (!files.length || RELEASED_SEPARATELY.has(name))) {
      passed.push(files.length ? `${name}: changed, still ${to}; its versions are released in their own pull requests` : `${name}: moved to ${folder}, unchanged at ${to}`);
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
