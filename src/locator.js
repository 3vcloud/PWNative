// Locator: a lazily resolved reference to element(s) matching a selector. Actions wait for
// the element to be ready (visible, enabled, attached) before acting, as Playwright does.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TimeoutError, NotImplementedError } = require('./errors');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const DEFAULT_TIMEOUT = 30000;
// The selector forms that are not plain CSS. Chaining one of them joins with " >> ", the separator the engine splits on.
const ENGINE_FORM = /^(role|text|testid|attr|label)=/;
// The selector steps behind getByPlaceholder, getByTitle, getByAltText and getByLabel.
function attrStep(attr, text, { exact = false } = {}) {
  const v = text instanceof RegExp ? { regex: text.source, flags: text.flags } : text;
  return `attr=${JSON.stringify({ attr, value: v, exact })}`;
}
function labelStep(text, { exact = false } = {}) {
  const t = text instanceof RegExp ? { regex: text.source, flags: text.flags } : text;
  return `label=${JSON.stringify({ text: t, exact })}`;
}

class Locator {
  // idx: null = every match (the first is used for actions), 0 = first, n = nth match, -1 = last match.
  constructor(page, selector, idx = null) {
    this._page = page;
    this._sel = selector;
    this._idx = idx;
  }

  toString() { return `locator('${this._sel}')${this._idx ? `.nth(${this._idx})` : ''}`; }

  _call(name, ...args) { return this._page._call(name, this._sel, this._idx, ...args); }

  async _waitFor(pred, timeout, what) {
    const limit = this._page._timeoutFor(timeout);
    const end = Date.now() + limit;
    let last = null;
    while (true) {
      last = await this._call('state');
      if (pred(last)) return last;
      if (Date.now() >= end) break;
      await sleep(100);
    }
    throw new TimeoutError(`Timeout ${limit}ms exceeded while waiting for ${what} of ${this}`);
  }

  // Waits for the element to be visible and enabled, then returns its state.
  _ready(timeout) {
    return this._waitFor(s => s && s.visible && s.enabled, timeout, 'to be visible and enabled');
  }

  first() { return new Locator(this._page, this._sel, 0); }
  last() { return new Locator(this._page, this._sel, -1); }
  nth(i) { return new Locator(this._page, this._sel, i); }

  // The selector with this locator's nth folded in, so that a further step searches inside the one element it picked.
  _scoped() { return this._idx === null ? this._sel : `${this._sel} >> nth=${this._idx}`; }
  // Chained locators search inside this one's element. A step in the Playwright forms joins with " >> "; plain CSS keeps the
  // descendant combinator it always had.
  _chain(step) {
    const base = this._scoped();
    const engine = base.includes(' >> ') || ENGINE_FORM.test(base) || ENGINE_FORM.test(step);
    const joined = engine ? `${base} >> ${step}` : `${base} ${step}`;
    return new Locator(this._page, joined);
  }
  locator(sub) { return this._chain(sub); }
  getByRole(role, { name, exact = false } = {}) {
    const n = name instanceof RegExp ? { regex: name.source, flags: name.flags } : name;
    return this._chain(`role=${JSON.stringify({ role, name: n, exact })}`);
  }
  getByText(text, { exact = false } = {}) {
    const t = text instanceof RegExp ? { regex: text.source, flags: text.flags } : text;
    return this._chain(`text=${JSON.stringify({ text: t, exact })}`);
  }
  getByTestId(id) { return this._chain(`testid=${id}`); }
  getByPlaceholder(text, opts) { return this._chain(attrStep('placeholder', text, opts)); }
  getByTitle(text, opts) { return this._chain(attrStep('title', text, opts)); }
  getByAltText(text, opts) { return this._chain(attrStep('alt', text, opts)); }
  getByLabel(text, opts) { return this._chain(labelStep(text, opts)); }
  // Keeps the elements whose text contains hasText (a string, case-insensitive, or a RegExp), as Playwright's filter does.
  filter({ hasText } = {}) {
    if (hasText === undefined) return this;
    const h = hasText instanceof RegExp ? { regex: hasText.source, flags: hasText.flags } : hasText;
    return new Locator(this._page, `${this._scoped()} >> filter=${JSON.stringify({ hasText: h })}`);
  }

  async count() { return this._page._call('count', this._sel); }

  async all() {
    const n = await this.count();
    return Array.from({ length: n }, (_, i) => this.nth(i));
  }

