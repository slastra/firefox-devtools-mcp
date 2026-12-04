import { version } from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  CallToolRequest,
} from '@modelcontextprotocol/sdk/types.js';

import { SERVER_NAME, SERVER_VERSION } from './config/constants.js';
import { log, logError, logDebug, setupLogFile, flushLogs } from './utils/logger.js';
import { parsePrefs } from './cli.js';
import { defaultProfileDir, migrateHomeRoot } from './utils/paths.js';
import type { parseArguments } from './cli.js';
import { FirefoxDevTools } from './firefox/index.js';
import type { FirefoxLaunchOptions } from './firefox/types.js';
import { buildToolset } from './tools/registry.js';
import { PROFILE_IN_USE } from './firefox/profile-lock.js';
import { BROKER_ENV, type BrokerConfig } from './firefox/shared/protocol.js';
import { errorResponse } from './utils/response-helpers.js';

type Args = ReturnType<typeof parseArguments>;

// Validate Node.js version
const [major] = version.substring(1).split('.').map(Number);
if (!major || major < 20) {
  console.error(`Node ${version} is not supported. Please use Node.js >=20.`);
  process.exit(1);
}

// Set by run() before the server starts; initialized to satisfy the type checker.
export let args = {} as Args;

// Global context (lazy initialized on first tool call)
let firefox: FirefoxDevTools | null = null;
let nextLaunchOptions: FirefoxLaunchOptions | null = null;
let existingFirefoxReconnectOptions: FirefoxLaunchOptions | null = null;
// Warning generated during Firefox startup, surfaced in the first tool response.
let pendingWarning: string | null = null;
// A connection being made; concurrent first tool calls wait on it instead of launching another.
let connecting: Promise<FirefoxDevTools> | null = null;
// Whether the last connected session was restricted to a container. Kept after
// a disconnect, as reconnecting to the same Firefox gives the same restriction.
let restrictedSession = false;

/**
 * Reset Firefox instance (used when disconnection is detected).
 * Tries graceful close with a timeout; if it hangs (zombie geckodriver),
 * force-kills the process tree.
 */
export async function resetFirefox(): Promise<void> {
  if (firefox) {
    await firefox.close();
    firefox = null;
  }
  pendingWarning = null;
  log('Firefox instance reset - will reconnect on next tool call');
}

/**
 * How long a session may sit without tool calls before Firefox is released, or null to keep it:
 * a connect-existing session always releases (default 30 minutes), a Firefox this server launched
 * only with --launch-idle-timeout, and never an Android one.
 */
export function idleReleaseMs(
  options: FirefoxLaunchOptions,
  cli: Pick<Args, 'idleTimeout' | 'launchIdleTimeout'>
): number | null {
  let seconds: number;
  if (options.connectExisting === true) {
    seconds = cli.idleTimeout > 0 ? cli.idleTimeout : 30 * 60;
  } else if (!options.androidDevice && cli.launchIdleTimeout > 0) {
    seconds = cli.launchIdleTimeout;
  } else {
    return null;
  }
  // setTimeout fires at once for delays above 2^31 - 1 ms.
  return Math.min(seconds * 1000, 2 ** 31 - 1);
}

export function idleReleaseNote(ms: number, shared = false): string {
  const minutes = Math.round(ms / 60000);
  const idle = minutes >= 1 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
  if (shared) {
    return (
      `[This session's Firefox window was closed after ${idle} without tool calls, and a new ` +
      'one was opened for this call: earlier tabs, UIDs, and console and network logs are gone.]'
    );
  }
  return (
    `[Firefox was closed after ${idle} without tool calls, so other sessions could use its ` +
    'profile, and was launched again for this call: earlier tabs, UIDs, and console and network ' +
    'logs are gone.]'
  );
}

/**
 * Set options for the next Firefox launch
 * Used by restart_firefox tool to change configuration
 */
