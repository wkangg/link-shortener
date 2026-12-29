import { useEffect, useRef, useState } from 'react';

import { linkPath } from '../../../shared/linkPath.ts';
import {
    LINK_SEARCH_DIALECT,
    LINK_SEARCH_FIELDS,
    LINK_SEARCH_HAS,
    PIXEL_SEARCH_FIELDS,
    PIXEL_SEARCH_HAS
} from '../../../shared/search.ts';
import type { LinkKind, LinkListResponse, LinkWithStats } from '../../../shared/types.ts';
import { api, ApiRequestError, localTime } from '../api.ts';
import { BusyButton } from '../components/BusyButton.tsx';
import { CreateBar } from '../components/CreateBar.tsx';
import { LinkActions } from '../components/LinkActions.tsx';
import { SearchBox, type SearchSyntax } from '../components/SearchBox.tsx';
import { Sparkline } from '../components/Sparkline.tsx';
import { useCopy } from '../components/Toast.tsx';
import { KIND_LABELS } from '../components/WebhookEditor.tsx';
import { useConfig } from '../config.tsx';
import { formatCount, formatDate, hostOf, isExpired } from '../format.ts';
import { linkClick, navigate, useLocation } from '../router.ts';
import { useApi } from '../useApi.ts';

const PAGE = 50;
const MAX_BATCH = 500;

async function loadLinks(
    filters: URLSearchParams,
    depth: number,
    signal: AbortSignal
): Promise<LinkListResponse> {
    const params = new URLSearchParams(filters);
    const sortByClicks = params.get('sort') === 'clicks';
    for (let attempt = 0; ; attempt++) {
        const links: LinkWithStats[] = [];
        let total: number;
        let orderToken = '';
        try {
            do {
                params.set('limit', String(Math.min(depth - links.length, MAX_BATCH)));
                params.set('offset', String(links.length));
                params.set('orderToken', orderToken);
                const page = await api.links(params, signal);
                if (page.orderToken === undefined) {
                    if (links.length > 0) {
                        throw new ApiRequestError(409, {
                            error: 'The link list changed. Try again.'
                        });
                    }
                    if (page.links.length < Math.min(depth, page.total)) {
                        throw new Error(
                            'This dashboard version can show up to 500 links. Reload the page to continue.'
                        );
                    }
                    return page;
                }
                const previous = links.at(-1);
                const next = page.links[0];
                // Counts can change between batches without changing the server's link order.
                if (
                    sortByClicks &&
                    previous &&
                    next &&
                    (previous.clicks < next.clicks ||
                        (previous.clicks === next.clicks && previous.id < next.id))
                ) {
                    throw new ApiRequestError(409, { error: 'The link order changed. Try again.' });
                }
                links.push(...page.links);
                total = page.total;
                orderToken = page.orderToken;
                if (page.links.length === 0) break;
            } while (links.length < Math.min(depth, total));
            return { links, total };
        } catch (error) {
            if (attempt >= 2 || !(error instanceof ApiRequestError) || error.status !== 409) {
                throw error;
            }
        }
    }
}

