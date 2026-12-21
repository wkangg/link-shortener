// Discord webhooks: clicks as embeds, batched to stay inside Discord's rate limits
// (about 5 requests per 2 s and 30 a minute per webhook).
import { linkPath } from '../shared/linkPath.ts';
import { PIXEL_VIA_LABELS } from '../shared/types.ts';
import type { LinkClickedEvent } from './payload.ts';

/** Embeds per message (Discord's maximum). */
const MAX_EMBEDS = 10;
/** Messages to one Discord endpoint are at least this far apart. */
export const DISCORD_INTERVAL_MS = 2000;

// Discord's field limits.
const TITLE_MAX = 256;
const FIELD_MAX = 1024;
/** A click's fields are clipped shorter, so one click with every field full fits in MESSAGE_MAX. */
const CLICK_FIELD_MAX = 512;
/** Discord rejects a message whose embeds hold more text than this in all. */
const MESSAGE_MAX = 6000;
/** Destination URLs can be 2048 long; clipped so a batch of clicks fits in MESSAGE_MAX. */
const FOOTER_URL_MAX = 200;

// Discord blurple (#5865F2) and amber (#F0B232) for flagged clicks.
const COLOR = 5_793_266;
const COLOR_FLAGGED = 15_774_258;

interface DiscordEmbed {
    title?: string;
    url?: string;
    description?: string;
    color?: number;
    timestamp?: string;
    fields?: { name: string; value: string; inline?: boolean }[];
    footer?: { text: string };
}

export interface DiscordMessage {
    embeds: DiscordEmbed[];
    /** Never ping anyone, whatever a title or referrer says. */
    allowed_mentions: { parse: [] };
}

/** U+1F1E6, the regional indicator for "A"; flags are two of these. */
const REGIONAL_INDICATOR_A = 127_462;

function flag(code: string | null): string {
    if (!code || !/^[A-Z]{2}$/.test(code)) return '';
    return `${String.fromCodePoint(...[...code].map(c => REGIONAL_INDICATOR_A + (c.codePointAt(0) ?? 65) - 65))} `;
}

