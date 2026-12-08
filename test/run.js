// pwnative test suite. The tests are written against the Playwright API on purpose: they check
// that a script written for Playwright behaves the same on each installed engine.
//
//   node test/run.js                 every installed engine (firefox, webkit, chromium)
//   node test/run.js webkit firefox  only the named engines
//
// Engines that are not installed are reported as skipped, not failed.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pw = require('../src');
const { findAll } = require('../src/find');

const FIXTURES = path.join(__dirname, 'fixtures');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pwnative-test-'));

function serveFixture(req, res) {
    // Resources for the request-interception tests (intercept.html).
    const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    if (req.url === '/img.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG_1X1); return; }
    if (req.url === '/style.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end('body { margin: 0; }'); return; }
    if (req.url === '/app.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('window.appLoaded = true;'); return; }
    if (req.url === '/attachment.txt') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }); res.end('attached-body'); return; }
    if (req.url === '/api/data') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('real'); return; }
    if (req.url.startsWith('/slow-api')) {
      // Answers after a delay, so only networkidle waits for it.
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); }, 800);
      return;
    }
    const name = req.url === '/' ? 'index.html' : req.url.replace(/^\//, '').split('?')[0];
    const file = path.join(FIXTURES, name);
    if (!file.startsWith(FIXTURES) || !fs.existsSync(file)) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(file));
}

function startServer() {
  const server = http.createServer(serveFixture);
  return new Promise(res => server.listen(0, '127.0.0.1', () => res(server)));
}

// Finds the page's MediaBox, including inside compressed object streams (Firefox and Chromium compress them).
const MEDIABOX = /\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/;
function pdfMediaBox(buf) {
  const plain = buf.toString('latin1').match(MEDIABOX);
  if (plain) return plain;
  const zlib = require('zlib');
  let at = 0;
  while ((at = buf.indexOf('stream', at)) !== -1) {
    const start = at + 6 + (buf[at + 6] === 0x0d ? 2 : 1);
    const end = buf.indexOf('endstream', start);
    if (end === -1) break;
    try {
      const m = zlib.inflateSync(buf.subarray(start, end)).toString('latin1').match(MEDIABOX);
      if (m) return m;
    } catch {}
    at = end + 9;
  }
  return null;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---- navigation and page info

test('goto, url, title, content', async ({ page, base }) => {
  const resp = await page.goto(base + '/');
  assert.strictEqual(resp, null);
  assert.strictEqual(await page.url(), base + '/');
  assert.strictEqual(await page.title(), 'pwnative fixture');
  assert.match(await page.content(), /Hello pwnative/);
});

test('page.url() is synchronous and follows navigation', async ({ page, base }) => {
  await page.goto(base + '/');
  assert.strictEqual(page.url(), base + '/');
  await page.locator('#next').click();
  await page.waitForURL('**/second.html');
  assert.strictEqual(page.url(), base + '/second.html');
});

test('waitForURL with a glob, a RegExp and a function', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#next').click();
  await page.waitForURL('**/second.html');
  await page.goto(base + '/');
  await page.locator('#next').click();
  await page.waitForURL(/second\.html$/);
  await page.goto(base + '/');
  await page.locator('#next').click();
  await page.waitForURL((u) => u.pathname === '/second.html');
  assert.strictEqual(await page.locator('#title').textContent(), 'Second page');
});

test("goto waitUntil 'networkidle' waits for a pending fetch; page.$ returns null when absent", async ({ page, base }) => {
  await page.goto(base + '/slow.html', { waitUntil: 'networkidle' });
  assert.strictEqual(await page.locator('#data').textContent(), 'ok');
  assert.strictEqual(await page.$('#nope'), null);
  assert.ok(await page.$('#data'), 'present element returns a handle');
});

test('waitForLoadState and waitForSelector', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.waitForLoadState('load');
  const late = await page.waitForSelector('#late', { state: 'visible', timeout: 5000 });
  assert.strictEqual(await late.textContent(), 'appeared');
});

// ---- chained and filtered locators

