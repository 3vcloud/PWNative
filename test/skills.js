// Runs the real Discord skill code (discord-lib.js from ~/.agents/scripts) on pwnative, against
// a Discord-shaped fixture, on each installed engine. Checks the listing functions the skill
// depends on: DM list collected across scrolling, server rail, and channel lists with server
// switching. Live Discord needs a logged-in account, so it is not part of this run.
//   node test/skills.js [engine ...]
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const pw = require('../src');
const { findAll } = require('../src/find');

// The skill folders have no node_modules of their own. They resolve pwnative from the runtime's
// node_modules, so add that to the module search path before any skill code is loaded.
process.env.NODE_PATH = [process.env.NODE_PATH, path.join(os.homedir(), '.agents', 'scripts', 'node_modules')]
  .filter(Boolean).join(path.delimiter);
require('module')._initPaths();

const LIB = path.join(os.homedir(), '.agents', 'scripts', 'discord-lib.js');
const FIXTURE = pathToFileURL(path.join(__dirname, 'fixtures', 'discord.html')).href;

async function runDiscordListing(engine) {
  const lib = require(LIB);
  const checks = [];
  const check = (name, fn) => {
    try { fn(); checks.push({ name, ok: true }); } catch (e) { checks.push({ name, ok: false, error: e.message }); }
  };
  const browser = await pw[engine].launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(FIXTURE);

    const dms = await lib.listDMs(page);
    check('listDMs: 30 DMs across scrolling', () => assert.strictEqual(dms.length, 30));
    check('listDMs: group name stripped', () => {
      const g = dms.find(d => d.id === '5012');
      assert.ok(g && g.name === 'Group X, 3 Members', g ? g.name : 'missing');
    });

    const servers = await lib.listServers(page);
    check('listServers: 3 servers', () => assert.strictEqual(servers.length, 3));

    const alpha = await lib.listChannels(page, '1001');
    check('listChannels: Alpha has 3 text channels (category excluded)', () => {
      assert.deepStrictEqual(alpha.map(c => c.name), ['general', 'random', 'dev']);
    });
    const beta = await lib.listChannels(page, '1002');
    check('listChannels: switching to Beta lists its channels', () => {
      assert.deepStrictEqual(beta.map(c => c.name), ['lobby', 'news']);
    });
    const current = await lib.getCurrentServer(page);
    check('getCurrentServer: reports the server just selected', () => assert.strictEqual(current.id, '1002'));
    await context.close();
  } finally {
    await browser.close();
  }
  return checks;
}

// msft-token's sign-in detection, on fixture pages that carry the same data-area-config attribute
// Microsoft's account pages use. The rest of msft-token (the login window and cookie capture)
// needs a real Microsoft account, so it is not run here.
async function runMsftSignInDetection(engine) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok, error: detail });
  const msft = require(path.join(os.homedir(), '.agents', 'scripts', 'msft-token.js'));
  const browser = await pw[engine].launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(pathToFileURL(path.join(__dirname, 'fixtures', 'msft-signedin.html')).href);
    check('msft isSignedIn: signed-in page', (await msft.isSignedIn(page)) === true);
    check('msft getAccountEmail: reports the account', (await msft.getAccountEmail(page)) === 'person@example.test');
    await page.goto(pathToFileURL(path.join(__dirname, 'fixtures', 'msft-signedout.html')).href);
    check('msft isSignedIn: signed-out page', (await msft.isSignedIn(page)) === false);
    check('msft getAccountEmail: none when signed out', (await msft.getAccountEmail(page)) === null);
  } finally {
    await browser.close();
  }
  return checks;
}

