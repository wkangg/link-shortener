import type { Database } from 'bun:sqlite';

import { type EventBatch, MAX_EVENTS_PER_VIEW } from '../shared/events.ts';
import type { ClickSink, RawClick } from '../shared/types.ts';
import type { WebhookOutbox } from '../webhooks/outbox.ts';
import { refineApple } from './apple.ts';
import { ClickClassifier, SIGNALS_WINDOW_MS } from './classify.ts';
import { isDatacenterHostname } from './datacenter.ts';
import {
    type ClickRow,
    type DeviceSignals,
    enrichClick,
    type EnrichOptions,
    parseSignals
} from './enrich.ts';
import { computeFingerprint } from './fingerprint.ts';

const COLUMNS = [
    'link_id',
    'ts',
    'country',
    'region',
    'city',
    'referrer_host',
    'referrer',
    'source',
    'via_qr',
    'device',
    'browser',
    'os',
    'os_version',
    'is_bot',
    'visitor_hash',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'query',
    'ip',
    'user_agent',
    'language',
    'timezone',
    'bot_name',
    'device_model',
    'token',
    'latitude',
    'longitude',
    'fingerprint',
    'is_datacenter',
    'js',
    'accept_language',
    'ip_timezone',
    'continent',
    'region_code',
    'postal_code',
    'metro_code',
    'edge_colo',
    'asn',
    'as_org',
    'page',
    'via',
    'view'
] as const satisfies readonly (keyof ClickRow)[];

const SIGNAL_COLUMNS = [
    'screen',
    'orientation',
    'battery',
    'charging',
    'connection',
    'gpu',
    'incognito',
    'ad_blocker',
    'memory',
    'cpu_cores',
    'platform',
    'touch_points',
    'webdriver',
    'browser_version',
    'display',
    'codecs',
    'fonts',
    'settings',
    'dark_mode',
    'webgl',
    'keyboard',
    'intl',
    'languages',
    'canvas',
    'audio',
    'media_features',
    'voices',
    'emoji',
    'math',
    'media_devices',
    'permissions',
    'multi_monitor',
    'webgpu',
    'viewport',
    'hint_model',
    'cpu_arch',
    'form_factors',
    'quota',
    'downlink',
    'rtt',
    'save_data',
    'history_length',
    'visibility',
    'nav_type',
    'has_opener',
    'page_referrer',
    'browser_brand',
    'nav_platform',
    'nav_vendor',
    'oscpu',
    'automation',
    'timer_ms',
    'cpu_ms',
    'heap_limit',
    'refresh_hz',
    'biometrics',
    'bluetooth',
    'font_size',
    'scrollbar',
    'outer_size',
    'blocked_storage',
    'partial'
] as const satisfies readonly (keyof DeviceSignals)[];

/** Unused tokens are cleared (and their clicks reclassified) at most this often. */
export const EXPIRE_INTERVAL_MS = 60_000;
/** Reverse DNS lookups in flight at once; clicks beyond it just get no hostname. */
const MAX_LOOKUPS = 32;
/** How many of those can be for IPs whose last lookup failed, so they can't take every slot. */
const MAX_RETRIES = 8;
const MAX_HOSTNAMES = 5000;
/** A page may report events for this long after it was opened (a tab left open). */
const EVENTS_WINDOW_MS = 24 * 3_600_000;

/** Fills reputation columns on a click after insert (see analytics/reputation.ts). */
export interface ClickAnnotator {
    annotate(id: number, ip: string): void;
}

/** Reverse DNS: the IP's hostname, or null if it has none. Rejects if the lookup failed. */
export type ReverseDns = (ip: string) => Promise<string | null>;

interface PendingSignals {
    token: string;
    body: string;
    ts: number;
}

export type ClickRecord = RawClick | PendingSignals | EventBatch;
/** Start writing before the next tick under load. Leave space for retries
 * while keeping transactions large enough to amortize WAL checkpoints. */
