// Sends the outbox. Events become due, are built from the stored click at send
// time, and are retried with backoff until they are delivered or give up.
import type { Database } from 'bun:sqlite';

import { compileSearch, type Condition } from '../analytics/search.ts';
import { discordWebhookKey } from '../shared/discord.ts';
import type { WebhookKind } from '../shared/types.ts';
import { activityMessage, DISCORD_INTERVAL_MS, discordWaitMs, testMessage } from './discord.ts';
import { endpointGetsLink, SETTLE_DELAY_MS } from './outbox.ts';
import {
    type ActivityEvent,
    type ClickReader,
    createClickReader,
    type EventSnapshot,
    linkClickedEvent,
    lookupVerdictAt,
    REPORT_RECHECK_MS,
    scraperVerdictAt,
    siteEventEvent,
    testEvent,
    type WebhookEvent
} from './payload.ts';
import { signedHeaders } from './sign.ts';
import { checkWebhookUrl, type ResolveHost, type WebhookTarget } from './url.ts';

/** Wait before attempt 2, 3, ...; after the last one the event fails (~21 h in all). */
export const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000];
/**
 * An endpoint failing without a single success for this long is turned off, once an event runs
 * out of retries. One failed try proves little when nothing was sent since an old outage.
 */
export const AUTO_DISABLE_AFTER_MS = 3 * 86_400_000;
/** Delivered, skipped and failed events are kept this long for the delivery log. */
export const KEEP_FINISHED_MS = 7 * 86_400_000;
/** Pending events beyond this are dropped, oldest first, so a dead endpoint can't fill the disk. */
const MAX_PENDING = 100_000;
const QUEUE_CAP_ERROR = 'Dropped: too many pending events';

const MAINTENANCE_INTERVAL_MS = 60_000;
// After a database error, delivery waits this long: an event that was sent but not
// recorded would otherwise go out again on every tick.
export const PAUSE_AFTER_ERROR_MS = 60_000;
/** Events a standard endpoint's worker sends before giving its slot to the next endpoint. */
export const STANDARD_BATCH = 20;
/** Events a standard endpoint's worker looks at per turn, sent or not. */
const MAX_SEEN = 200;
/** Due events read per Discord message; past 10 they are summarized. */
const DISCORD_BATCH = 200;
const MAX_ERROR = 300;

export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

interface DelivererOptions {
    shortOrigin: string;
    /** Discord embeds link to the link's dashboard page. */
    dashOrigin: string;
    abuseMinScore: number;
    /** Allow URLs on private networks (development). */
    allowPrivate: boolean;
    fetch?: WebhookFetch;
    resolve?: ResolveHost;
    now?: () => number;
    intervalMs?: number;
    /** Standard endpoints sent to at once, one request each (Discord endpoints get one each). */
    concurrency?: number;
    timeoutMs?: number;
    /** Pending events kept at most (default MAX_PENDING). */
    maxPending?: number;
    /** Called after an endpoint is turned off automatically. */
    onDisable?: () => void;
    /** Whether the IP's reputation lookup is still to come; such clicks wait for it. */
    lookupPending?: (ip: string) => boolean;
}

/** A due event and the endpoint it goes to. */
interface DueRow {
    id: number;
    type: string;
    click_id: number | null;
    site_event_id: number | null;
    event_id: string;
    attempts: number;
    endpoint_id: number;
    kind: WebhookKind;
    url: string;
    secret: string | null;
    include_ip: number;
    clicks: number;
    filter: string | null;
    created_at: number;
    failure_streak_revision: number;
}

interface DueEndpoint {
    id: number;
    url: string;
}

interface CompiledFilter {
    condition: Condition | null;
    /** It reads verdicts the IP's reputation lookup can change. */
    lookup: boolean;
    /** It reads the scraper verdict, or the VPN label the verdict can clear. */
    scraper: boolean;
    /** The search no longer accepts it. */
    invalid: boolean;
}

/** What one attempt came to. */
type Outcome =
    | { kind: 'delivered'; status: number }
    | { kind: 'skipped'; reason: string }
    /** Not ready to send; tried again at `dueAt` without counting an attempt. */
    | { kind: 'deferred'; dueAt: number }
    | { kind: 'failed'; status: number | null; error: string };

