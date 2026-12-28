// What visitors did on a site: sessions, events and the checkout funnel. Every query
// starts from the page views the dashboard's filters keep (`where`, over `clicks c`).
import type { Database } from 'bun:sqlite';

import type {
    BehaviorResponse,
    CampaignRow,
    CheckoutFunnel,
    EventRow,
    SessionTotals
} from '../shared/types.ts';

export interface Where {
    sql: string;
    params: (string | number)[];
}

/** A checkout with no purchase after this long counts as abandoned. */
export const ABANDONED_AFTER_MS = 3_600_000;
/** A session with one page view shorter than this, and nothing done, is a bounce. */
const BOUNCE_MS = 10_000;
const ROWS = 10;

export function sessionTotals(db: Database, where: Where): SessionTotals {
    // Events a page sends by itself (product_viewed) aren't the visitor doing something.
    const row = db
        .query<
            { sessions: number; views: number | null; ms: number | null; bounces: number | null },
            (string | number)[]
        >(
            `SELECT COUNT(*) AS sessions, SUM(views) AS views, SUM(ms) AS ms,
                    SUM(views = 1 AND ms < ${BOUNCE_MS} AND NOT acted) AS bounces
             FROM (SELECT COUNT(*) AS views, SUM(COALESCE(c.engaged_ms, 0)) AS ms,
                          MAX(EXISTS (SELECT 1 FROM events e WHERE e.click_id = c.id
                                      AND e.name NOT LIKE '%\\_viewed' ESCAPE '\\')) AS acted
                   FROM clicks c WHERE ${where.sql} AND c.session IS NOT NULL
                   GROUP BY c.link_id, c.session)`
        )
        .get(...where.params);
    const sessions = row?.sessions ?? 0;
    const per = (n: number | null | undefined) => (sessions === 0 ? 0 : (n ?? 0) / sessions);
    return {
        sessions,
        pagesPerSession: per(row?.views),
        avgEngagedMs: per(row?.ms),
        bounceRate: per(row?.bounces)
    };
}

function checkoutFunnel(
    db: Database,
    where: Where,
    sessions: number,
    now: number
): CheckoutFunnel | null {
    const cutoff = now - ABANDONED_AFTER_MS;
    const steps = db
        .query<
            Omit<CheckoutFunnel, 'sessions' | 'revenue'> & { visitors: number },
            (string | number)[]
        >(
            // The sums are null over no sessions; `visitors` is then 0 and they aren't used.
            `SELECT COUNT(*) AS visitors, SUM(cart) AS addedToCart,
                    SUM(started IS NOT NULL OR done) AS reachedCheckout, SUM(done) AS completed,
                    SUM(NOT bought AND started IS NOT NULL AND started < ?) AS abandoned,
                    SUM(NOT bought AND started IS NOT NULL AND started >= ?) AS inProgress
             FROM (SELECT MAX(e.name = 'product_added_to_cart') AS cart,
                          MAX(CASE WHEN e.name = 'checkout_started' THEN e.ts END) AS started,
                          MAX(e.name = 'checkout_completed') AS done,
                          -- On any page of the visit, also one the filters leave out.
                          MAX(e.name = 'checkout_completed' OR (e.name = 'checkout_started' AND EXISTS (
                              SELECT 1 FROM clicks s CROSS JOIN events p ON p.click_id = s.id
                              WHERE s.link_id = c.link_id AND s.session = c.session
                                AND p.name = 'checkout_completed'))) AS bought
                   FROM clicks c JOIN events e ON e.click_id = c.id
                   WHERE ${where.sql} AND e.name IN
                         ('product_added_to_cart', 'checkout_started', 'checkout_completed')
                   GROUP BY c.link_id, COALESCE(c.session, c.id))`
        )
        .get(cutoff, cutoff, ...where.params);
    if (!steps || steps.visitors === 0) return null;
    const { visitors: _, ...counts } = steps;
    const revenue = db
        .query<CheckoutFunnel['revenue'][number], (string | number)[]>(
            `SELECT e.currency, SUM(e.value) AS amount, COUNT(*) AS orders
             FROM clicks c JOIN events e ON e.click_id = c.id
             WHERE ${where.sql} AND e.name = 'checkout_completed'
                   AND e.value IS NOT NULL AND e.currency IS NOT NULL
             GROUP BY e.currency ORDER BY orders DESC, e.currency`
        )
        .all(...where.params);
    return { sessions, ...counts, revenue };
}

/** Select visits with the dashboard filters, then follow each visit once, even when
 * several matching pages led to a purchase on a page without the landing tags. */
