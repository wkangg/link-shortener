import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ClickBuffer } from '../src/analytics/clicks.ts';
import { openDatabase } from '../src/db/client.ts';
import { startRedirectService } from '../src/redirect-service.ts';
import type { AboutResponse, Link } from '../src/shared/types.ts';
import { addLink, rawClick, testApp } from './helpers.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'redirect-worker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const browser = {
    'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
    'accept-language': 'en-US'
};
const eventsKey = 'test-events-key-1';
const shop = `INSERT INTO links (slug, url, kind, created_at, updated_at)
              VALUES ('shop', 'https://shop.example/', 'pixel', 0, 0)`;
const order = (i: string) => ({ i, n: 'checkout_completed', p: { value: 4998, currency: 'usd' } });
const csv = () =>
    `/api/export.csv?from=${Date.now() - 60_000}&to=${Date.now() + 60_000}&scrapers=1&bots=1&dc=1&abusive=1`;

async function post(base: URL, path: 'signals' | 'events', body: object, trusted = false) {
    const response = await fetch(new URL(`/_/${path}`, base), {
        method: 'POST',
        headers: trusted ? { authorization: `Bearer ${eventsKey}` } : {},
        body: JSON.stringify(body)
    });
    return response.status;
}

test('a cold redirect completes while the dashboard thread is blocked in a write transaction', async () => {
    const t = testApp({ file: path.join(dir, 'blocked.db') });
    try {
        await t.app.short.ready;
        t.db.run(
            "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('cold', 'https://example.org/', 0, 0)"
        );
        // A synchronous child blocks this thread for the whole request. Its
        // timeout is a deadlock guard, not a machine-specific latency assertion.
        const script = `
            const r = await fetch('http://127.0.0.1:${t.app.short.port}/cold', {
                redirect: 'manual', signal: AbortSignal.timeout(2000)
            });
            console.log(r.status, r.headers.get('location'));
        `;
        const result = t.db
            .transaction(() => Bun.spawnSync([process.execPath, '--no-env-file', '-e', script]))
            .immediate();
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString().trim()).toBe('302 https://example.org/');
        await t.app.short.sync();
        expect(t.app.clicks.unsaved).toBe(1);
    } finally {
        await t.close();
    }
});

test('dashboard replies wait for cached hits and misses to be invalidated on the listener', async () => {
    const t = testApp({ file: path.join(dir, 'edits.db') });
    try {
        await t.app.short.ready;
        const missing = await t.click('/Old');
        expect(missing.status).toBe(404);
        const created = await t.api('/api/links', {
            method: 'POST',
            body: JSON.stringify({ slug: 'old', url: 'https://example.org/first' })
        });
        const { id } = (await created.json()) as Link;
        const first = await t.click('/OLD');
        expect(first.headers.get('location')).toBe('https://example.org/first');
        const unused = await t.click('/new');
        expect(unused.status).toBe(404);
        const route = `/api/links/${id}`;
        expect(
            await t.status(route, {
                method: 'PATCH',
                body: JSON.stringify({
                    slug: 'New',
                    url: 'https://example.org/next',
                    redirectType: 307
                })
            })
        ).toBe(200);
        const renamed = await t.click('/old');
        expect(renamed.status).toBe(404);
        const updated = await t.click('/new');
        expect(updated.status).toBe(307);
        expect(updated.headers.get('location')).toBe('https://example.org/next');
        // Before the delete, which would take the link's saved clicks with it.
        expect(t.db.query('SELECT count(*) AS n FROM clicks').get()).toEqual({ n: 0 });
        expect(await t.status(route, { method: 'DELETE' })).toBe(204);
        const deleted = await t.click('/new');
        expect(deleted.status).toBe(404);
    } finally {
        await t.close();
    }
});

