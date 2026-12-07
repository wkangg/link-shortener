// Writes webhook events for new clicks. Runs inside the click flush transaction,
// so an event row exists exactly when its click row does.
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
    #active = false;
    /** JSON array of the enabled endpoints whose filter leaves out bots. */
    #noBots = '[]';

    constructor(db: Database) {
        this.#db = db;
        // One row per enabled endpoint that wants this click: an endpoint that isn't
        // for every link gets only its chosen links and links with one of its tags.
        // Filters are applied at send time, once late verdicts are in, but bots are
        // dropped here for endpoints whose filter leaves them out (`is_bot` never changes).
        this.#insert = db.query<never, [number, number, number, number, number, string]>(
            `INSERT INTO webhook_events (endpoint_id, click_id, event_id, due_at, created_at)
             SELECT e.id, ?1, 'evt_' || lower(hex(randomblob(12))),
                    ?3 + MAX(
                        CASE WHEN e.filter IS NOT NULL THEN ${SETTLE_DELAY_MS} ELSE 0 END,
                        CASE WHEN ?4 = 1 THEN ${SIGNALS_DELAY_MS} ELSE 0 END
                    ),
                    ?3
             FROM webhook_endpoints e
             WHERE e.enabled = 1
               AND NOT (?5 = 1 AND e.id IN (SELECT value FROM json_each(?6)))
               AND ${endpointGetsLink('?2')}`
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
            .query<{ id: number; filter: string | null }, []>(
                'SELECT id, filter FROM webhook_endpoints WHERE enabled = 1'
            )
            .all();
        this.#active = enabled.length > 0;
        this.#noBots = JSON.stringify(
            enabled.filter(e => e.filter !== null && excludesBots(e.filter)).map(e => e.id)
        );
    }

    /** `tracked`: the click was served the device page, whose report comes a moment later. */
    enqueue(clickId: number, linkId: number, isBot: 0 | 1, now: number, tracked = false): void {
        if (this.#active) {
            this.#insert.run(clickId, linkId, now, tracked ? 1 : 0, isBot, this.#noBots);
        }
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
