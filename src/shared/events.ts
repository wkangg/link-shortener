/** Events only a site's own server may send (with EVENTS_KEY): anyone can forge a browser's. */
export const SERVER_EVENTS: ReadonlySet<string> = new Set(['checkout_completed']);

/** One thing a visitor did on a page. */
export interface SiteEvent {
    /** The sender's id, so a retried event is stored once. */
    id: string;
    name: string;
    ts: number;
    /** What it was about: a link's text, a product, a search term. */
    label: string | null;
    /** Amount in the currency's smallest unit (cents). */
    value: number | null;
    currency: string | null;
    /** The other properties, as JSON. */
    props: string | null;
}

/** What a page (or the site's server) reports about one page view. */
export interface EventBatch {
    /** The view's id, from the script that recorded it. */
    view: string;
    session: string | null;
    /** Time on the page so far; null from a server. */
    engagedMs: number | null;
    /** Sent with EVENTS_KEY. */
    trusted: boolean;
    ts: number;
    events: SiteEvent[];
}
