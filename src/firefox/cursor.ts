/**
 * A visible cursor for UID actions.
 *
 * The harness drives the page through WebDriver BiDi, which moves nothing the
 * person watching can see. This injects a small pointer overlay that glides
 * to each target before the action and pulses when it lands, so a session
 * can be followed on screen. It is a page overlay, not an extension: it is
 * recreated on demand after every navigation, ignores pointer events, and
 * changes nothing the page can observe.
 *
 * FIREFOX_MCP_CURSOR=0 turns it off, which also removes the glide delay.
 */

import type { BrowsingContext, Script } from 'webdriver-bidi-protocol';
import type { BiDiFacade } from './bidi.js';

export const GLIDE_MS = 320;

export function cursorEnabled(): boolean {
  const v = process.env.FIREFOX_MCP_CURSOR;
  return v !== '0' && v !== 'false' && v !== 'off';
}

/**
 * Page-side function: ensure the overlay exists, then run the requested op.
 * Called as (op, element | null, glideMs).
 *   op = "move"  glide to the element's centre (scrolls it into view first)
 *   op = "pulse" ring animation at the current position (a click landed)
 *   op = "shake" a short sideways shake (the click changed nothing)
 *   op = "hide"  fade out
 *
 * The last position is kept in sessionStorage so the pointer picks up where
 * it was after a same-origin navigation instead of jumping from the centre.
 */
const CURSOR_SCRIPT = `
(op, el, glideMs) => {
  const ID = '__firefox_mcp_cursor'; // keep in sync with HARNESS_CURSOR_ID in snapshot/injected/treeWalker.ts
  const KEY = ID + '_pos';
  let root = document.getElementById(ID);
  if (!root) {
    let start = [innerWidth / 2, innerHeight / 2];
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (Array.isArray(saved) && saved.length === 2) start = saved;
    } catch (e) {}
    root = document.createElement('div');
    root.id = ID;
    root.setAttribute('aria-hidden', 'true');
    root.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;' +
      'transform:translate(' + start[0] + 'px,' + start[1] + 'px);opacity:0;' +
      'transition:transform ' + glideMs + 'ms cubic-bezier(.2,.7,.2,1),opacity 200ms ease';
    root.innerHTML =
      '<div data-ring style="position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:50%;' +
      'border:2px solid #d97757;opacity:0"></div>' +
      '<svg width="22" height="30" viewBox="0 0 22 30" style="position:absolute;left:-2px;top:-2px;' +
      'filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))"><path d="M2 2 L2 24 L8 18 L12 28 L16 26 L12 17 L20 17 Z" ' +
      'fill="#d97757" stroke="#1f1d2e" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    (document.body || document.documentElement).appendChild(root);
  }
  const ring = root.querySelector('[data-ring]');
  if (op === 'move' && el) {
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth, r.left + r.width / 2));
    const y = Math.max(0, Math.min(innerHeight, r.top + r.height / 2));
    root.style.opacity = '1';
    root.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    try { sessionStorage.setItem(KEY, JSON.stringify([x, y])); } catch (e) {}
  } else if (op === 'pulse') {
    ring.animate(
      [{ opacity: 0.9, transform: 'scale(.4)' }, { opacity: 0, transform: 'scale(1.6)' }],
      { duration: 450, easing: 'ease-out' }
    );
  } else if (op === 'shake') {
    const svg = root.querySelector('svg');
    svg.animate(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-6px)' }, { transform: 'translateX(6px)' },
       { transform: 'translateX(-4px)' }, { transform: 'translateX(4px)' }, { transform: 'translateX(0)' }],
      { duration: 380, easing: 'ease-in-out' }
    );
    ring.animate([{ opacity: 0.6, borderColor: '#908caa' }, { opacity: 0 }], { duration: 380 });
  } else if (op === 'hide') {
    root.style.opacity = '0';
  }
  return true;
}
`;

export class Cursor {
  constructor(private bidi: BiDiFacade) {}

  private async run(
    context: BrowsingContext.BrowsingContext,
    op: 'move' | 'pulse' | 'shake' | 'hide',
    el: Script.SharedReference | null = null
  ): Promise<void> {
    await this.bidi.callFunction(context, CURSOR_SCRIPT, [
      { type: 'string', value: op },
      el ?? { type: 'null' },
      { type: 'number', value: GLIDE_MS },
    ]);
  }

  /** Glide to the element and wait for the motion to finish. Never throws. */
  async moveTo(
    context: BrowsingContext.BrowsingContext,
    el: Script.SharedReference
  ): Promise<void> {
    if (!cursorEnabled()) {
      return;
    }
    try {
      await this.run(context, 'move', el);
      await new Promise((r) => setTimeout(r, GLIDE_MS + 30));
    } catch {
      // A page that refuses scripts (about:blank between navigations) just gets no cursor.
    }
  }

  /** Sideways shake: the action landed but nothing changed. Never throws. */
  async shake(context: BrowsingContext.BrowsingContext): Promise<void> {
    if (!cursorEnabled()) {
      return;
    }
    try {
      await this.run(context, 'shake');
    } catch {
      // ignore
    }
  }

  /** Ring pulse at the current position. Never throws. */
  async pulse(context: BrowsingContext.BrowsingContext): Promise<void> {
    if (!cursorEnabled()) {
      return;
    }
    try {
      await this.run(context, 'pulse');
    } catch {
      // ignore
    }
  }
}
