// WebKitGTK through webkit_host.py, a GTK + WebKit2 host run as a child process. One host
// process serves a browser; each newView() is a WebKit view with its own context (ephemeral
// or persistent). Commands and replies are JSON lines over the host's stdin and stdout.
// No trusted input on this engine: clicks and typing are synthetic.
const { spawn } = require('child_process');
const path = require('path');

const { MitmProxy } = require('../proxy/mitm');
const { CertAuthority } = require('../proxy/ca');

const HOST = path.join(__dirname, 'webkit_host.py');

async function start({ binary, headless = true, downloadDir = null, userAgent = null }) {
  // One certificate authority per browser, created the first time interception is used.
  let ca = null;
  const certAuthority = () => ca || (ca = new CertAuthority());
  const proxies = new Set();   // every interception proxy started, so close() can stop them all

  const args = ['-I', HOST];
  if (headless) args.push('--headless');
  // GTK_PRINT_BACKENDS=file makes WebKit's print path offer 'Print to File', which is how PDFs are made.
  const proc = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GTK_PRINT_BACKENDS: 'file' } });

  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; });

  let nextId = 0;
  const pending = new Map();
  const viewsById = new Map();
  let buf = '';
  proc.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event === 'url') {
        const v = viewsById.get(msg.view);
        if (v && v.onUrl) v.onUrl(msg.url);
        continue;
      }
      if (msg.event === 'download') {
        const dv = viewsById.get(msg.view);
        if (dv && dv.onDownload) dv.onDownload(msg);
        continue;
      }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || 'webkit host error'));
    }
  });

  const exited = new Promise(res => proc.once('exit', code => {
    for (const p of pending.values()) p.reject(new Error(`webkit host exited (${code}): ${stderr.slice(-400)}`));
    pending.clear();
    res(code);
  }));

  // A host that has gone away (or a pipe that broke) fails the calls waiting on it, instead of crashing the process.
  proc.stdin.on('error', (err) => {
    for (const p of pending.values()) p.reject(new Error(`webkit host pipe failed: ${err.message}`));
    pending.clear();
  });

  const call = (msg, timeout = 60000) => new Promise((resolve, reject) => {
    if (proc.exitCode !== null) return reject(new Error(`webkit host is not running: ${stderr.slice(-400)}`));
    const id = ++nextId;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${msg.op} timed out`)); }, timeout);
    pending.set(id, {
      resolve: v => { clearTimeout(t); resolve(v); },
      reject: e => { clearTimeout(t); reject(e); },
    });
    proc.stdin.write(JSON.stringify({ id, ...msg }) + '\n', (err) => { if (err) { pending.delete(id); clearTimeout(t); reject(err); } });
  });

  // Fail fast when GTK or the WebKit bindings are unusable, before the first real call.
  await new Promise(r => setTimeout(r, 300));
  if (proc.exitCode !== null) throw new Error(`webkit host failed to start: ${stderr.slice(-400)}`);

  const newView = async ({ persistentDir = null } = {}) => {
    const { view } = await call({ op: 'view_new', persistent_dir: persistentDir, download_dir: downloadDir, user_agent: userAgent });
    const v = {
      // GDK events through the GTK pipeline: the page sees isTrusted === true.
      trustedInput: true,
      id: view,
      onUrl: null,
      onDownload: null,
      async pdf(file, opts = {}) { await call({ op: 'pdf', view, path: file, ...opts }, 120000); },
      async setViewportSize(width, height) { await call({ op: 'viewport', view, width, height }); },
      async pointerMove(x, y) { await call({ op: 'pointer', view, kind: 'move', x, y }); },
      async pointerClick(x, y) { await call({ op: 'pointer', view, kind: 'click', x, y }); },
      async typeText(text) { await call({ op: 'text', view, text: String(text) }, 120000); },
      async pressKey(name) { await call({ op: 'key', view, key: name }); },

      // Static block rules, compiled by WebKit's content blocker. rules: [{ regex, types }],
      // where types are WebKit resource types (image, font, media, style-sheet, script, ...).
      // This replaces the whole set. WebKit cannot call back into JavaScript per request, so
      // dynamic routing is not available on this engine.
      async setBlockRules(rules) { await call({ op: 'block_rules', view, rules }, 60000); },

      async preload(src) { await call({ op: 'preload', view, src }); },
      async navigate(url, timeout = 60000) { await call({ op: 'navigate', view, url }, timeout); },
      async evaluate(expression) { return (await call({ op: 'evaluate', view, expr: expression })).value; },
      async screenshot(file, { fullPage = false, clip = null } = {}) {
        await call({ op: 'screenshot', view, path: file, full: !!fullPage, clip });
      },
      async cookiesGet(url = null) { return (await call({ op: 'cookies_get', view, url })).cookies; },
      async cookiesSet(cookies) { await call({ op: 'cookies_set', view, cookies }); },
      async close() { await call({ op: 'view_close', view }).catch(() => {}); },
    };
    // Request interception: the view's traffic goes through a local proxy that asks the
    // decider about every request. Started when routing is first needed, stopped when cleared.
    let proxy = null;
    let decider = null;
    v.setInterception = async (fn) => {
      decider = fn;
      if (!proxy) {
        proxy = new MitmProxy({ decide: (req) => (decider ? decider(req) : null), ca: certAuthority() });
        proxies.add(proxy);
        const port = await proxy.start();
        await call({ op: 'set_proxy', view, port });
      }
    };
    v.clearInterception = async () => {
      decider = null;
      if (proxy) {
        await call({ op: 'set_proxy', view, port: null }).catch(() => {});
        await proxy.stop();
        proxies.delete(proxy);
        proxy = null;
      }
    };
    viewsById.set(view, v);
    return v;
  };

  return {
    name: 'webkit',
    newView,
    async close() {
      for (const p of proxies) await p.stop().catch(() => {});
      proxies.clear();
      try { await call({ op: 'close' }, 5000); } catch {}
      // Let the host exit on its own first, so it can remove its temporary files. Signal it
      // only if it does not finish in time.
      await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
      if (proc.exitCode === null) proc.kill('SIGTERM');
      await Promise.race([exited, new Promise(r => setTimeout(r, 2000))]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
      if (ca) ca.close();
    },
  };
}

module.exports = { start };
