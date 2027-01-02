import type { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';

import { behavior } from '../src/analytics/behavior.ts';
import { ClickBuffer } from '../src/analytics/clicks.ts';
import { Stats, whereClause } from '../src/analytics/stats.ts';
import { openDatabase } from '../src/db/client.ts';
import { collectorJs, parseEvents } from '../src/redirect/events.ts';
import type { StatsQuery } from '../src/shared/types.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 1, 9);
const range: StatsQuery = { from: NOW - 6 * HOUR, to: NOW, tz: 0 };
const noop = () => {};

function sites() {
    const db = openDatabase(':memory:');
    db.run(`INSERT INTO links (id, kind, slug, url, created_at, updated_at) VALUES
        (1, 'pixel', 'shop', '', 0, 0), (2, 'pixel', 'store', '', 0, 0)`);
    return db;
}

// Seed page loads, then send reports through the real parser and writer so retries,
// event ages and engagement contribute to the reports just as they do in production.
function history(db: Database) {
    const buffer = new ClickBuffer(db, { shortHost: 's.example', salt: 'synthetic' });
    const insert = db.query(`INSERT INTO clicks
        (view, link_id, ts, visitor_hash, page, via, country, is_bot)
        VALUES (?, ?, ?, ?, ?, 'script', ?, ?)`);
    function view(id: string, ts: number, visitor: string, link = 1, country = 'CA', bot = false) {
        insert.run(id, link, ts, visitor, `/${id}`, country, Number(bot));
    }
    function report(body: string, ts: number, trusted = false) {
        const batch = parseEvents(body, ts, trusted);
        if (!batch || !buffer.pushEvents(batch)) throw new Error('Report rejected');
        buffer.flush();
        expect(buffer.unsaved).toBe(0);
    }
    function visit(v: string, s: string, d: number, ts: number, ...names: string[]) {
        const e = names.map((n, i) => ({ i: `event-${i}`, n }));
        report(JSON.stringify({ v, s, d, e }), ts);
    }
    function buy(v: string, i: string, value: number, currency: string) {
        const e = [{ i, n: 'checkout_completed', p: { value, currency } }];
        report(JSON.stringify({ v, e }), NOW, true);
    }
    return { view, report, visit, buy, stats: new Stats(db) };
}

test('the collector rolls a visit over at 30 minutes of inactivity, even across a clock change', () => {
    using db = sites();
    const { view, report, stats } = history(db);
    const storage = new Map<string, string>();
    let nextId = 0;
    function open(id: string, ts: number, blocked = false) {
        view(id, ts, 'reader');
        let now = ts;
        let hide = noop;
        runInNewContext(collectorJs(id, '/_/events', 'shop', true), {
            Date: { now: () => now },
            performance: { now: () => now - ts },
            crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(++nextId) },
            localStorage: blocked
                ? undefined
                : {
                      getItem: (key: string) => storage.get(key) ?? null,
                      setItem: (key: string, value: string) => storage.set(key, value)
                  },
            document: { visibilityState: 'visible', addEventListener: noop },
            window: {
                addEventListener(name: string, fn: () => void) {
                    if (name === 'pagehide') hide = fn;
                }
            },
            setTimeout: noop,
            clearTimeout: noop,
            navigator: {
                sendBeacon(_: string, body: string) {
                    report(body, now);
                    return true;
                }
            }
        });
        now += 1000;
        hide();
    }
    const first = Date.parse('2026-11-01T01:45:00-04:00');
    const second = first + HOUR / 2 - 1;
    const third = second + HOUR / 2;
    open('first', first);
    open('second', second);
    open('third', third);
    open('blocked1', third + 2000, true);
    open('blocked2', third + 4000, true);

    expect(stats.summary(range)).toMatchObject({ clicks: 5, visitors: 1 });
    expect(stats.behavior(range).totals).toEqual({
        sessions: 4,
        pagesPerSession: 5 / 4,
        avgEngagedMs: 5000 / 4,
        bounceRate: 3 / 4
    });
    const ids = stats.history(range).clicks.map(c => c.session);
    expect(ids[4]).toBe(ids[3]);
    expect(new Set(ids.slice(0, 4)).size).toBe(4);

    // Two occurrences of 01:00 in Toronto, one page in the first and four in the second.
    expect(
        stats.timeseries({
            ...range,
            zone: 'America/Toronto',
            from: first,
            to: third + 5000
        }).points
    ).toEqual([
        { t: Date.parse('2026-11-01T01:00:00-04:00'), clicks: 1, visitors: 1 },
        { t: Date.parse('2026-11-01T01:00:00-05:00'), clicks: 4, visitors: 1 }
    ]);
});

