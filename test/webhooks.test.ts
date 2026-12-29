import { describe, expect, test } from 'bun:test';

import { SIGNALS_WINDOW_MS } from '../src/analytics/classify.ts';
import { ClickBuffer, EXPIRE_INTERVAL_MS } from '../src/analytics/clicks.ts';
import { LinkRepo } from '../src/dashboard/links.ts';
import { openDatabase } from '../src/db/client.ts';
import { isDiscordWebhookUrl, maskDiscordUrl } from '../src/shared/discord.ts';
import type { SiteEvent } from '../src/shared/events.ts';
import {
    DEFAULT_WEBHOOK_FILTER,
    type LinkKind,
    type PixelVia,
    type RawClick
} from '../src/shared/types.ts';
import {
    AUTO_DISABLE_AFTER_MS,
    KEEP_FINISHED_MS,
    PAUSE_AFTER_ERROR_MS,
    RETRY_DELAYS_MS,
    STANDARD_BATCH,
    WebhookDeliverer,
    type WebhookFetch
} from '../src/webhooks/deliverer.ts';
import {
    activityMessage,
    clickEmbed,
    DISCORD_INTERVAL_MS,
    type DiscordMessage,
    discordWaitMs
} from '../src/webhooks/discord.ts';
import { EndpointRepo } from '../src/webhooks/endpoints.ts';
import {
    MAX_NEW_PER_SITE,
    MAX_PER_VIEW,
    SETTLE_DELAY_MS,
    SIGNALS_DELAY_MS,
    WebhookOutbox
} from '../src/webhooks/outbox.ts';
import {
    createClickReader,
    EXPIRY_SLACK_MS,
    type LinkClickedEvent,
    linkClickedEvent,
    LOOKUP_RECHECK_MS,
    LOOKUP_WAIT_MS,
    osVersionOf,
    REPORT_RECHECK_MS,
    type SiteEventEvent
} from '../src/webhooks/payload.ts';
import { generateSecret, parseSecret, sign, signedHeaders } from '../src/webhooks/sign.ts';
import type { ResolveHost } from '../src/webhooks/url.ts';

const SHORT = 'https://s.example';
const DASH = 'https://dash.example';

function setup() {
    const db = openDatabase(':memory:');
    const links = new LinkRepo(db, { invalidate() {} });
    const insertClick = (linkId: number, extra: Record<string, string | number | null> = {}) => {
        const row: Record<string, string | number | null> = {
            link_id: linkId,
            ts: Date.UTC(2026, 9, 17, 12),
            country: 'CA',
            region: 'Ontario',
            city: 'Toronto',
            source: 'X',
            referrer_host: 't.co',
            device: 'mobile',
            browser: 'Safari',
            os: 'iOS',
            ip: '203.0.113.5',
            user_agent: 'Mozilla/5.0',
            visitor_hash: 'abc',
            ...extra
        };
        const columns = Object.keys(row);
        return db
            .query<{ id: number }, (string | number | null)[]>(
                `INSERT INTO clicks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`
            )
            .get(...Object.values(row))?.id as number;
    };
    return { db, links, insertClick, read: createClickReader(db) };
}

describe('signing', () => {
    test('matches the Standard Webhooks test vector', () => {
        const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
        expect(
            sign(secret, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1_614_265_330, '{"test": 2432232314}')
        ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
    });

    test('generated secrets parse; malformed ones throw', () => {
        const secret = generateSecret();
        expect(secret).toStartWith('whsec_');
        expect(parseSecret(secret)).toHaveLength(32);
        expect(() => parseSecret('nope')).toThrow();
        expect(() => parseSecret('whsec_')).toThrow();
        expect(() => parseSecret('whsec_c2hvcnQ=')).toThrow(/24 to 64 bytes/);
    });

    test('signed headers carry id, timestamp and signature', () => {
        const secret = generateSecret();
        const headers = signedHeaders(secret, 'evt_1', 1000, '{}');
        expect(headers).toEqual({
            'Content-Type': 'application/json',
            'webhook-id': 'evt_1',
            'webhook-timestamp': '1000',
            'webhook-signature': sign(secret, 'evt_1', 1000, '{}')
        });
    });
});

describe('payload', () => {
    test("a pixel view's event says what recorded it", () => {
        const { links, insertClick, read } = setup();
        const pixel = links.create({ kind: 'pixel', title: 'Blog', slug: 'blog' });
        const click = read(insertClick(pixel.id, { via: 'email' }));
        if (!click?.slug || click.url === null) throw new Error('click not found');
        const event = linkClickedEvent(
            { ...click, slug: click.slug, url: click.url },
            { shortOrigin: SHORT, includeIp: false, now: 0 }
        );
        expect(event.data.click.via).toBe('email');
    });

    test('link.clicked carries the link, click and flags, without IP by default', () => {
        const { links, insertClick, read } = setup();
        const link = links.create({ url: 'https://example.com', slug: 'GitHub', tags: ['dev'] });
        const id = insertClick(link.id, { utm_campaign: 'oct', vpn: 'Tor', via_qr: 1 });
        const click = read(id);
        if (!click?.slug || click.url === null) throw new Error('click not found');
        const event = linkClickedEvent(
            { ...click, slug: click.slug, url: click.url },
            { shortOrigin: SHORT, includeIp: false, now: 0 }
        );
        expect(event).toEqual({
            type: 'link.clicked',
            timestamp: '1970-01-01T00:00:00.000Z',
            data: {
                link: {
                    id: link.id,
                    kind: 'link',
                    slug: 'GitHub',
                    shortUrl: 'https://s.example/GitHub',
                    url: 'https://example.com',
                    title: null,
                    tags: ['dev']
                },
                click: {
                    id,
                    ts: '2026-10-17T12:00:00.000Z',
                    country: 'CA',
                    region: 'Ontario',
                    city: 'Toronto',
                    source: 'X',
                    referrerHost: 't.co',
                    page: null,
                    via: null,
                    qr: true,
                    device: 'mobile',
                    browser: 'Safari',
                    os: 'iOS',
                    osVersion: null,
                    language: null,
                    utm: { source: null, medium: null, campaign: 'oct', term: null, content: null },
                    visitor: 'abc',
                    flags: {
                        bot: null,
                        datacenter: false,
                        vpn: 'Tor',
                        scraper: null,
                        abuseScore: null
                    }
                }
            }
        });
        const withIp = linkClickedEvent(
            { ...click, slug: click.slug, url: click.url },
            { shortOrigin: SHORT, includeIp: true, now: 0 }
        );
        expect(withIp.data.click).toMatchObject({ ip: '203.0.113.5', userAgent: 'Mozilla/5.0' });
    });

    test('a click whose link was deleted reads back with null link fields', () => {
        const { db, links, insertClick, read } = setup();
        const link = links.create({ url: 'https://example.com', slug: 'gone' });
        const id = insertClick(link.id);
        db.query('DELETE FROM links WHERE id = ?').run(link.id);
        expect(read(id)).toMatchObject({ slug: null, url: null, tags: [] });
        expect(read(999_999)).toBeNull();
    });
});

/** The OS version for a click with this OS, UA version and reported platform. */
const v = (os: string | null, osVersion: string | null, platform: string | null) =>
    osVersionOf({ os, os_version: osVersion, platform });

describe('OS version', () => {
    test('the browser-reported platform wins over the user agent', () => {
        expect(v('Windows', null, 'Windows 11')).toBe('11');
        expect(v('Windows', null, 'Windows 10')).toBe('10');
        expect(v('macOS', null, 'macOS 15.1.0')).toBe('15.1.0');
        expect(v('iOS', '18.6', null)).toBe('18.6');
        expect(v('Windows', null, null)).toBeNull();
        // A platform for some other OS is ignored.
        expect(v('Linux', null, 'Windows 11')).toBeNull();
    });
});

const SAFARI =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';

function raw(linkId: number, extra: Partial<RawClick> = {}): RawClick {
    return {
        linkId,
        ts: Date.now(),
        url: 'https://example.com',
        ip: '203.0.113.5',
        ua: SAFARI,
        referrer: '',
        country: 'CA',
        region: 'Ontario',
        city: 'Toronto',
        continent: '',
        regionCode: '',
        postalCode: '',
        metroCode: '',
        ray: '',
        asn: '',
        asOrg: '',
        qr: false,
        query: '',
        language: 'en-CA',
        timezone: 'America/Toronto',
        latitude: '',
        longitude: '',
        token: null,
        ...extra
    };
}

interface EndpointFields {
    kind?: 'standard' | 'discord';
    url?: string;
    secret?: string | null;
    /** Defaults to true unless tags or links are given. */
    allLinks?: boolean;
    links?: number[];
    tags?: string[];
    includeIp?: boolean;
    enabled?: boolean;
    /** Send clicks; defaults to true. */
    clicks?: boolean;
    /** Names of the site events to send. */
    siteEvents?: string[];
    /** Defaults to DEFAULT_WEBHOOK_FILTER; null sends every click. */
    filter?: string | null;
}

interface EventRow {
    id: number;
    endpoint_id: number;
    click_id: number | null;
    event_id: string;
    status: string;
    due_at: number;
    attempts: number;
    last_status: number | null;
    last_error: string | null;
    created_at: number;
}

type Reply = number | Error | Response | (() => Promise<Response>);

/** A database with links, the outbox and a deliverer on a fake clock and a fake fetch. */
function pipeline(
    opts: {
        allowPrivate?: boolean;
        resolve?: ResolveHost;
        maxPending?: number;
        lookupPending?: (ip: string) => boolean;
    } = {}
) {
    const { db, links } = setup();
    const clock = { now: 1_000_000 };
    const requests: {
        url: string;
        headers: Record<string, string>;
        body: string;
        tls?: { serverName?: string };
    }[] = [];
    const replies: Reply[] = [];
    const outbox = new WebhookOutbox(db);
    let disabled = 0;
    const fakeFetch: WebhookFetch = (url, init) => {
        requests.push({
            url,
            headers: init.headers as Record<string, string>,
            body: init.body as string,
            tls: (init as { tls?: { serverName?: string } }).tls
        });
        const reply = replies.shift() ?? 200;
        if (typeof reply === 'function') return reply();
        if (reply instanceof Error) return Promise.reject(reply);
        return Promise.resolve(
            reply instanceof Response ? reply : new Response('ok', { status: reply })
        );
    };
    const deliverer = new WebhookDeliverer(db, {
        shortOrigin: SHORT,
        dashOrigin: DASH,
        abuseMinScore: 25,
        allowPrivate: opts.allowPrivate ?? true,
        resolve: opts.resolve,
        maxPending: opts.maxPending,
        lookupPending: opts.lookupPending,
        now: () => clock.now,
        onDisable: () => {
            disabled++;
            outbox.refresh();
        },
        fetch: fakeFetch
    });
    const buffer = new ClickBuffer(db, {
        shortHost: 's.example',
        salt: 'test-salt-test-salt',
        webhooks: outbox
    });
    const addEndpoint = (fields: EndpointFields = {}) => {
        const id = db
            .query<{ id: number }, (string | number | null)[]>(
                `INSERT INTO webhook_endpoints (kind, url, secret, all_links, tags, include_ip, enabled, clicks, site_events, filter, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0) RETURNING id`
            )
            .get(
                fields.kind ?? 'standard',
                fields.url ?? 'https://hooks.example/in',
                fields.secret === undefined ? generateSecret() : fields.secret,
                (fields.allLinks ?? (!fields.tags?.length && !fields.links?.length)) ? 1 : 0,
                JSON.stringify(fields.tags ?? []),
                fields.includeIp ? 1 : 0,
                fields.enabled === false ? 0 : 1,
                fields.clicks === false ? 0 : 1,
                JSON.stringify(fields.siteEvents ?? []),
                fields.filter === undefined ? DEFAULT_WEBHOOK_FILTER : fields.filter
            )?.id as number;
        for (const linkId of fields.links ?? []) {
            db.query('INSERT INTO webhook_endpoint_links (endpoint_id, link_id) VALUES (?, ?)').run(
                id,
                linkId
            );
        }
        outbox.refresh();
        return id;
    };
    const events = () => db.query<EventRow, []>('SELECT * FROM webhook_events ORDER BY id').all();
    const endpoint = (id: number) =>
        db
            .query<
                { enabled: number; disabled_reason: string | null; failing_since: number | null },
                [number]
            >('SELECT enabled, disabled_reason, failing_since FROM webhook_endpoints WHERE id = ?')
            .get(id);
    /** Records clicks and flushes them, as the redirect server would. */
    const click = (...clicks: RawClick[]) => {
        for (const c of clicks) buffer.push(c);
        buffer.flush();
    };
    return {
        db,
        links,
        clock,
        requests,
        replies,
        outbox,
        deliverer,
        buffer,
        fakeFetch,
        addEndpoint,
        events,
        endpoint,
        click,
        disabled: () => disabled
    };
}

describe('outbox', () => {
    test('nothing is queued without an enabled endpoint', () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.click(raw(link.id));
        p.addEndpoint({ enabled: false });
        p.click(raw(link.id));
        expect(p.outbox.active).toBe(false);
        expect(p.events()).toEqual([]);
    });

    test('a click still buffered when its link is deleted is dropped', () => {
        const p = pipeline();
        p.addEndpoint();
        const kept = p.links.create({ url: 'https://example.org' });
        const gone = p.links.create({ url: 'https://example.com' });
        for (const c of [raw(gone.id), raw(kept.id)]) p.buffer.push(c);
        p.links.delete(gone.id);

        expect(p.buffer.flush()).toBe(1);
        const orphans = p.db
            .query<{ n: number }, []>(
                'SELECT COUNT(*) AS n FROM clicks WHERE link_id NOT IN (SELECT id FROM links)'
            )
            .get();
        expect(orphans?.n).toBe(0);
        expect(p.events()).toHaveLength(1);
    });

    test('one event per endpoint per click, tags filtered', () => {
        const p = pipeline();
        const tagged = p.links.create({ url: 'https://example.com', tags: ['dev'] });
        const plain = p.links.create({ url: 'https://example.org' });
        const all = p.addEndpoint();
        const dev = p.addEndpoint({ tags: ['dev', 'docs'] });
        const everything = p.addEndpoint({ filter: null });

        p.click(raw(tagged.id), raw(plain.id), raw(plain.id, { ua: 'Googlebot/2.1' }));
        const count = (id: number) => p.events().filter(e => e.endpoint_id === id).length;
        // The default filter leaves out bots, so they aren't queued for it.
        expect(count(all)).toBe(2);
        expect(count(dev)).toBe(1);
        expect(count(everything)).toBe(3);
        expect(new Set(p.events().map(e => e.event_id)).size).toBe(6);
        expect(p.events().every(e => /^evt_[\da-f]{24}$/.test(e.event_id))).toBe(true);
    });

    test('an endpoint can be for chosen links, tags, both, or nothing yet', () => {
        const p = pipeline();
        const a = p.links.create({ url: 'https://a.example' });
        const b = p.links.create({ url: 'https://b.example', tags: ['promo'] });
        const c = p.links.create({ url: 'https://c.example' });
        const onlyA = p.addEndpoint({ links: [a.id] });
        const aOrPromo = p.addEndpoint({ links: [a.id], tags: ['promo'] });
        const none = p.addEndpoint({ allLinks: false });

        p.click(raw(a.id), raw(b.id), raw(c.id));
        const linksFor = (id: number) =>
            p
                .events()
                .filter(e => e.endpoint_id === id)
                .map(
                    e =>
                        p.db
                            .query<{ link_id: number }, [number]>(
                                'SELECT link_id FROM clicks WHERE id = ?'
                            )
                            .get(e.click_id ?? 0)?.link_id
                );
        expect(linksFor(onlyA)).toEqual([a.id]);
        expect(linksFor(aOrPromo)).toEqual([a.id, b.id]);
        expect(linksFor(none)).toEqual([]);

        // Deleting a link drops it from the endpoints it was chosen for.
        p.links.delete(a.id);
        expect(p.db.query('SELECT COUNT(*) AS n FROM webhook_endpoint_links').get()).toEqual({
            n: 0
        });
    });

    test('bots are dropped only where the filter always leaves them out', () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const region = p.addEndpoint({ filter: 'region:ontario' });
        const chained = p.addEndpoint({ filter: `${DEFAULT_WEBHOOK_FILTER} && region:ontario` });
        const either = p.addEndpoint({ filter: '-is:bot || region:ontario' });
        const both = p.addEndpoint({
            filter: '(-is:bot region:ontario) || (-is:bot region:quebec)'
        });
        p.click(raw(link.id, { ua: 'Googlebot/2.1' }));
        const queued = new Set(p.events().map(e => e.endpoint_id));
        expect(queued.has(region)).toBe(true);
        expect(queued.has(chained)).toBe(false);
        expect(queued.has(either)).toBe(true);
        expect(queued.has(both)).toBe(false);
    });

    test('endpoints with a filter wait for late verdicts; others are due at once', () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const settled = p.addEndpoint();
        const quick = p.addEndpoint({ filter: null });
        const before = Date.now();
        p.click(raw(link.id));
        const due = (id: number) => p.events().find(e => e.endpoint_id === id)?.due_at ?? 0;
        expect(due(settled)).toBeGreaterThanOrEqual(before + SETTLE_DELAY_MS);
        expect(due(quick)).toBeLessThan(before + SETTLE_DELAY_MS);
    });
});

