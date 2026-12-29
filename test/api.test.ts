import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { isOwnAddress, writeCsvSnapshot } from '../src/dashboard/api.ts';
import { inconsistencies } from '../src/dashboard/client/components/ClickDetails.tsx';
import { MIGRATIONS_DIR } from '../src/db/client.ts';
import { linkPath, matchLinkPath } from '../src/shared/linkPath.ts';
import type {
    AboutResponse,
    ApiError,
    ClickHistoryResponse,
    ConfigResponse,
    Link,
    LinkListResponse,
    SummaryResponse,
    TopResponse
} from '../src/shared/types.ts';
import { DASH, testApp } from './helpers.ts';

const t = testApp();
afterAll(() => t.close());

const send = (method: string, path: string, body: unknown) =>
    t.api(path, { method, body: JSON.stringify(body) });
const range = () => `from=${Date.now() - 86_400_000}&to=${Date.now() + 60_000}`;
const location = async (path: string) => {
    const res = await t.click(path);
    return res.headers.get('location');
};
const clickStatus = async (path: string) => {
    const res = await t.click(path);
    return res.status;
};
const createLink = async () => {
    const res = await send('POST', '/api/links', { url: 'https://example.com/' });
    return (await res.json()) as Link;
};
const SAFARI =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';

describe('root link', () => {
    test('slug `/` creates the root link, which redirects and counts clicks', async () => {
        expect(await clickStatus('/')).toBe(404);

        const created = await send('POST', '/api/links', {
            url: 'https://example.org/',
            slug: '/'
        });
        expect(created.status).toBe(201);
        const link = (await created.json()) as Link;
        expect(link.slug).toBe('');
        expect(matchLinkPath(linkPath(link))).toEqual({ kind: 'link', slug: '' });
        expect(await t.get<Link>('/api/links/by-slug?kind=link&slug=')).toEqual(link);

        expect(await location('/')).toBe('https://example.org/');

        const again = await send('POST', '/api/links', { url: 'https://example.net/', slug: '/' });
        expect(again.status).toBe(409);

        // Random slugs still work when the slug is left empty.
        const random = await send('POST', '/api/links', { url: 'https://example.net/', slug: '' });
        expect(((await random.json()) as Link).slug).toMatch(/^[\w-]{6}$/);

        // Moving the root link to a normal slug frees `/`.
        const moved = await send('PATCH', `/api/links/${link.id}`, { slug: 'home' });
        expect(moved.status).toBe(200);
        expect(await t.status('/api/links/by-slug?kind=link&slug=')).toBe(404);
        const lookedUp = await t.get<Link>('/api/links/by-slug?kind=link&slug=HOME');
        expect(lookedUp.id).toBe(link.id);
        expect(await clickStatus('/')).toBe(404);
        expect(await location('/home')).toBe('https://example.org/');

        await send('PATCH', `/api/links/${link.id}`, { slug: '/' });
        expect(await location('/')).toBe('https://example.org/');
        expect(t.app.clicks.flush()).toBe(3);
        expect(await t.status(`/api/links/${link.id}`, { method: 'DELETE' })).toBe(204);
        expect(await clickStatus('/')).toBe(404);
    });
});

