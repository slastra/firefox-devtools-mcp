/**
 * Line diff between two formatted snapshots of the same page.
 *
 * Every formatted line starts with the node's UID, and a UID stays with its
 * element until the element is removed, so two snapshots can be compared
 * node by node rather than line by line.
 */

interface SnapshotLine {
  uid: string;
  depth: number;
  /** The line without its indentation */
  body: string;
  /** UID of the nearest ancestor line, if any */
  parent: string | undefined;
}

export interface SnapshotDiff {
  added: number;
  removed: number;
  changed: number;
  unchanged: number;
  /** Share of the earlier snapshot's nodes still present, from 0 to 1 */
  kept: number;
  /** Rendered change list; empty when nothing changed */
  lines: string[];
}

function parse(text: string): SnapshotLine[] {
  const out: SnapshotLine[] = [];
  const stack: SnapshotLine[] = [];
  for (const raw of text.split('\n')) {
    const body = raw.trimStart();
    const match = /^uid=(\S+)/.exec(body);
    if (!match) {
      continue;
    }
    const depth = Math.floor((raw.length - body.length) / 2);
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) {
      stack.pop();
    }
    const line: SnapshotLine = {
      uid: match[1]!,
      depth,
      body: body.trimEnd(),
      parent: stack[stack.length - 1]?.uid,
    };
    out.push(line);
    stack.push(line);
  }
  return out;
}

/**
 * Compare two formatted snapshots. Added subtrees are printed as indented
 * blocks under the UID they appeared in; a removed subtree is printed as its
 * top node with a count of what went with it; a node whose line changed is
 * printed with its earlier line.
 */
export function diffSnapshots(before: string, after: string): SnapshotDiff {
  const old = parse(before);
  const now = parse(after);
  const oldByUid = new Map(old.map((l) => [l.uid, l]));
  const nowUids = new Set(now.map((l) => l.uid));

  const lines: string[] = [];
  let added = 0;
  let changed = 0;
  let unchanged = 0;

  for (let i = 0; i < now.length; i++) {
    const line = now[i]!;
    const prev = oldByUid.get(line.uid);
    if (prev) {
      if (prev.body === line.body) {
        unchanged++;
      } else {
        changed++;
        lines.push(`~ ${line.body}`);
        lines.push(`    was: ${prev.body}`);
      }
      continue;
    }
    // The new node, its new siblings that follow it, and the new nodes nested under
    // them, as one block.
    lines.push(`+ in ${line.parent ? `uid=${line.parent}` : 'the root'}:`);
    let j = i;
    do {
      const sub = now[j]!;
      added++;
      lines.push(`    ${'  '.repeat(sub.depth - line.depth)}${sub.body}`);
      j++;
    } while (
      j < now.length &&
      !oldByUid.has(now[j]!.uid) &&
      (now[j]!.depth > line.depth ||
        (now[j]!.depth === line.depth && now[j]!.parent === line.parent))
    );
    i = j - 1;
  }

  let removed = 0;
  const gone = new Set<string>();
  for (const line of old) {
    if (nowUids.has(line.uid)) {
      continue;
    }
    removed++;
    gone.add(line.uid);
    if (line.parent && gone.has(line.parent)) {
      continue;
    }
    const descendants = countDescendants(old, line, nowUids);
    lines.push(
      `- ${line.body}${descendants > 0 ? ` (and ${descendants} node${descendants === 1 ? '' : 's'} inside)` : ''}`
    );
  }

  return {
    added,
    removed,
    changed,
    unchanged,
    kept: old.length === 0 ? 0 : (unchanged + changed) / old.length,
    lines,
  };
}

function countDescendants(lines: SnapshotLine[], top: SnapshotLine, present: Set<string>): number {
  let n = 0;
  for (let i = lines.indexOf(top) + 1; i < lines.length && lines[i]!.depth > top.depth; i++) {
    if (!present.has(lines[i]!.uid)) {
      n++;
    }
  }
  return n;
}