describe('delivery', () => {
    test('a due event is sent once, signed, and marked delivered', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', slug: 'gh' });
        const secret = generateSecret();
        p.addEndpoint({ secret, filter: '-is:bot' });
        p.click(raw(link.id));
        const [queued] = p.events();
        if (!queued) throw new Error('nothing queued');

        p.clock.now = queued.due_at - 1;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);

        p.clock.now = queued.due_at;
        await p.deliverer.tick();
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        const [req] = p.requests;
        if (!req) throw new Error('no request');
        expect(req.url).toBe('https://hooks.example/in');
        expect(req.headers['webhook-id']).toBe(queued.event_id);
        const ts = Number(req.headers['webhook-timestamp']);
        expect(ts).toBe(Math.floor(queued.due_at / 1000));
        expect(req.headers['webhook-signature']).toBe(sign(secret, queued.event_id, ts, req.body));
        const body = JSON.parse(req.body) as LinkClickedEvent;
        expect(body.type).toBe('link.clicked');
        expect(body.data.link).toMatchObject({ slug: 'gh', shortUrl: 'https://s.example/gh' });
        expect(body.data.click).toMatchObject({ country: 'CA', browser: 'Safari', os: 'iOS' });
        expect(body.data.click).not.toHaveProperty('ip');
        expect(p.events()[0]).toMatchObject({ status: 'delivered', attempts: 1, last_status: 200 });
    });

    test('a database error is logged and retried, never thrown from the timer', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        const [queued] = p.events();
        if (!queued) throw new Error('nothing queued');
        p.clock.now = queued.due_at;
        // Every write to the outbox fails, as it would on a full disk.
        p.db.run(
            "CREATE TRIGGER full BEFORE UPDATE ON webhook_events BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END"
        );
        const logged: unknown[] = [];
        const error = console.error;
        console.error = (...args: unknown[]) => logged.push(args);
        try {
            expect(await p.deliverer.tick()).toBeUndefined();
        } finally {
            console.error = error;
        }
        expect(logged).toHaveLength(1);
        expect(p.events()[0]).toMatchObject({ status: 'pending', attempts: 0 });
        expect(p.requests).toHaveLength(1);

        // It waits before trying again, rather than resending the event every tick.
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);

        // Once writes work again, the event goes out.
        p.db.run('DROP TRIGGER full');
        p.clock.now += PAUSE_AFTER_ERROR_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'delivered' });
    });

    test('only Discord endpoints with IP sharing enabled get the ISP in embeds', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const discord = 'https://discord.com/api/webhooks';
        for (const includeIp of [true, false]) {
            p.addEndpoint({
                kind: 'discord',
                url: `${discord}/${includeIp ? 1 : 2}/x`,
                secret: null,
                filter: null,
                includeIp
            });
        }
        p.click(raw(link.id));
        p.db.run("UPDATE clicks SET isp = 'A_B Telecom'");
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();

        const fields = (id: number) =>
            embedsOf(p.requests.find(r => r.url === `${discord}/${id}/x`)?.body)[0]?.fields;
        expect(fields(1)?.find(f => f.name === 'ISP')?.value).toBe(String.raw`A\_B Telecom`);
        expect(fields(2)?.some(f => f.name === 'ISP' || f.name === 'IP')).toBe(false);
    });

    test('tracked clicks wait for the device page, so Windows 11 is reported', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', trackDevice: true });
        p.addEndpoint({ filter: null });
        const discord = p.addEndpoint({
            kind: 'discord',
            url: 'https://discord.com/api/webhooks/1/x',
            secret: null,
            filter: null
        });
        const before = Date.now();
        p.click(
            raw(link.id, {
                token: 'tok-1',
                ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
            })
        );
        expect(p.events().every(e => e.due_at >= before + SIGNALS_DELAY_MS)).toBe(true);

        p.buffer.pushSignals('tok-1', JSON.stringify({ platform: 'Windows 11' }), Date.now());
        p.buffer.flush();
        p.clock.now = Date.now() + SIGNALS_DELAY_MS;
        await p.deliverer.tick();

        const standard = p.requests.find(r => r.url === 'https://hooks.example/in');
        const body = JSON.parse(standard?.body ?? '{}') as LinkClickedEvent;
        expect(body.data.click).toMatchObject({ os: 'Windows', osVersion: '11' });
        const embed = embedsOf(p.requests.find(r => r.url.includes('discord'))?.body)[0];
        expect(embed?.fields?.find(f => f.name === 'Device')?.value).toContain('Windows 11');
        expect(p.events().find(e => e.endpoint_id === discord)?.status).toBe('delivered');
    });

    test('signed JSON includes IP, ISP and user agent when IP sharing is enabled', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null, includeIp: true });
        p.click(raw(link.id));
        p.db.run("UPDATE clicks SET isp = 'A_B Telecom'");
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        const body = JSON.parse(p.requests[0]?.body ?? '{}') as LinkClickedEvent;
        expect(body.data.click).toMatchObject({
            ip: '203.0.113.5',
            isp: 'A_B Telecom',
            userAgent: SAFARI
        });
    });

    test('verdicts that land after the click are applied at send time', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint();
        p.click(raw(link.id), raw(link.id, { ip: '198.51.100.7' }));
        p.db.query("UPDATE clicks SET is_datacenter = 1 WHERE ip = '198.51.100.7'").run();
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        expect(p.events().map(e => [e.status, e.last_error])).toEqual([
            ['delivered', null],
            ['skipped', 'Skipped: didn’t match the filter']
        ]);
    });

    test('the default filter leaves out what the dashboard hides, but not people on VPNs', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint();
        p.click(
            raw(link.id),
            raw(link.id, { ua: 'Googlebot/2.1' }),
            raw(link.id, { ip: '198.51.100.7' }),
            raw(link.id, { ip: '198.51.100.8' }),
            raw(link.id, { ip: '198.51.100.9' })
        );
        p.db.query("UPDATE clicks SET is_datacenter = 1 WHERE ip = '198.51.100.7'").run();
        p.db
            .query("UPDATE clicks SET is_datacenter = 1, vpn = 'M247' WHERE ip = '198.51.100.8'")
            .run();
        p.db.query("UPDATE clicks SET abuse_score = 25 WHERE ip = '198.51.100.9'").run();
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        // The bot was never queued.
        expect(p.events().map(e => e.status)).toEqual([
            'delivered',
            'skipped',
            'delivered',
            'skipped'
        ]);
    });

    test('a filter added after a click was queued still waits for late verdicts', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const id = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.db
            .query("UPDATE webhook_endpoints SET filter = 'host:matching.example' WHERE id = ?")
            .run(id);
        const queued = p.events()[0]?.created_at ?? 0;
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            due_at: queued + SETTLE_DELAY_MS
        });

        p.db.query("UPDATE clicks SET hostname = 'matching.example'").run();
        p.clock.now = queued + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'delivered' });
    });

    test('only clicks matching the filter are sent, waiting for late verdicts', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: 'region:ontario -is:vpn' });
        p.click(
            raw(link.id),
            raw(link.id, { ip: '198.51.100.7' }),
            raw(link.id, { ip: '198.51.100.8' })
        );
        p.db.query("UPDATE clicks SET region = 'Ontario'").run();
        p.db.query("UPDATE clicks SET region = 'Quebec' WHERE ip = '198.51.100.7'").run();
        p.db.query("UPDATE clicks SET vpn = 'tor' WHERE ip = '198.51.100.8'").run();
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        expect(p.events().map(e => [e.status, e.last_error])).toEqual([
            ['delivered', null],
            ['skipped', 'Skipped: didn’t match the filter'],
            ['skipped', 'Skipped: didn’t match the filter']
        ]);
    });

    test.each(['standard', 'discord'] as const)(
        'clicks queued for links a %s endpoint no longer covers are skipped',
        async kind => {
            const p = pipeline();
            const [kept, removed, untagged] = [
                p.links.create({ url: 'https://a.example' }),
                p.links.create({ url: 'https://b.example' }),
                p.links.create({ url: 'https://c.example', tags: ['promo'] })
            ];
            p.addEndpoint({
                kind,
                ...(kind === 'discord' && { url: DISCORD_URL, secret: null }),
                links: [kept.id, removed.id],
                tags: ['promo'],
                filter: null
            });
            p.click(raw(removed.id), raw(untagged.id), raw(kept.id));
            p.db.run('DELETE FROM webhook_endpoint_links WHERE link_id = ?', [removed.id]);
            p.links.update(untagged.id, { tags: [] });
            p.clock.now = Date.now() + 1000;
            await p.deliverer.tick();
            const skipped = { status: 'skipped', last_error: 'No longer chosen for this webhook' };
            expect(p.events()).toMatchObject([skipped, skipped, { status: 'delivered' }]);
            expect(p.requests).toHaveLength(1);
        }
    );

    test('events for a deleted link are skipped', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.links.delete(link.id);
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({ status: 'skipped', last_error: 'Link was deleted' });
    });

    test("deleting a link leaves its delivered events' log as it was", async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        const before = p.events();
        p.links.delete(link.id);
        expect(p.events()).toEqual(before.map(e => ({ ...e, click_id: null })));
    });

    test("a deleted link's events never send a click that reused its id", async () => {
        const p = pipeline();
        const a = p.links.create({ url: 'https://a.example' });
        const b = p.links.create({ url: 'https://b.example' });
        p.addEndpoint({ filter: null, links: [a.id] });
        p.click(raw(a.id));
        p.links.delete(a.id);
        p.click(raw(b.id)); // gets the deleted click's id
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()).toMatchObject([{ click_id: null, status: 'skipped' }]);
    });

    test('failures retry with backoff, then give up', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        p.replies.push(500, new Error('connect ECONNREFUSED'));

        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            attempts: 1,
            last_status: 500,
            last_error: 'HTTP 500',
            due_at: p.clock.now + (RETRY_DELAYS_MS[0] ?? 0)
        });
        expect(p.endpoint(endpoint)?.failing_since).toBe(p.clock.now);

        p.clock.now += RETRY_DELAYS_MS[0] ?? 0;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({
            attempts: 2,
            last_status: null,
            last_error: 'connect ECONNREFUSED'
        });

        // Succeeds on the third try, which ends the failure streak.
        p.clock.now += RETRY_DELAYS_MS[1] ?? 0;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'delivered', attempts: 3 });
        expect(p.endpoint(endpoint)?.failing_since).toBeNull();

        // A second click that never gets through.
        p.click(raw(link.id));
        for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
            p.replies.push(503);
            p.clock.now += 43_200_000;
            await p.deliverer.tick();
        }
        expect(p.events()[1]).toMatchObject({
            status: 'failed',
            attempts: RETRY_DELAYS_MS.length + 1,
            last_status: 503
        });
    });

    test('an endpoint failing for 3 days is turned off and its queue skipped', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        p.db
            .query('UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?')
            .run(p.clock.now - AUTO_DISABLE_AFTER_MS, endpoint);
        // Both on their last try.
        p.db.query('UPDATE webhook_events SET attempts = ?').run(RETRY_DELAYS_MS.length);
        p.replies.push(500, 500);
        await p.deliverer.tick();
        expect(p.disabled()).toBe(1);
        expect(p.outbox.active).toBe(false);
        expect(p.endpoint(endpoint)).toMatchObject({
            enabled: 0,
            disabled_reason: 'Failing for 3 days'
        });
        expect(p.events().some(e => e.status === 'pending')).toBe(false);
        // Clicks after that queue nothing.
        p.click(raw(link.id));
        expect(p.events()).toHaveLength(2);
    });

    test('a new URL starts a fresh failure streak', async () => {
        const p = pipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        const since = p.clock.now - AUTO_DISABLE_AFTER_MS;
        p.db.query('UPDATE webhook_endpoints SET failing_since = ?').run(since);
        // On its last try.
        p.db.query('UPDATE webhook_events SET attempts = ?').run(RETRY_DELAYS_MS.length);
        await repo.update(endpoint, { url: repo.get(endpoint)?.url });
        expect(p.endpoint(endpoint)?.failing_since).toBe(since);
        await repo.update(endpoint, { url: 'https://hooks.example/new' });
        p.replies.push(500);
        await p.deliverer.tick();
        expect(p.events()[0]?.status).toBe('failed');
        expect(p.endpoint(endpoint)).toMatchObject({ enabled: 1, failing_since: p.clock.now });
    });

    test('an old failure streak doesn’t turn off an endpoint while an event has retries left', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        p.db
            .query('UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?')
            .run(p.clock.now - AUTO_DISABLE_AFTER_MS, endpoint);
        p.replies.push(500, 204);
        await p.deliverer.tick();
        expect(p.endpoint(endpoint)?.enabled).toBe(1);
        expect(p.events()[0]).toMatchObject({ status: 'pending', attempts: 1 });

        p.clock.now += RETRY_DELAYS_MS[0] ?? 0;
        await p.deliverer.tick();
        expect(p.events()[0]?.status).toBe('delivered');
        expect(p.endpoint(endpoint)).toMatchObject({ enabled: 1, failing_since: null });
    });

    test.each([
        ['tried', 1, 0],
        ['never tried', 0, 1]
    ])(
        'a failure after an event that was %s is dropped from a full queue, 3 days into a streak',
        async (_, attempts, enabled) => {
            const p = pipeline({ maxPending: 1 });
            const link = p.links.create({ url: 'https://example.com' });
            const endpoint = p.addEndpoint({ filter: null });
            p.click(raw(link.id), raw(link.id));
            p.db.query('UPDATE webhook_events SET attempts = ?').run(attempts);
            p.clock.now = Date.now() + 1;
            p.db
                .query('UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?')
                .run(p.clock.now - AUTO_DISABLE_AFTER_MS, endpoint);
            p.deliverer.maintain();
            p.deliverer.maintain(); // Nothing dropped this time.
            expect(p.endpoint(endpoint)?.enabled).toBe(1);
            p.replies.push(500);
            await p.deliverer.tick();
            expect(p.endpoint(endpoint)?.enabled).toBe(enabled);
        }
    );

    test.each([false, true])(
        'a queue-capped failure respects the endpoint reset (reset=%s)',
        async reset => {
            const p = pipeline();
            const link = p.links.create({ url: 'https://example.com' });
            const endpoint = p.addEndpoint({ filter: null });
            p.click(raw(link.id));
            const now = Date.now() + 1;
            p.db
                .query('UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?')
                .run(now - AUTO_DISABLE_AFTER_MS, endpoint);

            const started = Promise.withResolvers<void>();
            const response = Promise.withResolvers<Response>();
            const deliverer = new WebhookDeliverer(p.db, {
                shortOrigin: SHORT,
                dashOrigin: DASH,
                abuseMinScore: 25,
                allowPrivate: true,
                maxPending: 1,
                now: () => now,
                fetch: () => {
                    started.resolve();
                    return response.promise;
                }
            });
            const tick = deliverer.tick();
            await started.promise;
            p.click(raw(link.id));
            p.db.query('UPDATE webhook_events SET due_at = ? WHERE id = 2').run(now + 1);
            deliverer.maintain();
            const [dropped] = p.events();
            expect(dropped).toMatchObject({
                status: 'failed',
                last_error: 'Dropped: too many pending events'
            });
            if (reset) {
                const endpoints = new EndpointRepo(p.db, p.outbox, {
                    allowPrivate: true,
                    now: () => now
                });
                await endpoints.update(endpoint, { enabled: false });
                await endpoints.update(endpoint, { enabled: true });
            }
            response.resolve(new Response(null, { status: 503 }));
            await tick;

            expect(p.endpoint(endpoint)).toMatchObject(
                reset
                    ? { enabled: 1, failing_since: null }
                    : { enabled: 0, disabled_reason: 'Failing for 3 days' }
            );
            expect(p.events()[0]).toEqual(dropped);
            expect(p.events()[1]?.status).toBe('skipped');
        }
    );

    test('URLs on private networks are refused unless allowed', async () => {
        const p = pipeline({ allowPrivate: false, resolve: () => Promise.resolve(['10.0.0.8']) });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null, url: 'https://internal.example/hook' });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            last_error: 'internal.example points at a private network address'
        });
    });

    test('requests go to the address that was checked', async () => {
        const p = pipeline({
            allowPrivate: false,
            resolve: () => Promise.resolve(['93.184.215.14'])
        });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null, url: 'https://hooks.example:8443/in?x=1' });
        p.click(raw(link.id));
        p.clock.now = Date.now() + 1;
        await p.deliverer.tick();
        expect(p.requests[0]).toMatchObject({
            url: 'https://93.184.215.14:8443/in?x=1',
            headers: { Host: 'hooks.example:8443' },
            tls: { serverName: 'hooks.example' }
        });
        expect(p.events()[0]?.status).toBe('delivered');
    });

    test('a request that fails after its endpoint was turned off stays skipped', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id));
        const deliverer: WebhookDeliverer = new WebhookDeliverer(p.db, {
            shortOrigin: SHORT,
            dashOrigin: DASH,
            abuseMinScore: 25,
            allowPrivate: true,
            now: () => Date.now() + 1,
            fetch: () => {
                deliverer.disable(endpoint, 'Turned off');
                return Promise.resolve(new Response(null, { status: 500 }));
            }
        });
        await deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'skipped', attempts: 0 });
    });

    test('a success ends the failure streak', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        const endpoint = p.addEndpoint({ filter: null });
        p.click(raw(link.id), raw(link.id));
        const now = Date.now() + 1;
        p.db
            .query('UPDATE webhook_endpoints SET failing_since = ? WHERE id = ?')
            .run(now - AUTO_DISABLE_AFTER_MS, endpoint);
        const release: ((status: number) => void)[] = [];
        const deliverer = new WebhookDeliverer(p.db, {
            shortOrigin: SHORT,
            dashOrigin: DASH,
            abuseMinScore: 25,
            allowPrivate: true,
            now: () => now,
            fetch: () =>
                new Promise(resolve => {
                    release.push(status => resolve(new Response(null, { status })));
                })
        });
        const tick = deliverer.tick();
        await Bun.sleep(0);
        release[0]?.(204);
        await Bun.sleep(0);
        release[1]?.(500);
        await tick;
        expect(p.endpoint(endpoint)).toMatchObject({ enabled: 1, failing_since: now });
    });

    test('tracked clicks from hosting IPs wait for the no-JavaScript scraper verdict', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', trackDevice: true });
        p.addEndpoint({ filter: '-is:scraper' });
        p.click(raw(link.id, { token: 'tok-2' }));
        p.db.query('UPDATE clicks SET is_datacenter = 1').run();
        const ts = p.db.query<{ ts: number }, []>('SELECT ts FROM clicks').get()?.ts ?? 0;

        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        // Looked at again until the report comes, or the verdict is final.
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            attempts: 0,
            due_at: p.clock.now + REPORT_RECHECK_MS
        });

        // The page never reported back, so token expiry labels it a scraper.
        p.db.query("UPDATE clicks SET scraper = 'Skipped JavaScript on a hosting IP'").run();
        p.clock.now = ts + SIGNALS_WINDOW_MS + EXPIRE_INTERVAL_MS + EXPIRY_SLACK_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({
            status: 'skipped',
            last_error: 'Skipped: didn’t match the filter'
        });
    });

    test('VPN filters wait for the scraper verdict a hosting IP may still get', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', trackDevice: true });
        p.addEndpoint({ filter: 'is:vpn' });
        p.click(raw(link.id, { token: 'tok-3' }));
        p.db.query("UPDATE clicks SET is_datacenter = 1, vpn = 'VPN host: M247'").run();
        const ts = p.db.query<{ ts: number }, []>('SELECT ts FROM clicks').get()?.ts ?? 0;
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            due_at: p.clock.now + REPORT_RECHECK_MS
        });
        p.clock.now = ts + SIGNALS_WINDOW_MS + EXPIRE_INTERVAL_MS + EXPIRY_SLACK_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
    });

    test('scraper filters wait for a report that could still label the click', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', trackDevice: true });
        p.addEndpoint({ filter: '-is:scraper' });
        p.click(raw(link.id, { token: 'tok-5' }));
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);

        // The report says webdriver, so it's a scraper after all.
        p.db.query("UPDATE clicks SET js = 1, scraper = 'Automated browser (webdriver)'").run();
        p.clock.now += REPORT_RECHECK_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'skipped' });
    });

    test('clicks put off for a verdict do not hold up ones that can be sent', async () => {
        const p = pipeline();
        const tracked = p.links.create({ url: 'https://example.com', trackDevice: true });
        const plain = p.links.create({ url: 'https://example.org' });
        p.addEndpoint();
        // More than a batch of clicks waiting on device reports, then one ready to send.
        for (let i = 0; i < STANDARD_BATCH + 5; i++) {
            p.buffer.push(raw(tracked.id, { token: `tok-wait-${i}` }));
        }
        p.click(raw(plain.id));
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
    });

    test('a label given before the device report waits for the report', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com', trackDevice: true });
        p.addEndpoint({ filter: '-is:scraper' });
        p.click(raw(link.id, { token: 'tok-4' }));
        p.db.query("UPDATE clicks SET scraper = 'No Accept-Language header'").run();
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            due_at: p.clock.now + REPORT_RECHECK_MS
        });

        // The report comes back from a real browser, which clears the label.
        p.db.query('UPDATE clicks SET js = 1, scraper = NULL').run();
        p.clock.now += REPORT_RECHECK_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'delivered' });
    });

    test('clicks wait for a pending reputation lookup before the filter applies', async () => {
        const pending = new Set(['203.0.113.5']);
        const p = pipeline({ lookupPending: ip => pending.has(ip) });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: '-is:datacenter' });
        p.click(raw(link.id));

        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({
            status: 'pending',
            attempts: 0,
            due_at: p.clock.now + LOOKUP_RECHECK_MS
        });

        // The lookup lands: a hosting IP.
        pending.clear();
        p.db.query('UPDATE clicks SET is_datacenter = 1, abuse_score = 0').run();
        p.clock.now += LOOKUP_RECHECK_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]).toMatchObject({
            status: 'skipped',
            last_error: 'Skipped: didn’t match the filter'
        });
    });

    test('a lookup that never comes holds a click for LOOKUP_WAIT_MS at most', async () => {
        const p = pipeline({ lookupPending: () => true });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: '-is:abusive' });
        p.click(raw(link.id));
        const ts = p.db.query<{ ts: number }, []>('SELECT ts FROM clicks').get()?.ts ?? 0;

        p.clock.now = ts + LOOKUP_WAIT_MS - 1000;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'pending', due_at: ts + LOOKUP_WAIT_MS });

        p.clock.now = ts + LOOKUP_WAIT_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
    });

    test('ISP filters wait for the lookup, which sets the ISP', async () => {
        const pending = new Set(['203.0.113.5']);
        const p = pipeline({ lookupPending: ip => pending.has(ip) });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: 'isp:rogers' });
        p.click(raw(link.id));
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'pending', attempts: 0 });

        pending.clear();
        p.db.query("UPDATE clicks SET isp = 'Rogers Cable'").run();
        p.clock.now += LOOKUP_RECHECK_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'delivered' });
    });

    test('a saved filter the search no longer accepts sends nothing', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: 'colour:red' });
        p.click(raw(link.id));
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({
            status: 'skipped',
            last_error: 'Skipped: the filter is no longer valid'
        });
    });

    test('filters that read nothing the lookup decides do not wait for it', async () => {
        const p = pipeline({ lookupPending: () => true });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: '-is:bot' });
        p.click(raw(link.id));
        p.clock.now = Date.now() + SETTLE_DELAY_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
    });

    test('at most `concurrency` requests are in flight, one per endpoint', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        for (let i = 0; i < 3; i++) p.addEndpoint({ filter: null });
        p.click(...Array.from({ length: 5 }, () => raw(link.id)));
        const release: (() => void)[] = [];
        let answer = false;
        const deliverer = new WebhookDeliverer(p.db, {
            shortOrigin: SHORT,
            dashOrigin: DASH,
            abuseMinScore: 25,
            allowPrivate: true,
            concurrency: 2,
            now: () => Date.now() + 1,
            fetch: () =>
                answer
                    ? Promise.resolve(new Response(null, { status: 204 }))
                    : new Promise(resolve => {
                          release.push(() => resolve(new Response(null, { status: 204 })));
                      })
        });
        const first = deliverer.tick();
        await Bun.sleep(0);
        expect(deliverer.stats.inFlight).toBe(2);
        // A tick while full starts nothing.
        await deliverer.tick();
        expect(release).toHaveLength(2);
        answer = true;
        for (const r of release.splice(0)) r();
        await first;
        await deliverer.stop();
        // Each of the two workers drained its endpoint; the third waits for a free slot.
        expect(deliverer.stats.sent).toBe(10);
    });

    test('a busy endpoint hands its slot to the next one after a batch', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null, url: 'https://a.example/in' });
        p.addEndpoint({ filter: null, url: 'https://b.example/in' });
        p.click(...Array.from({ length: STANDARD_BATCH + 5 }, () => raw(link.id)));
        const hosts: string[] = [];
        const deliverer = new WebhookDeliverer(p.db, {
            shortOrigin: SHORT,
            dashOrigin: DASH,
            abuseMinScore: 25,
            allowPrivate: true,
            concurrency: 1,
            now: () => Date.now() + 1,
            fetch: url => {
                hosts.push(new URL(url).host);
                return Promise.resolve(new Response(null, { status: 204 }));
            }
        });
        await deliverer.tick();
        await deliverer.tick();
        expect(hosts).toHaveLength(2 * STANDARD_BATCH);
        expect(new Set(hosts.slice(0, STANDARD_BATCH)).size).toBe(1);
        expect(hosts[STANDARD_BATCH]).not.toBe(hosts[0]);
    });

    test('a slow endpoint holds one slot, not all of them', async () => {
        const p = pipeline();
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null, url: 'https://slow.example/in' });
        p.click(...Array.from({ length: 5 }, () => raw(link.id)));
        p.addEndpoint({ filter: null, url: 'https://fast.example/in' });
        p.click(raw(link.id));
        const hosts: string[] = [];
        const deliverer = new WebhookDeliverer(p.db, {
            shortOrigin: SHORT,
            dashOrigin: DASH,
            abuseMinScore: 25,
            allowPrivate: true,
            concurrency: 4,
            now: () => Date.now() + 1,
            fetch: url => {
                hosts.push(new URL(url).host);
                return new Promise(() => {}); // never answers
            }
        });
        void deliverer.tick();
        await Bun.sleep(0);
        expect(hosts.toSorted()).toEqual(['fast.example', 'slow.example']);
    });

    test('maintenance prunes old finished events and caps the pending ones', () => {
        const p = pipeline({ maxPending: 2 });
        const link = p.links.create({ url: 'https://example.com' });
        p.addEndpoint({ filter: null });
        p.click(raw(link.id), raw(link.id), raw(link.id), raw(link.id));
        p.db
            .query("UPDATE webhook_events SET status = 'delivered', finished_at = 0 WHERE id = 1")
            .run();
        p.deliverer.maintain(KEEP_FINISHED_MS + 1);
        expect(p.events().map(e => [e.id, e.status])).toEqual([
            [2, 'failed'],
            [3, 'pending'],
            [4, 'pending']
        ]);
    });
});