describe('links API + redirects + analytics, end to end', () => {
    test.each([
        [
            'own domain',
            'https://s.example/x',
            'A short link cannot point at the short domain itself'
        ],
        ['not http', 'ftp://example.com/', 'Enter a full http(s) URL'],
        [
            'too long',
            `https://example.com/${'a'.repeat(2048)}`,
            'URLs can have up to 2048 characters'
        ]
    ])('a refused URL says why: %s', async (_, url, message) => {
        const link = await createLink();
        for (const res of [
            await send('POST', '/api/links', { url }),
            await send('PATCH', `/api/links/${link.id}`, { url })
        ]) {
            expect(res.status).toBe(400);
            const { issues } = (await res.json()) as ApiError;
            expect(issues).toEqual([{ path: 'url', message }]);
        }
    });

    test('dashboard slugs resolve by kind without reusing the identity behind a stale edit', async () => {
        const other = await createLink();
        const slug = String(other.id);
        const create = async () => {
            const res = await send('POST', '/api/links', { url: 'https://example.net/', slug });
            expect(res.status).toBe(201);
            return (await res.json()) as Link;
        };
        const original = await create();
        const detail = `/api/links/by-slug?kind=link&slug=${slug}`;
        expect(linkPath(original)).toBe(`/links/${slug}`);
        expect(matchLinkPath(linkPath(original))).toEqual({ kind: 'link', slug });
        expect(await t.get<Link>(detail)).toEqual(original);
        expect(await t.status(`/api/links/by-slug?kind=pixel&slug=${slug}`)).toBe(404);

        expect(await t.status(`/api/links/${original.id}`, { method: 'DELETE' })).toBe(204);
        const replacement = await create();
        expect(await t.get<Link>(detail)).toEqual(replacement);
        const staleEdit = await send('PATCH', `/api/links/${original.id}`, { title: 'Stale' });
        expect(staleEdit.status).toBe(404);
        expect(await t.status(`/api/links/${original.id}`, { method: 'DELETE' })).toBe(404);
        expect(await t.get<Link>(detail)).toEqual(replacement);

        for (const { id } of [replacement, other]) {
            expect(await t.status(`/api/links/${id}`, { method: 'DELETE' })).toBe(204);
        }
    });

    test('create, redirect with pass-through, count, edit, delete', async () => {
        const created = await send('POST', '/api/links', {
            url: 'https://example.com/landing',
            slug: 'e2e',
            tags: ['test']
        });
        expect(created.status).toBe(201);
        const link = (await created.json()) as Link;
        expect(link).toMatchObject({ slug: 'e2e', tags: ['test'] });

        const res = await t.click('/e2e?utm_source=newsletter&ref=ig', {
            'cf-connecting-ip': '9.9.9.9',
            'cf-ipcountry': 'CA',
            'user-agent': SAFARI
        });
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(
            'https://example.com/landing?utm_source=newsletter&ref=ig'
        );
        await t.click('/e2e?qr', { 'cf-connecting-ip': '8.8.8.8', 'user-agent': SAFARI });
        await t.click('/e2e', { 'user-agent': 'curl/8.0' }); // a bot: stored, hidden by default
        expect(t.app.clicks.flush()).toBe(3);

        const summary = await t.get<SummaryResponse>(
            `/api/stats/summary?${range()}&link=${link.id}`
        );
        expect(summary).toMatchObject({ clicks: 2, visitors: 2 });

        const sources = await t.get<TopResponse>(`/api/stats/top?dim=source&${range()}`);
        expect(sources.rows.map(r => r.value).toSorted()).toEqual(['QR', 'newsletter']);

        const params = await t.get<TopResponse>(`/api/stats/top?dim=param:ref&${range()}`);
        expect(params.rows[0]?.value).toBe('ig');

        const filtered = await t.get<SummaryResponse>(
            `/api/stats/summary?${range()}&q=country:=CA`
        );
        expect(filtered.clicks).toBe(1);

        const list = await t.get<LinkListResponse>('/api/links?sort=clicks');
        expect(list.links[0]).toMatchObject({ slug: 'e2e', clicks: 2 });

        // Editing takes effect on the very next redirect (cache invalidated).
        const edited = await send('PATCH', `/api/links/${link.id}`, {
            url: 'https://example.org/'
        });
        expect(edited.status).toBe(200);
        expect(await location('/e2e')).toBe('https://example.org/');

        const history = await t.get<ClickHistoryResponse>(
            `/api/stats/clicks?${range()}&bots=1&limit=2`
        );
        expect(history.clicks).toHaveLength(2);
        expect(history.clicks[0]).toMatchObject({
            slug: 'e2e',
            userAgent: 'curl/8.0',
            bot: true
        });
        expect(history.clicks[1]).toMatchObject({ ip: '8.8.8.8', userAgent: SAFARI, qr: true });
        expect(history.total).toBe(3);
        const page2 = await t.get<ClickHistoryResponse>(
            `/api/stats/clicks?${range()}&bots=1&limit=2&offset=2`
        );
        expect(page2.clicks.map(c => c.ip)).toEqual(['9.9.9.9']);
        expect(page2).toMatchObject({ total: 3 });
        const byIp = await t.get<ClickHistoryResponse>(
            `/api/stats/clicks?${range()}&q=ip:=9.9.9.9`
        );
        expect(byIp.clicks).toHaveLength(1);

        const csv = await t.api(`/api/export.csv?${range()}`);
        expect(csv.headers.get('content-type')).toContain('text/csv');
        const csvText = await csv.text();
        expect(csvText.split('\n')[0]).toStartWith('time,slug');

        expect(await t.status(`/api/links/${link.id}`, { method: 'DELETE' })).toBe(204);
        const after = await t.click('/e2e');
        expect(after.status).toBe(404);
    });

    test('random slugs, conflicts and validation errors', async () => {
        const created = await send('POST', '/api/links', { url: 'https://a.com' });
        const random = (await created.json()) as Link;
        expect(random.slug).toHaveLength(6);

        await send('POST', '/api/links', { url: 'https://a.com', slug: 'taken' });
        const conflict = await send('POST', '/api/links', { url: 'https://b.com', slug: 'taken' });
        expect(conflict.status).toBe(409);

        const invalid = await send('POST', '/api/links', { url: 'not a url' });
        expect(invalid.status).toBe(400);
        const body = (await invalid.json()) as ApiError;
        expect(body.issues?.length).toBeGreaterThan(0);

        const notJson = await t.api('/api/links', {
            method: 'POST',
            body: 'x',
            headers: { Origin: DASH, 'Content-Type': 'text/plain' }
        });
        expect(notJson.status).toBe(400);
    });

    test('a fractional limit is rounded down, not a server error', async () => {
        expect(await t.status('/api/links?limit=1.5')).toBe(200);
        expect(await t.status(`/api/stats/top?dim=country&limit=2.5&${range()}`)).toBe(200);
        expect(await t.status(`/api/stats/clicks?limit=2.5&offset=0.5&${range()}`)).toBe(200);
        expect(await t.status('/api/links?offset=1e20')).toBe(200);
    });

    test('bad stats queries are 400s', async () => {
        expect(await t.status('/api/stats/summary?from=10&to=5')).toBe(400);
        expect(await t.status(`/api/stats/top?dim=nope&${range()}`)).toBe(400);
        expect(await t.status(`/api/stats/summary?${range()}&q=bogus:x`)).toBe(400);
        const csv = `/api/export.csv?${range()}&q=is:bogus`;
        expect(await t.status(csv)).toBe(400);
        expect(await t.status(csv, { method: 'HEAD' })).toBe(400);
        expect(await t.status(`/api/stats/timeseries?${range()}&zone=America/Toronto`)).toBe(200);
        // A zone this server doesn't know falls back to the offset rather than failing the page.
        expect(await t.status(`/api/stats/timeseries?${range()}&zone=Etc/Unknown`)).toBe(200);
        expect(await t.status('/api/links?zone=Etc/Unknown')).toBe(200);
        // The earliest time allowed works with a zone; earlier ones are refused.
        const zoned = 'zone=America/Toronto';
        expect(await t.status(`/api/stats/timeseries?from=0&to=3600000&${zoned}`)).toBe(200);
        expect(await t.status(`/api/stats/timeseries?from=-1&to=3600000&${zoned}`)).toBe(400);
    });

    test('auth and origin checks', async () => {
        expect(await t.status('/api/links/999')).toBe(404);
        const cross = await t.api('/api/links', {
            method: 'POST',
            body: JSON.stringify({ url: 'https://x.com' }),
            headers: { Origin: 'https://evil.example' }
        });
        expect(cross.status).toBe(403);

        // Outside production, the dashboard opened by address may write to itself.
        const host = new URL(t.app.dash.url).host;
        expect(isOwnAddress(`http://${host}`, host)).toBe(true);
        expect(isOwnAddress('http://192.168.1.5:3001', '192.168.1.5:3001')).toBe(true);
        expect(isOwnAddress('http://[::1]:3001', '[::1]:3001')).toBe(true);
        expect(isOwnAddress('http://192.168.1.5:3001', '192.168.1.6:3001')).toBe(false);
        // A name could be re-pointed at this machine by someone else.
        expect(isOwnAddress('http://evil.example:3001', 'evil.example:3001')).toBe(false);
        const own = await t.api('/api/links', {
            method: 'POST',
            body: JSON.stringify({ url: 'https://x.com/own' }),
            headers: { Origin: 'http://127.0.0.1:3001', Host: '127.0.0.1:3001' }
        });
        expect(own.status).toBe(201);

        for (const [name, code] of [
            ['evil.example:3001', 403],
            ['dash.example', 200],
            ['localhost:3001', 200]
        ] as const) {
            expect(await t.status('/api/links', { headers: { Host: name } })).toBe(code);
        }

        t.auth.identity = null;
        expect(await t.status('/api/links')).toBe(401);
        expect(await t.status('/api/health')).toBe(200);
        t.auth.identity = { subject: 'me@example.com' };
    });

    test('clicks still buffered when a link is deleted go with it', async () => {
        const gone = await createLink();
        await t.click(`/${gone.slug}`, { 'user-agent': SAFARI });
        expect(await t.status(`/api/links/${gone.id}`, { method: 'DELETE' })).toBe(204);

        const next = await createLink();
        expect(next.id).toBeGreaterThan(gone.id);
        expect(t.app.clicks.flush()).toBe(0);
        expect(t.db.query('SELECT id FROM clicks WHERE link_id = ?').get(gone.id)).toBeNull();
        const list = await t.get<LinkListResponse>('/api/links');
        expect(list.links.find(l => l.id === next.id)).toMatchObject({ clicks: 0 });
    });
});

