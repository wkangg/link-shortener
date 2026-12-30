import { beforeAll, describe, expect, test } from 'bun:test';

import {
    CLICK_DIALECT,
    compileSearch,
    describeSearch,
    parseSearch,
    quoteValue,
    tokenize
} from '../src/analytics/search.ts';
import { BadQueryError, Stats, whereClause } from '../src/analytics/stats.ts';
import {
    hasTerm,
    termAt,
    toggleTerm,
    withTerm
} from '../src/dashboard/client/components/SearchBox.tsx';
import { openDatabase } from '../src/db/client.ts';
import { LINK_SEARCH_DIALECT, SEARCH_FIELDS, SEARCH_FLAGS } from '../src/shared/search.ts';
import type { StatsQuery } from '../src/shared/types.ts';

const T = Date.UTC(2026, 9, 10);
const HOUR = 3_600_000;
const db = openDatabase(':memory:');
const stats = new Stats(db);

beforeAll(() => {
    db.run(
        "INSERT INTO links (id, slug, url, created_at, updated_at) VALUES (1, 'launch', 'https://a.com', 0, 0), (2, 'docs', 'https://b.com', 0, 0)"
    );
    const insert = db.query(
        `INSERT INTO clicks (link_id, ts, ip, isp, os, browser, device, city, memory, battery,
                             is_bot, is_datacenter, abuse_score, incognito, gpu, source, visitor_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // prettier-ignore
    const rows: (string | number | null)[][] = [
        [1, T + HOUR, '203.0.113.5', 'Comcast Cable', 'Windows', 'Firefox', 'desktop', 'New York', 8, null, 0, 0, 0, 0, 'NVIDIA GeForce', 'Direct', 'v1'],
        [1, T + 2 * HOUR, '198.51.100.7', 'Rogers', 'iOS', 'Safari', 'mobile', 'Toronto', 4, 15, 0, 0, null, 1, null, 'X', 'v2'],
        [2, T + 3 * HOUR, '2001:db8::1', 'Example Cloud', 'Linux', 'Chrome', 'desktop', null, 16, null, 0, 1, 0, 0, null, 'Direct', 'v3'],
        [2, T + 4 * HOUR, '192.0.2.9', 'Shady Broadband', 'Windows', 'Chrome', 'desktop', null, null, null, 0, 0, 90, 0, null, 'Direct', 'v4'],
        [1, T + 5 * HOUR, '192.0.2.10', null, null, null, null, null, null, null, 1, 0, null, null, null, 'Direct', 'v5'],
    ];
    for (const row of rows) insert.run(...row);
});

const q = (search: string, overrides: Partial<StatsQuery> = {}): StatsQuery => ({
    from: T,
    to: T + 24 * HOUR,
    tz: 0,
    q: search,
    ...overrides
});
const ips = (search: string, overrides?: Partial<StatsQuery>) =>
    stats
        .history(q(search, overrides))
        .clicks.map(c => c.ip)
        .toSorted();

describe('tokenize', () => {
    test('fields, phrases, negation, URLs and IPv6', () => {
        expect(tokenize('firefox -os:windows city:"new york" ram:>=8')).toEqual([
            { negate: false, field: null, value: 'firefox' },
            { negate: true, field: 'os', value: 'windows' },
            { negate: false, field: 'city', value: 'new york' },
            { negate: false, field: 'ram', value: '>=8' }
        ]);
        expect(tokenize('isp:="Comcast Cable" ram:=8')).toEqual([
            { negate: false, field: 'isp', value: '=Comcast Cable' },
            { negate: false, field: 'ram', value: '=8' }
        ]);
        expect(tokenize('https://t.co/x 2001:db8::1 abcd:ef01::2')).toEqual([
            { negate: false, field: null, value: 'https://t.co/x' },
            { negate: false, field: null, value: '2001:db8::1' },
            { negate: false, field: null, value: 'abcd:ef01::2' }
        ]);
    });
});

describe('search', () => {
    test('free text matches any text field, case-insensitively', () => {
        expect(ips('comcast')).toEqual(['203.0.113.5']);
        expect(ips('CHROME')).toEqual([]); // the Chrome clicks are datacenter / abusive
        expect(ips('"new york"')).toEqual(['203.0.113.5']);
        expect(ips('launc')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('2001:db8', { dc: true })).toEqual(['2001:db8::1']);
    });

    test('exact IP searches ignore case and use the index in history order', () => {
        const search = 'ip:=2001:Db8::1';
        expect(ips(search, { dc: true })).toEqual(['2001:db8::1']);

        const { sql, params } = whereClause(q(search));
        const plan = db
            .query<{ detail: string }, (string | number)[]>(
                `EXPLAIN QUERY PLAN SELECT c.id FROM clicks c
                 WHERE ${sql} ORDER BY c.ts DESC, c.id DESC LIMIT 50`
            )
            .all(...params)
            .map(r => r.detail)
            .join('\n');
        expect(plan).toContain('clicks_ip_search');
        expect(plan).not.toContain('TEMP B-TREE');
    });

    test('field values, numbers and negation', () => {
        expect(ips('ip:198.51')).toEqual(['198.51.100.7']);
        expect(ips('isp:rogers')).toEqual(['198.51.100.7']);
        expect(ips('ram:>=8')).toEqual(['203.0.113.5']);
        expect(ips('ram:4')).toEqual(['198.51.100.7']);
        db.run("UPDATE clicks SET cpu_cores = 12 WHERE ip = '203.0.113.5'");
        expect(ips('cores:>=8')).toEqual(['203.0.113.5']);
        expect(ips('cpu:12')).toEqual(['203.0.113.5']);
        expect(ips('battery:<20')).toEqual(['198.51.100.7']);
        expect(ips('-os:windows')).toEqual(['198.51.100.7']);
        expect(ips('link:launch')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('has:gpu')).toEqual(['203.0.113.5']);
        expect(ips('ip:=203.0.113')).toEqual([]);
        expect(ips('ip:=203.0.113.5')).toEqual(['203.0.113.5']);
        expect(ips('isp:="comcast cable"')).toEqual(['203.0.113.5']);
        expect(ips('link:=LAUNCH')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('is:private')).toEqual(['198.51.100.7']);
        expect(ips('is:mobile')).toEqual(['198.51.100.7']);
        db.run("UPDATE links SET kind = 'pixel' WHERE id = 1");
        try {
            expect(ips('is:pixel')).toEqual(['198.51.100.7', '203.0.113.5']);
            expect(ips('is:link', { dc: true })).toEqual(['2001:db8::1']);
            expect(ips('-is:pixel', { dc: true })).toEqual(['2001:db8::1']);
        } finally {
            db.run("UPDATE links SET kind = 'link' WHERE id = 1");
        }
        // 1 is cut short, 0 is complete; -is:partial also keeps clicks with no report (NULL).
        db.run("UPDATE clicks SET partial = 1 WHERE ip = '203.0.113.5'");
        db.run("UPDATE clicks SET partial = 0 WHERE ip = '198.51.100.7'");
        try {
            expect(ips('is:partial')).toEqual(['203.0.113.5']);
            expect(ips('-is:partial')).toEqual(['198.51.100.7']);
            expect(ips('-is:partial', { bots: true })).toEqual(['192.0.2.10', '198.51.100.7']);
        } finally {
            db.run("UPDATE clicks SET partial = NULL WHERE ip IN ('203.0.113.5', '198.51.100.7')");
        }
    });

    test('query.<key>: matches one query parameter, keeping the key’s case', () => {
        db.run(
            `UPDATE clicks SET query = '{"ref":"twitter ads","Ref":"x"}' WHERE ip = '198.51.100.7'`
        );
        expect(tokenize('-Query.Ref:=x')).toEqual([
            { negate: true, field: 'query.Ref', value: '=x' }
        ]);
        expect(ips('query.ref:twitter')).toEqual(['198.51.100.7']);
        expect(ips('query.ref:="TWITTER ADS"')).toEqual(['198.51.100.7']);
        expect(ips('query.ref:=twitter')).toEqual([]);
        expect(ips('param.Ref:=x')).toEqual(['198.51.100.7']);
        expect(ips('-query.ref:twitter')).toEqual(['203.0.113.5']);
        expect(ips('example.com:8080')).toEqual([]); // still free text
    });

    test('|| and && with brackets', () => {
        expect(tokenize('-(os:ios||a&&b) "x (y)"')).toEqual([
            { op: '-(' },
            { negate: false, field: 'os', value: 'ios' },
            { op: '||' },
            { negate: false, field: null, value: 'a' },
            { op: '&&' },
            { negate: false, field: null, value: 'b' },
            { op: ')' },
            { negate: false, field: null, value: 'x (y)' }
        ]);
        expect(ips('os:windows || os:ios')).toEqual(['198.51.100.7', '203.0.113.5']);
        // AND binds tighter: windows, or (ios and comcast).
        expect(ips('os:windows || os:ios isp:comcast')).toEqual(['203.0.113.5']);
        expect(ips('(os:windows || os:ios) && isp:rogers')).toEqual(['198.51.100.7']);
        expect(ips('-(os:windows || isp:comcast)')).toEqual(['198.51.100.7']);
        expect(ips('-(os:ios is:mobile)')).toEqual(['203.0.113.5']);
        expect(ips('((os:ios))')).toEqual(['198.51.100.7']);
        expect(ips('is:bot || os:ios')).toEqual(['192.0.2.10', '198.51.100.7']);
    });

    test('with only spaces, the same field twice is either; other terms are both', () => {
        expect(ips('os:windows os:ios')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('os:windows OS:ios isp:rogers')).toEqual(['198.51.100.7']);
        // Aliases are the same field.
        expect(ips('memory:8 ram:4')).toEqual(['198.51.100.7', '203.0.113.5']);
        // && keeps both; so do ranges, negations, flags and free text.
        expect(ips('os:windows && os:ios')).toEqual([]);
        expect(ips('ram:>=4 ram:<8')).toEqual(['198.51.100.7']);
        expect(ips('-os:windows -os:ios')).toEqual([]);
        expect(ips('is:mobile is:private')).toEqual(['198.51.100.7']);
        expect(ips('is:mobile has:gpu')).toEqual([]);
        expect(ips('firefox safari')).toEqual([]);
        // Grouping happens within the brackets, not across them.
        expect(ips('(os:windows) os:ios')).toEqual([]);
        expect(ips('os:windows os:ios && isp:rogers')).toEqual(['198.51.100.7']);
    });

    test('|| and brackets are lenient while typing', () => {
        expect(ips('os:ios &&')).toEqual(['198.51.100.7']);
        expect(ips('os:ios ||')).toEqual(['198.51.100.7']);
        expect(ips('os:ios || os:')).toEqual(['198.51.100.7']);
        expect(ips('(os:ios || os:windows')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('() os:ios')).toEqual(['198.51.100.7']);
        expect(() => stats.history(q('os:ios)'))).toThrow(BadQueryError);
        expect(() => stats.history(q(`${'('.repeat(20)}os:ios`))).toThrow(BadQueryError);
    });

    test('a field with nothing after it yet filters nothing', () => {
        expect(ips('ip:')).toEqual(ips(''));
        expect(ips('query.ref:')).toEqual(ips(''));
        expect(ips('-ip:= is:')).toEqual(ips(''));
        expect(ips('country:= ram:=')).toEqual(ips(''));
        expect(ips('country:=""')).toEqual([]);
        // In quotes it's text.
        expect(ips('"nothing:"')).toEqual([]);
        expect(ips('isp:rogers has:')).toEqual(['198.51.100.7']);
    });

    test('LIKE wildcards in the value are literal', () => {
        expect(ips('%')).toEqual([]);
        expect(ips('isp:_')).toEqual([]);
    });

    test('is:bot, is:datacenter and is:abusive take over from the hiding defaults', () => {
        expect(ips('is:bot')).toEqual(['192.0.2.10']);
        expect(ips('is:datacenter')).toEqual(['2001:db8::1']);
        expect(ips('is:abusive')).toEqual(['192.0.2.9']);
        expect(ips('is:reported')).toEqual(['192.0.2.9']); // old name still works
        expect(ips('-is:bot')).toEqual(['198.51.100.7', '203.0.113.5']);
        expect(ips('-is:abusive', { bots: true, dc: true })).toHaveLength(4);
    });

    test('bad searches are 400s, not crashes', () => {
        expect(() => stats.history(q('colour:red'))).toThrow(BadQueryError);
        expect(() => stats.history(q('ram:lots'))).toThrow(BadQueryError);
        expect(() => stats.history(q('is:constructor'))).toThrow('Unknown flag is:constructor.');
        expect(() => stats.history(q('has:__proto__'))).toThrow(BadQueryError);
        expect(() => stats.history(q('is:nonsense'))).toThrow(BadQueryError);
        expect(() => stats.history(q('x '.repeat(40)))).toThrow(BadQueryError);
    });
});

describe('autocomplete', () => {
    test('every listed field and flag is one the search understands', () => {
        for (const { name } of SEARCH_FIELDS) {
            const term = name === 'is' ? 'is:bot' : name === 'has' ? 'has:gpu' : `${name}:1`;
            expect(() => compileSearch(term, 25)).not.toThrow();
        }
        for (const { name } of SEARCH_FLAGS) {
            expect(() => compileSearch(`is:${name}`, 25)).not.toThrow();
        }
    });

    test('suggests common values containing the text, ignoring the current search', () => {
        expect(stats.suggest(q('isp:zzz'), 'isp', 'o').values).toEqual([
            { value: 'Comcast Cable', clicks: 1 },
            { value: 'Rogers', clicks: 1 }
        ]);
        expect(stats.suggest(q(''), 'link', '').values).toEqual([{ value: 'launch', clicks: 2 }]);
        expect(stats.suggest(q('', { dc: true }), 'ram', '').values.map(v => v.value)).toEqual([
            '16',
            '4',
            '8'
        ]);
        expect(() => stats.suggest(q(''), 'utm', '')).toThrow(BadQueryError);
    });
});

function described(q: string): string | null {
    const tree = parseSearch(q, CLICK_DIALECT);
    return tree && describeSearch(tree);
}

describe('describeSearch', () => {
    test('spells out how terms combine', () => {
        expect(described('country:=CA country:=US is:qr')).toBe(
            '(country:=CA OR country:=US) AND is:qr'
        );
        expect(described('ref:x referrer:y')).toBe('ref:x OR referrer:y');
        expect(described('a b || c')).toBe('(a AND b) OR c');
        expect(described('-os:windows -(is:bot || is:dc)')).toBe(
            'NOT os:windows AND NOT (is:bot OR is:dc)'
        );
        expect(described('"san francisco" ip:')).toBe('"san francisco"');
        expect(described('"os:ios" "-a" "http:"')).toBe('"os:ios" AND "-a" AND "http:"');
        expect(described('https://x.com/a "=b"')).toBe('https://x.com/a AND =b');
        expect(described('')).toBeNull();
    });
});

describe('same-field OR edge cases', () => {
    test('param.<key> and query.<key> are the same field', () => {
        expect(described('query.ref:a param.ref:b')).toBe('query.ref:a OR param.ref:b');
    });

    test('< and > only make a range on numeric fields', () => {
        expect(described('ram:>=4 ram:<8')).toBe('ram:>=4 AND ram:<8');
        expect(described('os:>a os:<b')).toBe('os:>a OR os:<b');
        expect(parseSearch('title:>draft title:<release', LINK_SEARCH_DIALECT)?.kind).toBe('or');
    });

    test('quotes and backslashes survive a round trip', () => {
        const value = String.raw`say "hi" C:\ `;
        const [term] = tokenize(`ua:=${quoteValue(value)}`);
        expect(term).toEqual({ negate: false, field: 'ua', value: `=${value}` });
        expect(tokenize(String.raw`"a\b"`)).toEqual([
            { negate: false, field: null, value: String.raw`a\b` }
        ]);
    });
});

describe('typed and clicked terms', () => {
    test('field:"" is an exact empty value; field:" is still being typed', () => {
        expect(tokenize('query.ref:==')).toEqual([
            { negate: false, field: 'query.ref', value: '==' }
        ]);
        expect(tokenize('query.ref:=""')).toEqual([
            { negate: false, field: 'query.ref', value: '=' }
        ]);
        expect(tokenize('os:"')).toEqual([]);
        expect(described('query.ref:="" is:qr')).toBe('query.ref:="" AND is:qr');
    });

    test('unknown links fields stay AND-ed', () => {
        expect(parseSearch('color:red color:blue', LINK_SEARCH_DIALECT)?.kind).toBe('and');
        expect(parseSearch('tag:a tag:b', LINK_SEARCH_DIALECT)?.kind).toBe('or');
        expect(parseSearch('id:a slug:b', LINK_SEARCH_DIALECT)?.kind).toBe('or');
    });

    test('a clicked term goes after open brackets', () => {
        expect(withTerm('-(is:bot', 'country:=CA')).toBe('-(is:bot) country:=CA');
        expect(withTerm('(a || (b', 'c')).toBe('(a || (b)) c');
        expect(withTerm('os:"a (b"', 'c')).toBe('os:"a (b" c');
    });

    test('a clicked term goes after an open quote', () => {
        expect(withTerm('city:"New', 'c')).toBe('city:"New" c');
        expect(withTerm('(city:"New (', 'c')).toBe('(city:"New (") c');
        expect(withTerm('ua:"C:\\', 'c')).toBe(String.raw`ua:"C:\\" c`);
        // Nothing after the quote yet: the search skips it.
        expect(withTerm('os:ios city:"', 'c')).toBe('os:ios c');
        expect(withTerm('city:"', 'c')).toBe('c');
    });

    test('a clicked term is skipped only when it already filters all of the search', () => {
        // However the || is spaced, the term isn't AND-ed with all of it yet.
        expect(withTerm('is:qr || country:=CA', 'country:=CA')).toBe(
            '(is:qr || country:=CA) country:=CA'
        );
        expect(withTerm('is:qr||country:=CA', 'country:=CA')).toBe(
            '(is:qr||country:=CA) country:=CA'
        );
        // One side of a bracketed || doesn't filter the rest, so adding it narrows.
        expect(withTerm('(a || country:=CA) b', 'country:=CA')).toBe(
            '(a || country:=CA) b country:=CA'
        );
        // Inside AND-only brackets it already filters everything, so adding it again is
        // redundant but harmless, and lets the bar show as active.
        expect(withTerm('(a country:=CA b)', 'country:=CA')).toBe('(a country:=CA b) country:=CA');
        // A top-level && is bracketed like ||, so the term is found next time.
        expect(withTerm('is:bot && is:qr', 'country:=CA')).toBe('(is:bot && is:qr) country:=CA');
        // A quoted value with a space, or different case, is still the same filter.
        expect(withTerm('city:="New York"', 'city:="New York"')).toBe('city:="New York"');
        expect(withTerm('Country:=ca', 'country:=CA')).toBe('Country:=ca');
    });

    test('clicking the same term twice adds it once', () => {
        for (const search of [
            'is:qr || country:=CA',
            'is:bot && is:qr',
            'is:bot && country:=CA',
            '(a || country:=CA) b'
        ]) {
            const once = withTerm(search, 'country:=CA');
            expect(withTerm(once, 'country:=CA')).toBe(once);
        }
        // A panel bar clicked on, then off, gives back the bracketed search, and again
        // doesn't bracket it twice.
        const on = toggleTerm('is:qr || country:=CA', 'country:=CA');
        expect(hasTerm(on, 'country:=CA')).toBe(true);
        const off = toggleTerm(on, 'country:=CA');
        expect(off).toBe('(is:qr || country:=CA)');
        expect(toggleTerm(off, 'country:=CA')).toBe('(is:qr || country:=CA) country:=CA');
    });

    test('clicking a row again removes its term', () => {
        expect(toggleTerm('', 'country:=CA')).toBe('country:=CA');
        expect(toggleTerm('country:=CA', 'country:=CA')).toBe('');
        expect(toggleTerm('is:qr country:=CA os:=iOS', 'country:=CA')).toBe('is:qr os:=iOS');
        expect(toggleTerm('city:="New York" is:qr', 'city:="New York"')).toBe('is:qr');
        // A negated or longer term isn't the same filter.
        expect(toggleTerm('-country:=CA', 'country:=CA')).toBe('-country:=CA country:=CA');
        expect(toggleTerm('country:=CAN', 'country:=CA')).toBe('country:=CAN country:=CA');
        expect(hasTerm('is:qr country:=CA', 'country:=CA')).toBe(true);
        // Spelled differently but read the same: field case, optional quotes.
        expect(toggleTerm('Country:=CA is:qr', 'country:=CA')).toBe('is:qr');
        expect(hasTerm('os:="iOS"', 'os:=iOS')).toBe(true);
        // Values ignore case, as the server's comparisons do; query parameter keys don't.
        expect(toggleTerm('country:=ca is:QR', 'country:=CA')).toBe('is:QR');
        expect(hasTerm('is:QR', 'is:qr')).toBe(true);
        expect(hasTerm('query.Ref:=x', 'query.ref:=x')).toBe(false);
        // Only top-level AND-ed terms come out: not one inside brackets or quotes, or
        // beside a top-level || or && (which would be left dangling). `withTerm` adds it
        // instead, which narrows the results when it was one side of an ||.
        expect(toggleTerm('is:qr || (a country:=CA b)', 'country:=CA')).toBe(
            '(is:qr || (a country:=CA b)) country:=CA'
        );
        expect(toggleTerm('is:qr || country:=CA', 'country:=CA')).toBe(
            '(is:qr || country:=CA) country:=CA'
        );
        expect(hasTerm('is:qr || country:=CA', 'country:=CA')).toBe(false);
        expect(hasTerm('is:bot && country:=CA', 'country:=CA')).toBe(false);
        expect(hasTerm('os:"x country:=CA y"', 'country:=CA')).toBe(false);
        expect(toggleTerm('(a || b) country:=CA', 'country:=CA')).toBe('(a || b)');
        expect(hasTerm('-country:=CA', 'country:=CA')).toBe(false);
        // Terms and groups need no space between them.
        expect(toggleTerm('country:=CA(is:qr)', 'country:=CA')).toBe('(is:qr)');
        expect(toggleTerm('city:="New York"is:qr', 'is:qr')).toBe('city:="New York"');
    });

    test('a term typed with another name for its field is the same term', () => {
        expect(hasTerm('slug:=promo', 'link:=promo')).toBe(true);
        expect(toggleTerm('os:ios ref:=x.com', 'referrer:=x.com')).toBe('os:ios');
    });

    test('shift-click toggles the opposite of a row filter', () => {
        const search = 'is:qr';
        const term = 'isp:="Example ISP"';
        const excluded = 'is:qr -isp:="Example ISP"';
        expect(toggleTerm(search, term, true)).toBe(excluded);
        expect(toggleTerm(excluded, term, true)).toBe(search);
        expect(toggleTerm('', '-has:utm_source', true)).toBe('has:utm_source');
        expect(toggleTerm('is:qr || is:bot', 'isp:=examplenet', true)).toBe(
            '(is:qr || is:bot) -isp:=examplenet'
        );
    });

    test('shift-click replaces the normal row filter with its opposite', () => {
        expect(toggleTerm('is:qr ISP:="ExampleNet"', 'isp:=examplenet', true)).toBe(
            'is:qr -ISP:="ExampleNet"'
        );
        expect(toggleTerm('isp:=examplenet -isp:=examplenet', 'isp:=examplenet', true)).toBe(
            '-isp:=examplenet'
        );
        expect(toggleTerm('-is:qr country:=CA', '-is:qr', true)).toBe('is:qr country:=CA');
    });

    test('shift-click inverts an explicit AND operand and keeps the other search terms', () => {
        const flipped = toggleTerm('country:=US country:=CA&&is:qr', 'country:=CA', true);
        expect(flipped).toBe('country:=US -country:=CA&&is:qr');
        expect(toggleTerm(flipped, 'country:=CA', true)).toBe('country:=US && is:qr');
    });

    test('shift-click matches query parameter aliases without folding the key case', () => {
        expect(toggleTerm('param.Ref:=campaign', 'query.Ref:=campaign', true)).toBe(
            '-param.Ref:=campaign'
        );
        expect(toggleTerm('param.Ref:=campaign', 'query.ref:=campaign', true)).toBe(
            'param.Ref:=campaign -query.ref:=campaign'
        );
    });

    test('shift-click replaces an active term before an unfinished quote', () => {
        expect(toggleTerm('country:=CA city:"New', 'country:=CA', true)).toBe(
            '-country:=CA city:"New'
        );
    });

    test('shift-click recognizes terms adjacent to parenthesized groups', () => {
        expect(toggleTerm('country:=CA(is:qr)&&browser:=Firefox', 'country:=CA', true)).toBe(
            '-country:=CA(is:qr)&&browser:=Firefox'
        );
        expect(toggleTerm('country:="CA"-(is:qr)browser:=Firefox', 'country:=CA', true)).toBe(
            '-country:="CA"-(is:qr)browser:=Firefox'
        );
        expect(toggleTerm('(is:qr)country:=CA', 'country:=CA', true)).toBe('(is:qr)-country:=CA');
        expect(toggleTerm('country:=CA-(is:qr)', 'country:=CA', true)).toBe(
            'country:=CA-(is:qr) -country:=CA'
        );
    });

    test('shift-click preserves compact spacing in searches near the length limit', () => {
        const search = 'country:=CA(is:qr)&&browser:='.padEnd(998, 'x');
        expect(parseSearch(search, CLICK_DIALECT)).not.toBeNull();
        const flipped = toggleTerm(search, 'country:=CA', true);
        expect(flipped).toBe(`-${search}`);
        expect(parseSearch(flipped, CLICK_DIALECT)).not.toBeNull();
    });

    test('shift-click recognizes via filters with implicit exact matching', () => {
        expect(toggleTerm('via:script && is:pixel', 'via:=script', true)).toBe(
            '-via:script && is:pixel'
        );
    });

    test('autocomplete splits only at && and ||', () => {
        const text = 'destination:https://x/?a=1&b';
        expect(termAt(text, text.length).term).toBe(text);
        expect(termAt('a&&os:i', 7).term).toBe('os:i');
        expect(termAt('(a||os:i)', 8)).toEqual({ start: 4, end: 8, term: 'os:i' });
    });
});
