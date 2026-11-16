// Chromium family (Chrome, Chromium, Edge) over the Chrome DevTools Protocol. Starts the
// browser with its own profile directory; the DevTools port is read from the
// DevToolsActivePort file Chromium writes into that profile, so nothing is shared with a
// browser the user already has open.
// newView() opens a page. Isolated views use a separate browser context (own cookies and
// storage); non-isolated views use the default context.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitForDevToolsFile(profileDir, proc, timeoutMs = 30000) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (proc.exitCode !== null) throw new Error(`browser exited early (code ${proc.exitCode})`);
    try {
      const [port, wsPath] = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      if (port && wsPath) return { port: Number(port), wsPath };
    } catch {}
    await sleep(100);
  }
  throw new Error('browser did not write DevToolsActivePort');
}

// Virtual key codes and DOM code names for the named keys Locator.press() accepts.
const CDP_KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  Space: { code: 'Space', vk: 32, text: ' ' },
};

async function start({ binary, profileDir, headless = true, args: extra = [], downloadDir = null, userAgent = null }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--ignore-certificate-errors',   // same policy as WebKit's automation context
    ...extra,
  ];
  if (userAgent) args.push(`--user-agent=${userAgent}`);
  if (headless) args.push('--headless=new');
  args.push('about:blank');
  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; });
  proc.stdout.on('data', () => {});
  const exited = new Promise(res => proc.once('exit', code => res(code)));

  const { port, wsPath } = await waitForDevToolsFile(profileDir, proc);
  const browserWs = await new Promise((res, rej) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { perMessageDeflate: false });
    sock.once('open', () => res(sock));
    sock.once('error', rej);
  });

  let nextId = 0;
  const pending = new Map();
  const viewsBySession = new Map();
  const viewsByTarget = new Map();     // main frame id == target id, so downloads route by frame
  const downloadMeta = new Map();      // guid -> { view, suggested }
  browserWs.on('message', m => {
    const d = JSON.parse(m);
    if (d.method === 'Browser.downloadWillBegin') {
      const v = viewsByTarget.get(d.params.frameId);
      if (v && v.onDownload) {
        downloadMeta.set(d.params.guid, { view: v, suggested: d.params.suggestedFilename });
        v.onDownload({ type: 'start', id: d.params.guid, suggested: d.params.suggestedFilename, url: d.params.url });
      }
      return;
    }
    if (d.method === 'Browser.downloadProgress') {
      const meta = downloadMeta.get(d.params.guid);
      if (!meta) return;
      if (d.params.state === 'completed') {
        // Chromium saves each download under its guid; rename it to the suggested name, as WebKit does.
        const from = path.join(downloadDir, d.params.guid);
        const to = path.join(downloadDir, `${d.params.guid}-${meta.suggested}`);
        try { fs.renameSync(from, to); } catch {}
        meta.view.onDownload({ type: 'finish', id: d.params.guid, path: to });
        downloadMeta.delete(d.params.guid);
      } else if (d.params.state === 'canceled') {
        meta.view.onDownload({ type: 'fail', id: d.params.guid, error: 'download canceled' });
        downloadMeta.delete(d.params.guid);
      }
      return;
    }
    if (d.method === 'Fetch.requestPaused' && d.sessionId) {
      const fv = viewsBySession.get(d.sessionId);
      if (fv) fv.handlePaused(d.params);
      return;
    }
    if (d.method === 'Page.frameNavigated' && d.sessionId && !d.params.frame.parentId) {
      // Main-frame navigation: keeps page.url() current.
      const v = viewsBySession.get(d.sessionId);
      if (v && v.onUrl) v.onUrl(d.params.frame.url);
      return;
    }
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    if (d.error) p.reject(new Error(`${d.error.message} (${d.error.code})`));
    else p.resolve(d.result);
  });
  const send = (method, params = {}, sessionId, timeout = 60000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
    browserWs.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });

  if (downloadDir) {
    await send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true });
  }

  const makeView = async (targetId) => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    const view = {
      trustedInput: true,
      targetId,
      onUrl: null,
      onDownload: null,

      async pdf(file, { widthMm, heightMm, margins, printBackground }) {
        const inches = (mm) => mm / 25.4;
        const params = {
          printBackground: !!printBackground,
          paperWidth: inches(widthMm),
          marginTop: inches(margins.top), marginBottom: inches(margins.bottom),
          marginLeft: inches(margins.left), marginRight: inches(margins.right),
        };
        if (heightMm) params.paperHeight = inches(heightMm);
        const r = await send('Page.printToPDF', params, sessionId, 120000);
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      },

      async setViewportSize(width, height) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
      },
      _intercept: null,

      // routing: fn(request) -> { type: 'continue' | 'abort' | 'fulfill', ... }. Every request
      // is paused until fn answers, so the answer must always be sent.
      async setInterception(fn) {
        this._intercept = fn;
        await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
      },

      async clearInterception() {
        this._intercept = null;
        await send('Fetch.disable', {}, sessionId).catch(() => {});
      },

      async handlePaused(p) {
        const req = {
          url: p.request.url,
          method: p.request.method,
          headers: p.request.headers || {},
          resourceType: String(p.resourceType || 'Other').toLowerCase(),
        };
        let decision = { type: 'continue' };
        if (this._intercept) {
          try { decision = (await this._intercept(req)) || decision; } catch { decision = { type: 'continue' }; }
        }
        const requestId = p.requestId;
        try {
          if (decision.type === 'abort') {
            await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
          } else if (decision.type === 'fulfill') {
            await send('Fetch.fulfillRequest', {
              requestId,
              responseCode: decision.status || 200,
              responseHeaders: Object.entries(decision.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
              body: Buffer.from(decision.body || '').toString('base64'),
            }, sessionId);
          } else {
            const params = { requestId };
            if (decision.url) params.url = decision.url;
            if (decision.method) params.method = decision.method;
            if (decision.headers) {
              params.headers = Object.entries(decision.headers).map(([name, value]) => ({ name, value: String(value) }));
            }
            await send('Fetch.continueRequest', params, sessionId);
          }
        } catch {
          // The request was cancelled or already answered.
        }
      },


      async preload(src) {
        await send('Page.addScriptToEvaluateOnNewDocument', { source: src }, sessionId);
      },

      async navigate(url, timeout = 60000) {
        const r = await send('Page.navigate', { url }, sessionId, timeout);
        if (r.errorText) throw new Error(`navigate failed: ${r.errorText}`);
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          if ((await view.evaluate('document.readyState')) === 'complete') return;
          await sleep(100);
        }
        throw new Error('navigate: page did not finish loading');
      },

      async evaluate(expression) {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'page exception');
        }
        return r.result.value;
      },

      async pointerClick(x, y) {
        const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 };
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y }, sessionId);
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, sessionId);
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base }, sessionId);
      },

      async typeText(text) {
        for (const ch of text) {
          await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, sessionId);
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, sessionId);
        }
      },

      async pressKey(name) {
        const named = CDP_KEYS[name];
        const ev = named ? { key: name, code: named.code, windowsVirtualKeyCode: named.vk, text: named.text }
          : { key: name, text: name };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...ev }, sessionId);
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev }, sessionId);
      },

      async pointerMove(x, y) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) }, sessionId);
      },

      async screenshot(file, { fullPage = false, clip = null } = {}) {
        const params = { format: 'png', captureBeyondViewport: !!fullPage };
        if (clip) params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
        if (fullPage && !clip) {
          // Capture the whole content area measured now, rather than relying on the flag alone.
          const m = await send('Page.getLayoutMetrics', {}, sessionId);
          const size = m.cssContentSize || m.contentSize;
          params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
        }
        const r = await send('Page.captureScreenshot', params, sessionId);
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      },

      async cookiesGet(url = null) {
        const r = await send('Storage.getCookies', { browserContextId: view.browserContextId }).catch(
          () => send('Network.getAllCookies', {}, sessionId));
        const host = url ? new URL(url).hostname : null;
        return r.cookies
          .filter(c => !host || host === c.domain.replace(/^\./, '') || host.endsWith('.' + c.domain.replace(/^\./, '')))
          .map(c => ({
            name: c.name, value: c.value, domain: c.domain, path: c.path,
            expires: c.expires ?? -1, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax',
          }));
      },

      async cookiesSet(cookies) {
        await send('Network.setCookies', { cookies: cookies.map(c => ({ ...c, expires: c.expires > 0 ? c.expires : undefined })) }, sessionId);
      },

      async close() {
        await send('Target.closeTarget', { targetId }).catch(() => {});
      },
    };
    viewsBySession.set(sessionId, view);
    viewsByTarget.set(targetId, view);
    return view;
  };

  // newView({ isolated }): isolated views live in their own browser context.
  const newView = async ({ isolated = false } = {}) => {
    let browserContextId;
    if (isolated) {
      ({ browserContextId } = await send('Target.createBrowserContext', {}));
      // Download behaviour is per browser context, so every isolated context needs it too.
      if (downloadDir) {
        await send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, browserContextId, eventsEnabled: true });
      }
    }
    const params = { url: 'about:blank' };
    if (browserContextId) params.browserContextId = browserContextId;
    const { targetId } = await send('Target.createTarget', params);
    const view = await makeView(targetId);
    view.browserContextId = browserContextId;
    return view;
  };

  const close = async () => {
    try { await send('Browser.close', {}, undefined, 10000); } catch {}
    try { browserWs.close(); } catch {}
    if (proc.exitCode === null) proc.kill('SIGTERM');
    await Promise.race([exited, sleep(5000)]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };

  return { name: 'chromium', newView, close, stderr: () => stderr };
}

module.exports = { start };
