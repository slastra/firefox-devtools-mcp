/**
 * Page navigation and management tools for MCP
 */

import type { BrowsingContext } from 'webdriver-bidi-protocol';
import { handleUidError } from '../utils/uid-helpers.js';
import { successResponse, previewExcerpt, truncationFooter } from '../utils/response-helpers.js';
import { saveOutput } from '../utils/save-output.js';
import { READINESS_STATES, isReadinessState, type Landing } from '../firefox/pages.js';
import {
  defineModule,
  defineToolHandler,
  type JsonSchemaProperty,
  type ToolDefinition,
} from './module.js';
import type { McpToolResponse } from '../types/common.js';
import { chunkText, parseChunkRange, rankChunks, type TextChunk } from '../utils/text-search.js';

const DEFAULT_MAX_CONTENT_CHARS = 20_000;
const DEFAULT_TOP_K = 5;
const MAX_TOP_K = 20;
const OUTLINE_ENTRIES = 40;

const WAIT_DESCRIPTION =
  "When to return: 'none' (navigation started), 'interactive' (DOMContentLoaded), " +
  "'complete' (load event fired, including subresources). Omit for the default: " +
  "'interactive' for http/https/data/blob/file, 'none' for other schemes. Use " +
  "'complete' when the page must be fully loaded, e.g. before stopping a performance recording.";

const waitSchema = {
  type: 'string',
  enum: [...READINESS_STATES],
  description: WAIT_DESCRIPTION,
} satisfies JsonSchemaProperty;

/**
 * Validate the optional `wait` argument.
 *
 * An unknown value is rejected rather than ignored: silently falling back to the
 * default would leave the caller believing it waited for something it did not.
 */
function parseWait(value: unknown): BrowsingContext.ReadinessState | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isReadinessState(value)) {
    throw new Error(
      `wait must be one of ${READINESS_STATES.join(', ')} (got ${JSON.stringify(value)})`
    );
  }
  return value;
}

/** Echo the readiness state back only when the caller asked for one. */
function waitSuffix(wait: BrowsingContext.ReadinessState | undefined): string {
  return wait ? ` (waited for: ${wait})` : '';
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/**
 * Where a navigation landed, for the tool's answer: the URL when it differs
 * from the one asked for, the title, and what stands in the way (an HTTP
 * error, a bot check, a sign-in form, a page that is still empty).
 */
export function describeLanding(requested: string, landing: Landing, extra: string[] = []): string {
  let out = sameUrl(requested, landing.url) ? requested : `${landing.url} (from ${requested})`;
  if (landing.title) {
    out += ` "${landing.title}"`;
  }
  const notes: string[] = [...extra];
  if (landing.status !== null && landing.status >= 400) {
    notes.push(`HTTP ${landing.status}`);
  }
  if (landing.challenge) {
    notes.push(`${landing.challenge}: a person has to pass it`);
  }
  if (landing.signin) {
    notes.push('a sign-in form is showing');
  }
  if (landing.settledMs > 0) {
    notes.push(
      landing.textLength > 0
        ? `text appeared after ${(landing.settledMs / 1000).toFixed(1)} s`
        : `still no text after ${(landing.settledMs / 1000).toFixed(1)} s`
    );
  }
  return notes.length > 0 ? `${out} (${notes.join('; ')})` : out;
}

async function landedAt(
  firefox: { landing(): Promise<Landing> },
  requested: string,
  note?: string
): Promise<string> {
  const extra = note ? [note] : [];
  try {
    return describeLanding(requested, await firefox.landing(), extra);
  } catch {
    // pages that refuse scripts (about:, moz-extension:) are reported as asked
    return extra.length > 0 ? `${requested} (${extra.join('; ')})` : requested;
  }
}

// Tool definitions
export const listPagesTool = {
  name: 'list_pages',
  description: 'List open tabs (index, title, URL). Selected tab is marked.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
} satisfies ToolDefinition;

export const newPageTool = {
  name: 'new_page',
  description: 'Open new tab at URL. Returns tab index.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Target URL',
      },
      wait: waitSchema,
    },
    required: ['url'],
  },
} satisfies ToolDefinition;

export const navigatePageTool = {
  name: 'navigate_page',
  description: 'Navigate selected tab to URL.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Target URL',
      },
      wait: waitSchema,
    },
    required: ['url'],
  },
} satisfies ToolDefinition;

