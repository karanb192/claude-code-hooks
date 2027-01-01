# Contributing

Thanks for your interest in contributing to claude-code-hooks!

Every hook in this repo ships as an installable **plugin**: a self-contained bundle
under `plugins/<name>/` that the user gets with one `/plugin install` command (hooks +
tests + a README, optionally a skill; no manual `settings.json` editing). New hooks
land the same way. The sections below walk the whole shape.

---

## Adding a plugin

A plugin is a self-contained directory the marketplace installs on its own. Copy the
shape of an existing one ([`plugins/context-hogs/`](plugins/context-hogs) is the
clearest reference for a card-rendering plugin, [`plugins/block-dangerous-commands/`](plugins/block-dangerous-commands)
for a plain guard) and swap the `<name>`.

### Layout

```
plugins/<name>/
├── <name>.js                       # the hook script: lives at the plugin root
├── README.md                       # what it does, config, env vars
├── .claude-plugin/
│   └── plugin.json                 # metadata, and in one case a `hooks` key (see below)
├── .codex-plugin/                  # OPTIONAL: if the plugin also runs in Codex CLI, or names a hooks file above
│   └── plugin.json                 # same version; its `hooks` key names codex-hooks.json, or hooks/hooks.json (see below)
├── codex.js                        # OPTIONAL: the Codex entry point
├── hooks/
│   ├── hooks.json                  # event → command wiring
│   └── codex-hooks.json            # OPTIONAL: the same for Codex, with .codex-plugin/
├── lib/                            # OPTIONAL: files the scripts load
├── skills/                         # OPTIONAL: only if the plugin has an on-demand card
│   └── <skill>/
│       └── SKILL.md                # the /<name>:<skill> command
└── tests/
    └── <name>.test.js              # hermetic tests
```

Guard-style plugins (deny/ask before a tool runs) ship no skill and no commands: the
hook is the whole product. Observability plugins that accumulate state usually ship a
skill that renders their card on demand.

### Follow the script pattern

A shebang, a header comment with the `/plugin install` line (plus the classic
copy-and-`settings.json` path as the alternative), and the `require.main` guard so the
file is both an executable hook and a testable module:

```javascript
#!/usr/bin/env node
/**
 * Hook Name - Event Hook for Matcher. Logs to: ~/.claude/hooks-logs/
 * Setup: /plugin install <name>@claude-code-hooks
 * Classic: copy to ~/.claude/hooks/ and register in .claude/settings.json
 */
// Implementation

if (require.main === module) main();
else module.exports = { /* exported functions for testing */ };
```

Tunables belong in **env vars**, not constants the user must edit: installed plugin
files are overwritten on update, so a hardcoded knob is a knob nobody can turn. The
guard plugins read `HOOK_SAFETY_LEVEL` (validated against `critical`/`high`/`strict`,
falling back to the default on anything else); follow that pattern, validate the
value, and keep a sane default.

### `.claude-plugin/plugin.json` is metadata-only

It carries **only** these keys: `name`, `description`, `version`, `author`
(`{ name, url }`), `homepage`, `license`, `keywords`, and in the one case below `hooks`.
Nothing else.

> ⚠️ **Do NOT** add `skills` or `commands` keys here, and do not name `hooks/hooks.json`
> in a `hooks` key. Claude Code finds `skills/` and `hooks/hooks.json` by itself. When the
> key names that file too, its hooks still run once, but older versions (seen on 2.0.44 and
> 2.1.50) report a load error, **"Duplicate hooks file detected"**.

**When a `hooks` key is right:** only to name an extra hooks file for an event that older
Claude Code versions do not know. Such a version ignores a whole hooks file that names an
unknown event, so in `hooks/hooks.json` the new event would switch off the plugin's other
hooks there. Put it in a file of its own, for example `hooks/instructions-loaded.json`, and
name that file: `"hooks": "./hooks/instructions-loaded.json"`. An event that only makes
sense together with the new one moves with it
([`nerf-receipts`](plugins/nerf-receipts) moves `PostToolUse` with `PostToolUseFailure`).

