import type { Database } from 'bun:sqlite';

import { computeFingerprint } from '../src/analytics/fingerprint.ts';
import { deriveSource } from '../src/analytics/source.ts';
import type { Stats } from '../src/analytics/stats.ts';
import type { LinkRepo } from '../src/dashboard/links.ts';

export const NOW = Date.UTC(2026, 0, 15, 12);
export const DAY = 86_400_000;
const LINKS = 1000;
const PEOPLE = 20_000;
const LAUNCH_MS = 2 * 3_600_000;
export const STANDARD_ENDPOINTS = 20;
export const DISCORD_ENDPOINTS = 10;

// ---- data ----

/** mulberry32: the same numbers on every run. */
let state = 1;
function random(): number {
    state = (state + 1_831_565_813) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
/** 0 to n - 1; a higher `skew` favours the low numbers. */
const below = (n: number, skew = 1) => Math.floor(random() ** skew * n);
function pick<T>(items: readonly T[], skew = 1): T {
    return items[below(items.length, skew)] as T;
}

const DEVICES = [
    ['mobile', 'Safari', 'iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'],
    ['desktop', 'Chrome', 'Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0'],
    ['desktop', 'Safari', 'macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) Version/18.0'],
    ['mobile', 'Chrome', 'Android', 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0.0.0'],
    ['desktop', 'Firefox', 'Linux', 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Firefox/132.0']
] as const;
const PLACES = [
    ['CA', 'Ontario', 'Toronto', 'Rogers Communications'],
    ['US', 'California', 'San Francisco', 'Comcast Cable'],
    ['US', 'New York', 'New York', 'Verizon Fios'],
    ['GB', 'England', 'London', 'BT Group'],
    ['DE', 'Berlin', 'Berlin', 'Deutsche Telekom'],
    ['JP', 'Tokyo', 'Tokyo', 'NTT Communications']
] as const;
const SOURCES = ['Direct', 'Reddit', 'X', 'Hacker News', 'LinkedIn', 'Google', 'Gmail'];
/** Hosts that aren't just the source's name. The comparison data keeps its made-up ones. */
const SCALE_HOSTS = new Map([
    ['Hacker News', 'news.ycombinator.com'],
    ['Gmail', 'mail.google.com']
]);
const TAGS = Array.from({ length: 20 }, (_, i) => `tag-${i}`);

function identity(i: number) {
    return {
        ip: `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`,
        hash: Bun.hash(`visitor-${i}`).toString(16),
        fingerprint: Bun.hash(`fingerprint-${i}`).toString(16)
    };
}
function makePerson(i: number) {
    return {
        ...identity(i),
        device: pick(DEVICES, 1.5),
        place: pick(PLACES, 1.5),
        bot: random() < 0.08,
        scraper: random() < 0.04,
        datacenter: random() < 0.06,
        vpn: random() < 0.03,
        abuse: random() < 0.02 ? 80 : 0
    };
}

function insertInto(db: Database, table: string, columns: string) {
    const marks = columns.split(',').map(() => '?');
    return db.query<never, (string | number | null)[]>(
        `INSERT INTO ${table} (${columns}) VALUES (${marks.join(', ')})`
    );
}

/** Written with plain inserts: the production writers use the wall clock and random ids. */
export function fill(
    db: Database,
    clicks: number,
    profile: 'comparison' | 'scale' = 'comparison'
): void {
    state = 1;
    const people = Array.from({ length: PEOPLE }, (_, i) => makePerson(i));
    const link = insertInto(
        db,
        'links',
        'id, slug, url, title, kind, archived, created_at, updated_at'
    );
    const tag = insertInto(db, 'link_tags', 'link_id, tag');
    for (let id = 1; id <= LINKS; id++) {
        const pixel = id % 25 === 0;
        const created = NOW - 400 * DAY + id * 60_000;
        link.run(
            id,
            `link-${id}`,
            pixel ? '' : `https://example.com/${pick(SOURCES)}/page-${id}`,
            pixel || id % 3 === 0 ? `Title ${id}` : null,
            pixel ? 'pixel' : 'link',
            id % 10 === 0 ? 1 : 0,
            created,
            created
        );
        const first = below(TAGS.length);
        for (let t = 0; t < id % 3; t++) tag.run(id, TAGS[(first + t) % TAGS.length] ?? '');
    }

    const scale = profile === 'scale';
    // Keep the two-revision benchmark compatible with schemas from before site events.
    const activity = scale ? insertInto(db, 'events', 'click_id, event_id, ts, name, label') : null;
    const extra = scale ? ', page, via, view, session, engaged_ms' : '';
    const click = insertInto(
        db,
        'clicks',
        `id, link_id, ts, country, region, city, isp, device, browser, os, user_agent, is_bot,
         scraper, is_datacenter, vpn, abuse_score, ip, visitor_hash, fingerprint, source, referrer,
         referrer_host, via_qr, utm_source, utm_campaign, query, language, timezone, screen${extra}`
    );
    let visitor: ReturnType<typeof makePerson> | undefined;
    let lastView = 0;
    for (let id = 1; id <= clicks; id++) {
        // One visit every 20 rows, with 1-4 consecutive views on the same site.
        const first = scale && id % 20 === 1;
        if (first) lastView = id + below(4);
        const view = id <= lastView;
        if (!view || first) {
            // Generate new visitors on demand so only the repeat pool stays in memory.
            visitor = scale && random() < 0.4 ? makePerson(PEOPLE + id) : people[below(PEOPLE, 2)];
        }
        const person = visitor;
        if (!person) throw new Error('Missing synthetic visitor');
        const [device, browser, os, ua] = person.device;
        const [country, region, city, isp] = person.place;
        // Most traffic grows towards the present. A launch brings 10% in the last two hours.
        const progress = id / (clicks + 1);
        const launch = scale && progress >= 0.9;
        const age = scale
            ? launch
                ? (1 - progress) * 10 * LAUNCH_MS
                : LAUNCH_MS + (1 - progress / 0.9) ** 1.6 * (180 * DAY - LAUNCH_MS)
            : (1 - progress) ** 1.6 * 180 * DAY;
        const ts = Math.round(NOW - age);
        const promoted = launch && !view && random() < 0.6;
        const channel = promoted ? 'Gmail' : pick(SOURCES, 2);
        const host =
            channel === 'Direct'
                ? null
                : ((scale ? SCALE_HOSTS.get(channel) : undefined) ??
                  `${channel.toLowerCase().replace(' ', '')}.com`);
        const campaign = promoted || random() < 0.2;
        const linkId = view ? 25 : promoted ? 1 : 1 + below(LINKS, 3);
        // Browser signals need JavaScript, so noscript views have none.
        const tracked = !scale || view || (random() < 0.3 && linkId % 25 !== 0);
        const referrer = host && `https://${host}/post/${below(500)}`;
        const qr = random() < 0.05;
        const utmSource = campaign ? 'newsletter' : null;
        const source = scale ? deriveSource({ qr, utmSource, host }) : channel;
        click.run(
            id,
            linkId,
            ts,
            country,
            region,
            city,
            isp,
            device,
            browser,
            os,
            ua,
            person.bot ? 1 : 0,
            person.scraper ? 'No Accept-Language header' : null,
            person.datacenter ? 1 : 0,
            person.vpn ? 'VPN host: M247' : null,
            person.abuse,
            person.ip,
            person.hash,
            // Without browser signals, many devices share a fingerprint of the headers.
            tracked
                ? person.fingerprint
                : computeFingerprint({ ua, language: 'en-US', timezone: 'America/Toronto' }),
            source,
            referrer,
            host,
            qr ? 1 : 0,
            utmSource,
            promoted ? 'launch' : campaign ? `campaign-${below(12)}` : null,
            random() < 0.1 ? JSON.stringify({ ref: `ref-${below(30)}` }) : null,
            'en-US',
            'America/Toronto',
            tracked ? '1920x1080@1' : null,
            ...(scale
                ? [
                      view ? `/products/${below(200, 2)}` : null,
                      view ? 'script' : linkId % 25 === 0 ? 'noscript' : null,
                      view ? `view-${id}` : null,
                      view ? `session-${lastView}` : null,
                      view ? below(120_000, 2) : null
                  ]
                : [])
        );
        if (view) {
            activity?.run(id, `seen-${id}`, ts, 'product_viewed', 'Product');
            if (random() < 0.15)
                activity?.run(id, `cart-${id}`, ts, 'product_added_to_cart', 'Product');
        }
    }

    const endpoint = insertInto(
        db,
        'webhook_endpoints',
        'id, kind, url, secret, created_at, updated_at'
    );
    const event = insertInto(
        db,
        'webhook_events',
        'endpoint_id, type, click_id, event_id, status, due_at, created_at, finished_at'
    );
    const endpoints = STANDARD_ENDPOINTS + DISCORD_ENDPOINTS;
    for (let id = 1; id <= endpoints; id++) {
        const discord = id > STANDARD_ENDPOINTS;
        endpoint.run(
            id,
            discord ? 'discord' : 'standard',
            discord
                ? `https://discord.com/api/webhooks/${id}/bench`
                : `https://hooks.example/${id}`,
            discord ? null : `whsec_${'bench123'.repeat(5)}`,
            NOW - 100 * DAY,
            NOW - 100 * DAY
        );
        // At least one due event each, however few clicks there are.
        event.run(id, 'webhook.test', null, `test-${id}`, 'pending', NOW - DAY, NOW - DAY, null);
    }
    // Mostly finished history, then events waiting for a retry, then a due backlog.
    const history = scale ? Math.floor(clicks / 10) : clicks;
    for (let i = 0; i < history; i++) {
        const roll = random();
        const age = scale
            ? Math.round(((i + 1) * 10 * LAUNCH_MS) / (clicks + 1))
            : 1 + below(6 * DAY);
        const pending = roll < 0.25;
        const id = 1 + below(endpoints);
        // Discord's due events are tests: the deliverer builds no click payloads for those,
        // which would hide the selection's own time.
        const test = roll < 0.05 && id > STANDARD_ENDPOINTS;
        event.run(
            id,
            test ? 'webhook.test' : 'link.clicked',
            test ? null : clicks - i,
            `event-${i}`,
            pending ? 'pending' : roll < 0.9 ? 'delivered' : 'skipped',
            roll < 0.05 ? NOW - (scale ? age : below(DAY)) : pending ? NOW + DAY + age : NOW - age,
            NOW - age,
            pending ? null : NOW - age
        );
    }
}

export function queryCases(stats: Stats, links: LinkRepo) {
    // bench-queries also runs these against older code, which needs `filters`.
    const month = { from: NOW - 30 * DAY, to: NOW, tz: 0, filters: [] };
    const zoned = { ...month, zone: 'America/Toronto' };
    const all = { ...month, from: NOW - 180 * DAY };
    const person = identity(50);
    return {
        'stats: summary, 30 days': () => stats.summary(month),
        'stats: chart, 30 days': () => stats.timeseries(zoned),
        'stats: top sources, 30 days': () => stats.top(month, 'source'),
        'stats: one link, 180 days': () => stats.summary({ ...all, link: 20 }),
        'search: free text': () => stats.history({ ...month, q: 'berlin' }),
        'search: field and flag': () => stats.history({ ...month, q: 'isp:rogers is:qr' }),
        'search: exact ip': () => stats.history({ ...all, q: `ip:=${person.ip}` }),
        'search: exact fingerprint': () =>
            stats.history({ ...all, q: `fp:=${person.fingerprint}` }),
        'links: newest': () => links.list(),
        'links: most clicked': () => links.list({ sort: 'clicks' }),
        'links: search': () => links.list({ q: 'reddit tag:tag-3' }),
        'links: autocomplete': () => links.suggestions({ q: 'page-77', limit: 8 })
    };
}