const DISCORD_URL = 'https://discord.com/api/webhooks/123456789/abc-DEF_ghi';

/** The Discord embed's "Recorded by" value for a click with this `via` on this kind of link. */
function recordedBy(via: PixelVia | null, kind: LinkKind): string | undefined {
    const event = sampleEvent({ via });
    event.data.link = { ...event.data.link, kind };
    return clickEmbed(event, DASH).fields?.find(f => f.name === 'Recorded by')?.value;
}

function sampleEvent(overrides: Partial<LinkClickedEvent['data']['click']> = {}): LinkClickedEvent {
    return {
        type: 'link.clicked',
        timestamp: '2026-10-17T12:00:00.000Z',
        data: {
            link: {
                id: 12,
                kind: 'link',
                slug: 'gh',
                shortUrl: 'https://s.example/gh',
                url: 'https://github.com/wkangg',
                title: null,
                tags: []
            },
            click: {
                id: 1,
                ts: '2026-10-17T12:00:00.000Z',
                country: 'CA',
                region: 'Ontario',
                city: 'Toronto',
                source: 'X',
                referrerHost: 't.co',
                page: null,
                via: null,
                qr: false,
                device: 'mobile',
                browser: 'Safari',
                os: 'iOS',
                osVersion: '18.6',
                language: 'en-CA',
                utm: { source: null, medium: null, campaign: null, term: null, content: null },
                visitor: 'abc',
                flags: { bot: null, datacenter: false, vpn: null, scraper: null, abuseScore: null },
                ...overrides
            }
        }
    };
}

