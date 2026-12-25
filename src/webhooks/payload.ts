// What a webhook says about a click, read back from the database at send time so
// it carries verdicts that landed after the insert (hostname, VPN, abuse score).
import type { Database } from 'bun:sqlite';

import { SIGNALS_WINDOW_MS } from '../analytics/classify.ts';
import { EXPIRE_INTERVAL_MS } from '../analytics/clicks.ts';
import type { LinkKind, PixelVia } from '../shared/types.ts';

/** A click as stored, with its link. Link fields are null if the link was deleted. */
export interface ClickSnapshot {
    id: number;
    ts: number;
    link_id: number;
    kind: LinkKind | null;
    slug: string | null;
    url: string | null;
    title: string | null;
    tags: string[];
    country: string | null;
    region: string | null;
    city: string | null;
    source: string;
    referrer_host: string | null;
    /** The path of a site's page; null on short links. */
    page: string | null;
    via: PixelVia | null;
    via_qr: number;
    device: string | null;
    browser: string | null;
    os: string | null;
    os_version: string | null;
    /** From the device page, e.g. "Windows 11" (tracked links, Chromium only). */
    platform: string | null;
    language: string | null;
    utm_source: string | null;
    utm_medium: string | null;
    utm_campaign: string | null;
    utm_term: string | null;
    utm_content: string | null;
    visitor_hash: string | null;
    /** null = no device page served, 0 = served but no report yet, 1 = reported. */
    js: number | null;
    is_bot: number;
    bot_name: string | null;
    is_datacenter: number;
    vpn: string | null;
    scraper: string | null;
    abuse_score: number | null;
    isp: string | null;
    ip: string | null;
    user_agent: string | null;
}

/** A site event as stored. */
export interface EventSnapshot {
    event_id: string;
    ts: number;
    name: string;
    label: string | null;
    value: number | null;
    currency: string | null;
    /** JSON object. */
    props: string | null;
}

export type ClickReader = (id: number) => ClickSnapshot | null;

/** Reads a click and its link in one go. */
export function createClickReader(db: Database): ClickReader {
    const click = db.query<Omit<ClickSnapshot, 'tags'>, [number]>(
        `SELECT c.id, c.ts, c.link_id, l.kind, l.slug, l.url, l.title, c.country, c.region, c.city,
                c.source, c.referrer_host, c.page, c.via, c.via_qr, c.device, c.browser, c.os, c.os_version, c.platform,
                c.language, c.utm_source, c.utm_medium, c.utm_campaign, c.utm_term, c.utm_content,
                c.visitor_hash, c.js, c.is_bot, c.bot_name, c.is_datacenter, c.vpn, c.scraper,
                c.abuse_score, c.isp, c.ip, c.user_agent
         FROM clicks c LEFT JOIN links l ON l.id = c.link_id WHERE c.id = ?`
    );
    const tags = db.query<{ tag: string }, [number]>(
        'SELECT tag FROM link_tags WHERE link_id = ? ORDER BY tag'
    );
    return id => {
        const row = click.get(id);
        return row ? { ...row, tags: tags.all(row.link_id).map(r => r.tag) } : null;
    };
}

/**
 * When a click served the device page that hasn't reported back will have its final
 * scraper verdict, or null if it has one. The report can add a label (webdriver) or
 * clear one (no Accept-Language); without it, a hosting IP is labelled once the
 * signals window is over and the next token expiry has reclassified it. The extra
 * EXPIRE_INTERVAL_MS also covers a report that lands just before the window closes,
 * and EXPIRY_SLACK_MS the flush that runs the expiry coming a little late.
 */
export function scraperVerdictAt(click: Pick<ClickSnapshot, 'ts' | 'js'>): number | null {
    if (click.js !== 0) return null;
    return click.ts + SIGNALS_WINDOW_MS + EXPIRE_INTERVAL_MS + EXPIRY_SLACK_MS;
}

/** Room for the click flush (every second) that runs token expiry. */
export const EXPIRY_SLACK_MS = 5000;

/** How often a click waiting on its device report is looked at again. */
export const REPORT_RECHECK_MS = 30_000;

/** How long a click may wait on its IP's reputation lookup before it is sent anyway. */
export const LOOKUP_WAIT_MS = 10 * 60_000;
/** How often a click waiting on its lookup is looked at again. */
export const LOOKUP_RECHECK_MS = 5000;

/**
 * When to look at a click again because its IP's reputation lookup hasn't
 * answered yet, or null to go ahead. Gives up LOOKUP_WAIT_MS after the click,
 * e.g. when the daily quota has run out.
 */
export function lookupVerdictAt(
    click: Pick<ClickSnapshot, 'ts' | 'ip'>,
    lookupPending: (ip: string) => boolean,
    now: number
): number | null {
    if (!click.ip) return null;
    const deadline = click.ts + LOOKUP_WAIT_MS;
    if (now >= deadline || !lookupPending(click.ip)) return null;
    return Math.min(now + LOOKUP_RECHECK_MS, deadline);
}

interface WebhookLink {
    id: number;
    /** `pixel`: a script tag (and email image); its clicks are views. */
    kind: LinkKind;
    slug: string;
    /** Null for a pixel, which has no short URL. */
    shortUrl: string | null;
    /** The destination; empty for a pixel, which is named by its title. */
    url: string;
    title: string | null;
    tags: string[];
}

