#!/usr/bin/env node
/**
 * The rule-search block that block-dangerous-commands, git-safety and
 * protect-secrets each carry between the `>>> rule-search` and
 * `<<< rule-search` markers. Each plugin installs on its own, so the block is
 * copied, not shared at run time; this file pins the copies and holds the rules
 * of the first two to the answer of the JavaScript regex engine.
 * plugins/protect-secrets/tests/regression-growth.test.js does that for the
 * third, and for every form of syntax that the block knows.
 *
 * Run: node --test tests/rule-search.test.js
 */

require('./isolate.js');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GUARDS = ['block-dangerous-commands', 'git-safety', 'protect-secrets'];
const file = (g) => path.join(ROOT, 'plugins', g, `${g}.js`);
const block = (g) => {
  const s = fs.readFileSync(file(g), 'utf8');
  const a = s.indexOf('// >>> rule-search');
  const b = s.indexOf('// <<< rule-search');
  assert.ok(a >= 0 && b > a, `${g}: rule-search markers missing`);
  return s.slice(a, b);
};

it('the marked block is byte-identical in the three guards', () => {
  const first = block(GUARDS[0]);
  for (const g of GUARDS.slice(1)) assert.strictEqual(block(g), first, `${g} drifted from ${GUARDS[0]}; copy the block over`);
});

// Lines that between them match every rule, and every reading a rule has of a line with quotes.
const LINES = {
  'git-safety': [
    'git push --force origin a', 'git -C "a b" push -uf \'+b\'', 'git -c a=b push origin +main', 'git push origin HEAD:refs/heads/main', 'git --git-dir a push "master"', 'git push o heads/master)',
    'git branch -D a main', 'git branch "--delete" master;', 'git --no-pager commit -m a', 'git merge a', 'git -P rebase b', 'git reset a', 'git cherry-pick a', 'git revert a', 'git am a', 'git pull a b',
    'gh pr -R a/b merge 1', 'gh pr close 1', 'gh issue -x y close', 'gh release delete v1', 'gh repo --yes delete',
  ],
  'block-dangerous-commands': [
    'rm -rf ~', 'rm a b "~/"', 'rm ~/.[!.]* x', 'rm -r $HOME/*', "rm '${HOME}/..' a", 'rm a ~/.. ; x', 'rm -f x $HOME)', 'rm /home/a/', 'rm -r "/Users/b/*"', 'rm -rf / ', 'rm //* x', 'rm -r /etc/a', 'rm /usr',
    'rm -rf .', 'rm a ././?*', 'rm .??*/ x', 'rm * ', 'rm a/../.. b', 'rm -r ..', 'dd if=a of=/dev/sda', 'mkfs.ext4 -L a /dev/nvme0', 'git push -f origin main', 'git push origin +a:refs/heads/master', 'git push a main --force',
    'git reset a --hard', 'git -C a clean -fd', 'git clean a --forc', 'git clean -e x -df', 'chmod -R 777 a', 'chmod --silent a+rwx "b"', 'chmod a 0777', 'docker volume rm a', 'docker -H "a b" system prune -a --volumes',
    'docker --context=c compose -p x down a -v', 'docker-compose --file a down --volumes', 'docker -papp volume prune', 'git push -qf', 'git push a "+b"', 'git checkout .', 'git -c "a=b c" checkout ./x',
    'sudo rm a', 'sudo -u b /bin/rm c', 'docker image prune', 'crontab -r',
  ],
};
// The characters beside the ones that the block treats as the end of a text or as not ASCII.
const ODD = ['\x7f', '\x80', '\x81', '\x82', '\xa0', '\xff', '\u0100', '\u017f', '\u212a', '\uffff'];

describe('a rule gives the answer of the JavaScript engine', () => {
  for (const [guard, lines] of Object.entries(LINES)) {
    const { PATTERNS } = require(file(guard));
    it(`${guard}: on a line for each rule, cut, broken and joined at every place`, () => {
      const rules = PATTERNS.flatMap((p) => Object.entries(p).filter(([, regex]) => regex instanceof RegExp && regex.constructor !== RegExp).map(([key, regex]) => ({ id: `${p.id} ${key}`, regex })));
      assert.ok(rules.length >= PATTERNS.length - 3, 'the rules are matched by the block');
      const texts = new Set();
      lines.forEach((line, n) => {
        for (let k = 0; k <= line.length; k++) {
          texts.add(line.slice(0, k));
          texts.add(line.slice(0, k) + line.slice(k + 1));
          texts.add(line.slice(0, k) + ' \n;|"\''[k % 6] + line.slice(k));
          texts.add(line.slice(0, k) + ODD[(n + k) % ODD.length] + line.slice(k));
        }
        for (const other of [lines[(n + 1) % lines.length], lines[(n + 7) % lines.length]]) for (const by of [' ', ' ; ', '\n', ' "', '\u0081']) texts.add(line + by + other);
      });
      for (const ch of ODD) for (const line of lines) for (const text of [ch + line, line + ch, line.replace(/ /g, ch), line.replace(/ /, ' ' + ch), line.replace(/ (?=[^ ]*$)/, ' ' + ch)]) texts.add(text);
      const unmatched = new Set(rules.map(({ id }) => id));
      for (const { id, regex } of rules) {
        const engine = new RegExp(regex.source, regex.flags);
        for (const text of texts) {
          const wanted = engine.test(text);
          if (wanted) unmatched.delete(id);
          if (regex.test(text) !== wanted) assert.fail(`${id} should be ${wanted} for ${JSON.stringify(text)}`);
        }
      }
      assert.deepStrictEqual([...unmatched], [], 'each rule needs a line that it matches');
    });

    it(`${guard}: and a refusal can be printed and serialized, before and after the rule was used`, () => {
      for (const command of lines) {
        for (let k = 0; k < 2; k++) {
          const { blocked, pattern } = require(file(guard)).checkCommand(command, guard === 'git-safety' ? 'main' : 'strict', 'strict');
          if (!blocked) continue;
          assert.strictEqual(JSON.parse(JSON.stringify(pattern)).id, pattern.id, command);
          for (const value of Object.values(pattern)) if (value instanceof RegExp) assert.deepStrictEqual(Object.keys(value), []);
        }
      }
    });
  }
});
