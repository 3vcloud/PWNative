const { DEFAULT_TIMEOUT } = require('./locator');
// Browser and BrowserContext, following Playwright's shapes. A Browser owns one engine
// process. A BrowserContext is an isolated cookie and storage jar inside it (on WebKit and
// Firefox each isolated context is a separate jar; on Chromium too). Pages belong to a context.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Page, AGENT } = require('./page');
const { NotImplementedError } = require('./errors');

class BrowserContext extends EventEmitter {
  constructor(browser, { isolated, persistentDir = null, storageState = null }) {
    super();
    this._browser = browser;
    this._isolated = isolated;
    this._persistentDir = persistentDir;
    this._pages = [];
    this._routes = [];   // context-wide routes (context.route)
    this._blocks = [];   // context-wide block rules (context.blockRequests)
    this._initScripts = [];
    this._defaultTimeout = DEFAULT_TIMEOUT;
    this._pendingCookies = [];
    this._pendingOrigins = [];
    this._closed = false;
    if (storageState) this._loadState(storageState);
  }

  browser() { return this._browser; }

  _loadState(state) {
    const obj = typeof state === 'string' ? JSON.parse(fs.readFileSync(state, 'utf8')) : state;
    this._pendingCookies.push(...(obj.cookies || []));
    this._pendingOrigins.push(...(obj.origins || []));
  }

  _forget(page) {
    this._pages = this._pages.filter(p => p !== page);
  }

  // Cookies seeded before a page's first navigation are dropped by some engines when they
  // were set on about:blank. Apply them once the page is on a real URL, then reload that
  // URL so the page's own requests carry them.
  async _afterFirstNavigation(page, url) {
    if (!this._pendingCookies.length) return;
    const host = new URL(url).hostname;
    const cookies = this._pendingCookies.map(c => (c.domain ? c : { ...c, domain: host }));
    this._pendingCookies = [];
    await page._view().cookiesSet(cookies);
    await page._view().navigate(url, 60000);
  }

  pages() { return this._pages.slice(); }

  // Playwright's context.setDefaultTimeout: the wait limit for every page in the context, including pages opened later.
  async setDefaultTimeout(ms) {
    this._defaultTimeout = ms;
    for (const p of this._pages) p.setDefaultTimeout(ms);
  }

  async newPage() {
    if (this._closed) throw new Error('context is closed');
    const view = await this._browser._transport.newView({
      isolated: this._isolated,
      persistentDir: this._persistentDir,
    });
    const page = new Page(view, this);
    page.setDefaultTimeout(this._defaultTimeout);
    this._pages.push(page);
    // Every document, including the first, gets the agent and the context's init scripts.
    // PWN_NO_AGENT=1 skips the injected page agent (diagnostics only: helpers such as locators will not work).
    if (!process.env.PWN_NO_AGENT) {
      await view.preload(AGENT);
      await view.evaluate(`${AGENT};1`);
      page._startEvents();
    }
    for (const src of this._initScripts) {
      await view.preload(src);
      await view.evaluate(`${src};1`);
    }
    if (this._routes.length || this._blocks.length) await page._syncRouting();
    if (this._pendingOrigins.length) await this._restoreOrigins(page);
    this.emit('page', page);
    return page;
  }

  // Playwright's localStorage restore: each origin's entries are written on the first
  // navigation to that origin. Applied when a page first loads the origin.
  async _restoreOrigins(page) {
    const origins = this._pendingOrigins;
    const script = `(() => { const map = ${JSON.stringify(origins)};
      const entry = map.find(o => o.origin === location.origin);
      if (entry && !sessionStorage.getItem('__pwn_restored')) {
        for (const kv of entry.localStorage || []) localStorage.setItem(kv.name, kv.value);
        sessionStorage.setItem('__pwn_restored', '1');
      } return true; })()`;
    await page._view().preload(script);
    await page._view().evaluate(`${script};1`);
  }

  // Context-wide routing: applies to every page in the context, present and future.
  async route(matcher, handler) {
    this._routes.push({ matcher, handler });
    for (const p of this._pages) await p._syncRouting();
  }

  async unroute(matcher, handler) {
    this._routes = this._routes.filter(r =>
      !((matcher === undefined || r.matcher === matcher) && (handler === undefined || r.handler === handler)));
    for (const p of this._pages) await p._syncRouting();
  }

  async blockRequests(rules) {
    this._blocks = (rules || []).map(r => ({ ...r }));
    for (const p of this._pages) await p._syncRouting();
  }

  async addInitScript(script, arg) {
    let src;
    if (typeof script === 'function') src = `(${script.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`;
    else if (typeof script === 'string') src = script;
    else if (script && script.content) src = script.content;
    else if (script && script.path) src = fs.readFileSync(script.path, 'utf8');
    else throw new Error('addInitScript: expected a function, string, {content} or {path}');
    this._initScripts.push(src);
    for (const p of this._pages) {
      await p._view().preload(src);
      await p._view().evaluate(`${src};1`);
    }
  }

