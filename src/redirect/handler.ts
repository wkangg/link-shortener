// HOT PATH. Keep this module synchronous and free of heavy imports.
// Allowed imports are enforced by test/boundaries.test.ts.
import { createHash, timingSafeEqual } from 'node:crypto';

import { ROOT_SLUG, SLUG_RE } from '../shared/slug.ts';
import type { ClickSink, PixelVia, RawClick } from '../shared/types.ts';
import type { CachedLink, LinkCache } from './cache.ts';
import { collectorJs, EVENTS_PATH, parseEvents } from './events.ts';
import { interstitialHtml, SIGNALS_PATH, trackerJs } from './interstitial.ts';
import type { LinkLookup } from './lookup.ts';
import { isSameSite } from './report.ts';
import { scrub } from './scrub.ts';

export interface RedirectHandlerOptions {
    cache: LinkCache;
    lookup: LinkLookup;
    clicks: ClickSink;
    /** Bots skip the device-signals page so link previews still see the redirect. */
    isBot?: (ua: string) => boolean;
    /** Injectable clock for tests. */
    now?: () => number;
    /**
     * Where a tracked site's script reports device signals: SIGNALS_PATH on the short
     * domain as an absolute URL, since the script runs on the site's own pages. A script
     * loaded from another host (a site's own subdomain) reports to that host instead,
     * with this URL's protocol.
     */
    signalsUrl?: string;
    /** What a site's server sends as `Authorization: Bearer …` with its events; null refuses them. */
    eventsKey?: string | null;
}

/**
 * A tracked site's script tag: `/_/t/<slug>.js?u=<page URL>&r=<referrer>`, or with the
 * slug in the query, `/_/t.js?id=<slug>&u=…&r=…`.
 */
export const TRACKER_PREFIX = '/_/t/';
/**
 * A tracked site's image pixel, for emails: `/_/p/<slug>.gif`, or `/_/p.gif?id=<slug>`.
 * Its snippets add `v=e`, or `v=n` for the <noscript> fallback on a site's pages;
 * an image without either is recorded with no `via`.
 */
export const PIXEL_PREFIX = '/_/p/';
const TRACKER_PATH = '/_/t.js';
const PIXEL_PATH = '/_/p.gif';
/** Longest page URL or referrer a site's view keeps. */
const MAX_PAGE_URL = 2048;
/** What loaded a pixel's image, from its `v` (`e` email, `n` noscript); null when it didn't say. */
function imageVia(v: string | null): PixelVia | null {
    return v === 'e' ? 'email' : v === 'n' ? 'noscript' : null;
}

/** A transparent 1x1 GIF. */
const PIXEL_GIF = Uint8Array.from(
    atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
    c => c.charCodeAt(0)
);

/** Bun.serve's `server` argument, narrowed to what we use. */
interface PeerInfo {
    requestIP(req: Request): { address: string } | null;
}

const NO_STORE = 'private, no-store';
/** A request's host (and port), as Bun.serve puts it in the URL from the Host header. */
const HOST_RE = /^[a-z\d.-]+(?::\d{1,5})?$/i;

/** The `host[:port]` of an absolute request URL. */
function hostOf(url: string): string {
    const start = url.indexOf('//') + 2;
    const end = url.indexOf('/', start);
    return end === -1 ? url.slice(start) : url.slice(start, end);
}

/**
 * Splits an absolute request URL into path and query without allocating a URL
 * object. Request URLs from Bun.serve are absolute (`http://host/path?q`), or only the path
 * without a valid Host header.
 */
export function splitUrl(url: string): [path: string, query: string] {
    const start = url.startsWith('/') ? 0 : url.indexOf('/', url.indexOf('//') + 2);
    if (start === -1) return ['/', ''];
    const q = url.indexOf('?', start);
    return q === -1 ? [url.slice(start), ''] : [url.slice(start, q), url.slice(q + 1)];
}

export function pathOf(url: string): string {
    return splitUrl(url)[0];
}

/**
 * Removes the `qr` flag from a query string. Returns the remaining query and
 * whether the flag was present.
 */
export function takeQrFlag(query: string): [rest: string, qr: boolean] {
    if (!query.includes('&')) {
        return query === 'qr' || query.startsWith('qr=') ? ['', true] : [query, false];
    }
    let qr = false;
    const kept: string[] = [];
    for (const part of query.split('&')) {
        if (part === 'qr' || part.startsWith('qr=')) qr = true;
        else if (part !== '') kept.push(part);
    }
    return [kept.join('&'), qr];
}

