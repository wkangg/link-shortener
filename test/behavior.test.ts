import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { savedFilter } from '../src/analytics/search.ts';
import type { BehaviorResponse, ClickHistoryResponse, Link } from '../src/shared/types.ts';
import { testApp } from './helpers.ts';

const KEY = 'events-key-for-tests';
const t = testApp({ env: { EVENTS_KEY: KEY } });
afterAll(() => t.close());

const HOUR = 3_600_000;
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
let pixel: Link;

/** Opens a page as the script tag does; returns the id its events go to. */
async function view(page: string): Promise<string> {
    const u = encodeURIComponent(`https://shop.example${page}`);
    const res = await t.click(`/_/t/shop.js?u=${u}`, { 'user-agent': UA });
    return /\}\)\("([\w-]+)",/.exec(await res.text())?.[1] ?? '';
}

async function report(
    v: string,
    s: string | null,
    d: number | null,
    events: [name: string, props?: object, id?: string][] = [],
    key?: string
) {
    const posted = await fetch(new URL('/_/events', t.app.short.url), {
        method: 'POST',
        headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
        body: JSON.stringify({
            v,
            s,
            d,
            e: events.map(([n, p, i]) => ({ i: i ?? crypto.randomUUID(), n, p }))
        })
    });
    expect(posted.status).toBe(204);
}

const behavior = (extra = '') =>
    t.get<BehaviorResponse>(
        `/api/stats/behavior?link=${pixel.id}&from=${Date.now() - 24 * HOUR}&to=${Date.now() + HOUR}${extra}`
    );

/** The sessions of the page views a search finds. */
async function search(q: string) {
    const res = await t.get<ClickHistoryResponse>(
        `/api/stats/clicks?link=${pixel.id}&from=${Date.now() - 24 * HOUR}&to=${Date.now() + HOUR}&q=${encodeURIComponent(q)}`
    );
    return res.clicks.map(c => c.session).toSorted();
}

beforeAll(async () => {
    const res = await t.api('/api/links', {
        method: 'POST',
        body: JSON.stringify({ kind: 'pixel', title: 'Shop', slug: 'shop' })
    });
    pixel = (await res.json()) as Link;

    // Views are backdated below, so time on the page isn't capped at the test's own speed.
    const bought = [await view('/?utm_source=letter&utm_campaign=launch'), await view('/cart')];
    const left = await view('/cart');
    const paying = await view('/cart');
    const bounced = await view('/');
    t.app.clicks.flush();
    t.db.run('UPDATE clicks SET ts = ts - ?', [2 * HOUR]);

    const [home = '', cart = ''] = bought;
    await report(home, 'buyer', 30_000, [
        ['link_click', { label: 'GitHub', url: 'https://github.com/a' }],
        ['link_click', { label: 'GitHub', url: 'https://github.com/b' }],
        ['search_submitted', { label: 'jazz' }],
        ['product_added_to_cart', { label: 'Jazz', value: 2499, currency: 'USD' }],
        ['checkout_started']
    ]);
    await report(cart, 'buyer', 10_000, [['checkout_started']]);
    // Late and out of order: the time so far never goes down.
    await report(cart, 'buyer', 2000);
    // A page can't claim a purchase; the server can, and a retry is stored once.
    await report(left, 'forger', null, [['checkout_completed', { value: 1, currency: 'USD' }]]);
    const order: [string, object, string] = [
        'checkout_completed',
        { value: 3000, currency: 'usd' },
        'cs_1'
    ];
    // Its id may already be another event's, and it may be reported for another of its views.
    await report(cart, null, null, [['payment_seen', {}, 'cs_1'], order], KEY);
    await report(cart, null, null, [order], KEY);
    await report(home, null, null, [order], KEY);

    await report(left, 'leaver', 20_000, [['product_added_to_cart'], ['checkout_started']]);
    await report(paying, 'payer', 20_000, [['checkout_started']]);
    await report(bounced, 'bouncer', 3000, [['product_viewed', { label: 'Jazz' }]]);
    await report('unknown-view', 'ghost', 1000, [['link_click']]);
    t.app.clicks.flush();
    t.db.run(
        `UPDATE events SET ts = ts - ? WHERE click_id IN (SELECT id FROM clicks WHERE session = 'leaver')`,
        [2 * HOUR]
    );
});

