/**
 * Unit tests for pages tools
 */

import type { McpToolResponse } from '../../../src/types/common.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { removeDir } from '../../helpers/fs.js';
import { join } from 'node:path';
import { ReadinessState } from '../../../src/firefox/bidi.js';
import { tmpdir } from 'node:os';
import {
  listPagesTool,
  selectPageTool,
  navigatePageTool,
  newPageTool,
  closePageTool,
  getPageTextTool,
} from '../../../src/tools/pages.js';

describe('Pages Tools', () => {
  describe('Tool Definitions', () => {
    it('should have correct tool names', () => {
      expect(listPagesTool.name).toBe('list_pages');
      expect(selectPageTool.name).toBe('select_page');
      expect(navigatePageTool.name).toBe('navigate_page');
      expect(newPageTool.name).toBe('new_page');
      expect(closePageTool.name).toBe('close_page');
    });

    it('should have valid descriptions', () => {
      expect(listPagesTool.description).toContain('tab');
      expect(selectPageTool.description).toContain('Select');
      expect(navigatePageTool.description).toContain('Navigate');
      expect(newPageTool.description).toContain('new');
      expect(closePageTool.description).toContain('Close');
    });

    it('should have valid input schemas', () => {
      expect(listPagesTool.inputSchema.type).toBe('object');
      expect(selectPageTool.inputSchema.type).toBe('object');
      expect(navigatePageTool.inputSchema.type).toBe('object');
      expect(newPageTool.inputSchema.type).toBe('object');
      expect(closePageTool.inputSchema.type).toBe('object');
    });
  });

  describe('Schema Properties', () => {
    it('selectPageTool should accept pageIdx, url, or title', () => {
      const { properties } = selectPageTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.pageIdx).toBeDefined();
      expect(properties?.url).toBeDefined();
      expect(properties?.title).toBeDefined();
    });

    it('navigatePageTool should require url', () => {
      const { properties } = navigatePageTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.url).toBeDefined();
      expect(properties?.url.type).toBe('string');
    });

    it('newPageTool should accept url', () => {
      const { properties } = newPageTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.url).toBeDefined();
    });

    it.each([
      ['navigatePageTool', navigatePageTool],
      ['newPageTool', newPageTool],
    ])('%s should expose an optional wait enum', (_name, tool) => {
      const schema = tool.inputSchema as {
        properties?: Record<string, any>;
        required?: readonly string[];
      };
      expect(schema.properties?.wait).toBeDefined();
      expect(schema.properties?.wait.type).toBe('string');
      expect(schema.properties?.wait.enum).toEqual(['none', 'interactive', 'complete']);
      expect(schema.required).not.toContain('wait');
    });

    it('closePageTool should require pageIdx', () => {
      const { properties, required } = closePageTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.pageIdx).toBeDefined();
      expect(required).toContain('pageIdx');
    });
  });

  describe('Content Tools', () => {
    it('should have correct tool name', () => {
      expect(getPageTextTool.name).toBe('get_page_text');
    });

    it('should expose maxLength, saveTo, and preview without marking them required', () => {
      const schema = getPageTextTool.inputSchema as {
        properties?: Record<string, unknown>;
        required?: readonly string[];
      };
      expect(schema.properties?.maxLength).toBeDefined();
      expect(schema.properties?.saveTo).toBeDefined();
      expect(schema.properties?.preview).toBeDefined();
      expect(schema.required).toBeUndefined();
    });
  });

  describe('get_page_text: selector and uid', () => {
    let evaluate: ReturnType<typeof vi.fn>;
    let textByUid: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      evaluate = vi.fn();
      textByUid = vi.fn();
      vi.doMock('../../../src/index.js', () => ({
        args: { unrestrictedSavePaths: true },
        getFirefox: vi.fn().mockResolvedValue({ evaluate, textByUid }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should expose selector and uid options', () => {
      const { properties } = getPageTextTool.inputSchema;
      expect(properties?.selector.type).toBe('string');
      expect(properties?.uid.type).toBe('string');
    });

    it('should read one element by uid', async () => {
      textByUid.mockResolvedValue('Story text');
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const result = await handleGetPageText({ uid: 'e7' });

      expect(textByUid).toHaveBeenCalledWith('e7');
      expect(evaluate).not.toHaveBeenCalled();
      expect((result.content[0] as { text: string }).text).toContain('Story text');
    });

    it('should read one element by selector and report a miss', async () => {
      evaluate.mockResolvedValueOnce({ text: 'Card text' });
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const hit = await handleGetPageText({ selector: 'article' });
      expect(evaluate.mock.calls[0][0]).toContain('"article"');
      expect((hit.content[0] as { text: string }).text).toContain('Card text');

      evaluate.mockResolvedValueOnce({ error: 'No element matches selector .missing' });
      const miss = await handleGetPageText({ selector: '.missing' });
      expect(miss.isError).toBe(true);
      expect((miss.content[0] as { text: string }).text).toContain('No element matches');
    });
  });

  describe('describeLanding', () => {
    const base = {
      url: 'https://example.test/',
      title: 'Example',
      status: 200,
      readyState: 'complete',
      textLength: 5000,
      challenge: null,
      signin: false,
      settledMs: 0,
    };

    it('reports the requested URL and title when the page landed where asked', async () => {
      const { describeLanding } = await import('../../../src/tools/pages.js');
      expect(describeLanding('https://example.test', base)).toBe('https://example.test "Example"');
    });

    it('names a redirect, an HTTP error, a challenge, a sign-in form and a late render', async () => {
      const { describeLanding } = await import('../../../src/tools/pages.js');
      expect(
        describeLanding('http://example.test/a', {
          ...base,
          url: 'https://example.test/login?next=/a',
          title: 'Just a moment...',
          status: 403,
          challenge: 'Cloudflare challenge',
          signin: true,
          settledMs: 1240,
        })
      ).toBe(
        'https://example.test/login?next=/a (from http://example.test/a) "Just a moment..." (HTTP 403; Cloudflare challenge: a person has to pass it; a sign-in form is showing; text appeared after 1.2 s)'
      );
    });

    it('says when a page is still empty after waiting', async () => {
      const { describeLanding } = await import('../../../src/tools/pages.js');
      expect(
        describeLanding('https://example.test/', {
          ...base,
          title: '',
          textLength: 0,
          settledMs: 3000,
        })
      ).toBe('https://example.test/ (still no text after 3.0 s)');
    });
  });

  describe('get_page_text: query and chunks', () => {
    let textWithHeadings: ReturnType<typeof vi.fn>;
    const read = {
      text: [
        'Menu',
        'Install',
        'Run brew install widget.',
        'Configuration',
        'Settings live in config.toml.',
        'Troubleshooting',
        'If the daemon fails to start, check the socket.',
      ].join('\n'),
      headings: [
        { level: 2, text: 'Install' },
        { level: 2, text: 'Configuration' },
        { level: 2, text: 'Troubleshooting' },
      ],
    };
    const textOf = (r: McpToolResponse): string => (r.content[0] as { text: string }).text;

    beforeEach(() => {
      vi.resetModules();
      textWithHeadings = vi.fn().mockResolvedValue(read);
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ textWithHeadings }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('returns the best chunks with their sections, best first', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const text = textOf(await handleGetPageText({ query: 'where are the settings', topK: 1 }));
      expect(textWithHeadings).toHaveBeenCalledWith({ uid: undefined, selector: undefined });
      expect(text).toContain(
        'Top 1 of 1 matching chunks for "where are the settings" (4 chunks, #0-#3, from'
      );
      expect(text).toContain('[#2] Configuration\nSettings live in config.toml.');
      expect(text).not.toContain('brew');
    });

    it('reads chunks by number in page order', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const text = textOf(await handleGetPageText({ chunks: '2-' }));
      expect(text).toContain('Chunks #2-#3 of 4 chunks');
      expect(text.indexOf('[#2] Configuration')).toBeLessThan(text.indexOf('[#3] Troubleshooting'));
    });

    it('lists the sections when the query matches nothing', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const text = textOf(await handleGetPageText({ query: 'kubernetes' }));
      expect(text).toContain('No chunk contains any of the words in "kubernetes"');
      expect(text).toContain('Sections:\n  #1 Install\n  #2 Configuration\n  #3 Troubleshooting');
    });

    it('scopes to a selector or uid and refuses query with chunks', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      await handleGetPageText({ query: 'install', selector: 'main' });
      expect(textWithHeadings).toHaveBeenCalledWith({ uid: undefined, selector: 'main' });
      const both = await handleGetPageText({ query: 'install', chunks: '1' });
      expect(both.isError).toBe(true);
      expect(textOf(both)).toContain('Pass query or chunks, not both');
    });
  });

  describe('Content Tools: handler behavior', () => {
    const LONG_TEXT = 'y'.repeat(30000);
    let tempDir: string;

    beforeEach(() => {
      tempDir = join(tmpdir(), `pages-test-${Date.now()}`);

      vi.doMock('../../../src/index.js', () => ({
        args: { unrestrictedSavePaths: true },
        getFirefox: vi.fn().mockResolvedValue({
          evaluate: vi.fn().mockResolvedValue(LONG_TEXT),
        }),
      }));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      if (existsSync(tempDir)) {
        removeDir(tempDir);
      }
    });

    it('should truncate inline output to maxLength with an escape-hatch footer', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const result = await handleGetPageText({ maxLength: 100 });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('chars hidden');
      expect(text).toContain('saveTo');
      expect(text.length).toBeLessThan(LONG_TEXT.length);
    });

    it('should return content inline with a completeness marker when it fits maxLength', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const result = await handleGetPageText({ maxLength: LONG_TEXT.length });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain(LONG_TEXT);
      expect(text).toContain(`[full content, ${LONG_TEXT.length} chars]`);
    });

    it('should save the full text untruncated when saveTo is used', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const filePath = join(tempDir, 'page.txt');
      const result = await handleGetPageText({ saveTo: filePath, maxLength: 100 });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('saved to:');
      expect(readFileSync(filePath, 'utf8')).toBe(LONG_TEXT);
    });

    it('should include a preview when preview is given', async () => {
      const { handleGetPageText } = await import('../../../src/tools/pages.js');
      const result = await handleGetPageText({ saveTo: join(tempDir, 'page.txt'), preview: 100 });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('Preview:');
    });
  });

  describe('Navigation handlers: wait argument', () => {
    let navigate: ReturnType<typeof vi.fn>;
    let createNewPage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      navigate = vi.fn().mockResolvedValue(undefined);
      createNewPage = vi.fn().mockResolvedValue(1);

      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({
          navigate,
          createNewPage,
          refreshTabs: vi.fn().mockResolvedValue(undefined),
          getTabs: vi.fn().mockReturnValue([{ url: 'about:blank', title: 'blank' }]),
          getSelectedTabIdx: vi.fn().mockReturnValue(0),
          getCurrentDialog: vi.fn().mockReturnValue(undefined),
          raceAgainstDialogOpened: vi.fn().mockImplementation((fn: () => any) => fn()),
        }),
      }));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.resetModules();
    });

    it('reports a note from navigate even when the page cannot be asked where it is', async () => {
      navigate.mockResolvedValueOnce('the navigation reported an error, but the page loaded');
      const { handleNavigatePage } = await import('../../../src/tools/pages.js');
      const result = await handleNavigatePage({ url: 'https://example.com' });
      expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
        '[0] → https://example.com (the navigation reported an error, but the page loaded)'
      );
    });

    it('passes an explicit wait through to navigate', async () => {
      const { handleNavigatePage } = await import('../../../src/tools/pages.js');
      const result = await handleNavigatePage({
        url: 'https://example.com',
        wait: ReadinessState.Complete,
      });

      expect(navigate).toHaveBeenCalledWith('https://example.com', 'complete');
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('waited for: complete');
    });

    it('leaves the default in place when wait is omitted', async () => {
      const { handleNavigatePage } = await import('../../../src/tools/pages.js');
      const result = await handleNavigatePage({ url: 'https://example.com' });

      expect(navigate).toHaveBeenCalledWith('https://example.com', undefined);
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).not.toContain('waited for');
    });

    it('passes an explicit wait through to new_page', async () => {
      const { handleNewPage } = await import('../../../src/tools/pages.js');
      await handleNewPage({ url: 'https://example.com', wait: ReadinessState.Complete });

      expect(createNewPage).toHaveBeenCalledWith('https://example.com', 'complete');
    });

    it('rejects an unknown wait value instead of silently ignoring it', async () => {
      const { handleNavigatePage } = await import('../../../src/tools/pages.js');
      // @ts-expect-error invalid arguments
      const result = await handleNavigatePage({ url: 'https://example.com', wait: 'load' });

      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('wait must be one of none, interactive, complete');
      expect(navigate).not.toHaveBeenCalled();
    });
  });
});
