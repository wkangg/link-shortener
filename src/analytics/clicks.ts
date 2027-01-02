import type { Database } from 'bun:sqlite';

import { type EventBatch, MAX_EVENTS_PER_VIEW } from '../shared/events.ts';
import type { ClickSink, EventResult, RawClick } from '../shared/types.ts';
import type { WebhookOutbox } from '../webhooks/outbox.ts';
import { refineApple } from './apple.ts';
import { ClickClassifier, SIGNALS_WINDOW_MS } from './classify.ts';
import {
    type ClickRecord,
    type PendingSignals,
    release,
    reserve,
    writerSlots
} from './click-queue.ts';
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

export const EXPIRE_INTERVAL_MS = 60_000;
/** Reverse DNS lookups in flight at once; clicks beyond it just get no hostname. */
const MAX_LOOKUPS = 32;
/** While lookups are busy, an IP waits this much longer for each failure after its first. */
const RETRY_STEP_MS = 10_000;
const MAX_RETRY_WAIT_MS = 60_000;
const MAX_HOSTNAMES = 5000;
/** A page may report events for this long after it was opened (a tab left open). */
const EVENTS_WINDOW_MS = 24 * 3_600_000;

export interface ClickAnnotator {
    annotate(id: number, ip: string): void;
}

/** Reverse DNS: the IP's hostname, or null if it has none. Rejects if the lookup failed. */
export type ReverseDns = (ip: string) => Promise<string | null>;

/** Start writing before the next tick under load. Leave space for retries
 * while keeping transactions large enough to amortize WAL checkpoints. */
const FLUSH_AT = 32_768;
const SHUTDOWN_RETRY_MS = 2_000;

interface ClickBufferOptions extends EnrichOptions {
    intervalMs?: number;
    /** Per-queue limit across the listener and writer while SQLite is stuck. */
    maxBuffered?: number;
    reverseDns?: ReverseDns | null;
    reputation?: ClickAnnotator | null;
    classifier?: ClickClassifier;
    webhooks?: WebhookOutbox | null;
}

