import { useRef, useState } from 'react';

import { api } from '../api.ts';
import { useApi } from '../useApi.ts';

const MAX_MATCHES = 8;

export interface PickedLink {
    id: number;
    slug: string;
}

interface LinkPickerProps {
    value: PickedLink[];
    onChange: (links: PickedLink[]) => void;
}

/** Chosen links as removable chips, plus a search to add more. */
export function LinkPicker({ value, onChange }: LinkPickerProps) {
    const [query, setQuery] = useState('');
    const [searchVersion, setSearchVersion] = useState(0);
    const q = query.trim();
    const updateQuery = (value: string) => {
        if (value.trim() !== q) setSearchVersion(v => v + 1);
        setQuery(value);
    };
    const results = useApi(q ? `link-picker:${searchVersion}:${q}` : null, () =>
        // Room for the ones already chosen, which aren't listed.
        api.linkSuggestions(new URLSearchParams({ q, limit: String(MAX_MATCHES + value.length) }))
    );
    // Picking or removing a link takes its button away, so focus goes back to the search.
    const search = useRef<HTMLInputElement>(null);
    const choose = (links: PickedLink[]) => {
        onChange(links);
        search.current?.focus();
    };
    const chosen = new Set(value.map(l => l.id));
    const current = q && !results.loading ? results.data : undefined;
    const matches = (current?.links ?? []).filter(l => !chosen.has(l.id)).slice(0, MAX_MATCHES);

    return (
        <div className="link-picker">
            {value.length > 0 && (
                <ul className="link-picker-chosen">
                    {value.map(link => (
                        <li key={link.id} className="chip">
                            /{link.slug}
                            <button
                                type="button"
                                className="icon-button"
                                aria-label={`Remove /${link.slug}`}
                                onClick={() => choose(value.filter(l => l.id !== link.id))}
                            >
                                ×
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            <input
                ref={search}
                type="search"
                value={query}
                placeholder="Search links and sites to add"
                aria-label="Search links and sites to add"
                onChange={e => updateQuery(e.target.value)}
                onKeyDown={e => {
                    // Enter picks the first match instead of submitting the whole form.
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    const first = matches[0];
                    if (first) {
                        onChange([...value, { id: first.id, slug: first.slug }]);
                        updateQuery('');
                    }
                }}
            />
            {q && (
                <ul className="link-picker-results">
                    {matches.map(link => (
                        <li key={link.id}>
                            <button
                                type="button"
                                onClick={() => {
                                    choose([...value, { id: link.id, slug: link.slug }]);
                                    updateQuery('');
                                }}
                            >
                                <span className="slug">/{link.slug}</span>
                                <span className="muted">{link.title ?? link.url}</span>
                            </button>
                        </li>
                    ))}
                    {current && matches.length === 0 && (
                        <li className="muted">No other links match.</li>
                    )}
                </ul>
            )}
        </div>
    );
}