  async waitFor({ state = 'visible', timeout } = {}) {
    const preds = {
      visible: s => !!(s && s.visible),
      attached: s => !!s,
      hidden: s => !(s && s.visible),
      detached: s => !s,
    };
    if (!preds[state]) throw new Error(`waitFor: unknown state ${state}`);
    await this._waitFor(preds[state], timeout, state);
    return this;
  }

  async click({ timeout } = {}) {
    await this._ready(timeout);
    await this._clickInternal(timeout);
  }

  // Playwright's "stable" check: the element's centre has to read the same on two looks a few frames apart. A click on an element
  // that is still moving (an animation, a layout that's settling) would land where it used to be. Waits for it to settle, within the
  // timeout, and returns the settled centre.
  async _stableCenter(timeout, action) {
    const limit = this._page._timeoutFor(timeout);
    const end = Date.now() + limit;
    let previous = null;
    while (true) {
      const at = await this._call('locate');
      if (!at) throw new Error(`${action}: ${this} disappeared`);
      if (previous && Math.abs(previous.x - at.x) < 0.5 && Math.abs(previous.y - at.y) < 0.5) return at;
      if (Date.now() >= end) throw new TimeoutError(`${action}: ${this} did not stop moving within ${limit}ms`);
      previous = at;
      await sleep(30);
    }
  }

  async _clickInternal(timeout, action = 'click') {
    const at = await this._stableCenter(timeout, action);
    if (this._page._trusted()) {
      await this._page._view().pointerClick(at.x, at.y);
    } else {
      const ok = await this._call('click');
      if (!ok) throw new Error(`click: ${this} disappeared`);
    }
  }

  async dblclick({ timeout } = {}) {
    await this._ready(timeout);
    await this._clickInternal(timeout, 'dblclick');
    await this._clickInternal(timeout, 'dblclick');
  }

  async fill(value, { timeout } = {}) {
    await this._ready(timeout);
    // Date, time and month inputs take a value, not keystrokes: typing "2026-10-25" puts the digits
    // into the wrong segments. These are set directly, the way a script sets a value.
    const kind = String((await this._call('attr', 'type')) || '').toLowerCase();
    const valueOnly = ['date', 'time', 'datetime-local', 'month', 'week'].includes(kind);
    if (this._page._trusted() && !valueOnly) {
      // Replace in one in-page step first: no gap for a page script to write into. Keystrokes are only
      // the fallback for fields that refuse the replace (e.g. contenteditable).
      const want = value == null ? '' : String(value);
      if (await this._call('replaceText', want)) return;
      await this._call('selectAll');
      if (want) await this._page._view().typeText(want);
      else await this._page._call('key', 'Delete');
    } else {
      const ok = await this._call('setText', String(value));
      if (!ok) throw new Error(`fill: ${this} disappeared`);
    }
  }

  // type() is the older name for pressSequentially() and still used by existing scripts.
  async type(text, opts = {}) { return this.pressSequentially(text, opts); }

  async pressSequentially(text, { timeout, delay = 0 } = {}) {
    await this._ready(timeout);
    await this._call('focus');
    if (this._page._trusted()) {
      if (!delay) {
        await this._page._view().typeText(String(text));
      } else {
        for (const ch of String(text)) {
          await this._page._view().typeText(ch);
          await sleep(delay);
        }
      }
    } else {
      for (const ch of String(text)) {
        await this._page._call('key', ch);
        await this._page._call('insert', ch);
      }
    }
  }

  async press(key, { timeout } = {}) {
    await this._ready(timeout);
    await this._call('focus');
    if (this._page._trusted()) await this._page._view().pressKey(key);
    else await this._page._call('key', key);
  }

  // As in Playwright: click when the state differs, then confirm the click changed it. A click that
  // leaves the box as it was (a label or a re-render swallowing the click) is an error, not a success.
  async _setChecked(want, { timeout } = {}) {
    if ((await this.isChecked()) === want) return;
    await this.click({ timeout });
    const end = Date.now() + this._page._timeoutFor(timeout);
    while (Date.now() < end) {
      if ((await this.isChecked()) === want) return;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`${this}: clicking the checkbox did not change its state to ${want ? 'checked' : 'unchecked'}`);
  }

  async check(opts) { return this._setChecked(true, opts); }

  async uncheck(opts) { return this._setChecked(false, opts); }

  async focus() {
    await this._ready();
    await this._call('focus');
  }