**Such a plugin also needs a Codex manifest**, even if it does not support Codex. Codex
reads `.claude-plugin/plugin.json` when there is no `.codex-plugin/plugin.json`, and a file
named in `hooks` replaces `hooks/hooks.json` there, so the hooks in that file would stop
running. Add `.codex-plugin/plugin.json` with the same name and version, and name
`./hooks/hooks.json` in its `hooks`, plus the extra file if Codex has one of its events. It
is not needed when Codex has none of the events in `hooks/hooks.json`, as in
[`notify-permission`](plugins/notify-permission).

[`tests/hook-events.test.js`](tests/hook-events.test.js) checks all three: the separate
file, the key and the Codex manifest. It has the version that introduced each event; add
yours there.

### `hooks/hooks.json` conventions

Wire each event to the script by its plugin-root path: always
`node "${CLAUDE_PLUGIN_ROOT}/<name>.js"`. Example (`context-hogs`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Read|Grep|Glob|Bash", "hooks": [
        { "type": "command", "async": true, "command": "node \"${CLAUDE_PLUGIN_ROOT}/<name>.js\"" }] }],
    "SessionEnd": [
      { "hooks": [
        { "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/<name>.js\"" }] }]
  }
}
```

**The `async` rule**: `"async": true` is for **pure recorder events only** (they
append to a ledger and their stdout is ignored, so they add ~zero latency). Any event
whose output Claude Code actually consumes **MUST stay synchronous**:

- injects `additionalContext`: `dead-end-registry` `UserPromptSubmit`,
  `standup-autopilot` `SessionStart`
- returns a `permissionDecision`: every guard plugin's `PreToolUse`,
  `dead-end-registry` `PreToolUse`
- rewrites `updatedInput`: `pr-provenance-stamp` `PreToolUse`
- blocks via exit code 2: `config-watch` `ConfigChange`

Mark one of those `async` and its output is dropped: the feature silently no-ops (a
guard that denies asynchronously denies nothing).

`SessionEnd` is not on that list: Claude Code discards what a hook returns there,
`systemMessage` included, so nothing a plugin builds at session end is displayed. Use the
event to save state (`context-hogs` writes its suggestion file there, `dead-rules-audit` and
`nerf-receipts` save their records) and show the card through the plugin's slash command. To
show it by itself as well, return it as `systemMessage` from a synchronous `SessionStart`: the
person sees that text and the model does not. `context-hogs`, `nerf-receipts`,
`dead-rules-audit` and `bounty-board` do so. `bounty-board` removes its ledger at session end,
so it shows the board there and its payout card from `PostToolUse`, each time a bounty is paid.

### The skill (card-rendering plugins only)

A plugin with an on-demand card ships one skill that renders it. `skills/<skill>/SKILL.md`:

```markdown
---
name: <skill>
description: One line describing what the card shows
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/<name>.js" --render)
---

# Title

!`node "${CLAUDE_PLUGIN_ROOT}/<name>.js" --render`

