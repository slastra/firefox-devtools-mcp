/**
 * Snapshot tools for DOM structure capture with UID mapping
 */

import {
  successResponse,
  TOKEN_LIMITS,
  previewExcerpt,
  truncationFooter,
} from '../utils/response-helpers.js';
import { handleUidError } from '../utils/uid-helpers.js';
import { saveOutput } from '../utils/save-output.js';
import { defineModule, defineToolHandler, type ToolDefinition } from './module.js';
import type { McpToolResponse } from '../types/common.js';
import type { FindQuery } from '../firefox/snapshot/types.js';
import { diffSnapshots } from '../firefox/snapshot/diff.js';

const DEFAULT_SNAPSHOT_LINES = 100;

// Below this share of the previous snapshot's nodes still present, the page has been
// replaced rather than changed, and a diff would only list everything twice.
const MIN_KEPT_FOR_DIFF = 0.3;

/** The last snapshot taken in each browsing context, the baseline for diff. */
const baselines = new Map<string, { options: string; text: string }>();

export function clearSnapshotBaselines(): void {
  baselines.clear();
}

// Tool definitions
export const takeSnapshotTool = {
  name: 'take_snapshot',
  description:
    'Capture DOM snapshot with stable UIDs. A UID stays valid across snapshots until its element is removed or the page navigates. Output caps at maxLines (default 100); scope with selector or dump the full tree with saveTo.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      maxLines: {
        type: 'number',
        description: 'Max lines (default: 100)',
      },
      includeAttributes: {
        type: 'boolean',
        description: 'Include ARIA attributes (default: false)',
      },
      includeText: {
        type: 'boolean',
        description: 'Include text (default: true)',
      },
      maxDepth: {
        type: 'number',
        description: 'Max tree depth',
      },
      includeAll: {
        type: 'boolean',
        description:
          'Include all visible elements without relevance filtering. Useful for Vue/Livewire apps (default: false)',
      },
      selector: {
        type: 'string',
        description: 'CSS selector to scope snapshot to specific element (e.g., "#app")',
      },
      saveTo: {
        type: ['boolean', 'string'],
        description:
          'Save the complete snapshot text to a file (ignores maxLines) instead of returning it inline. Pass a file path, an existing directory (generated file inside), or true (generated file under ~/.firefox-mcp/output/). Relative paths resolve against the current working directory.',
      },
      preview: {
        type: 'number',
        description:
          'Number of characters of the saved output to return inline as a preview when saveTo is used. Omit for no preview.',
      },
      diff: {
        type: 'boolean',
        description:
          'Return only the nodes added, removed or changed since the previous snapshot of this tab taken with the same options, such as after a click or a scroll that loaded more. Falls back to a full snapshot when there is none or the page was replaced. Ignored with saveTo.',
      },
    },
  },
} as const satisfies ToolDefinition;

export const findElementsTool = {
  name: 'find_elements',
  description:
    'Find elements by visible text, accessible name, ARIA role, or CSS selector and get their UIDs without a full snapshot. Hidden and zero-size elements are skipped unless visibleOnly is false; a text match returns the innermost matching element. The UIDs work with click_by_uid, fill_by_uid, and the other UID tools.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description:
          'Case-insensitive substring of the element text, accessible name (aria-label, label, placeholder, title, alt), or form control name attribute',
      },
      exact: {
        type: 'boolean',
        description: 'Require the whole text or name to equal text (default: false)',
      },
      role: {
        type: 'string',
        description:
          'ARIA role, explicit or implicit from the tag: link, button, textbox, checkbox, combobox, heading, ...',
      },
      selector: {
        type: 'string',
        description:
          'CSS selector restricting the candidates. Every element it selects is considered, not only the first.',
      },
      visibleOnly: {
        type: 'boolean',
        description: 'Skip hidden and zero-size elements (default: true)',
      },
      limit: {
        type: 'number',
        description: 'Max matches to return (default: 20, max: 100)',
      },
    },
  },
} as const satisfies ToolDefinition;

export const resolveUidToSelectorTool = {
  name: 'resolve_uid_to_selector',
  description: 'Resolve UID to CSS selector. Fails if the element is gone.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'UID from snapshot',
      },
    },
    required: ['uid'],
  },
} as const satisfies ToolDefinition;

export const waitForTool = {
  name: 'wait_for',
  description:
    'Wait until text or an element matching a CSS selector is visible, or with gone until it disappears. Also searches open shadow roots and same-origin iframes.',
  annotations: {
    readOnlyHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Visible text to wait for',
      },
      selector: {
        type: 'string',
        description: 'CSS selector to wait for',
      },
      gone: {
        type: 'boolean',
        description: 'Wait until it disappears (default: false)',
      },
      timeout: {
        type: 'number',
        description: 'Timeout in ms (default: 5000, max: 30000)',
      },
    },
  },
} as const satisfies ToolDefinition;

export const clearSnapshotTool = {
  name: 'clear_snapshot',
  description: 'Clear snapshot UIDs. Usually not needed.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
} as const satisfies ToolDefinition;