const FLUSH_AT = 32_768;

interface ClickBufferOptions extends EnrichOptions {
    intervalMs?: number;
    /** Clicks held in memory before new ones are dropped (if SQLite is stuck). */
    maxBuffered?: number;
    /** Fills `hostname` after insert. Off when null. */
    reverseDns?: ReverseDns | null;
    /** Fills `abuse_score` and `isp` after insert. Off when null. */
    reputation?: ClickAnnotator | null;
    /** Sets `vpn` and `scraper` as a click's facts arrive. */
    classifier?: ClickClassifier;
    /** Queues webhooks for new clicks and site events, in the same transaction. Off when null. */
    webhooks?: WebhookOutbox | null;
}

/**
 * Collects raw clicks in memory and writes them in one transaction per batch.
 * Direct pushes only queue records. The worker receiver can also trigger a flush.
 */
export class ClickBuffer implements ClickSink {
    #pending: RawClick[] = [];
    #signals: PendingSignals[] = [];
    #events: EventBatch[] = [];
    #hostnames: { id: number; ip: string; hostname: string; datacenter: 0 | 1 }[] = [];
    readonly #hostnameCache = new Map<string, string | null>();
    /** IPs whose last lookup failed, and when. */
    readonly #failedLookups = new Map<string, number>();
    /** Lookups in flight for those IPs. */
    #retries = 0;
    /** The IPs being looked up, with the clicks waiting for each. */
    readonly #lookups = new Map<string, number[]>();
    #timer: ReturnType<typeof setInterval> | null = null;
    #dropped = 0;
    #lastExpiry = Date.now();
    readonly #db: Database;
    readonly #opts: Required<Omit<ClickBufferOptions, 'classifier'>>;
    readonly #classifier: ClickClassifier;
    readonly #insert;
    readonly #rowForToken;
    readonly #applySignals;
    readonly #setHostname;
    readonly #clickForView;
    readonly #applyEngagement;
    readonly #insertEvent;
    readonly #expireTokens;

