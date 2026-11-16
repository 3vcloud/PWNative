// Interception proxy for WebKit. The browser sends all its traffic here. Plain HTTP requests
// arrive with absolute URLs. HTTPS arrives as CONNECT tunnels, which are terminated with a
// certificate from CertAuthority so the request inside can be read and decided. Each request
// is passed to decide({ url, method, headers, resourceType }), which returns
// { type: 'continue' | 'abort' | 'fulfill', ... }. Anything else is forwarded unchanged.
//
// WebSockets are tunnelled without inspection: their frames are not seen or changed.
const http = require('http');
const https = require('https');
const tls = require('tls');
const { URL } = require('url');

// Headers that belong to one connection and must not be forwarded.
const HOP = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te',
  'trailer', 'transfer-encoding', 'upgrade']);

// Sec-Fetch-Dest says what kind of resource a request is, as Chromium and WebKit send it.
const DEST_TYPES = {
  style: 'stylesheet', script: 'script', image: 'image', font: 'font', video: 'media', audio: 'media',
  document: 'document', iframe: 'document', frame: 'document',
};

function resourceTypeOf(headers) {
  const dest = headers['sec-fetch-dest'];
  const mode = headers['sec-fetch-mode'];
  if (dest === undefined) return 'other';
  if (dest === 'empty') {
    if (mode === 'navigate') return 'document';
    if (mode === 'cors' || mode === 'same-origin') return 'fetch';
    return 'other';
  }
  return DEST_TYPES[dest] || 'other';
}

class MitmProxy {
  constructor({ decide, ca }) {
    this.decide = decide;
    this.ca = ca;
    this.sockets = new Set();
    this.tunnels = new Set();
    // Each proxy has its own upstream agents with keep-alive off, so no connection to a site outlives
    // the proxy. A shared keep-alive agent would hold sockets open and keep the process running.
    this.httpAgent = new http.Agent({ keepAlive: false });
    this.httpsAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });
  }

  start() {
    // Requests decrypted from CONNECT tunnels are handled by this server.
    this.inner = http.createServer((req, res) => this._request(req, res));
    this.inner.on('upgrade', (req, sock, head) => this._upgrade(req, sock, head));
    this.inner.on('clientError', (e, sock) => { try { sock.destroy(); } catch {} });

    this.server = http.createServer((req, res) => this._request(req, res));
    this.server.on('connect', (req, sock, head) => this._connect(req, sock, head));
    this.server.on('upgrade', (req, sock, head) => this._upgrade(req, sock, head));
    this.server.on('connection', (s) => this.sockets.add(s));
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port));
    });
  }

  // Closes the listener and every connection at once. Browsers keep connections alive, and a
  // graceful close would wait for them, which can keep the process running.
  async stop() {
    for (const s of this.sockets) s.destroy();
    for (const t of this.tunnels) t.destroy();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.server.close();
  }

  _connect(req, clientSock, head) {
    const authority = req.url;
    const host = authority.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    clientSock.on('error', () => {});
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const tlsSock = new tls.TLSSocket(clientSock, {
      isServer: true,
      secureContext: this.ca.contextFor(host),
      ALPNProtocols: ['http/1.1'],
    });
    tlsSock.authority = authority;
    tlsSock.on('error', () => {});
    this.tunnels.add(tlsSock);
    tlsSock.on('close', () => this.tunnels.delete(tlsSock));
    this.inner.emit('connection', tlsSock);
    if (head && head.length) tlsSock.unshift(head);
  }

  _targetOf(req) {
    // Requests from a CONNECT tunnel carry the tunnel's authority; plain ones carry an absolute URL.
    const authority = req.socket.authority;
    if (authority) return `https://${authority}${req.url}`;
    if (/^https?:\/\//i.test(req.url)) return req.url;
    return `http://${req.headers.host}${req.url}`;
  }

  _request(req, res) {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('error', () => {});
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const url = this._targetOf(req);
      const headers = { ...req.headers };
      let decision = null;
      try {
        decision = await this.decide({ url, method: req.method, headers, resourceType: resourceTypeOf(headers), postData: body.length ? body.toString('utf8') : null });
      } catch {
        decision = null;
      }
      decision = decision || { type: 'continue' };

      if (decision.type === 'abort') {
        req.socket.destroy();
        return;
      }
      if (decision.type === 'fulfill') {
        res.writeHead(decision.status || 200, { ...(decision.headers || {}) });
        res.end(decision.body || '');
        return;
      }

      const target = new URL(decision.url || url);
      const lib = target.protocol === 'https:' ? https : http;
      const outHeaders = {};
      for (const [k, v] of Object.entries(decision.headers || headers)) {
        if (!HOP.has(k.toLowerCase())) outHeaders[k] = v;
      }
      outHeaders.host = target.host;
      const up = lib.request(target, {
        method: decision.method || req.method,
        headers: outHeaders,
        agent: target.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
        rejectUnauthorized: false,   // matches the automation context, which ignores certificate errors
      }, (ures) => {
        const rh = {};
        for (const [k, v] of Object.entries(ures.headers)) if (!HOP.has(k.toLowerCase())) rh[k] = v;
        res.writeHead(ures.statusCode, rh);
        ures.pipe(res);
      });
      up.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      up.end(body);
    });
  }

  // Tunnels a WebSocket upgrade to the origin without reading its frames.
  _upgrade(req, sock, head) {
    sock.on('error', () => {});
    const authority = req.socket.authority || req.headers.host;
    const scheme = req.socket.authority ? 'https:' : 'http:';
    const target = new URL(`${scheme}//${authority}${req.url}`);
    const lib = target.protocol === 'https:' ? https : http;
    const up = lib.request(target, {
      method: 'GET',
      headers: { ...req.headers, host: target.host },
      agent: target.protocol === 'https:' ? this.httpsAgent : this.httpAgent,
      rejectUnauthorized: false,
    });
    up.on('upgrade', (ures, us, uhead) => {
      let out = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}\r\n`;
      for (let i = 0; i < ures.rawHeaders.length; i += 2) out += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
      sock.write(out + '\r\n');
      if (uhead && uhead.length) sock.write(uhead);
      if (head && head.length) us.write(head);
      us.on('error', () => sock.destroy());
      sock.pipe(us);
      us.pipe(sock);
    });
    up.on('response', () => { sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    up.on('error', () => sock.destroy());
    up.end();
  }
}

module.exports = { MitmProxy, resourceTypeOf };