// Handlers
export const handleTakeSnapshot = defineToolHandler<typeof takeSnapshotTool>(
  async function handleTakeSnapshot(args): Promise<McpToolResponse> {
    try {
      const {
        maxLines: requestedMaxLines = DEFAULT_SNAPSHOT_LINES,
        includeAttributes = false,
        includeText = true,
        maxDepth,
        includeAll = false,
        selector,
        saveTo,
        preview,
        diff = false,
      } = args ?? {};

      // Apply hard cap on maxLines to prevent token overflow
      const maxLines = Math.min(
        Math.max(1, requestedMaxLines),
        TOKEN_LIMITS.MAX_SNAPSHOT_LINES_CAP
      );
      const wasCapped = requestedMaxLines > TOKEN_LIMITS.MAX_SNAPSHOT_LINES_CAP;

      const { getFirefox } = await import('../index.js');
      const firefox = await getFirefox();

      // Pass snapshot options to manager
      const snapshotOptions: any = {};
      if (includeAll) {
        snapshotOptions.includeAll = includeAll;
      }
      if (selector) {
        snapshotOptions.selector = selector;
      }
      const snapshot = await firefox.takeSnapshot(
        Object.keys(snapshotOptions).length > 0 ? snapshotOptions : undefined
      );

      // Import formatter to apply custom options
      const { formatSnapshotTree } = await import('../firefox/snapshot/formatter.js');
      const options: any = {
        includeAttributes,
        includeText,
      };
      if (maxDepth !== undefined) {
        options.maxDepth = maxDepth;
      }
      const inlineText = formatSnapshotTree(snapshot.json.root, 0, options);
      // A saved snapshot is the complete tree, so keep attribute values untruncated.
      const formattedText = saveTo
        ? formatSnapshotTree(snapshot.json.root, 0, { ...options, maxAttrLength: Infinity })
        : inlineText;

      const contextId = firefox.getCurrentContextId() ?? '';
      const optionsKey = JSON.stringify([
        selector,
        includeAll,
        includeAttributes,
        includeText,
        maxDepth,
      ]);
      const baseline = baselines.get(contextId);
      baselines.set(contextId, { options: optionsKey, text: inlineText });

      if (saveTo) {
        const saved = await saveOutput(
          formattedText,
          saveTo === true ? undefined : saveTo,
          'snapshot',
          'txt'
        );
        let output = `Snapshot saved to: ${saved.path} (${(saved.bytes / 1024).toFixed(1)}KB)`;
        if (snapshot.json.truncated) {
          output += ' [DOM truncated]';
        }
        const excerpt = previewExcerpt(formattedText, preview);
        if (excerpt) {
          output += '\nPreview:\n' + excerpt;
        }
        return successResponse(output);
      }

      let fallback = '';
      if (diff) {
        if (baseline?.options !== optionsKey) {
          fallback = 'no earlier snapshot of this tab with these options';
        } else {
          const d = diffSnapshots(baseline.text, inlineText);
          if (d.kept < MIN_KEPT_FOR_DIFF) {
            fallback = `the page was replaced (${Math.round(d.kept * 100)}% of nodes kept)`;
          } else {
            let head = 'Snapshot diff';
            if (selector) {
              head += ` [selector: ${selector}]`;
            }
            if (snapshot.json.truncated) {
              head += ' [DOM truncated]';
            }
            // A truncated snapshot holds the start of the page only; say what was compared.
            const reach = snapshot.json.truncated
              ? '\n\nThe page has more than a snapshot holds, so a change further down does not show here; scope with selector to compare a region.'
              : '';
            if (d.lines.length === 0) {
              return successResponse(
                `${head}: nothing changed in the ${d.unchanged} nodes compared${reach}`
              );
            }
            head += `: ${d.added} added, ${d.removed} removed, ${d.changed} changed, ${d.unchanged} unchanged\n\n`;
            const shown = d.lines.slice(0, maxLines);
            let out = head + shown.join('\n') + reach;
            if (d.lines.length > maxLines) {
              out +=
                '\n\n' +
                truncationFooter(d.lines.length - maxLines, 'lines', [
                  'maxLines to show more',
                  'a full take_snapshot',
                ]);
            }
            return successResponse(out);
          }
        }
      }

      // Get snapshot text (truncated if needed)
      const lines = formattedText.split('\n');

      const truncated = lines.length > maxLines;
      const displayLines = truncated ? lines.slice(0, maxLines) : lines;

      // Build compact output
      let output = 'Snapshot';
      if (selector) {
        output += ` [selector: ${selector}]`;
      }
      if (includeAll) {
        output += ' [includeAll: true]';
      }
      if (wasCapped) {
        output += ` [maxLines capped: ${TOKEN_LIMITS.MAX_SNAPSHOT_LINES_CAP}]`;
      }
      if (snapshot.json.truncated) {
        output += ' [DOM truncated]';
      }
      if (fallback) {
        output += ` [full snapshot: ${fallback}]`;
      }
      output += '\n\n';

      // Add snapshot tree
      output += displayLines.join('\n');

      if (truncated) {
        output +=
          '\n\n' +
          truncationFooter(lines.length - maxLines, 'lines', [
            'maxLines to show more',
            'selector to scope',
            'saveTo to dump the full tree to a file',
          ]);
      }

      return successResponse(output);
    } catch (error) {
      throw new Error(
        `Failed to take snapshot: ${(error as Error).message}\n\n` +
          'The page may not be fully loaded or accessible.'
      );
    }
  },
  false
);