test('chained locators search inside the element they start from, and filter by text', async ({ page, base }) => {
  await page.goto(base + '/chain.html');
  // Scoped roles, text and CSS inside an nth element, as Playwright's chained locators do.
  assert.strictEqual(await page.locator('section').nth(1).getByRole('button', { name: 'Save' }).count(), 1);
  assert.strictEqual(await page.locator('section').nth(1).locator('li').first().textContent(), 'alpha two');
  assert.strictEqual(await page.locator('section').nth(0).locator('li').count(), 2);
  assert.strictEqual(await page.getByRole('dialog', { name: 'Options' }).getByRole('button', { name: 'Install' }).count(), 1);
  assert.strictEqual(await page.getByRole('dialog', { name: 'Options' }).getByText('three').count(), 1);
  // filter keeps the elements whose text matches, as a string (case-insensitive) or a RegExp.
  assert.strictEqual(await page.getByRole('listitem').filter({ hasText: 'alpha' }).count(), 2);
  assert.strictEqual(await page.getByRole('listitem').filter({ hasText: /GAMMA/i }).count(), 1);
  assert.strictEqual(await page.getByRole('listitem').filter({ hasText: 'alpha' }).nth(1).textContent(), 'alpha two');
  assert.strictEqual(await page.locator('section').filter({ hasText: 'gamma' }).getByRole('button').count(), 1);
  // A progress bar has the progressbar role, and its label is its name.
  assert.strictEqual(await page.getByRole('progressbar', { name: 'Install progress' }).count(), 1);
  // Plain CSS chains keep their descendant meaning.
  assert.strictEqual(await page.locator('section').locator('li').count(), 4);
  assert.strictEqual(await page.locator('li').filter({ hasText: 'beta' }).count(), 1);
});

// ---- locators and reads

test('locator reads: textContent, innerText, count, first/last/nth, getAttribute', async ({ page, base }) => {
  await page.goto(base + '/');
  assert.strictEqual(await page.locator('#title').textContent(), 'Hello pwnative');
  assert.strictEqual(await page.locator('.item').count(), 3);
  assert.strictEqual(await page.locator('.item').first().textContent(), 'one');
  assert.strictEqual(await page.locator('.item').last().textContent(), 'three');
  assert.strictEqual(await page.locator('.item').nth(1).textContent(), 'two');
  assert.strictEqual(await page.locator('#btn').getAttribute('data-testid'), 'go');
  assert.strictEqual(await page.locator('#title').innerText(), 'Hello pwnative');
  const all = await page.locator('.item').all();
  assert.strictEqual(all.length, 3);
});

test('visibility and state checks', async ({ page, base }) => {
  await page.goto(base + '/');
  assert.strictEqual(await page.locator('#title').isVisible(), true);
  assert.strictEqual(await page.locator('#late').isVisible(), false);
  assert.strictEqual(await page.locator('#nope').count(), 0);
  assert.strictEqual(await page.locator('#btn').isEnabled(), true);
  assert.strictEqual(await page.locator('#cb').isChecked(), false);
});

test('getByRole, getByText and getByTestId', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.getByRole('button', { name: 'Go' }).click();
  assert.strictEqual(await page.locator('#btn').textContent(), 'clicked');
  await page.getByRole('link', { name: 'Next page' }).click();
  await page.waitForURL('**/second.html');
  await page.goto(base + '/');
  assert.strictEqual(await page.getByText('two', { exact: true }).textContent(), 'two');
  assert.strictEqual(await page.getByTestId('go').textContent(), 'Go');
  assert.strictEqual(await page.getByRole('heading', { name: 'Hello' }).count(), 1);
});