function clip(text: string, max: number): string {
    if (max <= 0) return '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Text Discord shows literally: no markdown, links or mentions from visitor-controlled data. */
function plain(text: string): string {
    return text.replaceAll(/[\\*_~`|>[\]()#@<:-]/g, String.raw`\$&`);
}

function joined(parts: (string | null | undefined)[], separator = ' · '): string | null {
    const kept = parts.filter((p): p is string => Boolean(p));
    return kept.length > 0 ? kept.join(separator) : null;
}

/** One embed for one click. */
export function clickEmbed(event: LinkClickedEvent, dashOrigin: string): DiscordEmbed {
    const { link, click } = event.data;
    const fields: NonNullable<DiscordEmbed['fields']> = [];
    const field = (name: string, value: string | null, inline = true) => {
        if (value) fields.push({ name, value: clip(value, CLICK_FIELD_MAX), inline });
    };

    const place = joined([click.city, click.region, click.country], ', ');
    field('Location', place && `${flag(click.country)}${plain(place)}`);
    if (click.isp) field('ISP', plain(click.isp));
    const source = joined([click.source, click.referrerHost]);
    field('Source', source && plain(source));
    const device = joined([click.browser, joined([click.os, click.osVersion], ' '), click.device]);
    field('Device', device && plain(device));
    const utm = joined([
        click.utm.campaign && `campaign ${click.utm.campaign}`,
        click.utm.source && `source ${click.utm.source}`,
        click.utm.medium && `medium ${click.utm.medium}`
    ]);
    field('UTM', utm && plain(utm));
    if (click.qr) field('QR', 'Scanned');
    // A deleted pixel reads as a link, but its view still knows what recorded it.
    if (click.via || link.kind === 'pixel') {
        field('Recorded by', click.via ? PIXEL_VIA_LABELS[click.via] : 'Unknown');
    }
    const flags = joined([
        click.flags.bot && `Bot: ${click.flags.bot}`,
        click.flags.vpn && `VPN: ${click.flags.vpn}`,
        click.flags.datacenter ? 'Datacenter' : null,
        click.flags.scraper && `Scraper: ${click.flags.scraper}`,
        click.flags.abuseScore !== null && click.flags.abuseScore > 0
            ? `Abuse ${click.flags.abuseScore}`
            : null
    ]);
    field('Flags', flags && plain(flags), false);
    if (click.ip !== undefined) field('IP', click.ip && `\`${click.ip.replaceAll('`', '')}\``);
    if (click.userAgent !== undefined) {
        field('User agent', click.userAgent && plain(click.userAgent), false);
    }

    const site = link.kind === 'pixel';
    return {
        title: clip(
            site
                ? `View of ${plain(labelOf(link))}${click.page ? ` · ${plain(click.page)}` : ''}`
                : `Click on ${labelOf(link)}`,
            TITLE_MAX
        ),
        url: `${dashOrigin}${linkPath(link)}`,
        // A pixel's title is its label, already in the embed's title.
        ...(!site && link.title && { description: clip(plain(link.title), FIELD_MAX) }),
        color: flags ? COLOR_FLAGGED : COLOR,
        timestamp: click.ts,
        fields,
        ...(link.url && { footer: { text: `→ ${clip(link.url, FOOTER_URL_MAX)}` } })
    };
}

/** The short URL without its scheme, or a pixel's label. Not escaped. */
function labelOf(link: LinkClickedEvent['data']['link']): string {
    if (link.shortUrl !== null) return link.shortUrl.replace(/^https?:\/\//, '');
    return link.title ?? `pixel ${link.slug}`;
}

/** The embed text Discord counts toward MESSAGE_MAX. */
function textLength(embeds: DiscordEmbed[]): number {
    let n = 0;
    for (const e of embeds) {
        n += (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0);
        for (const f of e.fields ?? []) n += f.name.length + f.value.length;
    }
    return n;
}

/**
 * Counts clicks left out of a message, per link: a short link by its short URL, a pixel
 * by its id (unique, where two pixels can share a label).
 */
function summaryEmbed(rest: LinkClickedEvent[]): DiscordEmbed {
    const counts = new Map<string, number>();
    for (const e of rest) {
        const { link } = e.data;
        const short = link.shortUrl === null ? `pixel ${link.slug}` : labelOf(link);
        counts.set(short, (counts.get(short) ?? 0) + 1);
    }
    const lines = [...counts]
        .toSorted((a, b) => b[1] - a[1])
        .map(([short, n]) => `${plain(short)}: ${n}`);
    return {
        title: `+${rest.length} more ${rest.length === 1 ? 'click' : 'clicks'}`,
        description: clip(lines.join('\n'), FIELD_MAX * 4),
        color: COLOR,
        timestamp: rest.at(-1)?.data.click.ts
    };
}

/**
 * One message for a batch of clicks, oldest first. Past 10 clicks, the newest 9
 * get embeds and the rest are counted in a summary embed. Fewer get embeds when
 * that much text would go over Discord's limit for a message.
 */
export function clicksMessage(events: LinkClickedEvent[], dashOrigin: string): DiscordMessage {
    const embeds = events.slice(-MAX_EMBEDS).map(e => clickEmbed(e, dashOrigin));
    let shown = events.length <= MAX_EMBEDS ? events.length : MAX_EMBEDS - 1;
    for (;;) {
        const rest = events.slice(0, events.length - shown);
        const message: DiscordMessage = {
            embeds: [...(rest.length > 0 ? [summaryEmbed(rest)] : []), ...embeds.slice(-shown)],
            allowed_mentions: { parse: [] }
        };
        const over = textLength(message.embeds) - MESSAGE_MAX;
        if (over <= 0) return message;
        if (shown > 1) {
            shown--;
            continue;
        }
        // One click left and still too long: the summary's list of links gives way.
        const summary = message.embeds[0];
        if (rest.length > 0 && summary?.description) {
            summary.description = clip(summary.description, summary.description.length - over);
        }
        return message;
    }
}

export function testMessage(): DiscordMessage {
    return {
        embeds: [
            {
                title: 'Webhook connected ✅',
                description: 'Clicks on your short links will show up here.',
                color: COLOR
            }
        ],
        allowed_mentions: { parse: [] }
    };
}

/**
 * How long to wait before the next message, from Discord's response: the 429
 * `retry_after`, or the bucket reset when no requests remain. Null = no wait.
 */
export async function discordWaitMs(res: Response): Promise<number | null> {
    if (res.status === 429) {
        let seconds = Number(res.headers.get('retry-after'));
        try {
            const body = (await res.json()) as { retry_after?: unknown };
            if (typeof body.retry_after === 'number') seconds = body.retry_after;
        } catch {
            // No JSON body: use the header.
        }
        return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 5000;
    }
    if (res.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(res.headers.get('x-ratelimit-reset-after'));
        if (Number.isFinite(reset) && reset > 0) return Math.ceil(reset * 1000);
    }
    return null;
}
