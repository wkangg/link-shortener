// HOT PATH. Keep this module synchronous and free of heavy imports.
// Allowed imports are enforced by test/boundaries.test.ts.
import { ROOT_SLUG, SLUG_RE } from '../shared/slug.ts';
import type { ClickSink, PixelVia } from '../shared/types.ts';
import type { CachedLink, LinkCache } from './cache.ts';
import { interstitialHtml, SIGNALS_PATH, trackerJs } from './interstitial.ts';
import type { LinkLookup } from './lookup.ts';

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
/**
 * Page query parameters a site's view doesn't keep: their names suggest secrets, like the
 * tokens and codes on password-reset and sign-in pages. Matched as a word of the name
 * (`reset_token`, `user[email]`, and `resetToken` or `CSRFToken` once camelCase is split),
 * or glued forms that are common on their own (`apikey`, `PHPSESSID`, `PHPSessID`).
 */
const SECRET_PARAM_RE =
    /(?:^|[^a-z\d])(?:token|code|secret|pass(?:word|wd)?|pwd|auth|session|sid|sig(?:nature)?|key|jwt|otp|nonce|state|email|csrf|xsrf|apikey|sessionid|sessid|phpsessid|jsessionid)(?:$|[^a-z\d])/i;

/** Whether a query parameter's name suggests a secret (SECRET_PARAM_RE). */
export function isSecretParam(name: string): boolean {
    // Whole first, for the glued forms; then split into words: an acronym from the word
    // after it (CSRF|Token), and a lowercase letter or digit from a capital (reset|Token).
    const words = name
        .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replaceAll(/([a-z\d])([A-Z])/g, '$1_$2');
    return SECRET_PARAM_RE.test(name) || SECRET_PARAM_RE.test(words);
}

/** Drops a URL's fragment and the query parameters that look like secrets, in place. */
function scrub(url: URL): URL {
    url.hash = '';
    // A copy of the keys: deleting while iterating the live list would skip some.
    for (const key of new Set(url.searchParams.keys())) {
        if (isSecretParam(key)) url.searchParams.delete(key);
    }
    return url;
}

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
 * object. Request URLs from Bun.serve are always absolute (`http://host/path?q`).
 */
export function splitUrl(url: string): [path: string, query: string] {
    const start = url.indexOf('/', url.indexOf('//') + 2);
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
    if (query === '') return ['', false];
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
        const replaced = new Set<string>();
        for (const [key, value] of new URLSearchParams(query)) {
            if (replaced.has(key)) url.searchParams.append(key, value);
            else url.searchParams.set(key, value);
            replaced.add(key);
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
    const signalsUrl = opts.signalsUrl ?? SIGNALS_PATH;
    const signalsProtocol = URL.canParse(signalsUrl) ? new URL(signalsUrl).protocol : null;

    /**
     * Where the script served for `req` reports: the host it was loaded from, so a site
     * that serves it from its own subdomain keeps the report first-party too.
     */
    function signalsUrlFor(req: Request): string {
        const host = hostOf(req.url);
        if (!signalsProtocol || !HOST_RE.test(host)) return signalsUrl;
        return `${signalsProtocol}//${host}${SIGNALS_PATH}`;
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
        const ua = req.headers.get('user-agent') ?? '';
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
        const token = withToken && !isBot(ua) ? crypto.randomUUID() : null;
        clicks.push({
            ...headerFacts(req, server, ua),
            linkId: site.id,
            ts: t,
            // Only the page's own UTM tags, never the site address's (an email open has no page).
            url: page?.href ?? '',
            referrer,
            qr: false,
            query: page?.search.slice(1) ?? '',
            token,
            page: page?.pathname ?? '',
            via
        });
        return token;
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
        return javascript(token ? trackerJs(token, signalsUrlFor(req)) : '');
    }

    return function handleRedirect(req: Request, server?: PeerInfo): Response | Promise<Response> {
        const isHead = req.method === 'HEAD';
        if (req.method === 'POST' && pathOf(req.url) === SIGNALS_PATH) {
            return receiveSignals(req, clicks, now());
        }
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
            const ua = req.headers.get('user-agent') ?? '';
            const token = link.track && !isBot(ua) ? crypto.randomUUID() : null;
            clicks.push({
                ...headerFacts(req, server, ua),
                linkId: link.id,
                ts: t,
                url: link.url,
                referrer: req.headers.get('referer') ?? '',
                qr,
                query,
                token
            });
            if (token) return interstitial(destination, token, link.complete, link.blank);
        }

        return redirect(destination, link.status);
    };
}

/** What a click or page view records from the request's headers. */
function headerFacts(req: Request, server: PeerInfo | undefined, ua: string) {
    const h = req.headers;
    return {
        ip: h.get('cf-connecting-ip') ?? server?.requestIP(req)?.address ?? '',
        ua,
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

/** Embedded in other sites' pages, so it opts in to being loaded from them. */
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
    return new Response(null, { status: 204, headers: { 'Cache-Control': NO_STORE } });
}

function interstitial(
    destination: string,
    token: string,
    complete: boolean,
    blank: boolean
): Response {
    return new Response(interstitialHtml(destination, token, complete, blank), {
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
    // Legacy destinations can still contain Unicode when there was no query to merge.
    if (/[^\p{ASCII}]/u.test(location)) location = URL.parse(location)?.href ?? location;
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