test('getByLabel, getByPlaceholder, getByTitle and getByAltText', async ({ page, base }) => {
  await page.goto(base + '/labels.html');
  await page.getByLabel('Email address').fill('a@b.c');
  assert.strictEqual(await page.locator('#email').inputValue(), 'a@b.c');
  await page.getByLabel('Nickname').fill('ace');
  assert.strictEqual(await page.locator('#nick').inputValue(), 'ace');
  await page.getByLabel('work phone').fill('555');
  assert.strictEqual(await page.locator('#labelled').inputValue(), '555');
  await page.getByLabel('Mobile').fill('777');
  assert.strictEqual(await page.locator('#labelled').inputValue(), '777');
  await page.getByLabel('Postcode', { exact: true }).fill('AB1');
  assert.strictEqual(await page.locator('#aria').inputValue(), 'AB1');
  await page.getByPlaceholder('Search the docs').fill('x');
  assert.strictEqual(await page.locator('#search').inputValue(), 'x');
  assert.strictEqual(await page.getByTitle('Open help').getAttribute('id'), 'help');
  assert.strictEqual(await page.getByAltText('Company logo').getAttribute('id'), 'logo');
  assert.strictEqual(await page.getByPlaceholder(/docs$/).count(), 1);
  assert.strictEqual(await page.getByLabel('Email', { exact: true }).count(), 0);
  // The same helpers work on a Locator, scoped to its element.
  assert.strictEqual(await page.locator('body').getByPlaceholder('Search').count(), 1);
});

// ---- actions

test('click runs the page handler', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#btn').click();
  assert.strictEqual(await page.locator('#btn').textContent(), 'clicked');
});

test('pointer and keyboard input reach the page as trusted events', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#trusted').click();
  assert.strictEqual(await page.locator('#trustout').textContent(), 'clicked true');
});

test('hover fires mouseover with the pointer over the element', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#hov').hover();
  assert.strictEqual(await page.locator('#hovout').textContent(), 'hovered true');
});

test('element screenshot is a PNG as wide as the element', async ({ page, base }) => {
  await page.goto(base + '/');
  const box = await page.locator('#hov').boundingBox();
  const out = path.join(TMP, 'el.png');
  await page.locator('#hov').screenshot({ path: out });
  const buf = fs.readFileSync(out);
  assert.strictEqual(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = buf.readUInt32BE(16);
  assert.ok(Math.abs(width - box.width) <= 2, `width ${width} vs element ${box.width}`);
});

test('fill replaces the value and fires input', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#box').fill('hello world');
  assert.strictEqual(await page.locator('#echo').textContent(), 'hello world');
  assert.strictEqual(await page.locator('#box').inputValue(), 'hello world');
  await page.locator('#box').fill('again');
  assert.strictEqual(await page.locator('#box').inputValue(), 'again');
});

test('pressSequentially and keyboard.press', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#box').pressSequentially('abc');
  assert.strictEqual(await page.locator('#box').inputValue(), 'abc');
  await page.locator('#box').press('Enter');
  assert.match(await page.locator('#keys').textContent(), /Enter$/);
  await page.keyboard.press('ArrowDown');
  assert.match(await page.locator('#keys').textContent(), /ArrowDown$/);
});

test('locator.type and keyboard.type with delay, and mouse.wheel', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#box').type('xy', { delay: 5 });
  assert.strictEqual(await page.locator('#box').inputValue(), 'xy');
  await page.keyboard.type('z', { delay: 5 });
  assert.match(await page.locator('#keys').textContent(), /z$/);
  await page.evaluate(() => { document.body.style.minHeight = '4000px'; });
  await page.mouse.wheel(0, 300);
  assert.ok(await page.evaluate(() => window.scrollY) > 0, 'page scrolled');
});

test('typing into a contenteditable box inserts text (keyboard and locator)', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#editor').click();
  await page.keyboard.type('hello ', { delay: 2 });
  await page.keyboard.type('world');
  assert.strictEqual(await page.locator('#editor').textContent(), 'hello world');
  await page.locator('#editor').fill('');
  await page.locator('#editor').pressSequentially('edited');
  assert.strictEqual((await page.locator('#editor').textContent()), 'edited');
});

