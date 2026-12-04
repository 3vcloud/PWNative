#!/usr/bin/env python3
# WebKitGTK host for pwnative. One process runs a GTK main loop and any number of views.
# Each view has its own WebKit context: ephemeral (isolated, nothing saved) or persistent
# (cookies and storage kept in a directory). Commands arrive as JSON lines on stdin; each
# gets one JSON line back with the same id.
#
#   view_new   {persistent_dir?}          -> {view}
#   view_close {view}                     -> ok
#   navigate   {view, url}                -> ok when the load finishes
#   evaluate   {view, expr}               -> {value: "<string>"}
#   preload    {view, src}                -> ok (runs at document start, every later load)
#   screenshot {view, path}               -> ok (PNG written to path)
#   cookies_get {view, url?}              -> {cookies: [...]}
#   cookies_set {view, cookies: [...]}    -> ok
#   close      {}                         -> ok, then exit
#
# Usage: webkit_host.py [--headless]
import json
import os
import sys
import tempfile

import gi
gi.require_version('Gtk', '3.0')
gi.require_version('Gdk', '3.0')
gi.require_version('WebKit2', '4.1')
gi.require_version('Soup', '3.0')
from gi.repository import Gdk, GLib, Gtk, Soup, WebKit2  # noqa: E402

# Named keys (pwnative names) to GDK key names.
GDK_KEYS = {
    'Enter': 'Return', 'Tab': 'Tab', 'Escape': 'Escape', 'Backspace': 'BackSpace', 'Delete': 'Delete',
    'ArrowUp': 'Up', 'ArrowDown': 'Down', 'ArrowLeft': 'Left', 'ArrowRight': 'Right',
    'Home': 'Home', 'End': 'End', 'PageUp': 'Page_Up', 'PageDown': 'Page_Down', 'Space': 'space',
}

HEADLESS = '--headless' in sys.argv
KEY_GAP_MS = 25  # pause between typed characters (see type_chars)
views = {}          # view id -> dict(view, win, ucm, cookies, pending)
next_view = [0]


