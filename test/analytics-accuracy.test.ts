import type { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { behavior } from '../src/analytics/behavior.ts';
import { ClickBuffer } from '../src/analytics/clicks.ts';
import { Stats, whereClause } from '../src/analytics/stats.ts';
import { openDatabase } from '../src/db/client.ts';
import { parseEvents } from '../src/redirect/events.ts';
import type { StatsQuery } from '../src/shared/types.ts';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 1, 9);
const range: StatsQuery = { from: NOW - 6 * HOUR, to: NOW, filters: [], tz: 0 };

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
