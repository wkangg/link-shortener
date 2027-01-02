import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ClickClassifier } from '../src/analytics/classify.ts';
import { ClickBuffer, type ReverseDns } from '../src/analytics/clicks.ts';
import { backfillDatacenterHostnames } from '../src/analytics/datacenter.ts';
import {
    createAbuseIpdb,
    IpReputation,
    parseCheck,
    RateLimitedError,
    type Reputation
} from '../src/analytics/reputation.ts';
import { Stats } from '../src/analytics/stats.ts';
import { openDatabase } from '../src/db/client.ts';
import type { StatsQuery } from '../src/shared/types.ts';
import { addLink, rawClick } from './helpers.ts';

const T0 = Date.UTC(2026, 9, 10, 12);
const HOUR = 3_600_000;

const ABUSER = '203.0.113.7';
const HOSTING = '198.51.100.20';
const HOME = '192.0.2.44';

const REPUTATIONS: Record<string, Reputation> = {
    [ABUSER]: { score: 87, reports: 412, usageType: 'Fixed Line ISP', isp: 'Shady Broadband' },
    [HOSTING]: {
        score: 0,
        reports: 0,
        usageType: 'Data Center/Web Hosting/Transit',
        isp: 'Example Cloud'
    },
    [HOME]: { score: 0, reports: 0, usageType: 'Fixed Line ISP', isp: 'Friendly Telecom' }
};

/** Resolves once pending lookups (resolved promises) and their callbacks have run. */
const settle = () => Bun.sleep(5);

const click = (ip: string, ts = T0) =>
    rawClick({
        ts,
        ip,
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36',
        country: 'CA'
    });

function setup(opts: { dailyLimit?: number; now?: () => number; reverseDns?: ReverseDns } = {}) {
    const db = openDatabase(':memory:');
    addLink(db);
    const checked: string[] = [];
    let failNext: Error | null = null;
    const reputation = new IpReputation(db, {
        check: ip => {
            checked.push(ip);
            if (failNext) {
                const error = failNext;
                failNext = null;
                return Promise.reject(error);
            }
            const known = REPUTATIONS[ip];
            return known ? Promise.resolve(known) : Promise.reject(new Error('unknown ip'));
        },
        now: opts.now ?? (() => T0),
        dailyLimit: opts.dailyLimit
    });
    const clicks = new ClickBuffer(db, {
        shortHost: 's.example',
        salt: 'salt',
        reputation,
        reverseDns: opts.reverseDns
    });
    const rows = () =>
        db
            .query<{ ip: string; abuse_score: number | null; isp: string | null; dc: number }, []>(
                'SELECT ip, abuse_score, isp, is_datacenter AS dc FROM clicks ORDER BY id'
            )
            .all();
    return {
        db,
        reputation,
        clicks,
        rows,
        checked,
        failWith: (error: Error) => {
            failNext = error;
        }
    };
}

describe('parseCheck', () => {
    test('reads and clamps the AbuseIPDB fields', () => {
        expect(
            parseCheck({
                abuseConfidenceScore: 100,
                totalReports: 9,
                usageType: 'Data Center/Web Hosting/Transit',
                isp: '  DigitalOcean LLC '
            })
        ).toEqual({
            score: 100,
            reports: 9,
            usageType: 'Data Center/Web Hosting/Transit',
            isp: 'DigitalOcean LLC'
        });
        expect(parseCheck({ abuseConfidenceScore: 400, usageType: '', isp: 5 })).toEqual({
            score: 100,
            reports: 0,
            usageType: null,
            isp: null
        });
        expect(parseCheck({})).toEqual({ score: 0, reports: 0, usageType: null, isp: null });
    });
});

