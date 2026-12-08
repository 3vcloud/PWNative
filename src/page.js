// Page: one view (tab or window) in a browser. Methods follow Playwright's Page API.
// Page code is sent as expressions and never eval'd by the library, so page CSP cannot
// block it. Results come back as JSON strings from the engine and are parsed here.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const AGENT = require('./agent');
const { Locator, DEFAULT_TIMEOUT, attrStep, labelStep } = require('./locator');
const { TimeoutError, NotImplementedError } = require('./errors');
const { Route, Request, blockMatches, compileWebKitBlocks } = require('./route');
const { matchUrl } = require('./match');
const { Download } = require('./download');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Playwright lengths: a number is CSS pixels, a string has a unit.
function toMillimetres(v) {
  if (typeof v === 'number') return v * 25.4 / 96;
  const m = String(v).trim().match(/^([\d.]+)\s*(px|mm|cm|in)?$/i);
  if (!m) throw new Error(`bad length: ${v}`);
  const n = parseFloat(m[1]);
  switch ((m[2] || 'px').toLowerCase()) {
    case 'mm': return n;
    case 'cm': return n * 10;
    case 'in': return n * 25.4;
    default: return n * 25.4 / 96;
  }
}

const enc = v => (v === undefined ? 'undefined' : JSON.stringify(v));

class Page extends EventEmitter {
  constructor(view, context) {
    super();
    this._view_ = view;
    this._context = context;
    this._defaultTimeout = DEFAULT_TIMEOUT;
    this._closed = false;
    this._seq = 0;
    this._routes = [];   // { matcher, handler } registered with page.route
    this._blocks = [];   // block rules from page.blockRequests
    // page.url() is synchronous in Playwright, so it reads a cache that the engine keeps
    // current with navigation events.
    this._url = 'about:blank';
    view.onUrl = (u) => { this._url = u; };
    this._downloads = new Map();
    view.onDownload = (evt) => this._onDownload(evt);
  }

  _view() { return this._view_; }
  _trusted() { return !!this._view_.trustedInput; }

  context() { return this._context; }
  browser() { return this._context.browser(); }
  isClosed() { return this._closed; }

  // Playwright's page.setDefaultTimeout: the limit for waits that are not given their own timeout.
  setDefaultTimeout(ms) { this._defaultTimeout = ms; }
  _timeoutFor(timeout) { return timeout ?? this._defaultTimeout; }

  // Calls a helper on window.__pwn and returns its parsed JSON value.
  async _call(name, ...args) {
    return this._json(`window.__pwn.${name}(${args.map(enc).join(',')})`);
  }

  async _json(expr) {
    const s = await this._view_.evaluate(`JSON.stringify((${expr}) ?? null)`);
    return s === undefined || s === null ? null : JSON.parse(s);
  }

  // Runs a function (or expression string) in the page and returns its JSON value.
  // opts.elementSel/idx: pass the matched element as the first argument.
  // Async results are read back through window.__pwn so every engine supports them.
  async _evalFn(fn, arg, opts = {}) {
    const argList = [];
    if (opts.elementSel !== undefined) {
      argList.push(`window.__pwn.pick(${enc(opts.elementSel)}, ${enc(opts.idx || 0)})`);
    }
    if (opts.allSel !== undefined) {
      argList.push(`Array.from(document.querySelectorAll(${enc(opts.allSel)}))`);
    }
    // evaluateAll: every match of a pwnative selector, which may use the Playwright forms that plain CSS can't.
    if (opts.engineSel !== undefined) {
      argList.push(`window.__pwn.allEls(${enc(opts.engineSel)})`);
    }
    let callExpr;
    if (typeof fn === 'string') {
      callExpr = `(${fn})`;
    } else {
      if (arg !== undefined || opts.elementSel !== undefined || opts.engineSel !== undefined) argList.push(enc(arg));
      callExpr = `(${fn.toString()})(${argList.join(',')})`;
    }
    const key = `k${++this._seq}_${Date.now()}`;
    const wrapped = `(() => { try { const r = ${callExpr};
      if (r && typeof r.then === 'function') {
        window.__pwn.put(${enc(key)}, { waiting: true });
        r.then(v => window.__pwn.put(${enc(key)}, { value: v === undefined ? null : v }),
               e => window.__pwn.put(${enc(key)}, { error: String((e && e.message) || e) }));
        return JSON.stringify({ async: true });
      }
      return JSON.stringify({ value: r === undefined ? null : r });
    } catch (e) { return JSON.stringify({ error: String((e && e.message) || e) }); } })()`;
    const res = JSON.parse(await this._view_.evaluate(wrapped));
    if (res.error) throw new Error(res.error);
    if (!res.async) return res.value;
    const end = Date.now() + this._defaultTimeout;
    while (Date.now() < end) {
      const r = await this._json(`window.__pwn.resultOf(${enc(key)})`);
      if (r) {
        if (r.error) throw new Error(r.error);
        return r.value;
      }
      await sleep(50);
    }
    throw new TimeoutError(`Timeout ${this._defaultTimeout}ms exceeded waiting for an async evaluate`);
  }

