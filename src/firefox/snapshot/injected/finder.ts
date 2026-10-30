/**
 * Element finder (runs in browser context)
 *
 * Locates elements by text, accessible name, role, or CSS selector and registers them in the
 * UID registry, so a match can be acted on with the UID tools without a full tree walk.
 */

import { getElementName, getFormState } from './attributeCollector.js';
import { composedContains, composedParent, isVisible } from './elementCollector.js';
import { HARNESS_CURSOR_ID } from './treeWalker.js';
import { firstFreeElementId, getUid, registerUids } from './uidRegistry.js';
import type { FindMatch, FindQuery, FindResult } from '../types.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_CANDIDATE_MATCHES = 500;
const MAX_MATCH_TEXT_LENGTH = 200;
const MAX_OUTPUT_TEXT_LENGTH = 80;
const SKIPPED_TAGS = ['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title'];

const IMPLICIT_ROLES: Record<string, string> = {
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  img: 'img',
  nav: 'navigation',
  main: 'main',
  form: 'form',
  option: 'option',
  summary: 'button',
  li: 'listitem',
  ul: 'list',
  ol: 'list',
  table: 'table',
  th: 'columnheader',
  td: 'cell',
  dialog: 'dialog',
  article: 'article',
  section: 'region',
  header: 'banner',
  footer: 'contentinfo',
};

const INPUT_ROLES: Record<string, string> = {
  checkbox: 'checkbox',
  radio: 'radio',
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
};

const INPUT_TYPES_WITHOUT_ROLE = ['hidden', 'file'];
const TOGGLE_ROLES = ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'];
const INTERACTIVE_SELECTOR =
  'a[href], button, input, select, textarea, summary, label, [role="link"], [role="button"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], [role="switch"]';

export function findElements(nextElementId: number, query: FindQuery): FindResult {
  const empty = (error?: string): FindResult => ({
    matches: [],
    total: 0,
    nextElementId,
    ...(error && { error }),
  });

  const text = query?.text?.trim();
  const role = query?.role?.trim().toLowerCase();
  const selector = query?.selector?.trim();
  if (!text && !role && !selector) {
    return empty('At least one of text, role, or selector is required');
  }

  let candidates: Element[];
  try {
    candidates = queryDeep(document, selector || '*');
  } catch {
    return empty(`Invalid selector syntax: "${selector}"`);
  }

  const needle = text ? normalize(text).toLowerCase() : undefined;
  const matched: Element[] = [];
  for (const el of candidates) {
    if (
      SKIPPED_TAGS.indexOf(el.tagName.toLowerCase()) !== -1 ||
      el.closest('#' + HARNESS_CURSOR_ID)
    ) {
      continue;
    }
    if (role && roleOf(el) !== role) {
      continue;
    }
    if (needle && !matchesText(el, needle, query.exact === true)) {
      continue;
    }
    matched.push(el);
    if (matched.length >= MAX_CANDIDATE_MATCHES) {
      break;
    }
  }

  // A text match on a container also matches every ancestor, keep only the innermost ones. A match
  // that is merely the text inside a link or button is reported as that control, so the result
  // carries the href and clicks land on the element that handles them.
  const innermost = needle
    ? unique(
        matched
          .filter(
            (el) =>
              !matched.some(
                (o) =>
                  o !== el &&
                  composedContains(el, o) &&
                  !(el instanceof HTMLLabelElement && el.control === o)
              )
          )
          .map((el) =>
            el.matches(INTERACTIVE_SELECTOR) ? el : (el.closest(INTERACTIVE_SELECTOR) ?? el)
          )
      )
    : matched;

  const visibleOnly = query.visibleOnly !== false;
  const shown = innermost
    .map((el) => ({ el, ...visibility(el) }))
    .filter((m) => !visibleOnly || m.visible);
  // A label next to its control matches the same text; the control is the one to act on. A label
  // in front of a hidden control stays, as the control is gone from the list.
  const withVisibility = shown.filter(
    ({ el }) =>
      !(el instanceof HTMLLabelElement) ||
      !el.control ||
      !shown.some((m) => m.el === el.control && m.visible)
  );

  const limit = Math.min(Math.max(1, query.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  const selected = withVisibility.slice(0, limit);

  let elementId = firstFreeElementId(nextElementId);
  const newUids = new Map<string, Element>();
  const matches: FindMatch[] = selected.map(({ el, visible, inViewport }) => {
    let uid = getUid(el);
    if (uid === undefined) {
      uid = `e${elementId++}`;
      newUids.set(uid, el);
    }
    return describe(el, uid, visible, inViewport);
  });
  registerUids(newUids, elementId);

  return { matches, total: withVisibility.length, nextElementId: elementId };
}

// querySelectorAll that also looks inside open shadow roots, in document order with each shadow
// tree's matches right after its host.
function queryDeep(root: Document | ShadowRoot, selector: string): Element[] {
  const matches = new Set(root.querySelectorAll(selector));
  const out: Element[] = [];
  root.querySelectorAll('*').forEach((el) => {
    if (matches.has(el)) {
      out.push(el);
    }
    if (el.shadowRoot) {
      out.push(...queryDeep(el.shadowRoot, selector));
    }
  });
  return out;
}

function roleOf(el: Element): string | undefined {
  const explicit = el.getAttribute('role');
  if (explicit) {
    return explicit.trim().toLowerCase();
  }
  const tag = el.tagName.toLowerCase();
  if (tag === 'a') {
    return el.hasAttribute('href') ? 'link' : undefined;
  }
  if (tag === 'input') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    if (INPUT_TYPES_WITHOUT_ROLE.indexOf(type) !== -1) {
      return undefined;
    }
    return INPUT_ROLES[type] ?? 'textbox';
  }
  if (/^h[1-6]$/.test(tag)) {
    return 'heading';
  }
  return IMPLICIT_ROLES[tag];
}

function fieldName(el: Element): string | undefined {
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    return el.name || undefined;
  }
  return undefined;
}

