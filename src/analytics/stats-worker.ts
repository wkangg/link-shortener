// Answers the dashboard's stats queries on its own read-only connection, off the
// server's thread: SQLite calls block the thread they run on, and that thread also
// serves redirects. With WAL the reads never block the click writer.
import { Database } from 'bun:sqlite';

import { LinkOrderChangedError, LinkRepo, type ListOptions } from '../dashboard/links.ts';
import { tuneReads } from '../db/client.ts';
import { BadQueryError, Stats } from './stats.ts';

declare const self: Worker;

export type StatsMethod = 'summary' | 'behavior' | 'timeseries' | 'top' | 'suggest' | 'history';
export type StatsInit = { file: string; abuseMinScore: number };
export type StatsRequest = { id: number } & (
    { method: StatsMethod; args: unknown[] } | { method: 'linkPage'; args: [ListOptions, string] }
);
/** A query's answer, or `stopped` once the connection is closed. */
export type StatsReply =
    | 'stopped'
    | { id: number; ok: true; value: unknown }
    | { id: number; ok: false; message: string; badQuery: boolean; linkOrderChanged?: boolean };

let db: Database | null = null;
let stats: Stats | null = null;
let links: LinkRepo | null = null;

self.addEventListener('message', (event: MessageEvent<StatsInit | StatsRequest | 'stop'>) => {
    const data = event.data;
    if (data === 'stop') {
        db?.close();
        db = stats = null;
        links = null;
        self.postMessage('stopped');
        return;
    }
    if (!('id' in data)) {
        db = new Database(data.file, { readonly: true, strict: true });
        tuneReads(db);
        stats = new Stats(db, { abuseMinScore: data.abuseMinScore });
        links = new LinkRepo(db, { invalidate() {} }, Date.now, data.abuseMinScore);
        return;
    }
    let reply: StatsReply;
    try {
        if (!db || !stats || !links) throw new Error('The stats worker has no database');
        let value: unknown;
        if (data.method === 'linkPage') {
            // A deep click sort can need a large temporary index. Let it spill to disk.
            db.run('PRAGMA temp_store = FILE');
            try {
                value = links.list(...data.args);
            } finally {
                db.run('PRAGMA temp_store = MEMORY');
            }
        } else {
            const method = stats[data.method] as (...args: unknown[]) => unknown;
            // The history's total and its page must agree while the server writes clicks.
            const s = stats;
            value = db.transaction(() => method.apply(s, data.args))();
        }
        reply = { id: data.id, ok: true, value };
    } catch (error) {
        reply = {
            id: data.id,
            ok: false,
            message: error instanceof Error ? error.message : String(error),
            badQuery: error instanceof BadQueryError,
            linkOrderChanged: error instanceof LinkOrderChangedError
        };
    }
    self.postMessage(reply);
});