function campaigns(db: Database, where: Where, scope: Where): CampaignRow[] {
    type Result = Omit<CampaignRow, 'conversionRate' | 'revenue'> & {
        currency: string | null;
        amount: number | null;
        priced: number;
    };
    // Force the session index for both lookups. With the date index SQLite can
    // otherwise scan the entire pixel for each visit to find its first page.
    const rows = db
        .query<Result, (string | number)[]>(
            `WITH visits AS (
                 SELECT DISTINCT c.link_id, c.session FROM clicks c
                 WHERE ${where.sql} AND c.session IS NOT NULL
             ), landings AS MATERIALIZED (
                 SELECT v.*, (SELECT p.id FROM clicks p INDEXED BY clicks_session
                              WHERE p.link_id = v.link_id AND p.session = v.session
                              ORDER BY p.ts, p.id LIMIT 1) AS landing
                 FROM visits v
             ), activity AS MATERIALIZED (
                 SELECT l.source, NULLIF(TRIM(l.utm_campaign), '') AS campaign, l.id AS landing,
                        e.id AS purchase, e.currency, e.value
                 FROM landings v CROSS JOIN clicks l ON l.id = v.landing
                 CROSS JOIN clicks c INDEXED BY clicks_session
                   ON c.link_id = v.link_id AND c.session = v.session
                 LEFT JOIN events e ON e.click_id = c.id AND e.name = 'checkout_completed'
                 WHERE ${scope.sql}
                 UNION ALL
                 -- Without a session only the order's own page can match.
                 SELECT NULL, NULL, NULL, e.id, e.currency, e.value
                 FROM clicks c JOIN events e ON e.click_id = c.id
                 WHERE ${where.sql} AND c.session IS NULL AND e.name = 'checkout_completed'
             ), totals AS (
                 SELECT source, campaign, COUNT(DISTINCT landing) AS sessions,
                        COUNT(DISTINCT landing) FILTER (WHERE purchase IS NOT NULL) AS buyers,
                        COUNT(purchase) AS orders
                 FROM activity GROUP BY source, campaign
             ), shown AS (
                 SELECT * FROM totals WHERE source IS NOT NULL
                 ORDER BY sessions DESC, orders DESC, source, campaign LIMIT ${ROWS}
             ), report AS (
                 SELECT * FROM shown UNION ALL SELECT * FROM totals WHERE source IS NULL
             )
             SELECT r.*, a.currency, SUM(a.value) AS amount, COUNT(a.value) AS priced
             FROM report r LEFT JOIN activity a
               ON a.source IS r.source AND a.campaign IS r.campaign
                  AND a.currency IS NOT NULL AND a.value IS NOT NULL
             GROUP BY r.source, r.campaign, a.currency
             ORDER BY r.sessions DESC, r.orders DESC, r.source, r.campaign, a.currency`
        )
        .all(...where.params, ...scope.params, ...where.params);
    const result: CampaignRow[] = [];
    for (const { currency, amount, priced, ...counts } of rows) {
        let row = result.at(-1);
        if (!row || row.source !== counts.source || row.campaign !== counts.campaign) {
            row = {
                ...counts,
                conversionRate: counts.sessions ? counts.buyers / counts.sessions : null,
                revenue: []
            };
            result.push(row);
        }
        if (currency !== null && amount !== null)
            row.revenue.push({ currency, amount, orders: priced });
    }
    return result;
}

function eventRows(db: Database, where: Where, name?: string): EventRow[] {
    // Two links can read the same ("GitHub"), so links are told apart by address too.
    const url = name === 'link_click' ? `json_extract(e.props, '$.url')` : 'NULL';
    return db
        .query<EventRow, (string | number)[]>(
            `SELECT ${name === undefined ? 'e.name' : 'e.label'} AS value, ${url} AS url,
                    COUNT(*) AS count,
                    -- Pixels on the same origin can share a session id. A view with
                    -- no session keeps its own globally unique integer click id.
                    COUNT(DISTINCT COALESCE(c.link_id || ':' || c.session, c.id)) AS sessions
             FROM clicks c JOIN events e ON e.click_id = c.id
             WHERE ${where.sql} ${name === undefined ? '' : 'AND e.name = ?'}
             GROUP BY 1, 2 ORDER BY count DESC, value LIMIT ${ROWS}`
        )
        .all(...where.params, ...(name === undefined ? [] : [name]));
}

export function behavior(
    db: Database,
    where: Where,
    previous: Where | null,
    now: number,
    /** Which pages' orders count once `where` has picked the visits. */
    scope: Where = where
): BehaviorResponse {
    const totals = sessionTotals(db, where);
    const before = previous && sessionTotals(db, previous);
    return {
        totals,
        // No sessions at all: most likely from before they were tracked.
        previous: before && before.sessions > 0 ? before : null,
        funnel: checkoutFunnel(db, where, totals.sessions, now),
        campaigns: campaigns(db, where, scope),
        pages: db
            .query<BehaviorResponse['pages'][number], (string | number)[]>(
                `SELECT c.page, COUNT(*) AS views, AVG(c.engaged_ms) AS avgEngagedMs
                 FROM clicks c
                 WHERE ${where.sql} AND c.engaged_ms IS NOT NULL AND c.page IS NOT NULL
                 GROUP BY c.page ORDER BY views DESC, c.page LIMIT ${ROWS}`
            )
            .all(...where.params),
        events: eventRows(db, where),
        links: eventRows(db, where, 'link_click'),
        searches: eventRows(db, where, 'search_submitted'),
        cart: eventRows(db, where, 'product_added_to_cart'),
        buttons: eventRows(db, where, 'button_click')
    };
}
