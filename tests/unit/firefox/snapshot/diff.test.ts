/**
 * Unit tests for the snapshot diff
 */

import { describe, it, expect } from 'vitest';
import { diffSnapshots } from '@/firefox/snapshot/diff.js';

const BEFORE = [
  'uid=e0 main',
  '  uid=e1 heading "Results (3)" tag=h2',
  '  uid=e2 list',
  '    uid=e3 listitem text="one"',
  '    uid=e4 listitem text="two"',
  '    uid=e5 listitem text="three"',
  '  uid=e6 button "Load more"',
  '    uid=e7 img "spinner"',
  '',
].join('\n');

describe('diffSnapshots', () => {
  it('reports nothing for an identical snapshot', () => {
    const d = diffSnapshots(BEFORE, BEFORE);
    expect(d).toMatchObject({ added: 0, removed: 0, changed: 0, unchanged: 8, kept: 1 });
    expect(d.lines).toEqual([]);
  });

  it('prints an added subtree as one block under the node it appeared in', () => {
    const after = BEFORE.replace(
      '    uid=e5 listitem text="three"\n',
      '    uid=e5 listitem text="three"\n    uid=e8 listitem text="four"\n      uid=e9 link "open"\n'
    );
    const d = diffSnapshots(BEFORE, after);
    expect(d).toMatchObject({ added: 2, removed: 0, changed: 0 });
    expect(d.lines).toEqual([
      '+ in uid=e2:',
      '    uid=e8 listitem text="four"',
      '      uid=e9 link "open"',
    ]);
  });

  it('shows a changed line with what it was', () => {
    const after = BEFORE.replace('Results (3)', 'Results (4)');
    const d = diffSnapshots(BEFORE, after);
    expect(d.changed).toBe(1);
    expect(d.lines).toEqual([
      '~ uid=e1 heading "Results (4)" tag=h2',
      '    was: uid=e1 heading "Results (3)" tag=h2',
    ]);
  });

  it('prints a removed subtree once, counting what went with it', () => {
    const after = BEFORE.replace('  uid=e6 button "Load more"\n    uid=e7 img "spinner"\n', '');
    const d = diffSnapshots(BEFORE, after);
    expect(d).toMatchObject({ removed: 2, added: 0, kept: 6 / 8 });
    expect(d.lines).toEqual(['- uid=e6 button "Load more" (and 1 node inside)']);
  });

  it('keeps new siblings in one block and starts another after a node that already existed', () => {
    const after = BEFORE.replace(
      '  uid=e2 list\n',
      '  uid=e2 list\n    uid=e10 group "new"\n    uid=e11 separator\n'
    ).replace(
      '    uid=e3 listitem text="one"\n',
      '    uid=e3 listitem text="one"\n    uid=e12 listitem text="one and a half"\n'
    );
    const d = diffSnapshots(BEFORE, after);
    expect(d.added).toBe(3);
    expect(d.lines).toEqual([
      '+ in uid=e2:',
      '    uid=e10 group "new"',
      '    uid=e11 separator',
      '+ in uid=e2:',
      '    uid=e12 listitem text="one and a half"',
    ]);
  });

  it('reports a new page as almost nothing kept', () => {
    const d = diffSnapshots(BEFORE, 'uid=e20 main\n  uid=e21 heading "Elsewhere"\n');
    expect(d.kept).toBe(0);
    expect(d.removed).toBe(8);
    expect(d.lines[d.lines.length - 1]).toBe('- uid=e0 main (and 7 nodes inside)');
  });
});