function matchesText(el: Element, needle: string, exact: boolean): boolean {
  const name = getElementName(el) ?? iconName(el);
  const candidates = [name, elementText(el), fieldName(el)].filter((s): s is string => !!s);
  return candidates.some((s) => {
    const value = normalize(s).toLowerCase();
    return exact ? value === needle : value.indexOf(needle) !== -1;
  });
}

function elementText(el: Element): string | undefined {
  const htmlEl = el as HTMLElement;
  if (htmlEl instanceof HTMLInputElement || htmlEl instanceof HTMLTextAreaElement) {
    // The value of a checkbox or radio is what it submits, not what it says.
    if (htmlEl.type === 'checkbox' || htmlEl.type === 'radio' || htmlEl.type === 'password') {
      return undefined;
    }
    return htmlEl.value || undefined;
  }
  const raw = typeof htmlEl.innerText === 'string' ? htmlEl.innerText : el.textContent;
  const text = raw ? normalize(raw) : '';
  if (!text) {
    return undefined;
  }
  return text.length > MAX_MATCH_TEXT_LENGTH ? text.substring(0, MAX_MATCH_TEXT_LENGTH) : text;
}

// A 1x1 box is the visually-hidden pattern (clipped native inputs behind custom controls), not a
// target anyone can see or click.
function visibility(el: Element): { visible: boolean; inViewport: boolean } {
  const rect = el.getBoundingClientRect();
  const hasSize = rect.width > 1 && rect.height > 1;
  const clip = clippedBy(el, rect);
  const visible = hasSize && !isAriaHidden(el) && isVisible(el) && clip !== 'hidden';
  const inViewport =
    visible &&
    clip === null &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth;
  return { visible, inViewport };
}

// An element that lies entirely outside an ancestor's box is not on screen. When that ancestor
// clips (overflow hidden/clip) nothing can bring it back, so it is hidden; when it scrolls the
// element is reachable, so it stays visible but is not in the viewport.
function clippedBy(el: Element, rect: DOMRect): 'hidden' | 'scroll' | null {
  let clip: 'hidden' | 'scroll' | null = null;
  let current = composedParent(el);
  while (current && current !== document.documentElement && current !== document.body) {
    let overflow: string;
    try {
      const style = window.getComputedStyle(current);
      overflow = `${style.overflow} ${style.overflowX} ${style.overflowY}`;
    } catch {
      break;
    }
    const hides = /hidden|clip/.test(overflow);
    const scrolls = /scroll|auto/.test(overflow);
    if (hides || scrolls) {
      const box = current.getBoundingClientRect();
      const outside =
        rect.right <= box.left ||
        rect.left >= box.right ||
        rect.bottom <= box.top ||
        rect.top >= box.bottom;
      if (outside) {
        if (hides) {
          return 'hidden';
        }
        clip = 'scroll';
      }
    }
    current = composedParent(current);
  }
  return clip;
}