  async cookies(urls) {
    const list = urls === undefined ? [] : (Array.isArray(urls) ? urls : [urls]);
    const page = this._pages[0] || await this.newPage();
    if (list.length === 0) return page._view().cookiesGet(null);
    const out = new Map();
    for (const u of list) {
      for (const c of await page._view().cookiesGet(u)) out.set(`${c.domain}|${c.path}|${c.name}`, c);
    }
    return [...out.values()];
  }

  // Accepts Playwright's { url } form as well as { domain, path }.
  async addCookies(cookies) {
    const normalised = cookies.map(c => {
      const out = { ...c };
      if (c.url) {
        const u = new URL(c.url);
        out.domain = c.domain || u.hostname;
        out.path = c.path || '/';
        delete out.url;
      }
      out.path = out.path || '/';
      return out;
    });
    const page = this._pages[0] || null;
    if (!page) { this._pendingCookies.push(...normalised); return; }
    await page._view().cookiesSet(normalised);
  }

  async storageState({ path: file } = {}) {
    let cookies = this._pages.length ? await this.cookies() : this._pendingCookies.slice();
    // Some engines report a host-only cookie (one set with document.cookie) with no domain. Give it
    // the host of the page it was read from, so it restores to the same place.
    const pageHost = this._pages.length ? new URL(this._pages[0].url()).hostname : null;
    cookies = cookies.map(c => (c.domain ? c : { ...c, domain: pageHost || c.domain }));
    const origins = [];
    for (const p of this._pages) {
      const origin = await p._evalFn('location.origin');
      if (!origin || origin === 'null') continue;
      // A page's own script can move or delete its localStorage global. A same-origin iframe has its own global
      // with the same storage, so read through that.
      let entries;
      try {
        entries = await p._evalFn(`(() => { const f = document.createElement('iframe'); f.style.display = 'none';
          document.body.appendChild(f);
          try { const s = f.contentWindow.localStorage; const out = []; for (let i = 0; i < s.length; i++) {
            const k = s.key(i); out.push({ name: k, value: s.getItem(k) }); } return out; }
          finally { f.remove(); } })()`);
      } catch { continue; }
      if (entries.length) origins.push({ origin, localStorage: entries });
    }
    const state = { cookies, origins };
    if (file) fs.writeFileSync(file, JSON.stringify(state, null, 2));
    return state;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const p of this._pages.slice()) await p.close();
    this.emit('close');
  }
}

class Browser extends EventEmitter {
  constructor(transport, { engine, binary, profileDir, ownsProfile, persistentDir, downloadDir = null }) {
    super();
    this._transport = transport;
    this._engine = engine;
    this._binary = binary;
    this._profileDir = profileDir;
    this._ownsProfile = ownsProfile;
    this._persistentDir = persistentDir;
    this._downloadDir = downloadDir;
    this._contexts = [];
    this._closed = false;
  }

  version() { return `${this._engine} (${this._binary})`; }
  isConnected() { return !this._closed; }
  contexts() { return this._contexts.slice(); }

  // Playwright's newContext: an isolated cookie and storage jar.
  async newContext(opts = {}) {
    if (this._closed) throw new Error('browser is closed');
    const ctx = new BrowserContext(this, { isolated: true, storageState: opts.storageState || null });
    this._contexts.push(ctx);
    return ctx;
  }

  async newPage(opts = {}) {
    const ctx = await this.newContext(opts);
    return ctx.newPage();
  }

  _defaultContext() {
    const ctx = new BrowserContext(this, { isolated: false, persistentDir: this._persistentDir });
    this._contexts.push(ctx);
    return ctx;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const c of this._contexts) await c.close().catch(() => {});
    await this._transport.close();
    // Chromium's helper processes can still be writing for a moment after the browser exits. Remove
    // the profile asynchronously, retrying, so the event loop keeps running while it waits.
    if (this._ownsProfile) {
      await removeProfile(this._profileDir).catch(e => this.emit('cleanupwarning', e));
    }
    if (this._downloadDir) await removeProfile(this._downloadDir).catch(() => {});
    this.emit('disconnected');
  }
}

async function removeProfile(dir) {
  let lastError = null;
  for (let i = 0; i < 50; i++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      lastError = e;
      await new Promise(r => setTimeout(r, 200));
    }
  }
  throw lastError;
}

// Temporary profile directory for a launch that did not name one.
function tempProfile(engine) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pwnative-${engine}-`));
  return dir;
}

module.exports = { Browser, BrowserContext, tempProfile, NotImplementedError };
