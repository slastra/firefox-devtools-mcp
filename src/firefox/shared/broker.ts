/**
 * The process that owns a shared Firefox.
 *
 * It launches Firefox, keeps the single WebDriver session Firefox allows, and
 * relays WebDriver BiDi between Firefox and every MCP server attached to its
 * socket. Each client owns the windows it opened: it sees their tabs and
 * receives their events, and nothing of the other clients'.
 */

import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect as netConnect } from 'node:net';
import { dirname } from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Browser, BrowsingContext } from 'webdriver-bidi-protocol';
import type { WebDriver } from 'selenium-webdriver';
import { FirefoxCore } from '../core.js';
import { PROFILE_IN_USE } from '../profile-lock.js';
import { log, logDebug } from '../../utils/logger.js';
import {
  ATTACH_METHOD,
  BROKER_PROTOCOL,
  BrokerError,
  commandContexts,
  differingLaunchOptions,
  eventContext,
  isSubscribed,
  rawText,
  type AttachParams,
  type AttachResult,
  type BrokerConfig,
} from './protocol.js';

type Params = Record<string, unknown>;

interface BidiMessage {
  id?: number;
  type?: string;
  method?: string;
  params?: Params;
  result?: unknown;
  error?: string;
  message?: string;
}

interface ContextEntry {
  window: string;
  parent: string | null;
}

// Screenshots and response bodies travel as base64 inside one message.
const MAX_PAYLOAD_BYTES = 1024 * 1024 * 1024;
const SOCKET_OPEN = 1;
const PROFILE_RELEASE_TIMEOUT_MS = 8000;

const CONTEXT_CREATED = 'browsingContext.contextCreated';
const CONTEXT_DESTROYED = 'browsingContext.contextDestroyed';

/** Commands that would end the session for every client. */
const SESSION_ENDING_METHODS = new Set(['session.end', 'session.new', 'browser.close']);

/** What a client added for the whole browser, and the command that takes it back. */
const UNDO: Record<string, { key: string; method: string }> = {
  'network.addDataCollector': { key: 'collector', method: 'network.removeDataCollector' },
  'network.addIntercept': { key: 'intercept', method: 'network.removeIntercept' },
  'script.addPreloadScript': { key: 'script', method: 'script.removePreloadScript' },
};

class BrokerClient {
  attached = false;
  /** Event names per subscription id. */
  readonly subscriptions = new Map<string, Set<string>>();
  /** Every event name the client is subscribed to. */
  events = new Set<string>();
  /** Commands to send when the client leaves. */
  readonly undo: Array<{ method: string; params: Params }> = [];
  /** Top-level context of the last command, where the next tab opens. */
  lastContext: string | null = null;

  constructor(
    readonly id: number,
    private readonly socket: WebSocket
  ) {}

  send(message: BidiMessage): void {
    this.sendRaw(JSON.stringify(message));
  }

  isOpen(): boolean {
    return this.socket.readyState === SOCKET_OPEN;
  }

  sendRaw(data: string): void {
    if (this.isOpen()) {
      this.socket.send(data);
    }
  }

  refreshEvents(): void {
    this.events = new Set([...this.subscriptions.values()].flatMap((names) => [...names]));
  }

  disconnect(): void {
    this.socket.terminate();
  }
}

export class Broker {
  private readonly core: FirefoxCore;
  private readonly http: Server = createServer();
  private readonly server = new WebSocketServer({
    server: this.http,
    maxPayload: MAX_PAYLOAD_BYTES,
  });
  private upstream: WebSocket | null = null;
  private ready: Promise<void> = Promise.resolve();
  private nextRequestId = 1;
  private nextClientId = 1;
  private nextSubscriptionId = 1;
  private readonly pending = new Map<number, (reply: BidiMessage) => void>();
  private readonly clients = new Set<BrokerClient>();
  /** Owner of each window; null once its owner left. Windows nobody opened through the broker are absent. */
  private readonly windows = new Map<string, BrokerClient | null>();
  private readonly contexts = new Map<string, ContextEntry>();
  /** Event names Firefox was asked to send. */
  private readonly subscribed = new Set<string>();
  private initialWindowsAdopted = false;
  private creatingWindowFor: BrokerClient | null = null;
  private windowQueue: Promise<unknown> = Promise.resolve();
  /** Window Firefox treats as focused, as far as the broker knows. */
  private activeWindow: string | null = null;
  private lingerTimer: NodeJS.Timeout | undefined;
  private shuttingDown = false;
  private resolveClosed: () => void = () => {};
  /** Settles once the broker has shut down. */
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(private readonly config: BrokerConfig) {
    this.core = new FirefoxCore(config.options);
  }