test('export drains clicks and signals in order, and shutdown saves the final partial batch', async () => {
    const file = path.join(dir, 'drain.db');
    const t = testApp({ file });
    try {
        await t.app.short.ready;
        t.db.run(`INSERT INTO links (slug, url, track_device, created_at, updated_at)
                  VALUES ('plain', 'https://example.org/', 0, 0, 0), ('tracked', 'https://example.org/', 1, 0, 0)`);
        const page = await t.click('/tracked', browser);
        const html = await page.text();
        const token = /,T="([\w-]+)"/.exec(html)?.[1];
        expect(token).toBeDefined();
        const signals = await fetch(new URL('/_/signals', t.app.short.url), {
            method: 'POST',
            body: JSON.stringify({ t: token, screen: '800x600' })
        });
        expect(signals.status).toBe(204);
        await t.click('/plain?qr&utm_source=test');
        const exported = await t.api('/api/export');
        expect(exported.status).toBe(200);
        const copy = Database.deserialize(new Uint8Array(await exported.arrayBuffer()));
        try {
            expect(
                copy.query('SELECT screen, via_qr, utm_source FROM clicks ORDER BY id').all()
            ).toEqual([
                { screen: '800x600', via_qr: 0, utm_source: null },
                { screen: null, via_qr: 1, utm_source: 'test' }
            ]);
        } finally {
            copy.close();
        }
        await t.click('/plain');
    } finally {
        await t.close();
    }
    const saved = new Database(file, { readonly: true });
    try {
        expect(saved.query('SELECT count(*) AS n FROM clicks').get()).toEqual({ n: 3 });
    } finally {
        saved.close();
    }
});

test('CSV includes the latest redirect and both exports wait for an accepted device report', async () => {
    const t = testApp({ file: path.join(dir, 'device.db') });
    try {
        await t.app.short.ready;
        addLink(t.db);
        const redirect = await t.click('/a', browser);
        expect(redirect.status).toBe(302);
        const first = await t.api(csv());
        expect(first.status).toBe(200);
        const rows = await first.text();
        expect(rows.trim().split('\n')).toHaveLength(2);

        t.db.run(shop);
        const script = await t.click('/_/t/shop.js', browser);
        const token = /"([\da-f-]{36})"/.exec(await script.text())?.[1];
        if (!token) throw new Error('Missing device token');
        await t.app.short.sync();
        expect(t.app.clicks.flush()).toBe(1);
        t.db.run(`CREATE TRIGGER pause BEFORE UPDATE OF screen ON clicks
                  BEGIN SELECT RAISE(ABORT, 'device update failed'); END`);
        expect(await post(t.app.short.url, 'signals', { t: token, screen: '800x600' })).toBe(204);
        expect(await t.status('/api/export')).toBe(503);
        expect(await t.status(csv())).toBe(503);
        const { writer } = await t.get<AboutResponse>('/api/about');
        expect(writer).toEqual({
            pendingClicks: 0,
            pendingSignals: 1,
            pendingEventBatches: 0,
            lastFailureAgeMs: expect.any(Number)
        });
        t.db.run('DROP TRIGGER pause');
        const exported = await t.api('/api/export');
        expect(exported.status).toBe(200);
        using copy = Database.deserialize(new Uint8Array(await exported.arrayBuffer()));
        expect(copy.query('SELECT js, screen FROM clicks WHERE view = ?').get(token)).toEqual({
            js: 1,
            screen: '800x600'
        });
        const next = await t.api(csv());
        expect(next.status).toBe(200);
        expect(await next.text()).toContain('800x600');
    } finally {
        await t.close();
    }
});

test('both exports refuse a failed event write and CSV applies its filter after recovery', async () => {
    const t = testApp({ file: path.join(dir, 'event-export.db') });
    try {
        await t.app.short.ready;
        t.db.run(shop);
        t.db.run("INSERT INTO clicks (link_id, ts, view) VALUES (1, ?, 'cart')", [Date.now()]);
        t.db.run(`CREATE TRIGGER pause BEFORE INSERT ON events
                  BEGIN SELECT RAISE(ABORT, 'event write failed'); END`);
        const report = { v: 'cart', e: [{ n: 'checkout_started', i: 'sale' }] };
        expect(await post(t.app.short.url, 'events', report)).toBe(204);
        const filtered = `${csv()}&q=event%3A%3Dcheckout_started`;
        expect(await t.status(filtered)).toBe(503);
        expect(await t.status('/api/export')).toBe(503);
        t.db.run('DROP TRIGGER pause');
        const recovered = await t.api(filtered);
        expect(recovered.status).toBe(200);
        const rows = await recovered.text();
        expect(rows.trim().split('\n')).toHaveLength(2);
    } finally {
        await t.close();
    }
});

