import { type KeyboardEvent, useRef, useState } from 'react';

import type { TopRow } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { countryLabel, formatCount, plural } from '../format.ts';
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
    const heading = useRef<HTMLHeadingElement>(null);
    // The row or button that was pressed goes away, so focus moves to what replaced the title.
    const drillInto = (row: TopRow | null) => {
        setDrilledRow(row);
        heading.current?.focus();
    };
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

    // One stop for the Tab key; the arrow keys, Home and End move between tabs.
    const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
        // Leave browser shortcuts alone, such as Alt+Left to go back.
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const last = tabs.length - 1;
        const next = {
            ArrowRight: tabIndex === last ? 0 : tabIndex + 1,
            ArrowLeft: tabIndex === 0 ? last : tabIndex - 1,
            Home: 0,
            End: last
        }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        setTabIndex(next);
        event.currentTarget.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus();
    };

    return (
        <section className="panel" aria-label={title}>
            <header className="panel-header">
                <h3 ref={heading} tabIndex={drill ? -1 : undefined}>
                    {drillKey === null ? title : `?${drillKey}=`}
                </h3>
                {drillKey === null ? (
                    tabs.length > 1 && (
                        <div
                            className="tabs"
                            role="tablist"
                            aria-label={title}
                            onKeyDown={onTabKey}
                        >
                            {tabs.map((t, i) => (
                                <button
                                    key={t.dim}
                                    type="button"
                                    role="tab"
                                    aria-selected={i === tabIndex}
                                    tabIndex={i === tabIndex ? 0 : -1}
                                    className="tab"
                                    onClick={() => setTabIndex(i)}
                                >
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    )
                ) : (
                    <button type="button" className="text-button" onClick={() => drillInto(null)}>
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
                                title={`${plural(row.clicks, 'click')}, ${plural(row.visitors, 'unique visitor')}`}
                                onClick={e => {
                                    if (drills) drillInto(row);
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