  async selectOption(values, { timeout } = {}) {
    await this._ready(timeout);
    const list = (Array.isArray(values) ? values : [values]).map(v => (typeof v === 'string' ? v : v.value ?? v.label));
    return this._page._evalFn((el, vals) => {
      const opts = Array.from(el.options);
      for (const o of opts) o.selected = vals.includes(o.value) || vals.includes(o.label) || vals.includes(o.textContent.trim());
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return opts.filter(o => o.selected).map(o => o.value);
    }, list, { elementSel: this._sel, idx: this._idx });
  }

  async setInputFiles(files, { timeout } = {}) {
    await this._waitFor(s => s && s.attached, timeout, 'to be attached');
    const list = (Array.isArray(files) ? files : [files]).map(p => ({
      name: path.basename(p),
      b64: fs.readFileSync(p).toString('base64'),
      type: guessType(p),
    }));
    await this._page._evalFn((el, items) => {
      const dt = new DataTransfer();
      for (const f of items) {
        const bytes = Uint8Array.from(atob(f.b64), c => c.charCodeAt(0));
        dt.items.add(new File([bytes], f.name, { type: f.type }));
      }
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return dt.files.length;
    }, list, { elementSel: this._sel, idx: this._idx });
  }

  async textContent({ timeout } = {}) {
    return (await this._waitFor(s => !!s, timeout, 'to be attached')).text;
  }

  async innerText({ timeout } = {}) {
    return (await this._waitFor(s => !!s, timeout, 'to be attached')).innerText;
  }

  async innerHTML({ timeout } = {}) {
    await this._waitFor(s => !!s, timeout, 'to be attached');
    return this._call('html');
  }

  async inputValue({ timeout } = {}) {
    return (await this._waitFor(s => !!s, timeout, 'to be attached')).value ?? '';
  }

  async getAttribute(name, { timeout } = {}) {
    await this._waitFor(s => !!s, timeout, 'to be attached');
    return this._call('attr', name);
  }

  async isVisible() { const s = await this._call('state'); return !!(s && s.visible); }
  async isHidden() { return !(await this.isVisible()); }
  async isEnabled() { const s = await this._call('state'); return !!(s && s.enabled); }
  async isDisabled() { return !(await this.isEnabled()); }
  async isChecked() { const s = await this._call('state'); return !!(s && s.checked); }

  async boundingBox({ timeout } = {}) {
    const s = await this._waitFor(s => !!(s && s.visible), timeout, 'to be visible');
    return s.rect;
  }

  async evaluate(fn, arg) {
    return this._page._evalFn(fn, arg, { elementSel: this._sel, idx: this._idx });
  }

  // fn gets every match as an array, and arg, as Playwright's evaluateAll does. Give it a function: a string is run as it is.
  async evaluateAll(fn, arg) {
    return this._page._evalFn(fn, arg, { engineSel: this._scoped() });
  }

  async allTextContents() { return this.evaluateAll(els => els.map(e => e.textContent)); }

  async allInnerTexts() { return this.evaluateAll(els => els.map(e => e.innerText ?? e.textContent)); }

  // Element screenshot: scrolls the element into view, then captures its rectangle.
  async screenshot({ path: file, timeout } = {}) {
    const state = await this._waitFor(s => !!(s && s.visible), timeout, 'to be visible');
    await this._call('locate');
    const fresh = await this._call('state');
    const r = (fresh && fresh.rect) || state.rect;
    const target = file || `${os.tmpdir()}/pwnative-el-${process.pid}-${Date.now()}.png`;
    await this._page._view().screenshot(target, { clip: { x: r.x, y: r.y, width: r.width, height: r.height } });
    const buf = fs.readFileSync(target);
    if (!file) fs.unlinkSync(target);
    return buf;
  }

  async hover({ timeout } = {}) {
    await this._ready(timeout);
    const at = await this._stableCenter(timeout, 'hover');
    if (this._page._trusted()) {
      await this._page._view().pointerMove(at.x, at.y);
    } else {
      const ok = await this._call('hover');
      if (!ok) throw new Error(`hover: ${this} disappeared`);
    }
  }
}

function guessType(p) {
  const ext = path.extname(p).toLowerCase();
  return {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv',
    '.zip': 'application/zip',
  }[ext] || 'application/octet-stream';
}

module.exports = { Locator, DEFAULT_TIMEOUT, attrStep, labelStep };
