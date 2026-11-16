// Download, as Playwright's page 'download' event gives it. The engine reports a download start, then
// either a finish (with the file's path) or a failure. The file is saved in the browser's download
// directory; saveAs() copies it to the caller's path.
const fs = require('fs');
const path = require('path');

class Download {
  constructor(page, { suggested, url }) {
    this._page = page;
    this._suggested = suggested;
    this._url = url || null;
    this._failure = null;
    this._filePath = null;
    this._settled = false;
    this._done = new Promise((resolve) => { this._resolve = resolve; });
  }

  page() { return this._page; }
  url() { return this._url; }
  suggestedFilename() { return this._suggested; }
  failure() { return this._failure; }

  // Resolves to the downloaded file's path once complete, or null if the download failed.
  async path() {
    const p = await this._done;
    return this._failure ? null : p;
  }

  async saveAs(dest) {
    const src = await this.path();
    if (!src) throw new Error(`download failed: ${this._failure || 'unknown error'}`);
    fs.mkdirSync(path.dirname(path.resolve(dest)), { recursive: true });
    fs.copyFileSync(src, dest);
  }

  async delete() {
    const p = await this.path();
    if (p) fs.rmSync(p, { force: true });
  }

  _finish(filePath) {
    if (this._settled) return;
    this._settled = true;
    this._filePath = filePath;
    this._resolve(filePath);
  }

  _fail(error) {
    if (this._settled) return;
    this._settled = true;
    this._failure = error || 'download failed';
    this._resolve(null);
  }
}

module.exports = { Download };