    constructor(db: Database, opts: ClickBufferOptions) {
        this.#db = db;
        this.#opts = {
            intervalMs: 1000,
            maxBuffered: 100_000,
            reverseDns: null,
            reputation: null,
            webhooks: null,
            ...opts
        };
        this.#classifier = opts.classifier ?? new ClickClassifier(db);
        this.#insert = db.query<never, (string | number | null)[]>(
            // Only while the link exists: it may be deleted while the click waits
            // here. (?1 is link_id.)
            `INSERT INTO clicks (${COLUMNS.join(', ')}, vpn, scraper)
             SELECT ${COLUMNS.map(() => '?').join(', ')}, ?, ?
             WHERE EXISTS (SELECT 1 FROM links WHERE id = ?1)`
        );
        // The user agent and headers of the click a token belongs to, so its
        // fingerprint can be recomputed with the browser signals folded in (and
        // its Apple model narrowed down by screen size). Only shortly after the click.
        this.#rowForToken = db.query<
            {
                id: number;
                ua: string | null;
                language: string | null;
                timezone: string | null;
                os: string | null;
                model: string | null;
            },
            [string, number]
        >(
            `SELECT id, user_agent AS ua, language, timezone, os, device_model AS model
             FROM clicks WHERE token = ? AND ts >= ? LIMIT 1`
        );
        // One use per token.
        this.#applySignals = db.query(
            `UPDATE clicks SET ${SIGNAL_COLUMNS.map(c => `${c} = ?`).join(', ')},
                timezone = COALESCE(?, timezone), language = COALESCE(?, language),
                fingerprint = COALESCE(?, fingerprint), os = COALESCE(?, os),
                os_version = COALESCE(?, os_version), device = COALESCE(?, device),
                device_model = COALESCE(?, device_model), clock_skew = ?, report_ms = ? - ts,
                js = 1, token = NULL
             WHERE id = ?`
        );
        this.#setHostname = db.query(
            // Only ever adds the flag: AbuseIPDB may have set it before reverse DNS answered.
            // The IP is checked too: if the click was deleted meanwhile, its id may by now
            // belong to another visitor's click.
            'UPDATE clicks SET hostname = ?, is_datacenter = MAX(is_datacenter, ?) WHERE id = ? AND ip = ?'
        );
        this.#clickForView = db.query<
            { id: number; link_id: number; is_bot: 0 | 1; waiting: 0 | 1 },
            [string, number]
        >(
            // `waiting`: its device report may still come.
            `SELECT id, link_id, is_bot, token IS NOT NULL AS waiting
             FROM clicks WHERE view = ? AND ts >= ? LIMIT 1`
        );
        // Reports carry the time so far and can arrive out of order, so the longest wins.
        // No page has been in view for longer than it's been open.
        this.#applyEngagement = db.query(
            `UPDATE clicks SET session = COALESCE(session, ?1),
                engaged_ms = MAX(COALESCE(engaged_ms, 0), MIN(?2, MAX(?3 - ts, 0)))
             WHERE id = ?4`
        );
        // An order counts once per site, even when it's reported for two of its views.
        // CROSS JOIN: looks the order up first, instead of reading the site's every view.
        this.#insertEvent = db.query<{ id: number }, (string | number | null)[]>(
            `INSERT OR IGNORE INTO events (click_id, event_id, ts, name, label, value, currency, props)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
             WHERE (?9 OR (SELECT COUNT(*) FROM events WHERE click_id = ?1) < ${MAX_EVENTS_PER_VIEW})
               AND (?4 <> 'checkout_completed' OR NOT EXISTS (
                   SELECT 1 FROM events e CROSS JOIN clicks c ON c.id = e.click_id
                   WHERE e.name = 'checkout_completed' AND e.event_id = ?2
                     AND c.link_id = (SELECT link_id FROM clicks WHERE id = ?1)))
             RETURNING id`
        );
        this.#expireTokens = db.query<{ id: number }, [number]>(
            'UPDATE clicks SET token = NULL WHERE token IS NOT NULL AND ts < ? RETURNING id'
        );
    }

    push(click: RawClick): boolean {
        if (this.#pending.length >= this.#opts.maxBuffered) {
            this.#dropped++;
            return false;
        }
        this.#pending.push(click);
        return true;
    }

    pushSignals(token: string, body: string, ts: number): void {
        if (this.#signals.length >= this.#opts.maxBuffered) {
            this.#dropped++;
            return;
        }
        this.#signals.push({ token, body, ts });
    }

    pushEvents(batch: EventBatch): boolean {
        if (this.#events.length >= this.#opts.maxBuffered) {
            this.#dropped++;
            return false;
        }
        this.#events.push(batch);
        if (!batch.trusted) return true;
        // A purchase is saved before its sender is told so. A failed flush puts it back.
        this.flush();
        return !this.#events.includes(batch);
    }

    /** On the writer thread, never in the request handler. Only try an early
     * flush on crossing the threshold, so failures retry at the usual interval. */
    accept(batch: ClickRecord[]): void {
        const before = this.#pending.length + this.#signals.length + this.#events.length;
        for (const record of batch) {
            if ('body' in record) this.pushSignals(record.token, record.body, record.ts);
            else if ('events' in record) this.pushEvents(record);
            else this.push(record);
        }
        if (before < FLUSH_AT && before + batch.length >= FLUSH_AT) this.flush();
    }

    start(): void {
        if (this.#timer) return;
        this.#timer = setInterval(() => this.flush(), this.#opts.intervalMs);
    }

    /** Clicks and site events not written yet. Zero after a flush that worked. */
    get unsaved(): number {
        return this.#pending.length + this.#events.length;
    }

    /** Clicks, signals, events and hostnames waiting for the next flush. */
    get pending(): number {
        return (
            this.#pending.length +
            this.#signals.length +
            this.#events.length +
            this.#hostnames.length
        );
    }

    /** Writes everything pending. Returns the number of click rows written. */
    flush(): number {
        if (this.#dropped > 0) {
            console.error(
                `[clicks] buffer full, dropped ${this.#dropped} clicks, signals or events`
            );
            this.#dropped = 0;
        }
        const now = Date.now();
        const expire = now - this.#lastExpiry >= EXPIRE_INTERVAL_MS;
        if (this.pending === 0 && !expire) return 0;
        const batch = this.#pending;
        const signals = this.#signals;
        const events = this.#events;
        const hostnames = this.#hostnames;
        this.#pending = [];
        this.#signals = [];
        this.#events = [];
        this.#hostnames = [];
        const inserted: { id: number; ip: string }[] = [];
        // Clicks whose facts changed, to classify once everything is written.
        const touched: number[] = [];
        let written = 0;
        try {
            this.#db.transaction(() => {
                const classify = this.#classifier.forInsert();
                for (const click of batch) {
                    const row = enrichClick(click, this.#opts);
                    // A reputation lookup may add facts before commit. In that case
                    // classify just once, below, with all the other updated rows.
                    const reputation = row.ip ? this.#opts.reputation : null;
                    const verdict = reputation ? null : classify(row);
                    const result = this.#insert.run(
                        ...COLUMNS.map(column => row[column]),
                        verdict?.vpn ?? null,
                        verdict?.scraper ?? null
                    );
                    if (!result.changes) continue;
                    const id = Number(result.lastInsertRowid);
                    written++;
                    this.#opts.webhooks?.enqueue(
                        id,
                        row.link_id,
                        row.is_bot,
                        now,
                        row.token !== null
                    );
                    if (row.ip && this.#opts.reverseDns) inserted.push({ id, ip: row.ip });
                    if (row.ip && reputation) {
                        reputation.annotate(id, row.ip);
                        touched.push(id);
                    }
                }
                // After the inserts: a click and its signals can land in the same batch.
                for (const s of signals) {
                    const parsed = parseSignals(s.body);
                    if (!parsed) continue;
                    const since = s.ts - SIGNALS_WINDOW_MS;
                    const click = this.#rowForToken.get(s.token, since);
                    if (!click) continue;
                    touched.push(click.id);
                    const fingerprint = computeFingerprint({
                        ua: click.ua,
                        language: parsed.language ?? click.language,
                        timezone: parsed.timezone ?? click.timezone,
                        screen: parsed.screen,
                        gpu: parsed.gpu,
                        platform: parsed.platform,
                        memory: parsed.memory,
                        touchPoints: parsed.touch_points,
                        browserVersion: parsed.browser_version,
                        display: parsed.display,
                        codecs: parsed.codecs,
                        fonts: parsed.fonts,
                        settings: parsed.settings,
                        webgl: parsed.webgl,
                        keyboard: parsed.keyboard,
                        intl: parsed.intl,
                        languages: parsed.languages
                    });
                    const apple = refineApple(click, {
                        screen: parsed.screen,
                        touchPoints: parsed.touch_points
                    });
                    this.#applySignals.run(
                        ...SIGNAL_COLUMNS.map(column => parsed[column]),
                        parsed.timezone,
                        parsed.language,
                        fingerprint,
                        apple?.os ?? null,
                        apple?.osVersion ?? null,
                        apple?.device ?? null,
                        apple?.model ?? parsed.hint_model,
                        parsed.client_clock === null ? null : parsed.client_clock - s.ts,
                        s.ts,
                        click.id
                    );
                }
                for (const batch of events) this.#writeEvents(batch, now);
                for (const h of hostnames) {
                    this.#setHostname.run(h.hostname, h.datacenter, h.id, h.ip);
                    touched.push(h.id);
                }
                if (signals.length > 0 || expire) {
                    // The page never reported back: that's a fact too.
                    for (const row of this.#expireTokens.all(now - SIGNALS_WINDOW_MS)) {
                        touched.push(row.id);
                    }
                    this.#lastExpiry = now;
                }
                this.#classifier.ids(touched);
            })();
            const retries: { id: number; ip: string; failedAt: number }[] = [];
            for (const row of inserted) {
                const failedAt = this.#failedLookups.get(row.ip);
                if (failedAt === undefined) this.#resolve(row.id, row.ip);
                else retries.push({ ...row, failedAt });
            }
            // Oldest failure first, so IPs that always fail don't keep the others from a retry.
            retries.sort((a, b) => a.failedAt - b.failedAt);
            for (const row of retries) this.#resolve(row.id, row.ip);
            return written;
        } catch (error) {
            console.error('[clicks] flush failed, will retry', error);
            this.#pending = batch;
            this.#signals = signals;
            this.#events = events;
            this.#hostnames = hostnames;
            return 0;
        }
    }

    /** Stores what a page reported; nothing when its view isn't known (or was deleted). */
    #writeEvents(batch: EventBatch, now: number): void {
        // A site's server can report a purchase days after the page was open.
        const since = batch.trusted ? 0 : batch.ts - EVENTS_WINDOW_MS;
        const click = this.#clickForView.get(batch.view, since);
        if (!click) return;
        if (batch.engagedMs !== null) {
            this.#applyEngagement.run(batch.session, batch.engagedMs, batch.ts, click.id);
        }
        for (const e of batch.events) {
            const stored = this.#insertEvent.get(
                click.id,
                e.id,
                e.ts,
                e.name,
                e.label,
                e.value,
                e.currency,
                e.props,
                batch.trusted ? 1 : 0
            );
            // Nothing for one that was stored before (a retry) or refused.
            if (stored) {
                this.#opts.webhooks?.enqueueEvent(
                    { id: stored.id, name: e.name, trusted: batch.trusted },
                    click,
                    now
                );
            }
        }
    }

    /** Looks up the IP's hostname and queues it for the next flush. */
    #resolve(id: number, ip: string): void {
        const reverseDns = this.#opts.reverseDns;
        if (!reverseDns) return;
        const cached = this.#hostnameCache.get(ip);
        if (cached !== undefined) {
            if (cached) this.#queueHostname(id, ip, cached);
            return;
        }
        const waiting = this.#lookups.get(ip);
        if (waiting) {
            waiting.push(id);
            return;
        }
        if (this.#lookups.size >= MAX_LOOKUPS) return;
        const retry = this.#failedLookups.has(ip);
        if (retry && this.#retries >= MAX_RETRIES) return;
        if (retry) this.#retries++;
        const ids = [id];
        this.#lookups.set(ip, ids);
        void reverseDns(ip)
            .then(
                hostname => {
                    if (this.#hostnameCache.size >= MAX_HOSTNAMES) this.#hostnameCache.clear();
                    this.#hostnameCache.set(ip, hostname);
                    this.#failedLookups.delete(ip);
                    if (hostname) for (const id of ids) this.#queueHostname(id, ip, hostname);
                },
                // Not cached, so a later click can try again.
                () => {
                    if (this.#failedLookups.size >= MAX_HOSTNAMES) this.#failedLookups.clear();
                    this.#failedLookups.set(ip, Date.now());
                }
            )
            .finally(() => {
                this.#lookups.delete(ip);
                if (retry) this.#retries--;
            });
    }

    #queueHostname(id: number, ip: string, hostname: string): void {
        this.#hostnames.push({
            id,
            ip,
            hostname,
            datacenter: isDatacenterHostname(hostname) ? 1 : 0
        });
    }

    stop(): void {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        this.flush();
    }
}