describe('createAbuseIpdb', () => {
    test('sends the key, parses the response, and maps 429 to a rate limit', async () => {
        const seen: { ip: string | null; key: string | null }[] = [];
        const server = Bun.serve({
            port: 0,
            fetch(req) {
                const url = new URL(req.url);
                const ip = url.searchParams.get('ipAddress');
                seen.push({ ip, key: req.headers.get('key') });
                if (ip === '203.0.113.1') {
                    return new Response('{}', { status: 429, headers: { 'Retry-After': '120' } });
                }
                if (ip === '203.0.113.2') return new Response('nope', { status: 401 });
                return Response.json({
                    data: {
                        ipAddress: ip,
                        abuseConfidenceScore: 73,
                        totalReports: 12,
                        usageType: 'Data Center/Web Hosting/Transit',
                        isp: 'Example Hosting'
                    }
                });
            }
        });
        try {
            const check = createAbuseIpdb('secret-key', { baseUrl: server.url.origin });
            expect(await check('198.51.100.9')).toEqual({
                score: 73,
                reports: 12,
                usageType: 'Data Center/Web Hosting/Transit',
                isp: 'Example Hosting'
            });
            expect(seen[0]).toEqual({ ip: '198.51.100.9', key: 'secret-key' });

            const before = Date.now();
            const limited = await check('203.0.113.1').catch((error: unknown) => error);
            expect(limited).toBeInstanceOf(RateLimitedError);
            expect((limited as RateLimitedError).retryAt).toBeGreaterThanOrEqual(before + 120_000);
            const unauthorized = await check('203.0.113.2').catch((error: unknown) => error);
            expect(unauthorized).toBeInstanceOf(Error);
            expect((unauthorized as Error).message).toContain('401');
        } finally {
            await server.stop(true);
        }
    });
});

