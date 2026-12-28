// Types shared between the server and the dashboard client. Must stay free of
// runtime imports (the client bundle and the redirect hot path both use it).

import type { EventBatch } from './events.ts';

export interface HealthResponse {
    ok: boolean;
    version: string;
    db: boolean;
}

export interface ConfigResponse {
    shortOrigin: string;
    dashOrigin: string;
    version: string;
    /** AbuseIPDB lookups are on (ABUSEIPDB_API_KEY is set). */
    reputation: boolean;
    /** Abuse score at or above which a click's IP counts as reported. */
    abuseMinScore: number;
}

export interface DatabaseInfo {
    /** File on disk; empty for an in-memory database. */
    path: string;
    /** Database pages (including any not yet checkpointed from the WAL), in bytes. */
    sizeBytes: number;
    /** Write-ahead log file on disk, in bytes. */
    walBytes: number;
    /** Unused pages that VACUUM would give back, in bytes. */
    freeBytes: number;
    sqliteVersion: string;
    /** Latest applied migration file. */
    migration: string | null;
    links: number;
    clicks: number;
    webhooks: number;
    webhookEvents: number;
    /** Unix ms of the oldest click; null when there are none. */
    firstClickAt: number | null;
}

export interface AboutResponse {
    version: string;
    bunVersion: string;
    /** Unix ms the server process started. */
    startedAt: number;
    database: DatabaseInfo;
}

export type RedirectType = 301 | 302 | 307 | 308;

/**
 * How the device-signals page trades speed for data. `speed` sends the visitor on at once
 * and probes while the destination loads (fast destinations can cut probes short);
 * `complete` finishes probing first, about 0.5-1 s slower.
 */
export type TrackMode = 'speed' | 'complete';

/**
 * `link`: a short link that redirects. `pixel`: a script tag on a website's own pages
 * (and optionally an image for emails); its slug is the snippet's id and its clicks
 * are views.
 */
export type LinkKind = 'link' | 'pixel';
// A pixel's `url` is empty and its `title` is its (required) label.

export interface Link {
    id: number;
    kind: LinkKind;
    slug: string;
    url: string;
    title: string | null;
    redirectType: RedirectType;
    /** Unix ms, or null for never. */
    expiresAt: number | null;
    archived: boolean;
    /** Serve a JS page that reports browser-side signals before forwarding. */
    trackDevice: boolean;
    /** Whether that page prefers speed or complete data. */
    trackMode: TrackMode;
    /** That page shows nothing, so it looks like the browser is still loading. */
    blankPage: boolean;
    /** Pixels only: the email image records views. */
    emailImage: boolean;
    tags: string[];
    createdAt: number;
    updatedAt: number;
}

export type LinkSuggestion = Pick<Link, 'id' | 'slug' | 'title' | 'url'>;

export interface LinkWithStats extends Link {
    clicks: number;
    /** Unique visitors (distinct visitor hashes). */
    visitors: number;
    /** Clicks per day for the last 7 days, oldest first. */
    spark: number[];
    /** Webhooks that send something for this link: for every link, chosen for it, or by tag. */
    webhooks: LinkWebhookRef[];
}

export interface LinkWebhookRef {
    id: number;
    /** The description, or "Discord" / the URL's host. */
    name: string;
    enabled: boolean;
    /** It's for every link, not chosen for this one. */
    allLinks: boolean;
}

export interface LinkListResponse {
    orderToken?: string;
    links: LinkWithStats[];
    total: number;
}

export interface ApiError {
    error: string;
    issues?: { path: string; message: string }[];
}

