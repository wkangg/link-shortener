import { useEffect, useState } from 'react';

import { linkPath } from '../../../shared/linkPath.ts';
import {
    LINK_SEARCH_DIALECT,
    LINK_SEARCH_FIELDS,
    LINK_SEARCH_HAS,
    PIXEL_SEARCH_FIELDS,
    PIXEL_SEARCH_HAS
} from '../../../shared/search.ts';
import type { LinkKind, LinkWithStats } from '../../../shared/types.ts';
import { api, localTime } from '../api.ts';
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

interface LinkPageRequest {
    links: LinkWithStats[];
    total: number;
    nextOffset: number;
    attempt: number;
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
    const [page, setPage] = useState<LinkPageRequest | null>(null);
    const [version, setVersion] = useState(0);
    const refresh = () => {
        setPage(null);
        setVersion(v => v + 1);
    };
    const searchLinks = (value: string) => {
        if (value.trim() !== q.trim()) setPage(null);
        setQ(value);
    };
    const filterTag = (value: string | null) => {
        if (value !== tag) setPage(null);
        setTag(value);
    };
    // Re-render each minute so links that expire while the page is open get marked.
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 60_000);
        return () => clearInterval(id);
    }, []);

    // The bookmarklet opens /links?new=<url>.
    const initialUrl = site ? '' : (search.get('new') ?? '');

    const offset = page?.nextOffset ?? 0;
    const params = new URLSearchParams({
        kind,
        sort,
        limit: String(PAGE),
        offset: String(offset),
        ...localTime()
    });
    if (q.trim()) params.set('q', q.trim());
    if (tag) params.set('tag', tag);
    if (archived) params.set('archived', '1');
    // Kept only in the state the page opens in, so returning never shows other filters' rows.
    const atDefaults = !q.trim() && !tag && sort === 'created' && !archived && page === null;
    const {
        data: loaded,
        error,
        loading
    } = useApi(
        `${version}|${page?.attempt ?? 0}|${params}`,
        async () => {
            const result = await api.links(params);
            const seen = new Set(page?.links.map(link => link.id));
            return {
                links: [...(page?.links ?? []), ...result.links.filter(link => !seen.has(link.id))],
                total: result.total,
                nextOffset: offset + result.links.length
            };
        },
        atDefaults ? `${kind}s` : undefined
    );
    const data = loaded ?? page;
    const tags = useApi(`tags|${version}`, () => api.tags(), 'tags');

    return (
        <main className="page">
            <CreateBar
                kind={kind}
                shortOrigin={shortOrigin}
                initialUrl={initialUrl}
                onCreated={() => {
                    if (initialUrl) navigate('/links', true);
                    refresh();
                }}
            />

            <div className="list-controls">
                <div className="field-inline grow">
                    <SearchBox
                        value={q}
                        onChange={searchLinks}
                        onCommit={searchLinks}
                        syntax={site ? PIXEL_SYNTAX : LINK_SYNTAX}
                    />
                </div>
                <label className="field-inline">
                    <span className="visually-hidden">Sort</span>
                    <select
                        value={sort}
                        onChange={e => {
                            setPage(null);
                            setSort(e.target.value as 'created' | 'clicks');
                        }}
                    >
                        <option value="created">Newest first</option>
                        <option value="clicks">{site ? 'Most viewed' : 'Most clicked'}</option>
                    </select>
                </label>
                <label className="checkbox">
                    <input
                        type="checkbox"
                        checked={archived}
                        onChange={e => {
                            setPage(null);
                            setArchived(e.target.checked);
                        }}
                    />
                    Archived
                </label>
            </div>

            {(tags.data?.length ?? 0) > 0 && (
                <ul className="chips tag-filter" aria-label="Filter by tag">
                    {tags.data?.map(t => (
                        <li key={t.tag}>
                            <button
                                type="button"
                                className="chip"
                                aria-pressed={tag === t.tag}
                                onClick={() => filterTag(tag === t.tag ? null : t.tag)}
                            >
                                {t.tag} <span className="muted">{t.count}</span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}

            {error && (
                <p className="error">
                    Couldn’t load {site ? 'pixels' : 'links'}: {error.message}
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

            <ul className="link-list">
                {data?.links.map(link => (
                    <LinkRow
                        key={link.id}
                        link={link}
                        host={hostOf(shortOrigin)}
                        now={now}
                        onTag={filterTag}
                        onChanged={refresh}
                    />
                ))}
            </ul>

            {data && data.total > data.nextOffset && (
                <button
                    type="button"
                    className="button load-more"
                    disabled={loading}
                    onClick={() =>
                        setPage({ ...data, attempt: error ? (page?.attempt ?? 0) + 1 : 0 })
                    }
                >
                    Show more ({data.total - data.nextOffset} left)
                </button>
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
async function linkValues(kind: LinkKind, typedField: string, text: string) {
    const field = LINK_SEARCH_DIALECT.aliases[typedField] ?? typedField;
    const params = new URLSearchParams({ limit: '20', kind });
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
function loadValues(kind: LinkKind): SearchSyntax['loadValues'] {
    return async (field, text) => {
        const typed = text.toLowerCase();
        if (field === 'tag') {
            const tags = await api.tags();
            return tags
                .filter(t => t.tag.includes(typed.replace(/^#/, '')))
                .map(t => ({
                    value: t.tag,
                    hint: `${t.count} ${t.count === 1 ? 'link' : 'links'}`
                }));
        }
        if (field !== 'webhook') return linkValues(kind, field, text);
        // Webhook names, as the rows and the search know them.
        const endpoints = await api.webhooks();
        return endpoints
            .map(e => ({
                value: e.description ?? (e.kind === 'discord' ? 'Discord' : hostOf(e.url)),
                hint: [
                    KIND_LABELS[e.kind],
                    e.allLinks ? 'every link' : null,
                    e.enabled ? null : 'off'
                ]
                    .filter(Boolean)
                    .join(', ')
            }))
            .filter(v => v.value.toLowerCase().includes(typed));
    };
}

/** The links search: slug, destination and title, plus webhook and tracking filters. */
const LINK_SYNTAX: SearchSyntax = {
    label: 'Search links',
    placeholder: 'Search links: slug, destination, title, tag:, webhook:, has:tracking, …',
    fields: LINK_SEARCH_FIELDS,
    flags: [],
    has: LINK_SEARCH_HAS,
    dialect: LINK_SEARCH_DIALECT,
    hasValues: field => LINK_VALUE_FIELDS.has(field),
    loadValues: loadValues('link'),
    key: 'links'
};

/** The Pixels page's search: the links search, worded for pixels and their email image. */
const PIXEL_SYNTAX: SearchSyntax = {
    ...LINK_SYNTAX,
    label: 'Search pixels',
    placeholder: 'Search pixels: id, label, tag:, webhook:, has:image, …',
    fields: PIXEL_SEARCH_FIELDS,
    has: PIXEL_SEARCH_HAS,
    loadValues: loadValues('pixel')
};

/** "→ #clicks", "→ 2 webhooks" or "→ webhook off", naming them all on hover. */
function WebhookMarker({ webhooks }: { webhooks: LinkWithStats['webhooks'] }) {
    if (webhooks.length === 0) return null;
    const on = webhooks.filter(w => w.enabled);
    const title = `Sends clicks to: ${webhooks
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