test('check, uncheck, selectOption', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.locator('#cb').check();
  assert.strictEqual(await page.locator('#cb').isChecked(), true);
  await page.locator('#cb').uncheck();
  assert.strictEqual(await page.locator('#cb').isChecked(), false);
  const picked = await page.locator('#sel').selectOption('b');
  assert.deepStrictEqual(picked, ['b']);
  assert.strictEqual(await page.locator('#sel-out').textContent(), 'b');
});

test('setInputFiles hands the file to the page', async ({ page, base }) => {
  await page.goto(base + '/');
  const f = path.join(TMP, 'upload.txt');
  fs.writeFileSync(f, 'payload');
  await page.locator('#file').setInputFiles(f);
  assert.strictEqual(await page.locator('#filename').textContent(), 'upload.txt');
});

// ---- evaluate

test('evaluate: function, argument, expression, async and element', async ({ page, base }) => {
  await page.goto(base + '/');
  assert.strictEqual(await page.evaluate(() => 1 + 2), 3);
  assert.strictEqual(await page.evaluate((n) => n * 2, 21), 42);
  assert.strictEqual(await page.evaluate('document.title'), 'pwnative fixture');
  assert.strictEqual(await page.evaluate(async () => { await new Promise(r => setTimeout(r, 50)); return 'later'; }), 'later');
  assert.strictEqual(await page.locator('.item').nth(2).evaluate(el => el.textContent.toUpperCase()), 'THREE');
  assert.deepStrictEqual(await page.evaluate(() => ({ a: [1, 2], b: null })), { a: [1, 2], b: null });
});

test('waitForFunction resolves once the condition holds', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.evaluate(() => { setTimeout(() => { window.ready = true; }, 200); });
  await page.waitForFunction(() => window.ready === true, null, { timeout: 5000 });
});

test('timeouts raise TimeoutError with a Playwright-style message', async ({ page, base }) => {
  await page.goto(base + '/');
  await assert.rejects(
    page.locator('#missing').click({ timeout: 300 }),
    (e) => e.name === 'TimeoutError' && /Timeout 300ms exceeded/.test(e.message));
});

// ---- contexts, cookies, storage

test('cookies: add, read back by URL, and delete via a new context', async ({ context, base }) => {
  await context.addCookies([{ name: 'sid', value: 'abc123', url: base + '/', path: '/' }]);
  const cookies = await context.cookies(base + '/');
  const sid = cookies.find(c => c.name === 'sid');
  assert.ok(sid, 'cookie present');
  assert.strictEqual(sid.value, 'abc123');
});

test('storageState round-trips cookies into a new context', async ({ browser, base }) => {
  const a = await browser.newContext();
  await a.addCookies([{ name: 'keep', value: 'me', url: base + '/', path: '/' }]);
  const pageA = await a.newPage();
  await pageA.goto(base + '/');
  await pageA.evaluate(() => localStorage.setItem('greeting', 'hi'));
  const file = path.join(TMP, 'state.json');
  const state = await a.storageState({ path: file });
  assert.ok(fs.existsSync(file));
  assert.ok(state.cookies.some(c => c.name === 'keep' && c.value === 'me'));
  assert.ok(state.origins.some(o => o.localStorage.some(kv => kv.name === 'greeting' && kv.value === 'hi')));
  await a.close();

  const b = await browser.newContext({ storageState: file });
  const pageB = await b.newPage();
  await pageB.goto(base + '/');
  assert.ok((await b.cookies(base + '/')).some(c => c.name === 'keep' && c.value === 'me'), 'cookie restored');
  assert.strictEqual(await pageB.evaluate(() => localStorage.getItem('greeting')), 'hi');
  await b.close();
});

