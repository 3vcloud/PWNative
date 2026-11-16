// A certificate authority for the interception proxy. It is created per browser run in a
// temporary directory and removed on close. The browser does not need to trust it, because the
// automation context ignores certificate errors (see transports/webkit_host.py). Leaf certificates
// are issued per host name, using openssl, and cached for the run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { execFileSync } = require('child_process');

function openssl(args, cwd) {
  execFileSync('openssl', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

class CertAuthority {
  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwnative-ca-'));
    this._leaves = new Map();
    this._contexts = new Map();
    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'ca.key'], this.dir);
    openssl(['req', '-x509', '-new', '-key', 'ca.key', '-sha256', '-days', '2',
      '-subj', '/CN=pwnative interception CA',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      '-out', 'ca.pem'], this.dir);
    this._n = 0;
  }

  // Returns { key, cert } PEM strings for a host name or IP address.
  leafFor(host) {
    if (this._leaves.has(host)) return this._leaves.get(host);
    const id = `leaf${++this._n}`;
    const isIp = /^[\d.]+$|:/.test(host);
    const san = isIp ? `IP:${host}` : `DNS:${host}`;
    fs.writeFileSync(path.join(this.dir, `${id}.ext`),
      `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n`);
    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${id}.key`], this.dir);
    openssl(['req', '-new', '-key', `${id}.key`, '-subj', `/CN=${host.slice(0, 60)}`, '-out', `${id}.csr`], this.dir);
    openssl(['x509', '-req', '-in', `${id}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '2', '-sha256', '-extfile', `${id}.ext`, '-out', `${id}.pem`], this.dir);
    const leaf = {
      key: fs.readFileSync(path.join(this.dir, `${id}.key`), 'utf8'),
      cert: fs.readFileSync(path.join(this.dir, `${id}.pem`), 'utf8'),
    };
    this._leaves.set(host, leaf);
    return leaf;
  }

  contextFor(host) {
    if (!this._contexts.has(host)) {
      const { key, cert } = this.leafFor(host);
      this._contexts.set(host, tls.createSecureContext({ key, cert }));
    }
    return this._contexts.get(host);
  }

  // Path to the CA certificate (PEM), for browsers that need to trust it.
  get certPath() { return path.join(this.dir, 'ca.pem'); }

  close() {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

module.exports = { CertAuthority };
