// The public listener owns its cache and a read-only WAL connection. Nothing on
// this thread waits for the dashboard, enrichment, or the SQLite writer.
import { Database } from 'bun:sqlite';

import type { ClickRecord } from './analytics/clicks.ts';
import { parseUserAgent } from './analytics/ua.ts';
import { tuneReads } from './db/client.ts';
import { LinkCache } from './redirect/cache.ts';
import { createLinkLookup } from './redirect/lookup.ts';
import { startRedirectServer } from './redirect/server.ts';
import type { EventBatch } from './shared/events.ts';

declare const self: Worker;

export type Command =
    | { file: string; port: number; signalsUrl: string; eventsKey: string | null }
    | { invalidate: string }
    | { saved: boolean }
    | number
    | 'sync'
    | 'stop';
export type Reply =
    { url: string } | { purchase: EventBatch } | ClickRecord[] | 'synced' | 'stopped';

const cache = new LinkCache();
let db: Database;
let server: ReturnType<typeof startRedirectServer>;

// A message per click would put serialization and scheduling on the hot path.
// Only allow a bounded number of records in transit if the writer is stuck.
const BATCH_SIZE = 256;
const MAX_IN_FLIGHT = 100_000;
// Leave room for requests already in progress. A single shared wait slows
// repeat requests during a long checkpoint without tying availability to
// SQLite. Even if the writer stalls completely, no response waits over one turn
// of this timer for it.
const HIGH_WATER = 90_000;
const MAX_WAIT_MS = 25;
let pressure: PromiseWithResolvers<void> | undefined;
let timeout: ReturnType<typeof setTimeout> | undefined;
let batch: ClickRecord[] = [];
let inFlight = 0;
let dropped = 0;
/** Purchases the writer hasn't answered for, oldest first. */
const purchases: ((saved: boolean) => void)[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

function send(message: Reply) {
    self.postMessage(message);
}

function flush() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (batch.length === 0) return;
    send(batch);
    inFlight += batch.length;
    batch = [];
}

/** Queues a record for the writer. False when it was dropped. */
function push(record: ClickRecord): boolean {
    if (inFlight + batch.length >= HIGH_WATER && !pressure) {
        pressure = Promise.withResolvers<void>();
        timeout = setTimeout(resume, MAX_WAIT_MS);
    }
    if (inFlight + batch.length >= MAX_IN_FLIGHT) {
        dropped++;
        return false;
    }
    batch.push(record);
    if (batch.length === BATCH_SIZE) flush();
    else timer ??= setTimeout(flush, 10);
    return true;
}

/** A purchase is on disk before its sender is told so, so this one waits for the writer. */
function savePurchase(purchase: EventBatch): boolean | Promise<boolean> {
    if (inFlight + batch.length >= MAX_IN_FLIGHT) return false;
    // The page view it belongs to may still be in this batch.
    flush();
    const { promise, resolve } = Promise.withResolvers<boolean>();
    purchases.push(resolve);
    send({ purchase });
    return promise;
}

function resume() {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    pressure?.resolve();
    pressure = undefined;
}

async function stop() {
    resume();
    await server.stop();
    flush();
    reportDropped();
    db.close();
    send('stopped');
}

function reportDropped() {
    if (!dropped) return;
    console.error(`[redirect] writer busy, dropped ${dropped} clicks, signals or events`);
    dropped = 0;
}

self.addEventListener('message', (event: MessageEvent<Command>) => {
    const command = event.data;
    if (typeof command === 'number') {
        inFlight -= command;
        if (pressure && inFlight + batch.length < HIGH_WATER) resume();
        reportDropped();
    } else if (command === 'stop') {
        void stop();
    } else if (command === 'sync') {
        flush();
        send('synced');
    } else if ('invalidate' in command) {
        cache.invalidate(command.invalidate);
    } else if ('saved' in command) {
        purchases.shift()?.(command.saved);
    } else {
        db = new Database(command.file, { readonly: true, strict: true });
        try {
            tuneReads(db);
            server = startRedirectServer({
                port: command.port,
                cache,
                lookup: createLinkLookup(db),
                backpressure: () => pressure?.promise,
                clicks: {
                    push,
                    pushSignals: (token, body, ts) => push({ token, body, ts }),
                    pushEvents: events => (events.trusted ? savePurchase(events) : push(events))
                },
                isBot: ua => parseUserAgent(ua).isBot,
                signalsUrl: command.signalsUrl,
                eventsKey: command.eventsKey
            });
        } catch (error) {
            db.close();
            throw error;
        }
        send({ url: server.url.href });
    }
});
