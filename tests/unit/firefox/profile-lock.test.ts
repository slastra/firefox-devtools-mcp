/**
 * Unit tests for profile lock detection
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findProfileLockHolder,
  formatProfileLockError,
  readProfileLockPid,
} from '@/firefox/profile-lock.js';
import { removeDir } from '../../helpers/fs.js';

const isWindows = process.platform === 'win32';

function exitedPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  return child.pid;
}

describe.skipIf(isWindows)('profile lock', () => {
  let profile: string;

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'profile-lock-'));
  });

  afterEach(() => {
    removeDir(profile);
  });

  const lockTo = (target: string) => symlinkSync(target, join(profile, 'lock'));

  describe('readProfileLockPid', () => {
    it('returns null without a lock symlink', () => {
      expect(readProfileLockPid(profile)).toBeNull();
    });

    it('reads the pid from the current format', () => {
      lockTo('127.0.1.1:+4242');
      expect(readProfileLockPid(profile)).toBe(4242);
    });

    it('reads the pid from the format without a plus sign', () => {
      lockTo('192.168.1.5:4242');
      expect(readProfileLockPid(profile)).toBe(4242);
    });

    it('returns null for an unexpected target', () => {
      lockTo('garbage');
      expect(readProfileLockPid(profile)).toBeNull();
    });
  });

  describe('findProfileLockHolder', () => {
    it('returns null when the profile is unlocked', () => {
      expect(findProfileLockHolder(profile)).toBeNull();
    });

    it('returns null when the recorded process has exited', () => {
      lockTo(`127.0.1.1:+${exitedPid()}`);
      expect(findProfileLockHolder(profile)).toBeNull();
    });

    it('returns the live holder', () => {
      lockTo(`127.0.1.1:+${process.pid}`);
      const holder = findProfileLockHolder(profile);
      expect(holder?.pid).toBe(process.pid);
    });

    it.skipIf(process.platform !== 'linux')('walks the holder ancestry on Linux', () => {
      lockTo(`127.0.1.1:+${process.pid}`);
      const holder = findProfileLockHolder(profile);
      expect(holder?.chain[0]?.pid).toBe(process.pid);
      expect(holder?.chain[1]?.pid).toBe(process.ppid);
      expect(holder?.chain.length).toBeLessThanOrEqual(5);
    });
  });
});

describe('formatProfileLockError', () => {
  it('names the holder and its ancestry', () => {
    const message = formatProfileLockError(
      '/profiles/mcp',
      {
        pid: 30,
        chain: [
          { pid: 30, name: 'firefox' },
          { pid: 20, name: 'geckodriver' },
          { pid: 10, name: 'node' },
        ],
      },
      99
    );
    expect(message).toContain('Firefox profile /profiles/mcp is in use by Firefox pid 30');
    expect(message).toContain('(firefox 30 <- geckodriver 20 <- node 10)');
    expect(message).toContain('another MCP client');
  });

  it('marks this server in the ancestry', () => {
    const message = formatProfileLockError(
      '/p',
      {
        pid: 30,
        chain: [
          { pid: 30, name: 'firefox' },
          { pid: 10, name: 'node' },
        ],
      },
      10
    );
    expect(message).toContain('node 10 (this server)');
  });

  it('omits the ancestry when none is known', () => {
    const message = formatProfileLockError('/p', { pid: 30, chain: [] });
    expect(message).toContain('in use by Firefox pid 30. Only one');
  });

  it('avoids the words the UID error handler rewrites', () => {
    const message = formatProfileLockError('/p', { pid: 30, chain: [] });
    expect(message).not.toMatch(/not found|UID|stale|Snapshot/);
  });
});
