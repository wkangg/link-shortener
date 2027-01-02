import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import {
    constants,
    copyFileSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ClickBuffer } from '../src/analytics/clicks.ts';
import { databaseInfo, openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrate.ts';
import { createLinkLookup } from '../src/redirect/lookup.ts';
import { WebhookOutbox } from '../src/webhooks/outbox.ts';

const script = path.resolve(import.meta.dir, '../scripts/backup.ts');

/** Only the test owns this directory. Even a default relative DB_PATH stays inside it. */
function fixture() {
    const dir = mkdtempSync(path.join(tmpdir(), 'linklytica-recovery-'));
    const source = path.join(dir, 'source.db');
    return {
        dir,
        source,
        restored: path.join(dir, 'restored.db'),
        backup(file = source) {
            return Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', script], {
                cwd: dir,
                env: { DB_PATH: file, BACKUP_DIR: dir, BACKUP_KEEP: '1' }
            });
        },
        snapshotPath() {
            const copies = readdirSync(dir).filter(name => name.startsWith('links-'));
            expect(copies).toEqual([expect.stringMatching(/^links-[\dTZ-]+\.db$/)]);
            return path.join(dir, copies[0] ?? '');
        },
        [Symbol.dispose]() {
            rmSync(dir, { recursive: true, force: true });
        }
    };
}

test('seed creates a new sample database and refuses to modify it on a second run', () => {
    using files = fixture();
    const demo = path.join(files.dir, 'data', 'demo.db');
    const seed = (file?: string) =>
        Bun.spawnSync(
            [
                process.execPath,
                '--no-env-file',
                '--no-install',
                path.resolve(import.meta.dir, '../scripts/seed.ts'),
                '--clicks',
                '10'
            ],
            {
                cwd: files.dir,
                env: { NODE_ENV: 'development', DB_PATH: file }
            }
        );
    expect(seed().exitCode).toBe(0);
    expect(readdirSync(path.dirname(demo))).toEqual(['demo.db']);
    const before = readFileSync(demo);
    const retry = seed(demo);
    expect(retry.exitCode).not.toBe(0);
    expect(retry.stderr.toString()).toContain('Refusing to seed an existing database');
    expect(readFileSync(demo).equals(before)).toBe(true);
    using db = new Database(demo, { readonly: true });
    expect(db.query('SELECT COUNT(*) AS n FROM clicks').get()).toEqual({ n: 10 });
});

// No server, delivery worker or network lookups. Only the writer and its SQLite outbox.
function reportOrder(db: Database) {
    const buffer = new ClickBuffer(db, {
        shortHost: '127.0.0.1',
        salt: 'synthetic',
        webhooks: new WebhookOutbox(db)
    });
    return buffer.pushEvents({
        trusted: true,
        view: 'page-1',
        session: null,
        engagedMs: null,
        ts: 3000,
        events: [
            {
                id: 'order-1',
                name: 'checkout_completed',
                ts: 3000,
                label: null,
                value: 1250,
                currency: 'CAD',
                props: null
            }
        ]
    });
}

function snapshot(db: Database) {
    return {
        migrations: db.query('SELECT * FROM _migrations ORDER BY name').all(),
        links: db.query('SELECT * FROM links ORDER BY id').all(),
        clicks: db.query('SELECT * FROM clicks ORDER BY id').all(),
        orders: db.query('SELECT * FROM events ORDER BY id').all(),
        endpoints: db.query('SELECT * FROM webhook_endpoints ORDER BY id').all(),
        outbox: db.query('SELECT * FROM webhook_events ORDER BY id').all()
    };
}