Prose telling Claude how to summarize the rendered card. Keep it short; do not re-run
any commands.
```

- Frontmatter `name` **must match the folder name**; `disable-model-invocation: true`
  keeps it an explicit slash command, not something the model fires on its own.
- The `!`…`` line shells out to your script's `--render` mode. Keep it one plain command
  and repeat it word for word in `allowed-tools`. Outside auto mode Claude Code aborts a
  slash command whose inline command is not pre-approved, and a line with `||`, `&&`, `;`
  or a redirect is checked part by part, so one approval no longer covers it.
  `tests/skill-commands.test.js` checks both.
- It is invoked as **`/<name>:<skill>`**, e.g. `/context-hogs:leaderboard`.

### The hook-script contract

`<name>.js` is the hook (and, for card plugins, its own render CLI). It must:

- Read the event JSON from **stdin** as UTF-8 text (`process.stdin.setEncoding('utf8')`
  before the first read, so a character split across two reads is decoded as it was
  sent), `JSON.parse` it, and branch on `data.hook_event_name`.
- **Never crash the agent loop**: on any error (bad JSON included) print `{}` and
  `exit 0`. Wrap `main()` in try/catch. (`cache-tax` is the one plugin that prints
  nothing on bad input; it also exits 0.)
- **Guards are the exception.** A plugin that returns a `permissionDecision` must
  refuse the call when its check throws after the input parsed: print a deny with a
  `[guard-error]` reason (Codex: exit 2 with the reason on stderr), or `{}` only when
  `HOOK_FAIL_OPEN=true`. Its `hooks.json` entry sets `"timeout": 10` and
  `"onFailure": "block"`, and its Codex command ends in `|| exit 2`.
- Keep the `require.main === module` guard and `module.exports` your **pure
  functions** so tests can import them without spawning.
- Card plugins: implement a **`--render`** branch (`process.argv.includes('--render')`)
  that prints the card to stdout; this is what the skill calls.
- Log meaningful events to **`~/.claude/hooks-logs/<date>.jsonl`**; keep durable
  per-plugin state under **`~/.claude/<name>/`**.

### Tests

Put them in **`plugins/<name>/tests/<name>.test.js`** and keep them **hermetic**. Load
[`tests/isolate.js`](tests/isolate.js) before anything else of ours:

```js
require('../../../tests/isolate.js');
```

It gives the test process, and every process it starts, an empty temp `HOME` and
`USERPROFILE`, no settings from the shell (`HOOK_*`, `CLAUDE_*`, `GIT_*` and the rest of
the list in that file) and no global or system git config. So a run never touches the
real home dir or flips on ambient shell state, also when you start one file with
`node --test`. It has to come first because the scripts read `HOME` and their settings
when they load. If your hook reads variables with a new prefix, add the prefix there
([`tests/isolation.test.js`](tests/isolation.test.js) fails until you do). Set `HOME` or
a setting yourself only where a test is about it. `npm test` also fails if any test wrote
to the home folder it was given. Resolve paths via `__dirname` so the suite passes from
any cwd.

Test speed with [`tests/growth.js`](tests/growth.js), which compares how the time grows with
the input. A limit on the clock never decides a verdict: a busy machine would fail it.

The `npm test` glob (`plugins/**/tests/*.test.js`) picks the file up automatically,
**as long as it sits exactly one level under `plugins/<name>/tests/`**. The meta guard
[`tests/test-discovery.test.js`](tests/test-discovery.test.js)
fails the suite if any `*.test.js` lands at a depth the glob can't reach, so coverage
loss surfaces instead of hiding behind a green run.

### Register the plugin

A plugin isn't discoverable until it's listed. Add it in all of:

1. **`.claude-plugin/marketplace.json`**: a new entry in `plugins[]` with `name`,
   `source` (`"./plugins/<name>"`), `description`, `category`, and `tags`.
2. **README.md**: a row in the table under the matching event section of
   [🪝 Hooks](README.md), and a row in the plugin table under
   [🔌 Install as a plugin](README.md) (third column: the `/<name>:<skill>` command,
   or the key config note for plugins without one).
3. **`site/index.html`**: add a card in the marketplace section and keep the
   plugin/tool **counts** in the surrounding copy accurate.

### Validate before you PR

Run these from the repo root (`<name>` = your plugin):

```bash
# 1. Everything parses (JS + the three JSON files)
node --check plugins/<name>/<name>.js
node -e "['plugins/<name>/.claude-plugin/plugin.json','plugins/<name>/hooks/hooks.json','.claude-plugin/marketplace.json'].forEach(f=>JSON.parse(require('fs').readFileSync(f)))"

# 2. The marketplace agrees the plugin is well-formed
claude plugin validate ./plugins/<name>

# 3. Garbage stdin must degrade to `{}` and exit 0 (never crash the loop)
echo 'not json {{{' | node plugins/<name>/<name>.js   # → {}

# 4. Full suite green
npm test
```

---

## Code Style

- Keep it concise: no over-engineering
- Use Node.js built-in modules where possible
- Log to `~/.claude/hooks-logs/` using JSONL format
- Handle errors gracefully: output `{}` on failure, except in a guard, which refuses
  the call (see [the contract](#the-hook-script-contract))
- Export core functions for testability
- Tunables are env vars with validated values and sane defaults, never
  edit-this-constant knobs

## Testing

```bash
npm test                                     # whole suite (must be green before merging)
node --test plugins/<name>/tests/<name>.test.js   # a single plugin's file
```

The formatting tests run the real tools: Prettier 3 and `ruff`. Where one is
missing, its tests are skipped and say which tool they need; in CI they always run.

## Changing a guard

The seven guards (`block-dangerous-commands`, `case-insensitive-guard`, `config-guard`, `git-safety`, `protect-secrets`, `protect-tests`, `subagent-spawn-cap`) also ship inside `guard-pack` and run in Codex, so a change to one of them touches more than its own script:

1. Copy the changed script over `plugins/guard-pack/lib/<name>.js`. The two files must be byte-identical (`plugins/guard-pack/tests/guard-pack.test.js`).
2. Bump the guard's version in both of its manifests, `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json`. The tests check that the two carry the same number (`tests/codex-standalone.test.js`); that you bumped at all is checked on the pull request (see [Versioning](#versioning)).
3. Bump `guard-pack`'s version in both of its manifests too, because its copy changed. Again the tests only check that the two match (`plugins/guard-pack/tests/codex.test.js`).
4. Some files under `lib/` are one file kept in several plugins, and a change to one copy goes into all of them, with a version bump in both manifests of every plugin that ships it:
   - `lib/host.js`: the seven guards, `guard-pack`, `auto-stage`, `format-code` and `session-logger`
   - `lib/dispatch.js` and `lib/codex-runner.js`: the seven guards and `guard-pack` (`tests/codex-standalone.test.js`)
   - `lib/codex-workflow.js`: `auto-stage`, `format-code` and `session-logger` (`tests/codex-workflows.test.js`)
5. The block between `// >>> shell-reading` and `// <<< shell-reading` is the same in `block-dangerous-commands`, `git-safety` and `protect-secrets` (`tests/shell-reading.test.js`).
6. If the change makes a guard allow something it refused, compare its verdicts with `main` before you open the PR: the commands in the guard's tests, the recorded replay in `tests/shell-rewrites.test.js`, and the forms next to the one you are fixing (other flags, quoting, a second command on the line). Nothing `main` refuses may become allowed, and no refusal may drop to a lower level, except the exact harmless forms the change is for. Say in the PR which forms are now allowed, and list the harmless forms you left refused because allowing them would let something else through. A false-positive fix that also lets a dangerous command through is the usual way a guard gets weaker.

## Versioning

Plugin versions are independent of the repo `package.json` version and independent of each other. Bump a plugin's `version` in its `.claude-plugin/plugin.json` whenever that plugin's shipped files change: the install cache is keyed by version, so a bump is what forces installed copies to refresh. Versions only ever move forward: never reset or downgrade one for cosmetic consistency (a re-published old version can collide with a stale cached copy of that same version on users' machines). Describe the bump in the PR so it is intentional rather than drift.

The `Plugin versions` job checks this on every pull request, against the branch it will merge into. It counts every file in the plugin's folder as shipped, both manifests included, except the plugin's own `README.md` and its `tests/`: a change to those alone needs no bump. The new version must be higher than the one on the base branch, so if another pull request has taken your number in the meantime, take the next one. `cache-tax` is the one exception: its versions are released in pull requests of their own, so its files may change without a bump, but its version still may not go back.

The job compares plugins by folder, so it needs the layout this repository has: every plugin in `plugins/<name>/`, with that same name in its manifests and in its one marketplace entry, whose `source` is `./plugins/<name>`. A plugin with two manifests carries the same version in both. The job does not follow moves or renames. A layout that differs, or a marketplace `renames` map, fails and says what differs, and a maintainer compares the versions by hand and decides. A folder that is gone counts as a removed plugin and a folder that was not there as a new one, so say so in the PR when they are the same plugin under another name.

To run the check yourself, commit your change and run `node tests/version-bumps.js`. It compares with `origin/main`; in a fork, fetch this repository and name its branch instead (`node tests/version-bumps.js upstream/main`). `npm test` does not run it.

## Pull Request Process

1. Fork the repo
2. Create a feature branch (`git checkout -b feat/my-plugin`)
3. Add your work + tests: the `plugins/<name>/` bundle + tests + all three
   registration touchpoints, plus a `version` bump if you touch an existing plugin
4. Run `npm test` to ensure all tests pass
5. Submit a PR with a clear description (call out any plugin `version` bump)

## Hook & plugin ideas

Looking for inspiration? These aren't covered yet:

- [ ] Notify Discord/Telegram on permission prompts
- [ ] Protected-branch guarding beyond `git-safety`: it already denies git ops on
      the hardcoded `main`/`master`, so the open work is a *configurable* branch list or
      catching *non-git* writes (editor Edit/Write, `>` redirects) on a protected branch
- [ ] Log all commands to an external service
- [ ] Rate limit tool calls

## Questions?

Open an issue if you have questions or want to discuss an idea before implementing.
