// Smoke tests in a real Chromium: the dashboard's main flows, and the tracking script,
// whose probes, beacons and navigation the unit tests can only fake.
// Run with `bun run test:e2e`. The name keeps it out of `bun test`, which needs no browser.
// A failed test leaves a screenshot and a trace in test-results/.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import { type Browser, type BrowserContextOptions, chromium, type Page } from 'playwright';

import { scriptSnippet } from '../../src/dashboard/client/siteSnippet.ts';
import type { Link } from '../../src/shared/types.ts';
import { testApp } from '../helpers.ts';

const RESULTS = path.join(import.meta.dir, '..', '..', 'test-results');
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';
const SAFARI =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

// The tracking script reports to the host it was loaded from, over this origin's protocol.
const t = testApp({ env: { SHORT_ORIGIN: 'http://localhost' } });
const shortOrigin = `http://localhost:${t.app.short.port}`;
const dashOrigin = `http://localhost:${t.app.dash.port}`;

/** Where links lead, and the tracked site. Links can't point at the short host, so not localhost. */
let siteHtml = '';
let siteHeaders: Record<string, string> = {};
const site = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () =>
        new Response(`<!doctype html><title>Landed</title><h1>Landed</h1>${siteHtml}`, {
            headers: { 'Content-Type': 'text/html', ...siteHeaders }
        })
});
const siteOrigin = `http://127.0.0.1:${site.port}`;

/**
 * Well under test:e2e's --timeout, which kills the browser: capturing a page that's
 * stuck in a loop takes about 10 s more.
 */
const DEADLINE_MS = 20_000;

let browser: Browser;
let userAgent = '';

beforeAll(async () => {
    rmSync(RESULTS, { recursive: true, force: true });
    browser = await chromium.launch({
        args: [
            // Nothing leaves this machine, not even through a configured proxy.
            '--proxy-server=direct://',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'
        ]
    });
    // Headless Chrome names itself in its user agent, and bots skip the tracking page.
    const page = await browser.newPage();
    const headless = await page.evaluate(() => navigator.userAgent);
    userAgent = headless.replace('Headless', '');
    await page.close();
});

afterAll(async () => {
    await browser?.close();
    await site.stop(true);
    await t.close();
});

/** Runs a test in its own browser page. Fails on uncaught page errors too. */
async function withPage(
    name: string,
    run: (page: Page) => Promise<void>,
    options: BrowserContextOptions = {}
) {
    const context = await browser.newContext({ userAgent, ...options });
    context.setDefaultTimeout(10_000);
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.stack ?? error.message));
    try {
        await Promise.race([
            run(page),
            Bun.sleep(DEADLINE_MS).then(() => {
                throw new Error(`Not done after ${DEADLINE_MS / 1000} s`);
            })
        ]);
        if (errors.length > 0) throw new Error('Uncaught page errors');
    } catch (error) {
        const file = path.join(RESULTS, name);
        mkdirSync(RESULTS, { recursive: true });
        // Best effort: a crashed page shouldn't hide the real failure.
        await page
            .screenshot({ path: `${file}.png`, fullPage: true, timeout: 3000 })
            .catch(() => {});
        await context.tracing.stop({ path: `${file}.zip` }).catch(() => {});
        console.error(
            `Page: ${page.url()}\nScreenshot and trace (those that could be saved): ${file}.{png,zip}`
        );
        // Often the cause of the failure above.
        if (errors.length > 0) console.error(`Uncaught page errors:\n${errors.join('\n')}`);
        throw error;
    } finally {
        await context.close();
    }
}

async function createLink(body: Record<string, unknown>): Promise<Link> {
    const res = await t.api('/api/links', { method: 'POST', body: JSON.stringify(body) });
    expect(res.status).toBe(201);
    return (await res.json()) as Link;
}

interface Report {
    js: number | null;
    screen: string | null;
    page: string | null;
}

