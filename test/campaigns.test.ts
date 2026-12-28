import { afterAll, beforeAll, expect, test } from 'bun:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Stats } from '../src/analytics/stats.ts';
import { Campaigns } from '../src/dashboard/client/components/Campaigns.tsx';
import { openDatabase } from '../src/db/client.ts';
import type { StatsQuery } from '../src/shared/types.ts';

const db = openDatabase(':memory:');
const stats = new Stats(db);
const report = (overrides: Partial<StatsQuery> = {}) =>
    stats.behavior({ link: 1, from: 10, to: 50, tz: 0, filters: [], ...overrides }).campaigns;
const paid = (q: string, vpn = false) =>
    report({ link: 4, q, vpn }).flatMap(r => r.revenue.map(sale => sale.amount));

beforeAll(() => {
    // Insert out of time order. At equal times the lower view id is the landing.
    db.run(`INSERT INTO clicks (id, link_id, session, ts, source, utm_campaign, is_bot) VALUES
        (1, 1, 'a', 20, 'Direct', NULL, 0),
        (2, 1, 'a', 10, 'X', 'launch', 0),
        (3, 1, 'a', 10, 'later', 'ignore', 0),
        (4, 1, 'b', 15, 'X', 'launch', 0),
        (5, 1, 'c', 20, 'Direct', NULL, 0),
        (6, 1, 'c', 21, 'X', 'launch', 0),
        (7, 1, NULL, 25, 'X', 'launch', 0),
        (8, 1, NULL, 26, 'Direct', NULL, 0),
        (9, 2, 'a', 1, 'Other', NULL, 0),
        (10, 2, 'a', 22, 'Direct', NULL, 0),
        (11, 1, 'b', 50, 'Direct', NULL, 0),
        (12, 1, 'b', 30, 'Direct', NULL, 1)`);
    db.run(`INSERT INTO events (click_id, name, event_id, ts, currency, value) VALUES
        (1, 'checkout_completed', 'one', 60, 'USD', 100),
        (1, 'checkout_completed', 'two', 60, 'USD', 250),
        (3, 'checkout_completed', 'three', 60, 'JPY', 510),
        (4, 'checkout_started', 'start', 60, 'USD', 350),
        (6, 'checkout_completed', 'four', 60, 'CAD', 0),
        (7, 'checkout_completed', 'five', 60, 'CAD', 123),
        (8, 'checkout_completed', 'six', 60, NULL, 500),
        (10, 'checkout_completed', 'one', 60, 'USD', 999),
        (11, 'checkout_completed', 'late', 60, 'USD', 500),
        (12, 'checkout_completed', 'bot', 60, 'USD', 10)`);
});
afterAll(() => db.close());

test('one buyer per session, all orders by currency and no credit for later tags', () => {
    expect(report()).toEqual([
        {
            source: 'X',
            campaign: 'launch',
            sessions: 2,
            buyers: 1,
            conversionRate: 0.5,
            orders: 3,
            revenue: [
                { currency: 'JPY', amount: 510, orders: 1 },
                { currency: 'USD', amount: 350, orders: 2 }
            ]
        },
        {
            source: 'Direct',
            campaign: null,
            sessions: 1,
            buyers: 1,
            conversionRate: 1,
            orders: 1,
            revenue: [{ currency: 'CAD', amount: 0, orders: 1 }]
        },
        {
            source: null,
            campaign: null,
            sessions: 0,
            buyers: 0,
            conversionRate: null,
            orders: 2,
            revenue: [{ currency: 'CAD', amount: 123, orders: 1 }]
        }
    ]);
});

test('session and order lookups stay on the pixel even with a shared session id', () => {
    expect(report({ link: 2 })).toEqual([
        {
            source: 'Other',
            campaign: null,
            sessions: 1,
            buyers: 1,
            conversionRate: 1,
            orders: 1,
            revenue: [{ currency: 'USD', amount: 999, orders: 1 }]
        }
    ]);
    expect(report({ q: 'session:=missing' })).toEqual([]);
});

