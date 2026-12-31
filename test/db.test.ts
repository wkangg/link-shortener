import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ClickBuffer } from '../src/analytics/clicks.ts';
import { copyDatabase, databaseInfo, openDatabase, pingDatabase } from '../src/db/client.ts';
import { createLinkLookup } from '../src/redirect/lookup.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'linklytica-db-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function plans(db: Database, prepare: () => unknown): string {
    const query = spyOn(db, 'query');
    prepare();
    const statements = query.mock.calls.map(([sql]) => sql);
    query.mockRestore();
    return statements
        .flatMap(sql => db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all())
        .map(r => r.detail)
        .join('\n');
}

describe('database', () => {
    test('copies a file database in a worker, including unflushed WAL writes', async () => {
        const db = openDatabase(path.join(tmp, 'export.db'));
        db.run(
            "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('copied', 'https://example.com/', 1, 1)"
        );
        const target = path.join(tmp, 'export-copy.db');
        await copyDatabase(db, target);
        db.close();

        const copy = new Database(target, { readonly: true });
        expect(copy.query('SELECT url FROM links WHERE slug = ?').get('copied')).toEqual({
            url: 'https://example.com/'
        });
        expect(copy.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
        copy.close();

        // VACUUM INTO refuses to overwrite; the worker's error reaches the caller.
        await rejects(copyDatabase(db, target));
    });

    test('creates the file, enables WAL and applies migrations', () => {
        const db = openDatabase(path.join(tmp, 'nested', 'links.db'));
        expect(
            db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode
        ).toBe('wal');
        const tables = db
            .query<{ name: string }, []>(
                "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
            )
            .all()
            .map(r => r.name);
        expect(tables).toEqual(expect.arrayContaining(['_migrations', 'clicks', 'links']));
        expect(pingDatabase(db)).toBe(true);
        db.close();
    });

    test('databaseInfo reads the file path, WAL size and counts', () => {
        const file = path.join(tmp, 'info.db');
        const db = openDatabase(file);
        db.run(
            "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('a', 'https://a.example', 0, 0)"
        );
        db.run('INSERT INTO clicks (link_id, ts) VALUES (1, 1234)');
        const info = databaseInfo(db);
        expect(info).toMatchObject({ path: file, links: 1, clicks: 1, firstClickAt: 1234 });
        expect(info.walBytes).toBeGreaterThan(0);
        expect(info.sizeBytes % 4096).toBe(0);
        db.close();
    });

    test('schema enforces redirect types', () => {
        const db = openDatabase(':memory:');
        const insert = db.query(
            'INSERT INTO links (slug, url, redirect_type, created_at, updated_at) VALUES (?, ?, ?, 0, 0)'
        );
        insert.run('abc', 'https://example.com', 302);
        expect(() => insert.run('xyz', 'https://example.org', 200)).toThrow();
        db.close();
    });

    test('slug lookups ignore case and use the NOCASE index', () => {
        const db = openDatabase(':memory:');
        db.run(
            "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('GitHub', 'https://github.com', 0, 0)"
        );
        const lookup = createLinkLookup(db);
        expect(lookup('github')?.url).toBe('https://github.com');
        expect(lookup('GITHUB')?.url).toBe('https://github.com');
        expect(plans(db, () => createLinkLookup(db))).toContain('links_slug_nocase');
        db.close();
    });

    test('token expiry searches pending clicks by time and reports look up individual tokens', () => {
        const db = openDatabase(':memory:');
        const plan = plans(db, () => new ClickBuffer(db, { shortHost: 's.example', salt: 'salt' }));
        expect(plan).toContain('clicks_pending_ts');
        expect(plan).toContain('clicks_token');
        expect(plan).not.toContain('SCAN clicks');
        db.close();
    });

    test('pingDatabase is false once closed', () => {
        const db = openDatabase(':memory:');
        db.close();
        expect(pingDatabase(db)).toBe(false);
    });
});
