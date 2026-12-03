/**
 * UID-based input interaction tools
 * Require valid UIDs from take_snapshot
 */

import { successResponse, truncateText, TOKEN_LIMITS } from '../utils/response-helpers.js';
import { handleUidError } from '../utils/uid-helpers.js';
import { defineModule, defineToolHandler, type ToolDefinition } from './module.js';
import type { McpToolResponse } from '../types/common.js';
import type { FillOutcome } from '../firefox/dom.js';

// Tool definitions
export const clickByUidTool = {
  name: 'click_by_uid',
  description:
    'Click element by UID. Set dblClick for double-click. A click on an element covered by another (a cookie banner, a modal) is refused, naming the cover.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'Element UID from snapshot',
      },
      dblClick: {
        type: 'boolean',
        description: 'Double-click (default: false)',
      },
      force: {
        type: 'boolean',
        description:
          'Activate the target even when another element (a banner, a modal) covers it, with a script click on the element itself instead of a pointer click (the page sees an untrusted event). By default a covered click is refused and the cover is named.',
      },
    },
    required: ['uid'],
  },
} as const satisfies ToolDefinition;

export const setCheckedByUidTool = {
  name: 'set_checked_by_uid',
  description:
    'Put a checkbox, radio, or switch into a state by UID, clicking only if it differs, and report the state read back. Accepts the control or a label for it.',
  annotations: {
    readOnlyHint: false,
    idempotentHint: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'Element UID from snapshot or find_elements: the control or its label',
      },
      checked: {
        type: 'boolean',
        description: 'Desired state',
      },
    },
    required: ['uid', 'checked'],
  },
} as const satisfies ToolDefinition;

export const scrollTool = {
  name: 'scroll',
  description:
    'Scroll the page smoothly: by pixels (y, x), to the top or bottom, or so that a uid is centred; with a uid inside a scrollable panel, that panel scrolls instead. Reports where it ended and whether the top or bottom was reached.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      y: {
        type: 'number',
        description: 'Pixels to scroll down (negative scrolls up); a viewport is about 800',
      },
      x: {
        type: 'number',
        description: 'Pixels to scroll right (negative scrolls left)',
      },
      to: {
        type: 'string',
        enum: ['top', 'bottom'],
        description: 'Jump to the top or bottom instead of a delta',
      },
      uid: {
        type: 'string',
        description:
          'Element UID: with no delta, centre it in view; with a delta, scroll the panel that contains it',
      },
    },
  },
} as const satisfies ToolDefinition;

export const hoverByUidTool = {
  name: 'hover_by_uid',
  description: 'Hover over element by UID.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'Element UID from snapshot',
      },
    },
    required: ['uid'],
  },
} as const satisfies ToolDefinition;

export const fillByUidTool = {
  name: 'fill_by_uid',
  description: 'Fill text input/textarea or pick a select option by UID.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'Input element UID from snapshot',
      },
      value: {
        type: 'string',
        description: 'Text to fill, or the value or visible text of the option to select',
      },
    },
    required: ['uid', 'value'],
  },
} as const satisfies ToolDefinition;

export const dragByUidToUidTool = {
  name: 'drag_by_uid_to_uid',
  description: 'Drag element to another (HTML5 drag events).',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      fromUid: {
        type: 'string',
        description: 'Source element UID',
      },
      toUid: {
        type: 'string',
        description: 'Target element UID',
      },
    },
    required: ['fromUid', 'toUid'],
  },
} as const satisfies ToolDefinition;

export const fillFormByUidTool = {
  name: 'fill_form_by_uid',
  description: 'Fill multiple form fields at once.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      elements: {
        type: 'array',
        description: 'Array of {uid, value} pairs',
        items: {
          type: 'object',
          properties: {
            uid: {
              type: 'string',
              description: 'Field UID',
            },
            value: {
              type: 'string',
              description: 'Field value',
            },
          },
          required: ['uid', 'value'],
        },
      },
    },
    required: ['elements'],
  },
} as const satisfies ToolDefinition;

