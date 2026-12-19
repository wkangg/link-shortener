import { useState } from 'react';

import type { TopRow } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { countryLabel, formatCount } from '../format.ts';
import { useApi } from '../useApi.ts';
import { useCountUp } from '../useCountUp.ts';

export interface Tab {
    dim: string;
    label: string;
}

interface TopListProps {
    title: string;
    tabs: Tab[];
    /** Stats query params without `dim`. */
    params: URLSearchParams;
    refreshKey: string;
    /** useApi `keep` name while the filters are at their defaults. */
    keep?: string;
    onSelect: (dim: string, row: TopRow, reverse: boolean) => void;
    /** Whether the row's filter is in the search, so clicking it again takes it off. */
    isActive: (dim: string, row: TopRow) => boolean;
    /** For `param`: clicking a key drills into its values instead of filtering. */
    drill?: boolean;
}

function rowLabel(dim: string, row: TopRow): string {
    if (dim === 'country' && row.value) return countryLabel(row.value);
    // Fingerprints are long hashes; a short prefix is enough to tell them apart.
    if (dim === 'fingerprint' && row.value) return row.value.slice(0, 10);
    return row.label;
}

/** A row's click count, easing to its new value when the filters change. */
function Count({ value }: { value: number }) {
    return <span className="top-count">{formatCount(useCountUp(value))}</span>;
}

export function TopList({
    title,
    tabs,
    params,
    refreshKey,
    keep,
    onSelect,
    isActive,
    drill = false
}: TopListProps) {
    const [tabIndex, setTabIndex] = useState(0);
    const [drilledRow, setDrilledRow] = useState<TopRow | null>(null);
    const drillKey = drilledRow?.value ?? null;
    const tab = tabs[tabIndex] ?? tabs[0];
    const dim =
        drilledRow?.drillDim ?? (drillKey === null ? (tab?.dim ?? '') : `param:${drillKey}`);
    // The click search grammar only supports these characters in query field names.
    const canFilter = drillKey === null || (!drilledRow?.drillDim && /^[\w.~-]+$/.test(drillKey));

    const query = new URLSearchParams(params);
    query.set('dim', dim);
    query.set('limit', '10');
    const { data, error } = useApi(
        `${refreshKey}|${query}`,
        signal => api.top(query, signal),
        keep && `${keep}|${dim}`
    );
    const current = data?.dim === dim ? data : undefined;
    const rows = current?.rows ?? [];
    const max = Math.max(1, ...rows.map(r => r.clicks));

    return (
        <section className="panel" aria-label={title}>
            <header className="panel-header">
                <h3>{drillKey === null ? title : `?${drillKey}=`}</h3>
                {drillKey === null ? (
                    tabs.length > 1 && (
                        <div className="tabs" role="tablist">
                            {tabs.map((t, i) => (
                                <button
                                    key={t.dim}
                                    type="button"
                                    role="tab"
                                    aria-selected={i === tabIndex}
                                    className="tab"
                                    onClick={() => setTabIndex(i)}
                                >
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    )
                ) : (
                    <button
                        type="button"
                        className="text-button"
                        onClick={() => setDrilledRow(null)}
                    >
                        All params
                    </button>
                )}
            </header>
            {error && <p className="panel-empty">Couldn’t load: {error.message}</p>}
            {!error && rows.length === 0 && (
                <p className="panel-empty">{current ? 'Nothing yet' : 'Loading…'}</p>
            )}
            <ol className="top-rows">
                {rows.map(row => {
                    const drills = drill && drillKey === null && Boolean(row.value);
                    return (
                        // Keyed by the data's own dim so a row only carries over (and animates)
                        // within a dim; JSON keeps a missing value apart from a literal "∅".
                        <li key={JSON.stringify([data?.dim, row.drillDim ?? row.value])}>
                            <button
                                type="button"
                                className="top-row"
                                disabled={!canFilter}
                                aria-pressed={drills || !canFilter ? undefined : isActive(dim, row)}
                                title={`${row.clicks} clicks, ${row.visitors} unique visitors`}
                                onClick={e => {
                                    if (drills) setDrilledRow(row);
                                    else onSelect(dim, row, e.shiftKey);
                                }}
                            >
                                <span
                                    className="top-bar"
                                    style={{ width: `${(row.clicks / max) * 100}%` }}
                                />
                                <span className="top-label">{rowLabel(dim, row)}</span>
                                <Count value={row.clicks} />
                            </button>
                        </li>
                    );
                })}
            </ol>
        </section>
    );
}
