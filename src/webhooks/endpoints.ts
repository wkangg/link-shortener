// Webhook endpoints as the dashboard manages them.
import type { Database } from 'bun:sqlite';

import { BadQueryError } from '../analytics/errors.ts';
import { savedFilter } from '../analytics/search.ts';
import type { CreateWebhookInput, UpdateWebhookInput } from '../dashboard/schemas.ts';
import { discordWebhookKey, isDiscordWebhookUrl, maskDiscordUrl } from '../shared/discord.ts';
import {
    DEFAULT_WEBHOOK_FILTER,
    type WebhookEndpoint,
    type WebhookEndpointCreated,
    type WebhookEventRow,
    type WebhookKind,
    type WebhookLastEvent
} from '../shared/types.ts';
import { KEEP_FINISHED_MS, skipPending } from './deliverer.ts';
import type { WebhookOutbox } from './outbox.ts';
import { generateSecret } from './sign.ts';
import { checkWebhookUrl, type ResolveHost, WebhookUrlError } from './url.ts';

interface EndpointRow {
    id: number;
    kind: WebhookKind;
    url: string;
    description: string | null;
    secret: string | null;
    enabled: number;
    clicks: number;
    site_events: string;
    all_links: number;
    tags: string;
    include_ip: number;
    filter: string | null;
    disabled_reason: string | null;
    failing_since: number | null;
    created_at: number;
    updated_at: number;
}

interface EventRow {
    id: number;
    endpoint_id: number;
    type: WebhookEventRow['type'];
    click_id: number | null;
    site_event: string | null;
    event_id: string;
    status: WebhookEventRow['status'];
    due_at: number;
    attempts: number;
    last_status: number | null;
    last_error: string | null;
    created_at: number;
    finished_at: number | null;
}

/** SQL: a `webhook_events` row with the name of its site event. */
const EVENT_ROW = '*, (SELECT name FROM events WHERE id = site_event_id) AS site_event';

/** A webhook request the dashboard can't carry out (400 or 409). */
export class WebhookRequestError extends Error {
    readonly status: 400 | 409;
    constructor(message: string, status: 400 | 409 = 400) {
        super(message);
        this.name = 'WebhookRequestError';
        this.status = status;
    }
}

interface EndpointRepoOptions {
    /** Allow URLs on private networks (development). */
    allowPrivate: boolean;
    resolve?: ResolveHost;
    now?: () => number;
}

export class EndpointRepo {
    readonly #db: Database;
    readonly #outbox: WebhookOutbox;
    readonly #opts: EndpointRepoOptions;
    readonly #now: () => number;

    constructor(db: Database, outbox: WebhookOutbox, opts: EndpointRepoOptions) {
        this.#db = db;
        this.#outbox = outbox;
        this.#opts = opts;
        this.#now = opts.now ?? Date.now;
    }

