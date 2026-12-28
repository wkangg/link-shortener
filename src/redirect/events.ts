// Site events: the script that collects them on a tracked site's pages (events.client.ts),
// and the parser for what it (or the site's server) posts to EVENTS_PATH.
import { EVENT_NAME_RE, type EventBatch, SERVER_EVENTS, type SiteEvent } from '../shared/events.ts';
import { clientScript } from './client.macro.ts' with { type: 'macro' };
import './events.client.ts' with { type: 'text' };
import { REPORT_JS } from './report.ts';
import { isSecretParam, scrub } from './scrub.ts';

/** Where pages and sites' servers post events. Not a valid slug, so it can't shadow a link. */
export const EVENTS_PATH = '/_/events';

const MAX_EVENTS = 20;
const MAX_PROPS = 20;
const MAX_TEXT = 200;
const MAX_URL = 1000;
const DAY = 86_400_000;
const ID_RE = /^[\w-]{1,128}$/;
const PROP_RE = /^[\w.-]{1,40}$/;

function record(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function text(value: unknown): string | null {
    return typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) || null : null;
}

/** A web address without its secrets; for `mailto:` and the like only the scheme. */
function linkTarget(value: unknown): string | null {
    const url = typeof value === 'string' ? URL.parse(value.slice(0, MAX_URL)) : null;
    if (!url) return null;
    return url.protocol === 'https:' || url.protocol === 'http:' ? scrub(url).href : url.protocol;
}

function parseEvent(value: unknown, now: number): SiteEvent | null {
    const e = record(value);
    if (!e || typeof e.n !== 'string' || !EVENT_NAME_RE.test(e.n)) return null;
    if (typeof e.i !== 'string' || !ID_RE.test(e.i)) return null;
    const { label, value: amount, currency, ...rest } = record(e.p) ?? {};
    const props: Record<string, string | number | boolean> = {};
    for (const [key, raw] of Object.entries(rest).slice(0, MAX_PROPS)) {
        if (!PROP_RE.test(key) || isSecretParam(key)) continue;
        const kept = key === 'url' ? linkTarget(raw) : typeof raw === 'string' ? text(raw) : raw;
        if (
            typeof kept === 'string' ||
            typeof kept === 'boolean' ||
            (typeof kept === 'number' && Number.isFinite(kept))
        ) {
            props[key] = kept;
        }
    }
    // How long ago it happened, not when: a visitor's clock can be wrong.
    const age = typeof e.a === 'number' && e.a > 0 ? Math.min(e.a, DAY) : 0;
    return {
        id: e.i,
        name: e.n,
        ts: Math.round(now - age),
        label: labelText(label),
        value: Number.isSafeInteger(amount) && Number(amount) >= 0 ? Number(amount) : null,
        currency:
            typeof currency === 'string' && /^[a-z]{3}$/i.test(currency)
                ? currency.toUpperCase()
                : null,
        props: Object.keys(props).length > 0 ? JSON.stringify(props) : null
    };
}

/** A label that is itself a web address (link text often is) loses its secrets too. */
function labelText(value: unknown): string | null {
    const label = text(value);
    return label && /^https?:\/\//i.test(label) ? (linkTarget(label) ?? label) : label;
}

/**
 * The posted JSON, validated; null when it isn't a batch. Events it can't use are left out,
 * but a server's batch is refused whole, so it hears that a purchase wasn't stored.
 */
export function parseEvents(body: string, now: number, trusted: boolean): EventBatch | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return null;
    }
    const b = record(parsed);
    if (!b || typeof b.v !== 'string' || !ID_RE.test(b.v)) return null;
    if (trusted && !Array.isArray(b.e)) return null;
    const list: unknown[] = Array.isArray(b.e) ? b.e : [];
    const events = list
        .slice(0, MAX_EVENTS)
        .map(e => parseEvent(e, now))
        .filter(e => e !== null);
    if (trusted && events.length < list.length) return null;
    // Stored without its amount, an order couldn't be corrected: its id counts once.
    if (
        trusted &&
        events.some(e => SERVER_EVENTS.has(e.name) && (e.value === null || !e.currency))
    ) {
        return null;
    }
    return {
        view: b.v,
        session: typeof b.s === 'string' && ID_RE.test(b.s) ? b.s : null,
        engagedMs: typeof b.d === 'number' && b.d >= 0 ? Math.round(Math.min(b.d, DAY)) : null,
        trusted,
        ts: now,
        events: events.filter(e => trusted || !SERVER_EVENTS.has(e.name))
    };
}

const SCRIPT = REPORT_JS + clientScript('events.client.ts');

/**
 * Collects a page's events for the view with this id: links and `data-track` elements
 * pressed, time on the page, and what the site queues with `pixelq.push`. A failure
 * (a browser without one of these APIs) never reaches the site's own code.
 */
export function collectorJs(
    view: string,
    eventsUrl: string,
    slug: string,
    sameSite: boolean
): string {
    return `(function(V,U,P,S){try{${SCRIPT}}catch(e){}})(${JSON.stringify(view)},${JSON.stringify(eventsUrl)},${JSON.stringify(slug.toLowerCase())},${sameSite});`;
}