export const uploadFileByUidTool = {
  name: 'upload_file_by_uid',
  description: 'Upload file to file input by UID.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      uid: {
        type: 'string',
        description: 'File input UID from snapshot',
      },
      filePath: {
        type: 'string',
        description: 'Local file path',
      },
    },
    required: ['uid', 'filePath'],
  },
} as const satisfies ToolDefinition;

export const pressKeyTool = {
  name: 'press_key',
  description:
    'Press a single key, optionally with modifiers, to submit, dismiss, navigate or trigger a shortcut. Not for entering text: use fill_by_uid instead.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description:
          'One key, optionally preceded by "+"-separated modifiers, such as "Escape", "Enter" or "ctrl+shift+t". Modifiers: ctrl, alt, shift, meta. Named keys: Enter, Return, NumpadEnter, Tab, Backspace, Delete, Insert, Space, Escape, Home, End, PageUp, PageDown, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, F1-F12, Numpad0-Numpad9, Clear, Pause, Help, Cancel, Semicolon, Equals, Add, Subtract, Multiply, Divide, Decimal, Separator. Anything else must be a single character. Any number of modifiers, but only one key.',
      },
      uid: {
        type: 'string',
        description:
          'Focusable element UID from snapshot to focus before pressing (default: the already focused element)',
      },
    },
    required: ['key'],
  },
} as const satisfies ToolDefinition;

export const typeTextTool = {
  name: 'type_text',
  description:
    'Type text key by key into the focused element, optionally followed by a key such as Enter. Use fill_by_uid to set the value of a known input; use this for elements that only react to real typing, such as autocomplete fields and rich text editors. Reports the element that has focus afterwards, with its value.',
  annotations: {
    readOnlyHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'Text to type',
      },
      uid: {
        type: 'string',
        description:
          'Focusable element UID from snapshot to focus before typing (default: the already focused element)',
      },
      submitKey: {
        type: 'string',
        description:
          'Key to press after the text, such as "Enter" or "Tab". Same syntax as press_key.',
      },
    },
    required: ['text'],
  },
} as const satisfies ToolDefinition;

// Handlers
export const handleClickByUid = defineToolHandler<typeof clickByUidTool>(
  async function handleClickByUid(args): Promise<McpToolResponse> {
    const { uid, dblClick, force } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const outcome = await firefox.clickByUid(uid, dblClick, force);
      let text = `${dblClick ? 'dblclick' : 'click'} ${uid}`;
      if (outcome.url) {
        text += ` → ${outcome.url}`;
      }
      if (outcome.opened.length > 0) {
        await firefox.refreshTabs();
        const tabs = firefox.getTabs();
        const named = outcome.opened.map(({ context, url }) => {
          const idx = tabs.findIndex((t) => t.actor === context);
          return `${idx >= 0 ? `[${idx}] ` : ''}${url}`;
        });
        text += ` (opened ${named.length === 1 ? 'a new tab' : `${named.length} new tabs`}: ${named.join(', ')}; this tab stays selected, use select_page to switch)`;
      } else if (!outcome.attached) {
        text += ' (element no longer in the document)';
      } else if (!outcome.changed) {
        text +=
          ' (nothing changed: no visible content, layout, URL, focus or scroll change followed the click)';
      }
      return successResponse(text);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  }
);

export const handleScroll = defineToolHandler<typeof scrollTool>(
  async function handleScroll(args): Promise<McpToolResponse> {
    const { uid, x, y, to } = args;
    if (to !== undefined && to !== 'top' && to !== 'bottom') {
      throw new Error("to must be 'top' or 'bottom'");
    }
    if (!uid && !to && !x && !y) {
      throw new Error('Give y or x pixels, to: top|bottom, or a uid to bring into view');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const r = await firefox.scroll({ uid, x, y, to });
      const where = r.target === 'page' ? '' : ` in ${r.target}`;
      const edge = r.atBottom ? ', at the bottom' : r.atTop ? ', at the top' : '';
      return successResponse(
        `scrolled${where} to y=${r.y}${r.x ? ` x=${r.x}` : ''} of ${r.height}${edge}`
      );
    } catch (error) {
      throw uid ? handleUidError(error as Error, uid) : (error as Error);
    }
  }
);