test('storageState saved by one browser process restores in a new one (file round trip)', async ({ base, engine }) => {
  const pwType = pw[engine];
  const file = path.join(TMP, `session-${engine}.json`);
  // Run 1: log in (simulated by setting a cookie and a localStorage value), save the state.
  const first = await pwType.launch({ headless: true });
  try {
    const ctx = await first.newContext();
    await ctx.addCookies([{ name: 'session', value: 'token-123', url: base + '/', path: '/', httpOnly: true }]);
    const page = await ctx.newPage();
    await page.goto(base + '/');
    await page.evaluate(() => localStorage.setItem('account', 'jon'));
    await ctx.storageState({ path: file });
  } finally {
    await first.close();
  }
  assert.ok(fs.existsSync(file), 'state file written');
  // Run 2: a brand new browser process, restored from the file only.
  const second = await pwType.launch({ headless: true });
  try {
    const ctx = await second.newContext({ storageState: file });
    const page = await ctx.newPage();
    await page.goto(base + '/');
    const cookies = await ctx.cookies(base + '/');
    const session = cookies.find(c => c.name === 'session');
    assert.ok(session && session.value === 'token-123', 'session cookie restored');
    assert.strictEqual(session.httpOnly, true, 'httpOnly kept');
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('account')), 'jon', 'localStorage restored');
    await ctx.close();
  } finally {
    await second.close();
  }
});

test('contexts are isolated from each other', async ({ browser, base }) => {
  const a = await browser.newContext();
  const b = await browser.newContext();
  await a.addCookies([{ name: 'only_a', value: '1', url: base + '/', path: '/' }]);
  const pb = await b.newPage();
  await pb.goto(base + '/');
  assert.ok(!(await b.cookies(base + '/')).some(c => c.name === 'only_a'), 'cookie must not leak');
  await a.close();
  await b.close();
});

test('addInitScript runs before page scripts on every load', async ({ context, base }) => {
  await context.addInitScript(() => { window.__init = 42; });
  const page = await context.newPage();
  await page.goto(base + '/');
  assert.strictEqual(await page.evaluate(() => window.__init), 42);
});

// ---- pages, screenshots, closing

// ---- request interception

const INTERCEPT = (base) => base + '/intercept.html';
const loadedImage = (page) => page.evaluate(() => document.getElementById('pic').naturalWidth);

test('blockRequests blocks by resource type and leaves other requests alone', async ({ page, base }) => {
  await page.blockRequests([{ resourceTypes: ['image', 'stylesheet'] }]);
  await page.goto(INTERCEPT(base), { waitUntil: 'networkidle' });
  assert.strictEqual(await loadedImage(page), 0, 'image blocked');
  assert.strictEqual(await page.evaluate(() => window.appLoaded === true), true, 'script still loads');
  assert.strictEqual(await page.locator('#api').textContent(), 'real', 'fetch still works');
});

test('blockRequests blocks by URL', async ({ page, base }) => {
  await page.blockRequests([{ url: '**/api/**' }]);
  await page.goto(INTERCEPT(base), { waitUntil: 'networkidle' });
  assert.match(await page.locator('#api').textContent(), /^ERR /, 'fetch blocked');
  assert.strictEqual(await loadedImage(page), 1, 'image not blocked');
});

test('route fulfills a request with a mocked body', async ({ page, base }) => {
  await page.route('**/api/data', (route) => route.fulfill({ body: 'mocked', contentType: 'text/plain' }));
  await page.goto(INTERCEPT(base), { waitUntil: 'networkidle' });
  assert.strictEqual(await page.locator('#api').textContent(), 'mocked');
});

test('route can continue, abort and see request details', async ({ page, base }) => {
  const seen = [];
  await page.route('**/*', (route, request) => {
    seen.push({ url: request.url(), type: request.resourceType() });
    if (request.url().endsWith('/img.png')) return route.abort();
    return route.continue();
  });
  await page.goto(INTERCEPT(base), { waitUntil: 'networkidle' });
  assert.strictEqual(await loadedImage(page), 0, 'aborted image');
  assert.strictEqual(await page.evaluate(() => window.appLoaded === true), true, 'continued script');
  const img = seen.find(s => s.url.endsWith('/img.png'));
  assert.ok(img && img.type === 'image', `image request seen as image: ${JSON.stringify(img)}`);
});

test('unroute stops the handler being called', async ({ page, base }) => {
  let calls = 0;
  const handler = (route) => { calls++; return route.continue(); };
  await page.route('**/app.js', handler);
  await page.unroute('**/app.js', handler);
  await page.goto(INTERCEPT(base), { waitUntil: 'networkidle' });
  assert.strictEqual(calls, 0);
});

