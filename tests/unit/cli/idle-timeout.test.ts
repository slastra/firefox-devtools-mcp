/**
 * Tests for --idle-timeout and --launch-idle-timeout.
 */

import { describe, it, expect } from 'vitest';
import { parseArguments } from '../../../src/cli.js';
import { idleReleaseMs, idleReleaseNote, withIdleHint } from '../../../src/index.js';

describe('--idle-timeout parsing', () => {
  it('defaults to 30 minutes', () => {
    const args = parseArguments('1.0.0', ['node', 'script']);
    expect(args.idleTimeout).toBe(1800);
  });

  it('accepts a number of seconds', () => {
    const args = parseArguments('1.0.0', ['node', 'script', '--idle-timeout', '120']);
    expect(args.idleTimeout).toBe(120);
  });
});

describe('--launch-idle-timeout', () => {
  it('defaults to keeping a launched Firefox open', () => {
    const args = parseArguments('1.0.0', ['node', 'script']);
    expect(args.launchIdleTimeout).toBe(0);
    expect(idleReleaseMs({}, args)).toBeNull();
  });

  it('releases a launched Firefox after the given seconds, but never an Android one', () => {
    const args = parseArguments('1.0.0', ['node', 'script', '--launch-idle-timeout', '600']);
    expect(idleReleaseMs({}, args)).toBe(600000);
    expect(idleReleaseMs({ androidDevice: 'emulator-5554' }, args)).toBeNull();
  });

  it('leaves the connect-existing timeout as it was', () => {
    const cli = { idleTimeout: 0, launchIdleTimeout: 600 };
    expect(idleReleaseMs({ connectExisting: true }, cli)).toBe(1800000);
    expect(idleReleaseMs({ connectExisting: true }, { ...cli, idleTimeout: 60 })).toBe(60000);
  });

  it('caps the delay where setTimeout would fire at once', () => {
    expect(idleReleaseMs({}, { idleTimeout: 0, launchIdleTimeout: 1e9 })).toBe(2 ** 31 - 1);
  });

  it('tells the next call what was lost', () => {
    expect(idleReleaseNote(600000)).toContain('closed after 10 min without tool calls');
    expect(idleReleaseNote(5000)).toContain('closed after 5 s');
    expect(idleReleaseNote(5000)).toContain('earlier tabs, UIDs');
  });

  it('says when a held profile will be let go, only when this server releases its own', () => {
    const held = new Error(
      'Firefox profile /p is in use by Firefox pid 1. Only one Firefox can use a profile at a time.'
    );
    const other = new Error('geckodriver exited');

    expect((withIdleHint(held, 600) as Error).message).toContain('after 10 min without tool calls');
    expect(withIdleHint(held, 0)).toBe(held);
    expect(withIdleHint(other, 600)).toBe(other);
  });
});
