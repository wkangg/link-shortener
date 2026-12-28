import { Database } from 'bun:sqlite';

import { codecNames, fontNames, settingNames } from '../shared/probes.ts';
import {
    type BehaviorResponse,
    type ClickHistoryResponse,
    type ClickHistoryRow,
    type Dimension,
    type FunnelResponse,
    PIXEL_VIA_LABELS,
    type PixelVia,
    type StatsQuery,
    type SuggestResponse,
    type SummaryResponse,
    type TimeseriesResponse,
    type TopResponse,
    type TopRow
} from '../shared/types.ts';
import { behavior } from './behavior.ts';
import { BadQueryError } from './errors.ts';
import { funnel } from './funnel.ts';
import { compileSearch, likePattern, suggestColumn } from './search.ts';
import { LocalClock } from './timezone.ts';

export { BadQueryError } from './errors.ts';

type Param = string | number;

const COLUMNS = {
    country: 'c.country',
    region: 'c.region',
    city: 'c.city',
    isp: 'c.isp COLLATE NOCASE',
    referrer: 'c.referrer_host',
    source: 'c.source',
    os: 'c.os',
    browser: 'c.browser',
    device: 'c.device',
    utm_source: 'c.utm_source',
    utm_medium: 'c.utm_medium',
    utm_campaign: 'c.utm_campaign',
    utm_term: 'c.utm_term',
    utm_content: 'c.utm_content',
    ip: 'c.ip',
    fingerprint: 'c.fingerprint',
    page: 'c.page',
    via: 'c.via'
} as const satisfies Partial<Record<Dimension, string>>;

type ColumnDimension = keyof typeof COLUMNS;

const PARAM_KEY_RE = /^[\w.~-]{1,64}$/;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function isColumnDimension(dim: string): dim is ColumnDimension {
    return Object.hasOwn(COLUMNS, dim);
}

function paramPath(key: string): string {
    if (!PARAM_KEY_RE.test(key)) throw new BadQueryError(`Invalid query parameter name: ${key}`);
    return `$."${key}"`;
}

interface Condition {
    sql: string;
    params: Param[];
}

/** One `dim:value` filter as SQL. An empty value matches clicks without that field. */
export function filterCondition(filter: string): { group: string; condition: Condition } {
    const colon = filter.indexOf(':');
    if (colon === -1) throw new BadQueryError(`Invalid filter: ${filter}`);
    const dim = filter.slice(0, colon);
    const value = filter.slice(colon + 1);

    if (dim === 'link') {
        const id = Number(value);
        if (!Number.isInteger(id)) throw new BadQueryError(`Invalid link id: ${value}`);
        return { group: dim, condition: { sql: 'c.link_id = ?', params: [id] } };
    }
    if (dim === 'qr') {
        return {
            group: dim,
            condition: { sql: 'c.via_qr = ?', params: [value === 'QR' ? 1 : 0] }
        };
    }
    if (dim === 'param') {
        const eq = value.indexOf('=');
        const key = eq === -1 ? value : value.slice(0, eq);
        const path = paramPath(key);
        return {
            group: `param:${key}`,
            condition:
                eq === -1
                    ? { sql: 'json_extract(c.query, ?) IS NOT NULL', params: [path] }
                    : {
                          // One row for a single value, or one for each in an array.
                          sql: 'EXISTS (SELECT 1 FROM json_each(c.query, ?) p WHERE p.value = ?)',
                          params: [path, value.slice(eq + 1)]
                      }
        };
    }
    if (isColumnDimension(dim)) {
        const column = COLUMNS[dim];
        return {
            group: dim,
            condition:
                value === ''
                    ? { sql: `${column} IS NULL`, params: [] }
                    : { sql: `${column} = ?`, params: [value] }
        };
    }
    throw new BadQueryError(`Unknown filter dimension: ${dim}`);
}

/** Default for `abuseMinScore`: matches ABUSEIPDB_MIN_SCORE's default. */
export const ABUSE_MIN_SCORE = 25;

/**
 * The clicks hidden by default, as one condition per toggle that shows them
 * (columns on `c`). Shared with the links page so its counts match analytics.
 */