test('shutdown retries a transient write failure after the periodic timer has stopped', async () => {
    using db = openDatabase(':memory:');
    addLink(db);
    const clicks = new ClickBuffer(db, { salt: 'test', shortHost: 's.example' });
    clicks.start();
    clicks.push(rawClick({}));
    db.run('PRAGMA query_only = ON');
    const stopped = clicks.stop();
    expect(clicks.unsaved).toBe(1);
    db.run('PRAGMA query_only = OFF');
    await stopped;
    expect(clicks.unsaved).toBe(0);
    expect(db.query('SELECT count(*) AS n FROM clicks').get()).toEqual({ n: 1 });
});

test('a failed hostname update cannot roll back the last click or fail shutdown', async () => {
    using db = openDatabase(':memory:');
    addLink(db);
    const clicks = new ClickBuffer(db, {
        salt: 'test',
        shortHost: 's.example',
        reverseDns: () => Promise.resolve('visitor.example')
    });
    clicks.push(rawClick({}));
    clicks.flush();
    await Bun.sleep(0);
    expect(clicks.pending).toBe(1);
    db.run(`CREATE TRIGGER pause BEFORE UPDATE OF hostname ON clicks
            BEGIN SELECT RAISE(ABORT, 'hostname update failed'); END`);
    clicks.push(rawClick({ ip: '' }));
    await clicks.stop();
    expect(clicks.unsaved).toBe(0);
    expect(db.query('SELECT count(*) AS n FROM clicks').get()).toEqual({ n: 2 });
});

test('shutdown rejects with pending counts if the final worker batch stays unwritable', async () => {
    const file = path.join(dir, 'unwritable.db');
    const t = testApp({ file });
    try {
        await t.app.short.ready;
        addLink(t.db);
        const redirect = await t.click('/a');
        expect(redirect.status).toBe(302);
        t.db.run('PRAGMA query_only = ON');
        await rejects(t.app.stop(), /clicks=1, device reports=0, event batches=0/);
        expect(t.app.clicks.unsaved).toBe(1);
    } finally {
        t.db.close();
    }
    using saved = new Database(file, { readonly: true });
    expect(saved.query('SELECT id FROM clicks').get()).toBeNull();
});

test('a failed bind rejects startup and releases the database on stop', async () => {
    const occupied = Bun.serve({ port: 0, fetch: () => new Response() });
    const file = path.join(dir, 'busy.db');
    const t = testApp({ file, env: { SHORT_PORT: String(occupied.port) } });
    try {
        await rejects(t.app.short.ready, /Redirect worker/);
    } finally {
        await t.close();
        await occupied.stop(true);
    }
    expect(() => rmSync(file)).not.toThrow();
});

test('a purchase is saved before its sender is told, along with the view and events before it', async () => {
    const t = testApp({ file: path.join(dir, 'events.db'), env: { EVENTS_KEY: eventsKey } });
    try {
        await t.app.short.ready;
        t.db.run(shop);
        const script = await t.click(
            '/_/t.js?id=shop&u=https%3A%2F%2Fshop.example%2Fcart',
            browser
        );
        const view = /"([\da-f-]{36})"/.exec(await script.text())?.[1];
        expect(view).toBeDefined();
        const buy = (id: string, v = view) =>
            post(t.app.short.url, 'events', { v, e: [order(id)] }, true);
        const names = () =>
            t.db
                .query<{ name: string; event_id: string }, []>(
                    'SELECT name, event_id FROM events ORDER BY id'
                )
                .all()
                .map(e => `${e.name} ${e.event_id}`);

        const report = { v: view, e: [{ i: 'e1', n: 'link_click', p: {} }] };
        expect(await post(t.app.short.url, 'events', report)).toBe(204);
        expect(await buy('order-1')).toBe(204);
        // Read straight away: nothing here waits for a flush.
        expect(names()).toEqual(['link_click e1', 'checkout_completed order-1']);
        expect(await Promise.all([buy('order-1'), buy('order-1', 'unknown')])).toEqual([204, 404]);
        expect(names()).toHaveLength(2);

        t.db.run(
            "CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END"
        );
        expect(await buy('order-2')).toBe(503);
        t.db.run('DROP TRIGGER full');
        // The sender retries, and the order still counts once.
        expect(await buy('order-2')).toBe(204);
        expect(names()).toHaveLength(3);
    } finally {
        await t.close();
    }
});

