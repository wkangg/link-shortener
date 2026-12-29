// A funnel of events chosen in the dashboard: how many sessions did them in that order.
import type { Database } from 'bun:sqlite';

import type { FunnelResponse } from '../shared/types.ts';
import type { Condition } from './search.ts';

/** Any page can make up event names, so the list to choose from has a limit. */
const MAX_NAMES = 200;

/**
 * `where` picks page views (`clicks c`), and an event counts when its view does. A session
 * belongs to one site: pixels on the same origin can share an id. Views that never reported
 * a session can't be followed from page to page, so they're left out.
 */
export function funnel(db: Database, where: Condition, steps: string[]): FunnelResponse {
    const scope = `${where.sql} AND c.session IS NOT NULL`;
    const names = db
        .query<{ name: string }, (string | number)[]>(
            `SELECT e.name FROM clicks c JOIN events e ON e.click_id = c.id
             WHERE ${scope} GROUP BY e.name ORDER BY COUNT(*) DESC, e.name LIMIT ${MAX_NAMES}`
        )
        .all(...where.params)
        .map(row => row.name);
    const sessions =
        db
            .query<{ n: number }, (string | number)[]>(
                `SELECT COUNT(*) AS n FROM (SELECT DISTINCT c.link_id, c.session
                                            FROM clicks c WHERE ${scope})`
            )
            .get(...where.params)?.n ?? 0;

    const reached = steps.map(name => ({ name, sessions: 0 }));
    if (steps.length === 0) return { names, sessions, steps: reached };

    const wanted = [...new Set(steps)];
    // A batch's events are stored in the order they happened, so the id settles equal times.
    // CROSS JOIN: from the site's views to their events, not from every site's events. The +
    // keeps SQLite from reading the site's every view by session to save some sorting.
    const events = db
        .query<{ link: number; session: string; name: string }, (string | number)[]>(
            `SELECT c.link_id AS link, c.session, e.name
             FROM clicks c CROSS JOIN events e ON e.click_id = c.id
             WHERE ${scope} AND e.name IN (${wanted.map(() => '?').join(', ')})
             ORDER BY +c.link_id, c.session, e.ts, e.id`
        )
        .iterate(...where.params, ...wanted);
    let link: number | undefined;
    let session: string | undefined;
    let done = 0;
    for (const event of events) {
        if (event.link !== link || event.session !== session) {
            ({ link, session } = event);
            done = 0;
        }
        // Taking each step at its first chance gets a session as far as it can go. An event
        // is one step at most, so a repeated step needs a second event.
        const next = reached[done];
        if (next?.name !== event.name) continue;
        next.sessions++;
        done++;
    }
    return { names, sessions, steps: reached };
}
