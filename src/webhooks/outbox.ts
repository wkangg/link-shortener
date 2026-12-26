// Writes webhook events for new clicks and site events. Runs inside the click flush
// transaction, so an event row exists exactly when the row it's about does.
import type { Database } from 'bun:sqlite';

import { filterExcludesBots } from '../analytics/search.ts';

/**
 * Endpoints with a filter wait this long before sending, so the verdicts that
 * land after the insert (hostname, VPN, abuse score) are in.
 */
export const SETTLE_DELAY_MS = 10_000;

/**
 * Clicks that were served the device page wait at least this long, so what the
 * browser reports (e.g. Windows 11 rather than 10) is in the payload.
 */
export const SIGNALS_DELAY_MS = 5000;

// Limits on what pages can queue, since anyone can post events as a page. A site's server
// (with EVENTS_KEY) has none.
/** Site events sent to one endpoint per page view. */
export const MAX_PER_VIEW = 50;
/** Events of one site waiting for their first try at one endpoint. */
export const MAX_NEW_PER_SITE = 1000;
/**
 * The same with those waiting for a retry: enough for hours of a failing endpoint, and far
 * from the deliverer's MAX_PENDING, past which purchases are dropped too.
 */
export const MAX_PENDING_PER_SITE = 3000;
const FULL_LOG_INTERVAL_MS = 60_000;

/** When an event queued now is due. `waiting`: SQL for whether a device report may still come. */
function dueAt(now: string, waiting: string): string {
    return `${now} + MAX(
        CASE WHEN e.filter IS NOT NULL THEN ${SETTLE_DELAY_MS} ELSE 0 END,
        CASE WHEN ${waiting} = 1 THEN ${SIGNALS_DELAY_MS} ELSE 0 END
    )`;
}

/**
 * SQL for "endpoint `e` gets the clicks of link `linkId`" (a SQL expression):
 * it's for every link, the link was chosen for it, or the link has one of its tags.
 */
export function endpointGetsLink(linkId: string): string {
    return `(e.all_links = 1
        OR EXISTS (SELECT 1 FROM webhook_endpoint_links el
                   WHERE el.endpoint_id = e.id AND el.link_id = ${linkId})
        OR EXISTS (SELECT 1 FROM link_tags t JOIN json_each(e.tags) j ON j.value = t.tag
                   WHERE t.link_id = ${linkId}))`;
}

export class WebhookOutbox {
    readonly #db: Database;
    readonly #insert;
    readonly #insertEvent;
    readonly #roomLeft;
    #active = false;
    /** JSON array of the enabled endpoints whose filter leaves out bots. */
    #noBots = '[]';
    /** The enabled endpoints that send each site event, by its name. */
    #forEvent = new Map<string, { id: number; noBots: boolean }[]>();
    /** Events each `endpoint:site` still has room for, counted once per flush. */
    readonly #room = new Map<string, number>();
    /** Page views that queue nothing more at an endpoint this flush: `endpoint:view`. */
    readonly #refused = new Set<string>();
    #roomAt = 0;
    #fullLoggedAt = 0;

