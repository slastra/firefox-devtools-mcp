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
  // data-rect="x,y,w,h" pins an explicit box (for clipping tests).
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const explicit = this.getAttribute('data-rect');
    if (explicit) {
      const [x, y, w, h] = explicit.split(',').map(Number) as [number, number, number, number];
      return {
        x,
        y,
        top: y,
        left: x,
        width: w,
        height: h,
        right: x + w,
        bottom: y + h,
        toJSON() {},
      } as DOMRect;
    }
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

    it('reports a styled label as carrying its hidden control state', () => {
      document.body.innerHTML =
        '<label><input type="checkbox" name="ipv4" checked data-clipped /><span>IPv4</span></label>' +
        '<input type="checkbox" id="v6" name="ipv6" data-clipped /><label for="v6">IPv6</label>' +
        '<label>Plain text</label>';

      const v4 = findElements(1, { text: 'ipv4', exact: true });
      const v6 = findElements(v4.nextElementId, { text: 'ipv6', exact: true });
      const plain = findElements(v6.nextElementId, { text: 'plain text' });

      expect(v4.matches[0]).toMatchObject({ tag: 'label', checked: true, field: 'ipv4' });
      expect(v6.matches[0]).toMatchObject({ tag: 'label', checked: false, field: 'ipv6' });
      expect(plain.matches[0].checked).toBeUndefined();
    });

    it('names form controls by their labels, wrapping or for=, and aria-labelledby', () => {
      document.body.innerHTML =
        '<label>Text input <input name="t" /></label>' +
        '<label>Dropdown <select name="s"><option>One</option><option>Two</option></select></label>' +
        '<input type="checkbox" id="c" name="c" /><label for="c">Remember me</label>' +
        '<span id="h">Billing</span><span id="z">ZIP</span><input aria-labelledby="h z" />';

      const text = findElements(1, { text: 'text input' });
      const select = findElements(text.nextElementId, { role: 'combobox' });
      const box = findElements(select.nextElementId, { text: 'remember me' });
      const zip = findElements(box.nextElementId, { text: 'billing zip' });

      expect(text.matches).toHaveLength(1);
      expect(text.matches[0]).toMatchObject({ tag: 'input', name: 'Text input' });
      expect(select.matches[0]).toMatchObject({ name: 'Dropdown', value: 'One' });
      // The control matched, so the label beside it is left out.
      expect(box.matches).toHaveLength(1);
      expect(box.matches[0]).toMatchObject({
        tag: 'input',
        name: 'Remember me',
        type: 'checkbox',
        checked: false,
      });
      expect(zip.matches[0].tag).toBe('input');
    });

    it('does not name a checkbox by its "on" value and never echoes a password', () => {
      document.body.innerHTML =
        '<input type="checkbox" name="agree" />' +
        '<input type="password" name="pw" value="hunter2" />' +
        '<fieldset disabled><button>Pay</button></fieldset>';

      const box = findElements(1, { role: 'checkbox' });
      const pw = findElements(box.nextElementId, { selector: '[name=pw]' });
      const onText = findElements(pw.nextElementId, { text: 'on', exact: true });
      const hunter = findElements(onText.nextElementId, { text: 'hunter2' });
      const pay = findElements(hunter.nextElementId, { text: 'pay' });

      expect(box.matches[0].name).toBeUndefined();
      expect(onText.matches).toHaveLength(0);
      expect(hunter.matches).toHaveLength(0);
      expect(pw.matches[0]).toMatchObject({ type: 'password', value: '*******' });
      expect(pay.matches[0].disabled).toBe(true);
    });

    it('looks inside open shadow roots, by text and by selector', () => {
      document.body.innerHTML =
        '<p>Before</p><x-card></x-card><div aria-hidden="true"><x-card></x-card></div>';
      for (const host of Array.from(document.querySelectorAll('x-card'))) {
        host.attachShadow({ mode: 'open' }).innerHTML =
          '<label>Shadow name <input name="sn" /></label><button>Shadow go</button>';
      }

      const byText = findElements(1, { text: 'shadow' });
      const bySelector = findElements(byText.nextElementId, { selector: 'button' });
      const hidden = findElements(bySelector.nextElementId, {
        selector: 'button',
        visibleOnly: false,
      });

      expect(byText.matches.map((m) => [m.tag, m.name])).toEqual([
        ['input', 'Shadow name'],
        ['button', 'Shadow go'],
      ]);
      expect(bySelector.matches).toHaveLength(1);
      // The second card sits under aria-hidden, which reaches into its shadow tree.
      expect(hidden.matches.map((m) => m.visible)).toEqual([true, false]);
      expect(resolveUid(byText.matches[1].uid)?.textContent).toBe('Shadow go');
    });

    it('names icon-only controls from the svg title, aria-label, or sprite id', () => {
      document.body.innerHTML =
        '<span class="act"><svg><use href="#icon-edit"></use></svg></span>' +
        '<span class="act"><svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="/sprite.svg#delete_forever"></use></svg></span>' +
        '<button><svg><title>Close dialog</title></svg></button>' +
        '<button><svg aria-label="Refresh"></svg></button>';

      const edit = findElements(1, { text: 'edit' });
      const del = findElements(edit.nextElementId, { text: 'delete forever' });
      const all = findElements(del.nextElementId, { selector: '.act, button' });

      expect(edit.matches.map((m) => m.name)).toEqual(['edit']);
      expect(del.matches.map((m) => m.name)).toEqual(['delete forever']);
      expect(all.matches.map((m) => m.name)).toEqual([
        'edit',
        'delete forever',
        'Close dialog',
        'Refresh',
      ]);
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

    it('treats an element outside an overflow-hidden ancestor as hidden, and outside a scrolling one as offscreen', () => {
      document.body.innerHTML =
        '<div style="overflow: hidden" data-rect="0,0,100,100"><button data-rect="10,300,20,20">Clipped</button></div>' +
        '<div style="overflow: auto" data-rect="0,0,100,100"><button data-rect="10,300,20,20">Scrollable</button></div>' +
        '<div style="overflow: hidden" data-rect="0,0,100,100"><button data-rect="10,10,20,20">Inside</button></div>';

      const all = findElements(1, { role: 'button', visibleOnly: false });

      expect(all.matches.map((m) => `${m.name}:${m.visible}:${m.inViewport}`)).toEqual([
        'Clipped:false:false',
        'Scrollable:true:false',
        'Inside:true:true',
      ]);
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

    it('does not reuse UIDs when overlapping calls are handed the same counter', () => {
      document.body.innerHTML = '<h2>Old Hearts</h2><input placeholder="Search">';

      // Two tool calls in flight together both start from the host's counter before either reports back
      const heading = findElements(0, { text: 'old hearts' });
      const input = findElements(0, { role: 'textbox' });

      expect(heading.matches[0].uid).toBe('e0');
      expect(input.matches[0].uid).toBe('e1');
      expect(resolveUid('e0')).toBe(document.querySelector('h2'));
      expect(resolveUid('e1')).toBe(document.querySelector('input'));
    });

    it('does not reuse UIDs when a snapshot overlaps a find', () => {
      document.body.innerHTML = '<button>Go</button><a href="#">Next</a>';

      const found = findElements(0, { text: 'go' });
      const snapshot = createSnapshot(0);
      const button = document.querySelector('button')!;

      expect(resolveUid(found.matches[0].uid)).toBe(button);
      expect(snapshot.nextElementId).toBeGreaterThan(found.nextElementId);
      for (let id = found.nextElementId; id < snapshot.nextElementId; id++) {
        expect(resolveUid(`e${id}`)).not.toBe(button);
      }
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
