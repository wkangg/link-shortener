// Collects a page's events. Runs in the visitor's browser, on tracked sites' own pages.
// Built by events.ts. See interstitial.client.ts for the syntax older browsers need.

import { EVENT_NAME_RE, MAX_EVENTS_PER_VIEW } from '../shared/events.ts';
import { SLUG_RE } from '../shared/slug.ts';
import type { Report } from './report.client.ts';

// Defined by the page around this script (collectorJs).
/** The view id. */
declare const V: string;
/** Where to report. */
declare const U: string;
/** The pixel's slug, in lowercase. */
declare const P: string;
declare const report: Report;

/** An event ready to queue. */
interface Prepared {
    n: string;
    p: unknown;
    t: number;
    bytes: number;
}
interface Visit {
    id: string;
    /** Keeps the visit going. True when it could be stored. */
    touch: () => boolean;
}
type Add = (event: Prepared, replay?: boolean) => void;
/** `window.pixelq`. Pixels on one page can come from different versions of this script. */
interface Queue {
    /** The page's view id, when it has only one pixel. */
    view?: string;
    push: (...entries: unknown[]) => void;
    viewFor: (slug: unknown) => string | undefined;
    register: (slug: string, view: string, connect: (visit: Visit) => Add) => boolean;
}

const w = window as Window & { pixelq?: Queue | unknown[] };
const KEY = 'wksessid';
/** A visit ends after 30 minutes without activity. */
const GAP = 30 * 60_000;
/** The visitor counts as idle after 5 minutes without input. */
const IDLE = 5 * 60_000;
const CHECK = 30_000;

let queued: { i: string; n: string; p: unknown; t: number }[] = [];
let size = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let total = 0;
let reported = -1;
let on = false;
let mark = performance.now();
let input = mark;
let checked = mark;
let visit: Visit;

function newId(): string {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b =>
        (b + 256).toString(16).slice(1)
    ).join('');
}

function stored(): { id: string; last: number } | null {
    try {
        const s = JSON.parse(localStorage.getItem(KEY) as string) as {
            id: string;
            last: number;
        } | null;
        if (s && typeof s.id === 'string' && Date.now() - s.last < GAP) return s;
    } catch {
        // Blocked, or not ours.
    }
    return null;
}

function startVisit(): Visit {
    const { id } = stored() || { id: newId() };
    let last = Date.now();
    return {
        id,
        // All pixels on this page stay in its original visit, even after it ends or
        // another tab starts a new one. Never overwrite the newer visit.
        touch() {
            const t = Date.now();
            const s = stored();
            if (s ? s.id !== id : t - last >= GAP) return false;
            last = t;
            try {
                localStorage.setItem(KEY, JSON.stringify({ id, last: t }));
                return true;
            } catch {
                return false;
            }
        }
    };
}

/** Adds the time since the last count, if the page was in view and the visitor wasn't idle. */
function count() {
    const t = performance.now();
    if (on) total += Math.max(0, Math.min(t, input + IDLE) - mark);
    mark = t;
}

function active() {
    count();
    input = mark;
    if (mark - checked < CHECK) return;
    checked = mark;
    visit.touch();
    // The time so far, so someone still reading doesn't look like a bounce.
    flushSoon();
}

function flushSoon() {
    if (!timer) timer = setTimeout(flush, 1000);
}

function flush() {
    clearTimeout(timer);
    timer = undefined;
    count();
    const ms = Math.round(total);
    const now = Date.now();
    if (queued.length === 0 && ms === reported) return;
    const body = JSON.stringify({
        v: V,
        s: visit.id,
        d: ms,
        e: queued.map(({ i, n, p, t }) => ({ i, n, p, a: now - t }))
    });
    queued = [];
    size = 0;
    reported = ms;
    report(U, body);
}

function prepare(name: unknown, props?: unknown): Prepared | undefined {
    try {
        // Take a snapshot once, including for scripts that load after the page changes props.
        const json = JSON.stringify(props || {});
        if (typeof name !== 'string' || !EVENT_NAME_RE.test(name) || json.length > 2000) return;
        // In bytes, with room for the event's id and time: the server refuses a body over 16 KB.
        const bytes = new TextEncoder().encode(name + json).length + 100;
        return { n: name, p: JSON.parse(json), t: Date.now(), bytes };
    } catch {
        // Props that aren't JSON.
    }
}

