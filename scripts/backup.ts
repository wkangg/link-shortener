// Consistent online backup of the SQLite database, keeping the newest N copies.
// Usage: bun run backup   (DB_PATH, BACKUP_DIR default <db dir>/backups, BACKUP_KEEP default 14)
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

// Only blank ones count as unset, as in the app; other paths are used exactly as given.
const setting = (name: string) => (process.env[name]?.trim() ? process.env[name] : undefined);
const dbPath = setting('DB_PATH') ?? './data/links.db';
const dir = setting('BACKUP_DIR') ?? path.join(path.dirname(dbPath), 'backups');
const retention = process.env.BACKUP_KEEP?.trim() || '14';
const keep = Number(retention);
if (!/^\d+$/.test(retention) || !Number.isSafeInteger(keep) || keep < 1) {
    throw new Error('BACKUP_KEEP must be a positive integer');
}

const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
const target = path.join(dir, `links-${stamp}.db`);
// Only a finished copy gets a backup's name, so a partial one is never kept in place of a good one.
// Random, so a backup started in the same millisecond has its own.
const partial = `${target}.${crypto.randomUUID()}.tmp`;

const sourceStat = statSync(dbPath, { bigint: true });
// SQLite uses the opened path to locate the WAL on Windows.
const db = new Database(dbPath, { readonly: true });

// VACUUM INTO writes a compact, consistent copy without blocking redirects.
try {
    db.run('PRAGMA busy_timeout = 5000');
    mkdirSync(path.resolve(dir), { recursive: true });
    removeLeftovers();
    db.query('VACUUM INTO ?').run(partial);
    renameSync(partial, target);
} catch (error) {
    rmSync(partial, { force: true });
    throw error;
} finally {
    db.close();
}

const old = backupFolder()
    .filter(({ name }) => isBackupName(name))
    .toSorted((a, b) => (a.name < b.name ? 1 : -1))
    .slice(keep);
for (const { file } of old) rmSync(file, { force: true });

console.log(`Backed up ${dbPath} to ${target}; removed ${old.length} old backup(s)`);

/** Every file in the backup folder but the live database, whatever that is called. */
function backupFolder() {
    const backupDir = realpathSync(dir);
    return readdirSync(backupDir, { withFileTypes: true })
        .filter(file => file.isFile())
        .flatMap(({ name }) => {
            const file = path.join(backupDir, name);
            const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
            const live = stat?.dev === sourceStat.dev && stat.ino === sourceStat.ino;
            return stat && !live ? [{ name, file, modified: Number(stat.mtimeMs) }] : [];
        });
}

/**
 * Removes copies left by a backup that was killed. Runs before the new copy, which may need
 * the space. Only those a day old, so one still running is left alone.
 */
function removeLeftovers() {
    for (const { name, file, modified } of backupFolder()) {
        const backup = /^(links-.*\.db)\.[\da-f-]{36}\.tmp(?:-journal)?$/.exec(name)?.[1];
        if (backup && isBackupName(backup) && Date.now() - modified > 86_400_000) {
            rmSync(file, { force: true });
        }
    }
}

function isBackupName(name: string): boolean {
    const parts = /^links-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/.exec(name);
    if (!parts) return false;
    const [, day, hour, minute, second, ms] = parts;
    const iso = `${day}T${hour}:${minute}:${second}.${ms}Z`;
    const date = new Date(iso);
    return Number.isFinite(date.valueOf()) && date.toISOString() === iso;
}