function discordCooldownKey(endpointId: number, rawUrl: string): string {
    return `${endpointId}:${discordWebhookKey(rawUrl)}`;
}

function discordDestinationKey(endpointId: number, rawUrl: string): string {
    const url = URL.parse(rawUrl);
    if (url) url.hash = ''; // Fragments never reach Discord.
    return `${endpointId}:${url?.href ?? rawUrl}`;
}

export class WebhookDeliverer {
    readonly #db: Database;
    readonly #opts: Required<Omit<DelivererOptions, 'resolve' | 'onDisable' | 'lookupPending'>> &
        Pick<DelivererOptions, 'resolve' | 'onDisable'>;
    readonly #readClick: ClickReader;
    readonly #lookupPending: (ip: string) => boolean;
    /** Standard endpoints with an event being sent, by endpoint id. */
    readonly #inFlight = new Map<number, Promise<void>>();
    /** Discord endpoints with a message being sent, by endpoint id. */
    readonly #discordBusy = new Map<number, Promise<void>>();
    /** Earliest time for each Discord destination, keyed by endpoint ID and webhook credentials. */
    readonly #discordNext = new Map<string, number>();
    /** Compiled endpoint filters, by query. */
    readonly #filters = new Map<string, CompiledFilter>();
    #timer: ReturnType<typeof setInterval> | null = null;
    #stopping = false;
    #lastMaintenance = 0;
    #pausedUntil = 0;
    #sent = 0;