/** The link's only click, once the browser's report for it has arrived. */
async function reportFor(link: Link): Promise<Report> {
    const deadline = Date.now() + 10_000;
    for (;;) {
        t.app.clicks.flush();
        const rows = t.db
            .query<Report, [number]>('SELECT js, screen, page FROM clicks WHERE link_id = ?')
            .all(link.id);
        if (rows.length === 1 && rows[0]?.js) return rows[0];
        if (Date.now() > deadline)
            throw new Error(`No report arrived. Clicks: ${JSON.stringify(rows)}`);
        await Bun.sleep(50);
    }
}

describe('dashboard', () => {
    test('creates, edits and deletes a link', () =>
        withPage('link-crud', async page => {
            await page.goto(`${dashOrigin}/links`);
            await page.getByLabel('Long URL').fill(`${siteOrigin}/first`);
            await page.getByLabel('Custom slug (optional)').fill('smoke');
            await page.getByRole('button', { name: 'Shorten' }).click();

            const row = page.getByRole('listitem').filter({ hasText: `${siteOrigin}/first` });
            await row.waitFor();
            const before = await t.click('/smoke');
            expect(before.headers.get('location')).toBe(`${siteOrigin}/first`);

            await row.getByRole('button', { name: 'Edit', exact: true }).click();
            const editor = page.getByRole('dialog');
            await editor.getByLabel('Destination').fill(`${siteOrigin}/second`);
            await editor.getByLabel('Title').fill('Smoke test');
            await editor.getByRole('button', { name: 'Save changes' }).click();
            await editor.waitFor({ state: 'detached' });

            const edited = page.getByRole('listitem').filter({ hasText: 'Smoke test' });
            await edited.waitFor();
            const after = await t.click('/smoke');
            expect(after.headers.get('location')).toBe(`${siteOrigin}/second`);

            await edited.getByRole('button', { name: 'Edit', exact: true }).click();
            await editor.getByRole('button', { name: 'Delete link' }).click();
            await editor.getByRole('button', { name: 'Delete', exact: true }).click();
            await edited.waitFor({ state: 'detached' });
            const deleted = await t.click('/smoke');
            expect(deleted.status).toBe(404);
        }));

    test('searches click history and removes the filter', () =>
        withPage('history-search', async page => {
            await createLink({ url: siteOrigin, slug: 'history' });
            await t.click('/history', { 'user-agent': FIREFOX });
            await t.click('/history', { 'user-agent': SAFARI });
            t.app.clicks.flush();

            await page.goto(`${dashOrigin}/links/history`);
            const history = page.getByRole('region', { name: 'Click history' });
            const count = history.getByRole('status');
            await count.getByText('2 clicks', { exact: true }).waitFor();

            await history.getByRole('combobox', { name: /search/i }).fill('browser:firefox');
            await count.getByText('1 result', { exact: true }).waitFor();
            const rows = history.locator('tbody tr');
            expect(await rows.count()).toBe(1);
            expect(await rows.textContent()).toContain('Firefox');

            await page.getByRole('button', { name: /^Remove filter/ }).click();
            await count.getByText('2 clicks', { exact: true }).waitFor();
            expect(await rows.count()).toBe(2);
        }));

    test('says why when archiving fails', () =>
        withPage('archive-fails', async page => {
            const link = await createLink({ url: siteOrigin, slug: 'archive' });
            await page.goto(`${dashOrigin}/links/archive`);
            // As from a proxy in front of the API. Only the save; the page still loads.
            let status = 502;
            await page.route(`**/api/links/${link.id}`, route =>
                route.fulfill({ status, contentType: 'text/html', body: '<h1>Not the API</h1>' })
            );
            const archive = page.getByRole('button', { name: 'Archive', exact: true });
            await archive.click();
            await page.getByText('Unexpected answer from the server (502)').waitFor();
            // A sign-in page: not a success either, whatever its status.
            status = 200;
            await archive.click();
            await page.getByText('Unexpected answer from the server (200)').waitFor();
            expect(await t.get<Link>(`/api/links/${link.id}`)).toMatchObject({ archived: false });
        }));
});

