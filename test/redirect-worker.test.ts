import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Link } from '../src/shared/types.ts';
import { testApp } from './helpers.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'redirect-worker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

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
        const page = await t.click('/tracked', {
            'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15'
        });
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
    const eventsKey = 'test-events-key-1';
    const t = testApp({ file: path.join(dir, 'events.db'), env: { EVENTS_KEY: eventsKey } });
    try {
        await t.app.short.ready;
        t.db.run(`INSERT INTO links (slug, url, kind, created_at, updated_at)
                  VALUES ('shop', 'https://shop.example/', 'pixel', 0, 0)`);
        const script = await t.click('/_/t.js?id=shop&u=https%3A%2F%2Fshop.example%2Fcart', {
            'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15'
        });
        const view = /"([\da-f-]{36})"/.exec(await script.text())?.[1];
        expect(view).toBeDefined();
        const send = async (event: object, headers: Record<string, string> = {}) => {
            const res = await fetch(new URL('/_/events', t.app.short.url), {
                method: 'POST',
                headers,
                body: JSON.stringify({ v: view, e: [event] })
            });
            return res.status;
        };
        const buy = (id: string) =>
            send(
                { i: id, n: 'checkout_completed', p: { value: 4998, currency: 'usd' } },
                { authorization: `Bearer ${eventsKey}` }
            );
        const names = () =>
            t.db
                .query<{ name: string; event_id: string }, []>(
                    'SELECT name, event_id FROM events ORDER BY id'
                )
                .all()
                .map(e => `${e.name} ${e.event_id}`);

        expect(await send({ i: 'e1', n: 'link_click', p: {} })).toBe(204);
        expect(await buy('order-1')).toBe(204);
        // Read straight away: nothing here waits for a flush.
        expect(names()).toEqual(['link_click e1', 'checkout_completed order-1']);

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
