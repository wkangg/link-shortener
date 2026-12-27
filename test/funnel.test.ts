import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Stats } from '../src/analytics/stats.ts';
import { FunnelTable } from '../src/dashboard/client/components/Funnel.tsx';
import type { FunnelResponse, StatsQuery } from '../src/shared/types.ts';
import { testApp } from './helpers.ts';

const t = testApp();
afterAll(() => t.close());
const stats = new Stats(t.db);

/** A page view with its events, as [name, time]. Stored in the order given. */
function view(
    session: string | null,
    events: [name: string, ts: number][],
    { link = 1, ts = 10, page = '/', bot = 0 } = {}
) {
    const click = t.db
        .query<{ id: number }, (string | number | null)[]>(
            `INSERT INTO clicks (link_id, session, ts, page, is_bot) VALUES (?, ?, ?, ?, ?) RETURNING id`
        )
        .get(link, session, ts, page, bot);
    for (const [name, at] of events) {
        t.db.run('INSERT INTO events (click_id, name, event_id, ts) VALUES (?, ?, ?, ?)', [
            click?.id ?? 0,
            name,
            crypto.randomUUID(),
            at
        ]);
    }
}

const report = (steps: string[], overrides: Partial<StatsQuery> = {}) =>
    stats.funnel({ link: 1, from: 0, to: 100, tz: 0, filters: [], ...overrides }, steps);
/** Sessions that reached each step. */
const counts = (steps: string[], overrides?: Partial<StatsQuery>) =>
    report(steps, overrides).steps.map(s => s.sessions);

beforeEach(() => {
    t.db.run('DELETE FROM events');
    t.db.run('DELETE FROM clicks');
});

describe('funnel', () => {
    test('counts the sessions that did the events in order, whatever came between', () => {
        view('all', [
            ['view', 1],
            ['other', 2],
            ['cart', 3],
            ['pay', 4]
        ]);
        // Stored out of order, as when a page's report arrives late.
        view('late', [
            ['cart', 5],
            ['view', 2]
        ]);
        view('backwards', [
            ['cart', 1],
            ['view', 2]
        ]);
        view('idle', []);
        expect(report(['view', 'cart', 'pay'])).toEqual({
            names: ['cart', 'view', 'other', 'pay'],
            sessions: 4,
            steps: [
                { name: 'view', sessions: 3 },
                { name: 'cart', sessions: 2 },
                { name: 'pay', sessions: 1 }
            ]
        });
    });

    test('a repeated event counts a session once, and a repeated step needs it again', () => {
        view('twice', [
            ['view', 1],
            ['view', 2],
            ['cart', 3]
        ]);
        view('once', [
            ['view', 1],
            ['cart', 2]
        ]);
        expect(counts(['view', 'cart'])).toEqual([2, 2]);
        expect(counts(['view', 'view', 'cart'])).toEqual([2, 1, 1]);
        expect(counts(['view', 'view', 'view'])).toEqual([2, 1, 0]);
        // The first cart is too early, but another follows.
        view('again', [
            ['cart', 1],
            ['view', 2],
            ['cart', 3]
        ]);
        expect(counts(['view', 'cart'])).toEqual([3, 3]);
    });

    test('a session that misses a step stops there, whatever it did later', () => {
        view('skipped', [
            ['view', 1],
            ['pay', 2]
        ]);
        view('no-start', [
            ['cart', 1],
            ['pay', 2]
        ]);
        expect(counts(['view', 'cart', 'pay'])).toEqual([1, 0, 0]);
        expect(counts(['never_sent', 'view'])).toEqual([0, 0]);
    });

    test('events at the same time count in the order they were stored', () => {
        view('forwards', [
            ['view', 5],
            ['cart', 5]
        ]);
        view('backwards', [
            ['cart', 5],
            ['view', 5]
        ]);
        expect(counts(['view', 'cart'])).toEqual([2, 1]);
        expect(counts(['cart', 'view'])).toEqual([2, 1]);
        // One event can't be two steps.
        expect(counts(['view', 'view'])).toEqual([2, 0]);
    });

    test('steps span the pages of one session, but not sessions or sites', () => {
        view('visit', [['view', 1]]);
        view('visit', [['cart', 2]], { page: '/cart' });
        view('monday', [['view', 1]]);
        view('tuesday', [['cart', 2]]);
        // Two pixels on one origin share the visitor's session id.
        view('shared', [['view', 1]]);
        view('shared', [['cart', 2]], { link: 2 });
        // Never reported a session.
        view(null, [['view', 1]]);
        view(null, [['cart', 2]]);
        expect(report(['view', 'cart'])).toMatchObject({
            sessions: 4,
            steps: [{ sessions: 3 }, { sessions: 1 }]
        });
        expect(report(['view', 'cart'], { link: undefined })).toMatchObject({
            sessions: 5,
            steps: [{ sessions: 3 }, { sessions: 1 }]
        });
        expect(report(['cart'], { link: 2 })).toMatchObject({
            names: ['cart'],
            sessions: 1,
            steps: [{ sessions: 1 }]
        });
    });

    test('only events on page views the filters keep count', () => {
        view('a', [['view', 1]]);
        view('a', [['cart', 2]], { page: '/cart' });
        view('a', [['pay', 3]], { ts: 100 });
        view('bot', [['view', 1]], { bot: 1 });
        const steps = ['view', 'cart', 'pay'];
        expect(counts(steps)).toEqual([1, 1, 0]);
        expect(counts(steps, { to: 101 })).toEqual([1, 1, 1]);
        expect(counts(steps, { q: 'page:=/' })).toEqual([1, 0, 0]);
        expect(counts(steps, { q: 'event:=cart' })).toEqual([1, 1, 0]);
        expect(report(steps, { bots: true })).toMatchObject({
            sessions: 2,
            steps: [{ sessions: 2 }, { sessions: 1 }, { sessions: 0 }]
        });
    });

    test('with no data every step is 0', () => {
        const none = { names: [], sessions: 0, steps: [{ name: 'view', sessions: 0 }] };
        expect(report(['view'])).toEqual(none);
        view('quiet', []);
        expect(report(['view'])).toEqual({ ...none, sessions: 1 });
        expect(report([])).toEqual({ names: [], sessions: 1, steps: [] });
    });

    test('the API keeps the order and repeats of steps, and refuses bad ones', async () => {
        view('a', [
            ['cart', 1],
            ['view', 2],
            ['cart', 3]
        ]);
        const url = '/api/stats/funnel?link=1&from=0&to=100';
        const { steps } = await t.get<FunnelResponse>(`${url}&step=cart&step=view&step=cart`);
        expect(steps).toEqual([
            { name: 'cart', sessions: 1 },
            { name: 'view', sessions: 1 },
            { name: 'cart', sessions: 1 }
        ]);
        expect(await t.status(url)).toBe(200);
        expect(await t.status(`${url}&step=Not%20a%20name`)).toBe(400);
        expect(await t.status(url + '&step=a'.repeat(10))).toBe(200);
        expect(await t.status(url + '&step=a'.repeat(11))).toBe(400);
    });
});