export function hiddenByDefault(abuseMinScore = ABUSE_MIN_SCORE) {
    return {
        bots: { sql: 'c.is_bot = 0', params: [] },
        scrapers: { sql: 'c.scraper IS NULL', params: [] },
        dc: { sql: '(c.is_datacenter = 0 OR c.vpn IS NOT NULL)', params: [] },
        abusive: { sql: '(c.abuse_score IS NULL OR c.abuse_score < ?)', params: [abuseMinScore] }
    } satisfies Record<string, Condition>;
}

/**
 * WHERE clause for a query over [from, to). Filters on the same dimension are OR-ed.
 * Bots, scrapers, datacenter IPs and IPs with an abuse score of `abuseMinScore` or
 * more are left out unless the query asks for them, or its search mentions them
 * (`is:bot`). VPN clicks are kept unless `vpn` is false; they don't count as
 * datacenter clicks even when the VPN runs on a hosting network.
 */
export function whereClause(
    query: StatsQuery,
    from = query.from,
    to = query.to,
    abuseMinScore = ABUSE_MIN_SCORE
): Condition {
    return conditions(query, from, to, abuseMinScore).where;
}

/** Keep the range and traffic exclusions when following a matching session to checkout. */
function conditions(query: StatsQuery, from: number, to: number, abuseMinScore: number) {
    const parts: string[] = ['c.ts >= ?', 'c.ts < ?'];
    const params: Param[] = [from, to];
    if (query.link !== undefined) {
        parts.push('c.link_id = ?');
        params.push(query.link);
    }
    const search = compileSearch(query.q ?? '', abuseMinScore);
    const hidden = hiddenByDefault(abuseMinScore);
    for (const key of ['bots', 'scrapers', 'dc', 'abusive'] as const) {
        if (query[key] || search.overrides.has(key)) continue;
        parts.push(hidden[key].sql);
        params.push(...hidden[key].params);
    }
    const noVpn = { sql: 'c.vpn IS NULL', params: [] };
    if (query.vpn === false && !search.overrides.has('vpn')) parts.push(noVpn.sql);
    // A search that rules traffic out (`-is:bot`) rules out its orders too.
    const kept = search.excludes.map(key => (key === 'vpn' ? noVpn : hidden[key]));
    const scope = {
        sql: [...parts, ...kept.map(c => c.sql)].join(' AND '),
        params: [...params, ...kept.flatMap(c => c.params)]
    };

    const groups = new Map<string, Condition[]>();
    for (const filter of query.filters) {
        const { group, condition } = filterCondition(filter);
        const list = groups.get(group);
        if (list) list.push(condition);
        else groups.set(group, [condition]);
    }
    for (const conditions of groups.values()) {
        parts.push(`(${conditions.map(c => c.sql).join(' OR ')})`);
        params.push(...conditions.flatMap(c => c.params));
    }
    if (search.condition) {
        parts.push(`(${search.condition.sql})`);
        params.push(...search.condition.params);
    }
    return { where: { sql: parts.join(' AND '), params }, scope };
}

export class Stats {
    readonly #db: Database;
    readonly #abuseMinScore: number;

    constructor(db: Database, opts: { abuseMinScore?: number } = {}) {
        this.#db = db;
        this.#abuseMinScore = opts.abuseMinScore ?? ABUSE_MIN_SCORE;
    }

    #where(query: StatsQuery, from = query.from, to = query.to): Condition {
        return whereClause(query, from, to, this.#abuseMinScore);
    }