// The uniform skill runner: not logged in, --login, then a normal run with the saved session.
// Runs on every engine the suite is given.
async function runSessionFlow(engine) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok, error: detail });
  const { runSkill } = pw.skill;
  const envPath = path.join(os.tmpdir(), `pwnative-session-${engine}-${process.pid}.env`);
  try { fs.unlinkSync(envPath); } catch {}
  // Served over HTTP like a real site: cookies on file:// pages have no host, and would not test restore.
  const http = require('http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'fixtures', 'session.html')));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const session = `http://127.0.0.1:${server.address().port}/session.html`;
  let ran = null;
  const cfg = {
    site: 'Fixture',
    url: session,
    loginUrl: session + '?login=1',
    storage: { envPath, key: 'FIXTURE_STORAGE_STATE' },
    isLoggedIn: async (page) => page.locator('#app').isVisible(),
    engine,
    loginHeadless: true,
    run: async (page, context, args) => { ran = { title: await page.title(), args }; },
  };
  const printed = [];
  const realLog = console.log;
  const captureLog = (...a) => printed.push(a.join(' '));
  try {
    console.log = captureLog;
    const notLoggedIn = await runSkill(cfg, ['--list', '--limit', '5']);
    check('no session: exit code 2', notLoggedIn === 2, `got ${notLoggedIn}`);
    const msg = printed.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(Boolean);
    check('no session: message asks for --login',
      !!msg && msg.status === 'not_logged_in' && /--login/.test(msg.message), JSON.stringify(msg));
    check('no session: script did not run', ran === null);

    printed.length = 0;
    const login = await runSkill(cfg, ['--login']);
    check('--login: exit code 0', login === 0, `got ${login}`);
    check('--login: state saved to the env file', fs.existsSync(envPath) &&
      fs.readFileSync(envPath, 'utf8').includes('FIXTURE_STORAGE_STATE='));

    const normal = await runSkill(cfg, ['--list', '--limit', '5']);
    check('restored session: exit code 0', normal === 0, `got ${normal}`);
    check('restored session: script ran with its args', !!ran && ran.title === 'session fixture' &&
      JSON.stringify(ran.args) === JSON.stringify(['--list', '--limit', '5']), JSON.stringify(ran));
  } catch (e) {
    check('session flow', false, e.message);
  } finally {
    console.log = realLog;
    server.close();
    try { fs.unlinkSync(envPath); } catch {}
  }
  return checks;
}

// The OpenCollective helper always launches WebKit. Its launch path is checked here; the site
// itself needs a logged-in account, so only the offline parts run.
async function runOpenCollectiveLaunch(engine) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok, error: detail });
  // The site description the OpenCollective scripts use.
  const OC_SESSION = '/media/jon/C-NVMe-Windows/GitRepositories/agent-skills/opencollective/scripts/oc-session.js';
  const ocSite = require(OC_SESSION).SITE;
  check('oc site: storage key is OC_STORAGE_STATE', ocSite.storage.key === 'OC_STORAGE_STATE');
  const browser = await pw[engine].launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(FIXTURE);
    check('oc isLoggedIn: a page with no sign-in link is logged in', (await ocSite.isLoggedIn(page)) === true);
    // The sign-in page itself is never a valid session, even though it may have no sign-in link.
    const signin = await browser.newContext().then(c => c.newPage());
    await signin.goto('data:text/html,<p>sign in</p>');
    check('oc isLoggedIn: a page outside /signin with no link is logged in', (await ocSite.isLoggedIn(signin)) === true);
    check('oc isLoggedIn: a sign-in link means not logged in', (await ocSite.isLoggedIn(await (async () => {
      const p = await (await browser.newContext()).newPage();
      await p.goto('data:text/html,<a href="/signin">Log In</a>');
      return p;
    })())) === false);
  } finally {
    await browser.close();
  }
  return checks;
}

(async () => {
  const found = findAll();
  const requested = process.argv.slice(2);
  const engines = requested.length ? requested : ['webkit', 'firefox', 'chromium'];
  let failed = 0;
  const report = (title, checks) => {
    console.log(title);
    for (const c of checks) {
      if (!c.ok) failed++;
      console.log(`  ${c.ok ? 'PASS' : 'FAIL'} ${c.name}${c.ok ? '' : ' - ' + c.error}`);
    }
  };
  for (const engine of engines) {
    if (!found[engine]) { console.log(`${engine}: not installed, skipped`); continue; }
    report(`${engine} (${found[engine]}) - discord listing`, await runDiscordListing(engine));
  }
  for (const engine of engines) {
    if (!found[engine]) continue;
    report(`${engine} - skill session flow`, await runSessionFlow(engine));
    report(`${engine} - opencollective launch`, await runOpenCollectiveLaunch(engine));
    report(`${engine} - msft-token sign-in detection`, await runMsftSignInDetection(engine));
  }
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
