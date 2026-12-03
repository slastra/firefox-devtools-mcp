/**
 * Integration tests for set_checked_by_uid, the click outcome, the cursor overlay
 * and screenshot scaling, against a real headless Firefox.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createTestFirefox,
  closeFirefox,
  waitForPageLoad,
  fixtureUrl,
} from '../helpers/firefox.js';
import type { FirefoxClient } from '@/firefox/index.js';

describe('Toggles, click outcome, cursor, scaling', () => {
  let firefox: FirefoxClient;

  beforeAll(async () => {
    firefox = await createTestFirefox();
    await firefox.navigate(fixtureUrl('toggles.html'));
    await waitForPageLoad();
  }, 30000);

  afterAll(async () => {
    await closeFirefox(firefox);
  });

  async function uidOf(text: string, extra: Record<string, unknown> = {}): Promise<string> {
    const r = await firefox.findElements({ text, exact: true, ...extra });
    expect(r.matches.length, `match for ${text}`).toBeGreaterThan(0);
    return r.matches[0].uid;
  }

  it('find_elements reports a styled label with its hidden control state and names an icon', async () => {
    const v4 = await firefox.findElements({ text: 'IPv4', exact: true });
    expect(v4.matches[0]).toMatchObject({ tag: 'label', checked: true, field: 'ipv4' });

    const edit = await firefox.findElements({ text: 'edit' });
    expect(edit.matches.map((m) => m.name)).toContain('edit');

    const clipped = await firefox.findElements({ text: 'Clipped', visibleOnly: false });
    expect(clipped.matches[0]).toMatchObject({ visible: false });
  }, 15000);

  it('set_checked_by_uid unticks through the label, is idempotent, and toggles an ARIA switch', async () => {
    const v4 = await uidOf('IPv4');
    expect(await firefox.setCheckedByUid(v4, false)).toEqual({
      before: true,
      after: false,
      via: 'label',
    });
    expect(await firefox.setCheckedByUid(v4, false)).toEqual({
      before: false,
      after: false,
      via: 'label',
    });
    expect((await firefox.findElements({ text: 'IPv4', exact: true })).matches[0].checked).toBe(
      false
    );

    // the hidden control itself, addressed directly, is clicked through its label
    const v6 = (await firefox.findElements({ selector: 'input[name=ipv6]', visibleOnly: false }))
      .matches[0].uid;
    expect(await firefox.setCheckedByUid(v6, false)).toEqual({
      before: true,
      after: false,
      via: 'control',
    });

    const plain = await uidOf('Plain');
    expect(await firefox.setCheckedByUid(plain, true)).toMatchObject({
      before: false,
      after: true,
    });

    const sw = await uidOf('Switch');
    expect(await firefox.setCheckedByUid(sw, true)).toMatchObject({ before: false, after: true });

    await expect(firefox.setCheckedByUid(await uidOf('Toggles'), true)).rejects.toThrow(
      /not a checkbox/
    );
  }, 30000);

  it('click_by_uid reports the url and a removed element, and leaves the cursor overlay in place', async () => {
    const gone = await firefox.clickByUid(await uidOf('Vanish'));
    expect(gone.attached).toBe(false);

    const go = await firefox.clickByUid(await uidOf('Go'));
    expect(go.url).toMatch(/#after$/);
    expect(go.attached).toBe(true);

    // the overlay is in the page, and invisible to the snapshot and the finder
    const overlay = await firefox.evaluate(
      "(function(){ const c = document.getElementById('__firefox_mcp_cursor'); return c ? getComputedStyle(c).opacity : 'missing'; })()"
    );
    expect(overlay).toBe('1');
    const cursor = await firefox.findElements({
      selector: '#__firefox_mcp_cursor',
      visibleOnly: false,
    });
    expect(cursor.matches).toHaveLength(0);
    const snapshot = await firefox.takeSnapshot();
    expect(JSON.stringify(snapshot.json)).not.toContain('__firefox_mcp_cursor');
  }, 20000);

  it('click_by_uid reports a tab the click opened and keeps the current one', async () => {
    const before = String(await firefox.evaluate('location.href'));
    const out = await firefox.clickByUid(await uidOf('Pop out'));
    expect(out.changed).toBe(true);
    expect(out.opened).toHaveLength(1);
    expect(out.opened[0].url).toMatch(/toggles\.html#popped$/);
    expect(await firefox.evaluate('location.href')).toBe(before);

    await firefox.refreshTabs();
    const idx = firefox.getTabs().findIndex((t) => t.actor === out.opened[0].context);
    expect(idx).toBeGreaterThan(-1);
    await firefox.closeTab(idx);
    await firefox.refreshTabs();
    const home = firefox.getTabs().findIndex((t) => t.url === before);
    await firefox.selectTab(home);
    expect(await firefox.evaluate('location.href')).toBe(before);
  }, 20000);

  it('click_by_uid tells an inert click from one that changed something', async () => {
    const inert = await firefox.clickByUid(await uidOf('Just a heading'));
    expect(inert).toMatchObject({ attached: true, changed: false });

    // A button takes focus when clicked, which is no sign that the page did anything
    const dead = await firefox.clickByUid(await uidOf('Dead button'));
    expect(dead).toMatchObject({ attached: true, changed: false });

    // Nothing moves and no node changes, but the button itself says it is pressed now
    const pressed = await firefox.clickByUid(await uidOf('Press me'));
    expect(pressed).toMatchObject({ attached: true, changed: true });

    const counter = (await firefox.findElements({ selector: '#counter' })).matches[0].uid;
    const live = await firefox.clickByUid(counter);
    expect(live).toMatchObject({ attached: true, changed: true });
    expect(await firefox.textByUid(counter)).toBe('Count: 1');
  }, 20000);

  it('page text can be read for one element by uid', async () => {
    const story = (await firefox.findElements({ selector: '#story' })).matches[0].uid;
    expect(await firefox.textByUid(story)).toBe('Headline\n\nBody of the story.');
  }, 15000);

  it('page text comes with its visible headings, for the page, a selector or a uid', async () => {
    const page = await firefox.textWithHeadings();
    expect(page.headings).toEqual(
      expect.arrayContaining([
        { level: 1, text: 'Toggles' },
        { level: 2, text: 'Just a heading' },
        { level: 2, text: 'Headline' },
      ])
    );
    const scoped = await firefox.textWithHeadings({ selector: '#story' });
    expect(scoped).toEqual({
      text: 'Headline\n\nBody of the story.',
      headings: [{ level: 2, text: 'Headline' }],
    });
    const story = (await firefox.findElements({ selector: '#story' })).matches[0].uid;
    expect(await firefox.textWithHeadings({ uid: story })).toEqual(scoped);
    await expect(firefox.textWithHeadings({ selector: '.nope' })).rejects.toThrow(
      'No element matches selector .nope'
    );
  }, 15000);

  it('set_viewport_size changes the content area and reports it', async () => {
    const before = await firefox.evaluate('window.innerWidth');
    const small = await firefox.setViewportSize(700, 500);
    expect(small).toEqual({ width: 700, height: 500 });
    expect(await firefox.evaluate('window.innerWidth')).toBe(700);
    await firefox.setViewportSize(Number(before), 800);
  }, 15000);

  it('scroll tool moves the page, reaches edges, centres a uid, and scrolls a panel', async () => {
    const down = await firefox.scroll({ y: 500 });
    expect(down.target).toBe('page');
    expect(down.y).toBeGreaterThanOrEqual(490);
    expect(down.atTop).toBe(false);

    const bottom = await firefox.scroll({ to: 'bottom' });
    expect(bottom.atBottom).toBe(true);
    const top = await firefox.scroll({ to: 'top' });
    expect(top).toMatchObject({ y: 0, atTop: true });

    const foot = (await firefox.findElements({ selector: '#foot', visibleOnly: false })).matches[0]
      .uid;
    const centred = await firefox.scroll({ uid: foot });
    expect(centred.y).toBeGreaterThan(2000);
    expect((await firefox.findElements({ selector: '#foot' })).matches[0].inViewport).toBe(true);

    await firefox.scroll({ to: 'top' });
    const deep = (await firefox.findElements({ selector: '#deep', visibleOnly: false })).matches[0]
      .uid;
    const panel = await firefox.scroll({ uid: deep, y: 250 });
    expect(panel.target).toBe('div#panel');
    expect(panel.y).toBeGreaterThanOrEqual(240);
  }, 30000);

  it('screenshot maxWidth scales the capture', async () => {
    const full = await firefox.takeScreenshotPage(false);
    const width = (b64: string): number => Buffer.from(b64, 'base64').readUInt32BE(16);
    expect(width(full)).toBeGreaterThan(600);
    const small = await firefox.scaleScreenshot(full, 600);
    expect(width(small)).toBe(600);
    expect(await firefox.scaleScreenshot(full, 100000)).toBe(full);
    await new Promise((r) => setTimeout(r, 500));
    const requests = await firefox.getNetworkRequests();
    expect(requests.filter((req) => req.url.startsWith('data:image/png'))).toEqual([]);
  }, 20000);
});