/** A click with a 2048-character destination, its IP and a long user agent. */
function bigEvent(): LinkClickedEvent {
    const e = sampleEvent({ ip: '203.0.113.5', userAgent: `Mozilla/5.0 ${'x'.repeat(500)}` });
    e.data.link.url = `https://example.com/${'a'.repeat(2028)}`;
    return e;
}

describe('discord formatting', () => {
    test('recognizes and masks Discord webhook URLs', () => {
        expect(isDiscordWebhookUrl(DISCORD_URL)).toBe(true);
        expect(isDiscordWebhookUrl('https://discordapp.com/api/webhooks/1/x')).toBe(true);
        expect(isDiscordWebhookUrl('https://canary.discord.com/api/v10/webhooks/1/x')).toBe(true);
        expect(isDiscordWebhookUrl('http://discord.com/api/webhooks/1/x')).toBe(false);
        expect(isDiscordWebhookUrl('https://discord.com/channels/1/2')).toBe(false);
        expect(isDiscordWebhookUrl('https://evil.example/api/webhooks/1/x')).toBe(false);
        expect(maskDiscordUrl(DISCORD_URL)).toBe('https://discord.com/api/webhooks/123456789/••••');
    });

    test('a click becomes one embed with only the fields it has', () => {
        const embed = clickEmbed(sampleEvent(), DASH);
        expect(embed).toMatchObject({
            title: 'Click on s.example/gh',
            url: `https://dash.example/links/gh#${sampleEvent().data.click.id}`,
            timestamp: '2026-10-17T12:00:00.000Z',
            footer: { text: '→ https://github.com/wkangg' }
        });
        expect(embed.fields?.map(f => [f.name, f.value])).toEqual([
            ['Location', '🇨🇦 Toronto, Ontario, CA'],
            ['Source', 'X · t.co'],
            ['Device', 'Safari · iOS 18.6 · mobile']
        ]);
        expect(embed).not.toHaveProperty('description');

        const root = sampleEvent();
        root.data.link.slug = '';
        root.data.link.shortUrl = 'https://s.example/';
        expect(clickEmbed(root, DASH).url).toBe(
            `https://dash.example/links/~#${root.data.click.id}`
        );
    });

    test("a pixel's view names its label and the page, without a description or footer", () => {
        const event = sampleEvent({ page: '/pricing' });
        event.data.link = {
            ...event.data.link,
            kind: 'pixel',
            slug: 'blog',
            shortUrl: null,
            url: '',
            title: 'Blog'
        };
        const embed = clickEmbed(event, DASH);
        expect(embed).toMatchObject({
            title: 'View of Blog · /pricing',
            url: `https://dash.example/pixels/blog#${event.data.click.id}`
        });
        expect(embed).not.toHaveProperty('description');
        expect(embed).not.toHaveProperty('footer');
    });

    test('an email open has no page', () => {
        const event = sampleEvent();
        event.data.link = {
            ...event.data.link,
            kind: 'pixel',
            shortUrl: null,
            url: '',
            title: 'Newsletter'
        };
        expect(clickEmbed(event, DASH).title).toBe('View of Newsletter');
    });

    test("a pixel's view says what recorded it, or Unknown; a link's click doesn't", () => {
        expect(recordedBy('noscript', 'pixel')).toBe('No-JavaScript image');
        expect(recordedBy(null, 'pixel')).toBe('Unknown');
        expect(recordedBy(null, 'link')).toBeUndefined();
        // A deleted pixel's kind reads as link.
        expect(recordedBy('script', 'link')).toBe('Script tag');
    });

    test('flags, UTM, QR and opted-in IP fields show up; visitor text is escaped', () => {
        const embed = clickEmbed(
            sampleEvent({
                qr: true,
                referrerHost: '@everyone',
                utm: {
                    source: 'news',
                    medium: null,
                    campaign: '[x](https://evil.example)',
                    term: null,
                    content: null
                },
                flags: { bot: null, datacenter: true, vpn: 'Tor', scraper: null, abuseScore: 80 },
                ip: '203.0.113.5',
                userAgent: '**bold**'
            }),
            DASH
        );
        const fields = Object.fromEntries((embed.fields ?? []).map(f => [f.name, f.value]));
        // Escaped, so Discord shows them as text: no mention, no masked link. (The
        // separator is interpolated: Bun mangles non-ASCII text inside String.raw.)
        const dot = ' · ';
        expect(fields.Source).toBe(String.raw`X${dot}\@everyone`);
        expect(fields.UTM).toBe(
            String.raw`campaign \[x\]\(https\://evil.example\)${dot}source news`
        );
        expect(fields.QR).toBe('Scanned');
        expect(fields.Flags).toBe(String.raw`VPN\: Tor${dot}Datacenter${dot}Abuse 80`);
        expect(fields.IP).toBe('`203.0.113.5`');
        expect(fields['User agent']).toBe(String.raw`\*\*bold\*\*`);
        expect(embed.color).not.toBe(clickEmbed(sampleEvent(), DASH).color);
    });

    test('up to 10 clicks get an embed each; more are summarized', () => {
        const ten = activityMessage(
            Array.from({ length: 10 }, () => sampleEvent()),
            DASH
        );
        expect(ten.embeds).toHaveLength(10);
        expect(ten.allowed_mentions).toEqual({ parse: [] });

        const many = activityMessage(
            Array.from({ length: 13 }, (_, i) => sampleEvent({ id: i })),
            DASH
        );
        expect(many.embeds).toHaveLength(10);
        expect(many.embeds[0]).toMatchObject({
            title: '+4 more clicks',
            description: 's.example/gh: 4'
        });
        // The newest nine are shown.
        expect(many.embeds.slice(1).map(e => e.title)).toEqual(
            Array.from({ length: 9 }, () => 'Click on s.example/gh')
        );
    });

    test('the summary counts pixels by id, even when two share a label', () => {
        // Two pixels both labelled "A_b": the oldest three views are summarized.
        const events = Array.from({ length: 12 }, (_, i) => {
            const e = sampleEvent({ id: i });
            e.data.link = {
                ...e.data.link,
                id: i % 2 === 0 ? 1 : 2,
                slug: i % 2 === 0 ? 'news_1' : 'blog',
                kind: 'pixel',
                shortUrl: null,
                url: '',
                title: 'A_b'
            };
            return e;
        });
        const message = activityMessage(events, DASH);
        expect(message.embeds[0]?.description).toBe(
            [String.raw`pixel news\_1: 2`, 'pixel blog: 1'].join('\n')
        );
        // A shown view names the pixel by its label, escaped once.
        expect(message.embeds[1]?.title).toBe(String.raw`View of A\_b`);
    });

    test('a batch stays inside the 6000 characters Discord allows per message', () => {
        const message = activityMessage(Array.from({ length: 10 }, bigEvent), DASH);
        const text = message.embeds
            .flatMap(e => [
                e.title,
                e.description,
                e.footer?.text,
                ...(e.fields ?? []).flatMap(f => [f.name, f.value])
            ])
            .join('');
        expect(text.length).toBeLessThanOrEqual(6000);

        // Every click is either shown or counted in the summary.
        const [summary, ...clicks] = message.embeds;
        const more = Number(/^\+(\d+) more/.exec(summary?.title ?? '')?.[1]);
        expect(more).toBeGreaterThan(0);
        expect(more + clicks.length).toBe(10);
        expect(clicks.every(e => e.title === 'Click on s.example/gh')).toBe(true);
    });

    test('one click with every field full stays inside the limit', () => {
        const long = 'x'.repeat(2000);
        const e = sampleEvent({
            city: long,
            source: long,
            browser: long,
            qr: true,
            utm: { source: long, medium: long, campaign: long, term: null, content: null },
            flags: { bot: long, datacenter: true, vpn: 'Tor', scraper: long, abuseScore: 100 },
            ip: '203.0.113.5',
            userAgent: long
        });
        e.data.link.url = `https://example.com/${'a'.repeat(2028)}`;
        e.data.link.shortUrl = `https://s.example/${'s'.repeat(300)}`;
        e.data.link.title = long;
        const message = activityMessage([e], DASH);
        const text = message.embeds
            .flatMap(m => [
                m.title,
                m.description,
                m.footer?.text,
                ...(m.fields ?? []).flatMap(f => [f.name, f.value])
            ])
            .join('');
        expect(text.length).toBeLessThanOrEqual(6000);
    });

    test('a long summary gives way when it and one click are over the limit', () => {
        // 150 different links fill the summary; the newest clicks are as long as they get.
        const events = Array.from({ length: 160 }, (_, i) => {
            const e = bigEvent();
            e.data.link.shortUrl = `${SHORT}/${String(i).padStart(3, '0')}${'s'.repeat(40)}`;
            e.data.link.title = '*'.repeat(200);
            e.data.click.utm = {
                source: '_'.repeat(200),
                medium: '_'.repeat(200),
                campaign: '_'.repeat(200),
                term: null,
                content: null
            };
            e.data.click.userAgent = '_'.repeat(512);
            e.data.click.isp = '_'.repeat(512);
            return e;
        });
        const message = activityMessage(events, DASH);
        const text = message.embeds
            .flatMap(e => [
                e.title,
                e.description,
                e.footer?.text,
                ...(e.fields ?? []).flatMap(f => [f.name, f.value])
            ])
            .join('');
        expect(text.length).toBeLessThanOrEqual(6000);
        expect(message.embeds).toHaveLength(2);
        expect(message.embeds[0]?.title).toBe('+159 more clicks');
    });

    test('rate-limit waits come from the 429 body or the bucket headers', async () => {
        expect(await discordWaitMs(Response.json({ retry_after: 1.5 }, { status: 429 }))).toBe(
            1500
        );
        expect(
            await discordWaitMs(
                new Response(null, { status: 429, headers: { 'retry-after': '3' } })
            )
        ).toBe(3000);
        expect(
            await discordWaitMs(
                new Response(null, {
                    status: 204,
                    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.8' }
                })
            )
        ).toBe(800);
        expect(await discordWaitMs(new Response(null, { status: 204 }))).toBeNull();
    });
});