  // waitUntil: 'load' (default), 'domcontentloaded', 'commit', or 'networkidle' (no fetch or XHR
  // in flight for 500ms after load).
  async goto(url, { timeout = this._defaultTimeout, waitUntil = 'load' } = {}) {
    await this._view_.navigate(url, timeout);
    await this._context._afterFirstNavigation(this, url);
    if (waitUntil === 'networkidle') {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (await this._json('window.__pwn.idle(500)')) break;
        await sleep(100);
      }
    }
    return null;
  }

  // ---- downloads, printing, viewport

  _onDownload(evt) {
    if (evt.type === 'start') {
      const d = new Download(this, { suggested: evt.suggested, url: evt.url });
      this._downloads.set(evt.id, d);
      this.emit('download', d);
    } else if (evt.type === 'finish') {
      const d = this._downloads.get(evt.id);
      if (d) d._finish(evt.path);
    } else if (evt.type === 'fail') {
      const d = this._downloads.get(evt.id);
      if (d) d._fail(evt.error);
    }
  }

  // Resolves with the next emitted event of this name (Playwright's page.waitForEvent).
  waitForEvent(name, { timeout = this._defaultTimeout, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      const handler = (arg) => {
        if (predicate && !predicate(arg)) return;
        clearTimeout(timer);
        this.off(name, handler);
        resolve(arg);
      };
      const timer = setTimeout(() => {
        this.off(name, handler);
        reject(new TimeoutError(`Timeout ${timeout}ms exceeded while waiting for event "${name}"`));
      }, timeout);
      this.on(name, handler);
    });
  }

  // PDF of the current page, through the engine's own printing. Print media is used, as for any print.
  // width/height/margin take Playwright's forms: numbers are CSS pixels, strings carry a unit (px, mm, cm, in).
  async pdf({ path: file, width, height, margin = {}, printBackground = false } = {}) {
    if (!file) throw new NotImplementedError('pdf() without a path');
    const target = path.resolve(file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const mm = (v, dflt) => (v === undefined ? dflt : toMillimetres(v));
    await this._view_.pdf(target, {
      widthMm: mm(width, 210),          // A4 width by default
      heightMm: height === undefined ? null : toMillimetres(height),
      margins: {
        top: mm(margin.top, 0), right: mm(margin.right, 0), bottom: mm(margin.bottom, 0), left: mm(margin.left, 0),
      },
      printBackground: !!printBackground,
    });
    return fs.readFileSync(target);
  }

  async setViewportSize({ width, height }) {
    await this._view_.setViewportSize(width, height);
  }

  // All matches of a selector, as locators (Playwright's page.$$).
  async $$(selector) {
    const n = await this._call('count', selector);
    return Array.from({ length: n }, (_, i) => new Locator(this, selector, i));
  }

  // Runs fn with the array of matching elements (Playwright's page.$$eval).
  async $$eval(selector, fn, arg) {
    return this._evalFn(fn, arg, { allSel: selector });
  }

  // Resolves once no fetch or XHR has been in flight for idleTime ms.
  async waitForNetworkIdle({ idleTime = 500, timeout = this._defaultTimeout } = {}) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await this._json(`window.__pwn.idle(${Number(idleTime)})`)) return null;
      await sleep(100);
    }
    throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for network idle`);
  }

  // ---- request routing

  // Calls handler(route, request) for every request whose URL matches. The handler decides with
  // route.continue(), route.abort() or route.fulfill(), and should await it.
  async route(matcher, handler) {
    this._routes.push({ matcher, handler });
    await this._syncRouting();
  }

  async unroute(matcher, handler) {
    this._routes = this._routes.filter(r =>
      !((matcher === undefined || r.matcher === matcher) && (handler === undefined || r.handler === handler)));
    await this._syncRouting();
  }

  // Blocks requests matching any of these rules (see route.js for the rule shape). Works on
  // every engine. On WebKit it is compiled into the engine's content blocker.
  async blockRequests(rules) {
    this._blocks = (rules || []).map(r => ({ ...r }));
    await this._syncRouting();
  }

  _allRoutes() { return [...this._routes, ...this._context._routes]; }
  _allBlocks() { return [...this._blocks, ...this._context._blocks]; }

  // Applies the current routes and block rules to the view, using whichever mechanism the
  // engine supports: a per-request callback (Firefox, Chromium) or compiled rules (WebKit).
  async _syncRouting() {
    const routes = this._allRoutes();
    const blocks = this._allBlocks();
    const view = this._view_;
    if (routes.length === 0 && blocks.length === 0) {
      if (view.clearInterception) await view.clearInterception();
      if (view.setBlockRules) await view.setBlockRules([]);
      return;
    }
    if (view.setInterception) {
      await view.setInterception((req) => this._decide(req));
      return;
    }
    if (routes.length > 0) {
      throw new NotImplementedError('route() with a handler on WebKit: WebKit cannot call back per request. ' +
        'Use blockRequests() for static rules, or run the script on Firefox or Chromium');
    }
    await view.setBlockRules(compileWebKitBlocks(blocks));
  }

  // Decides one paused request. Block rules win, then routes in order, page before context.
  async _decide(req) {
    for (const rule of this._allBlocks()) {
      if (blockMatches(rule, req)) return { type: 'abort' };
    }
    const request = new Request(req);
    for (const r of this._allRoutes()) {
      if (!matchUrl(r.matcher, req.url)) continue;
      const route = new Route(request);
      try {
        await r.handler(route, request);
      } catch (e) {
        // A throwing handler must not leave the request hanging; let it through.
        this.emit('routeerror', e);
        return { type: 'continue' };
      }
      return route._result() || { type: 'continue' };
    }
    return { type: 'continue' };
  }

  // Element lookup that returns null when nothing matches (Playwright's page.$).
  async $(selector) {
    const loc = this.locator(selector);
    return (await loc.count()) ? loc.first() : null;
  }

  async reload({ timeout = this._defaultTimeout } = {}) {
    await this._view_.evaluate('location.reload()');
    await this.waitForLoadState('load', { timeout });
    return null;
  }

  // Synchronous, as in Playwright. Updated by the engine's navigation events.
  url() { return this._url; }
  async title() { return this._evalFn('document.title'); }
  async content() { return this._evalFn('document.documentElement.outerHTML'); }

  async setContent(html) {
    await this._evalFn((h) => { document.open(); document.write(h); document.close(); return true; }, html);
    await this.waitForLoadState('load');
  }

  async evaluate(fn, arg) { return this._evalFn(fn, arg); }

  async waitForFunction(fn, arg, { timeout = this._defaultTimeout, polling = 100 } = {}) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = await this._evalFn(fn, arg);
      if (v) return null;
      await sleep(polling);
    }
    throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for function`);
  }

  async waitForLoadState(state = 'load', { timeout = this._defaultTimeout } = {}) {
    const ok = { load: ['complete'], domcontentloaded: ['interactive', 'complete'], commit: ['loading', 'interactive', 'complete'] }[state];
    if (!ok) throw new Error(`waitForLoadState: unknown state ${state}`);
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (ok.includes(await this._evalFn('document.readyState'))) return null;
      await sleep(100);
    }
    throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for load state ${state}`);
  }

  // Waits until the URL matches: a string (exact, or glob with *), a RegExp, or a function
  // receiving a URL object (Playwright's own signature).
  async waitForURL(matcher, { timeout = this._defaultTimeout } = {}) {
    const test = (href) => {
      if (typeof matcher === 'function') return !!matcher(new URL(href));
      if (matcher instanceof RegExp) return matcher.test(href);
      // Escape regex characters, then turn ** (any text) and * (text without "/") into regexes.
      // A placeholder keeps the ** replacement from being rewritten by the * replacement.
      const glob = String(matcher)
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\u0000/g, '.*');
      return new RegExp(`^${glob}$`).test(href);
    };
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (test(this._url)) return null;
      await sleep(100);
    }
    throw new TimeoutError(`Timeout ${timeout}ms exceeded waiting for URL ${matcher}`);
  }

  async waitForTimeout(ms) { await sleep(ms); }

  // Locators.
  // hasText keeps the matches whose text contains it, as Locator.filter does.
  locator(selector, { hasText } = {}) {
    const found = new Locator(this, selector);
    return hasText === undefined ? found : found.filter({ hasText });
  }
  getByRole(role, { name, exact = false } = {}) {
    // A RegExp name must cross as its source and flags: JSON.stringify would turn it into {}.
    const n = name instanceof RegExp ? { regex: name.source, flags: name.flags } : name;
    return new Locator(this, `role=${JSON.stringify({ role, name: n, exact })}`);
  }
  getByText(text, { exact = false } = {}) {
    const t = text instanceof RegExp ? { regex: text.source, flags: text.flags } : text;
    return new Locator(this, `text=${JSON.stringify({ text: t, exact })}`);
  }
  getByTestId(id) { return new Locator(this, `testid=${id}`); }
  getByPlaceholder(text, opts) { return this.locator(attrStep('placeholder', text, opts)); }
  getByTitle(text, opts) { return this.locator(attrStep('title', text, opts)); }
  getByAltText(text, opts) { return this.locator(attrStep('alt', text, opts)); }
  getByLabel(text, opts) { return this.locator(labelStep(text, opts)); }

  async waitForSelector(selector, { state = 'visible', timeout } = {}) {
    const loc = new Locator(this, selector);
    await loc.waitFor({ state, timeout });
    return loc;
  }

  get keyboard() {
    const page = this;
    return {
      async press(key) {
        if (page._trusted()) await page._view_.pressKey(key);
        else await page._call('key', key);
      },
      // Playwright's keyboard.insertText: the text goes in as one input, with no key events for each character.
      async insertText(text) {
        if (page._trusted()) await page._view_.typeText(String(text));
        else await page._call('insert', String(text));
      },
      async type(text, { delay = 0 } = {}) {
        for (const ch of String(text)) {
          if (page._trusted()) {
            await page._view_.typeText(ch);
          } else {
            // Key events for listeners, then the text itself (synthetic keys insert nothing).
            await page._call('key', ch);
            await page._call('insert', ch);
          }
          if (delay) await sleep(delay);
        }
      },
    };
  }

  get mouse() {
    const page = this;
    return {
      async move(x, y) {
        if (page._trusted()) {
          await page._view_.pointerMove(x, y);
        } else {
          await page._evalFn(`(() => { const el = document.elementFromPoint(${Number(x)}, ${Number(y)});
            if (el) for (const t of ['mouseover', 'mousemove']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
            return !!el; })()`);
        }
      },
      // Scrolls the scrollable element under the viewport centre (the window if none), as a
      // wheel at that point would. Done in the page, so it works on every engine.
      async wheel(dx = 0, dy = 0) {
        await page._evalFn(`(() => {
          const x = innerWidth / 2, y = innerHeight / 2;
          let el = document.elementFromPoint(x, y);
          while (el && el !== document.body) {
            const st = getComputedStyle(el);
            if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) break;
            el = el.parentElement;
          }
          if (!el || el === document.body) window.scrollBy(${Number(dx)}, ${Number(dy)});
          else el.scrollBy(${Number(dx)}, ${Number(dy)});
          return true;
        })()`);
      },

      async click(x, y) {
        if (page._trusted()) {
          await page._view_.pointerClick(x, y);
        } else {
          await page._evalFn(`(() => { const el = document.elementFromPoint(${Number(x)}, ${Number(y)}); if (el) el.click(); return !!el; })()`);
        }
      },
    };
  }

  // Full-page or viewport PNG. Clipping to an element is not implemented.
  async screenshot({ path: file, fullPage = false } = {}) {
    const target = file || `${process.env.TMPDIR || '/tmp'}/pwnative-${process.pid}-${Date.now()}.png`;
    await this._view_.screenshot(target, { fullPage });
    if (file) return fs.readFileSync(target);
    const buf = fs.readFileSync(target);
    fs.unlinkSync(target);
    return buf;
  }

  // Polls the page agent's console queue and emits 'console' ({ type, text, location }) and 'pageerror'
  // ({ message }). Messages logged while the page is between documents can be missed.
  _startEvents() {
    if (this._eventTimer) return;
    this._eventTimer = setInterval(async () => {
      if (this._closed) return;
      const items = await this.evaluate('window.__pwnDrain ? window.__pwnDrain() : []').catch(() => []);
      for (const it of items || []) {
        if (it.kind === 'pageerror') this.emit('pageerror', { message: it.text });
        else this.emit('console', { type: () => it.level, text: () => it.text, location: () => ({}) });
      }
    }, 250);
    this._eventTimer.unref();
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    if (this._eventTimer) clearInterval(this._eventTimer);
    await this._view_.close();
    this._context._forget(this);
    this.emit('close');
  }
}

module.exports = { Page, AGENT };
