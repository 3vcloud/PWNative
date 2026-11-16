// A uniform runner for skill scripts. Each skill describes its site once, and every script runs
// through the same flow:
//
//   1. Restore the saved session (a Playwright storage state, kept in a .env file) into a fresh context.
//   2. Open the site and check for a valid session with a DOM check (isLoggedIn).
//   3. If there is no valid session, print a JSON message for the caller (an LLM or a person) and
//      exit 2. The message says how to log in.
//   4. Otherwise run the script's work with (page, context, args).
//
// `--login` opens a visible browser on the login page and waits until the session is valid.
// Valid means the DOM check passes and, if the site sets specific cookies, those cookies exist too.
// The session is then saved to the .env file.
//
// A site config looks like:
//   {
//     site: 'Discord',
//     url: 'https://discord.com/channels/@me',       // page to open to check the session
//     loginUrl: 'https://discord.com/login',          // page to open for --login (defaults to url)
//     loginHint: 'node pw.js exec <script> --login',  // how a person logs in, for the message
//     storage: { envPath, key },                      // where the storage state is kept
//     isLoggedIn: async (page) => boolean,            // DOM check
//     loginCookies: ['name', ...],                    // optional: cookies that must exist as well
//     engine: 'webkit', headless: true,              // optional (headless: false for a visible run)
//     loginHeadless: false,                           // optional: --login runs headed by default
//     setup: async (page, context) => void,          // optional: runs before the first navigation
//     run: async (page, context, args) => exitCode?,  // the script's work; may return a numeric exit code
//   }

const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// During --login the page is saved to a file every few seconds, so a failed sign-in can be inspected.
async function snapshotPage(page, site, context) {
  const slug = site.toLowerCase().replace(/\W+/g, '-');
  const file = path.join(os.tmpdir(), `pwnative-login-${slug}.html`);
  // The session at this moment, so a failure can be restored and inspected without signing in again.
  if (context) {
    try { fs.writeFileSync(path.join(os.tmpdir(), `pwnative-login-${slug}.state.json`), JSON.stringify(await context.storageState())); } catch {}
  }
  try {
    const info = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body ? document.body.innerText : '').slice(0, 4000),
      html: document.documentElement.outerHTML.slice(0, 500000),
    }));
    fs.writeFileSync(file, `<!-- url: ${info.url}\n title: ${info.title}\n${info.text.slice(0, 1000).replace(/-->/g, '')} -->\n${info.html}`);
    return { file, url: info.url, title: info.title, text: info.text };
  } catch (e) {
    return { file, error: e.message };
  }
}
const CONFIRM_TIMEOUT_MS = 60 * 1000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const scriptBase = (p) => path.basename(String(p || 'script.js'));

// ---- .env storage: KEY=value lines, values base64-encoded JSON for storage states.

function readEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i !== -1) out[t.slice(0, i)] = t.slice(i + 1);
  }
  return out;
}

