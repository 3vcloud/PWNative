// Finds a usable browser per engine on this machine. Each engine has an env override
// (BROWSER_CHROMIUM, BROWSER_FIREFOX, BROWSER_WEBKIT_PYTHON) that wins over the search.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const exists = p => { try { fs.accessSync(p); return true; } catch { return false; } };

function which(name) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
    return out && exists(out) ? out : null;
  } catch { return null; }
}

function winRoots() {
  return [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
}

// Chromium family, in preference order. Edge is Chromium too, so it shares the transport.
function findChromium() {
  if (process.env.BROWSER_CHROMIUM) return process.env.BROWSER_CHROMIUM;
  if (process.platform === 'win32') {
    for (const rel of ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']) {
      for (const root of winRoots()) { const p = path.join(root, rel); if (exists(p)) return p; }
    }
    return null;
  }
  if (process.platform === 'darwin') {
    for (const p of ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                     '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']) {
      if (exists(p)) return p;
    }
    return null;
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const p = which(name); if (p) return p;
  }
  // A Chrome for Testing install made by @puppeteer/browsers (see README).
  const cached = path.join(require('os').homedir(), '.cache', 'pwnative-browsers', 'chrome');
  try {
    const versions = fs.readdirSync(cached).sort();
    for (const v of versions.reverse()) {
      const p = path.join(cached, v, 'chrome-linux64', 'chrome');
      if (exists(p)) return p;
    }
  } catch {}
  return null;
}

function findFirefox() {
  if (process.env.BROWSER_FIREFOX) return process.env.BROWSER_FIREFOX;
  if (process.platform === 'win32') {
    for (const root of winRoots()) {
      const p = path.join(root, 'Mozilla Firefox', 'firefox.exe'); if (exists(p)) return p;
    }
    return null;
  }
  if (process.platform === 'darwin') {
    const p = '/Applications/Firefox.app/Contents/MacOS/firefox'; return exists(p) ? p : null;
  }
  return which('firefox');
}

// WebKitGTK runs through a Python host that needs gi with WebKit2 4.1. Not available on Windows.
function findWebKit() {
  if (process.platform === 'win32') return null;
  const py = process.env.BROWSER_WEBKIT_PYTHON || which('python3');
  if (!py) return null;
  try {
    execFileSync(py, ['-I', '-c', "import gi; gi.require_version('Gtk','3.0'); gi.require_version('WebKit2','4.1'); from gi.repository import WebKit2"],
      { stdio: 'ignore', timeout: 15000 });
    return py;
  } catch { return null; }
}

// Returns { chromium, firefox, webkit } with the executable path, or null when not installed.
function findAll() {
  return { chromium: findChromium(), firefox: findFirefox(), webkit: findWebKit() };
}

module.exports = { findAll, findChromium, findFirefox, findWebKit };