interface WebhookClick {
    id: number;
    /** ISO 8601. */
    ts: string;
    country: string | null;
    region: string | null;
    city: string | null;
    source: string;
    referrerHost: string | null;
    /** The path of the site's page viewed; null on short links. */
    page: string | null;
    /** What recorded a pixel's view: script, email or noscript; null on short links or when unknown. */
    via: PixelVia | null;
    qr: boolean;
    device: string | null;
    browser: string | null;
    os: string | null;
    osVersion: string | null;
    language: string | null;
    utm: {
        source: string | null;
        medium: string | null;
        campaign: string | null;
        term: string | null;
        content: string | null;
    };
    /** Salted hash of IP and user agent: the same value means the same visitor. */
    visitor: string | null;
    flags: {
        /** Crawler name, or null for a person. */
        bot: string | null;
        datacenter: boolean;
        /** The VPN or relay, e.g. "Tor". */
        vpn: string | null;
        /** Why the click looks automated. */
        scraper: string | null;
        /** AbuseIPDB confidence 0-100; null when not checked (yet). */
        abuseScore: number | null;
    };
    /** Only for endpoints that include IP addresses. */
    ip?: string | null;
    isp?: string | null;
    userAgent?: string | null;
}

export interface LinkClickedEvent {
    type: 'link.clicked';
    /** ISO 8601, when the event was built. */
    timestamp: string;
    data: { link: WebhookLink; click: WebhookClick };
}

export interface SiteEventEvent {
    type: 'site.event';
    /** ISO 8601, when the webhook was built. */
    timestamp: string;
    data: {
        link: WebhookLink;
        event: {
            /** The sender's id, e.g. the order id of a `checkout_completed`. */
            id: string;
            /** ISO 8601, when it happened. */
            ts: string;
            name: string;
            label: string | null;
            /** Amount in the currency's smallest unit (cents). */
            value: number | null;
            currency: string | null;
            /** The other properties sent with it. */
            properties: Record<string, string | number | boolean>;
        };
        /** The page view it happened on. */
        click: WebhookClick;
    };
}

interface TestEvent {
    type: 'webhook.test';
    timestamp: string;
    data: { message: string };
}

/** What an endpoint is sent about its links and sites. */
export type ActivityEvent = LinkClickedEvent | SiteEventEvent;
export type WebhookEvent = ActivityEvent | TestEvent;

/**
 * The OS version, as the dashboard shows it. The browser-reported platform wins
 * over the user agent: user agents say "Windows NT 10.0" on both Windows 10 and 11.
 */
export function osVersionOf(
    click: Pick<ClickSnapshot, 'os' | 'os_version' | 'platform'>
): string | null {
    const { os, platform } = click;
    if (os && platform?.startsWith(`${os} `)) return platform.slice(os.length + 1);
    return click.os_version;
}

/** The short URL of a slug ('' is the root link). */
function shortUrlOf(shortOrigin: string, slug: string): string {
    return `${shortOrigin}/${slug}`;
}

/** The `link.clicked` event for a click whose link still exists. */
export function linkClickedEvent(
    click: ClickSnapshot & { slug: string; url: string },
    opts: { shortOrigin: string; includeIp: boolean; now: number }
): LinkClickedEvent {
    return {
        type: 'link.clicked',
        timestamp: new Date(opts.now).toISOString(),
        data: {
            link: {
                id: click.link_id,
                kind: click.kind ?? 'link',
                slug: click.slug,
                shortUrl: click.kind === 'pixel' ? null : shortUrlOf(opts.shortOrigin, click.slug),
                url: click.url,
                title: click.title,
                tags: click.tags
            },
            click: {
                id: click.id,
                ts: new Date(click.ts).toISOString(),
                country: click.country,
                region: click.region,
                city: click.city,
                source: click.source,
                referrerHost: click.referrer_host,
                page: click.page,
                via: click.via,
                qr: click.via_qr === 1,
                device: click.device,
                browser: click.browser,
                os: click.os,
                osVersion: osVersionOf(click),
                language: click.language,
                utm: {
                    source: click.utm_source,
                    medium: click.utm_medium,
                    campaign: click.utm_campaign,
                    term: click.utm_term,
                    content: click.utm_content
                },
                visitor: click.visitor_hash,
                flags: {
                    bot: click.is_bot === 1 ? (click.bot_name ?? 'unknown') : null,
                    datacenter: click.is_datacenter === 1,
                    vpn: click.vpn,
                    scraper: click.scraper,
                    abuseScore: click.abuse_score
                },
                ...(opts.includeIp && { ip: click.ip, isp: click.isp, userAgent: click.user_agent })
            }
        }
    };
}

/** The `site.event` event: what happened, and the page view it happened on. */
export function siteEventEvent(
    event: EventSnapshot,
    click: Parameters<typeof linkClickedEvent>[0],
    opts: Parameters<typeof linkClickedEvent>[1]
): SiteEventEvent {
    const { timestamp, data } = linkClickedEvent(click, opts);
    return {
        type: 'site.event',
        timestamp,
        data: {
            link: data.link,
            event: {
                id: event.event_id,
                ts: new Date(event.ts).toISOString(),
                name: event.name,
                label: event.label,
                value: event.value,
                currency: event.currency,
                properties:
                    event.props === null
                        ? {}
                        : (JSON.parse(event.props) as Record<string, string | number | boolean>)
            },
            click: data.click
        }
    };
}

/** `clicks`: the endpoint is sent clicks, not only site events. */
export function testEvent(now: number, clicks = true): TestEvent {
    return {
        type: 'webhook.test',
        timestamp: new Date(now).toISOString(),
        data: {
            message: `Webhook connected. ${clicks ? 'Clicks' : 'Site events'} will arrive like this one did.`
        }
    };
}