    constructor(db: Database, opts: DelivererOptions) {
        this.#db = db;
        this.#opts = {
            ...opts,
            fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
            now: opts.now ?? Date.now,
            intervalMs: opts.intervalMs ?? 1000,
            concurrency: opts.concurrency ?? 4,
            timeoutMs: opts.timeoutMs ?? 10_000,
            maxPending: opts.maxPending ?? MAX_PENDING
        };
        this.#readClick = createClickReader(db);
        this.#lookupPending = opts.lookupPending ?? (() => false);
    }

    start(): void {
        if (this.#timer) return;
        this.#timer = setInterval(() => void this.tick(), this.#opts.intervalMs);
    }

    async stop(): Promise<void> {
        if (this.#timer) clearInterval(this.#timer);
        this.#timer = null;
        this.#stopping = true;
        await Promise.all([...this.#inFlight.values(), ...this.#discordBusy.values()]);
    }

    /**
     * Starts every due event there is room for and waits for those to finish. Never
     * rejects: it runs from a timer, and an unhandled rejection would end the process
     * (and the redirects with it) over a database error such as a full disk.
     */
    async tick(): Promise<void> {
        try {
            const now = this.#opts.now();
            if (now < this.#pausedUntil) return;
            if (now - this.#lastMaintenance >= MAINTENANCE_INTERVAL_MS) this.maintain(now);
            await Promise.all([...this.#startStandard(now), ...this.#startDiscord(now)]);
        } catch (error) {
            this.#failed(error);
        }
    }

    /**
     * A delivery round failed (e.g. the database can't be written); a tick a minute
     * on tries again.
     */
    #failed(error: unknown): void {
        this.#pausedUntil = this.#opts.now() + PAUSE_AFTER_ERROR_MS;
        console.error('[webhooks] delivery failed, retrying in a minute', error);
    }

    /**
     * One worker per standard endpoint with due events, up to `concurrency`. Each
     * sends its endpoint's events one at a time, so a slow endpoint holds one slot.
     */
    #startStandard(now: number): Promise<void>[] {
        const room = this.#opts.concurrency - this.#inFlight.size;
        if (room <= 0) return [];
        const endpoints = this.#dueEndpoints('standard', now)
            .map(endpoint => endpoint.id)
            .filter(id => !this.#inFlight.has(id))
            .slice(0, room);
        return endpoints.map(id => {
            const run = this.#drainStandard(id)
                .catch(error => this.#failed(error))
                .finally(() => this.#inFlight.delete(id));
            this.#inFlight.set(id, run);
            return run;
        });
    }

    async #drainStandard(endpointId: number): Promise<void> {
        const next = this.#dueQuery('ev.endpoint_id = ?');
        // Only requests count: events skipped or put off for a verdict are one UPDATE
        // each, and a burst of them mustn't hold up the clicks that do get sent.
        let sent = 0;
        for (let seen = 0; sent < STANDARD_BATCH && seen < MAX_SEEN && !this.#stopping; seen++) {
            const row = next.get(this.#opts.now(), endpointId, 1);
            if (!row) return;
            const outcome = await this.#attempt(row);
            if (outcome === 'delivered' || outcome === 'failed') {
                sent++;
            } else {
                // Skips and deferrals never wait on the network, so let redirects run between them.
                await new Promise(resolve => {
                    setImmediate(resolve);
                });
            }
        }
    }

    /** Enabled endpoints of this kind with events due, the longest-waiting first. */
    #dueEndpoints(kind: WebhookKind, now: number): DueEndpoint[] {
        // Seek each enabled endpoint's due range in the pending index.
        return this.#db
            .query<DueEndpoint, [number, string]>(
                `SELECT e.id, e.url
                 FROM webhook_endpoints e
                 CROSS JOIN webhook_events ev INDEXED BY webhook_pending_endpoint_due ON ev.endpoint_id = e.id
                 WHERE ev.status = 'pending' AND ev.due_at <= ? AND e.enabled = 1 AND e.kind = ?
                 GROUP BY e.id ORDER BY MIN(ev.due_at), MIN(ev.id)`
            )
            .all(now, kind);
    }

    /** One batch per Discord endpoint that has due events, isn't busy and isn't paced. */
    #startDiscord(now: number): Promise<void>[] {
        for (const [key, dueAt] of this.#discordNext) {
            if (dueAt <= now) this.#discordNext.delete(key);
        }
        const endpoints = this.#dueEndpoints('discord', now).filter(
            ({ id, url }) =>
                !this.#discordBusy.has(id) && !this.#discordNext.has(discordCooldownKey(id, url))
        );
        return endpoints.map(({ id, url }) => {
            const run = this.#discordBatch(id, url)
                .catch(error => this.#failed(error))
                .finally(() => this.#discordBusy.delete(id));
            this.#discordBusy.set(id, run);
            return run;
        });
    }

    #dueQuery(where: string) {
        return this.#db.query<DueRow, number[]>(
            `SELECT ev.id, ev.type, ev.click_id, ev.site_event_id, ev.event_id, ev.attempts, ev.endpoint_id,
                    e.kind, e.url, e.secret, e.include_ip, e.clicks, e.filter, ev.created_at,
                    e.failure_streak_revision
             FROM webhook_events ev JOIN webhook_endpoints e ON e.id = ev.endpoint_id
             WHERE ev.status = 'pending' AND ev.due_at <= ? AND e.enabled = 1 AND ${where}
             ORDER BY ev.due_at, ev.id LIMIT ?`
        );
    }

    /** Prunes old finished events and caps the pending ones. */
    maintain(now = this.#opts.now()): void {
        this.#lastMaintenance = now;
        this.#db
            .query("DELETE FROM webhook_events WHERE status != 'pending' AND finished_at < ?")
            .run(now - KEEP_FINISHED_MS);
        // A zero LIMIT skips the history scan when the pending index has no overflow.
        const dropped = this.#db
            .query<{ endpoint_id: number; attempts: number }, [number, number, string]>(
                `UPDATE webhook_events SET status = 'failed', last_error = ?3, finished_at = ?1
                 WHERE id IN (SELECT id FROM webhook_events WHERE status = 'pending'
                              ORDER BY id DESC
                              LIMIT CASE WHEN EXISTS (
                                  SELECT 1 FROM webhook_events INDEXED BY webhook_events_due
                                  WHERE status = 'pending' LIMIT 1 OFFSET ?2
                              ) THEN -1 ELSE 0 END OFFSET ?2)
                 RETURNING endpoint_id, attempts`
            )
            .all(now, this.#opts.maxPending, QUEUE_CAP_ERROR);
        // A full queue can drop every event before its last try, so a drop after a failed try
        // counts as running out of retries.
        const failed = new Set(dropped.filter(e => e.attempts > 0).map(e => e.endpoint_id));
        for (const id of failed) {
            const endpoint = this.#db
                .query<{ failing_since: number | null }, [number]>(
                    'SELECT failing_since FROM webhook_endpoints WHERE id = ?'
                )
                .get(id);
            const since = endpoint?.failing_since ?? null;
            if (since !== null && now - since >= AUTO_DISABLE_AFTER_MS) {
                this.disable(id, 'Failing for 3 days', now);
            }
        }
    }

    async #attempt(row: DueRow): Promise<Outcome['kind']> {
        let outcome: Outcome;
        try {
            outcome = await this.#deliver(row);
        } catch (error) {
            outcome = { kind: 'failed', status: null, error: errorMessage(error) };
        }
        this.#record(row, outcome);
        return outcome.kind;
    }

    async #deliver(row: DueRow): Promise<Outcome> {
        const now = this.#opts.now();
        const event = this.#build(row, now);
        if ('reason' in event) return { kind: 'skipped', reason: event.reason };
        if ('dueAt' in event) return { kind: 'deferred', dueAt: event.dueAt };
        const target = await checkWebhookUrl(row.url, this.#opts).catch((error: unknown) => ({
            error
        }));
        // DNS can outlast an edit or a deletion, so read everything again, with no further
        // await before the POST. Deferring leaves an event that isn't pending as it is.
        const current = this.#dueQuery('ev.id = ?').get(now, row.id, 1);
        if (current?.event_id !== row.event_id || current.url !== row.url) {
            return { kind: 'deferred', dueAt: now };
        }
        const fresh = this.#build(current, now);
        if ('reason' in fresh) return { kind: 'skipped', reason: fresh.reason };
        if ('dueAt' in fresh) return { kind: 'deferred', dueAt: fresh.dueAt };
        if ('error' in target) throw target.error;
        return this.#sendStandard(current, target, fresh, now);
    }

    /**
     * Sends a Discord endpoint's due events as one message: test events on their
     * own, clicks and site events batched (summarized past 10). Paced by DISCORD_INTERVAL_MS and
     * Discord's rate-limit headers; a 429 waits without counting as an attempt.
     */
    async #discordBatch(endpointId: number, url: string): Promise<void> {
        // DNS can outlast an endpoint edit. Read pending events and subscriptions after it
        // resolves, with no further await before starting the POST.
        const target = await checkWebhookUrl(url, this.#opts).catch((error: unknown) => ({
            error
        }));
        const now = this.#opts.now();
        const rows = this.#dueQuery('ev.endpoint_id = ?').all(now, endpointId, DISCORD_BATCH);
        const first = rows[0];
        if (!first || first.kind !== 'discord' || first.url !== url) return;
        const tests = rows.filter(row => row.type === 'webhook.test');
        const activity: { row: DueRow; event: ActivityEvent }[] = [];
        if (tests.length === 0) {
            for (const row of rows) {
                const event = this.#build(row, now);
                if ('reason' in event) this.#record(row, { kind: 'skipped', reason: event.reason });
                else if ('dueAt' in event)
                    this.#record(row, { kind: 'deferred', dueAt: event.dueAt });
                else if (event.type !== 'webhook.test') activity.push({ row, event });
            }
        }
        const batch = tests.length > 0 ? tests : activity.map(a => a.row);
        if (batch.length === 0) return;
        const message =
            tests.length > 0
                ? testMessage(first.clicks === 1)
                : activityMessage(
                      activity.map(a => a.event),
                      this.#opts.dashOrigin
                  );

        const destination = discordCooldownKey(endpointId, first.url);
        this.#discordNext.set(destination, now + DISCORD_INTERVAL_MS);
        // The attempt belongs to each event, but only the same credentials own the streak.
        const recordBatch = (outcome: Outcome) => {
            const current = this.#isCurrentDiscordDestination(first, discordCooldownKey);
            for (const row of batch) this.#record(row, outcome, current);
        };
        let res: Response;
        try {
            if ('error' in target) throw target.error;
            res = await this.#post(target, { 'Content-Type': 'application/json' }, toJson(message));
        } catch (error) {
            recordBatch({ kind: 'failed', status: null, error: errorMessage(error) });
            return;
        }
        const receivedAt = this.#opts.now();
        const wait = await discordWaitMs(res);
        await res.body?.cancel().catch(() => null);
        if (wait !== null) {
            this.#discordNext.set(destination, receivedAt + Math.max(wait, DISCORD_INTERVAL_MS));
        }
        if (res.status === 429) return;
        if (res.ok) {
            recordBatch({ kind: 'delivered', status: res.status });
            return;
        }
        if (res.status === 401 || res.status === 404) {
            if (!this.#isCurrentDiscordDestination(first)) return;
            this.disable(
                endpointId,
                'Discord says this webhook no longer exists',
                now,
                first.failure_streak_revision
            );
            return;
        }
        recordBatch({ kind: 'failed', status: res.status, error: `HTTP ${res.status}` });
    }

    #isCurrentDiscordDestination(row: DueRow, key = discordDestinationKey): boolean {
        const endpoint = this.#db
            .query<{ url: string }, [number]>(
                "SELECT url FROM webhook_endpoints WHERE id = ? AND kind = 'discord' AND enabled = 1"
            )
            .get(row.endpoint_id);
        return (
            endpoint !== null &&
            key(row.endpoint_id, endpoint.url) === key(row.endpoint_id, row.url)
        );
    }

    /** The event to send, why not to send it, or when it will be ready. */
    #build(row: DueRow, now: number): WebhookEvent | { reason: string } | { dueAt: number } {
        if (row.type === 'webhook.test') return testEvent(now, row.clicks === 1);
        if (row.click_id === null) return { reason: 'No click' };
        const click = this.#readClick(row.click_id);
        if (!click) return { reason: 'Click was deleted' };
        if (click.slug === null || click.url === null) return { reason: 'Link was deleted' };
        // An endpoint edited to send something else, or for other links, mustn't get what
        // was queued before.
        const unwanted = { reason: 'No longer chosen for this webhook' };
        if (
            !this.#db
                .query(
                    `SELECT 1 FROM webhook_endpoints e WHERE e.id = ? AND ${endpointGetsLink('?2')}`
                )
                .get(row.endpoint_id, click.link_id)
        ) {
            return unwanted;
        }
        let siteEvent: EventSnapshot | null = null;
        if (row.type === 'site.event') {
            siteEvent = this.#db
                .query<EventSnapshot, [number | null, number]>(
                    `SELECT event_id, ts, name, label, value, currency, props
                     FROM events WHERE id = ? AND click_id = ?`
                )
                .get(row.site_event_id, row.click_id);
            if (!siteEvent) return { reason: 'Event was deleted' };
        }
        if (siteEvent ? !this.#wantsEvent(row, siteEvent.name) : row.clicks === 0) {
            return unwanted;
        }
        if (row.filter !== null) {
            const filter = this.#filter(row.filter);
            if (filter.invalid) return { reason: 'Skipped: the filter is no longer valid' };
            // A filter added after the click was queued still waits for late verdicts.
            const settled = row.created_at + SETTLE_DELAY_MS;
            if (settled > now) return { dueAt: settled };
            // Wait for the verdicts the filter reads, then check it.
            if (filter.lookup) {
                const lookupAt = lookupVerdictAt(click, this.#lookupPending, now);
                if (lookupAt !== null) return { dueAt: lookupAt };
            }
            if (filter.scraper) {
                const verdictAt = scraperVerdictAt(click);
                if (verdictAt !== null && verdictAt > now) {
                    return { dueAt: Math.min(verdictAt, now + REPORT_RECHECK_MS) };
                }
            }
            if (!this.#matches(row.click_id, filter.condition)) {
                return { reason: 'Skipped: didn’t match the filter' };
            }
        }
        const view = { ...click, slug: click.slug, url: click.url };
        const opts = {
            shortOrigin: this.#opts.shortOrigin,
            includeIp: row.include_ip === 1,
            now
        };
        return siteEvent ? siteEventEvent(siteEvent, view, opts) : linkClickedEvent(view, opts);
    }

    /** Whether the endpoint is (still) for site events with this name. */
    #wantsEvent(row: DueRow, name: string): boolean {
        return (
            this.#db
                .query(
                    `SELECT 1 FROM webhook_endpoints e, json_each(e.site_events) n
                     WHERE e.id = ?1 AND n.value = ?2`
                )
                .get(row.endpoint_id, name) !== null
        );
    }

    /** An endpoint's filter, compiled once per query. */
    #filter(query: string): CompiledFilter {
        let filter = this.#filters.get(query);
        if (!filter) {
            let condition: Condition | null = null;
            let invalid = false;
            // Saved filters were checked; one the search no longer accepts sends nothing.
            try {
                condition = compileSearch(query, this.#opts.abuseMinScore).condition;
            } catch {
                invalid = true;
            }
            const sql = condition?.sql ?? '';
            filter = {
                condition,
                // The reputation lookup sets the ISP, datacenter flag and abuse score,
                // and through the datacenter flag the scraper and VPN labels.
                lookup: /\bc\.(isp|is_datacenter|abuse_score|scraper|vpn)\b/.test(sql),
                // A scraper verdict clears a hosting IP's provisional VPN label.
                scraper: /\bc\.(scraper|vpn)\b/.test(sql),
                invalid
            };
            if (this.#filters.size >= 100) this.#filters.clear();
            this.#filters.set(query, filter);
        }
        return filter;
    }

    /** Whether the click matches a compiled filter. */
    #matches(clickId: number, condition: Condition | null): boolean {
        if (condition === null) return true;
        return (
            this.#db
                .query<{ n: number }, (string | number)[]>(
                    `SELECT EXISTS (SELECT 1 FROM clicks c WHERE c.id = ? AND (${condition.sql})) AS n`
                )
                .get(clickId, ...condition.params)?.n === 1
        );
    }

    async #sendStandard(
        row: DueRow,
        target: WebhookTarget,
        event: WebhookEvent,
        now: number
    ): Promise<Outcome> {
        if (!row.secret) return { kind: 'failed', status: null, error: 'Endpoint has no secret' };
        const body = toJson(event);
        const res = await this.#post(
            target,
            signedHeaders(row.secret, row.event_id, Math.floor(now / 1000), body),
            body
        );
        await res.body?.cancel().catch(() => null);
        return res.ok
            ? { kind: 'delivered', status: res.status }
            : { kind: 'failed', status: res.status, error: `HTTP ${res.status}` };
    }

    /** POSTs to a webhook URL, connecting to the address its check resolved. */
    #post(target: WebhookTarget, headers: Record<string, string>, body: string): Promise<Response> {
        return this.#opts.fetch(target.url, {
            method: 'POST',
            headers: target.host ? { ...headers, Host: target.host } : headers,
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(this.#opts.timeoutMs),
            ...(target.serverName && { tls: { serverName: target.serverName } })
        });
    }

    #record(row: DueRow, outcome: Outcome, updateFailureStreak = true): void {
        const now = this.#opts.now();
        const attempts = row.attempts + 1;
        switch (outcome.kind) {
            case 'deferred':
                this.#db
                    .query(
                        "UPDATE webhook_events SET due_at = ? WHERE id = ? AND event_id = ? AND status = 'pending'"
                    )
                    .run(outcome.dueAt, row.id, row.event_id);
                return;
            case 'skipped':
                this.#db
                    .query(
                        "UPDATE webhook_events SET status = 'skipped', last_error = ?, finished_at = ? WHERE id = ? AND event_id = ?"
                    )
                    .run(outcome.reason, now, row.id, row.event_id);
                return;
            case 'delivered':
                this.#sent++;
                this.#db.transaction(() => {
                    const { changes } = this.#db
                        .query(
                            `UPDATE webhook_events SET status = 'delivered', attempts = ?, last_status = ?,
                                last_error = NULL, finished_at = ? WHERE id = ? AND event_id = ?`
                        )
                        .run(attempts, outcome.status, now, row.id, row.event_id);
                    if (changes === 0 || !updateFailureStreak) return;
                    this.#db
                        .query(
                            'UPDATE webhook_endpoints SET failing_since = NULL WHERE id = ? AND failure_streak_revision = ?'
                        )
                        .run(row.endpoint_id, row.failure_streak_revision);
                })();
                return;
            case 'failed': {
                const delay = RETRY_DELAYS_MS[attempts - 1];
                const error = outcome.error.slice(0, MAX_ERROR);
                const turnOff = this.#db.transaction(() => {
                    const schedule =
                        delay === undefined ? "status = 'failed', finished_at = ?" : 'due_at = ?';
                    const { changes } = this.#db
                        .query(
                            `UPDATE webhook_events SET attempts = ?, last_status = ?, last_error = ?, ${schedule}
                             WHERE id = ? AND event_id = ? AND status = 'pending'`
                        )
                        .run(
                            attempts,
                            outcome.status,
                            error,
                            now + (delay ?? 0),
                            row.id,
                            row.event_id
                        );
                    if (!updateFailureStreak) return false;
                    // A queue cap drop ends retries, but the response still counts against the endpoint.
                    if (changes === 0) {
                        const dropped = this.#db
                            .query(
                                `SELECT 1 FROM webhook_events
                                 WHERE id = ? AND event_id = ? AND endpoint_id = ?
                                   AND status = 'failed' AND last_error = ?`
                            )
                            .get(row.id, row.event_id, row.endpoint_id, QUEUE_CAP_ERROR);
                        if (!dropped) return false;
                    }
                    // Read back: a delivery that finished meanwhile may have ended the streak.
                    const streak = this.#db
                        .query<{ failing_since: number }, [number, number, number]>(
                            `UPDATE webhook_endpoints SET failing_since = COALESCE(failing_since, ?)
                             WHERE id = ? AND enabled = 1 AND failure_streak_revision = ?
                             RETURNING failing_since`
                        )
                        .get(now, row.endpoint_id, row.failure_streak_revision);
                    const retriesLeft = delay !== undefined && changes > 0;
                    return (
                        streak !== null &&
                        !retriesLeft &&
                        now - streak.failing_since >= AUTO_DISABLE_AFTER_MS
                    );
                })();
                if (turnOff) this.disable(row.endpoint_id, 'Failing for 3 days', now);
            }
        }
    }

    /** Skip pending events only if the endpoint is still enabled and the revision matches. */
    disable(
        endpointId: number,
        reason: string,
        now = this.#opts.now(),
        expectedRevision: number | null = null
    ): boolean {
        const changed = this.#db.transaction(() => {
            const { changes } = this.#db
                .query(
                    `UPDATE webhook_endpoints SET enabled = 0, disabled_reason = ?, updated_at = ?
                     WHERE id = ? AND enabled = 1
                       AND (?4 IS NULL OR failure_streak_revision = ?4)`
                )
                .run(reason, now, endpointId, expectedRevision);
            if (changes > 0)
                skipPending(this.#db, endpointId, `Endpoint turned off: ${reason}`, now);
            return changes > 0;
        })();
        if (changed) this.#opts.onDisable?.();
        return changed;
    }

    get stats() {
        return {
            inFlight: this.#inFlight.size + this.#discordBusy.size,
            sent: this.#sent
        };
    }
}

/** Marks an endpoint's pending events skipped (it was turned off or deleted). */
export function skipPending(db: Database, endpointId: number, reason: string, now: number): void {
    db.query(
        `UPDATE webhook_events SET status = 'skipped', last_error = ?, finished_at = ?
         WHERE endpoint_id = ? AND status = 'pending'`
    ).run(reason, now, endpointId);
}

/** JSON without halves of a cut emoji, which strict parsers refuse along with the whole body. */
function toJson(body: object): string {
    return JSON.stringify(body, (_, value: unknown) =>
        typeof value === 'string' ? value.toWellFormed() : value
    );
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.name === 'TimeoutError' ? 'Timed out' : error.message;
    }
    return String(error);
}