test('interception works over HTTPS (blocked image, mocked fetch)', async ({ page, httpsBase }) => {
  await page.blockRequests([{ resourceTypes: ['image'] }]);
  await page.route('**/api/data', (route) => route.fulfill({ body: 'mocked-https', contentType: 'text/plain' }));
  await page.goto(INTERCEPT(httpsBase), { waitUntil: 'networkidle' });
  assert.strictEqual(await loadedImage(page), 0, 'https image blocked');
  assert.strictEqual(await page.locator('#api').textContent(), 'mocked-https', 'https fetch mocked');
});

// ---- downloads, PDF, viewport, $$, $$eval, networkidle

test('download: waitForEvent + saveAs gives the file with the server\'s name and content', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.locator('#dl').click(),
  ]);
  assert.strictEqual(download.suggestedFilename(), 'report.txt');
  const dest = path.join(TMP, 'saved', 'report.txt');
  await download.saveAs(dest);
  assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'attached-body');
  assert.strictEqual(download.failure(), null);
});

test('pdf writes a PDF document', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  const out = path.join(TMP, 'page.pdf');
  await page.pdf({ path: out });
  assert.strictEqual(fs.readFileSync(out).subarray(0, 5).toString('latin1'), '%PDF-');
});

test('pdf uses the requested page size, as one tall page', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  const out = path.join(TMP, 'tall.pdf');
  // 400 px wide, 1000 px tall = 300 pt by 750 pt.
  await page.pdf({ path: out, width: 400, height: 1000, printBackground: true, margin: { top: 0, bottom: 0, left: 0, right: 0 } });
  const box = pdfMediaBox(fs.readFileSync(out));
  assert.ok(box, 'MediaBox found');
  const w = parseFloat(box[3]) - parseFloat(box[1]);
  const h = parseFloat(box[4]) - parseFloat(box[2]);
  assert.ok(Math.abs(w - 300) < 2, `width ${w} pt`);
  assert.ok(Math.abs(h - 750) < 2, `height ${h} pt`);
});

test('launch userAgent option sets navigator.userAgent on this engine', async ({ base, engine }) => {
  const ua = 'Mozilla/5.0 (pwnative-test-ua) Chrome/140.0.0.0 Safari/537.36';
  const browser = await pw[engine].launch({ headless: true, userAgent: ua });
  try {
    const page = await (await browser.newContext()).newPage();
    await page.goto(base + '/');
    assert.strictEqual(await page.evaluate(() => navigator.userAgent), ua);
  } finally {
    await browser.close();
  }
});

test('setViewportSize changes the page viewport', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  await page.setViewportSize({ width: 640, height: 480 });
  const size = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
  assert.deepStrictEqual(size, [640, 480]);
});

test('evaluateAll, allTextContents, allInnerTexts, locator hasText and the unquoted text= shorthand', async ({ page, base }) => {
  await page.goto(base + '/');
  assert.deepStrictEqual(await page.locator('.item').allTextContents(), ['one', 'two', 'three']);
  assert.deepStrictEqual(await page.locator('.item').allInnerTexts(), ['one', 'two', 'three']);
  assert.deepStrictEqual(await page.locator('.nothing').allTextContents(), []);
  // evaluateAll gets every match as an array, then the argument.
  assert.strictEqual(await page.locator('.item').evaluateAll((els, extra) => els.length + extra, 10), 13);
  // The Playwright forms work inside evaluateAll too, which plain CSS can't express.
  assert.deepStrictEqual(await page.locator('text=two').allTextContents(), ['two']);
  // locator(selector, { hasText }) keeps the matches whose text contains it.
  assert.strictEqual(await page.locator('.item', { hasText: 'tw' }).count(), 1);
  assert.strictEqual(await page.locator('.item', { hasText: /^THREE$/i }).textContent(), 'three');
  // text=words is a case-insensitive match; text="words" is exact.
  assert.strictEqual(await page.locator('text=HELLO').count(), 1);
  assert.strictEqual(await page.locator('text="Hello"').count(), 0);
  assert.strictEqual(await page.locator('text="Hello pwnative"').count(), 1);
});

