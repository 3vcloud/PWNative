// Route and Request objects handed to route handlers, following Playwright's shapes.
// A handler decides what happens to one request by calling exactly one of route.continue(),
// route.abort() or route.fulfill(). The decision is returned to the engine once the handler
// has finished. A handler that makes no decision lets the request continue.
const fs = require('fs');

class Request {
  constructor(req) { this._req = req; }
  url() { return this._req.url; }
  method() { return this._req.method; }
  resourceType() { return this._req.resourceType; }
  headers() { return { ...this._req.headers }; }
  isNavigationRequest() { return this._req.resourceType === 'document'; }
  postData() { return this._req.postData ?? null; }
}

class Route {
  constructor(request) {
    this._request = request;
    this._decision = null;
  }

  request() { return this._request; }

  _set(decision) {
    if (this._decision) throw new Error('Route is already handled!');
    this._decision = decision;
  }

  // overrides: { url, method, headers } sent on to the server.
  async continue(overrides = {}) {
    this._set({ type: 'continue', ...overrides });
  }

  async abort() {
    this._set({ type: 'abort' });
  }

  // body: string or Buffer. path: read the body from a file instead.
  async fulfill({ status = 200, headers = {}, body = '', contentType, path: file } = {}) {
    const bytes = file ? fs.readFileSync(file) : Buffer.from(body);
    const h = { ...headers };
    if (contentType) h['content-type'] = contentType;
    this._set({ type: 'fulfill', status, headers: h, body: bytes });
  }

  // The decision the engine should apply, or null when the handler made none.
  _result() { return this._decision; }
}

// ---- static block rules (page.blockRequests / context.blockRequests)
//
// A rule is { url?, resourceTypes? }: a request is blocked when every condition given matches.
// url is a glob, RegExp or function, as for route(). resourceTypes uses Playwright's names:
// document, stylesheet, image, media, font, script, xhr, fetch, other.

const { matchUrl, globToRegexSource } = require('./match');
const { NotImplementedError } = require('./errors');

function blockMatches(rule, req) {
  if (rule.url !== undefined && !matchUrl(rule.url, req.url)) return false;
  if (rule.resourceTypes && !rule.resourceTypes.includes(req.resourceType)) return false;
  return true;
}

// WebKit content-blocker resource types for pwnative's names.
const WEBKIT_TYPES = {
  document: 'document', stylesheet: 'style-sheet', image: 'image', media: 'media',
  font: 'font', script: 'script', xhr: 'raw', fetch: 'raw', other: 'raw',
};

// Compiles block rules into WebKit content-blocker rules: [{ regex, types }]. Function
// matchers cannot be compiled, so they are rejected rather than silently not applied.
function compileWebKitBlocks(rules) {
  return rules.map(rule => {
    let regex = '.*';
    if (rule.url instanceof RegExp) regex = rule.url.source;
    else if (typeof rule.url === 'function') {
      throw new NotImplementedError('function url matchers in blockRequests on WebKit (use a glob or RegExp)');
    } else if (rule.url !== undefined) regex = `^${globToRegexSource(rule.url)}$`;
    const types = rule.resourceTypes ? [...new Set(rule.resourceTypes.map(t => WEBKIT_TYPES[t] || 'raw'))] : undefined;
    return { regex, types };
  });
}

module.exports = { Route, Request, blockMatches, compileWebKitBlocks };
