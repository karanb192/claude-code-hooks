// What a file held before a Codex patch, from the patch and the file after it.
// auto-stage and format-code have the same copy.

// The hunks of each updated file: the lines it had and the lines it got.
function updateHunks(text) {
  const updates = [];
  let hunks = null;
  for (const line of text.split('\n').map((l) => l.replace(/\r$/, ''))) {
    const header = hunks ? line.trimEnd() : line.trim();
    if (/^\*\*\* (?:(?:Add|Delete) File: |End Patch$)/.test(header)) hunks = null;
    else if (header.startsWith('*** Update File: ')) updates.push(hunks = []);
    else if (!hunks || /^\*\*\* (?:Move to: |End of File$)/.test(header)) continue;
    else if (header === '@@' || header.startsWith('@@ ')) hunks.push({ old: [], now: [] });
    else {
      if (!hunks.length) hunks.push({ old: [], now: [] });
      const { old, now } = hunks[hunks.length - 1];
      if (line[0] !== '+') old.push(line.slice(1));
      if (line[0] !== '-') now.push(line.slice(1));
    }
  }
  return updates;
}

// How much of a file one undo may compare: characters, and one more for each
// line looked at. Far more than an ordinary patch needs, and still under a second.
const UNDO_BUDGET = 200e6;

// The text before the patch, from the text after it. The event does not carry
// it, so this is an answer only where there is one: every hunk's new lines are
// in the file exactly once, in order. Otherwise undefined. Repeated lines can make
// the search long, so it stops when `budget.left` is used up, also undefined.
function undoHunks(text, hunks, budget = { left: UNDO_BUDGET }) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const isAt = (i, wanted) => {
    for (let k = 0; k < wanted.length; k++) {
      const line = lines[i + k], sameLength = line.length === wanted[k].length;
      budget.left -= sameLength ? 1 + line.length : 1;
      if (budget.left < 0 || !sameLength || line !== wanted[k]) return false;
    }
    return true;
  };
  const before = [];
  let done = 0;
  for (const { old, now } of hunks) {
    if (!now.length) return undefined;
    let found = -1;
    for (let i = 0; i + now.length <= lines.length; i++) {
      const here = isAt(i, now);
      if (budget.left < 0 || (here && found >= 0)) return undefined;
      if (here) found = i;
    }
    if (found < done) return undefined;
    // One at a time: a long file has more lines than a call can take arguments.
    for (let i = done; i < found; i++) before.push(lines[i]);
    for (const line of old) before.push(line);
    done = found + now.length;
  }
  return before.concat(lines.slice(done)).join('\n');
}

module.exports = { UNDO_BUDGET, undoHunks, updateHunks };
