/**
 * DOM interactions: evaluate, element lookup, input actions
 */

import { Key } from 'selenium-webdriver';
import type { BrowsingContext, Input, Script } from 'webdriver-bidi-protocol';
import type { BiDiFacade } from './bidi';
import { Cursor } from './cursor.js';

/**
 * Key names accepted by press_key. Names are matched case-insensitively.
 */
const KEY_MAP: Record<string, string> = {
  cancel: Key.CANCEL,
  help: Key.HELP,
  backspace: Key.BACK_SPACE,
  tab: Key.TAB,
  clear: Key.CLEAR,
  return: Key.RETURN,
  enter: Key.RETURN,
  numpadenter: Key.ENTER,
  pause: Key.PAUSE,
  escape: Key.ESCAPE,
  esc: Key.ESCAPE,
  space: Key.SPACE,
  pageup: Key.PAGE_UP,
  pagedown: Key.PAGE_DOWN,
  end: Key.END,
  home: Key.HOME,
  arrowleft: Key.ARROW_LEFT,
  left: Key.ARROW_LEFT,
  arrowup: Key.ARROW_UP,
  up: Key.ARROW_UP,
  arrowright: Key.ARROW_RIGHT,
  right: Key.ARROW_RIGHT,
  arrowdown: Key.ARROW_DOWN,
  down: Key.ARROW_DOWN,
  insert: Key.INSERT,
  delete: Key.DELETE,
  semicolon: Key.SEMICOLON,
  equals: Key.EQUALS,
  numpad0: Key.NUMPAD0,
  numpad1: Key.NUMPAD1,
  numpad2: Key.NUMPAD2,
  numpad3: Key.NUMPAD3,
  numpad4: Key.NUMPAD4,
  numpad5: Key.NUMPAD5,
  numpad6: Key.NUMPAD6,
  numpad7: Key.NUMPAD7,
  numpad8: Key.NUMPAD8,
  numpad9: Key.NUMPAD9,
  multiply: Key.MULTIPLY,
  add: Key.ADD,
  separator: Key.SEPARATOR,
  subtract: Key.SUBTRACT,
  decimal: Key.DECIMAL,
  divide: Key.DIVIDE,
  f1: Key.F1,
  f2: Key.F2,
  f3: Key.F3,
  f4: Key.F4,
  f5: Key.F5,
  f6: Key.F6,
  f7: Key.F7,
  f8: Key.F8,
  f9: Key.F9,
  f10: Key.F10,
  f11: Key.F11,
  f12: Key.F12,
};

const MODIFIER_MAP: Record<string, string> = {
  ctrl: Key.CONTROL,
  control: Key.CONTROL,
  alt: Key.ALT,
  shift: Key.SHIFT,
  meta: Key.META,
  cmd: Key.META,
  command: Key.META,
  win: Key.META,
  super: Key.META,
};

export interface KeyCombo {
  modifiers: string[];
  key: string;
}

/**
 * Parse a combination such as "ctrl+shift+t" into its modifiers and its single
 * non-modifier key. Any number of modifiers is allowed, but exactly one key is:
 * "ctrl+k+l" is rejected rather than silently dropping one of the two.
 * Unrecognised names are rejected too, so that a mistyped key name does not turn
 * into typed text.
 * @param combo Key name, single character, or "+"-separated combination
 */
export function parseKeyCombo(combo: string): KeyCombo {
  const trimmed = combo.trim();
  // A lone character is taken literally so that "+" itself can be pressed.
  const parts = [...trimmed].length === 1 ? [trimmed] : trimmed.split('+');

  const modifiers: string[] = [];
  let key: string | undefined;

  for (const part of parts) {
    const name = part.trim();
    if (name === '') {
      continue;
    }

    const lowerName = name.toLowerCase();
    const modifier = Object.hasOwn(MODIFIER_MAP, lowerName) ? MODIFIER_MAP[lowerName] : undefined;
    if (modifier) {
      modifiers.push(modifier);
      continue;
    }

    const mapped = Object.hasOwn(KEY_MAP, lowerName) ? KEY_MAP[lowerName] : undefined;
    if (mapped === undefined && [...name].length > 1) {
      throw new Error(`press_key: unknown key "${name}" in "${combo}"`);
    }
    if (key !== undefined) {
      throw new Error(
        `press_key: "${combo}" has more than one non-modifier key. Use any number of modifiers but a single key, for example "ctrl+shift+t".`
      );
    }
    key = mapped ?? name;
  }

  if (key === undefined) {
    throw new Error(`press_key: no key specified in "${combo}"`);
  }

  return { modifiers, key };
}

