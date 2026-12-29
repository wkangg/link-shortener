import { describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

import { enrichClick } from '../src/analytics/enrich.ts';
import { emailPixelSnippet, noscriptSnippet } from '../src/dashboard/client/siteSnippet.ts';
import { type CachedLink, LinkCache } from '../src/redirect/cache.ts';
import { parseEvents } from '../src/redirect/events.ts';
import {
    createRedirectHandler,
    mergeQuery,
    pathOf,
    splitUrl,
    takeQrFlag
} from '../src/redirect/handler.ts';
import { isSecretParam } from '../src/redirect/scrub.ts';
import { startRedirectServer } from '../src/redirect/server.ts';
import type { EventBatch } from '../src/shared/events.ts';
import type { RawClick } from '../src/shared/types.ts';

const noop = () => {};

const LINK: CachedLink = {
    id: 7,
    url: 'https://example.com/page?a=1',
    status: 302,
    expiresAt: null,
    track: false,
    complete: false,
    blank: false,
    pixel: false,
    emailImage: false
};

const SITE: CachedLink = {
    ...LINK,
    id: 11,
    url: 'https://blog.example/',
    pixel: true,
    emailImage: true
};

function setup(links: Record<string, CachedLink>, now = 1_000_000) {
    const recorded: RawClick[] = [];
    const signals: { token: string; body: string; ts: number }[] = [];
    const events: EventBatch[] = [];
    const lookups: string[] = [];
    const cache = new LinkCache();
    const handle = createRedirectHandler({
        cache,
        lookup: slug => {
            lookups.push(slug);
            return links[slug] ?? null;
        },
        clicks: {
            push: c => recorded.push(c) > 0,
            pushSignals: (token, body, ts) => signals.push({ token, body, ts }),
            pushEvents: batch => events.push(batch) > 0
        },
        isBot: ua => ua.includes('bot'),
        now: () => now,
        signalsUrl: 'https://s.example/_/signals',
        eventsKey: 'test-events-key-1'
    });
    // Only the signals POST is async.
    const get = (path: string, init?: RequestInit) =>
        handle(new Request(`https://s.example${path}`, init)) as Response;
    /** Status of a POST (only the signals POST is async). */
    const post = async (path: string, body: string) => {
        const res = await handle(new Request(`https://s.example${path}`, { method: 'POST', body }));
        return res.status;
    };
    return { handle, get, post, recorded, signals, events, lookups, cache };
}

const batch = (events: unknown[]) =>
    JSON.stringify({ v: 'view-1', s: 'sess-1', d: 1234.4, e: events });

// Run the scripts served by the redirect handler on one page, without a network.
function trackedPage(
    early: unknown[],
    options: {
        beaconBudget?: number;
        blocked?: boolean;
        host?: string;
        noKeepalive?: boolean;
    } = {}
) {
    const host = options.host ?? 'shop.example';
    const sentBy: string[] = [];
    const storage = new Map<string, string>();
    const reports: EventBatch[] = [];
    const hides: (() => void)[] = [];
    const clicks: ((event: object) => void)[] = [];
    let now = 1000;
    let budget = options.beaconBudget ?? Infinity;
    function receive(url: string, body: string) {
        const report = parseEvents(body, now, false);
        if (url !== 'https://s.example/_/events' || !report) throw new Error('Bad report');
        reports.push(report);
    }
    const window = {
        pixelq: early as unknown,
        addEventListener(name: string, fn: () => void) {
            if (name === 'pagehide') hides.push(fn);
        }
    };
    const context = {
        window,
        document: {
            visibilityState: 'visible',
            readyState: 'loading',
            addEventListener(name: string, fn: (event: object) => void) {
                if (name === 'click') clicks.push(fn);
            }
        },
        addEventListener: noop,
        setTimeout: noop,
        clearTimeout: noop,
        crypto,
        TextEncoder,
        Date: { now: () => now },
        performance: { now: () => now },
        URL,
        location: { hostname: host, href: `https://${host}/cart` },
        Request: { prototype: options.noKeepalive ? {} : { keepalive: false } },
        localStorage: options.blocked
            ? undefined
            : {
                  getItem: (key: string) => storage.get(key) ?? null,
                  setItem: (key: string, value: string) => storage.set(key, value)
              },
        navigator: {
            sendBeacon(url: string, body: string) {
                const bytes = Buffer.byteLength(body);
                if (bytes > budget) return false;
                budget -= bytes;
                sentBy.push('beacon');
                receive(url, body);
                return true;
            }
        },
        fetch(url: string, request: { body: string; keepalive?: boolean }) {
            // A keepalive fetch has the same pending byte budget as sendBeacon.
            if (request.keepalive) {
                const bytes = Buffer.byteLength(request.body);
                if (bytes > budget) return Promise.reject(new TypeError('Failed to fetch'));
                budget -= bytes;
            }
            sentBy.push(request.keepalive ? 'keepalive fetch' : 'fetch');
            receive(url, request.body);
            return Promise.resolve();
        }
    };
    return {
        storage,
        reports,
        sentBy,
        load(script: string) {
            runInNewContext(script, context);
            return window.pixelq as {
                view?: string;
                viewFor: (slug: string) => string | undefined;
                push: (...events: unknown[]) => void;
            };
        },
        flush(elapsed = 1000) {
            now += elapsed;
            for (const hide of hides) hide();
            budget = options.beaconBudget ?? Infinity;
        },
        click() {
            const button = { getAttribute: () => 'Play', querySelector: noop };
            for (const fn of clicks) fn({ type: 'click', target: { closest: () => button } });
        }
    };
}

describe('site events', () => {
    for (const reverse of [false, true]) {
        test(`two pixels share custom events and route checkout by id, shop loads ${reverse ? 'last' : 'first'}`, async () => {
            const { get, recorded } = setup({ shop: SITE, blog: { ...SITE, id: 12 } });
            const shop = await get('/_/t/shop.js').text();
            const blog = await get('/_/t.js?id=blog').text();
            const page = trackedPage([['early'], ['checkout_started', {}, 'Shop']]);
            const api = page.load(reverse ? blog : shop);
            expect(recorded[reverse ? 1 : 0]?.view).toBe(api.view);
            const props = { label: 'Original' };
            api.push(['between', props], ['only_blog', {}, 'blog']);
            props.label = 'Changed';
            page.flush();
            expect(page.load(reverse ? shop : blog)).toBe(api);
            expect(api.view).toBeUndefined();
            const shopView = api.viewFor('SHOP');
            const blogView = api.viewFor('blog');
            expect(recorded[0]?.view).toBe(shopView);
            expect(recorded[1]?.view).toBe(blogView);
            expect(api.viewFor('missing')).toBeUndefined();
            api.push(
                ['late'],
                ['only_shop', {}, 'shop'],
                ['missing', {}, 'absent'],
                ['invalid', {}, '']
            );
            page.click();
            page.flush();

            const events = (view?: string) =>
                page.reports.filter(r => r.view === view).flatMap(r => r.events);
            expect(events(shopView).map(e => e.name)).toEqual([
                'early',
                'checkout_started',
                'between',
                'late',
                'only_shop',
                'button_click'
            ]);
            expect(events(blogView).map(e => e.name)).toEqual([
                'early',
                'between',
                'only_blog',
                'late',
                'button_click'
            ]);
            for (const view of [shopView, blogView]) {
                expect(events(view).find(e => e.name === 'between')).toMatchObject({
                    label: 'Original',
                    ts: 1000
                });
            }
            expect([...page.storage.keys()]).toEqual(['wksessid']);
            expect(new Set(page.reports.map(r => r.session)).size).toBe(1);
        });
    }

    test('a late pixel keeps the page session without reviving it or replacing a newer visit', async () => {
        const { get } = setup({ shop: SITE, blog: { ...SITE, id: 12 } });
        const shop = await get('/_/t/shop.js').text();
        const blog = await get('/_/t/blog.js').text();
        for (const newerTab of [false, true]) {
            const page = trackedPage([['early']]);
            page.load(shop);
            page.flush(30 * 60_000);
            if (newerTab)
                page.storage.set('wksessid', JSON.stringify({ id: 'new', last: 1801000 }));
            const saved = page.storage.get('wksessid');
            page.load(blog);
            page.click();
            page.flush();
            expect(page.storage.get('wksessid')).toBe(saved);
            expect(new Set(page.reports.map(r => r.session)).size).toBe(1);
            expect(
                page.reports.flatMap(r => r.events).filter(e => e.name === 'early')
            ).toHaveLength(2);
        }
        const blocked = trackedPage([], { blocked: true });
        blocked.load(shop);
        blocked.load(blog);
        blocked.flush();
        expect(new Set(blocked.reports.map(r => r.session)).size).toBe(2);
    });

    for (const host of ['s.example', 'shop.example']) {
        test(`replay still sends every batch from ${host} when the pending byte budget fills`, async () => {
            const { get } = setup({ shop: SITE, blog: { ...SITE, id: 12 } });
            const page = trackedPage([], { beaconBudget: 65536, host });
            const api = page.load(await get('/_/t/shop.js').text());
            const labels = Array.from({ length: 40 }, (_, i) => String(i));
            for (const label of labels) {
                api.push(['seen', { label, text: 'x'.repeat(1900) }]);
                page.flush();
            }
            page.load(await get('/_/t/blog.js').text());
            page.flush();
            await Bun.sleep(0);
            const replay = page.reports
                .filter(r => r.view === api.viewFor('blog'))
                .flatMap(r => r.events);
            // A refused fetch is tried again after the ones that went through.
            expect(new Set(replay.map(e => e.label))).toEqual(new Set(labels));
            expect(replay).toHaveLength(labels.length);
            expect(page.sentBy).toContain('fetch');
        });
    }

    test.each([
        ['same host', 's.example', 'same-origin', 'beacon'],
        ['same host, no header', 's.example', null, 'beacon'],
        ['same site', 'shop.example', 'same-site', 'beacon'],
        ['another site', 'shop.example', 'cross-site', 'keepalive fetch'],
        ['another host, no header', 'shop.example', null, 'keepalive fetch'],
        ['own host whose proxy renames it', 'shop.example', 'same-origin', 'keepalive fetch']
    ])('%s: %s, Sec-Fetch-Site %s, reports by %s', async (_, host, header, expected) => {
        const { get } = setup({ shop: SITE });
        const headers: Record<string, string> = header ? { 'sec-fetch-site': header } : {};
        const script = await get('/_/t/shop.js', { headers }).text();
        const sentBy = (noKeepalive: boolean) => {
            const page = trackedPage([['seen']], { host, noKeepalive });
            page.load(script);
            page.flush();
            return page.sentBy;
        };
        expect(sentBy(false)).toEqual([expected]);
        // Without keepalive, a fetch wouldn't outlive the page.
        expect(sentBy(true)).toEqual(['beacon']);
    });

    test('replay is bounded and events already sent to one pixel do not take up space', async () => {
        const { get } = setup({ shop: SITE, blog: { ...SITE, id: 12 } });
        const page = trackedPage([]);
        const api = page.load(await get('/_/t/shop.js').text());
        api.push(['only_shop', {}, 'shop']);
        for (let i = 0; i < 501; i++) api.push(['seen', { label: String(i) }]);
        page.load(await get('/_/t/blog.js').text());
        page.flush();
        const blog = page.reports
            .filter(r => r.view === api.viewFor('blog'))
            .flatMap(r => r.events);
        expect(blog).toHaveLength(500);
        expect(blog[0]?.label).toBe('0');
        expect(blog.at(-1)?.label).toBe('499');
    });

    test('loading a pixel twice keeps its first view and one set of event listeners', async () => {
        const { get, recorded } = setup({ constructor: SITE });
        const page = trackedPage([['queued']]);
        const api = page.load(await get('/_/t/constructor.js').text());
        page.load(await get('/_/t.js?id=CONSTRUCTOR').text());
        expect(recorded[0]?.view).toBe(api.viewFor('constructor'));
        expect(recorded[0]?.view).toBe(api.view);
        api.push(['custom', {}, 'constructor']);
        page.click();
        page.flush();
        expect(page.reports).toHaveLength(1);
        expect(page.reports[0]?.events.map(e => e.name)).toEqual([
            'queued',
            'custom',
            'button_click'
        ]);
    });

    test("a view there was no room for doesn't get an id to report purchases with", async () => {
        const handle = createRedirectHandler({
            cache: new LinkCache(),
            lookup: () => ({ ...LINK, pixel: true }),
            clicks: { push: () => false, pushSignals: noop, pushEvents: () => true }
        });
        const res = await handle(new Request('https://s.example/_/t.js?id=blog'));
        expect([res.status, await res.text()]).toEqual([200, '']);
    });

    test('keeps what it can use from a page and drops secrets', async () => {
        const { post, events } = setup({});
        const body = batch([
            {
                i: 'a',
                n: 'link_click',
                a: 5000,
                p: {
                    label: '  Docs ',
                    url: 'https://x.example/a?token=1&b=2#frag',
                    email: 'me@example.com',
                    nested: { no: 1 },
                    pos: 3
                }
            },
            {
                i: 'b',
                n: 'link_click',
                p: { label: 'https://me:pw@x.example/?token=1', url: 'mailto:me@example.com' }
            },
            { i: 'c', n: 'product_added_to_cart', p: { value: 2499, currency: 'usd' } },
            { i: 'd', n: 'product_added_to_cart', p: { value: -1.5, currency: 'dollars' } },
            { i: 'e', n: 'Bad Name' },
            { n: 'no_id' },
            null
        ]);
        expect(await post('/_/events', body)).toBe(204);
        const none = { label: null, value: null, currency: null, props: null };
        expect(events).toEqual([
            {
                view: 'view-1',
                session: 'sess-1',
                engagedMs: 1234,
                trusted: false,
                ts: 1_000_000,
                events: [
                    {
                        ...none,
                        id: 'a',
                        name: 'link_click',
                        ts: 995_000,
                        label: 'Docs',
                        props: '{"url":"https://x.example/a?b=2","pos":3}'
                    },
                    {
                        ...none,
                        id: 'b',
                        name: 'link_click',
                        ts: 1_000_000,
                        label: 'https://x.example/',
                        props: '{"url":"mailto:"}'
                    },
                    {
                        ...none,
                        id: 'c',
                        name: 'product_added_to_cart',
                        ts: 1_000_000,
                        value: 2499,
                        currency: 'USD'
                    },
                    { ...none, id: 'd', name: 'product_added_to_cart', ts: 1_000_000 }
                ]
            }
        ]);
        expect(await post('/_/events', 'nope')).toBe(400);
        expect(await post('/_/events', '{"v":"has space"}')).toBe(400);
    });

    test('a purchase counts only with the key', async () => {
        const { handle, events } = setup({});
        const send = async (authorization?: string, i = 'cs_1', value: unknown = 1) => {
            const res = await handle(
                new Request('https://s.example/_/events', {
                    method: 'POST',
                    body: batch([{ i, n: 'checkout_completed', p: { value, currency: 'usd' } }]),
                    ...(authorization !== undefined && { headers: { authorization } })
                })
            );
            return res.status;
        };
        expect(await send()).toBe(204);
        expect(events[0]?.events).toEqual([]);
        expect(await send('Bearer wrong')).toBe(401);
        expect(events).toHaveLength(1);
        expect(await send('Bearer test-events-key-1')).toBe(204);
        expect(await send('Bearer test-events-key-1', '#1002')).toBe(400);
        expect(await send('Bearer test-events-key-1', 'cs_2', 49.98)).toBe(400);
        expect(events[1]).toMatchObject({ trusted: true, events: [{ id: 'cs_1', value: 1 }] });
    });
});

describe('url helpers', () => {
    test.each([
        ['https://s.example/', '/', ''],
        ['https://s.example/abc', '/abc', ''],
        ['https://s.example/abc?qr', '/abc', 'qr'],
        ['http://localhost:3000/a/b?x=1&y=2', '/a/b', 'x=1&y=2'],
        ['https://s.example', '/', ''],
        ['/abc?x=1', '/abc', 'x=1']
    ])('splitUrl(%s)', (url, path, query) => {
        expect(splitUrl(url)).toEqual([path, query]);
        expect(pathOf(url)).toBe(path);
    });

    test('takeQrFlag', () => {
        expect(takeQrFlag('')).toEqual(['', false]);
        expect(takeQrFlag('qr')).toEqual(['', true]);
        expect(takeQrFlag('ref=ig&qr=1&v=2')).toEqual(['ref=ig&v=2', true]);
        expect(takeQrFlag('qrcode=x')).toEqual(['qrcode=x', false]);
    });

    test('mergeQuery: short URL params win', () => {
        expect(mergeQuery('https://x.com/p?a=1&b=2', 'b=3&utm_source=nl')).toBe(
            'https://x.com/p?a=1&b=3&utm_source=nl'
        );
        expect(mergeQuery('https://x.com/p', '')).toBe('https://x.com/p');
    });

    test('mergeQuery: a repeated param keeps all its values', () => {
        expect(mergeQuery('https://x.com/p?tag=old&tag=older&a=1', 'tag=red&b=2&tag=blue')).toBe(
            'https://x.com/p?tag=red&a=1&b=2&tag=blue'
        );
    });

    test('mergeQuery: a new query is form-encoded before the destination fragment', () => {
        expect(mergeQuery('https://x.com#top', 'a=b%20c&tag=~&a=%23&flag')).toBe(
            'https://x.com/?a=b+c&tag=%7E&a=%23&flag=#top'
        );
        expect(mergeQuery('https://x.com/path?#top', '&&')).toBe('https://x.com/path?#top');
    });
});

describe('redirect handler', () => {
    test('root is 404 until a root link exists', () => {
        const { get, recorded } = setup({ abc: LINK });
        expect(get('/').status).toBe(404);
        expect(recorded).toHaveLength(0);
    });

    test('root link redirects and records a click like any other link', () => {
        const { get, recorded } = setup({ '': { ...LINK, id: 9 } });
        const res = get('/?qr&ref=x');
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('https://example.com/page?a=1&ref=x');
        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({ linkId: 9, qr: true, query: 'ref=x' });
    });

    test('known slug redirects, no-store, and records one click', () => {
        const { get, recorded } = setup({ abc: LINK });
        const res = get('/abc', {
            headers: {
                'user-agent': 'UA',
                referer: 'https://t.co/x',
                'cf-connecting-ip': '1.2.3.4',
                'cf-ipcountry': 'CA',
                'cf-ipcity': 'Toronto'
            }
        });
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(LINK.url);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({
            linkId: 7,
            ip: '1.2.3.4',
            ua: 'UA',
            referrer: 'https://t.co/x',
            country: 'CA',
            city: 'Toronto',
            qr: false,
            query: '',
            token: null,
            latitude: '',
            longitude: ''
        });
    });

    test('query params pass through and ?qr is stripped and recorded', () => {
        const { get, recorded } = setup({ abc: LINK });
        const res = get('/abc?qr&utm_source=nl');
        expect(res.headers.get('location')).toBe('https://example.com/page?a=1&utm_source=nl');
        expect(recorded[0]?.qr).toBe(true);
        expect(recorded[0]?.query).toBe('utm_source=nl');
    });

    test('analytics follows query overrides on the redirect', () => {
        const { get, recorded } = setup({
            abc: {
                ...LINK,
                url: 'https://example.com/?utm_source=default&utm_medium=email&utm_term=default'
            }
        });
        const res = get('/abc?qr&utm_source=first&utm_source=last&utm_term=&ref=a&ref=b');
        const location = new URL(res.headers.get('location') ?? '');
        const [click] = recorded;
        if (!click) throw new Error('Click was not recorded');
        const row = enrichClick(click, { shortHost: 's.example', salt: 'test-salt' });
        expect(row).toMatchObject({
            utm_source: location.searchParams.get('utm_source'),
            utm_medium: location.searchParams.get('utm_medium'),
            utm_term: null,
            query: JSON.stringify({ ref: location.searchParams.getAll('ref') }),
            source: 'QR',
            via_qr: 1
        });
    });

    test('uses the configured redirect status', () => {
        const { get } = setup({ p: { ...LINK, status: 301 } });
        expect(get('/p').status).toBe(301);
    });

    test('control characters in a stored destination are encoded', () => {
        const { get } = setup({ nul: { ...LINK, url: 'https://example.com/a\u{0}b' } });
        expect(get('/nul').headers.get('location')).toBe('https://example.com/a%00b');
    });

    test('HEAD redirects but is not counted', () => {
        const { get, recorded } = setup({ abc: LINK });
        expect(get('/abc', { method: 'HEAD' }).status).toBe(302);
        expect(recorded).toHaveLength(0);
    });

    test('only successful GETs wait when the writer queue is nearly full', async () => {
        const captured = Promise.withResolvers<void>();
        const writable = Promise.withResolvers<void>();
        const server = startRedirectServer({
            port: 0,
            cache: new LinkCache(),
            lookup: slug => (slug === 'abc' ? LINK : null),
            clicks: {
                push: () => {
                    captured.resolve();
                    return true;
                },
                pushSignals: noop,
                pushEvents: () => true
            },
            backpressure: () => writable.promise
        });
        try {
            const url = new URL('/abc', server.url);
            const response = fetch(url, { redirect: 'manual' });
            await captured.promise;
            const head = await fetch(url, { method: 'HEAD', redirect: 'manual' });
            const missing = await fetch(new URL('/missing', server.url));
            expect(head.status).toBe(302);
            expect(missing.status).toBe(404);
            expect(Bun.peek(response)).toBe(response);
            writable.resolve();
            const redirected = await response;
            expect(redirected.headers.get('location')).toBe(LINK.url);
        } finally {
            writable.resolve();
            await server.stop(true);
        }
    });

    test('unknown and invalid slugs 404; unknown ones are negatively cached', async () => {
        const { get, lookups } = setup({ abc: LINK });
        const res = get('/nope');
        expect(res.status).toBe(404);
        expect(await res.text()).toBe('Not found');
        get('/nope');
        expect(lookups).toEqual(['nope']);
        expect(get('/a.b').status).toBe(404);
        expect(get('/a/b').status).toBe(404);
    });

    test('expired links return 410', () => {
        const { get, recorded } = setup({ old: { ...LINK, expiresAt: 999_999 } });
        expect(get('/old').status).toBe(410);
        expect(recorded).toHaveLength(0);
    });

    test('lookups are cached', () => {
        const { get, lookups } = setup({ abc: LINK });
        get('/abc');
        get('/abc');
        expect(lookups).toEqual(['abc']);
    });

    test('cached redirects isolate response headers, QR scans and visitor queries', () => {
        const { get, recorded } = setup({ x: LINK });
        get('/x').headers.set('Location', 'https://other.example/');
        expect(get('/x?visitor=one').headers.get('location')).toBe(`${LINK.url}&visitor=one`);
        expect(get('/x?qr').headers.get('location')).toBe(LINK.url);
        expect(get('/x', { method: 'HEAD' }).headers.get('location')).toBe(LINK.url);
        expect(recorded.map(c => [c.query, c.qr])).toEqual([
            ['', false],
            ['visitor=one', false],
            ['', true]
        ]);
    });

    test('slugs match regardless of case and share one cache entry', () => {
        const { get, lookups, cache } = setup({ GitHub: LINK });
        expect(get('/GitHub').status).toBe(302);
        expect(get('/github').status).toBe(302);
        expect(get('/GITHUB').status).toBe(302);
        expect(lookups).toEqual(['GitHub']);
        cache.invalidate('GITHUB');
        expect(cache.get('github', 0)).toBeUndefined();
    });

    test('only GET and HEAD', () => {
        const res = setup({ abc: LINK }).get('/abc', { method: 'POST' });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('GET, HEAD');
    });

    test('/api/health is not special on the short domain', () => {
        expect(setup({ abc: LINK }).get('/api/health').status).toBe(404);
    });

    test('records language and timezone headers', () => {
        const { get, recorded } = setup({ abc: LINK });
        get('/abc', {
            headers: { 'accept-language': 'fr-CA,fr;q=0.9', 'cf-timezone': 'America/Toronto' }
        });
        expect(recorded[0]).toMatchObject({
            language: 'fr-CA,fr;q=0.9',
            timezone: 'America/Toronto'
        });
    });

    test('records the edge-reported coordinates', () => {
        const { get, recorded } = setup({ abc: LINK });
        get('/abc', { headers: { 'cf-iplatitude': '43.6532', 'cf-iplongitude': '-79.3832' } });
        expect(recorded[0]).toMatchObject({ latitude: '43.6532', longitude: '-79.3832' });
    });
});

describe('device tracking', () => {
    const TRACKED = { ...LINK, track: true, url: 'https://example.com/a?x=</script><b>"' };

    test('tracked links serve the signals page with a token, not a redirect', async () => {
        const { get, recorded } = setup({ t: TRACKED });
        // No query to merge: the destination goes into the page exactly as stored.
        const res = get('/t');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        const token = recorded[0]?.token;
        expect(token).toMatch(/^[\w-]{36}$/);
        const html = await res.text();
        expect(html).toContain(JSON.stringify(token));
        // The destination can't break out of the script or the attribute.
        expect(html).not.toContain('</script><b>');
        expect(html).toContain(
            '<noscript><meta http-equiv="refresh" content="0;url=https://example.com/a?x=&lt;/script&gt;&lt;b&gt;&quot;"></noscript>'
        );
        expect(html).toContain(
            'content="3;url=https://example.com/a?x=&lt;/script&gt;&lt;b&gt;&quot;"'
        );
    });

    test('only Complete mode preconnects to the destination origin', async () => {
        const link = {
            ...TRACKED,
            complete: true,
            url: 'https://example.com:8443/private?q=1#top'
        };
        const { get } = setup({ s: TRACKED, c: link, b: { ...link, blank: true } });
        for (const path of ['/c', '/b']) {
            const html = await get(path).text();
            expect(html.split('</head>')[0]).toContain(
                '<link rel="preconnect" href="https://example.com:8443">'
            );
        }
        expect(await get('/s').text()).not.toContain('rel="preconnect"');
    });

    test('only active speed-mode pages navigate before the first frame or timer', async () => {
        const { get } = setup({ s: TRACKED, c: { ...TRACKED, complete: true } });
        const immediate = async (path: string, prerendering = false) => {
            const html = await get(path).text();
            const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
            if (!script) throw new Error('Missing interstitial script');
            const destinations: string[] = [];
            runInNewContext(script, {
                atob,
                navigator: {},
                location: { replace: (url: string) => destinations.push(url) },
                document: {
                    visibilityState: 'visible',
                    prerendering,
                    addEventListener: noop,
                    createElement: () => ({ style: {} }),
                    body: { append: noop }
                },
                addEventListener: noop,
                requestAnimationFrame: noop,
                setTimeout: noop
            });
            return destinations;
        };
        expect(await immediate('/s')).toEqual([TRACKED.url]);
        expect(await immediate('/c')).toEqual([]);
        expect(await immediate('/s', true)).toEqual([]);
    });

    test('only complete mode reports without waiting for Bluetooth alone', async () => {
        const { get } = setup({ s: TRACKED, c: { ...TRACKED, complete: true } });
        const run = async (path: string, getAvailability?: () => Promise<boolean>) => {
            const script = /<script>([\s\S]*?)<\/script>/.exec(await get(path).text())?.[1];
            if (!script) throw new Error('Missing interstitial script');
            const events: unknown[] = [];
            const battery = Promise.withResolvers<{ level: number }>();
            runInNewContext(script, {
                atob,
                navigator: {
                    bluetooth: { getAvailability },
                    getBattery: () => battery.promise,
                    sendBeacon: (_: string, body: string) => {
                        events.push(JSON.parse(body));
                        return true;
                    }
                },
                location: { replace: (url: string) => events.push(url) },
                document: {
                    visibilityState: 'visible',
                    addEventListener: noop,
                    createElement: () => ({ style: {}, remove: noop }),
                    body: { append: noop }
                },
                addEventListener: noop,
                getComputedStyle: () => ({}),
                requestAnimationFrame: queueMicrotask,
                // Finish the probes without firing the report or navigation timeouts.
                setTimeout: (fn: () => void, ms: number) => {
                    if (ms <= 30) queueMicrotask(fn);
                }
            });
            await Bun.sleep(0);
            expect(events).toEqual(path === '/c' ? [] : [TRACKED.url]);
            battery.resolve({ level: 0.75 });
            await Bun.sleep(0);
            return events;
        };

        const slow = Promise.withResolvers<boolean>();
        const complete = await run('/c', () => slow.promise);
        expect(complete).toEqual([
            expect.objectContaining({ battery: 75, partial: true }),
            TRACKED.url
        ]);
        expect(complete[0]).not.toHaveProperty('bluetooth');
        const speed = await run('/s', () => slow.promise);
        expect(speed).toEqual([TRACKED.url]);
        slow.resolve(true);
        await Bun.sleep(0);
        expect(complete).toHaveLength(2);
        expect(speed[1]).toMatchObject({ bluetooth: true, partial: false });

        const fast = await run('/c', () => Promise.resolve(false));
        expect(fast[0]).toMatchObject({ bluetooth: false, partial: false });
        for (const getAvailability of [undefined, () => Promise.reject(new Error('denied'))]) {
            const events = await run('/c', getAvailability);
            expect(events[0]).toMatchObject({ partial: false });
            expect(events[0]).not.toHaveProperty('bluetooth');
        }
    });

    test('a blank page has no text or title but still forwards', async () => {
        const { get } = setup({ s: TRACKED, b: { ...TRACKED, blank: true } });
        const shown = await get('/s').text();
        expect(shown).toContain('<title>');
        expect(shown).toContain('Redirecting to');
        const blank = await get('/b').text();
        expect(blank).not.toContain('<title>');
        expect(blank).not.toContain('Redirecting to');
        expect(blank).toContain('content="light dark"');
        expect(blank).toContain('http-equiv="refresh"');
        expect(blank).toContain('<script>var D=');
    });

    test('bots and HEAD still get the plain redirect', () => {
        const { get, recorded } = setup({ t: TRACKED });
        expect(get('/t', { headers: { 'user-agent': 'Slackbot' } }).status).toBe(302);
        expect(recorded[0]?.token).toBeNull();
        expect(get('/t', { method: 'HEAD' }).status).toBe(302);
    });

    test('signals POST is queued by token', async () => {
        const { post, signals } = setup({});
        const body = JSON.stringify({ t: 'abc-123', battery: 50 });
        expect(await post('/_/signals', body)).toBe(204);
        expect(signals).toEqual([{ token: 'abc-123', body, ts: 1_000_000 }]);
        expect(await post('/_/signals', '{}')).toBe(204);
        expect(signals).toHaveLength(1);
    });
});

describe('site tracking', () => {
    const page = 'https://blog.example/posts/hello?utm_source=nl&ref=ig';
    const script = (
        q = `u=${encodeURIComponent(page)}&r=${encodeURIComponent('https://news.example/x')}`
    ) => `/_/t/site1.js?${q}`;

    test('the script tag records a view of the page and serves the probes with a token', async () => {
        const { get, recorded } = setup({ site1: SITE });
        const res = get(script(), { headers: { 'user-agent': 'Mozilla/5.0' } });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('javascript');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
        expect(recorded).toHaveLength(1);
        const view = recorded[0];
        expect(view?.linkId).toBe(11);
        expect(view?.page).toBe('/posts/hello');
        expect(view?.url).toBe(page);
        expect(view?.query).toBe('utm_source=nl&ref=ig');
        expect(view?.referrer).toBe('https://news.example/x');
        expect(view?.qr).toBe(false);
        expect(view?.token).toBeString();
        const js = await res.text();
        expect(js).toContain(JSON.stringify(view?.token));
        // Never leaves the page, and keeps no eval (site CSPs may forbid it).
        expect(js).toContain('D=null');
        expect(js).not.toContain('(0,eval)');
        // Runs as a script: it parses.
        expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(js)).not.toThrow();
    });

    test('the fragment and secret-looking query parameters are not kept', () => {
        const { get, recorded } = setup({ site1: SITE });
        const u =
            'https://blog.example/reset?token=abc&utm_source=nl&reset_code=9&ref=ig#access_token=x';
        get(`/_/t/site1.js?u=${encodeURIComponent(u)}`);
        expect(recorded[0]?.query).toBe('utm_source=nl&ref=ig');
        expect(recorded[0]?.url).toBe('https://blog.example/reset?utm_source=nl&ref=ig');
        expect(recorded[0]?.page).toBe('/reset');
    });

    test('the script reports to the host it was loaded from', async () => {
        const { handle, get } = setup({ site1: SITE });
        expect(await get(script()).text()).toContain('P="https://s.example/_/signals"');
        const own = handle(new Request('http://t.blog.example/_/t/site1.js')) as Response;
        // The protocol stays the short domain's: a proxy in front terminates TLS.
        expect(await own.text()).toContain('P="https://t.blog.example/_/signals"');
    });

    test('reports keep a path in front of the short domain, but not on other hosts', async () => {
        const handle = createRedirectHandler({
            cache: new LinkCache(),
            lookup: slug => (slug === 'site1' ? SITE : { ...LINK, track: true }),
            clicks: { push: () => true, pushSignals: () => {}, pushEvents: () => true },
            signalsUrl: 'https://s.example/go/_/signals'
        });
        const body = async (url: string) => {
            const res = await handle(new Request(url));
            return res.text();
        };
        const own = await body('http://s.example/_/t/site1.js');
        expect(own).toContain('P="https://s.example/go/_/signals"');
        expect(own).toContain('"https://s.example/go/_/events"');
        expect(await body('http://t.blog.example/_/t/site1.js')).toContain(
            'P="https://t.blog.example/_/signals"'
        );
        expect(await body('http://s.example/tracked')).toContain('P="/go/_/signals"');
    });

    test('a script tag without the loader falls back to the Referer header', () => {
        const { get, recorded } = setup({ site1: SITE });
        get('/_/t/site1.js', { headers: { referer: 'https://blog.example/about' } });
        expect(recorded[0]?.page).toBe('/about');
    });

    test('referrers from Android apps are kept', () => {
        const { get, recorded } = setup({ site1: SITE });
        get(
            `/_/t/site1.js?u=${encodeURIComponent(page)}&r=${encodeURIComponent('android-app://com.slack/')}`
        );
        expect(recorded[0]?.referrer).toBe('android-app://com.slack/');
    });

    test('secret-looking parameters are dropped from the referrer too', () => {
        const { get, recorded } = setup({ site1: SITE });
        const r = 'https://auth.example/cb?code=1&utm_source=x#t=2';
        get(`/_/t/site1.js?u=${encodeURIComponent(page)}&r=${encodeURIComponent(r)}`);
        expect(recorded[0]?.referrer).toBe('https://auth.example/cb?utm_source=x');
    });

    test.each([
        'token',
        'access_token',
        'accessToken',
        'idToken',
        'resetToken',
        'apiKey',
        'apikey',
        'api_key',
        'sessionId',
        'sessionid',
        'PHPSESSID',
        'jsessionid',
        'passwd',
        'userEmail',
        'user[email]',
        'user[password]',
        'X-Amz-Signature',
        'CSRFToken',
        'XSRFToken',
        'APIToken',
        'IDToken',
        'SSOCode',
        'OTPCode',
        'PHPSessID',
        '_csrf',
        'xsrf_token',
        'xsrf'
    ])('%s looks like a secret', name => {
        expect(isSecretParam(name)).toBe(true);
    });

    test.each(['ref', 'utm_source', 'page', 'q', 'lang', 'keyword', 'monkey', 'gclid'])(
        '%s is kept',
        name => {
            expect(isSecretParam(name)).toBe(false);
        }
    );

    test('a visitor who leaves before the probes start still reports', async () => {
        const { get } = setup({ site1: SITE });
        const js = await get(script()).text();
        expect(js).toContain("addEventListener('pagehide',early)");
        expect(js).toContain('partial:true');
    });

    test('the tracker waits for the page to load before probing', async () => {
        const { get } = setup({ site1: SITE });
        const js = await get(script()).text();
        expect(js).toContain("addEventListener('load',r");
        expect(js).toContain('requestIdleCallback');
    });

    test('moving between pages of the site is not a referral', () => {
        const { get, recorded } = setup({ site1: SITE });
        get(
            script(`u=${encodeURIComponent(page)}&r=${encodeURIComponent('https://blog.example/')}`)
        );
        expect(recorded[0]?.referrer).toBe('');
    });

    test('bots are recorded without a token and get an empty script', async () => {
        const { get, recorded } = setup({ site1: SITE });
        const res = get(script(), { headers: { 'user-agent': 'Googlebot' } });
        expect(await res.text()).toBe('');
        expect(recorded[0]?.token).toBeNull();
    });

    test('the pixel records a view and returns a GIF; its Referer is the mail app, not a page', () => {
        const { get, recorded } = setup({ site1: SITE });
        const res = get('/_/p/site1.gif', { headers: { referer: 'https://webmail.example/' } });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/gif');
        expect(recorded).toHaveLength(1);
        expect(recorded[0]?.page).toBe('');
        expect(recorded[0]?.referrer).toBe('');
        expect(recorded[0]?.token).toBeNull();
    });

    test('each view says whether the script tag, an email or the noscript image recorded it, or null for an unmarked image', () => {
        const { get, recorded } = setup({ site1: SITE });
        get(script());
        get('/_/p/site1.gif');
        get('/_/p/site1.gif?v=e');
        get('/_/p/site1.gif?v=n');
        get('/_/p.gif?id=site1&v=n');
        get('/_/p/site1.gif?v=x');
        expect(recorded.map(c => c.via)).toEqual([
            'script',
            null,
            'email',
            'noscript',
            'noscript',
            null
        ]);
    });

    test("the dashboard's email and noscript snippets record as such", () => {
        const { get, recorded } = setup({ site1: SITE });
        for (const snippet of [emailPixelSnippet, noscriptSnippet]) {
            const src = /src="([^"]+)"/.exec(snippet('https://s.example', 'site1'))?.[1] ?? '';
            get(src.slice('https://s.example'.length));
        }
        expect(recorded.map(c => c.via)).toEqual(['email', 'noscript']);
    });

    test('a pixel with no page records no path and no URL to take UTM tags from', () => {
        const { get, recorded } = setup({
            site1: { ...SITE, url: 'https://blog.example/?utm_campaign=launch' }
        });
        get('/_/p/site1.gif');
        expect(recorded[0]?.page).toBe('');
        expect(recorded[0]?.url).toBe('');
    });

    test('a site has no redirect, and short links have no script or pixel', () => {
        const { get, recorded } = setup({ site1: SITE, abc: LINK });
        expect(get('/site1').status).toBe(404);
        expect(get('/_/t/abc.js').status).toBe(404);
        expect(get('/_/p/abc.gif').status).toBe(404);
        expect(get('/_/t/nope.js').status).toBe(404);
        expect(get('/_/t/site1.css').status).toBe(404);
        expect(get('/_/x/site1.js').status).toBe(404);
        expect(recorded).toHaveLength(0);
    });

    test('HEAD is not a view', () => {
        const { get, recorded } = setup({ site1: SITE });
        expect(get(script(), { method: 'HEAD' }).status).toBe(200);
        expect(get('/_/p/site1.gif', { method: 'HEAD' }).status).toBe(200);
        expect(recorded).toHaveLength(0);
    });

    test('the id can be in the query instead of the path', async () => {
        const { get, recorded } = setup({ site1: SITE, abc: LINK });
        const res = get(`/_/t.js?id=site1&u=${encodeURIComponent(page)}`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain('D=null');
        expect(recorded[0]).toMatchObject({ linkId: 11, page: '/posts/hello' });

        const gifRes = get(`/_/p.gif?id=SITE1&u=${encodeURIComponent('https://blog.example/a')}`);
        expect(gifRes.headers.get('content-type')).toBe('image/gif');
        expect(recorded[1]).toMatchObject({ linkId: 11, page: '/a' });

        // Same rules as the path form.
        expect(get('/_/t.js').status).toBe(404);
        expect(get('/_/t.js?id=abc').status).toBe(404);
        expect(get('/_/p.gif?id=nope').status).toBe(404);
        expect(recorded).toHaveLength(2);
    });

    test('the pixel is off unless the site turns it on', () => {
        const { get, recorded } = setup({ site1: { ...SITE, emailImage: false } });
        // Still an image, so emails already sent don't show a broken one.
        const res = get('/_/p/site1.gif');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/gif');
        expect(recorded).toHaveLength(0);
        // The script tag still works.
        expect(get(script()).status).toBe(200);
        expect(recorded).toHaveLength(1);
    });

    test('an expired site records nothing', () => {
        const { get, recorded } = setup({ site1: { ...SITE, expiresAt: 1 } });
        expect(get(script()).status).toBe(404);
        expect(recorded).toHaveLength(0);
    });
});

describe('LinkCache', () => {
    test('evicts the least recently used entry', () => {
        const cache = new LinkCache(2);
        cache.set('a', LINK, 0);
        cache.set('b', LINK, 0);
        cache.get('a', 0);
        cache.set('c', LINK, 0);
        expect(cache.get('a', 0)).toBe(LINK);
        expect(cache.get('b', 0)).toBeUndefined();
        expect(cache.size).toBe(2);
    });

    test('misses expire after a minute', () => {
        const cache = new LinkCache();
        cache.set('x', null, 0);
        expect(cache.get('x', 59_999)).toBeNull();
        expect(cache.get('x', 60_000)).toBeUndefined();
    });

    test('invalidate forgets hits and misses', () => {
        const cache = new LinkCache();
        cache.set('a', LINK, 0);
        cache.set('b', null, 0);
        cache.invalidate('a');
        cache.invalidate('b');
        expect(cache.get('a', 0)).toBeUndefined();
        expect(cache.get('b', 0)).toBeUndefined();
    });
});
