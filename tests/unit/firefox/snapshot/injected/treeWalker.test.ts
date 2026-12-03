// @vitest-environment jsdom

import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { walkTree } from '@/firefox/snapshot/injected/treeWalker.js';
import {
  clearRegistry,
  lookupElement,
  registerUids,
} from '@/firefox/snapshot/injected/uidRegistry.js';
import type { SnapshotNode } from '@/firefox/snapshot/types.js';

beforeAll(() => {
  // jsdom doesn't implement CSS.escape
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
});

function collectUids(node: SnapshotNode): string[] {
  return [node.uid, ...node.children.flatMap(collectUids)];
}

describe('treeWalker', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    // The registry lives on the window, which jsdom keeps between tests
    clearRegistry();
  });

  describe('basic walkTree', () => {
    it('returns tree rooted at body with uids starting at the given element id', () => {
      const btn = document.createElement('button');
      btn.textContent = 'Click';
      document.body.appendChild(btn);

      const result = walkTree(document.body, 42);
      expect(result.tree).not.toBeNull();
      expect(result.tree!.tag).toBe('body');
      expect(collectUids(result.tree!).sort()).toEqual(['e42', 'e43']);
      expect(result.nodeCount).toBe(2);
    });

    it('returns the advanced element id counter', () => {
      document.body.innerHTML = '<button>A</button>';

      const result = walkTree(document.body, 7);
      expect(result.nextElementId).toBe(7 + result.nodeCount);
    });

    it('counts every included node', () => {
      const btn = document.createElement('button');
      btn.textContent = 'OK';
      document.body.appendChild(btn);

      const result = walkTree(document.body, 1);
      // button + body = at least 2
      expect(result.nodeCount).toBeGreaterThanOrEqual(2);
    });

    it('includes the root element even when it is not relevant on its own', () => {
      document.body.innerHTML = '<aside><button>OK</button></aside>';

      const result = walkTree(document.querySelector('aside')!, 1);
      expect(result.tree).not.toBeNull();
      expect(result.tree!.tag).toBe('aside');
      expect(result.tree!.children.map((c) => c.tag)).toEqual(['button']);
      expect(result.nodeCount).toBe(2);
    });

    it('records the id attribute on nodes', () => {
      document.body.innerHTML = '<button id="submitBtn">OK</button>';

      const result = walkTree(document.body, 1);
      const btn = result.tree!.children.find((c) => c.tag === 'button');
      expect(btn!.id).toBe('submitBtn');
      expect(result.tree!.id).toBeUndefined();
    });

    it('returns truncated=false for small trees', () => {
      document.body.innerHTML = '<button>A</button>';
      const result = walkTree(document.body, 1);
      expect(result.truncated).toBe(false);
    });
  });

  describe('bubble-up pattern', () => {
    // Use <aside> as irrelevant wrapper: not in INTERACTIVE_TAGS, SEMANTIC_TAGS, or CONTAINER_TAGS
    it('bubbles relevant child through irrelevant parent', () => {
      document.body.innerHTML = '<aside><button>OK</button></aside>';

      const result = walkTree(document.body, 1);
      expect(result.tree).not.toBeNull();
      // Button should bubble up through irrelevant <aside> to body
      const hasButton = result.tree!.children.some((c) => c.tag === 'button');
      expect(hasButton).toBe(true);
    });

    it('bubbles deeply nested relevant child up', () => {
      document.body.innerHTML =
        '<aside><aside><aside><button>Deep</button></aside></aside></aside>';

      const result = walkTree(document.body, 1);
      expect(result.tree).not.toBeNull();
      const findButton = (node: any): boolean => {
        if (node.tag === 'button') {
          return true;
        }
        return node.children?.some((c: any) => findButton(c)) ?? false;
      };
      expect(findButton(result.tree)).toBe(true);
    });

    it('relevant parent keeps its structure', () => {
      // <nav> is semantic → always relevant
      document.body.innerHTML = '<nav><button>Menu</button></nav>';

      const result = walkTree(document.body, 1);
      expect(result.tree).not.toBeNull();
      const nav = result.tree!.children.find((c) => c.tag === 'nav');
      expect(nav).toBeDefined();
      const btn = nav!.children.find((c) => c.tag === 'button');
      expect(btn).toBeDefined();
    });
  });

  describe('includeAll mode', () => {
    it('includes all visible elements', () => {
      document.body.innerHTML = '<div><span>text</span></div>';

      const standard = walkTree(document.body, 1, { includeAll: false });
      const includeAll = walkTree(document.body, standard.nextElementId, { includeAll: true });

      // includeAll should have more or equal nodes
      expect(includeAll.nodeCount).toBeGreaterThanOrEqual(standard.nodeCount);
    });

    it('still hides display:none elements', () => {
      document.body.innerHTML = '<div style="display:none"><span>hidden</span></div>';

      const result = walkTree(document.body, 1, { includeAll: true });
      expect(result.tree!.children.length).toBe(0);
    });

    it('always includes root element', () => {
      document.body.innerHTML = '';
      const result = walkTree(document.body, 1, { includeAll: true });
      expect(result.tree).not.toBeNull();
      expect(result.tree!.tag).toBe('body');
    });
  });

  describe('limits', () => {
    it('sets truncated=true when MAX_DEPTH (32) snapshot levels are exceeded', () => {
      // 34 nested semantic (relevant) nodes
      document.body.innerHTML = '<nav>'.repeat(34) + '<button>deep</button>' + '</nav>'.repeat(34);

      const result = walkTree(document.body, 1);
      expect(result.truncated).toBe(true);
    });

    it('does not count wrappers left out of the snapshot towards the depth', () => {
      // 40 plain divs deep, as framework markup nests, around one button
      document.body.innerHTML = '<div>'.repeat(40) + '<button>deep</button>' + '</div>'.repeat(40);

      const result = walkTree(document.body, 1);
      expect(result.truncated).toBe(false);
      expect(JSON.stringify(result.tree)).toContain('"name":"deep"');
    });

    it('sets truncated=true when MAX_NODES (5000) is exceeded', () => {
      // Use groups of 100 to avoid O(n²) sibling counting in selector generation
      let html = '';
      for (let g = 0; g < 51; g++) {
        html += '<nav>';
        for (let i = 0; i < 100; i++) {
          html += `<button>b${g * 100 + i}</button>`;
        }
        html += '</nav>';
      }
      document.body.innerHTML = html;

      const result = walkTree(document.body, 1);
      expect(result.truncated).toBe(true);
      // Should cap around 5000 nodes (body + navs + buttons)
      expect(result.nodeCount).toBeLessThan(5100);
    }, 60000);

    it('still enforces MAX_NODES when uids are reused', () => {
      let html = '';
      for (let g = 0; g < 51; g++) {
        html += '<nav>';
        for (let i = 0; i < 100; i++) {
          html += `<button>b${g * 100 + i}</button>`;
        }
        html += '</nav>';
      }
      document.body.innerHTML = html;

      const first = walkTree(document.body, 1);
      registerUids(first.newUids, first.nextElementId);
      const second = walkTree(document.body, first.nextElementId);

      expect(second.truncated).toBe(true);
      expect(second.nodeCount).toBeLessThan(5100);
    }, 60000);
  });

  describe('form controls', () => {
    it('records label name, input type, checked, disabled, and masks passwords', () => {
      document.body.innerHTML =
        '<form>' +
        '<input type="checkbox" id="c" checked /><label for="c">Remember me</label>' +
        '<label>Password <input type="password" value="hunter2" /></label>' +
        '<input type="text" value="Readonly" disabled />' +
        '<select><option value="1">One</option><option value="2" selected>Two</option></select>' +
        '</form>';

      const nodes = flatten(walkTree(document.body, 1).tree!);
      const box = nodes.find((n) => n.type === 'checkbox')!;
      const pw = nodes.find((n) => n.type === 'password')!;
      const text = nodes.find((n) => n.tag === 'input' && n.disabled)!;
      const select = nodes.find((n) => n.tag === 'select')!;

      expect(box).toMatchObject({ name: 'Remember me', checked: true });
      expect(box.value).toBeUndefined();
      expect(pw).toMatchObject({ name: 'Password', value: '*******' });
      expect(text.type).toBeUndefined();
      expect(text.computed?.focusable).toBe(false);
      expect(select.value).toBe('Two');
    });
  });

  describe('shadow roots', () => {
    it('walks an open shadow root before the light children', () => {
      document.body.innerHTML = '<x-card><span id="light">Light text</span></x-card>';
      const host = document.querySelector('x-card')!;
      host.attachShadow({ mode: 'open' }).innerHTML = '<button>Inside</button><slot></slot>';

      const nodes = flatten(walkTree(document.body, 1).tree!);
      const names = nodes.map((n) => n.name ?? n.text).filter(Boolean);

      expect(names).toEqual(['Inside', 'Light text']);
    });

    it('hides a shadow element whose host is hidden', () => {
      document.body.innerHTML = '<div style="display:none"><x-card></x-card></div>';
      document.querySelector('x-card')!.attachShadow({ mode: 'open' }).innerHTML =
        '<button>Inside</button>';

      const nodes = flatten(walkTree(document.body, 1).tree!);

      expect(nodes.some((n) => n.tag === 'button')).toBe(false);
    });
  });

  describe('uid stability', () => {
    it('reuses uids assigned by a previous walk', () => {
      document.body.innerHTML = '<button>A</button><button>B</button>';

      const first = walkTree(document.body, 0);
      registerUids(first.newUids, first.nextElementId);
      const second = walkTree(document.body, first.nextElementId);

      const childUids = (result: typeof first) => result.tree!.children.map((c) => c.uid);
      expect(second.tree!.uid).toBe(first.tree!.uid);
      expect(childUids(second)).toEqual(childUids(first));
      expect(second.nodeCount).toBe(first.nodeCount);
      expect(second.nextElementId).toBe(first.nextElementId);
      expect(second.newUids.size).toBe(0);
    });

    it('assigns fresh uids to elements added after the first walk', () => {
      document.body.innerHTML = '<button>A</button>';

      const first = walkTree(document.body, 0);
      registerUids(first.newUids, first.nextElementId);
      const firstUids = first.tree!.children.map((c) => c.uid);

      document.body.insertAdjacentHTML('beforeend', '<button>B</button>');
      const second = walkTree(document.body, first.nextElementId);
      const secondUids = second.tree!.children.map((c) => c.uid);

      expect(secondUids[0]).toBe(firstUids[0]);
      expect(secondUids[1]).toBe(`e${first.nextElementId}`);
      expect([...second.newUids.keys()]).toEqual([`e${first.nextElementId}`]);
    });

    it('assigns fresh uids after the registry is cleared', () => {
      document.body.innerHTML = '<button>A</button>';

      const first = walkTree(document.body, 0);
      registerUids(first.newUids, first.nextElementId);
      clearRegistry();
      const second = walkTree(document.body, first.nextElementId);

      const firstUids = new Set(collectUids(first.tree!));
      expect(collectUids(second.tree!).some((uid) => firstUids.has(uid))).toBe(false);
    });

    it('returns the walked elements keyed by uid without touching the registry', () => {
      document.body.innerHTML = '<button id="go">A</button>';

      const result = walkTree(document.body, 1);
      const btn = result.tree!.children.find((c) => c.tag === 'button');

      expect(result.newUids.get(btn!.uid)).toBe(document.getElementById('go'));
      expect(lookupElement(btn!.uid)).toBeNull();

      registerUids(result.newUids, result.nextElementId);
      expect(lookupElement(btn!.uid)).toBe(document.getElementById('go'));
    });

    it('does not resolve uids of elements removed from the DOM', () => {
      document.body.innerHTML = '<button id="go">A</button>';

      const result = walkTree(document.body, 1);
      registerUids(result.newUids, result.nextElementId);
      const btn = result.tree!.children.find((c) => c.tag === 'button');
      document.getElementById('go')!.remove();

      expect(lookupElement(btn!.uid)).toBeNull();
    });
  });

  describe('shadow DOM', () => {
    function walkedIds(): string[] {
      const ids: string[] = [];
      const visit = (node: SnapshotNode) => {
        if (node.id) {
          ids.push(node.id);
        }
        node.children.forEach(visit);
      };
      visit(walkTree(document.body, 1, { includeAll: true }).tree!);
      return ids;
    }

    function attachCard(host: Element): void {
      host.attachShadow({ mode: 'open' }).innerHTML =
        '<nav id="bar"><slot name="action"><button id="fallback">Fallback</button></slot></nav>';
    }

    it('walks slotted elements at their slot', () => {
      document.body.innerHTML = '<aside><button id="slotted" slot="action">Go</button></aside>';
      attachCard(document.querySelector('aside')!);

      const tree = walkTree(document.body, 1).tree!;
      const bar = tree.children.find((c) => c.id === 'bar');
      expect(bar!.children.map((c) => c.id)).toEqual(['slotted']);
    });

    it('skips light children that are not assigned to a slot', () => {
      document.body.innerHTML = '<aside><button id="stray" slot="nowhere">Go</button></aside>';
      attachCard(document.querySelector('aside')!);

      expect(walkedIds()).not.toContain('stray');
    });

    it('walks fallback content only when nothing is assigned to the slot', () => {
      document.body.innerHTML = '<aside><button slot="action">Go</button></aside>';
      attachCard(document.querySelector('aside')!);
      expect(walkedIds()).not.toContain('fallback');

      document.querySelector('aside')!.innerHTML = '';
      expect(walkedIds()).toContain('fallback');
    });
  });

  describe('iframes', () => {
    it('marks cross-origin iframe with crossOrigin flag', () => {
      const iframe = document.createElement('iframe');
      iframe.src = 'https://example.com';
      // Simulate cross-origin: contentDocument inaccessible
      Object.defineProperty(iframe, 'contentDocument', { get: () => null, configurable: true });
      Object.defineProperty(iframe, 'contentWindow', { get: () => null, configurable: true });
      document.body.appendChild(iframe);

      const result = walkTree(document.body, 1, { includeIframes: true });
      const findIframe = (node: any): any => {
        if (node.tag === 'iframe') {
          return node;
        }
        for (const c of node.children || []) {
          const found = findIframe(c);
          if (found) {
            return found;
          }
        }
        return null;
      };
      const iframeNode = findIframe(result.tree);
      expect(iframeNode).not.toBeNull();
      expect(iframeNode.crossOrigin).toBe(true);
      expect(iframeNode.isIframe).toBe(true);
    });

    it('does not set crossOrigin when includeIframes is false', () => {
      const iframe = document.createElement('iframe');
      iframe.src = 'https://example.com';
      Object.defineProperty(iframe, 'contentDocument', { get: () => null, configurable: true });
      Object.defineProperty(iframe, 'contentWindow', { get: () => null, configurable: true });
      document.body.appendChild(iframe);

      const result = walkTree(document.body, 1, { includeIframes: false });
      const findIframe = (node: any): any => {
        if (node.tag === 'iframe') {
          return node;
        }
        for (const c of node.children || []) {
          const found = findIframe(c);
          if (found) {
            return found;
          }
        }
        return null;
      };
      const iframeNode = findIframe(result.tree);
      // iframe is still an interactive tag so it appears in tree
      // but without includeIframes, crossOrigin/isIframe are not set
      if (iframeNode) {
        expect(iframeNode.crossOrigin).toBeUndefined();
      }
    });
  });
});

function flatten(node: SnapshotNode): SnapshotNode[] {
  return [node, ...node.children.flatMap(flatten)];
}
