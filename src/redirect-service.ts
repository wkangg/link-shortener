import type { Database } from 'bun:sqlite';

import type { ClickBuffer } from './analytics/clicks.ts';
import { parseUserAgent } from './analytics/ua.ts';
import type { Command, Reply } from './redirect-worker.ts';
import { LinkCache } from './redirect/cache.ts';
import { createLinkLookup } from './redirect/lookup.ts';
import { startRedirectServer } from './redirect/server.ts';

interface Options {
    db: Database;
    port: number;
    signalsUrl: string;
    eventsKey: string | null;
    clicks: ClickBuffer;
}

export function startRedirectService({ db, port, signalsUrl, eventsKey, clicks }: Options) {
    const file = db.filename;
    // An in-memory database can't be opened on a second connection.
    if (!file || file === ':memory:') {
        const cache = new LinkCache();
        const server = startRedirectServer({
            port,
            signalsUrl,
            eventsKey,
            clicks,
            cache,
            lookup: createLinkLookup(db),
            isBot: ua => parseUserAgent(ua).isBot
        });
        return {
            url: server.url,
            port: server.port,
            ready: Promise.resolve(),
            invalidate: (slug: string) => cache.invalidate(slug),
            sync: () => Promise.resolve(),
            stop: () => server.stop()
        };
    }

    const worker = new Worker(new URL('redirect-worker.ts', import.meta.url));
    const ready = Promise.withResolvers<void>();
    const waiting: PromiseWithResolvers<void>[] = [];
    let stopping: PromiseWithResolvers<void> | undefined;
    let closed = false;
    let url: URL;

    function send(message: Command) {
        if (!closed) worker.postMessage(message);
    }

    worker.addEventListener('message', (event: MessageEvent<Reply>) => {
        const reply = event.data;
        if (reply === 'stopped') {
            closed = true;
            worker.terminate();
            stopping?.resolve();
        } else if (reply === 'synced') {
            waiting.shift()?.resolve();
        } else if (Array.isArray(reply)) {
            clicks.accept(reply, { reserved: true });
            // This acknowledges receipt only. The writer owns the slots until commit.
            send(reply.length);
        } else if ('purchase' in reply) {
            send({ saved: clicks.pushEvents(reply.purchase) });
        } else {
            url = new URL(reply.url);
            ready.resolve();
        }
    });
    function failed(error: Error) {
        if (closed) return;
        closed = true;
        worker.terminate();
        ready.reject(error);
        for (const pending of waiting) pending.reject(error);
        stopping?.reject(error);
        // During shutdown app.stop() drains the writer. On an unexpected exit,
        // save the clicks we already received before failing the process.
        if (url && !stopping) {
            clicks.flush();
            throw error;
        }
    }
    worker.addEventListener('error', event => {
        failed(new Error(`Redirect worker failed: ${event.message}`));
    });
    worker.addEventListener('close', () => {
        failed(new Error('Redirect worker exited unexpectedly'));
    });
    send({ file, port, signalsUrl, eventsKey, slots: clicks.slots });

    return {
        ready: ready.promise,
        get url() {
            return url;
        },
        get port() {
            return Number(url.port || 80);
        },
        invalidate(slug: string) {
            send({ invalidate: slug });
        },
        // Messages are FIFO in both directions. Once this resolves, earlier slug
        // changes have taken effect and earlier clicks have reached ClickBuffer.
        sync() {
            if (stopping) return stopping.promise;
            if (closed) return Promise.reject(new Error('Redirect worker unavailable'));
            const pending = Promise.withResolvers<void>();
            waiting.push(pending);
            send('sync');
            return pending.promise;
        },
        stop() {
            if (closed) return Promise.resolve();
            if (!stopping) {
                stopping = Promise.withResolvers<void>();
                send('stop');
            }
            return stopping.promise;
        }
    };
}
