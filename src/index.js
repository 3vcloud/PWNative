// pwnative: a Playwright-compatible API over the engines installed on this machine.
//
//   const { chromium, firefox, webkit } = require('pwnative');
//   const browser = await webkit.launch({ headless: true });
//   const page = await (await browser.newContext()).newPage();
//   await page.goto('https://example.com');
//   await browser.close();
//
// Engines: webkit (WebKitGTK, through a GTK host), firefox (WebDriver BiDi) and chromium
// (Chrome, Chromium or Edge over CDP). Each launch uses its own profile, so it never attaches
// to a browser that is already running.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findAll } = require('./find');
const { Browser, tempProfile } = require('./browser');
const { TimeoutError, NotImplementedError } = require('./errors');

const TRANSPORTS = {
  chromium: () => require('./transports/cdp'),
  firefox: () => require('./transports/bidi'),
  webkit: () => require('./transports/webkit'),
};

async function launchBrowser(engine, opts = {}) {
  const found = findAll();
  const binary = opts.executablePath || found[engine];
  if (!binary) {
    throw new Error(`${engine} is not installed. Pass executablePath or set BROWSER_${engine.toUpperCase()}.`);
  }
  const persistent = opts.userDataDir ? path.resolve(opts.userDataDir) : null;
  let profileDir = persistent;
  let ownsProfile = false;
  if (!profileDir) {
    profileDir = tempProfile(engine);
    ownsProfile = true;
  } else {
    fs.mkdirSync(profileDir, { recursive: true });
  }
  // Downloads land in a per-browser directory that is removed on close.
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), `pwnative-downloads-${engine}-`));
  const transport = await TRANSPORTS[engine]().start({
    binary,
    profileDir,
    headless: opts.headless !== false,
    args: opts.args || [],
    downloadDir,
    userAgent: opts.userAgent || null,
  });
  return new Browser(transport, {
    engine,
    binary,
    profileDir,
    ownsProfile,
    persistentDir: persistent,
    downloadDir,
  });
}

function browserType(engine) {
  return {
    name: engine,

    executablePath() {
      return findAll()[engine] || '';
    },

    async launch(opts = {}) {
      return launchBrowser(engine, opts);
    },

    // The persistent profile is the context: cookies and storage survive across runs.
    async launchPersistentContext(userDataDir, opts = {}) {
      const browser = await launchBrowser(engine, { ...opts, userDataDir });
      const ctx = browser._defaultContext();
      // Keep the browser reachable from the context so closing the context closes it.
      ctx.close = async () => { await browser.close(); };
      return ctx;
    },

    async connect() { throw new NotImplementedError(`${engine}.connect (attaching to a running browser)`); },
    async connectOverCDP() { throw new NotImplementedError('connectOverCDP (attaching to a running browser)'); },
  };
}

const chromium = browserType('chromium');
const firefox = browserType('firefox');
const webkit = browserType('webkit');

module.exports = {
  chromium,
  firefox,
  webkit,
  errors: { TimeoutError, NotImplementedError },
  TimeoutError,
  NotImplementedError,
  devices: {},
  skill: require('./skill'),
};