export class ClickBuffer implements ClickSink {
    readonly slots;
    #pending: RawClick[] = [];
    #signals: PendingSignals[] = [];
    #events: EventBatch[] = [];
    #hostnames: { id: number; ip: string; hostname: string; datacenter: 0 | 1 }[] = [];
    readonly #hostnameCache = new Map<string, string | null>();
    /** IPs whose last lookup failed: how many in a row, and when a click may try again while
     * lookups are busy. */
    readonly #failedLookups = new Map<string, { failures: number; retryAt: number }>();
    readonly #lookups = new Map<string, number[]>();
    #timer: ReturnType<typeof setInterval> | null = null;
    #dropped = 0;
    #lastFailure: number | null = null;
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
    readonly #orderForSite;
    readonly #eventForView;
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
        this.slots = writerSlots(this.#opts.maxBuffered);
        this.#classifier = opts.classifier ?? new ClickClassifier(db);
        this.#insert = db.query<never, (string | number | null)[]>(
            // Only while the link exists: it may be deleted while the click waits
            // here. (?1 is link_id.)
            `INSERT INTO clicks (${COLUMNS.join(', ')}, vpn, scraper)
             SELECT ${COLUMNS.map(() => '?').join(', ')}, ?, ?
             WHERE EXISTS (SELECT 1 FROM links WHERE id = ?1)`
        );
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
        this.#orderForSite = db.query(
            `SELECT 1 FROM events e CROSS JOIN clicks c ON c.id = e.click_id
             WHERE e.name = 'checkout_completed' AND e.event_id = ? AND c.link_id = ? LIMIT 1`
        );
        this.#eventForView = db.query(
            'SELECT 1 FROM events WHERE click_id = ? AND name = ? AND event_id = ?'
        );
        this.#insertEvent = db.query<{ id: number }, (string | number | null)[]>(
            `INSERT INTO events (click_id, event_id, ts, name, label, value, currency, props)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
             WHERE (?9 OR (SELECT COUNT(*) FROM events WHERE click_id = ?1) < ${MAX_EVENTS_PER_VIEW})
             ON CONFLICT (click_id, name, event_id) DO NOTHING
             RETURNING id`
        );
        this.#expireTokens = db.query<{ id: number }, [number]>(
            'UPDATE clicks SET token = NULL WHERE token IS NOT NULL AND ts < ? RETURNING id'
        );
    }

    #queue(record: ClickRecord, reserved = false): boolean {
        if (!reserved && !reserve(this.slots, record)) {
            this.#dropped++;
            return false;
        }
        if ('body' in record) this.#signals.push(record);
        else if ('events' in record) this.#events.push(record);
        else this.#pending.push(record);
        return true;
    }

    push(click: RawClick): boolean {
        return this.#queue(click);
    }

    pushSignals(token: string, body: string, ts: number): boolean {
        return this.#queue({ token, body, ts });
    }

    pushEvents(batch: EventBatch): EventResult {
        if (!this.#queue(batch)) return false;
        return batch.trusted ? this.#flush(batch).saved : true;
    }

    /** On the writer thread, never in the request handler. Only try an early
     * flush on crossing the threshold, so failures retry at the usual interval. */
    accept(batch: ClickRecord[], opts?: { reserved: boolean }): void {
        const before = this.unsaved;
        for (const record of batch) {
            if (!this.#queue(record, opts?.reserved)) continue;
            if ('events' in record && record.trusted) this.flush();
        }
        if (before < FLUSH_AT && this.unsaved >= FLUSH_AT) this.flush();
    }

    start(): void {
        if (this.#timer) return;
        this.#timer = setInterval(() => this.flush(), this.#opts.intervalMs);
    }

    get unsaved(): number {
        return this.#pending.length + this.#signals.length + this.#events.length;
    }

    get pending(): number {
        return this.unsaved + this.#hostnames.length;
    }

    get stats() {
        return {
            pendingClicks: this.#pending.length,
            pendingSignals: this.#signals.length,
            pendingEventBatches: this.#events.length,
            lastFailureAgeMs:
                this.#lastFailure === null
                    ? null
                    : Math.floor(performance.now() - this.#lastFailure)
        };
    }

    flush(): number {
        return this.#flush().written;
    }

    #flush(purchase?: EventBatch): { written: number; saved: EventResult } {
        if (this.#dropped > 0) {
            console.error(
                `[clicks] buffer full, dropped ${this.#dropped} clicks, signals or events`
            );
            this.#dropped = 0;
        }
        const now = Date.now();
        const expire = now - this.#lastExpiry >= EXPIRE_INTERVAL_MS;
        if (this.unsaved === 0 && !expire) {
            this.#writeHostnames();
            return { written: 0, saved: false };
        }
        const batch = this.#pending;
        const signals = this.#signals;
        const events = this.#events;
        const inserted: { id: number; ip: string }[] = [];
        const touched: number[] = [];
        let written = 0;
        let saved: EventResult = false;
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
                    const update = this.#applySignals.run(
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
                    if (!update.changes) throw new Error('Device report was not saved');
                }
                for (const report of events) {
                    const found = this.#writeEvents(report, now);
                    if (report === purchase) saved = found ? true : null;
                }
                if (signals.length > 0 || expire) {
                    // The page never reported back: that's a fact too.
                    for (const row of this.#expireTokens.all(now - SIGNALS_WINDOW_MS)) {
                        touched.push(row.id);
                    }
                }
                this.#classifier.ids(touched);
            })();
        } catch (error) {
            this.#lastFailure = performance.now();
            console.error('[clicks] flush failed', this.stats, error);
            return { written: 0, saved: false };
        }
        // Only a successful COMMIT frees capacity and makes the report's result final.
        if (signals.length > 0 || expire) this.#lastExpiry = now;
        this.#pending = [];
        this.#signals = [];
        this.#events = [];
        release(this.slots, batch.length, signals.length, events.length);
        this.#writeHostnames();
        for (const row of inserted) this.#resolve(row.id, row.ip);
        return { written, saved };
    }

    #writeEvents(batch: EventBatch, now: number): boolean {
        // A site's server can report a purchase days after the page was open.
        const since = batch.trusted ? 0 : batch.ts - EVENTS_WINDOW_MS;
        const click = this.#clickForView.get(batch.view, since);
        if (!click) return false;
        if (batch.engagedMs !== null) {
            this.#applyEngagement.run(batch.session, batch.engagedMs, batch.ts, click.id);
        }
        for (const e of batch.events) {
            if (e.name === 'checkout_completed' && this.#orderForSite.get(e.id, click.link_id)) {
                continue;
            }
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
            if (stored) {
                this.#opts.webhooks?.enqueueEvent(
                    { id: stored.id, name: e.name, trusted: batch.trusted },
                    click,
                    now
                );
            } else if (batch.trusted && !this.#eventForView.get(click.id, e.name, e.id)) {
                throw new Error('Server event was not saved');
            }
        }
        return true;
    }

    // Best-effort DNS updates mustn't roll back a purchase or block an export.
    #writeHostnames() {
        if (this.#hostnames.length === 0) return;
        try {
            this.#db.transaction(() => {
                for (const h of this.#hostnames) {
                    this.#setHostname.run(h.hostname, h.datacenter, h.id, h.ip);
                }
                this.#classifier.ids(this.#hostnames.map(h => h.id));
            })();
            this.#hostnames = [];
        } catch (error) {
            console.error('[clicks] hostname update failed', error);
        }
    }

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
        const failed = this.#failedLookups.get(ip);
        // With slots to spare, waiting would only lose hostnames.
        const busy = this.#lookups.size >= MAX_LOOKUPS / 2;
        if (busy && failed && performance.now() < failed.retryAt) return;
        const ids = [id];
        this.#lookups.set(ip, ids);
        void Promise.try(reverseDns, ip)
            .then(
                hostname => {
                    if (this.#hostnameCache.size >= MAX_HOSTNAMES) this.#hostnameCache.clear();
                    this.#hostnameCache.set(ip, hostname);
                    this.#failedLookups.delete(ip);
                    if (hostname) for (const id of ids) this.#queueHostname(id, ip, hostname);
                },
                // Not cached, so a later click can try again. While lookups are busy, IPs that
                // keep failing try less and less often, so broken DNS doesn't use them up.
                () => {
                    const failures = (failed?.failures ?? 0) + 1;
                    const wait = Math.min((failures - 1) * RETRY_STEP_MS, MAX_RETRY_WAIT_MS);
                    if (this.#failedLookups.size >= MAX_HOSTNAMES) this.#failedLookups.clear();
                    this.#failedLookups.set(ip, { failures, retryAt: performance.now() + wait });
                }
            )
            .finally(() => this.#lookups.delete(ip));
    }

    #queueHostname(id: number, ip: string, hostname: string): void {
        // Required writes can keep succeeding while hostname updates fail.
        if (this.#hostnames.length >= this.#opts.maxBuffered) return;
        this.#hostnames.push({
            id,
            ip,
            hostname,
            datacenter: isDatacenterHostname(hostname) ? 1 : 0
        });
    }

    async stop(): Promise<void> {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        const deadline = performance.now() + SHUTDOWN_RETRY_MS;
        for (let delay = 50; ; delay *= 2) {
            this.flush();
            if (this.unsaved === 0) return;
            if (performance.now() + delay > deadline) break;
            await Bun.sleep(delay);
        }
        const { pendingClicks, pendingSignals, pendingEventBatches } = this.stats;
        throw new Error(
            `Unsaved at shutdown (clicks=${pendingClicks}, device reports=${pendingSignals}, event batches=${pendingEventBatches})`
        );
    }
}
