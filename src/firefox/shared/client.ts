/**
 * Connection of an MCP server to a shared Firefox: attaches to the broker of
 * the profile, starting it when none is running.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Capabilities } from 'selenium-webdriver';
import WebSocket from 'ws';
import type { BiDiSocketSource } from '../bidi.js';
import type { FirefoxLaunchOptions } from '../types.js';
import { log, logDebug } from '../../utils/logger.js';
import { logsDir } from '../../utils/paths.js';
import {
  ATTACH_METHOD,
  BROKER_ENV,
  BROKER_PROTOCOL,
  DEFAULT_LINGER_SECONDS,
  brokerSocketPath,
  rawText,
  type AttachParams,
  type AttachResult,
  type BrokerConfig,
} from './protocol.js';

const MAX_PAYLOAD_BYTES = 1024 * 1024 * 1024;
const BROKER_START_TIMEOUT_MS = 20_000;
// Covers a Firefox launch, which the first client waits for.
const ATTACH_TIMEOUT_MS = 120_000;
const CONNECT_ATTEMPTS = 3;

/** The broker closed the connection before answering, as it does while it shuts down. */
class BrokerGoneError extends Error {}

function openSocket(socketPath: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws+unix://${socketPath}:/`, { maxPayload: MAX_PAYLOAD_BYTES });
    socket.once('open', () => {
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function startBroker(config: BrokerConfig): ChildProcess {
  const entry = process.argv[1];
  if (!entry) {
    throw new Error('Cannot start the shared Firefox: the path of this server is unknown.');
  }
  const dir = logsDir();
  mkdirSync(dir, { recursive: true });
  const output = openSync(join(dir, `${basename(config.socketPath, '.sock')}.log`), 'a');
  try {
    // Detached, so Firefox outlives the session that happened to start it.
    const child = spawn(process.execPath, [...process.execArgv, entry], {
      detached: true,
      stdio: ['ignore', output, output],
      env: { ...process.env, [BROKER_ENV]: JSON.stringify(config) },
    });
    child.unref();
    return child;
  } finally {
    closeSync(output);
  }
}

async function waitForBroker(socketPath: string, broker: ChildProcess): Promise<WebSocket> {
  let failure: string | null = null;
  broker.once('error', (error) => {
    failure = error.message;
  });
  broker.once('exit', (code) => {
    // Exit code 0 means another broker took the profile first; keep trying to reach that one.
    if (code !== 0) {
      failure = `its process exited with code ${code}`;
    }
  });
  const deadline = Date.now() + BROKER_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      return await openSocket(socketPath);
    } catch {
      if (failure) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(
    `Could not start the shared Firefox: ${failure ?? 'its broker did not start listening'}. ` +
      `See ${join(logsDir(), `${basename(socketPath, '.sock')}.log`)}.`
  );
}

function attach(socket: WebSocket, params: AttachParams): Promise<AttachResult> {
  return new Promise((resolve, reject) => {
    const done = (settle: () => void) => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      settle();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error('The shared Firefox did not answer in time.'))),
      ATTACH_TIMEOUT_MS
    );
    const onClose = () => done(() => reject(new BrokerGoneError('The shared Firefox closed.')));
    const onMessage = (data: WebSocket.RawData) => {
      let reply: { id?: number; error?: string; message?: string; result?: AttachResult };
      try {
        reply = JSON.parse(rawText(data)) as typeof reply;
      } catch {
        return;
      }
      if (reply.id !== 0) {
        return;
      }
      if (reply.error !== undefined || !reply.result) {
        done(() => reject(new Error(reply.message || `Shared Firefox error: ${reply.error}`)));
      } else {
        const { result } = reply;
        done(() => resolve(result));
      }
    };
    socket.on('message', onMessage);
    socket.on('close', onClose);
    socket.send(JSON.stringify({ id: 0, method: ATTACH_METHOD, params }));
  });
}

/**
 * Stands in for FirefoxCore when Firefox is shared: same surface, but the BiDi
 * socket leads to the broker, and closing only leaves the shared Firefox.
 */
export class SharedFirefoxCore {
  private socket: WebSocket | null = null;
  private attachment: AttachResult | null = null;
  private capabilities: Capabilities | null = null;
  private profileWarning: string | null = null;

  constructor(private readonly options: FirefoxLaunchOptions) {}

  async connect(): Promise<BiDiSocketSource> {
    const { profilePath } = this.options;
    if (this.options.connectExisting || this.options.androidDevice !== undefined) {
      throw new Error(
        '--shared only applies to a Firefox this server launches: it cannot be combined with ' +
          '--connect-existing or Firefox for Android.'
      );
    }
    if (!profilePath) {
      throw new Error(
        '--shared needs a profile for the sessions to share: pass --profile-path or --auto-profile.'
      );
    }
    if (process.platform === 'win32') {
      throw new Error('--shared is not supported on Windows yet.');
    }

    const { shared: _shared, sharedLinger, startUrl: _startUrl, ...launchOptions } = this.options;
    const config: BrokerConfig = {
      socketPath: brokerSocketPath(profilePath),
      options: launchOptions,
      lingerMs: (sharedLinger ?? DEFAULT_LINGER_SECONDS) * 1000,
    };

    for (let attempt = 1; ; attempt++) {
      let socket: WebSocket;
      try {
        socket = await openSocket(config.socketPath);
        logDebug(`Reached the shared Firefox at ${config.socketPath}`);
      } catch {
        log('Starting the shared Firefox...');
        socket = await waitForBroker(config.socketPath, startBroker(config));
      }
      try {
        this.attachment = await attach(socket, {
          protocol: BROKER_PROTOCOL,
          pid: process.pid,
          options: launchOptions,
        });
        this.socket = socket;
        break;
      } catch (error) {
        socket.terminate();
        if (!(error instanceof BrokerGoneError) || attempt >= CONNECT_ATTEMPTS) {
          throw error;
        }
      }
    }

    const { socket } = this;
    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = null;
      }
    });
    socket.on('error', (error) => logDebug(`Shared Firefox socket error: ${error.message}`));
    this.capabilities = new Capabilities(this.attachment.capabilities);
    this.profileWarning = this.attachment.warning;
    log(`Attached to the shared Firefox (broker pid ${this.attachment.brokerPid})`);
    return { getBidi: () => Promise.resolve({ socket }) };
  }

  isConnected(): boolean {
    return this.socket !== null;
  }

  getCapabilities(): Capabilities {
    if (!this.socket || !this.capabilities) {
      throw new Error('Driver not connected');
    }
    return this.capabilities;
  }

  getFirefoxVersion(): string | null {
    return this.attachment?.firefoxVersion ?? null;
  }

  getLogFilePath(): string | undefined {
    return this.socket ? this.attachment?.logFilePath : undefined;
  }

  getAndClearProfileWarning(): string | null {
    const warning = this.profileWarning;
    this.profileWarning = null;
    return warning;
  }

  getOptions(): FirefoxLaunchOptions {
    return this.options;
  }

  getDetectedBinaryPath(): string | undefined {
    return this.attachment?.binaryPath;
  }

  /** Leave the shared Firefox. The broker closes this session's windows. */
  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.capabilities = null;
    this.profileWarning = null;
    if (!socket) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        socket.terminate();
        resolve();
      }, 1000);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.close();
    });
    log('Left the shared Firefox');
  }
}
