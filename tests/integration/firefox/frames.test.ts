/**
 * Integration tests for UID input inside same-origin iframes
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestFirefox, closeFirefox, findNodeInSnapshot } from '../../helpers/firefox.js';
import type { FirefoxClient } from '@/firefox/index.js';

const PAGES: Record<string, string> = {
  '/': '<h1 id=title>Top</h1><iframe id=frame src=/frame style="margin-top:200px"></iframe>',
  '/frame':
    '<input id=inner><button id=innerBtn onclick="out.textContent = inner.value">Go</button>' +
    '<output id=out></output>' +
    '<select id=color><option value=1>Red</option><option value=2>Green</option></select>' +
    '<label><input id=agree type=checkbox checked> Agree</label>' +
    '<input id=locked value=kept disabled>',
};

describe('UID input in iframes', () => {
  let firefox: FirefoxClient;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const body = PAGES[req.url ?? ''];
      res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'text/html' }).end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    firefox = await createTestFirefox();
  });

  afterAll(async () => {
    await closeFirefox(firefox);
    await new Promise((resolve) => server.close(resolve));
  });

  async function openPage(): Promise<void> {
    await firefox.navigate(`${origin}/`);
    await firefox.evaluate(
      'new Promise((r) => { const f = document.getElementById("frame"); f.contentDocument?.getElementById("inner") ? r() : f.addEventListener("load", r); })'
    );
  }

  async function uidOf(id: string): Promise<string> {
    const snapshot = await firefox.takeSnapshot();
    return findNodeInSnapshot(snapshot.json.root, (node) => node.id === id)!.uid;
  }

  function frameValue(expression: string): Promise<unknown> {
    return firefox.evaluate(`document.getElementById("frame").contentDocument.${expression}`);
  }

  it('should include the elements of the iframe in a default snapshot', async () => {
    await openPage();

    const snapshot = await firefox.takeSnapshot();

    expect(findNodeInSnapshot(snapshot.json.root, (node) => node.id === 'innerBtn')?.name).toBe(
      'Go'
    );
  }, 20000);

  it('should fill and click elements inside the iframe by UID', async () => {
    await openPage();

    await firefox.fillByUid(await uidOf('inner'), 'abc');
    await firefox.clickByUid(await uidOf('innerBtn'));

    expect(await frameValue('getElementById("out").textContent')).toBe('abc');
  }, 20000);

  it('should select an option inside the iframe by UID', async () => {
    await openPage();

    await firefox.fillByUid(await uidOf('color'), 'Green');

    expect(await frameValue('getElementById("color").value')).toBe('2');
  }, 20000);

  it('should focus an element inside the iframe for press_key', async () => {
    await openPage();

    await firefox.pressKey('x', await uidOf('inner'));

    expect(await frameValue('getElementById("inner").value')).toBe('x');
  }, 20000);

  it('should show the state of form controls inside the iframe', async () => {
    await openPage();

    const snapshot = await firefox.takeSnapshot();
    const agree = findNodeInSnapshot(snapshot.json.root, (node) => node.id === 'agree');
    const locked = findNodeInSnapshot(snapshot.json.root, (node) => node.id === 'locked');

    expect(agree).toMatchObject({ type: 'checkbox', checked: true });
    expect(locked?.disabled).toBe(true);
  }, 20000);

  it('should find elements inside the iframe and act on their UIDs', async () => {
    await openPage();
    await firefox.fillByUid(await uidOf('inner'), 'found');

    const { matches } = await firefox.findElements({ text: 'Go', role: 'button' });
    expect(matches).toHaveLength(1);
    await firefox.clickByUid(matches[0].uid);

    expect(await frameValue('getElementById("out").textContent')).toBe('found');
  }, 20000);

  it('should report a toggle inside the iframe with its state, and change it', async () => {
    await openPage();

    const { matches } = await firefox.findElements({ role: 'checkbox' });
    expect(matches).toMatchObject([{ name: 'Agree', checked: true, visible: true }]);

    const outcome = await firefox.setCheckedByUid(matches[0].uid, false);
    expect(outcome).toMatchObject({ before: true, after: false });
    expect(await frameValue('getElementById("agree").checked')).toBe(false);
  }, 20000);

  it('should not find elements of a hidden iframe', async () => {
    await openPage();
    await firefox.evaluate('document.getElementById("frame").style.display = "none"');

    const { matches } = await firefox.findElements({ text: 'Go', role: 'button' });

    expect(matches).toHaveLength(0);
  }, 20000);

  it('should refuse to drag between elements in different frames', async () => {
    await openPage();

    await expect(
      firefox.dragByUidToUid(await uidOf('innerBtn'), await uidOf('title'))
    ).rejects.toThrow(/different frames/);
  }, 20000);
});