export const selectPageTool = {
  name: 'select_page',
  description: 'Select active tab by index, URL, or title. Index takes precedence.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      pageIdx: {
        type: 'number',
        description: 'Tab index (0-based, most reliable)',
      },
      url: {
        type: 'string',
        description: 'URL substring (case-insensitive)',
      },
      title: {
        type: 'string',
        description: 'Title substring (case-insensitive)',
      },
    },
    required: [],
  },
} satisfies ToolDefinition;

export const closePageTool = {
  name: 'close_page',
  description: 'Close tab by index.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      pageIdx: {
        type: 'number',
        description: 'Tab index to close',
      },
    },
    required: ['pageIdx'],
  },
} satisfies ToolDefinition;

export const getPageTextTool = {
  name: 'get_page_text',
  description:
    'Get the visible text of the page (document.body.innerText), or of one element given by selector or uid. Caps at maxLength (default 20000 chars); saveTo saves the full text to a file. On a long page, query returns only the sections that match a question, and chunks reads a numbered stretch of the page.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      selector: {
        type: 'string',
        description:
          'CSS selector; the text of the first matching element only (a card, an article, a table)',
      },
      uid: {
        type: 'string',
        description:
          'Element UID from take_snapshot or find_elements; the text of that element only',
      },
      maxLength: {
        type: 'number',
        description:
          'Max characters to return inline (default: 20000). Ignored when saveTo is used.',
      },
      saveTo: {
        type: ['boolean', 'string'],
        description:
          'Save the full untruncated text to a file instead of returning it inline. Pass a file path, an existing directory (generated file inside), or true (generated file under ~/.firefox-devtools-mcp/output/). Relative paths resolve against the current working directory.',
      },
      preview: {
        type: 'number',
        description:
          'Number of characters of the saved text to return inline as a preview when saveTo is used. Omit for no preview.',
      },
      query: {
        type: 'string',
        description:
          'Words or a question to look for. The text is cut into numbered chunks along its headings, and the chunks that match best are returned with their section titles, best first.',
      },
      topK: {
        type: 'number',
        description: `How many chunks query returns (default: ${DEFAULT_TOP_K}, max: ${MAX_TOP_K})`,
      },
      chunks: {
        type: 'string',
        description:
          'Read chunks by number in page order: "12", "12-14", or "12-" for the rest. Use it to read around a query result or to page through a long text.',
      },
    },
  },
} satisfies ToolDefinition;

/**
 * Format page list compactly
 */
function formatPageList(
  tabs: Array<{ title?: string; url?: string }>,
  selectedIdx: number
): string {
  if (tabs.length === 0) {
    return 'No pages';
  }
  const lines: string[] = [`${tabs.length} pages (selected: ${selectedIdx})`];
  for (const tab of tabs) {
    const idx = tabs.indexOf(tab);
    const marker = idx === selectedIdx ? '>' : ' ';
    const title = (tab.title || 'Untitled').substring(0, 40);
    const url = (tab.url || 'URL unavailable').substring(0, 200);
    lines.push(`${marker}[${idx}] ${title} (${url})`);
  }
  return lines.join('\n');
}

// Handlers
export const handleListPages = defineToolHandler(async function handleListPages(
  _args: unknown
): Promise<McpToolResponse> {
  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  await firefox.refreshTabs();
  const tabs = firefox.getTabs();
  const selectedIdx = firefox.getSelectedTabIdx();

  return successResponse(formatPageList(tabs, selectedIdx));
});

export const handleNewPage = defineToolHandler(async function handleNewPage(
  args: unknown
): Promise<McpToolResponse> {
  const { url, wait } = args as { url: string; wait?: unknown };

  if (!url || typeof url !== 'string') {
    throw new Error('url parameter is required and must be a string');
  }

  const waitFor = parseWait(wait);

  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  const newIdx = await firefox.createNewPage(url, waitFor);

  return successResponse(
    `new page [${newIdx}] → ${await landedAt(firefox, url)}${waitSuffix(waitFor)}`
  );
});

export const handleNavigatePage = defineToolHandler(async function handleNavigatePage(
  args: unknown
): Promise<McpToolResponse> {
  const { url, wait } = args as { url: string; wait?: unknown };

  if (!url || typeof url !== 'string') {
    throw new Error('url parameter is required and must be a string');
  }

  const waitFor = parseWait(wait);

  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  // Refresh tabs to get latest list
  await firefox.refreshTabs();
  const tabs = firefox.getTabs();
  const selectedIdx = firefox.getSelectedTabIdx();
  const page = tabs[selectedIdx];

  if (!page) {
    throw new Error('No page selected');
  }

  const note = await firefox.navigate(url, waitFor);

  return successResponse(
    `[${selectedIdx}] → ${await landedAt(firefox, url, note)}${waitSuffix(waitFor)}`
  );
});

