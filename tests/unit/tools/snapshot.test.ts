/**
 * Unit tests for snapshot tools
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { removeDir } from '../../helpers/fs.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  takeSnapshotTool,
  findElementsTool,
  resolveUidToSelectorTool,
  clearSnapshotTool,
} from '../../../src/tools/snapshot.js';
import type { McpToolResponse } from '../../../src/types/common.js';

function textOf(response: McpToolResponse): string {
  return response.content.map((c) => ('text' in c ? c.text : '')).join('\n');
}

describe('Snapshot Tools', () => {
  describe('Tool Definitions', () => {
    it('should have correct tool names', () => {
      expect(takeSnapshotTool.name).toBe('take_snapshot');
      expect(findElementsTool.name).toBe('find_elements');
      expect(resolveUidToSelectorTool.name).toBe('resolve_uid_to_selector');
      expect(clearSnapshotTool.name).toBe('clear_snapshot');
    });

    it('findElementsTool should expose the query options and require none', () => {
      const { properties } = findElementsTool.inputSchema;
      expect(properties?.text.type).toBe('string');
      expect(properties?.exact.type).toBe('boolean');
      expect(properties?.role.type).toBe('string');
      expect(properties?.selector.type).toBe('string');
      expect(properties?.visibleOnly.type).toBe('boolean');
      expect(properties?.limit.type).toBe('number');
      expect('required' in findElementsTool.inputSchema).toBe(false);
      expect(findElementsTool.annotations.readOnlyHint).toBe(true);
    });

    it('should have valid descriptions', () => {
      expect(takeSnapshotTool.description).toContain('snapshot');
      expect(resolveUidToSelectorTool.description).toContain('UID');
      expect(clearSnapshotTool.description).toContain('Clear');
    });

    it('should have valid input schemas', () => {
      expect(takeSnapshotTool.inputSchema.type).toBe('object');
      expect(resolveUidToSelectorTool.inputSchema.type).toBe('object');
      expect(clearSnapshotTool.inputSchema.type).toBe('object');
    });
  });

  describe('handleFindElements', () => {
    let findElements: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      findElements = vi.fn();
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ findElements }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should reject a query without criteria', async () => {
      const { handleFindElements } = await import('../../../src/tools/snapshot.js');

      for (const args of [{}, { text: '  ' }, { role: '' }]) {
        const result = await handleFindElements(args);
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('At least one of text, role, or selector');
      }
      expect(findElements).not.toHaveBeenCalled();
    });

    it('should pass only the given options through and list matches with UIDs', async () => {
      findElements.mockResolvedValue({
        matches: [
          {
            uid: 'e12',
            tag: 'a',
            role: 'link',
            name: '37 stars',
            href: 'https://example.test/stargazers',
            visible: true,
            inViewport: true,
          },
          {
            uid: 'e13',
            tag: 'a',
            role: 'link',
            name: '37 stars',
            visible: false,
            inViewport: false,
          },
          {
            uid: 'e14',
            tag: 'input',
            role: 'checkbox',
            name: 'Schedule',
            field: 'schedule',
            checked: true,
            visible: true,
            inViewport: true,
          },
        ],
        total: 3,
        nextElementId: 15,
      });
      const { handleFindElements } = await import('../../../src/tools/snapshot.js');

      const result = await handleFindElements({ text: '37 stars', visibleOnly: false });

      expect(result.isError).toBeUndefined();
      expect(findElements).toHaveBeenCalledWith({ text: '37 stars', visibleOnly: false });
      const text = textOf(result);
      expect(text).toContain('3 matches for text="37 stars"');
      expect(text).toContain('uid=e14 checkbox tag=input "Schedule" field=schedule [checked]');
      expect(text).toContain(
        'uid=e12 link tag=a "37 stars" href="https://example.test/stargazers"'
      );
      expect(text).toContain('uid=e13 link tag=a "37 stars" [hidden]');
    });

    it('should say when the limit hid matches', async () => {
      findElements.mockResolvedValue({
        matches: [
          {
            uid: 'e1',
            tag: 'button',
            role: 'button',
            name: 'Item',
            visible: true,
            inViewport: false,
          },
        ],
        total: 5,
        nextElementId: 2,
      });
      const { handleFindElements } = await import('../../../src/tools/snapshot.js');

      const result = await handleFindElements({ role: 'button', limit: 1 });

      expect(findElements).toHaveBeenCalledWith({ role: 'button', limit: 1 });
      expect(textOf(result)).toContain('1 of 5 matches for role=button');
      expect(textOf(result)).toContain('[offscreen]');
    });

    it('should explain an empty result', async () => {
      findElements.mockResolvedValue({ matches: [], total: 0, nextElementId: 1 });
      const { handleFindElements } = await import('../../../src/tools/snapshot.js');

      const result = await handleFindElements({ selector: '.missing' });

      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain('No elements matched selector=.missing');
      expect(textOf(result)).toContain('visibleOnly: false');
    });

    it('should surface finder errors', async () => {
      findElements.mockRejectedValue(new Error('Invalid selector syntax: "li["'));
      const { handleFindElements } = await import('../../../src/tools/snapshot.js');

      const result = await handleFindElements({ selector: 'li[' });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Invalid selector syntax');
    });
  });

  describe('Schema Properties', () => {
    it('takeSnapshotTool should have snapshot options', () => {
      const { properties } = takeSnapshotTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.maxLines).toBeDefined();
      expect(properties?.includeAttributes).toBeDefined();
      expect(properties?.includeText).toBeDefined();
      expect(properties?.maxDepth).toBeDefined();
    });

    it('takeSnapshotTool options should have correct types', () => {
      const { properties } = takeSnapshotTool.inputSchema;
      expect(properties?.maxLines.type).toBe('number');
      expect(properties?.includeAttributes.type).toBe('boolean');
      expect(properties?.includeText.type).toBe('boolean');
      expect(properties?.maxDepth.type).toBe('number');
    });

    it('takeSnapshotTool should have includeAll property with boolean type', () => {
      const { properties } = takeSnapshotTool.inputSchema;
      expect(properties?.includeAll).toBeDefined();
      expect(properties?.includeAll.type).toBe('boolean');
    });

    it('takeSnapshotTool should have selector property with string type', () => {
      const { properties } = takeSnapshotTool.inputSchema;
      expect(properties?.selector).toBeDefined();
      expect(properties?.selector.type).toBe('string');
    });

    it('resolveUidToSelectorTool should require uid', () => {
      const { properties, required } = resolveUidToSelectorTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.uid).toBeDefined();
      expect(required).toContain('uid');
    });

    it('takeSnapshotTool should have optional saveTo and preview', () => {
      const { properties } = takeSnapshotTool.inputSchema;
      expect(properties?.saveTo).toBeDefined();
      expect(properties?.saveTo.type).toEqual(['boolean', 'string']);
      expect(properties?.preview).toBeDefined();
      expect(properties?.preview.type).toBe('number');
    });
  });

  describe('Handler: saveTo behavior', () => {
    const ROOT = {
      uid: 'uid-root',
      role: 'main',
      tag: 'div',
      children: [
        { uid: 'uid-1', role: 'button', tag: 'button', name: 'One', children: [] },
        { uid: 'uid-2', role: 'button', tag: 'button', name: 'Two', children: [] },
        { uid: 'uid-3', role: 'button', tag: 'button', name: 'Three', children: [] },
      ],
    };
    let tempDir: string;

    beforeEach(() => {
      tempDir = join(tmpdir(), `snapshot-test-${Date.now()}`);

      vi.doMock('../../../src/index.js', () => ({
        args: { unrestrictedSavePaths: true },
        getFirefox: vi.fn().mockResolvedValue({
          takeSnapshot: vi.fn().mockResolvedValue({ json: { root: ROOT, truncated: false } }),
          getCurrentContextId: () => 'ctx-1',
        }),
      }));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      if (existsSync(tempDir)) {
        removeDir(tempDir);
      }
    });

    it('should save the full snapshot tree ignoring maxLines', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      const filePath = join(tempDir, 'snapshot.txt');
      const result = await handleTakeSnapshot({ saveTo: filePath, maxLines: 1 });

      expect(result.isError).toBeUndefined();
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('Snapshot saved to:');
      const fileContent = readFileSync(filePath, 'utf8');
      expect(fileContent).toContain('uid=uid-1');
      expect(fileContent).toContain('uid=uid-2');
      expect(fileContent).toContain('uid=uid-3');
      expect(fileContent.split('\n').length).toBeGreaterThan(1);
    });

    it('should include a preview when preview is given', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      const result = await handleTakeSnapshot({
        saveTo: join(tempDir, 'snapshot.txt'),
        preview: 100,
      });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('Preview:');
    });
  });

  describe('Handler: diff', () => {
    type Node = { uid: string; role: string; tag: string; name?: string; children: Node[] };
    const item = (uid: string, name: string): Node => ({
      uid,
      role: 'listitem',
      tag: 'li',
      name,
      children: [],
    });
    let root: Node;
    let context: string;
    let truncated: boolean;

    beforeEach(async () => {
      vi.resetModules();
      context = 'ctx-1';
      truncated = false;
      root = {
        uid: 'e0',
        role: 'list',
        tag: 'ul',
        children: [item('e1', 'one'), item('e2', 'two'), item('e3', 'three')],
      };
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({
          takeSnapshot: vi.fn(async () => ({
            json: { root: structuredClone(root), truncated },
          })),
          getCurrentContextId: () => context,
          clearSnapshot: vi.fn(),
        }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('falls back to a full snapshot when there is no baseline', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      const text = textOf(await handleTakeSnapshot({ diff: true }));
      expect(text).toContain('[full snapshot: no earlier snapshot of this tab with these options]');
      expect(text).toContain('uid=e1 listitem "one"');
    });

    it('returns only what changed since the previous snapshot', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      await handleTakeSnapshot({});
      root.children.push(item('e4', 'four'));
      root.children[0] = item('e1', 'one (done)');
      const text = textOf(await handleTakeSnapshot({ diff: true }));
      expect(text).toBe(
        [
          'Snapshot diff: 1 added, 0 removed, 1 changed, 3 unchanged',
          '',
          '~ uid=e1 listitem "one (done)" tag=li',
          '    was: uid=e1 listitem "one" tag=li',
          '+ in uid=e0:',
          '    uid=e4 listitem "four" tag=li',
        ].join('\n')
      );
    });

    it('says when nothing changed', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      await handleTakeSnapshot({});
      const text = textOf(await handleTakeSnapshot({ diff: true }));
      expect(text).toBe('Snapshot diff: nothing changed in the 4 nodes compared');
    });

    it('says a truncated snapshot compares only the start of the page', async () => {
      truncated = true;
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      await handleTakeSnapshot({});
      const text = textOf(await handleTakeSnapshot({ diff: true }));
      expect(text).toBe(
        'Snapshot diff [DOM truncated]: nothing changed in the 4 nodes compared\n\nThe page has more than a snapshot holds, so a change further down does not show here; scope with selector to compare a region.'
      );
    });

    it('keeps a baseline per tab and per options', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      await handleTakeSnapshot({});
      context = 'ctx-2';
      expect(textOf(await handleTakeSnapshot({ diff: true }))).toContain('[full snapshot:');
      context = 'ctx-1';
      expect(textOf(await handleTakeSnapshot({ diff: true, includeText: false }))).toContain(
        '[full snapshot:'
      );
    });

    it('falls back to a full snapshot when the page was replaced', async () => {
      const { handleTakeSnapshot } = await import('../../../src/tools/snapshot.js');
      await handleTakeSnapshot({});
      root = { uid: 'e9', role: 'main', tag: 'main', children: [item('e10', 'elsewhere')] };
      const text = textOf(await handleTakeSnapshot({ diff: true }));
      expect(text).toContain('[full snapshot: the page was replaced (0% of nodes kept)]');
    });

    it('clear_snapshot drops the baselines', async () => {
      const { handleTakeSnapshot, handleClearSnapshot } = await import(
        '../../../src/tools/snapshot.js'
      );
      await handleTakeSnapshot({});
      await handleClearSnapshot({});
      expect(textOf(await handleTakeSnapshot({ diff: true }))).toContain('[full snapshot:');
    });
  });
});