    /** What visitors did on a site: sessions, events and the checkout funnel. */
    behavior(query: StatsQuery): BehaviorResponse {
        const earlier = this.#trackedSince(query) < query.from;
        const { where, scope } = conditions(query, query.from, query.to, this.#abuseMinScore);
        return behavior(
            this.#db,
            where,
            earlier ? this.#where(query, 2 * query.from - query.to, query.from) : null,
            Date.now(),
            scope
        );
    }

    /** How many sessions did these events, in this order. */
    funnel(query: StatsQuery, steps: string[]): FunnelResponse {
        return funnel(this.#db, this.#where(query), steps);
    }

    summary(query: StatsQuery): SummaryResponse {
        const span = query.to - query.from;
        return {
            ...this.#totals(query, query.from, query.to),
            previous:
                this.#trackedSince(query) < query.from
                    ? this.#totals(query, query.from - span, query.from)
                    : null
        };
    }

    /** When the link (or the oldest link) was created; Infinity if there are none. */
    #trackedSince(query: StatsQuery): number {
        const row =
            query.link === undefined
                ? this.#db
                      .query<{ t: number | null }, []>('SELECT MIN(created_at) AS t FROM links')
                      .get()
                : this.#db
                      .query<{ t: number | null }, [number]>(
                          'SELECT created_at AS t FROM links WHERE id = ?'
                      )
                      .get(query.link);
        return row?.t ?? Infinity;
    }

    timeseries(query: StatsQuery): TimeseriesResponse {
        const interval = query.to - query.from <= 3 * DAY ? 'hour' : 'day';
        const bucket = interval === 'hour' ? HOUR : DAY;
        // Days follow the zone's offset as it changes. An hour is the same span whatever
        // the offset, so hours use one (it only matters for zones a half hour off UTC).
        const days = new LocalClock(query, query.from, query.to);
        const clock =
            interval === 'day'
                ? days
                : new LocalClock({ tz: days.offsetAt(query.to - 1) }, query.from, query.to);
        const local = clock.sql('c.ts');
        const where = this.#where(query);
        const rows = this.#db
            .query<{ b: number; clicks: number; visitors: number }, Param[]>(
                `SELECT ${local.sql} / ${bucket} AS b, COUNT(*) AS clicks,
                        COUNT(DISTINCT c.visitor_hash) AS visitors
                 FROM clicks c WHERE ${where.sql} GROUP BY b`
            )
            .all(...local.params, ...where.params);
        const byBucket = new Map(rows.map(r => [r.b, r]));

        const first = Math.floor(clock.local(query.from) / bucket);
        const last = Math.floor(clock.local(query.to - 1) / bucket);
        const points: TimeseriesResponse['points'] = [];
        for (let b = first; b <= last; b++) {
            const row = byBucket.get(b);
            points.push({
                t: clock.utc(b * bucket),
                clicks: row?.clicks ?? 0,
                visitors: row?.visitors ?? 0
            });
        }
        return { interval, points };
    }

    top(query: StatsQuery, dim: string, limit = 10): TopResponse {
        const where = this.#where(query);
        const lim = Math.min(Math.max(limit, 1), 100);
        const agg = 'COUNT(*) AS clicks, COUNT(DISTINCT c.visitor_hash) AS visitors';
        let rows: {
            value: string | number | null;
            label?: string | null;
            keyHex?: string;
            clicks: number;
            visitors: number;
        }[];

        if (dim === 'link') {
            rows = this.#db
                .query<{ value: number; label: string; clicks: number; visitors: number }, Param[]>(
                    `SELECT c.link_id AS value, CASE l.slug WHEN '' THEN '/' ELSE l.slug END AS label, ${agg}
                     FROM clicks c JOIN links l ON l.id = c.link_id
                     WHERE ${where.sql} GROUP BY c.link_id ORDER BY clicks DESC, label LIMIT ?`
                )
                .all(...where.params, lim);
        } else if (dim === 'qr') {
            rows = this.#db
                .query<{ value: string; clicks: number; visitors: number }, Param[]>(
                    `SELECT CASE c.via_qr WHEN 1 THEN 'QR' ELSE 'Link' END AS value, ${agg}
                     FROM clicks c WHERE ${where.sql} GROUP BY value ORDER BY clicks DESC`
                )
                .all(...where.params);
        } else if (dim === 'param') {
            rows = this.#db
                .query<
                    { value: string; keyHex: string; clicks: number; visitors: number },
                    Param[]
                >(
                    `SELECT j.key AS value, hex(j.key) AS keyHex, ${agg}
                     FROM clicks c, json_each(c.query) j
                     WHERE c.query IS NOT NULL AND ${where.sql}
                     GROUP BY j.key ORDER BY clicks DESC, value IS NULL, value LIMIT ?`
                )
                .all(...where.params, lim);
        } else if (dim.startsWith('param:') || dim.startsWith('param-bytes:')) {
            const key = dim.slice(dim.indexOf(':') + 1);
            const keyColumn = dim.startsWith('param-bytes:') ? 'hex(j.key)' : 'j.key';
            rows = this.#db
                .query<{ value: string; clicks: number; visitors: number }, Param[]>(
                    // A repeated key's values are an array; a single one is wrapped to match.
                    `SELECT v.value AS value, ${agg}
                     FROM clicks c, json_each(c.query) j,
                        json_each(CASE j.type WHEN 'array' THEN j.value
                                  ELSE json_array(j.value) END) v
                     WHERE ${keyColumn} = ? AND v.value IS NOT NULL AND ${where.sql}
                     GROUP BY v.value ORDER BY clicks DESC, v.value LIMIT ?`
                )
                .all(key, ...where.params, lim);
        } else if (isColumnDimension(dim)) {
            const column = COLUMNS[dim];
            rows = this.#db
                .query<{ value: string | null; clicks: number; visitors: number }, Param[]>(
                    `SELECT ${column} AS value, ${agg}
                     FROM clicks c WHERE ${where.sql}
                     GROUP BY value ORDER BY clicks DESC, value IS NULL, value LIMIT ?`
                )
                .all(...where.params, lim);
        } else {
            throw new BadQueryError(`Unknown dimension: ${dim}`);
        }

        return {
            dim,
            rows: rows.map((r): TopRow => ({
                value: r.value === null ? null : String(r.value),
                // Legacy keys may contain a split surrogate that SQLite returns as replacement characters.
                ...(r.keyHex !== undefined &&
                    r.keyHex !== Buffer.from(String(r.value)).toString('hex').toUpperCase() && {
                        drillDim: `param-bytes:${r.keyHex}`
                    }),
                // A bare `?key` stores an empty value, which would show as a blank row.
                label:
                    r.label ??
                    (dim === 'via' && r.value !== null
                        ? (PIXEL_VIA_LABELS[String(r.value) as PixelVia] ?? String(r.value))
                        : r.value === null
                          ? emptyLabel(dim)
                          : r.value === ''
                            ? '(empty)'
                            : String(r.value)),
                clicks: r.clicks,
                visitors: r.visitors
            }))
        };
    }

    /**
     * Individual clicks matching the query, newest first, `limit` per page.
     * Page with `offset` (page numbers, used by the dashboard), or keyset-page on
     * (ts, id) by passing the previous page's `next` as `before` (stable for scripts).
     * `total` is the number of clicks matching the query, ignoring `before`/`offset`.
     */
    history(
        query: StatsQuery,
        opts: { limit?: number; before?: string; offset?: number } = {}
    ): ClickHistoryResponse {
        const where = this.#where(query);
        const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 10_000);
        const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
        const total =
            this.#db
                .query<{ n: number }, Param[]>(
                    `SELECT COUNT(*) AS n FROM clicks c WHERE ${where.sql}`
                )
                .get(...where.params)?.n ?? 0;
        const params: Param[] = [...where.params];
        let sql = where.sql;
        if (opts.before !== undefined) {
            const cursor = /^(\d+)_(\d+)$/.exec(opts.before);
            if (!cursor)
                throw new BadQueryError('`before` must be a `next` value from a previous page');
            const ts = Number(cursor[1]);
            const id = Number(cursor[2]);
            sql += ' AND (c.ts < ? OR (c.ts = ? AND c.id < ?))';
            params.push(ts, ts, id);
        }
        type Flags =
            | 'qr'
            | 'bot'
            | 'isDatacenter'
            | 'charging'
            | 'incognito'
            | 'adBlocker'
            | 'darkMode'
            | 'multiMonitor'
            | 'webdriver'
            | 'js'
            | 'saveData'
            | 'hasOpener'
            | 'biometrics'
            | 'bluetooth'
            | 'partial';
        type Probes = 'codecs' | 'fonts' | 'settings';
        type Json =
            | 'webgl'
            | 'intl'
            | 'languages'
            | 'mediaFeatures'
            | 'voices'
            | 'mediaDevices'
            | 'permissions'
            | 'webgpu'
            | 'utm'
            | 'query'
            | 'automation'
            | 'blockedStorage';
        const rows = this.#db
            .query<
                Omit<ClickHistoryRow, Flags | Probes | Json> &
                    Record<Flags, number | null> &
                    Record<Probes | Json, string | null>,
                Param[]
            >(
                `SELECT c.id, c.ts, c.link_id AS linkId, l.slug, COALESCE(l.kind, 'link') AS kind, c.ip, c.user_agent AS userAgent,
                        c.country, c.region, c.city, c.referrer, c.page, c.via, c.session,
                        c.engaged_ms AS engagedMs, c.source, c.via_qr AS qr,
                        c.device, c.browser, c.os, c.os_version AS osVersion, c.is_bot AS bot, c.bot_name AS botName,
                        c.is_datacenter AS isDatacenter, c.vpn, c.scraper, c.fingerprint,
                        c.abuse_score AS abuseScore, c.isp,
                        c.device_model AS deviceModel, c.language, c.timezone, c.hostname,
                        c.screen, c.orientation, c.battery, c.charging, c.connection, c.gpu,
                        c.incognito, c.ad_blocker AS adBlocker, c.latitude, c.longitude,
                        c.memory, c.cpu_cores AS cpuCores, c.platform, c.touch_points AS touchPoints,
                        c.browser_version AS browserVersion, c.display, c.codecs, c.fonts, c.settings,
                        c.dark_mode AS darkMode, c.webgl, c.keyboard, c.intl, c.languages,
                        c.canvas, c.audio, c.media_features AS mediaFeatures, c.voices, c.emoji,
                        c.math, c.media_devices AS mediaDevices, c.permissions,
                        c.continent, c.region_code AS regionCode, c.postal_code AS postalCode,
                        c.metro_code AS metroCode, c.edge_colo AS edgeColo, c.asn, c.as_org AS asOrg,
                        c.multi_monitor AS multiMonitor, c.webgpu, c.viewport,
                        c.webdriver, c.js, c.visitor_hash AS visitorHash, c.query,
                        json_object('source', c.utm_source, 'medium', c.utm_medium,
                                    'campaign', c.utm_campaign, 'term', c.utm_term,
                                    'content', c.utm_content) AS utm,
                        c.accept_language AS acceptLanguage, c.ip_timezone AS ipTimezone,
                        c.cpu_arch AS cpuArch, c.form_factors AS formFactors, c.quota,
                        c.downlink, c.rtt, c.save_data AS saveData,
                        c.clock_skew AS clockSkew, c.report_ms AS reportMs,
                        c.history_length AS historyLength, c.visibility, c.nav_type AS navType,
                        c.has_opener AS hasOpener, c.page_referrer AS pageReferrer,
                        c.browser_brand AS browserBrand, c.nav_platform AS navPlatform,
                        c.nav_vendor AS navVendor, c.oscpu, c.automation, c.timer_ms AS timerMs,
                        c.cpu_ms AS cpuMs, c.heap_limit AS heapLimit, c.refresh_hz AS refreshHz,
                        c.biometrics, c.bluetooth, c.font_size AS fontSize, c.scrollbar,
                        c.outer_size AS outerSize, c.blocked_storage AS blockedStorage, c.partial
                 FROM clicks c LEFT JOIN links l ON l.id = c.link_id
                 WHERE ${sql} ORDER BY c.ts DESC, c.id DESC LIMIT ? OFFSET ?`
            )
            .all(...params, limit + 1, offset);
        const more = rows.length > limit;
        const page = more ? rows.slice(0, limit) : rows;
        const last = page.at(-1);
        return {
            clicks: page.map(r => ({
                ...r,
                qr: r.qr === 1,
                bot: r.bot === 1,
                isDatacenter: r.isDatacenter === 1,
                charging: flag(r.charging),
                incognito: flag(r.incognito),
                adBlocker: flag(r.adBlocker),
                darkMode: flag(r.darkMode),
                multiMonitor: flag(r.multiMonitor),
                webdriver: flag(r.webdriver),
                js: flag(r.js),
                saveData: flag(r.saveData),
                hasOpener: flag(r.hasOpener),
                biometrics: flag(r.biometrics),
                bluetooth: flag(r.bluetooth),
                partial: flag(r.partial),
                automation: parseJson(r.automation),
                blockedStorage: parseJson(r.blockedStorage),
                utm: withoutNulls(parseJson(r.utm)),
                query: parseJson(r.query),
                webgl: parseJson(r.webgl),
                intl: parseJson(r.intl),
                languages: parseJson(r.languages),
                mediaFeatures: parseJson(r.mediaFeatures),
                voices: parseJson(r.voices),
                mediaDevices: parseJson(r.mediaDevices),
                permissions: parseJson(r.permissions),
                webgpu: parseJson(r.webgpu),
                codecs: codecNames(r.codecs),
                fonts: fontNames(r.fonts),
                settings: settingNames(r.settings)
            })),
            next: more && last ? `${last.ts}_${last.id}` : null,
            total
        };
    }

