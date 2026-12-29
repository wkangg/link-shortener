import type { Database } from 'bun:sqlite';

import { BadQueryError } from '../analytics/errors.ts';
import {
    compileTree,
    type Condition,
    likePattern,
    parseSearch,
    type Term
} from '../analytics/search.ts';
import { ABUSE_MIN_SCORE, hiddenByDefault } from '../analytics/stats.ts';
import { LocalClock } from '../analytics/timezone.ts';
import { LINK_SEARCH_DIALECT } from '../shared/search.ts';
import { randomSlug, ROOT_SLUG } from '../shared/slug.ts';
import type {
    Link,
    LinkKind,
    LinkListResponse,
    LinkSuggestion,
    LinkWebhookRef,
    LinkWithStats,
    RedirectType,
    TrackMode
} from '../shared/types.ts';
import { endpointGetsLink } from '../webhooks/outbox.ts';
import type { CreateLinkInput, UpdateLinkInput } from './schemas.ts';

interface LinkRow {
    id: number;
    kind: LinkKind;
    slug: string;
    url: string;
    title: string | null;
    redirect_type: number;
    expires_at: number | null;
    archived: number;
    track_device: number;
    track_mode: TrackMode;
    blank_page: number;
    email_image: number;
    created_at: number;
    updated_at: number;
}

export class SlugTakenError extends Error {
    constructor(slug: string) {
        super(
            slug === ROOT_SLUG
                ? 'There is already a root link. Edit or delete that one instead.'
                : `The slug "${slug}" is already taken`
        );
        this.name = 'SlugTakenError';
    }
}

export class LinkOrderChangedError extends Error {}

export interface ListOptions {
    q?: string;
    tag?: string;
    sort?: 'created' | 'clicks';
    archived?: boolean;
    /** Only short links, or only sites; both when absent. */
    kind?: LinkKind;
    limit?: number;
    offset?: number;
    /** Minutes to add to UTC for local days (sparklines). */
    tz?: number;
    /** IANA time zone for local days; follows daylight saving, unlike `tz`. */
    zone?: string;
}

const DAY = 86_400_000;
const SPARK_DAYS = 7;
/** A site's slug is in its script's path, which has no room for the root link's empty one. */
const SITE_ROOT = 'A pixel needs an id; it can’t be the root link';
const PIXEL_LABEL = 'Give the pixel a label';
const PIXEL_NO_URL = 'A pixel has a label, not an address';
const LINK_URL = 'A short link needs a destination';
const LINK_NO_IMAGE = 'Only a pixel has an email image';

/** Anything holding cached slugs (the redirect cache). */
interface SlugInvalidator {
    invalidate(slug: string): void;
}

export class LinkRepo {
    readonly #db: Database;
    readonly #cache: SlugInvalidator;
    readonly #now: () => number;
    /** Leaves out the clicks analytics hides by default, so the counts match. */
    readonly #shown: Condition;