describe('non-ASCII Cloudflare location headers', () => {
    test('raw UTF-8 bytes in cf-ipcity are stored correctly', async () => {
        await send('POST', '/api/links', { url: 'https://example.com/', slug: 'mtl' });
        const { hostname, port } = t.app.short.url;
        // fetch() can't send non-Latin-1 header bytes, so write the request by hand.
        await new Promise<void>((resolve, reject) => {
            const sock = net.connect(Number(port), hostname, () => {
                sock.write(
                    Buffer.concat([
                        Buffer.from(
                            `GET /mtl HTTP/1.1\r\nHost: s.example\r\nUser-Agent: ${SAFARI}\r\nAccept-Language: fr-CA\r\n`
                        ),
                        Buffer.from('cf-ipcity: Montréal\r\ncf-region: Québec\r\n', 'utf8'),
                        Buffer.from('Connection: close\r\n\r\n')
                    ])
                );
            });
            sock.on('data', () => sock.end());
            sock.on('close', () => resolve());
            sock.on('error', reject);
        });
        t.app.clicks.flush();
        const history = await t.get<ClickHistoryResponse>(`/api/stats/clicks?${range()}&limit=1`);
        expect(history.clicks[0]).toMatchObject({
            slug: 'mtl',
            city: 'Montréal',
            region: 'Québec'
        });
    });
});