/**
 * Merges the short URL's query params onto the destination. A key in both takes the short
 * URL's values, all of them when it repeats (`tag=a&tag=b`).
 */
export function mergeQuery(destination: string, query: string): string {
    if (query === '') return destination;
    try {
        const url = new URL(destination);
        const params = new URLSearchParams(query);
        if (!url.search) {
            if (params.size > 0) url.search = params.toString();
            return url.href;
        }
        // Only the first occurrence of an existing key needs a scan to replace
        // its old values in place. Append everything else, including repeats.
        const existing = new Set(url.searchParams.keys());
        for (const [key, value] of params) {
            if (existing.delete(key)) url.searchParams.set(key, value);
            else url.searchParams.append(key, value);
        }
        return url.href;
    } catch {
        return destination;
    }
}

export function createRedirectHandler(opts: RedirectHandlerOptions) {
    const { cache, lookup, clicks } = opts;
    const now = opts.now ?? Date.now;
    const isBot = opts.isBot ?? (() => false);
    // Only the unmodified redirect is reusable. Never cache a visitor's query
    // or tracking token. Eviction or a dashboard edit releases the template.
    const redirects = new WeakMap<CachedLink, Response>();
    const signalsUrl = opts.signalsUrl ?? SIGNALS_PATH;
    const signals = URL.parse(signalsUrl);

    /**
     * Where the script served for `req` reports: the host it was loaded from, so a site
     * that serves it from its own subdomain keeps the report first-party too.
     */
    function signalsUrlFor(req: Request): string {
        // Only a path, so there's no valid Host to report to.
        if (req.url.startsWith('/')) return signalsUrl;
        const host = hostOf(req.url);
        // The short domain's own URL can have a path in front, which other hosts don't.
        if (!signals || !HOST_RE.test(host) || host.toLowerCase() === signals.host)
            return signalsUrl;
        return `${signals.protocol}//${host}${SIGNALS_PATH}`;
    }

    /** Events from a page, or from a site's server when they carry the key. */
    async function receiveEvents(req: Request): Promise<Response> {
        const auth = req.headers.get('authorization');
        if (auth !== null && !(opts.eventsKey && sameText(auth, `Bearer ${opts.eventsKey}`))) {
            return text('Wrong events key', 401);
        }
        const batch = parseEvents(await req.text(), now(), auth !== null);
        if (!batch) return text('Not an event batch', 400);
        if (!(await clicks.pushEvents(batch))) return text('Busy, try again later', 503);
        return new Response(null, { status: 204, headers: EMBED_HEADERS });
    }

    /** The site with this slug; null for a short link, an unknown slug or an expired site. */
    function findSite(slug: string, t: number): CachedLink | null {
        if (!SLUG_RE.test(slug)) return null;
        const key = slug.toLowerCase();
        let link = cache.get(key, t);
        if (link === undefined) {
            link = lookup(slug);
            cache.set(key, link, t);
        }
        if (!link?.pixel || (link.expiresAt !== null && link.expiresAt <= t)) return null;
        return link;
    }

    /** Records a page view on a site, from its script tag or pixel. Returns its token, if any. */
    function recordView(
        req: Request,
        server: PeerInfo | undefined,
        site: CachedLink,
        t: number,
        params: URLSearchParams,
        via: PixelVia | null
    ): string | null {
        const withToken = via === 'script';
        // The script's loader sends the page's URL and referrer; a script tag without them
        // falls back to the Referer header (often only the site's origin). The pixel's
        // Referer is the mail app's page, not the site's, so it has a page only from `u`.
        const raw = parseUrl(
            params.get('u') ?? (withToken ? (req.headers.get('referer') ?? '') : '')
        );
        const page = raw && scrub(raw);
        // Another site's URL can carry secrets too, when its Referrer-Policy sends it whole.
        // Android apps refer as android-app://<package>/ (analytics/source.ts names them).
        const from = parseUrl(params.get('r') ?? '', true);
        // Moving between the site's own pages isn't a referral.
        const referrer = from && from.host !== page?.host ? scrub(from).href : '';
        const view = capture(req, server, site, t);
        // Only the page's own UTM tags, never the site address's (an email open has no page).
        view.url = page?.href ?? '';
        view.referrer = referrer;
        view.query = page?.search.slice(1) ?? '';
        view.page = page?.pathname ?? '';
        view.via = via;
        if (withToken && !isBot(view.ua)) view.token = crypto.randomUUID();
        view.view = view.token;
        // A page that got the id of a view that isn't saved would report purchases to nothing.
        return clicks.push(view) ? view.token : null;
    }

    /** The script tag and pixel of a tracked site, or null if `path` is neither. */
    function siteAsset(req: Request, path: string, server?: PeerInfo): Response | null {
        // The slug is in the query (`/_/t.js?id=blog`) or the path (`/_/t/blog.js`).
        const inQuery = path === TRACKER_PATH || path === PIXEL_PATH;
        const script =
            path === TRACKER_PATH || (path.startsWith(TRACKER_PREFIX) && path.endsWith('.js'));
        const pixel =
            !script &&
            (path === PIXEL_PATH || (path.startsWith(PIXEL_PREFIX) && path.endsWith('.gif')));
        if (!script && !pixel) return null;
        const params = new URLSearchParams(splitUrl(req.url)[1]);
        // Both prefixes are the same length.
        const slug = inQuery
            ? (params.get('id') ?? '')
            : path.slice(TRACKER_PREFIX.length, path.lastIndexOf('.'));
        const t = now();
        const site = findSite(slug, t);
        if (!site) return notFound();
        // The pixel records views only on sites that turned it on. Off, it still answers
        // with the image, so emails already sent don't show a broken one.
        if (pixel && !site.emailImage) return gif();
        // HEAD isn't a view, as on short links.
        if (req.method === 'HEAD') return script ? javascript('') : gif();
        // The image's snippets say `v=e` (email) or `v=n` (noscript). Without either (an email
        // sent before they did, or a hand-made tag), what loaded it is unknown.
        const via = script ? 'script' : imageVia(params.get('v'));
        const token = recordView(req, server, site, t, params, via);
        if (pixel) return gif();
        if (!token) return javascript('');
        const signals = signalsUrlFor(req);
        const events = signals.slice(0, -SIGNALS_PATH.length) + EVENTS_PATH;
        const sameSite = isSameSite(req);
        return javascript(
            `${trackerJs(token, signals, sameSite)}\n${collectorJs(token, events, slug, sameSite)}`
        );
    }

    return function handleRedirect(req: Request, server?: PeerInfo): Response | Promise<Response> {
        const isHead = req.method === 'HEAD';
        if (req.method === 'POST' && pathOf(req.url) === SIGNALS_PATH) {
            return receiveSignals(req, clicks, now());
        }
        if (req.method === 'POST' && pathOf(req.url) === EVENTS_PATH) return receiveEvents(req);
        if (req.method !== 'GET' && !isHead) {
            return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
        }

        const [path, rawQuery] = splitUrl(req.url);
        if (path.startsWith('/_/')) return siteAsset(req, path, server) ?? notFound();
        // `/` is the root link (empty slug): 404 until one is created in the dashboard.
        const slug = path.slice(1);
        if (slug !== ROOT_SLUG && !SLUG_RE.test(slug)) return notFound();

        const t = now();
        const key = slug.toLowerCase();
        let link = cache.get(key, t);
        if (link === undefined) {
            link = lookup(slug);
            cache.set(key, link, t);
        }
        // A site has no redirect; it's reached through its script tag and pixel.
        if (!link || link.pixel) return notFound();
        if (link.expiresAt !== null && link.expiresAt <= t) return gone();

        const [query, qr] = takeQrFlag(rawQuery);
        const destination = mergeQuery(link.url, query);

        // HEAD is what link-preview bots and uptime checks send; don't count it.
        if (!isHead) {
            const click = capture(req, server, link, t);
            click.referrer = req.headers.get('referer') ?? '';
            click.qr = qr;
            click.query = query;
            if (link.track && !isBot(click.ua)) click.token = crypto.randomUUID();
            clicks.push(click);
            if (click.token)
                return interstitial(
                    destination,
                    click.token,
                    link.complete,
                    link.blank,
                    URL.parse(signalsUrlFor(req))?.pathname
                );
        }

        if (query) return redirect(destination, link.status);
        let template = redirects.get(link);
        if (!template) {
            template = redirect(destination, link.status);
            redirects.set(link, template);
        }
        return template.clone();
    };
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares secrets without revealing, by how long it takes, how much of one matched. */
function sameText(a: string, b: string): boolean {
    return timingSafeEqual(digest(a), digest(b));
}

/** Build the queued record directly, without an intermediate object of headers. */
function capture(
    req: Request,
    server: PeerInfo | undefined,
    link: CachedLink,
    ts: number
): RawClick {
    const h = req.headers;
    return {
        linkId: link.id,
        ts,
        url: link.url,
        referrer: '',
        qr: false,
        query: '',
        token: null,
        ip: h.get('cf-connecting-ip') ?? server?.requestIP(req)?.address ?? '',
        ua: h.get('user-agent') ?? '',
        country: h.get('cf-ipcountry') ?? '',
        region: h.get('cf-region') ?? '',
        city: h.get('cf-ipcity') ?? '',
        continent: h.get('cf-ipcontinent') ?? '',
        regionCode: h.get('cf-region-code') ?? '',
        postalCode: h.get('cf-postal-code') ?? '',
        metroCode: h.get('cf-metro-code') ?? '',
        ray: h.get('cf-ray') ?? '',
        // Set by a Cloudflare Worker or Transform Rule; see the clicks table in migrations/0001_init.sql.
        asn: h.get('x-asn') ?? '',
        asOrg: h.get('x-as-org') ?? '',
        language: h.get('accept-language') ?? '',
        timezone: h.get('cf-timezone') ?? '',
        latitude: h.get('cf-iplatitude') ?? '',
        longitude: h.get('cf-iplongitude') ?? ''
    };
}

/** An http(s) URL (cut to MAX_PAGE_URL), or null. `app`: also an android-app: referrer. */
function parseUrl(value: string, app = false): URL | null {
    if (!value) return null;
    try {
        const url = new URL(value.slice(0, MAX_PAGE_URL));
        return url.protocol === 'https:' ||
            url.protocol === 'http:' ||
            (app && url.protocol === 'android-app:')
            ? url
            : null;
    } catch {
        return null;
    }
}

/**
 * Used in other sites' pages, so it opts in to being loaded from them. Without the policy, a
 * page with `Cross-Origin-Embedder-Policy: require-corp` would see its reports as failed and
 * send them again.
 */
const EMBED_HEADERS = {
    'Cache-Control': NO_STORE,
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'X-Content-Type-Options': 'nosniff'
};

function javascript(body: string): Response {
    return new Response(body, {
        status: 200,
        headers: { ...EMBED_HEADERS, 'Content-Type': 'text/javascript; charset=utf-8' }
    });
}

function gif(): Response {
    return new Response(PIXEL_GIF, {
        status: 200,
        headers: { ...EMBED_HEADERS, 'Content-Type': 'image/gif' }
    });
}

async function receiveSignals(req: Request, clicks: ClickSink, ts: number): Promise<Response> {
    // Bun.serve's maxRequestBodySize caps the body (413) before it's read.
    const body = await req.text();
    // The token is checked against the clicks table at flush time; just find it here.
    const token = /"t":"([\w-]{1,64})"/.exec(body)?.[1];
    if (token) clicks.pushSignals(token, body, ts);
    return new Response(null, { status: 204, headers: EMBED_HEADERS });
}

function interstitial(
    destination: string,
    token: string,
    complete: boolean,
    blank: boolean,
    signalsPath?: string
): Response {
    return new Response(interstitialHtml(destination, token, complete, blank, signalsPath), {
        status: 200,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': NO_STORE,
            'X-Robots-Tag': 'noindex',
            'Content-Security-Policy':
                "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'"
        }
    });
}

function redirect(location: string, status: number): Response {
    // Older destinations can still contain Unicode or control characters when there was no
    // query to merge.
    if (/[^ -~]/.test(location)) location = URL.parse(location)?.href ?? location;
    return new Response(null, {
        status,
        headers: { Location: location, 'Cache-Control': NO_STORE }
    });
}

function notFound(): Response {
    return text('Not found', 404);
}

function gone(): Response {
    return text('This link has expired', 410);
}

function text(body: string, status: number): Response {
    return new Response(body, {
        status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': NO_STORE }
    });
}
