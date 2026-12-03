/**
 * Firefox version number helpers.
 */

function getMajorVersion(version: string): number {
  const [major, _rhs] = version.split('.');
  if (!major) {
    throw new Error(`Unable to parse Firefox version ${version}`);
  }
  return Number.parseInt(major, 10);
}

/**
 * Simplified Firefox version comparison helper, only concerned with major
 * version checks.
 */
export function compareVersions(versionA: string, versionB: string): number {
  const majorA = getMajorVersion(versionA);
  const majorB = getMajorVersion(versionB);

  if (majorA < majorB) {
    return -1;
  }
  if (majorA > majorB) {
    return 1;
  }
  return 0;
}

export const MIN_SUPPORTED_FIREFOX_VERSION = '153';

/**
 * Throw if the version is older than the oldest supported Firefox. A null
 * version is accepted, since it cannot be checked.
 */
export function assertSupportedFirefoxVersion(version: string | null): void {
  if (version !== null && compareVersions(version, MIN_SUPPORTED_FIREFOX_VERSION) < 0) {
    throw new Error(
      `Firefox ${version} is not supported. Firefox MCP requires Firefox ${MIN_SUPPORTED_FIREFOX_VERSION} or later.`
    );
  }
}
