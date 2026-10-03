/**
 * Integration tests for clicks on covered elements, against a real headless Firefox.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  createTestFirefox,
  closeFirefox,
  waitForPageLoad,
  fixtureUrl,
} from '../helpers/firefox.js';
import type { FirefoxClient } from '@/firefox/index.js';

describe('Clicks on covered elements', () => {
  let firefox: FirefoxClient;

  beforeAll(async () => {
    firefox = await createTestFirefox();
    await firefox.navigate(fixtureUrl('overlay.html'));
    await waitForPageLoad();
  }, 30000);

  afterAll(async () => {
    await closeFirefox(firefox);
  });

  const uidOf = async (selector: string): Promise<string> =>
    (await firefox.findElements({ selector, visibleOnly: false })).matches[0].uid;
  const count = async (): Promise<unknown> =>
    await firefox.evaluate("document.getElementById('count').textContent");

  it('refuses a click on an element under a fixed banner and names the banner', async () => {
    const covered = await uidOf('#covered');
    await expect(firefox.clickByUid(covered)).rejects.toThrow(
      `${covered} is covered by div#banner dialog "Cookie consent" (fixed); nothing was clicked`
    );
    expect(await count()).toBe('clicks: 0');
  }, 20000);

  it('reaches a partly covered element through an uncovered point', async () => {
    await firefox.clickByUid(await uidOf('#partly'));
    expect(await count()).toBe('clicks: 1 (partly)');
  }, 15000);

  it('waits for a toast to clear before clicking what it covered', async () => {
    await firefox.evaluate('window.showToast(600)');
    await firefox.clickByUid(await uidOf('#toast-target'));
    expect(await count()).toBe('clicks: 2 (toast-target)');
  }, 15000);

  it('clicks a shadow host whose content is in its shadow tree', async () => {
    await firefox.clickByUid(await uidOf('#host'));
    expect(await count()).toBe('clicks: 3 (host)');
  }, 15000);

  it('activates a covered target with force, and reaches it by pointer once the cover is gone', async () => {
    const covered = await uidOf('#covered');
    await firefox.clickByUid(covered, false, true);
    expect(await count()).toBe('clicks: 4 (covered)');

    await firefox.clickByUid(await uidOf('#accept'));
    await firefox.clickByUid(covered);
    expect(await count()).toBe('clicks: 6 (covered)');
  }, 20000);
});
