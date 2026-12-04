/**
 * What a shared Firefox's broker and its clients agree on: where the broker
 * listens, how a client attaches, and which browsing contexts a BiDi message
 * is about.
 *
 * Firefox accepts one WebDriver session at a time, so MCP servers that share a
 * Firefox cannot each connect to it. One broker process holds the session and
 * relays WebDriver BiDi for every server; each server sees only its own windows.
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FirefoxLaunchOptions } from '../types.js';
import { homeRoot } from '../../utils/paths.js';

/** Bumped when the attach handshake or the relay rules change incompatibly. */
export const BROKER_PROTOCOL = 1;

/** Environment variable holding the BrokerConfig JSON of a process started as a broker. */
export const BROKER_ENV = 'FIREFOX_MCP_BROKER';

export const ATTACH_METHOD = 'broker.attach';

/** Seconds a shared Firefox stays open after its last client left. */
export const DEFAULT_LINGER_SECONDS = 10;

export interface BrokerConfig {
  socketPath: string;
  options: FirefoxLaunchOptions;
  lingerMs: number;
}

export interface AttachParams {
  protocol: number;
  pid: number;
  options: FirefoxLaunchOptions;
}

export interface AttachResult {
  protocol: number;
  brokerPid: number;
  capabilities: Record<string, unknown>;
  firefoxVersion: string | null;
  logFilePath?: string;
  binaryPath?: string;
  warning: string | null;
}

/** An error reply in the shape of a WebDriver BiDi error response. */
export class BrokerError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** The profile as its sharers must agree on it: symlinks and relative segments resolved. */
export function profileKey(profilePath: string): string {
  const absolute = resolve(profilePath);
  try {
    return existsSync(absolute) ? realpathSync(absolute) : absolute;
  } catch {
    return absolute;
  }
}

/**
 * Socket of the broker for a profile. It lives in the user's runtime directory
 * when there is one, which only the user can enter, and next to the server's
 * other data otherwise.
 */
export function brokerSocketPath(
  profilePath: string,
  runtimeDir = process.env.XDG_RUNTIME_DIR
): string {
  const id = createHash('sha256').update(profileKey(profilePath)).digest('hex').slice(0, 16);
  const dir = runtimeDir ? join(runtimeDir, 'firefox-mcp') : homeRoot();
  return join(dir, `broker-${id}.sock`);
}

/** Launch options that cannot differ between the clients of one Firefox. */
const SHARED_LAUNCH_OPTIONS = [
  'firefoxPath',
  'headless',
  'args',
  'env',
  'prefs',
  'acceptInsecureCerts',
] as const satisfies ReadonlyArray<keyof FirefoxLaunchOptions>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  // An unset option and its off value launch the same Firefox.
  return JSON.stringify(value ?? false);
}

/** Names of the launch options a client asked for that the running Firefox was not started with. */
export function differingLaunchOptions(
  running: FirefoxLaunchOptions,
  requested: FirefoxLaunchOptions
): string[] {
  return SHARED_LAUNCH_OPTIONS.filter((name) => {
    const empty = (value: unknown) =>
      value === undefined ||
      value === false ||
      (typeof value === 'object' && value !== null && Object.keys(value).length === 0);
    if (empty(running[name]) && empty(requested[name])) {
      return false;
    }
    return canonical(running[name]) !== canonical(requested[name]);
  });
}

type Params = Record<string, unknown>;

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** Browsing contexts a command acts on or refers to. */
export function commandContexts(params: Params | undefined): string[] {
  if (!params) {
    return [];
  }
  const found: unknown[] = [params.context, params.referenceContext, params.root];
  if (Array.isArray(params.contexts)) {
    found.push(...(params.contexts as unknown[]));
  }
  const target = params.target;
  if (target && typeof target === 'object') {
    found.push((target as Params).context);
  }
  return found.filter(isString);
}

/** Browsing context an event happened in, when it names one. */
export function eventContext(params: Params | undefined): string | null {
  if (!params) {
    return null;
  }
  if (isString(params.context)) {
    return params.context;
  }
  const source = params.source;
  if (source && typeof source === 'object' && isString((source as Params).context)) {
    return (source as Params).context as string;
  }
  return null;
}

/** Whether a set of subscribed names covers an event: by its full name or by its module. */
export function isSubscribed(subscribed: ReadonlySet<string>, event: string): boolean {
  if (subscribed.has(event)) {
    return true;
  }
  const dot = event.lastIndexOf('.');
  return dot > 0 && subscribed.has(event.slice(0, dot));
}

/** Text of a message received from a `ws` socket. */
export function rawText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString();
  }
  return Buffer.isBuffer(data) ? data.toString() : Buffer.from(data).toString();
}
