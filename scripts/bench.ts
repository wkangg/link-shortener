// Usage: bun run bench [--seconds 5] [--concurrency 64] [--rate 10000]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { ClickBuffer } from '../src/analytics/clicks.ts';
import { openDatabase } from '../src/db/client.ts';
import { LinkCache } from '../src/redirect/cache.ts';
import { createRedirectHandler } from '../src/redirect/handler.ts';
import { createLinkLookup } from '../src/redirect/lookup.ts';

const { values } = parseArgs({
    options: {
        seconds: { type: 'string', default: '5' },
        concurrency: { type: 'string', default: '64' },
        rate: { type: 'string', default: '0' }
    }
});
const seconds = Number(values.seconds);
const concurrency = Number(values.concurrency);
const rate = Number(values.rate);
if (!(
    seconds > 0 &&
    Number.isFinite(seconds) &&
    Number.isInteger(concurrency) &&
    concurrency > 0 &&
    Number.isInteger(rate) &&
    rate >= 0
))
    throw new Error('Invalid duration, concurrency or rate');

function percentiles(samples: Float64Array | number[]) {
    const sorted = Float64Array.from(samples).toSorted();
    const at = (p: number) => sorted[Math.floor(p * sorted.length)] ?? 0;
    return { p50: at(0.5), p90: at(0.9), p99: at(0.99), p999: at(0.999), max: sorted.at(-1) ?? 0 };
}
const us = (ms: number) => `${(ms * 1000).toFixed(2)} µs`;
const headers = {
    'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
    'cf-connecting-ip': '192.0.2.1',
    'accept-language': 'en-US,en;q=0.9'
};

// Give each run its own buffer, including enough room for the warmup.
for (const query of ['', '?utm_source=x']) {
    const db = openDatabase(':memory:');
    db.run(
        "INSERT INTO links (slug, url, created_at, updated_at) VALUES ('bench', 'https://example.com/landing', 0, 0)"
    );
    const clicks = new ClickBuffer(db, { shortHost: 's.example', salt: 'bench' });
    const handle = createRedirectHandler({
        cache: new LinkCache(),
        lookup: createLinkLookup(db),
        clicks
    });
    const url = `http://s.example/bench${query}`;
    const n = 80_000;
    const samples = new Float64Array(n);
    for (let i = -20_000; i < n; i++) {
        const req = new Request(url, { headers });
        const t = Bun.nanoseconds();
        void handle(req);
        if (i >= 0) samples[i] = (Bun.nanoseconds() - t) / 1e6;
    }
    if (clicks.unsaved !== n + 20_000) throw new Error('Handler lost clicks');
    const p = percentiles(samples);
    console.log(
        `handler /bench${query} (cached, including click): p50 ${us(p.p50)}  p99 ${us(p.p99)}`
    );
    db.close();
}

// Fixed concurrency measures throughput. With --rate, time requests from when they
// were due, so a server stall doesn't pause the workload and hide its own latency.
const dir = mkdtempSync(path.join(tmpdir(), 'linklytica-bench-'));
const ready = Promise.withResolvers<number>();
let saved = 0;
const server = Bun.spawn(
    [
        process.execPath,
        '--no-env-file',
        path.join(import.meta.dir, 'bench-server.ts'),
        path.join(dir, 'bench.db')
    ],
    {
        stdout: 'inherit',
        stderr: 'inherit',
        ipc(message: { port: number } | { saved: number }) {
            if ('port' in message) ready.resolve(message.port);
            else saved = message.saved;
        }
    }
);
try {
    void server.exited.then(() => ready.reject(new Error('Server exited before startup')));
    const url = `http://127.0.0.1:${await ready.promise}/bench`;
    const latencies: number[] = [];
    let errors = 0;
    const start = performance.now();
    const deadline = start + seconds * 1000;
    const request = async (t: number) => {
        const res = await fetch(url, { headers, redirect: 'manual' });
        await res.arrayBuffer();
        if (res.status === 302 && res.headers.get('location') === 'https://example.com/landing')
            latencies.push(performance.now() - t);
        else errors++;
    };
    const done = Promise.withResolvers<void>();
    let next = 0;
    let active = 0;
    let scheduled = false;
    const pump = () => {
        scheduled = false;
        while (active < concurrency) {
            const now = performance.now();
            const t = rate ? start + (next * 1000) / rate : now;
            if (t >= deadline) {
                if (active === 0) done.resolve();
                return;
            }
            if (t > now) {
                scheduled = true;
                setImmediate(pump);
                return;
            }
            active++;
            next++;
            void request(t).then(() => {
                active--;
                if (!scheduled) pump();
            }, done.reject);
        }
    };
    pump();
    await done.promise;
    const elapsed = performance.now() - start;
    // The last request can finish before the paced window does.
    const measured = rate ? Math.max(elapsed, seconds * 1000) : elapsed;
    server.send('stop');
    const code = await server.exited;
    const drain = performance.now() - start - elapsed;
    const p = percentiles(latencies);
    console.log(
        `http (${concurrency} concurrent, ${rate ? `${rate}/s` : 'unpaced'}, ${seconds}s): ${Math.round((latencies.length * 1000) / measured).toLocaleString()} req/s  ` +
            `p50 ${p.p50.toFixed(2)} ms  p90 ${p.p90.toFixed(2)} ms  p99 ${p.p99.toFixed(2)} ms  p99.9 ${p.p999.toFixed(2)} ms  max ${p.max.toFixed(2)} ms  errors ${errors}`
    );
    console.log(
        `Saved ${saved}/${latencies.length} clicks, including ${drain.toFixed(0)} ms to drain and stop.`
    );
    if (code || errors || saved !== latencies.length) throw new Error('Incomplete benchmark');
} finally {
    if (server.exitCode === null) server.kill();
    await server.exited;
    rmSync(dir, { recursive: true, force: true });
}