    constructor(
        db: Database,
        cache: SlugInvalidator,
        now: () => number = Date.now,
        abuseMinScore = ABUSE_MIN_SCORE
    ) {
        this.#db = db;
        this.#cache = cache;
        this.#now = now;
        const hidden = Object.values(hiddenByDefault(abuseMinScore));
        this.#shown = {
            sql: hidden.map(h => h.sql).join(' AND '),
            params: hidden.flatMap(h => h.params)
        };
    }

    get(id: number): Link | null {
        const row = this.#db.query<LinkRow, [number]>('SELECT * FROM links WHERE id = ?').get(id);
        return row ? toLink(row, this.#tagsFor([row.id]).get(row.id) ?? []) : null;
    }

    getBySlug(slug: string): Link | null {
        const row = this.#db
            .query<LinkRow, [string]>('SELECT * FROM links WHERE slug = ? COLLATE NOCASE')
            .get(slug);
        return row ? toLink(row, this.#tagsFor([row.id]).get(row.id) ?? []) : null;
    }

    get #clickCount() {
        return `(SELECT COUNT(*) FROM clicks c WHERE c.link_id = l.id AND ${this.#shown.sql})`;
    }

    #listQuery(opts: ListOptions, clicks = 'clicks') {
        const where: string[] = ['l.archived = ?'];
        const params: (string | number)[] = [opts.archived ? 1 : 0];
        if (opts.q) {
            const search = compileLinkSearch(opts.q);
            where.push(...search.where);
            params.push(...search.params);
        }
        if (opts.kind) {
            where.push('l.kind = ?');
            params.push(opts.kind);
        }
        if (opts.tag) {
            where.push('EXISTS (SELECT 1 FROM link_tags t WHERE t.link_id = l.id AND t.tag = ?)');
            params.push(opts.tag);
        }
        const whereSql = where.join(' AND ');
        const order = opts.sort === 'clicks' ? `${clicks} DESC, l.id DESC` : 'l.id DESC';
        const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
        const offset = Math.max(opts.offset ?? 0, 0);
        return { whereSql, params, order, limit, offset };
    }

    suggestions(opts: ListOptions): { links: LinkSuggestion[] } {
        const { whereSql, params, order, limit, offset } = this.#listQuery(opts, this.#clickCount);
        // Only an explicit click sort needs analytics. Autocomplete uses newest first.
        if (opts.sort === 'clicks') params.push(...this.#shown.params);
        const links = this.#db
            .query<LinkSuggestion, (string | number)[]>(
                `SELECT l.id, l.slug, l.title, l.url FROM links l
                 WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?`
            )
            .all(...params, limit, offset);
        return { links };
    }

    list(opts: ListOptions = {}, orderToken?: string): LinkListResponse {
        return this.#db.transaction(() => this.#readList(opts, orderToken))();
    }

    #readList(opts: ListOptions, orderToken?: string): LinkListResponse {
        const { whereSql, params, order, limit, offset } = this.#listQuery(opts);
        const shown = this.#shown;
        const sortByClicks = opts.sort === 'clicks';
        const rank = sortByClicks ? `, ${this.#clickCount} AS clicks` : '';
        const rankParams = sortByClicks ? shown.params : [];
        const identity = 'json_array(l.id, l.created_at, l.updated_at, l.slug)';

        let fingerprint = 0n;
        if (orderToken !== undefined && offset > 0) {
            if (!/^\d{1,20}$/.test(orderToken)) throw new LinkOrderChangedError();
            // Fold identities in order, holding only one row and the running hash.
            const prefix = this.#db.query<{ identity: string }, (string | number)[]>(
                `SELECT ${identity} AS identity FROM links l
                 WHERE ${whereSql} ORDER BY ${sortByClicks ? `${this.#clickCount} DESC, l.id DESC` : order}
                 LIMIT ?`
            );
            for (const row of prefix.iterate(...params, ...rankParams, offset)) {
                fingerprint = Bun.hash(row.identity, fingerprint);
            }
            if (fingerprint.toString() !== orderToken) throw new LinkOrderChangedError();
        }

        const rows = this.#db
            .query<
                LinkRow & { clicks: number; visitors: number; identity: string },
                (string | number)[]
            >(
                `WITH page AS MATERIALIZED (
                    SELECT l.*${rank} FROM links l
                    WHERE ${whereSql} ORDER BY ${order} LIMIT ? OFFSET ?
                 )
                 SELECT l.*,
                    ${sortByClicks ? '' : `${this.#clickCount} AS clicks,`}
                    (SELECT COUNT(DISTINCT c.visitor_hash) FROM clicks c
                     WHERE c.link_id = l.id AND ${shown.sql}) AS visitors,
                    ${identity} AS identity
                 FROM page l ORDER BY ${order}`
            )
            .all(
                ...rankParams,
                ...params,
                limit,
                offset,
                ...(sortByClicks ? [] : shown.params),
                ...shown.params
            );
        const total =
            this.#db
                .query<{ n: number }, (string | number)[]>(
                    `SELECT COUNT(*) AS n FROM links l WHERE ${whereSql}`
                )
                .get(...params)?.n ?? 0;

        const ids = rows.map(r => r.id);
        const tags = this.#tagsFor(ids);
        const sparks = this.#sparklines(ids, opts);
        const webhooks = this.#webhooksFor(ids);
        const links: LinkWithStats[] = rows.map(row => ({
            ...toLink(row, tags.get(row.id) ?? []),
            clicks: row.clicks,
            visitors: row.visitors,
            spark: sparks.get(row.id) ?? Array.from({ length: SPARK_DAYS }, () => 0),
            webhooks: webhooks.get(row.id) ?? []
        }));
        if (orderToken === undefined) return { links, total };
        for (const row of rows) fingerprint = Bun.hash(row.identity, fingerprint);
        return { links, total, orderToken: fingerprint.toString() };
    }

    /** Tags and how many links have each, most used first: of one kind, and archived or not, when given. */
    allTags(opts: Pick<ListOptions, 'kind' | 'archived'> = {}): { tag: string; count: number }[] {
        const archived = opts.archived === undefined ? null : Number(opts.archived);
        return this.#db
            .query<{ tag: string; count: number }, [string | null, number | null]>(
                `SELECT t.tag, COUNT(*) AS count FROM link_tags t JOIN links l ON l.id = t.link_id
                 WHERE (?1 IS NULL OR l.kind = ?1) AND (?2 IS NULL OR l.archived = ?2)
                 GROUP BY t.tag ORDER BY count DESC, t.tag`
            )
            .all(opts.kind ?? null, archived);
    }

    create(input: CreateLinkInput): Link {
        const now = this.#now();
        const insert = this.#db.query<{ id: number }, (string | number | null)[]>(
            `INSERT INTO links (kind, slug, url, title, redirect_type, expires_at, track_device, track_mode, blank_page, email_image, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
        );
        const custom = input.slug ?? null;
        if (input.kind === 'pixel') {
            if (custom === ROOT_SLUG) throw new BadQueryError(SITE_ROOT);
            if (!input.title?.trim()) throw new BadQueryError(PIXEL_LABEL);
            if (input.url) throw new BadQueryError(PIXEL_NO_URL);
        } else {
            if (!input.url?.trim()) throw new BadQueryError(LINK_URL);
            if (input.emailImage) throw new BadQueryError(LINK_NO_IMAGE);
        }

        for (let attempt = 0; attempt < 8; attempt++) {
            const slug = custom ?? randomSlug();
            try {
                const id = this.#db.transaction(() => {
                    const row = insert.get(
                        input.kind ?? 'link',
                        slug,
                        input.url ?? '',
                        input.title ?? null,
                        input.redirectType ?? 302,
                        input.expiresAt ?? null,
                        input.trackDevice ? 1 : 0,
                        input.trackMode ?? 'speed',
                        input.blankPage ? 1 : 0,
                        input.emailImage ? 1 : 0,
                        now,
                        now
                    );
                    if (!row) throw new Error('Insert returned no row');
                    this.#setTags(row.id, input.tags ?? []);
                    return row.id;
                })();
                this.#cache.invalidate(slug);
                const link = this.get(id);
                if (!link) throw new Error('Created link vanished');
                return link;
            } catch (error) {
                if (!isUniqueViolation(error)) throw error;
                if (custom !== null) throw new SlugTakenError(custom);
            }
        }
        throw new Error('Could not find a free random slug');
    }

    update(id: number, patch: UpdateLinkInput): Link | null {
        const existing = this.get(id);
        if (!existing) return null;
        if (existing.kind === 'pixel' && patch.slug === ROOT_SLUG) {
            throw new BadQueryError(SITE_ROOT);
        }
        if (existing.kind === 'pixel') {
            // A pixel is named by its label and has no address.
            if (patch.title !== undefined && !patch.title?.trim()) {
                throw new BadQueryError(PIXEL_LABEL);
            }
            if (patch.url) throw new BadQueryError(PIXEL_NO_URL);
        } else {
            if (patch.url !== undefined && !patch.url.trim()) throw new BadQueryError(LINK_URL);
            if (patch.emailImage) throw new BadQueryError(LINK_NO_IMAGE);
        }

        const sets: string[] = [];
        const params: (string | number | null)[] = [];
        const column = (name: string, value: string | number | null) => {
            sets.push(`${name} = ?`);
            params.push(value);
        };
        if (patch.url !== undefined) column('url', patch.url);
        if (patch.slug !== undefined) column('slug', patch.slug);
        if (patch.title !== undefined) column('title', patch.title);
        if (patch.redirectType !== undefined) column('redirect_type', patch.redirectType);
        if (patch.expiresAt !== undefined) column('expires_at', patch.expiresAt);
        if (patch.archived !== undefined) column('archived', patch.archived ? 1 : 0);
        if (patch.trackDevice !== undefined) column('track_device', patch.trackDevice ? 1 : 0);
        if (patch.trackMode !== undefined) column('track_mode', patch.trackMode);
        if (patch.blankPage !== undefined) column('blank_page', patch.blankPage ? 1 : 0);
        if (patch.emailImage !== undefined) column('email_image', patch.emailImage ? 1 : 0);
        column('updated_at', this.#now());

        try {
            this.#db.transaction(() => {
                this.#db
                    .query(`UPDATE links SET ${sets.join(', ')} WHERE id = ?`)
                    .run(...params, id);
                if (patch.tags !== undefined) this.#setTags(id, patch.tags);
            })();
        } catch (error) {
            if (isUniqueViolation(error) && patch.slug !== undefined) {
                throw new SlugTakenError(patch.slug);
            }
            throw error;
        }

        this.#cache.invalidate(existing.slug);
        if (patch.slug !== undefined) this.#cache.invalidate(patch.slug);
        return this.get(id);
    }

    /** Deletes the link and all of its clicks. */
    delete(id: number): boolean {
        // A missing link can return without waiting for another writer.
        if (!this.#db.query('SELECT 1 FROM links WHERE id = ?').get(id)) return false;

        // Acquire the write lock before checking for clicks to avoid upgrading a read transaction.
        const slug = this.#db
            .transaction(() => {
                const link = this.#db
                    .query<{ slug: string; has_clicks: number }, [number]>(
                        `SELECT slug, EXISTS (SELECT 1 FROM clicks WHERE link_id = links.id) AS has_clicks
                         FROM links WHERE id = ?`
                    )
                    .get(id);
                if (!link) return null;

                if (link.has_clicks) {
                    // Click ids can be reused once deleted, so events must stop pointing at them.
                    // The same goes for the ids of site events.
                    this.#db
                        .query(
                            `UPDATE webhook_events SET click_id = NULL, site_event_id = NULL,
                                status = CASE status WHEN 'pending' THEN 'skipped' ELSE status END,
                                last_error = CASE status WHEN 'pending' THEN 'Link was deleted' ELSE last_error END,
                                finished_at = CASE status WHEN 'pending' THEN ? ELSE finished_at END
                             WHERE click_id IN (SELECT id FROM clicks WHERE link_id = ?)`
                        )
                        .run(this.#now(), id);
                    this.#db
                        .query(
                            'DELETE FROM events WHERE click_id IN (SELECT id FROM clicks WHERE link_id = ?)'
                        )
                        .run(id);
                    this.#db.query('DELETE FROM clicks WHERE link_id = ?').run(id);
                }
                this.#db.query('DELETE FROM links WHERE id = ?').run(id);
                return link.slug;
            })
            .immediate();
        if (slug === null) return false;
        this.#cache.invalidate(slug);
        return true;
    }

    #setTags(id: number, tags: string[]): void {
        this.#db.query('DELETE FROM link_tags WHERE link_id = ?').run(id);
        const insert = this.#db.query('INSERT INTO link_tags (link_id, tag) VALUES (?, ?)');
        for (const tag of tags) insert.run(id, tag);
    }

    #tagsFor(ids: number[]): Map<number, string[]> {
        const out = new Map<number, string[]>();
        if (ids.length === 0) return out;
        const rows = this.#db
            .query<{ link_id: number; tag: string }, number[]>(
                `SELECT link_id, tag FROM link_tags WHERE link_id IN (${placeholders(ids)}) ORDER BY tag`
            )
            .all(...ids);
        for (const row of rows) {
            const list = out.get(row.link_id);
            if (list) list.push(row.tag);
            else out.set(row.link_id, [row.tag]);
        }
        return out;
    }

    /** The webhooks that send something for each link: for every link, chosen for it, or by tag. */
    #webhooksFor(ids: number[]): Map<number, LinkWebhookRef[]> {
        const out = new Map<number, LinkWebhookRef[]>();
        if (ids.length === 0) return out;
        const rows = this.#db
            .query<
                {
                    link_id: number;
                    id: number;
                    kind: string;
                    url: string;
                    description: string | null;
                    enabled: number;
                    all_links: number;
                },
                number[]
            >(
                `SELECT l.id AS link_id, e.id, e.kind, e.url, e.description, e.enabled, e.all_links
                 FROM links l JOIN webhook_endpoints e ON ${SENDS_FOR_LINK}
                 WHERE l.id IN (${placeholders(ids)})
                 ORDER BY l.id, e.id`
            )
            .all(...ids);
        for (const row of rows) {
            const ref: LinkWebhookRef = {
                id: row.id,
                name:
                    row.description ??
                    (row.kind === 'discord' ? 'Discord' : (URL.parse(row.url)?.host ?? row.url)),
                enabled: row.enabled === 1,
                allLinks: row.all_links === 1
            };
            const list = out.get(row.link_id);
            if (list) list.push(ref);
            else out.set(row.link_id, [ref]);
        }
        return out;
    }

    #sparklines(ids: number[], zone: { tz?: number; zone?: string }): Map<number, number[]> {
        const out = new Map<number, number[]>();
        if (ids.length === 0) return out;
        const now = this.#now();
        const clock = new LocalClock(zone, now - (SPARK_DAYS + 1) * DAY, now + 1);
        const today = Math.floor(clock.local(now) / DAY);
        const firstDay = today - SPARK_DAYS + 1;
        const local = clock.sql('c.ts');
        const rows = this.#db
            .query<{ link_id: number; d: number; n: number }, (string | number)[]>(
                `SELECT c.link_id, ${local.sql} / ${DAY} AS d, COUNT(*) AS n FROM clicks c
                 WHERE c.link_id IN (${placeholders(ids)}) AND c.ts >= ? AND ${this.#shown.sql}
                 GROUP BY c.link_id, d`
            )
            .all(...local.params, ...ids, clock.utc(firstDay * DAY), ...this.#shown.params);
        for (const row of rows) {
            let spark = out.get(row.link_id);
            if (!spark) {
                spark = Array.from({ length: SPARK_DAYS }, () => 0);
                out.set(row.link_id, spark);
            }
            const index = row.d - firstDay;
            if (index >= 0 && index < SPARK_DAYS) spark[index] = row.n;
        }
        return out;
    }
}