    list(): WebhookEndpoint[] {
        const rows = this.#db
            .query<EndpointRow, []>('SELECT * FROM webhook_endpoints ORDER BY id')
            .all();
        return rows.map(row => this.#toEndpoint(row));
    }

    get(id: number): WebhookEndpoint | null {
        const row = this.#row(id);
        return row ? this.#toEndpoint(row) : null;
    }

    async create(input: CreateWebhookInput): Promise<WebhookEndpointCreated> {
        const kind = input.kind ?? (isDiscordWebhookUrl(input.url) ? 'discord' : 'standard');
        await this.#checkUrl(input.url, kind);
        const links = input.links ?? [];
        this.#checkLinks(links);
        const filter = checkFilter(
            input.filter === undefined ? DEFAULT_WEBHOOK_FILTER : input.filter
        );
        const clicks = input.clicks ?? true;
        const siteEvents = input.siteEvents ?? [];
        checkSends(clicks, siteEvents);
        const allLinks = input.allLinks ?? (links.length === 0 && (input.tags ?? []).length === 0);
        const secret = kind === 'standard' ? generateSecret() : null;
        const now = this.#now();
        const row = this.#db.transaction(() => {
            const inserted = this.#db
                .query<EndpointRow, (string | number | null)[]>(
                    `INSERT INTO webhook_endpoints
                        (kind, url, description, secret, enabled, clicks, site_events, all_links, tags, include_ip, filter,
                         created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
                )
                .get(
                    kind,
                    input.url,
                    input.description ?? null,
                    secret,
                    input.enabled === false ? 0 : 1,
                    clicks ? 1 : 0,
                    JSON.stringify(siteEvents),
                    allLinks ? 1 : 0,
                    JSON.stringify(input.tags ?? []),
                    input.includeIp ? 1 : 0,
                    filter,
                    now,
                    now
                );
            if (!inserted) throw new Error('Insert returned no row');
            this.#setLinks(inserted.id, links);
            return inserted;
        })();
        this.#outbox.refresh();
        return { ...this.#toEndpoint(row), secret };
    }

    async update(id: number, patch: UpdateWebhookInput): Promise<WebhookEndpoint | null> {
        const existing = this.#row(id);
        if (!existing) return null;
        if (patch.url !== undefined) await this.#checkUrl(patch.url, existing.kind);
        // URL validation can yield while another update replaces the destination.
        const current = patch.url === undefined ? existing : this.#row(id);
        if (!current) return null;
        // Another destination, which the old one's failures say nothing about.
        const replaced =
            patch.url !== undefined &&
            (current.kind === 'discord'
                ? discordWebhookKey(current.url) !== discordWebhookKey(patch.url)
                : current.url !== patch.url);
        if (patch.links !== undefined) this.#checkLinks(patch.links);
        const filter = patch.filter === undefined ? undefined : checkFilter(patch.filter);

        checkSends(
            patch.clicks ?? current.clicks === 1,
            patch.siteEvents ?? (JSON.parse(current.site_events) as string[])
        );

        const now = this.#now();
        const sets: string[] = ['updated_at = ?'];
        const params: (string | number | null)[] = [now];
        const column = (name: string, value: string | number | null) => {
            sets.push(`${name} = ?`);
            params.push(value);
        };
        if (patch.url !== undefined) column('url', patch.url);
        if (patch.description !== undefined) column('description', patch.description);
        if (patch.clicks !== undefined) column('clicks', patch.clicks ? 1 : 0);
        if (patch.siteEvents !== undefined) {
            column('site_events', JSON.stringify(patch.siteEvents));
        }
        if (patch.allLinks !== undefined) column('all_links', patch.allLinks ? 1 : 0);
        if (patch.tags !== undefined) column('tags', JSON.stringify(patch.tags));
        if (patch.includeIp !== undefined) column('include_ip', patch.includeIp ? 1 : 0);
        if (filter !== undefined) column('filter', filter);
        if (patch.enabled !== undefined) {
            column('enabled', patch.enabled ? 1 : 0);
            if (patch.enabled) column('disabled_reason', null);
        }
        if (patch.enabled || replaced) {
            column('failing_since', null);
            sets.push('failure_streak_revision = failure_streak_revision + 1');
        }

        const updated = this.#db.transaction(() => {
            const { changes } = this.#db
                .query(`UPDATE webhook_endpoints SET ${sets.join(', ')} WHERE id = ?`)
                .run(...params, id);
            if (changes === 0) return false;
            if (patch.links !== undefined) this.#setLinks(id, patch.links);
            if (patch.enabled === false && current.enabled === 1) {
                skipPending(this.#db, id, 'Endpoint turned off', now);
            }
            return true;
        })();
        if (!updated) return null;
        this.#outbox.refresh();
        return this.get(id);
    }

    delete(id: number): boolean {
        const { changes } = this.#db.query('DELETE FROM webhook_endpoints WHERE id = ?').run(id);
        this.#outbox.refresh();
        return changes > 0;
    }

    /** A new signing secret; the old one stops working at once. */
    rotateSecret(id: number): string | null {
        const row = this.#row(id);
        if (!row) return null;
        if (row.kind !== 'standard') {
            throw new WebhookRequestError('Discord endpoints have no signing secret');
        }
        const secret = generateSecret();
        this.#db
            .query('UPDATE webhook_endpoints SET secret = ?, updated_at = ? WHERE id = ?')
            .run(secret, this.#now(), id);
        return secret;
    }

    /** Queues a webhook.test event, sent on the deliverer's next tick. */
    sendTest(id: number): WebhookEventRow | null {
        const row = this.#row(id);
        if (!row) return null;
        if (row.enabled !== 1) throw new WebhookRequestError('Turn the endpoint on first', 409);
        const now = this.#now();
        const event = this.#db
            .query<EventRow, [number, number, number]>(
                `INSERT INTO webhook_events (endpoint_id, type, event_id, due_at, created_at)
                 VALUES (?, 'webhook.test', 'evt_' || lower(hex(randomblob(12))), ?, ?) RETURNING ${EVENT_ROW}`
            )
            .get(id, now, now);
        return event ? toEvent(event) : null;
    }

    /** Recent events for an endpoint, newest first. */
    events(id: number, limit = 50): WebhookEventRow[] | null {
        if (!this.#row(id)) return null;
        return this.#db
            .query<EventRow, [number, number]>(
                `SELECT ${EVENT_ROW} FROM webhook_events WHERE endpoint_id = ? ORDER BY id DESC LIMIT ?`
            )
            .all(id, Math.min(Math.max(limit, 1), 200))
            .map(row => toEvent(row));
    }

    /** Sends a finished event again, from scratch. */
    retry(eventId: number): WebhookEventRow | null {
        const event = this.#db
            .query<Pick<EventRow, 'status' | 'endpoint_id'>, [number]>(
                'SELECT status, endpoint_id FROM webhook_events WHERE id = ?'
            )
            .get(eventId);
        if (!event) return null;
        if (event.status === 'pending') {
            throw new WebhookRequestError('This event is still being sent', 409);
        }
        if (this.#row(event.endpoint_id)?.enabled !== 1) {
            throw new WebhookRequestError('Turn the endpoint on first', 409);
        }
        const row = this.#db
            .query<EventRow, [number, number]>(
                `UPDATE webhook_events SET status = 'pending', attempts = 0, due_at = ?, last_status = NULL,
                    last_error = NULL, finished_at = NULL WHERE id = ? RETURNING ${EVENT_ROW}`
            )
            .get(this.#now(), eventId);
        return row ? toEvent(row) : null;
    }

    async #checkUrl(url: string, kind: WebhookKind): Promise<void> {
        if (kind === 'discord' && !isDiscordWebhookUrl(url)) {
            throw new WebhookUrlError(
                'Discord webhook URLs look like https://discord.com/api/webhooks/<id>/<token>'
            );
        }
        await checkWebhookUrl(url, {
            allowPrivate: this.#opts.allowPrivate,
            resolve: this.#opts.resolve
        });
    }

    /** Turns one link on or off for an endpoint that isn't for every link. */
    setLink(id: number, linkId: number, on: boolean): WebhookEndpoint | null {
        const row = this.#row(id);
        if (!row) return null;
        if (row.all_links === 1) {
            throw new WebhookRequestError('This webhook is for every link', 409);
        }
        this.#checkLinks([linkId]);
        this.#db.transaction(() => {
            if (on) {
                this.#db
                    .query(
                        'INSERT OR IGNORE INTO webhook_endpoint_links (endpoint_id, link_id) VALUES (?, ?)'
                    )
                    .run(id, linkId);
            } else {
                this.#db
                    .query(
                        'DELETE FROM webhook_endpoint_links WHERE endpoint_id = ? AND link_id = ?'
                    )
                    .run(id, linkId);
            }
            this.#db
                .query('UPDATE webhook_endpoints SET updated_at = ? WHERE id = ?')
                .run(this.#now(), id);
        })();
        return this.get(id);
    }

    /** Throws unless every id is an existing link. */
    #checkLinks(ids: number[]): void {
        if (ids.length === 0) return;
        const found = new Set(
            this.#db
                .query<{ id: number }, number[]>(
                    `SELECT id FROM links WHERE id IN (${ids.map(() => '?').join(', ')})`
                )
                .all(...ids)
                .map(r => r.id)
        );
        const missing = ids.find(id => !found.has(id));
        if (missing !== undefined) {
            throw new WebhookRequestError(`Link ${missing} doesn’t exist`);
        }
    }

    #setLinks(id: number, ids: number[]): void {
        this.#db.query('DELETE FROM webhook_endpoint_links WHERE endpoint_id = ?').run(id);
        const insert = this.#db.query(
            'INSERT INTO webhook_endpoint_links (endpoint_id, link_id) VALUES (?, ?)'
        );
        for (const linkId of ids) insert.run(id, linkId);
    }

    #row(id: number): EndpointRow | null {
        return this.#db
            .query<EndpointRow, [number]>('SELECT * FROM webhook_endpoints WHERE id = ?')
            .get(id);
    }

    #toEndpoint(row: EndpointRow): WebhookEndpoint {
        const since = this.#now() - KEEP_FINISHED_MS;
        const counts = this.#db
            .query<WebhookEndpoint['counts'], [number, number]>(
                `SELECT (SELECT COUNT(*) FROM webhook_events
                         WHERE endpoint_id = ?1 AND status = 'pending') AS pending,
                        COUNT(*) FILTER (WHERE status = 'delivered') AS delivered,
                        COUNT(*) FILTER (WHERE status = 'skipped') AS skipped,
                        COUNT(*) FILTER (WHERE status = 'failed') AS failed
                 FROM webhook_events WHERE endpoint_id = ?1 AND finished_at >= ?2`
            )
            .get(row.id, since);
        if (!counts) throw new Error('Webhook event counts returned no row');
        const last = this.#db
            .query<
                {
                    status: WebhookLastEvent['status'];
                    finished_at: number;
                    last_status: number | null;
                    last_error: string | null;
                },
                [number]
            >(
                `SELECT status, finished_at, last_status, last_error FROM webhook_events
                 WHERE endpoint_id = ? AND finished_at IS NOT NULL AND status != 'skipped'
                 ORDER BY finished_at DESC, id DESC LIMIT 1`
            )
            .get(row.id);
        return {
            id: row.id,
            kind: row.kind,
            url: row.kind === 'discord' ? maskDiscordUrl(row.url) : row.url,
            description: row.description,
            enabled: row.enabled === 1,
            clicks: row.clicks === 1,
            siteEvents: JSON.parse(row.site_events) as string[],
            allLinks: row.all_links === 1,
            links: this.#db
                .query<{ id: number; slug: string }, [number]>(
                    `SELECT l.id, l.slug FROM webhook_endpoint_links el JOIN links l ON l.id = el.link_id
                     WHERE el.endpoint_id = ? ORDER BY l.slug COLLATE NOCASE`
                )
                .all(row.id),
            tags: JSON.parse(row.tags) as string[],
            includeIp: row.include_ip === 1,
            filter: row.filter,
            disabledReason: row.disabled_reason,
            failingSince: row.failing_since,
            counts,
            lastEvent: last
                ? {
                      status: last.status,
                      at: last.finished_at,
                      httpStatus: last.last_status,
                      error: last.last_error
                  }
                : null,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
}

/** A bad filter (400, shown under the field). */
export class WebhookFilterError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'WebhookFilterError';
    }
}

/** The filter to save (null for every click); throws for one the search can't run. */
function checkFilter(filter: string | null): string | null {
    if (filter === null) return null;
    try {
        return savedFilter(filter);
    } catch (error) {
        if (error instanceof BadQueryError) throw new WebhookFilterError(error.message);
        throw error;
    }
}

function checkSends(clicks: boolean, siteEvents: string[]): void {
    if (!clicks && siteEvents.length === 0) {
        throw new WebhookRequestError('Choose clicks, site events or both to send');
    }
}

function toEvent(row: EventRow): WebhookEventRow {
    return {
        id: row.id,
        type: row.type,
        clickId: row.click_id,
        siteEvent: row.site_event,
        eventId: row.event_id,
        status: row.status,
        attempts: row.attempts,
        httpStatus: row.last_status,
        error: row.last_error,
        createdAt: row.created_at,
        dueAt: row.due_at,
        finishedAt: row.finished_at
    };
}