export const handleFindElements = defineToolHandler<typeof findElementsTool>(
  async function handleFindElements(args): Promise<McpToolResponse> {
    const { text, exact, role, selector, visibleOnly, limit } = args;

    const hasText = typeof text === 'string' && text.trim() !== '';
    const hasRole = typeof role === 'string' && role.trim() !== '';
    const hasSelector = typeof selector === 'string' && selector.trim() !== '';
    if (!hasText && !hasRole && !hasSelector) {
      throw new Error('At least one of text, role, or selector is required');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    const query: FindQuery = {
      ...(hasText && { text }),
      ...(exact !== undefined && { exact }),
      ...(hasRole && { role }),
      ...(hasSelector && { selector }),
      ...(visibleOnly !== undefined && { visibleOnly }),
      ...(limit !== undefined && { limit }),
    };
    const result = await firefox.findElements(query);

    const criteria = [
      hasText && `text="${text}"${exact ? ' (exact)' : ''}`,
      hasRole && `role=${role}`,
      hasSelector && `selector=${selector}`,
    ]
      .filter(Boolean)
      .join(', ');

    if (result.matches.length === 0) {
      return successResponse(
        `No elements matched ${criteria}.` +
          (visibleOnly === false
            ? ''
            : ' Hidden elements are skipped; pass visibleOnly: false to include them.')
      );
    }

    const shown = result.matches.length;
    const header =
      shown < result.total
        ? `${shown} of ${result.total} matches for ${criteria} (limit to see more)`
        : `${shown} match${shown === 1 ? '' : 'es'} for ${criteria}`;
    const lines = result.matches.map((m) => {
      let line = `uid=${m.uid} ${m.role ?? m.tag}`;
      if (m.role && m.role !== m.tag) {
        line += ` tag=${m.tag}`;
      }
      if (m.name) {
        line += ` "${m.name}"`;
      }
      if (m.type && m.type !== m.role) {
        line += ` type=${m.type}`;
      }
      if (m.field) {
        line += ` field=${m.field}`;
      }
      if (m.href) {
        line += ` href="${m.href}"`;
      }
      if (m.value) {
        line += ` value="${m.value}"`;
      }
      if (m.checked !== undefined) {
        line += m.checked ? ' [checked]' : ' [unchecked]';
      }
      if (m.disabled) {
        line += ' [disabled]';
      } else if (m.readonly) {
        line += ' [readonly]';
      }
      if (!m.visible) {
        line += ' [hidden]';
      } else if (!m.inViewport) {
        line += ' [offscreen]';
      }
      return line;
    });

    return successResponse(`${header}\n\n${lines.join('\n')}`);
  },
  false
);

export const handleResolveUidToSelector = defineToolHandler<typeof resolveUidToSelectorTool>(
  async function handleResolveUidToSelector(args): Promise<McpToolResponse> {
    const { uid } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const selector = await firefox.resolveUidToSelector(uid);
      return successResponse(`${uid} → ${selector}`);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  },
  false
);

const MAX_WAIT_TIMEOUT = 30000;

export const handleWaitFor = defineToolHandler<typeof waitForTool>(
  async function handleWaitFor(args): Promise<McpToolResponse> {
    const { text, selector, gone = false, timeout = 5000 } = args ?? {};
    if (text === undefined && selector === undefined) {
      throw new Error('text or selector parameter is required');
    }
    if (text !== undefined && selector !== undefined) {
      throw new Error('Pass either text or selector, not both');
    }
    if (text === '') {
      throw new Error('text parameter must be a non-empty string');
    }
    if (selector === '') {
      throw new Error('selector parameter must be a non-empty string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    const waited = await firefox.waitFor({
      text,
      selector,
      gone,
      timeout: Math.min(Math.max(0, timeout), MAX_WAIT_TIMEOUT),
    });
    const target = selector ?? `"${text}"`;
    return successResponse(`${target} ${gone ? 'disappeared' : 'appeared'} after ${waited} ms`);
  }
);

export const handleClearSnapshot = defineToolHandler<typeof clearSnapshotTool>(
  async function handleClearSnapshot(_args): Promise<McpToolResponse> {
    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    await firefox.clearSnapshot();
    clearSnapshotBaselines();

    return successResponse('🧹 Snapshot cleared');
  },
  false
);

export const module = defineModule({
  name: 'snapshot',
  description: 'Capture accessibility/DOM snapshots and resolve UIDs.',
  tools: [
    [takeSnapshotTool, handleTakeSnapshot],
    [findElementsTool, handleFindElements],
    [resolveUidToSelectorTool, handleResolveUidToSelector],
    [waitForTool, handleWaitFor],
    [clearSnapshotTool, handleClearSnapshot],
  ],
});
