/**
 * Page/Tab/Window management
 */

import { randomUUID } from 'node:crypto';
import { WebDriver } from 'selenium-webdriver';
import type { BrowsingContext, Script } from 'webdriver-bidi-protocol';
import { ReadinessState, type BiDiFacade } from './bidi.js';
import { log, logDebug } from '../utils/logger.js';
import { BiDiTimeoutError } from '../utils/errors.js';
import { remoteValueToNative } from '../utils/remote-value.js';

const COMMON_URL_SCHEMES = ['http:', 'https:', 'data:', 'blob:', 'file:'];
const PAGES_SANDBOX = 'page-management';
// script.evaluate cannot answer while the content process is busy, so a hung tab must not block the whole tab list
const TITLE_TIMEOUT_MS = 1000;
// Set in the sandbox before a history traversal, to detect when another document is active
const HISTORY_MARKER = '__mcpHistoryMarker';
// Set by a popstate listener in the sandbox, to detect same-document traversals
const HISTORY_POPSTATE = '__mcpHistoryPopstate';
// A hung page must not block navigating away from it
const HISTORY_EVALUATE_TIMEOUT_MS = 1000;
const HISTORY_WAIT_TIMEOUT_MS = 10000;
const HISTORY_POLL_INTERVAL_MS = 50;
// Bug 1901211: setViewport never resolves when the page is zoomed
const VIEWPORT_TIMEOUT_MS = 5000;

/**
 * Check if a URL uses a common scheme that supports load events.
 * Non-common schemes = moz-extension:, about:, ...
 */
