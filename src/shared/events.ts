/** Events only a site's own server may send (with EVENTS_KEY): anyone can forge a browser's. */
export const SERVER_EVENTS: ReadonlySet<string> = new Set(['checkout_completed']);

/** Browser events kept per page view, also the limit for replay to late pixels. */
export const MAX_EVENTS_PER_VIEW = 500;

/** What an event can be called. */
export const EVENT_NAME_RE = /^[a-z][a-z\d_]{0,63}$/;

/** Steps a funnel can have. */
export const MAX_FUNNEL_STEPS = 10;

/** How the events the dashboard knows read; others show their name with spaces. */
export const EVENT_NAMES: Readonly<Record<string, string>> = {
    link_click: 'Link pressed',
    button_click: 'Button pressed',
    search_submitted: 'Searched',
    product_added_to_cart: 'Added to cart',
    product_removed_from_cart: 'Removed from cart',
    checkout_started: 'Started checkout',
    checkout_completed: 'Completed checkout'
};

export function eventName(name: string): string {
    // A site can name its event `constructor`.
    if (Object.hasOwn(EVENT_NAMES, name)) return EVENT_NAMES[name] ?? name;
    const words = name.replaceAll(/_+/g, ' ').trim();
    const label = words.charAt(0).toUpperCase() + words.slice(1);
    // `completed_checkout` mustn't pass for the purchase only a site's server can send.
    return Object.values(EVENT_NAMES).includes(label) ? name : label;
}

/** An amount in the currency's smallest unit (cents; whole yen) as money. */
export function formatMoney(
    amount: number,
    currency: string,
    locale?: string,
    currencyDisplay: 'symbol' | 'code' = 'symbol'
): string {
    const money = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay });
    return money.format(amount / 10 ** (money.resolvedOptions().maximumFractionDigits ?? 2));
}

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
