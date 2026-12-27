// Database query benchmark: this working tree against origin/master.
//   1. extracts src/ from the commit where this branch left origin/master into a temp folder
//   2. fills a database with that code's migrations (fixed seed and clock), copies it,
//      and applies this tree's own migrations to the copy
//   3. runs both versions' real query code in turns, and compares each pair of runs
// Everything lives in a temp folder that is deleted afterwards. No configuration is
// read, so DB_PATH is never opened, and no network is used.
// Usage: bun run bench:queries [--base origin/master] [--clicks 300000] [--rounds 30]
import type { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { DISCORD_ENDPOINTS, fill, NOW, queryCases, STANDARD_ENDPOINTS } from './bench-workload.ts';

const { values: args } = parseArgs({
    options: {
        base: { type: 'string', default: 'origin/master' },
        clicks: { type: 'string', default: '300000' },
        rounds: { type: 'string', default: '30' }
    }
});
const clicks = Number(args.clicks);
const rounds = Number(args.rounds);
// With fewer rounds, 90% of them often agree by chance.
if (!(Number.isInteger(clicks) && clicks >= 1000 && Number.isInteger(rounds) && rounds >= 20)) {
    throw new Error('--clicks must be a whole number from 1000, and --rounds from 20');
}

/** A sample repeats a fast query until it takes about this long. */
const SAMPLE_MS = 5;
/** Smaller median changes are reported but not called faster or slower. */
const THRESHOLD = 0.1;
/** Rounds that disagree by more than this factor could hide a real change. */
const NOISY = 1.6;

// The webhook deliverer gets a stub; this stops anything else that would send.
globalThis.fetch = Object.assign(
    () => Promise.reject(new Error('The benchmark must not use the network')),
    { preconnect() {} }
);
// The deliverer logs a failed tick and then pauses, which would look very fast.
console.error = (...message: unknown[]) => {
    throw new Error(message.map(String).join(' '));
};

const repo = path.join(import.meta.dir, '..');
function git(...command: string[]): Buffer {
    const { success, stdout, stderr } = Bun.spawnSync(['git', ...command], {
        cwd: repo,
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }
    });
    if (!success) throw new Error(`git ${command.join(' ')}: ${stderr.toString().trim()}`);
    return stdout;
}

// ---- the two versions ----

/**
 * Applies a version's migrations to its file and leaves it compact and closed. Timing on
 * the connection that filled a database made that side up to twice as slow as a fresh one.
 */
async function prepare(root: string, file: string, use?: (db: Database) => void) {
    const { openDatabase } = (await import(
        pathToFileURL(path.join(root, 'src/db/client.ts')).href
    )) as typeof import('../src/db/client.ts');
    const db = openDatabase(file);
    try {
        use?.(db);
        db.run('VACUUM');
        db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
        db.close();
    }
}

/** Connections to close before the temp folder is deleted. */
const open: Database[] = [];

/** One version's code, from its own source folder, on its own database file. */
async function openSide(root: string, file: string) {
    const load = (file: string): Promise<unknown> =>
        import(pathToFileURL(path.join(root, 'src', file)).href);
    const { openDatabase } = (await load('db/client.ts')) as typeof import('../src/db/client.ts');
    const { Stats } = (await load(
        'analytics/stats.ts'
    )) as typeof import('../src/analytics/stats.ts');
    const { LinkRepo } = (await load(
        'dashboard/links.ts'
    )) as typeof import('../src/dashboard/links.ts');
    const { WebhookDeliverer } = (await load(
        'webhooks/deliverer.ts'
    )) as typeof import('../src/webhooks/deliverer.ts');

    const db = openDatabase(file);
    open.push(db); // Before anything can throw: Windows can't delete an open file.

    const stats = new Stats(db);
    const links = new LinkRepo(db, { invalidate() {} }, () => NOW);
    const webhooks = async (stepMs: number) => {
        let now = NOW;
        let posts = 0;
        let status = 204;
        const deliverer = new WebhookDeliverer(db, {
            shortOrigin: 'https://s.example',
            dashOrigin: 'https://dash.example',
            abuseMinScore: 25,
            allowPrivate: true, // Skips the DNS lookup.
            now: () => now,
            // Past its cap the deliverer drops the oldest events, the tests among them.
            maxPending: clicks * 2,
            concurrency: STANDARD_ENDPOINTS,
            fetch: () => {
                posts++;
                return Promise.resolve(
                    new Response(null, { status, headers: { 'retry-after': '1' } })
                );
            }
        });
        // The first tick, before any timing, delivers one batch to every endpoint. The events
        // it finished show whether both versions select the same ones; then they are put back.
        await deliverer.tick();
        const selected = db
            .query<{ endpoint_id: number; event_id: string }, [number]>(
                'SELECT endpoint_id, event_id FROM webhook_events WHERE finished_at = ? ORDER BY id'
            )
            .all(NOW);
        const reached = new Set(selected.map(event => event.endpoint_id));
        if (reached.size !== STANDARD_ENDPOINTS + DISCORD_ENDPOINTS)
            throw new Error('Some webhook endpoints with due events were not selected');
        db.query(
            "UPDATE webhook_events SET status = 'pending', finished_at = NULL WHERE finished_at = ?"
        ).run(NOW);
        // From here on Discord is rate limited, and standard endpoints are selected but not
        // sent to, so every tick selects the same events.
        status = 429;
        await deliverer.stop();
        return async () => {
            now += stepMs;
            posts = 0;
            await deliverer.tick();
            return { posts, selected };
        };
    };

    const cases: Record<string, () => unknown> = {
        ...queryCases(stats, links),
        // The clock stands still, so Discord endpoints stay paced after the first tick.
        'webhooks: due endpoints': await webhooks(0),
        // Each tick is past the last one's pacing, so it also reads every Discord batch.
        'webhooks: due + pending events': await webhooks(2001)
    };
    // Checking the webhooks wrote to the database.
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    return cases;
}