export const handleSetCheckedByUid = defineToolHandler<typeof setCheckedByUidTool>(
  async function handleSetCheckedByUid(args): Promise<McpToolResponse> {
    const { uid, checked } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }
    if (typeof checked !== 'boolean') {
      throw new Error('checked parameter is required and must be a boolean');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const r = await firefox.setCheckedByUid(uid, checked);
      if (r.before === r.after && r.after === checked) {
        return successResponse(`${uid} already ${checked ? 'checked' : 'unchecked'}`);
      }
      const via = r.via === 'label' ? ' via its label' : '';
      if (r.after !== checked) {
        return successResponse(
          `${uid} clicked${via} but is still ${r.after ? 'checked' : 'unchecked'}; the page may have refused the change`
        );
      }
      return successResponse(`${uid} ${r.after ? 'checked' : 'unchecked'}${via}`);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  }
);

export const handleHoverByUid = defineToolHandler<typeof hoverByUidTool>(
  async function handleHoverByUid(args): Promise<McpToolResponse> {
    const { uid } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      await firefox.hoverByUid(uid);
      return successResponse(`hover ${uid}`);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  }
);

// Masks, maxlength, typeahead and pages that reformat input can leave a field holding something
// other than what was typed; say so instead of reporting a plain success.
export function describeFill(typed: string, outcome: FillOutcome): string {
  const { value, secret } = outcome;
  if (value === null) {
    return ' (the field is gone from the page now)';
  }
  if (value === typed || value.replace(/\s+/g, ' ').trim() === typed.replace(/\s+/g, ' ').trim()) {
    return '';
  }
  if (secret) {
    return ` (the field holds ${value.length} characters, not the ${typed.length} typed)`;
  }
  const shown = value.length > 200 ? value.substring(0, 197) + '...' : value;
  return ` (the field now reads ${JSON.stringify(shown)}, not what was typed)`;
}

export const handleFillByUid = defineToolHandler<typeof fillByUidTool>(
  async function handleFillByUid(args): Promise<McpToolResponse> {
    const { uid, value } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }

    if (value === undefined || typeof value !== 'string') {
      throw new Error('value parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const outcome = await firefox.fillByUid(uid, value);
      return successResponse(`fill ${uid}${describeFill(value, outcome)}`);
    } catch (error) {
      throw handleUidError(error as Error, uid);
    }
  }
);