export function textKeyActions(text: string): Input.KeySourceAction[] {
  return [...text].flatMap((ch) => [
    { type: 'keyDown', value: ch },
    { type: 'keyUp', value: ch },
  ]);
}

function comboKeyActions({ modifiers, key }: KeyCombo): Input.KeySourceAction[] {
  const actions: Input.KeySourceAction[] = [];
  for (const modifier of modifiers) {
    actions.push({ type: 'keyDown', value: modifier });
  }
  actions.push({ type: 'keyDown', value: key });
  actions.push({ type: 'keyUp', value: key });
  for (const modifier of [...modifiers].reverse()) {
    actions.push({ type: 'keyUp', value: modifier });
  }
  return actions;
}

// Resolve the toggle behind a uid: the element itself when it is a native or ARIA toggle, or the
// control a label points at. state is null when there is no toggle to speak of.
const TOGGLE_STATE_SCRIPT = `
(el) => {
  const control = el instanceof HTMLLabelElement ? (el.control || el.querySelector('input')) : el;
  if (control instanceof HTMLInputElement && (control.type === 'checkbox' || control.type === 'radio')) {
    return { state: control.checked, via: control === el ? 'control' : 'label' };
  }
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) {
    return { state: el.getAttribute('aria-checked') === 'true', via: 'control' };
  }
  return { state: null, via: 'control' };
}
`;

// The element to click: a label wins over a control it hides; a hidden control with a label
// elsewhere on the page is clicked through that label.
const TOGGLE_TARGET_SCRIPT = `
(el) => {
  if (el instanceof HTMLLabelElement) return el;
  if (el instanceof HTMLInputElement) {
    const r = el.getBoundingClientRect();
    const hidden = r.width <= 1 || r.height <= 1 || getComputedStyle(el).opacity === '0';
    if (hidden && el.labels && el.labels.length) return el.labels[0];
  }
  return el;
}
`;

// Resample a base64 PNG on a canvas; resolves to the base64 body, or null when it is already narrow.
// Decoded from a Blob rather than loaded from a data URL, which the page's network log would record.
const SCALE_SCRIPT = `
(base64, maxWidth) => {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/png' })).then((img) => {
    if (img.width <= maxWidth) { img.close(); return null; }
    const scale = maxWidth / img.width;
    const c = document.createElement('canvas');
    c.width = maxWidth;
    c.height = Math.max(1, Math.round(img.height * scale));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    img.close();
    return c.toDataURL('image/png').split(',')[1];
  }, () => null);
}
`;

// Arm a watch for what a person would notice after a click: content added,
// removed or retyped, anything moving or resizing on screen (a layout
// fingerprint, so a menu opening counts and a body class toggling with no
// visible effect does not), the URL, focus landing on a new element, and
// scroll. Attribute changes are not counted by themselves: sites with
// document-level click handlers toggle classes on every click.
const PROBE_ARM_SCRIPT = `
() => {
  const CURSOR = '__firefox_mcp_cursor';
  const fingerprint = () => {
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    const n = Math.min(all.length, 6000);
    let h = 0;
    for (let i = 0; i < n; i++) {
      const e = all[i];
      if (e.closest && e.closest('#' + CURSOR)) continue;
      const r = e.getBoundingClientRect();
      const v = (r.left | 0) * 31 + (r.top | 0) * 17 + (r.width | 0) * 7 + (r.height | 0);
      h = (h * 33 + v + i) | 0;
    }
    return h + ':' + n;
  };
  const p = { muts: 0, fp: fingerprint(), url: location.href, active: document.activeElement, scroll: [scrollX, scrollY] };
  p.obs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') continue;
      const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (t && t.closest && t.closest('#' + CURSOR)) continue;
      p.muts++;
    }
  });
  p.obs.observe(document, { childList: true, characterData: true, subtree: true });
  p.fingerprint = fingerprint;
  window.__firefox_mcp_probe = p;
  return true;
}
`;

// Read the watch back and disarm it.
const PROBE_READ_SCRIPT = `
() => {
  const p = window.__firefox_mcp_probe;
  if (!p) return null;
  p.obs.disconnect();
  delete window.__firefox_mcp_probe;
  const a = document.activeElement;
  const focused = a !== p.active && a !== document.body && a !== document.documentElement;
  return p.muts > 0 || p.fp !== p.fingerprint() || p.url !== location.href ||
    focused || p.scroll[0] !== scrollX || p.scroll[1] !== scrollY;
}
`;

/** Where a scroll ended. */
export interface ScrollOutcome {
  x: number;
  y: number;
  /** Total scrollable height of what was scrolled */
  height: number;
  atTop: boolean;
  atBottom: boolean;
  /** "page" or a tag#id of the scrolled ancestor */
  target: string;
}