    /**
     * Most common values of a search field containing `text`, for autocomplete.
     * Ignores the query's own search so suggestions don't narrow as it's typed.
     */
    suggest(query: StatsQuery, field: string, text: string, limit = 8): SuggestResponse {
        const column = suggestColumn(field);
        if (!column) throw new BadQueryError(`No suggestions for ${field}:`);
        const where = this.#where({ ...query, q: undefined });
        const value = `CAST(${column} AS TEXT)`;
        const rows = this.#db
            .query<{ value: string; clicks: number }, Param[]>(
                `SELECT ${value} AS value, COUNT(*) AS clicks
                 FROM clicks c LEFT JOIN links l ON l.id = c.link_id
                 WHERE ${where.sql} AND ${value} != '' AND ${value} LIKE ? ESCAPE '\\'
                 GROUP BY value ORDER BY clicks DESC, value LIMIT ?`
            )
            .all(...where.params, likePattern(text), Math.min(Math.max(limit, 1), 50));
        // REAL columns come back as "8.0".
        return {
            field,
            values: rows.map(r => ({ ...r, value: r.value.replace(/^(-?\d+)\.0$/, '$1') }))
        };
    }

    /** Raw clicks matching the query as CSV, newest first. For tests and small exports. */
    csv(query: StatsQuery): string {
        return [...this.csvPages(query)].join('');
    }

