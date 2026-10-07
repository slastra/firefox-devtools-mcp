/**
 * Integration tests for launching against a profile another Firefox holds
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FirefoxClient } from '@/firefox/index.js';
import { closeFirefox, createTestFirefox } from '../helpers/firefox.js';
import { removeDir } from '../helpers/fs.js';

describe.skipIf(process.platform !== 'linux')('Profile lock integration', () => {
  let profileParent: string;
  let owner: FirefoxClient | undefined;

  beforeAll(async () => {
    profileParent = mkdtempSync(join(tmpdir(), 'profile-lock-it-'));
    owner = await createTestFirefox({ profilePath: profileParent });
  }, 60000);

  afterAll(async () => {
    await closeFirefox(owner);
    removeDir(profileParent);
  });

  it('refuses a second launch and leaves the owner untouched', async () => {
    await owner!.refreshTabs();
    const tabsBefore = owner!.getTabs().length;
    const envBefore = process.env.MOZ_DISABLE_UPDATE_PROCESSING;

    const second = new FirefoxClient({ headless: true, profilePath: profileParent });
    await expect(second.connect()).rejects.toThrow(/is in use by Firefox pid \d+ \(firefox \d+/);
    expect(process.env.MOZ_DISABLE_UPDATE_PROCESSING).toBe(envBefore);

    await owner!.refreshTabs();
    expect(owner!.getTabs().length).toBe(tabsBefore);
  }, 60000);
});