// Smooth-scroll the page or the scrollable ancestor of an element, then report the
// position once the motion settles.
const SCROLL_SCRIPT = `
(el, dx, dy, to) => new Promise((done) => {
  const scrollable = (n) => {
    for (let c = n; c && c !== document.body && c !== document.documentElement; c = c.parentElement) {
      const s = getComputedStyle(c);
      if (/(auto|scroll)/.test(s.overflowY + s.overflowX) && c.scrollHeight > c.clientHeight + 1) return c;
    }
    return null;
  };
  const box = el ? scrollable(el) : null;
  const target = box || window;
  const pos = () => box
    ? { x: box.scrollLeft, y: box.scrollTop, h: box.scrollHeight, c: box.clientHeight }
    : { x: scrollX, y: scrollY, h: document.documentElement.scrollHeight, c: innerHeight };
  const p0 = pos();
  let x = p0.x + dx, y = p0.y + dy;
  if (to === 'top') y = 0;
  if (to === 'bottom') y = p0.h;
  if (el && !box && dx === 0 && dy === 0 && !to) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
  } else {
    target.scrollTo({ left: x, top: y, behavior: 'smooth' });
  }
  // Settle: the position has held still for 150 ms (smooth scrolling has no reliable end
  // event everywhere), or 3 s have passed.
  const started = Date.now();
  let last = pos(), still = 0;
  const tick = () => {
    const p = pos();
    still = (p.x === last.x && p.y === last.y) ? still + 50 : 0;
    last = p;
    if ((still >= 150 && Date.now() - started >= 100) || Date.now() - started > 3000) {
      done({ x: Math.round(p.x), y: Math.round(p.y), height: p.h, atTop: p.y <= 0,
        atBottom: p.y + p.c >= p.h - 1, target: box ? box.tagName.toLowerCase() + (box.id ? '#' + box.id : '') : 'page' });
      return;
    }
    setTimeout(tick, 50);
  };
  setTimeout(tick, 50);
})
`;

// Why fill cannot type into el, or null when it can.
const FILL_REFUSAL_SCRIPT = `
(el) => {
  const tag = el.nodeName;
  if (tag === 'INPUT') {
    const type = (el.type || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return 'is a ' + type + ', which holds no text: use set_checked_by_uid';
    if (type === 'file') return 'is a file input: use upload_file_by_uid';
    if (['button', 'submit', 'reset', 'image', 'hidden'].includes(type)) return 'is a ' + type + ' input, which holds no text';
  }
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (el.matches(':disabled')) return 'is disabled';
    if (el.readOnly) return 'is read-only';
  }
  return null;
}
`;

// What the field holds after a fill: a select's chosen option, an editable element's text.
const FILL_READBACK_SCRIPT = `
(el) => {
  if (!el.isConnected) return { value: null, secret: false };
  if (el.nodeName === 'SELECT') {
    return { value: Array.from(el.selectedOptions).map((o) => o.label || o.text).join(', '), secret: false };
  }
  if (el.nodeName === 'INPUT' || el.nodeName === 'TEXTAREA') {
    return { value: el.value, secret: el.type === 'password' };
  }
  if (el.isContentEditable) return { value: el.innerText.replace(/\\n$/, ''), secret: false };
  return { value: null, secret: false };
}
`;

// Is el what a pointer at (x, y) would hit? A label for el counts as el. When something else is
// on top of the centre, four inset points are tried before giving up; the answer is a point that
// reaches el, or a description of what covers it (the fixed, sticky or dialog container a person
// would have to dismiss, when there is one).
const HIT_TEST_SCRIPT = `
(el, x, y) => {
  const root = el.getRootNode();
  const at = (px, py) => (root.elementFromPoint ? root : document).elementFromPoint(px, py);
  const reaches = (hit) => {
    if (!hit || hit === el || el.contains(hit)) return true;
    const label = hit.closest && hit.closest('label');
    return !!label && (label === el || label.control === el || label.contains(el));
  };
  if (reaches(at(x, y))) return { ok: true, x, y };
  const r = el.getBoundingClientRect();
  const clampX = (v) => Math.min(Math.max(v, 1), innerWidth - 1);
  const clampY = (v) => Math.min(Math.max(v, 1), innerHeight - 1);
  for (const [fx, fy] of [[0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]]) {
    const px = clampX(r.left + r.width * fx), py = clampY(r.top + r.height * fy);
    if (reaches(at(px, py))) return { ok: true, x: px, y: py };
  }
  const hit = at(x, y);
  const pinned = (n) => {
    const s = getComputedStyle(n);
    return s.position === 'fixed' || s.position === 'sticky' ? s.position : '';
  };
  let cover = hit;
  for (let n = hit; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    const role = n.getAttribute('role');
    if (pinned(n) || n.tagName === 'DIALOG' || role === 'dialog' || role === 'alertdialog' || n.getAttribute('aria-modal') === 'true') {
      cover = n;
      break;
    }
  }
  const name = (cover.getAttribute('aria-label') || cover.getAttribute('title') || cover.innerText || '')
    .replace(/\\s+/g, ' ').trim().slice(0, 50);
  const cls = typeof cover.className === 'string' && cover.className.trim() ? '.' + cover.className.trim().split(/\\s+/)[0] : '';
  const role = cover.getAttribute('role') || (cover.tagName === 'DIALOG' ? 'dialog' : '');
  const where = pinned(cover);
  return {
    ok: false,
    cover: cover.tagName.toLowerCase() + (cover.id ? '#' + cover.id : cls) + (role ? ' ' + role : '') +
      (name ? ' "' + name + '"' : '') + (where ? ' (' + where + ')' : ''),
  };
}
`;

