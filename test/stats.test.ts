import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    BadQueryError,
    csvCell,
    filterCondition,
    Stats,
    whereClause
} from '../src/analytics/stats.ts';
import { openDatabase } from '../src/db/client.ts';
import type { StatsQuery } from '../src/shared/types.ts';

const T0 = Date.UTC(2026, 9, 10);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const db = openDatabase(':memory:');
const stats = new Stats(db);

beforeAll(() => {
    db.run(
        "INSERT INTO links (id, slug, url, created_at, updated_at) VALUES (1, 'a', 'https://a.com', 0, 0), (2, 'b', 'https://b.com', 0, 0)"
    );
    const insert = db.query(
        `INSERT INTO clicks (link_id, ts, country, city, referrer_host, source, via_qr, os, browser, device, is_bot, visitor_hash, utm_campaign, query)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // link 1: three human clicks from two visitors on day 0, one QR click on day 1, one bot
    insert.run(
        1,
        T0 + HOUR,
        'CA',
        'Toronto',
        't.co',
        'X',
        0,
        'iOS',
        'Safari',
        'mobile',
        0,
        'v1',
        'launch',
        '{"ref":"ig","e":""}'
    );
    insert.run(
        1,
        T0 + 2 * HOUR,
        'CA',
        'Toronto',
        't.co',
        'X',
        0,
        'iOS',
        'Safari',
        'mobile',
        0,
        'v1',
        null,
        '{"ref":"tw","v":"2"}'
    );
    insert.run(
        1,
        T0 + 3 * HOUR,
        'US',
        null,
        null,
        'Direct',
        0,
        'Windows',
        'Chrome',
        'desktop',
        0,
        'v2',
        null,
        null
    );
    insert.run(
        1,
        T0 + DAY + HOUR,
        'CA',
        'Ottawa',
        null,
        'QR',
        1,
        'Android',
        'Chrome',
        'mobile',
        0,
        'v3',
        null,
        null
    );
    insert.run(1, T0 + HOUR, 'US', null, null, 'Direct', 0, null, null, null, 1, 'bot', null, null);
    // link 2: one click, previous period
    insert.run(
        2,
        T0 - DAY + HOUR,
        'DE',
        'Berlin',
        'reddit.com',
        'Reddit',
        0,
        'macOS',
        'Firefox',
        'desktop',
        0,
        'v4',
        null,
        null
    );
    db.run('UPDATE clicks SET isp = CASE ts WHEN ? THEN ? ELSE ? END WHERE visitor_hash = ?', [
        T0 + HOUR,
        'ExampleNet',
        'EXAMPLENET',
        'v1'
    ]);
});

const q = (overrides: Partial<StatsQuery> = {}): StatsQuery => ({
    from: T0,
    to: T0 + 2 * DAY,
    tz: 0,
    filters: [],
    ...overrides
});

describe('summary', () => {
    test('totals, uniques and previous period; bots excluded by default', () => {
        expect(stats.summary(q())).toEqual({
            clicks: 4,
            visitors: 3,
            previous: { clicks: 1, visitors: 1 }
        });
        expect(stats.summary(q({ bots: true })).clicks).toBe(5);
        expect(stats.summary(q({ link: 2 })).clicks).toBe(0);
    });

    test('no previous period before the link existed', () => {
        db.run(
            `INSERT INTO links (id, slug, url, created_at, updated_at) VALUES (3, 'c', 'https://c.com', ${T0 + HOUR}, 0)`
        );
        expect(stats.summary(q({ link: 3 })).previous).toBeNull();
        expect(stats.summary(q({ link: 3, from: T0 + DAY })).previous).toEqual({
            clicks: 0,
            visitors: 0
        });
        expect(stats.summary(q()).previous).not.toBeNull();
        db.run('DELETE FROM links WHERE id = 3');
    });
});

describe('timeseries', () => {
    test('daily buckets with gaps filled', () => {
        const res = stats.timeseries(q({ to: T0 + 5 * DAY }));
        expect(res.interval).toBe('day');
        expect(res.points.map(p => p.clicks)).toEqual([3, 1, 0, 0, 0]);
        expect(res.points[0]).toEqual({ t: T0, clicks: 3, visitors: 2 });
    });

    test('hourly for short ranges, shifted by timezone', () => {
        const res = stats.timeseries(q({ to: T0 + DAY }));
        expect(res.interval).toBe('hour');
        expect(res.points).toHaveLength(24);
        expect(res.points.slice(0, 4).map(p => p.clicks)).toEqual([0, 1, 1, 1]);

        const toronto = stats.timeseries(q({ to: T0 + 6 * DAY, tz: -240 }));
        expect(toronto.points[0]?.t).toBe(T0 - DAY + 4 * HOUR);
    });
});

describe('top', () => {
    test('column dimensions', () => {
        expect(stats.top(q(), 'country').rows).toEqual([
            { value: 'CA', label: 'CA', clicks: 3, visitors: 2 },
            { value: 'US', label: 'US', clicks: 1, visitors: 1 }
        ]);
        expect(stats.top(q(), 'referrer').rows).toContainEqual({
            value: null,
            label: 'Direct / none',
            clicks: 2,
            visitors: 2
        });
        expect(stats.top(q(), 'source').rows.map(r => r.value)).toEqual(['X', 'Direct', 'QR']);
    });

    test('groups ISP names like the row filters and labels missing data', () => {
        const { rows } = stats.top(q(), 'isp');
        expect(rows).toHaveLength(2);
        expect(rows[0]?.value?.toLowerCase()).toBe('examplenet');
        expect(rows[0]).toMatchObject({ clicks: 2, visitors: 1 });
        expect(rows[1]).toEqual({ value: null, label: 'Unknown', clicks: 2, visitors: 2 });
        expect(stats.summary(q({ q: 'isp:=examplenet' })).clicks).toBe(2);
        expect(stats.summary(q({ filters: ['isp:examplenet'] })).clicks).toBe(2);
        expect(stats.summary(q({ q: '-has:isp' })).clicks).toBe(2);
    });

    test('links, QR split and query params', () => {
        expect(stats.top(q({ from: T0 - DAY }), 'link').rows.map(r => r.label)).toEqual(['a', 'b']);
        expect(stats.top(q(), 'qr').rows).toEqual([
            { value: 'Link', label: 'Link', clicks: 3, visitors: 2 },
            { value: 'QR', label: 'QR', clicks: 1, visitors: 1 }
        ]);
        expect(stats.top(q(), 'param').rows.map(r => [r.value, r.clicks])).toEqual([
            ['ref', 2],
            ['e', 1],
            ['v', 1]
        ]);
        expect(stats.top(q(), 'param:ref').rows.map(r => r.value)).toEqual(['ig', 'tw']);
        // A bare `?e` keeps its empty value for filtering but gets a visible label.
        expect(stats.top(q(), 'param:e').rows.map(r => [r.value, r.label])).toEqual([
            ['', '(empty)']
        ]);
    });

    test('unknown dimensions are rejected', () => {
        expect(() => stats.top(q(), 'nope')).toThrow(BadQueryError);
    });

    test('drills into stored keys with punctuation', () => {
        const keys = { 'items[]': 'first', 'bad"key': 'second' };
        db.run('INSERT INTO clicks (link_id, ts, query) VALUES (1, ?, ?)', [
            T0 + 10 * DAY,
            JSON.stringify(keys)
        ]);
        const query = q({ from: T0 + 10 * DAY, to: T0 + 11 * DAY });
        expect(stats.top(query, 'param').rows.map(r => r.value)).toEqual(['bad"key', 'items[]']);
        for (const [key, value] of Object.entries(keys)) {
            expect(stats.top(query, `param:${key}`).rows.map(r => r.value)).toEqual([value]);
        }
    });

    test('drills into legacy keys truncated mid-emoji', () => {
        const key = `${'a'.repeat(63)}😀`.slice(0, 64);
        db.run('INSERT INTO clicks (link_id, ts, query) VALUES (1, ?, ?)', [
            T0 + 10 * DAY,
            JSON.stringify({ [key]: 'legacy' })
        ]);
        const query = q({ from: T0 + 10 * DAY, to: T0 + 11 * DAY });
        const [row] = stats.top(query, 'param').rows;
        expect(stats.top(query, row?.drillDim ?? '').rows.map(r => r.value)).toEqual(['legacy']);
    });
});

test('every value of a repeated parameter is counted, filtered and searched', () => {
    const query = q({ from: T0 + 12 * DAY, to: T0 + 13 * DAY });
    const insert = db.query('INSERT INTO clicks (link_id, ts, query) VALUES (1, ?, ?)');
    insert.run(T0 + 12 * DAY, '{"tag":["red","blue"]}');
    insert.run(T0 + 12 * DAY, '{"tag":"red"}');
    const clicks = (extra: Partial<StatsQuery>) => stats.summary({ ...query, ...extra }).clicks;

    // Two clicks have the key, however many values each gave it.
    expect(stats.top(query, 'param').rows.map(r => [r.value, r.clicks])).toEqual([['tag', 2]]);
    expect(stats.top(query, 'param:tag').rows.map(r => [r.value, r.clicks])).toEqual([
        ['red', 2],
        ['blue', 1]
    ]);
    expect(clicks({ filters: ['param:tag=blue'] })).toBe(1);
    expect(clicks({ q: 'query.tag:=red' })).toBe(2);
    expect(clicks({ q: 'query.tag:lu' })).toBe(1);
    expect(clicks({ q: '-query.tag:=blue' })).toBe(1);
});

describe('filters', () => {
    test('narrow every query; same-dimension filters are OR-ed', () => {
        expect(stats.summary(q({ filters: ['country:CA'] })).clicks).toBe(3);
        expect(stats.summary(q({ filters: ['country:CA', 'source:QR'] })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['country:CA', 'country:US'] })).clicks).toBe(4);
        expect(stats.summary(q({ filters: ['city:'] })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['qr:QR'] })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['param:ref=ig'] })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['param:v'] })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['param:e='] })).clicks).toBe(1);
        expect(stats.summary(q({ q: 'query.e:=""' })).clicks).toBe(1);
        expect(stats.summary(q({ filters: ['link:1'] })).clicks).toBe(4);
        expect(stats.top(q({ filters: ['os:iOS'] }), 'utm_campaign').rows[0]?.value).toBe('launch');
    });

    test('invalid filters throw', () => {
        expect(() => filterCondition('nocolon')).toThrow(BadQueryError);
        expect(() => filterCondition('evil:x')).toThrow(BadQueryError);
        expect(() => filterCondition('link:abc')).toThrow(BadQueryError);
    });
});

describe('csv', () => {
    test('header, rows newest first, quoting', () => {
        const lines = stats.csv(q()).trim().split('\n');
        expect(lines[0]).toStartWith('time,slug,country');
        expect(lines).toHaveLength(5);
        expect(lines[1]).toStartWith(new Date(T0 + DAY + HOUR).toISOString());
        expect(lines.some(l => l.includes('"{""ref"":""ig"",""e"":""""}"'))).toBe(true);
    });

    test('paged exports hold every click once, in the same order', () => {
        // With bots, two clicks share a timestamp, so a page boundary falls between them.
        const query = q({ bots: true });
        const whole = stats.csv(query);
        expect([...stats.csvPages(query, 1)].join('')).toBe(whole);
        expect([...stats.csvPages(query, 3)].join('')).toBe(whole);
    });

    test('a click written after the header is sent is left out too', () => {
        const whole = stats.csv(q());
        const pages = stats.csvPages(q(), 1);
        const parts = [pages.next().value];
        const { lastInsertRowid } = db
            .query("INSERT INTO clicks (link_id, ts, source) VALUES (1, ?, 'Direct')")
            .run(T0 + 1);
        parts.push(...pages);
        db.query('DELETE FROM clicks WHERE id = ?').run(lastInsertRowid);
        expect(parts.join('')).toBe(whole);
    });

    test('a click written during an export is left out of it', () => {
        const whole = stats.csv(q());
        const pages = stats.csvPages(q(), 1);
        const parts = [pages.next().value, pages.next().value];
        // Older than the page just read, so paging alone would pick it up.
        const { lastInsertRowid } = db
            .query("INSERT INTO clicks (link_id, ts, source) VALUES (1, ?, 'Direct')")
            .run(T0 + 1);
        parts.push(...pages);
        db.query('DELETE FROM clicks WHERE id = ?').run(lastInsertRowid);
        expect(parts.join('')).toBe(whole);
    });

    test('text that a spreadsheet would run as a formula is escaped', () => {
        expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
        expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
        expect(csvCell(-12.5)).toBe('-12.5');
        expect(csvCell('Mozilla/5.0')).toBe('Mozilla/5.0');
    });

    test('a live export survives classification changes, link replacement and click id reuse', () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'csv-snapshot-'));
        const writer = openDatabase(path.join(dir, 'links.sqlite'));
        try {
            writer.run(`
                INSERT INTO links (id, slug, url, created_at, updated_at) VALUES
                    (1, 'first', 'https://first.example', 0, 0),
                    (2, 'original', 'https://original.example', 0, 0);
                INSERT INTO clicks (id, link_id, ts, source) VALUES
                    (1, 1, ${T0 + 3}, 'Direct'),
                    (2, 1, ${T0 + 2}, 'Direct'),
                    (3, 2, ${T0 + 1}, 'Direct');
            `);
            const reader = new Stats(writer);
            const whole = reader.csv(q());
            const pages = reader.csvPages(q(), 1);
            try {
                const parts = [pages.next().value, pages.next().value];
                writer.run(`
                    UPDATE clicks SET is_datacenter = 1 WHERE id = 2;
                    DELETE FROM clicks WHERE link_id = 2;
                    DELETE FROM links WHERE id = 2;
                    INSERT INTO links (slug, url, created_at, updated_at)
                        VALUES ('replacement', 'https://replacement.example', 0, 0);
                    INSERT INTO clicks (link_id, ts, source) VALUES (last_insert_rowid(), ${T0 + 1}, 'Direct');
                `);
                expect(
                    writer.query('SELECT id FROM clicks ORDER BY id DESC LIMIT 1').get()
                ).toEqual({
                    id: 3
                });
                expect([...parts, ...pages].join('')).toBe(whole);
            } finally {
                pages.return(null);
            }
        } finally {
            writer.close();
            rmSync(dir, { recursive: true });
        }
    });
});

describe('datacenter and fingerprint', () => {
    const db2 = openDatabase(':memory:');
    const stats2 = new Stats(db2);
    const T = Date.UTC(2026, 0, 1);

    beforeAll(() => {
        db2.run(
            "INSERT INTO links (id, slug, url, created_at, updated_at) VALUES (1, 'a', 'https://a.com', 0, 0)"
        );
        const ins = db2.query(
            `INSERT INTO clicks (link_id, ts, source, via_qr, is_bot, is_datacenter, fingerprint, visitor_hash, country)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        // Two clicks from one device, one from another, one from a datacenter IP.
        ins.run(1, T + HOUR, 'Direct', 0, 0, 0, 'fp1', 'v1', 'CA');
        ins.run(1, T + 2 * HOUR, 'Direct', 0, 0, 0, 'fp1', 'v2', 'CA');
        ins.run(1, T + 3 * HOUR, 'Direct', 0, 0, 0, 'fp2', 'v3', 'US');
        ins.run(1, T + 4 * HOUR, 'Direct', 0, 0, 1, null, 'v4', 'US');
    });

    const qq = (overrides: Partial<StatsQuery> = {}): StatsQuery => ({
        from: T,
        to: T + DAY,
        tz: 0,
        filters: [],
        ...overrides
    });

    test('datacenter clicks are hidden unless dc is set', () => {
        expect(stats2.summary(qq()).clicks).toBe(3);
        expect(stats2.summary(qq({ dc: true })).clicks).toBe(4);
    });

    test('fingerprint is a group-by and filter dimension', () => {
        expect(stats2.top(qq(), 'fingerprint').rows.find(r => r.value === 'fp1')?.clicks).toBe(2);
        expect(stats2.summary(qq({ filters: ['fingerprint:fp1'] })).clicks).toBe(2);
        expect(stats2.summary(qq({ filters: ['fingerprint:FP1'] })).clicks).toBe(0);
    });

    test('exact fingerprint search ignores case and reads history in index order', () => {
        const query = qq({ q: 'fp:=FP1' });
        expect(stats2.history(query).clicks.map(c => c.ts)).toEqual([T + 2 * HOUR, T + HOUR]);
        const { sql, params } = whereClause(query);
        const plan = db2
            .query<{ detail: string }, (string | number)[]>(
                `EXPLAIN QUERY PLAN SELECT c.id FROM clicks c WHERE ${sql}
                 ORDER BY c.ts DESC, c.id DESC LIMIT 50`
            )
            .all(...params)
            .map(r => r.detail)
            .join('\n');
        expect(plan).toContain('clicks_fingerprint_search');
        expect(plan).not.toContain('TEMP B-TREE');
    });

    test('history carries the datacenter flag and fingerprint', () => {
        const rows = stats2.history(qq({ dc: true })).clicks;
        expect(rows.filter(c => c.isDatacenter)).toHaveLength(1);
        expect(rows.find(c => c.fingerprint === 'fp1')?.isDatacenter).toBe(false);
    });
});