export const handleSelectPage = defineToolHandler(async function handleSelectPage(
  args: unknown
): Promise<McpToolResponse> {
  const { pageIdx, url, title } = args as { pageIdx?: number; url?: string; title?: string };

  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  // Refresh tabs to get latest list
  await firefox.refreshTabs();
  const tabs = firefox.getTabs();

  let selectedIdx: number;

  // Priority 1: Select by index
  if (typeof pageIdx === 'number') {
    selectedIdx = pageIdx;
  }
  // Priority 2: Select by URL pattern
  else if (url && typeof url === 'string') {
    const urlLower = url.toLowerCase();
    const foundIdx = tabs.findIndex((tab) => tab.url?.toLowerCase().includes(urlLower));
    if (foundIdx === -1) {
      throw new Error(`No page matching URL "${url}"`);
    }
    selectedIdx = foundIdx;
  }
  // Priority 3: Select by title pattern
  else if (title && typeof title === 'string') {
    const titleLower = title.toLowerCase();
    const foundIdx = tabs.findIndex((tab) => tab.title?.toLowerCase().includes(titleLower));
    if (foundIdx === -1) {
      throw new Error(`No page matching title "${title}"`);
    }
    selectedIdx = foundIdx;
  } else {
    throw new Error('Provide pageIdx, url, or title');
  }

  // Validate the selected index
  if (!tabs[selectedIdx]) {
    throw new Error(`Page [${selectedIdx}] not found`);
  }

  // Select the tab
  await firefox.selectTab(selectedIdx);

  return successResponse(`selected [${selectedIdx}]`);
});

export const handleClosePage = defineToolHandler(async function handleClosePage(
  args: unknown
): Promise<McpToolResponse> {
  const { pageIdx } = args as { pageIdx: number };

  if (typeof pageIdx !== 'number') {
    throw new Error('pageIdx parameter is required and must be a number');
  }

  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  // Refresh tabs to get latest list
  await firefox.refreshTabs();
  const tabs = firefox.getTabs();
  const pageToClose = tabs[pageIdx];

  if (!pageToClose) {
    throw new Error(`Page with index ${pageIdx} not found`);
  }

  await firefox.closeTab(pageIdx);

  return successResponse(`closed [${pageIdx}]`);
});

async function respondWithContent(
  content: string,
  args: unknown,
  baseName: string,
  extension: string
): Promise<McpToolResponse> {
  const {
    maxLength = DEFAULT_MAX_CONTENT_CHARS,
    saveTo,
    preview,
  } = (args as { maxLength?: number; saveTo?: boolean | string; preview?: number }) || {};

  if (saveTo) {
    const saved = await saveOutput(
      content,
      saveTo === true ? undefined : saveTo,
      baseName,
      extension
    );
    let output = `${baseName} saved to: ${saved.path} (${(saved.bytes / 1024).toFixed(1)}KB)`;
    const excerpt = previewExcerpt(content, preview);
    if (excerpt) {
      output += '\nPreview:\n' + excerpt;
    }
    return successResponse(output);
  }

  // Always end with a status marker so the model can tell "this is everything"
  // from "this was cut" instead of inferring completeness from a missing footer.
  if (content.length <= maxLength) {
    return successResponse(content + `\n\n[full content, ${content.length} chars]`);
  }

  const footer = truncationFooter(content.length - maxLength, 'chars', [
    'maxLength to show more',
    'saveTo to save the full content to a file',
  ]);
  return successResponse(content.slice(0, maxLength) + '\n\n' + footer);
}

function formatChunk(chunk: TextChunk): string {
  const where = chunk.path.length > 0 ? ' ' + chunk.path.join(' > ') : '';
  return `[#${chunk.index}]${where}\n${chunk.text}`;
}

