import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    copyDatabase,
    databaseInfo,
    MIGRATIONS_DIR,
    openDatabase,
    pingDatabase
} from '../src/db/client.ts';
import { migrate } from '../src/db/migrate.ts';
import { createLinkLookup } from '../src/redirect/lookup.ts';

const tmp = mkdtempSync(path.join(tmpdir(), 'shortener-db-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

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

    test("0005 marks earlier pixel views that had a token as the script tag's", () => {
        const dir = path.join(tmp, 'migrations-0004');
        mkdirSync(dir);
        const copy = (name: string) =>
            copyFileSync(path.join(MIGRATIONS_DIR, name), path.join(dir, name));
        const files = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql'));
        for (const f of files.filter(f => f < '0005')) copy(f);
        const db = new Database(':memory:');
        migrate(db, dir);
        db.run(
            "INSERT INTO links (id, slug, url, kind, title, created_at, updated_at) VALUES (1, 'p', '', 'pixel', 'P', 0, 0), (2, 'l', 'https://a.example', 'link', NULL, 0, 0)"
        );
        db.run(
            // As use leaves them: the token is cleared once the view reports (js = 1) or
            // expires (js = 0); images and bots never get one (js NULL).
            'INSERT INTO clicks (id, link_id, ts, js) VALUES (1, 1, 0, 1), (2, 1, 0, 0), (3, 1, 0, NULL), (4, 2, 0, 0)'
        );
        for (const f of files) copy(f);
        migrate(db, dir);
        const via = db
            .query<{ via: string | null }, []>('SELECT via FROM clicks ORDER BY id')
            .all();
        expect(via.map(r => r.via)).toEqual(['script', 'script', null, null]);
        db.close();
    });

    test('migrations are idempotent', () => {
        const db = openDatabase(':memory:');
        expect(migrate(db, MIGRATIONS_DIR)).toEqual([]);
        db.close();
    });

    test('schema enforces slug uniqueness and redirect types', () => {
        const db = openDatabase(':memory:');
        const insert = db.query(
            'INSERT INTO links (slug, url, redirect_type, created_at, updated_at) VALUES (?, ?, ?, 0, 0)'
        );
        insert.run('abc', 'https://example.com', 302);
        expect(() => insert.run('abc', 'https://example.org', 302)).toThrow();
        expect(() => insert.run('xyz', 'https://example.org', 200)).toThrow();
        // Slugs are unique regardless of case.
        expect(() => insert.run('ABC', 'https://example.org', 301)).toThrow(
            /UNIQUE constraint failed: links\.slug/
        );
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
        const plan = db
            .query<{ detail: string }, []>(
                "EXPLAIN QUERY PLAN SELECT id FROM links WHERE slug = 'x' COLLATE NOCASE AND archived = 0"
            )
            .all()
            .map(r => r.detail)
            .join('\n');
        expect(plan).toContain('links_slug_nocase');
        db.close();
    });

    test('token expiry searches pending clicks by time and reports look up individual tokens', () => {
        const db = openDatabase(':memory:');
        const plan = (where: string) =>
            db
                .query<{ detail: string }, []>(
                    `EXPLAIN QUERY PLAN UPDATE clicks SET token = NULL WHERE ${where} RETURNING id`
                )
                .all()
                .map(r => r.detail)
                .join('\n');
        expect(plan('token IS NOT NULL AND ts < 1000')).toContain('clicks_pending_ts');
        expect(plan("token = 'report' AND ts >= 1000")).toContain('clicks_token');
        db.close();
    });

    test('pingDatabase is false once closed', () => {
        const db = openDatabase(':memory:');
        db.close();
        expect(pingDatabase(db)).toBe(false);
    });
});