    /**
     * The CSV in pieces: the header, then `pageSize` clicks at a time, each read with its
     * own short query (keyset-paged on ts, id). An export of any size neither holds the
     * whole file in memory nor keeps redirects waiting on one long query. A page is only
     * short when the filters match plenty of clicks: a search matching few still reads
     * far down the table to fill one.
     */
    *csvPages(query: StatsQuery, pageSize = 5000): Generator<string> {
        const where = this.#where(query);
        const file = this.#db.filename;
        // Keep the WAL read transaction off the shared writer connection. In-memory
        // databases have no file to reopen, so export from a private copy.
        const snapshot =
            file === ':memory:' || file === ''
                ? Database.deserialize(this.#db.serialize())
                : new Database(file, { readonly: true, strict: true });
        try {
            snapshot.run('BEGIN');
            // BEGIN is deferred. Pin the snapshot before handing off the header.
            snapshot.query('SELECT 1 FROM sqlite_schema LIMIT 1').get();
            yield* this.#csvSnapshot(snapshot, query, where.sql, pageSize);
        } finally {
            snapshot.close();
        }
    }

    *#csvSnapshot(
        snapshot: Database,
        query: StatsQuery,
        whereSql: string,
        pageSize: number
    ): Generator<string> {
        const header = [
            'time',
            'slug',
            'country',
            'region',
            'city',
            'referrer',
            'source',
            'qr',
            'device',
            'browser',
            'os',
            'os_version',
            'bot',
            'datacenter',
            'vpn',
            'scraper',
            'fingerprint',
            'abuse_score',
            'isp',
            'utm_source',
            'utm_medium',
            'utm_campaign',
            'utm_term',
            'utm_content',
            'query',
            'ip',
            'user_agent',
            'hostname',
            'language',
            'timezone',
            'bot_name',
            'device_model',
            'screen',
            'orientation',
            'battery',
            'charging',
            'connection',
            'gpu',
            'incognito',
            'ad_blocker',
            'latitude',
            'longitude',
            'memory',
            'cpu_cores',
            'platform',
            'touch_points',
            'page',
            'via'
        ];
        yield `${header.join(',')}
`;
        const page = snapshot.query<Record<string, string | number | null>, Param[]>(
            `SELECT c.id, c.ts, CASE l.slug WHEN '' THEN '/' ELSE l.slug END AS slug, c.country, c.region, c.city, c.referrer, c.source, c.via_qr,
                        c.device, c.browser, c.os, c.os_version, c.is_bot, c.is_datacenter, c.vpn, c.scraper, c.fingerprint, c.abuse_score, c.isp, c.utm_source, c.utm_medium,
                        c.utm_campaign, c.utm_term, c.utm_content, c.query, c.ip, c.user_agent,
                        c.hostname, c.language, c.timezone, c.bot_name, c.device_model, c.screen,
                        c.orientation, c.battery, c.charging, c.connection, c.gpu, c.incognito,
                        c.ad_blocker, c.latitude, c.longitude, c.memory, c.cpu_cores, c.platform,
                        c.touch_points, c.page, c.via
                 FROM clicks c LEFT JOIN links l ON l.id = c.link_id
                 WHERE ${whereSql} AND (c.ts < ? OR c.id < ?)
                 ORDER BY c.ts DESC, c.id DESC LIMIT ?`
        );
        let ts = Infinity;
        let id = Infinity;
        for (;;) {
            // The range ends at the last click sent, so each page starts reading there
            // rather than from the top of the range again.
            const { params } = this.#where(query, query.from, Math.min(query.to, ts + 1));
            const rows = page.values(...params, ts, id, pageSize);
            const last = rows.at(-1);
            if (!last) return;
            let text = '';
            for (const [, time, ...rest] of rows) {
                text += `${[new Date(Number(time)).toISOString(), ...rest].map(cell => csvCell(cell)).join(',')}
`;
            }
            yield text;
            if (rows.length < pageSize) return;
            id = Number(last[0]);
            ts = Number(last[1]);
        }
    }