// Rendered text of an element (the body by default), with the visible headings inside it so the
// text can be cut into sections.
const TEXT_WITH_HEADINGS_SCRIPT = `
(el, selector) => {
  let root = el;
  if (!root && selector) {
    try { root = document.querySelector(selector); } catch (e) { return { error: 'Invalid selector syntax: ' + selector }; }
    if (!root) return { error: 'No element matches selector ' + selector };
  }
  root = root || document.body || document.documentElement;
  const headings = [];
  for (const h of root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"]')) {
    if (h.getClientRects().length === 0) continue;
    const text = (h.innerText || '').trim();
    if (!text) continue;
    const level = /^H[1-6]$/.test(h.tagName) ? Number(h.tagName[1]) : Number(h.getAttribute('aria-level')) || 2;
    headings.push({ level, text });
  }
  return { text: root.innerText ?? root.textContent ?? '', headings };
}
`;

/** Rendered text with the headings found in it. */
export interface TextWithHeadings {
  text: string;
  headings: Array<{ level: number; text: string }>;
}

/** What a click left behind: where the page is now and whether the target survived it. */
export interface ClickOutcome {
  url: string;
  attached: boolean;
  /**
   * False when nothing observable followed the click: no DOM mutation, no
   * URL, focus or scroll change. A navigation counts as a change.
   */
  changed: boolean;
  /** Tabs or windows the click opened, such as a target="_blank" link */
  opened: Array<{ context: string; url: string }>;
}

/** State change made by setCheckedByUid. */
export interface CheckedOutcome {
  before: boolean;
  after: boolean;
  /** Where the click landed: the control itself or the label in front of it */
  via: 'control' | 'label';
}

/** The value a filled field holds afterwards; null when it cannot be read. */
export interface FillOutcome {
  value: string | null;
  /** A password field, whose value is never echoed */
  secret: boolean;
}

export class DomInteractions {
  private cursor: Cursor;

  constructor(
    private bidi: BiDiFacade,
    private resolveUid: (
      context: BrowsingContext.BrowsingContext,
      uid: string
    ) => Promise<Script.SharedReference> = () => {
      throw new Error('Not implemented');
    }
  ) {
    this.cursor = new Cursor(bidi);
  }

  /**
   * Where the page is after an action, and whether el is still in the
   * document. A navigation leaves el stale, which reads as "gone".
   */
  private async outcome(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference,
    changed = true
  ): Promise<ClickOutcome> {
    try {
      const [url, attached] = await this.bidi.callFunction<[string, boolean]>(
        context,
        '(el) => [location.href, el.isConnected]',
        [el]
      );
      return { url, attached, changed, opened: [] };
    } catch {
      let url = '';
      try {
        url = await this.bidi.callFunction<string>(context, '() => location.href', []);
      } catch {
        // no page to ask
      }
      return { url, attached: false, changed: true, opened: [] };
    }
  }

  private async topLevelContexts(): Promise<Map<string, string>> {
    try {
      const tree = await this.bidi.sendCommand('browsingContext.getTree', { maxDepth: 0 });
      return new Map(tree.contexts.map((c) => [c.context, c.url]));
    } catch {
      return new Map();
    }
  }