// Local midnights expressed independently of the application's time zone conversion.
for (const [season, dates] of [
    [
        'spring',
        [
            '2026-03-07T05:00Z',
            '2026-03-08T05:00Z',
            '2026-03-09T04:00Z',
            '2026-03-10T04:00Z',
            '2026-03-11T04:00Z'
        ]
    ],
    [
        'fall',
        [
            '2026-10-31T04:00Z',
            '2026-11-01T04:00Z',
            '2026-11-02T05:00Z',
            '2026-11-03T05:00Z',
            '2026-11-04T05:00Z'
        ]
    ]
] as const) {
    test(`Toronto daily counts across the ${season} clock change`, () => {
        using db = sites();
        const { view, stats } = history(db);
        const [from, start, next, last, to] = dates;
        view('outside', Date.parse(from) - 1, 'outside');
        view('opening', Date.parse(from), 'a');
        view('early', Date.parse(start), 'a');
        view('late', Date.parse(next) - 1, 'a');
        view('midnight', Date.parse(next), 'b');
        view('closing', Date.parse(to) - 1, 'a');
        view('another', Date.parse(to) - 1, 'b');
        view('excluded', Date.parse(to), 'outside');
        const query = {
            ...range,
            from: Date.parse(from),
            to: Date.parse(to),
            zone: 'America/Toronto'
        };
        expect(stats.timeseries(query)).toEqual({
            interval: 'day',
            points: [
                { t: Date.parse(from), clicks: 1, visitors: 1 },
                { t: Date.parse(start), clicks: 2, visitors: 1 },
                { t: Date.parse(next), clicks: 1, visitors: 1 },
                { t: Date.parse(last), clicks: 2, visitors: 2 }
            ]
        });
        expect(stats.summary(query)).toMatchObject({ clicks: 6, visitors: 2 });
    });
}

test('a fractional UTC offset aligns hourly buckets to the local hour', () => {
    using db = sites();
    const { view, stats } = history(db);
    const from = Date.parse('2026-03-08T00:00:00+05:45');
    view('early', from + HOUR - 1, 'a');
    view('late', from + HOUR, 'a');
    const query = { ...range, from, to: from + 2 * HOUR };
    const expected = [
        { t: from, clicks: 1, visitors: 1 },
        { t: from + HOUR, clicks: 1, visitors: 1 }
    ];
    expect(stats.timeseries({ ...query, zone: 'Asia/Kathmandu' }).points).toEqual(expected);
    expect(stats.timeseries({ ...query, tz: 345 }).points).toEqual(expected);
});

test('only a passive single page below ten seconds bounces, including after stale reports', () => {
    using db = sites();
    const { view, visit, stats } = history(db);
    const ts = NOW - HOUR;
    for (const id of ['short', 'limit', 'action']) view(id, ts, id);
    visit('short', 'a', 9999, ts + 9999, 'product_viewed');
    visit('limit', 'b', 10_000, ts + 10_000);
    visit('limit', 'b', 5000, ts + 5000);
    visit('action', 'c', 0, ts, 'button_click');
    expect(stats.behavior(range).totals).toEqual({
        sessions: 3,
        pagesPerSession: 1,
        avgEngagedMs: 19_999 / 3,
        bounceRate: 1 / 3
    });
    expect(stats.summary({ ...range, q: 'engaged:>=10' }).clicks).toBe(1);
});

test('the latest checkout start must be over an hour old, even after delayed retries', () => {
    using db = sites();
    const { view, report } = history(db);
    const opened = NOW - 2 * HOUR;
    for (const [id, age] of [
        ['left', HOUR + 1],
        ['limit', HOUR],
        ['recent', HOUR - 1]
    ] as const) {
        view(id, opened, id);
        const e = [{ i: 'start', n: 'checkout_started', a: age }];
        // An older start in the same visit must not age the recent checkout.
        if (id === 'recent') e.push({ i: 'earlier', n: 'checkout_started', a: 2 * HOUR });
        const body = JSON.stringify({ v: id, s: id, d: 5000, e });
        report(body, NOW);
        report(body, NOW + 1000);
    }
    const at = (now: number) => behavior(db, whereClause(range), null, now);
    expect(at(NOW).funnel).toMatchObject({
        reachedCheckout: 3,
        completed: 0,
        abandoned: 1,
        inProgress: 2
    });
    expect(at(NOW + 1).funnel).toMatchObject({ abandoned: 2, inProgress: 1 });
    expect(at(NOW + 2).funnel).toMatchObject({ abandoned: 3, inProgress: 0 });
    expect(at(NOW).events).toEqual([
        { value: 'checkout_started', url: null, count: 4, sessions: 3 }
    ]);
});