    #totals(query: StatsQuery, from: number, to: number) {
        const where = this.#where(query, from, to);
        const row = this.#db
            .query<{ clicks: number; visitors: number }, Param[]>(
                `SELECT COUNT(*) AS clicks, COUNT(DISTINCT c.visitor_hash) AS visitors
                 FROM clicks c WHERE ${where.sql}`
            )
            .get(...where.params);
        return { clicks: row?.clicks ?? 0, visitors: row?.visitors ?? 0 };
    }
}

function emptyLabel(dim: string): string {
    if (dim === 'referrer') return 'Direct / none';
    if (dim === 'via' || dim === 'isp') return 'Unknown';
    return '(none)';
}

export function csvCell(
    value: string | number | bigint | boolean | null | undefined | Uint8Array
): string {
    if (value === null || value === undefined) return '';
    let text = value instanceof Uint8Array ? '' : String(value);
    // Visitor-controlled text (user agent, referrer) must not run as a spreadsheet formula.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** A nullable 0/1 column as a boolean, keeping null for "not reported". */
function flag(value: number | null): boolean | null {
    return value === null ? null : value === 1;
}

/** A JSON column written by parseSignals; null when empty or (impossibly) malformed. */
function parseJson<T>(value: string | null): T | null {
    if (value === null) return null;
    try {
        return JSON.parse(value) as T;
    } catch {
        return null;
    }
}

/** The record without its null values; null when nothing is left. */
function withoutNulls(record: Record<string, string | null> | null): Record<string, string> | null {
    if (!record) return null;
    const entries = Object.entries(record).filter(
        (entry): entry is [string, string] => entry[1] !== null
    );
    return entries.length > 0 ? Object.fromEntries(entries) : null;
}