test('a full writer withholds new view IDs until commit and keeps an issued view for retry', async () => {
    using db = openDatabase(path.join(dir, 'pressure.db'));
    db.run(shop);
    const clicks = new ClickBuffer(db, { salt: 'test', shortHost: 's.example', maxBuffered: 1 });
    const service = startRedirectService({
        db,
        clicks,
        eventsKey,
        port: 0,
        signalsUrl: 'https://s.example/_/signals'
    });
    try {
        await service.ready;
        const script = async () => {
            const response = await fetch(new URL('/_/t/shop.js', service.url), {
                headers: browser
            });
            return response.text();
        };
        const view = /"([\da-f-]{36})"/.exec(await script())?.[1];
        expect(view).toBeDefined();
        const buy = () => post(service.url, 'events', { v: view, e: [order('order-1')] }, true);
        db.run('PRAGMA query_only = ON');
        expect(await buy()).toBe(503);
        expect(db.query('SELECT id FROM events').get()).toBeNull();
        expect(await buy()).toBe(503); // The first failed report still occupies the only slot.
        expect(await script()).toBe('');
        const report = () => post(service.url, 'signals', { t: view, screen: '800x600' });
        expect(await report()).toBe(204);
        expect(await report()).toBe(503);
        await service.sync();
        expect(clicks.unsaved).toBe(3);
        db.run('PRAGMA query_only = OFF');
        expect(clicks.flush()).toBe(1);
        expect(await buy()).toBe(204);
        expect(
            db
                .query(
                    `SELECT view, screen, event_id FROM clicks c
                         JOIN events e ON e.click_id = c.id`
                )
                .all()
        ).toEqual([{ view, screen: '800x600', event_id: 'order-1' }]);
        expect(await script()).not.toBe('');
    } finally {
        await service.stop();
        await clicks.stop();
    }
});

test('an ignored order or a failed commit cannot acknowledge a trusted batch', async () => {
    const t = testApp({ env: { EVENTS_KEY: eventsKey } });
    try {
        t.db.run(shop);
        t.db.run("INSERT INTO clicks (link_id, ts, view) VALUES (1, 1, 'cart')");
        const buy = () =>
            post(t.app.short.url, 'events', { v: 'cart', e: [order('one'), order('two')] }, true);
        const orders = () => t.db.query('SELECT event_id FROM events ORDER BY id').all();
        t.db.run(`CREATE TRIGGER skip BEFORE INSERT ON events WHEN NEW.event_id = 'two'
                  BEGIN SELECT RAISE(IGNORE); END`);
        expect(await buy()).toBe(503);
        expect(orders()).toEqual([]);
        // Both inserts return an id, then SQLite rejects COMMIT.
        t.db.run(`DROP TRIGGER skip;
                  CREATE TABLE deferred_check (id INTEGER REFERENCES links(id) DEFERRABLE INITIALLY DEFERRED);
                  CREATE TRIGGER fail_commit AFTER INSERT ON events
                  BEGIN INSERT INTO deferred_check VALUES (-1); END`);
        expect(await buy()).toBe(503);
        expect(orders()).toEqual([]);
        t.db.run('DROP TRIGGER fail_commit');
        expect(await buy()).toBe(204);
        expect(orders()).toEqual([{ event_id: 'one' }, { event_id: 'two' }]);
    } finally {
        await t.close();
    }
});