test('two pixels sharing browser storage have independent visits and checkout outcomes', () => {
    using db = sites();
    const { view, visit, buy, stats } = history(db);
    const opened = NOW - 2 * HOUR;
    view('one', opened, 'alice');
    view('two', opened, 'alice', 2);
    for (const id of ['one', 'two']) {
        visit(id, 'shared', 5000, opened + 5000, 'product_added_to_cart', 'checkout_started');
    }
    buy('one', 'order', 100, 'USD');

    const combined = behavior(db, whereClause(range), null, NOW);
    expect(combined.totals).toEqual({
        sessions: 2,
        pagesPerSession: 1,
        avgEngagedMs: 5000,
        bounceRate: 0
    });
    expect(combined.funnel).toEqual({
        sessions: 2,
        addedToCart: 2,
        reachedCheckout: 2,
        completed: 1,
        abandoned: 1,
        inProgress: 0,
        unmatchedOrders: 0,
        revenue: [{ currency: 'USD', amount: 100, orders: 1 }]
    });
    expect(combined.cart).toEqual([{ value: null, url: null, count: 2, sessions: 2 }]);
    expect(
        stats.history({ ...range, q: 'event:=checkout_completed' }).clicks.map(c => c.page)
    ).toEqual(['/one']);

    // A later payment on the second site may reuse the first site's order id.
    buy('two', 'order', 250, 'usd');
    const paid = stats.behavior(range);
    expect(paid.funnel).toMatchObject({
        completed: 2,
        abandoned: 0,
        revenue: [{ currency: 'USD', amount: 350, orders: 2 }]
    });
    expect(paid.events.find(e => e.value === 'checkout_completed')).toMatchObject({
        count: 2,
        sessions: 2
    });
});

test('orders count once per pixel, revenue splits by currency and completions count visits', () => {
    using db = sites();
    const { view, visit, buy, stats } = history(db);
    const ts = NOW - 3 * HOUR;
    view('cart', ts, 'alice');
    view('paid', ts + 60_000, 'alice');
    view('other', ts, 'bob');
    visit('cart', 'buyer', 5000, ts + 5000, 'product_added_to_cart', 'checkout_started');
    visit('paid', 'buyer', 3000, ts + 63_000);
    visit('other', 'visitor', 5000, ts + 5000, 'checkout_completed');
    buy('paid', 'order1', 1099, 'usd');
    buy('paid', 'order1', 1099, 'USD');
    buy('cart', 'order1', 9999, 'CAD');
    buy('paid', 'order2', 101, 'USD');
    buy('paid', 'order3', 800, 'cad');

    // Orders arrive at the exclusive end of the range. Their views are in range.
    const paid = { ...range, q: 'event:=checkout_completed' };
    expect(stats.history(paid).clicks.map(c => c.page)).toEqual(['/paid', '/cart']);
    expect(stats.behavior(range).funnel).toEqual({
        sessions: 2,
        addedToCart: 1,
        reachedCheckout: 1,
        completed: 1,
        abandoned: 0,
        inProgress: 0,
        unmatchedOrders: 0,
        revenue: [
            { currency: 'USD', amount: 1200, orders: 2 },
            { currency: 'CAD', amount: 800, orders: 1 }
        ]
    });
    // A page selection hides the sale but must not make the visit abandoned.
    const cart = { ...range, q: 'event:=checkout_completed page:=/cart' };
    expect(behavior(db, whereClause(cart), null, NOW).funnel).toEqual({
        sessions: 1,
        addedToCart: 1,
        reachedCheckout: 1,
        completed: 0,
        abandoned: 0,
        inProgress: 0,
        unmatchedOrders: 0,
        revenue: []
    });
    expect(
        stats.summary({ ...range, q: 'event:checkout_started -event:checkout_completed' }).clicks
    ).toBe(0);
});

test('orders without a session stay with their own view and never create tracked sessions', () => {
    using db = sites();
    const { view, buy, stats } = history(db);
    for (const id of ['first', 'next', 'unpaid']) view(id, NOW - HOUR, 'same');
    buy('first', 'a', 0, 'USD');
    buy('first', 'b', 500, 'USD');
    buy('next', 'c', 100, 'USD');
    const result = stats.behavior(range);
    expect(result.totals.sessions).toBe(0);
    expect(result.funnel).toMatchObject({
        sessions: 0,
        reachedCheckout: 0,
        completed: 0,
        unmatchedOrders: 3,
        revenue: [{ currency: 'USD', amount: 600, orders: 3 }]
    });
    expect(result.events).toEqual([
        { value: 'checkout_completed', url: null, count: 3, sessions: 0 }
    ]);
    expect(stats.history({ ...range, q: '-has:event' }).clicks.map(c => c.page)).toEqual([
        '/unpaid'
    ]);
});