test('online backup restores committed WAL rows and pending retries without duplicating an order', () => {
    using files = fixture();
    using db = openDatabase(files.source);
    db.run('PRAGMA wal_autocheckpoint = 0');
    db.run(`
        INSERT INTO links (id, slug, kind, url, title, created_at, updated_at) VALUES
            (11, 'Sale', 'link', 'http://127.0.0.1/sale', NULL, 0, 0),
            (12, 'shop', 'pixel', '', 'Shop', 0, 0);
        INSERT INTO clicks (id, link_id, ts, view, session) VALUES
            (21, 11, 1000, NULL, NULL), (22, 12, 2000, 'page-1', 'visit-1');
        INSERT INTO webhook_endpoints (kind, url, clicks, site_events, created_at, updated_at)
            VALUES ('standard', 'http://127.0.0.1/hook', 0, '["checkout_completed"]', 0, 0);
    `);
    expect(reportOrder(db)).toBe(true);
    db.run(
        'UPDATE webhook_events SET attempts = 2, last_status = 503, due_at = created_at + 60000'
    );
    const committed = snapshot(db);
    expect(committed.orders).toEqual([
        expect.objectContaining({
            id: 1,
            click_id: 22,
            event_id: 'order-1',
            name: 'checkout_completed',
            value: 1250,
            currency: 'CAD'
        })
    ]);
    expect(committed.outbox).toEqual([
        expect.objectContaining({
            type: 'site.event',
            status: 'pending',
            attempts: 2,
            site_id: 12,
            click_id: 22,
            site_event_id: 1,
            event_id: expect.any(String)
        })
    ]);
    expect(databaseInfo(db).walBytes).toBeGreaterThan(0);

    // Interrupt a writer after it has changed several tables but before COMMIT.
    db.run(`BEGIN;
        UPDATE webhook_events SET status = 'delivered';
        UPDATE events SET value = 0;
        INSERT INTO clicks (link_id, ts) VALUES (11, 4000);`);
    expect(db.inTransaction).toBe(true);
    const result = files.backup();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    db.close();
    {
        using reopened = openDatabase(files.source);
        expect(snapshot(reopened)).toEqual(committed);
    }
    const backup = files.snapshotPath();
    const original = readFileSync(backup);
    copyFileSync(backup, files.restored, constants.COPYFILE_EXCL);
    {
        using check = new Database(files.restored, { readonly: true });
        expect(check.query('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
        expect(check.query('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(snapshot(check)).toEqual(committed);
    }

    using restored = openDatabase(files.restored);
    expect(createLinkLookup(restored)('sale')).toMatchObject({
        id: 11,
        url: 'http://127.0.0.1/sale'
    });
    expect(snapshot(restored)).toEqual(committed);
    expect(reportOrder(restored)).toBe(true);
    expect(snapshot(restored)).toEqual(committed);
    expect(readFileSync(backup)).toEqual(original);
});

test('a failed backup leaves the last good snapshot available with retention set to one', () => {
    using files = fixture();
    using db = openDatabase(files.source);
    db.run(
        "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('safe', 'http://127.0.0.1/', 0, 0)"
    );
    const result = files.backup();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const good = files.snapshotPath();
    const bytes = readFileSync(good);
    const partial = path.join(files.dir, 'incomplete.db');
    writeFileSync(partial, bytes.subarray(0, 100));
    expect(files.backup(partial).exitCode).toBeGreaterThan(0);
    expect(files.snapshotPath()).toBe(good);
    expect(readFileSync(good)).toEqual(bytes);
});

test('failed rebuild rolls back schema and rows, leaves no record and can retry after reopen', () => {
    using files = fixture();
    const file = '9999_fixture.sql';
    writeFileSync(
        path.join(files.dir, file),
        `-- migrate: foreign_keys off
        ALTER TABLE links ADD COLUMN fixture INTEGER;
        INSERT INTO link_tags (link_id, tag) VALUES (42, 'fixture');`
    );
    {
        using db = openDatabase(files.source);
        expect(() => migrate(db, files.dir)).toThrow('Foreign key violation after migration');
        expect(db.inTransaction).toBe(false);
        expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    }
    using reopened = openDatabase(files.source);
    expect(reopened.query('SELECT name FROM _migrations WHERE name = ?').all(file)).toEqual([]);
    expect(
        reopened.query("SELECT name FROM pragma_table_info('links') WHERE name = 'fixture'").all()
    ).toEqual([]);
    expect(reopened.query('SELECT * FROM link_tags').all()).toEqual([]);
    reopened.run(
        "INSERT INTO links (id, slug, url, created_at, updated_at) VALUES (42, 'ok', 'http://127.0.0.1/', 0, 0)"
    );
    expect(migrate(reopened, files.dir)).toEqual([file]);
    expect(migrate(reopened, files.dir)).toEqual([]);
    expect(reopened.query('SELECT * FROM link_tags').all()).toEqual([
        { link_id: 42, tag: 'fixture' }
    ]);
});