/** Section titles with the chunk each one starts at, for a query that matched nothing. */
function outline(chunks: TextChunk[]): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const c of chunks) {
    const key = c.path.join(' > ');
    if (key && !seen.has(key)) {
      seen.add(key);
      entries.push(`  #${c.index} ${key}`);
    }
  }
  if (entries.length === 0) {
    return '';
  }
  const shown = entries.slice(0, OUTLINE_ENTRIES);
  const more = entries.length - shown.length;
  return `\n\nSections:\n${shown.join('\n')}${more > 0 ? `\n  (${more} more)` : ''}`;
}

function searchText(
  text: string,
  headings: Array<{ level: number; text: string }>,
  query: string | undefined,
  topK: number | undefined,
  range: string | undefined
): string {
  const chunks = chunkText(text, headings);
  const span = `${chunks.length} chunks, #0-#${Math.max(0, chunks.length - 1)}, from ${text.length} chars`;
  if (chunks.length === 0) {
    return 'The text is empty.';
  }
  if (range !== undefined) {
    const [from, to] = parseChunkRange(range, chunks.length);
    const body = chunks
      .slice(from, to + 1)
      .map(formatChunk)
      .join('\n\n');
    return `Chunks #${from}-#${to} of ${span}\n\n${body}`;
  }
  const k = Math.min(Math.max(1, Math.floor(topK ?? DEFAULT_TOP_K)), MAX_TOP_K);
  const ranked = rankChunks(chunks, query ?? '');
  if (ranked.length === 0) {
    return `No chunk contains any of the words in "${query}" (${span}). Try other words, or read by number with chunks.${outline(chunks)}`;
  }
  const top = ranked.slice(0, k);
  const head = `Top ${top.length} of ${ranked.length} matching chunks for "${query}" (${span}). Read around one with chunks, e.g. "${top[0]!.chunk.index}-${top[0]!.chunk.index + 1}".`;
  return `${head}\n\n${top.map((r) => formatChunk(r.chunk)).join('\n\n')}`;
}

export const handleGetPageText = defineToolHandler(async function handleGetPageText(
  args: unknown
): Promise<McpToolResponse> {
  const { selector, uid, query, topK, chunks } = (args ?? {}) as {
    selector?: string;
    uid?: string;
    query?: string;
    topK?: number;
    chunks?: string;
  };
  const { getFirefox } = await import('../index.js');
  const firefox = await getFirefox();

  const hasQuery = typeof query === 'string' && query.trim() !== '';
  const hasRange = typeof chunks === 'string' && chunks.trim() !== '';
  if (hasQuery && hasRange) {
    throw new Error('Pass query or chunks, not both');
  }
  if (hasQuery || hasRange) {
    const target = {
      uid: typeof uid === 'string' && uid !== '' ? uid : undefined,
      selector: typeof selector === 'string' && selector.trim() !== '' ? selector : undefined,
    };
    let read;
    try {
      read = await firefox.textWithHeadings(target);
    } catch (error) {
      throw target.uid ? handleUidError(error as Error, target.uid) : error;
    }
    const out = searchText(
      read.text,
      read.headings,
      hasQuery ? query : undefined,
      topK,
      hasRange ? chunks : undefined
    );
    return respondWithContent(out, args, 'page-text', 'txt');
  }

  let text: string | null | undefined;
  if (typeof uid === 'string' && uid !== '') {
    try {
      text = await firefox.textByUid(uid);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  } else if (typeof selector === 'string' && selector.trim() !== '') {
    const found = (await firefox.evaluate(
      `(function () {
        let el;
        try { el = document.querySelector(${JSON.stringify(selector)}); } catch (e) { return { error: 'Invalid selector syntax: ' + ${JSON.stringify(selector)} }; }
        if (!el) return { error: 'No element matches selector ' + ${JSON.stringify(selector)} };
        return { text: el.innerText ?? el.textContent ?? '' };
      })()`
    )) as { text?: string; error?: string };
    if (found.error) {
      throw new Error(found.error);
    }
    text = found.text;
  } else {
    text = (await firefox.evaluate(
      'document.body ? document.body.innerText : document.documentElement.innerText'
    )) as string | null | undefined;
  }

  return respondWithContent(text ?? '', args, 'page-text', 'txt');
});

export const module = defineModule({
  name: 'pages',
  description: 'Open, navigate, select, and close pages.',
  tools: [
    [listPagesTool, handleListPages],
    [newPageTool, handleNewPage],
    [navigatePageTool, handleNavigatePage],
    [selectPageTool, handleSelectPage],
    [closePageTool, handleClosePage],
    [getPageTextTool, handleGetPageText],
  ],
});