describe('detailed device tracking', () => {
    test('the tracking mode defaults to speed, can be set to complete and is validated', async () => {
        const created = await send('POST', '/api/links', {
            url: 'https://example.com/mode',
            slug: 'mode',
            trackDevice: true
        });
        const link = (await created.json()) as Link;
        expect(link.trackMode).toBe('speed');
        const updated = await send('PATCH', `/api/links/${link.id}`, { trackMode: 'complete' });
        expect(((await updated.json()) as Link).trackMode).toBe('complete');
        const page = await t.click('/mode', { 'user-agent': SAFARI });
        expect(await page.text()).toContain(',C=1;');
        const bad = await send('PATCH', `/api/links/${link.id}`, { trackMode: 'fast' });
        expect(bad.status).toBe(400);
    });

    test('the blank page is off by default and can be turned on', async () => {
        const created = await send('POST', '/api/links', {
            url: 'https://example.com/blank',
            slug: 'blank',
            trackDevice: true
        });
        const link = (await created.json()) as Link;
        expect(link.blankPage).toBe(false);
        const shown = await t.click('/blank', { 'user-agent': SAFARI });
        expect(await shown.text()).toContain('Redirecting to');
        const updated = await send('PATCH', `/api/links/${link.id}`, { blankPage: true });
        expect(((await updated.json()) as Link).blankPage).toBe(true);
        const blank = await t.click('/blank', { 'user-agent': SAFARI });
        const page = await blank.text();
        expect(page).not.toContain('Redirecting to');
        expect(page).toContain('<script>var D=');
    });

    test('tracked link reports signals that land on the click', async () => {
        const created = await send('POST', '/api/links', {
            url: 'https://example.com/dev',
            slug: 'dev',
            trackDevice: true
        });
        const link = (await created.json()) as Link;
        expect(link.trackDevice).toBe(true);

        const page = await t.click('/dev', {
            'user-agent': SAFARI,
            'accept-language': 'en-CA,en;q=0.9',
            'cf-timezone': 'America/Toronto'
        });
        expect(page.status).toBe(200);
        const token = /T="([\w-]+)"/.exec(await page.text())?.[1] ?? '';
        expect(token).not.toBe('');

        const signals = {
            t: token,
            screen: '390x844@3',
            orientation: 'portrait-primary',
            battery: 42,
            charging: false,
            connection: '4g',
            gpu: 'Apple GPU',
            incognito: true,
            adBlocker: false,
            timezone: 'America/Vancouver',
            browserVersion: 'Safari 18.6',
            display: '390x844x24',
            codecs: '5500000020000000',
            fonts: '01',
            settings: '1001',
            darkMode: true,
            webgl: { maxTexture: 4096, extensions: ['OES_texture_float'] },
            languages: ['en-CA', 'fr-CA'],
            voices: ['Samantha (en-US)'],
            multiMonitor: false,
            canvas: 'randomized',
            rtt: 100,
            historyLength: 1,
            automation: ['no window.chrome'],
            // Contradict the Mac Safari user agent.
            navPlatform: 'Win32',
            partial: true,
            vendor: 'Google Inc.',
            // Five minutes fast.
            clock: Date.now() + 5 * 60_000
        };
        const post = (body: unknown) =>
            fetch(new URL('/_/signals', t.app.short.url), {
                method: 'POST',
                body: JSON.stringify(body)
            });
        const accepted = await post(signals);
        expect(accepted.status).toBe(204);
        t.app.clicks.flush();
        // The token is single-use.
        await post({ ...signals, battery: 1 });
        t.app.clicks.flush();

        const history = await t.get<ClickHistoryResponse>(
            `/api/stats/clicks?${range()}&link=${link.id}&limit=1`
        );
        expect(history.clicks[0]).toMatchObject({
            slug: 'dev',
            language: 'en-CA',
            timezone: 'America/Vancouver',
            screen: '390x844@3',
            orientation: 'portrait-primary',
            battery: 42,
            charging: false,
            connection: '4g',
            gpu: 'Apple GPU',
            incognito: true,
            adBlocker: false,
            browserVersion: 'Safari 18.6',
            display: '390x844x24',
            codecs: ['H.264', 'HEVC', 'HLS'],
            fonts: ['Calibri'],
            settings: ['cookies on', 'PDF viewer'],
            darkMode: true,
            webgl: { maxTexture: 4096, extensions: ['OES_texture_float'] },
            languages: ['en-CA', 'fr-CA'],
            voices: ['Samantha (en-US)'],
            multiMonitor: false,
            canvas: 'randomized',
            intl: null,
            js: true,
            rtt: 100,
            acceptLanguage: 'en-CA,en;q=0.9',
            ipTimezone: 'America/Toronto',
            historyLength: 1,
            automation: ['no window.chrome'],
            navPlatform: 'Win32',
            partial: true
        });
        const click = history.clicks[0];
        expect(click?.clockSkew).toBeGreaterThan(4 * 60_000);
        expect(click?.reportMs).toBeGreaterThanOrEqual(0);
        expect(click && inconsistencies(click)).toEqual([
            expect.stringContaining('Browser timezone America/Vancouver'),
            expect.stringContaining('navigator.platform is Win32'),
            expect.stringContaining('Safari should report vendor "Apple Computer, Inc."'),
            expect.stringContaining('Device clock 5 min ahead')
        ]);
    });
});

