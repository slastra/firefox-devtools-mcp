/**
 * Integration tests for the landing report after a navigation, against a real headless Firefox.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestFirefox, closeFirefox, fixtureUrl } from '../helpers/firefox.js';
import type { FirefoxClient } from '@/firefox/index.js';

describe('Landing report', () => {
  let firefox: FirefoxClient;

  beforeAll(async () => {
    firefox = await createTestFirefox();
  }, 30000);

  afterAll(async () => {
    await closeFirefox(firefox);
  });

  it('names a challenge page and ignores an invisible captcha', async () => {
    await firefox.navigate(fixtureUrl('challenge.html'));
    const landing = await firefox.landing();
    expect(landing).toMatchObject({
      title: 'Just a moment...',
      challenge: 'Cloudflare challenge',
      signin: false,
    });
  }, 15000);

  it('waits for a single-page app to put its text on screen', async () => {
    await firefox.navigate(fixtureUrl('spa.html'));
    const landing = await firefox.landing();
    expect(landing.settledMs).toBeGreaterThan(400);
    expect(landing.textLength).toBeGreaterThan(200);
    expect(landing.challenge).toBeNull();
  }, 15000);

  it('reports a visible password field as a sign-in form, and a full page without waiting', async () => {
    await firefox.navigate(fixtureUrl('signin.html'));
    expect(await firefox.landing()).toMatchObject({ signin: true, challenge: null });

    await firefox.navigate(fixtureUrl('toggles.html'));
    expect(await firefox.landing()).toMatchObject({ signin: false, settledMs: 0 });
  }, 15000);

  it('does not call a long form with a password field in it a sign-in form', async () => {
    await firefox.navigate(
      'data:text/html,<form>' +
        ['text', 'password', 'email', 'tel', 'date'].map((t) => `<input type=${t}>`).join('') +
        '<textarea></textarea></form>'
    );
    expect(await firefox.landing()).toMatchObject({ signin: false });
  }, 15000);
});