def reply(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()


def fail(rid, err):
    reply({'id': rid, 'ok': False, 'error': str(err)})


def emit(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()


def new_view(persistent_dir, download_dir=None, user_agent=None):
    if persistent_dir:
        os.makedirs(persistent_dir, exist_ok=True)
        data = WebKit2.WebsiteDataManager(
            base_data_directory=os.path.join(persistent_dir, 'data'),
            base_cache_directory=os.path.join(persistent_dir, 'cache'))
        ctx = WebKit2.WebContext.new_with_website_data_manager(data)
    else:
        ctx = WebKit2.WebContext.new_ephemeral()
    # Automation contexts accept any certificate, so the interception proxy can present its own.
    ctx.set_tls_errors_policy(WebKit2.TLSErrorsPolicy.IGNORE)
    ucm = WebKit2.UserContentManager()
    view = WebKit2.WebView(web_context=ctx, user_content_manager=ucm)
    if user_agent:
        view.get_settings().set_user_agent(user_agent)
    win = Gtk.Window(default_width=1024, default_height=768, title='pwnative')
    if HEADLESS:
        # Set before the window is mapped: a window manager gives focus to a window when it maps, which would take it
        # from the user's work. Input is sent through GDK events, so the window does not need focus to receive it.
        win.set_focus_on_map(False)
        win.set_accept_focus(False)
    win.add(view)
    win.show_all()
    if HEADLESS:
        # WebKit needs a mapped, painted window for input, layout and scrolling, so it stays mapped at
        # normal size. Opacity and taskbar hints keep it as unobtrusive as the desktop allows.
        win.set_opacity(0.0)
        win.set_skip_taskbar_hint(True)
        win.set_skip_pager_hint(True)
    cookies = ctx.get_website_data_manager().get_cookie_manager()
    vid = next_view[0]
    next_view[0] += 1
    st = {'id': vid, 'view': view, 'win': win, 'ucm': ucm, 'ctx': ctx, 'cookies': cookies, 'pending': {}, 'rules_seq': 0}
    views[vid] = st

    # Downloads: each one gets a unique file in download_dir; start and finish are reported as events.
    downloads = {}

    def on_download_started(context, download):
        did = len(downloads) + 1
        downloads[did] = download
        def decide(dl, suggested):
            name = suggested or 'download'
            target = os.path.join(download_dir or tempfile.gettempdir(), '%d-%s' % (did, name))
            dl.set_destination('file://' + target)
            emit({'event': 'download', 'view': vid, 'id': did, 'type': 'start', 'suggested': name, 'path': target})
            return True
        download.connect('decide-destination', decide)
        download.connect('finished', lambda dl: emit({'event': 'download', 'view': vid, 'id': did, 'type': 'finish',
                                                      'path': dl.get_destination()[len('file://'):]}))
        download.connect('failed', lambda dl, err: emit({'event': 'download', 'view': vid, 'id': did, 'type': 'fail', 'error': err.message}))
    ctx.connect('download-started', on_download_started)

    def on_load(v, event):
        if event == WebKit2.LoadEvent.FINISHED:
            for rid in list(st['pending']):
                reply({'id': rid, 'ok': True})
            st['pending'].clear()

    def on_load_failed(v, event, uri, error):
        for rid in list(st['pending']):
            fail(rid, f'load failed for {uri}: {error.message}')
        st['pending'].clear()
        return False

    view.connect('load-changed', on_load)
    view.connect('load-failed', on_load_failed)

    def on_uri(v, _pspec):
        # Unsolicited event: lets the controller keep page.url() current without a round trip.
        uri = v.get_uri()
        if uri:
            sys.stdout.write(json.dumps({'event': 'url', 'view': vid, 'url': uri}) + '\n')
            sys.stdout.flush()

    view.connect('notify::uri', on_uri)
    return vid


def reply_when_processed(rid, st):
    # GDK input is queued into WebKit's UI process and handled by the web process later. A JS
    # round trip is queued behind those events, so its reply means the input has been handled.
    def done(obj, res, _=None):
        try:
            obj.evaluate_javascript_finish(res)
        except Exception:
            pass
        reply({'id': rid, 'ok': True})
    st['view'].evaluate_javascript('0', -1, None, None, None, done)


def type_chars(rid, st, text):
    # One key at a time, each waited on: back-to-back key events are merged or dropped by the
    # input method, so the page would miss characters.
    chars = list(text)

    def send_next(*_):
        if not chars:
            reply({'id': rid, 'ok': True})
            return False
        gdk_key(st, Gdk.unicode_to_keyval(ord(chars.pop(0))))
        st['view'].evaluate_javascript('0', -1, None, None, None, settle)
        return False

    def settle(*_):
        # Let the input method finish with this key before the next one.
        GLib.timeout_add(KEY_GAP_MS, send_next)
    send_next()


def focus_view(st):
    # A headless window stays off screen: presenting it would bring it up on the desktop.
    if not HEADLESS:
        st['win'].present()
    st['view'].grab_focus()


def gdk_pointer(st, kind, x, y, button=1):
    # Real GDK events through the GTK event pipeline, so the page sees trusted input.
    focus_view(st)
    disp = Gdk.Display.get_default()
    device = disp.get_default_seat().get_pointer()
    gwin = st['view'].get_window() or st['win'].get_window()
    if kind == 'move':
        ev = Gdk.Event.new(Gdk.EventType.MOTION_NOTIFY)
        ev.motion.window = gwin
        ev.motion.device = device
        ev.motion.x = x; ev.motion.y = y; ev.motion.x_root = x; ev.motion.y_root = y
        ev.motion.time = Gdk.CURRENT_TIME
        ev.motion.send_event = 1
        Gtk.main_do_event(ev)
        return
    for t in (Gdk.EventType.BUTTON_PRESS, Gdk.EventType.BUTTON_RELEASE):
        ev = Gdk.Event.new(t)
        ev.button.window = gwin
        ev.button.device = device
        ev.button.x = x; ev.button.y = y; ev.button.x_root = x; ev.button.y_root = y
        ev.button.button = button
        ev.button.time = Gdk.CURRENT_TIME
        ev.button.send_event = 1
        Gtk.main_do_event(ev)


def gdk_key(st, keyval):
    focus_view(st)
    disp = Gdk.Display.get_default()
    keymap = Gdk.Keymap.get_for_display(disp)
    seat = disp.get_default_seat()
    ok, keys = keymap.get_entries_for_keyval(keyval)
    keycode = keys[0].keycode if ok and keys else 0
    u = Gdk.keyval_to_unicode(keyval)
    text = chr(u) if u else ''
    gwin = st['view'].get_window() or st['win'].get_window()
    for t in (Gdk.EventType.KEY_PRESS, Gdk.EventType.KEY_RELEASE):
        ev = Gdk.Event.new(t)
        ev.key.window = gwin
        ev.key.device = seat.get_keyboard()
        ev.key.keyval = keyval
        ev.key.hardware_keycode = keycode
        ev.key.string = text
        ev.key.length = len(text)
        ev.key.time = Gdk.CURRENT_TIME
        ev.key.send_event = 1
        Gtk.main_do_event(ev)


def keyval_for(name):
    gdk_name = GDK_KEYS.get(name, name)
    if len(gdk_name) == 1:
        return Gdk.unicode_to_keyval(ord(gdk_name))
    kv = Gdk.keyval_from_name(gdk_name)
    if not kv:
        raise ValueError(f'unknown key {name}')
    return kv


def get_view(msg):
    st = views.get(msg.get('view'))
    if st is None:
        raise ValueError(f"no view {msg.get('view')}")
    return st


def do_evaluate(rid, st, expr):
    def done(obj, res):
        try:
            value = obj.evaluate_javascript_finish(res)
            reply({'id': rid, 'ok': True, 'value': value.to_string() if value is not None else None})
        except Exception as e:  # a JavaScript exception, or the page went away
            fail(rid, e)
    st['view'].evaluate_javascript(expr, -1, None, None, None, done)


def do_screenshot(rid, st, path, full, clip=None):
    def done(obj, res):
        try:
            surface = obj.get_snapshot_finish(res)
            if clip:
                import cairo
                x, y, w, h = int(clip['x']), int(clip['y']), int(clip['width']), int(clip['height'])
                out = cairo.ImageSurface(cairo.FORMAT_ARGB32, max(w, 1), max(h, 1))
                cr = cairo.Context(out)
                cr.set_source_surface(surface, -x, -y)
                cr.paint()
                out.write_to_png(path)
            else:
                surface.write_to_png(path)
            reply({'id': rid, 'ok': True})
        except Exception as e:
            fail(rid, e)
    region = WebKit2.SnapshotRegion.FULL_DOCUMENT if full else WebKit2.SnapshotRegion.VISIBLE
    st['view'].get_snapshot(region, WebKit2.SnapshotOptions.NONE, None, done)


def do_pdf(rid, st, path, width_mm=None, height_mm=None, margins=None):
    # Prints through WebKit's print path to the GTK 'Print to File' printer, which writes a PDF.
    # A custom paper size (a single tall page for an email) and margins go into the page setup.
    settings = Gtk.PrintSettings.new()
    settings.set('printer', 'Print to File')
    settings.set(Gtk.PRINT_SETTINGS_OUTPUT_URI, 'file://' + path)
    settings.set('output-file-format', 'pdf')
    setup = Gtk.PageSetup.new()
    if width_mm:
        h = height_mm or 297.0
        paper = Gtk.PaperSize.new_custom('pwnative', 'pwnative', float(width_mm), float(h), Gtk.Unit.MM)
        setup.set_paper_size(paper)
    if margins:
        setup.set_top_margin(float(margins.get('top', 0)), Gtk.Unit.MM)
        setup.set_bottom_margin(float(margins.get('bottom', 0)), Gtk.Unit.MM)
        setup.set_left_margin(float(margins.get('left', 0)), Gtk.Unit.MM)
        setup.set_right_margin(float(margins.get('right', 0)), Gtk.Unit.MM)
    op = WebKit2.PrintOperation.new(st['view'])
    op.set_print_settings(settings)
    op.set_page_setup(setup)
    op.connect('finished', lambda *a: reply({'id': rid, 'ok': True}))
    op.connect('failed', lambda o, err: fail(rid, err.message))
    op.print_()


filter_store = None
filter_dir = None


def get_filter_store():
    # Compiled content filters live in a temporary directory for this host process.
    global filter_store, filter_dir
    if filter_store is None:
        filter_dir = tempfile.mkdtemp(prefix='pwnative-filters-')
        filter_store = WebKit2.UserContentFilterStore.new(filter_dir)
    return filter_store


def do_block_rules(rid, st, rules):
    items = []
    for r in rules:
        trigger = {'url-filter': r['regex']}
        if r.get('types'):
            trigger['resource-type'] = list(r['types'])
        items.append({'trigger': trigger, 'action': {'type': 'block'}})
    if not items:
        st['ucm'].remove_all_filters()
        reply({'id': rid, 'ok': True})
        return
    st['rules_seq'] += 1
    identifier = 'pwn-%d-%d' % (st['id'], st['rules_seq'])

    def saved(store, res, _=None):
        try:
            compiled = store.save_finish(res)
            st['ucm'].remove_all_filters()
            st['ucm'].add_filter(compiled)
            reply({'id': rid, 'ok': True})
        except Exception as e:
            fail(rid, e)
    get_filter_store().save(identifier, GLib.Bytes.new(json.dumps(items).encode('utf-8')), None, saved)


SAMESITE = {Soup.SameSitePolicy.NONE: 'None', Soup.SameSitePolicy.LAX: 'Lax', Soup.SameSitePolicy.STRICT: 'Strict'}


def cookie_to_dict(c):
    exp = c.get_expires()
    return {
        'name': c.get_name(), 'value': c.get_value(), 'domain': c.get_domain(), 'path': c.get_path(),
        'expires': exp.to_unix() if exp else -1, 'httpOnly': bool(c.get_http_only()),
        'secure': bool(c.get_secure()), 'sameSite': SAMESITE.get(c.get_same_site_policy(), 'Lax'),
    }


def do_cookies_get(rid, st, url):
    def done(obj, res):
        try:
            found = obj.get_cookies_finish(res) if url else obj.get_all_cookies_finish(res)
            reply({'id': rid, 'ok': True, 'cookies': [cookie_to_dict(c) for c in found]})
        except Exception as e:
            fail(rid, e)
    if url:
        st['cookies'].get_cookies(url, None, done)
    else:
        st['cookies'].get_all_cookies(None, done)


def do_cookies_set(rid, st, cookies):
    cm = st['cookies']
    pending = list(cookies)

    def next_one(*_):
        if not pending:
            reply({'id': rid, 'ok': True})
            return
        d = pending.pop(0)
        c = Soup.Cookie.new(d['name'], d['value'], d['domain'], d.get('path') or '/', -1)
        c.set_secure(bool(d.get('secure')))
        c.set_http_only(bool(d.get('httpOnly')))
        expires = d.get('expires') or -1
        if expires > 0:
            c.set_expires(GLib.DateTime.new_from_unix_utc(int(expires)))
        cm.add_cookie(c, None, lambda o, r: (o.add_cookie_finish(r), next_one()))
    next_one()


def handle(line):
    try:
        msg = json.loads(line)
    except json.JSONDecodeError as e:
        reply({'id': None, 'ok': False, 'error': f'bad json: {e}'})
        return
    rid, op = msg.get('id'), msg.get('op')
    try:
        if op == 'view_new':
            reply({'id': rid, 'ok': True, 'view': new_view(msg.get('persistent_dir'), msg.get('download_dir'), msg.get('user_agent'))})
        elif op == 'pdf':
            do_pdf(rid, get_view(msg), msg['path'], msg.get('widthMm'), msg.get('heightMm'), msg.get('margins'))
        elif op == 'viewport':
            st = get_view(msg)
            st['win'].resize(int(msg['width']), int(msg['height']))
            GLib.timeout_add(300, lambda: (reply({'id': rid, 'ok': True}), False)[1])
        elif op == 'view_close':
            # Hide rather than destroy, and keep the view referenced: destroying a window and
            # dropping its WebKit context mid-session crashes the next view on this engine.
            st = views.get(msg['view'])
            if st:
                st['win'].hide()
                st['closed'] = True
            reply({'id': rid, 'ok': True})
        elif op == 'navigate':
            st = get_view(msg)
            st['pending'][rid] = True
            st['view'].load_uri(msg['url'])
        elif op == 'evaluate':
            do_evaluate(rid, get_view(msg), msg['expr'])
        elif op == 'preload':
            st = get_view(msg)
            st['ucm'].add_script(WebKit2.UserScript.new(
                msg['src'], WebKit2.UserContentInjectedFrames.ALL_FRAMES,
                WebKit2.UserScriptInjectionTime.START, None, None))
            reply({'id': rid, 'ok': True})
        elif op == 'screenshot':
            do_screenshot(rid, get_view(msg), msg['path'], bool(msg.get('full')), msg.get('clip'))
        elif op == 'set_proxy':
            ctx = get_view(msg)['ctx']
            port = msg.get('port')
            if port:
                ctx.set_network_proxy_settings(WebKit2.NetworkProxyMode.CUSTOM,
                                               WebKit2.NetworkProxySettings.new(f'http://127.0.0.1:{int(port)}', []))
            else:
                ctx.set_network_proxy_settings(WebKit2.NetworkProxyMode.DEFAULT, None)
            reply({'id': rid, 'ok': True})
        elif op == 'block_rules':
            do_block_rules(rid, get_view(msg), msg.get('rules') or [])
        elif op == 'cookies_get':
            do_cookies_get(rid, get_view(msg), msg.get('url'))
        elif op == 'cookies_set':
            do_cookies_set(rid, get_view(msg), msg.get('cookies') or [])
        elif op == 'pointer':
            gdk_pointer(get_view(msg), msg['kind'], float(msg['x']), float(msg['y']))
            reply_when_processed(rid, get_view(msg))
        elif op == 'key':
            st = get_view(msg)
            gdk_key(st, keyval_for(msg['key']))
            GLib.timeout_add(KEY_GAP_MS, lambda: (reply_when_processed(rid, st), False)[1])
        elif op == 'text':
            type_chars(rid, get_view(msg), msg['text'])
        elif op == 'close':
            reply({'id': rid, 'ok': True})
            Gtk.main_quit()
        else:
            fail(rid, f'unknown op {op}')
    except Exception as e:
        fail(rid, e)


def on_stdin(fd, condition):
    if condition & GLib.IO_HUP:
        Gtk.main_quit()
        return False
    line = sys.stdin.readline()
    if not line:
        Gtk.main_quit()
        return False
    line = line.strip()
    if line:
        handle(line)
    return True


GLib.io_add_watch(sys.stdin, GLib.PRIORITY_DEFAULT, GLib.IO_IN | GLib.IO_HUP, on_stdin)
Gtk.main()
if filter_dir:
    import shutil
    shutil.rmtree(filter_dir, onerror=lambda f, p, e: print(f'cleanup {p}: {e}', file=sys.stderr))