export const handleDragByUidToUid = defineToolHandler<typeof dragByUidToUidTool>(
  async function handleDragByUidToUid(args): Promise<McpToolResponse> {
    const { fromUid, toUid } = args;

    if (!fromUid || typeof fromUid !== 'string') {
      throw new Error('fromUid parameter is required and must be a string');
    }

    if (!toUid || typeof toUid !== 'string') {
      throw new Error('toUid parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      await firefox.dragByUidToUid(fromUid, toUid);
      return successResponse(`drag ${fromUid}→${toUid}`);
    } catch (error) {
      // Check both UIDs for staleness
      const errorMsg = (error as Error).message;
      if (errorMsg.includes('stale') || errorMsg.includes('Snapshot') || errorMsg.includes('UID')) {
        throw new Error(`UIDs stale/invalid. Call take_snapshot first.`);
      }
      throw error;
    }
  }
);

export const handleFillFormByUid = defineToolHandler<typeof fillFormByUidTool>(
  async function handleFillFormByUid(args): Promise<McpToolResponse> {
    const { elements } = args;

    if (!elements || !Array.isArray(elements) || elements.length === 0) {
      throw new Error('elements parameter is required and must be a non-empty array');
    }

    // Validate all elements
    for (const el of elements) {
      if (!el.uid || typeof el.uid !== 'string') {
        throw new Error(`Invalid element: uid is required and must be a string`);
      }
      if (el.value === undefined || typeof el.value !== 'string') {
        throw new Error(`Invalid element for uid "${el.uid}": value must be a string`);
      }
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      const outcomes = await firefox.fillFormByUid(elements);
      const notes = elements
        .map((el, i) => {
          const outcome = outcomes[i];
          const note = outcome ? describeFill(el.value, outcome) : '';
          return note ? `\n${el.uid}${note}` : '';
        })
        .join('');
      return successResponse(`filled ${elements.length} fields${notes}`);
    } catch (error) {
      const errorMsg = (error as Error).message;
      if (errorMsg.includes('stale') || errorMsg.includes('Snapshot') || errorMsg.includes('UID')) {
        throw new Error(`UIDs stale/invalid. Call take_snapshot first.`);
      }
      throw error;
    }
  }
);

export const handleUploadFileByUid = defineToolHandler<typeof uploadFileByUidTool>(
  async function handleUploadFileByUid(args): Promise<McpToolResponse> {
    const { uid, filePath } = args;

    if (!uid || typeof uid !== 'string') {
      throw new Error('uid parameter is required and must be a string');
    }

    if (!filePath || typeof filePath !== 'string') {
      throw new Error('filePath parameter is required and must be a string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      await firefox.uploadFileByUid(uid, filePath);
      return successResponse(`upload ${uid}`);
    } catch (error) {
      const errorMsg = (error as Error).message;

      // Check for UID staleness
      if (errorMsg.includes('stale') || errorMsg.includes('Snapshot') || errorMsg.includes('UID')) {
        throw handleUidError(error as Error, uid);
      }

      // Check for file input specific errors
      if (errorMsg.includes('not a file input') || errorMsg.includes('type="file"')) {
        throw new Error(`${uid} is not a file input`);
      }

      if (errorMsg.includes('hidden') || errorMsg.includes('not visible')) {
        throw new Error(`${uid} is hidden/not interactable`);
      }

      throw error;
    }
  }
);

export const handlePressKey = defineToolHandler<typeof pressKeyTool>(
  async function handlePressKey(args): Promise<McpToolResponse> {
    const { key, uid } = args;

    if (!key || typeof key !== 'string') {
      throw new Error('key parameter is required and must be a string');
    }

    if (uid !== undefined && (!uid || typeof uid !== 'string')) {
      throw new Error('uid parameter must be a non-empty string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      await firefox.pressKey(key, uid);
      return successResponse(uid ? `press_key ${key} on ${uid}` : `press_key ${key}`);
    } catch (error) {
      if (uid) {
        throw handleUidError(error as Error, uid);
      }
      throw error;
    }
  }
);

export const handleTypeText = defineToolHandler<typeof typeTextTool>(
  async function handleTypeText(args): Promise<McpToolResponse> {
    const { text, uid, submitKey } = args;

    if (!text || typeof text !== 'string') {
      throw new Error('text parameter is required and must be a non-empty string');
    }

    if (uid !== undefined && (!uid || typeof uid !== 'string')) {
      throw new Error('uid parameter must be a non-empty string');
    }

    if (submitKey !== undefined && (!submitKey || typeof submitKey !== 'string')) {
      throw new Error('submitKey parameter must be a non-empty string');
    }

    const { getFirefox } = await import('../index.js');
    const firefox = await getFirefox();

    try {
      await firefox.typeText(text, { uid, submitKey });
      const focused = await firefox.getFocusedElement();
      const target = uid ? ` on ${uid}` : '';
      const suffix = submitKey ? `, then ${submitKey}` : '';
      const value =
        focused.value === undefined
          ? ''
          : `, value: ${JSON.stringify(truncateText(focused.value, TOKEN_LIMITS.MAX_FOCUSED_VALUE_CHARS, '...[truncated]'))}`;
      return successResponse(
        `type_text ${text.length} chars${target}${suffix}\nFocused: ${focused.tag}${value}`
      );
    } catch (error) {
      if (uid) {
        throw handleUidError(error as Error, uid);
      }
      throw error;
    }
  }
);

export const module = defineModule({
  name: 'input',
  description:
    'Interact with the page via UID-based clicks, typing, key presses, drag, and uploads.',
  tools: [
    [clickByUidTool, handleClickByUid],
    [setCheckedByUidTool, handleSetCheckedByUid],
    [scrollTool, handleScroll],
    [hoverByUidTool, handleHoverByUid],
    [fillByUidTool, handleFillByUid],
    [dragByUidToUidTool, handleDragByUidToUid],
    [fillFormByUidTool, handleFillFormByUid],
    [uploadFileByUidTool, handleUploadFileByUid],
    [pressKeyTool, handlePressKey],
    [typeTextTool, handleTypeText],
  ],
});
