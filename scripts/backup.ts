// Consistent online backup of the SQLite database, keeping the newest N copies.
// Usage: bun run backup   (DB_PATH, BACKUP_DIR default <db dir>/backups, BACKUP_KEEP default 14)
import { Database } from 'bun:sqlite';
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

const dbPath = process.env.DB_PATH || './data/links.db';
const dir = process.env.BACKUP_DIR ?? path.join(path.dirname(dbPath), 'backups');
const retention = (process.env.BACKUP_KEEP ?? '14').trim();
const keep = Number(retention);
if (!/^\d+$/.test(retention) || !Number.isSafeInteger(keep) || keep < 1) {
    throw new Error('BACKUP_KEEP must be a positive integer');
}

const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
const target = path.join(dir, `links-${stamp}.db`);

const sourceStat = statSync(dbPath, { bigint: true });
// SQLite uses the opened path to locate the WAL on Windows.
const db = new Database(dbPath, { readonly: true });

// VACUUM INTO writes a compact, consistent copy without blocking redirects.
try {
    db.run('PRAGMA busy_timeout = 5000');
    mkdirSync(dir, { recursive: true });
    db.query('VACUUM INTO ?').run(target);
} finally {
    db.close();
}

const backupDir = realpathSync(dir);
const old = readdirSync(backupDir, { withFileTypes: true })
    .filter(file => {
        if (!file.isFile() || !isBackupName(file.name)) return false;
        const stat = statSync(path.join(backupDir, file.name), {
            bigint: true,
            throwIfNoEntry: false
        });
        return stat && (stat.dev !== sourceStat.dev || stat.ino !== sourceStat.ino);
    })
    .map(file => file.name)
    .toSorted()
    .toReversed()
    .slice(keep);
for (const file of old) rmSync(path.join(backupDir, file));

console.log(`Backed up ${dbPath} to ${target}; removed ${old.length} old backup(s)`);

function isBackupName(name: string): boolean {
    const parts = /^links-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.db$/.exec(name);
    if (!parts) return false;
    const [, day, hour, minute, second, ms] = parts;
    const iso = `${day}T${hour}:${minute}:${second}.${ms}Z`;
    const date = new Date(iso);
    return Number.isFinite(date.valueOf()) && date.toISOString() === iso;
}