// ---- measuring ----

async function time(run: () => unknown, times: number): Promise<number> {
    const start = Bun.nanoseconds();
    for (let i = 0; i < times; i++) {
        const result = run();
        if (result instanceof Promise) await result;
    }
    return (Bun.nanoseconds() - start) / 1e6 / times;
}

function quantile(samples: number[], p: number): number {
    const sorted = samples.toSorted((a, b) => a - b);
    const at = p * (sorted.length - 1);
    const low = sorted[Math.floor(at)] ?? 0;
    return low + ((sorted[Math.ceil(at)] ?? low) - low) * (at % 1);
}
const ms = (value: number) => value.toFixed(value < 10 ? 3 : 1);
const spread = (samples: number[]) =>
    `${ms(quantile(samples, 0.5))} (${ms(quantile(samples, 0.25))}-${ms(quantile(samples, 0.75))})`;
const percent = (ratio: number) =>
    ratio >= 2
        ? `${ratio.toFixed(1)}x`
        : `${ratio < 1 ? '' : '+'}${((ratio - 1) * 100).toFixed(1)}%`;
const row = (...cells: string[]) =>
    console.log(cells.map((cell, i) => (i === 0 ? cell.padEnd(32) : cell.padStart(24))).join(''));

const commit = git('merge-base', 'HEAD', args.base).toString().trim();
const dirty = git('status', '--porcelain', '--', 'src').length > 0;
const dir = mkdtempSync(path.join(tmpdir(), 'shortener-bench-queries-'));
const modules = path.join(dir, 'node_modules');
// Ctrl-C ends the current round, so the temp folder is still deleted.
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort());
try {
    // The old code finds its packages here: both sides use the versions installed now.
    symlinkSync(path.join(repo, 'node_modules'), modules, 'junction');
    console.log(`base:   ${commit.slice(0, 7)} (where this branch left ${args.base})`);
    console.log(
        `branch: ${git('rev-parse', '--short', 'HEAD').toString().trim()}${dirty ? ' + uncommitted changes' : ''}`
    );
    console.log(`Building ${clicks.toLocaleString('en-US')} clicks...`);
    const baseRoot = path.join(dir, 'base');
    await new Bun.Archive(git('archive', '--format=tar', commit, 'src')).extract(baseRoot);

    const baseFile = path.join(dir, 'base.db');
    const branchFile = path.join(dir, 'branch.db');
    await prepare(baseRoot, baseFile, db => {
        db.transaction(() => fill(db, clicks))();
        db.query('VACUUM INTO ?').run(branchFile);
    });
    await prepare(repo, branchFile);
    const base = await openSide(baseRoot, baseFile);
    const branch = await openSide(repo, branchFile);

    const cases = Object.entries(base).map(([name, a]) => {
        const b = branch[name];
        if (!b) throw new Error(`No case ${name}`);
        return {
            name,
            a,
            b,
            times: 1,
            base: [] as number[],
            branch: [] as number[],
            same: true
        };
    });
    // Warm up: compile the code, fill the caches, and size each sample.
    for (const c of cases) {
        c.same = Bun.deepEquals(await c.a(), await c.b());
        for (let i = 0; i < 5; i++) {
            await time(c.b, 1);
            c.times = Math.max(c.times, Math.ceil(SAMPLE_MS / (await time(c.a, 1))));
        }
        await time(c.a, c.times);
        await time(c.b, c.times);
    }

    console.log(`Measuring ${rounds} rounds...\n`);
    for (let round = 0; round < rounds && !stop.signal.aborted; round++) {
        for (const c of cases) {
            // Taking turns, and swapping who goes first, spreads any drift over both.
            if (round % 2 === 0) c.base.push(await time(c.a, c.times));
            c.branch.push(await time(c.b, c.times));
            if (round % 2 === 1) c.base.push(await time(c.a, c.times));
        }
        await Bun.sleep(0); // Lets Ctrl-C in.
    }

    if (stop.signal.aborted) process.exitCode = 130;
    else {
        row('median ms (middle half)', 'base', 'branch', 'change (80% of rounds)', 'verdict');
        for (const c of cases) {
            const ratios = c.branch.map((value, i) => value / (c.base[i] ?? value));
            const change = quantile(ratios, 0.5);
            const [low, high] = [quantile(ratios, 0.1), quantile(ratios, 0.9)];
            const agreeing = ratios.filter(ratio => (change > 1 ? ratio > 1 : ratio < 1));
            const agree = agreeing.length >= 0.9 * ratios.length;
            const crossed = change >= 1 + THRESHOLD || change <= 1 - THRESHOLD;
            const speed =
                crossed && agree
                    ? change > 1
                        ? 'SLOWER'
                        : 'FASTER'
                    : crossed || high / low > NOISY
                      ? 'too noisy to tell'
                      : 'no clear change';
            const verdict = c.same ? speed : 'results differ';
            row(
                c.name,
                spread(c.base),
                spread(c.branch),
                `${percent(change)} (${percent(low)}..${percent(high)})`,
                verdict
            );
        }
        console.log(
            `\nFaster or slower: the median changed by ${THRESHOLD * 100}% or more, and 90% of rounds agree.`
        );
    }
} finally {
    for (const db of open) db.close();
    // Closes a connection whose migration failed, which nothing else can reach.
    Bun.gc(true);
    // First, so that deleting the folder can never reach the real packages.
    if (existsSync(modules)) unlinkSync(modules);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