function discordPipeline(resolve?: ResolveHost) {
    const p = pipeline({ allowPrivate: !resolve, resolve });
    const link = p.links.create({ url: 'https://example.com', slug: 'gh' });
    const endpoint = p.addEndpoint({
        kind: 'discord',
        url: DISCORD_URL,
        secret: null,
        filter: null
    });
    p.clock.now = Date.now() + 1;
    /** Clicks are due by the real clock, so this one must not be behind it after them. */
    const click = (...clicks: RawClick[]) => {
        p.click(...clicks);
        p.clock.now = Math.max(p.clock.now, Date.now() + 1);
    };
    return { ...p, click, link, endpointId: endpoint };
}

const embedsOf = (body: string | undefined) => (JSON.parse(body ?? '{}') as DiscordMessage).embeds;

describe('discord delivery', () => {
    test('due clicks go out as one message of embeds', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id), raw(p.link.id), raw(p.link.id));
        p.replies.push(204);
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        expect(p.requests[0]?.url).toBe(DISCORD_URL);
        expect(p.requests[0]?.headers).toEqual({ 'Content-Type': 'application/json' });
        const embeds = embedsOf(p.requests[0]?.body);
        expect(embeds).toHaveLength(3);
        // Discord shows only the first embed with a given URL.
        expect(new Set(embeds.map(e => e.url)).size).toBe(3);
        expect(p.events().map(e => e.status)).toEqual(['delivered', 'delivered', 'delivered']);
    });

    test('messages to one endpoint are at least 2 s apart', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        await p.deliverer.tick();
        p.click(raw(p.link.id), raw(p.link.id));
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        p.clock.now += DISCORD_INTERVAL_MS;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(2);
        expect(embedsOf(p.requests[1]?.body)).toHaveLength(2);
    });

    test('a 429 waits for retry_after and does not count as an attempt', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        const [queued] = p.events();
        if (!queued) throw new Error('nothing queued');
        p.clock.now = queued.due_at;
        const sent = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<Response>();
        p.replies.push(() => {
            sent.resolve();
            return reply.promise;
        });
        const sending = p.deliverer.tick();
        await sent.promise;
        p.clock.now += 5000;
        reply.resolve(Response.json({ retry_after: 30 }, { status: 429 }));
        await sending;
        expect(p.events()[0]).toMatchObject({ status: 'pending', attempts: 0 });
        p.clock.now += 29_000;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        p.clock.now += 1000;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(2);
        expect(p.events()[0]).toMatchObject({ status: 'delivered', attempts: 1 });
    });

    test.each([401, 404])('ignores a late Discord %i after re-enabling', async status => {
        const p = discordPipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        p.replies.push(async () => {
            await repo.update(p.endpointId, { enabled: false });
            await repo.update(p.endpointId, { enabled: true });
            p.click(raw(p.link.id));
            return new Response(null, { status });
        });
        await p.deliverer.tick();
        expect(p.endpoint(p.endpointId)?.enabled).toBe(1);
        expect(p.events().map(e => e.status)).toEqual(['skipped', 'pending']);
    });

    test('a deleted Discord webhook turns the endpoint off after an equivalent URL edit', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id), raw(p.link.id));
        p.replies.push(async () => {
            p.db.run('UPDATE webhook_endpoints SET url = ? WHERE id = ?', [
                `${DISCORD_URL.replace('discord.com', 'DISCORD.COM:443')}#local`,
                p.endpointId
            ]);
            return new Response(null, { status: 404 });
        });
        await p.deliverer.tick();
        expect(p.endpoint(p.endpointId)).toMatchObject({
            enabled: 0,
            disabled_reason: 'Discord says this webhook no longer exists'
        });
        expect(p.events().map(e => e.status)).toEqual(['skipped', 'skipped']);
        expect(p.outbox.active).toBe(false);
    });

    test.each(['replace', 'disable'])(
        'records Discord success after %s during delivery',
        async action => {
            const p = discordPipeline();
            p.click(raw(p.link.id));
            const [queued] = p.events();
            if (!queued) throw new Error('nothing queued');
            p.clock.now = queued.due_at;
            const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
            p.replies.push(async () => {
                if (action === 'disable') await repo.update(p.endpointId, { enabled: false });
                else
                    p.db.run(
                        'UPDATE webhook_endpoints SET url = ?, failing_since = 123 WHERE id = ?',
                        [`${DISCORD_URL}new`, p.endpointId]
                    );
                return new Response(null, { status: 204 });
            });
            await p.deliverer.tick();
            expect(p.events()[0]).toMatchObject({
                status: 'delivered',
                attempts: 1,
                last_status: 204
            });
            if (action === 'disable') await repo.update(p.endpointId, { enabled: true });
            expect(
                p.db
                    .query('SELECT failing_since FROM webhook_endpoints WHERE id = ?')
                    .get(p.endpointId)
            ).toEqual({ failing_since: action === 'disable' ? null : 123 });
            p.clock.now += DISCORD_INTERVAL_MS;
            await p.deliverer.tick();
            expect(p.requests).toHaveLength(1);
        }
    );

    test.each([503, 0])('counts Discord failure %i across credential rotation', async status => {
        const p = discordPipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.click(raw(p.link.id));
        p.db.run('UPDATE webhook_events SET attempts = ?', [RETRY_DELAYS_MS.length]);
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        p.replies.push(async () => {
            await repo.update(p.endpointId, { url: `${DISCORD_URL}-new` });
            if (!status) throw new Error('connection lost');
            return new Response(null, { status });
        });
        await p.deliverer.tick();
        const failure = {
            last_status: status || null,
            last_error: status ? 'HTTP 503' : 'connection lost'
        };
        expect(p.events()[0]).toMatchObject({
            ...failure,
            status: 'failed',
            attempts: RETRY_DELAYS_MS.length + 1
        });
        expect(p.events()[1]).toMatchObject({
            ...failure,
            status: 'pending',
            attempts: 1,
            due_at: p.clock.now + (RETRY_DELAYS_MS[0] ?? 0)
        });
        expect(p.endpoint(p.endpointId)).toMatchObject({ enabled: 1, failing_since: null });
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
    });

    test.each([503, 0, 401, 404])('handles Discord failure %i after a query edit', async status => {
        const p = discordPipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        p.replies.push(async () => {
            await repo.update(p.endpointId, { url: `${DISCORD_URL}?wait=false` });
            if (!status) throw new Error('connection lost');
            return new Response(null, { status });
        });
        await p.deliverer.tick();
        expect(p.endpoint(p.endpointId)?.enabled).toBe(1);
        const stale = status === 401 || status === 404;
        expect(p.events()[0]).toMatchObject(
            stale
                ? { attempts: 0 }
                : {
                      attempts: 1,
                      last_status: status || null,
                      due_at: p.clock.now + (RETRY_DELAYS_MS[0] ?? 0)
                  }
        );
        expect(p.endpoint(p.endpointId)?.failing_since).toBe(stale ? null : p.clock.now);
    });

    test.each([false, true])(
        'Discord success after a query edit respects streak reset %s',
        async reset => {
            const p = discordPipeline();
            const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
            p.db.run('UPDATE webhook_endpoints SET failing_since = 123 WHERE id = ?', [
                p.endpointId
            ]);
            p.click(raw(p.link.id));
            p.clock.now += 1000;
            p.replies.push(async () => {
                await repo.update(p.endpointId, { url: `${DISCORD_URL}?wait=false` });
                if (reset) {
                    await repo.update(p.endpointId, { enabled: true });
                    p.db.run('UPDATE webhook_endpoints SET failing_since = 456 WHERE id = ?', [
                        p.endpointId
                    ]);
                }
                return new Response(null, { status: 204 });
            });
            await p.deliverer.tick();
            expect(p.events()[0]?.status).toBe('delivered');
            expect(p.endpoint(p.endpointId)?.failing_since).toBe(reset ? 456 : null);
        }
    );

    test('disabling Discord during DNS lookup prevents the POST', async () => {
        const started = Promise.withResolvers<void>();
        const addresses = Promise.withResolvers<string[]>();
        const p = discordPipeline(() => {
            started.resolve();
            return addresses.promise;
        });
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        const sending = p.deliverer.tick();
        await started.promise;
        await repo.update(p.endpointId, { enabled: false });
        addresses.resolve(['93.184.215.14']);
        await sending;
        expect(p.requests).toHaveLength(0);
        expect(p.events()[0]?.status).toBe('skipped');
    });

    test('Discord rechecks scope after a late 404 from a replaced webhook', async () => {
        const p = discordPipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        p.replies.push(async () => {
            await repo.update(p.endpointId, {
                url: `${DISCORD_URL}-new`,
                allLinks: false,
                links: [],
                tags: ['private']
            });
            return new Response(null, { status: 404 });
        });
        await p.deliverer.tick();
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        expect(p.events()[0]?.status).toBe('skipped');
        expect(repo.get(p.endpointId)?.enabled).toBe(true);
    });

    test('only a different Discord webhook starts a fresh failure streak', async () => {
        const p = discordPipeline();
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        p.db.run('UPDATE webhook_endpoints SET failing_since = 123 WHERE id = ?', [p.endpointId]);
        await repo.update(p.endpointId, { url: `${DISCORD_URL}?wait=false` });
        expect(p.endpoint(p.endpointId)?.failing_since).toBe(123);
        await repo.update(p.endpointId, { url: `${DISCORD_URL}-new` });
        expect(p.endpoint(p.endpointId)?.failing_since).toBeNull();
    });

    test('Discord cooldown stays with the rate-limited URL when an endpoint switches back using equivalent spelling', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        const [queued] = p.events();
        if (!queued) throw new Error('nothing queued');
        p.clock.now = queued.due_at;
        const sent = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<Response>();
        p.replies.push(() => {
            sent.resolve();
            return reply.promise;
        });
        const sending = p.deliverer.tick();
        await sent.promise;
        const replacement = 'https://discord.com/api/webhooks/123456789/new-token';
        p.db.run('UPDATE webhook_endpoints SET url = ? WHERE id = ?', [replacement, p.endpointId]);
        p.clock.now += 5000;
        reply.resolve(Response.json({ retry_after: 30 }, { status: 429 }));
        await sending;

        await p.deliverer.tick();
        expect(p.requests.map(request => request.url)).toEqual([DISCORD_URL, replacement]);
        expect(p.events()[0]).toMatchObject({ status: 'delivered', attempts: 1 });

        p.db.run('UPDATE webhook_endpoints SET url = ? WHERE id = ?', [
            `${DISCORD_URL.replace('discord.com', 'DISCORD.COM:443')}?wait=false#local`,
            p.endpointId
        ]);
        p.click(raw(p.link.id));
        p.clock.now += 29_000;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(2);
        p.clock.now += 1000;
        await p.deliverer.tick();
        expect(p.requests[2]?.url.split('#')[0]).toBe(`${DISCORD_URL}?wait=false`);
    });

    test('re-enabling a Discord destination retains its in-flight rate limit', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        const [queued] = p.events();
        if (!queued) throw new Error('nothing queued');
        p.clock.now = queued.due_at;
        const sent = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<Response>();
        p.replies.push(() => {
            sent.resolve();
            return reply.promise;
        });
        const sending = p.deliverer.tick();
        await sent.promise;
        const repo = new EndpointRepo(p.db, p.outbox, { allowPrivate: true });
        await repo.update(p.endpointId, { enabled: false });
        p.clock.now += 5000;
        reply.resolve(Response.json({ retry_after: 30 }, { status: 429 }));
        await sending;
        await repo.update(p.endpointId, { enabled: true });
        p.click(raw(p.link.id));
        p.clock.now += 1000;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(1);
        p.clock.now += 29_000;
        await p.deliverer.tick();
        expect(p.requests[1]?.url).toBe(DISCORD_URL);
    });

    test('other failures retry like any endpoint', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        p.replies.push(502);
        await p.deliverer.tick();
        expect(p.events()[0]).toMatchObject({ status: 'pending', attempts: 1, last_status: 502 });
    });

    test('webhook.test events are sent as their own message', async () => {
        const p = discordPipeline();
        p.click(raw(p.link.id));
        p.db
            .query(
                `INSERT INTO webhook_events (endpoint_id, type, event_id, due_at, created_at)
             VALUES (?, 'webhook.test', 'evt_test', 0, 0)`
            )
            .run(p.endpointId);
        await p.deliverer.tick();
        expect(embedsOf(p.requests[0]?.body)[0]?.title).toBe('Webhook connected ✅');
        expect(p.events().map(e => [e.event_id === 'evt_test', e.status])).toEqual([
            [false, 'pending'],
            [true, 'delivered']
        ]);
    });
});