test('checkout steps count only tracked sessions while sales include unmatched orders', () => {
    using db = sites();
    const { view, visit, buy, report, stats } = history(db);
    const ts = NOW - 2 * HOUR;
    view('landing', ts, 'reader');
    visit('landing', 'tracked', 1000, ts);
    view('unreported', ts, 'buyer');
    const e = [
        { i: 'cart', n: 'product_added_to_cart' },
        { i: 'start', n: 'checkout_started' }
    ];
    report(JSON.stringify({ v: 'unreported', e }), ts);
    expect(stats.behavior(range).funnel).toMatchObject({
        sessions: 1,
        addedToCart: 0,
        reachedCheckout: 0,
        abandoned: 0,
        inProgress: 0
    });
    buy('unreported', 'order', 500, 'USD');
    expect(stats.behavior(range).funnel).toEqual({
        sessions: 1,
        addedToCart: 0,
        reachedCheckout: 0,
        completed: 0,
        abandoned: 0,
        inProgress: 0,
        unmatchedOrders: 1,
        revenue: [{ currency: 'USD', amount: 500, orders: 1 }]
    });
    // A delayed browser report can still associate the order with its own visit.
    visit('unreported', 'buyer', 2000, ts);
    expect(stats.behavior(range).funnel).toMatchObject({
        sessions: 2,
        addedToCart: 1,
        reachedCheckout: 1,
        completed: 1,
        unmatchedOrders: 0
    });
});

test('filters select the same views for totals, charts, top pages, visits, history and CSV', () => {
    using db = sites();
    const { view, visit, buy, stats } = history(db);
    const from = NOW - HOUR - 60_000;
    const to = NOW - HOUR + 60_000;
    // Tied timestamps and out-of-order inserts exercise the CSV cursor at page size 1.
    view('before', from - 1, 'a');
    view('landing', from, 'a');
    view('checkout', to - 1, 'a', 1, 'US');
    view('left', from, 'b', 1, 'US');
    view('robot', from, 'bot', 1, 'CA', true);
    view('after', to, 'b');
    view('elsewhere', from, 'a', 2);
    visit('before', 'sale', 0, from - 1);
    visit('landing', 'sale', 3000, from + 3000);
    visit('checkout', 'sale', 0, to - 1, 'checkout_started');
    visit('left', 'left', 1000, from + 1000, 'checkout_started');
    visit('robot', 'robot', 0, from);
    buy('checkout', 'real', 125, 'CAD');
    buy('robot', 'fake', 900, 'USD');
    const base = { ...range, from, to, link: 1 };
    const cases: [Partial<StatsQuery>, string[], number, number][] = [
        [{}, ['checkout', 'left', 'landing'], 2, 1],
        [{ bots: true }, ['checkout', 'robot', 'left', 'landing'], 3, 2],
        [{ q: 'is:bot' }, ['robot'], 1, 1],
        [{ q: 'event:=checkout_completed' }, ['checkout', 'landing'], 1, 1],
        [{ q: 'event:checkout_started -event:checkout_completed' }, ['left'], 1, 0],
        [{ q: 'country:=CA country:=US page:=/left' }, ['left'], 1, 0],
        [{ q: 'country:=CA event:=checkout_completed' }, ['landing'], 1, 0],
        [{ q: 'country:=FR' }, [], 0, 0]
    ];
    for (const [opts, names, visitors, completed] of cases) {
        const query = { ...base, ...opts };
        const pages = names.map(name => `/${name}`);
        expect(stats.summary(query)).toMatchObject({ clicks: pages.length, visitors });
        expect(stats.history(query).clicks.map(c => c.page)).toEqual(pages);
        expect(stats.top(query, 'page').rows.map(r => r.value)).toEqual(pages.toSorted());
        const lastHour = Number(names.includes('checkout'));
        expect(stats.timeseries(query).points.map(p => p.clicks)).toEqual([
            pages.length - lastHour,
            lastHour
        ]);
        const result = behavior(db, whereClause(query), null, NOW);
        expect(result.totals.sessions).toBe(visitors);
        expect(result.funnel?.completed ?? 0).toBe(completed);
        // These fixture values contain no CSV delimiters. Only views are exported.
        const [header, ...lines] = [...stats.csvPages(query, 1)];
        const page = header?.split(',').indexOf('page') ?? -1;
        expect(lines.map(line => line.split(',')[page])).toEqual(pages);
    }
    expect(stats.summary(base).previous).toEqual({ clicks: 1, visitors: 1 });
    expect(stats.behavior(base).previous).toEqual({
        sessions: 1,
        pagesPerSession: 1,
        avgEngagedMs: 0,
        bounceRate: 1
    });
});