  /**
   * Top-level contexts that exist now but not in before. A tab opened by a
   * click starts on about:blank; wait briefly for it to name where it is
   * going.
   */
  private async openedSince(
    before: Map<string, string>
  ): Promise<Array<{ context: string; url: string }>> {
    if (before.size === 0) {
      return [];
    }
    const deadline = Date.now() + 1000;
    for (;;) {
      const now = await this.topLevelContexts();
      const opened = [...now]
        .filter(([context]) => !before.has(context))
        .map(([context, url]) => ({ context, url }));
      if (!opened.some((o) => o.url === 'about:blank') || Date.now() > deadline) {
        return opened;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Arm the change probe; best effort (a page that refuses scripts gets no verdict). */
  private async armProbe(context: BrowsingContext.BrowsingContext): Promise<boolean> {
    try {
      await this.bidi.callFunction(context, PROBE_ARM_SCRIPT, []);
      return true;
    } catch {
      return false;
    }
  }

  /** Read the probe; null when it could not be read (navigation, no probe). */
  private async readProbe(context: BrowsingContext.BrowsingContext): Promise<boolean | null> {
    try {
      return await this.bidi.callFunction<boolean | null>(context, PROBE_READ_SCRIPT, []);
    } catch {
      return null;
    }
  }

  /**
   * Give the page a frame and a moment to respond to an action. A handler
   * that only kicks off a fetch shows nothing at first.
   */
  private async settle(context: BrowsingContext.BrowsingContext, ms = 50): Promise<void> {
    try {
      await this.bidi.callFunction(
        context,
        '() => new Promise((r) => requestAnimationFrame(() => r()))',
        []
      );
    } catch {
      // navigating; nothing to wait on
    }
    await new Promise((r) => setTimeout(r, ms));
  }

  /**
   * A point where a pointer reaches el. Something on top of it (a banner, a
   * modal, a toast) would take the click instead, so wait up to 1.5 s for it
   * to clear and then refuse, naming what covers el.
   */
  private async hitPoint(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference,
    label: string
  ): Promise<{ x: number; y: number }> {
    const deadline = Date.now() + 1500;
    for (;;) {
      const { x, y } = await this.scrollAndGetInViewCenterPoint(context, el);
      const hit = await this.bidi.callFunction<
        { ok: true; x: number; y: number } | { ok: false; cover: string }
      >(context, HIT_TEST_SCRIPT, [el, { type: 'number', value: x }, { type: 'number', value: y }]);
      if (hit.ok) {
        return { x: hit.x, y: hit.y };
      }
      if (Date.now() > deadline) {
        throw new Error(
          `${label} is covered by ${hit.cover}; nothing was clicked. Dismiss it first, or pass force: true to click through it.`
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async pointerClick(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference,
    label: string,
    dblClick = false
  ): Promise<void> {
    const { x, y } = await this.hitPoint(context, el, label);
    const actions: Input.PointerSourceAction[] = [
      { type: 'pointerMove', x, y },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ];
    if (dblClick) {
      actions.push({ type: 'pointerDown', button: 0 });
      actions.push({ type: 'pointerUp', button: 0 });
    }
    await this.sendPointerActions(context, actions);
  }

  /**
   * Wait until an element is visible, ignoring failures.
   */
  private async waitForVisible(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference,
    timeout = 5000
  ): Promise<void> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const isVisible = await this.bidi.callFunction(
          context,
          'el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true })',
          [el]
        );
        if (isVisible) {
          return;
        }
      } catch {
        // Element may not be ready yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    // Visibility wait is best-effort; don't throw
  }

  private async scrollAndGetInViewCenterPoint(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference
  ): Promise<{ x: number; y: number }> {
    return await this.bidi.callFunction(
      context,
      `
      async (el) => {
        let rect = el.getBoundingClientRect();
        if (rect.left >= innerWidth || rect.right <= 0 || rect.top >= innerHeight || rect.bottom <= 0) {
          el.scrollIntoView({ behavior: "instant" });
          rect = el.getBoundingClientRect();
        }
        const left = Math.min(Math.max(rect.left, 0), innerWidth);
        const right = Math.min(Math.max(rect.right, 0), innerWidth);
        const top = Math.min(Math.max(rect.top, 0), innerHeight);
        const bottom = Math.min(Math.max(rect.bottom, 0), innerHeight);
        return { x: (left + right) / 2, y: (top + bottom) / 2 };
      }
      `,
      [el]
    );
  }

  private async sendKeyActions(
    context: BrowsingContext.BrowsingContext,
    actions: Input.KeySourceAction[]
  ): Promise<void> {
    await this.bidi.sendCommand('input.performActions', {
      context,
      actions: [{ type: 'key', id: 'mcp_keyboard', actions }],
    });
  }

  private async sendPointerActions(
    context: BrowsingContext.BrowsingContext,
    actions: Input.PointerSourceAction[]
  ): Promise<void> {
    await this.bidi.sendCommand('input.performActions', {
      context,
      actions: [{ type: 'pointer', id: 'mcp_mouse', actions }],
    });
  }

  // ============================================================================
  // UID-based input methods
  // ============================================================================

  /**
   * Click element by UID
   * Requires resolveUid callback to be set (from SnapshotManager)
   */
  async clickByUid(
    context: BrowsingContext.BrowsingContext,
    uid: string,
    dblClick = false,
    force = false
  ): Promise<ClickOutcome> {
    const el = await this.resolveUid(context, uid);
    await this.waitForVisible(context, el);
    await this.cursor.moveTo(context, el);
    // force activates the element itself: a pointer at its position would only reach the cover.
    const point = force ? null : await this.hitPoint(context, el, uid);
    // Armed after every scroll the click itself needs, so only the page's response counts.
    const armed = await this.armProbe(context);
    const contextsBefore = await this.topLevelContexts();
    if (point) {
      const actions: Input.PointerSourceAction[] = [
        { type: 'pointerMove', x: point.x, y: point.y },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
      ];
      if (dblClick) {
        actions.push({ type: 'pointerDown', button: 0 });
        actions.push({ type: 'pointerUp', button: 0 });
      }
      await this.sendPointerActions(context, actions);
    } else {
      await this.bidi.callFunction(
        context,
        `(el, dbl) => {
          el.click();
          if (dbl) {
            el.click();
            el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 }));
          }
        }`,
        [el, { type: 'boolean', value: dblClick }]
      );
    }
    await this.settle(context, 200);
    const seen = armed ? await this.readProbe(context) : null;
    const opened = await this.openedSince(contextsBefore);
    // null (navigated, or no probe) reads as changed, and so does a new tab
    const changed = seen !== false || opened.length > 0;
    if (changed) {
      await this.cursor.pulse(context);
    } else {
      await this.cursor.shake(context);
    }
    return { ...(await this.outcome(context, el, changed)), opened };
  }

  /**
   * Scroll the page, or the nearest scrollable ancestor of a uid, and say
   * where it ended up. Smooth so a person can follow it; the cursor stays
   * put since it is fixed to the viewport.
   */
  async scroll(
    context: BrowsingContext.BrowsingContext,
    opts: {
      uid?: string | undefined;
      x?: number | undefined;
      y?: number | undefined;
      to?: 'top' | 'bottom' | undefined;
    }
  ): Promise<ScrollOutcome> {
    const el = opts.uid ? await this.resolveUid(context, opts.uid) : null;
    return await this.bidi.callFunction<ScrollOutcome>(context, SCROLL_SCRIPT, [
      el ?? { type: 'null' },
      { type: 'number', value: opts.x ?? 0 },
      { type: 'number', value: opts.y ?? 0 },
      opts.to ? { type: 'string', value: opts.to } : { type: 'null' },
    ]);
  }

  /**
   * The rendered text of one element, as a person reads it.
   */
  async textByUid(context: BrowsingContext.BrowsingContext, uid: string): Promise<string> {
    const el = await this.resolveUid(context, uid);
    const text = await this.bidi.callFunction<string | null>(
      context,
      '(el) => el.innerText ?? el.textContent',
      [el]
    );
    return text ?? '';
  }

  /**
   * The rendered text of the page, of the first element matching a selector,
   * or of a uid, with the visible headings inside it.
   */
  async textWithHeadings(
    context: BrowsingContext.BrowsingContext,
    target: { uid?: string | undefined; selector?: string | undefined } = {}
  ): Promise<TextWithHeadings> {
    const el = target.uid ? await this.resolveUid(context, target.uid) : null;
    const out = await this.bidi.callFunction<TextWithHeadings & { error?: string }>(
      context,
      TEXT_WITH_HEADINGS_SCRIPT,
      [
        el ?? { type: 'null' },
        target.selector ? { type: 'string', value: target.selector } : { type: 'null' },
      ]
    );
    if (out.error) {
      throw new Error(out.error);
    }
    return { text: out.text ?? '', headings: out.headings ?? [] };
  }

  /**
   * Put a checkbox, radio or switch into a state. Idempotent: it clicks only
   * when the state differs, and reads the state back afterwards. A label in
   * front of a visually hidden control is clicked in its place, since that
   * is what the page shows and what a person would click.
   */
  async setCheckedByUid(
    context: BrowsingContext.BrowsingContext,
    uid: string,
    checked: boolean
  ): Promise<CheckedOutcome> {
    const el = await this.resolveUid(context, uid);
    const read = async (): Promise<{ state: boolean | null; via: 'control' | 'label' }> =>
      await this.bidi.callFunction(context, TOGGLE_STATE_SCRIPT, [el]);
    const before = await read();
    if (before.state === null) {
      throw new Error(`${uid} is not a checkbox, radio, switch, or a label for one`);
    }
    if (before.state === checked) {
      return { before: before.state, after: before.state, via: before.via };
    }
    const node = await this.bidi.callFunctionRaw(context, TOGGLE_TARGET_SCRIPT, [el]);
    const target: Script.SharedReference =
      node?.type === 'node' && node.sharedId ? { sharedId: node.sharedId } : el;
    await this.waitForVisible(context, target, 2000);
    await this.cursor.moveTo(context, target);
    await this.pointerClick(context, target, uid);
    await this.cursor.pulse(context);
    await this.settle(context);
    const after = await read();
    return { before: before.state, after: after.state ?? before.state, via: before.via };
  }

  /**
   * Hover over element by UID
   */
  async hoverByUid(context: BrowsingContext.BrowsingContext, uid: string): Promise<void> {
    const el = await this.resolveUid(context, uid);
    await this.waitForVisible(context, el);
    await this.cursor.moveTo(context, el);
    const { x, y } = await this.hitPoint(context, el, uid);
    await this.sendPointerActions(context, [{ type: 'pointerMove', x, y }]);
  }

  /**
   * Fill input field by UID
   */
  async fillByUid(
    context: BrowsingContext.BrowsingContext,
    uid: string,
    value: string
  ): Promise<FillOutcome> {
    const el = await this.resolveUid(context, uid);
    // Typing into a control that holds no text, or one the page will not let
    // change, would clear its value or do nothing while reporting success.
    const refusal = await this.bidi.callFunction<string | null>(context, FILL_REFUSAL_SCRIPT, [el]);
    if (refusal) {
      throw new Error(`${uid} ${refusal}; nothing was typed.`);
    }
    await this.cursor.moveTo(context, el);
    // Select the old content after focusing and delete it with a key press,
    // instead of assigning the value directly: a page that writes its own value
    // back on focus (such as a controlled React input that re-renders) would
    // otherwise restore it, and the typed text would be appended to it.
    const hasContent = await this.bidi.callFunction<boolean>(
      context,
      `
      (el) => {
        el.focus();
        if (el.nodeName === 'INPUT' || el.nodeName === 'TEXTAREA') {
          el.select();
          return el.value !== '';
        }
        if (el.isContentEditable) {
          window.getSelection().selectAllChildren(el);
          return el.textContent !== '';
        }
        return false;
      }
      `,
      [el]
    );
    const actions = hasContent ? comboKeyActions({ modifiers: [], key: Key.BACK_SPACE }) : [];
    actions.push(...textKeyActions(value));
    await this.sendKeyActions(context, actions);
    try {
      return await this.bidi.callFunction<FillOutcome>(context, FILL_READBACK_SCRIPT, [el]);
    } catch {
      // The page replaced the field while it was typed into
      return { value: null, secret: false };
    }
  }

  /**
   * Drag & drop by UIDs
   * Uses JS events fallback for better compatibility
   */
  async dragByUidToUid(
    context: BrowsingContext.BrowsingContext,
    fromUid: string,
    toUid: string
  ): Promise<void> {
    const [sourceElement, targetElement] = await Promise.all([
      this.resolveUid(context, fromUid),
      this.resolveUid(context, toUid),
    ]);
    // Use JS drag events fallback for compatibility (Actions DnD not used)
    await this.bidi.callFunction(
      context,
      `
      (src, tgt) => {
        function dispatch(type, target, dt) {
          var evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          return target.dispatchEvent(evt);
        }
        var dt = typeof DataTransfer !== 'undefined' ? new DataTransfer() : undefined;
        dispatch('dragstart', src, dt);
        dispatch('dragenter', tgt, dt);
        dispatch('dragover', tgt, dt);
        dispatch('drop', tgt, dt);
        dispatch('dragend', src, dt);
      }
      `,
      [sourceElement, targetElement]
    );
  }

  /**
   * Fill multiple form fields by UIDs
   */
  async fillFormByUid(
    context: BrowsingContext.BrowsingContext,
    elements: Array<{ uid: string; value: string }>
  ): Promise<FillOutcome[]> {
    const outcomes: FillOutcome[] = [];
    for (const { uid, value } of elements) {
      outcomes.push(await this.fillByUid(context, uid, value));
    }
    return outcomes;
  }

  /**
   * Upload file by UID
   * @param filePath One path, or several newline-separated paths for a multiple input
   */
  async uploadFileByUid(
    context: BrowsingContext.BrowsingContext,
    uid: string,
    filePath: string
  ): Promise<void> {
    const el = await this.resolveUid(context, uid);
    const files = filePath.split('\n').filter((path) => path !== '');
    await this.bidi.sendCommand('input.setFiles', { context, element: el, files });
  }

  /**
   * Press a single key, optionally with modifiers.
   * @param key Key name or combination, such as "Escape", "Enter" or "ctrl+shift+t"
   * @param uid Element UID to focus first. Defaults to the focused element.
   */
  async pressKey(
    context: BrowsingContext.BrowsingContext,
    key: string,
    uid?: string
  ): Promise<void> {
    if (uid) {
      // If a uid was provided, focus the element first so that actions will be
      // applied to it.
      await this.focusByUid(context, uid);
    }
    await this.sendKeyActions(context, comboKeyActions(parseKeyCombo(key)));
  }

  /**
   * Type text key by key, optionally followed by a single key press.
   * @param text Text to type
   * @param options.uid Element UID to focus first. Defaults to the focused element.
   * @param options.submitKey Key to press after the text, such as "Enter" or "Tab"
   */
  async typeText(
    context: BrowsingContext.BrowsingContext,
    text: string,
    options: { uid?: string | undefined; submitKey?: string | undefined } = {}
  ): Promise<void> {
    // Parsed up front so that an invalid key fails before anything is typed.
    const submit = options.submitKey === undefined ? undefined : parseKeyCombo(options.submitKey);

    if (options.uid) {
      await this.focusByUid(context, options.uid);
    }

    // One sequence, so that the text and the key land on the same element.
    const actions = textKeyActions(text);
    if (submit) {
      actions.push(...comboKeyActions(submit));
    }
    await this.sendKeyActions(context, actions);
  }

  /**
   * Focus the element for the provided uid. Throws if the element cannot be
   * focused.
   */
  private async focusByUid(context: BrowsingContext.BrowsingContext, uid: string): Promise<void> {
    const el = await this.resolveUid(context, uid);
    await this.waitForVisible(context, el, 5000);
    const focused = await this.bidi.callFunction(
      context,
      '(el) => { el.focus(); return el.getRootNode().activeElement === el; }',
      [el]
    );
    if (!focused) {
      throw new Error(
        `pressKey: uid ${uid} cannot receive keyboard focus. Target a focusable element, or omit uid to send the key to the currently focused element.`
      );
    }
  }

  // ============================================================================
  // Screenshot
  // ============================================================================

  /**
   * Take screenshot of the entire page
   * @param fullPage Capture the whole document via the Firefox-only full screenshot endpoint
   * @returns PNG as base64 string
   */
  async takeScreenshotPage(
    context: BrowsingContext.BrowsingContext,
    fullPage = false
  ): Promise<string> {
    const result = await this.bidi.sendCommand('browsingContext.captureScreenshot', {
      context,
      format: { type: 'png' },
      origin: fullPage ? 'document' : 'viewport',
    });
    return result.data;
  }

  /** @returns PDF as base64 string */
  async printPage(
    context: BrowsingContext.BrowsingContext,
    options: { landscape?: boolean; background?: boolean } = {}
  ): Promise<string> {
    const result = await this.bidi.sendCommand('browsingContext.print', {
      context,
      orientation: options.landscape ? 'landscape' : 'portrait',
      background: options.background === true,
    });
    return result.data;
  }

  /**
   * Shrink a PNG to at most maxWidth pixels wide. There is no image library
   * in the process, so the page does the resampling on a canvas: a Blob
   * never taints it, and the page's own origin is irrelevant. Falls back to
   * the original on any failure.
   */
  async scaleScreenshot(
    context: BrowsingContext.BrowsingContext,
    base64Png: string,
    maxWidth?: number
  ): Promise<string> {
    if (!maxWidth || !(maxWidth > 0)) {
      return base64Png;
    }
    try {
      const out = await this.bidi.callFunction<string | null>(context, SCALE_SCRIPT, [
        { type: 'string', value: base64Png },
        { type: 'number', value: Math.floor(maxWidth) },
      ]);
      return out || base64Png;
    } catch {
      return base64Png;
    }
  }

  /**
   * Take screenshot of element by UID
   * Scrolls element into view, then captures it
   * @param uid Element UID from snapshot
   * @returns PNG as base64 string
   */
  async takeScreenshotByUid(
    context: BrowsingContext.BrowsingContext,
    uid: string
  ): Promise<string> {
    const el = await this.resolveUid(context, uid);
    await this.waitForVisible(context, el);
    await this.scrollAndGetInViewCenterPoint(context, el);

    // Take screenshot of element (WebDriver BiDi automatically crops to element bounds)
    const result = await this.bidi.sendCommand('browsingContext.captureScreenshot', {
      context,
      format: { type: 'png' },
      clip: { type: 'element', element: el },
    });
    return result.data;
  }
}