/**
 * Whether webhook `e` sends anything for link `l`: it's for every link, chosen for it, or by
 * tag. One that sends only site events has nothing to send for a short link.
 */
const SENDS_FOR_LINK = `(e.clicks = 1 OR l.kind = 'pixel') AND ${endpointGetsLink('l.id')}`;
const LINK_WEBHOOKS = `SELECT 1 FROM webhook_endpoints e WHERE ${SENDS_FOR_LINK}`;

const LIKE = String.raw`LIKE ? ESCAPE '\'`;

/** Link columns a field searches; `title` may be NULL. */
const LINK_COLUMNS: Record<string, string> = {
    slug: 'l.slug',
    destination: 'l.url',
    title: "COALESCE(l.title, '')"
};

/**
 * The links search: words match the slug, destination or title;
 * `slug:` (or `id:`), `destination:` (or `url:`), `title:` (or `label:`) and `tag:` match one of them
 * (`:=` for the whole value); `has:webhook`, `has:tag`, `has:tracking`, `has:image` and
 * `webhook:<name>` filter. Terms are AND-ed, except the same field twice
 * (`tag:a tag:b`) is either; a leading `-` negates one; "quoted phrases" stay
 * together; `||`, `&&` and brackets combine them as in the click search.
 */
function compileLinkSearch(q: string): { where: string[]; params: (string | number)[] } {
    const tree = parseSearch(q, LINK_SEARCH_DIALECT);
    if (!tree) return { where: [], params: [] };
    const { sql, params } = compileTree(tree, linkTermCondition);
    return { where: [sql], params };
}