    constructor(db: Database) {
        this.#db = db;
        // One row per enabled endpoint that wants this click: an endpoint that isn't
        // for every link gets only its chosen links and links with one of its tags.
        // Filters are applied at send time, once late verdicts are in, but bots are
        // dropped here for endpoints whose filter leaves them out (`is_bot` never changes).
        this.#insert = db.query<never, [number, number, number, number, number, string]>(
            `INSERT INTO webhook_events (endpoint_id, click_id, event_id, due_at, created_at)
             SELECT e.id, ?1, 'evt_' || lower(hex(randomblob(12))),
                    ${dueAt('?3', '?4')},
                    ?3
             FROM webhook_endpoints e
             WHERE e.enabled = 1 AND e.clicks = 1
               AND NOT (?5 = 1 AND e.id IN (SELECT value FROM json_each(?6)))
               AND ${endpointGetsLink('?2')}`
        );
        this.#insertEvent = db.query<
            never,
            [number, number, number, number, number, number, 0 | 1]
        >(
            `INSERT INTO webhook_events
                (endpoint_id, type, click_id, site_event_id, site_id, event_id, due_at, created_at)
             SELECT e.id, 'site.event', ?2, ?4, ?3, 'evt_' || lower(hex(randomblob(12))),
                    ${dueAt('?5', '?6')}, ?5
             FROM webhook_endpoints e
             WHERE e.id = ?1 AND e.enabled = 1
               AND ${endpointGetsLink('?3')}
               AND (?7 = 1 OR (SELECT COUNT(*) FROM webhook_events v
                               WHERE v.endpoint_id = e.id AND v.click_id = ?2
                                 AND v.site_event_id IS NOT NULL) < ${MAX_PER_VIEW})`
        );
        this.#roomLeft = db.query<{ room: number }, [number, number]>(
            `SELECT MIN(${MAX_NEW_PER_SITE} - COUNT(*) FILTER (WHERE attempts = 0),
                        ${MAX_PENDING_PER_SITE} - COUNT(*)) AS room
             FROM webhook_events
             WHERE endpoint_id = ? AND site_id = ? AND status = 'pending'`
        );
        this.refresh();
    }

    /** At least one endpoint is enabled. When false, enqueue does nothing. */
    get active(): boolean {
        return this.#active;
    }

    /** Re-reads the enabled endpoints. Call after endpoints change. */
    refresh(): void {
        const enabled = this.#db
            .query<{ id: number; filter: string | null; site_events: string }, []>(
                'SELECT id, filter, site_events FROM webhook_endpoints WHERE enabled = 1'
            )
            .all();
        this.#active = enabled.length > 0;
        const noBots = new Set(
            enabled.filter(e => e.filter !== null && excludesBots(e.filter)).map(e => e.id)
        );
        this.#noBots = JSON.stringify([...noBots]);
        this.#forEvent.clear();
        for (const { id, site_events } of enabled) {
            for (const name of JSON.parse(site_events) as string[]) {
                const list = this.#forEvent.get(name) ?? [];
                list.push({ id, noBots: noBots.has(id) });
                this.#forEvent.set(name, list);
            }
        }
    }

    /** `tracked`: the click was served the device page, whose report comes a moment later. */
    enqueue(clickId: number, linkId: number, isBot: 0 | 1, now: number, tracked = false): void {
        if (this.#active) {
            this.#insert.run(clickId, linkId, now, tracked ? 1 : 0, isBot, this.#noBots);
        }
    }

    /** Queues a site event that was just stored, for the endpoints that chose its name. */
    enqueueEvent(
        event: { id: number; name: string; trusted: boolean },
        view: { id: number; link_id: number; is_bot: 0 | 1; waiting: 0 | 1 },
        now: number
    ): void {
        for (const endpoint of this.#forEvent.get(event.name) ?? []) {
            if (view.is_bot === 1 && endpoint.noBots) continue;
            const room = event.trusted ? 1 : this.#roomFor(endpoint.id, view.link_id, now);
            const key = `${endpoint.id}:${view.id}`;
            if (room <= 0 || (!event.trusted && this.#refused.has(key))) continue;
            const { changes } = this.#insertEvent.run(
                endpoint.id,
                view.id,
                view.link_id,
                event.id,
                now,
                view.waiting,
                event.trusted ? 1 : 0
            );
            if (event.trusted) continue;
            if (changes > 0) this.#room.set(`${endpoint.id}:${view.link_id}`, room - 1);
            else this.#refused.add(key);
        }
    }

    /** How many more events a site's pages can queue for an endpoint. `now` is the flush's. */
    #roomFor(endpointId: number, siteId: number, now: number): number {
        if (this.#roomAt !== now) {
            this.#room.clear();
            this.#refused.clear();
            this.#roomAt = now;
        }
        const key = `${endpointId}:${siteId}`;
        let room = this.#room.get(key);
        if (room === undefined) {
            room = this.#roomLeft.get(endpointId, siteId)?.room ?? 0;
            this.#room.set(key, room);
        }
        if (room <= 0 && now - this.#fullLoggedAt >= FULL_LOG_INTERVAL_MS) {
            this.#fullLoggedAt = now;
            console.warn(
                `[webhooks] endpoint ${endpointId} has too many events of site ${siteId} waiting, leaving out new ones`
            );
        }
        return room;
    }
}

/** A saved filter that no longer parses leaves nothing out here; the deliverer skips its clicks. */
function excludesBots(filter: string): boolean {
    try {
        return filterExcludesBots(filter);
    } catch {
        return false;
    }
}
