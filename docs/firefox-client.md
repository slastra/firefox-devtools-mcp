# Firefox Client Architecture

The MCP server drives Firefox with **WebDriver BiDi**. Selenium WebDriver is only used for the WebDriver session (see [Selenium](#selenium)).

## Protocol

**WebDriver BiDi** — WebSocket, JSON-RPC, [W3C spec](https://w3c.github.io/webdriver-bidi/).

Used for tab management, JavaScript evaluation, console events, network monitoring, screenshots, and page content access. All BiDi commands and event subscriptions go through `BiDiFacade` (`src/firefox/bidi.ts`), which sends them on the WebSocket that Selenium opens.

## Selenium

Selenium is only used to create the WebDriver session, read its capabilities, open its BiDi WebSocket, and end the session. Do not use it to talk to Firefox in any other way:

- no WebDriver classic commands, for example `switchTo()`, `getWindowHandle()` or `executeScript()`
- no Selenium BiDi helpers, for example `bidi.send()` or `bidi.subscribe()`

Send BiDi commands with `BiDiFacade.sendCommand()`, and subscribe to events with `BiDiFacade.subscribe()`. Constants such as `Key` from `selenium-webdriver` are fine, as they send nothing. Removing Selenium entirely is tracked in [Bug 2081635](https://bugzilla.mozilla.org/show_bug.cgi?id=2081635).

## Sharing one Firefox

Firefox accepts one WebDriver session at a time and runs one instance per profile, so two MCP servers cannot both launch Firefox on the same profile, and cannot both connect to one Firefox. With `--shared`, they use one Firefox through a broker (`src/firefox/shared/`):

- The first server starts the broker as a detached process (the server's own entry point with `FIREFOX_MCP_BROKER` set). The broker launches Firefox with that server's options, holds the WebDriver session, and listens on a Unix socket named after the profile, in `$XDG_RUNTIME_DIR/firefox-mcp/` or `~/.firefox-mcp/`. Its log is `~/.firefox-mcp/logs/broker-<id>.log`.
- Every server connects to that socket with a WebSocket and speaks WebDriver BiDi over it, so `BiDiFacade` and everything above it work unchanged. `SharedFirefoxCore` takes the place of `FirefoxCore`.
- The broker relays commands and events, and scopes each server to the windows it owns:
  - A server's first tab opens in a new window. Later tabs open in its own window, where Firefox alone would use whichever window is focused. Tabs and windows a page opens stay with the server of that page. The windows Firefox started with go to the first server.
  - `browsingContext.getTree` and `browser.getClientWindows` list only the server's own windows. A command naming a context of another server fails with `no such frame`.
  - An event goes to the server owning the window it happened in, if that server subscribed to it. Subscriptions are per server; Firefox is subscribed to their union.
  - Firefox sends focus and blur events only in its focused window. Before `input.performActions`, the broker focuses the window that receives the input when it is not the last one it focused.
- When a server leaves (its process ends, `close_firefox_session`, or `--launch-idle-timeout`), the broker closes its windows and removes its data collectors, preload scripts and intercepts. When the last server leaves, Firefox stays for `--shared-linger` seconds and then closes. A server arriving in that time gets a new window and the leftover windows are closed.

Limits:

- Settings of the whole browser are shared: download behavior, a global cache behavior, installed extensions, and the launch options, which are those of the server that started Firefox. A server started with different ones is told so in its first tool response. `restart_firefox` is refused.
- Two servers sending input at the same moment take the focused window from each other, so a page can see a blur it would not see alone, for example closing a menu that closes on blur.
- An event that names no browsing context reaches no server, for example a console message of a service worker.
- A window the user opens by hand belongs to no server. Tabs the user opens in a server's window belong to that server.
- Each server's window opens like any new window, so the desktop decides whether it takes the keyboard focus. The windows all belong to one Firefox process with one app id, so a window manager rule applies to all of them, and only the title (that of the selected tab) tells one from another.
- A server that does not use `--shared` still needs the profile for itself: it is refused while the shared Firefox runs, and the shared Firefox cannot start while it holds the profile.

## Module Structure

**`src/firefox/index.ts`** (`FirefoxClient`) — public facade, delegates to modules below.

| Module | Responsibilities |
|--------|-----------------|
| `core.ts` | WebDriver session lifecycle (launch, connect-existing, close) |
| `bidi.ts` | `BiDiFacade`: BiDi commands, event subscriptions and events |
| `dom.ts` | JS evaluation, element lookup, input actions (click/hover/fill/drag/upload) |
| `pages.ts` | Tab/window management, navigation, history, viewport |
| `events.ts` | Console buffer (BiDi live events), network buffer (BiDi live events) |
| `types.ts` | Shared TypeScript types |

## Initialization Order

`FirefoxClient.connect()` subscribes to events before navigating, so early messages are captured:

```typescript
this.bidi = new BiDiFacade(await this.core.connect()); // WebDriver session with BiDi
// ... create modules and subscribe to console, network and dialog events
await this.pages.selectInitialContext();
await this.pages.navigate(startUrl); // skipped in connect-existing mode
```

## Configuration

CLI flags and their environment variable equivalents are documented in the README. Profile path is passed via Firefox's native `--profile` argument (loaded in-place, not copied).

### Firefox Preferences

In WebDriver BiDi mode, Firefox applies [RecommendedPreferences](https://searchfox.org/firefox-main/source/remote/shared/RecommendedPreferences.sys.mjs) that alter browser behavior for test reliability. Use `--pref` or the runtime preference tools to override them when needed.

**Example:** `browser.ml.enable` is disabled by RecommendedPreferences, which prevents testing ML/AI features like Smart Window. Override it:

```bash
npx @mozilla/firefox-mcp --pref "browser.ml.enable=true"
```

Runtime (requires `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`):

```javascript
await set_firefox_prefs({ prefs: { "browser.ml.enable": true } });
```

Preferences set via CLI are re-applied automatically on subsequent restarts. `restart_firefox` can also set them, but that tool lives in the `launch` module and is only available in the Mozilla-internal build.

## Build Configuration

Selenium must not be bundled — it uses dynamic `require()` for browser drivers:

```typescript
// tsup.config.ts
export default defineConfig({
  external: ['selenium-webdriver'],
});
```