  /**
   * Take the socket and launch Firefox. Returns false when another broker
   * already serves the profile.
   */
  async start(): Promise<boolean> {
    if (!(await this.listen())) {
      return false;
    }
    this.server.on('connection', (socket) => this.accept(socket));
    this.ready = this.launch();
    this.ready.then(
      () => this.startLinger(),
      (error: unknown) => {
        log(`Firefox did not start: ${error instanceof Error ? error.message : String(error)}`);
        // Leave time for the waiting clients to receive the reason.
        setTimeout(() => void this.shutdown('Firefox did not start'), 500);
      }
    );
    return true;
  }

  private async listen(): Promise<boolean> {
    const { socketPath } = this.config;
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.http.once('error', reject);
          this.http.listen(socketPath, () => {
            this.http.off('error', reject);
            resolve();
          });
        });
        chmodSync(socketPath, 0o600);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
          throw error;
        }
        if (await acceptsConnections(socketPath)) {
          return false;
        }
        // Left behind by a broker that did not exit cleanly.
        try {
          unlinkSync(socketPath);
        } catch {
          // Removed in the meantime.
        }
      }
    }
    return false;
  }

  private async launch(): Promise<void> {
    const driver = await this.connectOnceProfileIsFree();
    // Typed as a browser WebSocket, but it is the `ws` one.
    const socket = (await driver.getBidi()).socket as unknown as WebSocket;
    await opened(socket);
    this.upstream = socket;
    socket.on('message', (data: RawData) => this.onUpstreamMessage(data));
    socket.on('close', () => void this.shutdown('Firefox closed the connection'));
    await this.call('session.subscribe', { events: [CONTEXT_CREATED, CONTEXT_DESTROYED] });
    this.subscribed.add(CONTEXT_CREATED).add(CONTEXT_DESTROYED);
    await this.refreshTree();
    log(`Shared Firefox ${this.core.getFirefoxVersion() ?? ''} ready`);
  }

  /**
   * A broker that just shut down may still be closing its Firefox, which holds
   * the profile until it has exited.
   */
  private async connectOnceProfileIsFree(): Promise<WebDriver> {
    const deadline = Date.now() + PROFILE_RELEASE_TIMEOUT_MS;
    for (;;) {
      try {
        return await this.core.connect();
      } catch (error) {
        const held = error instanceof Error && error.message.includes(PROFILE_IN_USE);
        if (!held || Date.now() >= deadline) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  // --------------------------------------------------------------------------
  // Firefox side
  // --------------------------------------------------------------------------

  private request(method: string, params: Params, onReply: (reply: BidiMessage) => void): void {
    const upstream = this.upstream;
    if (upstream?.readyState !== SOCKET_OPEN) {
      onReply({ type: 'error', error: 'unknown error', message: 'Firefox is not connected' });
      return;
    }
    const id = this.nextRequestId++;
    this.pending.set(id, onReply);
    upstream.send(JSON.stringify({ id, method, params }));
  }

  private call<T = unknown>(method: string, params: Params = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      this.request(method, params, (reply) => {
        if (reply.error !== undefined) {
          reject(new BrokerError(reply.error, reply.message ?? ''));
        } else {
          resolve(reply.result as T);
        }
      });
    });
  }

  private onUpstreamMessage(data: RawData): void {
    const raw = rawText(data);
    let message: BidiMessage;
    try {
      message = JSON.parse(raw) as BidiMessage;
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const onReply = this.pending.get(message.id);
      this.pending.delete(message.id);
      onReply?.(message);
    } else if (message.type === 'event' && message.method) {
      this.onEvent(message.method, message.params ?? {}, raw);
    }
  }

  /**
   * Hand an event to the client owning the window it happened in. Runs in the
   * order Firefox sent messages, so a client receives events and replies in
   * that same order.
   */
  private onEvent(method: string, params: Params, raw: string): void {
    let window: string | undefined;
    if (method === CONTEXT_CREATED) {
      this.onContextCreated(params as unknown as BrowsingContext.Info);
      window = this.contexts.get(params.context as string)?.window;
    } else if (method === CONTEXT_DESTROYED) {
      const info = params as unknown as BrowsingContext.Info;
      window = this.contexts.get(info.context)?.window ?? info.clientWindow;
      this.forget(info);
    } else {
      const context = eventContext(params);
      window = context ? this.contexts.get(context)?.window : undefined;
    }
    const owner = window === undefined ? undefined : this.windows.get(window);
    if (owner && isSubscribed(owner.events, method)) {
      owner.sendRaw(raw);
    }
    if (method === CONTEXT_DESTROYED && window !== undefined && !this.hasTabs(window)) {
      this.windows.delete(window);
      if (this.activeWindow === window) {
        this.activeWindow = null;
      }
    }
  }

  private onContextCreated(info: BrowsingContext.Info): void {
    this.index(info, info.parent ?? null);
    const window = this.contexts.get(info.context)?.window;
    if (window === undefined || this.windows.has(window)) {
      return;
    }
    // A window a page opened belongs with the page; otherwise it is the window
    // being created for a client, when there is one.
    const openerOwner = info.originalOpener ? this.ownerOf(info.originalOpener) : null;
    const owner = openerOwner ?? this.creatingWindowFor;
    if (owner) {
      this.windows.set(window, owner);
    }
  }

  private index(info: BrowsingContext.Info, parent: string | null): void {
    const window = info.clientWindow ?? (parent ? this.contexts.get(parent)?.window : undefined);
    if (window !== undefined) {
      this.contexts.set(info.context, { window, parent });
    }
    info.children?.forEach((child) => this.index(child, info.context));
  }

  private forget(info: BrowsingContext.Info): void {
    this.contexts.delete(info.context);
    info.children?.forEach((child) => this.forget(child));
    for (const [context, entry] of this.contexts) {
      if (entry.parent === info.context) {
        this.forget({ context } as BrowsingContext.Info);
      }
    }
  }

  private async refreshTree(root?: string): Promise<void> {
    const { contexts } = await this.call<BrowsingContext.GetTreeResult>(
      'browsingContext.getTree',
      root ? { root } : {}
    );
    contexts.forEach((info) => this.index(info, info.parent ?? null));
  }

  private hasTabs(window: string): boolean {
    return this.tabsOf((candidate) => candidate === window).length > 0;
  }

  /** Top-level contexts of the windows that match. */
  private tabsOf(matches: (window: string) => boolean): string[] {
    return [...this.contexts]
      .filter(([, entry]) => entry.parent === null && matches(entry.window))
      .map(([context]) => context);
  }

  private topOf(context: string): string {
    let current = context;
    for (let depth = 0; depth < 64; depth++) {
      const parent = this.contexts.get(current)?.parent;
      if (!parent) {
        break;
      }
      current = parent;
    }
    return current;
  }

  /** Owner of a context's window: undefined for a context or window the broker does not track. */
  private ownerOf(context: string): BrokerClient | null | undefined {
    const entry = this.contexts.get(context);
    return entry ? this.windows.get(entry.window) : undefined;
  }

  // --------------------------------------------------------------------------
  // Client side
  // --------------------------------------------------------------------------

  private accept(socket: WebSocket): void {
    const client = new BrokerClient(this.nextClientId++, socket);
    socket.on('message', (data: RawData) => void this.onClientMessage(client, data));
    socket.on('close', () => void this.detach(client));
    socket.on('error', (error) => logDebug(`Client ${client.id} socket error: ${error.message}`));
  }

  private async onClientMessage(client: BrokerClient, data: RawData): Promise<void> {
    let message: BidiMessage;
    try {
      message = JSON.parse(rawText(data)) as BidiMessage;
    } catch {
      return;
    }
    const { id, method } = message;
    if (typeof id !== 'number' || typeof method !== 'string') {
      return;
    }
    const params = message.params ?? {};
    try {
      if (method === ATTACH_METHOD) {
        const result = await this.attach(client, params as unknown as AttachParams);
        client.send({ type: 'success', id, result });
        return;
      }
      if (!client.attached) {
        throw new BrokerError('invalid session id', `Send ${ATTACH_METHOD} first`);
      }
      await this.relay(client, id, method, params);
    } catch (error) {
      client.send({
        type: 'error',
        id,
        error: error instanceof BrokerError ? error.code : 'unknown error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async relay(
    client: BrokerClient,
    id: number,
    method: string,
    params: Params
  ): Promise<void> {
    if (SESSION_ENDING_METHODS.has(method)) {
      throw new BrokerError(
        'unsupported operation',
        `${method} is not available: this Firefox is shared with other sessions`
      );
    }
    for (const context of commandContexts(params)) {
      const owner = this.ownerOf(context);
      if (owner !== undefined && owner !== client) {
        throw new BrokerError(
          'no such frame',
          `Browsing context ${context} belongs to another session sharing this Firefox`
        );
      }
    }
    if (typeof params.context === 'string' && this.contexts.has(params.context)) {
      client.lastContext = this.topOf(params.context);
    }

    switch (method) {
      case 'session.subscribe':
        client.send({ type: 'success', id, result: await this.subscribe(client, params) });
        return;
      case 'session.unsubscribe':
        this.unsubscribe(client, params);
        client.send({ type: 'success', id, result: {} });
        return;
      case 'browsingContext.create':
        client.send({ type: 'success', id, result: await this.create(client, params) });
        return;
      case 'browsingContext.getTree':
        this.forward(client, id, method, params, (result) =>
          this.ownTree(client, result as BrowsingContext.GetTreeResult, params)
        );
        return;
      case 'browser.getClientWindows':
        this.forward(client, id, method, params, (result) => ({
          clientWindows: (result as Browser.GetClientWindowsResult).clientWindows.filter(
            ({ clientWindow }) => this.windows.get(clientWindow) === client
          ),
        }));
        return;
      case 'browsingContext.activate':
        this.forward(client, id, method, params, (result) => {
          this.activeWindow = this.contexts.get(params.context as string)?.window ?? null;
          return result;
        });
        return;
      case 'browsingContext.close':
        this.activeWindow = null;
        this.forward(client, id, method, params);
        return;
      case 'input.performActions':
        await this.focusWindowOf(params.context);
        this.forward(client, id, method, params);
        return;
      default:
        this.forward(client, id, method, params, (result) => {
          const undo = UNDO[method];
          const handle = undo ? (result as Params | undefined)?.[undo.key] : undefined;
          if (undo && typeof handle === 'string') {
            client.undo.push({ method: undo.method, params: { [undo.key]: handle } });
          }
          return result;
        });
    }
  }

  /**
   * Send a command to Firefox and its reply to the client. The reply is sent
   * from the message handler itself, so it cannot overtake an earlier event.
   */
  private forward(
    client: BrokerClient,
    id: number,
    method: string,
    params: Params,
    transform?: (result: unknown) => unknown
  ): void {
    this.request(method, params, (reply) => {
      if (reply.error !== undefined || !transform) {
        client.send({ ...reply, id });
      } else {
        client.send({ ...reply, id, result: transform(reply.result) });
      }
    });
  }

  private async attach(client: BrokerClient, params: AttachParams): Promise<AttachResult> {
    if (params.protocol !== BROKER_PROTOCOL) {
      throw new BrokerError(
        'session not created',
        `The shared Firefox is served by another version of this server (broker pid ${process.pid}, ` +
          `protocol ${BROKER_PROTOCOL}, this client ${params.protocol}). It exits once the ` +
          'sessions using it have ended; stop that process to switch sooner.'
      );
    }
    try {
      await this.ready;
    } catch (error) {
      throw new BrokerError(
        'session not created',
        error instanceof Error ? error.message : String(error)
      );
    }
    if (!client.isOpen()) {
      // It gave up while Firefox was starting, and its close event has passed.
      throw new BrokerError('session not created', 'The client disconnected');
    }
    clearTimeout(this.lingerTimer);
    client.attached = true;
    this.clients.add(client);

    if (!this.initialWindowsAdopted) {
      // The windows Firefox started with go to the first client.
      this.initialWindowsAdopted = true;
      for (const context of this.tabsOf((window) => !this.windows.has(window))) {
        this.windows.set(this.contexts.get(context)!.window, client);
      }
    }
    // Windows of the sessions that ended while Firefox lingered are closed, once
    // this client has a window of its own to keep Firefox open.
    const orphans = [...this.windows].filter(([, owner]) => owner === null).map(([w]) => w);
    if (orphans.length > 0) {
      await this.create(client, { type: 'window' });
      await this.closeWindows(orphans);
    }

    const capabilities = this.core.getCapabilities();
    const differing = differingLaunchOptions(this.config.options, params.options);
    log(`Client ${client.id} attached (pid ${params.pid}), ${this.clients.size} in total`);
    return {
      protocol: BROKER_PROTOCOL,
      brokerPid: process.pid,
      capabilities: Object.fromEntries(
        [...capabilities.keys()].map((key) => [key, capabilities.get(key) as unknown])
      ),
      firefoxVersion: this.core.getFirefoxVersion(),
      ...(this.core.getLogFilePath() ? { logFilePath: this.core.getLogFilePath()! } : {}),
      ...(this.core.getDetectedBinaryPath()
        ? { binaryPath: this.core.getDetectedBinaryPath()! }
        : {}),
      warning:
        differing.length > 0
          ? `This Firefox is shared and was started by another session with different options ` +
            `(${differing.join(', ')}). The options of this session apply once every session ` +
            'sharing it has ended.'
          : this.core.getAndClearProfileWarning(),
    };
  }

  private async detach(client: BrokerClient): Promise<void> {
    if (!this.clients.delete(client) || this.shuttingDown) {
      return;
    }
    log(`Client ${client.id} left, ${this.clients.size} remaining`);
    for (const { method, params } of client.undo) {
      this.call(method, params).catch(() => {});
    }
    const owned = [...this.windows].filter(([, owner]) => owner === client).map(([w]) => w);
    owned.forEach((window) => this.windows.set(window, null));
    if (this.clients.size === 0) {
      // Closing the last windows would close Firefox; they go with it, or when
      // the next client arrives.
      this.startLinger();
    } else {
      await this.closeWindows(owned);
    }
  }

  private async closeWindows(windows: string[]): Promise<void> {
    const tabs = this.tabsOf((window) => windows.includes(window));
    await Promise.all(
      tabs.map((context) =>
        this.call('browsingContext.close', { context }).catch((error: unknown) =>
          logDebug(`Could not close ${context}`, error)
        )
      )
    );
  }

  private async subscribe(client: BrokerClient, params: Params): Promise<{ subscription: string }> {
    const events = Array.isArray(params.events)
      ? (params.events as unknown[]).filter((name): name is string => typeof name === 'string')
      : [];
    const missing = events.filter((name) => !isSubscribed(this.subscribed, name));
    if (missing.length > 0) {
      await this.call('session.subscribe', { events: missing });
      missing.forEach((name) => this.subscribed.add(name));
    }
    const subscription = `shared-${client.id}-${this.nextSubscriptionId++}`;
    client.subscriptions.set(subscription, new Set(events));
    client.refreshEvents();
    return { subscription };
  }

  /** Firefox keeps sending the events, as other clients may want them. */
  private unsubscribe(client: BrokerClient, params: Params): void {
    if (Array.isArray(params.subscriptions)) {
      (params.subscriptions as unknown[]).forEach((id) =>
        client.subscriptions.delete(id as string)
      );
    }
    if (Array.isArray(params.events)) {
      for (const names of client.subscriptions.values()) {
        (params.events as unknown[]).forEach((name) => names.delete(name as string));
      }
    }
    client.refreshEvents();
  }

  /**
   * A tab opens in a window of the client, which Firefox would otherwise put
   * in whichever window is focused. A client without a window gets one.
   */
  private async create(
    client: BrokerClient,
    params: Params
  ): Promise<BrowsingContext.CreateResult> {
    let request = params;
    let newWindow = params.type === 'window';
    if (!newWindow && typeof params.referenceContext !== 'string') {
      const reference = this.referenceFor(client);
      if (reference) {
        request = { ...params, referenceContext: reference };
      } else {
        request = { ...params, type: 'window' };
        newWindow = true;
      }
    }
    const run = async () => {
      if (newWindow) {
        this.creatingWindowFor = client;
      }
      let result: BrowsingContext.CreateResult;
      try {
        result = await this.call<BrowsingContext.CreateResult>('browsingContext.create', request);
      } finally {
        if (newWindow) {
          this.creatingWindowFor = null;
        }
      }
      if (!this.contexts.has(result.context)) {
        await this.refreshTree(result.context);
      }
      const window = this.contexts.get(result.context)?.window;
      if (window !== undefined) {
        if (!this.windows.get(window)) {
          this.windows.set(window, client);
        }
        // A new window takes the focus; whether a new tab moves it is up to Firefox.
        this.activeWindow = newWindow ? window : null;
      }
      return result;
    };
    if (!newWindow) {
      return await run();
    }
    // One at a time, so a window appearing meanwhile is the one being created.
    const created = this.windowQueue.then(run, run);
    this.windowQueue = created.catch(() => {});
    return await created;
  }

  private referenceFor(client: BrokerClient): string | undefined {
    const last = client.lastContext;
    if (last && this.contexts.get(last)?.parent === null && this.ownerOf(last) === client) {
      return last;
    }
    return this.tabsOf((window) => this.windows.get(window) === client)[0];
  }

  private ownTree(
    client: BrokerClient,
    result: BrowsingContext.GetTreeResult,
    params: Params
  ): BrowsingContext.GetTreeResult {
    // The chrome scope lists windows, not tabs: hide only those known to be another client's.
    const chrome = params['moz:scope'] === 'chrome';
    if (!chrome) {
      result.contexts.forEach((info) => this.index(info, info.parent ?? null));
    }
    return {
      contexts: result.contexts.filter((info) => {
        const owner = this.windows.get(info.clientWindow);
        return owner === client || (chrome && owner === undefined);
      }),
    };
  }

  /**
   * Firefox sends focus and blur events only in its focused window. With
   * several windows, focus the one about to receive input.
   */
  private async focusWindowOf(context: unknown): Promise<void> {
    if (typeof context !== 'string' || this.windows.size < 2) {
      return;
    }
    const top = this.topOf(context);
    const window = this.contexts.get(top)?.window;
    if (window === undefined || window === this.activeWindow) {
      return;
    }
    try {
      await this.call('browsingContext.activate', { context: top });
      this.activeWindow = window;
    } catch (error) {
      logDebug(`Could not focus the window of ${top}`, error);
    }
  }

  // --------------------------------------------------------------------------
  // Lifetime
  // --------------------------------------------------------------------------

  private startLinger(): void {
    clearTimeout(this.lingerTimer);
    if (this.clients.size > 0) {
      return;
    }
    this.lingerTimer = setTimeout(() => {
      if (this.clients.size === 0) {
        void this.shutdown('no session is using Firefox');
      }
    }, this.config.lingerMs);
  }

  async shutdown(reason: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    clearTimeout(this.lingerTimer);
    log(`Closing the shared Firefox: ${reason}`);
    for (const onReply of this.pending.values()) {
      onReply({ type: 'error', error: 'unknown error', message: 'The shared Firefox closed' });
    }
    this.pending.clear();
    this.clients.forEach((client) => client.disconnect());
    this.server.clients.forEach((socket) => socket.terminate());
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
    try {
      unlinkSync(this.config.socketPath);
    } catch {
      // Already removed.
    }
    await this.core.close();
    this.resolveClosed();
  }
}

function opened(socket: WebSocket): Promise<void> {
  if (socket.readyState === SOCKET_OPEN) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
}

function acceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = netConnect(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

/** Run a broker until its Firefox closes. Resolves at once when another broker serves the profile. */
export async function runBroker(config: BrokerConfig): Promise<void> {
  const broker = new Broker(config);
  if (!(await broker.start())) {
    log('Another broker already serves this profile');
    return;
  }
  process.title = 'firefox-mcp-broker';
  log(`Broker ${process.pid} listening on ${config.socketPath}`);
  const stop = (reason: string) => void broker.shutdown(reason);
  process.on('SIGTERM', () => stop('received SIGTERM'));
  process.on('SIGINT', () => stop('received SIGINT'));
  // Firefox must not be left running without a broker: it would keep the profile.
  process.on('uncaughtException', (error) => stop(`uncaught error: ${error.stack ?? error}`));
  process.on('unhandledRejection', (reason) => stop(`unhandled rejection: ${String(reason)}`));
  await broker.closed;
}