/** Dimensions the analytics API can group by and filter on. */
export const DIMENSIONS = [
    'link',
    'country',
    'region',
    'city',
    'isp',
    'referrer',
    'source',
    'os',
    'browser',
    'device',
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'qr',
    'param',
    'ip',
    'fingerprint',
    'page',
    'via'
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

export interface SuggestResponse {
    field: string;
    /** Most common first. */
    values: { value: string; clicks: number }[];
}

export interface StatsQuery {
    from: number;
    to: number;
    /** Minutes to add to UTC to get local time (e.g. -240 for Toronto in summer). */
    tz: number;
    /**
     * The viewer's IANA time zone (e.g. America/Toronto). When given, days follow its
     * offset as it changes over the range (daylight saving) instead of `tz`.
     */
    zone?: string;
    link?: number;
    bots?: boolean;
    /** Include clicks from datacenter/hosting IPs (hidden by default, like bots). */
    dc?: boolean;
    /** Include clicks that look automated (hidden by default; see analytics/classify.ts). */
    scrapers?: boolean;
    /** Include clicks through a VPN or relay. Shown unless this is false. */
    vpn?: boolean;
    /** Include clicks from IPs reported for abuse (hidden by default). */
    abusive?: boolean;
    /** `dim:value`, or `param:key=value` / `param:key` for query params. */
    filters: string[];
    /** Search over click properties (see analytics/search.ts). */
    q?: string;
}

export interface SummaryResponse {
    clicks: number;
    visitors: number;
    /** The period of the same length just before; null if no link existed yet. */
    previous: { clicks: number; visitors: number } | null;
}

export interface TimeseriesResponse {
    interval: 'hour' | 'day';
    /** Bucket start (unix ms, UTC), clicks, unique visitors. */
    points: { t: number; clicks: number; visitors: number }[];
}

export interface TopRow {
    /** Drill-down dimension for a stored key that cannot round-trip as text. */
    drillDim?: string;
    /** Raw value used for filtering; null when the click had no value. */
    value: string | null;
    /** Display label (e.g. the slug for `link`). */
    label: string;
    clicks: number;
    visitors: number;
}

export interface TopResponse {
    dim: string;
    rows: TopRow[];
}

export interface SessionTotals {
    sessions: number;
    pagesPerSession: number;
    /** Average time a session's pages were in view. */
    avgEngagedMs: number;
    /** 0-1: sessions with one page view, under 10 s, where the visitor did nothing. */
    bounceRate: number;
}

/** Sessions that got to each step. */
export interface CheckoutFunnel {
    sessions: number;
    addedToCart: number;
    reachedCheckout: number;
    completed: number;
    /** Started checkout over an hour ago and never completed it. */
    abandoned: number;
    /** Started checkout within the last hour; may still complete it. */
    inProgress: number;
    revenue: { currency: string; amount: number; orders: number }[];
}

/** One landing source and campaign. A null source marks orders without a session. */
export interface CampaignRow {
    source: string | null;
    campaign: string | null;
    sessions: number;
    buyers: number;
    /** Fraction of sessions that bought, or null without a denominator. */
    conversionRate: number | null;
    orders: number;
    revenue: CheckoutFunnel['revenue'];
}

export interface EventRow {
    /** The event's name, or its label when asked about one event; null when it had none. */
    value: string | null;
    /** Where a pressed link leads. */
    url: string | null;
    count: number;
    sessions: number;
}

/** What visitors did on a site. */
export interface BehaviorResponse {
    totals: SessionTotals;
    previous: SessionTotals | null;
    /** Null on a site that sent no cart or checkout events. */
    funnel: CheckoutFunnel | null;
    campaigns: CampaignRow[];
    pages: { page: string; views: number; avgEngagedMs: number }[];
    events: EventRow[];
    links: EventRow[];
    searches: EventRow[];
    cart: EventRow[];
    buttons: EventRow[];
}

/** How far sessions got through a chosen sequence of events. */
export interface FunnelResponse {
    /** Event names to choose from, most frequent first. */
    names: string[];
    /** All sessions, whatever they did. */
    sessions: number;
    /** The chosen events in order, each with the sessions that got at least this far. */
    steps: { name: string; sessions: number }[];
}

/** One click in the per-request history, newest first. */
export interface ClickHistoryRow {
    id: number;
    /** Unix ms. */
    ts: number;
    linkId: number;
    /** Null if the link was deleted. */
    slug: string | null;
    /** Whether it was a click on a short link or a pixel's view (`link` if the link was deleted). */
    kind: LinkKind;
    ip: string | null;
    userAgent: string | null;
    country: string | null;
    region: string | null;
    city: string | null;
    /** Continent code from Cloudflare, e.g. "NA". */
    continent: string | null;
    /** ISO subdivision code, e.g. "NY". */
    regionCode: string | null;
    postalCode: string | null;
    /** US DMA / metro code. */
    metroCode: string | null;
    /** Cloudflare edge datacenter that served the click, e.g. "EWR". */
    edgeColo: string | null;
    /** The IP's autonomous system number. */
    asn: number | null;
    /** The IP's network / AS organization. */
    asOrg: string | null;
    referrer: string | null;
    /** The path of a site's page the view came from; null on short links. */
    page: string | null;
    /** What recorded a pixel's view; null on short links, and when it's unknown. */
    via: PixelVia | null;
    /** Groups a visitor's page views on a site; null on short links and when it wasn't reported. */
    session: string | null;
    /** How long the page was in view, leaving out idle time. */
    engagedMs: number | null;
    source: string;
    qr: boolean;
    device: string | null;
    browser: string | null;
    os: string | null;
    /** e.g. "18.6"; iOS only for now. */
    osVersion: string | null;
    bot: boolean;
    botName: string | null;
    /** 1 when the IP belongs to a hosting/datacenter provider. */
    isDatacenter: boolean;
    /** The VPN or relay the click came through (e.g. "Tor"), or null. */
    vpn: string | null;
    /** Why the click looks automated, or null. */
    scraper: string | null;
    /** Coarse device fingerprint; groups clicks from the same device. */
    fingerprint: string | null;
    /** AbuseIPDB abuse confidence (0-100); null when not checked. */
    abuseScore: number | null;
    /** ISP of the IP, from AbuseIPDB. */
    isp: string | null;
    deviceModel: string | null;
    language: string | null;
    timezone: string | null;
    /** Reverse DNS of `ip`. */
    hostname: string | null;
    // Reported by the browser on links with trackDevice; null otherwise.
    screen: string | null;
    orientation: string | null;
    /** 0-100. */
    battery: number | null;
    charging: boolean | null;
    connection: string | null;
    gpu: string | null;
    incognito: boolean | null;
    adBlocker: boolean | null;
    /** The browser prefers a dark color scheme. */
    darkMode: boolean | null;
    /** WebGL limits, versions and extensions. */
    webgl: TraitRecord | null;
    /** Characters on the letter/punctuation keys in US QWERTY order, e.g. "azertyuiop^$qsdfghjklmù…". */
    keyboard: string | null;
    /** Locale, calendar, numbering system, hour cycle, sample date and number. */
    intl: TraitRecord | null;
    /** navigator.languages, preferred first. */
    languages: string[] | null;
    /** Hash of a drawn canvas, or "randomized" when the browser adds noise. */
    canvas: string | null;
    /** Sum of an offline-rendered audio signal. */
    audio: string | null;
    /** Color gamut, HDR, pointer and hover. */
    mediaFeatures: TraitRecord | null;
    /** Speech synthesis voices, "Name (lang)". */
    voices: string[] | null;
    /** Newest emoji version the system draws in color. */
    emoji: number | null;
    /** Hash of Math function results. */
    math: string | null;
    /** Camera, microphone and speaker counts. */
    mediaDevices: TraitRecord | null;
    /** Permission states, e.g. { notifications: "denied" }. */
    permissions: TraitRecord | null;
    /** More than one monitor (Chromium only). */
    multiMonitor: boolean | null;
    /** WebGPU adapter vendor, architecture, device and description. */
    webgpu: TraitRecord | null;
    /** Window inner size, "WxH". */
    viewport: string | null;
    /** navigator.webdriver: the browser said it's automated. */
    webdriver: boolean | null;
    /** Device-signals page: null = not served, false = no report (yet), true = reported. */
    js: boolean | null;
    visitorHash: string | null;
    /** UTM tags by name without the prefix, e.g. { source: "newsletter" }. */
    utm: Record<string, string> | null;
    /** Other query parameters on the short link; an array when one was repeated. */
    query: Record<string, string | string[]> | null;
    /** The whole Accept-Language header. */
    acceptLanguage: string | null;
    /** The IP's timezone (CF-Timezone); `timezone` is the browser's once it reports. */
    ipTimezone: string | null;
    /** e.g. "x86 64-bit" (Chromium only). */
    cpuArch: string | null;
    /** e.g. "Desktop" (Chromium only). */
    formFactors: string | null;
    /** Storage quota in bytes. */
    quota: number | null;
    /** Estimated bandwidth, Mbps. */
    downlink: number | null;
    /** Estimated round trip, ms. */
    rtt: number | null;
    saveData: boolean | null;
    /** Device clock minus server clock, ms. */
    clockSkew: number | null;
    /** ms from the click to the page's report arriving. */
    reportMs: number | null;
    /** The report went out with async probes still running, so some fields may be missing. */
    partial: boolean | null;
    /** history.length: 1 is a fresh tab, usually opened from another app. */
    historyLength: number | null;
    /** visible | hidden (a background tab) | prerender. */
    visibility: string | null;
    /** navigate | reload | back_forward | prerender. */
    navType: string | null;
    hasOpener: boolean | null;
    /** document.referrer as the page saw it. */
    pageReferrer: string | null;
    /** Brave, DuckDuckGo, Opera or Arc behind a Chrome-like user agent. */
    browserBrand: string | null;
    /** navigator.platform, e.g. "Win32". */
    navPlatform: string | null;
    /** navigator.vendor, e.g. "Google Inc.". */
    navVendor: string | null;
    /** navigator.oscpu (Firefox). */
    oscpu: string | null;
    /** Automation leftovers and headless tells; [] when none were found. */
    automation: string[] | null;
    /** performance.now() resolution, ms. */
    timerMs: number | null;
    /** ms for a fixed workload: lower is faster. */
    cpuMs: number | null;
    /** JS heap limit, bytes (Chromium). */
    heapLimit: number | null;
    refreshHz: number | null;
    /** Windows Hello, Touch ID or Face ID available. */
    biometrics: boolean | null;
    bluetooth: boolean | null;
    /** Default font size, px. */
    fontSize: number | null;
    /** Classic scrollbar width, px; 0 is overlay scrollbars. */
    scrollbar: number | null;
    /** Browser window outer size, "WxH". */
    outerSize: string | null;
    /** Storage APIs that are blocked; [] when all work. */
    blockedStorage: string[] | null;
    /** Approximate (city-level) position of the IP, from the edge. */
    latitude: number | null;
    longitude: number | null;
    /** GB of RAM as rounded by the browser (Chromium only). */
    memory: number | null;
    /** Logical CPU cores (navigator.hardwareConcurrency). */
    cpuCores: number | null;
    /** e.g. "Windows 11" (Chromium only). */
    platform: string | null;
    /** Max simultaneous touches; 0 = no touch screen. */
    touchPoints: number | null;
    /** Full browser version(s) from client hints, e.g. "Google Chrome 130.0.6723.92". */
    browserVersion: string | null;
    /** Usable screen size and color depth, e.g. "1920x1032x24". */
    display: string | null;
    /** Playable media formats, e.g. ["H.264", "VP9", "Opus (WebM)"]. */
    codecs: string[] | null;
    /** Detected installed fonts (from a fixed list of common ones). */
    fonts: string[] | null;
    /** Notable browser settings, e.g. ["cookies on", "Do Not Track"]. */
    settings: string[] | null;
}

/** A browser-reported trait made of named values, e.g. WebGL limits. */
export type TraitRecord = Record<string, string | number | boolean | string[]>;

export interface ClickHistoryResponse {
    clicks: ClickHistoryRow[];
    /** Pass as `before` to get the next (older) page; null when there are no more. */
    next: string | null;
    /** Clicks matching the query in total (all pages). */
    total: number;
}

/**
 * What recorded a pixel's view: its script tag, its image in an email, or the same
 * image in a page's <noscript> fallback (the snippets add `v=e` and `v=n` to tell them apart).
 */
export const PIXEL_VIA = ['script', 'email', 'noscript'] as const;

export type PixelVia = (typeof PIXEL_VIA)[number];

/** How each `via` reads in the dashboard and Discord. */
export const PIXEL_VIA_LABELS: Record<PixelVia, string> = {
    script: 'Script tag',
    email: 'Email image',
    noscript: 'No-JavaScript image'
};

/** What the redirect handler records per click. Enriched later, off the hot path. */
export interface RawClick {
    linkId: number;
    ts: number;
    /** Destination URL at click time (for UTM fallback). */
    url: string;
    ip: string;
    ua: string;
    referrer: string;
    country: string;
    region: string;
    city: string;
    /** CF-IPContinent header, e.g. "NA". */
    continent: string;
    /** CF-Region-Code header (ISO subdivision), e.g. "NY". */
    regionCode: string;
    /** CF-Postal-Code header. */
    postalCode: string;
    /** CF-Metro-Code header (US DMA). */
    metroCode: string;
    /** CF-RAY header; its suffix is the edge datacenter, e.g. "...-EWR". */
    ray: string;
    /** ASN, from the x-asn header a Cloudflare Worker or Transform Rule sets. */
    asn: string;
    /** AS organization name, from the x-as-org header a Cloudflare Worker sets. */
    asOrg: string;
    qr: boolean;
    /** Query string from the short URL, without the leading `?` and without `qr`. */
    query: string;
    /** Accept-Language header. */
    language: string;
    /** CF-Timezone header. */
    timezone: string;
    /** CF-IPLatitude / CF-IPLongitude headers. */
    latitude: string;
    longitude: string;
    /** One-time id the device-signals page reports back with; null for plain redirects. */
    token: string | null;
    /** A site's page URL the view came from; absent for short links. */
    page?: string;
    /** What recorded a pixel's view; absent for short links, null when an image didn't say. */
    via?: PixelVia | null;
    /** The id a site's page reports its events with. */
    view?: string | null;
}

export interface ClickSink {
    /** False when there was no room for it, so it won't be saved. */
    push(click: RawClick): boolean;
    /** Browser-side signals for the click with this token (raw, unvalidated JSON body). */
    pushSignals(token: string, body: string, ts: number): void;
    /**
     * What a visitor did on a site's page. False when there's no room for it, or when a
     * server's report couldn't be saved: those are written before this returns or resolves.
     */
    pushEvents(batch: EventBatch): boolean | Promise<boolean>;
}

export type WebhookKind = 'standard' | 'discord';

/** A new endpoint's filter: leaves out the traffic the dashboard hides by default. */
export const DEFAULT_WEBHOOK_FILTER = '-is:bot -is:datacenter -is:scraper -is:abusive';

/** The latest event an endpoint finished, for its status line. */
export interface WebhookLastEvent {
    status: 'delivered' | 'skipped' | 'failed';
    /** Unix ms. */
    at: number;
    /** HTTP status of the last attempt. */
    httpStatus: number | null;
    error: string | null;
}

export interface WebhookEndpoint {
    id: number;
    kind: WebhookKind;
    /** Discord URLs come back with the token hidden. */
    url: string;
    description: string | null;
    enabled: boolean;
    /** Send clicks and page views. */
    clicks: boolean;
    /** Names of the site events to send. */
    siteEvents: string[];
    /** Every link and site; when false, only `links` and links tagged with one of `tags`. */
    allLinks: boolean;
    /** Links chosen for this endpoint (used when `allLinks` is false). */
    links: { id: number; slug: string }[];
    /** Links with one of these tags (used when `allLinks` is false). */
    tags: string[];
    /** Send the visitor's IP address, ISP and user agent. */
    includeIp: boolean;
    /** A click search (e.g. `region:ontario`) a click must match to be sent; null for every click. */
    filter: string | null;
    /** Why it was turned off automatically, if it was. */
    disabledReason: string | null;
    /** Start of the current run of failures (unix ms), or null. */
    failingSince: number | null;
    /** Events by status, over the last 7 days for finished ones. */
    counts: { pending: number; delivered: number; skipped: number; failed: number };
    lastEvent: WebhookLastEvent | null;
    createdAt: number;
    updatedAt: number;
}

/** Returned once, on create and on rotating the secret. */
export interface WebhookSecretResponse {
    /** whsec_… for standard endpoints. */
    secret: string;
}

export interface WebhookEndpointCreated extends WebhookEndpoint {
    /** The signing secret, shown only now; null for Discord. */
    secret: string | null;
}

export interface WebhookEventRow {
    id: number;
    type: 'link.clicked' | 'site.event' | 'webhook.test';
    clickId: number | null;
    /** The site event's name; null for other types, or once it's deleted. */
    siteEvent: string | null;
    /** The webhook-id header. */
    eventId: string;
    status: 'pending' | 'delivered' | 'skipped' | 'failed';
    attempts: number;
    httpStatus: number | null;
    error: string | null;
    /** Unix ms. */
    createdAt: number;
    /** Next attempt, for pending events. */
    dueAt: number;
    finishedAt: number | null;
}