/** A pipeline with a tracked site, page views to report events on, and time to send them. */
function sitePipeline(opts: Parameters<typeof pipeline>[0] = {}) {
    const p = pipeline(opts);
    const site = p.links.create({ kind: 'pixel', title: 'Shop', slug: 'shop', tags: ['store'] });
    const open = (view: string, extra: Partial<RawClick> = {}) =>
        p.click(raw(site.id, { view, page: '/cart', ...extra }));
    let n = 0;
    const event = (name: string, extra: Partial<SiteEvent> = {}): SiteEvent => ({
        id: `e${n++}`,
        name,
        ts: Date.now(),
        label: null,
        value: null,
        currency: null,
        props: null,
        ...extra
    });
    /** Reports events on a view: as its page, or with `trusted` as the site's server. */
    const report = (view: string, events: SiteEvent[], trusted = false) => {
        p.buffer.pushEvents({
            view,
            session: null,
            engagedMs: null,
            trusted,
            ts: Date.now(),
            events
        });
        p.buffer.flush();
    };
    const send = async () => {
        p.clock.now = Date.now() + SETTLE_DELAY_MS + 1;
        await p.deliverer.tick();
    };
    const bodies = () => p.requests.map(r => JSON.parse(r.body) as SiteEventEvent);
    open('v1');
    return { ...p, site, open, event, report, send, bodies };
}