describe('tracking page', () => {
    test('speed mode forwards and still reports', () =>
        withPage('speed', async page => {
            const link = await createLink({
                url: `${siteOrigin}/?a=1`,
                slug: 'speed',
                trackDevice: true
            });
            const order: string[] = [];
            page.on('request', request => {
                if (request.url() === `${shortOrigin}/_/signals`) order.push('report');
                if (request.url().startsWith(siteOrigin)) order.push('forward');
            });
            await page.goto(`${shortOrigin}/speed?utm_source=smoke`);
            await page.waitForURL(`${siteOrigin}/?a=1&utm_source=smoke`);
            // By the script, not the fallback meta refresh, which comes after the report.
            expect(order[0]).toBe('forward');
            // A fast destination can cut the slow checks short, but not the synchronous ones.
            const report = await reportFor(link);
            expect(report.screen).toMatch(/^\d+x\d+@/);
        }));

    test('complete mode reports before it forwards', () =>
        withPage('complete', async page => {
            const link = await createLink({
                url: `${siteOrigin}/`,
                slug: 'complete',
                trackDevice: true,
                trackMode: 'complete'
            });
            const order: string[] = [];
            page.on('request', request => {
                if (request.url() === `${shortOrigin}/_/signals`) order.push('report');
                if (request.url() === `${siteOrigin}/`) order.push('forward');
            });
            // Without the fallback meta refresh, so only the script can forward.
            let stripped = false;
            await page.route(`${shortOrigin}/complete`, async route => {
                const response = await route.fetch({ maxRedirects: 0 });
                const html = await response.text();
                const body = html.replace(/<meta http-equiv="refresh"[^>]*>/, '');
                stripped = body !== html;
                await route.fulfill({ response, body });
            });
            await page.goto(`${shortOrigin}/complete`);
            expect(stripped).toBe(true);
            await page.waitForURL(`${siteOrigin}/`);
            expect(order).toEqual(['report', 'forward']);
            const report = await reportFor(link);
            expect(report.screen).toMatch(/^\d+x\d+@/);
        }));

    test('forwards with JavaScript off', () =>
        withPage(
            'no-javascript',
            async page => {
                await createLink({ url: `${siteOrigin}/`, slug: 'nojs', trackDevice: true });
                const res = await page.goto(`${shortOrigin}/nojs`);
                // The tracking page itself, not a plain redirect to the destination.
                expect(res?.url()).toBe(`${shortOrigin}/nojs`);
                await page.waitForURL(`${siteOrigin}/`);
                expect(await page.title()).toBe('Landed');
            },
            { javaScriptEnabled: false }
        ));

    test('a tracked site reports a page view across origins', () =>
        withPage('tracked-site', async page => {
            const pixel = await createLink({ kind: 'pixel', title: 'Site', slug: 'site' });
            siteHtml = scriptSnippet(shortOrigin, 'site');
            await page.goto(`${siteOrigin}/pricing`);
            const report = await reportFor(pixel);
            expect(report.page).toBe('/pricing');
            expect(report.screen).toMatch(/^\d+x\d+@/);
            expect(page.url()).toBe(`${siteOrigin}/pricing`);
            siteHtml = '';
        }));

    test('a tracked site reports a session: links, time on page, queued events', () =>
        withPage('site-events', async page => {
            const pixel = await createLink({ kind: 'pixel', title: 'Shop', slug: 'shop' });
            // Queued before the script loads, like an event on page load.
            siteHtml = `${scriptSnippet(shortOrigin, 'shop')}
                <script>(window.pixelq = window.pixelq || []).push(['product_viewed', { label: 'Jazz' }])</script>
                <a href="/cart?token=secret#top"><b>View  cart</b></a>
                <button data-track="Play video"><span>play</span></button>`;
            const views = () => {
                t.app.clicks.flush();
                return t.db
                    .query<
                        { page: string; session: string | null; engaged_ms: number | null },
                        [number]
                    >('SELECT page, session, engaged_ms FROM clicks WHERE link_id = ? ORDER BY id')
                    .all(pixel.id);
            };
            const until = async (done: () => boolean) => {
                const deadline = Date.now() + 8000;
                while (!done()) {
                    if (Date.now() > deadline) throw new Error(JSON.stringify(views()));
                    await Bun.sleep(50);
                }
            };

            await page.goto(`${siteOrigin}/products/jazz`);
            await page.waitForFunction('window.pixelq && window.pixelq.view');
            await page.evaluate(
                `pixelq.push(['product_added_to_cart', { label: 'Jazz', value: 2499, currency: 'usd' }])`
            );
            await page.click('button span');
            await page.waitForTimeout(400);
            await page.click('a b');
            await page.waitForURL(/\/cart/);
            await until(() => views().length === 2 && views().every(v => v.session !== null));

            const [first, second] = views();
            expect(first?.page).toBe('/products/jazz');
            expect(second?.page).toBe('/cart');
            expect(second?.session).toBe(first?.session as string);
            expect(first?.engaged_ms).toBeGreaterThanOrEqual(400);
            const events = t.db
                .query<
                    { name: string; label: string; value: number | null; props: string | null },
                    [number]
                >(
                    `SELECT e.name, e.label, e.value, e.props FROM events e
                     JOIN clicks c ON c.id = e.click_id
                     WHERE c.link_id = ? AND c.page = '/products/jazz' ORDER BY e.id`
                )
                .all(pixel.id);
            expect(events).toEqual([
                { name: 'product_viewed', label: 'Jazz', value: null, props: null },
                { name: 'product_added_to_cart', label: 'Jazz', value: 2499, props: null },
                { name: 'button_click', label: 'Play video', value: null, props: null },
                {
                    name: 'link_click',
                    label: 'View cart',
                    value: null,
                    props: JSON.stringify({ url: `${siteOrigin}/cart` })
                }
            ]);
            siteHtml = '';

            await page.goto(`${dashOrigin}/pixels/shop`);
            // This browser says it's automated, so its views are hidden by default.
            await page.getByLabel('Include scrapers').check();
            const panel = (name: string) => page.getByRole('region', { name, exact: true });
            await panel('Links pressed').getByText('View cart').waitFor();
            await panel('Checkout').getByText('1 · 100%').first().waitFor();
            // Filtering by an event keeps the whole visit, not only the page it was on.
            const filtered = page.waitForResponse(r => /behavior.*product_added/.test(r.url()));
            await panel('Events').getByRole('button', { name: 'Added to cart' }).click();
            const response = await filtered;
            expect(response.ok()).toBe(true);
            expect(await response.json()).toMatchObject({
                pages: expect.arrayContaining([expect.objectContaining({ page: '/cart' })])
            });
            await panel('Time on page').getByText('/cart').waitFor();
        }));

    // Ad blockers stop beacons to other sites. `localhost` acts as a public suffix.
    for (const [slug, host, reportHost, type] of [
        ['same-host', 'localhost', 'localhost', 'ping'],
        ['sibling', 'www.shop.localhost', 't.shop.localhost', 'ping'],
        ['parent', 'shop.localhost', 't.shop.localhost', 'ping'],
        ['child', 'www.shop.localhost', 'shop.localhost', 'ping'],
        ['other-site', 'shop.localhost', 'other.localhost', 'fetch']
    ] as const) {
        test(`a page on ${host} reports to ${reportHost} by ${type}, also while leaving`, () =>
            withPage(`report-${slug}`, async page => {
                const pixel = await createLink({ kind: 'pixel', title: slug, slug });
                const origin = `http://${host}:${site.port}`;
                const reportOrigin = `http://${reportHost}:${t.app.short.port}`;
                const sent: string[] = [];
                page.on('request', request => {
                    const { origin: to, pathname } = new URL(request.url());
                    if (to === reportOrigin && request.method() === 'POST')
                        sent.push(`${pathname} ${request.resourceType()}`);
                });
                siteHtml = scriptSnippet(reportOrigin, slug);
                const events = page.waitForRequest(`${reportOrigin}/_/events`);
                await page.goto(`${origin}/loaded`);
                await events;
                const report = await reportFor(pixel);
                expect(report.screen).toMatch(/^\d+x\d+@/);
                expect(new Set(sent)).toEqual(new Set([`/_/signals ${type}`, `/_/events ${type}`]));
                // Never finishes loading, so the device checks haven't started on leaving.
                await page.route('**/stuck.png', () => {});
                siteHtml += '<img src="/stuck.png">';
                await page.goto(`${origin}/left`, { waitUntil: 'commit' });
                await page.waitForFunction('window.pixelq && window.pixelq.view');
                siteHtml = '';
                await page.evaluate(`pixelq.push(['leaving']); location.href = '/next'`);
                await page.waitForURL('**/next');
                const left = () => {
                    t.app.clicks.flush();
                    return t.db
                        .query<{ js: number | null; name: string | null }, [number]>(
                            `SELECT c.js, e.name FROM clicks c LEFT JOIN events e ON e.click_id = c.id
                             WHERE c.link_id = ? AND c.page = '/left'`
                        )
                        .all(pixel.id);
                };
                const deadline = Date.now() + 8000;
                while (!(left()[0]?.js && left()[0]?.name) && Date.now() < deadline) {
                    await Bun.sleep(50);
                }
                expect(left()).toEqual([{ js: 1, name: 'leaving' }]);
            }));
    }

    test('an isolated page on another site sends each report once', () =>
        withPage('isolated', async page => {
            const pixel = await createLink({ kind: 'pixel', title: 'Isolated', slug: 'isolated' });
            // It rejects a response without a resource policy, and a rejected report is sent again.
            siteHeaders = { 'Cross-Origin-Embedder-Policy': 'require-corp' };
            siteHtml = scriptSnippet(shortOrigin, 'isolated');
            const sent: string[] = [];
            page.on('request', request => {
                if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);
            });
            const events = page.waitForRequest(`${shortOrigin}/_/events`);
            await page.goto(`${siteOrigin}/isolated`);
            await events;
            const report = await reportFor(pixel);
            expect(report.screen).toMatch(/^\d+x\d+@/);
            // Time for a second try.
            await page.waitForTimeout(500);
            expect(sent.toSorted()).toEqual(['/_/events', '/_/signals']);
            siteHeaders = {};
            siteHtml = '';
        }));

    test('a session lasts while the visitor is active and ends after 30 idle minutes', () =>
        withPage('site-session', async page => {
            const pixel = await createLink({ kind: 'pixel', title: 'Idle', slug: 'idle' });
            siteHtml = `${scriptSnippet(shortOrigin, 'idle')}<p>Hi</p>`;
            // Moves the time pages read, not their timers. Kept across pages, like a real clock.
            await page.addInitScript(`(() => {
                const skew = () => Number(localStorage.getItem('skew')), start = skew();
                const wall = Date.now, mono = performance.now.bind(performance);
                Date.now = () => wall() + skew();
                performance.now = () => mono() + skew() - start;
            })()`);
            const later = (minutes: number) =>
                page.evaluate(
                    `localStorage.setItem('skew', Number(localStorage.getItem('skew')) + ${minutes * 60_000})`
                );
            const open = async (path: string) => {
                await page.goto(`${siteOrigin}${path}`);
                await page.waitForFunction('window.pixelq && window.pixelq.view');
                return page.evaluate<string>(`JSON.parse(localStorage['wksessid']).id`);
            };
            const first = await open('/a');
            for (let i = 1; i <= 4; i++) {
                await later(10);
                await page.mouse.move(i * 10, 10);
            }
            expect(await open('/b')).toBe(first);
            // Coming back to a tab left open doesn't revive the session.
            await later(180);
            await page.mouse.move(50, 50);
            await page.evaluate(`pixelq.push(['back'])`);
            expect(await open('/c')).not.toBe(first);
            const reported = () => {
                t.app.clicks.flush();
                return t.db
                    .query<{ session: string | null }, [number]>(
                        'SELECT session FROM clicks WHERE link_id = ? ORDER BY id'
                    )
                    .all(pixel.id)
                    .map(r => r.session);
            };
            const deadline = Date.now() + 8000;
            while (reported().filter(Boolean).length < 3 && Date.now() < deadline) {
                await Bun.sleep(50);
            }
            expect(reported()).toEqual([first, first, expect.any(String)]);
            expect(reported()[2]).not.toBe(first);
            siteHtml = '';
        }));
});