function linkTermCondition(term: Term): Condition {
    const value = term.value.replace(/^=/, '');
    const params: string[] = [];
    let sql: string;
    const field = term.field && (LINK_SEARCH_DIALECT.aliases[term.field] ?? term.field);
    switch (field ?? '') {
        case 'has':
            if (/^webhooks?$/i.test(value)) sql = `EXISTS (${LINK_WEBHOOKS})`;
            else if (/^tags?$/i.test(value)) {
                sql = 'EXISTS (SELECT 1 FROM link_tags t WHERE t.link_id = l.id)';
            } else if (value.toLowerCase() === 'tracking') sql = 'l.track_device = 1';
            // A pixel whose email image records opens.
            else if (value.toLowerCase() === 'image') sql = 'l.email_image = 1';
            else {
                throw new BadQueryError(
                    `Unknown has:${value}. Try has:webhook, has:tag, has:tracking or has:image.`
                );
            }
            break;
        case 'tag': {
            // Tags are stored lowercase, without the #.
            const tag = value.replace(/^#/, '').toLowerCase();
            const exact = term.value.startsWith('=');
            sql = `EXISTS (SELECT 1 FROM link_tags t WHERE t.link_id = l.id AND t.tag ${
                exact ? '= ?' : LIKE
            })`;
            params.push(exact ? tag : likePattern(tag));
            break;
        }
        case 'webhook': {
            // The name the dashboard shows: the description, "Discord", or the URL.
            sql = `EXISTS (${LINK_WEBHOOKS} AND (e.description ${LIKE}
                OR (e.kind = 'discord' AND 'Discord' ${LIKE})
                OR (e.kind = 'standard' AND e.url ${LIKE})))`;
            const pattern = likePattern(value);
            params.push(pattern, pattern, pattern);
            break;
        }
        case 'slug':
        case 'destination':
        case 'title': {
            const column = LINK_COLUMNS[field ?? ''] ?? 'l.slug';
            const exact = term.value.startsWith('=');
            sql = exact
                ? `${column} = ?${column === 'l.url' ? '' : ' COLLATE NOCASE'}`
                : `${column} ${LIKE}`;
            params.push(exact ? value : likePattern(value));
            break;
        }
        default: {
            // Plain words, and anything that isn't one of the fields above.
            const text = term.field ? `${term.field}:${term.value}` : value;
            sql = `(l.slug ${LIKE} OR l.url ${LIKE} OR l.title ${LIKE})`;
            const pattern = likePattern(text);
            params.push(pattern, pattern, pattern);
        }
    }
    return { sql, params };
}

function toLink(row: LinkRow, tags: string[]): Link {
    return {
        id: row.id,
        kind: row.kind,
        slug: row.slug,
        url: row.url,
        title: row.title,
        redirectType: row.redirect_type as RedirectType,
        expiresAt: row.expires_at,
        archived: row.archived === 1,
        trackDevice: row.track_device === 1,
        trackMode: row.track_mode,
        blankPage: row.blank_page === 1,
        emailImage: row.email_image === 1,
        tags,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function placeholders(values: unknown[]): string {
    return values.map(() => '?').join(', ');
}

function isUniqueViolation(error: unknown): boolean {
    return error instanceof Error && /UNIQUE constraint failed: links\.slug/.test(error.message);
}
