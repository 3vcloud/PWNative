// Firefox over WebDriver BiDi. Starts a stock Firefox with its own profile and a
// remote-debugging port; never attaches to a Firefox the user already has open.
// newView() makes a tab. An isolated view gets its own BiDi user context (separate cookies
// and storage); a non-isolated view shares the browser's default context.
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const WebSocket = require('ws');
const { NotImplementedError } = require('../errors');
const { MitmProxy } = require('../proxy/mitm');
const { CertAuthority } = require('../proxy/ca');
const { execFileSync } = require('child_process');
const path = require('path');

function which(name) {
  try { return execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.unref();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});

// Sets up HTTPS trust for the profile. Returns { close() }. If certutil is missing, returns a
// no-op with a note, and Firefox runs without the proxy.
// Preferences written to the profile's user.js before Firefox starts.
function downloadPrefs(downloadDir) {
  return [
    'user_pref("browser.download.folderList", 2);',
    `user_pref("browser.download.dir", ${JSON.stringify(downloadDir)});`,
    'user_pref("browser.download.useDownloadDir", true);',
    'user_pref("browser.download.always_ask_before_handling_new_types", false);',
    'user_pref("browser.helperApps.neverAsk.saveToDisk", "application/octet-stream,application/pdf,application/zip,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword,text/plain,text/csv,image/png,image/jpeg,image/gif");',
    'user_pref("pdfjs.disabled", true);',
  ];
}

async function setupHttpsTrust(profileDir, downloadDir, userAgent) {
  const certutil = which('certutil');
  const prefs = downloadPrefs(downloadDir);
  if (userAgent) prefs.push(`user_pref("general.useragent.override", ${JSON.stringify(userAgent)});`);
  if (!certutil) {
    fs.writeFileSync(path.join(profileDir, 'user.js'), prefs.join('\n') + '\n');
    return { certutil: null, close: async () => {} };
  }
  const ca = new CertAuthority();
  const proxy = new MitmProxy({ decide: async () => null, ca });
  const proxyPort = await proxy.start();
  // A fresh NSS database in the profile, holding the proxy's CA as a trusted root.
  if (!fs.existsSync(path.join(profileDir, 'cert9.db'))) {
    execFileSync(certutil, ['-N', '-d', `sql:${profileDir}`, '--empty-password'], { stdio: 'ignore' });
  }
  execFileSync(certutil, ['-A', '-d', `sql:${profileDir}`, '-n', 'pwnative interception CA', '-t', 'C,,',
    '-i', ca.certPath], { stdio: 'ignore' });
  prefs.push(
    'user_pref("network.proxy.type", 1);',
    `user_pref("network.proxy.http", "127.0.0.1");`,
    `user_pref("network.proxy.http_port", ${proxyPort});`,
    `user_pref("network.proxy.ssl", "127.0.0.1");`,
    `user_pref("network.proxy.ssl_port", ${proxyPort});`,
    'user_pref("network.proxy.no_proxies_on", "");',
    'user_pref("network.proxy.allow_hijacking_localhost", true);',
  );
  fs.writeFileSync(path.join(profileDir, 'user.js'), prefs.join('\n') + '\n');
  return {
    certutil,
    close: async () => { await proxy.stop(); ca.close(); },
  };
}

// The file a download landed in, when the browser does not say: the newest file with its name.
function findDownloaded(dir, suggested) {
  const names = fs.readdirSync(dir).filter(f => f === suggested || f.startsWith(suggested + '.') || f.startsWith(suggested + '('));
  if (names.length === 0) return null;
  names.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs - fs.statSync(path.join(dir, a)).mtimeMs);
  return path.join(dir, names[0]);
}

// WebDriver's private-use codepoints for named keys.
const BIDI_KEYS = {
  Enter: '', Escape: '', Tab: '', Backspace: '', Delete: '',
  ArrowUp: '', ArrowDown: '', ArrowLeft: '', ArrowRight: '',
  Home: '', End: '', PageUp: '', PageDown: '', Space: ' ',
};