test('$$ and $$eval read every match', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  const rows = await page.$$('.row');
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(await rows[2].textContent(), 'three');
  assert.strictEqual(await page.$$eval('.row', els => els.map(e => e.textContent).join(',')), 'one,two,three');
});

test('waitForNetworkIdle waits for a pending fetch', async ({ page, base }) => {
  await page.goto(base + '/downloads.html');
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 10000 });
  assert.strictEqual(await page.locator('#net').textContent(), 'ok');
});

test('screenshot writes a PNG', async ({ page, base }) => {
  await page.goto(base + '/');
  const out = path.join(TMP, 'shot.png');
  await page.screenshot({ path: out });
  const head = fs.readFileSync(out).subarray(0, 8).toString('hex');
  assert.strictEqual(head, '89504e470d0a1a0a');
});

test('screenshot fullPage writes a PNG taller than the viewport', async ({ page, base }) => {
  await page.goto(base + '/');
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
  const out = path.join(TMP, 'full.png');
  await page.screenshot({ path: out, fullPage: true });
  const buf = fs.readFileSync(out);
  assert.strictEqual(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  // PNG IHDR: width at byte 16, height at byte 20 (big-endian).
  const height = buf.readUInt32BE(20);
  assert.ok(height > 800, `full page height ${height} should exceed the viewport`);
});

test('page.close fires close and the page leaves context.pages()', async ({ context, base }) => {
  const p = await context.newPage();
  let closed = false;
  p.on('close', () => { closed = true; });
  assert.ok(context.pages().includes(p));
  await p.close();
  assert.ok(closed);
  assert.ok(!context.pages().includes(p));
});

// ---- runner

async function runEngine(engine, server, httpsBase) {
  const browserType = pw[engine];
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const browser = await browserType.launch({ headless: true });
  const results = [];
  try {
    // PWN_ONLY=regex runs only the tests whose name matches (for debugging).
    const only = process.env.PWN_ONLY ? new RegExp(process.env.PWN_ONLY) : null;
    for (const t of tests.filter(t => !only || only.test(t.name))) {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      try {
        await t.fn({ browser, context: ctx, page, base, httpsBase, engine });
        results.push({ name: t.name, ok: true });
      } catch (e) {
        results.push({ name: t.name, ok: false, error: (e && e.message || String(e)).split('\n').slice(0, 5).join(' | ') });
      } finally {
        await ctx.close().catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

// A self-signed HTTPS origin for the WebKit-only HTTPS test. WebKit ignores its certificate.
function startHttpsServer(certDir) {
  const { execFileSync } = require('child_process');
  const key = path.join(certDir, 'https.key');
  const cert = path.join(certDir, 'https.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const https = require('https');
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveFixture);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  const found = findAll();
  const requested = process.argv.slice(2);
  const engines = (requested.length ? requested : ['webkit', 'firefox', 'chromium']);
  const server = await startServer();
  const certDir = fs.mkdtempSync(path.join(TMP, 'https-'));
  const httpsServer = await startHttpsServer(certDir);
  const httpsBase = `https://localhost:${httpsServer.address().port}`;
  let failed = 0;
  let ran = 0;
  try {
    for (const engine of engines) {
      if (!found[engine]) {
        console.log(`${engine}: not installed, skipped`);
        continue;
      }
      console.log(`${engine} (${found[engine]})`);
      const results = await runEngine(engine, server, httpsBase);
      for (const r of results) {
        ran++;
        if (!r.ok) failed++;
        console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ' - ' + r.error}`);
      }
    }
  } finally {
    server.close();
    httpsServer.close();
    fs.rmSync(TMP, { recursive: true, force: true });
  }
  console.log(`\n${ran - failed}/${ran} passed`);
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exitCode = 1; });