describe("what recorded a pixel's view", () => {
    const db3 = openDatabase(':memory:');
    const stats3 = new Stats(db3);
    const T = Date.UTC(2026, 0, 1);
    const qv = (filters: string[] = []): StatsQuery => ({ from: T, to: T + DAY, tz: 0, filters });
    const search = (q: string) => stats3.summary({ ...qv(), q }).clicks;

    beforeAll(() => {
        db3.run(
            "INSERT INTO links (id, slug, url, kind, title, created_at, updated_at) VALUES (1, 'blog', '', 'pixel', 'Blog', 0, 0)"
        );
        const ins = db3.query(
            "INSERT INTO clicks (link_id, ts, source, visitor_hash, via) VALUES (1, ?, 'Direct', ?, ?)"
        );
        ins.run(T + HOUR, 'v1', 'script');
        ins.run(T + 2 * HOUR, 'v2', 'script');
        ins.run(T + 3 * HOUR, 'v3', 'email');
        ins.run(T + 4 * HOUR, 'v4', 'noscript');
        ins.run(T + 5 * HOUR, 'v5', null);
    });

    test('is a dimension with readable labels', () => {
        expect(stats3.top(qv(), 'via').rows.map(r => [r.value, r.label, r.clicks])).toEqual([
            ['script', 'Script tag', 2],
            ['email', 'Email image', 1],
            ['noscript', 'No-JavaScript image', 1],
            [null, 'Unknown', 1]
        ]);
    });

    test('searches match it exactly, and free text leaves it alone', () => {
        expect(search('via:script')).toBe(2);
        expect(search('via:noscript')).toBe(1);
        expect(search('-has:via')).toBe(1);
        expect(search('script')).toBe(0);
    });

    test('history says each view is a pixel, so details can show Unknown', () => {
        expect(stats3.history(qv()).clicks.every(c => c.kind === 'pixel')).toBe(true);
    });

    test('can be searched and is in history and the CSV', () => {
        expect(stats3.summary(qv(['via:email'])).clicks).toBe(1);
        expect(stats3.history(qv()).clicks.map(c => c.via)).toEqual([
            null,
            'noscript',
            'email',
            'script',
            'script'
        ]);
        const csv = [...stats3.csvPages(qv(), 10)].join('');
        expect(csv.split('\n')[0]?.endsWith(',page,via')).toBe(true);
        expect(csv).toContain(',noscript\n');
    });
});
