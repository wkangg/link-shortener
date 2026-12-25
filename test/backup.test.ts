import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import {
    closeSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
    writeSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(tmpdir(), 'shortener-backup-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SCRIPT = path.join(import.meta.dir, '..', 'scripts', 'backup.ts');

/** A folder with a database of about 2 MB, an empty backup folder, and a way to run the script. */
function setup(name: string) {
    const root = path.join(tmp, name);
    const source = path.join(root, 'links.db');
    const dir = path.join(root, 'backups');
    mkdirSync(dir, { recursive: true });
    const db = new Database(source);
    db.run('CREATE TABLE t (x)');
    const insert = db.query('INSERT INTO t VALUES (randomblob(3000))');
    db.transaction(() => {
        for (let i = 0; i < 500; i++) insert.run();
    })();
    db.close();
    return {
        source,
        dir,
        files: () => readdirSync(dir).toSorted(),
        run: (keep: number | string = 14, backupDir = dir) =>
            Bun.spawnSync([process.execPath, '--no-env-file', SCRIPT], {
                env: {
                    ...process.env,
                    DB_PATH: source,
                    BACKUP_DIR: backupDir,
                    BACKUP_KEEP: String(keep)
                }
            })
    };
}

describe('backup script', () => {
    test('writes a complete copy under a backup name', () => {
        const t = setup('complete');
        expect(t.run().exitCode).toBe(0);
        const files = t.files();
        expect(files).toEqual([expect.stringMatching(/^links-[\dTZ-]+\.db$/)]);
        const copy = new Database(path.join(t.dir, files[0] ?? ''), { readonly: true });
        expect(copy.query('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 500 });
        copy.close();
    });

    test('a backup that fails partway leaves nothing behind', () => {
        const t = setup('failed');
        // Damaged pages in the middle: the copy starts, then stops with an error.
        const middle = Math.floor(statSync(t.source).size / 4096 / 2) * 4096;
        const file = openSync(t.source, 'r+');
        writeSync(file, Buffer.alloc(4096 * 20, 255), 0, 4096 * 20, middle);
        closeSync(file);

        expect(t.run().exitCode).not.toBe(0);
        expect(t.files()).toEqual([]);
    });

    test('removes what a killed backup left a day ago, but not a copy still being written', () => {
        const t = setup('killed');
        const id = crypto.randomUUID();
        const old = `links-2026-01-01T00-00-00-000Z.db.${id}.tmp`;
        const running = `links-2026-01-02T00-00-00-000Z.db.${id}.tmp`;
        for (const name of [old, `${old}-journal`, running]) {
            writeFileSync(path.join(t.dir, name), 'partial');
        }
        const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
        for (const name of [old, `${old}-journal`]) {
            utimesSync(path.join(t.dir, name), twoDaysAgo, twoDaysAgo);
        }

        expect(t.run().exitCode).toBe(0);
        const files = t.files();
        expect(files).toHaveLength(2);
        expect(files).toContain(running);
    });

    test('keeps the newest BACKUP_KEEP copies and deletes nothing else', () => {
        const t = setup('retention');
        const oldest = 'links-2026-01-01T00-00-00-000Z.db';
        const older = 'links-2026-01-02T00-00-00-000Z.db';
        const newest = 'links-2026-01-03T00-00-00-000Z.db';
        const others = [
            'links-2026-13-01T00-00-00-000Z.db',
            'links-before-upgrade.db',
            'notes.txt'
        ];
        for (const name of [newest, oldest, older, ...others]) {
            writeFileSync(path.join(t.dir, name), name);
        }
        // The live database itself, under the oldest backup name of all.
        const live = 'links-2025-01-01T00-00-00-000Z.db';
        linkSync(t.source, path.join(t.dir, live));

        expect(t.run(2).exitCode).toBe(0);
        const files = t.files();
        expect(files).toEqual(expect.arrayContaining([live, newest, ...others]));
        // Those, and the copy just made.
        expect(files).toHaveLength(others.length + 3);
        expect(files).not.toContain(oldest);
        expect(files).not.toContain(older);
    });

    test('empty settings count as unset', () => {
        const t = setup('empty');
        // The default folder is `backups` beside the database, which is t.dir.
        expect(t.run('', '').exitCode).toBe(0);
        expect(t.files()).toHaveLength(1);
    });

    test.each(['0', '-1', '1.5', 'all'])('BACKUP_KEEP=%s is refused before any work', keep => {
        const t = setup(`keep-${keep}`);
        const good = 'links-2026-01-01T00-00-00-000Z.db';
        writeFileSync(path.join(t.dir, good), good);
        expect(t.run(keep).exitCode).not.toBe(0);
        expect(t.files()).toEqual([good]);
    });
});