describe('site behavior', () => {
    test('sessions, time and bounces', async () => {
        const { totals } = await behavior();
        expect(totals.sessions).toBe(4);
        expect(totals.pagesPerSession).toBe(5 / 4);
        expect(totals.avgEngagedMs).toBe((40_000 + 20_000 + 20_000 + 3000) / 4);
        // product_viewed is sent by the page, so it doesn't make the visit engaged.
        expect(totals.bounceRate).toBe(1 / 4);
    });

    test('the checkout funnel tells abandoned from still paying', async () => {
        const { funnel } = await behavior();
        expect(funnel).toEqual({
            sessions: 4,
            addedToCart: 2,
            reachedCheckout: 3,
            completed: 1,
            abandoned: 1,
            inProgress: 1,
            revenue: [{ currency: 'USD', amount: 3000, orders: 1 }]
        });
        // The purchase was on /cart, but the visit still bought.
        const home = await behavior(`&q=${encodeURIComponent('page:=/')}`);
        expect(home.funnel).toMatchObject({ reachedCheckout: 1, abandoned: 0, inProgress: 0 });
    });

    test('a purchase retried on both pages counts once for the landing campaign', async () => {
        const expected = [
            {
                source: 'letter',
                campaign: 'launch',
                sessions: 1,
                buyers: 1,
                conversionRate: 1,
                orders: 1,
                revenue: [{ currency: 'USD', amount: 3000, orders: 1 }]
            }
        ];
        // A filter can match just the landing, just checkout, or both pages.
        for (const filter of [
            '&q=utm_campaign:=launch',
            '&q=page:=/cart%20session:=buyer',
            '&q=session:=buyer'
        ]) {
            const { campaigns } = await behavior(filter);
            expect(campaigns).toEqual(expected);
        }
    });

    test('links with the same text stay apart; searches and carts are listed', async () => {
        const b = await behavior();
        expect(b.links.map(l => [l.value, l.url, l.count])).toEqual([
            ['GitHub', 'https://github.com/a', 1],
            ['GitHub', 'https://github.com/b', 1]
        ]);
        expect(b.searches.map(s => s.value)).toEqual(['jazz']);
        expect(b.cart.map(s => s.value).toSorted()).toEqual(['Jazz', null]);
        expect(b.pages.find(p => p.page === '/')?.avgEngagedMs).toBe((30_000 + 3000) / 2);
    });

    test('event: finds whole visits', async () => {
        expect(await search('event:=checkout_completed')).toEqual(['buyer', 'buyer']);
        expect(await search('event:checkout_started -event:checkout_completed')).toEqual([
            'leaver',
            'payer'
        ]);
        expect(await search('engaged:>=30')).toEqual(['buyer']);
        expect(await search('session:=payer')).toEqual(['payer']);
        expect(await search('-has:event')).toEqual([]);
        const { funnel } = await behavior(`&q=${encodeURIComponent('event:=checkout_completed')}`);
        expect(funnel).toMatchObject({ sessions: 1, addedToCart: 1, completed: 1 });
    });

    test('event: stays on its own pixel when two share a session, and out of webhooks', async () => {
        await t.api('/api/links', {
            method: 'POST',
            body: JSON.stringify({ kind: 'pixel', title: 'Other', slug: 'other' })
        });
        const res = await t.click(
            `/_/t/other.js?u=${encodeURIComponent('https://shop.example/')}`,
            { 'user-agent': UA }
        );
        const other = /\}\)\("([\w-]+)",/.exec(await res.text())?.[1] ?? '';
        await report(other, 'payer', 1000, [['only_there']]);
        t.app.clicks.flush();
        expect(t.db.query(`SELECT 1 FROM events WHERE name = 'only_there'`).all()).toHaveLength(1);
        expect(await search('event:=only_there')).toEqual([]);
        expect(() => savedFilter('-is:bot has:event')).toThrow('event');
        expect(() => savedFilter('event:link_click')).toThrow('event');
        expect(() => savedFilter('engaged:>=30')).toThrow('engaged');
    });

    test('a page can store only so many events', async () => {
        const v = await view('/flood');
        for (let i = 0; i < 26; i++) {
            await report(
                v,
                'flood',
                0,
                Array.from({ length: 20 }, () => ['spam'])
            );
        }
        t.app.clicks.flush();
        expect(t.db.query(`SELECT COUNT(*) AS n FROM events WHERE name = 'spam'`).get()).toEqual({
            n: 500
        });
    });

    test("a server's report is saved before it's answered, or refused", async () => {
        const v = await view('/paid');
        const send = async (i: string) => {
            const res = await fetch(new URL('/_/events', t.app.short.url), {
                method: 'POST',
                headers: { authorization: `Bearer ${KEY}` },
                body: JSON.stringify({ v, e: [{ i, n: 'refund_sent' }] })
            });
            const saved = t.db.query('SELECT 1 FROM events WHERE event_id = ?').all(i).length;
            return [res.status, saved];
        };
        expect(await send('r1')).toEqual([204, 1]);
        t.db.run(
            `CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END`
        );
        expect(await send('r2')).toEqual([503, 0]);
        t.db.run('DROP TRIGGER full');
        // It's still queued, and sending it again stores it once.
        expect(await send('r2')).toEqual([204, 1]);
    });

    test('deleting the pixel deletes its events', async () => {
        expect(await t.status(`/api/links/${pixel.id}`, { method: 'DELETE' })).toBe(204);
        expect(
            t.db.query(`SELECT COUNT(*) AS n FROM events WHERE name <> 'only_there'`).get()
        ).toEqual({ n: 0 });
    });
});