describe('IpReputation', () => {
    test('new clicks are checked once per IP and every click from the IP is updated', async () => {
        const t = setup();
        for (const ip of [ABUSER, ABUSER, HOSTING, HOME]) t.clicks.push(click(ip));
        t.clicks.flush();
        await settle();

        expect(t.checked.toSorted()).toEqual([ABUSER, HOME, HOSTING].toSorted());
        expect(t.rows()).toEqual([
            { ip: ABUSER, abuse_score: 87, isp: 'Shady Broadband', dc: 0 },
            { ip: ABUSER, abuse_score: 87, isp: 'Shady Broadband', dc: 0 },
            { ip: HOSTING, abuse_score: 0, isp: 'Example Cloud', dc: 1 },
            { ip: HOME, abuse_score: 0, isp: 'Friendly Telecom', dc: 0 }
        ]);

        t.clicks.push(click(ABUSER, T0 + HOUR));
        t.clicks.flush();
        await settle();
        expect(t.checked.filter(ip => ip === ABUSER)).toHaveLength(1);
        expect(t.rows().at(-1)).toMatchObject({ abuse_score: 87 });
    });

    test('private and invalid addresses are never sent', async () => {
        const t = setup();
        for (const ip of ['10.0.0.1', '192.168.1.5', '127.0.0.1', '::1', 'not-an-ip']) {
            t.clicks.push(click(ip));
        }
        t.clicks.flush();
        await settle();
        expect(t.checked).toEqual([]);
    });

    test('the daily limit holds across restarts after successful checks', async () => {
        const t = setup({ dailyLimit: 2 });
        for (const ip of [ABUSER, HOSTING, HOME]) t.clicks.push(click(ip));
        t.clicks.flush();
        await settle();
        expect(t.checked).toHaveLength(2);
        expect(t.reputation.stats.queued).toBe(1);
        t.reputation.stop();

        const again = new IpReputation(t.db, {
            check: () => Promise.reject(new Error('should not be called')),
            now: () => T0 + HOUR,
            dailyLimit: 2
        });
        again.request(HOME);
        await settle();
        expect(again.stats).toMatchObject({ known: 2, queued: 1, inFlight: 0 });
        again.stop();
    });

    test('an in-flight request reserves the last attempt for all instances', async () => {
        const t = setup({ dailyLimit: 1 });
        const pending = Promise.withResolvers<Reputation>();
        const first = new IpReputation(t.db, {
            check: () => pending.promise,
            now: () => T0,
            dailyLimit: 1
        });
        first.request(HOME);
        t.reputation.request(ABUSER);
        await settle();
        expect(first.stats.inFlight).toBe(1);
        expect(t.checked).toEqual([]);
        expect(t.reputation.stats.queued).toBe(1);
        first.stop();
        t.reputation.stop();
        pending.resolve(parseCheck({}));
    });

    test('a timeout uses the last request until UTC midnight, even after reopening the database', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'reputation-'));
        const attempts: number[] = [];
        const request = async (now: number) => {
            using db = openDatabase(path.join(dir, 'links.db'));
            const service = new IpReputation(db, {
                now: () => now,
                dailyLimit: 1,
                check: () => {
                    attempts.push(now);
                    return Promise.reject(new DOMException('Timed out', 'TimeoutError'));
                }
            });
            service.request(HOME);
            await settle();
            service.stop();
        };
        const errors = spyOn(console, 'error').mockImplementation(() => {});
        try {
            const midnight = T0 + 12 * HOUR;
            await request(T0);
            await request(midnight - 1);
            await request(midnight);
            expect(attempts).toEqual([T0, midnight]);
        } finally {
            errors.mockRestore();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a database error reserving quota is retried before sending the request', async () => {
        let now = T0;
        const t = setup({ dailyLimit: 1, now: () => now });
        const timers = spyOn(globalThis, 'setTimeout');
        const errors = spyOn(console, 'error').mockImplementation(() => {});
        const resume = () => {
            const run = timers.mock.calls.findLast(([, ms]) => (ms ?? 0) >= 60_000)?.[0];
            if (typeof run !== 'function') throw new Error('No resume timer');
            run();
        };
        try {
            t.reputation.request(ABUSER);
            t.reputation.request(HOME);
            await settle();
            expect(t.checked).toEqual([ABUSER]);

            // The next day starts with a database error, so no attempt can be reserved.
            now += 24 * HOUR;
            t.db.run('PRAGMA query_only = ON');
            expect(resume).not.toThrow();
            expect(errors).toHaveBeenCalledTimes(1);
            expect(timers.mock.calls.at(-1)?.[1]).toBe(60_000);

            // A new IP doesn't try again before the minute is up.
            t.db.run('PRAGMA query_only = OFF');
            t.reputation.request(HOSTING);
            await settle();
            expect(t.checked).toEqual([ABUSER]);

            // Yesterday's used-up quota must not count as today's.
            now += 60_000;
            resume();
            await settle();
            expect(t.checked).toEqual([ABUSER, HOME]);
        } finally {
            t.reputation.stop();
            timers.mockRestore();
            errors.mockRestore();
        }
    });

    test('lookups start after the click flush, not inside its transaction', async () => {
        const t = setup();
        const inside: boolean[] = [];
        const reputation = new IpReputation(t.db, {
            check: () => {
                inside.push(t.db.inTransaction);
                return Promise.reject(new Error('not needed'));
            }
        });
        const errors = spyOn(console, 'error').mockImplementation(() => {});
        try {
            const clicks = new ClickBuffer(t.db, {
                shortHost: 's.example',
                salt: 'salt',
                reputation
            });
            clicks.push(click(ABUSER));
            clicks.flush();
            await settle();
            expect(inside).toEqual([false]);
        } finally {
            reputation.stop();
            errors.mockRestore();
        }
    });

    test('a rate limit pauses lookups and keeps the IP queued', async () => {
        const t = setup();
        t.failWith(new RateLimitedError(T0 + HOUR));
        t.clicks.push(click(ABUSER));
        t.clicks.flush();
        await settle();
        expect(t.checked).toEqual([ABUSER]);
        expect(t.reputation.stats.queued).toBe(1);
        expect(t.rows()[0]?.abuse_score).toBeNull();
        t.reputation.stop();
    });

    test('backfill copies cached results and checks the busiest unchecked IPs', async () => {
        const t = setup();
        const insert = t.db.query(
            "INSERT INTO clicks (link_id, ts, source, ip, is_bot) VALUES (1, ?, 'Direct', ?, ?)"
        );
        insert.run(T0 - HOUR, ABUSER, 0);
        insert.run(T0 - HOUR, ABUSER, 0);
        insert.run(T0 - HOUR, HOME, 0);
        insert.run(T0 - HOUR, HOSTING, 1); // bots don't spend quota
        insert.run(T0 - 60 * 24 * HOUR, '203.0.113.99', 0); // too old

        expect(t.reputation.backfill()).toBe(2);
        await settle();
        expect(t.checked).toEqual([ABUSER, HOME]);
        expect(t.rows().map(r => r.abuse_score)).toEqual([87, 87, 0, null, null]);
        expect(t.reputation.backfill()).toBe(0);
    });

    test('an interrupted refresh keeps the previous result in SQLite and memory until a retry commits', async () => {
        const t = setup();
        const old = T0 - 8 * 24 * HOUR;
        t.db
            .query(
                "INSERT INTO ip_reputation (ip, abuse_score, reports, isp, checked_at) VALUES (?, 80, 1, 'Old ISP', ?)"
            )
            .run(HOME, old);
        t.db
            .query(
                "INSERT INTO clicks (link_id, ts, ip, abuse_score, isp, scraper, user_agent, language, js) VALUES (1, ?, ?, 80, 'Old ISP', 'stale', 'Mozilla/5.0', 'en', 1)"
            )
            .run(T0, HOME);
        t.db.run(`CREATE TRIGGER interrupted BEFORE UPDATE OF scraper ON clicks
                  BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
        const classifier = new ClickClassifier(t.db, { now: () => T0 });
        const start = () =>
            new IpReputation(t.db, {
                now: () => T0,
                check: () => Promise.resolve(parseCheck({ isp: 'New ISP' })),
                onUpdate: ip => classifier.ip(ip)
            });
        const first = start();
        const errors = spyOn(console, 'error').mockImplementation(() => {});
        try {
            first.request(HOME);
            await settle();
            expect(errors).toHaveBeenCalledTimes(1);
            expect(t.db.query('SELECT scraper FROM clicks WHERE id = 1').get()).toEqual({
                scraper: 'stale'
            });
            expect(
                t.db.query('SELECT abuse_score, isp, checked_at FROM ip_reputation').get()
            ).toEqual({ abuse_score: 80, isp: 'Old ISP', checked_at: old });
            t.db.run('DROP TRIGGER interrupted');
            t.db.query('INSERT INTO clicks (link_id, ts, ip) VALUES (1, ?, ?)').run(T0, HOME);
            first.annotate(2, HOME);
            const previous = { ip: HOME, abuse_score: 80, isp: 'Old ISP', dc: 0 };
            expect(t.rows()).toEqual([previous, previous]);
        } finally {
            first.stop();
            errors.mockRestore();
        }

        const restarted = start();
        expect(restarted.backfill()).toBe(1);
        await settle();
        expect(t.db.query('SELECT scraper FROM clicks WHERE id = 1').get()).toEqual({
            scraper: null
        });
        const current = { ip: HOME, abuse_score: 0, isp: 'New ISP', dc: 0 };
        expect(t.rows()).toEqual([current, current]);
        restarted.stop();
    });

    test('backfill repairs stale scores and nullable ISPs without rewriting matching clicks', () => {
        const t = setup();
        t.db
            .query(
                `INSERT INTO ip_reputation (ip, abuse_score, reports, isp, checked_at)
                    VALUES (?, 0, 0, NULL, ?), (?, 5, 1, 'New ISP', ?)`
            )
            .run(HOME, T0, ABUSER, T0);
        t.db
            .query(
                `INSERT INTO clicks (link_id, ts, ip, abuse_score, isp, is_datacenter) VALUES
                    (1, 0, ?, 80, NULL, 0), (1, 0, ?, 0, 'Old ISP', 1),
                    (1, 0, ?, 5, NULL, 0), (1, 0, ?, 5, 'New ISP', 0)`
            )
            .run(HOME, HOME, ABUSER, ABUSER);
        t.db.run(`CREATE TRIGGER unchanged BEFORE UPDATE ON clicks WHEN OLD.id = 4
                  BEGIN SELECT RAISE(ABORT, 'already correct'); END`);
        expect(t.reputation.backfill()).toBe(0);
        expect(t.rows()).toEqual([
            { ip: HOME, abuse_score: 0, isp: null, dc: 0 },
            { ip: HOME, abuse_score: 0, isp: null, dc: 1 },
            { ip: ABUSER, abuse_score: 5, isp: 'New ISP', dc: 0 },
            { ip: ABUSER, abuse_score: 5, isp: 'New ISP', dc: 0 }
        ]);
    });

    test('a full repair batch keeps expired results for the remaining clicks', () => {
        const t = setup();
        const classifier = new ClickClassifier(t.db, { now: () => T0 });
        t.db
            .query(
                'INSERT INTO ip_reputation (ip, abuse_score, reports, checked_at, usage_type) VALUES (?, 0, 0, 0, ?)'
            )
            .run(HOSTING, REPUTATIONS[HOSTING]?.usageType ?? null);
        t.db
            .query(
                `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 5001)
                    INSERT INTO clicks (link_id, ts, ip, abuse_score, user_agent, language, js)
                    SELECT 1, 0, ?, 80, 'Mozilla/5.0', 'en', 0 FROM n`
            )
            .run(HOSTING);
        const stale = t.db.query('SELECT COUNT(*) AS n FROM clicks WHERE abuse_score = 80');
        t.reputation.backfill();
        classifier.all();
        expect(stale.get()).toEqual({ n: 1 });
        t.reputation.backfill(ids => classifier.ids(ids));
        expect(stale.get()).toEqual({ n: 0 });
        expect(
            t.db
                .query(
                    "SELECT COUNT(*) AS n FROM clicks WHERE scraper = 'Skipped JavaScript on a hosting IP'"
                )
                .get()
        ).toEqual({ n: 5001 });
        expect(t.db.query('SELECT * FROM ip_reputation').get()).toBeNull();
    });

    test('backfill forgets results older than 90 days, after copying them onto clicks', () => {
        const t = setup();
        const DAY = 24 * HOUR;
        const store = t.db.query(
            "INSERT INTO ip_reputation (ip, abuse_score, reports, isp, checked_at) VALUES (?, 40, 1, 'Old ISP', ?)"
        );
        store.run(ABUSER, T0 - 91 * DAY);
        store.run(HOME, T0 - 89 * DAY);
        t.db
            .query("INSERT INTO clicks (link_id, ts, source, ip) VALUES (1, ?, 'Direct', ?)")
            .run(T0 - 91 * DAY, ABUSER);
        // A fresh instance, as after a restart: it loads both stored results.
        const reputation = new IpReputation(t.db, {
            check: () => new Promise(() => {}),
            now: () => T0
        });
        expect(reputation.stats.known).toBe(2);

        reputation.backfill();
        expect(reputation.stats.known).toBe(1);
        expect(t.db.query<{ ip: string }, []>('SELECT ip FROM ip_reputation').all()).toEqual([
            { ip: HOME }
        ]);
        expect(t.rows()).toEqual([{ ip: ABUSER, abuse_score: 40, isp: 'Old ISP', dc: 0 }]);
        reputation.stop();
    });

    test('a later reverse-DNS answer keeps the datacenter flag from the lookup', async () => {
        // A scanner with its own rDNS name, not on the hostname list.
        const t = setup({ reverseDns: () => Promise.resolve('joy.probe.scanner.example') });
        t.clicks.push(click(HOSTING));
        t.clicks.flush();
        await settle();
        t.clicks.flush(); // writes the hostname
        expect(t.rows()).toEqual([{ ip: HOSTING, abuse_score: 0, isp: 'Example Cloud', dc: 1 }]);
    });

    test('backfill sets datacenter flags a failed click update left out', async () => {
        const t = setup();
        t.clicks.push(click(HOSTING));
        t.clicks.flush();
        await settle();
        t.db.run('UPDATE clicks SET is_datacenter = 0');
        t.reputation.backfill();
        expect(t.rows()[0]?.dc).toBe(1);
    });
});

describe('abuse filter', () => {
    const db = openDatabase(':memory:');
    addLink(db);
    const insert = db.query(
        "INSERT INTO clicks (link_id, ts, source, abuse_score) VALUES (1, ?, 'Direct', ?)"
    );
    insert.run(T0, null); // not checked
    insert.run(T0, 0);
    insert.run(T0, 24);
    insert.run(T0, 25);
    insert.run(T0, 100);
    const q = (overrides: Partial<StatsQuery> = {}): StatsQuery => ({
        from: T0 - HOUR,
        to: T0 + HOUR,
        tz: 0,
        ...overrides
    });

    test('reported IPs are hidden by default, at the configured score', () => {
        expect(new Stats(db).summary(q()).clicks).toBe(3);
        expect(new Stats(db).summary(q({ abusive: true })).clicks).toBe(5);
        expect(new Stats(db, { abuseMinScore: 90 }).summary(q()).clicks).toBe(4);
    });

    test('history includes the score and ISP', () => {
        const rows = new Stats(db).history(q({ abusive: true })).clicks;
        expect(rows.map(r => r.abuseScore ?? -1).toSorted((a, b) => a - b)).toEqual([
            -1, 0, 24, 25, 100
        ]);
        expect(rows[0]).toHaveProperty('isp', null);
    });
});

describe('hostnames', () => {
    test('a hostname never lands on another click that took a deleted click’s id', async () => {
        const t = setup({
            reverseDns: ip => Promise.resolve(ip === HOSTING ? 'ec2-1.amazonaws.com' : null)
        });
        t.clicks.push(click(HOSTING));
        t.clicks.flush();
        await settle(); // the hostname for click 1 is now queued
        // The click is deleted (its link was), and a home visitor's click takes its id.
        t.db.run('DELETE FROM clicks');
        t.clicks.push(click(HOME));
        t.clicks.flush();
        expect(
            t.db.query('SELECT id, ip, hostname, is_datacenter AS dc FROM clicks').all()
        ).toEqual([{ id: 1, ip: HOME, hostname: null, dc: 0 }]);
    });

    test('a hostname queued by a flush doesn’t count as an unsaved click', async () => {
        const t = setup({ reverseDns: () => Promise.resolve('host.example.net') });
        t.clicks.push(click(HOME));
        t.clicks.flush();
        await settle();
        t.clicks.flush(); // writes the hostname, now cached for this IP
        // A repeat visitor: the flush that saves the click queues its hostname at once.
        t.clicks.push(click(HOME));
        t.clicks.flush();
        expect(t.clicks.pending).toBe(1);
        expect(t.clicks.unsaved).toBe(0);
    });

    test('a failed lookup is tried again on the next click, a missing hostname isn’t', async () => {
        const lookups: string[] = [];
        const t = setup({
            reverseDns: ip => {
                lookups.push(ip);
                if (ip === HOSTING) return Promise.resolve(null);
                return lookups.filter(other => other === ip).length === 1
                    ? Promise.reject(new Error('timeout'))
                    : Promise.resolve('host.example.net');
            }
        });
        for (let i = 0; i < 3; i++) {
            for (const ip of [HOME, HOSTING]) t.clicks.push(click(ip));
            t.clicks.flush();
            await settle();
        }
        expect(lookups).toEqual([HOME, HOSTING, HOME]);
    });

    test('many clicks from one IP share a lookup and leave room for other IPs', async () => {
        const lookups: string[] = [];
        const t = setup({
            reverseDns: ip => {
                lookups.push(ip);
                return Promise.resolve('host.example.net');
            }
        });
        for (let i = 0; i < 40; i++) t.clicks.push(click(HOME));
        t.clicks.push(click(HOSTING));
        t.clicks.flush();
        await settle();
        t.clicks.flush();
        expect(lookups).toEqual([HOME, HOSTING]);
        expect(
            t.db.query("SELECT count(*) AS n FROM clicks WHERE hostname = 'host.example.net'").get()
        ).toEqual({ n: 41 });
    });

    test('IPs whose lookups keep failing are tried less often, leaving room for others', async () => {
        const broken = Array.from({ length: 32 }, (_, i) => `203.0.113.${i + 1}`);
        let lookups: string[] = [];
        const t = setup({
            reverseDns: ip => {
                lookups.push(ip);
                return Promise.reject(new Error('timeout'));
            }
        });
        t.reputation.stop();
        const clock = spyOn(performance, 'now');
        const visitAt = async (seconds: number) => {
            clock.mockReturnValue(seconds * 1000);
            lookups = [];
            for (const ip of [...broken, HOME]) t.clicks.push(click(ip));
            t.clicks.flush();
            await settle();
            return lookups;
        };
        try {
            expect(await visitAt(0)).toEqual(broken);
            // The first retry doesn't wait.
            expect(await visitAt(1)).toEqual(broken);
            // Now they wait while half the lookups are busy.
            expect(await visitAt(2)).toEqual([...broken.slice(0, 16), HOME]);
            expect(await visitAt(12)).toEqual(broken);
        } finally {
            clock.mockRestore();
        }
    });
});

describe('backfillDatacenterHostnames', () => {
    test('flags old clicks whose hostname is a datacenter', () => {
        const db = openDatabase(':memory:');
        addLink(db);
        const insert = db.query(
            "INSERT INTO clicks (link_id, ts, source, hostname) VALUES (1, 0, 'Direct', ?)"
        );
        insert.run('ec2-1-2-3-4.compute.amazonaws.com');
        insert.run('ec2-1-2-3-4.compute.amazonaws.com');
        insert.run('c-73-1-2-3.hsd1.ca.comcast.net');
        insert.run(null);

        expect(backfillDatacenterHostnames(db)).toBe(2);
        expect(
            db
                .query<{ dc: number }, []>('SELECT is_datacenter AS dc FROM clicks ORDER BY id')
                .all()
                .map(r => r.dc)
        ).toEqual([1, 1, 0, 0]);
        expect(backfillDatacenterHostnames(db)).toBe(0);
    });
});
