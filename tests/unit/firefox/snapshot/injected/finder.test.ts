// @vitest-environment jsdom

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import {
  clearUidRegistry,
  createSnapshot,
  findElements,
  resolveUid,
} from '@/firefox/snapshot/injected/snapshot.injected.js';

beforeAll(() => {
  if (typeof CSS === 'undefined') {
    (globalThis as any).CSS = {};
  }
  if (!CSS.escape) {
    CSS.escape = (value: string) => value.replace(/([^\w-])/g, '\\$1');
  }

  // jsdom getComputedStyle returns '' for opacity (browsers return '1')
  const origGCS = window.getComputedStyle;
  vi.spyOn(window, 'getComputedStyle').mockImplementation(
    (elt: Element, pseudoElt?: string | null) => {
      const style = origGCS.call(window, elt, pseudoElt);
      return new Proxy(style, {
        get(target: CSSStyleDeclaration, prop: string | symbol) {
          if (prop === 'opacity') {
            return target.opacity === '' ? '1' : target.opacity;
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
  );

  // jsdom does no layout: give every element a box unless it opts out with data-collapsed,
  // and place data-offscreen elements below the viewport.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const collapsed = this.hasAttribute('data-collapsed');
    const top = this.hasAttribute('data-offscreen') ? window.innerHeight + 100 : 10;
    const size = collapsed ? 0 : this.hasAttribute('data-clipped') ? 1 : 20;
    return {
      x: 10,
      y: top,
      top,
      left: 10,
      width: size,
      height: size,
      right: 10 + size,
      bottom: top + size,
      toJSON() {},
    } as DOMRect;
  });
});

describe('snapshot.injected - findElements', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    clearUidRegistry();
  });

  describe('matching', () => {
    it('matches on visible text, case-insensitively', () => {
      document.body.innerHTML = '<button>Sign In</button><button>Cancel</button>';

      const result = findElements(1, { text: 'sign in' });

      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]).toMatchObject({ tag: 'button', role: 'button', name: 'Sign In' });
      expect(result.total).toBe(1);
    });

    it('matches on the accessible name', () => {
      document.body.innerHTML =
        '<input placeholder="Search the site" /><button aria-label="Close dialog">x</button>';

      const byPlaceholder = findElements(1, { text: 'search the' });
      const byAriaLabel = findElements(byPlaceholder.nextElementId, { text: 'close dialog' });

      expect(byPlaceholder.matches.map((m) => m.tag)).toEqual(['input']);
      expect(byAriaLabel.matches.map((m) => m.tag)).toEqual(['button']);
    });

    it('returns the innermost element for a text match, not its ancestors', () => {
      document.body.innerHTML =
        '<div id="wrap"><section><p>About <a href="/x">37 stars</a> here</p></section></div>';

      const result = findElements(1, { text: '37 stars' });

      expect(result.matches).toHaveLength(1);
      expect(result.matches[0].tag).toBe('a');
    });

    it('reports the control when the text sits inside a link or button', () => {
      document.body.innerHTML =
        '<a href="/stargazers"><strong>37</strong> <span>stars</span></a>' +
        '<button><span class="icon"></span><span>Save changes</span></button>' +
        '<p><span>plain text</span></p>';

      const link = findElements(1, { text: '37 stars' });
      const button = findElements(link.nextElementId, { text: 'save changes' });
      const plain = findElements(button.nextElementId, { text: 'plain text' });

      expect(link.matches).toHaveLength(1);
      expect(link.matches[0]).toMatchObject({ tag: 'a', role: 'link' });
      expect(link.matches[0].href).toContain('/stargazers');
      expect(button.matches[0].tag).toBe('button');
      expect(plain.matches[0].tag).toBe('span');
    });

    it('requires the whole text with exact', () => {
      document.body.innerHTML = '<a href="/a">Star</a><a href="/b">Starred repositories</a>';

      const loose = findElements(1, { text: 'star' });
      const exact = findElements(loose.nextElementId, { text: 'star', exact: true });

      expect(loose.matches).toHaveLength(2);
      expect(exact.matches).toHaveLength(1);
      expect(exact.matches[0].href).toContain('/a');
    });

    it('matches explicit and implicit roles', () => {
      document.body.innerHTML =
        '<a href="/l">Link</a><a>Anchor without href</a><span role="link">Fake link</span>' +
        '<input type="checkbox" /><input type="text" /><h2>Heading</h2>';

      expect(findElements(1, { role: 'link' }).matches.map((m) => m.tag)).toEqual(['a', 'span']);
      expect(findElements(10, { role: 'checkbox' }).matches).toHaveLength(1);
      expect(findElements(20, { role: 'textbox' }).matches).toHaveLength(1);
      expect(findElements(30, { role: 'heading' }).matches[0].name).toBe('Heading');
    });

    it('matches and reports the name attribute of unlabeled form controls', () => {
      document.body.innerHTML =
        '<input name="company" /><textarea name="message"></textarea><select name="method"></select><input placeholder="Company size" />';

      const byField = findElements(1, { text: 'company' });

      expect(byField.matches.map((m) => m.field ?? m.name)).toEqual(['company', 'Company size']);
      expect(findElements(10, { text: 'message' }).matches[0].field).toBe('message');
      expect(findElements(20, { role: 'combobox' }).matches[0].field).toBe('method');
    });

    it('reads the input type from the property and gives file inputs no role', () => {
      document.body.innerHTML =
        '<input id="a" /><input id="b" type="file" /><input id="c" type="radio" />';
      (document.getElementById('a') as HTMLInputElement).type = 'checkbox';

      expect(findElements(1, { role: 'checkbox' }).matches.map((m) => m.tag)).toEqual(['input']);
      expect(findElements(10, { role: 'textbox' }).matches).toHaveLength(0);
      expect(findElements(20, { selector: '#b' }).matches[0].role).toBeUndefined();
    });

    it('reports checked state for toggles', () => {
      document.body.innerHTML =
        '<input type="checkbox" checked aria-label="Schedule" />' +
        '<button role="radio" aria-checked="false">Phone</button>' +
        '<button>Send</button>';

      const checkbox = findElements(1, { role: 'checkbox' });
      const radio = findElements(checkbox.nextElementId, { role: 'radio' });
      const button = findElements(radio.nextElementId, { text: 'send' });

      expect(checkbox.matches[0].checked).toBe(true);
      expect(radio.matches[0].checked).toBe(false);
      expect(button.matches[0].checked).toBeUndefined();
    });

    it('considers every element a selector matches and combines it with text', () => {
      document.body.innerHTML =
        '<ul><li><a href="/1">Alpha</a></li><li><a href="/2">Beta</a></li><li><a href="/3">Alphabet</a></li></ul>';

      const all = findElements(1, { selector: 'li a' });
      const filtered = findElements(all.nextElementId, { selector: 'li a', text: 'alpha' });

      expect(all.matches).toHaveLength(3);
      expect(filtered.matches.map((m) => m.name)).toEqual(['Alpha', 'Alphabet']);
    });

    it('requires at least one criterion', () => {
      expect(findElements(1, {}).error).toContain('At least one');
      expect(findElements(1, { text: '   ' }).error).toContain('At least one');
    });
  });

  describe('visibility', () => {
    it('skips hidden and zero-size elements by default', () => {
      document.body.innerHTML =
        '<a href="/h" style="display:none">Stars</a>' +
        '<a href="/c" data-collapsed>Stars</a>' +
        '<a href="/v">Stars</a>';

      const result = findElements(1, { text: 'stars' });

      expect(result.matches).toHaveLength(1);
      expect(result.matches[0].href).toContain('/v');
    });

    it('treats aria-hidden subtrees and 1x1 clipped inputs as hidden', () => {
      document.body.innerHTML =
        '<div aria-hidden="true"><input data-clipped type="file" aria-label="Attachments" /></div>' +
        '<input data-clipped aria-label="Preferred" />' +
        '<button role="radio" aria-checked="true" aria-label="Email"></button>';

      const result = findElements(1, { text: 'e' });

      expect(result.matches.map((m) => m.tag)).toEqual(['button']);
    });

    it('includes hidden elements when visibleOnly is false and flags them', () => {
      document.body.innerHTML = '<a href="/h" style="display:none">Stars</a><a href="/v">Stars</a>';

      const result = findElements(1, { text: 'stars', visibleOnly: false });

      expect(result.matches).toHaveLength(2);
      expect(result.matches.map((m) => m.visible)).toEqual([false, true]);
    });

    it('flags elements outside the viewport', () => {
      document.body.innerHTML = '<button data-offscreen>Load more</button>';

      const result = findElements(1, { text: 'load more' });

      expect(result.matches[0]).toMatchObject({ visible: true, inViewport: false });
    });
  });

  describe('limits', () => {
    it('applies limit and reports the total', () => {
      document.body.innerHTML = Array.from(
        { length: 5 },
        (_, i) => `<button>Item ${i}</button>`
      ).join('');

      const result = findElements(1, { text: 'item', limit: 2 });

      expect(result.matches).toHaveLength(2);
      expect(result.total).toBe(5);
    });
  });

  describe('UID registry', () => {
    it('registers matches so their UIDs resolve', () => {
      document.body.innerHTML = '<button>Go</button>';

      const result = findElements(7, { text: 'go' });
      const uid = result.matches[0].uid;

      expect(uid).toBe('e7');
      expect(result.nextElementId).toBe(8);
      expect(resolveUid(uid)).toBe(document.querySelector('button'));
    });

    it('reuses UIDs assigned by an earlier snapshot', () => {
      document.body.innerHTML = '<button>Go</button>';

      const snapshot = createSnapshot(1);
      const result = findElements(snapshot.nextElementId, { text: 'go' });
      const button = document.querySelector('button')!;

      expect(resolveUid(result.matches[0].uid)).toBe(button);
      expect(result.nextElementId).toBe(snapshot.nextElementId);
    });

    it('does not mint UIDs for matches beyond the limit', () => {
      document.body.innerHTML = '<button>A</button><button>A</button><button>A</button>';

      const result = findElements(1, { text: 'a', limit: 1 });

      expect(result.nextElementId).toBe(2);
    });
  });

  // Last on purpose: after a selector parse error, jsdom's selector engine (nwsapi) returns empty
  // results for later queries in the same document.
  describe('invalid selector', () => {
    it('reports an invalid selector', () => {
      const result = findElements(1, { selector: 'li[' });

      expect(result.error).toContain('Invalid selector');
      expect(result.matches).toHaveLength(0);
    });
  });
});