const ORDER = { id: 'cs_1', value: 4998, currency: 'USD', props: '{"items":2}' };

describe('site event webhooks', () => {
    test('an endpoint gets the events it chose, and clicks only if it wants them', async () => {
        const p = sitePipeline();
        const clicksOnly = p.addEndpoint();
        const orders = p.addEndpoint({ clicks: false, siteEvents: ['checkout_completed'] });
        const both = p.addEndpoint({ siteEvents: ['checkout_completed', 'signed_up'] });
        p.open('v2');
        p.report('v2', [p.event('checkout_started'), p.event('signed_up')]);
        p.report('v2', [p.event('checkout_completed', ORDER)], true);

        const queued = p.db
            .query<{ endpoint_id: number; type: string; name: string | null }, []>(
                `SELECT w.endpoint_id, w.type, e.name FROM webhook_events w
                 LEFT JOIN events e ON e.id = w.site_event_id ORDER BY w.id`
            )
            .all()
            .map(e => [e.endpoint_id, e.type, e.name]);
        expect(queued).toEqual([
            [clicksOnly, 'link.clicked', null],
            [both, 'link.clicked', null],
            [both, 'site.event', 'signed_up'],
            [orders, 'site.event', 'checkout_completed'],
            [both, 'site.event', 'checkout_completed']
        ]);
    });

    test('site.event carries the event and its page view, with IP only when asked', async () => {
        const p = sitePipeline();
        p.addEndpoint({ clicks: false, siteEvents: ['checkout_completed'] });
        p.report('v1', [p.event('checkout_completed', { ...ORDER, label: 'Order' })], true);
        await p.send();
        const [body] = p.bodies();
        expect(body).toMatchObject({
            type: 'site.event',
            data: {
                link: { id: p.site.id, kind: 'pixel', title: 'Shop', shortUrl: null },
                event: {
                    id: 'cs_1',
                    name: 'checkout_completed',
                    label: 'Order',
                    value: 4998,
                    currency: 'USD',
                    properties: { items: 2 }
                },
                click: { country: 'CA', city: 'Toronto', page: '/cart' }
            }
        });
        expect(body?.data.click).not.toHaveProperty('ip');

        p.db.run('UPDATE webhook_endpoints SET include_ip = 1');
        p.report('v1', [p.event('checkout_completed', { ...ORDER, id: 'cs_2' })], true);
        await p.send();
        expect(p.bodies()[1]?.data.click.ip).toBe('203.0.113.5');
        expect(p.bodies()[1]?.data.event.label).toBeNull();
    });

    test('a retried event or an order already counted for the site sends nothing more', () => {
        const p = sitePipeline();
        p.open('v2');
        p.addEndpoint({ siteEvents: ['checkout_completed', 'signed_up'] });
        const signup = p.event('signed_up');
        p.report('v1', [signup, signup]);
        p.report('v1', [signup]);
        const order = p.event('checkout_completed', ORDER);
        p.report('v1', [order], true);
        p.report('v1', [order], true);
        p.report('v2', [order], true);
        expect(p.events()).toHaveLength(2);
    });

    test('links and tags choose the site, and the filter checks the page view', async () => {
        const p = sitePipeline();
        const other = p.links.create({ kind: 'pixel', title: 'Blog', slug: 'blog' });
        const siteEvents = ['signed_up'];
        const byTag = p.addEndpoint({ siteEvents, tags: ['store'] });
        p.addEndpoint({ siteEvents, links: [other.id] });
        const quebec = p.addEndpoint({ siteEvents, filter: 'region:quebec' });
        p.addEndpoint({ siteEvents, filter: '-is:bot', enabled: false });
        p.report('v1', [p.event('signed_up')]);
        expect(p.events().map(e => e.endpoint_id)).toEqual([byTag, quebec]);

        // Nothing goes out before late verdicts are in.
        p.clock.now = Date.now() + SETTLE_DELAY_MS / 2;
        await p.deliverer.tick();
        expect(p.requests).toHaveLength(0);
        await p.send();
        expect(p.events().map(e => e.status)).toEqual(['delivered', 'skipped']);

        p.open('bot', { ua: 'Googlebot/2.1' });
        const before = p.events().length;
        p.report('bot', [p.event('signed_up')]);
        // The default filter leaves bots out before they're queued.
        expect(
            p
                .events()
                .slice(before)
                .map(e => e.endpoint_id)
        ).toEqual([quebec]);
    });

    test('a page can only queue so much; the server is not held back', async () => {
        const p = sitePipeline();
        p.addEndpoint({ clicks: false, siteEvents: ['spam', 'checkout_completed'] });
        p.report(
            'v1',
            Array.from({ length: 200 }, () => p.event('spam'))
        );
        expect(p.events()).toHaveLength(MAX_PER_VIEW);

        const views = MAX_NEW_PER_SITE / MAX_PER_VIEW + 5;
        for (let i = 0; i < views; i++) {
            const view = `flood${i}`;
            p.buffer.push(raw(p.site.id, { view }));
            p.buffer.pushEvents({
                view,
                session: null,
                engagedMs: null,
                trusted: false,
                ts: Date.now(),
                events: Array.from({ length: MAX_PER_VIEW }, () => p.event('spam'))
            });
        }
        p.buffer.flush();
        expect(p.events()).toHaveLength(MAX_NEW_PER_SITE);
        p.report('v1', [p.event('checkout_completed', ORDER)], true);
        expect(p.events()).toHaveLength(MAX_NEW_PER_SITE + 1);

        // Those waiting for a retry don't hold back new ones.
        p.db.run('UPDATE webhook_events SET attempts = 1 WHERE id <= 10');
        await Bun.sleep(2); // Room is counted once per flush.
        p.open('v3');
        p.report('v3', [p.event('spam')]);
        expect(p.events()).toHaveLength(MAX_NEW_PER_SITE + 2);

        // Another site still gets through.
        const other = p.links.create({ kind: 'pixel', title: 'Blog', slug: 'blog' });
        p.click(raw(other.id, { view: 'other' }));
        p.report('other', [p.event('spam')]);
        expect(p.events()).toHaveLength(MAX_NEW_PER_SITE + 3);
    });

    test('deleting the site skips waiting events, which never send a reused id', async () => {
        const p = sitePipeline();
        const other = p.links.create({ kind: 'pixel', title: 'Blog', slug: 'blog' });
        p.addEndpoint({ clicks: false, siteEvents: ['signed_up'], links: [p.site.id] });
        p.report('v1', [p.event('signed_up')]);
        p.links.delete(p.site.id);
        // These get the deleted view's and event's ids.
        p.click(raw(other.id, { view: 'v2' }));
        p.report('v2', [p.event('signed_up')]);
        await p.send();
        expect(p.requests).toHaveLength(0);
        expect(p.events()).toMatchObject([
            {
                click_id: null,
                site_event_id: null,
                status: 'skipped',
                last_error: 'Link was deleted'
            }
        ]);
    });

    test('Discord gets one line per event; purchases are not lost in a burst', async () => {
        const p = sitePipeline();
        p.addEndpoint({
            kind: 'discord',
            url: DISCORD_URL,
            secret: null,
            clicks: false,
            siteEvents: ['checkout_completed', 'link_click']
        });
        p.open('v2', { referrer: 'https://www.instagram.com/' });
        p.report('v2', [p.event('checkout_completed', ORDER)], true);
        p.report(
            'v2',
            Array.from({ length: 30 }, () => p.event('link_click', { label: '*GitHub*' }))
        );
        await p.send();
        expect(p.requests).toHaveLength(1);
        const embeds = embedsOf(p.requests[0]?.body);
        expect(embeds).toHaveLength(10);
        // Discord hides all but the first embed with the same URL.
        expect(new Set(embeds.map(e => e.url)).size).toBe(10);
        expect(embeds[0]).toMatchObject({
            title: '+22 more events',
            description: 'pixel shop · Link pressed: 22'
        });
        expect(embeds[1]?.title).toBe(
            String.raw`Link pressed · \*GitHub\* · Shop · Toronto, CA · from Instagram`
        );
        expect(embeds[9]?.title).toBe(
            'Completed checkout · $49.98 · Shop · Toronto, CA · from Instagram'
        );
        expect(embeds[9]?.fields).toContainEqual({
            name: 'Details',
            value: String.raw`items\: 2`,
            inline: false
        });
    });

    test('an event or site no longer chosen is not sent', async () => {
        const p = sitePipeline();
        p.addEndpoint({ siteEvents: ['signed_up'], links: [p.site.id] });
        p.addEndpoint({ siteEvents: ['signed_up'] });
        p.report('v1', [p.event('signed_up')]);
        p.db.run('DELETE FROM webhook_endpoint_links');
        p.db.run("UPDATE webhook_endpoints SET site_events = '[]' WHERE all_links = 1");
        await p.send();
        expect(p.requests).toHaveLength(0);
        const skipped = { status: 'skipped', last_error: 'No longer chosen for this webhook' };
        expect(p.events()).toMatchObject([skipped, skipped]);
    });

    test('settings changed during the DNS lookup apply', async () => {
        const dns = Promise.withResolvers<string[]>();
        const p = sitePipeline({ allowPrivate: false, resolve: () => dns.promise });
        p.addEndpoint({ includeIp: true, siteEvents: ['signed_up'] });
        p.open('v2');
        p.report('v2', [p.event('signed_up', { label: 'half an emoji \uD83D' })]);
        const sending = p.send();
        p.db.run('UPDATE webhook_endpoints SET include_ip = 0, clicks = 0');
        dns.resolve(['93.184.215.14']);
        await sending;
        // The click was no longer wanted, and the event goes without its IP.
        expect(p.events().map(e => e.status)).toEqual(['skipped', 'delivered']);
        expect(p.bodies()).toHaveLength(1);
        expect(p.bodies()[0]?.data.click).not.toHaveProperty('ip');
        expect(p.bodies()[0]?.data.event.label).toBe('half an emoji \uFFFD');
    });

    test('a failed lookup of a URL replaced meanwhile is not held against the new one', async () => {
        const dns = Promise.withResolvers<string[]>();
        const p = sitePipeline({ allowPrivate: false, resolve: () => dns.promise });
        p.addEndpoint({ clicks: false, siteEvents: ['signed_up'] });
        p.report('v1', [p.event('signed_up')]);
        const sending = p.send();
        p.db.run("UPDATE webhook_endpoints SET url = 'https://93.184.215.14/new'");
        dns.reject(new Error('ENOTFOUND'));
        await sending;
        expect(p.requests.map(r => r.url)).toEqual(['https://93.184.215.14/new']);
        expect(p.events()).toMatchObject([{ status: 'delivered', attempts: 1 }]);
    });

    test('an event no longer chosen is skipped even when the DNS lookup fails', async () => {
        const dns = Promise.withResolvers<string[]>();
        const p = sitePipeline({ allowPrivate: false, resolve: () => dns.promise });
        const id = p.addEndpoint({ clicks: false, siteEvents: ['signed_up'] });
        p.report('v1', [p.event('signed_up')]);
        const sending = p.send();
        p.db.run("UPDATE webhook_endpoints SET site_events = '[]'");
        dns.reject(new Error('ENOTFOUND'));
        await sending;
        expect(p.events()).toMatchObject([{ status: 'skipped', attempts: 0 }]);
        expect(p.endpoint(id)?.failing_since).toBeNull();
    });

    test('a site deleted during the DNS lookup sends nothing', async () => {
        const dns = Promise.withResolvers<string[]>();
        const p = sitePipeline({ allowPrivate: false, resolve: () => dns.promise });
        p.addEndpoint({ siteEvents: ['signed_up'] });
        p.report('v1', [p.event('signed_up')]);
        const sending = p.send();
        p.links.delete(p.site.id);
        dns.resolve(['93.184.215.14']);
        await sending;
        expect(p.requests).toHaveLength(0);
        expect(p.events()).toMatchObject([{ status: 'skipped', last_error: 'Link was deleted' }]);
    });
});
