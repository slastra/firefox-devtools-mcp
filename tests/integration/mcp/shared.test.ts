/**
 * Integration tests for --shared: several MCP servers on one Firefox
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findProfileLockHolder } from '@/firefox/profile-lock.js';
import { MCP_PROFILE_DIR_NAME } from '@/firefox/profile.js';
import { brokerSocketPath } from '@/firefox/shared/protocol.js';
import { waitFor } from '../../helpers/firefox.js';
import { removeDir } from '../../helpers/fs.js';
import { startMcpServer, type McpTestServer } from '../../helpers/mcp.js';

const READ_BEAT = '() => localStorage.getItem("beat")';

describe('Shared Firefox (MCP)', () => {
  let profile: string;
  let home: string;
  let http: Server;
  let origin: string;
  const servers: McpTestServer[] = [];
  let first: McpTestServer;
  let second: McpTestServer;

  async function start(): Promise<McpTestServer> {
    const server = await startMcpServer(
      [
        '--shared',
        '--shared-linger',
        '2',
        '--profile-path',
        profile,
        '--tools',
        'pages',
        'script',
        'input',
        'console',
        'management',
        'launch',
      ],
      home
    );
    servers.push(server);
    return server;
  }

  async function stop(server: McpTestServer): Promise<void> {
    servers.splice(servers.indexOf(server), 1);
    await server.close();
  }

  async function evaluate(server: McpTestServer, fn: string): Promise<string> {
    const result = await server.callTool('evaluate_script', { function: fn });
    expect(result.isError).toBe(false);
    return result.text;
  }

  function firefoxRunning(): boolean {
    return (
      existsSync(brokerSocketPath(profile)) ||
      findProfileLockHolder(join(profile, MCP_PROFILE_DIR_NAME)) !== null
    );
  }

  async function beatStopped(server: McpTestServer): Promise<boolean> {
    const before = await evaluate(server, READ_BEAT);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return (await evaluate(server, READ_BEAT)) === before;
  }

  beforeAll(async () => {
    profile = mkdtempSync(join(tmpdir(), 'mcp-shared-profile-'));
    home = mkdtempSync(join(tmpdir(), 'mcp-shared-home-'));
    http = createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end(
        `<title>${request.url}</title><h1>${request.url}</h1>` +
          '<input id="field" onfocus="window.focused = (window.focused || 0) + 1">' +
          `<a id="tab" target="_blank" href="${request.url}-tab">tab</a>`
      );
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await waitFor(() => !firefoxRunning(), 20000);
    await new Promise<void>((resolve) => http.close(() => resolve()));
    removeDir(profile);
    removeDir(home);
  });

  it('gives each server its own tabs in one Firefox', async () => {
    [first, second] = await Promise.all([start(), start()]);
    await first.callTool('navigate_page', { url: `${origin}/first` });
    await second.callTool('navigate_page', { url: `${origin}/second` });
    await first.callTool('new_page', { url: `${origin}/first-extra` });

    const firstPages = (await first.callTool('list_pages')).text;
    const secondPages = (await second.callTool('list_pages')).text;
    expect(firstPages).toContain('/first-extra');
    expect(firstPages).not.toContain('/second');
    expect(secondPages).toContain('/second');
    expect(secondPages).not.toContain('/first');

    // One Firefox: what a page stores is there for the other session.
    await evaluate(first, '() => localStorage.setItem("shared", "from-first")');
    expect(await evaluate(second, '() => localStorage.getItem("shared")')).toContain('from-first');
    // Two windows: both pages are on screen at once.
    for (const server of [first, second]) {
      expect(await evaluate(server, '() => document.visibilityState')).toContain('visible');
    }
  });

  it('keeps the console messages of a session to itself', async () => {
    await evaluate(first, '() => console.log("said-by-first")');
    await evaluate(second, '() => console.log("said-by-second")');

    await waitFor(async () =>
      (await first.callTool('list_console_messages')).text.includes('said-by-first')
    );
    await waitFor(async () =>
      (await second.callTool('list_console_messages')).text.includes('said-by-second')
    );
    expect((await first.callTool('list_console_messages')).text).not.toContain('said-by-second');
    expect((await second.callTool('list_console_messages')).text).not.toContain('said-by-first');
  });

  it('keeps a tab opened by a page with the session of that page', async () => {
    await evaluate(second, '() => document.getElementById("tab").click()');

    await waitFor(async () => (await second.callTool('list_pages')).text.includes('/second-tab'));
    expect((await first.callTool('list_pages')).text).not.toContain('/second-tab');
  });

  it('types into the windows of two sessions in turn, with focus events in both', async () => {
    for (const server of [first, second]) {
      await server.callTool('navigate_page', { url: `${origin}/form` });
    }
    const type = async (server: McpTestServer, text: string) => {
      await evaluate(server, '() => document.getElementById("field").focus()');
      expect((await server.callTool('type_text', { text })).isError).toBe(false);
    };
    await type(first, 'one');
    await type(second, 'two');
    await type(first, 'three');
    await Promise.all([type(first, '1111'), type(second, '2222')]);

    const state = '() => document.getElementById("field").value + ":" + (window.focused > 0)';
    expect(await evaluate(first, state)).toContain('onethree1111:true');
    expect(await evaluate(second, state)).toContain('two2222:true');
  });

  it('refuses to restart a Firefox other sessions use', async () => {
    const result = await first.callTool('restart_firefox', { headless: true });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('cannot be used with --shared');
  });

  it('closes the window of a session that leaves, and keeps the others', async () => {
    await evaluate(
      first,
      '() => void setInterval(() => localStorage.setItem("beat", String(Date.now())), 50)'
    );
    expect(await beatStopped(second)).toBe(false);

    const closed = await first.callTool('close_firefox_session');
    expect(closed.text).toContain("Closed this session's Firefox window");

    await waitFor(() => beatStopped(second), 10000);
    expect((await second.callTool('list_pages')).text).toContain('/second-tab');
  });

  it('opens a new window for a session that comes back', async () => {
    const pages = (await first.callTool('list_pages')).text;

    expect(pages).not.toContain('/first');
    expect(pages).not.toContain('/second');
    await first.callTool('navigate_page', { url: `${origin}/first-again` });
    expect((await second.callTool('list_pages')).text).not.toContain('/first-again');
  });

  it('closes Firefox once the last session has left, and starts it again on demand', async () => {
    expect(firefoxRunning()).toBe(true);
    await stop(second);
    await stop(first);
    await waitFor(() => !firefoxRunning(), 20000);

    first = await start();
    const again = first;
    await again.callTool('navigate_page', { url: `${origin}/again` });
    expect((await again.callTool('list_pages')).text).toContain('/again');
    // The profile outlived the Firefox that wrote to it.
    expect(await evaluate(again, '() => localStorage.getItem("shared")')).toContain('from-first');
  });

  it('names the holder when a server that does not share has the profile', async () => {
    await stop(first);
    await waitFor(() => !firefoxRunning(), 20000);
    const alone = await startMcpServer(['--profile-path', profile, '--tools', 'pages']);
    try {
      await alone.callTool('list_pages');
      const sharing = await start();

      const result = await sharing.callTool('list_pages');

      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/is in use by Firefox pid \d+/);
      await stop(sharing);
    } finally {
      await alone.close();
    }
    await waitFor(() => !firefoxRunning(), 20000);
    first = await start();
    await first.callTool('navigate_page', { url: `${origin}/again` });
  }, 60000);

  it('closes Firefox when the only session gave up while it was starting', async () => {
    await stop(first);
    await waitFor(() => !firefoxRunning(), 20000);
    const alone = await startMcpServer(['--profile-path', profile, '--tools', 'pages']);
    await alone.callTool('list_pages');
    const impatient = await start();
    // Waits for the profile, which the other server holds.
    impatient.callTool('list_pages').catch(() => {});
    await waitFor(() => existsSync(brokerSocketPath(profile)), 10000);
    // Long enough for the server to have asked the broker for Firefox.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    await stop(impatient);
    await alone.close();

    await waitFor(() => !firefoxRunning(), 30000);
    first = await start();
    await first.callTool('navigate_page', { url: `${origin}/again` });
  }, 90000);

  it('starts Firefox again for the next call after it was closed under a session', async () => {
    const holder = findProfileLockHolder(join(profile, MCP_PROFILE_DIR_NAME));
    expect(holder).not.toBeNull();

    process.kill(holder!.pid, 'SIGTERM');
    await waitFor(() => !firefoxRunning(), 20000);

    const result = await first.callTool('navigate_page', { url: `${origin}/again` });
    expect(result.isError).toBe(false);
    const relaunched = findProfileLockHolder(join(profile, MCP_PROFILE_DIR_NAME));
    expect(relaunched?.pid).not.toBe(holder!.pid);
  }, 60000);

  it('closes the windows left by the last session when another arrives in time', async () => {
    await evaluate(
      first,
      '() => void setInterval(() => localStorage.setItem("beat", String(Date.now())), 50)'
    );
    await stop(first);

    const next = await start();
    await next.callTool('navigate_page', { url: `${origin}/next` });
    await waitFor(() => beatStopped(next), 10000);
    const pages = (await next.callTool('list_pages')).text;
    expect(pages).toContain('/next');
    expect(pages).not.toContain('/again');
  });
});
