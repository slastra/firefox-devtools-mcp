/**
 * Unit tests for the rules a shared Firefox's broker relays by
 */

import { describe, expect, it } from 'vitest';
import {
  brokerSocketPath,
  commandContexts,
  differingLaunchOptions,
  eventContext,
  isSubscribed,
} from '@/firefox/shared/protocol.js';

describe('brokerSocketPath', () => {
  it('is the same for one profile and differs between profiles', () => {
    expect(brokerSocketPath('/profiles/a', '/run/user/1')).toBe(
      brokerSocketPath('/profiles/a/../a', '/run/user/1')
    );
    expect(brokerSocketPath('/profiles/a', '/run/user/1')).not.toBe(
      brokerSocketPath('/profiles/b', '/run/user/1')
    );
  });

  it('lives in the runtime directory and fits a socket address', () => {
    const path = brokerSocketPath('/profiles/a', '/run/user/1000');

    expect(path).toMatch(/^\/run\/user\/1000\/firefox-mcp\/broker-[0-9a-f]{16}\.sock$/);
    expect(path.length).toBeLessThan(100);
  });
});

describe('commandContexts', () => {
  it('finds every context a command names', () => {
    expect(commandContexts({ context: 'a' })).toEqual(['a']);
    expect(commandContexts({ target: { context: 'a', sandbox: 's' } })).toEqual(['a']);
    expect(commandContexts({ type: 'tab', referenceContext: 'a' })).toEqual(['a']);
    expect(commandContexts({ root: 'a', maxDepth: 0 })).toEqual(['a']);
    expect(commandContexts({ contexts: ['a', 'b'] })).toEqual(['a', 'b']);
  });

  it('finds none in a command for the whole browser', () => {
    expect(commandContexts({ events: ['log.entryAdded'] })).toEqual([]);
    expect(commandContexts({ target: { realm: 'r' } })).toEqual([]);
    expect(commandContexts(undefined)).toEqual([]);
  });
});

describe('eventContext', () => {
  it('reads the context of page and log events', () => {
    expect(eventContext({ context: 'a', url: 'https://example.com' })).toBe('a');
    expect(eventContext({ level: 'info', source: { realm: 'r', context: 'a' } })).toBe('a');
  });

  it('is null for an event outside any page', () => {
    expect(eventContext({ context: null, request: {} })).toBeNull();
    expect(eventContext({ source: { realm: 'r' } })).toBeNull();
  });
});

describe('isSubscribed', () => {
  it('matches an event by name or by module', () => {
    expect(isSubscribed(new Set(['log.entryAdded']), 'log.entryAdded')).toBe(true);
    expect(isSubscribed(new Set(['network']), 'network.responseStarted')).toBe(true);
    expect(isSubscribed(new Set(['moz:debugging.paused']), 'moz:debugging.paused')).toBe(true);
    expect(isSubscribed(new Set(['network.beforeRequestSent']), 'network.responseStarted')).toBe(
      false
    );
  });
});

describe('differingLaunchOptions', () => {
  it('ignores what each session sets for itself', () => {
    expect(
      differingLaunchOptions(
        { headless: false, viewport: { width: 800, height: 600 }, profilePath: '/p' },
        { viewport: { width: 1440, height: 1000 }, profilePath: '/p', startUrl: 'about:blank' }
      )
    ).toEqual([]);
  });

  it('names the options the running Firefox was not started with', () => {
    expect(
      differingLaunchOptions(
        { headless: true, prefs: { a: 1, b: 2 }, env: {} },
        { headless: false, prefs: { b: 2, a: 1, c: true } }
      )
    ).toEqual(['headless', 'prefs']);
  });
});