function makeStore({ envPath, key }) {
  return {
    load() {
      const value = readEnv(envPath)[key];
      if (!value) return null;
      try { return JSON.parse(Buffer.from(value, 'base64').toString('utf8')); } catch { return null; }
    },
    save(state) {
      const current = readEnv(envPath);
      current[key] = Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
      fs.mkdirSync(path.dirname(envPath), { recursive: true });
      fs.writeFileSync(envPath, Object.entries(current).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', 'utf8');
    },
  };
}

// ---- session checks

async function isValid(cfg, page) {
  try { return !!(await cfg.isLoggedIn(page)); } catch { return false; }
}

async function cookiesPresent(cfg, context) {
  if (!cfg.loginCookies || cfg.loginCookies.length === 0) return true;
  const names = new Set((await context.cookies(cfg.url)).map(c => c.name));
  return cfg.loginCookies.every(n => names.has(n));
}

async function openSession(cfg, { headless, setup = true }) {
  const store = makeStore(cfg.storage);
  const state = store.load();
  // Loaded here, not at the top: index.js exports this module, so requiring index at load time is circular.
  const browser = await require('./index')[cfg.engine || 'webkit'].launch({ headless, userAgent: cfg.userAgent });
  const context = await browser.newContext(state ? { storageState: state } : {});
  const page = await context.newPage();
  // Site setup that must happen before the first navigation, e.g. request blocking.
  // Not run for --login: a sign-in page needs its stylesheets and images, as a person would see it.
  if (setup && cfg.setup) await cfg.setup(page, context);
  return { browser, context, page, store };
}

// ---- the two modes

async function login(cfg) {
  // Login is headed unless the config says otherwise (tests use headless logins).
  const s = await openSession(cfg, { headless: cfg.loginHeadless === true, setup: false });
  try {
    await s.page.goto(cfg.loginUrl || cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    process.stderr.write(JSON.stringify({
      status: 'waiting_for_login', site: cfg.site,
      message: `Log in to ${cfg.site} in the browser window. Waiting up to 5 minutes.`,
    }) + '\n');
    const end = Date.now() + LOGIN_TIMEOUT_MS;
    let done = false;
    let last = null;
    let polls = 0;
    while (Date.now() < end) {
      if ((await isValid(cfg, s.page)) && (await cookiesPresent(cfg, s.context))) { done = true; break; }
      if (polls++ % 3 === 0) last = await snapshotPage(s.page, cfg.site, s.context);
      await sleep(1000);
    }
    if (!done) {
      last = await snapshotPage(s.page, cfg.site, s.context);
      return { status: 'login_timeout', site: cfg.site, page: last, message: `${cfg.site} login was not completed within 5 minutes. The last page is saved at ${last.file}.` };
    }
    // Confirm on the target page, where the DOM check is reliable.
    await s.page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // The app renders after DOMContentLoaded, so the DOM check waits for it rather than running once.
    const rendered = Date.now() + CONFIRM_TIMEOUT_MS;
    while (!(await isValid(cfg, s.page)) && Date.now() < rendered) await sleep(1000);
    if (!(await isValid(cfg, s.page))) {
      const snap = await snapshotPage(s.page, cfg.site, s.context);
      return { status: 'login_failed', site: cfg.site, page: snap, message: `${cfg.site} did not show a valid session after login. The page is saved at ${snap.file}.` };
    }
    s.store.save(await s.context.storageState());
    return { status: 'logged_in', site: cfg.site, message: `${cfg.site} session saved.` };
  } finally {
    await s.browser.close().catch(() => {});
  }
}

async function work(cfg, args, scriptName) {
  const s = await openSession(cfg, { headless: cfg.headless !== false });
  try {
    await s.page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    // Single-page apps render after the DOM is ready, so keep checking for a while before giving up.
    const checkEnd = Date.now() + 20000;
    while (!(await isValid(cfg, s.page)) && Date.now() < checkEnd) await sleep(1000);
    if (!(await isValid(cfg, s.page))) {
      return {
        exitCode: 2,
        result: {
          status: 'not_logged_in', site: cfg.site,
          message: `No valid ${cfg.site} session. Ask the user to log in with: ${cfg.loginHint || `node ${scriptBase(scriptName)} --login`}`,
        },
      };
    }
    // A script may return a number as its exit code. Anything else counts as success.
    const code = await cfg.run(s.page, s.context, args);
    return { exitCode: typeof code === 'number' ? code : 0 };
  } catch (e) {
    return { exitCode: 1, result: { status: 'error', site: cfg.site, message: e.message } };
  } finally {
    await s.browser.close().catch(() => {});
  }
}

// Runs a skill script. argv is process.argv.slice(2). Returns the exit code, and prints a JSON
// result line on stdout when the script has nothing else to say (login messages and errors).
async function runSkill(cfg, argv, scriptName = process.argv[1]) {
  const isLogin = argv.includes('--login');
  const args = argv.filter(a => a !== '--login');
  if (isLogin) {
    // A site can replace the default login with its own steps, e.g. a magic link. It gets the full argv.
    const result = cfg.loginFlow ? await cfg.loginFlow(argv) : await login(cfg);
    console.log(JSON.stringify(result));
    return result.status === 'logged_in' ? 0 : 2;
  }
  const { exitCode, result } = await work(cfg, args, scriptName);
  // Success prints nothing from the runner: the script writes its own output.
  if (exitCode !== 0) console.log(JSON.stringify(result));
  return exitCode;
}

// For a script that runs on its own: `if (require.main === module) runAsMain(config)`.
function runAsMain(cfg) {
  runSkill(cfg, process.argv.slice(2), process.argv[1]).then(code => { process.exitCode = code; },
    (e) => { console.log(JSON.stringify({ status: 'error', site: cfg.site, message: e.message })); process.exitCode = 1; });
}

module.exports = { runSkill, runAsMain, makeStore, readEnv };
