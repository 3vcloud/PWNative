// In-page agent, installed into every page by each transport. Exposes window.__pwn.
// Every function takes a CSS selector and an optional index (the nth match, default 0) and
// returns JSON-serialisable values, so the controller can JSON.stringify() each call.
module.exports = `(() => {
  // Console and error capture for page.on('console') and page.on('pageerror'). Messages queue here and
  // the controller drains them (see Page._startEvents). Installed before the guard so reloads keep it.
  if (!window.__pwnConsole) {
    window.__pwnConsole = [];
    const text = a => { try { return typeof a === 'string' ? a : (a instanceof Error ? a.stack || a.message : JSON.stringify(a)); } catch (e) { return String(a); } };
    ['log', 'info', 'warn', 'error', 'debug'].forEach(level => {
      const original = console[level].bind(console);
      console[level] = (...args) => {
        window.__pwnConsole.push({ kind: 'console', level, text: args.map(text).join(' ') });
        original(...args);
      };
    });
    window.addEventListener('error', e => window.__pwnConsole.push({ kind: 'pageerror', text: (e.error && e.error.stack) || e.message }));
    window.addEventListener('unhandledrejection', e => window.__pwnConsole.push({ kind: 'pageerror', text: 'Unhandled promise rejection: ' + text(e.reason) }));
    window.__pwnDrain = () => { const q = window.__pwnConsole; window.__pwnConsole = []; return q; };
  }
  if (window.__pwn) return;
  // Selector engines: plain CSS, plus Playwright-style text=, role= and testid= forms.
  const IMPLICIT = { BUTTON: 'button', A: null, INPUT: null, TEXTAREA: 'textbox', SELECT: 'combobox',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    LI: 'listitem', UL: 'list', OL: 'list', IMG: 'img', NAV: 'navigation', MAIN: 'main',
    PROGRESS: 'progressbar', METER: 'meter', DIALOG: 'dialog', TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader',
    OPTION: 'option', HR: 'separator' };
  const roleOf = el => {
    const explicit = (el.getAttribute('role') || '').split(' ')[0];
    if (explicit) return explicit;
    if (el.tagName === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      return 'textbox';
    }
    return IMPLICIT[el.tagName] || null;
  };
  // As in Playwright: aria-label, then the element's own text, then alt, then title (a tooltip is only a fallback).
  const nameOf = el => (el.getAttribute('aria-label')
    || (el.innerText ?? el.textContent ?? '').trim()
    || el.getAttribute('alt')
    || (el.tagName === 'INPUT' && ['button', 'submit'].includes(el.type) ? el.value : '')
    || el.getAttribute('title')
    || '').trim();
  // Elements of one step inside root, for the selector forms below. A step is one of:
  //   role=/text=/testid=  the Playwright forms;  css:has-text("…")  Playwright's :has-text;  any other text  plain CSS.
  const matchIn = (step, root) => {
    if (step.startsWith('text=')) {
      // text={"text": …} is what the Locator sends. The shorthand text=words is a case-insensitive match, and text="words" is exact.
      const raw = step.slice(5);
      let t = null;
      try { t = JSON.parse(raw); } catch (e) { t = null; }
      if (!t || typeof t !== 'object') {
        const quoted = /^"(.*)"$/.exec(raw);
        t = quoted ? { text: quoted[1], exact: true } : { text: raw, exact: false };
      }
      const rx = t.text && t.text.regex !== undefined ? new RegExp(t.text.regex, t.text.flags) : null;
      const want = rx ? null : String(t.text).trim();
      const ok = el => {
        const s = (el.innerText ?? el.textContent ?? '').trim();
        if (rx) return rx.test(s);
        return t.exact ? s === want : s.toLowerCase().includes(want.toLowerCase());
      };
      const hits = [...root.querySelectorAll('*')].filter(ok);
      // Keep only the innermost matches, which is what a user would click.
      return hits.filter(e => !hits.some(c => c !== e && e.contains(c)));
    }
    // getByPlaceholder, getByTitle and getByAltText: an attribute's value, matched as getByText matches text.
    if (step.startsWith('attr=')) {
      const t = JSON.parse(step.slice(5));
      const ok = v => {
        if (v == null) return false;
        if (t.value && t.value.regex !== undefined) return new RegExp(t.value.regex, t.value.flags).test(v);
        const want = String(t.value).trim();
        return t.exact ? v.trim() === want : v.toLowerCase().includes(want.toLowerCase());
      };
      return [...root.querySelectorAll('[' + t.attr + ']')].filter(e => ok(e.getAttribute(t.attr)));
    }
    // getByLabel: a form control whose label text matches. The label can be a <label for>, a wrapping <label>,
    // aria-labelledby, or aria-label, as Playwright reads them.
    if (step.startsWith('label=')) {
      const t = JSON.parse(step.slice(6));
      const ok = v => {
        if (!v) return false;
        if (t.text.regex !== undefined) return new RegExp(t.text.regex, t.text.flags).test(v);
        const want = String(t.text).trim();
        return t.exact ? v.trim() === want : v.toLowerCase().includes(want.toLowerCase());
      };
      const labelsOf = el => {
        const texts = [];
        if (el.getAttribute('aria-label')) texts.push(el.getAttribute('aria-label'));
        for (const id of (el.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean)) {
          const ref = el.ownerDocument.getElementById(id);
          if (ref) texts.push(ref.textContent);
        }
        if (el.id) for (const l of el.ownerDocument.querySelectorAll('label[for]')) {
          if (l.getAttribute('for') === el.id) texts.push(l.textContent);
        }
        const wrap = el.closest('label');
        if (wrap) texts.push(wrap.textContent);
        return texts;
      };
      return [...root.querySelectorAll('input,select,textarea,[aria-label],[aria-labelledby]')]
        .filter(el => labelsOf(el).some(ok));
    }
    if (step.startsWith('testid=')) {
      const id = step.slice(7);
      return [...root.querySelectorAll('[data-testid]')].filter(e => e.getAttribute('data-testid') === id);
    }
    if (step.startsWith('role=')) {
      const t = JSON.parse(step.slice(5));
      return [...root.querySelectorAll('*')].filter(e => {
        if (roleOf(e) !== t.role) return false;
        if (t.name == null) return true;
        const n = nameOf(e);
        if (t.name && t.name.regex !== undefined) return new RegExp(t.name.regex, t.name.flags).test(n);
        return t.exact ? n === t.name : n.toLowerCase().includes(String(t.name).toLowerCase());
      });
    }
    // Playwright's :has-text("…") and :has-text('…'): the elements the rest of the selector finds, whose text contains the
    // string (case-insensitive, whitespace collapsed). Several can be given; each must match.
    const hasTextRe = () => /:has-text\\((["'])(.*?)\\1\\)/g;
    if (hasTextRe().test(step)) {
      const base = step.replace(hasTextRe(), '').trim() || '*';
      const needles = [...step.matchAll(hasTextRe())].map(m => m[2].replace(/\\s+/g, ' ').trim().toLowerCase());
      return [...root.querySelectorAll(base)].filter(el => {
        const text = (el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
        return needles.every(n => text.includes(n));
      });
    }
    return [...root.querySelectorAll(step)];
  };
  // The text a filter's hasText tests: the element's own rendered text, whitespace collapsed.
  const matchesText = (el, hasText) => {
    const text = (el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim();
    if (hasText && hasText.regex !== undefined) return new RegExp(hasText.regex, hasText.flags).test(text);
    return text.toLowerCase().includes(String(hasText).replace(/\\s+/g, ' ').trim().toLowerCase());
  };
  // Steps are joined by " >> ". Each step searches inside the elements the steps before it found, as Playwright's chained
  // locators do. filter={"hasText": …} keeps the elements whose text matches; nth=N keeps one of them.
  const all = sel => {
    const steps = sel.split(' >> ');
    let found = [document];
    for (const step of steps) {
      if (step.startsWith('filter=')) {
        const options = JSON.parse(step.slice(7));
        found = found.filter(el => options.hasText === undefined || matchesText(el, options.hasText));
      } else if (step.startsWith('nth=')) {
        const n = Number(step.slice(4));
        found = [found[n === -1 ? found.length - 1 : n]].filter(Boolean);
      } else {
        const scopes = found;
        const matches = scopes.flatMap(root => matchIn(step, root));
        found = [...new Set(matches)];
      }
    }
    return found;
  };
  // idx: 0 = first, n = nth, -1 = last.
  const pick = (sel, idx) => {
    const list = all(sel);
    const i = idx === -1 ? list.length - 1 : (idx || 0);
    return list[i] || null;
  };
  const visible = el => {
    if (!el || !el.isConnected) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const textOf = el => (el.textContent || '');
  const innerTextOf = el => (el.innerText ?? el.textContent ?? '');
  const pending = {};
  // In-flight network tracking for waitUntil: 'networkidle'. Wraps fetch and XHR at document start.
  const net = { pending: 0, last: Date.now() };
  const bump = d => { net.pending += d; net.last = Date.now(); };
  if (window.fetch) {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      bump(1);
      return origFetch.apply(this, args).finally(() => bump(-1));
    };
  }
  if (window.XMLHttpRequest) {
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      bump(1);
      this.addEventListener('loadend', () => bump(-1), { once: true });
      return origSend.apply(this, args);
    };
  }
  window.__pwn = {
    // True once no request has been in flight for quietMs milliseconds.
    idle: quietMs => net.pending <= 0 && Date.now() - net.last >= (quietMs || 500),
    version: 1,
    url: () => location.href,
    title: () => document.title,
    ready: () => document.readyState,
    pick: (sel, idx) => pick(sel, idx),
    count: sel => all(sel).length,
    // Every element the selector matches, for evaluateAll. Used inside the page only.
    allEls: sel => all(sel),
    // Inserts text at the focused element, for engines without trusted typing. Contenteditable
    // elements get real text insertion (execCommand), inputs get the text appended.
    insert: text => {
      const el = document.activeElement;
      if (!el) return false;
      if (el.isContentEditable) {
        document.execCommand('insertText', false, text);
      } else if ('value' in el) {
        el.value = (el.value || '') + text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        return false;
      }
      return true;
    },
    // Key press without trusted input (used only when the engine has none): dispatches
    // keyboard events at the focused element.
    key: key => {
      const el = document.activeElement || document.body;
      for (const type of ['keydown', 'keyup']) {
        el.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
      }
      return true;
    },
    // Element state used by Locator. Returns null when there is no such element.
    state: (sel, idx) => {
      const el = pick(sel, idx);
      if (!el) return null;
      return {
        attached: true,
        visible: visible(el),
        enabled: !el.disabled,
        // ARIA checkboxes, radios and switches are often buttons, which have no .checked property.
        checked: el.getAttribute('role') && ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(el.getAttribute('role'))
          ? el.getAttribute('aria-checked') === 'true'
          : !!el.checked,
        text: textOf(el),
        innerText: innerTextOf(el),
        value: 'value' in el ? el.value : null,
        tag: el.tagName.toLowerCase(),
        rect: (r => ({ x: r.x, y: r.y, width: r.width, height: r.height }))(el.getBoundingClientRect()),
      };
    },
    attr: (sel, idx, name) => { const el = pick(sel, idx); return el ? el.getAttribute(name) : null; },
    html: (sel, idx) => { const el = pick(sel, idx); return el ? el.outerHTML : null; },
    query: (sel, limit) => all(sel).slice(0, limit || 200).map(el => ({
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      text: innerTextOf(el).trim().slice(0, 2000),
    })),
    // Centre of the element in viewport coordinates, after scrolling it into view.
    locate: (sel, idx) => {
      const el = pick(sel, idx);
      if (!el) return null;
      // With CSS scroll-behavior: smooth, scrollIntoView returns before the scroll finishes, so the rect
      // read below is stale and the click lands beside the element. Force an instant scroll for this
      // call on the element and its ancestors, then measure.
      const touched = [];
      for (let n = el; n; n = n.parentElement) {
        touched.push([n, n.style.scrollBehavior]);
        n.style.scrollBehavior = 'auto';
      }
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      for (const [n, v] of touched) n.style.scrollBehavior = v;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    },
    focus: (sel, idx) => {
      const el = pick(sel, idx);
      if (!el) return false;
      el.focus();
      return document.activeElement === el;
    },
    // Synthetic click, used when the engine has no trusted pointer input.
    // Synthetic hover, for engines without trusted pointer input.
    hover: (sel, idx) => {
      const el = pick(sel, idx);
      if (!el) return false;
      for (const type of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove']) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: type.indexOf('enter') < 0, cancelable: true, view: window }));
      }
      return true;
    },
    // Focus first, as a real click does, so typing that follows goes into this element.
    click: (sel, idx) => { const el = pick(sel, idx); if (!el) return false; el.focus(); el.click(); return true; },
    // Replaces the value of an input, textarea or contenteditable, firing input and change.
    // Selects the whole value of a text field, so typed text replaces it (as Playwright's fill does).
    selectAll: (sel, idx) => {
      const el = pick(sel, idx);
      if (!el) return false;
      el.focus();
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(range);
      } else if (typeof el.select === 'function') {
        el.select();
      }
      return true;
    },
    // Replaces the whole value in one synchronous step: select and insert run in the same task, so a
    // page script cannot write between them. Returns true only if the field now holds exactly the value given.
    replaceText: (sel, idx, value) => {
      const el = pick(sel, idx);
      if (!el || el.isContentEditable) return false;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false;
      el.focus();
      el.select();
      document.execCommand('insertText', false, value);
      return el.value === value;
    },
    setText: (sel, idx, value) => {
      const el = pick(sel, idx);
      if (!el) return false;
      el.focus();
      if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(range);
        document.execCommand('insertText', false, value);
      } else {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    },
    // Holds the outcome of an async page function until the controller reads it back with
    // resultOf(key). Functions are sent as expressions, never eval'd here, so page CSP
    // cannot block them.
    put: (key, outcome) => { pending[key] = outcome; return true; },
    resultOf: key => {
      const r = pending[key];
      if (!r || r.waiting) return null;
      delete pending[key];
      return r;
    },
  };
})();`;