const render = (data: FunnelResponse, steps = data.steps.map(s => s.name), stale = false) =>
    renderToStaticMarkup(
        createElement(FunnelTable, { data, names: data.names, steps, stale, onChange: () => {} })
    );
/** The text of each step's cells after its picker. */
const cells = (html: string) =>
    [...html.matchAll(/<\/button><\/div><\/th>(.*?)<\/tr>/g)].map(row =>
        [...(row[1] ?? '').matchAll(/<td>(.*?)<\/td>/g)].map(cell =>
            (cell[1] ?? '').replaceAll(/<[^>]*>/g, '')
        )
    );

describe('funnel table', () => {
    const data: FunnelResponse = {
        names: ['view', 'cart', 'pay'],
        sessions: 8,
        steps: [
            { name: 'view', sessions: 4 },
            { name: 'cart', sessions: 1 }
        ]
    };

    test('shows conversion from all sessions and from the step before, and drop-offs', () => {
        expect(cells(render(data))).toEqual([
            ['4', '50%', '50%', '4 (50%)'],
            ['1', '12.5%', '25%', '3 (75%)']
        ]);
    });

    test('while new steps load, only those after the change lose their numbers', () => {
        expect(cells(render(data, ['view', 'pay', 'cart']))).toEqual([
            ['4', '50%', '50%', '4 (50%)'],
            ['…', '', '', ''],
            ['…', '', '', '']
        ]);
    });

    test('numbers for earlier filters are marked while the new ones load', () => {
        expect(render(data)).toContain('data-stale="false"');
        expect(render(data, ['view', 'cart'], true)).toContain('data-stale="true"');
    });

    test('after a failed load the steps can still be changed, without numbers', () => {
        const { names } = data;
        const html = renderToStaticMarkup(
            createElement(FunnelTable, { data: undefined, names, steps: ['cart'], onChange() {} })
        );
        expect(cells(html)).toEqual([['–', '', '', '']]);
        expect(html).toContain('aria-label="Remove step 1"');
        expect(html).toContain('<option value="pay">Pay</option>');
        expect(html).toContain('aria-label="Add a step"');
    });

    test('no data divides by nothing, and picked names stay without it', () => {
        const none = { names: [], sessions: 0, steps: [{ name: 'view', sessions: 0 }] };
        const html = render(none);
        expect(cells(html)).toEqual([['0', '–', '–', '0 (–)']]);
        expect(html).not.toContain('NaN');
        expect(html).toContain('<option value="view" selected="">View</option>');
        expect(render({ names: [], sessions: 0, steps: [] })).toContain('No events yet');
    });
});