// The control a label toggles: its explicit target or the first control it wraps.
function labelControl(el: Element): HTMLInputElement | null {
  if (!(el instanceof HTMLLabelElement)) {
    return null;
  }
  const control = el.control ?? el.querySelector('input');
  if (
    control instanceof HTMLInputElement &&
    (control.type === 'checkbox' || control.type === 'radio')
  ) {
    return control;
  }
  return null;
}

// Icon-only controls carry their meaning in the SVG: a <title>, an aria-label on the svg, or the
// sprite id a <use> points at ("#icon-edit" reads as "edit").
export function iconName(el: Element): string | undefined {
  const svg = el.tagName.toLowerCase() === 'svg' ? el : el.querySelector('svg');
  if (!svg) {
    return undefined;
  }
  const title = svg.querySelector('title')?.textContent?.trim();
  if (title) {
    return title;
  }
  const aria = svg.getAttribute('aria-label')?.trim();
  if (aria) {
    return aria;
  }
  const use = svg.querySelector('use');
  const href = use?.getAttribute('href') ?? use?.getAttribute('xlink:href') ?? '';
  const id = href.substring(href.indexOf('#') + 1);
  if (!id) {
    return undefined;
  }
  const words = id
    .replace(/^(icon|ico|svg)[-_]/i, '')
    .replace(/[-_](icon|ico|svg)$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return words || undefined;
}

function isAriaHidden(el: Element): boolean {
  for (let current: Element | null = el; current; current = composedParent(current)) {
    if (current.getAttribute('aria-hidden') === 'true') {
      return true;
    }
  }
  return false;
}

function checkedState(el: Element, role: string | undefined): boolean | undefined {
  if (!role || TOGGLE_ROLES.indexOf(role) === -1) {
    return undefined;
  }
  if (el instanceof HTMLInputElement) {
    return el.checked;
  }
  const aria = el.getAttribute('aria-checked');
  return aria === null ? undefined : aria === 'true';
}

function describe(el: Element, uid: string, visible: boolean, inViewport: boolean): FindMatch {
  const htmlEl = el as HTMLElement;
  const role = roleOf(el);
  const name = getElementName(el) ?? elementText(el) ?? iconName(el);
  const href = el instanceof HTMLAnchorElement ? el.href : undefined;
  const form = getFormState(el);
  const value =
    htmlEl instanceof HTMLInputElement ||
    htmlEl instanceof HTMLTextAreaElement ||
    htmlEl instanceof HTMLSelectElement
      ? form.value
      : undefined;
  // A styled label in front of a hidden checkbox is what the page shows and what a click lands
  // on, so it reports the control's state as its own.
  const control = labelControl(el);
  const checked = control ? control.checked : checkedState(el, role);
  const field = fieldName(el) ?? (control ? fieldName(control) : undefined);

  return {
    uid,
    tag: el.tagName.toLowerCase(),
    ...(role && { role }),
    ...(name && { name: truncate(name) }),
    ...(field && { field }),
    ...(form.type && { type: form.type }),
    ...(href && { href }),
    ...(value && { value: truncate(value) }),
    ...(checked !== undefined && { checked }),
    ...(form.disabled && { disabled: true }),
    ...(form.readonly && !form.disabled && { readonly: true }),
    visible,
    inViewport,
  };
}

function unique(elements: Element[]): Element[] {
  return elements.filter((el, i) => elements.indexOf(el) === i);
}

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncate(value: string): string {
  return value.length > MAX_OUTPUT_TEXT_LENGTH
    ? value.substring(0, MAX_OUTPUT_TEXT_LENGTH - 3) + '...'
    : value;
}