test('the panel distinguishes untagged sessions, unknown buyers and unpriced orders', () => {
    const html = renderToStaticMarkup(createElement(Campaigns, { rows: report(), sessions: 3 }));
    expect(html).toContain('launch');
    expect(html).toContain('USD');
    expect(html).toContain('JPY');
    expect(html).toContain('Direct / unknown');
    expect(html).toContain('No campaign');
    expect(html).toContain('No session recorded');
    expect(html).toContain('1 unpriced');
    expect(html).not.toContain('NaN');
    const empty = renderToStaticMarkup(createElement(Campaigns, { rows: [], sessions: 0 }));
    expect(empty).toContain('No sessions or orders');
});

test('view dates and traffic exclusions still apply to orders after selecting sessions', () => {
    const q = 'session:=b';
    expect(report({ q })).toMatchObject([
        { sessions: 1, buyers: 0, orders: 0, conversionRate: 0, revenue: [] }
    ]);
    expect(report({ q, bots: true })).toMatchObject([
        { buyers: 1, orders: 1, revenue: [{ amount: 10 }] }
    ]);
    expect(report({ q: 'is:bot' })).toEqual(report({ q, bots: true }));
    expect(report({ q, to: 51 })).toMatchObject([
        { buyers: 1, orders: 1, revenue: [{ amount: 500 }] }
    ]);
    expect(report({ filters: ['source:X'] }).at(-1)).toMatchObject({ source: null, orders: 1 });
});

test('ruling traffic out in the search leaves out its orders', () => {
    db.run(`INSERT INTO clicks (id, link_id, session, ts, source, is_bot, vpn, abuse_score) VALUES
        (101, 4, 'mixed', 10, 'X', 0, NULL, NULL),
        (102, 4, 'mixed', 11, 'Direct', 1, NULL, NULL),
        (103, 4, 'mixed', 12, 'Direct', 0, 'VPN', NULL),
        (104, 4, 'mixed', 13, 'Direct', 0, NULL, 100)`);
    db.run(`INSERT INTO events (click_id, name, event_id, ts, currency, value)
            SELECT id, 'checkout_completed', 'mixed' || id, 20, 'USD', id FROM clicks
            WHERE id BETWEEN 102 AND 104`);
    expect(paid('')).toEqual([]);
    for (const q of ['-is:bot', '-is:vpn', '-is:relay', '-is:abusive', '-(is:bot || is:vpn)'])
        expect(paid(q)).toEqual([]);
    expect(paid('-is:vpn', true)).toEqual([]);
    // Asking for the traffic, or allowing it in one branch, still counts it.
    expect(paid('is:bot')).toEqual([102]);
    expect(paid('-is:bot || source:X')).toEqual([102]);
    expect(paid('-(is:bot && is:vpn)')).toEqual([102 + 103]);
});

test('the ten largest groups keep all currencies and leave room for unassigned orders', () => {
    db.run(`WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM ids WHERE i < 11)
            INSERT INTO clicks (link_id, session, ts, source, utm_campaign)
            SELECT 3, 'visit' || i, 15, 'source', 'campaign' || i FROM ids`);
    db.run('INSERT INTO clicks (link_id, ts) VALUES (3, 15)');
    db.run(`INSERT INTO events (click_id, name, event_id, ts, currency, value)
            SELECT id, 'checkout_completed', 'paid' || id, 20, 'USD', 100 FROM clicks
            WHERE link_id = 3 AND (session IS NULL OR session = 'visit9')`);
    db.run(`INSERT INTO events (click_id, name, event_id, ts, currency, value)
            SELECT id, 'checkout_completed', 'extra', 20, 'EUR', 250 FROM clicks
            WHERE link_id = 3 AND session = 'visit9'`);
    const rows = report({ link: 3 });
    expect(rows).toHaveLength(11);
    expect(rows[0]).toMatchObject({ campaign: 'campaign9', orders: 2 });
    expect(rows[0]?.revenue).toHaveLength(2);
    expect(rows.at(-1)).toMatchObject({ source: null, orders: 1, conversionRate: null });
});
