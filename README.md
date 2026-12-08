# pwnative

A Playwright-compatible browser library that drives the browsers installed on the machine
without Playwright. The aim is that a script written against Playwright's API runs
unchanged after `require('playwright')` becomes `require('pwnative')`.

```js
const { webkit, firefox, chromium } = require('pwnative');

const browser = await webkit.launch({ headless: true });   // WebKitGTK
const context = await browser.newContext();                // isolated cookies and storage
const page = await context.newPage();
await page.goto('https://example.com');
await page.locator('a').first().click();
await browser.close();
```

## Engines

| Engine     | How it is driven                                              | Status here                  |
|------------|----------------------------------------------------------------|------------------------------|
| `webkit`   | WebKitGTK through a GTK + WebKit2 host (`src/transports/webkit_host.py`) | installed, fully tested      |
| `firefox`  | WebDriver BiDi, stock Firefox, own profile (`src/transports/bidi.js`)    | installed, fully tested      |
| `chromium` | Chrome DevTools Protocol, Chrome/Chromium/Edge (`src/transports/cdp.js`) | installed (Chrome for Testing 157), fully tested |

Each launch starts its own browser with its own profile, so it never attaches to a browser
that is already running. No browser is downloaded or installed by the library.

## What is implemented

- **Browser**: `newContext`, `newPage`, `contexts`, `close`, `version`, `isConnected`.
- **BrowserContext**: `newPage`, `pages`, `cookies`, `addCookies`, `storageState` (cookies and
  localStorage, Playwright's file format), `addInitScript`, `close`.
- **Page**: `goto` (with `waitUntil`, including `networkidle`), `url` (synchronous, as in
  Playwright), `title`, `content`, `evaluate` (functions, arguments, promises, expressions),
  `waitForFunction`, `waitForURL` (string glob, RegExp or function), `waitForLoadState`,
  `waitForSelector`, `waitForTimeout`, `locator`, `getByRole`, `getByText`, `getByTestId`,
  `$`, `keyboard.press/type`, `mouse.click/wheel`, `screenshot` (viewport or `fullPage`),
  `close`.
- **Locator**: `click`, `dblclick`, `fill`, `type`, `pressSequentially`, `press`, `check`,
  `uncheck`, `selectOption`, `setInputFiles`, `textContent`, `innerText`, `innerHTML`,
  `inputValue`, `getAttribute`, `evaluateAll`, `allTextContents`, `allInnerTexts`, `isVisible`, `isHidden`, `isEnabled`, `isDisabled`,
  `isChecked`, `boundingBox`, `count`, `first`, `last`, `nth`, `all`, `waitFor`, `evaluate`, and the
  locators `getByRole`, `getByText`, `getByTestId`, `locator` and `filter({ hasText })`, which chain: each searches inside the
  element the locator before it found, as Playwright's chained locators do.
  Actions wait for the element to be ready and throw `TimeoutError` with Playwright's message.
- `page.locator(selector, { hasText })` keeps the matches whose text contains `hasText`, as `filter` does.
- Selectors: CSS, plus `text=`, `role=` and `testid=` forms used by `getBy*`. `text=words` matches case-insensitively and `text="words"` matches exactly. A role has the implicit role of its element
  (`progress` is `progressbar`, `dialog` is `dialog`), and `aria-label` gives a name.

Not implemented (they throw `NotImplementedError` rather than silently doing nothing):
`connect`/`connectOverCDP`, frames, and launch `args` on WebKit.

## Skill runner

`src/skill.js` runs skill scripts the same way for every skill. A site is described once:

```js
const site = {
  site: 'Discord', url: 'https://discord.com/channels/@me', loginUrl: 'https://discord.com/login',
  storage: { envPath: '~/.agents/discord.env', key: 'DISCORD_STORAGE_STATE' },
  isLoggedIn: async (page) => /* DOM check: a page element that proves the session is valid */,
  loginCookies: ['optional', 'cookie', 'names'],   // optional: must exist as well
  run: async (page, context, args) => { /* the script's work */ },
};
require('pwnative/src/skill').runAsMain(site);     // or runSkill(site, argv) from another entry point
```

The runner restores the saved storage state, opens `url`, and runs the DOM check. Without a valid
session it prints `{"status":"not_logged_in", ...}` and exits 2. With `--login` it opens a visible window
on `loginUrl`, waits until the DOM check passes (and any `loginCookies` exist), and saves the storage state
to the env file. A numeric value returned from `run` becomes the exit code.

## Request interception

- `page.route(matcher, handler)` and `context.route(...)`: the handler gets `(route, request)` and calls
  `route.continue(overrides?)`, `route.abort()` or `route.fulfill({status, headers, body, contentType, path})`.
  `request.url()`, `method()`, `resourceType()` and `headers()` are available. `unroute` removes handlers.
- `page.blockRequests([{ url?, resourceTypes? }])` and `context.blockRequests`: block by URL glob or RegExp, by resource
  type, or both. Works on every engine. Use this for the common case.
- Firefox (BiDi) and Chromium (CDP) pause each request and ask the handler.
- WebKit routes its traffic through a local interception proxy (`src/proxy/mitm.js`). The proxy
  reads plain HTTP directly, and terminates HTTPS with per-host certificates from a short-lived local CA
  (`src/proxy/ca.js`, created per browser run with `openssl`). Resource types come from the
  `Sec-Fetch-Dest` header, which WebKit sends.
- The automation context ignores certificate errors (`set_tls_errors_policy(IGNORE)`) so WebKit
  accepts the proxy's certificates. This applies to every WebKit context the library creates, so
  do not point those contexts at accounts you do not control.
- WebSocket connections are tunnelled through the proxy without inspection: their frames are not
  seen or changed.
- `blockRequests` on WebKit goes through the same proxy, so it works for HTTPS as well.
- Firefox does not report a request's resource type over BiDi, so the type is inferred from the file extension and
  the Accept header.

## Engine notes

- **WebKit** sends real GDK events through the GTK event pipeline, so the page sees trusted
  clicks, keys and pointer moves (`isTrusted === true`). Keys go one character at a time with a
  short pause, because back-to-back key events are dropped by the input method.
- **Firefox** and **Chromium** send trusted pointer and key events through the browser protocol.
- A cookie set before a context's first navigation is applied after that navigation, because
  Firefox drops cookies set on `about:blank`.
- Each `newContext` is an isolated jar: a separate WebKit context, a separate BiDi user
  context, or a separate CDP browser context.

## Tests

```
npm test
```

- `test/run.js` runs 34 Playwright-style tests on every installed engine (none is skipped), against a local
  fixture served over HTTP (`test/fixtures/`). It covers navigation, locators, actions,
  evaluate, timeouts, cookies, storage state, isolation, init scripts, screenshots and close.
- `test/skills.js` runs the real Discord listing code (`discord-lib.js` from the skill) and the
  OpenCollective launch helper against Discord-shaped and OpenCollective-shaped fixtures.

Engines that are not installed are reported as skipped.

## Installing Chromium without root

Chrome for Testing installs into the user's cache, and the library finds it there:

```
npx @puppeteer/browsers install chrome@stable --path ~/.cache/pwnative-browsers
```

## Firefox HTTPS needs certutil

Firefox trusts the interception proxy's certificate authority through its profile's certificate
database, which needs `certutil`. On Debian and Ubuntu:

```
sudo apt-get install libnss3-tools
```

Without it, Firefox still runs, but HTTPS with self-signed certificates fails and the HTTPS
interception test fails on Firefox. Every engine runs the same tests; none is skipped.

## Configuration

Environment overrides, each taking a path to the executable:

- `BROWSER_WEBKIT_PYTHON`: a Python with GI and WebKit2 4.1 (default: `python3`)
- `BROWSER_FIREFOX`: the Firefox binary (default: `firefox` on `PATH`)
- `BROWSER_CHROMIUM`: a Chrome, Chromium or Edge binary (default: searched in standard places)

Or pass `executablePath` to `launch()`.

## Layout

- `src/index.js`: `chromium`, `firefox`, `webkit` entry points, `launch` and `launchPersistentContext`
- `src/browser.js`: `Browser` and `BrowserContext`
- `src/page.js`, `src/locator.js`: the Page and Locator API
- `src/agent.js`: the script installed into every page (selectors, state, key dispatch, network tracking)
- `src/find.js`: finds each engine's executable
- `src/transports/`: one transport per engine (`webkit.js` with `webkit_host.py`, `bidi.js`, `cdp.js`)