function add(event: Prepared | undefined, replay = false) {
    if (!event) return;
    try {
        queued.push({ i: newId(), n: event.n, p: event.p, t: event.t });
        size += event.bytes;
        if (!replay) visit.touch();
        if (queued.length >= 20 || size > 3000) flush();
        else flushSoon();
    } catch {
        // Never reaches the site's own code.
    }
}

function shown(change?: Event) {
    count();
    on = document.visibilityState === 'visible';
    if (on) {
        input = mark;
        if (change) visit.touch();
    } else {
        flush();
    }
}

function pressed(e: MouseEvent) {
    if (e.type === 'auxclick' && e.button !== 1) return;
    const target = e.target as Partial<Element> | null;
    const el =
        target && target.closest && target.closest<HTMLAnchorElement>('a[href],[data-track]');
    if (!el) return;
    // Not a string on an SVG link.
    const url = typeof el.href === 'string' ? el.href : '';
    const img = el.querySelector<HTMLImageElement>('img[alt]');
    const label =
        el.getAttribute('data-track') ||
        el.getAttribute('aria-label') ||
        // Not textContent alone, which includes hidden text.
        // eslint-disable-next-line unicorn/prefer-dom-node-text-content
        (el.innerText || el.textContent || '').split(/\s+/).join(' ').trim() ||
        (img && img.alt) ||
        el.title ||
        (url.startsWith('http') ? url.replace(/[?#].*/, '') : el.protocol) ||
        '';
    add(
        prepare(url ? 'link_click' : 'button_click', {
            label: label.slice(0, 200),
            url: url.replace(/#.*/, '').slice(0, 1000)
        })
    );
}

// One queue per page. Each pixel has its own view, timers and automatic listeners.
// Only custom events need replay: scripts are async and can load in either order.
function makeQueue(): Queue {
    const pixels = new Map<string, { view: string; add: Add }>();
    let past: { target: string | undefined; event: Prepared }[] = [];
    let shared: Visit | undefined;
    function push(entry: unknown) {
        if (!entry) return;
        // By index: destructuring would throw into the site's code if it isn't a list.
        const list = entry as ArrayLike<unknown>;
        const slug = list[2];
        let target: string | undefined;
        if (list.length > 2) {
            if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return;
            target = slug.toLowerCase();
        }
        const event = prepare(list[0], list[1]);
        if (!event) return;
        const pixel = target && pixels.get(target);
        if (pixel) {
            pixel.add(event);
            return;
        }
        // Keep broadcasts and undelivered events for late pixels, up to one view's limit.
        if (past.length < MAX_EVENTS_PER_VIEW) past.push({ target, event });
        if (!target) {
            for (const each of pixels.values()) each.add(event);
        }
    }
    return {
        push(...entries) {
            for (const entry of entries) push(entry);
        },
        viewFor(slug) {
            const pixel = typeof slug === 'string' && pixels.get(slug.toLowerCase());
            return pixel ? pixel.view : undefined;
        },
        register(slug, view, connect) {
            if (pixels.has(slug)) return false;
            // With storage blocked, keep the existing per-view fallback.
            const current = shared || startVisit();
            if (!shared && current.touch()) shared = current;
            const send = connect(current);
            pixels.set(slug, { view, add: send });
            // A checkout on a multi-pixel page must pick its pixel explicitly.
            this.view = pixels.size === 1 ? view : undefined;
            past = past.filter(({ target, event }) => {
                if (!target || target === slug) send(event, true);
                return target !== slug;
            });
            return true;
        }
    };
}

const early = w.pixelq;
const existing = early as Partial<Queue> | undefined;
const queue =
    existing && typeof existing.register === 'function' ? (existing as Queue) : makeQueue();
if (queue !== early) w.pixelq = queue;
const added = queue.register(P, V, current => {
    visit = current;
    return add;
});
// False when the page already has this pixel.
if (added) {
    document.addEventListener('visibilitychange', shown);
    w.addEventListener('pageshow', shown);
    w.addEventListener('pagehide', flush);
    for (const type of ['pointerdown', 'pointermove', 'keydown', 'scroll']) {
        w.addEventListener(type, active, { passive: true, capture: true });
    }
    document.addEventListener('click', pressed, true);
    document.addEventListener('auxclick', pressed, true);
    shown();
    flushSoon();
    // Pages queue events in an array until this loads (or forever, if it's blocked).
    if (Array.isArray(early)) {
        for (const entry of early) queue.push(entry);
    }
}