export function setNextLaunchOptions(options: FirefoxLaunchOptions): void {
  nextLaunchOptions = options;
  existingFirefoxReconnectOptions = null;
  log('Next launch options updated');
}

/**
 * Check if Firefox is currently running (without auto-starting)
 */
export function isFirefoxRunning(): boolean {
  return firefox !== null;
}

/**
 * Get Firefox instance if running, null otherwise (no auto-start)
 */
export function getFirefoxIfRunning(): FirefoxDevTools | null {
  return firefox;
}

export async function getFirefox(): Promise<FirefoxDevTools> {
  if (connecting) {
    return await connecting;
  }
  // If we have an existing instance, verify it's still connected
  if (firefox) {
    const isConnected = await firefox.ensureConnected();
    if (!isConnected) {
      log('Firefox connection lost, reconnecting...');
      await resetFirefox();
    } else {
      return firefox;
    }
  }

  connecting = connectFirefox();
  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

async function connectFirefox(): Promise<FirefoxDevTools> {
  // No existing instance - create new connection
  log('Initializing Firefox DevTools connection...');

  let options: FirefoxLaunchOptions;

  // Use nextLaunchOptions if set (from restart_firefox tool)
  if (nextLaunchOptions) {
    options = nextLaunchOptions;
    nextLaunchOptions = null; // Clear after use
    log('Using custom launch options from restart_firefox');
  } else if (existingFirefoxReconnectOptions) {
    options = existingFirefoxReconnectOptions;
    log('Reconnecting to the previous existing Firefox target');
  } else {
    // Parse environment variables from CLI args (format: KEY=VALUE)
    let envVars: Record<string, string> | undefined;
    if (args.env && Array.isArray(args.env) && args.env.length > 0) {
      envVars = {};
      for (const envStr of args.env as string[]) {
        const [key, ...valueParts] = envStr.split('=');
        if (key && valueParts.length > 0) {
          envVars[key] = valueParts.join('=');
        }
      }
    }

    // Parse preferences from CLI args
    const prefValues = parsePrefs(args.pref);
    const prefs = Object.keys(prefValues).length > 0 ? prefValues : undefined;

    options = {
      firefoxPath: args.firefoxPath ?? undefined,
      headless: args.headless,
      profilePath:
        args.profilePath ?? (args.autoProfile ? defaultProfileDir(args.firefoxPath) : undefined),
      viewport: args.viewport ?? undefined,
      args: (args.firefoxArg as string[] | undefined) ?? undefined,
      startUrl: args.startUrl ?? undefined,
      acceptInsecureCerts: args.acceptInsecureCerts,
      connectExisting: args.connectExisting,
      marionettePort: args.marionettePort,
      lookupMarionettePort: args.lookupMarionettePort,
      env: envVars,
      logFile: args.outputFile ?? undefined,
      prefs,
      androidDevice: args.androidDevice ?? undefined,
      androidPackage: args.androidPackage ?? undefined,
      androidWipeAppData: args.androidWipeAppData,
      captureNetworkBodies: !args.disableNetworkBodyCollection,
      shared: args.shared,
      sharedLinger: args.sharedLinger,
    };
  }

  const instance = new FirefoxDevTools(options);
  firefox = instance;
  try {
    await instance.connect();
    log('Firefox DevTools connection established');
    if (instance.getOptions().connectExisting === true) {
      existingFirefoxReconnectOptions = { ...instance.getOptions() };
    }
    pendingWarning = instance.getAndClearProfileWarning();
    restrictedSession = instance.getRestrictedUserContext() !== null;
    return instance;
  } catch (error) {
    existingFirefoxReconnectOptions = null;
    // Clean up before discarding — ensures the geckodriver process is killed
    // and the Marionette session is released. Without this, a failure during
    // BiDi setup (after the WebDriver session is already established) would
    // leave geckodriver running with an active Marionette session, causing
    // "Connection attempt denied because an active session has been found"
    // on the next connect attempt.
    await instance.close();
    if (firefox === instance) {
      firefox = null;
    }
    throw withIdleHint(error, args.launchIdleTimeout);
  }
}

/**
 * A profile held by another client is usually held by a session like this one, which lets it go
 * once idle; say how long that takes rather than only asking for the session to end.
 */
export function withIdleHint(error: unknown, launchIdleTimeout: number): unknown {
  if (
    !(error instanceof Error) ||
    !(launchIdleTimeout > 0) ||
    !error.message.includes(PROFILE_IN_USE)
  ) {
    return error;
  }
  const minutes = Math.round(launchIdleTimeout / 60);
  const idle = minutes >= 1 ? `${minutes} min` : `${launchIdleTimeout} s`;
  return new Error(
    `${error.message} A session started with the same --launch-idle-timeout closes its Firefox ` +
      `after ${idle} without tool calls, so retrying after that may succeed.`
  );
}

export async function run(
  parseArgsFn: (version: string) => Args,
  importMetaUrl: string,
  // Fail closed: privileged tools must be opted into explicitly (index.moz.ts
  // passes true). A caller that omits this never exposes privileged modules.
  allowPrivileged = false
): Promise<void> {
  // Only run if this entry file is executed directly (not imported as a library).
  // We need to normalize both paths to handle different execution contexts (npx, node, etc.)
  const modulePath = fileURLToPath(importMetaUrl);
  const scriptPath = process.argv[1] ? resolve(process.argv[1]) : '';
  let isMainModule = false;
  try {
    const realModulePath = realpathSync(modulePath);
    const realScriptPath = scriptPath ? realpathSync(scriptPath) : '';
    isMainModule = realModulePath === realScriptPath;
  } catch {
    isMainModule = modulePath === scriptPath;
  }
  if (!isMainModule) {
    return;
  }

  // A server started by another one to own the Firefox they share.
  const brokerConfig = process.env[BROKER_ENV];
  if (brokerConfig) {
    delete process.env[BROKER_ENV];
    const { runBroker } = await import('./firefox/shared/broker.js');
    await runBroker(JSON.parse(brokerConfig) as BrokerConfig);
    process.exit(0);
  }

  args = parseArgsFn(SERVER_VERSION);

  if (args.logFile) {
    setupLogFile(args.logFile);
  }

  migrateHomeRoot();

  // Resolve which tool modules to expose from --tools / --tool-preset (applying
  // deprecated flags and the privileged capability gate) and build their tools.
  const {
    moduleNames,
    warnings,
    toolDefinitions: allTools,
    handlers: toolHandlers,
    unavailableInRestrictedSession,
    instructions,
  } = buildToolset({
    tools: args.tools,
    preset: args.toolPreset,
    enableScript: Boolean(args.enableScript),
    enablePrivilegedContext: Boolean(args.enablePrivilegedContext),
    allowPrivileged,
  });
  for (const warning of warnings) {
    log(warning);
  }
  log(`Enabled tool modules: ${moduleNames.join(', ')}`);

  log(`Starting ${SERVER_NAME} v${SERVER_VERSION}`);
  log(`Node.js ${version}`);

  // Log configuration
  logDebug(`Configuration:`);
  logDebug(`  Headless: ${args.headless}`);
  if (args.firefoxPath) {
    logDebug(`  Firefox Path: ${args.firefoxPath}`);
  }
  if (args.viewport) {
    logDebug(`  Viewport: ${args.viewport.width}x${args.viewport.height}`);
  }

  const mcpServer = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: { listChanged: true },
      },
      instructions,
    }
  );

  const restrictedSessionTools = allTools.filter(
    (tool) => !unavailableInRestrictedSession.has(tool.name)
  );
  let listedRestrictedSession = false;

  // List available tools
  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async () => {
    log('Listing available tools');
    listedRestrictedSession = restrictedSession;
    return {
      tools: restrictedSession ? restrictedSessionTools : allTools,
    };
  });

  const idleOptions = { idleTimeout: args.idleTimeout, launchIdleTimeout: args.launchIdleTimeout };
  let idleTimer: NodeJS.Timeout | undefined;
  // Set when an idle Firefox this server launched was closed, so the next call can say that its
  // tabs and UIDs are gone.
  let releasedAfterMs: number | null = null;
  let disconnecting: Promise<void> | undefined;
  let activeCalls = 0;
  let shuttingDown = false;

  // Handle tool execution
  mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request: CallToolRequest) => {
    const { name, arguments: args } = request.params;
    log(`Executing tool: ${name}`);

    const handler = toolHandlers.get(name);
    if (!handler) {
      throw new Error(`Unknown tool: ${name}`);
    }

    clearTimeout(idleTimer);
    idleTimer = undefined;
    activeCalls++;
    try {
      await disconnecting;
      if (unavailableInRestrictedSession.has(name)) {
        // The restriction is only known once connected, and can change after a
        // restart. Connect only once: a second attempt would drop the options of
        // a restart, or prompt the user again in connect-existing mode.
        try {
          await getFirefox();
        } catch (error) {
          return errorResponse(error instanceof Error ? error : String(error));
        }
        if (restrictedSession) {
          return errorResponse(`${name} is not available in a session restricted to a container.`);
        }
      }
      const result = await handler(args);
      if (releasedAfterMs !== null && firefox) {
        result.content.unshift({
          type: 'text',
          text: idleReleaseNote(releasedAfterMs, firefox.getOptions().shared === true),
        });
        releasedAfterMs = null;
      }
      if (pendingWarning) {
        // Return as isError so that agents acting as MCP clients (e.g. Claude)
        // surface the message to the user.
        // Also note the operation completed so the agent does not retry.
        const operationNote =
          result.content[0]?.type === 'text'
            ? `\n\n[Note: The operation also completed — ${result.content[0].text}]`
            : '';
        const warning = pendingWarning;
        pendingWarning = null;
        return errorResponse(`${warning}${operationNote}`);
      }
      return result;
    } catch (error) {
      logError(`Error executing tool ${name}`, error);
      throw error;
    } finally {
      // The tool list is only known once a tool call connected to Firefox.
      if (restrictedSession !== listedRestrictedSession) {
        listedRestrictedSession = restrictedSession;
        mcpServer.server
          .sendToolListChanged()
          .catch((error) => logError('Error sending tool list change', error));
      }
      activeCalls--;
      const releaseMs = firefox ? idleReleaseMs(firefox.getOptions(), idleOptions) : null;
      if (!shuttingDown && activeCalls === 0 && releaseMs !== null) {
        const launched = firefox?.getOptions().connectExisting !== true;
        idleTimer = setTimeout(() => {
          idleTimer = undefined;
          if (launched) {
            log(`Closing Firefox after ${Math.round(releaseMs / 1000)} s without tool calls`);
            releasedAfterMs = releaseMs;
          }
          disconnecting = resetFirefox()
            .catch((error) => logError('Error disconnecting idle Firefox session', error))
            .finally(() => {
              disconnecting = undefined;
            });
        }, releaseMs);
        idleTimer.unref();
      }
    }
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  log('Firefox MCP server running on stdio');
  log('Ready to accept tool requests');

  // Clean up the Marionette session so Firefox accepts new connections.
  // Without this, the session stays locked after the MCP client disconnects.
  const cleanup = async () => {
    shuttingDown = true;
    clearTimeout(idleTimer);
    await disconnecting;
    await resetFirefox();
    await mcpServer.close();
    await flushLogs().catch(() => {});
    process.exit(0);
  };
  const onSignal = () => void cleanup();
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  // StdioServerTransport does not fire onclose on stdin EOF.
  process.stdin.on('end', onSignal);
  process.stdin.on('close', onSignal);
}