/** Short links, or with `kind="pixel"`, the pixels (a script tag and an email image). */
export function LinksPage({ kind = 'link' }: { kind?: LinkKind }) {
    const site = kind === 'pixel';
    const { shortOrigin } = useConfig();
    const { search } = useLocation();
    const [q, setQ] = useState('');
    const [tag, setTag] = useState<string | null>(null);
    const [sort, setSort] = useState<'created' | 'clicks'>('created');
    const [archived, setArchived] = useState(false);
    const [limit, setLimit] = useState(PAGE);
    const [version, setVersion] = useState(0);
    const refresh = () => setVersion(v => v + 1);
    // Re-render each minute so links that expire while the page is open get marked.
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 60_000);
        return () => clearInterval(id);
    }, []);

    // The bookmarklet opens /links?new=<url>.
    const initialUrl = site ? '' : (search.get('new') ?? '');

    const params = new URLSearchParams({ kind, sort, ...localTime() });
    if (q.trim()) params.set('q', q.trim());
    if (tag) params.set('tag', tag);
    if (archived) params.set('archived', '1');
    // Kept only in the state the page opens in, so returning never shows other filters' rows.
    const atDefaults = !q.trim() && !tag && sort === 'created' && !archived && limit === PAGE;
    const { data, error, loading } = useApi(
        `${version}|${limit}|${params}`,
        signal => loadLinks(params, limit, signal),
        atDefaults ? `${kind}s` : undefined
    );
    const tags = useApi(
        `tags|${version}|${archived}`,
        () => api.tags(kind, archived),
        archived ? undefined : `${kind}-tags`
    );

    // The tag filtered by stays listed once nothing has it any more, so it can be turned off.
    const shownTags = [...(tags.data ?? [])];
    if (tag !== null && !shownTags.some(t => t.tag === tag)) shownTags.push({ tag, count: 0 });

    // Where the focus goes if a refresh removes what had it: "Show more" makes way for the
    // first link it added, and a link that's deleted or filtered out for the one after it.
    const list = useRef<HTMLUListElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);
    const focusRow = useRef<number | null>(null);
    useEffect(() => {
        if (loading || tags.loading || focusRow.current === null) return;
        const rows = list.current?.querySelectorAll<HTMLElement>('.row-link') ?? [];
        const row = rows[Math.min(focusRow.current, rows.length - 1)];
        focusRow.current = null;
        if (document.activeElement === document.body) (row ?? heading.current)?.focus();
    }, [loading, tags.loading]);

    return (
        <main className="page">
            <h1 className="visually-hidden" ref={heading} tabIndex={-1}>
                {site ? 'Pixels' : 'Links'}
            </h1>
            <CreateBar
                kind={kind}
                shortOrigin={shortOrigin}
                initialUrl={initialUrl}
                onCreated={() => {
                    // Unless another page was opened meanwhile.
                    if (initialUrl && location.pathname === '/links') navigate('/links', true);
                    refresh();
                }}
            />

            <div className="list-controls">
                <div className="field-inline grow">
                    <SearchBox
                        // A new box, so the other list's suggestions aren't kept while loading.
                        key={String(archived)}
                        value={q}
                        onChange={setQ}
                        onCommit={setQ}
                        syntax={{
                            ...(site ? PIXEL_SYNTAX : LINK_SYNTAX),
                            loadValues: loadValues(kind, archived),
                            key: `${kind}s|${archived}`
                        }}
                    />
                </div>
                <label className="field-inline">
                    <span className="visually-hidden">Sort</span>
                    <select
                        value={sort}
                        onChange={e => setSort(e.target.value as 'created' | 'clicks')}
                    >
                        <option value="created">Newest first</option>
                        <option value="clicks">{site ? 'Most viewed' : 'Most clicked'}</option>
                    </select>
                </label>
                <label className="checkbox">
                    <input
                        type="checkbox"
                        checked={archived}
                        onChange={e => setArchived(e.target.checked)}
                    />
                    Archived
                </label>
            </div>

            {shownTags.length > 0 && (
                <ul className="chips tag-filter" aria-label="Filter by tag">
                    {shownTags.map(t => (
                        <li key={t.tag}>
                            <button
                                type="button"
                                className="chip"
                                aria-pressed={tag === t.tag}
                                onClick={e => {
                                    // One that no link has any more goes away once it's off.
                                    if (tag === t.tag && document.activeElement === e.currentTarget)
                                        focusRow.current = 0;
                                    setTag(current => (current === t.tag ? null : t.tag));
                                }}
                            >
                                {t.tag} <span className="muted">{t.count}</span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}

            {error && (
                <p className="error">
                    Couldn’t load {site ? 'pixels' : 'links'}: {error.message}{' '}
                    <button
                        type="button"
                        className="button"
                        onClick={() => {
                            // Retry goes away while it loads.
                            focusRow.current = 0;
                            refresh();
                        }}
                    >
                        Retry
                    </button>
                </p>
            )}
            {data?.links.length === 0 && !loading && (
                <p className="empty">
                    {q || tag || archived
                        ? `No ${site ? 'pixels' : 'links'} match.`
                        : site
                          ? 'No pixels yet. Add one above, then paste its script tag into your pages or its image into emails.'
                          : 'No links yet. Paste one above to make your first.'}
                </p>
            )}

            <ul className="link-list" ref={list}>
                {data?.links.map((link, i) => (
                    <LinkRow
                        key={link.id}
                        link={link}
                        host={hostOf(shortOrigin)}
                        now={now}
                        onTag={setTag}
                        onChanged={() => {
                            focusRow.current = i;
                            refresh();
                        }}
                    />
                ))}
            </ul>

            {data && data.total > data.links.length && (
                <BusyButton
                    className="button load-more"
                    disabled={loading}
                    onClick={() => {
                        focusRow.current = data.links.length;
                        setLimit(l => l + PAGE);
                    }}
                >
                    Show more ({data.total - data.links.length} left)
                </BusyButton>
            )}
        </main>
    );
}

const LINK_VALUE_FIELDS = new Set([
    'slug',
    'id',
    'destination',
    'url',
    'title',
    'label',
    'tag',
    'webhook'
]);

/** Slugs, destinations or titles of links (or pixels) matching what's typed, each with a reminder of the link. */
async function linkValues(kind: LinkKind, archived: boolean, typedField: string, text: string) {
    const field = LINK_SEARCH_DIALECT.aliases[typedField] ?? typedField;
    const params = new URLSearchParams({ limit: '20', kind });
    if (archived) params.set('archived', '1');
    // Search that field only, so the suggestions contain what's typed.
    if (text) params.set('q', `${typedField}:${text.includes(' ') ? `"${text}"` : text}`);
    const { links } = await api.linkSuggestions(params);
    const values = new Map<string, string>();
    for (const link of links) {
        const value = field === 'slug' ? link.slug : field === 'title' ? link.title : link.url;
        if (!value || values.has(value)) continue;
        values.set(value, field === 'slug' ? (link.title ?? link.url) : `/${link.slug}`);
    }
    return [...values].map(([value, hint]) => ({ value, hint }));
}

/** Suggested values for a field of the links (or pixels) search. */
function loadValues(kind: LinkKind, archived: boolean): SearchSyntax['loadValues'] {
    return async (field, text) => {
        const typed = text.toLowerCase();
        if (field === 'tag') {
            const tags = await api.tags(kind, archived);
            return tags
                .filter(t => t.tag.includes(typed.replace(/^#/, '')))
                .map(t => ({
                    value: t.tag,
                    hint: `${t.count} ${t.count === 1 ? 'link' : 'links'}`
                }));
        }
        if (field !== 'webhook') return linkValues(kind, archived, field, text);
        // Webhook names, as the rows and the search know them.
        const endpoints = await api.webhooks();
        const names = new Set<string>();
        return endpoints
            .toSorted((a, b) => Number(b.enabled) - Number(a.enabled))
            .map(e => {
                const host = URL.parse(e.url)?.host;
                // The search reads the URL as entered, where "bücher.example" isn't "xn--…".
                const found = host && e.url.toLowerCase().includes(host) ? host : e.url;
                return {
                    value: e.description ?? (e.kind === 'discord' ? 'Discord' : found),
                    hint: [
                        KIND_LABELS[e.kind],
                        e.allLinks ? 'every link' : null,
                        e.enabled ? null : 'off'
                    ]
                        .filter(Boolean)
                        .join(', ')
                };
            })
            .filter(v => {
                // Webhooks with the same name are the same search.
                if (names.has(v.value)) return false;
                names.add(v.value);
                return v.value.toLowerCase().includes(typed);
            });
    };
}

/** The links search: slug, destination and title, plus webhook and tracking filters. */
const LINK_SYNTAX: Omit<SearchSyntax, 'loadValues' | 'key'> = {
    label: 'Search links',
    placeholder: 'Search links: slug, destination, title, tag:, webhook:, has:tracking, …',
    fields: LINK_SEARCH_FIELDS,
    flags: [],
    has: LINK_SEARCH_HAS,
    dialect: LINK_SEARCH_DIALECT,
    hasValues: field => LINK_VALUE_FIELDS.has(field)
};

/** The Pixels page's search: the links search, worded for pixels and their email image. */
const PIXEL_SYNTAX: typeof LINK_SYNTAX = {
    ...LINK_SYNTAX,
    label: 'Search pixels',
    placeholder: 'Search pixels: id, label, tag:, webhook:, has:image, …',
    fields: PIXEL_SEARCH_FIELDS,
    has: PIXEL_SEARCH_HAS
};

/** "→ #clicks", "→ 2 webhooks" or "→ webhook off", naming them all on hover. */
function WebhookMarker({ webhooks }: { webhooks: LinkWithStats['webhooks'] }) {
    if (webhooks.length === 0) return null;
    const on = webhooks.filter(w => w.enabled);
    const title = `Sends to: ${webhooks
        .map(w => {
            const notes = [w.allLinks ? 'every link' : null, w.enabled ? null : 'off'].filter(
                Boolean
            );
            return notes.length > 0 ? `${w.name} (${notes.join(', ')})` : w.name;
        })
        .join(', ')}`;
    const text =
        on.length === 0
            ? webhooks.length === 1
                ? 'webhook off'
                : 'webhooks off'
            : on.length === 1
              ? (on[0]?.name ?? 'webhook')
              : `${on.length} webhooks`;
    return (
        <span className={on.length > 0 ? 'webhook-marker' : 'webhook-marker off'} title={title}>
            → {text}
        </span>
    );
}

function LinkRow({
    link,
    host,
    now,
    onTag,
    onChanged
}: {
    link: LinkWithStats;
    host: string;
    now: number;
    onTag: (tag: string) => void;
    onChanged: () => void;
}) {
    const { shortOrigin } = useConfig();
    const copy = useCopy();
    const expired = isExpired(link.expiresAt, now);
    const site = link.kind === 'pixel';
    return (
        <li className="link-row">
            {/* Covers the whole row; the buttons inside sit above it. */}
            <a
                className="row-link"
                href={linkPath(link)}
                onClick={linkClick}
                aria-label={site ? `Pixel ${link.slug} details` : `${host}/${link.slug} details`}
            />
            <div className="link-main">
                {site ? (
                    <button
                        type="button"
                        className="slug"
                        title="Copy pixel id"
                        onClick={() => void copy(link.slug, `Copied ${link.slug}`)}
                    >
                        {link.slug}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="slug"
                        title="Copy short link"
                        onClick={() =>
                            void copy(`${shortOrigin}/${link.slug}`, `Copied ${host}/${link.slug}`)
                        }
                    >
                        <span className="slug-host">{host}/</span>
                        {link.slug}
                    </button>
                )}
                {link.url ? (
                    <button
                        type="button"
                        className="destination"
                        title={`Copy ${link.url}`}
                        onClick={() =>
                            void copy(link.url, site ? 'Copied address' : 'Copied destination')
                        }
                    >
                        {link.title && <strong>{link.title} </strong>}
                        {link.url}
                    </button>
                ) : (
                    link.title && (
                        <p className="destination">
                            <strong>{link.title}</strong>
                        </p>
                    )
                )}
                <p className="link-meta">
                    <span>{formatDate(link.createdAt)}</span>
                    {link.expiresAt !== null && (
                        <span className={expired ? 'warn' : undefined}>
                            Expires {formatDate(link.expiresAt)}
                        </span>
                    )}
                    {link.redirectType !== 302 && <span>{link.redirectType}</span>}
                    {link.trackDevice && <span title="Detailed device tracking">tracked</span>}
                    {link.emailImage && (
                        <span title="Records views with an image (emails and no-JavaScript)">
                            image
                        </span>
                    )}
                    <WebhookMarker webhooks={link.webhooks} />
                    {link.tags.map(t => (
                        <button key={t} type="button" className="tag" onClick={() => onTag(t)}>
                            {t}
                        </button>
                    ))}
                </p>
            </div>
            <div className="link-stats">
                <span title={`${site ? 'Page views' : 'Clicks'} in the last 7 days`}>
                    <Sparkline values={link.spark} />
                </span>
                {site ? (
                    <Stat value={link.clicks} one="view" many="views" />
                ) : (
                    <Stat value={link.clicks} one="click" many="clicks" />
                )}
                <Stat value={link.visitors} one="visitor" many="visitors" />
            </div>
            <LinkActions link={link} onChanged={onChanged} onDeleted={onChanged} />
        </li>
    );
}

function Stat({ value, one, many }: { value: number; one: string; many: string }) {
    return (
        <span className="link-stat">
            {formatCount(value)}
            <span className="link-stat-label"> {value === 1 ? one : many}</span>
        </span>
    );
}
