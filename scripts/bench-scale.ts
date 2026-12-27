// One disposable database, no application config, network, backups or base checkout.
import type { Database, Statement } from 'bun:sqlite';
import { rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { StatsReader } from '../src/analytics/stats-reader.ts';
import { ABUSE_MIN_SCORE, Stats } from '../src/analytics/stats.ts';
import { LinkRepo } from '../src/dashboard/links.ts';
import { databaseInfo, openDatabase } from '../src/db/client.ts';
import { LinkCache } from '../src/redirect/cache.ts';
import { createRedirectHandler } from '../src/redirect/handler.ts';
import { createLinkLookup } from '../src/redirect/lookup.ts';
import { DAY, fill, NOW, queryCases } from './bench-workload.ts';

const { values } = parseArgs({
    options: {
        clicks: { type: 'string', default: '100000' },
        rounds: { type: 'string', default: '5' },
        plans: { type: 'boolean' },
        // Passed by supervise() to its child process.
        database: { type: 'string' }
    }
});
const clicks = Number(values.clicks);
const rounds = Number(values.rounds);
/** Checked after each phase; a normal run stays far below it. */
const MAX_RSS = 2 ** 30;
const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(1);
if (!Number.isInteger(clicks) || clicks < 1000 || clicks > 3_000_000)
    throw new Error('--clicks must be an integer between 1000 and 3000000');
if (!Number.isInteger(rounds) || rounds < 3 || rounds > 100)
    throw new Error('--rounds must be an integer between 3 and 100');
const available = statfsSync(import.meta.dir).bavail * statfsSync(import.meta.dir).bsize;
if (available < clicks * 600 + 100_000_000)
    throw new Error(
        `Not enough free disk space for this fixture (${mib(available)} MiB available)`
    );

const month = { from: NOW - 30 * DAY, to: NOW, tz: 0, filters: [] };

function resources(label: string, start: number, cpu: NodeJS.CpuUsage) {
    const { user, system } = process.cpuUsage(cpu);
    const rss = process.resourceUsage().maxRSS * 1024;
    console.log(
        `${label}: ${((performance.now() - start) / 1000).toFixed(2)}s wall, ` +
            `${((user + system) / 1e6).toFixed(2)}s CPU, ${mib(rss)} MiB process peak RSS`
    );
    if (rss > MAX_RSS) throw new Error(`Stopped: memory use passed ${mib(MAX_RSS)} MiB`);
}

function build(file: string) {
    const db = openDatabase(file);
    try {
        // Only during generation: one big transaction in WAL mode would hold a second copy
        // of the database. Reopening it restores the application's normal settings.
        const journal = db
            .query<{ journal_mode: string }, []>('PRAGMA journal_mode = DELETE')
            .get();
        if (journal?.journal_mode !== 'delete') throw new Error('Could not turn off WAL');
        const page = db.query<{ page_size: number }, []>('PRAGMA page_size').get();
        if (!page) throw new Error('Missing SQLite page size');
        db.run(`PRAGMA max_page_count = ${Math.floor(3_500_000_000 / page.page_size)}`);
        db.transaction(() => fill(db, clicks, 'scale'))();
    } finally {
        db.close();
    }
}

function cases(db: Database) {
    const stats = new Stats(db);
    const links = new LinkRepo(db, { invalidate() {} }, () => NOW);
    let lookup: ReturnType<typeof createLinkLookup> | undefined;
    return {
        ...queryCases(stats, links),
        'stats: hot link, 180 days': () =>
            stats.summary({ ...month, from: NOW - 180 * DAY, link: 1 }),
        'stats: site behavior, 30 days': () => stats.behavior({ ...month, link: 25 }),
        'search: city only': () => stats.history({ ...month, q: 'city:berlin' }),
        'redirect: slug lookup': () => (lookup ??= createLinkLookup(db))('link-1')
    };
}

// Trace only the warmup. Bun's Statement.toString() expands the last set of bindings.
// Explain the actual queries, including secondary reads such as the history count.
function warmup(db: Database) {
    const statements = new Set<Statement>();
    const traced = new Proxy(db, {
        get(target, key) {
            if (key === 'query')
                return (sql: string) => {
                    const stmt = target.query(sql);
                    statements.add(stmt);
                    return stmt;
                };
            if (key === 'transaction') return target.transaction.bind(target);
            return Reflect.get(target, key);
        }
    });
    for (const [name, run] of Object.entries(cases(values.plans ? traced : db))) {
        run();
        if (values.plans) {
            console.log(name);
            for (const stmt of statements) {
                const plan = db.prepare<{ detail: string }, []>(
                    `EXPLAIN QUERY PLAN ${stmt.toString()}`
                );
                console.log(
                    `  ${plan
                        .all()
                        .map(row => row.detail)
                        .join(' | ')}`
                );
                plan.finalize();
            }
        }
        statements.clear();
    }
}

function percentile(samples: number[], p: number) {
    const sorted = samples.toSorted((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * p) - 1]?.toFixed(3);
}

function measure(db: Database) {
    const start = performance.now();
    const cpu = process.cpuUsage();
    const tests = Object.entries(cases(db)).map(([name, run]) => ({
        name,
        run,
        samples: [] as number[]
    }));
    for (let i = 0; i < rounds; i++) {
        for (const { run, samples } of tests) {
            const before = Bun.nanoseconds();
            run();
            samples.push((Bun.nanoseconds() - before) / 1e6);
        }
    }
    console.log(`Query ms, ${rounds} rounds (median / max)`);
    for (const { name, samples } of tests) {
        console.log(name.padEnd(32), percentile(samples, 0.5), '/', percentile(samples, 1));
    }
    resources('Queries', start, cpu);
}

// Time the synchronous GET handler on this thread with the dashboard on a separate
// read-only connection. Exclude request construction, cache invalidation and validation.
async function redirects(db: Database) {
    const cache = new LinkCache();
    const lookup = createLinkLookup(db);
    const url = lookup('link-1')?.url;
    const handle = createRedirectHandler({
        cache,
        lookup,
        now: () => NOW,
        clicks: { push: () => true, pushSignals() {}, pushEvents: () => false }
    });
    const req = new Request('http://127.0.0.1/link-1');
    function probe(miss: boolean) {
        if (miss) cache.invalidate('link-1');
        const start = Bun.nanoseconds();
        const response = handle(req);
        const us = (Bun.nanoseconds() - start) / 1000;
        if (
            !(response instanceof Response) ||
            response.status !== 302 ||
            response.headers.get('location') !== url
        )
            throw new Error('Unexpected redirect');
        return us;
    }
    const reader = new StatsReader(db, { workers: 1, abuseMinScore: ABUSE_MIN_SCORE });
    try {
        for (let i = 0; i < 1000; i++) probe(i % 2 === 0);
        await reader.summary(month);
        const idle = { hit: [] as number[], miss: [] as number[] };
        const busy = { hit: [] as number[], miss: [] as number[] };
        for (const samples of [idle, busy, busy, idle]) {
            const done = new AbortController();
            async function refresh() {
                if (samples === idle) return;
                while (!done.signal.aborted) await reader.summary(month);
            }
            async function sample() {
                for (let batch = 0; batch < 64; batch++) {
                    await Bun.sleep(1);
                    for (let i = 0; i < 32; i++) {
                        samples.miss.push(probe(true));
                        samples.hit.push(probe(false));
                    }
                }
            }
            await Promise.all([refresh(), sample().finally(() => done.abort())]);
        }
        console.log(`Redirect handler µs, ${idle.hit.length} each (p50 / p95)`);
        for (const [name, samples] of Object.entries({ idle, busy })) {
            for (const [kind, times] of Object.entries(samples))
                console.log(name, kind, percentile(times, 0.5), '/', percentile(times, 0.95));
        }
    } finally {
        await reader.stop();
    }
}

async function run(file: string) {
    // Refuses a file that already exists.
    writeFileSync(file, '', { flag: 'wx' });
    console.log(
        `Bun ${Bun.version} ${process.platform}/${process.arch}, building ${clicks} clicks`
    );
    const start = performance.now();
    const cpu = process.cpuUsage();
    build(file);
    resources('Seed', start, cpu);
    const db = openDatabase(file);
    try {
        const info = databaseInfo(db);
        if (info.clicks !== clicks) throw new Error('Incomplete fixture');
        console.log(
            `SQLite ${info.sqliteVersion}, ${info.links} links, ${info.webhookEvents} webhook events, ${mib(info.sizeBytes)} MiB DB, ${mib(info.walBytes)} MiB WAL`
        );
        warmup(db);
        measure(db);
        await redirects(db);
        resources('Total', start, cpu);
    } finally {
        db.close();
    }
}

/** Runs the benchmark in a child, so Ctrl+C can stop a long query and still clean up. */
async function supervise() {
    const file = path.join(import.meta.dir, '..', `bench-scale-${crypto.randomUUID()}.db`);
    let stopped = false;
    let child: Bun.Subprocess | undefined;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
        process.on(signal, () => {
            stopped = true;
            child?.kill();
        });
    try {
        child = Bun.spawn(
            [
                process.execPath,
                '--no-env-file',
                '--no-install',
                import.meta.path,
                ...process.argv.slice(2),
                '--database',
                file
            ],
            { stdio: ['ignore', 'inherit', 'inherit'] }
        );
        const code = await child.exited;
        process.exitCode = stopped ? 130 : code;
    } finally {
        for (const suffix of ['', '-wal', '-shm', '-journal'])
            rmSync(file + suffix, { force: true, maxRetries: 5 });
    }
}

await (values.database ? run(values.database) : supervise());
