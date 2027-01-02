// Smoke tests in a real Chromium: the dashboard's main flows, and the tracking script,
// whose probes, beacons and navigation the unit tests can only fake.
// Run with `bun run test:e2e`. The name keeps it out of `bun test`, which needs no browser.
// A failed test leaves a screenshot and a trace in test-results/.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';

import jsQR from 'jsqr';
import {
    type Browser,
    type BrowserContextOptions,
    chromium,
    type Page,
    type Response
} from 'playwright';

import { scriptSnippet } from '../../src/dashboard/client/siteSnippet.ts';
import type { Link, WebhookEndpoint } from '../../src/shared/types.ts';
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
const site = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: req =>
        new Response(`<!doctype html><title>Landed</title><h1>Landed</h1>${siteHtml}`, {
            headers: {
                'Content-Type': 'text/html',
                ...(req.url.endsWith('/isolated') && {
                    'Cross-Origin-Embedder-Policy': 'require-corp'
                })
            }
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
        if (errors.length > 0) console.error(`Uncaught page errors:\n${errors.join('\n')}`);
        throw error;
    } finally {
        siteHtml = '';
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

async function reported<Row>(link: Link, sql: string, done: (rows: Row[]) => boolean) {
    const deadline = Date.now() + 10_000;
    for (;;) {
        t.app.clicks.flush();
        const rows = t.db.query<Row, [number]>(sql).all(link.id);
        if (done(rows)) return rows;
        if (Date.now() > deadline)
            throw new Error(`No report arrived. Rows: ${JSON.stringify(rows)}`);
        await Bun.sleep(50);
    }
}

async function reportFor(link: Link): Promise<Report> {
    const [report] = await reported<Report>(
        link,
        'SELECT js, screen, page FROM clicks WHERE link_id = ?',
        rows => rows.length === 1 && Boolean(rows[0]?.js)
    );
    return report as Report;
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

    test('draws a handwritten QR code that scans, and remembers its options', () =>
        withPage('qr-handwritten', async page => {
            await createLink({ slug: 'doodle', url: siteOrigin });
            await page.goto(`${dashOrigin}/links`);
            await page.getByRole('button', { name: 'QR', exact: true }).click();
            const dialog = page.getByRole('dialog');
            await dialog.getByLabel('Style').selectOption('handwritten');
            const target = await dialog.getByText('Opens').locator('code').textContent();
            await dialog.getByLabel('Your words').fill('try 🍕 漢 ❤️');
            // Exact, so the pizza isn't among what it can't write.
            await dialog.getByText('Can’t draw 漢, so it’s left out.', { exact: true }).waitFor();
            const save = dialog.getByRole('button', { name: 'Download PNG' });
            const downloading = page.waitForEvent('download');
            // Waits for the drawing: the button is off until it matches the words.
            await save.click();
            const file = await downloading;
            const bytes = await Bun.file(await file.path()).bytes();
            const png = `data:image/png;base64,${bytes.toBase64()}`;
            // Still not listed after the drawing, when the font has had its say.
            await dialog.getByText('Can’t draw 漢, so it’s left out.', { exact: true }).waitFor();
            const { side, pixels } = await page.evaluate(async src => {
                const img = new Image();
                img.src = src;
                await img.decode();
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = img.width;
                const ctx = canvas.getContext('2d');
                ctx?.drawImage(img, 0, 0);
                const data = ctx?.getImageData(0, 0, img.width, img.width).data ?? [];
                return { side: img.width, pixels: [...data] };
            }, png);
            expect(jsQR(new Uint8ClampedArray(pixels), side, side)?.data).toBe(target ?? '');

            const preview = dialog.getByRole('img', { name: /^QR code that opens/ });
            const before = await preview.getAttribute('src');
            await dialog.getByRole('button', { name: 'Redraw' }).click();
            // A trial click waits for the button to be on again, when the new drawing is ready.
            await dialog.locator('.qr-preview[aria-busy="true"]').waitFor();
            await save.click({ trial: true });
            expect(await preview.getAttribute('src')).not.toBe(before);

            const unmarked = await preview.getAttribute('src');
            await dialog.getByRole('button', { name: 'Show squares' }).click();
            expect(await preview.getAttribute('src')).not.toBe(unmarked);
            await dialog.getByRole('button', { name: 'Hide squares' }).click();
            expect(await preview.getAttribute('src')).toBe(unmarked);

            await dialog.getByLabel('Detail').selectOption({ label: '21 × 21 squares' });
            await dialog.getByText('need more detail, so the code is').waitFor();

            await page.reload();
            await page.getByRole('button', { name: 'QR', exact: true }).click();
            await dialog.getByLabel('Style').selectOption('handwritten');
            expect(await dialog.getByLabel('Your words').inputValue()).toBe('try 🍕 漢 ❤️');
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

/** A phone as narrow as WCAG's reflow test. */
const PHONE = { viewport: { width: 320, height: 640 }, reducedMotion: 'reduce' } as const;
const STILL = { reducedMotion: 'reduce' } as const;

/** The focused element's text, or its tag when focus was lost to the page. */
const focused = (page: Page) =>
    page.evaluate<string>(
        `document.activeElement === document.body ? 'BODY' : document.activeElement.getAttribute('aria-label') || document.activeElement.textContent || document.activeElement.placeholder`
    );

/** An error clears as soon as a retry starts, so tests also check that the retry worked. */
const loaded = (res: Response) => res.ok() && res.url().endsWith('/api/webhooks');

const failWith = (error: string) => ({ status: 503, json: { error } });

describe('dashboard on a small screen', () => {
    test('nothing scrolls the page or its dialogs sideways', () =>
        withPage(
            'small-screen',
            async page => {
                const slug = `long-${'w'.repeat(50)}`;
                await createLink({ url: `${siteOrigin}/${'path/'.repeat(40)}`, slug });
                const hook = await t.api('/api/webhooks', {
                    method: 'POST',
                    body: JSON.stringify({ url: `https://hooks.example/${'x'.repeat(80)}` })
                });
                expect(hook.status).toBe(201);

                for (const path of ['/', '/links', '/pixels', `/links/${slug}`, '/settings']) {
                    await page.goto(`${dashOrigin}${path}`);
                    await page.locator('main').waitFor();
                    await page.waitForLoadState('networkidle');
                    // A stable scrollbar gutter can leave less than the full viewport for content.
                    const overflow = await page.evaluate(() => {
                        window.scrollTo({
                            left: document.documentElement.scrollWidth,
                            behavior: 'instant'
                        });
                        return window.scrollX;
                    });
                    expect({ path, overflow }).toEqual({ path, overflow: 0 });
                }

                const dialog = page.getByRole('dialog');
                const dialogOverflow = () =>
                    dialog.evaluate(el => {
                        const { scrollWidth, clientWidth } = el as unknown as {
                            scrollWidth: number;
                            clientWidth: number;
                        };
                        return scrollWidth - clientWidth;
                    });
                await page.getByRole('button', { name: 'Send test' }).click();
                await page.getByText('Test event queued').waitFor();
                await page.getByRole('button', { name: 'Delivery log' }).click();
                await dialog.getByRole('table').waitFor();
                expect(await dialogOverflow()).toBe(0);

                await page.goto(`${dashOrigin}/links/${slug}`);
                await page.getByRole('button', { name: 'Webhooks' }).click();
                await dialog.getByRole('checkbox').waitFor();
                expect(await dialogOverflow()).toBe(0);
            },
            PHONE
        ));

    test('a long toast stays on screen', () =>
        withPage(
            'long-toast',
            async page => {
                const slug = `toast-${'w'.repeat(50)}`;
                await createLink({ url: siteOrigin, slug });
                await page.addInitScript(
                    `Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } })`
                );
                await page.goto(`${dashOrigin}/links/${slug}`);
                await page.getByRole('button', { name: 'Copy', exact: true }).click();
                const box = await page.getByText(/^Copied /).boundingBox();
                expect(box?.x).toBeGreaterThanOrEqual(0);
                expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
            },
            PHONE
        ));

    test('a suggestion keeps its value beside a long hint', () =>
        withPage(
            'long-hint',
            async page => {
                await createLink({
                    url: siteOrigin,
                    slug: 'hinted',
                    title: 'long title '.repeat(15)
                });
                await page.goto(`${dashOrigin}/links`);
                await page.getByRole('combobox', { name: 'Search links' }).fill('slug:hint');
                const option = page.getByRole('option').getByText('hinted');
                await option.waitFor();
                const box = await option.boundingBox();
                expect(box?.width).toBeGreaterThan(40);
            },
            PHONE
        ));

    test('the chart fits large numbers and its tooltip', () =>
        withPage(
            'large-chart',
            async page => {
                await page.addInitScript(`{
                    globalThis.labels = [];
                    const draw = CanvasRenderingContext2D.prototype.fillText;
                    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
                        labels.push([text, this.measureText(text).width / devicePixelRatio]);
                        return draw.call(this, text, ...rest);
                    };
                }`);
                await page.route('**/api/stats/timeseries*', async route => {
                    const response = await route.fetch();
                    const json = (await response.json()) as { points: object[] };
                    json.points = json.points.map(p => ({
                        ...p,
                        clicks: 123_456_789,
                        visitors: 98_765_432
                    }));
                    await route.fulfill({ json });
                });
                await page.goto(`${dashOrigin}/`);
                const plot = page.locator('.u-over');
                await plot.scrollIntoViewIfNeeded();
                const labels = await page.evaluate<[string, number][]>('labels');
                expect(labels.some(([text]) => text === '100M')).toBe(true);
                // The y axis is 44 px wide, with 10 px between its labels and the plot.
                expect(labels.filter(([text, width]) => /^\d/.test(text) && width > 44)).toEqual(
                    []
                );

                const size = await plot.boundingBox();
                await plot.hover({ position: { x: (size?.width ?? 0) - 2, y: 50 } });
                await page.locator('.chart-tooltip').waitFor();
                const tip = await page.locator('.chart-tooltip').boundingBox();
                const card = await page.locator('.chart').boundingBox();
                if (!tip || !card) throw new Error('The tooltip or chart is hidden');
                expect(tip.x + tip.width).toBeLessThanOrEqual(card.x + card.width);
            },
            PHONE
        ));

    test('a webhook error is scrolled into view', () =>
        withPage(
            'webhook-error',
            async page => {
                await page.goto(`${dashOrigin}/settings`);
                await page.getByRole('button', { name: 'Add webhook' }).click();
                const dialog = page.getByRole('dialog');
                const filter = dialog.getByRole('combobox', { name: 'Filter clicks' });
                await dialog.getByLabel('URL').fill('https://hooks.example');
                // Has suggestions, which would open over the error.
                await filter.fill('is:nope ');
                await page.keyboard.press('Enter');
                await dialog.getByRole('alert').waitFor();
                expect(await focused(page)).toBe('Filter clicks');
                expect(await dialog.getByRole('listbox').count()).toBe(0);
                await dialog.getByRole('button', { name: 'Add webhook' }).click();
                await dialog.getByRole('alert').waitFor();
                expect(await focused(page)).toBe('Filter clicks');
                expect(await dialog.getByRole('listbox').count()).toBe(0);
                await filter.fill('');

                await dialog.getByLabel('URL').fill('https://me:pass@hooks.example');
                await dialog.getByRole('button', { name: 'Add webhook' }).click();
                // Under the URL, at the top of a dialog taller than the screen.
                const error = dialog
                    .locator('.field', { hasText: 'URL' })
                    .getByRole('alert')
                    .first();
                await error.waitFor();
                const box = await error.boundingBox();
                expect(box?.y).toBeGreaterThanOrEqual(0);
                expect(box?.y).toBeLessThan(640);
                expect(
                    await dialog
                        .getByLabel('URL')
                        .evaluate(el => el === el.ownerDocument.activeElement)
                ).toBe(true);
            },
            PHONE
        ));
});

describe('dashboard keyboard focus', () => {
    test('stays on the pager and on Show more while they load', () =>
        withPage(
            'focus-paging',
            async page => {
                const link = await createLink({ url: siteOrigin, slug: 'paged' });
                for (let i = 0; i < 51; i++) {
                    await createLink({ url: siteOrigin, slug: `more-${i}` });
                    await t.click('/paged', { 'user-agent': FIREFOX });
                }
                t.app.clicks.flush();
                await page.addInitScript(`localStorage.setItem('clickHistory.pageSize', '25')`);
                await page.goto(`${dashOrigin}/links/${link.slug}`);
                await page.getByRole('button', { name: 'Older' }).focus();
                await page.keyboard.press('Enter');
                await page.getByText('Page 2 of 3').waitFor();
                // Presses are ignored while a page loads.
                const ready = page.locator('button:not([aria-disabled])');
                await ready.filter({ hasText: 'Older' }).waitFor();
                await page.keyboard.press('Enter');
                await page.getByText('Page 3 of 3').waitFor();
                // The last page: nothing more to load, but no jump back to the top either.
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Older');

                await page.goto(`${dashOrigin}/links`);
                const rows = page.locator('.link-row');
                await rows.first().waitFor();
                expect(await rows.count()).toBe(50);
                await page.getByRole('button', { name: /^Show more/ }).focus();
                await page.keyboard.press('Enter');
                await page.waitForFunction(
                    `document.querySelectorAll('.link-row').length > 50 && document.activeElement !== document.body`
                );
                // The button is gone, so focus goes to the first link it added.
                expect(await focused(page)).toBe(
                    (await rows.nth(50).getByRole('link').getAttribute('aria-label')) ?? ''
                );
            },
            STILL
        ));

    test('stays put when a form is refused', () =>
        withPage(
            'focus-form',
            async page => {
                await createLink({ url: siteOrigin, slug: 'taken' });
                await createLink({ url: siteOrigin, slug: 'renamed' });
                await page.goto(`${dashOrigin}/links`);
                await page.getByLabel('Long URL').fill(siteOrigin);
                await page.getByLabel('Custom slug (optional)').fill('taken');
                await page.getByRole('button', { name: 'Shorten' }).focus();
                await page.keyboard.press('Enter');
                await page.getByRole('alert').waitFor();
                expect(await focused(page)).toBe('Shorten');

                await page.goto(`${dashOrigin}/links/renamed`);
                const edit = page.getByRole('button', { name: 'Edit', exact: true });
                await edit.focus();
                await page.keyboard.press('Enter');
                const dialog = page.getByRole('dialog');
                await dialog.getByLabel('Short link').fill('taken');
                await dialog.getByRole('button', { name: 'Save changes' }).focus();
                await page.keyboard.press('Enter');
                await dialog.getByRole('alert').waitFor();
                expect(await focused(page)).toBe('Save changes');

                // Saved: back to Edit, though the page is reloading the link.
                await dialog.getByLabel('Short link').fill('renamed');
                await dialog.getByLabel('Title').fill('Updated title');
                await page.route('**/api/links/by-slug*', async route => {
                    await Bun.sleep(200);
                    await route.continue();
                });
                await dialog.getByRole('button', { name: 'Save changes' }).focus();
                await page.keyboard.press('Enter');
                await dialog.waitFor({ state: 'detached' });
                expect(await focused(page)).toBe('Edit');
            },
            STILL
        ));

    test('keeps a link edit when text selection ends outside the dialog', () =>
        withPage(
            'dialog-drag',
            async page => {
                await createLink({ url: siteOrigin, slug: 'dragged' });
                await page.goto(`${dashOrigin}/links/dragged`);
                await page.getByRole('button', { name: 'Edit', exact: true }).click();
                const dialog = page.getByRole('dialog');
                const title = dialog.getByLabel('Title');
                await title.fill('Unsaved');
                const box = await title.boundingBox();
                if (!box) throw new Error('The title field is not visible');
                await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
                await page.mouse.down();
                await page.mouse.move(5, box.y + box.height / 2, { steps: 5 });
                await page.mouse.up();
                expect(await title.inputValue()).toBe('Unsaved');

                await page.mouse.click(5, 5);
                await dialog.waitFor({ state: 'detached' });
            },
            STILL
        ));

    test('a bookmarklet link that is still being created leaves the next page alone', () =>
        withPage(
            'bookmarklet-away',
            async page => {
                const left = Promise.withResolvers<void>();
                await page.route('**/api/links', async route => {
                    await left.promise;
                    await route.continue();
                });
                await page.goto(`${dashOrigin}/links?new=${encodeURIComponent(siteOrigin)}`);
                await page.getByRole('button', { name: 'Shorten' }).click();
                await page.getByRole('link', { name: 'Settings' }).click();
                await page.waitForURL('**/settings');
                left.resolve();
                await page.getByText(/^(Copied|Created) /).waitFor();
                await Bun.sleep(100);
                expect(new URL(page.url()).pathname).toBe('/settings');
            },
            STILL
        ));

    test('shows why a tag was refused', () =>
        withPage(
            'refused-tag',
            async page => {
                await createLink({ url: siteOrigin, slug: 'tagged' });
                await page.goto(`${dashOrigin}/links/tagged`);
                await page.getByRole('button', { name: 'Edit', exact: true }).click();
                const dialog = page.getByRole('dialog');
                await dialog.getByLabel('Tags').fill('a b');
                await dialog.getByRole('button', { name: 'Save changes' }).click();
                await dialog.getByRole('alert').waitFor();
                expect(await dialog.locator('.field-error').allInnerTexts()).toEqual([
                    'Tags are 1-32 letters, digits, `-` or `_`'
                ]);
            },
            STILL
        ));

    test('follows a confirmation there and back', () =>
        withPage(
            'focus-confirm',
            async page => {
                await createLink({ url: siteOrigin, slug: 'confirm' });
                await page.goto(`${dashOrigin}/links/confirm`);
                await page.getByRole('button', { name: 'Edit', exact: true }).click();
                await page.getByRole('button', { name: 'Delete link' }).focus();
                await page.keyboard.press('Enter');
                // On the safe answer, so a second Enter doesn't delete anything.
                expect(await focused(page)).toBe('Keep');
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Delete link');

                for (const name of ['confirm', 'after']) {
                    const res = await t.api('/api/webhooks', {
                        method: 'POST',
                        body: JSON.stringify({
                            url: `https://hooks.example/${name}`,
                            description: name
                        })
                    });
                    expect(res.status).toBe(201);
                }
                await page.goto(`${dashOrigin}/settings`);
                const row = page.getByRole('listitem').filter({ hasText: 'hooks.example/confirm' });
                await row.getByRole('button', { name: 'Rotate secret' }).focus();
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Cancel');
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Rotate secret');
                const after = page.getByRole('listitem').filter({ hasText: 'hooks.example/after' });
                const remove = async (webhook: typeof row) => {
                    await webhook.getByRole('button', { name: 'Delete' }).click();
                    await webhook.getByRole('button', { name: 'Delete' }).focus();
                    await page.keyboard.press('Enter');
                };
                await remove(row);
                await row.waitFor({ state: 'detached' });
                expect(await focused(page)).toContain('hooks.example/after');

                // Someone who moved on while it was being deleted stays where they are.
                await page.route('**/api/webhooks/*', async route => {
                    await Bun.sleep(200);
                    await route.continue();
                });
                await remove(after);
                await page.getByRole('link', { name: 'Overview' }).focus();
                await after.waitFor({ state: 'detached' });
                expect(await focused(page)).toBe('Overview');
            },
            STILL
        ));

    test('moves to the next link when one is deleted', () =>
        withPage(
            'focus-delete',
            async page => {
                await createLink({ url: siteOrigin, slug: 'gone-b', tags: ['gone'] });
                await createLink({ url: siteOrigin, slug: 'gone-a', tags: ['gone'] });
                await page.goto(`${dashOrigin}/links`);
                await page.getByRole('button', { name: /^gone / }).click();
                const rows = page.locator('.link-row');
                const removeFirst = async (left: number) => {
                    await rows.first().getByRole('button', { name: 'Edit' }).focus();
                    await page.keyboard.press('Enter');
                    await page.getByRole('button', { name: 'Delete link' }).click();
                    await page.getByRole('button', { name: 'Delete', exact: true }).focus();
                    await page.keyboard.press('Enter');
                    await page.waitForFunction(
                        `document.querySelectorAll('.link-row').length === ${left} && document.activeElement !== document.body`
                    );
                };
                await page.waitForFunction(`document.querySelectorAll('.link-row').length === 2`);
                await removeFirst(1);
                expect(await focused(page)).toContain('/gone-b details');
                await removeFirst(0);
                expect(await focused(page)).toBe('Links');
            },
            STILL
        ));

    test('moves through panel tabs, query params and filters', () =>
        withPage(
            'focus-panels',
            async page => {
                await createLink({ url: siteOrigin, slug: 'panels' });
                await t.click('/panels?ref=bio', { 'user-agent': FIREFOX });
                t.app.clicks.flush();
                await page.goto(`${dashOrigin}/links/panels`);
                await page.getByRole('tab', { name: 'Countries' }).focus();
                await page.keyboard.press('ArrowRight');
                expect(await focused(page)).toBe('Regions');
                await page.keyboard.press('End');
                expect(await focused(page)).toBe('ISPs');
                await page.keyboard.press('ArrowRight');
                expect(await focused(page)).toBe('Countries');
                await page.getByRole('tab', { name: 'Countries' }).dispatchEvent('keydown', {
                    key: 'ArrowRight',
                    altKey: true
                });
                expect(await focused(page)).toBe('Countries');

                await page
                    .getByRole('region', { name: 'Query params' })
                    .getByRole('button', { name: /ref/ })
                    .focus();
                await page.keyboard.press('Enter');
                await page.getByRole('button', { name: 'All params' }).waitFor();
                expect(await focused(page)).toBe('?ref=');
                await page.keyboard.press('Tab');
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Query params');

                await page.getByRole('combobox', { name: 'Search clicks' }).fill('firefox');
                await page.getByRole('button', { name: 'Remove filter firefox' }).focus();
                await page.keyboard.press('Enter');
                expect(
                    await page
                        .getByLabel('Date range')
                        .evaluate(el => el === el.ownerDocument.activeElement)
                ).toBe(true);
                // By mouse it doesn't, or the arrow keys would change the range.
                await page.getByRole('combobox', { name: 'Search clicks' }).fill('firefox');
                await page.getByRole('button', { name: 'Remove filter firefox' }).click();
                expect(await focused(page)).toBe('BODY');
            },
            STILL
        ));

    test('returns to the search when links are picked and removed', () =>
        withPage(
            'focus-picker',
            async page => {
                await createLink({ url: siteOrigin, slug: 'pickme' });
                await page.goto(`${dashOrigin}/settings`);
                await page.getByRole('button', { name: 'Add webhook' }).click();
                await page.getByLabel('Only the ones I choose').check();
                await page.getByLabel('Search links and sites to add').fill('pickme');
                await page.getByRole('button', { name: /^\/pickme/ }).focus();
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Search links and sites to add');
                await page.getByRole('button', { name: 'Remove /pickme' }).focus();
                await page.keyboard.press('Enter');
                expect(await focused(page)).toBe('Search links and sites to add');
            },
            STILL
        ));
});

describe('dashboard recovery', () => {
    test('a stale pixel switch refreshes its setting before retrying', () =>
        withPage('stale-pixel', async page => {
            const pixel = await createLink({
                kind: 'pixel',
                title: 'Shop',
                slug: 'stale-pixel',
                emailImage: true
            });
            const path = `/api/links/${pixel.id}`;
            await page.goto(`${dashOrigin}/pixels/${pixel.slug}`);
            await page.getByRole('button', { name: 'Install pixel stale-pixel' }).click();
            const toggle = page.getByRole('checkbox', { name: /Record views with an image/ });
            expect(await toggle.isChecked()).toBe(true);
            expect(
                await t.status(path, {
                    method: 'PATCH',
                    body: JSON.stringify({ title: 'Renamed' })
                })
            ).toBe(200);
            await toggle.click();
            await page.getByText(/Pixel changed elsewhere/).waitFor();
            expect(await toggle.isChecked()).toBe(true);
            await toggle.click();
            await page.getByText(/Image off:/).waitFor();
            expect(await t.get<Link>(path)).toMatchObject({ title: 'Renamed', emailImage: false });
        }));

    test('a stale title edit preserves the new destination, but competing destinations conflict', () =>
        withPage('stale-link', async page => {
            const link = await createLink({ slug: 'stale-link', url: siteOrigin });
            const path = `/api/links/${link.id}`;
            await page.goto(`${dashOrigin}/links/${link.slug}`);
            const edit = page.getByRole('button', { name: 'Edit', exact: true });
            await edit.click();
            const dialog = page.getByRole('dialog');
            const save = dialog.getByRole('button', { name: 'Save changes' });
            await dialog.getByLabel('Title').fill('My title');
            const newer = { url: `${siteOrigin}/new`, tags: ['newer'], trackDevice: true };
            expect(await t.status(path, { method: 'PATCH', body: JSON.stringify(newer) })).toBe(
                200
            );
            const patch = page.waitForRequest(r => r.method() === 'PATCH');
            await save.click();
            const request = await patch;
            expect(await request.headerValue('if-match')).toBe(`"${link.updatedAt}"`);
            expect(request.postDataJSON()).toEqual({ title: 'My title' });
            await dialog.waitFor({ state: 'detached' });
            expect(await t.get<Link>(path)).toMatchObject({ ...newer, title: 'My title' });

            await edit.click();
            const destination = dialog.getByLabel('Destination', { exact: true });
            await destination.fill(`${siteOrigin}/draft`);
            const url = `${siteOrigin}/saved`;
            expect(await t.status(path, { method: 'PATCH', body: JSON.stringify({ url }) })).toBe(
                200
            );
            await save.click();
            expect(await dialog.getByRole('alert').textContent()).toContain('changed elsewhere');
            expect(await destination.inputValue()).toBe(`${siteOrigin}/draft`);
            expect(await t.get<Link>(path)).toMatchObject({ url });
            await dialog.getByRole('button', { name: 'Cancel' }).click();
            await dialog.waitFor({ state: 'detached' });
            await edit.click();
            expect(await destination.inputValue()).toBe(url);
        }));

    test('a stale webhook edit preserves IP and scope changes and keeps a conflicting draft', () =>
        withPage('stale-webhook', async page => {
            const link = await createLink({ slug: 'assigned', url: siteOrigin });
            const url = 'https://hooks.example/privacy';
            const created = await t.api('/api/webhooks', {
                method: 'POST',
                body: JSON.stringify({
                    url,
                    includeIp: true,
                    siteEvents: ['custom', 'checkout_completed']
                })
            });
            const hook = (await created.json()) as WebhookEndpoint;
            const path = `/api/webhooks/${hook.id}`;
            await page.goto(`${dashOrigin}/settings`);
            const row = page.getByRole('listitem').filter({ hasText: url });
            const edit = row.getByRole('button', { name: 'Edit', exact: true });
            const dialog = page.getByRole('dialog');
            const save = dialog.getByRole('button', { name: 'Save changes' });
            await edit.click();
            await dialog.getByLabel('Description').fill('Revised');
            const privacy = { includeIp: false, allLinks: false, tags: ['public'] };
            expect(await t.status(path, { method: 'PATCH', body: JSON.stringify(privacy) })).toBe(
                200
            );
            expect(await t.status(`${path}/links/${link.id}`, { method: 'PUT' })).toBe(200);
            const patch = page.waitForRequest(r => r.method() === 'PATCH');
            await save.click();
            const request = await patch;
            expect(await request.headerValue('if-match')).toBe(`"${hook.updatedAt}"`);
            expect(request.postDataJSON()).toEqual({ description: 'Revised' });
            await dialog.waitFor({ state: 'detached' });
            await row.getByText('Revised', { exact: true }).waitFor();
            expect(await t.get<WebhookEndpoint>(path)).toMatchObject({
                ...privacy,
                description: 'Revised',
                links: [{ id: link.id, slug: link.slug }]
            });

            await edit.click();
            await dialog.getByLabel('Description').fill('My draft');
            const other = { description: 'Another edit' };
            expect(await t.status(path, { method: 'PATCH', body: JSON.stringify(other) })).toBe(
                200
            );
            await save.click();
            expect(await dialog.getByRole('alert').textContent()).toContain('changed elsewhere');
            expect(await dialog.getByLabel('Description').inputValue()).toBe('My draft');
            await dialog.getByRole('button', { name: 'Cancel' }).click();
            await dialog.waitFor({ state: 'detached' });
            await edit.click();
            expect(await dialog.getByLabel('Description').inputValue()).toBe(other.description);
            await dialog.getByLabel('Description').fill('Reviewed');
            await save.click();
            await dialog.waitFor({ state: 'detached' });
            expect(await t.get<WebhookEndpoint>(path)).toMatchObject({
                ...privacy,
                description: 'Reviewed'
            });
        }));

    test('a tag filter can be cleared once no link has the tag', () =>
        withPage(
            'stale-tag',
            async page => {
                const link = await createLink({ url: siteOrigin, slug: 'lasttag', tags: ['lone'] });
                await page.goto(`${dashOrigin}/links`);
                const tags = page.getByRole('list', { name: 'Filter by tag' });
                await tags.getByRole('button', { name: /^lone/ }).click();
                await page.waitForFunction(`document.querySelectorAll('.link-row').length === 1`);
                await page.getByRole('button', { name: 'Edit', exact: true }).click();
                await page.getByLabel('Tags').fill('');
                await page.getByRole('button', { name: 'Save changes' }).click();
                await page.getByText('No links match.').waitFor();
                await tags.getByRole('button', { name: /^lone/ }).click();
                await page.getByRole('link', { name: `/${link.slug} details` }).waitFor();
                // The chip is gone, so focus goes to the first link.
                await page.waitForFunction(`document.activeElement.matches('.row-link')`);
                expect(await tags.getByRole('button', { name: /^lone/ }).count()).toBe(0);
            },
            STILL
        ));

    test('failed loads can be tried again', () =>
        withPage(
            'retry',
            async page => {
                await createLink({ url: siteOrigin, slug: 'flaky' });
                const failing = ['**/api/links/by-slug*', '**/api/webhooks', '**/api/config'];
                for (const url of failing) {
                    await page.route(url, route => route.fulfill(failWith('Busy')));
                }
                const recover = () => page.unroute(failing.pop() ?? '');

                await page.goto(`${dashOrigin}/links/flaky`);
                await page.getByRole('heading', { name: 'Can’t reach the API' }).waitFor();
                await recover();
                await page.getByRole('button', { name: 'Reload' }).click();

                const retry = page.getByRole('button', { name: 'Retry' });
                await page.getByText('Couldn’t load this: Busy').waitFor();
                const webhooks = failing.shift() ?? '';
                await page.unroute(webhooks);
                await retry.click();
                await page.getByRole('heading', { name: /flaky/ }).waitFor();

                await page.getByRole('button', { name: 'Webhooks' }).click();
                await page.getByRole('dialog').getByText('Busy').waitFor();
                await recover();
                await Promise.all([page.waitForResponse(loaded), retry.click()]);
                await page.getByRole('dialog').getByText('Busy').waitFor({ state: 'detached' });

                await page.route('**/api/webhooks', route => route.fulfill(failWith('Busy')));
                await page.goto(`${dashOrigin}/settings`);
                await page.getByText('Busy').waitFor();
                await page.unroute('**/api/webhooks');
                await Promise.all([page.waitForResponse(loaded), retry.click()]);
                await page.getByText('Busy').waitFor({ state: 'detached' });
                expect(await retry.count()).toBe(0);
            },
            STILL
        ));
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
        }));

    test('a tracked site reports a session: links, time on page, queued events', () =>
        withPage('site-events', async page => {
            const pixel = await createLink({ kind: 'pixel', title: 'Shop', slug: 'shop' });
            // Queued before the script loads, like an event on page load.
            siteHtml = `${scriptSnippet(shortOrigin, 'shop')}
                <script>(window.pixelq = window.pixelq || []).push(['product_viewed', { label: 'Jazz' }])</script>
                <a href="/cart?token=secret#top"><b>View  cart</b></a>
                <button data-track="Play video"><span>play</span></button>`;

            await page.goto(`${siteOrigin}/products/jazz`);
            await page.waitForFunction('window.pixelq && window.pixelq.view');
            await page.evaluate(
                `pixelq.push(['product_added_to_cart', { label: 'Jazz', value: 2499, currency: 'usd' }])`
            );
            await page.click('button span');
            await page.waitForTimeout(400);
            await page.click('a b');
            await page.waitForURL(/\/cart/);

            const [first, second] = await reported<{
                page: string;
                session: string | null;
                engaged_ms: number | null;
            }>(
                pixel,
                'SELECT page, session, engaged_ms FROM clicks WHERE link_id = ? ORDER BY id',
                rows => rows.length === 2 && rows.every(v => v.session !== null)
            );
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
                const left = await reported<{ js: number | null; name: string | null }>(
                    pixel,
                    `SELECT c.js, e.name FROM clicks c LEFT JOIN events e ON e.click_id = c.id
                     WHERE c.link_id = ? AND c.page = '/left'`,
                    rows => Boolean(rows[0]?.js && rows[0].name)
                );
                expect(left).toEqual([{ js: 1, name: 'leaving' }]);
            }));
    }

    test('an isolated page on another site sends each report once', () =>
        withPage('isolated', async page => {
            await createLink({ kind: 'pixel', title: 'Isolated', slug: 'isolated' });
            siteHtml = scriptSnippet(shortOrigin, 'isolated');
            const sent: string[] = [];
            page.on('request', request => {
                if (request.method() === 'POST') sent.push(new URL(request.url()).pathname);
            });
            // The page rejects a response without a resource policy, and the script sends a
            // rejected report again. So wait until both are accepted, not only sent.
            const accepted = ['/_/events', '/_/signals'].map(path =>
                page.waitForEvent('requestfinished', r => r.url() === shortOrigin + path)
            );
            await page.goto(`${siteOrigin}/isolated`);
            await Promise.all(accepted);
            expect(sent.toSorted()).toEqual(['/_/events', '/_/signals']);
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
            const views = await reported<{ session: string | null }>(
                pixel,
                'SELECT session FROM clicks WHERE link_id = ? ORDER BY id',
                rows => rows.filter(r => r.session).length >= 3
            );
            const sessions = views.map(v => v.session);
            expect(sessions).toEqual([first, first, expect.any(String)]);
            expect(sessions[2]).not.toBe(first);
        }));
});