async function start({ binary, profileDir, headless = true, args: extra = [], downloadDir = null, userAgent = null }) {
  // HTTPS on Firefox goes through the same interception proxy as WebKit, and the proxy's CA is
  // trusted in this profile. That lets Firefox accept the same certificates WebKit accepts.
  // It needs certutil (libnss3-tools). Without it, Firefox runs direct and HTTPS with
  // self-signed certificates fails.
  const trust = await setupHttpsTrust(profileDir, downloadDir, userAgent);

  const port = await freePort();
  const args = ['-no-remote', '-profile', profileDir, '--remote-debugging-port', String(port), ...extra];
  if (headless) args.push('-headless');
  args.push('about:blank');
  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; });
  proc.stdout.on('data', () => {});

  const exited = new Promise(res => proc.once('exit', code => res(code)));
  const deadline = Date.now() + 30000;
  while (!stderr.includes('WebDriver BiDi listening')) {
    if (proc.exitCode !== null) throw new Error(`firefox exited early: ${stderr.slice(-400)}`);
    if (Date.now() > deadline) { proc.kill('SIGKILL'); throw new Error('firefox did not open BiDi in 30s'); }
    await new Promise(r => setTimeout(r, 100));
  }

  const ws = await new Promise((res, rej) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/session`);
    sock.once('open', () => res(sock));
    sock.once('error', rej);
  });

  let nextId = 0;
  const pending = new Map();
  const viewsByContext = new Map();
  const pendingDownloads = new Map();   // context -> { id, suggested }
  let downloadSeq = 0;
  ws.on('message', m => {
    const d = JSON.parse(m);
    if (d.type === 'event') {
      if (d.method === 'browsingContext.downloadWillBegin') {
        const v = viewsByContext.get(d.params.context);
        if (v && v.onDownload) {
          const suggested = d.params.suggestedFilename || path.basename(new URL(d.params.url).pathname) || 'download';
          const id = `${d.params.context}-${++downloadSeq}`;
          pendingDownloads.set(d.params.context, { id, suggested });
          v.onDownload({ type: 'start', id, suggested, url: d.params.url });
        }
        return;
      }
      if (d.method === 'browsingContext.downloadEnd') {
        const v = viewsByContext.get(d.params.context);
        const meta = pendingDownloads.get(d.params.context);
        pendingDownloads.delete(d.params.context);
        if (v && meta) {
          if (d.params.status === 'complete') {
            const file = d.params.filepath || findDownloaded(downloadDir, meta.suggested);
            v.onDownload({ type: 'finish', id: meta.id, path: file });
          } else {
            v.onDownload({ type: 'fail', id: meta.id, error: 'download canceled' });
          }
        }
        return;
      }
      // A request paused by an intercept: hand it to that view's routing.
      if (d.method === 'network.beforeRequestSent') {
        if (d.params.isBlocked) {
          const iv = viewsByContext.get(d.params.context);
          if (iv) iv.handleBlocked(d.params);
        }
        return;
      }
      // Navigation events keep page.url() current. Dispatch to the view for that context.
      const v = viewsByContext.get(d.params && d.params.context);
      if (v && v.onUrl && d.params.url) v.onUrl(d.params.url);
      return;
    }
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    if (d.type === 'error') p.reject(new Error(`${d.error}: ${d.message}`));
    else p.resolve(d.result);
  });
  const call = (method, params = {}, timeout = 60000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await call('session.new', { capabilities: {} });
  await call('session.subscribe', { events: [
    'browsingContext.load', 'browsingContext.historyUpdated', 'browsingContext.fragmentNavigated',
    'network.beforeRequestSent', 'browsingContext.downloadWillBegin', 'browsingContext.downloadEnd',
  ] });
  const tree = await call('browsingContext.getTree', {});
  const initialContext = tree.contexts[0].context;
  let initialUsed = false;

  const makeView = (context) => {
    const view = makeViewBody(context);
    viewsByContext.set(context, view);
    return view;
  };

  const makeViewBody = (context) => ({
    trustedInput: true,
    context,
    onUrl: null,
    onDownload: null,
    _intercept: null,

    async pdf(file, { widthMm, heightMm, margins, printBackground }) {
      const cm = (mm) => mm / 10;
      const params = {
        context,
        background: !!printBackground,
        margin: { top: cm(margins.top), bottom: cm(margins.bottom), left: cm(margins.left), right: cm(margins.right) },
      };
      if (widthMm || heightMm) params.page = { width: cm(widthMm || 210), height: cm(heightMm || 297) };
      const r = await call('browsingContext.print', params, 120000);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },

    async setViewportSize(width, height) {
      await call('browsingContext.setViewport', { context, viewport: { width, height } });
    },

    _interceptId: null,

    // routing: fn(request) -> { type: 'continue' | 'abort' | 'fulfill', ... }. Every request
    // is paused until fn answers, so the answer must always be sent.
    async setInterception(fn) {
      this._intercept = fn;
      if (!this._interceptId) {
        const r = await call('network.addIntercept', { phases: ['beforeRequestSent'], contexts: [context] });
        this._interceptId = r.intercept;
      }
    },

    async clearInterception() {
      this._intercept = null;
      if (this._interceptId) {
        await call('network.removeIntercept', { intercept: this._interceptId }).catch(() => {});
        this._interceptId = null;
      }
    },

    async handleBlocked(p) {
      const headers = bidiHeadersToObject(p.request.headers);
      const req = {
        url: p.request.url,
        method: p.request.method,
        headers,
        resourceType: guessResourceType(p.request.url, headers),
      };
      let decision = { type: 'continue' };
      if (this._intercept) {
        try { decision = (await this._intercept(req)) || decision; } catch { decision = { type: 'continue' }; }
      }
      const id = p.request.request;
      try {
        if (decision.type === 'abort') {
          await call('network.failRequest', { request: id });
        } else if (decision.type === 'fulfill') {
          await call('network.provideResponse', {
            request: id,
            statusCode: decision.status || 200,
            headers: objectToBidiHeaders(decision.headers),
            body: { type: 'base64', value: Buffer.from(decision.body || '').toString('base64') },
          });
        } else {
          const params = { request: id };
          if (decision.url) params.url = decision.url;
          if (decision.method) params.method = decision.method;
          if (decision.headers) params.headers = objectToBidiHeaders(decision.headers);
          await call('network.continueRequest', params);
        }
      } catch {
        // The request was cancelled or already answered; nothing left to do.
      }
    },


    async preload(src) {
      await call('script.addPreloadScript', { functionDeclaration: `() => { ${src} }`, contexts: [context] });
    },

    async navigate(url, timeout = 60000) {
      await call('browsingContext.navigate', { context, url, wait: 'complete' }, timeout);
    },

    // Evaluates an expression and returns its string value.
    async evaluate(expression) {
      const r = await call('script.evaluate', { expression, target: { context }, awaitPromise: true, resultOwnership: 'none' });
      if (r.type === 'exception') throw new Error(r.exceptionDetails?.text || 'page exception');
      return r.result.value;
    },

    async pointerClick(x, y) {
      await call('input.performActions', { context, actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      }] });
      await call('input.releaseActions', { context }).catch(() => {});
    },

    async typeText(text) {
      const actions = [];
      for (const ch of text) actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
      await call('input.performActions', { context, actions: [{ type: 'key', id: 'kbd', actions }] });
      await call('input.releaseActions', { context }).catch(() => {});
    },

    async pressKey(name) {
      const value = BIDI_KEYS[name] || name;
      await call('input.performActions', { context, actions: [{ type: 'key', id: 'kbd', actions: [
        { type: 'keyDown', value }, { type: 'keyUp', value }] }] });
      await call('input.releaseActions', { context }).catch(() => {});
    },

    async pointerMove(x, y) {
      await call('input.performActions', { context, actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' }],
      }] });
      await call('input.releaseActions', { context }).catch(() => {});
    },

    async screenshot(file, { fullPage = false, clip = null } = {}) {
      // BiDi's origin 'document' captures the whole page; older Firefox builds reject it.
      const params = { context, origin: fullPage ? 'document' : 'viewport' };
      if (clip) params.clip = { type: 'box', x: clip.x, y: clip.y, width: clip.width, height: clip.height };
      const r = await call('browsingContext.captureScreenshot', params);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },

    async cookiesGet(url = null) {
      const r = await call('storage.getCookies', { partition: { type: 'context', context } });
      const host = url ? new URL(url).hostname : null;
      return r.cookies
        .filter(c => !host || host === c.domain.replace(/^\./, '') || host.endsWith('.' + c.domain.replace(/^\./, '')))
        .map(c => ({
          name: c.name, value: c.value.value, domain: c.domain, path: c.path,
          expires: c.expiry ?? -1, httpOnly: !!c.httpOnly, secure: !!c.secure,
          sameSite: c.sameSite ? c.sameSite[0].toUpperCase() + c.sameSite.slice(1) : 'Lax',
        }));
    },

    async cookiesSet(cookies) {
      for (const c of cookies) {
        const cookie = {
          name: c.name, value: { type: 'string', value: c.value }, domain: c.domain, path: c.path || '/',
          httpOnly: !!c.httpOnly, secure: !!c.secure,
        };
        if (c.expires && c.expires > 0) cookie.expiry = Math.floor(c.expires);
        await call('storage.setCookie', { cookie, partition: { type: 'context', context } });
      }
    },

    async close() {
      await call('browsingContext.close', { context }).catch(() => {});
    },
  });

  // newView({ isolated }): the first non-isolated view is the tab Firefox opened at launch.
  const newView = async ({ isolated = false } = {}) => {
    if (!isolated && !initialUsed) {
      initialUsed = true;
      return makeView(initialContext);
    }
    const params = { type: 'tab' };
    if (isolated) params.userContext = await createUserContext();
    const created = await call('browsingContext.create', params);
    return makeView(created.context);
  };

  const userContexts = [];
  const createUserContext = async () => {
    const r = await call('browser.createUserContext', {});
    userContexts.push(r.userContext);
    return r.userContext;
  };

  const close = async () => {
    try { await call('browser.close', {}, 10000); } catch {}
    try { ws.close(); } catch {}
    if (proc.exitCode === null) proc.kill('SIGTERM');
    await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };

  return { name: 'firefox', newView, close: async () => { await close(); await trust.close(); }, NotImplementedError };
}

// BiDi header lists are [{ name, value: { type, value } }]. pwnative uses plain objects.
function bidiHeadersToObject(list) {
  const out = {};
  for (const h of list || []) out[h.name.toLowerCase()] = h.value && h.value.value !== undefined ? h.value.value : h.value;
  return out;
}

function objectToBidiHeaders(obj) {
  return Object.entries(obj || {}).map(([name, value]) => ({ name, value: { type: 'string', value: String(value) } }));
}

// BiDi does not report the resource type of a request, so infer it from the URL's extension
// and the Accept header. Good enough for the blocking rules scripts use.
function guessResourceType(url, headers) {
  const accept = String(headers.accept || '');
  const ext = (url.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  const byExt = {
    png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', ico: 'image', avif: 'image',
    woff: 'font', woff2: 'font', ttf: 'font', otf: 'font', eot: 'font',
    css: 'stylesheet', js: 'script', mjs: 'script',
    mp4: 'media', webm: 'media', mp3: 'media', ogg: 'media', wav: 'media',
  };
  if (ext && byExt[ext]) return byExt[ext];
  if (accept.includes('text/css')) return 'stylesheet';
  if (accept.includes('image/')) return 'image';
  if (accept.includes('text/html')) return 'document';
  return 'other';
}

module.exports = { start };