describe('about', () => {
    test('reports database size, counts and versions', async () => {
        const about = await t.get<AboutResponse>('/api/about');
        expect(about.version).toBe('test');
        expect(about.bunVersion).toBe(Bun.version);
        expect(about.startedAt).toBeLessThanOrEqual(Date.now());
        expect(about.database).toMatchObject({
            path: '',
            walBytes: 0,
            migration: readdirSync(MIGRATIONS_DIR)
                .filter(f => f.endsWith('.sql'))
                .toSorted()
                .at(-1),
            sqliteVersion: expect.stringMatching(/^3\./)
        });
        expect(about.database.sizeBytes).toBeGreaterThan(0);
        expect(about.database.links).toBeGreaterThan(0);
        expect(await t.status('/api/about')).toBe(200);
    });
});

describe('export', () => {
    test('CSV storage counts UTF-8 bytes and closes the snapshot before writing an oversized page', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'csv-limit-'));
        const file = await open(path.join(dir, 'test.csv'), 'wx');
        let closed = false;
        function* pages() {
            try {
                yield 'abc';
                yield '\u00E9';
            } finally {
                closed = true;
            }
        }
        try {
            expect(
                await writeCsvSnapshot(file, pages(), new AbortController().signal, Infinity, 4)
            ).toBe('too-large');
            expect(closed).toBe(true);
            const stat = await file.stat();
            expect(stat.size).toBe(3);
        } finally {
            await file.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a slow CSV download has released its WAL snapshot and occupies one export slot', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'csv-download-test-'));
        const r = testApp({ file: path.join(dir, 'links.db') });
        try {
            r.db.run(`INSERT INTO links (id, slug, url, created_at, updated_at)
                      VALUES (1, 'csv-test', 'https://example.com', 0, 0)`);
            r.db.run(
                `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
                      INSERT INTO clicks (link_id, ts, visitor_hash, user_agent)
                      SELECT 1, ?, 'visitor', hex(zeroblob(1024)) FROM n`,
                [Date.now()]
            );
            const url = `/api/export.csv?${range()}`;
            const head = await r.api(url, { method: 'HEAD' });
            expect(head.status).toBe(200);
            expect(head.headers.get('content-type')).toContain('text/csv');
            const res = await r.api(url);
            try {
                expect(res.status).toBe(200);
                r.db.run('UPDATE clicks SET is_bot = 1 WHERE id = 1');
                const checkpoint = r.db
                    .query<{ busy: number; log: number; checkpointed: number }, []>(
                        'PRAGMA wal_checkpoint(PASSIVE)'
                    )
                    .get();
                expect(checkpoint?.busy).toBe(0);
                expect(checkpoint?.log).toBeGreaterThan(0);
                expect(checkpoint?.checkpointed).toBe(checkpoint?.log);
                expect(await r.status(url)).toBe(503);

                const csv = await res.text();
                expect(csv.split('\n')).toHaveLength(8002);
            } finally {
                if (!res.bodyUsed) await res.body?.cancel();
            }
            const next = await r.api(url);
            expect(next.status).toBe(200);
            const nextCsv = await next.text();
            expect(nextCsv.split('\n')).toHaveLength(8001);
        } finally {
            await r.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('downloads a standalone copy of the database', async () => {
        await send('POST', '/api/links', { url: 'https://example.com/', slug: 'exported' });
        await t.click('/exported'); // still buffered, not yet flushed
        const res = await t.api('/api/export');
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/vnd.sqlite3');
        expect(res.headers.get('content-disposition')).toMatch(
            /^attachment; filename="links-.+\.db"$/
        );

        const copy = Database.deserialize(new Uint8Array(await res.arrayBuffer()));
        expect(copy.query('SELECT url FROM links WHERE slug = ?').get('exported')).toEqual({
            url: 'https://example.com/'
        });
        expect(
            copy
                .query(
                    'SELECT COUNT(*) AS n FROM clicks JOIN links ON links.id = clicks.link_id WHERE slug = ?'
                )
                .get('exported')
        ).toEqual({ n: 1 });
        copy.close();

        t.auth.identity = null;
        expect(await t.status('/api/export')).toBe(401);
        t.auth.identity = { subject: 'me@example.com' };
    });

    test('refuses to export while buffered clicks can’t be saved', async () => {
        const r = testApp();
        try {
            await r.api('/api/links', {
                method: 'POST',
                body: JSON.stringify({ url: 'https://example.com/', slug: 'stuck' })
            });
            await r.click('/stuck');
            r.db.run(
                "CREATE TRIGGER fail_clicks BEFORE INSERT ON clicks BEGIN SELECT RAISE(ABORT, 'disk full'); END"
            );
            const failed = await r.api('/api/export');
            expect(failed.status).toBe(503);
            expect(r.app.clicks.pending).toBe(1);

            r.db.run('DROP TRIGGER fail_clicks');
            const res = await r.api('/api/export');
            expect(res.status).toBe(200);
            const copy = Database.deserialize(new Uint8Array(await res.arrayBuffer()));
            expect(copy.query('SELECT COUNT(*) AS n FROM clicks').get()).toEqual({ n: 1 });
            copy.close();
        } finally {
            await r.close();
        }
    });
});

describe('deleting a link', () => {
    test('is refused while its buffered clicks can’t be saved', async () => {
        const r = testApp();
        try {
            const created = await r.api('/api/links', {
                method: 'POST',
                body: JSON.stringify({ url: 'https://example.com/', slug: 'stuck' })
            });
            const { id } = (await created.json()) as { id: number };
            await r.click('/stuck');
            r.db.run(
                "CREATE TRIGGER fail_clicks BEFORE INSERT ON clicks BEGIN SELECT RAISE(ABORT, 'disk full'); END"
            );
            // Deleting now would leave the click to land on the next link with this id.
            expect(await r.status(`/api/links/${id}`, { method: 'DELETE' })).toBe(503);
            expect(await r.status(`/api/links/${id}`)).toBe(200);
            expect(r.app.clicks.pending).toBe(1);

            r.db.run('DROP TRIGGER fail_clicks');
            expect(await r.status(`/api/links/${id}`, { method: 'DELETE' })).toBe(204);
            expect(r.db.query('SELECT COUNT(*) AS n FROM clicks').get()).toEqual({ n: 0 });
        } finally {
            await r.close();
        }
    });
});

describe('IP reputation', () => {
    test('config reports it off by default', async () => {
        expect(await t.get<ConfigResponse>('/api/config')).toMatchObject({
            reputation: false,
            abuseMinScore: 25
        });
    });

    test('clicks from reported and hosting IPs are hidden until asked for', async () => {
        const r = testApp({
            checkIp: ip =>
                Promise.resolve(
                    ip === '203.0.113.7'
                        ? { score: 90, reports: 30, usageType: 'Fixed Line ISP', isp: 'Bad ISP' }
                        : ip === '198.51.100.20'
                          ? {
                                score: 0,
                                reports: 0,
                                usageType: 'Data Center/Web Hosting/Transit',
                                isp: 'Some Cloud'
                            }
                          : { score: 0, reports: 0, usageType: 'Mobile ISP', isp: 'Good Mobile' }
                )
        });
        try {
            expect(await r.get<ConfigResponse>('/api/config')).toMatchObject({
                reputation: true
            });
            const created = await r.api('/api/links', {
                method: 'POST',
                body: JSON.stringify({ url: 'https://example.com/', slug: 'rep' })
            });
            expect(created.status).toBe(201);
            for (const ip of ['203.0.113.7', '198.51.100.20', '192.0.2.44']) {
                const res = await r.click('/rep', { 'cf-connecting-ip': ip, 'user-agent': SAFARI });
                expect(res.status).toBe(302);
            }
            r.app.clicks.flush();
            await Bun.sleep(20);

            const summary = (flags: string) =>
                r.get<SummaryResponse>(`/api/stats/summary?${range()}${flags}`);
            expect(await summary('')).toMatchObject({ clicks: 1 });
            expect(await summary('&abusive=1')).toMatchObject({ clicks: 2 });
            expect(await summary('&dc=1')).toMatchObject({ clicks: 2 });
            expect(await summary('&abusive=1&dc=1')).toMatchObject({ clicks: 3 });

            const isps = await r.get<TopResponse>(`/api/stats/top?dim=isp&${range()}`);
            expect(isps.rows).toEqual([
                { value: 'Good Mobile', label: 'Good Mobile', clicks: 1, visitors: 1 }
            ]);
            const ispSearch = new URLSearchParams({ q: 'isp:="Good Mobile"' });
            expect(await summary(`&abusive=1&dc=1&${ispSearch}`)).toMatchObject({ clicks: 1 });

            const history = await r.get<ClickHistoryResponse>(
                `/api/stats/clicks?${range()}&abusive=1&dc=1`
            );
            expect(
                history.clicks
                    .map(c => [c.ip, c.abuseScore, c.isp, c.isDatacenter])
                    .toSorted((a, b) => String(a[0]).localeCompare(String(b[0])))
            ).toEqual([
                ['192.0.2.44', 0, 'Good Mobile', false],
                ['198.51.100.20', 0, 'Some Cloud', true],
                ['203.0.113.7', 90, 'Bad ISP', false]
            ]);
        } finally {
            await r.close();
        }
    });
});