export function isCommonScheme(url: string): boolean {
  try {
    return COMMON_URL_SCHEMES.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * WebDriver BiDi browsingContext.ReadinessState.
 * - "none": return as soon as navigation starts
 * - "interactive": wait for DOMContentLoaded
 * - "complete": wait for the load event, including subresources
 */
export const READINESS_STATES = [...Object.values(ReadinessState)];

export function isReadinessState(value: unknown): value is BrowsingContext.ReadinessState {
  return READINESS_STATES.includes(value as BrowsingContext.ReadinessState);
}

/** Where a navigation ended up and what is in the way there. */
export interface Landing {
  url: string;
  title: string;
  /** HTTP status of the document, when the browser reports one */
  status: number | null;
  readyState: string;
  textLength: number;
  /** A bot check or captcha that a person has to pass, by name */
  challenge: string | null;
  /** A visible password field */
  signin: boolean;
  /**
   * How long the page took to put its text on screen after the navigation
   * returned, or how long it was waited for when it is still empty; 0 when
   * the text was there already
   */
  settledMs: number;
}

// Markers of the challenge pages and captchas in front of a site. A captcha or widget that is not
// on screen (reCAPTCHA v3, an invisible hCaptcha or Turnstile) scores visitors without asking
// anything, so it is not reported.
const LANDING_SCRIPT = `
() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav && nav.responseStatus > 0 ? nav.responseStatus : null;
  const has = (sel) => !!document.querySelector(sel);
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 30 && r.height > 30 && getComputedStyle(el).visibility !== 'hidden';
  };
  const frames = [...document.querySelectorAll('iframe[src]')]
    .filter((f) => shown(f) && !f.src.includes('size=invisible'))
    .map((f) => f.src);
  const framed = (...hosts) => frames.some((src) => hosts.some((h) => src.includes(h)));
  const scripts = [...document.scripts].map((s) => s.src || '');
  let challenge = null;
  if (document.title === 'Just a moment...' || has('#challenge-form') || has('#challenge-running') ||
      scripts.some((src) => src.includes('/cdn-cgi/challenge-platform/h/'))) {
    challenge = 'Cloudflare challenge';
  } else if ([...document.querySelectorAll('.cf-turnstile')].some(shown) || framed('challenges.cloudflare.com')) {
    challenge = 'Cloudflare Turnstile';
  } else if (framed('google.com/recaptcha', 'recaptcha.net/recaptcha')) {
    challenge = 'reCAPTCHA';
  } else if (framed('hcaptcha.com')) {
    challenge = 'hCaptcha';
  } else if (framed('captcha-delivery.com')) {
    challenge = 'DataDome captcha';
  } else if (has('#px-captcha')) {
    challenge = 'PerimeterX captcha';
  }
  const rendered = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  // A sign-in form asks for little besides the password; a long form with one in it is something
  // else (a sign-up, settings, a demo of every input type).
  const signin = [...document.querySelectorAll('input[type="password"]')].some((i) => {
    if (!rendered(i)) return false;
    const fields = [...(i.form || document).querySelectorAll('input, select, textarea')].filter(
      (f) => !/^(hidden|submit|button|reset|image|checkbox|radio)$/i.test(f.type) && rendered(f)
    );
    return fields.length <= 4;
  });
  const text = document.body ? document.body.innerText : '';
  return { url: location.href, title: document.title, status, readyState: document.readyState,
    textLength: text.length, challenge, signin };
}
`;

// Wait until the body text stops growing (unchanged for 300 ms), for at most maxMs. Resolves to
// the milliseconds waited.
const SETTLE_TEXT_SCRIPT = `
(maxMs) => new Promise((done) => {
  const started = Date.now();
  const len = () => (document.body ? document.body.innerText.length : 0);
  let last = len(), still = 0;
  const tick = () => {
    const now = len();
    still = now === last && now > 0 ? still + 100 : 0;
    last = now;
    if (still >= 300 || Date.now() - started >= maxMs) {
      done(Date.now() - started);
      return;
    }
    setTimeout(tick, 100);
  };
  setTimeout(tick, 100);
})
`;

/** Below this much body text a page is taken to be still rendering. */
const NEARLY_EMPTY_TEXT = 200;
const SETTLE_MAX_MS = 3000;

export class PageManagement {
  private resizedContexts = new Set<string>();

  constructor(
    private driver: WebDriver,
    private getCurrentContextId: () => string | null,
    private setCurrentContextId: (id: string) => void,
    private sendBiDiCommand: BiDiFacade['sendCommand']
  ) {}

  /**
   * Call a function in the current browsing context, the one BiDi tracks,
   * rather than whichever window Selenium last switched to.
   */
  private async callInPage<T>(functionDeclaration: string): Promise<T> {
    const context = this.getCurrentContextId();
    if (!context) {
      throw new Error('No active browsing context');
    }
    const result = await this.sendBiDiCommand('script.callFunction', {
      functionDeclaration,
      arguments: [],
      awaitPromise: true,
      target: { context },
    });
    if (result.type !== 'success') {
      throw new Error(
        `Script evaluation failed: ${result.exceptionDetails?.text ?? 'unknown error'}`
      );
    }
    return remoteValueToNative(result.result) as T;
  }

  /**
   * Navigate to URL using BiDi
   *
   * @param url - Target URL
   * @param waitOverride - Explicit readiness state to wait for. When omitted,
   *   common schemes wait for "interactive" and uncommon schemes do not wait.
   */
  async navigate(
    url: string,
    waitOverride?: BrowsingContext.ReadinessState
  ): Promise<string | undefined> {
    const contextId = this.getCurrentContextId();
    if (!contextId) {
      throw new Error(`Cannot navigate: no browsing context ID`);
    }

    // Default wait time is "interactive" (DOMContentLoaded).
    // All uncommon schemes use wait time "none".
    // An explicit override is honoured for every scheme: silently downgrading it
    // would discard what the caller asked for with no way to tell.
    const wait =
      waitOverride ?? (isCommonScheme(url) ? ReadinessState.Interactive : ReadinessState.None);

    // Navigate using direct BiDi
    try {
      await this.sendBiDiCommand('browsingContext.navigate', {
        context: contextId,
        url,
        wait,
      });
    } catch (error) {
      // Firefox answers a certificate error with an opaque "unknown error"
      // while the tab shows its warning page. Say what the tab shows.
      const message = error instanceof Error ? error.message : String(error);
      if (!/unknown error/i.test(message)) {
        throw error;
      }
      const shown = await this.describeErrorPage(message);
      if (shown !== null) {
        throw new Error(shown);
      }
      // Otherwise the error says nothing about the page, which may well have loaded.
      const where = await this.whereAfterError(url);
      if (!where) {
        throw error;
      }
      if (where.loaded) {
        log(`Navigated to: ${url} (BiDi reported "unknown error")`);
        return 'the navigation reported an error, but the page loaded';
      }
      throw new Error(
        `Navigation to ${url} failed (BiDi: unknown error); the tab is at ${where.url} (readyState ${where.readyState})`
      );
    }

    logDebug(`BiDi navigate (wait:${wait}) to: ${url}`);
    log(`Navigated to: ${url}`);
    return undefined;
  }

  /**
   * Where the tab is after a navigation failed with no explanation, and
   * whether the requested origin loaded there anyway (waiting up to five
   * seconds for a document that is still loading). null when the tab cannot
   * be asked.
   */
  private async whereAfterError(
    requested: string
  ): Promise<{ url: string; readyState: string; loaded: boolean } | null> {
    let origin: string;
    try {
      origin = new URL(requested).origin;
    } catch {
      return null;
    }
    const deadline = Date.now() + 5000;
    for (;;) {
      let url: string;
      let readyState: string;
      try {
        [url, readyState] = await this.callInPage<[string, string]>(
          '() => [location.href, document.readyState]'
        );
      } catch {
        return null;
      }
      let sameOrigin = false;
      try {
        sameOrigin = new URL(url).origin === origin;
      } catch {
        // an about: page
      }
      if (!sameOrigin || readyState !== 'loading' || Date.now() > deadline) {
        return { url, readyState, loaded: sameOrigin && readyState !== 'loading' };
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /**
   * Where the current tab is and what is in the way there. A page that has
   * almost no text yet (a single-page app still fetching its content) is
   * given up to three seconds to render first.
   */
  async landing(): Promise<Landing> {
    const first = await this.callInPage<Omit<Landing, 'settledMs'>>(LANDING_SCRIPT);
    if (first.textLength >= NEARLY_EMPTY_TEXT || first.url.startsWith('about:')) {
      return { ...first, settledMs: 0 };
    }
    const waited = await this.callInPage<number>(
      `() => (${SETTLE_TEXT_SCRIPT.trim()})(${SETTLE_MAX_MS})`
    );
    const state = await this.callInPage<Omit<Landing, 'settledMs'>>(LANDING_SCRIPT);
    // A short page that was already complete is not worth a note.
    const rendered = state.textLength !== first.textLength || state.textLength === 0;
    return { ...state, settledMs: rendered ? waited : 0 };
  }

  /**
   * What the tab is showing after a failed navigation: a sentence for the
   * error pages Firefox draws in place of the site, or null when the tab
   * is not on one of them.
   */
  private async describeErrorPage(bidiMessage: string): Promise<string | null> {
    try {
      const [uri, target] = await this.callInPage<[string, string]>(
        '() => [document.documentURI, location.href]'
      );
      if (uri.startsWith('about:certerror')) {
        return (
          `Certificate error for ${target}: Firefox is showing its warning page instead of the site. ` +
          'Launch the server with --acceptInsecureCerts to allow self-signed certificates, or accept it once in the browser and navigate again.'
        );
      }
      if (uri.startsWith('about:neterror')) {
        return `Network error for ${target}: Firefox is showing its error page (${uri.split('?')[0]}). Check the host, port and protocol.`;
      }
      if (uri.startsWith('about:blocked')) {
        const reason = new URLSearchParams(uri.split('?')[1] ?? '').get('e') ?? 'blocked';
        return `Blocked by Safe Browsing (${reason}): Firefox is showing its warning page instead of ${target}. ${bidiMessage}`;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Navigate back in history
   */
  async navigateBack(): Promise<void> {
    await this.#traverseHistory(-1);
  }

  /**
   * Navigate forward in history
   */
  async navigateForward(): Promise<void> {
    await this.#traverseHistory(1);
  }

  /**
   * Set viewport size
   */
  async setViewportSize(width: number, height: number): Promise<{ width: number; height: number }> {
    const contextId = this.getCurrentContextId();
    if (!contextId) {
      throw new Error(`Cannot set viewport: no browsing context ID`);
    }

    this.resizedContexts.add(contextId);
    await this.setViewport(contextId, { width, height });
    const [w, h] = await this.callInPage<[number, number]>(
      '() => [window.innerWidth, window.innerHeight]'
    );
    return { width: w, height: h };
  }

  /**
   * Remove the viewport overrides set by setViewportSize. Firefox keeps them
   * after the session ends, so a Firefox that outlives the session would stay
   * at the fixed size.
   */
  async resetViewports(): Promise<void> {
    const contexts = [...this.resizedContexts];
    this.resizedContexts.clear();
    await Promise.all(
      contexts.map(async (contextId) => {
        try {
          await this.setViewport(contextId, null);
        } catch (error) {
          // Closed tabs lose their override anyway
          logDebug(
            `Failed to reset viewport of ${contextId}: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      })
    );
  }

  private async setViewport(
    contextId: string,
    viewport: BrowsingContext.SetViewportParameters['viewport']
  ): Promise<void> {
    try {
      await this.sendBiDiCommand(
        'browsingContext.setViewport',
        { context: contextId, viewport },
        { timeout: VIEWPORT_TIMEOUT_MS }
      );
    } catch (error) {
      if (error instanceof BiDiTimeoutError) {
        throw new Error(
          `Firefox did not confirm the new viewport size within ${VIEWPORT_TIMEOUT_MS}ms. ` +
            'The viewport was probably resized, but Firefox cannot confirm it when the page is zoomed.'
        );
      }
      throw error;
    }
  }

  /**
   * Accept dialog (alert/confirm/prompt)
   * @param promptText - Optional text to enter in prompt dialog
   */
  async acceptDialog(promptText?: string): Promise<void> {
    try {
      const alert = await this.driver.switchTo().alert();
      if (promptText !== undefined) {
        await alert.sendKeys(promptText);
      }
      await alert.accept();
    } catch (error) {
      throw new Error(
        `Failed to accept dialog: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Dismiss dialog (alert/confirm/prompt)
   */
  async dismissDialog(): Promise<void> {
    try {
      const alert = await this.driver.switchTo().alert();
      await alert.dismiss();
    } catch (error) {
      throw new Error(
        `Failed to dismiss dialog: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private cachedTabs: Array<{ actor: string; title: string; url: string }> = [];
  private cachedSelectedIdx: number = 0;

  /**
   * Get all tabs (window handles)
   */
  getTabs(): Array<{ actor: string; title: string; url: string }> {
    return this.cachedTabs;
  }

  /**
   * Get selected tab index
   */
  getSelectedTabIdx(): number {
    return this.cachedSelectedIdx;
  }

  /**
   * Refresh tabs metadata - fetches all top-level browsing contexts and their URLs/titles
   */
  async refreshTabs(): Promise<void> {
    try {
      const { contexts } = await this.sendBiDiCommand('browsingContext.getTree', { maxDepth: 0 });

      this.cachedTabs = await Promise.all(
        contexts.map(async ({ context, url }) => ({
          actor: context,
          title: await this.getTitle(context),
          url: url || 'about:blank',
        }))
      );
      const currentId = this.getCurrentContextId();
      this.cachedSelectedIdx = Math.max(
        0,
        this.cachedTabs.findIndex((tab) => tab.actor === currentId)
      );
    } catch (error) {
      log(`Error refreshing tabs: ${error instanceof Error ? error.message : String(error)}`);
      // Fallback to single tab
      const currentId = this.getCurrentContextId();
      this.cachedTabs = [
        {
          actor: currentId || '',
          title: 'Current Tab',
          url: '',
        },
      ];
      this.cachedSelectedIdx = 0;
    }
  }

  private async getTitle(context: string): Promise<string> {
    try {
      const result = await this.sendBiDiCommand(
        'script.evaluate',
        {
          expression: 'document.title',
          awaitPromise: false,
          target: { context, sandbox: PAGES_SANDBOX },
        },
        { timeout: TITLE_TIMEOUT_MS }
      );
      if (result.type === 'success' && result.result.type === 'string') {
        return result.result.value || 'Untitled';
      }
      return 'Untitled';
    } catch (error) {
      logDebug(
        `Failed to fetch title of tab ${context}: ${error instanceof Error ? error.message : String(error)}`
      );
      return '(unknown)';
    }
  }

  /**
   * Select tab by index
   */
  async selectTab(index: number): Promise<void> {
    const handle = this.cachedTabs[index]?.actor;
    if (handle) {
      await this.driver.switchTo().window(handle);
      this.setCurrentContextId(handle);
      this.cachedSelectedIdx = index;
    }
  }

  /**
   * Create new page (tab)
   */
  async createNewPage(url: string, waitOverride?: BrowsingContext.ReadinessState): Promise<number> {
    await this.driver.switchTo().newWindow('tab');
    this.setCurrentContextId(await this.driver.getWindowHandle());
    await this.navigate(url, waitOverride);
    await this.refreshTabs();
    return this.cachedSelectedIdx;
  }

  /**
   * Close tab by index
   */
  async closeTab(index: number): Promise<void> {
    const handle = this.cachedTabs[index]?.actor;
    if (handle) {
      await this.driver.switchTo().window(handle);
      await this.driver.close();
      this.cachedTabs = this.cachedTabs.filter((tab) => tab.actor !== handle);
      const next = this.cachedTabs[0]?.actor;
      if (next) {
        await this.driver.switchTo().window(next);
        this.setCurrentContextId(next);
        this.cachedSelectedIdx = 0;
      }
    }
  }

  async #traverseHistory(delta: number): Promise<void> {
    const contextId = this.getCurrentContextId();
    if (!contextId) {
      throw new Error(`Cannot navigate: no browsing context ID`);
    }

    const target = { context: contextId, sandbox: PAGES_SANDBOX };
    const token = randomUUID();
    const tokenString = JSON.stringify(token);

    // Tag the current document with a unique token, and set the same token in a
    // popstate listener. After the traversal, a missing marker means another
    // document is active.
    const markerSet = await this.#evaluateWithTimeout(
      target,
      `window.${HISTORY_MARKER} = ${tokenString};
      window.addEventListener('popstate', () => { window.${HISTORY_POPSTATE} = ${tokenString}; }, { once: true });
      true`
    );

    try {
      await this.sendBiDiCommand('browsingContext.traverseHistory', {
        context: contextId,
        delta,
      });
    } catch (error) {
      // Firefox gives up after 1s when the target page is slow to respond, but
      // the traversal still goes on. Keep waiting for it below.
      if (!(error instanceof Error) || !error.message.includes('History was not updated')) {
        throw error;
      }
      logDebug(`Ignoring traverseHistory timeout in ${contextId}: ${error.message}`);
    }

    if (markerSet !== true) {
      return;
    }

    // Note: WebDriverBiDi.traverseHistory does not match WebDriver Classic's
    // wait logic for the Back/Forward commands, and does not expose enough
    // events to emulate it either. See w3c/webdriver-bidi#1019 and
    // w3c/webdriver-bidi#1092.
    const status = `(() => {
      // The marker is still there: the traversal stays in the same document
      // (pushState or fragment entries), and is done when popstate fired.
      if (window.${HISTORY_MARKER} === ${tokenString}) {
        return window.${HISTORY_POPSTATE} === ${tokenString} ? 'done' : 'pending';
      }

      // Another document is active. Error pages never reach "complete": like
      // Classic, they end the wait with an error.
      if (/^about:[^?]*error\\?/.test(document.documentURI)) {
        return 'error';
      }

      // about:blocked (Safe Browsing) never reaches "complete" either: like
      // Classic, it ends the wait normally.
      if (document.documentURI.startsWith('about:blocked?')) {
        return 'done';
      }

      return document.readyState === 'complete' ? 'done' : 'pending';
    })()`;
    const deadline = Date.now() + HISTORY_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const result = await this.#evaluateWithTimeout(target, status);
      if (result === 'error') {
        const uri = await this.#evaluateWithTimeout(target, 'document.documentURI');
        throw new Error(`Reached error page: ${String(uri)}`);
      }
      if (result === 'done') {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, HISTORY_POLL_INTERVAL_MS));
    }

    // Bug 2081596: Tell the agent in the tool response that the traversal could
    // not be confirmed, so it can check the page state itself.
    logDebug(`Timed out waiting for history traversal in ${contextId}`);
  }

  /**
   * Evaluate an expression and return its primitive value, or null when the
   * evaluation fails or does not answer within HISTORY_EVALUATE_TIMEOUT_MS.
   */
  async #evaluateWithTimeout(target: Script.ContextTarget, expression: string): Promise<unknown> {
    try {
      const result = await this.sendBiDiCommand(
        'script.evaluate',
        { expression, awaitPromise: false, target },
        { timeout: HISTORY_EVALUATE_TIMEOUT_MS }
      );
      if (result.type === 'success' && 'value' in result.result) {
        return result.result.value;
      }
      return null;
    } catch {
      return null;
    }
  }
}
